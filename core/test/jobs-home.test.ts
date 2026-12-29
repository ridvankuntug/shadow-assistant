/**
 * The two scheduled jobs (docs/19 D8, D9): what counts as open, what as unread, and the cards.
 * The live contexts here are written by hand; whether the installed Home Assistant sends these
 * states and `device_class` is not verified, so every unknown shape has to end as unread or failed.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { eveningCheck } from "../src/jobs/evening.js";
import { LOGIN_LINE, withLoginLine } from "../src/jobs/login-line.js";
import { morningSummary } from "../src/jobs/morning.js";
import { cleanName, HOME_EMPTY, HOME_UNREAD, nameList, readOpenThings, UNKNOWN_ENTRIES, UNTYPED } from "../src/jobs/open-things.js";
import { JobReadError } from "../src/jobs/reader.js";
import { JobFailure, type JobResult, type ReadJobDef } from "../src/jobs/types.js";

const WORDS = ["ışık", "ışığı", "lamba"];

/** One entity: `name|domain|state|device_class`. */
function home(...entities: string[]): string {
  const lines = entities.flatMap((e) => {
    const [name, domain, state, cls] = e.split("|");
    return [`- names: ${JSON.stringify(name)}`, `  domain: ${domain}`, ...(state === "-" ? [] : [`  state: '${state}'`]), ...(cls ? ["  attributes:", `    device_class: ${cls}`] : [])];
  });
  return JSON.stringify({ success: true, result: `Live Context: overview\n${lines.join("\n")}` });
}
const sort = (...e: string[]) => {
  const t = readOpenThings(home("Bekçi|light|off", ...e), WORDS);
  return { lights: t.lights, doors: t.doors, unread: t.unread, counts: [t.lightCount - 1, t.doorCount] };
};

test("lights: on is open, unavailable is ignored; a switch only with a light word; an unknown state is unread", () => {
  assert.deepEqual(sort("A|light|on", "B|light|off", "C|light|unavailable", "D|light|unknown", "Hol Işığı|switch|on", "Priz|switch|on", "E|light|dimmed"), {
    lights: ["A", "Hol Işığı"],
    doors: [],
    unread: ["E"],
    counts: [6, 0],
  });
  // No `state` at all, or an empty one: not "unavailable", the field is missing.
  assert.deepEqual(sort("A|light|-", "B|light|").unread, ["A", "B"]);
  assert.equal(readOpenThings(home("Hol Işığı|switch|on", "A|light|off"), []).lightCount, 1, "CORE_ROUTER=off: `light` only");
});

test("doors, windows and locks: each row of the D9 table", () => {
  const cases: Array<[string, "open" | "closed" | "unread" | "none"]> = [
    ...["door", "window", "garage_door", "opening"].flatMap((c): Array<[string, "open" | "closed" | "unread"]> => [
      [`X|binary_sensor|on|${c}`, "open"],
      [`X|binary_sensor|off|${c}`, "closed"],
      [`X|binary_sensor|unavailable|${c}`, "unread"],
      [`X|binary_sensor|-|${c}`, "unread"],
      [`X|binary_sensor|Kapalı|${c}`, "unread"],
    ]),
    ["X|binary_sensor|on|lock", "open"],
    ["X|binary_sensor|off|lock", "closed"],
    ["X|binary_sensor|unavailable|lock", "unread"],
    ["X|binary_sensor|unknown|lock", "unread"],
    ["X|binary_sensor|on|motion", "none"],
    ...["door", "garage", "gate", "window"].flatMap((c): Array<[string, "open" | "closed" | "unread"]> => [
      [`X|cover|open|${c}`, "open"],
      [`X|cover|opening|${c}`, "open"],
      [`X|cover|closing|${c}`, "open"],
      [`X|cover|closed|${c}`, "closed"],
      [`X|cover|unknown|${c}`, "unread"],
    ]),
    ["X|cover|open|curtain", "none"],
    ["X|cover|open|blind", "none"],
    ["Perde|cover|open", "none"],
    ["X|lock|locked", "closed"],
    ["X|lock|locking", "open"],
    ["X|lock|unlocked", "open"],
    ["X|lock|open", "open"],
    ["X|lock|jammed", "open"],
    ["X|lock|unavailable", "unread"],
    ["X|lock|Kilitli", "unread"],
    ["X|climate|on", "none"],
  ];
  for (const [entity, want] of cases) {
    const r = sort(entity);
    const got = r.doors.length ? "open" : r.unread.length ? "unread" : r.counts[1] ? "closed" : "none";
    assert.equal(got, want, entity);
  }
});

