/** The health notes of the vault (docs/21 D8): the exact line, what never gets in, when it is written, and that no change is lost. All values are invented. */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { DaySummary } from "../src/health/days.js";
import { dayText, inVault } from "../src/health/names.js";
import { HealthStore, type HealthUpload } from "../src/health/store.js";
import { HEALTH_TYPES, healthType, type HealthType } from "../src/health/types.js";
import { HealthVault, renderMonth } from "../src/health/vault.js";
import { AreaWriteError } from "../src/vault-area.js";

const base = mkdtempSync(join(tmpdir(), "shadow-health-vault-test-"));
after(() => rmSync(base, { recursive: true, force: true }));
let counter = 0;

const H = 3_600_000;
const D = 24 * H;
/** 2026-03-15 12:00 in Istanbul. */
const NOON = Date.UTC(2026, 2, 15, 9);
const HEAD = (month: string) =>
  `# Sağlık ${month}\n\n> Shadow Assistant çekirdeği bu dosyayı kendi verisinden üretir. Elle yapılan değişiklik bir sonraki güncellemede üzerine yazılır.\n\n`;

async function setup() {
  const dir = join(base, `d${++counter}`);
  const clock = { now: NOON + D };
  const logs: string[] = [];
  const files = new Map<string, string>();
  const writes: string[] = [];
  const sink = {
    error: undefined as Error | undefined,
    before: undefined as (() => Promise<void>) | undefined,
    async writeIfChanged(rel: string, content: string) {
      await sink.before?.();
      if (sink.error) throw sink.error;
      const changed = files.get(rel) !== content;
      if (changed) writes.push(rel);
      files.set(rel, content);
      return { changed };
    },
  };
  const now = () => clock.now;
  const log = (m: string) => void logs.push(m);
  const open = async () => {
    const store = new HealthStore({ dir, managers: ["phone"], now, retryDelaysMs: [], log });
    await store.load();
    const vault = new HealthVault({ store, sink, now, logger: { info: log, warn: log, error: log } });
    store.onDeleted = () => void vault.run(true);
    return { store, vault };
  };
  const state = (): { dirty: string[]; vaultDay?: string } => JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
  return { ...(await open()), open, clock, logs, files, writes, sink, state };
}
const send = async (s: HealthStore, type: string, o: Partial<HealthUpload>) => assert.notEqual(await s.upload({ type, records: [], deleted: [], days: {}, ...o }), "type_off");
const rec = (id: string, start: number, o: Record<string, unknown> = {}) => ({ id, start, modified: start, app: "com.example.app", ...o });
const kg = (id: string, start: number, n: number) => rec(id, start, { values: { kg: n } });

