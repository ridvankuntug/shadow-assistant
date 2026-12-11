/**
 * T43.2 W1 (docs/16 D2–D5): the weather REST caller, parsing and the Turkish
 * formatter. An injected fetch records every request; fixed instants under
 * TZ=Europe/Istanbul (UTC+3, no DST) pin the local-day choice, as in
 * timezone.test.ts (node --test runs each file in its own process).
 * Entity id and URL are made up.
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { AuthGate } from "../src/auth-gate.js";
import { McpGateway, type GatewayGate } from "../src/mcp-gateway.js";
import { PermissionPolicy } from "../src/permissions.js";
import { loadRouterFile, matchRules, type DirectPlan } from "../src/router-config.js";
import { prepareText } from "../src/turkish.js";
import { WEATHER_SERVICE, WEATHER_TOOL, runWeatherDirectPlan, weatherService, weatherServiceDef, weatherSettings } from "../src/weather-tool.js";
import {
  WEATHER_TEXT,
  WeatherClient,
  conditionText,
  dailyFor,
  degrees,
  formatDay,
  formatNextDays,
  formatNextHours,
  formatNow,
  parseForecasts,
  parseWeatherState,
  upcomingDays,
  upcomingHours,
  weatherAnswer,
  weatherBaseUrl,
  type ForecastEntry,
  type WeatherFetch,
  type WeatherWhen,
} from "../src/weather.js";

const ENTITY = "weather.test_home";
const BASE = "http://ha.test:8123";
const TOKEN = "test-token-abc";

const originalTz = process.env.TZ;
before(() => {
  process.env.TZ = "Europe/Istanbul";
  assert.equal(-new Date("2026-12-11T12:00:00Z").getTimezoneOffset(), 180, "TZ not applied");
});
after(() => {
  if (originalTz === undefined) delete process.env.TZ;
  else process.env.TZ = originalTz;
});

interface Req {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
  redirect: string;
}

const STATE_BODY = {
  entity_id: ENTITY,
  state: "partlycloudy",
  attributes: { temperature: 8.4, temperature_unit: "°C", humidity: 70, wind_speed: 12, wind_speed_unit: "km/h", precipitation_unit: "mm" },
};

/** Daily entries as Met.no gives them (one per day, a UTC time stamp). */
function dailyBody(entries: Record<string, unknown>[]) {
  return { changed_states: [], service_response: { [ENTITY]: { forecast: entries } } };
}

const DAILY = [
  { datetime: "2026-12-11T09:00:00+00:00", condition: "partlycloudy", temperature: 12.2, templow: 4.6, precipitation: 0.1 },
  { datetime: "2026-12-12T09:00:00+00:00", condition: "rainy", temperature: 11, templow: 6, precipitation: 4.2 },
  { datetime: "2026-12-13T09:00:00+00:00", condition: "sunny", temperature: 14, templow: 3, precipitation: 0 },
  { datetime: "2026-12-14T09:00:00+00:00", condition: "cloudy", temperature: 9, templow: 2, precipitation: 0.2 },
];

function fakeFetch(responses: { state?: unknown; forecast?: unknown; status?: number; throws?: boolean } = {}) {
  const calls: Req[] = [];
  const f: WeatherFetch = async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers, redirect: init.redirect, ...(init.body !== undefined ? { body: init.body } : {}) });
    if (responses.throws) throw new Error(`connect ECONNREFUSED ${BASE} secret-body`);
    const status = responses.status ?? 200;
    const body = url.includes("/api/states/") ? (responses.state ?? STATE_BODY) : (responses.forecast ?? dailyBody(DAILY));
    return { status, ok: status >= 200 && status < 300, json: async () => (status >= 400 ? { message: "HA secret error text" } : body) };
  };
  return { f, calls };
}

function client(f: WeatherFetch, extra: Partial<ConstructorParameters<typeof WeatherClient>[0]> = {}) {
  return new WeatherClient({ baseUrl: BASE, token: TOKEN, entity: ENTITY, fetch: f, ...extra });
}

// 2026-12-11 (Friday) 14:00 local.
const NOW = new Date("2026-12-11T11:00:00Z");

