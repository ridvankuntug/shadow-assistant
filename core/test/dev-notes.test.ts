/** dev-notes store tests (T7.y): one note per kind + tool, counters instead of repeats. */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  capNotes,
  classifyToolError,
  clipCommand,
  DEV_NOTES_FILE,
  DevNotes,
  groupToolChanges,
  INVALID_NAME,
  MAX_COMMAND_CHARS,
  MAX_NOTE_COMMANDS,
  MAX_NOTES,
  MAX_SPOKEN_NAME,
  MAX_UNKNOWN_NAME_NOTES,
  MAX_MISUNDERSTOOD_NOTES,
  MAX_WANDER_TOOLS,
  misunderstoodRef,
  normalizeSpokenName,
  observeNote,
  toolChangeGroupKey,
  toolNoteKey,
  TURN_NOTES_FILE,
  turnNoteKey,
  TurnNotes,
  type CatalogEntry,
  type DevNoteOp,
  type MisunderstoodRecord,
  type TurnNotesFile,
} from "../src/dev-notes.js";

const base = mkdtempSync(join(tmpdir(), "shadow-devnotes-test-"));
after(() => rmSync(base, { recursive: true, force: true }));

let n = 0;
const entry = (name: string, classified = true, level = "write"): CatalogEntry => ({ name, classified, level });

test("first list: unclassified tools and stale exact rules noted; no 'added' flood; catalog stored", async () => {
  const dir = join(base, `d${++n}`);
  const notes = new DevNotes({ dir, now: () => Date.parse("2026-11-03T10:00:00Z") });
  await notes.recordCatalog("ha", [entry("a"), entry("b", false, "confirm")], ["a", "gone_rule"]);
  const f = await notes.read();
  assert.deepEqual(f.catalog, { ha: ["a", "b"] });
  assert.deepEqual(
    f.notes.map((x) => [x.kind, x.tool, x.count]),
    [
      ["new_tool", "b", 1],
      ["rule_unmatched", "gone_rule", 1],
    ],
  );
  assert.equal(f.notes[0]?.message, "yeni araç: sınıflandır");
  assert.equal(f.notes[0]?.level, "confirm");
  // On disk, in the dev-notes folder.
  const disk = JSON.parse(readFileSync(join(dir, DEV_NOTES_FILE), "utf8")) as { version: number };
  assert.equal(disk.version, 1);
});

test("next lists: added and removed tools (a rename shows as both); repeats only bump the counter after touchMs", async () => {
  const dir = join(base, `d${++n}`);
  let now = Date.parse("2026-11-03T10:00:00Z");
  const notes = new DevNotes({ dir, now: () => now, touchMs: 60_000 });
  await notes.recordCatalog("ha", [entry("a"), entry("old_name")]);
  now += 1_000;
  await notes.recordCatalog("ha", [entry("a"), entry("new_name", false, "confirm")]);
  let f = await notes.read();
  assert.deepEqual(
    f.notes.map((x) => `${x.kind}:${x.tool}`).sort(),
    ["new_tool:new_name", "tool_added:new_name", "tool_removed:old_name"],
  );
  assert.deepEqual(f.catalog.ha, ["a", "new_name"]);

  // Same list again inside touchMs: nothing changes, nothing is written.
  const mtime = statSync(join(dir, DEV_NOTES_FILE)).mtimeMs;
  now += 1_000;
  await notes.recordCatalog("ha", [entry("a"), entry("new_name", false, "confirm")]);
  assert.equal(statSync(join(dir, DEV_NOTES_FILE)).mtimeMs, mtime);
  f = await notes.read();
  assert.equal(f.notes.find((x) => x.kind === "new_tool")?.count, 1);

  // After touchMs: count + lastSeen, still one note.
  now += 120_000;
  await notes.recordCatalog("ha", [entry("a"), entry("new_name", false, "confirm")]);
  f = await notes.read();
  const fresh = f.notes.filter((x) => x.kind === "new_tool");
  assert.equal(fresh.length, 1);
  assert.equal(fresh[0]?.count, 2);
  assert.equal(fresh[0]?.lastSeen, new Date(now).toISOString());

  // A fresh instance reads the same file (survives a Core restart).
  const again = new DevNotes({ dir, now: () => now, touchMs: 60_000 });
  assert.deepEqual(await again.read(), f);
});

test("an invalid file is moved aside and a fresh one started; write failures never throw", async () => {
  const dir = join(base, `d${++n}`);
  const notes = new DevNotes({ dir });
  await notes.recordCatalog("ha", [entry("a")]);
  const { writeFileSync } = await import("node:fs");
  writeFileSync(join(dir, DEV_NOTES_FILE), "{ not json");
  const logs: string[] = [];
  const fresh = new DevNotes({ dir, log: (m) => logs.push(m) });
  await fresh.recordCatalog("ha", [entry("a")]);
  assert.deepEqual((await fresh.read()).catalog, { ha: ["a"] });
  assert.ok(logs.some((l) => l.includes("invalid")));

  // dir is a file → mkdir fails → logged, not thrown.
  const blocked = join(base, `d${++n}`);
  writeFileSync(blocked, "x");
  const bad = new DevNotes({ dir: join(blocked, "sub"), log: (m) => logs.push(m) });
  await bad.recordCatalog("ha", [entry("a")]);
  assert.ok(logs.some((l) => l.includes("dev-notes write failed")));
});

// ---------------------------------------------------------------------------
// T7.w.3a: shared helper, status and turns.json

test("tools.json: status ignored keeps counting; fixed reopens on the next observation after statusAt", async () => {
  const dir = join(base, `d${++n}`);
  let now = Date.parse("2026-11-07T10:00:00Z");
  const notes = new DevNotes({ dir, now: () => now, touchMs: 60_000 });
  await notes.recordCatalog("ha", [entry("a"), entry("b", false, "confirm")], ["gone"]);
  assert.equal(await notes.setStatus(toolNoteKey({ kind: "new_tool", service: "ha", tool: "b" }), "fixed"), true);
  assert.equal(await notes.setStatus(toolNoteKey({ kind: "rule_unmatched", service: "ha", tool: "gone" }), "ignored"), true);
  assert.equal(await notes.setStatus(toolNoteKey({ kind: "new_tool", service: "ha", tool: "nope" }), "fixed"), false);
  let f = await notes.read();
  assert.equal(f.notes.find((x) => x.tool === "b")?.status, "fixed");
  assert.equal(f.notes.find((x) => x.tool === "b")?.statusAt, new Date(now).toISOString());
  // On disk too (immediate write), and a fresh instance keeps the fields.
  assert.deepEqual(await new DevNotes({ dir }).read(), f);

  // Same instant as statusAt: not "after", stays fixed.
  await notes.recordCatalog("ha", [entry("a"), entry("b", false, "confirm")], ["gone"]);
  assert.equal((await notes.read()).notes.find((x) => x.tool === "b")?.status, "fixed");

  // Later, still unclassified: open again (even inside touchMs); ignored stays ignored and counts after touchMs.
  now += 120_000;
  await notes.recordCatalog("ha", [entry("a"), entry("b", false, "confirm")], ["gone"]);
  f = await notes.read();
  const b = f.notes.find((x) => x.tool === "b");
  assert.equal(b?.status, undefined);
  assert.equal(b?.statusAt, undefined);
  const gone = f.notes.find((x) => x.tool === "gone");
  assert.equal(gone?.status, "ignored");
  assert.equal(gone?.count, 2);
});

