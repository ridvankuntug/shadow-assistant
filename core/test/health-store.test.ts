/** Health data on disk (docs/21 D1-D3): merge, blocked time, deletes that survive a crash, lost settings. All values are invented. */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseRecord } from "../src/health/record.js";
import { HealthStore, type HealthStoreOptions, type HealthUpload, type UploadCounts } from "../src/health/store.js";
import { HEALTH_TYPES, healthType } from "../src/health/types.js";

const base = mkdtempSync(join(tmpdir(), "shadow-health-store-test-"));
after(() => rmSync(base, { recursive: true, force: true }));
let counter = 0;

const H = 3_600_000;
const D = 24 * H;
/** 2026-03-15 12:00 in Istanbul. */
const NOON = Date.UTC(2026, 2, 15, 9);
type Json = Record<string, unknown>;

interface Setup {
  dir: string;
  logs: string[];
  clock: { now: number };
  open(o?: Partial<HealthStoreOptions>): Promise<HealthStore>;
}
function setup(): Setup {
  const dir = join(base, `d${++counter}`, "health");
  const logs: string[] = [];
  const clock = { now: NOON + 30 * D };
  return {
    dir,
    logs,
    clock,
    open: async (o = {}) => {
      const store = new HealthStore({ dir, managers: ["phone"], now: () => clock.now, log: (m) => logs.push(m), retryDelaysMs: [], ...o });
      await store.load();
      return store;
    },
  };
}
const rec = (id: string, start: number, o: Json = {}): Json => ({ id, start, end: start + 60_000, offset: 180, app: "com.example.app", modified: start + H, values: { count: 10 }, ...o });
const send = async (s: HealthStore, type: string, o: Partial<HealthUpload>): Promise<UploadCounts> => {
  const r = await s.upload({ type, records: [], deleted: [], days: {}, ...o });
  assert.notEqual(r, "type_off");
  return r as UploadCounts;
};
const counts = (stored: number, removed = 0, refused = 0, invalid = 0): UploadCounts => ({ stored, removed, refused, invalid });
const json = (dir: string, path: string): { records: Record<string, Json>; days: Json } & Json => JSON.parse(readFileSync(join(dir, path), "utf8"));
const ls = (dir: string, type: string): string[] => (existsSync(join(dir, type)) ? readdirSync(join(dir, type)).sort() : []);
/** Every file of the folder with its content and write time. */
const snapshot = (dir: string): unknown =>
  readdirSync(dir, { recursive: true }).map(String).sort().filter((f) => statSync(join(dir, f)).isFile()).map((f) => [f, statSync(join(dir, f)).mtimeMs, readFileSync(join(dir, f), "utf8")]);

test("the table is the one of docs/21 D1: ids, labels, groups, day rule, busy types", () => {
  const doc = readFileSync(fileURLToPath(new URL("../../docs/21-health-data.md", import.meta.url)), "utf8");
  let group = "";
  const rows: string[] = [];
  for (const line of doc.slice(doc.indexOf("## D1"), doc.indexOf("Group **Tıbbi")).split("\n")) {
    group = /^\| \*\*(.+?)\*\* \|/.exec(line)?.[1] ?? group;
    const m = /^\| `(\w+)`(\*?) \| (.+)$/.exec(line);
    if (m) {
      const cells = (m[3] as string).split(" | ");
      rows.push([m[1], m[2] ? "busy" : "", cells[0], group, (cells[5] as string).split(" ")[0]?.replace(/^-$/, "none")].join("|"));
    }
  }
  assert.deepEqual(HEALTH_TYPES.filter((t) => !t.medical).map((t) => [t.id, t.busy ? "busy" : "", t.label, t.group, t.day].join("|")), rows);
  assert.equal(HEALTH_TYPES.length, 57);
  assert.equal(new Set(HEALTH_TYPES.map((t) => t.id)).size, 57);
  for (const t of HEALTH_TYPES) assert.match(t.id, /^[a-z][a-z0-9_]*$/);
  for (const [, id, label] of doc.slice(doc.indexOf("Group **Tıbbi"), doc.indexOf("57 types")).matchAll(/`(medical_\w+)`\s*\(([^)]+)\)/g)) {
    assert.equal(healthType(id)?.label, (label as string).replace(/\s+/g, " "));
  }
});

