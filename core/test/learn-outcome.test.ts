/** Outcome rules of learned-rule uses (T75; docs/08 §Outcome tracking). Generic phrasings only. */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  emptyResults,
  hitRate,
  judgeNextTurn,
  judgeSilence,
  OUTCOME_WINDOW_MS,
  parseResults,
  resultOfFailure,
  type NextTurn,
  type RuleRun,
} from "../src/learn/outcome.js";

const run = (over: Partial<RuleRun> = {}): RuleRun => ({
  ruleId: "lr-00000001",
  text: "salon lambası açılsın",
  endedAt: 1_000,
  target: { name: "salon lamba" },
  ...over,
});
const next = (over: Partial<NextTurn> = {}): NextTurn => ({
  text: "mutfak lambasını aç",
  heardAt: 5_000,
  completed: true,
  direct: true,
  wake: false,
  targets: [{ name: "mutfak lamba" }],
  ...over,
});

test("silence: worked only after the whole window, and only while nothing hid a reaction", () => {
  assert.equal(judgeSilence(run(), 1_000 + OUTCOME_WINDOW_MS - 1), "unknown");
  assert.equal(judgeSilence(run(), 1_000 + OUTCOME_WINDOW_MS), "worked");
  assert.equal(judgeSilence(run({ quietUntil: 20_000 }), 1_000 + 10 * OUTCOME_WINDOW_MS), "unknown");
});

test("the next turn inside the window", () => {
  const cases: Array<[string, Partial<NextTurn>, string]> = [
    ["another known command", {}, "worked"],
    ["a known command without a home call", { text: "hava nasıl", targets: [] }, "worked"],
    ["the same words, other case and punctuation", { text: "Salon lambası, AÇILSIN!", targets: [], direct: false }, "mixed"],
    ["the same device in other words", { text: "salon lambasını kapat", targets: [{ name: "salon lamba" }] }, "mixed"],
    ["the same device through the model, turn failed", { completed: false, direct: false, targets: [{ name: "salon lamba", area: "salon" }] }, "mixed"],
    ["an objection naming another device", { text: "Hayır, mutfak lambasını aç" }, "mixed"],
    ["an objection of two words", { text: "öyle değil" , targets: [] }, "mixed"],
    ["a word that only starts like an objection", { text: "yanlışlıkla açtım mutfağı kapat" }, "worked"],
    ["a model turn: may be a remark", { text: "neden açılmadı", direct: false, targets: [] }, "unknown"],
    ["a cancelled turn", { completed: false }, "unknown"],
    ["'Hey Shadow': another known command", { wake: true }, "unknown"],
    ["'Hey Shadow': the same words", { wake: true, text: "salon lambası açılsın" }, "unknown"],
    ["a call that names no device", { targets: [{ area: "salon" }] }, "unknown"],
  ];
  for (const [label, over, expected] of cases) assert.equal(judgeNextTurn(run(), next(over)), expected, label);
});

test("after the window the next turn is a new wish, also with the same words", () => {
  const late = { heardAt: 1_000 + OUTCOME_WINDOW_MS, text: "salon lambası açılsın" };
  assert.equal(judgeNextTurn(run(), next(late)), "worked");
  assert.equal(judgeNextTurn(run(), next({ ...late, wake: true })), "worked", "by the silence, not by the turn");
  assert.equal(judgeNextTurn(run({ quietUntil: 20_000 }), next(late)), "unknown");
});

test("same name in two areas is another device; a missing area is not a difference", () => {
  const at = (area?: string) => ({ name: "lamba", ...(area ? { area } : {}) });
  assert.equal(judgeNextTurn(run({ target: at("salon") }), next({ targets: [at("mutfak")] })), "worked");
  assert.equal(judgeNextTurn(run({ target: at("salon") }), next({ targets: [at()] })), "mixed");
});

test("own failures: the rule's fault is failed, an unreadable home is unknown", () => {
  assert.equal(resultOfFailure("name_not_found"), "failed");
  assert.equal(resultOfFailure("tool_error"), "failed");
  assert.equal(resultOfFailure("live_context_error"), "unknown");
});

test("hit rate: none under 5 known results; unknown results are not counted", () => {
  assert.equal(hitRate({ worked: 4, mixed: 0, failed: 0, unknown: 50 }), undefined);
  assert.equal(hitRate({ worked: 4, mixed: 1, failed: 0, unknown: 50 }), 80);
  assert.equal(hitRate({ worked: 0, mixed: 2, failed: 3, unknown: 0 }), 0);
});

test("stored counts: malformed ones are dropped", () => {
  assert.deepEqual(parseResults({ ...emptyResults(), worked: 2, extra: 1 }), { worked: 2, mixed: 0, failed: 0, unknown: 0 });
  for (const bad of [undefined, null, 3, [], {}, { ...emptyResults(), failed: -1 }, { ...emptyResults(), mixed: 1.5 }]) assert.equal(parseResults(bad), undefined);
});