test("only the two fixed requests, per `when`", async () => {
  const expect: Record<WeatherWhen, string[]> = {
    now: ["state"],
    today: ["state", "daily"],
    tomorrow: ["state", "daily"],
    next_days: ["state", "daily"],
    next_hours: ["hourly"],
  };
  for (const [when, kinds] of Object.entries(expect) as [WeatherWhen, string[]][]) {
    const { f, calls } = fakeFetch(when === "next_hours" ? { forecast: dailyBody([]) } : {});
    await weatherAnswer(client(f), when, false, NOW);
    assert.equal(calls.length, kinds.length, when);
    calls.forEach((c, i) => {
      assert.equal(c.headers.Authorization, `Bearer ${TOKEN}`);
      assert.equal(c.redirect, "error", "no redirect is followed");
      if (kinds[i] === "state") {
        assert.equal(c.method, "GET");
        assert.equal(c.url, `${BASE}/api/states/${ENTITY}`);
        assert.equal(c.body, undefined);
      } else {
        assert.equal(c.method, "POST");
        assert.equal(c.url, `${BASE}/api/services/weather/get_forecasts?return_response`);
        assert.equal(c.headers["Content-Type"], "application/json");
        assert.deepEqual(JSON.parse(c.body ?? ""), { entity_id: ENTITY, type: kinds[i] });
      }
    });
  }
});

test("an entity id that fails the check makes no request", async () => {
  for (const entity of ["sensor.x", "weather.Home", "weather.x/../../api/config", "weather.", "weather.a b", ""]) {
    const { f, calls } = fakeFetch();
    const r = await weatherAnswer(new WeatherClient({ baseUrl: BASE, token: TOKEN, entity, fetch: f }), "now", false, NOW);
    assert.equal(calls.length, 0, entity);
    assert.deepEqual(r, { text: WEATHER_TEXT.unavailable, isError: true });
  }
});

test("base URL: trailing slash dropped, path prefix kept, non-http refused", async () => {
  assert.equal(weatherBaseUrl(" http://ha.test:8123/ "), "http://ha.test:8123");
  assert.equal(weatherBaseUrl("https://x.test/ha//"), "https://x.test/ha");
  assert.equal(weatherBaseUrl("ftp://x.test"), undefined);
  assert.equal(weatherBaseUrl("http://x.test/?a=1"), undefined);
  assert.equal(weatherBaseUrl("http://x.test?"), undefined);
  assert.equal(weatherBaseUrl("http://x.test/#"), undefined);
  assert.equal(weatherBaseUrl("http://user:pw@x.test"), undefined);
  assert.equal(weatherBaseUrl("http://x.test"), "http://x.test");
  assert.equal(weatherBaseUrl("nonsense"), undefined);
  const { f, calls } = fakeFetch();
  await weatherAnswer(new WeatherClient({ baseUrl: "https://x.test/ha/", token: TOKEN, entity: ENTITY, fetch: f }), "now", false, NOW);
  assert.equal(calls[0]?.url, `https://x.test/ha/api/states/${ENTITY}`);
  const bad = fakeFetch();
  await weatherAnswer(new WeatherClient({ baseUrl: "ftp://x.test", token: TOKEN, entity: ENTITY, fetch: bad.f }), "now", false, NOW);
  assert.equal(bad.calls.length, 0);
});

test("parsing: state attributes and units; unavailable / unknown / bad shape", () => {
  assert.deepEqual(parseWeatherState(STATE_BODY), {
    condition: "partlycloudy",
    temperature: 8.4,
    windSpeed: 12,
    units: { temperature: "°C", wind: "km/h", precipitation: "mm" },
  });
  assert.deepEqual(parseWeatherState({ state: "sunny" }), { condition: "sunny", units: {} });
  for (const bad of [{ state: "unavailable" }, { state: "unknown" }, {}, null, [], "x"]) {
    assert.throws(() => parseWeatherState(bad), { name: "WeatherError" });
  }
});

