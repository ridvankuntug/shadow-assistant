/** The model's `health` tool (docs/21 D9): ranges, averages, today, entries by name, size, and that it only reads. All values are invented. */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { exerciseName, severityName, symptomName } from "../src/health/names.js";
import { HealthStore, type HealthUpload } from "../src/health/store.js";
import { HEALTH_TEXT, HEALTH_SERVICE, HEALTH_TOOL, healthService, healthTool, MAX_TEXT, medicalName } from "../src/health/tool.js";
import { HEALTH_TYPES } from "../src/health/types.js";
import { McpGateway, type GatewayGate } from "../src/mcp-gateway.js";
import { PermissionPolicy } from "../src/permissions.js";

const base = mkdtempSync(join(tmpdir(), "shadow-health-tool-test-"));
after(() => rmSync(base, { recursive: true, force: true }));
let counter = 0;

const H = 3_600_000;
const D = 24 * H;
/** 2026-03-15 12:00 in Istanbul; the clock stands at 14:00. */
const NOON = Date.UTC(2026, 2, 15, 9);
const NOW = NOON + 2 * H;
const day = (n: number): string => new Date(NOON + n * D).toISOString().slice(0, 10);

async function setup() {
  const store = new HealthStore({ dir: join(base, `d${++counter}`), managers: ["phone"], now: () => NOW, retryDelaysMs: [] });
  await store.load();
  const logs: string[] = [];
  const tool = healthTool(store, (m) => logs.push(m), () => NOW);
  const send = async (type: string, o: Partial<HealthUpload>) => assert.notEqual(await store.upload({ type, records: [], deleted: [], days: {}, ...o }), "type_off");
  const ask = (args: Record<string, unknown> = {}) => tool.handler(args, { signal: new AbortController().signal } as Parameters<typeof tool.handler>[1]);
  const lines = async (args: Record<string, unknown>) => (await ask(args)).text.split("\n");
  return { store, tool, logs, send, ask, lines };
}
const rec = (id: string, start: number, o: Record<string, unknown> = {}) => ({ id, start, modified: Math.min(start, NOW), offset: 180, app: "com.example.app", ...o });
const steps = (from: number, to: number, count: (n: number) => number) => ({ days: Object.fromEntries(Array.from({ length: to - from + 1 }, (_, i) => [day(from + i), { count: count(from + i) }])) });

test("without types: what there is, with the last day; nothing yet; off", async () => {
  const t = await setup();
  assert.match((await t.ask()).text, /^Henüz sağlık verisi yok\.\n[\s\S]*henüz hiç eşitleme yapmadı/);
  await t.send("steps", steps(-1, 0, () => 5000));
  await t.send("medical_labs", { records: [{ id: "u", modified: NOW, text: { fhir: "{}" } }] });
  await t.store.done("phone", true);
  await t.store.set("phone", "steps", false);
  const { text, isError } = await t.ask();
  assert.equal(isError, false);
  assert.match(text, /Adım \(steps\): 15\.03\.2026, kapalı/);
  assert.match(text, /Son eşitleme: 15\.03\.2026 14:00; geçmiş hâlâ aktarılıyor/);
  assert.match(text, /Tarihi olmayan tıbbi kayıtlar burada görünmez/);
  assert.doesNotMatch(text, /5\.000|Uyku/);
});

test("the last 7 days by default: a line per day, today marked and left out of the averages, both halves", async () => {
  const t = await setup();
  await t.send("steps", steps(-9, 0, (n) => (n === 0 ? 10 : 1000 * (10 + n))));
  assert.deepEqual(await t.lines({ types: ["steps"] }), [
    '<dis_veri kaynak="telefon">',
    "Adım:",
    "- 09.03.2026: 4.000 adım",
    "- 10.03.2026: 5.000 adım",
    "- 11.03.2026: 6.000 adım",
    "- 12.03.2026: 7.000 adım",
    "- 13.03.2026: 8.000 adım",
    "- 14.03.2026: 9.000 adım",
    "- 15.03.2026 (bugün, şu ana kadar): 10 adım",
    "- 6 günün ortalaması 6.500 adım; en düşük 4.000 adım (09.03.2026), en yüksek 9.000 adım (14.03.2026); aralığın ilk yarısında 5.500 adım, ikinci yarısında 8.500 adım",
    "</dis_veri>",
    "Telefon henüz hiç eşitleme yapmadı.",
  ]);
});