test("without device_class nothing that may be a door is called closed", () => {
  assert.deepEqual(sort("Atölye Penceresi|binary_sensor|off", "Hareket|binary_sensor|off|motion").unread, ["Atölye Penceresi"]);
  assert.deepEqual(sort("Garaj Kapısı|cover|open").doors, ["Garaj Kapısı"]);
  // A name that says nothing: one line for all of them, also next to sensors with a kind.
  assert.deepEqual(sort("Giriş|binary_sensor|off", "Balkon|binary_sensor|on", "Hareket|binary_sensor|off|motion").unread, [UNTYPED]);
  assert.deepEqual(sort("Bahçe Girişi|cover|open").unread, [UNTYPED]);
  assert.deepEqual(sort("Bahçe Girişi|cover|closed", "Salon Perdesi|cover|open", "Hareket|binary_sensor|on|motion").unread, []);
  for (const shade of ["Stor", "Salon Storu", "Storlar", "Mutfak Storları", "Stor 2"]) assert.deepEqual(sort(`${shade}|cover|open`).unread, [], shade);
  for (const other of ["Storage", "Store", "Garden Storage"]) assert.deepEqual(sort(`${other}|cover|open`).unread, [UNTYPED], other);
});

test("an entry that cannot be read is said, never dropped; the domain's case does not matter", () => {
  const text = (entry: string) => `Live Context:\n- names: Bekçi\n  domain: light\n  state: 'off'\n${entry}`;
  for (const entry of ["- names: 101\n  domain: lock\n  state: unlocked", "- name: Kilit\n  domain: lock\n  state: unlocked", "- names: Kilit\n  state: unlocked", "- names: Kilit\n  domain: ''\n  state: unlocked", "- names: Kilit\n  domain: ' '\n  state: unlocked", "- Kilit"]) {
    assert.deepEqual(readOpenThings(text(entry), WORDS).unread, [UNKNOWN_ENTRIES], entry);
  }
  assert.deepEqual(readOpenThings(text("- names: Kilit\n  domain: Lock\n  state: unlocked"), WORDS).doors, ["Kilit"]);
});

test("a text that is no live context, or one without a light or a door, fails", () => {
  for (const text of ["", "{}", '{"success":false,"error":"x"}', "- [", "Live Context: nothing"]) assert.throws(() => readOpenThings(text, WORDS), (e: Error) => e instanceof JobFailure && e.message === HOME_UNREAD, text);
  assert.throws(() => readOpenThings(home("X|climate|heat"), WORDS), (e: Error) => e.message === HOME_EMPTY);
});

test("names: one plain line, cut; at most six in a list", () => {
  assert.equal(cleanName("Hol\nLambası\u202e\u0007 x"), "Hol Lambası x");
  assert.equal(cleanName("a".repeat(500)).length, 60);
  assert.equal(cleanName("\u0000"), "Adsız cihaz");
  assert.equal(nameList(["A", "B"]), "A, B");
  assert.equal(nameList(["A", "B", "C", "D", "E", "F", "G", "H", "I"]), "A, B, C, D, E, F ve 3 tane daha");
});

const NOW = new Date(2026, 11, 22, 23, 0);
type Reads = Record<string, string | Error>;
const run = (def: ReadJobDef, reads: Reads): Promise<JobResult> =>
  def.run(async (n) => {
    const r = reads[n];
    if (r === undefined || r instanceof Error) throw r ?? new JobReadError("not_configured");
    return r;
  }, { now: NOW, signal: new AbortController().signal });
const evening = (reads: Reads) => run(eveningCheck({ lightWords: WORDS }), reads);
const morning = (reads: Reads) => run(morningSummary({ lightWords: WORDS }), reads);