test("parsing: forecast entries sorted, bad entries dropped, other entities ignored", () => {
  const body = {
    service_response: {
      "weather.other": { forecast: [{ datetime: "2026-12-11T00:00:00Z", temperature: 99 }] },
      [ENTITY]: {
        forecast: [
          { datetime: "2026-12-12T09:00:00+00:00", condition: "rainy", temperature: "11" },
          { datetime: "not a date", temperature: 5 },
          "x",
          { datetime: "2026-12-11T09:00:00+00:00", condition: "sunny", temperature: 10, templow: 1, precipitation: 0, wind_speed: 20 },
        ],
      },
    },
  };
  const r = parseForecasts(body, ENTITY);
  assert.equal(r.length, 2);
  assert.deepEqual(r[0], { datetime: new Date("2026-12-11T09:00:00Z"), condition: "sunny", temperature: 10, templow: 1, precipitation: 0, windSpeed: 20 });
  assert.deepEqual(r[1], { datetime: new Date("2026-12-12T09:00:00Z"), condition: "rainy" });
  assert.throws(() => parseForecasts({ service_response: {} }, ENTITY), { name: "WeatherError" });
  assert.throws(() => parseForecasts({}, ENTITY), { name: "WeatherError" });
});

test("day choice by the local date, also late in the evening", () => {
  // Entries stamped at local midnight (21:00 UTC the day before): the UTC date would be a day early.
  const entries: ForecastEntry[] = [
    { datetime: new Date("2026-12-10T21:00:00Z"), temperature: 1 }, // 11 Dec local
    { datetime: new Date("2026-12-11T21:00:00Z"), temperature: 2 }, // 12 Dec local
    { datetime: new Date("2026-12-12T21:00:00Z"), temperature: 3 }, // 13 Dec local
  ];
  const lateEvening = new Date("2026-12-11T20:30:00Z"); // 23:30 local, 11 Dec
  assert.equal(dailyFor(entries, lateEvening, 0)?.temperature, 1);
  assert.equal(dailyFor(entries, lateEvening, 1)?.temperature, 2);
  const afterMidnight = new Date("2026-12-11T21:30:00Z"); // 00:30 local, 12 Dec
  assert.equal(dailyFor(entries, afterMidnight, 0)?.temperature, 2);
  assert.equal(dailyFor(entries, afterMidnight, 1)?.temperature, 3);
  // next days start tomorrow; earlier days skipped
  assert.deepEqual(upcomingDays(entries, afterMidnight, 3).map((e) => e.temperature), [3]);
  assert.deepEqual(upcomingDays(entries, lateEvening, 3).map((e) => e.temperature), [2, 3]);
  assert.deepEqual(upcomingDays(entries, lateEvening, 1).map((e) => e.temperature), [2]);
});

test("hours: an hour that is over is skipped, the window is 12 hours", () => {
  const h = (iso: string, t: number): ForecastEntry => ({ datetime: new Date(iso), temperature: t });
  const entries = [h("2026-12-11T09:00:00Z", 1), h("2026-12-11T10:00:00Z", 2), h("2026-12-11T11:00:00Z", 3), h("2026-12-11T22:00:00Z", 4), h("2026-12-11T23:00:00Z", 5)];
  const now = new Date("2026-12-11T10:30:00Z");
  assert.deepEqual(upcomingHours(entries, now, 12).map((e) => e.temperature), [2, 3, 4]);
});

test("degrees: rounding, negatives in words, no 'eksi 0', °F converted", () => {
  assert.equal(degrees(8.4), "8");
  assert.equal(degrees(8.5), "9");
  assert.equal(degrees(-2.5), "eksi 3");
  assert.equal(degrees(-3), "eksi 3");
  assert.equal(degrees(-0.4), "0");
  assert.equal(degrees(50, "°F"), "10");
});

