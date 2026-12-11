/**
 * Outdoor weather from Home Assistant's weather entity (Met.no), T43.2 / docs/16 D1–D5.
 *
 * A tiny REST caller that can make exactly two requests, the domain and the
 * service fixed in code, the entity id checked against WEATHER_ENTITY_RE:
 *
 *   GET  {HA_URL}/api/states/{entity}                                → the current condition and the units
 *   POST {HA_URL}/api/services/weather/get_forecasts?return_response → {service_response: {<entity>: {forecast: []}}}
 *        body {"entity_id": <entity>, "type": "daily" | "hourly"}
 *
 * Which requests a question makes (D4): `now` = state; `today` / `tomorrow` /
 * `next_days` = state + daily; `next_hours` = hourly only (metric units
 * assumed, as HA's own defaults). Every request has an 8 s limit; no cache.
 *
 * HA rules as in ha-client.ts: logs and texts never hold the URL, the token or
 * HA's error text, only fixed texts and a status code. A 401/403 reports to the
 * shared HA_CORE_TOKEN auth gate (T20.1) and answers with a fixed text; while
 * the gate holds the token off no request is made; the gate hears "accepted"
 * only for an answer that parsed as HA's. No redirect is followed. No retry
 * inside a call.
 *
 * The answer is a short Turkish text built here (D5): whole degrees, words not
 * symbols, at most two sentences (three for `next_days`). Days are picked by
 * the **local** date of each forecast `datetime` in the host's time zone (as
 * quiet hours and `dayStamp`, T54); daily entries of an earlier day and hourly
 * entries whose hour is over are skipped.
 *
 * Not verified on the live HA (docs/16 "Not verified", W5): `?return_response`
 * on REST and which forecast fields Met.no fills; a missing field is left out.
 */
import type { AuthGate } from "./auth-gate.js";

export const WEATHER_ENTITY_RE = /^weather\.[a-z0-9_]+$/;
export const WEATHER_TIMEOUT_MS = 8_000;
/** `next_hours` looks this far ahead. */
export const WEATHER_HOURS_AHEAD = 12;
/** `next_days` lists this many days from tomorrow. */
export const WEATHER_DAYS_AHEAD = 3;
/** Precipitation (mm) from which it counts as rain; below it "none" (D5, user decision 3). */
export const RAIN_MIN_MM = 0.5;
/** Up to this (mm) it is "hafif yağış". */
export const LIGHT_RAIN_MAX_MM = 2;
/** Wind (km/h) from which it is mentioned (D5, user decision 3). */
export const WIND_MENTION_KMH = 30;

export const WEATHER_WHENS = ["now", "today", "tomorrow", "next_days", "next_hours"] as const;
export type WeatherWhen = (typeof WEATHER_WHENS)[number];

export const WEATHER_TEXT = {
  unavailable: "Hava durumu şu an alınamıyor.",
  auth: "Home Assistant erişim anahtarını reddetti; hava durumu alınamıyor.",
  noDay: (day: "Bugün" | "Yarın") => `${day} için tahmin yok.`,
  noDays: "Önümüzdeki günler için tahmin yok.",
  noHours: "Önümüzdeki saatler için tahmin yok.",
} as const;

/** HA condition → Turkish (D5). */
const CONDITION_TR: Readonly<Record<string, string>> = {
  sunny: "güneşli",
  "clear-night": "açık",
  partlycloudy: "parçalı bulutlu",
  cloudy: "bulutlu",
  fog: "sisli",
  rainy: "yağmurlu",
  pouring: "sağanak yağışlı",
  lightning: "gök gürültülü",
  "lightning-rainy": "gök gürültülü sağanak",
  snowy: "karlı",
  "snowy-rainy": "karla karışık yağmurlu",
  hail: "dolu",
  windy: "rüzgârlı",
  "windy-variant": "rüzgârlı ve bulutlu",
  exceptional: "olağan dışı",
};
const UNKNOWN_CONDITION = "hava durumu belirsiz";

/** Conditions that answer "yes" to a rain question (D5). */
const RAIN_CONDITIONS: ReadonlySet<string> = new Set(["rainy", "pouring", "lightning-rainy", "snowy-rainy", "snowy", "hail"]);

