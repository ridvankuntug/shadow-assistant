/** When a scheduled job is due (docs/19 D4): pure, in several host time zones. */
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { clockText, dueOccurrence, isJobTime, occurrenceOfDay, occurrenceOn } from "../src/jobs/schedule.js";

const originalTz = process.env.TZ;
afterEach(() => {
  if (originalTz === undefined) delete process.env.TZ;
  else process.env.TZ = originalTz;
});

const LONG_AGO = "2020-01-01T00:00:00.000Z";
const at = (y: number, mo: number, d: number, h: number, mi: number, s = 0) => new Date(y, mo - 1, d, h, mi, s);
const day = (time: string, now: Date, o: { since?: string; lastDay?: string } = {}) => dueOccurrence({ time, since: LONG_AGO, ...o }, now)?.day;

test("due from its time until 60 minutes later, once per day", () => {
  assert.equal(day("23:00", at(2026, 12, 22, 22, 59, 59)), undefined);
  assert.equal(day("23:00", at(2026, 12, 22, 23, 0)), "2026-12-22");
  assert.equal(day("23:00", at(2026, 12, 22, 23, 59, 59)), "2026-12-22");
  assert.equal(day("23:00", at(2026, 12, 23, 0, 0)), undefined);
  assert.equal(day("23:00", at(2026, 12, 22, 23, 5), { lastDay: "2026-12-22" }), undefined);
  assert.equal(day("23:00", at(2026, 12, 22, 23, 5), { lastDay: "2026-12-21" }), "2026-12-22");
});

test("the 60 minutes may cross midnight, a month and a year; the day stays the occurrence's", () => {
  assert.equal(day("23:30", at(2026, 12, 23, 0, 29)), "2026-12-22");
  assert.equal(day("23:30", at(2027, 1, 1, 0, 10)), "2026-12-31");
  assert.equal(day("23:30", at(2026, 12, 23, 0, 30)), undefined);
  assert.equal(day("23:30", at(2026, 12, 23, 0, 10), { lastDay: "2026-12-22" }), undefined);
});

test("nothing before `since`: switched on, or its time changed, after today's time", () => {
  const since = at(2026, 12, 22, 23, 20).toISOString();
  assert.equal(day("23:00", at(2026, 12, 22, 23, 21), { since }), undefined);
  assert.equal(day("23:30", at(2026, 12, 22, 23, 30), { since }), "2026-12-22");
  assert.equal(day("23:00", at(2026, 12, 23, 23, 0), { since }), "2026-12-23");
});

test("a clock set back on the same day does not run the day again", () => {
  assert.equal(day("23:00", at(2026, 12, 22, 23, 2), { lastDay: "2026-12-22" }), undefined);
});

test("a clock set back to an earlier day runs nothing until the last run day has passed", () => {
  assert.equal(day("23:00", at(2026, 12, 21, 23, 0), { lastDay: "2026-12-22" }), undefined);
  assert.equal(day("23:30", at(2026, 12, 22, 0, 10), { lastDay: "2026-12-22" }), undefined); // yesterday's, past midnight
  assert.equal(day("23:00", at(2026, 12, 31, 23, 0), { lastDay: "2027-01-01" }), undefined);
  assert.equal(day("23:00", at(2026, 12, 23, 23, 0), { lastDay: "2026-12-22" }), "2026-12-23");
});

test("times", () => {
  for (const t of ["00:00", "09:05", "23:59"]) assert.ok(isJobTime(t), t);
  for (const t of ["24:00", "9:00", "09:60", "09:00:00", "", " 09:00", 900, null]) assert.equal(isJobTime(t), false, String(t));
  assert.equal(occurrenceOn("25:00", new Date()), undefined);
  assert.equal(clockText(at(2026, 1, 2, 7, 5)), "07:05");
  assert.deepEqual(occurrenceOfDay("23:30", "2026-12-31"), { day: "2026-12-31", due: at(2026, 12, 31, 23, 30).getTime() });
});

test("Europe/Istanbul: the host's local time", () => {
  process.env.TZ = "Europe/Istanbul";
  assert.equal(new Date(occurrenceOn("09:00", new Date("2026-12-22T00:30:00Z"))?.due ?? 0).toISOString(), "2026-12-22T06:00:00.000Z");
});

test("Europe/Berlin, clocks forward: a time that does not exist runs once, one hour later", () => {
  process.env.TZ = "Europe/Berlin";
  const o = occurrenceOn("02:30", new Date("2027-03-28T10:00:00Z"));
  assert.deepEqual([o?.day, new Date(o?.due ?? 0).toISOString()], ["2027-03-28", "2027-03-28T01:30:00.000Z"]); // 03:30 local
  assert.equal(day("02:30", new Date("2027-03-28T01:31:00Z")), "2027-03-28");
  assert.equal(day("02:30", new Date("2027-03-28T01:31:00Z"), { lastDay: "2027-03-28" }), undefined);
});

test("Europe/Berlin, clocks back: a repeated time runs at the first one only", () => {
  process.env.TZ = "Europe/Berlin";
  assert.equal(new Date(occurrenceOn("02:30", new Date("2027-10-31T10:00:00Z"))?.due ?? 0).toISOString(), "2027-10-31T00:30:00.000Z");
  assert.equal(day("02:30", new Date("2027-10-31T01:30:00Z"), { lastDay: "2027-10-31" }), undefined);
  assert.equal(day("23:00", new Date("2027-10-31T22:10:00Z")), "2027-10-31");
});