test("up to 31 days by day, up to 92 by week, longer by month", async () => {
  const t = await setup();
  await t.send("steps", steps(-200, 0, () => 5000));
  const count = async (from: number, re: RegExp) => (await t.lines({ types: ["steps"], from: day(from) })).filter((l) => re.test(l)).length;
  assert.equal(await count(-30, /^- \d\d\.\d\d\.2026(?: \(bugün, şu ana kadar\))?: /), 31);
  assert.equal(await count(-91, / haftası: günlük ortalama 5\.000 adım \(\d gün\)$/), 13);
  assert.equal(await count(-200, /^- \d\d\.\d{4}: günlük ortalama 5\.000 adım/), 8);
});

test("lowest and highest of measured types come from inside the day; two values for blood pressure; sleep with its stages", async () => {
  const t = await setup();
  await t.send("heart_rate", { days: { [day(-2)]: { avg: 70, min: 48, max: 120 }, [day(-1)]: { avg: 80, min: 55, max: 150 } } });
  const bp = (id: string, start: number, systolic: number, diastolic: number) => rec(id, start, { values: { systolic, diastolic, position: 1 } });
  await t.send("blood_pressure", { records: [bp("a", NOON - 2 * D, 120, 80), bp("b", NOON - D, 130, 84)] });
  await t.send("sleep", { records: [rec("n", NOON - 12 * H, { end: NOON - 5 * H, series: { stages: [[0, 3600, 5], [3600, 7200, 6], [7200, 10_800, 1], [10_800, 25_200, 4]] } })] });
  const { text } = await t.ask({ types: ["heart_rate", "blood_pressure", "sleep"] });
  assert.match(text, /13\.03\.2026: nabız 48-120 \(ortalama 70\)/);
  assert.match(text, /ortalaması nabız 75; en düşük nabız 48 \(13\.03\.2026\), en yüksek nabız 150 \(14\.03\.2026\)/);
  assert.match(text, /14\.03\.2026: tansiyon 130\/84/);
  assert.match(text, /ortalaması büyük tansiyon 125;[^\n]*\n- 2 günün ortalaması küçük tansiyon 82;/);
  assert.match(text, /15\.03\.2026 \(bugün, şu ana kadar\): 6 sa uyku \(derin 1 sa, REM 1 sa, hafif 4 sa, uyanık 1 sa\)/);
});

test("exercise, symptoms and plans by name; a route without its coordinates", async () => {
  const t = await setup();
  await t.send("exercise", { records: Array.from({ length: 25 }, (_, i) => rec(`e${i}`, NOON - i * 4 * H, { end: NOON - i * 4 * H + H / 2, values: { kind: 33 }, text: { title: `Tur\n${i}`, notes: "NOT" } })) });
  await t.send("symptoms", { records: [rec("s", NOON, { values: { kind: 26, severity: 2 }, text: { notes: "NOT" } })] });
  await t.send("exercise_route", { records: [rec("e0", NOON, { series: { points: [[0, 12.34567, 23.45678, 5]] }, values: { n: 1 } })] });
  await t.send("planned_exercise", { records: [rec("p", NOON + 40 * D, { values: { kind: 53, min: 30 } })] });
  const { text } = await t.ask({ types: ["exercise", "symptoms", "exercise_route", "planned_exercise"] });
  assert.equal(text.match(/koşu, 30 dk, "Tur \d+"/g)?.length, 20);
  assert.match(text, /15\.03\.2026 12:00: koşu, 30 dk, "Tur 0"/);
  assert.match(text, /Daha eski kayıtlar da var/);
  assert.match(text, /15\.03\.2026 12:00: baş ağrısı, orta/);
  assert.match(text, /Egzersiz rotası \(konum\):\n- 15\.03\.2026: rota kaydı/);
  assert.match(text, /24\.04\.2026 12:00: yürüyüş, 30 dk/);
  assert.doesNotMatch(text, /NOT|12[.,]3|23[.,]4/);
});

