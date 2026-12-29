/**
 * Turkish words for health data (docs/21 D1 "Vault", D8, D9): one row per type that has a day value, and the
 * names of Health Connect's codes (the integer constants of `android.health.connect.datatypes`). Only
 * numbers and the words of this file come out of here, never a text of another app.
 */
import type { DaySummary, Stats } from "./days.js";
import type { HealthType } from "./types.js";

const formats = new Map<string, Intl.NumberFormat>();
/** tr-TR with at most `max` and at least `min` decimals. */
function num(n: number, max = 0, min = 0, signed = false): string {
  const key = `${max}/${min}/${signed}`;
  let f = formats.get(key);
  if (!f) formats.set(key, (f = new Intl.NumberFormat("tr-TR", { maximumFractionDigits: max, minimumFractionDigits: min, ...(signed ? { signDisplay: "exceptZero" } : {}) })));
  return f.format(n);
}

/** "7 sa 10 dk", "7 sa", "45 dk". */
export function duration(ms: number): string {
  const min = Math.round(ms / 60_000);
  const h = Math.floor(min / 60);
  return [...(h > 0 ? [`${h} sa`] : []), ...(min % 60 > 0 || h === 0 ? [`${min % 60} dk`] : [])].join(" ");
}

/** One number of a day that can be averaged and compared, and how it is said. */
export interface Measure {
  /** Key of the day's values; absent = the type's `main`. */
  readonly key?: string;
  readonly say: (n: number) => string;
}

interface Row {
  /** None: the day has only a text. */
  readonly measures: readonly Measure[];
  /** The day in words; absent = the first measure. */
  readonly text?: (s: DaySummary) => string | undefined;
  /** More for the model tool only. */
  readonly detail?: (s: DaySummary) => string | undefined;
  /** D1: no text in the vault line. */
  readonly vault?: false;
}

const one = (say: (n: number) => string, extra: Omit<Row, "measures"> = {}): Row => ({ measures: [{ say }], ...extra });
const word = (text: string): Row => ({ measures: [], text: () => text });
const records = (what: string): Row => ({ measures: [], text: (s) => (s.kind === "count" ? `${what} ${num(s.count)} kayıt` : undefined) });

/** HC sleep stages, in the order they are said; "derin" is in the vault line too. */
const STAGES: ReadonlyArray<readonly [stage: number, name: string]> = [[5, "derin"], [6, "REM"], [4, "hafif"], [1, "uyanık"]];
const stages = (s: DaySummary, only?: number): string => {
  const parts = STAGES.flatMap(([stage, name]) => {
    const ms = s.kind === "session" ? (s.stages?.[stage] ?? 0) : 0;
    return ms > 0 && (only === undefined || only === stage) ? [`${name} ${duration(ms)}`] : [];
  });
  return parts.length > 0 ? ` (${parts.join(", ")})` : "";
};
const sleep = (s: DaySummary, only?: number): string | undefined => (s.kind === "session" ? `${duration(s.ms)} uyku${stages(s, only)}` : undefined);

const statsOf = (s: DaySummary, key: string): Stats | undefined => (s.kind === "stats" ? s.values[key] : undefined);