const WEEKDAYS_TR = ["pazar", "pazartesi", "salı", "çarşamba", "perşembe", "cuma", "cumartesi"] as const;

export interface WeatherUnits {
  /** °C or °F; anything else is taken as °C. */
  temperature?: string;
  /** km/h, m/s, mph, kn; anything else: wind speed is not used. */
  wind?: string;
  /** mm or in; anything else is taken as mm. */
  precipitation?: string;
}

export interface WeatherState {
  condition: string;
  temperature?: number;
  windSpeed?: number;
  units: WeatherUnits;
}

export interface ForecastEntry {
  datetime: Date;
  condition?: string;
  temperature?: number;
  templow?: number;
  precipitation?: number;
  windSpeed?: number;
}

export type WeatherFailure = "unavailable" | "auth";

/** A failed request: `auth` for a rejected (or held-off) token, `unavailable` for everything else. */
export class WeatherError extends Error {
  constructor(public readonly failure: WeatherFailure) {
    super(failure === "auth" ? "weather: token rejected" : "weather: unavailable");
    this.name = "WeatherError";
  }
}

export type WeatherFetch = (
  url: string,
  init: { method: "GET" | "POST"; headers: Record<string, string>; body?: string; signal: AbortSignal; redirect: "error" },
) => Promise<{
  status: number;
  ok: boolean;
  json(): Promise<unknown>;
  /** Cancelled when the body is not read (an error status), so the connection is freed. */
  body?: { cancel(): Promise<void> } | null;
}>;

export interface WeatherClientOptions {
  /** HA_URL (http/https; a path prefix is kept). */
  baseUrl: string;
  /** HA_CORE_TOKEN. */
  token: string;
  /** HA_WEATHER_ENTITY, checked against WEATHER_ENTITY_RE. */
  entity: string;
  /** The shared HA_CORE_TOKEN gate (T20.1). */
  authGate?: AuthGate;
  fetch?: WeatherFetch;
  timeoutMs?: number;
  log?: (level: "info" | "warn", message: string) => void;
}

/** `HA_URL` without trailing slashes, or undefined when it is not an http(s) URL. */
export function weatherBaseUrl(haUrl: string): string | undefined {
  const trimmed = haUrl.trim();
  // Also a bare "?" / "#", which URL reports as an empty search / hash: the two paths must be the request's whole path.
  if (trimmed.includes("?") || trimmed.includes("#")) return undefined;
  try {
    const u = new URL(trimmed);
    if ((u.protocol !== "http:" && u.protocol !== "https:") || !u.host || u.username !== "" || u.password !== "") return undefined;
    return `${u.origin}${u.pathname.replace(/\/+$/, "")}`;
  } catch {
    return undefined;
  }
}

function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v !== "" ? v : undefined;
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** The state response (`/api/states/<entity>`); `unavailable` / `unknown` / a bad shape throws `unavailable`. */
export function parseWeatherState(body: unknown): WeatherState {
  if (!isObj(body)) throw new WeatherError("unavailable");
  const state = str(body.state);
  if (state === undefined || state === "unavailable" || state === "unknown") throw new WeatherError("unavailable");
  const a = isObj(body.attributes) ? body.attributes : {};
  const units: WeatherUnits = {};
  const tu = str(a.temperature_unit);
  const wu = str(a.wind_speed_unit);
  const pu = str(a.precipitation_unit);
  if (tu) units.temperature = tu;
  if (wu) units.wind = wu;
  if (pu) units.precipitation = pu;
  const out: WeatherState = { condition: state, units };
  const t = num(a.temperature);
  const w = num(a.wind_speed);
  if (t !== undefined) out.temperature = t;
  if (w !== undefined) out.windSpeed = w;
  return out;
}

