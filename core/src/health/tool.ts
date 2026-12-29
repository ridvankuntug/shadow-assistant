/**
 * The built-in `shadow-health` service and its one tool `health` (docs/21 D9): summaries of the health data for
 * the model. Level `read`, fixed in code; it reads only, switching and deleting exist as client frames alone.
 *
 * - Never a raw record: per type a line per day, week or month, or the newest entries by name. The answer has at
 *   most MAX_TEXT characters: what does not fit gets coarser first.
 * - Titles and medical names are texts of other apps, so the whole data part goes through `externalText`; the
 *   Core's notes stay outside of it.
 * - Errors are one fixed sentence; the log gets the error's class name only.
 */
import { z } from "zod";
import { EXTERNAL_SOURCES, externalText } from "../external-text.js";
import { clipText } from "../ha-producer.js";
import type { GatewaySource, LocalTool } from "../mcp-gateway.js";
import type { ServiceDef } from "../services.js";
import { DAY_MS, isDay, localDay, type DaySummary } from "./days.js";
import { dayText, duration, exerciseName, measured, measuresOf, severityName, symptomName } from "./names.js";
import { isObj, type HealthRecord } from "./record.js";
import type { HealthStore } from "./store.js";
import { HEALTH_TYPES, healthType, type HealthType } from "./types.js";

export const HEALTH_SERVICE = "shadow-health";
export const HEALTH_TOOL = "health";

export const HEALTH_TEXT = {
  failed: "Sağlık verisi okunamadı.",
  badRange: "Tarih aralığı geçerli değil: from ve to YYYY-MM-DD biçiminde, from to'dan büyük olmadan, en çok 366 gün.",
  empty: "Henüz sağlık verisi yok.",
} as const;

export const MAX_TEXT = 4000;
/** Room for the wrapper and the Core's notes. */
const MAX_DATA = 3400;
const MAX_TYPES = 8;
const MAX_DAYS = 366;
const DEFAULT_DAYS = 7;
const MAX_ENTRIES = 20;
const MAX_NAME = 100;

const DESCRIPTION =
  "Kullanıcının telefonundan gelen sağlık verilerinin özeti (adım, uyku, nabız, kilo, egzersiz, tıbbi kayıtlar vb.; yalnız okur). " +
  "`types` verilmezse hangi türlerde veri olduğunu ve son günlerini söyler; verilirse o türlerin günlük, haftalık ya da aylık özetini, " +
  "ortalamasını ve değişimini. Değerleri yalnız kullanıcı sorunca söyle, kendiliğinden açma; hangi günün verisi olduğunu belirt. " +
  "Teşhis koyma, tedavi önerme. Veri silme ya da kaydı açıp kapatma bu araçta yok: onu kullanıcı Ayarlar'daki Sağlık bölümünden yapar.";

export type HealthSource = Pick<HealthStore, "available" | "list" | "sync" | "days" | "newest">;

/** Coarser from left to right; `entries`: how many of a type that lists its records. */
const LEVELS = [
  { by: "day", entries: MAX_ENTRIES },
  { by: "week", entries: 10 },
  { by: "month", entries: 5 },
  { by: "none", entries: 3 },
] as const;
type By = (typeof LEVELS)[number]["by"];

