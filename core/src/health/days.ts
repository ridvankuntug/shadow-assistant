/**
 * Local days and the summary of one day (docs/21 D4). Computed when it is read, never stored: HC's
 * aggregate if there is one that may be used, else from the records of the day.
 */
import type { HealthRecord, Values } from "./record.js";
import { isBlocked, type Blocked } from "./settings.js";
import type { HealthType } from "./types.js";

const HOUR_MS = 3_600_000;
export const DAY_MS = 24 * HOUR_MS;

/** The home's zone, as clock.ts. The Swedish date form is YYYY-MM-DD. */
const HOME_DAY = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Istanbul", year: "numeric", month: "2-digit", day: "2-digit" });

/** `YYYY-MM-DD` at `ms`; `offset`: minutes from UTC, absent = Europe/Istanbul. */
export function localDay(ms: number, offset?: number): string {
  return offset === undefined ? HOME_DAY.format(ms) : new Date(ms + offset * 60_000).toISOString().slice(0, 10);
}

/** Whether `v` is a real calendar day that can be a file name (years 1970-2099). */
export function isDay(v: string): boolean {
  if (!/^(19[7-9]\d|20\d\d)-\d{2}-\d{2}$/.test(v)) return false;
  const ms = Date.parse(`${v}T00:00:00Z`);
  return !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 10) === v;
}

/**
 * Whether a day may hold blocked time. The aggregate is of the phone's local day and does not say its zone, so
 * the day counts from its first moment anywhere (UTC+14) to its last (UTC-12).
 */
export function isDayBlocked(b: Blocked, day: string): boolean {
  const utc = Date.parse(`${day}T00:00:00Z`);
  return isBlocked(b, utc - 14 * HOUR_MS, utc + DAY_MS + 12 * HOUR_MS - 1);
}

/** The day a record belongs to: of its start, for a session of its end (a night belongs to the morning). */
export function dayOf(type: HealthType, r: HealthRecord): string {
  return localDay(type.day === "session" ? (r.end ?? r.start) : r.start, r.offset);
}

export interface Stats {
  avg: number;
  min: number;
  max: number;
}

export type DaySummary =
  | { kind: "total"; values: Values }
  /** Per value key; an aggregate is under the type's `main`. */
  | { kind: "stats"; values: Record<string, Stats> }
  | { kind: "last"; start: number; values: Values }
  | { kind: "count"; count: number }
  /** `stages`: ms per HC stage, sleep with stages only; `ms` is without the awake ones. */
  | { kind: "session"; ms: number; stages?: Readonly<Record<number, number>>; count: number };

/** One day from the records of that day and HC's aggregate; undefined = nothing to say. */
export function summarizeDay(type: HealthType, day: string, records: readonly HealthRecord[], aggregate: Values | undefined, blocked: Blocked): DaySummary | undefined {
  // A blocked part: the aggregate would hold refused data, or lack what came after it. Not so if the blocked time began
  // when the day was over at home: it was stored before (none is taken since), and an old day must not change.
  if (aggregate && !isDayBlocked(blocked.filter(([from]) => localDay(from) <= day), day)) {
    if (type.day === "total-hc") return { kind: "total", values: aggregate };
    const { avg, min, max } = aggregate;
    if (type.main && avg !== undefined && min !== undefined && max !== undefined) return { kind: "stats", values: { [type.main]: { avg, min, max } } };
  }
  if (records.length === 0) return undefined;
  switch (type.day) {
    case "total-hc":
      return { kind: "total", values: totals(type, records) };
    case "stats-hc":
    case "stats":
      return { kind: "stats", values: stats(type, records) };
    case "last": {
      const r = records.reduce((a, b) => (b.start > a.start || (b.start === a.start && b.modified > a.modified) ? b : a));
      return { kind: "last", start: r.start, values: r.values ?? {} };
    }
    case "count":
      return { kind: "count", count: records.length };
    case "session":
      return sessions(type, records);
    case "none":
      return undefined;
  }
}

/** The amounts of a record, without its codes. */
function amounts(type: HealthType, r: HealthRecord): Array<[string, number]> {
  if (type.id === "activity_intensity") return [["min", ((r.end ?? r.start) - r.start) / 60_000]];
  return Object.entries(r.values ?? {}).filter(([k]) => !type.codes?.includes(k));
}

/** Per key the largest sum of one app: phone and watch count the same steps. */
function totals(type: HealthType, records: readonly HealthRecord[]): Values {
  const apps = new Map<string, Values>();
  for (const r of records) {
    const sum = apps.get(r.app ?? "") ?? {};
    apps.set(r.app ?? "", sum);
    for (const [k, n] of amounts(type, r)) sum[k] = (sum[k] ?? 0) + n;
  }
  const out: Values = {};
  for (const sum of apps.values()) for (const [k, n] of Object.entries(sum)) out[k] = Math.max(out[k] ?? n, n);
  return out;
}

function stats(type: HealthType, records: readonly HealthRecord[]): Record<string, Stats> {
  const acc = new Map<string, Stats & { weight: number }>();
  const add = (key: string, avg: number, min: number, max: number, weight: number) => {
    const a = acc.get(key);
    if (!a) acc.set(key, { avg, min, max, weight });
    else acc.set(key, { avg: (a.avg * a.weight + avg * weight) / (a.weight + weight), min: Math.min(a.min, min), max: Math.max(a.max, max), weight: a.weight + weight });
  };
  for (const r of records) {
    const v = r.values ?? {};
    // A sampled record already holds its own mean, lowest and highest.
    if (type.main === "avg") {
      if (v.avg !== undefined) add("avg", v.avg, v.min ?? v.avg, v.max ?? v.avg, v.n && v.n > 0 ? v.n : 1);
    } else for (const [k, n] of amounts(type, r)) add(k, n, n, n, 1);
  }
  return Object.fromEntries([...acc].map(([k, { avg, min, max }]) => [k, { avg, min, max }]));
}

/** HC sleep stages: awake, out of bed, awake in bed. */
const AWAKE: readonly unknown[] = [1, 3, 7];

/** Two apps record the same night: of overlapping sessions one counts, best the one with stages. */
function sessions(type: HealthType, records: readonly HealthRecord[]): DaySummary {
  const groups: HealthRecord[][] = [];
  let until = -1;
  for (const r of [...records].sort((a, b) => a.start - b.start)) {
    if (r.start < until) groups.at(-1)?.push(r);
    else groups.push([r]);
    until = Math.max(until, r.end ?? r.start);
  }
  let ms = 0;
  let sum: Record<number, number> | undefined;
  for (const group of groups) {
    const length = (r: HealthRecord) => (r.end ?? r.start) - r.start;
    const staged = group.filter((r) => r.series?.stages);
    const best = (staged.length > 0 ? staged : group).reduce((a, b) => (length(b) > length(a) ? b : a));
    const stages = type.id === "sleep" ? best.series?.stages : undefined;
    if (!stages) {
      ms += length(best);
      continue;
    }
    sum ??= {};
    for (const [from, to, stage] of stages) {
      if (typeof from !== "number" || typeof to !== "number" || typeof stage !== "number" || to <= from) continue;
      sum[stage] = (sum[stage] ?? 0) + (to - from) * 1000;
      if (!AWAKE.includes(stage)) ms += (to - from) * 1000;
    }
  }
  return { kind: "session", ms, ...(sum ? { stages: sum } : {}), count: groups.length };
}