const ROWS: Readonly<Record<string, Row>> = {
  steps: one((n) => `${num(n)} adım`),
  distance: one((n) => `${num(n / 1000, 1)} km`),
  active_calories: one((n) => `${num(n)} aktif kcal`),
  total_calories: one((n) => `${num(n)} kcal harcanan`),
  floors: one((n) => `${num(n)} kat`),
  elevation: one((n) => `${num(n)} m tırmanış`),
  wheelchair_pushes: one((n) => `${num(n)} itiş`),
  activity_intensity: one((n) => `${num(n)} dk yoğun aktivite`),
  speed: one((n) => `hız ${num(n * 3.6, 1)} km/sa`, { vault: false }),
  power: one((n) => `güç ${num(n)} W`, { vault: false }),
  steps_cadence: one((n) => `adım temposu ${num(n)}/dk`, { vault: false }),
  cycling_cadence: one((n) => `pedal temposu ${num(n)}/dk`, { vault: false }),
  exercise: one((n) => `egzersiz ${duration(n)}`),
  sleep: one((n) => `${duration(n)} uyku`, { text: (s) => sleep(s, 5), detail: (s) => sleep(s) }),
  mindfulness: one((n) => `farkındalık ${duration(n)}`),
  heart_rate: one((n) => `nabız ${num(n)}`, {
    text: (s) => {
      const v = statsOf(s, "avg");
      return v && `nabız ${num(v.min)}-${num(v.max)}`;
    },
    detail: (s) => {
      const v = statsOf(s, "avg");
      return v && `nabız ${num(v.min)}-${num(v.max)} (ortalama ${num(v.avg)})`;
    },
  }),
  resting_heart_rate: one((n) => `dinlenme nabzı ${num(n)}`),
  hrv: one((n) => `nabız değişkenliği ${num(n)} ms`),
  blood_pressure: {
    measures: [{ say: (n) => `büyük tansiyon ${num(n)}` }, { key: "diastolic", say: (n) => `küçük tansiyon ${num(n)}` }],
    text: (s) => {
      const [high, low] = [statsOf(s, "systolic"), statsOf(s, "diastolic")];
      return high && low && `tansiyon ${num(high.avg)}/${num(low.avg)}`;
    },
  },
  blood_glucose: one((n) => `kan şekeri ${num(n, 1)} mmol/L`),
  oxygen_saturation: one((n) => `oksijen %${num(n)}`),
  respiratory_rate: one((n) => `solunum ${num(n)}/dk`),
  body_temperature: one((n) => `ateş ölçümü ${num(n, 1)} °C`),
  skin_temperature: one((n) => `cilt sıcaklığı ${num(n, 1, 0, true)} °C`),
  vo2_max: one((n) => `VO2 maks ${num(n)}`),
  weight: one((n) => `${num(n, 1)} kg`),
  height: one((n) => `boy ${num(n, 2, 2)} m`),
  body_fat: one((n) => `yağ %${num(n, 1)}`),
  lean_mass: one((n) => `yağsız ${num(n, 1)} kg`),
  bone_mass: one((n) => `kemik ${num(n, 1)} kg`),
  body_water: one((n) => `vücut suyu ${num(n, 1)} kg`),
  basal_metabolic_rate: one((n) => `bazal ${num(n)} kcal`),
  nutrition: one((n) => `${num(n)} kcal alınan`, {
    detail: (s) => {
      const v = s.kind === "total" ? s.values : {};
      const of = (key: string, name: string) => (v[key] === undefined ? [] : [`${name} ${num(v[key])} g`]);
      return [...(v.energy === undefined ? [] : [`${num(v.energy)} kcal alınan`]), ...of("protein", "protein"), ...of("totalCarbohydrate", "karbonhidrat"), ...of("totalFat", "yağ")].join(", ") || undefined;
    },
  }),
  hydration: one((n) => `${num(n, 1)} l su`),
  alcohol: records("alkol"),
  symptoms: records("belirti"),
  menstruation: word("adet"),
  intermenstrual_bleeding: word("ara kanama"),
  cycle_phase: {
    measures: [],
    text: (s) => {
      const phase = s.kind === "last" ? CYCLE_PHASES[s.values.phase ?? 0] : undefined;
      return phase && `döngü evresi: ${phase}`;
    },
  },
  ovulation_test: word("yumurtlama testi"),
  cervical_mucus: word("servikal mukus kaydı"),
  basal_body_temperature: one((n) => `bazal sıcaklık ${num(n, 1)} °C`),
  sexual_activity: word("cinsel aktivite"),
};

const CYCLE_PHASES: Readonly<Record<number, string>> = { 1: "foliküler", 2: "luteal" };

export const measuresOf = (type: HealthType): readonly Measure[] => ROWS[type.id]?.measures ?? [];

/** The numbers of a day for one measure (one value: all three are equal); undefined = the day has none. */
export function measured(type: HealthType, m: Measure, s: DaySummary): Stats | undefined {
  if (s.kind === "stats") return s.values[m.key ?? type.main ?? ""];
  const n = s.kind === "session" ? s.ms : s.kind === "count" ? s.count : s.values[m.key ?? type.main ?? ""];
  return n === undefined ? undefined : { avg: n, min: n, max: n };
}

/** One day of one type in words: as in the vault line, or with the details of the model tool. */
export function dayText(type: HealthType, s: DaySummary, detail = false): string | undefined {
  const row = ROWS[type.id];
  if (!row) return undefined;
  if (detail && row.detail) return row.detail(s);
  if (row.text) return row.text(s);
  const [m] = row.measures;
  const v = m && measured(type, m, s);
  return v && m.say(v.avg);
}

/** Whether the type is in the vault line (D1). Types without a day value have no row: medical records, routes, plans. */
export const inVault = (type: HealthType): boolean => ROWS[type.id] !== undefined && ROWS[type.id]?.vault !== false;