test("a record goes into the file of its day; ten days for a busy type, a month for another", async () => {
  const t = setup();
  const s = await t.open();
  assert.deepEqual(await send(s, "steps", { records: [rec("a", NOON)], days: { "2026-03-15": { count: 100 } } }), counts(2));
  assert.deepEqual(json(t.dir, "steps/2026-03-1.json"), {
    v: 1,
    records: { a: { start: NOON, modified: NOON + H, end: NOON + 60_000, offset: 180, app: "com.example.app", values: { count: 10 } } },
    days: { "2026-03-15": { count: 100 } },
  });
  // 00:30 in Istanbul is still the day before in UTC; the record's own offset wins.
  await send(s, "weight", { records: [rec("w1", Date.UTC(2026, 1, 28, 21, 30), { offset: undefined }), rec("w2", Date.UTC(2026, 1, 28, 21, 30), { offset: 0 })] });
  assert.deepEqual(ls(t.dir, "weight"), ["2026-02.json", "2026-03.json"]);
  // A night belongs to the morning, also over a month's end.
  await send(s, "sleep", { records: [rec("n", Date.UTC(2026, 2, 31, 20), { end: Date.UTC(2026, 3, 1, 4) })] });
  assert.deepEqual(ls(t.dir, "sleep"), ["2026-04.json"]);
  assert.equal(s.list().find((i) => i.typeId === "sleep")?.last, "2026-04-01");
});

test("a repeated request writes nothing: no file, no dirty month", async () => {
  const t = setup();
  const s = await t.open();
  const steps = { records: [rec("a", NOON), rec("b", NOON + H)], days: { "2026-03-15": { count: 100 } }, window: { from: NOON - D, to: NOON + D } };
  const fhir = JSON.stringify({ effectiveDateTime: "2026-03-01" });
  await send(s, "steps", steps);
  await send(s, "medical_labs", { records: [{ id: "x", modified: NOON, text: { fhir } }] });
  const before = snapshot(t.dir);
  // The same record with its keys in another order.
  assert.deepEqual(await send(s, "steps", { ...steps, records: [rec("a", NOON), Object.fromEntries(Object.entries(rec("b", NOON + H)).reverse())] }), counts(0));
  // A medical record's `modified` is only the time of reading.
  assert.deepEqual(await send(s, "medical_labs", { records: [{ id: "x", modified: NOON + D, text: { fhir } }] }), counts(0));
  assert.deepEqual(snapshot(t.dir), before);
  const again = await t.open();
  assert.deepEqual(await send(again, "steps", steps), counts(0));
  assert.deepEqual(snapshot(t.dir), before);
});

test("an update replaces, an older copy does not, and one that moves to another file leaves nothing behind", async () => {
  const t = setup();
  await send(await t.open(), "steps", { records: [rec("a", NOON)], days: { "2026-03-15": { count: 100 } } });
  const s = await t.open(); // the id map comes from the files
  assert.deepEqual(await send(s, "steps", { records: [rec("a", NOON, { modified: NOON, values: { count: 1 } })] }), counts(0));
  assert.deepEqual(await send(s, "steps", { records: [rec("a", NOON, { modified: NOON + 2 * H, values: { count: 20 } })] }), counts(1));
  assert.deepEqual(json(t.dir, "steps/2026-03-1.json").records.a?.values, { count: 20 });
  assert.deepEqual(await send(s, "steps", { records: [rec("a", NOON + 10 * D, { modified: NOON + 11 * D })] }), counts(1));
  // The old day's aggregate went with its record, and the empty file with both.
  assert.deepEqual(ls(t.dir, "steps"), ["2026-03-2.json"]);
  // A late, older copy of another file's day is left out.
  assert.deepEqual(await send(s, "steps", { records: [rec("a", NOON, { modified: NOON + 3 * H })] }), counts(0));
  assert.deepEqual(ls(t.dir, "steps"), ["2026-03-2.json"]);
  assert.deepEqual(json(t.dir, "state.json").dirty, ["2026-03"]);
});

