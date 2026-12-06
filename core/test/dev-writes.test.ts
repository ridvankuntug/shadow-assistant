/**
 * T21.2 / T21.5 (docs/13 §7.7): a role-dev Core reads memory, dev-notes and
 * conversations from the mirror, writes its own files only under `dev/`, sends
 * memory and dev-notes writes to a DevWriteSink (here the M7 "no link" sink,
 * `dev/dropped-writes.jsonl`), and the data write guard refuses anything else.
 * Everything runs in temp folders.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { afterEach, test } from "node:test";
import { readJsonOrQuarantine, writeFileAtomic } from "../src/atomic-file.js";
import { ContinuityStore, continuityFilePath } from "../src/continuity.js";
import { ConversationLog } from "../src/conversation-log.js";
import { DevNotes, TurnNotes, type DevNoteOp } from "../src/dev-notes.js";
import {
  assertDataWrite,
  clearDataWriteGuard,
  dataLayout,
  dataWriteAllowed,
  DataWriteRefused,
  DROPPED_WRITES_FILE,
  DroppedWriteSink,
  installDataWriteGuard,
  type DevWriteKind,
  type DevWriteOutcome,
  type DevWriteSink,
} from "../src/dev-writes.js";
import { DeviceStateStore } from "../src/device-state.js";
import { memoryHealthCheck } from "../src/health.js";
import { MemoryStore } from "../src/memory/store.js";
import { memoryForget, memoryNote } from "../src/memory/tools.js";
import { SuppressionStore } from "../src/notification-suppressions.js";
import { NOTIFICATIONS_DIR, NotificationStore } from "../src/notifications.js";
import { PC_DIR, PcPermissionStore } from "../src/pc/permissions.js";
import { UsageLog } from "../src/usage-log.js";

const dirs: string[] = [];
function freshDir(): string {
  const d = mkdtempSync(join(tmpdir(), "shadow-dev-writes-test-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  clearDataWriteGuard();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** Records what would go to the Pi. */
class RecordingSink implements DevWriteSink {
  readonly writes: { kind: DevWriteKind; payload: unknown }[] = [];
  constructor(private readonly outcome: DevWriteOutcome = { status: "forwarded" }) {}
  forward(kind: DevWriteKind, payload: unknown): Promise<DevWriteOutcome> {
    this.writes.push({ kind, payload });
    return Promise.resolve(this.outcome);
  }
  flush(): Promise<void> {
    return Promise.resolve();
  }
}

const IS_WIN = process.platform === "win32";

/** Every file under `root` except the top-level `dev` folder: relative path -> sha256 + mtime. */
function snapshotOutsideDev(root: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      const rel = relative(root, full).split(sep).join("/");
      if (rel.toLowerCase() === "dev") continue;
      const st = statSync(full);
      if (st.isDirectory()) {
        out.set(`${rel}/`, "dir");
        walk(full);
      } else {
        out.set(rel, `${createHash("sha256").update(readFileSync(full)).digest("hex")} ${st.mtimeMs}`);
      }
    }
  };
  walk(root);
  return out;
}

/** A mirror folder as the tray would leave it: the Pi's memory, dev-notes, conversations and state. */
function seedMirror(): string {
  const data = freshDir();
  const put = (rel: string, text: string) => {
    mkdirSync(join(data, rel, ".."), { recursive: true });
    writeFileSync(join(data, rel), text);
  };
  put("memory/brief.md", "# Kullanıcı hakkında\n\n- Kullanıcının adı Deniz.\n");
  put("memory/notes/tercihler.md", "# Tercihler\n\n- Kullanıcı sabah kahve içer.\n");
  // Corrupt index: in role prod it would be quarantined (renamed) and rebuilt on the next write.
  put("memory/index.json", "{not json");
  // A forget the Pi has not completed yet: honoured (hidden), never completed here.
  put("memory/forget-pending.json", `${JSON.stringify({ ids: ["m-aaaaaa"], hashes: [] })}\n`);
  put("dev-notes/tools.json", `${JSON.stringify({ version: 1, catalog: {}, notes: [] })}\n`);
  put("dev-notes/turns.json", "{corrupt");
  put("conversations/2026-12-01/pi-session.jsonl", `${JSON.stringify({ ts: 1, sessionId: "pi-session", kind: "user", id: "t1", text: "Pi'deki soru", source: "text" })}\n`);
  put("notifications/notifications.json", "{corrupt");
  put("sessions/devices.json", "{}\n");
  put("usage/2026-12-01.jsonl", "");
  return data;
}

