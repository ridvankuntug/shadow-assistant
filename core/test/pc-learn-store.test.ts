/** T37.2 (docs/11 "T37 / T17.11" decision 6): the PC rules are a second file with the same lifecycle; neither file can take the other down. */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { signatureOf } from "../src/learn/extract.js";
import { pcSignatureOf, type PcExtracted } from "../src/learn/pc-extract.js";
import { isPcRuleId, PC_LEARNED_RULES, PC_LEARNED_RULES_FILE } from "../src/learn/pc-rules.js";
import { LEARNED_RULES_FILE, LearnedRuleStore, type ObservedPattern } from "../src/learn/store.js";
import { parseRouterConfig, type CompiledRouterConfig, type PcLearnableTool } from "../src/router-config.js";

const base = mkdtempSync(join(tmpdir(), "shadow-pc-learn-store-"));
after(() => rmSync(base, { recursive: true, force: true }));
let n = 0;
const freshDir = () => join(base, `d${++n}`);
const config = parseRouterConfig("version: 1");

const pattern = (words: string[] = ["<hedef>", "açıver"], tool: PcLearnableTool = "pc_open_app"): PcExtracted => ({
  tokens: words,
  service: "shadow-pc",
  tool,
  domains: [],
  keywords: [],
  binding: { target: "hedef" },
  signature: pcSignatureOf(tool),
});
const home: ObservedPattern = (() => {
  const x = { tokens: ["<ad>", "açılsın"], service: "home-assistant", tool: "intent__HassTurnOn", domains: ["light"], keywords: ["lamba"], binding: { name: "ad" as const } };
  return { ...x, signature: signatureOf(x) };
})();

function pcStore(dir: string, cfg: CompiledRouterConfig = config) {
  const logs: string[] = [];
  return { s: new LearnedRuleStore({ dir, config: cfg, kind: PC_LEARNED_RULES, log: (m) => logs.push(m), retryDelaysMs: [] }), logs };
}
const read = (dir: string, file = PC_LEARNED_RULES_FILE) => readFileSync(join(dir, file), "utf8");

async function active(s: LearnedRuleStore, x: ObservedPattern): Promise<string> {
  for (let i = 0; i < 3; i++) await s.observe(x);
  const id = (await s.list()).find((r) => r.tokens.join(" ") === x.tokens.join(" "))?.id ?? "";
  assert.equal((await s.activate(id, "pc")).ok, true);
  return id;
}

test("three observations make a candidate, approval an active rule; the file round-trips without domains and keywords", async () => {
  const dir = freshDir();
  const { s } = pcStore(dir);
  assert.equal((await s.observe(pattern()))?.status, "observing");
  await s.observe(pattern());
  const third = await s.observe(pattern());
  assert.equal(third?.status, "candidate");
  assert.match(third?.id ?? "", /^lp-[0-9a-f]{8}$/);
  assert.equal(isPcRuleId(third?.id ?? ""), true);
  assert.equal(s.snapshot().length, 0, "nothing runs without approval");
  assert.equal((await s.activate(third?.id ?? "", "pc")).ok, true);
  await s.recordOutcome(third?.id ?? "", "success");
  await s.recordResult(third?.id ?? "", "worked");
  const [entry] = (JSON.parse(read(dir)) as { rules: Array<Record<string, unknown>> }).rules;
  assert.deepEqual(entry?.binding, { target: "hedef" });
  assert.equal("domains" in (entry ?? {}) || "keywords" in (entry ?? {}), false);
  const again = pcStore(dir).s;
  await again.load();
  assert.deepEqual(await again.list(), await s.list());
  assert.deepEqual(again.snapshot().map((r) => [r.def.id, r.def.tool, r.pattern.hasTarget]), [[third?.id, "pc_open_app", true]]);
  assert.ok((again.snapshot()[0]?.activatedAt ?? 0) > 0);
});

test("one phrasing for two tools: a conflict restarts the count, the second one blocks it", async () => {
  const { s } = pcStore(freshDir());
  for (let i = 0; i < 3; i++) await s.observe(pattern());
  assert.equal((await s.observe(pattern(undefined, "pc_play_game")))?.status, "observing");
  assert.equal((await s.observe(pattern()))?.status, "blocked");
});

test("a corrupt pc-rules.json is moved aside alone; the HA rules still load", async () => {
  const dir = freshDir();
  const ha = new LearnedRuleStore({ dir, config, retryDelaysMs: [] });
  const id = await active(ha, home);
  const before = read(dir, LEARNED_RULES_FILE);
  writeFileSync(join(dir, PC_LEARNED_RULES_FILE), "{ not json");
  const { s, logs } = pcStore(dir);
  await s.load();
  assert.deepEqual(await s.list(), []);
  assert.equal(logs.length, 1);
  assert.match(logs[0] ?? "", /PC learned rules file was invalid/);
  assert.equal(readdirSync(dir).filter((f) => f.startsWith(PC_LEARNED_RULES_FILE) && f !== PC_LEARNED_RULES_FILE).length, 1);
  const haAgain = new LearnedRuleStore({ dir, config, retryDelaysMs: [] });
  await haAgain.load();
  assert.deepEqual(haAgain.snapshot().map((r) => r.def.id), [id]);
  assert.equal(read(dir, LEARNED_RULES_FILE), before);
  // And the store goes on working.
  assert.equal((await s.observe(pattern()))?.status, "observing");
});

