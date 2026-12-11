/**
 * The built-in `shadow-weather` service and its one tool `weather` (T43.2,
 * docs/16 D2–D4): outdoor weather for the home's location from Home
 * Assistant's weather entity (Met.no), through weather.ts.
 *
 * - Level `read` (code-fixed, no `target_check`): no confirmation card. The
 *   name is reserved (services.ts RESERVED_SERVICE_NAMES), so services.yaml can
 *   neither declare it nor change its level.
 * - On only with `HA_URL`, `HA_CORE_TOKEN` and `HA_WEATHER_ENTITY` (D3); without
 *   them one info line and the tool is not offered. An entity id that fails
 *   WEATHER_ENTITY_RE, or an HA_URL that is not http(s), turns it off with one
 *   warning; the value is never logged (it carries the home's name).
 * - The answer text is the same for the model and for a model-free caller
 *   (`user`, tier 0 `weather-*` rules, W4, `runWeatherDirectPlan`).
 */
import { z } from "zod";
import type { AuthGate } from "./auth-gate.js";
import type { DirectOutcome } from "./direct.js";
import { userTextOf, type GatewaySource, type LocalTool } from "./mcp-gateway.js";
import type { PcCallReport } from "./pc/direct.js";
import type { DirectPlan } from "./router-config.js";
import type { ServiceDef } from "./services.js";
import { WEATHER_ENTITY_RE, WEATHER_WHENS, WeatherClient, weatherAnswer, weatherBaseUrl, type WeatherFetch, type WeatherWhen } from "./weather.js";

/** The reserved name of the weather service (services.ts RESERVED_SERVICE_NAMES). */
export const WEATHER_SERVICE = "shadow-weather";
export const WEATHER_TOOL = "weather";

const DESCRIPTION =
  "Evin bulunduğu yerin dışarıdaki hava durumu (Home Assistant üzerinden Met.no): şu anki durum ve birkaç günlük tahmin. " +
  "'Hava nasıl', 'yarın yağmur var mı', 'bu akşam yağmur yağacak mı' gibi sorular için. Evin içindeki sıcaklık ve nem bu araçtan " +
  "değil, ev sensörlerinden gelir. Yalnız evin konumunu bilir; başka bir şehrin havasını bilmez. Dönen metin kısa ve sesli " +
  "okunmaya hazırdır; olduğu gibi ya da çok az değiştirerek söyle, aynı soru için tekrar çağırma.";

export interface WeatherToolOptions {
  client: Pick<WeatherClient, "state" | "forecast">;
  /** For tests. */
  now?: () => Date;
}

export function weatherTool(o: WeatherToolOptions): LocalTool {
  return {
    name: WEATHER_TOOL,
    description: DESCRIPTION,
    shape: {
      when: z
        .enum(WEATHER_WHENS)
        .optional()
        .describe(
          "Hangi zaman: now (şu an, varsayılan), today (bugün), tomorrow (yarın), next_days (yarından başlayarak üç gün; " +
            "sorulan gün bu aralıkta yoksa bilmediğini söyle), next_hours (önümüzdeki 12 saat, akşam / gece için).",
        ),
      rain: z.boolean().optional().describe("Soru yağmur / kar / yağış hakkındaysa true: cevap evet ya da hayırla başlar."),
    },
    annotations: { readOnlyHint: true },
    async handler(args, ctx) {
      const when = (args.when as WeatherWhen | undefined) ?? "now";
      const rain = args.rain === true;
      const a = await weatherAnswer(o.client, when, rain, o.now?.() ?? new Date(), ctx?.signal);
      return { text: a.text, isError: a.isError, user: { text: a.text, status: a.isError ? "error" : "done" } };
    },
  };
}

/** The permission entry: code-fixed, every tool `read`. */
export function weatherServiceDef(): ServiceDef {
  return {
    name: WEATHER_SERVICE,
    kind: "weather",
    enabled: true,
    permission: "read",
    tools: [{ pattern: WEATHER_TOOL, level: "read" }],
    confirmInputs: {},
  };
}