/** The `get_forecasts` response for `entity`; entries without a valid `datetime` are dropped, a bad shape throws `unavailable`. */
export function parseForecasts(body: unknown, entity: string): ForecastEntry[] {
  if (!isObj(body) || !isObj(body.service_response)) throw new WeatherError("unavailable");
  const forEntity = body.service_response[entity];
  if (!isObj(forEntity) || !Array.isArray(forEntity.forecast)) throw new WeatherError("unavailable");
  const out: ForecastEntry[] = [];
  for (const raw of forEntity.forecast) {
    if (!isObj(raw)) continue;
    const dt = str(raw.datetime);
    const when = dt === undefined ? NaN : Date.parse(dt);
    if (!Number.isFinite(when)) continue;
    const e: ForecastEntry = { datetime: new Date(when) };
    const condition = str(raw.condition);
    const temperature = num(raw.temperature);
    const templow = num(raw.templow);
    const precipitation = num(raw.precipitation);
    const windSpeed = num(raw.wind_speed);
    if (condition !== undefined) e.condition = condition;
    if (temperature !== undefined) e.temperature = temperature;
    if (templow !== undefined) e.templow = templow;
    if (precipitation !== undefined) e.precipitation = precipitation;
    if (windSpeed !== undefined) e.windSpeed = windSpeed;
    out.push(e);
  }
  return out.sort((a, b) => a.datetime.getTime() - b.datetime.getTime());
}

/** The two fixed requests (header). Never throws anything but a WeatherError. */
export class WeatherClient {
  private readonly base: string | undefined;
  private readonly entityOk: boolean;
  private readonly fetchFn: WeatherFetch;
  private readonly timeoutMs: number;

  constructor(private readonly o: WeatherClientOptions) {
    this.base = weatherBaseUrl(o.baseUrl);
    this.entityOk = WEATHER_ENTITY_RE.test(o.entity);
    this.fetchFn = o.fetch ?? ((url, init) => fetch(url, init));
    this.timeoutMs = o.timeoutMs ?? WEATHER_TIMEOUT_MS;
  }

  get entity(): string {
    return this.o.entity;
  }

  async state(signal?: AbortSignal): Promise<WeatherState> {
    const body = await this.request("state", "GET", `/api/states/${this.o.entity}`, undefined, signal);
    return this.accepted(parseWeatherState(body));
  }

  async forecast(type: "daily" | "hourly", signal?: AbortSignal): Promise<ForecastEntry[]> {
    const body = await this.request(
      "forecast",
      "POST",
      "/api/services/weather/get_forecasts?return_response",
      JSON.stringify({ entity_id: this.o.entity, type }),
      signal,
    );
    return this.accepted(parseForecasts(body, this.o.entity));
  }

  /**
   * HA took the token: told only after the answer parsed as HA's own (a proxy's or the web UI's
   * 2xx page must not end the shared hold of the other HA users, T20.1).
   */
  private accepted<T>(parsed: T): T {
    this.o.authGate?.accepted();
    return parsed;
  }

  private log(level: "info" | "warn", m: string): void {
    this.o.log?.(level, `[shadow-weather] ${m}`);
  }

  private async request(what: string, method: "GET" | "POST", path: string, body: string | undefined, outer?: AbortSignal): Promise<unknown> {
    // Never a request with an entity id or base URL that failed the checks (the service is off then anyway).
    if (!this.base || !this.entityOk || this.o.token === "") throw new WeatherError("unavailable");
    if (this.o.authGate && !this.o.authGate.tryAttempt()) throw new WeatherError("auth");
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const signal = outer ? AbortSignal.any([timeout, outer]) : timeout;
    const headers: Record<string, string> = { Authorization: `Bearer ${this.o.token}` };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    let res: Awaited<ReturnType<WeatherFetch>>;
    try {
      // No redirect is followed: the token and the body go to the two fixed paths only.
      res = await this.fetchFn(`${this.base}${path}`, { method, headers, ...(body !== undefined ? { body } : {}), signal, redirect: "error" });
    } catch {
      // Never the error's text: it can hold the URL.
      this.log("warn", `${what} request failed (${timeout.aborted ? "timeout" : outer?.aborted ? "cancelled" : "network error"})`);
      throw new WeatherError("unavailable");
    }
    if (!res.ok) void res.body?.cancel().catch(() => undefined);
    if (res.status === 401 || res.status === 403) {
      this.o.authGate?.rejectedNow();
      this.log("warn", `${what} request rejected (HTTP ${res.status})`);
      throw new WeatherError("auth");
    }
    if (!res.ok) {
      this.log("warn", `${what} request failed (HTTP ${res.status})`);
      throw new WeatherError("unavailable");
    }
    try {
      return await res.json();
    } catch {
      this.log("warn", `${what} response is not JSON`);
      throw new WeatherError("unavailable");
    }
  }
}