test("malformed entries quarantine the file: metacharacters, digits, another slot, a foreign id or binding", async () => {
  const good = freshDir();
  const { s } = pcStore(good);
  await active(s, pattern());
  const file = JSON.parse(read(good)) as { version: number; rules: Array<Record<string, unknown>> };
  const bad: Array<Record<string, unknown>> = [
    { tokens: ["<hedef>", "*"] },
    { tokens: ["<hedef>", "{a|b}"] },
    { tokens: ["<ad>", "açıver"] },
    { tokens: ["<hedef>"] },
    { tokens: ["<hedef>", "<sayi>", "aç"] },
    { id: "lr-00000000" },
    { binding: { name: "ad" } },
    { binding: { target: "hedef", app: "x" } },
    { status: "enabled" },
  ];
  for (const over of bad) {
    const dir = freshDir();
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, PC_LEARNED_RULES_FILE), JSON.stringify({ version: 1, rules: [{ ...file.rules[0], ...over }] }));
    const x = pcStore(dir);
    await x.s.load();
    assert.equal(x.s.snapshot().length, 0, JSON.stringify(over));
    assert.equal(x.logs.length, 1, JSON.stringify(over));
  }
  // The HA store refuses a PC entry, as before T37: they never share a file.
  const dir = freshDir();
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, LEARNED_RULES_FILE), JSON.stringify(file));
  const ha = new LearnedRuleStore({ dir, config, retryDelaysMs: [] });
  await ha.load();
  assert.deepEqual(await ha.list(), []);
});

test("an active rule whose tool router.yaml or the code no longer allows is suspended at load and cannot be re-opened", async () => {
  const dir = freshDir();
  const id = await active(pcStore(dir).s, pattern());
  const narrowed = pcStore(dir, parseRouterConfig("version: 1\nlearning: { pc_tools: [pc_open_site] }"));
  await narrowed.s.load();
  assert.equal(narrowed.s.snapshot().length, 0);
  assert.equal((await narrowed.s.list())[0]?.lastFailure, "not_allowed");
  assert.deepEqual(await narrowed.s.activate(id, "pc"), { ok: false, reason: "not_allowed" });
  // A power tool written into the file by hand.
  const forged = freshDir();
  mkdirSync(forged, { recursive: true });
  writeFileSync(join(forged, PC_LEARNED_RULES_FILE), read(dir).replaceAll("pc_open_app", "pc_shutdown").replace('"suspended"', '"active"'));
  const f = pcStore(forged);
  await f.s.load();
  assert.equal(f.s.snapshot().length, 0);
});

test("many changes at once are written one after the other; the file holds all of them", async () => {
  const dir = freshDir();
  const { s } = pcStore(dir);
  const words = ["açıver", "başlatıver", "açsan", "göster", "kaldır", "getir"];
  await Promise.all(words.flatMap((w) => [1, 2, 3].map(() => s.observe(pattern(["<hedef>", w])))));
  const again = pcStore(dir).s;
  assert.deepEqual((await again.list()).map((r) => [r.tokens[1], r.status]), words.map((w) => [w, "candidate"]));
});

test("a rule with a negated word is neither approved nor kept active, and does not cost the other rules", async () => {
  const dir = freshDir();
  const { s } = pcStore(dir);
  for (let i = 0; i < 3; i++) await s.observe(pattern(["<hedef>", "açmasın"]));
  const id = (await s.list())[0]?.id ?? "";
  assert.deepEqual(await s.activate(id, "pc"), { ok: false, reason: "not_allowed" });
  await active(s, pattern());
  // Edited by hand to active.
  const file = JSON.parse(read(dir)) as { rules: Array<Record<string, unknown>> };
  const stamp = file.rules.find((r) => r.status === "active")?.activatedAt;
  for (const r of file.rules) if (r.id === id) Object.assign(r, { status: "active", activatedAt: stamp, activatedBy: "pc" });
  writeFileSync(join(dir, PC_LEARNED_RULES_FILE), JSON.stringify(file));
  const again = pcStore(dir).s;
  await again.load();
  assert.deepEqual(again.snapshot().map((r) => r.def.tokens.join(" ")), ["<hedef> açıver"]);
  assert.deepEqual((await again.list()).filter((r) => r.id === id).map((r) => [r.status, r.lastFailure]), [["suspended", "not_allowed"]]);
});
