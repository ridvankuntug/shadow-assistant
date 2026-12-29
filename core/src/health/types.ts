/**
 * The health data types (docs/21 D1): the source of truth for ids, labels, groups and how a day is
 * summed up. One row = one switch = one storage folder. The id is a folder name, so a request's type
 * is only ever used after `healthType()` found it here.
 */

/** How a day is summed up (D4); `-hc`: the phone also sends Health Connect's own aggregate per day. */
export type DayKind = "total-hc" | "stats-hc" | "stats" | "last" | "session" | "count" | "none";

export interface HealthType {
  readonly id: string;
  readonly label: string;
  readonly group: string;
  readonly day: DayKind;
  /** The main key of `values`, and the key a stats aggregate is reported under. */
  readonly main?: string;
  /** Keys of `values` that are HC codes, not amounts: never added up or averaged. */
  readonly codes?: readonly string[];
  /** Series names this type may carry (D2); any other one is dropped. */
  readonly series?: readonly string[];
  /** Many records: one file per ten days instead of one per month (D3). */
  readonly busy?: true;
  /** FHIR: no `start` on the wire, `modified` is only the time of reading. */
  readonly medical?: true;
}

type Row = readonly [id: string, label: string, day: DayKind, main?: string, extra?: Pick<HealthType, "codes" | "series" | "busy">];
const BUSY = { busy: true } as const;
const SAMPLES = { series: ["samples"] } as const;

const GROUPS: ReadonlyArray<readonly [group: string, rows: readonly Row[]]> = [
  ["Hareket", [
    ["steps", "Adım", "total-hc", "count", BUSY],
    ["distance", "Mesafe", "total-hc", "m", BUSY],
    ["active_calories", "Aktif kalori", "total-hc", "kcal", BUSY],
    ["total_calories", "Toplam kalori", "total-hc", "kcal", BUSY],
    ["floors", "Çıkılan kat", "total-hc", "floors"],
    ["elevation", "Tırmanış", "total-hc", "m"],
    ["wheelchair_pushes", "Tekerlekli sandalye itişi", "total-hc", "count"],
    // No amount in the record: its minutes are its length (days.ts).
    ["activity_intensity", "Aktivite yoğunluğu", "total-hc", "min", { codes: ["kind"] }],
    ["speed", "Hız", "stats-hc", "avg", { ...BUSY, ...SAMPLES }],
    ["power", "Güç", "stats-hc", "avg", { ...BUSY, ...SAMPLES }],
    ["steps_cadence", "Adım temposu", "stats-hc", "avg", { ...BUSY, ...SAMPLES }],
    ["cycling_cadence", "Pedal temposu", "stats-hc", "avg", { ...BUSY, ...SAMPLES }],
  ]],
  ["Egzersiz", [
    ["exercise", "Egzersiz", "session", undefined, { series: ["segments", "laps"] }],
    ["exercise_route", "Egzersiz rotası (konum)", "none", undefined, { series: ["points"] }],
    ["planned_exercise", "Planlı egzersiz", "none", undefined, { series: ["steps"] }],
  ]],
  ["Uyku ve zihin", [
    ["sleep", "Uyku", "session", undefined, { series: ["stages"] }],
    ["mindfulness", "Farkındalık", "session"],
  ]],
  ["Kalp", [
    ["heart_rate", "Nabız", "stats-hc", "avg", { ...BUSY, ...SAMPLES }],
    ["resting_heart_rate", "Dinlenme nabzı", "stats-hc", "bpm"],
    ["hrv", "Nabız değişkenliği", "stats", "ms", BUSY],
  ]],
  ["Ölçümler", [
    ["blood_pressure", "Tansiyon", "stats", "systolic", { codes: ["position", "location"] }],
    ["blood_glucose", "Kan şekeri", "stats", "mmol", { codes: ["relation", "meal", "specimen"] }],
    ["oxygen_saturation", "Kandaki oksijen", "stats", "pct", BUSY],
    ["respiratory_rate", "Solunum hızı", "stats", "rate", BUSY],
    ["body_temperature", "Vücut sıcaklığı", "stats", "c", { codes: ["location"] }],
    ["skin_temperature", "Cilt sıcaklığı", "stats-hc", "delta", { codes: ["location"], ...SAMPLES }],
    ["vo2_max", "VO2 maks", "last", "vo2"],
  ]],
  ["Vücut", [
    ["weight", "Kilo", "last", "kg"],
    ["height", "Boy", "last", "m"],
    ["body_fat", "Vücut yağı", "last", "pct"],
    ["lean_mass", "Yağsız kütle", "last", "kg"],
    ["bone_mass", "Kemik kütlesi", "last", "kg"],
    ["body_water", "Vücut suyu", "last", "kg"],
    ["basal_metabolic_rate", "Bazal metabolizma", "last", "kcalDay"],
  ]],
  ["Beslenme", [
    ["nutrition", "Beslenme", "total-hc", "energy", { codes: ["meal"] }],
    ["hydration", "Su", "total-hc", "l"],
    ["alcohol", "Alkol", "count"],
  ]],
  ["Belirtiler", [["symptoms", "Belirtiler", "count"]]],
  ["Döngü ve cinsel sağlık", [
    ["menstruation", "Adet", "count"],
    ["intermenstrual_bleeding", "Ara kanama", "count"],
    ["cycle_phase", "Döngü evresi", "last", "phase"],
    ["ovulation_test", "Yumurtlama testi", "count"],
    ["cervical_mucus", "Servikal mukus", "count"],
    ["basal_body_temperature", "Bazal vücut sıcaklığı", "last", "c"],
    ["sexual_activity", "Cinsel aktivite", "count"],
  ]],
];

const MEDICAL: ReadonlyArray<readonly [id: string, label: string]> = [
  ["medical_vaccines", "Aşılar"],
  ["medical_allergies", "Alerjiler"],
  ["medical_pregnancy", "Gebelik"],
  ["medical_social", "Sosyal geçmiş"],
  ["medical_vitals", "Tıbbi ölçümler"],
  ["medical_labs", "Laboratuvar sonuçları"],
  ["medical_conditions", "Tanılar"],
  ["medical_procedures", "İşlemler"],
  ["medical_medications", "İlaçlar"],
  ["medical_personal", "Kişisel bilgiler"],
  ["medical_practitioners", "Doktorlar"],
  ["medical_visits", "Muayeneler"],
];

/** In the order of the settings page. */
export const HEALTH_TYPES: readonly HealthType[] = [
  ...GROUPS.flatMap(([group, rows]) => rows.map(([id, label, day, main, extra]): HealthType => ({ id, label, group, day, ...(main ? { main } : {}), ...extra }))),
  ...MEDICAL.map(([id, label]): HealthType => ({ id, label, group: "Tıbbi kayıtlar", day: "none", medical: true })),
];

const BY_ID: ReadonlyMap<unknown, HealthType> = new Map(HEALTH_TYPES.map((t) => [t.id, t]));

export function healthType(id: unknown): HealthType | undefined {
  return BY_ID.get(id);
}

/** Whether the phone sends Health Connect's aggregate per day for this type. */
export const hasAggregate = (t: HealthType): boolean => t.day.endsWith("-hc");
