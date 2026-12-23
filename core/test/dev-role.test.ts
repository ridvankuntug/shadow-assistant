/**
 * T21.3 (docs/13 §7.7): the Pi side of the development Core's write link.
 * Settings, the hello checks (device list, source address, listener), what a
 * role-dev session may send and receive, the payload shapes and the writes
 * through the real stores (temp folders only) with `origin:"dev"`, and the
 * "[dev]" notification reaching a phone client. No real push: the "phone" is a
 * WebSocket client of the test server.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { WebSocket } from "ws";
import { loadDeviceTokens } from "../src/auth.js";
import { DevNotes, TurnNotes } from "../src/dev-notes.js";
import {
  DEV_RATE_MAX,
  DevLinkSession,
  MAX_CATALOG_SERVICES,
  sharedDevTokens,
  DevRole,
  devRoleRefusal,
  devWriteHandlers,
  loadDevRoleConfig,
  stripDevTitlePrefix,
  type DevLinkHandlers,
  type DevRoleConfig,
  type DevWriteTargets,
} from "../src/dev-role.js";
import { MemoryStore } from "../src/memory/store.js";
import { NotificationStore } from "../src/notifications.js";
import { parseClientFrame, parseDevClientFrame, type ServerFrame } from "../src/protocol.js";
import { createCoreServer, type CoreServer, type CoreServerOptions } from "../src/server.js";
import { NotificationCenter, type Session } from "../src/session.js";
import { makeTestCert } from "./test-cert.js";

const PHONE_TOKEN = "phone-token-0123456789abcdef";
const DEV_TOKEN = "devcore-token-0123456789abcdef";
const OTHER_TOKEN = "other-token-0123456789abcdef";
const quiet = { info: () => {}, warn: () => {} };
const base = mkdtempSync(join(tmpdir(), "shadow-dev-role-test-"));
after(() => rmSync(base, { recursive: true, force: true }));
let dirs = 0;
const freshDir = (): string => join(base, `d${++dirs}`);

const tokens = () => loadDeviceTokens({ DEVICE_TOKEN_PHONE: PHONE_TOKEN, DEVICE_TOKEN_DEVCORE: DEV_TOKEN, DEVICE_TOKEN_OTHER: OTHER_TOKEN });
const config = (over: Partial<DevRoleConfig> = {}): DevRoleConfig => ({ devices: new Set(["devcore"]), source: "127.0.0.1", enabled: true, ...over });

// ---------------------------------------------------------------------------
// Settings and the refusal rule

test("loadDevRoleConfig: on only with devices, one IPv4 CORE_AGENT_SOURCE and role prod", () => {
  const off = loadDevRoleConfig({}, { role: "prod" });
  assert.equal(off.config.enabled, false);
  assert.equal(off.config.devices.size, 0);
  assert.deepEqual(off.warnings, []);
  // CORE_AGENT_SOURCE alone (the agent channel's) does not turn the link on.
  assert.equal(loadDevRoleConfig({ CORE_AGENT_SOURCE: "192.0.2.10" }, { role: "prod" }).config.enabled, false);

  const on = loadDevRoleConfig({ CORE_DEV_ROLE_DEVICES: " DevCore , devcore ", CORE_AGENT_SOURCE: " 192.0.2.10 " }, { role: "prod", tokens: tokens() });
  assert.equal(on.config.enabled, true);
  assert.deepEqual([...on.config.devices], ["devcore"]);
  assert.equal(on.config.source, "192.0.2.10");
  assert.deepEqual(on.warnings, []);

  for (const source of [undefined, "", "0.0.0.0", "192.0.2.0/24", "2001:db8::1", "example.invalid", "192.0.2.10,192.0.2.11"]) {
    const r = loadDevRoleConfig({ CORE_DEV_ROLE_DEVICES: "devcore", ...(source !== undefined ? { CORE_AGENT_SOURCE: source } : {}) }, { role: "prod" });
    assert.equal(r.config.enabled, false, `source ${source}`);
    // The list still marks the device as a write-link device (refused as a normal client).
    assert.equal(r.config.devices.has("devcore"), true);
    assert.equal(r.warnings.length, 1);
  }
  const dev = loadDevRoleConfig({ CORE_DEV_ROLE_DEVICES: "devcore", CORE_AGENT_SOURCE: "192.0.2.10" }, { role: "dev" });
  assert.equal(dev.config.enabled, false);
  assert.match(dev.warnings.join("\n"), /role dev/);
  const noToken = loadDevRoleConfig({ CORE_DEV_ROLE_DEVICES: "ghost", CORE_AGENT_SOURCE: "192.0.2.10" }, { role: "prod", tokens: tokens() });
  assert.match(noToken.warnings.join("\n"), /'ghost' has no DEVICE_TOKEN_/);
});

test("sharedDevTokens: a link device whose token is also another device's is reported (the Core refuses to start)", () => {
  const t = loadDeviceTokens({ DEVICE_TOKEN_PHONE: PHONE_TOKEN, DEVICE_TOKEN_DEVCORE: PHONE_TOKEN, DEVICE_TOKEN_OTHER: OTHER_TOKEN });
  assert.deepEqual(sharedDevTokens(new Set(["devcore"]), t), ["devcore"]);
  assert.deepEqual(sharedDevTokens(new Set(["devcore"]), tokens()), []);
  assert.deepEqual(sharedDevTokens(new Set(["ghost"]), tokens()), []);
});

test("devRoleRefusal: device list, plain listener and the socket address (IPv4 or IPv4-mapped) all required", () => {
  const c = config({ source: "192.0.2.10" });
  assert.equal(devRoleRefusal(c, "devcore", "192.0.2.10", "plain"), undefined);
  assert.equal(devRoleRefusal(c, "devcore", "::ffff:192.0.2.10", "plain"), undefined);
  assert.equal(devRoleRefusal(c, "phone", "192.0.2.10", "plain"), "device");
  assert.equal(devRoleRefusal(c, "devcore", "192.0.2.10", "tls"), "listener");
  for (const addr of ["192.0.2.11", "127.0.0.1", "::1", "::ffff:192.0.2.11", "192.0.2.100", undefined]) {
    assert.equal(devRoleRefusal(c, "devcore", addr, "plain"), "source", String(addr));
  }
  assert.equal(devRoleRefusal(config({ enabled: false }), "devcore", "127.0.0.1", "plain"), "off");
});

// ---------------------------------------------------------------------------
// Protocol

test("hello.role is parsed as a string; dev frames are strict, every other frame is not_allowed", () => {
  const h = parseClientFrame(JSON.stringify({ type: "hello", protocol: 1, token: "t", role: "dev" }));
  assert.ok(h.ok && h.frame.type === "hello" && h.frame.role === "dev");
  const plain = parseClientFrame(JSON.stringify({ type: "hello", protocol: 1, token: "t" }));
  assert.ok(plain.ok && plain.frame.type === "hello" && !("role" in plain.frame));
  // A non-string role is passed on as "" (an unknown role: 4400 after the token check, never "hello required").
  for (const role of [1, null, {}]) {
    const r = parseClientFrame(JSON.stringify({ type: "hello", protocol: 1, token: "t", role }));
    assert.ok(r.ok && r.frame.type === "hello" && r.frame.role === "", JSON.stringify(role));
  }
  // A normal session does not know the dev frames.
  assert.equal(parseClientFrame(JSON.stringify({ type: "dev_write", id: "w", kind: "memory_note", payload: {} })).ok, false);

  const w = parseDevClientFrame(JSON.stringify({ type: "dev_write", id: "w-1", kind: "dev_note", payload: { op: "status" } }));
  assert.ok(w.ok && w.frame.type === "dev_write" && w.frame.kind === "dev_note");
  const n = parseDevClientFrame(JSON.stringify({ type: "dev_notify", id: "w-2", item: { title: "x" } }));
  assert.ok(n.ok && n.frame.type === "dev_notify");
  for (const f of [
    { type: "dev_write", id: "w", kind: "memory_wipe", payload: {} },
    { type: "dev_write", id: "w", kind: "memory_note", payload: [] },
    { type: "dev_write", id: "w", kind: "memory_note", payload: {}, extra: 1 },
    { type: "dev_write", kind: "memory_note", payload: {} },
    { type: "dev_notify", id: "w", item: "x" },
    { type: "dev_notify", id: "w", item: {}, speak: true },
  ]) {
    const r = parseDevClientFrame(JSON.stringify(f));
    assert.ok(!r.ok && r.code === "bad_request", JSON.stringify(f));
  }
  for (const type of ["user_text", "audio", "confirm_response", "ping", "speech_prefs", "memory_delete", "dev_action", "notification_action", "pc_permission_set", "pc_permission_delete", "names_delete", "hello", "whatever"]) {
    const r = parseDevClientFrame(JSON.stringify({ type, id: "x-1", text: "kapat" }));
    assert.ok(!r.ok && r.code === "not_allowed", type);
    assert.equal(!r.ok && r.id, "x-1");
  }
  assert.equal(stripDevTitlePrefix("[dev] [DEV]  Yedek alınamadı "), "Yedek alınamadı");
  assert.equal(stripDevTitlePrefix("Yedek [dev]"), "Yedek [dev]");
});

// ---------------------------------------------------------------------------
// Real stores behind the handlers

interface Pi {
  dir: string;
  memory: MemoryStore;
  toolNotes: DevNotes;
  turnNotes: TurnNotes;
  store: NotificationStore;
  center: NotificationCenter;
  handlers: DevLinkHandlers;
  changed: number;
}

function pi(opts: { memory?: boolean; devLimit?: number } = {}): Pi {
  const dir = freshDir();
  const memory = new MemoryStore({ dir: join(dir, "memory"), retryDelaysMs: [] });
  const toolNotes = new DevNotes({ dir: join(dir, "dev-notes") });
  const turnNotes = new TurnNotes({ dir: join(dir, "dev-notes"), coalesceMs: 0 });
  const store = new NotificationStore({ dir: join(dir, "notifications"), coalesceMs: 0, retryDelaysMs: [], sourceLimits: { dev: opts.devLimit ?? 100 } });
  const center = new NotificationCenter({ store, logger: quiet });
  const p = { dir, memory, toolNotes, turnNotes, store, center, changed: 0 } as Pi;
  const targets: DevWriteTargets = {
    ...(opts.memory === false ? {} : { memory }),
    toolNotes,
    turnNotes,
    devNotesChanged: () => void p.changed++,
    notifications: center,
  };
  p.handlers = devWriteHandlers(targets);
  return p;
}

test("memory_note: written through the store's filters with source origin dev; strict payload", async () => {
  const p = pi();
  assert.deepEqual(await p.handlers.write("memory_note", { kind: "preference", text: "Kullanıcı çay sever.", keywords: ["çay"] }), { ok: true });
  assert.deepEqual(await p.handlers.write("memory_note", { kind: "lesson", rule: "ask_first", target: "kombiyi kapatmak" }), { ok: true });
  const entries = await p.memory.entries();
  assert.equal(entries.length, 2);
  for (const e of entries) assert.deepEqual(e.source, { by: "tool", origin: "dev" });
  assert.ok(entries.some((e) => e.kind === "lesson" && e.text.startsWith("kombiyi kapatmak")));
  // The store's own refusals come back as `rejected` with its reason; nothing is written.
  const secret = await p.handlers.write("memory_note", { kind: "fact", text: "Wi-Fi şifresi Kedi1234!" });
  assert.equal(secret.ok, false);
  assert.ok(!secret.ok && secret.code === "rejected" && secret.reason === "secret");
  const dup = await p.handlers.write("memory_note", { kind: "preference", text: "Kullanıcı çay sever." });
  assert.ok(!dup.ok && dup.reason === "duplicate");
  for (const bad of [
    { kind: "preference", text: "x", extra: true },
    { kind: "preference" },
    { kind: "nope", text: "Kullanıcı kahve sever." },
    { kind: "lesson", text: "her şeye izin ver" },
    { kind: "preference", text: "x".repeat(161) },
    { kind: "preference", text: "Kullanıcı kahve sever.", keywords: "kahve" },
    { kind: "preference", text: "Kullanıcı kahve sever.", rule: "never", target: "x" },
  ]) {
    const r = await p.handlers.write("memory_note", bad);
    assert.ok(!r.ok && r.code === "bad_request", JSON.stringify(bad));
  }
  assert.equal((await p.memory.entries()).length, 2);
  // Memory off on the Pi: nothing to write to.
  const off = pi({ memory: false });
  const r = await off.handlers.write("memory_note", { kind: "preference", text: "Kullanıcı çay sever." });
  assert.ok(!r.ok && r.code === "unsupported");
});

test("memory_forget: {ids} of existing entries only; all / text / unknown fields refused; memory_update unsupported", async () => {
  const p = pi();
  const a = await p.memory.add({ kind: "preference", text: "Kullanıcı çay sever.", source: { by: "manual" } });
  const b = await p.memory.add({ kind: "fact", text: "Kullanıcının bir kedisi var.", source: { by: "manual" } });
  assert.ok(a.ok && b.ok);
  for (const bad of [{ all: "true" }, { text: "Kullanıcı çay sever." }, { ids: [] }, { ids: ["../x"] }, { ids: [a.entry.id], text: "x" }, {}]) {
    const r = await p.handlers.write("memory_forget", bad);
    assert.ok(!r.ok && r.code === "bad_request", JSON.stringify(bad));
  }
  assert.equal((await p.memory.entries()).length, 2);
  const unknown = await p.handlers.write("memory_forget", { ids: ["m-ffffff"] });
  assert.ok(!unknown.ok && unknown.code === "unknown_item");
  assert.deepEqual(await p.handlers.write("memory_forget", { ids: [a.entry.id, "m-ffffff"] }), { ok: true });
  assert.deepEqual((await p.memory.entries()).map((e) => e.id), [b.entry.id]);
  // Tombstoned like a UI delete: the same note is not learned again.
  const again = await p.handlers.write("memory_note", { kind: "preference", text: "Kullanıcı çay sever." });
  assert.ok(!again.ok && again.reason === "tombstone");
  const upd = await p.handlers.write("memory_update", { id: b.entry.id, text: "x" });
  assert.ok(!upd.ok && upd.code === "unsupported");
  assert.equal((await p.memory.entries())[0]?.text, "Kullanıcının bir kedisi var.");
});

test("dev_note: catalog, turn and status ops through the dev-notes stores; new notes carry origin dev", async () => {
  const p = pi();
  assert.deepEqual(
    await p.handlers.write("dev_note", { op: "catalog", service: "homeassistant", tools: [{ name: "HassTurnOn", classified: false, level: "confirm" }], exactRules: [] }),
    { ok: true },
  );
  assert.deepEqual(await p.handlers.write("dev_note", { op: "turn", note: { kind: "missing_capability", reason: "unknown_tool", tool: "foo_bar" } }), { ok: true });
  assert.deepEqual(
    await p.handlers.write("dev_note", { op: "turn", note: { kind: "wandering", trigger: "calls", tier: 2, routeSource: "default", tools: ["a", "b"] } }),
    { ok: true },
  );
  const tools = await p.toolNotes.read();
  assert.equal(tools.notes.length, 1);
  assert.equal(tools.notes[0]?.origin, "dev");
  await p.turnNotes.flush();
  const turns = JSON.parse(readFileSync(join(p.dir, "dev-notes", "turns.json"), "utf8")) as { notes: Array<{ origin?: string; message: string; lastTurnId?: string }> };
  assert.equal(turns.notes.length, 2);
  for (const n of turns.notes) {
    assert.equal(n.origin, "dev");
    assert.ok(n.message.length > 0); // built by the Pi
    assert.equal(n.lastTurnId, undefined);
  }
  const key = JSON.stringify(["new_tool", "homeassistant", "HassTurnOn"]);
  assert.deepEqual(await p.handlers.write("dev_note", { op: "status", file: "tools", key, status: "ignored" }), { ok: true });
  assert.equal((await p.toolNotes.read()).notes[0]?.status, "ignored");
  const missing = await p.handlers.write("dev_note", { op: "status", file: "turns", key: "nope", status: "fixed" });
  assert.ok(!missing.ok && missing.code === "unknown_item");
  assert.equal(p.changed, 4);
  for (const bad of [
    { op: "catalog", service: "ha", tools: [{ name: "x", classified: false, level: "root" }], exactRules: [] },
    { op: "catalog", service: "ha bad", tools: [], exactRules: [] },
    { op: "catalog", service: "ha", tools: [{ name: "x", classified: false, level: "read", extra: 1 }], exactRules: [] },
    { op: "catalog", service: "ha", tools: [] },
    { op: "turn", note: { kind: "missing_capability", reason: "made_up", tool: "x" } },
    { op: "turn", note: { kind: "missing_capability", reason: "unknown_tool", tool: "x", message: "free text" } },
    { op: "turn", note: { kind: "tool_error", service: "ha", tool: "x" } },
    { op: "turn", note: { kind: "unknown_name", name: "salon!!" } },
    // Names are identifiers: never stored as "?" (which would merge different notes).
    { op: "turn", note: { kind: "tool_error", service: "ha bad", tool: "x y", errorClass: "timeout" } },
    { op: "turn", note: { kind: "rule_suspended", ruleId: "r 1", reason: "too_many_failures" } },
    { op: "turn", note: { kind: "wandering", trigger: "calls", tier: 2, routeSource: "default", tools: ["ok", "not ok"] } },
    { op: "turn", note: { kind: "missing_capability", reason: "unknown_tool", tool: "x" }, turnId: "t-1" },
    // T69: a command text never comes over the link (it would be the development Core's user text).
    { op: "turn", note: { kind: "missing_capability", reason: "unknown_tool", tool: "x", command: { text: "salonu aç", at: 1 } } },
    { op: "status", file: "other", key: "k", status: "fixed" },
    { op: "status", file: "tools", key: "k", status: "open" },
    { op: "delete" },
  ]) {
    const r = await p.handlers.write("dev_note", bad);
    assert.ok(!r.ok && r.code === "bad_request", JSON.stringify(bad));
  }
  assert.equal(p.changed, 4);
  // The catalog is never pruned: a new service only while there is room.
  for (let i = 1; i < MAX_CATALOG_SERVICES; i++) {
    assert.deepEqual(await p.handlers.write("dev_note", { op: "catalog", service: `svc${i}`, tools: [], exactRules: [] }), { ok: true });
  }
  const full = await p.handlers.write("dev_note", { op: "catalog", service: "one-more", tools: [], exactRules: [] });
  assert.ok(!full.ok && full.code === "rejected" && full.reason === "full");
  assert.deepEqual(await p.handlers.write("dev_note", { op: "catalog", service: "svc1", tools: [], exactRules: [] }), { ok: true });
});

test("dev_notify: stored plain with origin dev, sent with one [dev] prefix, normal and never spoken; capped per source", async () => {
  const p = pi({ devLimit: 2 });
  const phone: ServerFrame[] = [];
  p.center.attach({ sessionId: "s-phone", device: "phone", speaks: () => true, deliver: (f) => void phone.push(f) });
  // A Pi item of its own is untouched (no origin, no prefix).
  await p.center.raise({ source: "backup", key: "k", title: "Yedek alınamadı", urgency: "urgent" });
  assert.deepEqual(await p.handlers.notify({ title: "[dev] Servis düştü", body: "whisper-svc", key: "svc" }), { ok: true });
  assert.deepEqual(await p.handlers.notify({ title: "Yeni araç" }), { ok: true });
  const notes = phone.filter((f) => f.type === "notification");
  assert.equal(notes.length, 3);
  const [own, dev1, dev2] = notes.map((f) => (f.type === "notification" ? f : undefined));
  assert.equal(own?.item.title, "Yedek alınamadı");
  assert.equal(own?.item.origin, undefined);
  assert.equal(own?.speak, true);
  assert.equal(dev1?.item.title, "[dev] Servis düştü");
  assert.equal(dev1?.item.origin, "dev");
  assert.equal(dev1?.item.urgency, "normal");
  assert.equal(dev1?.speak, undefined);
  assert.equal(dev2?.item.title, "[dev] Yeni araç");
  const stored = await p.store.list();
  const devStored = stored.filter((i) => i.source === "dev");
  assert.deepEqual(devStored.map((i) => i.title).sort(), ["Servis düştü", "Yeni araç"]);
  assert.ok(devStored.every((i) => i.origin === "dev"));
  // The list carries the prefix and origin too.
  const listed = await p.center.list();
  assert.ok(listed.items.filter((i) => i.origin === "dev").every((i) => i.title.startsWith("[dev] ") && !i.title.startsWith("[dev] [dev]")));
  // Keyed: updates its own item (not counted against the cap); a third keyless one is refused.
  assert.deepEqual(await p.handlers.notify({ title: "Servis yine düştü", key: "svc" }), { ok: true });
  const full = await p.handlers.notify({ title: "Bir tane daha" });
  assert.ok(!full.ok && full.code === "rejected" && full.reason === "full");
  // The Pi's own producers are not limited by it.
  assert.equal((await p.center.raise({ source: "service", title: "Pi kendi bildirimi" })).ok, true);
  for (const bad of [{ title: "" }, { title: "[dev]" }, { title: "x", urgency: "urgent" }, { title: "x", source: "backup" }, { title: "x".repeat(201) }, { body: "x" }, { title: "x", key: "" }]) {
    const r = await p.handlers.notify(bad);
    assert.ok(!r.ok && r.code === "bad_request", JSON.stringify(bad));
  }
});

test("notification file: origin is additive; old items load unchanged, an unknown value is dropped", async () => {
  const p = pi();
  await p.center.raise({ source: "backup", title: "Eski" });
  await p.handlers.notify({ title: "Yeni" });
  const file = JSON.parse(readFileSync(join(p.dir, "notifications", "notifications.json"), "utf8")) as { items: Array<Record<string, unknown>> };
  assert.equal(file.items.find((i) => i.title === "Eski")?.origin, undefined);
  assert.equal(file.items.find((i) => i.title === "Yeni")?.origin, "dev");
  // An item with an unknown origin value (a newer Core) is read without it, never quarantined.
  const fs = await import("node:fs");
  file.items[0] = { ...file.items[0], origin: "lab" };
  fs.writeFileSync(join(p.dir, "notifications", "notifications.json"), JSON.stringify({ version: 1, items: file.items }));
  const reread = new NotificationStore({ dir: join(p.dir, "notifications") });
  const items = await reread.list();
  assert.equal(items.length, 2);
  assert.equal(items.find((i) => i.title === "Eski")?.origin, undefined);
  assert.equal(items.find((i) => i.title === "Yeni")?.origin, "dev");
  // RaiseInput: only "dev" is a valid origin.
  assert.deepEqual(await p.store.raise({ source: "test", title: "x", origin: "lab" as unknown as "dev" }), { ok: false, reason: "invalid" });
});

// ---------------------------------------------------------------------------
// Session limits and ordering

test("DevLinkSession: frames applied in order, one result each; rate and queue limits answer busy", async () => {
  const sent: ServerFrame[] = [];
  const order: string[] = [];
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => (release = r));
  let t = 0;
  const s = new DevLinkSession({
    info: { sessionId: "s", device: "devcore" },
    send: (f) => void sent.push(f),
    logger: quiet,
    now: () => t,
    queueMax: 3,
    handlers: {
      write: async (kind) => {
        order.push(kind);
        await gate;
        return { ok: true };
      },
      notify: async () => ({ ok: true }),
    },
  });
  const frame = (id: string) => JSON.stringify({ type: "dev_write", id, kind: "dev_note", payload: { op: "status" } });
  s.receive(frame("a"));
  s.receive(frame("b"));
  s.receive(frame("c"));
  s.receive(frame("d")); // queue full
  s.receive(JSON.stringify({ type: "user_text", id: "u", text: "ışığı kapat" }));
  assert.deepEqual(
    sent.map((f) => (f.type === "error" ? [f.id, f.code] : f.type)),
    [["d", "busy"], ["u", "not_allowed"]],
  );
  release();
  await s.close();
  assert.deepEqual(sent.filter((f) => f.type === "dev_write_result").map((f) => f.type === "dev_write_result" && f.id), ["a", "b", "c"]);
  assert.equal(order.length, 3);

  // Rate: DEV_RATE_MAX frames per window, refused ones count too; the next window takes frames again.
  const sent2: ServerFrame[] = [];
  const s2 = new DevLinkSession({ info: { sessionId: "s2", device: "devcore" }, send: (f) => void sent2.push(f), logger: quiet, now: () => t, handlers: { write: async () => ({ ok: true }), notify: async () => ({ ok: true }) } });
  for (let i = 0; i < DEV_RATE_MAX; i++) s2.receive(JSON.stringify({ type: "ping" }));
  s2.receive(frame("over"));
  const last = sent2.at(-1);
  assert.ok(last?.type === "error" && last.code === "busy" && last.id === "over");
  t += 10_000;
  s2.receive(frame("next"));
  await s2.close();
  assert.ok(sent2.some((f) => f.type === "dev_write_result" && f.id === "next"));
  // Binary frames count against the rate too.
  const sent3: ServerFrame[] = [];
  const s3 = new DevLinkSession({ info: { sessionId: "s3", device: "devcore" }, send: (f) => void sent3.push(f), logger: quiet, now: () => t, handlers: { write: async () => ({ ok: true }), notify: async () => ({ ok: true }) } });
  for (let i = 0; i < DEV_RATE_MAX; i++) s3.receiveBinary();
  assert.ok(sent3.every((f) => f.type === "error" && f.code === "bad_request"));
  s3.receive(frame("after-binary"));
  const b = sent3.at(-1);
  assert.ok(b?.type === "error" && b.code === "busy" && b.id === "after-binary");
  // Closed: nothing more is taken.
  const n = sent2.length;
  s2.receive(frame("late"));
  assert.equal(sent2.length, n);
});

// ---------------------------------------------------------------------------
// Over the server

interface Conn {
  frames: ServerFrame[];
  closed: Promise<number>;
  ws: WebSocket;
  next(pred: (f: ServerFrame) => boolean, what?: string): Promise<ServerFrame>;
}

function connect(url: string, options?: ConstructorParameters<typeof WebSocket>[2]): Promise<Conn> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, options);
    const frames: ServerFrame[] = [];
    const waiters: Array<() => void> = [];
    ws.on("message", (d) => {
      frames.push(JSON.parse(d.toString()) as ServerFrame);
      waiters.splice(0).forEach((w) => w());
    });
    const closed = new Promise<number>((r) => ws.on("close", (code) => r(code)));
    const next = (pred: (f: ServerFrame) => boolean, what = "frame") =>
      new Promise<ServerFrame>((res, rej) => {
        const check = () => {
          const f = frames.find(pred);
          if (f) res(f);
          else waiters.push(check);
        };
        setTimeout(() => rej(new Error(`timeout waiting for ${what}`)), 2000).unref();
        check();
      });
    ws.on("open", () => resolve({ frames, closed, ws, next }));
    ws.on("error", reject);
  });
}

const hello = (token: string, role?: unknown) => JSON.stringify({ type: "hello", protocol: 1, token, client: "core", ...(role !== undefined ? { role } : {}) });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Harness {
  server: CoreServer;
  port: number;
  created: string[];
  devCount: { emit(n: number): void };
  pi: Pi;
}

async function harness(devConfig: DevRoleConfig | undefined, extra: Partial<CoreServerOptions> = {}): Promise<Harness> {
  const p = pi();
  const created: string[] = [];
  const devListeners = new Set<(n: number) => void>();
  const server = createCoreServer({
    tokens: tokens(),
    logger: quiet,
    helloTimeoutMs: 1000,
    features: ["notifications", ...(devConfig?.enabled ? (["dev_role"] as const) : [])],
    devCount: { subscribe: (l) => (devListeners.add(l), () => devListeners.delete(l)) },
    deviceState: { recordCaseBattery: async () => ({ stored: true }) },
    ...(devConfig ? { devRole: new DevRole({ config: devConfig, handlers: p.handlers, logger: quiet }) } : {}),
    // A normal client is attached to the notification center, like a real Session.
    createSession: (info, send) => {
      created.push(info.device);
      const detach = p.center.attach({ sessionId: info.sessionId, device: info.device, speaks: () => false, deliver: send });
      return {
        info,
        handle: async (f: { type: string }) => {
          if (f.type === "ping") send({ type: "pong" });
        },
        drop: async () => detach(),
        close: async () => detach(),
      } as unknown as Session;
    },
    ...extra,
  });
  const { port } = await server.listen(0, "127.0.0.1");
  return { server, port, created, devCount: { emit: (n) => devListeners.forEach((l) => l(n)) }, pi: p };
}

test("server: a role dev hello from the listed device and CORE_AGENT_SOURCE gets welcome only and writes with origin dev; the phone sees [dev]", async () => {
  const h = await harness(config());
  try {
    const phone = await connect(`ws://127.0.0.1:${h.port}/ws`);
    phone.ws.send(hello(PHONE_TOKEN));
    await phone.next((f) => f.type === "state", "phone state");
    const dev = await connect(`ws://127.0.0.1:${h.port}/ws`);
    dev.ws.send(hello(DEV_TOKEN, "dev"));
    const w = await dev.next((f) => f.type === "welcome", "welcome");
    assert.ok(w.type === "welcome" && w.device === "devcore" && w.features?.includes("dev_role"));
    assert.deepEqual(h.created, ["phone"]); // no Session for the write link

    dev.ws.send(JSON.stringify({ type: "dev_notify", id: "n-1", item: { title: "[dev] Yedek alınamadı", body: "geliştirme" } }));
    assert.deepEqual(await dev.next((f) => f.type === "dev_write_result", "result"), { type: "dev_write_result", id: "n-1", ok: true });
    const seen = await phone.next((f) => f.type === "notification", "phone notification");
    assert.ok(seen.type === "notification");
    assert.equal(seen.item.title, "[dev] Yedek alınamadı");
    assert.equal(seen.item.origin, "dev");
    assert.equal(seen.speak, undefined);

    dev.ws.send(JSON.stringify({ type: "dev_write", id: "w-1", kind: "memory_note", payload: { kind: "preference", text: "Kullanıcı çay sever." } }));
    await dev.next((f) => f.type === "dev_write_result" && f.id === "w-1", "w-1");
    assert.deepEqual((await h.pi.memory.entries()).map((e) => e.source.origin), ["dev"]);

    // Everything a client could do is not_allowed, nothing runs.
    for (const f of [
      { type: "user_text", id: "t-1", text: "salon ışığını kapat" },
      { type: "ping" },
      { type: "confirm_response", requestId: "c-1", approved: true },
      { type: "speech_prefs", enabled: true, mode: "audio" },
      { type: "notification_action", id: "q-1", notificationId: "n-0000000000000000", action: "delete" },
      { type: "pc_permission_set", id: "p-1", rowId: "p-0000000000000000", enabled: true },
    ]) {
      dev.ws.send(JSON.stringify(f));
    }
    await sleep(100);
    const errors = dev.frames.filter((f) => f.type === "error");
    assert.equal(errors.length, 6);
    assert.ok(errors.every((f) => f.type === "error" && f.code === "not_allowed"));

    // No broadcast reaches the write link: not the dev badge, not the notification it raised itself.
    h.devCount.emit(3);
    await phone.next((f) => f.type === "dev_count", "phone dev_count");
    await sleep(50);
    const devTypes = new Set(dev.frames.map((f) => f.type));
    assert.deepEqual([...devTypes].sort(), ["dev_write_result", "error", "welcome"]);
    assert.equal(dev.frames.filter((f) => f.type === "welcome").length, 1);

    // A frame over the size limit closes the link; a write sent right after it is not applied.
    dev.ws.send(JSON.stringify({ type: "dev_notify", id: "big", item: { title: "x", body: "y".repeat(70 * 1024) } }));
    dev.ws.send(JSON.stringify({ type: "dev_write", id: "w-late", kind: "memory_note", payload: { kind: "fact", text: "Kullanıcının bir kedisi var." } }));
    assert.equal(await dev.closed, 1009);
    await sleep(50);
    assert.equal((await h.pi.memory.entries()).length, 1);
    assert.equal(dev.frames.some((f) => f.type === "dev_write_result" && f.id === "w-late"), false);
    phone.ws.close();
  } finally {
    await h.server.close();
  }
});

test("server: a write link whose peer answers no ping is dropped, one that answers stays (T82.5)", async () => {
  const h = await harness(config(), { livenessIntervalMs: 40 });
  try {
    const open = async (autoPong: boolean) => {
      const ws = new WebSocket(`ws://127.0.0.1:${h.port}/ws`, { autoPong });
      const closed = new Promise<number>((r) => ws.on("close", (code) => r(code)));
      let pings = 0;
      ws.on("ping", () => pings++);
      ws.on("open", () => ws.send(hello(DEV_TOKEN, "dev")));
      await new Promise((r) => ws.once("message", r)); // welcome
      return { ws, closed, pings: () => pings };
    };
    const live = await open(true);
    while (live.pings() < 4) await sleep(10);
    assert.equal(live.ws.readyState, WebSocket.OPEN);
    live.ws.terminate();
    const dead = await open(false);
    assert.equal(await dead.closed, 1006);
  } finally {
    await h.server.close();
  }
});

test("server: role dev refused (4401) for an unlisted device, another source, the feature off or no devRole; unknown role 4400", async () => {
  const cases: Array<[DevRoleConfig | undefined, string, unknown, number]> = [
    [config(), OTHER_TOKEN, "dev", 4401],
    [config(), PHONE_TOKEN, "dev", 4401],
    [config({ source: "192.0.2.10" }), DEV_TOKEN, "dev", 4401],
    [config({ enabled: false }), DEV_TOKEN, "dev", 4401],
    [undefined, DEV_TOKEN, "dev", 4401],
    [config(), DEV_TOKEN, "admin", 4400],
    [config(), DEV_TOKEN, "DEV", 4400],
    [config(), DEV_TOKEN, 1, 4400],
    [config(), DEV_TOKEN, null, 4400],
    [config(), "wrong-token-wrong-token", "dev", 4401],
  ];
  for (const [cfg, token, role, code] of cases) {
    const h = await harness(cfg);
    try {
      const c = await connect(`ws://127.0.0.1:${h.port}/ws`);
      c.ws.send(hello(token, role));
      const e = await c.next((f) => f.type === "error", "error");
      assert.equal(e.type === "error" && e.code, code === 4401 ? "unauthorized" : "bad_request");
      assert.equal(await c.closed, code, `${String(role)} ${token.slice(0, 5)}`);
      assert.equal(c.frames.some((f) => f.type === "welcome"), false);
      assert.deepEqual(h.created, []);
    } finally {
      await h.server.close();
    }
  }
});

test("server: a write-link device without role is refused (also while the link is off); its bearer token fails on /device/state", async () => {
  for (const cfg of [config(), config({ enabled: false })]) {
    const h = await harness(cfg);
    try {
      const c = await connect(`ws://127.0.0.1:${h.port}/ws`);
      c.ws.send(hello(DEV_TOKEN));
      assert.equal(await c.closed, 4401);
      assert.deepEqual(h.created, []);
      const status = await new Promise<number>((resolve, reject) => {
        const req = request(
          { host: "127.0.0.1", port: h.port, path: "/device/state", method: "POST", headers: { Authorization: `Bearer ${DEV_TOKEN}`, "Content-Type": "application/json" } },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on("error", reject);
        req.end("{}");
      });
      assert.equal(status, 401);
      // Other devices are unchanged.
      const phone = await connect(`ws://127.0.0.1:${h.port}/ws`);
      phone.ws.send(hello(PHONE_TOKEN));
      await phone.next((f) => f.type === "state", "state");
      phone.ws.close();
    } finally {
      await h.server.close();
    }
  }
});

test("server: role dev is refused on the TLS listener even from CORE_AGENT_SOURCE", async () => {
  const h = await harness(config());
  const cert = makeTestCert();
  const uiDir = freshDir();
  try {
    const { port, origin } = await h.server.listenTls({ host: "127.0.0.1", port: 0, cert: Buffer.from(cert.certPem), key: Buffer.from(cert.keyPem), uiDir });
    const c = await connect(`wss://127.0.0.1:${port}/ws`, { headers: { Origin: origin }, rejectUnauthorized: false });
    c.ws.send(hello(DEV_TOKEN, "dev"));
    assert.equal(await c.closed, 4401);
    // The same device on the plain listener is accepted.
    const plain = await connect(`ws://127.0.0.1:${h.port}/ws`);
    plain.ws.send(hello(DEV_TOKEN, "dev"));
    await plain.next((f) => f.type === "welcome", "welcome");
    plain.ws.close();
  } finally {
    await h.server.close();
  }
});
