/** T37.1 (docs/11 "T37 / T17.11"): the code ceiling of PC phrasing learning, `learning.pc_tools`, CORE_PC_LEARNING and the `<hedef>` token arrays. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { after, test } from "node:test";
import { loadConfig } from "../src/config.js";
import { claimPcTarget, type PcRowTarget } from "../src/pc/direct.js";
import { PC_TOOL_SPECS } from "../src/pc/tools.js";
import {
  compileLearnedPcTokens,
  compileLearnedRule,
  inActivationOrder,
  isPcLearnableTool,
  matchLearnedRules,
  NEVER_LEARNABLE_PC_TOOLS,
  parseRouterConfig,
  PC_LEARNABLE_TOOLS,
  RouterConfigError,
  type PcTargetClaim,
} from "../src/router-config.js";
import { prepareText } from "../src/turkish.js";

const dir = mkdtempSync(`${tmpdir()}/shadow-pc-learn-config-`);
after(() => rmSync(dir, { recursive: true, force: true }));

const withTools = (tools: string) => `version: 1\nlearning: { pc_tools: [${tools}] }`;

test("CORE_PC_LEARNING is off unless switched on", () => {
  const env = { SHADOW_DATA_DIR: dir };
  assert.equal(loadConfig(env).pcLearning, false);
  for (const v of ["", " ", "off", "0", "yess"]) assert.equal(loadConfig({ ...env, CORE_PC_LEARNING: v }).pcLearning, false, v);
  for (const v of ["on", "1", "TRUE"]) assert.equal(loadConfig({ ...env, CORE_PC_LEARNING: v }).pcLearning, true, v);
});

test("only opening an app, a game or a site is learnable; every other PC tool is refused at startup", () => {
  assert.deepEqual([...parseRouterConfig("version: 1").learning.pcTools], [...PC_LEARNABLE_TOOLS]);
  assert.deepEqual([...parseRouterConfig(withTools("pc_open_app")).learning.pcTools], ["pc_open_app"]);
  assert.equal(parseRouterConfig(withTools("")).learning.pcTools.size, 0);
  for (const t of NEVER_LEARNABLE_PC_TOOLS) {
    assert.equal(isPcLearnableTool(t), false, t);
    assert.throws(() => parseRouterConfig(withTools(t)), (e: unknown) => e instanceof RouterConfigError && /learning\.pc_tools\.0: '.*' is never learnable/.test(e.message), t);
  }
  const learnable = new Set<string>(PC_LEARNABLE_TOOLS);
  for (const { name } of PC_TOOL_SPECS) {
    if (learnable.has(name)) continue;
    assert.throws(() => parseRouterConfig(withTools(name)), /learning\.pc_tools\.0/, name);
  }
  // The Home Assistant ceiling did not widen.
  assert.throws(() => parseRouterConfig("version: 1\nlearning: { tools: [pc_open_app] }"), /is not learnable/);
});

test("a learned PC pattern: exactly one <hedef>, at least one plain word, nothing else", () => {
  assert.equal(compileLearnedPcTokens(["<hedef>", "açıver"], 4).hasTarget, true);
  for (const bad of [[], ["<hedef>"], ["açıver"], ["<hedef>", "<hedef>", "açıver"], ["<hedef>", "<ad>"], ["<hedef>", "<sayi>", "aç"], ["<hedef>", "aç*"], ["<hedef>", "{a|b}"], ["<hedef>", "2"], ["<hedef>", "Aç"], ["<hedef>", "iki kelime"]]) {
    assert.throws(() => compileLearnedPcTokens(bad, 4), JSON.stringify(bad));
  }
});

const ROWS: PcRowTarget[] = [
  { rowId: "p-1", action: "open_app", kind: "app", id: "steam", label: "Steam", aliases: [] },
  { rowId: "p-2", action: "play_game", kind: "steam", id: "570", label: "Dota 2", aliases: ["dota"] },
  { rowId: "p-3", action: "open_site", kind: "site", id: "example.org", label: "example.org", aliases: [] },
  { rowId: "p-4", action: "close_app", kind: "app", id: "discord", label: "Discord", aliases: [] },
];
const claim: PcTargetClaim = (s, p) => claimPcTarget(s, ROWS, p);
const rule = (tool: (typeof PC_LEARNABLE_TOOLS)[number], id = "lp-00000001") =>
  compileLearnedRule({ id, tokens: ["<hedef>", "açıver"], service: "shadow-pc", tool, domains: [], keywords: [] }, 4);

test("a learned PC rule matches only a claimed row of its own tool, and never without the claim", () => {
  const cfg = parseRouterConfig("version: 1");
  const match = (text: string, tool: (typeof PC_LEARNABLE_TOOLS)[number], c: PcTargetClaim | undefined = claim) => matchLearnedRules(cfg, [rule(tool)], prepareText(text), undefined, c)?.plan;
  const plan = match("Steam'i açıver", "pc_open_app");
  assert.equal(plan?.rule, "learned:lp-00000001");
  assert.equal(plan?.tool, "pc_open");
  assert.equal(plan?.permission, undefined);
  assert.equal(plan?.pcTarget?.rowId, "p-1");
  assert.equal(match("dota açıver", "pc_play_game")?.pcTarget?.rowId, "p-2");
  assert.equal(match("example.org'u açıver", "pc_open_site")?.pcTarget?.rowId, "p-3");
  // Another kind of target, a row that opens nothing, an unknown name, a longer sentence, a negation, a question.
  for (const t of ["dota açıver", "example.org'u açıver", "Discord'u açıver", "Spotify'ı açıver", "salon lambasını açıver", "Steam'i açıver ve kapat", "Steam'i açıverme", "Steam açık mı"]) {
    assert.equal(match(t, "pc_open_app"), undefined, t);
  }
  assert.equal(matchLearnedRules(cfg, [rule("pc_open_app")], prepareText("Steam'i açıver")), undefined);
  // Narrowed by router.yaml.
  assert.equal(matchLearnedRules(parseRouterConfig(withTools("pc_open_site")), [rule("pc_open_app")], prepareText("Steam'i açıver"), undefined, claim), undefined);
});

test("a rule with a negated word never matches, wherever it came from", () => {
  const cfg = parseRouterConfig("version: 1");
  const match = (words: string[], t: string) =>
    matchLearnedRules(cfg, [compileLearnedRule({ id: "lp-00000002", tokens: ["<hedef>", ...words], service: "shadow-pc", tool: "pc_open_app", domains: [], keywords: [] }, 4)], prepareText(t), undefined, claim);
  for (const w of ["açma", "açmamalısın", "açmam", "açmasın", "açma sakın", "açmadan"]) assert.equal(match(w.split(" "), `Steam'i ${w}`), undefined, w);
  assert.ok(match(["açıver"], "Steam'i açıver"));
});

test("HA and PC rules are tried in the order of their activation", () => {
  const home = { ...compileLearnedRule({ id: "lr-1", tokens: ["<ad>", "açıver"], service: "home-assistant", tool: "intent__HassTurnOn", domains: ["light"], keywords: [] }, 4) };
  const pc = rule("pc_open_app");
  const ids = (h: number, p: number) => inActivationOrder([{ ...home, activatedAt: h }], [{ ...pc, activatedAt: p }]).map((r) => r.def.id);
  assert.deepEqual(ids(1, 2), ["lr-1", "lp-00000001"]);
  assert.deepEqual(ids(2, 1), ["lp-00000001", "lr-1"]);
  assert.deepEqual(ids(1, 1), ["lr-1", "lp-00000001"]);
  const only = [home];
  assert.equal(inActivationOrder(only, []), only, "no PC rules: the very same list");
});