const TIME = new Intl.DateTimeFormat("tr-TR", { timeZone: "Europe/Istanbul", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const shown = (day: string): string => `${day.slice(8)}.${day.slice(5, 7)}.${day.slice(0, 4)}`;
const plusDays = (day: string, n: number): string => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
const daysBetween = (from: string, to: string): number => Math.round((Date.parse(to) - Date.parse(from)) / DAY_MS);
const oneLine = (s: string): string => {
  const t = s.replace(/\s+/gu, " ").trim();
  return t.length > MAX_NAME ? `${clipText(t, MAX_NAME - 1)}…` : t;
};
const mean = (all: readonly number[]): number => all.reduce((a, b) => a + b, 0) / all.length;

/** What was read for one type; rendered once per level until the answer fits. */
interface TypeData {
  type: HealthType;
  days: ReadonlyMap<string, DaySummary>;
  entries?: { records: readonly HealthRecord[]; more: boolean };
  last: string | undefined;
}
interface Range {
  from: string;
  to: string;
  today: string;
}

/** Types whose records are listed by name instead of day lines. */
const ENTRY: Readonly<Record<string, (r: HealthRecord) => string>> = {
  exercise: (r) => [exerciseName(r.values?.kind), length(r), title(r)].filter(Boolean).join(", "),
  exercise_route: () => "rota kaydı",
  planned_exercise: (r) => [exerciseName(r.values?.kind), r.values?.min ? duration(r.values.min * 60_000) : "", title(r)].filter(Boolean).join(", "),
  symptoms: (r) => [symptomName(r.values?.kind), severityName(r.values?.severity)].filter(Boolean).join(", "),
};
const length = (r: HealthRecord): string => duration((r.end ?? r.start) - r.start);
const title = (r: HealthRecord): string => (r.text?.title ? `"${oneLine(r.text.title)}"` : "");
const entryOf = (type: HealthType): ((r: HealthRecord) => string) | undefined => (type.medical ? (r) => medicalName(r.text?.fhir) : ENTRY[type.id]);

/** The name of a FHIR resource: the text of its code, else the first `display` of its code, else of the whole document. */
export function medicalName(fhir: string | undefined): string {
  const none = "adı yok";
  let doc: unknown;
  try {
    doc = JSON.parse(fhir ?? "");
  } catch {
    return none;
  }
  if (!isObj(doc)) return none;
  const codes = [doc.code, doc.vaccineCode, doc.medicationCodeableConcept];
  for (const code of codes) {
    if (isObj(code) && typeof code.text === "string" && code.text.trim() !== "") return oneLine(code.text);
  }
  // A stack, not recursion: the document may be nested as deep as its 64 KiB allow. The codes are on top: a category or
  // the patient's name can stand before them in the document.
  const open: unknown[] = [doc, ...codes.reverse()];
  while (open.length > 0) {
    const v = open.pop();
    if (typeof v !== "object" || v === null) continue;
    if (isObj(v) && typeof v.display === "string" && v.display.trim() !== "") return oneLine(v.display);
    open.push(...Object.values(v).reverse());
  }
  return none;
}

export function healthTool(store: HealthSource, log?: (msg: string) => void, now: () => number = Date.now): LocalTool {
  return {
    name: HEALTH_TOOL,
    description: DESCRIPTION,
    annotations: { readOnlyHint: true },
    shape: {
      types: z
        .array(z.enum(HEALTH_TYPES.map((t) => t.id) as [string, ...string[]]))
        .min(1)
        .max(MAX_TYPES)
        .optional()
        .describe("İstenen veri türleri. Verilmezse yalnız hangi türlerde veri olduğu söylenir."),
      from: z.string().max(10).optional().describe("İlk gün, YYYY-MM-DD. Verilmezse son 7 gün."),
      to: z.string().max(10).optional().describe("Son gün (dahil), YYYY-MM-DD. Verilmezse bugün."),
    },
    async handler(args, ctx) {
      try {
        if (!store.available) return { text: HEALTH_TEXT.failed, isError: true };
        const today = localDay(now());
        const types = [...new Set((args.types as string[] | undefined) ?? [])].flatMap((id) => healthType(id) ?? []);
        if (types.length === 0) return { text: overview(store), isError: false };
        const range = rangeOf(args.from as string | undefined, args.to as string | undefined, today);
        if (!range) return { text: HEALTH_TEXT.badRange, isError: true };
        const asked = args.from !== undefined || args.to !== undefined;
        const last = new Map(store.list().map((i) => [i.typeId, i.last]));
        const data: TypeData[] = [];
        for (const type of types) {
          ctx?.signal?.throwIfAborted();
          // Appointments, plans and medical records are rare and undated or far off: without a range the newest of all.
          const all = type.day === "none" && !asked;
          data.push({
            type,
            last: last.get(type.id),
            days: type.day === "none" ? new Map() : await store.days(type.id, range.from, range.to),
            ...(entryOf(type) ? { entries: all ? await store.newest(type.id, MAX_ENTRIES) : await store.newest(type.id, MAX_ENTRIES, range.from, range.to) } : {}),
          });
        }
        return { text: answer(store, data, range), isError: false };
      } catch (err) {
        log?.(`[shadow-core] health tool failed (${(err as NodeJS.ErrnoException)?.code ?? (err as Error)?.name ?? "error"})`);
        return { text: HEALTH_TEXT.failed, isError: true };
      }
    },
  };
}

function rangeOf(from: string | undefined, to: string | undefined, today: string): Range | undefined {
  const last = to ?? (from !== undefined && from > today ? from : today);
  if (!isDay(last)) return undefined;
  const first = from ?? plusDays(last, 1 - DEFAULT_DAYS);
  if (!isDay(first) || first > last || daysBetween(first, last) >= MAX_DAYS) return undefined;
  return { from: first, to: last, today };
}

/** The Core's own notes, outside the wrapper. */
function notes(store: HealthSource, ids: ReadonlySet<string>, cut: boolean): string[] {
  const off = store.list().filter((i) => !i.enabled && ids.has(i.typeId));
  const { sync } = store;
  return [
    sync ? `Son eşitleme: ${shown(localDay(sync.at))} ${TIME.format(sync.at)}${sync.backfill ? "; geçmiş hâlâ aktarılıyor, eski günler eksik olabilir" : ""}.` : "Telefon henüz hiç eşitleme yapmadı.",
    ...(off.length > 0 ? [`Kaydı kapalı olan türler (yeni veri gelmez): ${off.map((i) => i.label).join(", ")}.`] : []),
    ...(cut ? ["Sığmayan ayrıntı kısaltıldı; daha dar bir aralık ya da daha az tür sorulabilir."] : []),
  ];
}

function overview(store: HealthSource): string {
  const known = store.list().filter((i) => i.last !== undefined);
  const lines = known.map((i) => `${i.label} (${i.typeId}): ${shown(i.last as string)}${i.enabled ? "" : ", kapalı"}`);
  return [
    ...(lines.length > 0 ? ["Verisi olan türler ve son günleri (kapalı: yeni veri kaydedilmiyor):", externalText(EXTERNAL_SOURCES.phone, lines.join("\n"))] : [HEALTH_TEXT.empty]),
    "Tarihi olmayan tıbbi kayıtlar burada görünmez; türü verilerek sorulabilir.",
    ...notes(store, new Set(), false),
  ].join("\n");
}

function answer(store: HealthSource, data: readonly TypeData[], range: Range): string {
  const span = daysBetween(range.from, range.to) + 1;
  const first = span <= 31 ? 0 : span <= 92 ? 1 : 2;
  let text = "";
  let cut = false;
  for (const [i, level] of LEVELS.entries()) {
    // The range decides how days are grouped, the size how much further that must go.
    const by = LEVELS[Math.max(i, first)]?.by ?? "none";
    text = data.map((d) => section(d, range, by, level.entries)).join("\n");
    cut = i > 0;
    if (text.length <= MAX_DATA) break;
  }
  if (text.length > MAX_DATA) text = text.slice(0, text.lastIndexOf("\n", MAX_DATA));
  return [externalText(EXTERNAL_SOURCES.phone, text), ...notes(store, new Set(data.map((d) => d.type.id)), cut)].join("\n");
}

function section(d: TypeData, range: Range, by: By, max: number): string {
  const { type, entries } = d;
  const entry = entryOf(type);
  const lines: string[] = [];
  if (entry && entries) {
    for (const r of entries.records.slice(0, max)) lines.push(`${when(type, r)}: ${entry(r)}`);
    if (entries.more || entries.records.length > max) lines.push("Daha eski kayıtlar da var.");
  } else if (by !== "none") lines.push(...dayLines(d, range, by));
  lines.push(...summary(d, range));
  const newest = [...d.days].at(-1);
  if (lines.length === 0 && newest) {
    // Nothing to average (one day, or a type without amounts) and no room for its days: still not "no data".
    const [day, s] = newest;
    const text = dayText(type, s, true);
    return `${type.label}: ${d.days.size} günde veri var; sonuncusu ${shown(day)}${day === range.today ? " (bugün, şu ana kadar)" : ""}${text === undefined ? "" : `: ${text}`}.`;
  }
  if (lines.length === 0) return `${type.label}: bu aralıkta veri yok${d.last ? `; son veri ${shown(d.last)}` : ""}.`;
  return [`${type.label}:`, ...lines.map((l) => `- ${l}`)].join("\n");
}

/** Day of the record, with the time unless only its date is known. */
function when(type: HealthType, r: HealthRecord): string {
  if (type.medical) return r.start === 0 ? "tarihsiz" : shown(localDay(r.start));
  const day = shown(localDay(r.start, r.offset));
  if (type.id === "exercise_route") return day;
  return `${day} ${r.offset === undefined ? TIME.format(r.start) : new Date(r.start + r.offset * 60_000).toISOString().slice(11, 16)}`;
}

function dayLines({ type, days }: TypeData, range: Range, by: Exclude<By, "none">): string[] {
  const line = (day: string, s: DaySummary): string[] => {
    const text = dayText(type, s, true);
    return text === undefined ? [] : [`${shown(day)}${day === range.today ? " (bugün, şu ana kadar)" : ""}: ${text}`];
  };
  if (by === "day") return [...days].flatMap(([day, s]) => line(day, s));
  const groups = new Map<string, Array<[string, DaySummary]>>();
  for (const [day, s] of days) {
    if (day === range.today) continue;
    const week = plusDays(range.from, Math.floor(daysBetween(range.from, day) / 7) * 7);
    const name = by === "month" ? `${day.slice(5, 7)}.${day.slice(0, 4)}` : `${shown(week)} haftası`;
    const group = groups.get(name);
    if (group) group.push([day, s]);
    else groups.set(name, [[day, s]]);
  }
  const today = days.get(range.today);
  return [...[...groups].map(([name, group]) => `${name}: ${averages(type, group.map(([, s]) => s)) ?? "kayıt var"} (${group.length} gün)`), ...(today ? line(range.today, today) : [])];
}

function averages(type: HealthType, all: readonly DaySummary[]): string | undefined {
  const parts = measuresOf(type).flatMap((m) => {
    const values = all.flatMap((s) => measured(type, m, s)?.avg ?? []);
    return values.length > 0 ? [m.say(mean(values))] : [];
  });
  return parts.length > 0 ? `günlük ortalama ${parts.join(", ")}` : undefined;
}

/** Mean, lowest, highest and the two halves of the range. A total of today is not finished, so it does not count. */
function summary({ type, days }: TypeData, range: Range): string[] {
  const all = [...days].filter(([day]) => day !== range.today || !type.day.startsWith("total"));
  const half = plusDays(range.from, Math.ceil((daysBetween(range.from, range.to) + 1) / 2));
  return measuresOf(type).flatMap((m) => {
    const values = all.flatMap(([day, s]) => {
      const v = measured(type, m, s);
      return v ? [{ day, ...v }] : [];
    });
    if (values.length < 2) return [];
    const low = values.reduce((a, b) => (b.min < a.min ? b : a));
    const high = values.reduce((a, b) => (b.max > a.max ? b : a));
    const [early, late] = [values.filter((v) => v.day < half), values.filter((v) => v.day >= half)];
    const line = `${values.length} günün ortalaması ${m.say(mean(values.map((v) => v.avg)))}; en düşük ${m.say(low.min)} (${shown(low.day)}), en yüksek ${m.say(high.max)} (${shown(high.day)})`;
    const change = early.length > 0 && late.length > 0 ? `; aralığın ilk yarısında ${m.say(mean(early.map((v) => v.avg)))}, ikinci yarısında ${m.say(mean(late.map((v) => v.avg)))}` : "";
    return [line + change];
  });
}

/** The gateway source and its permission entry; the level is fixed in code. */
export function healthService(store: HealthSource, log?: (msg: string) => void): { source: GatewaySource; def: ServiceDef } {
  return {
    source: { kind: "local", service: HEALTH_SERVICE, tools: [healthTool(store, log)] },
    def: { name: HEALTH_SERVICE, kind: "health", enabled: true, permission: "read", tools: [{ pattern: HEALTH_TOOL, level: "read" }], confirmInputs: {} },
  };
}