test("a move inside one file drops the old day's aggregate; one sent with it is taken", async () => {
  const t = setup();
  const s = await t.open();
  await send(s, "floors", { records: [rec("a", NOON)], days: { "2026-03-15": { floors: 3 }, "2026-03-16": { floors: 1 } } });
  await send(s, "floors", { records: [rec("a", NOON + D, { modified: NOON + 2 * D })], days: { "2026-03-16": { floors: 4 } } });
  assert.deepEqual(json(t.dir, "floors/2026-03.json").days, { "2026-03-16": { floors: 4 } });
});

test("deleted by id, also after a restart; the last day follows", async () => {
  const t = setup();
  await send(await t.open(), "weight", { records: [rec("a", NOON), rec("b", NOON + 40 * D)] });
  const s = await t.open();
  const last = () => s.list().find((i) => i.typeId === "weight")?.last;
  assert.equal(last(), "2026-04-24");
  assert.deepEqual(await send(s, "weight", { deleted: ["b", "never-seen"] }), counts(0, 1));
  assert.deepEqual([last(), ls(t.dir, "weight")], ["2026-03-15", ["2026-03.json"]]);
  // In one request the delete wins over the record.
  assert.deepEqual(await send(s, "weight", { records: [rec("a", NOON, { modified: NOON + D })], deleted: ["a"] }), counts(0, 1));
  assert.deepEqual([last(), ls(t.dir, "weight")], [undefined, []]);
});

test("a window removes what is not listed, by start, with both edges; also an empty one", async () => {
  const t = setup();
  const s = await t.open();
  const ids = () => ls(t.dir, "steps").flatMap((f) => Object.keys(json(t.dir, `steps/${f}`).records)).sort();
  await send(s, "steps", { records: [0, 1, 2, 3].map((i) => rec(`r${i}`, NOON + i * D)), days: { "2026-03-16": { count: 5 }, "2026-03-17": { count: 6 } } });
  // r2 is listed but bad, so it stays; r3 starts at `to`, which is outside.
  assert.deepEqual(await send(s, "steps", { records: [{ id: "r2", start: "x" }], window: { from: NOON + D, to: NOON + 3 * D } }), counts(0, 1, 0, 1));
  assert.deepEqual(ids(), ["r0", "r2", "r3"]);
  assert.deepEqual(json(t.dir, "steps/2026-03-1.json").days, { "2026-03-17": { count: 6 } });
  assert.deepEqual(await send(s, "steps", { window: { from: NOON + 1, to: null } }), counts(0, 2));
  assert.deepEqual(ids(), ["r0"]);
  // Session types are filed by their end: the night that starts in March lies in April's file.
  await send(s, "sleep", { records: [rec("n", Date.UTC(2026, 2, 31, 20), { end: Date.UTC(2026, 3, 1, 4) })] });
  assert.deepEqual(await send(s, "sleep", { window: { from: Date.UTC(2026, 2, 31), to: Date.UTC(2026, 2, 31, 21) } }), counts(0, 1));
});

test("switched off: refused by measurement time, before, inside and across the edge", async () => {
  const t = setup();
  const s = await t.open();
  t.clock.now = NOON;
  assert.deepEqual(await s.set("phone", "sleep", false), { ok: true, changed: true });
  assert.deepEqual(await s.set("phone", "sleep", false), { ok: true, changed: false });
  assert.equal(await s.upload({ type: "sleep", records: [], deleted: [], days: {} }), "type_off");
  assert.equal(await s.upload({ type: "__proto__", records: [], deleted: [], days: {} }), "type_off");
  t.clock.now = NOON + 10 * H;
  assert.deepEqual(await s.set("phone", "sleep", true), { ok: true, changed: true });
  assert.deepEqual(json(t.dir, "settings.json").types, { sleep: { blocked: [[NOON, NOON + 10 * H]] } });
  const at = (id: string, from: number, to: number) => rec(id, NOON + from * H, { end: NOON + to * H, modified: NOON + 20 * H });
  assert.deepEqual(await send(s, "sleep", { records: [at("before", -8, -1), at("over", -1, 1), at("in", 2, 3), at("out", 9, 12), at("after", 11, 12)] }), counts(2, 0, 3));
  assert.deepEqual(Object.keys(json(t.dir, "sleep/2026-03.json").records), ["before", "after"]);
  // Planned for later: counts as measured when it was written.
  await s.set("phone", "planned_exercise", false);
  t.clock.now += H;
  await s.set("phone", "planned_exercise", true);
  const plan = (id: string, modified: number) => rec(id, NOON + 5 * D, { modified });
  assert.deepEqual(await send(s, "planned_exercise", { records: [plan("p1", NOON + 10.5 * H), plan("p2", NOON + 12 * H)] }), counts(1, 0, 1));
});

