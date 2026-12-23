/**
 * When a job runs (docs/19 D4). Pure: the caller gives the time, the local zone is the host's.
 *
 * An occurrence is a local day plus the job's time on that weekday; its identity is the local day,
 * so a day has one occurrence whichever of the two times it uses. A time that does not exist
 * on a day (DST) is the shifted one, a repeated one the first (`new Date(y, m, d, h, min)`).
 */

/** A run that would start this long after its time, or later, is skipped for that day. */
export const JOB_LATE_MS = 60 * 60_000;

const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

export const isJobTime = (v: unknown): v is string => typeof v === "string" && TIME_RE.test(v);

/** A second time for the marked weekdays (T84.1). `days`: 1 = Monday ... 7 = Sunday, ascending; none = the time is not used. */
export interface OfficeDays {
  readonly time: string;
  readonly days: readonly number[];
}

/** When a job is due: `time`, on a marked office day `office.time` instead. */
export interface JobTimes {
  readonly time: string;
  readonly office?: OfficeDays;
}

export function isOfficeDays(v: unknown): v is OfficeDays {
  if (typeof v !== "object" || v === null) return false;
  const { time, days } = v as Record<string, unknown>;
  if (!isJobTime(time) || !Array.isArray(days) || new Set(days).size !== days.length) return false;
  return days.every((d) => Number.isInteger(d) && d >= 1 && d <= 7);
}

/** For the log: `09:00`, or `09:00, 07:45 on weekdays 1,3,5`. */
export const jobTimesText = ({ time, office }: JobTimes): string =>
  office && office.days.length > 0 ? `${time}, ${office.time} on weekdays ${office.days.join(",")}` : time;

export interface Occurrence {
  /** `YYYY-MM-DD`, local. */
  day: string;
  /** Epoch ms. */
  due: number;
}

const pad = (n: number) => String(n).padStart(2, "0");

/** `HH:MM`, local. */
export const clockText = (d: Date): string => `${pad(d.getHours())}:${pad(d.getMinutes())}`;

/** The occurrence `offset` days from the local day of `now`; undefined for an invalid time. */
export function occurrenceOn({ time, office }: JobTimes, now: Date, offset = 0): Occurrence | undefined {
  // Noon: never skipped or repeated by a DST change.
  const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset, 12);
  const m = TIME_RE.exec(office?.days.includes(day.getDay() || 7) ? office.time : time);
  if (!m) return undefined;
  const [y, mo, d] = [day.getFullYear(), day.getMonth(), day.getDate()];
  return { day: `${y}-${pad(mo + 1)}-${pad(d)}`, due: new Date(y, mo, d, Number(m[1]), Number(m[2])).getTime() };
}

/** Whether `now` is in the time an occurrence may (still) start. */
export const inWindow = (o: Occurrence, now: Date): boolean => o.due <= now.getTime() && now.getTime() < o.due + JOB_LATE_MS;

/**
 * The occurrence to run now, if any: today's or yesterday's (the window may cross midnight), not
 * before `since` (when the job was switched on or its time changed), and only a day after the last one
 * that ran: a clock set back to an earlier day must not run it again.
 */
export function dueOccurrence(job: JobTimes & { since: string; lastDay?: string }, now: Date): Occurrence | undefined {
  for (const offset of [0, -1]) {
    const o = occurrenceOn(job, now, offset);
    if (o && inWindow(o, now) && o.due >= Date.parse(job.since) && (job.lastDay === undefined || o.day > job.lastDay)) return o;
  }
  return undefined;
}

/** The occurrence of a stored day (`YYYY-MM-DD`). */
export function occurrenceOfDay(times: JobTimes, day: string): Occurrence | undefined {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  return occurrenceOn(times, new Date(y, m - 1, d, 12));
}
