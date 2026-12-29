/**
 * Which times of a type are not taken (docs/21 D3 "Blocked time"): the switches and "geçmişi sil" in
 * one rule, and `settings.json` that keeps it. Pure; the store owns the file.
 */
import { isObj, isTime, type HealthRecord } from "./record.js";
import type { HealthType } from "./types.js";

/** `[from, to]` in epoch ms, both ends included; `null` = still open (only the last one): the type is off. */
export type Blocked = ReadonlyArray<readonly [from: number, to: number | null]>;

export interface TypeSettings {
  readonly blocked: Blocked;
  /** "Geçmişi sil" is not finished: the type's folder must still go. */
  readonly purge?: true;
}

export interface HealthSettings {
  /** Another value tells the phone to start its sync from nothing. */
  readonly epoch: string;
  /** No entry = on, nothing blocked. */
  readonly types: ReadonlyMap<string, TypeSettings>;
}

const MAX_INTERVALS = 100;
const DAY_MS = 24 * 3_600_000;

export const isOff = (b: Blocked): boolean => b.at(-1)?.[1] === null;
/** Whether `[from, to]` touches a blocked time. */
export const isBlocked = (b: Blocked, from: number, to: number): boolean => b.some(([f, t]) => from <= (t ?? Infinity) && to >= f);

/**
 * A record planned for the future counts as measured when it was written. A medical one does not say when that
 * was (`modified` is the time of reading, new with every read), so it counts as undated. A medical date without a
 * time is midnight UTC, which is still to come in the first hours of a local day: less than a day ahead is no plan.
 */
export function isRefused(type: HealthType, b: Blocked, r: HealthRecord): boolean {
  if (r.start <= r.modified || (type.medical && r.start - r.modified < DAY_MS)) return isBlocked(b, r.start, r.end ?? r.start);
  const written = type.medical ? 0 : r.modified;
  return isBlocked(b, written, written);
}

export function switched(b: Blocked, on: boolean, now: number): Blocked {
  if (on !== isOff(b)) return b;
  if (on) return b.map(([f, t]) => [f, t ?? Math.max(f, now)] as const);
  const next: Blocked = [...b, [now, null]];
  if (next.length <= MAX_INTERVALS) return next;
  // The two oldest become one: what lay between them is not taken any more either.
  const [first, second, ...rest] = next as [Blocked[number], Blocked[number], ...Blocked];
  return [[first[0], second[1]], ...rest];
}

/** "Geçmişi sil": everything measured until now, whenever it arrives. */
export const cutAt = (b: Blocked, now: number): Blocked => [[0, isOff(b) ? null : now]];

/** Where the back-fill may stop: the end of a blocked time that starts at 0. */
export const sinceOf = (b: Blocked): number | undefined => (b[0]?.[0] === 0 ? (b[0][1] ?? undefined) : undefined);

export function renderSettings(s: HealthSettings): string {
  return `${JSON.stringify({ v: 1, epoch: s.epoch, types: Object.fromEntries(s.types) })}\n`;
}

/** Strict: a file that cannot be trusted as a whole is corrupt (= every type off). Types of a newer Core are kept. */
export function validateSettings(v: unknown): HealthSettings | undefined {
  if (!isObj(v) || v.v !== 1 || typeof v.epoch !== "string" || v.epoch === "" || !isObj(v.types)) return undefined;
  const types = new Map<string, TypeSettings>();
  for (const [id, t] of Object.entries(v.types)) {
    if (!/^[a-z][a-z0-9_]{0,63}$/.test(id) || !isObj(t) || !Array.isArray(t.blocked)) return undefined;
    if (t.purge !== undefined && t.purge !== true) return undefined;
    const blocked = t.blocked as unknown[];
    const ok = blocked.every((x, i) => {
      if (!Array.isArray(x) || x.length !== 2 || !isTime(x[0])) return false;
      return x[1] === null ? i === blocked.length - 1 : isTime(x[1]) && x[1] >= x[0];
    });
    if (!ok) return undefined;
    types.set(id, { blocked: blocked as unknown as Blocked, ...(t.purge ? { purge: true } : {}) });
  }
  return { epoch: v.epoch, types };
}