test("every text of the table in docs/21 D1, and no other type", () => {
  const values: Record<string, Record<string, number>> = {
    steps: { count: 8240 }, distance: { m: 5900 }, active_calories: { kcal: 410 }, total_calories: { kcal: 2300 }, floors: { floors: 9 }, elevation: { m: 35 },
    wheelchair_pushes: { count: 900 }, activity_intensity: { min: 32 }, resting_heart_rate: { bpm: 58 }, hrv: { ms: 41 }, blood_pressure: { systolic: 121, diastolic: 79 },
    blood_glucose: { mmol: 5.4 }, oxygen_saturation: { pct: 96 }, respiratory_rate: { rate: 14 }, body_temperature: { c: 36.6 }, skin_temperature: { delta: 0.2 },
    vo2_max: { vo2: 42 }, weight: { kg: 80.1 }, height: { m: 1.8 }, body_fat: { pct: 20 }, lean_mass: { kg: 62 }, bone_mass: { kg: 3.1 }, body_water: { kg: 45 },
    basal_metabolic_rate: { kcalDay: 1700 }, nutrition: { energy: 2100, protein: 90 }, hydration: { l: 1.8 }, cycle_phase: { phase: 2 }, basal_body_temperature: { c: 36.4 },
  };
  const minutes: Record<string, number> = { exercise: 45, sleep: 430, mindfulness: 10 };
  const summary = (t: HealthType): DaySummary => {
    const v = values[t.id] ?? {};
    if (t.id === "heart_rate") return { kind: "stats", values: { avg: { avg: 70, min: 52, max: 141 } } };
    if (t.day.startsWith("stats")) return { kind: "stats", values: Object.fromEntries(Object.entries(v).map(([k, n]) => [k, { avg: n, min: n, max: n }])) };
    if (t.day === "session") return { kind: "session", ms: (minutes[t.id] ?? 0) * 60_000, count: 1, ...(t.id === "sleep" ? { stages: { 4: 5 * H, 5: 80 * 60_000 } } : {}) };
    if (t.day === "count") return { kind: "count", count: t.id === "symptoms" ? 2 : 1 };
    return t.day === "last" ? { kind: "last", start: 0, values: v } : { kind: "total", values: v };
  };
  const doc = readFileSync(fileURLToPath(new URL("../../docs/21-health-data.md", import.meta.url)), "utf8");
  const rows = doc.slice(doc.indexOf("## D1"), doc.indexOf("Group **Tıbbi")).split("\n").flatMap((l) => {
    const m = /^\| `(\w+)`/.exec(l);
    return m ? [[m[1], l.split(" | ").at(-1)?.replace(/ \|$/, "")]] : [];
  });
  assert.equal(rows.length, 45);
  const said = HEALTH_TYPES.filter((t) => !t.medical).map((t) => [t.id, inVault(t) ? dayText(t, summary(t)) : "-"]);
  assert.deepEqual(said, rows);
  assert.deepEqual(HEALTH_TYPES.filter((t) => t.medical && inVault(t)), []);
  // An unknown code or a missing main value: no text instead of a wrong one.
  assert.equal(dayText(healthType("cycle_phase") as HealthType, { kind: "last", start: 0, values: { phase: 9 } }), undefined);
  assert.equal(dayText(healthType("nutrition") as HealthType, { kind: "total", values: { protein: 5 } }), undefined);
});

test("one line per day in table order; today, coordinates, texts and medical records stay out", async () => {
  const t = await setup();
  const { store } = t;
  const text = { title: "GIZLI", notes: "GIZLI", meal: "GIZLI" };
  await send(store, "resting_heart_rate", { days: { "2026-03-15": { avg: 58, min: 58, max: 58 } } });
  await send(store, "steps", { days: { "2026-03-15": { count: 8240 }, "2026-03-02": { count: 900 }, "2026-03-16": { count: 77 } } });
  const night = Date.UTC(2026, 2, 14, 21);
  await send(store, "sleep", { records: [rec("n", night, { end: night + 7 * H, series: { stages: [[0, 4800, 5], [4800, 25_200, 4]] }, text })] });
  await send(store, "exercise", { records: [rec("e", NOON - H, { end: NOON - H / 4, values: { kind: 33 }, text })] });
  await send(store, "exercise_route", { records: [rec("e", NOON - H, { series: { points: [[0, 12.34567, 23.45678, 5]] } })] });
  await send(store, "planned_exercise", { records: [rec("p", NOON, { values: { min: 30 }, text })] });
  await send(store, "speed", { days: { "2026-03-15": { avg: 1, min: 1, max: 2 } } });
  await send(store, "medical_labs", { records: [{ id: "m", modified: NOON, text: { fhir: JSON.stringify({ issued: "2026-03-15", code: { text: "GIZLI" } }) } }] });
  await t.vault.run();
  assert.deepEqual([...t.files], [
    ["health/2026-03.md", `${HEAD("2026-03")}- 02.03 · 900 adım\n- 15.03 · 8.240 adım · egzersiz 45 dk · 7 sa uyku (derin 1 sa 20 dk) · dinlenme nabzı 58\n`],
  ]);
  assert.deepEqual(t.logs, ["[shadow-core] health notes: 1 month(s) written"]);
});