test("more than 100 switch intervals: the two oldest become one", async () => {
  const t = setup();
  const s = await t.open();
  for (let i = 0; i < 101; i++) {
    t.clock.now = NOON + i * H;
    await s.set("phone", "steps", false);
    t.clock.now += 1000;
    await s.set("phone", "steps", true);
  }
  const { blocked } = (json(t.dir, "settings.json").types as Record<string, { blocked: unknown[] }>).steps as { blocked: unknown[] };
  assert.deepEqual([blocked.length, blocked[0]], [100, [NOON, NOON + H + 1000]]);
});

test("geçmişi sil: the folder goes, its months are dirty, late old data stays out, new data comes in", async () => {
  const t = setup();
  const s = await t.open();
  await send(s, "weight", { records: [rec("a", NOON), rec("b", NOON - 40 * D)] });
  await send(s, "medical_labs", { records: [{ id: "u", modified: NOON, text: { fhir: "{}" } }] });
  writeFileSync(join(t.dir, "weight", "2025-01.json.corrupt-1"), "{");
  writeFileSync(join(t.dir, "state.json"), JSON.stringify({ v: 1, last: { weight: "2026-03-15" }, dirty: [] }));
  const s2 = await t.open();
  const cut = (t.clock.now = NOON + D);
  assert.deepEqual(await s2.remove("phone", "weight"), { ok: true, changed: true });
  assert.equal(existsSync(join(t.dir, "weight")), false);
  assert.deepEqual(json(t.dir, "state.json"), { v: 1, last: {}, dirty: ["2025-01", "2026-02", "2026-03"] });
  assert.deepEqual(json(t.dir, "settings.json").types, { weight: { blocked: [[0, cut]] } });
  assert.deepEqual(s2.status().since, { weight: cut });
  assert.deepEqual(await send(s2, "weight", { records: [rec("a", NOON), rec("late", NOON - D, { modified: cut + D }), rec("new", cut + H)] }), counts(1, 0, 2));
  // An undated medical record can never be told from an old one.
  await s2.remove("phone", "medical_labs");
  assert.deepEqual(await send(s2, "medical_labs", { records: [{ id: "u2", modified: cut + D, text: { fhir: "{}" } }] }), counts(0, 0, 1));
  // Nor can one with a future date: every reading makes it look newly written.
  const visit = (id: string) => ({ id, modified: cut + D, text: { fhir: JSON.stringify({ period: { start: "2027-01-20" } }) } });
  assert.deepEqual(await send(s2, "medical_visits", { records: [visit("v")] }), counts(1));
  await s2.remove("phone", "medical_visits");
  assert.deepEqual(await send(s2, "medical_visits", { records: [visit("v")] }), counts(0, 0, 1));
  // Read at 01:00: today's date without a time is 03:00 in Istanbul, still to come but no plan. A visit in two days is one.
  t.clock.now = Date.UTC(2026, 2, 19, 21, 30);
  await s2.remove("phone", "medical_labs");
  const dated = (id: string, day: string) => ({ id, modified: Date.UTC(2026, 2, 19, 22), text: { fhir: JSON.stringify({ effectiveDateTime: day }) } });
  assert.deepEqual(await send(s2, "medical_labs", { records: [dated("today", "2026-03-20"), dated("before", "2026-03-19"), dated("visit", "2026-03-21")] }), counts(1, 0, 2));
  // Off stays off.
  await s2.set("phone", "steps", false);
  await s2.remove("phone", "steps");
  assert.deepEqual((json(t.dir, "settings.json").types as Json).steps, { blocked: [[0, null]] });
});