// ---- formatting (D5) ----

/** Whole degrees in words-friendly form: `8`, `eksi 3`; a °F value is turned into °C. */
export function degrees(value: number, unit?: string): string {
  const c = unit === "°F" ? ((value - 32) * 5) / 9 : value;
  const r = Math.round(Math.abs(c));
  return c < 0 && r !== 0 ? `eksi ${r}` : `${r}`;
}

function toMm(value: number, unit?: string): number {
  return unit === "in" ? value * 25.4 : value;
}

function toKmh(value: number, unit?: string): number | undefined {
  switch (unit ?? "km/h") {
    case "km/h":
      return value;
    case "m/s":
      return value * 3.6;
    case "mph":
      return value * 1.609344;
    case "kn":
      return value * 1.852;
    default:
      return undefined;
  }
}

export function conditionText(condition: string | undefined): string {
  return (condition !== undefined && CONDITION_TR[condition]) || UNKNOWN_CONDITION;
}

/** Neither a condition nor an amount: a rain question cannot be answered with "no". */
function rainUnknown(e: Pick<ForecastEntry, "condition" | "precipitation">): boolean {
  return e.condition === undefined && e.precipitation === undefined;
}

function isRainy(condition: string | undefined, mm: number | undefined): boolean {
  return (condition !== undefined && RAIN_CONDITIONS.has(condition)) || (mm !== undefined && mm >= RAIN_MIN_MM);
}

/** What falls: "kar", "dolu" … or "yağmur"; "yağış" when only the amount says so. */
function rainWord(condition: string | undefined): string {
  switch (condition) {
    case "snowy":
      return "kar";
    case "snowy-rainy":
      return "karla karışık yağmur";
    case "hail":
      return "dolu";
    case "rainy":
    case "pouring":
    case "lightning-rainy":
      return "yağmur";
    default:
      return "yağış";
  }
}

/** ", rüzgâr saatte N kilometre" for a windy condition or wind ≥ WIND_MENTION_KMH; "" otherwise. */
function windPart(condition: string | undefined, speed: number | undefined, units: WeatherUnits): string {
  const kmh = speed === undefined ? undefined : toKmh(speed, units.wind);
  const windy = condition === "windy" || condition === "windy-variant";
  if (kmh === undefined || (!windy && kmh < WIND_MENTION_KMH)) return "";
  return `, rüzgâr saatte ${Math.round(kmh)} kilometre`;
}

/** The amount sentence of a day: "Yağış beklenmiyor." / "Hafif yağış bekleniyor." / "Yaklaşık N milimetre yağış bekleniyor."; "" when unknown. */
function amountSentence(mm: number | undefined): string {
  if (mm === undefined) return "";
  if (mm < RAIN_MIN_MM) return "Yağış beklenmiyor.";
  if (mm <= LIGHT_RAIN_MAX_MM) return "Hafif yağış bekleniyor.";
  return `Yaklaşık ${Math.round(mm)} milimetre yağış bekleniyor.`;
}

/** ", yaklaşık N milimetre" after "… bekleniyor" above LIGHT_RAIN_MAX_MM; "" otherwise. */
function amountTail(mm: number | undefined): string {
  return mm !== undefined && mm > LIGHT_RAIN_MAX_MM ? `, yaklaşık ${Math.round(mm)} milimetre` : "";
}

/** "yağmur" / "hafif yağmur" (0.5–2 mm) / "kar" … for a "yes" answer. */
function rainYes(condition: string | undefined, mm: number | undefined): string {
  const light = mm !== undefined && mm >= RAIN_MIN_MM && mm <= LIGHT_RAIN_MAX_MM;
  return `${light ? "hafif " : ""}${rainWord(condition)}`;
}

function capitalize(s: string): string {
  return s.charAt(0).toLocaleUpperCase("tr") + s.slice(1);
}

function lowerFirst(s: string): string {
  return s.charAt(0).toLocaleLowerCase("tr") + s.slice(1);
}