// ---------------------------------------------------------------------------
// Layout and guard

test("dataLayout: role prod writes where it reads; role dev writes under dev/ and also reads the mirror's conversations", () => {
  const data = join(tmpdir(), "x-data");
  assert.deepEqual(dataLayout(data, "prod"), { dataDir: data, stateDir: data, readOnlyShared: false, extraConversationDirs: [] });
  assert.deepEqual(dataLayout(data, "dev"), {
    dataDir: data,
    stateDir: join(data, "dev"),
    readOnlyShared: true,
    extraConversationDirs: [join(data, "conversations")],
  });
});

test("guard: off by default; on, it refuses the data folder outside dev/ and allows dev/ and other folders", () => {
  const data = freshDir();
  assert.equal(dataWriteAllowed(join(data, "memory", "brief.md")), true);
  installDataWriteGuard(data);
  assert.equal(dataWriteAllowed(join(data, "memory", "brief.md")), false);
  assert.equal(dataWriteAllowed(data), false);
  assert.equal(dataWriteAllowed(join(data, "devices.json")), false);
  assert.equal(dataWriteAllowed(join(data, "dev-notes", "tools.json")), false, "dev-notes is not dev/");
  assert.equal(dataWriteAllowed(join(data, "develop")), false);
  assert.equal(dataWriteAllowed(join(data, "dev", "..", "memory", "x")), false, "a .. out of dev/ is resolved");
  assert.equal(dataWriteAllowed(join(data, "dev")), true);
  assert.equal(dataWriteAllowed(join(data, "dev", "conversations", "x.jsonl")), true);
  assert.equal(dataWriteAllowed(join(data, "..", "elsewhere", "x")), true, "outside the data folder: not the guard's business");
  if (IS_WIN) {
    assert.equal(dataWriteAllowed(join(data.toUpperCase(), "MEMORY", "x")), false, "Windows: case-insensitive");
    assert.equal(dataWriteAllowed(join(data, "DEV", "x")), true);
  }
  assert.throws(() => assertDataWrite(join(data, "memory", "x")), DataWriteRefused);
  assert.throws(() => assertDataWrite(join(data, "memory", "x")), (e: Error) => !e.message.includes(data), "no path in the message");
});

test("guard: writeFileAtomic is refused outside dev/; a corrupt mirror file is read as missing and not moved", async () => {
  const data = freshDir();
  writeFileSync(join(data, "x.json"), "{bad");
  installDataWriteGuard(data);
  await assert.rejects(writeFileAtomic(join(data, "y.json"), "{}"), DataWriteRefused);
  assert.equal(existsSync(join(data, "y.json")), false);
  const infos: unknown[] = [];
  const v = await readJsonOrQuarantine(join(data, "x.json"), (x) => x, { onQuarantine: (i) => infos.push(i) });
  assert.equal(v, undefined);
  assert.equal(readFileSync(join(data, "x.json"), "utf8"), "{bad");
  assert.deepEqual(readdirSync(data), ["x.json"]);
  assert.deepEqual(infos, [{ path: join(data, "x.json"), reason: "invalid_json", renameError: "read_only" }]);
  await writeFileAtomic(join(data, "dev", "y.json"), "{}");
  assert.equal(readFileSync(join(data, "dev", "y.json"), "utf8"), "{}");
});

test("guard: a junction (Windows) or symlink under dev/ that leads out of dev/ is refused", async () => {
  const data = freshDir();
  mkdirSync(join(data, "conversations"));
  mkdirSync(join(data, "dev"));
  const outside = freshDir();
  // "junction" needs no privilege on Windows; elsewhere the type is ignored and a dir symlink is made.
  symlinkSync(join(data, "conversations"), join(data, "dev", "conversations"), "junction");
  symlinkSync(outside, join(data, "dev", "elsewhere"), "junction");
  installDataWriteGuard(data);
  assert.equal(dataWriteAllowed(join(data, "dev", "conversations", "2026-12-01", "x.jsonl")), false);
  assert.equal(dataWriteAllowed(join(data, "dev", "elsewhere", "x")), false);
  assert.equal(dataWriteAllowed(join(data, "dev", "own", "x")), true);
  const warns: string[] = [];
  const log = new ConversationLog(join(data, "dev"), () => new Date(2026, 11, 1, 10), (m) => warns.push(m));
  await log.session("s").append({ kind: "user", id: "t", text: "x", source: "text" });
  assert.deepEqual(readdirSync(join(data, "conversations")), []);
  assert.match(warns.join(" "), /refused/);
});