/** `ExerciseSessionType`; a number of a newer Health Connect is "egzersiz". */
const EXERCISES: Readonly<Record<number, string>> = {
  1: "badminton", 2: "beyzbol", 3: "basketbol", 4: "bisiklet", 5: "sabit bisiklet", 6: "boot camp", 7: "boks", 8: "vücut ağırlığı egzersizi",
  9: "kriket", 10: "dans", 11: "grup dersi", 12: "eskrim", 13: "Amerikan futbolu", 14: "Avustralya futbolu", 15: "frizbi", 16: "golf",
  17: "nefes egzersizi", 18: "jimnastik", 19: "hentbol", 20: "yüksek yoğunluklu aralıklı antrenman", 21: "doğa yürüyüşü", 22: "buz hokeyi",
  23: "buz pateni", 24: "dövüş sanatları", 25: "kürek (kano)", 26: "yamaç paraşütü", 27: "pilates", 28: "raketbol", 29: "kaya tırmanışı",
  30: "tekerlekli paten hokeyi", 31: "kürek", 32: "ragbi", 33: "koşu", 34: "koşu bandı", 35: "yelken", 36: "tüplü dalış", 37: "paten",
  38: "kayak", 39: "snowboard", 40: "kar ayakkabısıyla yürüyüş", 41: "futbol", 42: "softbol", 43: "squash", 44: "merdiven çıkma",
  45: "kuvvet antrenmanı", 46: "esneme", 47: "sörf", 48: "açık suda yüzme", 49: "havuzda yüzme", 50: "masa tenisi", 51: "tenis", 52: "voleybol",
  53: "yürüyüş", 54: "su topu", 55: "halter", 56: "tekerlekli sandalye", 57: "yoga", 58: "diğer egzersiz", 59: "merdiven makinesi",
  60: "eliptik bisiklet", 61: "kürek makinesi",
};
export const exerciseName = (kind: number | undefined): string => EXERCISES[kind ?? 0] ?? "egzersiz";

/** `SymptomRecord.SYMPTOM_TYPE_…`. */
const SYMPTOMS: Readonly<Record<number, string>> = {
  1: "karın ağrısı", 2: "akne", 3: "sırt ağrısı", 4: "şişkinlik", 5: "zihin bulanıklığı", 6: "göğüs hassasiyeti", 7: "tırnak kırılması",
  8: "ağızda yanma", 9: "göğüs ağrısı", 10: "göğüste sıkışma", 11: "titreme", 12: "kabızlık", 13: "öksürük", 14: "kramp", 15: "aşerme",
  16: "susuz kalma", 17: "ishal", 18: "yutma güçlüğü", 19: "baş dönmesi", 20: "cilt kuruluğu", 21: "kulak ağrısı", 22: "yorgunluk", 23: "ateş",
  24: "yaygın vücut ağrısı", 25: "saç dökülmesi", 26: "baş ağrısı", 27: "mide yanması", 28: "çarpıntı", 29: "sıcak basması", 30: "uykusuzluk",
  31: "eklem ağrısı", 32: "eklem sertliği", 33: "iştahsızlık", 34: "bilinç kaybı", 35: "bel ağrısı", 36: "unutkanlık", 37: "ruh hâli değişimi",
  38: "kas ağrısı", 39: "mide bulantısı", 40: "gece terlemesi", 41: "kasık ağrısı", 42: "hızlı ya da düzensiz kalp atışı",
  43: "egzersiz kapasitesinde azalma", 44: "burun akıntısı", 45: "nefes darlığı", 46: "kalp atışı atlaması", 47: "uyku hâli",
  48: "uyku düzeni değişimi", 49: "hapşırma", 50: "horlama", 51: "boğaz ağrısı", 52: "mide ağrısı", 53: "burun tıkanıklığı",
  54: "açıklanamayan kilo değişimi", 55: "vajinal kuruluk", 56: "vajinal kaşıntı", 57: "kusma", 58: "vücutta su tutma", 59: "hırıltılı solunum",
};
export const symptomName = (kind: number | undefined): string => SYMPTOMS[kind ?? 0] ?? "bilinmeyen belirti";

const SEVERITIES: Readonly<Record<number, string>> = { 1: "hafif", 2: "orta", 3: "şiddetli" };
export const severityName = (severity: number | undefined): string | undefined => SEVERITIES[severity ?? 0];