test("T27: a list in which a rule classifies a tool closes its open new_tool note (fixed); ignored stays; reopens if unclassified again", async () => {
  const dir = join(base, `d${++n}`);
  let now = Date.parse("2026-12-10T10:00:00Z");
  const ops: DevNoteOp[] = [];
  const notes = new DevNotes({ dir, now: () => now, touchMs: 60_000 });
  await notes.recordCatalog("ha", [entry("a", false, "confirm"), entry("b", false, "confirm"), entry("c", false, "confirm")]);
  assert.equal(await notes.setStatus(toolNoteKey({ kind: "new_tool", service: "ha", tool: "b" }), "ignored"), true);

  // The rules now classify a and b (services.yaml changed, Core restarted); c is still unclassified.
  now += 1_000;
  await notes.recordCatalog("ha", [entry("a", true, "read"), entry("b", true, "deny"), entry("c", false, "confirm")]);
  let f = await notes.read();
  const note = (tool: string) => f.notes.find((x) => x.kind === "new_tool" && x.tool === tool);
  assert.deepEqual([note("a")?.status, note("a")?.statusAt, note("a")?.level], ["fixed", new Date(now).toISOString(), "read"]);
  assert.equal(note("a")?.count, 1, "closing is not an observation");
  assert.equal(note("b")?.status, "ignored", "an ignored note is left as the user set it");
  assert.equal(note("c")?.status, undefined);
  // Other services' notes are not touched.
  await notes.recordCatalog("other", [entry("a", false, "confirm")]);
  await notes.recordCatalog("ha", [entry("a", true, "read"), entry("b", true, "deny"), entry("c", false, "confirm")]);
  f = await notes.read();
  assert.equal(f.notes.find((x) => x.service === "other" && x.tool === "a")?.status, undefined);
  // The same list again changes nothing (statusAt kept, no write needed).
  const before = JSON.stringify(f);
  await notes.recordCatalog("ha", [entry("a", true, "read"), entry("b", true, "deny"), entry("c", false, "confirm")]);
  assert.equal(JSON.stringify(await notes.read()), before);

  // The rule is removed again: the note opens again on the next list.
  now += 1_000;
  await notes.recordCatalog("ha", [entry("a", false, "confirm"), entry("b", true, "deny"), entry("c", false, "confirm")]);
  f = await notes.read();
  assert.equal(note("a")?.status, undefined);

  // Role dev: the close is applied in memory and forwarded as the catalog op (the Pi applies the same rule).
  const devDir = join(base, `d${++n}`);
  const dev = new DevNotes({ dir: devDir, now: () => now, forward: (op) => ops.push(op) });
  await dev.recordCatalog("ha", [entry("z", false, "confirm")]);
  await dev.recordCatalog("ha", [entry("z", true, "write")]);
  assert.equal((await dev.read()).notes.find((x) => x.tool === "z")?.status, "fixed");
  assert.deepEqual(ops.map((o) => o.op), ["catalog", "catalog"]);
  assert.equal(existsSync(join(devDir, DEV_NOTES_FILE)), false);
});

test("T27: setStatusAll waits for each forwarded status op (at most one pending), skips unchanged notes, reports found", async () => {
  const dir = join(base, `d${++n}`);
  const ops: DevNoteOp[] = [];
  let pending = 0;
  let maxPending = 0;
  const notes = new DevNotes({
    dir,
    forward: (op) => {
      ops.push(op);
      pending++;
      maxPending = Math.max(maxPending, pending);
      return new Promise((res) => setTimeout(() => res(pending--), 2));
    },
  });
  const names = Array.from({ length: 40 }, (_, i) => `t${i}`);
  await notes.recordCatalog("ha", names.map((x) => entry(x)));
  await notes.recordCatalog("ha", [...names, "extra"].map((x) => entry(x)));
  ops.length = 0;
  const keys = names.map((x) => toolNoteKey({ kind: "new_tool", service: "ha", tool: x }));
  // These tools were classified: no new_tool notes; the tool_added note is the only one.
  assert.equal(await notes.setStatusAll(keys, "fixed"), false);
  const addedKey = toolNoteKey({ kind: "tool_added", service: "ha", tool: "extra" });
  assert.equal(await notes.setStatusAll([addedKey, ...keys], "ignored"), true);
  assert.equal(await notes.setStatusAll([addedKey], "ignored"), true, "already set: found, no op");
  assert.deepEqual(ops, [{ op: "status", file: "tools", key: addedKey, status: "ignored" }]);

  // Many changing notes: forwarded one at a time.
  const bulk = new DevNotes({ dir: join(base, `d${++n}`), forward: (op) => { ops.push(op); pending++; maxPending = Math.max(maxPending, pending); return new Promise((res) => setTimeout(() => res(pending--), 1)); } });
  await bulk.recordCatalog("ha", names.map((x) => entry(x, false, "confirm")));
  // The catalog op of the list above is not waited for by recordCatalog: let it settle first.
  while (pending > 0) await new Promise((res) => setTimeout(res, 2));
  ops.length = 0;
  maxPending = 0;
  assert.equal(await bulk.setStatusAll(keys, "fixed"), true);
  assert.equal(ops.length, 40);
  assert.equal(maxPending, 1);
  assert.ok((await bulk.read()).notes.every((x) => x.status === "fixed"));
});

test("T27: groupToolChanges: tool_added / tool_removed per service and local day; others untouched; status open > ignored > fixed", () => {
  const at = (d: string) => new Date(`${d}T12:00:00`).toISOString();
  const mk = (kind: "tool_added" | "tool_removed" | "new_tool", service: string, tool: string, day: string, status?: "ignored" | "fixed") => ({
    kind,
    service,
    tool,
    message: "m",
    count: 2,
    firstSeen: at("2026-12-01"),
    lastSeen: at(day),
    ...(status ? { status, statusAt: at(day) } : {}),
  });
  const notes = [
    mk("tool_added", "ha", "b", "2026-12-10"),
    mk("new_tool", "ha", "b", "2026-12-10"),
    mk("tool_added", "ha", "a", "2026-12-10", "fixed"),
    mk("tool_removed", "ha", "old", "2026-12-10", "ignored"),
    mk("tool_added", "ha", "x", "2026-12-09", "fixed"),
    mk("tool_removed", "ha", "y", "2026-12-09", "ignored"),
    mk("tool_added", "pc", "p", "2026-12-10", "fixed"),
    { ...mk("tool_added", "ha", "bad", "2026-12-10"), lastSeen: "not a time" },
  ];
  const { groups, others } = groupToolChanges(notes);
  assert.deepEqual(others.map((o) => o.kind), ["new_tool"]);
  assert.deepEqual(
    groups.map((g) => [g.key, g.status, g.added, g.removed, g.count, g.message]),
    [
      [toolChangeGroupKey("ha", "2026-12-10"), undefined, ["a", "b"], ["old"], 6, "ha: 2 araç eklendi, 1 araç kayboldu (2026-12-10)"],
      [toolChangeGroupKey("pc", "2026-12-10"), "fixed", ["p"], [], 2, "pc: 1 araç eklendi (2026-12-10)"],
      [toolChangeGroupKey("ha", "2026-12-09"), "ignored", ["x"], ["y"], 4, "ha: 1 araç eklendi, 1 araç kayboldu (2026-12-09)"],
      [toolChangeGroupKey("ha", "?"), undefined, ["bad"], [], 2, "ha: 1 araç eklendi (?)"],
    ],
  );
  assert.equal(groups[0]?.notes.length, 3);
  assert.notEqual(toolChangeGroupKey("ha", "x"), toolNoteKey({ kind: "tool_added", service: "ha", tool: "x" }));
});