test("guard: a dev/ that is itself a link out of the data folder is refused", () => {
  const data = freshDir();
  const outside = freshDir();
  symlinkSync(outside, join(data, "dev"), "junction");
  installDataWriteGuard(data);
  assert.equal(dataWriteAllowed(join(data, "dev", "x")), false);
});

test("role prod (no guard): a corrupt file is still quarantined as before", async () => {
  const data = freshDir();
  writeFileSync(join(data, "x.json"), "{bad");
  assert.equal(await readJsonOrQuarantine(join(data, "x.json"), (x) => x), undefined);
  assert.equal(existsSync(join(data, "x.json")), false);
  assert.equal(readdirSync(data).filter((n) => n.startsWith("x.json.corrupt-")).length, 1);
});

// ---------------------------------------------------------------------------
// Dropped writes (M7)

test("DroppedWriteSink: appends {ts, kind, payload, reason} to dev/dropped-writes.jsonl, logs without the payload", async () => {
  const data = freshDir();
  installDataWriteGuard(data);
  const logs: string[] = [];
  const stateDir = dataLayout(data, "dev").stateDir;
  const sink = new DroppedWriteSink({ stateDir, now: () => 1234, log: (_l, m) => logs.push(m) });
  assert.deepEqual(await sink.forward("memory_note", { kind: "preference", text: "Gizli olmayan bir not." }), { status: "dropped", reason: "no_link" });
  assert.deepEqual(await sink.forward("dev_note", { op: "status", file: "turns", key: "k", status: "fixed" }), { status: "dropped", reason: "no_link" });
  const lines = readFileSync(join(data, "dev", DROPPED_WRITES_FILE), "utf8").trimEnd().split("\n").map((l) => JSON.parse(l) as unknown);
  assert.deepEqual(lines, [
    { ts: 1234, kind: "memory_note", payload: { kind: "preference", text: "Gizli olmayan bir not." }, reason: "no_link" },
    { ts: 1234, kind: "dev_note", payload: { op: "status", file: "turns", key: "k", status: "fixed" }, reason: "no_link" },
  ]);
  assert.equal(logs.length, 2);
  assert.ok(logs.every((m) => !m.includes("Gizli")));
  assert.deepEqual(readdirSync(data), ["dev"]);
});

test("DroppedWriteSink: a stateDir outside dev/ is refused by the guard (logged, nothing written, still resolves)", async () => {
  const data = freshDir();
  installDataWriteGuard(data);
  const logs: string[] = [];
  const sink = new DroppedWriteSink({ stateDir: data, log: (_l, m) => logs.push(m) });
  assert.deepEqual(await sink.forward("memory_forget", { ids: ["m-abcdef"] }), { status: "dropped", reason: "no_link" });
  assert.deepEqual(readdirSync(data), []);
  assert.match(logs[0] ?? "", /not kept: DataWriteRefused/);
});

// ---------------------------------------------------------------------------
// Memory read only + forwarding

test("memory readOnly: reads the mirror, honours a pending forget, writes and quarantines nothing", async () => {
  const data = seedMirror();
  const before = snapshotOutsideDev(data);
  installDataWriteGuard(data);
  const store = new MemoryStore({ dir: join(data, "memory"), readOnly: true, retryDelaysMs: [] });
  const texts = (await store.entries()).map((e) => e.text);
  assert.deepEqual(texts.sort(), ["Kullanıcı sabah kahve içer.", "Kullanıcının adı Deniz."]);
  assert.match(await store.briefForPrompt(), /Deniz/);
  const r = await store.add({ kind: "preference", text: "Kullanıcı çay sever." });
  assert.deepEqual(r, { ok: false, reason: "write_failed" });
  assert.deepEqual(snapshotOutsideDev(data), before);
});

