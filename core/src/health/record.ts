/**
 * Records and day aggregates as the phone sends them (docs/21 D2): strict validation into the stored
 * form. The stored form is canonical (fixed key order), so two equal records have equal JSON.
 * Nothing here throws or says what was wrong with a value: a bad record is only counted.
 */
import type { HealthType } from "./types.js";

/** Times from here on are a broken clock; it also keeps every day at four digits (they become file names). */
export const MAX_TIME_MS = Date.UTC(2100, 0, 1) - 1;
const MAX_ID_CHARS = 300;
const MAX_APP_CHARS = 200;
const MAX_VALUES = 60;
const MAX_SERIES_ROWS = 1000;
const MAX_ROW = 8;
/** Longest texts, in characters. */
const TEXT_CHARS = { title: 2000, notes: 2000, meal: 2000, fhir: 64 * 1024 } as const;

export type Values = Record<string, number>;

/** One stored record; its id is the key it is stored under. */
export interface HealthRecord {
  start: number;
  end?: number;
  offset?: number;
  app?: string;
  modified: number;
  values?: Values;
  series?: Record<string, Array<Array<number | null>>>;
  text?: Partial<Record<keyof typeof TEXT_CHARS, string>>;
}

export const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
export const isTime = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0 && (v as number) <= MAX_TIME_MS;

/** A key that could reach `Object.prototype` (`__proto__`, `constructor`, …) is never taken from outside. */
export const isRecordId = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= MAX_ID_CHARS && !(v in Object.prototype);

/** Numbers under short names, sorted by name; undefined = not valid. */
export function parseValues(v: unknown): Values | undefined {
  if (!isObj(v)) return undefined;
  const keys = Object.keys(v).sort();
  if (keys.length > MAX_VALUES) return undefined;
  const out: Values = {};
  for (const k of keys) {
    const n = v[k];
    if (!/^[a-z][A-Za-z0-9]{0,31}$/.test(k) || k in Object.prototype || typeof n !== "number" || !Number.isFinite(n)) return undefined;
    out[k] = n;
  }
  return out;
}

/** HC's aggregate of one day: any amounts for a total, exactly avg / min / max for stats. */
export function parseAggregate(type: HealthType, v: unknown): Values | undefined {
  const all = parseValues(v);
  if (!all || Object.keys(all).length === 0) return undefined;
  if (type.day !== "stats-hc") return all;
  const { avg, min, max } = all;
  return avg === undefined || min === undefined || max === undefined ? undefined : { avg, min, max };
}

/** `null` in an optional field counts as absent, an unknown field is dropped; undefined = a bad record. */
export function parseRecord(type: HealthType, raw: unknown): { id: string; record: HealthRecord } | undefined {
  if (!isObj(raw) || !isRecordId(raw.id) || !isTime(raw.modified)) return undefined;
  const text = parseText(raw.text ?? {});
  const series = parseSeries(type, raw.series ?? {});
  const values = parseValues(raw.values ?? {});
  if (!text || !series || !values) return undefined;
  const start = type.medical ? medicalStart(text.fhir) : raw.start;
  if (!isTime(start)) return undefined;
  const record: HealthRecord = { start, modified: raw.modified };
  const end = type.medical ? undefined : (raw.end ?? undefined);
  if (end !== undefined) {
    if (!isTime(end) || end < start) return undefined;
    record.end = end;
  }
  const offset = raw.offset ?? undefined;
  if (offset !== undefined) {
    if (!Number.isInteger(offset) || Math.abs(offset as number) > 1080) return undefined;
    record.offset = offset as number;
  }
  const app = raw.app ?? "";
  if (typeof app !== "string" || app.length > MAX_APP_CHARS || !/^[\w.-]*$/.test(app)) return undefined;
  if (app !== "") record.app = app;
  if (Object.keys(values).length > 0) record.values = values;
  if (Object.keys(series).length > 0) record.series = series;
  if (Object.keys(text).length > 0) record.text = text;
  return { id: raw.id, record };
}

function parseSeries(type: HealthType, v: unknown): NonNullable<HealthRecord["series"]> | undefined {
  if (!isObj(v)) return undefined;
  const out: NonNullable<HealthRecord["series"]> = {};
  let total = 0;
  for (const name of type.series ?? []) {
    const rows = v[name] ?? undefined;
    if (rows === undefined) continue;
    if (!Array.isArray(rows) || (total += rows.length) > MAX_SERIES_ROWS) return undefined;
    for (const row of rows as unknown[]) {
      if (!Array.isArray(row) || row.length === 0 || row.length > MAX_ROW) return undefined;
      if (!row.every((n) => n === null || (typeof n === "number" && Number.isFinite(n)))) return undefined;
    }
    if (rows.length > 0) out[name] = rows as Array<Array<number | null>>;
  }
  return out;
}

function parseText(v: unknown): NonNullable<HealthRecord["text"]> | undefined {
  if (!isObj(v)) return undefined;
  const out: NonNullable<HealthRecord["text"]> = {};
  for (const [key, max] of Object.entries(TEXT_CHARS) as Array<[keyof typeof TEXT_CHARS, number]>) {
    const s = v[key] ?? "";
    if (typeof s !== "string" || s.length > max) return undefined;
    if (s !== "") out[key] = s;
  }
  return out;
}

/** Where a FHIR resource says when it happened, best first (D2). */
const FHIR_DATES = [
  "effectiveDateTime", "effectivePeriod.start", "occurrenceDateTime", "performedDateTime", "performedPeriod.start", "onsetDateTime",
  "authoredOn", "dateAsserted", "period.start", "recordedDate", "issued",
];

/** The start of a medical record, 0 = undated. A date before 1970 cannot be placed either: 0. */
function medicalStart(fhir: string | undefined): number {
  let doc: unknown;
  try {
    doc = JSON.parse(fhir ?? "");
  } catch {
    return 0;
  }
  if (!isObj(doc)) return 0;
  for (const path of FHIR_DATES) {
    const [field = "", part] = path.split(".");
    const outer = doc[field];
    const ms = fhirTime(part === undefined ? outer : isObj(outer) ? outer[part] : undefined);
    if (ms !== undefined) return isTime(ms) ? ms : 0;
  }
  return 0;
}

/** FHIR: YYYY, YYYY-MM, YYYY-MM-DD or a time with a zone; without one only its date counts (never the host's zone). */
function fhirTime(v: unknown): number | undefined {
  const m = typeof v === "string" ? /^(\d{4}(?:-\d{2}(?:-\d{2})?)?)(T[\d:.]+(?:Z|[+-]\d{2}:\d{2}))?/.exec(v) : null;
  if (!m) return undefined;
  const ms = Date.parse(m[1]?.length === 10 && m[2] ? m[1] + m[2] : (m[1] ?? ""));
  return Number.isNaN(ms) ? undefined : ms;
}

/** Whether storing `next` over `old` would change nothing. A medical record's `modified` is only the time of reading. */
export function sameRecord(type: HealthType, old: HealthRecord, next: HealthRecord): boolean {
  return JSON.stringify(type.medical ? { ...old, modified: next.modified } : old) === JSON.stringify(next);
}