export type WeatherSettings = { baseUrl: string; token: string; entity: string } | { off: string; level: "info" | "warn" };

/** Reads the three variables (D3). The texts never hold a value. */
export function weatherSettings(env: NodeJS.ProcessEnv): WeatherSettings {
  const url = env.HA_URL?.trim() ?? "";
  const token = env.HA_CORE_TOKEN?.trim() ?? "";
  const entity = env.HA_WEATHER_ENTITY?.trim() ?? "";
  if (url === "" || token === "") return { off: "HA_URL or HA_CORE_TOKEN not set", level: "info" };
  if (entity === "") return { off: "HA_WEATHER_ENTITY not set", level: "info" };
  if (!WEATHER_ENTITY_RE.test(entity)) return { off: "HA_WEATHER_ENTITY is not a weather entity id (weather.<a-z0-9_>)", level: "warn" };
  const baseUrl = weatherBaseUrl(url);
  if (!baseUrl) return { off: "HA_URL is not an http(s) URL", level: "warn" };
  return { baseUrl, token, entity };
}

export interface WeatherServiceOptions {
  env: NodeJS.ProcessEnv;
  /** The shared HA_CORE_TOKEN gate (T20.1). */
  authGate?: AuthGate;
  log: (level: "info" | "warn", message: string) => void;
  /** For tests. */
  fetch?: WeatherFetch;
  now?: () => Date;
}

/**
 * The built-in `shadow-weather` gateway source and its permission entry (index.ts adds both), or
 * undefined after one log line when it is off (header).
 */
export function weatherService(o: WeatherServiceOptions): { source: GatewaySource; def: ServiceDef } | undefined {
  const s = weatherSettings(o.env);
  if ("off" in s) {
    o.log(s.level, `[shadow-core] ${WEATHER_SERVICE} off: ${s.off}`);
    return undefined;
  }
  const client = new WeatherClient({
    ...s,
    ...(o.authGate ? { authGate: o.authGate } : {}),
    ...(o.fetch ? { fetch: o.fetch } : {}),
    log: o.log,
  });
  o.log("info", `[shadow-core] ${WEATHER_SERVICE}: on`);
  return {
    source: { kind: "local", service: WEATHER_SERVICE, tools: [weatherTool({ client, ...(o.now ? { now: o.now } : {}) })] },
    def: weatherServiceDef(),
  };
}

/**
 * Runs one tier-0 weather plan (T43.2, docs/16 D6) through `call` (the gateway's `call` for
 * `shadow-weather` with the turn's gate; never throws). The tool's text is the answer; a tool
 * error follows router.yaml `direct.on_tool_error` (`fallbackOnError`: hand the turn to the model,
 * else say the tool's text). A refused gate answers like the other tier-0 paths.
 */
export async function runWeatherDirectPlan(
  plan: DirectPlan,
  call: (args: Record<string, unknown>) => Promise<PcCallReport>,
  fallbackOnError: boolean,
): Promise<DirectOutcome> {
  const m = plan.messages;
  const w = plan.weather ?? { when: "now", rain: false };
  const r = await call({ when: w.when, rain: w.rain });
  if (r.aborted) return { kind: "cancelled" };
  if (r.gate?.behavior === "deny") {
    if (r.gate.reason === "cancelled") return { kind: "cancelled" };
    return { kind: "reply", text: r.gate.reason === "read_only" ? m.read_only : m.failed, status: "denied" };
  }
  const user = userTextOf(r.result);
  if (r.result.isError) {
    if (fallbackOnError) return { kind: "fallback", reason: "weather_error" };
    return { kind: "reply", text: user?.text ?? m.failed, status: "error" };
  }
  // A result without the tool's own text (it did not run): the model decides what to say.
  if (!user) return { kind: "fallback", reason: "weather_not_run" };
  return { kind: "reply", text: user.text, status: "done" };
}