test("memory readOnly without the guard (role prod store API): add fails, files untouched", async () => {
  const data = freshDir();
  const dir = join(data, "memory");
  mkdirSync(dir);
  writeFileSync(join(dir, "brief.md"), "# Kullanıcı hakkında\n\n- Kullanıcının adı Deniz.\n");
  const before = snapshotOutsideDev(data);
  const store = new MemoryStore({ dir, readOnly: true, retryDelaysMs: [] });
  assert.equal((await store.add({ kind: "preference", text: "Kullanıcı çay sever." })).ok, false);
  assert.deepEqual(snapshotOutsideDev(data), before);
});

test("memory_note with a sink: checked like the store, forwarded with the normal text, nothing written", async () => {
  const data = seedMirror();
  installDataWriteGuard(data);
  const store = new MemoryStore({ dir: join(data, "memory"), readOnly: true, retryDelaysMs: [] });
  const sink = new RecordingSink();
  const ok = await memoryNote(store, { kind: "preference", text: "  Kullanıcı   çay sever. ", keywords: ["çay"] }, sink);
  assert.deepEqual(ok, { text: "Not Pi çekirdeğine iletildi; hafızada görünmesi biraz sürebilir.", isError: false });
  const lesson = await memoryNote(store, { kind: "lesson", rule: "ask_first", target: "kombiyi kapatmak" }, sink);
  assert.equal(lesson.isError, false);
  // Refused by the output filters: same answer as role prod, never forwarded (no secret in dropped-writes).
  const secret = await memoryNote(store, { kind: "fact", text: "Wifi şifresi: Xk92-pq77-Lm" }, sink);
  assert.equal(secret.isError, true);
  assert.match(secret.text, /gizli bilgiler/);
  // A safe text with a keyword the filters refuse: the keyword is dropped, never forwarded.
  await memoryNote(store, { kind: "preference", text: "Kullanıcı yeşil çay sever.", keywords: ["password: hunter2", "yeşil"] }, sink);
  // Argument errors as before.
  assert.equal((await memoryNote(store, { kind: "nope", text: "x" }, sink)).isError, true);
  assert.deepEqual(sink.writes, [
    { kind: "memory_note", payload: { kind: "preference", text: "Kullanıcı çay sever.", keywords: ["çay"] } },
    { kind: "memory_note", payload: { kind: "lesson", rule: "ask_first", target: "kombiyi kapatmak" } },
    { kind: "memory_note", payload: { kind: "preference", text: "Kullanıcı yeşil çay sever.", keywords: ["yeşil"] } },
  ]);
});

test("memory_forget with a sink: forwards {ids} only (T21.3); a dropped write says nothing was deleted", async () => {
  const data = seedMirror();
  installDataWriteGuard(data);
  const before = snapshotOutsideDev(data);
  const store = new MemoryStore({ dir: join(data, "memory"), readOnly: true, retryDelaysMs: [] });
  const sink = new RecordingSink({ status: "dropped", reason: "no_link" });
  const r = await memoryForget(store, { ids: ["m-abcdef", "bad id", "m-abcdef"], text: " eski adres " }, sink);
  assert.equal(r.isError, true);
  assert.match(r.text, /hiçbir kayıt silinmedi/);
  assert.equal((await memoryForget(store, { all: "yes" }, sink)).isError, true);
  // A text alone is not forwarded: the Pi forgets existing entries only.
  const textOnly = await memoryForget(store, { text: "eski adres" }, sink);
  assert.equal(textOnly.isError, true);
  assert.match(textOnly.text, /yalnız kimliği bilinen/);
  // `all` becomes the ids the mirror holds now.
  const mirrorIds = (await store.entries()).map((e) => e.id);
  await memoryForget(store, { all: "true" }, sink);
  const expected: Array<{ kind: string; payload: unknown }> = [{ kind: "memory_forget", payload: { ids: ["m-abcdef"] } }];
  if (mirrorIds.length > 0) expected.push({ kind: "memory_forget", payload: { ids: mirrorIds } });
  assert.deepEqual(sink.writes, expected);
  assert.deepEqual(snapshotOutsideDev(data), before);
});

