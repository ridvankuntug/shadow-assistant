/** The summary of a day (docs/21 D4). All values are invented. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { dayOf, localDay, summarizeDay } from "../src/health/days.js";
import type { HealthRecord } from "../src/health/record.js";
import type { Blocked } from "../src/health/settings.js";
import { healthType, type HealthType } from "../src/health/types.js";

const H = 3_600_000;
const DAY = "2026-03-15";
/** 00:00 of DAY in Istanbul. */
const T0 = Date.UTC(2026, 2, 14, 21);
const type = (id: string): HealthType => healthType(id) ?? assert.fail(id);
const at = (h: number, o: Partial<HealthRecord> = {}): HealthRecord => ({ start: T0 + h * H, modified: T0 + 30 * H, ...o });
const day = (id: string, records: HealthRecord[], aggregate?: Record<string, number>, blocked: Blocked = []) => summarizeDay(type(id), DAY, records, aggregate, blocked);

test("total: phone and watch are not added up; HC's aggregate wins", () => {
  const steps = [at(8, { app: "phone", values: { count: 100 } }), at(9, { app: "phone", values: { count: 50 } }), at(8, { app: "watch", values: { count: 170 } })];
  assert.deepEqual(day("steps", steps), { kind: "total", values: { count: 170 } });
  assert.deepEqual(day("steps", steps, { count: 180 }), { kind: "total", values: { count: 180 } });
  assert.deepEqual(day("steps", [], { count: 180 }), { kind: "total", values: { count: 180 } });
  assert.equal(day("steps", []), undefined);
  assert.deepEqual(day("nutrition", [at(8, { values: { energy: 300, protein: 10, meal: 1 } }), at(13, { values: { energy: 500, meal: 2 } })]), { kind: "total", values: { energy: 800, protein: 10 } });
  assert.deepEqual(day("activity_intensity", [at(8, { end: T0 + 8.5 * H, values: { kind: 1 } })]), { kind: "total", values: { min: 30 } });
});

test("a day with a blocked part uses its records, never the aggregate", () => {
  const steps = [at(8, { values: { count: 100 } })];
  const cases: Array<[Blocked, number]> = [
    [[[T0 + 10 * H, T0 + 11 * H]], 100],
    // The phone may be in any zone: the 15th begins at 10:00 UTC on the 14th.
    [[[0, Date.UTC(2026, 2, 14, 10)]], 100],
    // Switched off during the day, or after it was over at home: an old day does not change.
    [[[T0 + 24 * H - 1, null]], 100],
    [[[T0 + 24 * H, null]], 180],
    [[[0, Date.UTC(2026, 2, 14, 10) - 1]], 180],
  ];
  for (const [blocked, count] of cases) assert.deepEqual(day("steps", steps, { count: 180 }, blocked), { kind: "total", values: { count } }, JSON.stringify(blocked));
  assert.equal(day("steps", [], { count: 180 }, [[0, T0]]), undefined);
});

test("stats: sampled records weighted by n, others per value without codes", () => {
  const hr = [at(8, { values: { avg: 60, min: 50, max: 70, n: 1 } }), at(9, { values: { avg: 100, min: 90, max: 140, n: 3 } })];
  assert.deepEqual(day("heart_rate", hr), { kind: "stats", values: { avg: { avg: 90, min: 50, max: 140 } } });
  assert.deepEqual(day("resting_heart_rate", [], { avg: 58, min: 57, max: 59 }), { kind: "stats", values: { bpm: { avg: 58, min: 57, max: 59 } } });
  assert.deepEqual(day("blood_pressure", [at(8, { values: { systolic: 120, diastolic: 80, position: 1 } }), at(9, { values: { systolic: 130, diastolic: 70, position: 2 } })]), {
    kind: "stats",
    values: { systolic: { avg: 125, min: 120, max: 130 }, diastolic: { avg: 75, min: 70, max: 80 } },
  });
});

test("last and count", () => {
  assert.deepEqual(day("weight", [at(20, { values: { kg: 80 } }), at(8, { values: { kg: 81 } })]), { kind: "last", start: T0 + 20 * H, values: { kg: 80 } });
  assert.deepEqual(day("symptoms", [at(8), at(9)]), { kind: "count", count: 2 });
  assert.equal(day("exercise_route", [at(8)]), undefined);
});

test("sleep: overlapping sessions count once, the one with stages; awake is not sleep", () => {
  const s = (from: number, to: number, stages?: number[][]): HealthRecord => at(from, { end: T0 + to * H, ...(stages ? { series: { stages } } : {}) });
  // 7 h in bed on the phone; the watch saw 6 h: 1 h light, 1 h awake, 2 h deep, 2 h REM.
  const night = [s(0, 7), s(0.5, 6.5, [[0, 3600, 4], [3600, 7200, 1], [7200, 14_400, 5], [14_400, 21_600, 6]])];
  assert.deepEqual(day("sleep", night), { kind: "session", ms: 5 * H, stages: { 1: H, 4: H, 5: 2 * H, 6: 2 * H }, count: 1 });
  // A nap on its own is added; without stages its length counts.
  assert.deepEqual(day("sleep", [...night, s(14, 15)]), { kind: "session", ms: 6 * H, stages: { 1: H, 4: H, 5: 2 * H, 6: 2 * H }, count: 2 });
  assert.deepEqual(day("exercise", [s(8, 9), s(8.5, 10), s(10, 11)]), { kind: "session", ms: 2.5 * H, count: 2 });
});

test("local days: own offset, else Istanbul; a night belongs to the morning", () => {
  assert.equal(localDay(T0), DAY);
  assert.equal(localDay(T0 - 1), "2026-03-14");
  assert.equal(localDay(T0, 0), "2026-03-14");
  assert.equal(dayOf(type("sleep"), { start: T0 - H, end: T0 + 7 * H, modified: 0 }), DAY);
  assert.equal(dayOf(type("steps"), { start: T0 - H, end: T0 + 7 * H, modified: 0 }), "2026-03-14");
  // Istanbul was at UTC+2 in the winter of 2015.
  assert.deepEqual([localDay(Date.UTC(2015, 0, 9, 22)), localDay(Date.UTC(2015, 0, 9, 22) - 1)], ["2015-01-10", "2015-01-09"]);
});