test("observeNote / capNotes: touchMs, every-occurrence mode, cap keeps the most recently seen", () => {
  type N = { id: string; count: number; firstSeen: string; lastSeen: string };
  const notes: N[] = [];
  const keyOf = (x: N) => x.id;
  const mk = (id: string) => (stamp: string) => ({ id, count: 1, firstSeen: stamp, lastSeen: stamp });
  assert.equal(observeNote(notes, keyOf, "a", 1_000, mk("a"), 10_000).created, true);
  assert.equal(observeNote(notes, keyOf, "a", 2_000, mk("a"), 10_000).changed, false);
  assert.equal(observeNote(notes, keyOf, "a", 3_000, mk("a")).changed, true);
  assert.equal(notes[0]?.count, 2);
  for (let i = 0; i < 5; i++) observeNote(notes, keyOf, `k${i}`, 10_000 + i, mk(`k${i}`));
  assert.equal(capNotes(notes, 3), true);
  assert.deepEqual(notes.map((x) => x.id), ["k4", "k3", "k2"]);
  assert.equal(capNotes(notes, 3), false);
});

const T0 = Date.parse("2026-11-07T12:00:00Z");

test("turns.json: each kind becomes one note per key, every occurrence counts, lastTurnId follows", async () => {
  const dir = join(base, `d${++n}`);
  let now = T0;
  const turns = new TurnNotes({ dir, now: () => now, coalesceMs: 0 });
  await turns.record({ kind: "missing_capability", reason: "builtin", tool: "Bash", turnId: "t-1" });
  await turns.record({ kind: "missing_capability", reason: "unknown_tool", service: "ha", tool: "mcp__ha__Nope", turnId: "t-2" });
  await turns.record({ kind: "missing_capability", reason: "tier_service", service: "memory", tool: "mcp__memory__save", turnId: "t-3" });
  await turns.record({
    kind: "wandering",
    trigger: "calls",
    tier: 1,
    routeSource: "static",
    routeRule: "light-on",
    tools: ["mcp__ha__b", "mcp__ha__a", "mcp__ha__b", "t3", "t4", "t5", "t6"],
    turnId: "t-4",
  });
  await turns.record({ kind: "tool_error", service: "ha", tool: "mcp__ha__HassTurnOn", errorClass: "error", turnId: "t-5" });
  await turns.record({ kind: "tool_error", service: "ha", tool: "mcp__ha__HassTurnOn", errorClass: "unreachable", turnId: "t-6" });
  await turns.record({ kind: "rule_suspended", ruleId: "lr-1a2b", reason: "name_not_found", turnId: "t-7" });

  let f = await turns.read();
  assert.equal(f.version, 1);
  assert.deepEqual(
    f.notes.map((x) => x.kind),
    ["missing_capability", "missing_capability", "missing_capability", "wandering", "tool_error", "tool_error", "rule_suspended"],
  );
  const wander = f.notes.find((x) => x.kind === "wandering");
  // Sorted, unique, at most MAX_WANDER_TOOLS.
  assert.deepEqual(wander?.tools, ["mcp__ha__a", "mcp__ha__b", "t3", "t4", "t5"]);
  assert.equal(wander?.tools?.length, MAX_WANDER_TOOLS);
  assert.equal(wander?.tier, 1);
  assert.equal(wander?.routeRule, "light-on");
  assert.equal(wander?.trigger, "calls");
  assert.equal(f.notes.find((x) => x.reason === "builtin")?.message, "model kapalı bir yerleşik araç istedi");
  assert.equal(f.notes.find((x) => x.errorClass === "unreachable")?.message, "servise ulaşılamadı");
  for (const x of f.notes) {
    assert.equal(x.count, 1);
    assert.equal(x.firstSeen, new Date(T0).toISOString());
    assert.ok(x.lastTurnId?.startsWith("t-"));
  }

  // Repeats a second later: same notes, count 2, lastSeen / lastTurnId / trigger updated; tool order does not matter.
  now += 1_000;
  await turns.record({ kind: "missing_capability", reason: "builtin", tool: "Bash", turnId: "t-8" });
  await turns.record({
    kind: "wandering",
    trigger: "tool_cap",
    tier: 1,
    routeSource: "static",
    routeRule: "light-on",
    tools: ["t6", "t5", "t4", "t3", "mcp__ha__a", "mcp__ha__b"],
    turnId: "t-9",
  });
  // A different tier is a different wandering note.
  await turns.record({ kind: "wandering", trigger: "calls", tier: 2, routeSource: "default", tools: ["mcp__ha__a"] });
  f = await turns.read();
  assert.equal(f.notes.length, 8);
  const bash = f.notes.find((x) => x.reason === "builtin");
  assert.equal(bash?.count, 2);
  assert.equal(bash?.lastSeen, new Date(now).toISOString());
  assert.equal(bash?.lastTurnId, "t-8");
  const w = f.notes.filter((x) => x.kind === "wandering");
  assert.equal(w[0]?.count, 2);
  assert.equal(w[0]?.trigger, "tool_cap");
  assert.equal(w[0]?.lastTurnId, "t-9");
  assert.equal(w[1]?.lastTurnId, undefined);

  // Invalid enum values are ignored (nothing recorded).
  await turns.record({ kind: "tool_error", service: "ha", tool: "x", errorClass: "boom" as never });
  await turns.record({ kind: "rule_suspended", ruleId: "lr-1", reason: "Has Spaces" });
  await turns.record({ kind: "other" } as never);
  assert.equal((await turns.read()).notes.length, 8);

  // Survives a restart.
  assert.deepEqual(await new TurnNotes({ dir }).read(), f);
  const disk = JSON.parse(readFileSync(join(dir, TURN_NOTES_FILE), "utf8")) as { version: number };
  assert.equal(disk.version, 1);
});

test("turns.json: reopen after fixed, ignored keeps counting without reopening", async () => {
  const dir = join(base, `d${++n}`);
  let now = T0;
  const turns = new TurnNotes({ dir, now: () => now, coalesceMs: 0 });
  const err = { kind: "tool_error", service: "ha", tool: "mcp__ha__HassTurnOn", errorClass: "error" } as const;
  const sus = { kind: "rule_suspended", ruleId: "lr-1", reason: "ambiguous" } as const;
  await turns.record(err);
  await turns.record(sus);
  const [first, second] = (await turns.read()).notes;
  assert.ok(first && second);
  const errKey = turnNoteKey(first);
  const susKey = turnNoteKey(second);
  now += 1_000;
  assert.equal(await turns.setStatus(errKey, "fixed"), true);
  assert.equal(await turns.setStatus(susKey, "ignored"), true);
  assert.equal(await turns.setStatus("nope", "fixed"), false);
  let f = await turns.read();
  assert.equal(f.notes[0]?.status, "fixed");
  assert.equal(f.notes[0]?.statusAt, new Date(now).toISOString());

  now += 1_000;
  await turns.record(err);
  await turns.record(sus);
  f = await turns.read();
  assert.equal(f.notes[0]?.status, undefined);
  assert.equal(f.notes[0]?.statusAt, undefined);
  assert.equal(f.notes[0]?.count, 2);
  assert.equal(f.notes[1]?.status, "ignored");
  assert.equal(f.notes[1]?.count, 2);
});

