/** Daily usage threshold (T73.1, docs/04 §Daily usage threshold). The clock is injected. */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { parseDailyBudget } from "../src/config.js";
import type { RaiseInput } from "../src/notifications.js";
import { parseRouterConfig } from "../src/router-config.js";
import { TieredRouter } from "../src/router.js";
import { BUDGET_NOTICE, DailyUsageBudget, TOLD_FILE } from "../src/usage-budget.js";
import { UsageLog } from "../src/usage-log.js";

const base = mkdtempSync(join(tmpdir(), "shadow-budget-test-"));
after(() => rmSync(base, { recursive: true, force: true }));

let counter = 0;
function setup(o: { limitUsd?: number; file?: string } = {}) {
  const dataDir = join(base, `d${++counter}`);
  let at = new Date(2026, 11, 23, 22, 0, 0);
  if (o.file !== undefined) {
    mkdirSync(join(dataDir, "usage"), { recursive: true });
    writeFileSync(join(dataDir, "usage", "2026-12-23.jsonl"), o.file);
  }
  const calls: Array<["raise", RaiseInput] | ["resolve", string]> = [];
  const make = () => new DailyUsageBudget({ limitUsd: o.limitUsd ?? 1, dataDir, now: () => at });
  const notices = {
    raise: async (input: RaiseInput) => ({ ok: calls.push(["raise", input]) > 0 }),
    resolve: async (source: string, key: string) => void calls.push(["resolve", `${source}:${key}`]),
    flush: async () => true,
  };
  return { dataDir, make, notices, calls, raises: () => calls.filter((c) => c[0] === "raise"), setTime: (d: Date) => (at = d), now: () => at };
}

test("tier 3 closes at 80 % of the limit, the user is told once, midnight opens it again", () => {
  const s = setup();
  const b = s.make();
  b.start(s.notices);
  b.add({ costUsd: 0.79 });
  assert.equal(b.tier3Open(), true);
  assert.equal(s.raises().length, 0);
  b.add({ costUsd: 0.01 });
  assert.equal(b.tier3Open(), false);
  b.add({ costUsd: 5 });
  assert.equal(b.tier3Open(), false);
  assert.equal(s.raises().length, 1);
  const item = s.raises()[0]?.[1] as RaiseInput;
  assert.deepEqual([item.source, item.key, item.urgency], [BUDGET_NOTICE.source, BUDGET_NOTICE.key, "normal"]);
  assert.match(item.body ?? "", /^23\.12 .*%80/);

  s.setTime(new Date(2026, 11, 24, 0, 0, 0));
  assert.equal(b.tier3Open(), true);
  assert.equal(b.spentUsd, 0);
  assert.deepEqual(s.calls.at(-1), ["resolve", `${BUDGET_NOTICE.source}:${BUDGET_NOTICE.key}`]);
  b.add({ costUsd: 0.8 });
  assert.equal(b.tier3Open(), false);
  assert.equal(s.raises().length, 2, "a new day is told again");
});

test("records without a usable cost count as 0", () => {
  const b = setup().make();
  for (const costUsd of [undefined, Number.NaN, -1, Number.POSITIVE_INFINITY]) b.add({ costUsd });
  assert.equal(b.spentUsd, 0);
});

test("a restart keeps today's sum; broken lines are skipped", () => {
  const s = setup({ file: '{"costUsd":0.5}\n{"model":"none"}\nnull\n{"costUsd":"9"}\n{"costUsd":0.4}\n{"costUs' });
  const b = s.make();
  assert.ok(Math.abs(b.spentUsd - 0.9) < 1e-9);
  assert.equal(b.tier3Open(), false);
  assert.equal(s.calls.length, 0, "no inbox yet");
  b.start(s.notices);
  assert.equal(s.raises().length, 1);
});