test("medical records: without a range the newest of all, date and name only", async () => {
  const t = await setup();
  const doc = (id: string, fhir: unknown) => ({ id, modified: NOW, text: { fhir: JSON.stringify(fhir) } });
  await t.send("medical_labs", {
    records: [doc("a", { effectiveDateTime: "2020-05-06", code: { text: "Örnek test" }, valueString: "SONUC" }), doc("b", { code: { coding: [{ code: "1", display: "Diğer test" }] } })],
  });
  const all = (await t.ask({ types: ["medical_labs"] })).text;
  assert.match(all, /- 06\.05\.2020: Örnek test\n- tarihsiz: Diğer test\n/);
  assert.doesNotMatch(all, /SONUC/);
  assert.match((await t.ask({ types: ["medical_labs"], from: day(-5) })).text, /Laboratuvar sonuçları: bu aralıkta veri yok; son veri 06\.05\.2020\./);
  const hidden = { category: [{ coding: [{ display: "Grup" }] }], subject: { display: "Ad Soyad" }, code: { coding: [{ code: "1", display: "Doğru ad" }] } };
  assert.equal(medicalName(JSON.stringify(hidden)), "Doğru ad");
  assert.equal(medicalName(JSON.stringify({ code: { text: `${"x".repeat(98)}😀${"x".repeat(9)}` } })), `${"x".repeat(98)}…`);
  assert.equal(medicalName(JSON.stringify({ code: { text: "x".repeat(5000) } })).length, 100);
  assert.equal(medicalName(`{"a":${"[".repeat(30_000)}${"]".repeat(30_000)}}`), "adı yok");
  for (const bad of [undefined, "{", "[]", "{}", '{"code":{"text":5}}']) assert.equal(medicalName(bad), "adı yok");
});

test("a type that is off still answers and says so; a deleted one is empty", async () => {
  const t = await setup();
  await t.send("weight", { records: [rec("a", NOON - D, { values: { kg: 80 } })] });
  await t.store.set("phone", "weight", false);
  const off = (await t.ask({ types: ["weight"] })).text;
  assert.match(off, /14\.03\.2026: 80 kg/);
  assert.match(off, /<\/dis_veri>\n[\s\S]*Kaydı kapalı olan türler \(yeni veri gelmez\): Kilo\.$/);
  await t.store.remove("phone", "weight");
  assert.match((await t.ask({ types: ["weight"] })).text, /Kilo: bu aralıkta veri yok\./);
});

test("never more than the size limit: days become weeks, then months", async () => {
  const t = await setup();
  const ids = HEALTH_TYPES.filter((x) => x.day === "total-hc").slice(0, 7);
  for (const x of ids) await t.send(x.id, { days: Object.fromEntries(Array.from({ length: 31 }, (_, i) => [day(i - 30), { [x.main as string]: 123_456 }])) });
  const long = "ü".repeat(2000);
  await t.send("exercise", { records: Array.from({ length: 30 }, (_, i) => rec(`e${i}`, NOON - i * D, { end: NOON - i * D + H, values: { kind: 20 }, text: { title: long } })) });
  const { text } = await t.ask({ types: [...ids.map((x) => x.id), "exercise"], from: day(-30) });
  assert.ok(text.length <= MAX_TEXT, String(text.length));
  assert.match(text, /haftası|günün ortalaması/);
  assert.match(text, /Sığmayan ayrıntı kısaltıldı/);
  assert.equal(text.match(/dis_veri/g)?.length, 2);
  // The list of all types too.
  const s = { available: true, sync: { at: NOW, device: "phone", backfill: true }, list: () => HEALTH_TYPES.map((x) => ({ typeId: x.id, label: x.label, group: x.group, enabled: false, last: day(0) })) };
  const all = await healthTool({ ...s, days: t.store.days.bind(t.store), newest: t.store.newest.bind(t.store) }).handler({}, {} as never);
  assert.ok(all.text.length <= MAX_TEXT, String(all.text.length));
});