test("evening: what is open and what could not be read; the title has numbers only", async () => {
  assert.deepEqual(await evening({ home: home("Hol Lambası|light|on", "B|light|off", "Atölye Penceresi|binary_sensor|on|window", "Ön Kapı|lock|unavailable") }), {
    kind: "card",
    title: "Akşam kontrolü: 2 şey açık, 1 şey okunamadı",
    body: "Saat 23:00 itibarıyla:\nAçık ışıklar: Hol Lambası.\nAçık kapı ve pencereler: Atölye Penceresi.\nOkunamadı: Ön Kapı.",
    spoken: "Akşam kontrolünde 2 şey açık, 1 şey okunamadı.",
    note: "2 ışık, 2 kapı/pencere; 2 açık, 1 okunamadı",
  });
  const unread = await evening({ home: home("B|light|off", "Ön Kapı|lock|unknown") });
  assert.equal(unread.kind === "card" && unread.title, "Akşam kontrolü: 1 şey okunamadı");
});

test("evening: all closed is no card; the note shows that no door is visible", async () => {
  assert.deepEqual(await evening({ home: home("B|light|off") }), { kind: "clear", note: "1 ışık, 0 kapı/pencere; hepsi kapalı" });
});

test("evening: no light can be read: said once, without names, never 'hepsi kapalı' and never a card by itself", async () => {
  const away = ["A|light|unavailable", "B|light|unknown"];
  assert.deepEqual(await evening({ home: home(...away) }), { kind: "clear", note: "2 ışık, 0 kapı/pencere; ışıklar okunamadı" });
  assert.deepEqual(await evening({ home: home(...away, "Kapı|binary_sensor|off|door") }), { kind: "clear", note: "2 ışık, 1 kapı/pencere; ışıklar okunamadı" });
  const card = await evening({ home: home(...away, "Kapı|binary_sensor|on|door", "Kilit|lock|unavailable") });
  assert.ok(card.kind === "card");
  assert.deepEqual([card.title, card.body, card.note], [
    "Akşam kontrolü: 1 şey açık, 1 şey okunamadı",
    "Saat 23:00 itibarıyla:\nAçık kapı ve pencereler: Kapı.\nOkunamadı: Kilit.\nIşıklar okunamadı.",
    "2 ışık, 2 kapı/pencere; 1 açık, 1 okunamadı, ışıklar okunamadı",
  ]);
  // One light that can be read is enough: the others are bulbs behind a wall switch.
  assert.deepEqual(await evening({ home: home("A|light|off", "B|light|unavailable") }), { kind: "clear", note: "2 ışık, 0 kapı/pencere; hepsi kapalı" });
  assert.deepEqual(await morning({ home: home(...away) }), { kind: "clear", note: "hava kurulu değil; 2 ışık, 0 kapı/pencere; ışıklar okunamadı" });
});

test("evening: a home that cannot be read is a failure, never `clear`", async () => {
  for (const reads of [{}, { home: new JobReadError("refused") }, { home: "?" }]) await assert.rejects(evening(reads), (e: Error) => e instanceof JobFailure && e.message === HOME_UNREAD);
});

test("morning: weather and open things, each on its line; a failed part says so", async () => {
  const open = home("Hol Lambası|light|on", "Atölye Penceresi|binary_sensor|on|window");
  const closed = home("Hol Lambası|light|off");
  const body = async (reads: Reads) => {
    const r = await morning(reads);
    return r.kind === "card" ? [r.title, r.body] : [r.kind];
  };
  const failed = new JobReadError("failed");
  assert.deepEqual(await body({ weather: "Bugün açık.", home: open }), ["Sabah özeti", "Bugün açık.\nAçık kalanlar: Hol Lambası, Atölye Penceresi."]);
  assert.deepEqual(await body({ weather: "Bugün açık.", home: closed }), ["Sabah özeti", "Bugün açık."]);
  assert.deepEqual(await body({ weather: "Bugün açık.", home: failed }), ["Sabah özeti", `Bugün açık.\n${HOME_UNREAD}`]);
  assert.deepEqual(await body({ weather: failed, home: closed }), ["Sabah özeti", "Hava durumu alınamadı."]);
  assert.deepEqual(await body({ home: open }), ["Sabah özeti", "Açık kalanlar: Hol Lambası, Atölye Penceresi."], "no weather entity: no line");
  assert.deepEqual(await body({ home: closed }), ["clear"]);
  assert.deepEqual(await body({ weather: "Bugün açık.", home: home("Ön Kapı|lock|unknown") }), ["Sabah özeti", "Bugün açık.\nOkunamadı: Ön Kapı."]);
  await assert.rejects(morning({ weather: failed, home: failed }), (e: Error) => e instanceof JobFailure && e.message === `Hava durumu alınamadı. ${HOME_UNREAD}`);
  await assert.rejects(morning({ home: failed }), (e: Error) => e instanceof JobFailure && e.message === HOME_UNREAD);
});