test("once a day after 10:00; an unchanged month is not written; this month stays marked, late days of an old one come with the next run", async () => {
  const t = await setup();
  await send(t.store, "weight", { records: [kg("a", NOON - 30 * D, 80), kg("b", NOON, 81), kg("c", NOON + D, 82)] });
  t.clock.now = Date.UTC(2026, 2, 16, 6, 59);
  await t.vault.run();
  assert.deepEqual([t.writes, t.state().vaultDay], [[], undefined]);
  t.clock.now += 60_000;
  await t.vault.run();
  assert.deepEqual(t.writes, ["health/2026-02.md", "health/2026-03.md"]);
  assert.deepEqual([t.state().dirty, t.state().vaultDay], [["2026-03"], "2026-03-16"]);
  // Late data for February: not again today, also after a restart.
  await send(t.store, "weight", { records: [kg("d", NOON - 29 * D, 79)] });
  t.clock.now += H;
  await (await t.open()).vault.run();
  assert.equal(t.writes.length, 2);
  // The 16th got no data after its own run, and still gets its line.
  t.clock.now += D;
  await t.vault.run();
  assert.deepEqual(t.writes.slice(2), ["health/2026-02.md", "health/2026-03.md"]);
  assert.match(t.files.get("health/2026-02.md") ?? "", /- 13\.02 · 80 kg\n- 14\.02 · 79 kg\n$/);
  assert.match(t.files.get("health/2026-03.md") ?? "", /- 15\.03 · 81 kg\n- 16\.03 · 82 kg\n$/);
  t.clock.now += D;
  await t.vault.run();
  assert.equal(t.writes.length, 4, "nothing new: no write");
  // The last day of a month comes on the 1st, which has no line of its own yet; then the old month is done.
  await send(t.store, "weight", { records: [kg("e", Date.UTC(2026, 2, 31, 9), 83), kg("f", Date.UTC(2026, 3, 1, 6), 84)] });
  t.clock.now = Date.UTC(2026, 3, 1, 9);
  await t.vault.run();
  assert.deepEqual([t.writes.slice(4), t.state().dirty], [["health/2026-03.md"], ["2026-04"]]);
  assert.match(t.files.get("health/2026-03.md") ?? "", /- 31\.03 · 83 kg\n$/);
});

test("a delete rewrites its months at once, at any hour; an empty month says so", async () => {
  const t = await setup();
  await send(t.store, "weight", { records: [kg("a", NOON - 30 * D, 80), kg("b", NOON, 81)] });
  await send(t.store, "steps", { days: { "2026-03-15": { count: 100 } } });
  await t.vault.run();
  t.clock.now = Date.UTC(2026, 2, 16, 23); // 02:00 on the 17th
  await t.store.remove("phone", "weight");
  await t.vault.run(); // only waits: the daily run is not due at 02:00
  assert.equal(t.files.get("health/2026-02.md"), `${HEAD("2026-02")}Bu ay için kayıt yok.\n`);
  assert.equal(t.files.get("health/2026-03.md"), `${HEAD("2026-03")}- 15.03 · 100 adım\n`);
  // The daily run of the 17th is still to come.
  assert.deepEqual([t.state().dirty, t.state().vaultDay], [["2026-03"], undefined]);
});