test("a delete cut after any step is finished by the next start, or by the next upload", async () => {
  // Step n fails: 1 = the mark, 2 = state.json, 3 = the folder, 4 = the mark's removal.
  for (const step of [1, 2, 3, 4]) {
    for (const next of ["start", "upload"] as const) {
      const t = setup();
      await send(await t.open(), "weight", { records: [rec("a", NOON)] });
      let n = 0;
      let broken = true;
      const fail = () => {
        if (broken && ++n >= step) throw Object.assign(new Error("cut"), { code: "EIO" });
      };
      const fs = await import("node:fs/promises");
      const s = await t.open({
        fs: {
          mkdir: (p, o) => fs.mkdir(p, o),
          open: (p, f, m) => fs.open(p, f, m),
          rename: async (a, b) => (fail(), fs.rename(a, b)),
          unlink: (p) => fs.unlink(p),
          readFile: (p, e) => fs.readFile(p, e),
          readdir: (p) => fs.readdir(p),
        },
        remove: async (p) => (fail(), fs.rm(p, { recursive: true, force: true })),
      });
      t.clock.now = NOON + D;
      assert.deepEqual(await s.remove("phone", "weight"), { ok: false, code: "internal" }, `step ${step}`);
      if (step === 1) {
        assert.equal(existsSync(join(t.dir, "weight/2026-03.json")), true, "nothing was marked, nothing is gone");
        assert.equal((await s.days("weight", "2026-03-01", "2026-03-31")).size, 1);
        continue;
      }
      // Marked: it already reads as empty.
      assert.equal(s.list().find((i) => i.typeId === "weight")?.last, undefined);
      assert.equal((await s.days("weight", "2026-03-01", "2026-03-31")).size, 0);
      if (next === "upload") await assert.rejects(send(s, "weight", { records: [rec("b", NOON + 2 * D)] }));
      broken = false;
      const after = next === "start" ? await t.open() : s;
      if (next === "upload") await send(after, "weight", { records: [rec("b", NOON + 2 * D)] });
      assert.deepEqual(ls(t.dir, "weight"), next === "upload" ? ["2026-03.json"] : [], `step ${step}`);
      if (next === "upload") assert.deepEqual(Object.keys(json(t.dir, "weight/2026-03.json").records), ["b"]);
      assert.deepEqual(json(t.dir, "settings.json").types, { weight: { blocked: [[0, NOON + D]] } });
      assert.deepEqual(json(t.dir, "state.json").dirty, ["2026-03"]);
    }
  }
});

test("lost settings switch nothing on: corrupt, missing, or only the state left", async () => {
  const spoil: Array<(dir: string) => void> = [
    (dir) => writeFileSync(join(dir, "settings.json"), "{oops"),
    (dir) => writeFileSync(join(dir, "settings.json"), JSON.stringify({ v: 1, epoch: "e", types: { steps: { blocked: [[5, null], [6, 7]] } } })),
    (dir) => rmSync(join(dir, "settings.json")),
    (dir) => (rmSync(join(dir, "settings.json")), rmSync(join(dir, "weight"), { recursive: true })),
    // Moved aside by a start that was cut before it wrote the new file.
    (dir) => (rmSync(dir, { recursive: true }), mkdirSync(dir), writeFileSync(join(dir, "settings.json.corrupt-1"), "{")),
  ];
  for (const [i, f] of spoil.entries()) {
    const t = setup();
    const first = await t.open();
    assert.equal(first.status().on.length, 57, "a first start has everything on");
    await send(first, "weight", { records: [rec("a", NOON)] });
    f(t.dir);
    const s = await t.open();
    assert.deepEqual([s.available, s.status().on], [true, []], `case ${i}`);
    assert.notEqual(s.status().epoch, first.status().epoch);
    assert.ok(s.list().every((x) => !x.enabled));
    assert.equal(t.logs.filter((l) => l.includes("every type is off")).length, 1);
    assert.deepEqual((await t.open()).status(), s.status(), "and it stays so");
    // On again: from now on only.
    await s.set("phone", "weight", true);
    assert.deepEqual(s.status().since, { weight: t.clock.now });
  }
});