test("days that do not fit are never called no data", async () => {
  const t = await setup();
  const ids = HEALTH_TYPES.filter((x) => x.day === "total-hc").slice(0, 6);
  for (const x of ids) await t.send(x.id, { days: Object.fromEntries(Array.from({ length: 365 }, (_, i) => [day(i - 364), { [x.main as string]: 123_456 }])) });
  await t.send("menstruation", { records: [rec("m1", NOON - 3 * D), rec("m2", NOON - 2 * D)] });
  await t.send("height", { records: [rec("h", NOON - 4 * D, { values: { m: 1.8 } })] });
  const { text } = await t.ask({ types: [...ids.map((x) => x.id), "menstruation", "height"], from: day(-364) });
  assert.match(text, /\nAdet: 2 günde veri var; sonuncusu 13\.03\.2026: adet\.\nBoy: 1 günde veri var; sonuncusu 11\.03\.2026: boy 1,80 m\.\n/);
});

test("bad ranges and files that cannot be read: one fixed sentence, the class name in the log", async () => {
  const t = await setup();
  for (const r of [{ from: "2026-02-30" }, { to: "dün" }, { from: day(0), to: day(-1) }, { from: day(-366) }]) {
    assert.deepEqual(await t.ask({ types: ["steps"], ...r }), { text: HEALTH_TEXT.badRange, isError: true }, JSON.stringify(r));
  }
  assert.equal((await t.ask({ types: ["steps"], from: day(-365) })).isError, false);
  const broken = { available: true, sync: undefined, list: () => [], days: async () => Promise.reject(Object.assign(new Error("80 kg"), { code: "EIO" })), newest: async () => ({ records: [], more: false }) };
  const logs: string[] = [];
  assert.deepEqual(await healthTool(broken, (m) => logs.push(m)).handler({ types: ["weight"] }, {} as never), { text: HEALTH_TEXT.failed, isError: true });
  assert.deepEqual(logs, ["[shadow-core] health tool failed (EIO)"]);
  assert.deepEqual(await healthTool({ ...broken, available: false }).handler({}, {} as never), { text: HEALTH_TEXT.failed, isError: true });
});

test("the service: level read, unknown types refused, no way to switch or delete", async () => {
  const t = await setup();
  const { source, def } = healthService(t.store);
  assert.equal(new PermissionPolicy([def]).levelFor(`mcp__${HEALTH_SERVICE}__${HEALTH_TOOL}`).level, "read");
  const allow = (async () => ({ behavior: "allow" })) as unknown as GatewayGate;
  const r = await new McpGateway({ sources: [source] }).call(HEALTH_SERVICE, HEALTH_TOOL, { types: ["../steps"] }, allow, { signal: new AbortController().signal, toolUseID: "t" });
  assert.equal(r.isError, true);
  assert.deepEqual([source.kind === "local" && source.tools.length, Object.keys(t.tool.shape)], [1, ["types", "from", "to"]]);
  const code = readFileSync(fileURLToPath(new URL("../src/health/tool.ts", import.meta.url)), "utf8");
  assert.doesNotMatch(code, /store\.(set|remove|upload|done|vault\w+)\b/);
});

test("names of codes: known ones in Turkish, unknown ones neutral", () => {
  for (let i = 1; i <= 61; i++) assert.notEqual(exerciseName(i), "egzersiz", String(i));
  for (let i = 1; i <= 59; i++) assert.notEqual(symptomName(i), "bilinmeyen belirti", String(i));
  assert.deepEqual([exerciseName(999), exerciseName(undefined), symptomName(0), severityName(0), severityName(3)], ["egzersiz", "egzersiz", "bilinmeyen belirti", undefined, "şiddetli"]);
});
