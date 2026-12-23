/** When a scheduled job is due (docs/19 D4): pure, in several host time zones. */
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { clockText, dueOccurrence, isJobTime, isOfficeDays, jobTimesText, occurrenceOfDay, occurrenceOn, type JobTimes } from "../src/jobs/schedule.js";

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
  assert.equal(occurrenceOn({ time: "25:00" }, new Date()), undefined);
  assert.equal(clockText(at(2026, 1, 2, 7, 5)), "07:05");
  assert.deepEqual(occurrenceOfDay({ time: "23:30" }, "2026-12-31"), { day: "2026-12-31", due: at(2026, 12, 31, 23, 30).getTime() });
});

test("Europe/Istanbul: the host's local time", () => {
  process.env.TZ = "Europe/Istanbul";
  assert.equal(new Date(occurrenceOn({ time: "09:00" }, new Date("2026-12-22T00:30:00Z"))?.due ?? 0).toISOString(), "2026-12-22T06:00:00.000Z");
});

test("Europe/Berlin, clocks forward: a time that does not exist runs once, one hour later", () => {
  process.env.TZ = "Europe/Berlin";
  const o = occurrenceOn({ time: "02:30" }, new Date("2027-03-28T10:00:00Z"));
  assert.deepEqual([o?.day, new Date(o?.due ?? 0).toISOString()], ["2027-03-28", "2027-03-28T01:30:00.000Z"]); // 03:30 local
  assert.equal(day("02:30", new Date("2027-03-28T01:31:00Z")), "2027-03-28");
  assert.equal(day("02:30", new Date("2027-03-28T01:31:00Z"), { lastDay: "2027-03-28" }), undefined);
});

test("Europe/Berlin, clocks back: a repeated time runs at the first one only", () => {
  process.env.TZ = "Europe/Berlin";
  assert.equal(new Date(occurrenceOn({ time: "02:30" }, new Date("2027-10-31T10:00:00Z"))?.due ?? 0).toISOString(), "2027-10-31T00:30:00.000Z");
  assert.equal(day("02:30", new Date("2027-10-31T01:30:00Z"), { lastDay: "2027-10-31" }), undefined);
  assert.equal(day("23:00", new Date("2027-10-31T22:10:00Z")), "2027-10-31");
});

// ---------------------------------------------------------------- office days (T84.1); 2026-12-21 is a Monday

const TWO: JobTimes = { time: "09:00", office: { time: "07:45", days: [1, 3, 5] } };
const day2 = (now: Date, o: Partial<JobTimes> & { since?: string; lastDay?: string } = {}) => dueOccurrence({ ...TWO, since: LONG_AGO, ...o }, now)?.day;

test("office days: a marked weekday has only its own time, the others only theirs, all week", () => {
  for (let d = 21; d <= 27; d++) {
    const office = [21, 23, 25].includes(d);
    const key = `2026-12-${d}`;
    assert.equal(day2(at(2026, 12, d, 7, 44, 59)), undefined, key);
    assert.equal(day2(at(2026, 12, d, 7, 45)), office ? key : undefined, key);
    assert.equal(day2(at(2026, 12, d, 8, 44, 59)), office ? key : undefined, key);
    assert.equal(day2(at(2026, 12, d, 9, 0)), office ? undefined : key, key);
    assert.equal(day2(at(2026, 12, d, 9, 0), { lastDay: key }), undefined, key);
  }
  assert.equal(day2(at(2026, 12, 27, 7, 45), { office: { time: "07:45", days: [7] } }), "2026-12-27"); // 7 = Sunday
  for (const office of [undefined, { time: "07:45", days: [] }]) assert.equal(dueOccurrence({ time: "09:00", since: LONG_AGO, ...(office ? { office } : {}) }, at(2026, 12, 21, 9, 0))?.day, "2026-12-21");
});

test("office days across midnight: the weekday of the occurrence counts, not of the clock", () => {
  const late: JobTimes = { time: "12:00", office: { time: "23:30", days: [1] } };
  assert.equal(day2(at(2026, 12, 22, 0, 29), late), "2026-12-21");
  assert.equal(day2(at(2026, 12, 22, 0, 10), { ...late, lastDay: "2026-12-21" }), undefined);
  assert.equal(day2(at(2026, 12, 23, 0, 10), late), undefined);
  // Both days in their 60 minutes: the newer one, and the older one never after it.
  const close: JobTimes = { time: "00:10", office: { time: "23:30", days: [1] } };
  assert.equal(day2(at(2026, 12, 22, 0, 15), close), "2026-12-22");
  assert.equal(day2(at(2026, 12, 22, 0, 16), { ...close, lastDay: "2026-12-22" }), undefined);
  assert.deepEqual(occurrenceOfDay(close, "2026-12-21")?.due, at(2026, 12, 21, 23, 30).getTime());
});

test("office days on both DST Sundays of Europe/Berlin: the shifted and the first time, once", () => {
  process.env.TZ = "Europe/Berlin";
  const sunday: JobTimes = { time: "09:00", office: { time: "02:30", days: [7] } };
  assert.equal(new Date(occurrenceOn(sunday, new Date("2027-03-28T10:00:00Z"))?.due ?? 0).toISOString(), "2027-03-28T01:30:00.000Z");
  assert.equal(new Date(occurrenceOn(sunday, new Date("2027-10-31T10:00:00Z"))?.due ?? 0).toISOString(), "2027-10-31T00:30:00.000Z");
  assert.equal(day2(new Date("2027-10-31T01:30:00Z"), { ...sunday, lastDay: "2027-10-31" }), undefined);
  assert.equal(new Date(occurrenceOn(sunday, new Date("2027-03-29T10:00:00Z"))?.due ?? 0).toISOString(), "2027-03-29T07:00:00.000Z");
});

test("office days: what is valid, and the log text", () => {
  for (const days of [[], [1], [7, 1], [1, 2, 3, 4, 5, 6, 7]]) assert.ok(isOfficeDays({ time: "07:45", days }));
  for (const bad of [null, [], {}, { time: "7:45", days: [] }, { time: "07:45" }, ...[[0], [8], [1.5], ["1"], [1, 1], "1"].map((days) => ({ time: "07:45", days }))]) assert.equal(isOfficeDays(bad), false, JSON.stringify(bad));
  assert.deepEqual([jobTimesText(TWO), jobTimesText({ time: "09:00", office: { time: "07:45", days: [] } })], ["09:00, 07:45 on weekdays 1,3,5", "09:00"]);
});