/** The local calendar day of `d` (host time zone) as a comparable key. */
function dayKey(d: Date): string {
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

function addDays(d: Date, n: number): Date {
  // Noon avoids a DST switch moving the day.
  const x = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 12);
  x.setDate(x.getDate() + n);
  return x;
}

/** The daily entry whose local date is `now`'s date plus `offset` days. */
export function dailyFor(entries: readonly ForecastEntry[], now: Date, offset: number): ForecastEntry | undefined {
  const key = dayKey(addDays(now, offset));
  return entries.find((e) => dayKey(e.datetime) === key);
}

/** Daily entries from tomorrow on (earlier days skipped), at most `count`. */
export function upcomingDays(entries: readonly ForecastEntry[], now: Date, count: number): ForecastEntry[] {
  const todayKey = dayKey(now);
  const seen = new Set<string>([todayKey]);
  const out: ForecastEntry[] = [];
  for (const e of entries) {
    if (e.datetime.getTime() < now.getTime() && dayKey(e.datetime) !== todayKey) continue; // an earlier day
    const k = dayKey(e.datetime);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(e);
    if (out.length === count) break;
  }
  return out;
}

/** Hourly entries whose hour is not over and that start within `hours` from `now`. */
export function upcomingHours(entries: readonly ForecastEntry[], now: Date, hours: number): ForecastEntry[] {
  const t = now.getTime();
  return entries.filter((e) => e.datetime.getTime() + 3_600_000 > t && e.datetime.getTime() < t + hours * 3_600_000);
}

export function formatNow(s: WeatherState, rain: boolean): string {
  const cond = conditionText(s.condition);
  const temp = s.temperature === undefined ? "" : `${degrees(s.temperature, s.units.temperature)} derece, `;
  const base = `Dışarıda ${temp}${cond}${windPart(s.condition, s.windSpeed, s.units)}.`;
  if (!rain) return base;
  if (isRainy(s.condition, undefined)) return `Evet, şu an ${rainWord(s.condition)} var; ${lowerFirst(base)}`;
  return `Hayır, şu an yağış yok; ${lowerFirst(base)}`;
}

/** "en yüksek 12, en düşük 5 derece" / "12 derece" / "" */
function highLow(e: ForecastEntry, units: WeatherUnits): string {
  if (e.temperature === undefined) return "";
  const hi = degrees(e.temperature, units.temperature);
  if (e.templow === undefined) return `${hi} derece`;
  return `en yüksek ${hi}, en düşük ${degrees(e.templow, units.temperature)} derece`;
}

export function formatDay(day: "Bugün" | "Yarın", e: ForecastEntry, units: WeatherUnits, rain: boolean): string {
  const mm = e.precipitation === undefined ? undefined : toMm(e.precipitation, units.precipitation);
  const cond = conditionText(e.condition);
  const temps = highLow(e, units);
  const wind = windPart(e.condition, e.windSpeed, units);
  const lower = day.toLocaleLowerCase("tr");
  if (rain) {
    if (rainUnknown(e)) return `${day} için yağış tahmini yok.`;
    if (isRainy(e.condition, mm)) return `Evet, ${lower} ${rainYes(e.condition, mm)} bekleniyor${amountTail(mm)}.`;
    const hi = e.temperature === undefined ? "" : `, en yüksek ${degrees(e.temperature, units.temperature)} derece`;
    return `Hayır, ${lower} yağış beklenmiyor; ${cond}${hi}.`;
  }
  const first = `${day} ${cond}${temps ? `, ${temps}` : ""}${wind}.`;
  const second = amountSentence(mm);
  return second ? `${first} ${second}` : first;
}

