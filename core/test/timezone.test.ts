/**
 * T54: local-time code under an explicit time zone. The Core uses the host's
 * local time for quiet hours (`inQuietHours`), the daily log / usage file name
 * (`dayStamp`) and the case battery text (`formatLocal`). The other tests build
 * local dates, so they pass in any zone; these pin fixed UTC instants to a zone
 * set here, including Turkey (UTC+3 all year, no daylight saving time) and a
 * zone with DST switches (Europe/Berlin, 2026-03-29 and 2026-10-25), so a
 * PC/Pi with another zone setting behaves as documented.
 *
 * Node applies a runtime `process.env.TZ` change to Date; node --test runs
 * each file in its own process, so the setting does not leak into other files.
 */
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { dayStamp } from "../src/conversation-log.js";
import { formatLocal } from "../src/device-state.js";
import { DEFAULT_QUIET_HOURS, inQuietHours } from "../src/notifications.js";

const originalTz = process.env.TZ;
after(() => {
  if (originalTz === undefined) delete process.env.TZ;
  else process.env.TZ = originalTz;
});

/** Sets the zone and checks it took effect (offset in minutes east of UTC at `probe`). */
function useZone(tz: string, probe: string, offsetEastMin: number): void {
  process.env.TZ = tz;
  assert.equal(-new Date(probe).getTimezoneOffset(), offsetEastMin, `TZ=${tz} not applied`);
}

const utc = (iso: string) => new Date(iso);
const W = (sh: number, sm: number, eh: number, em: number) => ({ startMin: sh * 60 + sm, endMin: eh * 60 + em });

test("Europe/Istanbul (UTC+3, no DST): quiet hours follow local time in winter and summer alike", () => {
  useZone("Europe/Istanbul", "2026-01-15T12:00:00Z", 180);
  assert.equal(-utc("2026-07-15T12:00:00Z").getTimezoneOffset(), 180);
  for (const month of ["01", "07"]) {
    // 00:00 local = 21:00 UTC the day before; 09:00 local = 06:00 UTC.
    assert.equal(inQuietHours(DEFAULT_QUIET_HOURS, utc(`2026-${month}-14T20:59:00Z`)), false, `${month} 23:59`);
    assert.equal(inQuietHours(DEFAULT_QUIET_HOURS, utc(`2026-${month}-14T21:00:00Z`)), true, `${month} 00:00`);
    assert.equal(inQuietHours(DEFAULT_QUIET_HOURS, utc(`2026-${month}-15T05:59:59Z`)), true, `${month} 08:59:59`);
    assert.equal(inQuietHours(DEFAULT_QUIET_HOURS, utc(`2026-${month}-15T06:00:00Z`)), false, `${month} 09:00`);
  }
});

test("Europe/Istanbul: the day stamp and local text switch at local midnight, not UTC midnight", () => {
  useZone("Europe/Istanbul", "2026-07-15T12:00:00Z", 180);
  assert.equal(dayStamp(utc("2026-07-15T20:59:59Z")), "2026-07-15");
  assert.equal(dayStamp(utc("2026-07-15T21:00:00Z")), "2026-07-16");
  assert.equal(dayStamp(utc("2026-12-31T21:30:00Z")), "2027-01-01");
  assert.equal(formatLocal(Date.parse("2026-07-15T21:05:00Z")), "2026-07-16 00:05");
});

test("Europe/Berlin spring forward (2026-03-29, 02:00 -> 03:00): the window keeps local wall-clock edges", () => {
  useZone("Europe/Berlin", "2026-01-15T12:00:00Z", 60);
  // 01:59 CET and 03:00 CEST are one minute apart; both inside 00:00-09:00.
  assert.equal(inQuietHours(DEFAULT_QUIET_HOURS, utc("2026-03-29T00:59:00Z")), true);
  assert.equal(inQuietHours(DEFAULT_QUIET_HOURS, utc("2026-03-29T01:00:00Z")), true);
  assert.equal(formatLocal(Date.parse("2026-03-29T01:00:00Z")), "2026-03-29 03:00");
  // The end is 09:00 CEST = 07:00 UTC that day (08:00 UTC the day before).
  assert.equal(inQuietHours(DEFAULT_QUIET_HOURS, utc("2026-03-29T06:59:00Z")), true);
  assert.equal(inQuietHours(DEFAULT_QUIET_HOURS, utc("2026-03-29T07:00:00Z")), false);
  assert.equal(inQuietHours(DEFAULT_QUIET_HOURS, utc("2026-03-28T07:59:00Z")), true);
  assert.equal(inQuietHours(DEFAULT_QUIET_HOURS, utc("2026-03-28T08:00:00Z")), false);
  // A window entirely inside the skipped hour is never quiet that night.
  const skipped = W(2, 0, 2, 30);
  assert.equal(inQuietHours(skipped, utc("2026-03-29T00:59:00Z")), false);
  assert.equal(inQuietHours(skipped, utc("2026-03-29T01:00:00Z")), false);
});

test("Europe/Berlin fall back (2026-10-25, 03:00 -> 02:00): the repeated hour is quiet both times", () => {
  useZone("Europe/Berlin", "2026-07-15T12:00:00Z", 120);
  const repeated = W(2, 0, 3, 0);
  assert.equal(inQuietHours(repeated, utc("2026-10-24T23:59:00Z")), false); // 01:59 CEST
  assert.equal(inQuietHours(repeated, utc("2026-10-25T00:30:00Z")), true); // 02:30 CEST
  assert.equal(inQuietHours(repeated, utc("2026-10-25T01:30:00Z")), true); // 02:30 CET
  assert.equal(inQuietHours(repeated, utc("2026-10-25T02:00:00Z")), false); // 03:00 CET
  // The day stamp does not move twice: both 02:30s are the same local day.
  assert.equal(dayStamp(utc("2026-10-25T00:30:00Z")), "2026-10-25");
  assert.equal(dayStamp(utc("2026-10-25T01:30:00Z")), "2026-10-25");
});