test("memory health check readOnly: creates nothing; a missing folder is ok", async () => {
  const data = freshDir();
  installDataWriteGuard(data);
  assert.deepEqual(await memoryHealthCheck(join(data, "memory"), true)(new AbortController().signal), { status: "ok" });
  assert.deepEqual(readdirSync(data), []);
  writeFileSync(join(data, "memory"), "not a folder");
  assert.deepEqual(await memoryHealthCheck(join(data, "memory"), true)(new AbortController().signal), { status: "down", detail: "not_found" });
});

// ---------------------------------------------------------------------------
// Dev-notes read only + forwarding

test("dev-notes with forward: changes are visible in memory and forwarded, the mirror files stay as they are", async () => {
  const data = seedMirror();
  installDataWriteGuard(data);
  const before = snapshotOutsideDev(data);
  const ops: DevNoteOp[] = [];
  const dir = join(data, "dev-notes");
  const tools = new DevNotes({ dir, forward: (op) => ops.push(op) });
  const turns = new TurnNotes({ dir, coalesceMs: 0, forward: (op) => ops.push(op) });
  await tools.recordCatalog("ha", [{ name: "light_on", classified: false, level: "confirm" }]);
  await tools.recordCatalog("ha", [{ name: "light_on", classified: false, level: "confirm" }]); // unchanged: not forwarded again
  await turns.record({ kind: "missing_capability", reason: "unknown_tool", tool: "foo_bar", turnId: "t-1" });
  const note = (await turns.read()).notes[0];
  assert.ok(note);
  await turns.flush();
  assert.equal((await tools.read()).notes.length, 1);
  assert.deepEqual(ops.map((o) => o.op), ["catalog", "turn"]);
  // T21.3 shape: the key fields only (no message, no turn id of this Core's log).
  assert.deepEqual(ops[1], { op: "turn", note: { kind: "missing_capability", reason: "unknown_tool", tool: "foo_bar" } });
  // Status changes are forwarded too.
  const toolKey = JSON.stringify(["new_tool", "ha", "light_on"]);
  assert.equal(await tools.setStatus(toolKey, "ignored"), true);
  assert.deepEqual(ops.at(-1), { op: "status", file: "tools", key: toolKey, status: "ignored" });
  assert.deepEqual(snapshotOutsideDev(data), before);
});

// ---------------------------------------------------------------------------
// Conversations (T21.5)

test("conversation log in role dev: writes dev/conversations, history also reads the mirror's conversations", async () => {
  const data = seedMirror();
  installDataWriteGuard(data);
  const layout = dataLayout(data, "dev");
  const log = new ConversationLog(layout.stateDir, () => new Date(2026, 11, 2, 10), () => {}, layout.extraConversationDirs);
  await log.ensureDir();
  const s = log.session("dev-session");
  await s.append({ kind: "user", id: "t2", text: "Geliştirme sorusu", source: "text" });
  await s.flush();
  assert.ok(existsSync(join(data, "dev", "conversations", "2026-12-02", "dev-session.jsonl")));
  assert.ok(existsSync(join(data, "dev", ".gitignore")));
  assert.deepEqual((await log.history(10)).map((h) => h.text), ["Pi'deki soru", "Geliştirme sorusu"]);
  // Pointed at the data folder itself, the log is refused (a warning, nothing written).
  const warns: string[] = [];
  const wrong = new ConversationLog(data, () => new Date(2026, 11, 2, 10), (m) => warns.push(m));
  await wrong.session("x").append({ kind: "user", id: "t3", text: "x", source: "text" });
  assert.equal(existsSync(join(data, "conversations", "2026-12-02")), false);
  assert.match(warns[0] ?? "", /refused/);
});

test("role prod: history reads its own conversations only, as before", async () => {
  const data = seedMirror();
  const layout = dataLayout(data, "prod");
  const log = new ConversationLog(layout.stateDir, () => new Date(2026, 11, 2, 10), () => {}, layout.extraConversationDirs);
  assert.deepEqual((await log.history(10)).map((h) => h.text), ["Pi'deki soru"]);
});

// ---------------------------------------------------------------------------
// End to end over the data folder