test("a write that failed is tried again later and said once; after a delete too", async () => {
  const t = await setup();
  await send(t.store, "weight", { records: [kg("a", NOON - 30 * D, 80)] });
  t.sink.error = new AreaWriteError("write area is not accessible");
  await t.vault.run();
  assert.deepEqual([t.state().dirty, t.state().vaultDay], [["2026-02"], undefined]);
  t.clock.now += 5 * 60_000;
  await t.vault.run();
  t.clock.now += H;
  await t.vault.run();
  assert.deepEqual(t.logs, ["[shadow-core] health/2026-02.md not written (write area is not accessible); tried again later"]);
  t.sink.error = undefined;
  t.clock.now += H;
  await t.vault.run();
  assert.deepEqual([t.writes, t.state().dirty, t.state().vaultDay], [["health/2026-02.md"], [], "2026-03-16"]);

  t.sink.error = Object.assign(new Error("secret path"), { code: "EIO" });
  await t.store.remove("phone", "weight");
  await t.vault.run(true);
  assert.deepEqual(t.state().dirty, ["2026-02"]);
  assert.ok(!t.logs.join().includes("secret"));
  t.sink.error = undefined;
  t.clock.now += H;
  await (await t.open()).vault.run(); // the same day, after a restart
  assert.match(t.files.get("health/2026-02.md") ?? "", /kayıt yok/);
});

test("a change while the note is written keeps its month marked", async () => {
  const t = await setup();
  await send(t.store, "weight", { records: [kg("a", NOON - 30 * D, 80)] });
  t.sink.before = async () => {
    t.sink.before = undefined;
    await send(t.store, "weight", { records: [kg("b", NOON - 29 * D, 79)] });
  };
  await t.vault.run();
  assert.deepEqual(t.state().dirty, ["2026-02"]);
  t.clock.now += D;
  await t.vault.run();
  assert.match(t.files.get("health/2026-02.md") ?? "", /79 kg/);
  assert.deepEqual(t.state().dirty, []);
});

test("a delete during the daily run: if its own run fails, the next try is the same day", async () => {
  const t = await setup();
  await send(t.store, "weight", { records: [kg("a", NOON - 30 * D, 80)] });
  t.sink.before = async () => {
    t.sink.before = undefined;
    await t.store.remove("phone", "weight");
    t.sink.before = async () => Promise.reject(new Error("x"));
  };
  await t.vault.run();
  await t.vault.run(); // waits for the one of the delete
  assert.deepEqual([t.state().dirty, t.state().vaultDay], [["2026-02"], undefined]);
  t.sink.before = undefined;
  t.clock.now += H;
  await t.vault.run();
  assert.match(t.files.get("health/2026-02.md") ?? "", /kayıt yok/);
});

test("switching a type off leaves yesterday's line as it was", async () => {
  const t = await setup();
  await send(t.store, "steps", { records: [rec("a", NOON, { values: { count: 100 } })], days: { "2026-03-15": { count: 8240 } } });
  await t.vault.run();
  await t.store.set("phone", "steps", false);
  t.clock.now += D;
  await t.vault.run();
  assert.match(t.files.get("health/2026-03.md") ?? "", /- 15\.03 · 8\.240 adım\n$/);
  assert.equal(t.writes.length, 1);
});

test("off and on again: a late record of yesterday is not hidden by the older day total", async () => {
  const t = await setup();
  const walk = (id: string, start: number, count: number) => rec(id, start, { end: start + 60_000, values: { count } });
  await send(t.store, "steps", { records: [walk("a", NOON, 5000)], days: { "2026-03-15": { count: 5000 } } });
  await t.store.set("phone", "steps", false);
  t.clock.now += 60_000;
  await t.store.set("phone", "steps", true);
  await send(t.store, "steps", { records: [walk("b", NOON + 8 * H, 3240)], days: { "2026-03-15": { count: 8240 } } });
  await t.vault.run();
  assert.match(t.files.get("health/2026-03.md") ?? "", /- 15\.03 · 8\.240 adım\n$/);
});

test("without the vault the marks are months only, each once", async () => {
  const t = await setup();
  for (let i = 0; i < 40; i++) await send(t.store, "weight", { records: [kg(`r${i}`, NOON - i * D, 80)] });
  await t.store.remove("phone", "weight");
  assert.deepEqual(t.state().dirty, ["2026-02", "2026-03"]);
  assert.match(await renderMonth(t.store, "2026-03", "2026-03-16"), /kayıt yok/);
});