test("every condition word, unknown → belirsiz", () => {
  const words: Record<string, string> = {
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
  for (const [c, w] of Object.entries(words)) assert.equal(conditionText(c), w, c);
  assert.equal(conditionText("volcano"), "hava durumu belirsiz");
  assert.equal(conditionText(undefined), "hava durumu belirsiz");
});

test("now: text, wind only when windy or ≥ 30 km/h, rain yes/no", () => {
  const s = parseWeatherState(STATE_BODY);
  assert.equal(formatNow(s, false), "Dışarıda 8 derece, parçalı bulutlu.");
  assert.equal(formatNow({ ...s, windSpeed: 35 }, false), "Dışarıda 8 derece, parçalı bulutlu, rüzgâr saatte 35 kilometre.");
  assert.equal(formatNow({ ...s, windSpeed: 10, units: { wind: "m/s" } }, false), "Dışarıda 8 derece, parçalı bulutlu, rüzgâr saatte 36 kilometre.");
  assert.equal(formatNow({ ...s, condition: "windy", windSpeed: 12 }, false), "Dışarıda 8 derece, rüzgârlı, rüzgâr saatte 12 kilometre.");
  assert.equal(formatNow({ condition: "sunny", temperature: -3, units: {} }, false), "Dışarıda eksi 3 derece, güneşli.");
  assert.equal(formatNow({ condition: "sunny", units: {} }, false), "Dışarıda güneşli.");
  assert.equal(formatNow(s, true), "Hayır, şu an yağış yok; dışarıda 8 derece, parçalı bulutlu.");
  assert.equal(formatNow({ ...s, condition: "rainy" }, true), "Evet, şu an yağmur var; dışarıda 8 derece, yağmurlu.");
});

test("day: high/low, precipitation thresholds, rain yes/no", () => {
  const e = (precipitation: number | undefined, condition = "partlycloudy"): ForecastEntry => ({
    datetime: NOW,
    condition,
    temperature: 12.2,
    templow: 4.6,
    ...(precipitation !== undefined ? { precipitation } : {}),
  });
  assert.equal(formatDay("Bugün", e(0.1), {}, false), "Bugün parçalı bulutlu, en yüksek 12, en düşük 5 derece. Yağış beklenmiyor.");
  assert.equal(formatDay("Bugün", e(0.5), {}, false), "Bugün parçalı bulutlu, en yüksek 12, en düşük 5 derece. Hafif yağış bekleniyor.");
  assert.equal(formatDay("Bugün", e(2), {}, false), "Bugün parçalı bulutlu, en yüksek 12, en düşük 5 derece. Hafif yağış bekleniyor.");
  assert.equal(formatDay("Yarın", e(4.2, "rainy"), {}, false), "Yarın yağmurlu, en yüksek 12, en düşük 5 derece. Yaklaşık 4 milimetre yağış bekleniyor.");
  assert.equal(formatDay("Yarın", e(undefined), {}, false), "Yarın parçalı bulutlu, en yüksek 12, en düşük 5 derece.");
  assert.equal(formatDay("Yarın", { datetime: NOW, condition: "sunny", temperature: 7 }, {}, false), "Yarın güneşli, 7 derece.");
  assert.equal(formatDay("Yarın", e(0.1, "windy"), {}, false), "Yarın rüzgârlı, en yüksek 12, en düşük 5 derece. Yağış beklenmiyor.");
  assert.equal(formatDay("Yarın", { ...e(0.1), windSpeed: 40 }, {}, false), "Yarın parçalı bulutlu, en yüksek 12, en düşük 5 derece, rüzgâr saatte 40 kilometre. Yağış beklenmiyor.");
  // inches turned into mm
  assert.equal(formatDay("Yarın", e(0.2, "rainy"), { precipitation: "in" }, false), "Yarın yağmurlu, en yüksek 12, en düşük 5 derece. Yaklaşık 5 milimetre yağış bekleniyor.");

  assert.equal(formatDay("Yarın", e(4.2, "rainy"), {}, true), "Evet, yarın yağmur bekleniyor, yaklaşık 4 milimetre.");
  assert.equal(formatDay("Yarın", e(1, "cloudy"), {}, true), "Evet, yarın hafif yağış bekleniyor.");
  assert.equal(formatDay("Bugün", e(0, "snowy"), {}, true), "Evet, bugün kar bekleniyor.");
  assert.equal(formatDay("Yarın", e(0.4), {}, true), "Hayır, yarın yağış beklenmiyor; parçalı bulutlu, en yüksek 12 derece.");
  assert.equal(formatDay("Yarın", { datetime: NOW, temperature: 7 }, {}, true), "Yarın için yağış tahmini yok.");
});

test("next days: weekday names, rain summary", () => {
  const days = upcomingDays(parseForecasts(dailyBody(DAILY), ENTITY), NOW, 3);
  assert.equal(formatNextDays(days, {}, false), "Cumartesi yağmurlu, 11 derece; pazar güneşli, 14 derece; pazartesi bulutlu, 9 derece.");
  assert.equal(formatNextDays(days, {}, true), "Evet, cumartesi yağış bekleniyor. Cumartesi yağmurlu, 11 derece; pazar güneşli, 14 derece; pazartesi bulutlu, 9 derece.");
  assert.equal(formatNextDays(days.slice(1), {}, true), "Hayır, önümüzdeki günlerde yağış beklenmiyor. Pazar güneşli, 14 derece; pazartesi bulutlu, 9 derece.");
  assert.equal(formatNextDays([], {}, false), WEATHER_TEXT.noDays);
  const bare: ForecastEntry = { datetime: new Date("2026-12-13T09:00:00Z"), temperature: 14 };
  assert.equal(formatNextDays([bare], {}, true), "Önümüzdeki günlerin yağış tahmini eksik. Pazar hava durumu belirsiz, 14 derece.");
});

test("next hours: dry range, rain start and end, rain already on, rain to the end", () => {
  const h = (localHour: number, condition: string, temperature: number, precipitation = 0): ForecastEntry => ({
    datetime: new Date(Date.UTC(2026, 11, 11, localHour - 3)),
    condition,
    temperature,
    precipitation,
  });
  const now = new Date("2026-12-11T11:10:00Z"); // 14:10 local
  const dry = [h(14, "cloudy", 7), h(15, "cloudy", 10), h(16, "sunny", 9)];
  assert.equal(formatNextHours(dry, now, {}, false), "Önümüzdeki saatlerde yağış beklenmiyor, 7 ile 10 derece arası.");
  assert.equal(formatNextHours(dry, now, {}, true), "Hayır, önümüzdeki saatlerde yağış beklenmiyor, 7 ile 10 derece arası.");
  assert.equal(formatNextHours([h(15, "cloudy", 8)], now, {}, false), "Önümüzdeki saatlerde yağış beklenmiyor, yaklaşık 8 derece.");
  const wet = [h(14, "cloudy", 7), h(15, "rainy", 8, 1), h(16, "cloudy", 8, 0.6), h(17, "rainy", 8, 2), h(18, "cloudy", 7, 0.1), h(19, "cloudy", 6)];
  assert.equal(formatNextHours(wet, now, {}, false), "Saat 15 civarı yağmur başlıyor, saat 18 civarına kadar sürüyor. Sıcaklık 6 ile 8 derece arası.");
  assert.equal(formatNextHours(wet, now, {}, true), "Evet, saat 15 civarı yağmur başlıyor, saat 18 civarına kadar sürüyor. Sıcaklık 6 ile 8 derece arası.");
  // no dry hour after the rain: the end is unknown, it lasts at least to the last entry's end
  assert.equal(formatNextHours([h(14, "rainy", 7), h(15, "rainy", 7)], now, {}, false), "Şu an yağmur var, en az saat 16 civarına kadar sürüyor. Sıcaklık yaklaşık 7 derece.");
  assert.equal(formatNextHours([h(14, "cloudy", 7), h(23, "rainy", 7)], now, {}, false), "Saat 23 civarı yağmur başlıyor, en az saat 0 civarına kadar sürüyor. Sıcaklık yaklaşık 7 derece.");
  // no condition and no amount: no firm "no"
  const bare = [{ datetime: h(15, "x", 7).datetime, temperature: 7 }];
  assert.equal(formatNextHours(bare, now, {}, true), "Önümüzdeki saatler için yağış tahmini yok; yaklaşık 7 derece.");
  assert.equal(formatNextHours([], now, {}, false), WEATHER_TEXT.noHours);
});

test("answers end to end: today, tomorrow, no entry for the day, next days", async () => {
  const { f } = fakeFetch();
  assert.deepEqual(await weatherAnswer(client(f), "now", false, NOW), { text: "Dışarıda 8 derece, parçalı bulutlu.", isError: false });
  assert.deepEqual(await weatherAnswer(client(f), "today", false, NOW), {
    text: "Bugün parçalı bulutlu, en yüksek 12, en düşük 5 derece. Yağış beklenmiyor.",
    isError: false,
  });
  assert.deepEqual(await weatherAnswer(client(f), "tomorrow", true, NOW), { text: "Evet, yarın yağmur bekleniyor, yaklaşık 4 milimetre.", isError: false });
  const short = fakeFetch({ forecast: dailyBody([DAILY[0]]) });
  assert.deepEqual(await weatherAnswer(client(short.f), "tomorrow", false, NOW), { text: "Yarın için tahmin yok.", isError: false });
  const empty = fakeFetch({ forecast: dailyBody([]) });
  assert.deepEqual(await weatherAnswer(client(empty.f), "today", false, NOW), { text: "Bugün için tahmin yok.", isError: false });
  assert.equal((await weatherAnswer(client(f), "next_days", false, NOW)).text, "Cumartesi yağmurlu, 11 derece; pazar güneşli, 14 derece; pazartesi bulutlu, 9 derece.");
});

test("failures: fixed texts, no URL / token / HA text anywhere, auth gate told", async () => {
  const logs: string[] = [];
  const log = (_l: "info" | "warn", m: string) => logs.push(m);
  const cases: { r: Parameters<typeof fakeFetch>[0]; text: string }[] = [
    { r: { status: 500 }, text: WEATHER_TEXT.unavailable },
    { r: { status: 400 }, text: WEATHER_TEXT.unavailable },
    { r: { throws: true }, text: WEATHER_TEXT.unavailable },
    { r: { status: 401 }, text: WEATHER_TEXT.auth },
    { r: { status: 403 }, text: WEATHER_TEXT.auth },
  ];
  for (const c of cases) {
    const { f } = fakeFetch(c.r);
    for (const when of ["now", "tomorrow", "next_hours"] as const) {
      const a = await weatherAnswer(client(f, { log }), when, false, NOW);
      assert.deepEqual(a, { text: c.text, isError: true }, JSON.stringify(c.r));
    }
  }
  // An unavailable entity: every question that reads the state (next_hours reads only the forecast, D4).
  for (const when of ["now", "today", "tomorrow", "next_days"] as const) {
    const { f } = fakeFetch({ state: { state: "unavailable" } });
    assert.deepEqual(await weatherAnswer(client(f), when, false, NOW), { text: WEATHER_TEXT.unavailable, isError: true }, when);
  }
  assert.ok(logs.length > 0);
  for (const m of [...logs, WEATHER_TEXT.unavailable, WEATHER_TEXT.auth]) {
    for (const secret of [BASE, "ha.test", TOKEN, "secret", "ECONNREFUSED"]) assert.ok(!m.includes(secret), `${m} holds ${secret}`);
  }
  assert.ok(logs.some((m) => m.includes("HTTP 401")));
});

test("auth gate: a 401 holds further requests off; a success clears it", async () => {
  let t = 0;
  const gate = new AuthGate(() => t);
  const rejected = fakeFetch({ status: 401 });
  assert.equal((await weatherAnswer(client(rejected.f, { authGate: gate }), "now", false, NOW)).text, WEATHER_TEXT.auth);
  assert.equal(gate.rejected, true);
  const ok = fakeFetch();
  // held off: no request at all
  assert.equal((await weatherAnswer(client(ok.f, { authGate: gate }), "now", false, NOW)).text, WEATHER_TEXT.auth);
  assert.equal(ok.calls.length, 0);
  t += 16 * 60_000; // the hold is over: one probe goes
  assert.equal((await weatherAnswer(client(ok.f, { authGate: gate }), "now", false, NOW)).isError, false);
  assert.equal(ok.calls.length, 1);
  assert.equal(gate.rejected, false);
});

test("a hanging request ends at the time limit", async () => {
  const f: WeatherFetch = (_url, init) =>
    new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
  const logs: string[] = [];
  // AbortSignal.timeout's timer does not keep the process alive; this one does, for the test's length.
  const keepAlive = setTimeout(() => undefined, 5_000);
  try {
    const a = await weatherAnswer(client(f, { timeoutMs: 20, log: (_l, m) => logs.push(m) }), "now", false, NOW);
    assert.deepEqual(a, { text: WEATHER_TEXT.unavailable, isError: true });
    assert.ok(logs.some((m) => m.includes("timeout")));
  } finally {
    clearTimeout(keepAlive);
  }
});

test("auth gate: a 2xx that is not HA's answer does not end the hold; an error body is cancelled", async () => {
  let t = 0;
  const gate = new AuthGate(() => t);
  gate.rejectedNow();
  t += 16 * 60_000; // the hold is over: the weather call is the probe
  const page: WeatherFetch = async () => ({ status: 200, ok: true, json: async () => ({ html: "<proxy page>" }) });
  assert.deepEqual(await weatherAnswer(client(page, { authGate: gate }), "now", false, NOW), { text: WEATHER_TEXT.unavailable, isError: true });
  assert.equal(gate.rejected, true, "a non-HA 2xx must not clear the shared hold");
  const notJson: WeatherFetch = async () => ({ status: 200, ok: true, json: async () => { throw new SyntaxError("x"); } });
  t += 60 * 60_000;
  await weatherAnswer(client(notJson, { authGate: gate }), "now", false, NOW);
  assert.equal(gate.rejected, true);
  let cancelled = 0;
  const err: WeatherFetch = async () => ({ status: 503, ok: false, json: async () => ({}), body: { cancel: async () => void cancelled++ } });
  await weatherAnswer(client(err), "now", false, NOW);
  assert.equal(cancelled, 1);
});

// ---- W2: the `shadow-weather` service and the `weather` tool ----

const ENV = { HA_URL: `${BASE}/`, HA_CORE_TOKEN: TOKEN, HA_WEATHER_ENTITY: ENTITY };

test("service: on only with HA_URL, HA_CORE_TOKEN and HA_WEATHER_ENTITY; one line otherwise, no value logged", () => {
  const off = (env: Record<string, string>, level: "info" | "warn", part: string) => {
    const logs: [string, string][] = [];
    assert.equal(weatherService({ env, log: (l, m) => logs.push([l, m]) }), undefined, JSON.stringify(env));
    assert.equal(logs.length, 1);
    assert.equal(logs[0]?.[0], level);
    assert.ok(logs[0]?.[1].startsWith(`[shadow-core] ${WEATHER_SERVICE} off: `), logs[0]?.[1]);
    assert.ok(logs[0]?.[1].includes(part), logs[0]?.[1]);
    for (const v of Object.values(env)) if (v.trim() !== "") assert.ok(!logs[0]?.[1].includes(v.trim()), `value logged: ${v}`);
  };
  off({ HA_URL: BASE, HA_CORE_TOKEN: TOKEN }, "info", "HA_WEATHER_ENTITY not set");
  off({ HA_URL: BASE, HA_CORE_TOKEN: TOKEN, HA_WEATHER_ENTITY: "  " }, "info", "HA_WEATHER_ENTITY not set");
  off({ HA_CORE_TOKEN: TOKEN, HA_WEATHER_ENTITY: ENTITY }, "info", "HA_URL or HA_CORE_TOKEN");
  off({ HA_URL: BASE, HA_WEATHER_ENTITY: ENTITY }, "info", "HA_URL or HA_CORE_TOKEN");
  off({ HA_URL: BASE, HA_CORE_TOKEN: TOKEN, HA_WEATHER_ENTITY: "sensor.test_home_temp" }, "warn", "not a weather entity id");
  off({ HA_URL: "ftp://ha.test", HA_CORE_TOKEN: TOKEN, HA_WEATHER_ENTITY: ENTITY }, "warn", "HA_URL is not an http(s) URL");
  assert.deepEqual(weatherSettings(ENV), { baseUrl: BASE, token: TOKEN, entity: ENTITY });
  const logs: string[] = [];
  const svc = weatherService({ env: ENV, log: (_l, m) => logs.push(m) });
  assert.ok(svc);
  assert.equal(svc.source.kind, "local");
  assert.deepEqual(logs, [`[shadow-core] ${WEATHER_SERVICE}: on`]);
});

test("level is code-fixed read: listed for the model, called without a confirmation", async () => {
  const { f, calls } = fakeFetch();
  const svc = weatherService({ env: ENV, log: () => undefined, fetch: f, now: () => NOW });
  assert.ok(svc);
  assert.deepEqual(svc.def, weatherServiceDef());
  assert.equal(svc.def.permission, "read");
  assert.equal(svc.def.targetCheck, undefined);
  const policy = new PermissionPolicy([svc.def]);
  assert.equal(policy.levelFor(`mcp__${WEATHER_SERVICE}__${WEATHER_TOOL}`).level, "read");
  const gw = new McpGateway({ sources: [svc.source] });
  const tools = await gw.listTools(WEATHER_SERVICE);
  assert.deepEqual(tools.map((t) => t.name), [WEATHER_TOOL]);
  assert.equal((tools[0]?.annotations as { readOnlyHint?: boolean } | undefined)?.readOnlyHint, true);
  const asked: string[] = [];
  const gate: GatewayGate = async (name, input) => {
    asked.push(name);
    const { level } = policy.levelFor(name);
    if (level === "confirm") return { behavior: "deny", message: "confirmation needed" };
    return { behavior: "allow", updatedInput: input };
  };
  const ctx = { signal: new AbortController().signal, toolUseID: "t" };
  const r = await gw.call(WEATHER_SERVICE, WEATHER_TOOL, { when: "tomorrow", rain: true }, gate, ctx);
  assert.equal(r.isError, false);
  assert.equal(r.content[0]?.text, "Evet, yarın yağmur bekleniyor, yaklaşık 4 milimetre.");
  assert.deepEqual(asked, [`mcp__${WEATHER_SERVICE}__${WEATHER_TOOL}`]);
  assert.equal(calls.length, 2);
  // defaults: now, no rain question
  const d = await gw.call(WEATHER_SERVICE, WEATHER_TOOL, {}, gate, ctx);
  assert.equal(d.content[0]?.text, "Dışarıda 8 derece, parçalı bulutlu.");
  // a bad `when` is refused by the schema, no request
  const before = calls.length;
  const bad = await gw.call(WEATHER_SERVICE, WEATHER_TOOL, { when: "yesterday" }, gate, ctx);
  assert.equal(bad.isError, true);
  assert.equal(calls.length, before);
});

// ---- W4: the tier-0 runner ----

test("tier-0 runner: the tool's text, tool error per on_tool_error, refused gate, cancel", async () => {
  const cfg = loadRouterFile(fileURLToPath(new URL("../../router.yaml", import.meta.url)));
  const hit = matchRules(cfg, prepareText("yarın yağmur var mı", cfg.fillers));
  assert.ok(hit && hit.tier === 0);
  const plan: DirectPlan = hit.plan;
  const allow: GatewayGate = async (_n, input) => ({ behavior: "allow", updatedInput: input });
  const ctx = { signal: new AbortController().signal, toolUseID: "t" };
  const run = async (r: Parameters<typeof fakeFetch>[0], fallbackOnError: boolean, gate: GatewayGate = allow, aborted = false) => {
    const { f, calls } = fakeFetch(r);
    const svc = weatherService({ env: ENV, log: () => undefined, fetch: f, now: () => NOW });
    assert.ok(svc);
    const gw = new McpGateway({ sources: [svc.source] });
    const args: Record<string, unknown>[] = [];
    const out = await runWeatherDirectPlan(
      plan,
      async (a) => {
        args.push(a);
        let decision: Awaited<ReturnType<GatewayGate>> | undefined;
        const result = await gw.call(WEATHER_SERVICE, WEATHER_TOOL, a, async (n, i, o) => (decision = await gate(n, i, o)), ctx);
        return { result, ...(decision ? { gate: decision } : {}), aborted };
      },
      fallbackOnError,
    );
    return { out, args, calls };
  };
  const ok = await run({}, true);
  assert.deepEqual(ok.args, [{ when: "tomorrow", rain: true }]);
  assert.deepEqual(ok.out, { kind: "reply", text: "Evet, yarın yağmur bekleniyor, yaklaşık 4 milimetre.", status: "done" });
  assert.deepEqual((await run({ status: 500 }, true)).out, { kind: "fallback", reason: "weather_error" });
  assert.deepEqual((await run({ status: 500 }, false)).out, { kind: "reply", text: WEATHER_TEXT.unavailable, status: "error" });
  const readOnly = await run({}, true, async () => ({ behavior: "deny", message: "x", reason: "read_only" }) as Awaited<ReturnType<GatewayGate>>);
  assert.deepEqual(readOnly.out, { kind: "reply", text: plan.messages.read_only, status: "denied" });
  assert.equal(readOnly.calls.length, 0);
  const cancelled = await run({}, true, async () => ({ behavior: "deny", message: "x", reason: "cancelled" }) as Awaited<ReturnType<GatewayGate>>);
  assert.deepEqual(cancelled.out, { kind: "cancelled" });
  assert.deepEqual((await run({}, true, allow, true)).out, { kind: "cancelled" });
});