test("files that cannot be read: not available, nothing written or answered", async () => {
  for (const file of ["settings.json", "state.json"]) {
    const t = setup();
    mkdirSync(join(t.dir, file), { recursive: true });
    if (file === "state.json") writeFileSync(join(t.dir, "settings.json"), JSON.stringify({ v: 1, epoch: "e", types: {} }));
    const before = readdirSync(t.dir);
    const s = await t.open();
    assert.equal(s.available, false);
    assert.throws(() => s.status(), { name: "HealthUnavailableError" });
    await assert.rejects(s.upload({ type: "steps", records: [], deleted: [], days: {} }), { name: "HealthUnavailableError" });
    await assert.rejects(s.done("phone", false), { name: "HealthUnavailableError" });
    assert.deepEqual(await s.set("phone", "steps", false), { ok: false, code: "internal" });
    assert.deepEqual(readdirSync(t.dir), before);
  }
});

test("a lost state is built again from the files, with every month dirty; sync info survives a restart", async () => {
  const t = setup();
  const s = await t.open();
  await send(s, "weight", { records: [rec("a", NOON), rec("b", NOON - 40 * D)] });
  await s.done("phone", true);
  assert.deepEqual((await t.open()).sync, { at: t.clock.now, device: "phone", backfill: true });
  writeFileSync(join(t.dir, "state.json"), "[]");
  const again = await t.open();
  assert.equal(again.list().find((i) => i.typeId === "weight")?.last, "2026-03-15");
  assert.deepEqual(json(t.dir, "state.json"), { v: 1, last: { weight: "2026-03-15" }, dirty: ["2026-02", "2026-03"] });
});

test("bad records are left out and counted; hostile keys reach no object and no path", async () => {
  const t = setup();
  const s = await t.open();
  const good = rec("good", NOON);
  const hostile = JSON.parse('{"__proto__":{"count":1},"constructor":{"count":1},"2026-13-01":{"count":1},"2026-02-30":{"count":1},"../2026-03":{"count":1},"2026-03-15":{"__proto__":1},"2026-03-16":{},"2026-03-17":{"count":"1"}}') as Json;
  const bad: unknown[] = [
    null, 5, [], {},
    { ...good, id: "" }, { ...good, id: "x".repeat(301) }, { ...good, id: 7 }, { ...good, id: "__proto__" }, { ...good, id: "constructor" },
    { ...good, start: -1 }, { ...good, start: 1.5 }, { ...good, start: undefined }, { ...good, start: Date.UTC(2100, 0, 1), end: undefined },
    { ...good, end: NOON - 1 }, { ...good, modified: undefined }, { ...good, offset: 1081 }, { ...good, offset: 1.5 },
    { ...good, app: "x".repeat(201) }, { ...good, app: "../x y" },
    { ...good, values: { Count: 1 } }, { ...good, values: { count: null } }, { ...good, values: { count: "1" } }, { ...good, values: { valueOf: 1 } },
    { ...good, values: JSON.parse('{"__proto__":1}') as Json }, { ...good, values: [1] },
    { ...good, values: Object.fromEntries(Array.from({ length: 61 }, (_, i) => [`k${i}`, i])) },
    { ...good, text: { title: "x".repeat(2001) } }, { ...good, text: { notes: 3 } },
  ];
  assert.deepEqual(await send(s, "steps", { records: [...bad, good], days: hostile }), counts(1, 0, 0, bad.length + Object.keys(hostile).length));
  assert.deepEqual(Object.keys(json(t.dir, "steps/2026-03-1.json").records), ["good"]);
  assert.deepEqual(readdirSync(t.dir).sort(), ["settings.json", "state.json", "steps"]);
  assert.equal(({} as Json).count, undefined);
  // Series: the row limits, and only the names of the type.
  const hr = healthType("heart_rate");
  assert.ok(hr);
  const series = (x: unknown) => parseRecord(hr, { ...good, series: x })?.record.series;
  assert.deepEqual(series({ samples: [[0, 60], [60, null]], points: [[0, 1, 2]] }), { samples: [[0, 60], [60, null]] });
  for (const x of [[[]], [[1, 2, 3, 4, 5, 6, 7, 8, 9]], [["1"]], [1], Array.from({ length: 1001 }, () => [0, 1])]) assert.equal(parseRecord(hr, { ...good, series: { samples: x } }), undefined);
  // Null in an optional field = absent; unknown fields go.
  assert.deepEqual(parseRecord(hr, { id: "n", start: 5, modified: 6, end: null, offset: null, app: null, values: null, series: null, text: null, extra: 1 }), { id: "n", record: { start: 5, modified: 6 } });
});