test("role dev: typical flows on the Core's stores open no write path outside dev/", async () => {
  const data = seedMirror();
  const before = snapshotOutsideDev(data);
  installDataWriteGuard(data);
  const layout = dataLayout(data, "dev");
  const state = layout.stateDir;
  const sink = new DroppedWriteSink({ stateDir: state });

  // Conversations and usage.
  const log = new ConversationLog(state, undefined, () => {}, layout.extraConversationDirs);
  await log.ensureDir();
  const s = log.session("dev-1");
  await s.append({ kind: "session_start", device: "browser" });
  await s.append({ kind: "user", id: "t1", text: "Merhaba", source: "text" });
  await s.flush();
  await log.history(50);
  const usageWarns: string[] = [];
  const usage = new UsageLog(state, undefined, (m) => usageWarns.push(m));
  await usage.append({ sessionId: "dev-1", turnId: "t1", tier: 1, model: "haiku", inputTokens: 1, outputTokens: 1, durationMs: 1, outcome: "ok" } as never);
  assert.deepEqual(usageWarns, []);

  // Sessions, device state, notifications, suppressions, PC permissions.
  const continuity = new ContinuityStore({ file: continuityFilePath(state), retryDelaysMs: [] });
  await continuity.load();
  await continuity.record("browser", { provider: "claude-sdk", sessionId: "s-1" });
  await continuity.flush();
  const deviceState = new DeviceStateStore({ dir: join(state, "device-state") });
  assert.deepEqual(await deviceState.recordCaseBattery("phone", { percent: 50, atEpochMs: Date.now() }), { stored: true });
  const notifications = new NotificationStore({ dir: join(state, NOTIFICATIONS_DIR), coalesceMs: 0 });
  assert.ok((await notifications.raise({ source: "service", key: "x", urgency: "normal", title: "t", body: "b" })).ok);
  await notifications.flush();
  const suppressions = new SuppressionStore({ dir: join(state, NOTIFICATIONS_DIR) });
  assert.equal(await suppressions.add("service", "x"), true);
  const pc = new PcPermissionStore({ dir: join(state, PC_DIR), managers: [] });
  await pc.load();
  await pc.markAllSeen();
  await pc.flush();
  pc.close();

  // Memory and dev-notes: read from the mirror, writes forwarded (dropped: no link).
  const memory = new MemoryStore({ dir: join(data, "memory"), readOnly: true, retryDelaysMs: [] });
  await memory.snapshot();
  assert.equal((await memoryNote(memory, { kind: "preference", text: "Kullanıcı çay sever." }, sink)).isError, true);
  await memoryForget(memory, { ids: ["m-abcdef"] }, sink);
  const forward = (op: DevNoteOp) => void sink.forward("dev_note", op);
  const tools = new DevNotes({ dir: join(data, "dev-notes"), forward });
  const turns = new TurnNotes({ dir: join(data, "dev-notes"), coalesceMs: 0, forward });
  await tools.recordCatalog("ha", [{ name: "light_on", classified: true, level: "read" }]);
  await turns.record({ kind: "missing_capability", reason: "builtin", tool: "case_battery" });
  await turns.flush();
  await sink.flush();
  assert.deepEqual(await memoryHealthCheck(join(data, "memory"), true)(new AbortController().signal), { status: "ok" });

  // Nothing outside dev/ changed; dev/ holds the Core's own files.
  assert.deepEqual(snapshotOutsideDev(data), before);
  const own = readdirSync(join(data, "dev")).sort();
  for (const name of [".gitignore", "conversations", "usage", "sessions", "device-state", NOTIFICATIONS_DIR, DROPPED_WRITES_FILE]) {
    assert.ok(own.includes(name), `dev/${name}`);
  }
  const dropped = readFileSync(join(data, "dev", DROPPED_WRITES_FILE), "utf8").trimEnd().split("\n").map((l) => (JSON.parse(l) as { kind: string }).kind);
  assert.deepEqual(dropped, ["memory_note", "memory_forget", "dev_note", "dev_note"]);

  // A store wrongly pointed at the data folder is refused, not written.
  const wrong = new NotificationStore({ dir: join(data, NOTIFICATIONS_DIR), coalesceMs: 0 });
  await assert.rejects(async () => {
    const r = await wrong.raise({ source: "service", key: "y", urgency: "normal", title: "t", body: "b" });
    if (!r.ok) throw new DataWriteRefused();
  });
  assert.deepEqual(snapshotOutsideDev(data), before);
});