test("morning: the spoken sentence has counts and what failed, no device name", async () => {
  const spoken = async (reads: Reads) => {
    const r = await morning(reads);
    return r.kind === "card" ? r.spoken : r.kind;
  };
  const failed = new JobReadError("failed");
  assert.equal(await spoken({ weather: "Bugün açık.", home: home("A|light|off") }), "Sabah özeti hazır.");
  assert.equal(await spoken({ weather: failed, home: home("A|light|on", "Ön Kapı|lock|unknown") }), "Sabah özeti hazır: hava durumu alınamadı, 1 şey açık, 1 şey okunamadı.");
  assert.equal(await spoken({ weather: "Bugün açık.", home: failed }), "Sabah özeti hazır: ev durumu okunamadı.");
});

test("the Claude login: closed is said first in both cards, open or unknown is never mentioned", async () => {
  const failed = new JobReadError("failed");
  const closed = home("B|light|off");
  const defs = { morning: morningSummary({ lightWords: WORDS }), evening: eveningCheck({ lightWords: WORDS }) };
  const down = (job: keyof typeof defs, reads: Reads) => run(withLoginLine(defs[job], async () => true), reads);
  for (const [job, reads] of [["morning", { weather: "Bugün açık.", home: closed }], ["evening", { home: closed }], ["evening", { home: home("A|light|on") }]] as const) {
    const plain = await run(defs[job], reads);
    assert.deepEqual(await run(withLoginLine(defs[job], async () => false), reads), plain, "open");
    assert.deepEqual(await run(withLoginLine(defs[job], () => Promise.reject(new Error("x"))), reads), plain, "unknown");
  }
  const m = await down("morning", { weather: "Bugün açık.", home: closed });
  assert.ok(m.kind === "card");
  assert.deepEqual([m.title, m.body, m.spoken], ["Sabah özeti", `${LOGIN_LINE}\nBugün açık.`, `${LOGIN_LINE} Sabah özeti hazır.`]);
  assert.deepEqual(await down("evening", { home: closed }), {
    kind: "card",
    title: "Akşam kontrolü: Claude oturumu kapalı",
    body: LOGIN_LINE,
    spoken: LOGIN_LINE,
    note: "Claude oturumu kapalı; 1 ışık, 0 kapı/pencere; hepsi kapalı",
  });
  await assert.rejects(down("evening", { home: failed }), (e: Error) => e instanceof JobFailure && e.message === `${LOGIN_LINE} ${HOME_UNREAD}`);
});

test("the jobs only read, with constants, and import no session, gateway, wake or PC module", () => {
  for (const def of [morningSummary({ lightWords: [] }), eveningCheck({ lightWords: [] })]) {
    for (const r of Object.values(def.reads)) assert.ok(["homeassistant__GetLiveContext", "weather"].includes(r.tool));
  }
  for (const f of ["morning", "evening", "open-things", "login-line"]) {
    const imports = [...readFileSync(new URL(`../src/jobs/${f}.ts`, import.meta.url), "utf8").matchAll(/from "([^"]+)"/g)].map((m) => m[1] as string);
    assert.deepEqual(imports.filter((i) => /session|gateway|wake|\/pc\/|notifications|mcp-direct/.test(i)), [], f);
  }
});