test("told once a day also across a restart: an item the user deleted does not come back", async () => {
  const s = setup({ file: '{"costUsd":0.9}\n' });
  s.make().start(s.notices);
  const file = join(s.dataDir, "usage", TOLD_FILE);
  for (let i = 0; i < 200 && !(existsSync(file) && readFileSync(file, "utf8") !== ""); i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(readFileSync(file, "utf8"), "2026-12-23");
  const again = s.make();
  again.start(s.notices);
  assert.equal(again.tier3Open(), false);
  assert.equal(s.raises().length, 1);
});

test("the first record of a new day closes tier 3 again: the old item goes, a new one with the new date comes", () => {
  const s = setup();
  const b = s.make();
  b.start(s.notices);
  b.add({ costUsd: 0.9 });
  s.setTime(new Date(2026, 11, 24, 0, 5, 0));
  b.add({ costUsd: 0.85 });
  assert.equal(b.tier3Open(), false);
  assert.deepEqual(s.calls.map((c) => c[0]), ["resolve", "raise", "resolve", "raise"]);
  assert.match((s.raises()[1]?.[1] as RaiseInput).body ?? "", /^24\.12 /);
});

test("a clock set back over midnight keeps the sum and tells nobody twice; a clock that was days ahead starts from the file", () => {
  const s = setup({ file: '{"costUsd":0.3}\n' });
  s.setTime(new Date(2026, 11, 24, 0, 5, 0));
  const b = s.make();
  b.start(s.notices);
  b.add({ costUsd: 0.9 });
  s.setTime(new Date(2026, 11, 23, 23, 55, 0));
  assert.equal(b.tier3Open(), false);
  b.add({ costUsd: 0.1 });
  s.setTime(new Date(2026, 11, 24, 0, 6, 0));
  assert.equal(b.spentUsd, 1);
  assert.equal(s.raises().length, 1);

  s.setTime(new Date(2027, 5, 1));
  assert.equal(b.spentUsd, 0);
  s.setTime(new Date(2026, 11, 23, 22, 0, 0));
  assert.equal(b.spentUsd, 0.3);
});

test("told only once the item is on disk: a crash before that tells the user again", async () => {
  const s = setup({ file: '{"costUsd":0.9}\n' });
  let written = () => {};
  const disk = new Promise<boolean>((r) => (written = () => r(false)));
  s.make().start({ ...s.notices, flush: () => disk });
  const file = join(s.dataDir, "usage", TOLD_FILE);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(existsSync(file), false);
  s.make().start(s.notices); // the Core crashed and started again
  assert.equal(s.raises().length, 2);
  const other = setup({ file: '{"costUsd":0.9}\n' });
  other.make().start({ ...other.notices, flush: async () => false });
  written();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(existsSync(join(other.dataDir, "usage", TOLD_FILE)), false, "a failed write is no write");
});

test("a restart below the threshold removes an item left from an earlier day", () => {
  const s = setup();
  s.make().start(s.notices);
  assert.deepEqual(s.calls, [["resolve", `${BUDGET_NOTICE.source}:${BUDGET_NOTICE.key}`]]);
});

test("a failing inbox changes nothing", async () => {
  const s = setup();
  const b = s.make();
  b.start({ raise: () => Promise.reject(new Error("x")), resolve: () => Promise.reject(new Error("x")), flush: async () => true });
  b.add({ costUsd: 2 });
  await new Promise((r) => setImmediate(r));
  assert.equal(b.tier3Open(), false);
});

test("the usage log hands every record on, and the file it wrote seeds the next start", async () => {
  const s = setup();
  const b = s.make();
  const log = new UsageLog(s.dataDir, s.now);
  log.onRecord = (r) => b.add(r);
  void log.append({ turnId: "memory-extract", model: "m", inputTokens: 1, outputTokens: 1, durationMs: 1, costUsd: 0.3 });
  void log.append({ turnId: "t1", tier: 3, model: "m", inputTokens: 1, outputTokens: 1, durationMs: 1, costUsd: 0.2 });
  await log.flush();
  assert.equal(b.spentUsd, 0.5);
  assert.equal(s.make().spentUsd, 0.5);
});

test("router: a closed tier 3 sends its requests to tier 2, also when the user asks for the strong analysis; other tiers stay", () => {
  let open = true;
  const router = new TieredRouter({
    config: parseRouterConfig('version: 1\nrules:\n  - id: deep\n    tier: 3\n    patterns: ["* derin analiz *"]\n  - id: long\n    tier: 2\n    patterns: ["* özetle *"]\n'),
    models: { 1: "h", 2: "s", 3: "o" },
    tier3Open: () => open,
  });
  const route = (text: string) => router.route({ text, source: "text", device: "d" });
  assert.deepEqual(route("bunu derin analiz et"), { model: "o", tier: 3, rule: "deep", source: "static" });
  open = false;
  assert.deepEqual(route("bunu derin analiz et"), { model: "s", tier: 2, rule: "deep", source: "static", budget: true });
  assert.deepEqual(route("bunu özetle"), { model: "s", tier: 2, rule: "long", source: "static" });
  assert.equal(route("selam").tier, 1);
});

test("CORE_DAILY_BUDGET_USD: off by default, a positive amount, a typo stops the Core", () => {
  for (const v of [undefined, "", "  ", "off", "0", "No"]) assert.equal(parseDailyBudget(v), undefined);
  assert.equal(parseDailyBudget(" 1.5 "), 1.5);
  for (const v of ["1,5", "-1", "abc", "Infinity"]) assert.throws(() => parseDailyBudget(v), /CORE_DAILY_BUDGET_USD/);
});