export function formatNextDays(days: readonly ForecastEntry[], units: WeatherUnits, rain: boolean): string {
  if (days.length === 0) return WEATHER_TEXT.noDays;
  const parts = days.map((e) => {
    const t = e.temperature === undefined ? "" : `, ${degrees(e.temperature, units.temperature)} derece`;
    return `${WEEKDAYS_TR[e.datetime.getDay()]} ${conditionText(e.condition)}${t}`;
  });
  const list = `${capitalize(parts.join("; "))}.`;
  if (!rain) return list;
  const wet = days.filter((e) => isRainy(e.condition, e.precipitation === undefined ? undefined : toMm(e.precipitation, units.precipitation)));
  if (wet.length === 0) {
    return days.some(rainUnknown) ? `Önümüzdeki günlerin yağış tahmini eksik. ${list}` : `Hayır, önümüzdeki günlerde yağış beklenmiyor. ${list}`;
  }
  const names = wet.map((e) => WEEKDAYS_TR[e.datetime.getDay()]);
  const joined = names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} ve ${names[names.length - 1]}`;
  return `Evet, ${joined} yağış bekleniyor. ${list}`;
}

export function formatNextHours(hours: readonly ForecastEntry[], now: Date, units: WeatherUnits, rain: boolean): string {
  if (hours.length === 0) return WEATHER_TEXT.noHours;
  const temps = hours.map((e) => e.temperature).filter((t): t is number => t !== undefined);
  let range = "";
  if (temps.length > 0) {
    const lo = degrees(Math.min(...temps), units.temperature);
    const hi = degrees(Math.max(...temps), units.temperature);
    range = lo === hi ? `yaklaşık ${hi} derece` : `${lo} ile ${hi} derece arası`;
  }
  const mmOf = (e: ForecastEntry) => (e.precipitation === undefined ? undefined : toMm(e.precipitation, units.precipitation));
  const start = hours.findIndex((e) => isRainy(e.condition, mmOf(e)));
  let sentence: string;
  if (start < 0 && hours.every(rainUnknown)) return `Önümüzdeki saatler için yağış tahmini yok${range ? `; ${range}` : ""}.`;
  if (start < 0) {
    sentence = `Önümüzdeki saatlerde yağış beklenmiyor${range ? `, ${range}` : ""}.`;
    return rain ? `Hayır, ${lowerFirst(sentence)}` : sentence;
  }
  const first = hours[start] as ForecastEntry;
  const word = rainWord(first.condition);
  const end = hours.find((e, i) => i > start && !isRainy(e.condition, mmOf(e)));
  const begins = first.datetime.getTime() <= now.getTime() ? `Şu an ${word} var` : `Saat ${first.datetime.getHours()} civarı ${word} başlıyor`;
  // No dry hour in the list: the end is not known, only that it lasts at least to the last entry's end.
  const lastEnd = new Date((hours[hours.length - 1] as ForecastEntry).datetime.getTime() + 3_600_000);
  const lasts = end ? `saat ${end.datetime.getHours()} civarına kadar sürüyor` : `en az saat ${lastEnd.getHours()} civarına kadar sürüyor`;
  sentence = `${begins}, ${lasts}.`;
  if (range) sentence += ` Sıcaklık ${range}.`;
  return rain ? `Evet, ${lowerFirst(sentence)}` : sentence;
}

export interface WeatherAnswer {
  text: string;
  isError: boolean;
}

function failureText(err: unknown): WeatherAnswer {
  const auth = err instanceof WeatherError && err.failure === "auth";
  return { text: auth ? WEATHER_TEXT.auth : WEATHER_TEXT.unavailable, isError: true };
}

/** One weather question → its Turkish answer (D4/D5). Never throws. */
export async function weatherAnswer(
  client: Pick<WeatherClient, "state" | "forecast">,
  when: WeatherWhen,
  rain: boolean,
  now: Date = new Date(),
  signal?: AbortSignal,
): Promise<WeatherAnswer> {
  try {
    if (when === "now") return { text: formatNow(await client.state(signal), rain), isError: false };
    if (when === "next_hours") {
      const hourly = await client.forecast("hourly", signal);
      return { text: formatNextHours(upcomingHours(hourly, now, WEATHER_HOURS_AHEAD), now, {}, rain), isError: false };
    }
    const state = await client.state(signal);
    const daily = await client.forecast("daily", signal);
    if (when === "next_days") return { text: formatNextDays(upcomingDays(daily, now, WEATHER_DAYS_AHEAD), state.units, rain), isError: false };
    const day = when === "today" ? "Bugün" : "Yarın";
    const entry = dailyFor(daily, now, when === "today" ? 0 : 1);
    if (!entry) return { text: WEATHER_TEXT.noDay(day), isError: false };
    return { text: formatDay(day, entry, state.units, rain), isError: false };
  } catch (err) {
    return failureText(err);
  }
}