test("travelling: the aggregate of a day that touches a blocked time in any zone is refused", async () => {
  const t = setup();
  const s = await t.open();
  // 18:00-18:30 on the 15th in New York is already the 16th in Istanbul.
  t.clock.now = Date.UTC(2026, 2, 15, 22);
  await s.set("phone", "steps", false);
  t.clock.now += H / 2;
  await s.set("phone", "steps", true);
  const walked = rec("r", Date.UTC(2026, 2, 15, 22, 10), { offset: -240 });
  assert.deepEqual(await send(s, "steps", { records: [walked], days: { "2026-03-15": { count: 999 }, "2026-03-13": { count: 5 } } }), counts(1, 0, 2));
  assert.deepEqual([...(await s.days("steps", "2026-03-01", "2026-03-31")).keys()], ["2026-03-13"]);
});

test("undated records have no last day; an invalid data file is logged by its type only", async () => {
  const t = setup();
  const s = await t.open();
  await send(s, "medical_personal", { records: [{ id: "u", modified: NOON }] });
  assert.equal(s.list().find((i) => i.typeId === "medical_personal")?.last, undefined);
  mkdirSync(join(t.dir, "weight"));
  writeFileSync(join(t.dir, "weight", "2026-03.json"), "{");
  assert.equal((await s.days("weight", "2026-03-01", "2026-03-31")).size, 0);
  assert.deepEqual(t.logs, ["[shadow-core] health: invalid weight file (invalid_json) moved aside"]);
});

test("day values: only for -hc types, stats need avg, min and max", async () => {
  const t = setup();
  const s = await t.open();
  assert.deepEqual(await send(s, "weight", { days: { "2026-03-15": { kg: 1 } } }), counts(0));
  assert.deepEqual(await send(s, "heart_rate", { days: { "2026-03-15": { avg: 60, min: 50, max: 90, n: 3 }, "2026-03-16": { avg: 60 } } }), counts(1, 0, 0, 1));
  assert.deepEqual(json(t.dir, "heart_rate/2026-03-1.json").days, { "2026-03-15": { avg: 60, min: 50, max: 90 } });
  assert.equal(s.list().find((i) => i.typeId === "heart_rate")?.last, "2026-03-15");
});

test("the start of a medical record comes from the document", () => {
  const type = healthType("medical_labs");
  assert.ok(type);
  const start = (doc: unknown, extra: Json = {}) => parseRecord(type, { id: "m", modified: NOON, ...extra, text: { fhir: typeof doc === "string" ? doc : JSON.stringify(doc) } })?.record.start;
  assert.equal(start({ issued: "2026-01-01T00:00:00Z", effectiveDateTime: "2025-05-06T10:00:00+03:00" }), Date.UTC(2025, 4, 6, 7));
  assert.equal(start({ effectiveDateTime: "soon", performedPeriod: { start: "2025-05" } }), Date.UTC(2025, 4, 1));
  assert.equal(start({ recordedDate: "2020" }), Date.UTC(2020, 0, 1));
  for (const doc of [{}, "{not json", "[]", "null", { period: "2025" }, { onsetDateTime: "1960-01-01" }, { onsetDateTime: 5 }]) assert.equal(start(doc, { start: 5 }), 0, JSON.stringify(doc));
});

test("who may change what", async () => {
  const t = setup();
  const s = await t.open();
  for (const f of [() => s.set("desk", "steps", false), () => s.remove("desk", "nothing")]) assert.deepEqual(await f(), { ok: false, code: "not_allowed" });
  for (const id of ["nothing", "__proto__", "../x"]) {
    assert.deepEqual(await s.set("phone", id, false), { ok: false, code: "unknown_item" });
    assert.deepEqual(await s.remove("phone", id), { ok: false, code: "unknown_item" });
  }
  assert.equal(s.status().on.length, 57);
});