test("turns.json: writes are coalesced and flushed; a failed write keeps the notes and is retried", async () => {
  const dir = join(base, `d${++n}`);
  const logs: string[] = [];
  const turns = new TurnNotes({ dir, now: () => T0, coalesceMs: 60_000, log: (m) => logs.push(m) });
  const file = join(dir, TURN_NOTES_FILE);
  for (let i = 0; i < 10; i++) await turns.record({ kind: "missing_capability", reason: "builtin", tool: "Bash" });
  // Nothing on disk yet; the in-memory view already has the notes.
  assert.equal(existsSync(file), false);
  assert.equal((await turns.read()).notes[0]?.count, 10);
  await turns.flush();
  assert.equal((JSON.parse(readFileSync(file, "utf8")) as TurnNotesFile).notes[0]?.count, 10);
  // A flush with nothing pending does not write.
  const mtime = statSync(file).mtimeMs;
  await turns.flush();
  assert.equal(statSync(file).mtimeMs, mtime);

  // The timer writes without a flush. Polled up to a generous deadline instead of one fixed
  // sleep (T54): on a busy machine the timer, the write and a rename retry can take longer.
  const quick = new TurnNotes({ dir: join(base, `d${++n}`), now: () => T0, coalesceMs: 20 });
  await quick.record({ kind: "missing_capability", reason: "builtin", tool: "Bash" });
  const deadline = Date.now() + 5_000;
  while (!existsSync(quick.file) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
  assert.equal(existsSync(quick.file), true);

  // Write failure: the target is a directory, so the rename fails. Logged, not thrown; notes kept.
  await turns.record({ kind: "missing_capability", reason: "builtin", tool: "Read" });
  rmSync(file);
  mkdirSync(file);
  await turns.flush();
  assert.ok(logs.some((l) => l.includes("dev-notes (turns) write failed")));
  assert.equal((await turns.read()).notes.length, 2);
  // Next flush retries and succeeds.
  rmSync(file, { recursive: true });
  await turns.flush();
  assert.equal((JSON.parse(readFileSync(file, "utf8")) as TurnNotesFile).notes.length, 2);
});

test("immediate mode: a failed write stays pending and flush() writes it once the disk recovers", async () => {
  const dir = join(base, `d${++n}`);
  const logs: string[] = [];
  const turns = new TurnNotes({ dir, now: () => T0, coalesceMs: 0, log: (m) => logs.push(m) });
  const file = join(dir, TURN_NOTES_FILE);
  await turns.record({ kind: "missing_capability", reason: "builtin", tool: "Bash" });
  rmSync(file);
  mkdirSync(file);
  await turns.record({ kind: "missing_capability", reason: "builtin", tool: "Read" });
  assert.ok(logs.some((l) => l.includes("dev-notes (turns) write failed")));
  rmSync(file, { recursive: true });
  await turns.flush();
  assert.equal((JSON.parse(readFileSync(file, "utf8")) as TurnNotesFile).notes.length, 2);
});

test("turns.json: an invalid file is quarantined; unknown note kinds dropped; cap of MAX_NOTES", async () => {
  const dir = join(base, `d${++n}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, TURN_NOTES_FILE), "{ broken");
  const logs: string[] = [];
  let now = T0;
  const turns = new TurnNotes({ dir, now: () => now, coalesceMs: 0, log: (m) => logs.push(m) });
  await turns.record({ kind: "missing_capability", reason: "builtin", tool: "Bash" });
  assert.ok(logs.some((l) => l.includes("invalid")));
  assert.ok(readdirSync(dir).some((x) => x.startsWith(`${TURN_NOTES_FILE}.corrupt-`)));

  writeFileSync(
    join(dir, TURN_NOTES_FILE),
    JSON.stringify({ version: 1, notes: [{ kind: "future_kind", count: 1, firstSeen: "x", lastSeen: "x" }] }),
  );
  assert.deepEqual((await new TurnNotes({ dir }).read()).notes, []);

  const capped = new TurnNotes({ dir: join(base, `d${++n}`), now: () => now, coalesceMs: 0 });
  for (let i = 0; i < MAX_NOTES + 5; i++) {
    now += 1;
    await capped.record({ kind: "tool_error", service: "ha", tool: `t${i}`, errorClass: "error" });
  }
  const f = await capped.read();
  assert.equal(f.notes.length, MAX_NOTES);
  // The least recently seen (t0…t4) were dropped.
  assert.ok(!f.notes.some((x) => ["t0", "t4"].includes(x.tool ?? "")));
  assert.ok(f.notes.some((x) => x.tool === `t${MAX_NOTES + 4}`));
});

test("turns.json: unknown_name notes have their own cap and never push the other kinds out (T50)", async () => {
  let now = T0;
  const turns = new TurnNotes({ dir: join(base, `d${++n}`), now: () => now, coalesceMs: 0 });
  await turns.record({ kind: "tool_error", service: "ha", tool: "old_error", errorClass: "error" });
  await turns.record({ kind: "rule_suspended", ruleId: "r1", reason: "failures" });
  const names = MAX_NOTES + 10;
  for (let i = 0; i < names; i++) {
    now += 1;
    await turns.record({ kind: "unknown_name", name: `oda ${i}` });
  }
  const f = await turns.read();
  const unknown = f.notes.filter((x) => x.kind === "unknown_name");
  assert.equal(unknown.length, MAX_UNKNOWN_NAME_NOTES);
  // The most recently seen names are kept, the oldest dropped.
  assert.ok(unknown.some((x) => x.name === `oda ${names - 1}`));
  assert.ok(!unknown.some((x) => x.name === "oda 0"));
  // Older notes of other kinds survive.
  assert.ok(f.notes.some((x) => x.kind === "tool_error" && x.tool === "old_error"));
  assert.ok(f.notes.some((x) => x.kind === "rule_suspended"));
  assert.equal(f.notes.length, MAX_UNKNOWN_NAME_NOTES + 2);
  // A name seen again is counted, not re-added, and stays within the cap.
  now += 1;
  await turns.record({ kind: "unknown_name", name: `oda ${names - 1}` });
  const g = await turns.read();
  assert.equal(g.notes.filter((x) => x.kind === "unknown_name").length, MAX_UNKNOWN_NAME_NOTES);
  assert.equal(g.notes.find((x) => x.name === `oda ${names - 1}`)?.count, 2);
});

test("privacy: arguments, user text, entity names and error messages never reach tools.json or turns.json", async () => {
  const dir = join(base, `d${++n}`);
  // Test values only; deliberately not shaped like any real token format.
  const SECRET = "not-a-real-secret-123";
  const TEXT = "salon lambasını yüzde elli yap";
  const ENTITY = "light.salon_lambasi_test";
  const ROOM = "Çalışma Odası Test";
  const ERROR = "Connection refused at http://ha.local:8123/api?token=not-a-real-secret-123";
  const sentinels = [SECRET, TEXT, ENTITY, ROOM, ERROR, "salon", "Çalışma", "8123", "http"];
  const extra = {
    args: { entity_id: ENTITY, name: ROOM, password: SECRET },
    arguments: JSON.stringify({ entity_id: ENTITY, token: SECRET }),
    text: TEXT,
    utterance: TEXT,
    result: { content: [{ type: "text", text: ERROR }] },
    error: ERROR,
    entity: ENTITY,
    area: ROOM,
    url: ERROR,
  };

  const turns = new TurnNotes({ dir, now: () => T0, coalesceMs: 0 });
  // Whitelisted string fields that do not look like identifiers become "?"; a bad turn id is dropped.
  await turns.record({ ...extra, kind: "missing_capability", reason: "unknown_tool", service: ROOM, tool: `${TEXT} ${SECRET}`, turnId: ERROR } as never);
  await turns.record({ ...extra, kind: "missing_capability", reason: "builtin", tool: "Bash", turnId: "t-1" } as never);
  await turns.record({
    ...extra,
    kind: "wandering",
    trigger: "calls",
    tier: 2,
    routeSource: TEXT,
    routeRule: ERROR,
    tools: ["mcp__ha__HassTurnOn", TEXT, ERROR],
  } as never);
  await turns.record({ ...extra, kind: "tool_error", service: "ha", tool: "mcp__ha__HassTurnOn", errorClass: "error" } as never);
  await turns.record({ ...extra, kind: "rule_suspended", ruleId: TEXT, reason: "is_error" } as never);
  await turns.flush();

  const tools = new DevNotes({ dir, now: () => T0 });
  const catalog = [
    { ...extra, name: "a", classified: false, level: "confirm", description: `${TEXT} ${ERROR}`, inputSchema: { entity_id: ENTITY } },
  ] as unknown as CatalogEntry[];
  await tools.recordCatalog("ha", catalog, ["gone"]);

  const turnsRaw = readFileSync(join(dir, TURN_NOTES_FILE), "utf8");
  const toolsRaw = readFileSync(join(dir, DEV_NOTES_FILE), "utf8");
  for (const s of sentinels) {
    assert.ok(!turnsRaw.includes(s), `turns.json must not contain ${JSON.stringify(s)}`);
    assert.ok(!toolsRaw.includes(s), `tools.json must not contain ${JSON.stringify(s)}`);
  }
  // Only known fields per note.
  const allowed = new Set([
    "kind", "reason", "service", "tool", "tier", "routeSource", "routeRule", "tools", "trigger", "errorClass", "ruleId",
    "message", "count", "firstSeen", "lastSeen", "lastTurnId", "status", "statusAt",
  ]);
  const f = JSON.parse(turnsRaw) as TurnNotesFile;
  for (const note of f.notes) {
    for (const k of Object.keys(note)) assert.ok(allowed.has(k), `unexpected field ${k}`);
  }
  assert.equal(f.notes[0]?.tool, INVALID_NAME);
  assert.equal(f.notes[0]?.service, INVALID_NAME);
  assert.equal(f.notes[0]?.lastTurnId, undefined);
  assert.deepEqual(f.notes.find((x) => x.kind === "wandering")?.tools, [INVALID_NAME, "mcp__ha__HassTurnOn"]);
});

// ---------------------------------------------------------------------------
// T7.w.10i / T7.w.10j

test("classifyToolError: one class per observable error text, first match wins, fallback otherwise", () => {
  const cases: Array<[string | undefined, string]> = [
    // timeout (before unreachable: a timed-out call is also a failed call)
    ["call failed: Request timed out", "timeout"],
    ["MCP error -32001: Request timed out", "timeout"],
    ["connect ETIMEDOUT", "timeout"],
    // unreachable (ENOTFOUND is DNS, not a missing target)
    ["The service 'ha' is not reachable right now. Tell the user; do not retry immediately.", "unreachable"],
    ["connect failed: connect ECONNREFUSED", "unreachable"],
    ["getaddrinfo ENOTFOUND ha-host", "unreachable"],
    ["fetch failed", "unreachable"],
    ["HTTP 503 Service Unavailable", "unreachable"],
    // forbidden
    ["Error calling tool: 401 Unauthorized", "forbidden"],
    ["Error calling tool: Forbidden", "forbidden"],
    ["permission denied for this entity", "forbidden"],
    // not_found
    ["Error calling tool: MatchFailedError: no entity matched", "not_found"],
    ["Error calling tool: Entity light.x not found", "not_found"],
    ["Error calling tool: unknown entity", "not_found"],
    ["no_valid_targets", "not_found"],
    // invalid_value
    ["Error calling tool: expected int for dictionary value @ data['brightness']", "invalid_value"],
    ["Error calling tool: value must be at most 100", "invalid_value"],
    ["Invalid arguments for 'save': v: Required", "invalid_value"],
    ["MCP error -32602: Invalid params", "invalid_value"],
    // cancelled: never a tool error
    ["Turn was cancelled.", "cancelled"],
    ["The turn this call belonged to is over; the action was not run.", "cancelled"],
    // a late approval: the tool was never called, so it is no tool error (T50)
    ["The approval came too late to run the action within this tool call's time limit; it was not run. Ask the user again if needed.", "cancelled"],
    // fallback
    ["The tool 'x' failed.", "error"],
    // any JSON-RPC error of the service, whatever the gateway's wording says (T50); a tool name never decides
    ["The service did not accept the call to 'x' (unknown tool or invalid arguments).", "error"],
    ["The service did not accept the call to 'get_timeout' (unknown tool or invalid arguments).", "error"],
    ["Error calling tool: something odd happened", "error"],
    ["", "error"],
    [undefined, "error"],
    // "unexpected" is not "expected"; "cancelled" only as the whole text
    ["unexpected end of data", "error"],
    ["the user cancelled the scene earlier", "error"],
  ];
  for (const [text, want] of cases) assert.equal(classifyToolError(text), want, JSON.stringify(text));
  // A thrown tier-0 call falls back to `unreachable`, but a timeout in its message still wins.
  assert.equal(classifyToolError("call failed: socket closed by peer", "unreachable"), "unreachable");
  assert.equal(classifyToolError("call failed: Request timed out", "unreachable"), "timeout");
  assert.equal(classifyToolError(undefined, "unreachable"), "unreachable");
  // Only the start of a long text is looked at.
  assert.equal(classifyToolError(`${"x".repeat(5_000)} not found`), "error");
});

test("classifyToolError: McpDirectClient's `connect failed:` prefix does not hide an inner 401/403", () => {
  assert.equal(classifyToolError("connect failed: Streamable HTTP error: 401 Unauthorized"), "forbidden");
  assert.equal(classifyToolError("connect failed: HTTP 403"), "forbidden");
  assert.equal(classifyToolError("connect failed: ECONNREFUSED"), "unreachable");
});

test("classifyToolError: a bare number in free text is not an HTTP status; one in context is", () => {
  assert.equal(classifyToolError("value 502 must be at most 255"), "invalid_value");
  assert.equal(classifyToolError("brightness 404 is off"), "error");
  assert.equal(classifyToolError("room 403 something odd"), "error");
  assert.equal(classifyToolError("HTTP 503"), "unreachable");
  assert.equal(classifyToolError("503 Service Unavailable"), "unreachable");
  assert.equal(classifyToolError("status 502"), "unreachable");
  assert.equal(classifyToolError("HTTP/1.1 502"), "unreachable");
  assert.equal(classifyToolError("error 403"), "forbidden");
  assert.equal(classifyToolError("status code: 404"), "not_found");
  assert.equal(classifyToolError("HTTP 422"), "invalid_value");
});

test("unknown_name: one note per normalized spoken name, counted; odd or long names are not recorded", async () => {
  const dir = join(base, `d${++n}`);
  let now = T0;
  const turns = new TurnNotes({ dir, now: () => now, coalesceMs: 0 });
  await turns.record({ kind: "unknown_name", name: "Bahçe", turnId: "t-1" });
  now += 1_000;
  await turns.record({ kind: "unknown_name", name: "  BAHÇE ", turnId: "t-2" });
  await turns.record({ kind: "unknown_name", name: "çalışma  odası", turnId: "t-3" });
  // Turkish lower case: "IŞIK" → "ışık", "İ" → "i".
  await turns.record({ kind: "unknown_name", name: "İKİNCİ IŞIK" });
  for (const bad of ["", "   ", "x".repeat(MAX_SPOKEN_NAME + 1), "bahçe; rm -rf", "<script>", "a\u0000b", "?", 42]) {
    await turns.record({ kind: "unknown_name", name: bad as string });
  }
  const f = await turns.read();
  assert.deepEqual(
    f.notes.map((x) => [x.kind, x.name, x.count, x.lastTurnId ?? null]),
    [
      ["unknown_name", "bahçe", 2, "t-2"],
      ["unknown_name", "çalışma odası", 1, "t-3"],
      ["unknown_name", "ikinci ışık", 1, null],
    ],
  );
  assert.equal(f.notes[0]?.message, "bilinmeyen ad: hızlı yol bu adı bulamadı; HA'da bu ada takma ad eklenebilir");
  assert.equal(turnNoteKey(f.notes[0] as TurnNotesFile["notes"][number]), JSON.stringify(["unknown_name", "bahçe"]));
  // T85: the same note without the Home Assistant hint; the flag itself is not stored.
  await turns.record({ kind: "unknown_name", name: "wow", homeAsked: false });
  const wow = (await turns.read()).notes.find((n) => n.name === "wow");
  assert.equal(wow?.message, "bilinmeyen ad: hızlı yol bu adı bulamadı; komut bir ev cihazı için olmayabilir");
  assert.equal(Object.hasOwn(wow ?? {}, "homeAsked"), false);
  assert.equal(normalizeSpokenName("x".repeat(MAX_SPOKEN_NAME)), "x".repeat(MAX_SPOKEN_NAME));
  assert.equal(normalizeSpokenName("salon-2 'lamba'"), "salon-2 'lamba'");
  // A typographic apostrophe is the same name as the ASCII one.
  assert.equal(normalizeSpokenName("Ayşe’nin odası"), "ayşe'nin odası");
  assert.equal(normalizeSpokenName("salon‘lamba’"), "salon'lamba'");
  const t2 = new TurnNotes({ dir: join(base, `d${++n}`), now: () => T0, coalesceMs: 0 });
  await t2.record({ kind: "unknown_name", name: "Ayşe’nin odası" });
  await t2.record({ kind: "unknown_name", name: "ayşe'nin odası" });
  assert.deepEqual((await t2.read()).notes.map((x) => [x.name, x.count]), [["ayşe'nin odası", 2]]);
  // Status works like any other note.
  assert.ok(await turns.setStatus(JSON.stringify(["unknown_name", "bahçe"]), "fixed"));
});

test("turns.json: a pre-T7.w.10j `unavailable` note is kept as stored; new records use `unreachable`", async () => {
  const dir = join(base, `d${++n}`);
  mkdirSync(dir, { recursive: true });
  const old = { kind: "tool_error", service: "ha", tool: "mcp__ha__HassTurnOn", errorClass: "unavailable", message: "servise ulaşılamadı", count: 4, firstSeen: "2026-11-01T00:00:00.000Z", lastSeen: "2026-11-02T00:00:00.000Z" };
  writeFileSync(join(dir, TURN_NOTES_FILE), JSON.stringify({ version: 1, notes: [old] }));
  const turns = new TurnNotes({ dir, now: () => T0, coalesceMs: 0 });
  await turns.record({ kind: "tool_error", service: "ha", tool: "mcp__ha__HassTurnOn", errorClass: "unreachable" });
  // The old class is no longer accepted as input.
  await turns.record({ kind: "tool_error", service: "ha", tool: "mcp__ha__HassTurnOn", errorClass: "unavailable" as never });
  const f = await turns.read();
  assert.deepEqual(f.notes.map((x) => [x.errorClass, x.count]), [["unavailable", 4], ["unreachable", 1]]);
});

test("privacy: an unknown_name note keeps the normalized name and nothing else of its input", async () => {
  const dir = join(base, `d${++n}`);
  const SECRET = "not-a-real-secret-456";
  const TEXT = "bahçe ışığını aç lütfen";
  const turns = new TurnNotes({ dir, now: () => T0, coalesceMs: 0 });
  await turns.record({ kind: "unknown_name", name: "Bahçe", turnId: "t-1", text: TEXT, error: SECRET, args: { token: SECRET } } as never);
  await turns.flush();
  const raw = readFileSync(join(dir, TURN_NOTES_FILE), "utf8");
  for (const leaked of [SECRET, TEXT, "ışığını", "lütfen"]) assert.ok(!raw.includes(leaked), `turns.json must not contain ${leaked}`);
  const note = (JSON.parse(raw) as TurnNotesFile).notes[0];
  assert.deepEqual(Object.keys(note ?? {}).sort(), ["count", "firstSeen", "kind", "lastSeen", "lastTurnId", "message", "name"]);
});

// ---------------------------------------------------------------------------
// T69: the triggering commands of a turn note

test("clipCommand: one line, at most MAX_COMMAND_CHARS code points with \"…\", empty -> undefined", () => {
  assert.equal(MAX_COMMAND_CHARS, 120);
  assert.equal(clipCommand("  salon\n\tışığını \u0000 aç  "), "salon ışığını aç");
  assert.equal(clipCommand("a".repeat(120)), "a".repeat(120));
  const long = clipCommand("b".repeat(121));
  assert.equal(long, `${"b".repeat(119)}…`);
  assert.equal([...(long ?? "")].length, 120);
  // Code points, not UTF-16 units: an emoji is never cut in half.
  assert.equal(clipCommand("😀".repeat(130)), `${"😀".repeat(119)}…`);
  for (const v of ["", "   \n", undefined, 42, null, {}]) assert.equal(clipCommand(v), undefined);
});

test("commands: newest first, at most MAX_NOTE_COMMANDS, the same command once; `at` is the turn start", async () => {
  const dir = join(base, `d${++n}`);
  let now = T0;
  const turns = new TurnNotes({ dir, now: () => now, coalesceMs: 0 });
  const rec = (text: string, at: number, turnId: string) =>
    turns.record({ kind: "missing_capability", reason: "builtin", tool: "Bash", turnId, command: { text, at } });
  await rec("birinci komut", T0 - 5_000, "t1");
  // Same turn, same command (a second occurrence in that turn): counted, but the command is kept once.
  await rec("birinci komut", T0 - 5_000, "t1");
  now += 60_000;
  await rec("ikinci komut", now - 1_000, "t2");
  await rec("üçüncü komut", now, "t3");
  await rec(`dördüncü ${"x".repeat(200)}`, now + 1, "t4");
  const note = (await turns.read()).notes[0];
  assert.equal(note?.count, 5);
  assert.equal(MAX_NOTE_COMMANDS, 3);
  assert.deepEqual(
    note?.commands?.map((c) => c.text),
    [`dördüncü ${"x".repeat(MAX_COMMAND_CHARS - 1 - "dördüncü ".length)}…`, "üçüncü komut", "ikinci komut"],
  );
  assert.equal(note?.commands?.[2]?.at, new Date(T0 + 60_000 - 1_000).toISOString());
  // Two devices' turns interleaved (A, B, then A again): A is kept once, the newer turn (B) first.
  const mixed = new TurnNotes({ dir: join(base, `d${++n}`), now: () => T0, coalesceMs: 0 });
  const recMixed = (text: string, at: number) => mixed.record({ kind: "tool_error", service: "ha", tool: "x", errorClass: "timeout", command: { text, at } });
  await recMixed("A komutu", T0 - 2_000);
  await recMixed("B komutu", T0 - 1_000);
  await recMixed("A komutu", T0 - 2_000);
  assert.deepEqual((await mixed.read()).notes[0]?.commands?.map((c) => c.text), ["B komutu", "A komutu"]);
  // A record without a command (e.g. over the development link) leaves the list as it is.
  await turns.record({ kind: "missing_capability", reason: "builtin", tool: "Bash" });
  assert.equal((await turns.read()).notes[0]?.commands?.length, 3);
  // An empty or invalid command adds nothing; a missing / invalid time falls back to the record time.
  await turns.record({ kind: "tool_error", service: "ha", tool: "x", errorClass: "timeout", command: { text: "  \n ", at: T0 } });
  await turns.record({ kind: "tool_error", service: "ha", tool: "x", errorClass: "timeout", command: { text: 7 as never, at: T0 } });
  assert.equal((await turns.read()).notes.find((x) => x.kind === "tool_error")?.commands, undefined);
  await turns.record({ kind: "tool_error", service: "ha", tool: "x", errorClass: "timeout", command: { text: "zaman", at: Number.NaN } });
  assert.deepEqual((await turns.read()).notes.find((x) => x.kind === "tool_error")?.commands, [{ text: "zaman", at: new Date(now).toISOString() }]);
});

test("commands: a turns.json without them (pre-T69) loads and gains them; a malformed list is dropped, the note kept", async () => {
  const dir = join(base, `d${++n}`);
  mkdirSync(dir, { recursive: true });
  const old = { kind: "missing_capability", reason: "builtin", tool: "Bash", message: "m", count: 2, firstSeen: "2026-11-01T00:00:00.000Z", lastSeen: "2026-11-02T00:00:00.000Z", lastTurnId: "t9" };
  const broken = { kind: "wandering", tier: 1, routeSource: "default", tools: ["a"], trigger: "calls", message: "m", count: 1, firstSeen: "2026-11-01T00:00:00.000Z", lastSeen: "2026-11-01T00:00:00.000Z", commands: "salon" };
  const mixed = {
    kind: "tool_error", service: "ha", tool: "t", errorClass: "timeout", message: "m", count: 1, firstSeen: "2026-11-01T00:00:00.000Z", lastSeen: "2026-11-03T00:00:00.000Z",
    commands: [
      { text: "geçerli", at: "2026-11-03T00:00:00.000Z" },
      { text: 5, at: "2026-11-02T00:00:00.000Z" },
      { text: "tarihsiz" },
      { text: "kötü tarih", at: "dün" },
      null,
      { text: `uzun ${"y".repeat(300)}`, at: "2026-11-02T00:00:00.000Z" },
      { text: "üçüncü", at: "2026-11-01T00:00:00.000Z" },
      { text: "fazla", at: "2026-11-01T00:00:00.000Z" },
    ],
  };
  const empty = { ...mixed, tool: "u", commands: [] };
  writeFileSync(join(dir, TURN_NOTES_FILE), JSON.stringify({ version: 1, notes: [old, broken, mixed, empty] }));
  const turns = new TurnNotes({ dir, now: () => T0, coalesceMs: 0 });
  const f = await turns.read();
  assert.equal(f.notes.length, 4, "no note is dropped for its commands");
  assert.equal(f.notes[0]?.commands, undefined);
  assert.equal("commands" in (f.notes[1] ?? {}), false);
  assert.deepEqual(f.notes[2]?.commands?.map((c) => c.text), ["geçerli", `uzun ${"y".repeat(MAX_COMMAND_CHARS - 1 - "uzun ".length)}…`, "üçüncü"]);
  assert.equal("commands" in (f.notes[3] ?? {}), false);
  // The old note gains its first command on the next occurrence.
  await turns.record({ kind: "missing_capability", reason: "builtin", tool: "Bash", turnId: "t10", command: { text: "dosyayı oku", at: T0 } });
  const again = (await turns.read()).notes.find((x) => x.kind === "missing_capability");
  assert.equal(again?.count, 3);
  assert.deepEqual(again?.commands, [{ text: "dosyayı oku", at: new Date(T0).toISOString() }]);
});

test("commands: never forwarded over the development link and never logged", async () => {
  const dir = join(base, `d${++n}`);
  const TEXT = "gizli-komut-metni-69";
  const ops: DevNoteOp[] = [];
  const logs: string[] = [];
  const turns = new TurnNotes({ dir, now: () => T0, coalesceMs: 0, forward: (op) => ops.push(op), log: (m) => logs.push(m) });
  await turns.record({ kind: "missing_capability", reason: "builtin", tool: "Bash", turnId: "t1", command: { text: TEXT, at: T0 } });
  assert.equal(ops.length, 1);
  assert.ok(!JSON.stringify(ops).includes(TEXT), "the dev_note op must not carry the command");
  // Role dev: shown in memory (its own Development tab), never written.
  assert.equal((await turns.read()).notes[0]?.commands?.[0]?.text, TEXT);
  assert.equal(existsSync(join(dir, TURN_NOTES_FILE)), false);
  // A failing write logs, but never the command.
  const blocked = join(base, `d${++n}`);
  writeFileSync(blocked, "a file where the directory should be");
  const failing = new TurnNotes({ dir: join(blocked, "sub"), now: () => T0, coalesceMs: 0, log: (m) => logs.push(m) });
  await failing.record({ kind: "missing_capability", reason: "builtin", tool: "Bash", command: { text: TEXT, at: T0 } });
  assert.ok(logs.length > 0, "the failed write is logged");
  assert.ok(logs.every((m) => !m.includes(TEXT)), "no log line holds the command");
});

// ---------------------------------------------------------------------------
// T28.3 misunderstood notes

const flag = (over: Partial<MisunderstoodRecord> = {}): MisunderstoodRecord => ({
  sessionId: "s-1",
  turnId: "t1",
  input: "voice",
  tier: 0,
  routeSource: "static",
  routeRule: "lights_on",
  command: { text: "salonun ışığını aç", at: Date.parse("2026-12-12T08:00:00Z") },
  ...over,
});

test("T28.3: misunderstood: Core-made ref key, input / cause, one command with the original start, no count bump on repeat", async () => {
  const dir = join(base, `d${++n}`);
  let now = Date.parse("2026-12-12T08:00:05Z");
  const turns = new TurnNotes({ dir, now: () => now, coalesceMs: 0 });
  assert.equal(turns.keepsMisunderstood, true);
  assert.equal(await turns.recordMisunderstood(flag()), "created");
  assert.equal(await turns.recordMisunderstood(flag({ sessionId: "s-1", turnId: "t2", input: "text", tier: 2, routeSource: "default", routeRule: undefined })), "created");
  now += 60_000;
  assert.equal(await turns.recordMisunderstood(flag()), "exists");
  const f = await turns.read();
  assert.equal(f.notes.length, 2);
  const voice = f.notes[0]!;
  assert.equal(voice.kind, "misunderstood");
  assert.equal(voice.ref, misunderstoodRef("s-1", "t1"));
  assert.match(voice.ref!, /^[0-9a-f]{16}$/);
  // Same client turn id in another session: another note.
  assert.notEqual(misunderstoodRef("s-2", "t1"), voice.ref);
  assert.equal(voice.input, "voice");
  assert.equal(voice.cause, "unknown");
  assert.equal(voice.causeAt, undefined);
  assert.equal(voice.tier, 0);
  assert.equal(voice.routeSource, "static");
  assert.equal(voice.routeRule, "lights_on");
  assert.equal(voice.message, "yanlış anlaşılan komut (sesli)");
  assert.equal(voice.count, 1);
  assert.equal(voice.lastSeen, "2026-12-12T08:00:05.000Z");
  assert.equal(voice.lastTurnId, "t1");
  assert.deepEqual(voice.commands, [{ text: "salonun ışığını aç", at: "2026-12-12T08:00:00.000Z" }]);
  const text = f.notes[1]!;
  assert.equal(text.input, "text");
  assert.equal(text.cause, "understanding");
  assert.equal(text.message, "yanlış anlaşılan komut (yazılı)");
  assert.equal(text.routeRule, undefined);
  assert.equal(turnNoteKey(voice), JSON.stringify(["misunderstood", voice.ref]));
  // Bad enum values or no text: nothing recorded.
  assert.equal(await turns.recordMisunderstood(flag({ turnId: "t9", input: "audio" as never })), "invalid");
  assert.equal(await turns.recordMisunderstood(flag({ turnId: "t9", tier: 7 as never })), "invalid");
  assert.equal(await turns.recordMisunderstood(flag({ turnId: "t9", command: { text: "  ", at: 1 } })), "invalid");
  assert.equal((await turns.read()).notes.length, 2);
});

test("T28.3: a fixed misunderstood note is not reopened by a repeat flag; setCause keeps status / count / lastSeen", async () => {
  const dir = join(base, `d${++n}`);
  let now = Date.parse("2026-12-12T08:00:05Z");
  const turns = new TurnNotes({ dir, now: () => now, coalesceMs: 0 });
  await turns.recordMisunderstood(flag());
  await turns.recordMisunderstood(flag({ turnId: "t2", input: "text" }));
  const [voice, text] = (await turns.read()).notes;
  const vKey = turnNoteKey(voice!);
  now += 1_000;
  assert.equal(await turns.setStatus(vKey, "fixed"), true);
  now += 60_000;
  assert.equal(await turns.recordMisunderstood(flag()), "exists");
  let v = (await turns.read()).notes[0]!;
  assert.equal(v.status, "fixed");
  assert.equal(v.count, 1);
  now += 1_000;
  assert.equal(await turns.setCause(vKey, "stt"), "ok");
  v = (await turns.read()).notes[0]!;
  assert.equal(v.cause, "stt");
  assert.equal(v.causeAt, new Date(now).toISOString());
  assert.equal(v.status, "fixed");
  assert.equal(v.count, 1);
  assert.equal(v.lastSeen, "2026-12-12T08:00:05.000Z");
  // Same cause again: no-op (causeAt kept); then changed back to understanding.
  const at = v.causeAt;
  now += 1_000;
  assert.equal(await turns.setCause(vKey, "stt"), "ok");
  assert.equal((await turns.read()).notes[0]!.causeAt, at);
  assert.equal(await turns.setCause(vKey, "understanding"), "ok");
  assert.equal((await turns.read()).notes[0]!.cause, "understanding");
  // A text note's cause is fixed; other kinds and unknown keys.
  assert.equal(await turns.setCause(turnNoteKey(text!), "stt"), "not_allowed");
  await turns.record({ kind: "rule_suspended", ruleId: "r1", reason: "is_error" });
  assert.equal(await turns.setCause(turnNoteKey({ kind: "rule_suspended", ruleId: "r1", reason: "is_error" }), "stt"), "not_allowed");
  assert.equal(await turns.setCause(JSON.stringify(["misunderstood", "0000000000000000"]), "stt"), "not_found");
  assert.equal(await turns.setCause(vKey, "unknown" as never), "not_allowed");
});

test("T28.3: misunderstood notes have their own cap of MAX_MISUNDERSTOOD_NOTES and never push other kinds out", async () => {
  const dir = join(base, `d${++n}`);
  let now = Date.parse("2026-12-12T08:00:00Z");
  const turns = new TurnNotes({ dir, now: () => now, coalesceMs: 0 });
  await turns.record({ kind: "rule_suspended", ruleId: "r1", reason: "is_error" });
  for (let i = 0; i < MAX_MISUNDERSTOOD_NOTES + 5; i++) {
    now += 1_000;
    await turns.recordMisunderstood(flag({ turnId: `t${i}` }));
  }
  const f = await turns.read();
  const mis = f.notes.filter((x) => x.kind === "misunderstood");
  assert.equal(mis.length, MAX_MISUNDERSTOOD_NOTES);
  assert.ok(f.notes.some((x) => x.kind === "rule_suspended"));
  // The oldest were dropped.
  assert.ok(!mis.some((x) => x.ref === misunderstoodRef("s-1", "t0")));
  assert.ok(mis.some((x) => x.ref === misunderstoodRef("s-1", `t${MAX_MISUNDERSTOOD_NOTES + 4}`)));
});

test("T28.3: read validation: bad input or ref dropped; unknown cause reads unknown (understanding for text); causeAt only with a set cause", async () => {
  const dir = join(base, `d${++n}`);
  mkdirSync(dir, { recursive: true });
  const c = { count: 1, firstSeen: "2026-12-12T08:00:00.000Z", lastSeen: "2026-12-12T08:00:00.000Z", message: "m" };
  writeFileSync(
    join(dir, TURN_NOTES_FILE),
    JSON.stringify({
      version: 1,
      notes: [
        { ...c, kind: "misunderstood", ref: "aaaaaaaaaaaaaaaa", input: "voice", cause: "weird", causeAt: "2026-12-12T09:00:00.000Z" },
        { ...c, kind: "misunderstood", ref: "bbbbbbbbbbbbbbbb", input: "text", cause: "stt", causeAt: "2026-12-12T09:00:00.000Z" },
        { ...c, kind: "misunderstood", ref: "cccccccccccccccc", input: "voice", cause: "stt", causeAt: "2026-12-12T09:00:00.000Z" },
        { ...c, kind: "misunderstood", ref: "dddddddddddddddd", input: "voice", cause: "understanding", causeAt: "nope" },
        { ...c, kind: "misunderstood", ref: "eeeeeeeeeeeeeeee", input: "phone" },
        { ...c, kind: "misunderstood", input: "voice" },
        { ...c, kind: "misunderstood", ref: "not-hex", input: "voice" },
      ],
    }),
  );
  const f = await new TurnNotes({ dir, coalesceMs: 0 }).read();
  assert.deepEqual(
    f.notes.map((x) => [x.ref, x.input, x.cause, x.causeAt]),
    [
      ["aaaaaaaaaaaaaaaa", "voice", "unknown", undefined],
      ["bbbbbbbbbbbbbbbb", "text", "understanding", undefined],
      ["cccccccccccccccc", "voice", "stt", "2026-12-12T09:00:00.000Z"],
      ["dddddddddddddddd", "voice", "understanding", undefined],
    ],
  );
});

test("T28.3: role dev keeps no misunderstood notes and forwards nothing; setCause is not allowed there", async () => {
  const dir = join(base, `d${++n}`);
  const ops: DevNoteOp[] = [];
  const turns = new TurnNotes({ dir, coalesceMs: 0, forward: (op) => void ops.push(op) });
  assert.equal(turns.keepsMisunderstood, false);
  assert.equal(await turns.recordMisunderstood(flag()), "not_kept");
  assert.equal(await turns.setCause(JSON.stringify(["misunderstood", misunderstoodRef("s-1", "t1")]), "stt"), "not_allowed");
  assert.deepEqual(ops, []);
  assert.deepEqual((await turns.read()).notes, []);
  assert.equal(existsSync(join(dir, TURN_NOTES_FILE)), false);
});

test("T28.3 privacy: a misunderstood note holds enums, ids, the clipped command and nothing else of its input", async () => {
  const dir = join(base, `d${++n}`);
  const SECRET = "not-a-real-secret-123";
  const turns = new TurnNotes({ dir, now: () => T0, coalesceMs: 0 });
  await turns.recordMisunderstood({
    ...flag({ sessionId: `sess-${SECRET}`, routeSource: `bad source ${SECRET}`, routeRule: `rule ${SECRET}` }),
    extra: SECRET,
    text: SECRET,
    reply: SECRET,
  } as never);
  await turns.flush();
  const raw = readFileSync(join(dir, TURN_NOTES_FILE), "utf8");
  assert.ok(!raw.includes(SECRET));
  const allowed = new Set([
    "kind", "ref", "input", "cause", "causeAt", "tier", "routeSource", "routeRule",
    "message", "count", "firstSeen", "lastSeen", "lastTurnId", "commands", "status", "statusAt",
  ]);
  const f = JSON.parse(raw) as TurnNotesFile;
  for (const note of f.notes) for (const k of Object.keys(note)) assert.ok(allowed.has(k), `unexpected field ${k}`);
  assert.equal(f.notes[0]?.routeSource, INVALID_NAME);
  assert.equal(f.notes[0]?.routeRule, INVALID_NAME);
  assert.equal(f.notes[0]?.commands?.length, 1);
});
