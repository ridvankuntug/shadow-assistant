/**
 * T43.2: the tier-0 `weather-*` rules end to end through a real Session, router
 * (the repo router.yaml), gateway and `shadow-weather` service, with an injected
 * fetch and a counting model (as the wake acceptance in pc-direct.test.ts).
 * TZ=Europe/Istanbul (UTC+3, no DST) pins the local-day choice (weather.test.ts).
 * Entity id, URL and token are made up.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import type { AgentRunner, TurnCallbacks, TurnRequest, TurnResult } from "../src/agent.js";
import { ConversationLog } from "../src/conversation-log.js";
import { McpGateway } from "../src/mcp-gateway.js";
import { PermissionPolicy } from "../src/permissions.js";
import type { ServerFrame } from "../src/protocol.js";
import { loadRouterFile } from "../src/router-config.js";
import { TieredRouter } from "../src/router.js";
import { Session } from "../src/session.js";
import { WEATHER_SERVICE, WEATHER_TOOL, weatherService } from "../src/weather-tool.js";
import type { WeatherFetch } from "../src/weather.js";

const ROUTER_FILE = fileURLToPath(new URL("../../router.yaml", import.meta.url));
const cfg = loadRouterFile(ROUTER_FILE);

const ENTITY = "weather.test_home";
const BASE = "http://ha.test:8123";
const TOKEN = "test-token";

const originalTz = process.env.TZ;
before(() => {
  process.env.TZ = "Europe/Istanbul";
  assert.equal(-new Date("2026-12-11T12:00:00Z").getTimezoneOffset(), 180, "TZ not applied");
});

const base = mkdtempSync(join(tmpdir(), "shadow-session-weather-test-"));
const open: Session[] = [];
after(async () => {
  await Promise.all(open.map((s) => s.close("test_end")));
  rmSync(base, { recursive: true, force: true });
  if (originalTz === undefined) delete process.env.TZ;
  else process.env.TZ = originalTz;
});

// 2026-12-11 (Friday) 14:00 local.
const NOW = new Date("2026-12-11T11:00:00Z");

const STATE_BODY = {
  entity_id: ENTITY,
  state: "partlycloudy",
  attributes: { temperature: 8.4, temperature_unit: "°C", humidity: 70, wind_speed: 12, wind_speed_unit: "km/h", precipitation_unit: "mm" },
};
const DAILY = [
  { datetime: "2026-12-11T09:00:00+00:00", condition: "partlycloudy", temperature: 12.2, templow: 4.6, precipitation: 0.1 },
  { datetime: "2026-12-12T09:00:00+00:00", condition: "rainy", temperature: 11, templow: 6, precipitation: 4.2 },
  { datetime: "2026-12-13T09:00:00+00:00", condition: "sunny", temperature: 14, templow: 3, precipitation: 0 },
];

interface Req {
  url: string;
  method: string;
  body?: string;
}

function fakeFetch(status = 200) {
  const calls: Req[] = [];
  const f: WeatherFetch = async (url, init) => {
    calls.push({ url, method: init.method, ...(init.body !== undefined ? { body: init.body } : {}) });
    const body = url.includes("/api/states/") ? STATE_BODY : { changed_states: [], service_response: { [ENTITY]: { forecast: DAILY } } };
    return { status, ok: status >= 200 && status < 300, json: async () => (status >= 400 ? { message: "HA secret error text" } : body) };
  };
  return { f, calls };
}

class CountingModel implements AgentRunner {
  calls = 0;
  async runTurn(_req: TurnRequest, cb: TurnCallbacks): Promise<TurnResult> {
    this.calls++;
    cb.onDelta("model");
    return { text: "model", inputTokens: 1, outputTokens: 1, durationMs: 1, sessionId: `sdk-${this.calls}`, tools: [] };
  }
}

let counter = 0;
/** `service`: the weather service is built and in the policy; `wired`: the session got `weatherDirect`. */
function harness(o: { status?: number; service?: boolean; wired?: boolean } = {}) {
  const dir = join(base, `d${++counter}`);
  mkdirSync(dir, { recursive: true });
  const fetched = fakeFetch(o.status);
  const svc = weatherService({
    env: { HA_URL: BASE, HA_CORE_TOKEN: TOKEN, HA_WEATHER_ENTITY: ENTITY },
    log: () => {},
    fetch: fetched.f,
    now: () => NOW,
  });
  assert.ok(svc, "weather service on");
  const gateway = new McpGateway({ sources: [svc.source] });
  const agent = new CountingModel();
  const frames: ServerFrame[] = [];
  const session = new Session(
    {
      agent,
      policy: new PermissionPolicy((o.service ?? true) ? [svc.def] : []),
      router: new TieredRouter({ config: cfg, models: { 1: "m1", 2: "m2", 3: "m3" } }),
      stt: { transcribe: async () => ({ text: "" }) },
      tts: { synthesize: async () => ({ mime: "audio/wav", data: Buffer.from("RIFF") }), voices: async () => ({ default: "v", voices: ["v"] }) },
      log: new ConversationLog(dir),
      logger: { info: () => {}, warn: () => {} },
      confirmTimeoutMs: 200,
      ...((o.wired ?? true)
        ? { weatherDirect: { call: (tool, args, gate, signal) => gateway.call(WEATHER_SERVICE, tool, args, gate, { signal }) } }
        : {}),
    },
    { sessionId: `s${counter}`, device: "phone" },
    (f) => void frames.push(f),
  );
  open.push(session);
  let turn = 0;
  const say = async (text: string) => {
    const id = `t${++turn}`;
    await session.handle({ type: "user_text", id, text });
    const done = frames.find((f): f is Extract<ServerFrame, { type: "assistant_done" }> => f.type === "assistant_done" && f.id === id);
    return done?.text;
  };
  return { agent, frames, calls: fetched.calls, say };
}

test("'hava nasıl' is answered at tier 0 with the tool's text: one GET of the state, no model call, the tool frame closed", async () => {
  const h = harness();
  assert.equal(await h.say("hava nasıl"), "Dışarıda 8 derece, parçalı bulutlu.");
  assert.equal(h.agent.calls, 0, "no model call");
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0]?.method, "GET");
  assert.equal(h.calls[0]?.url, `${BASE}/api/states/${ENTITY}`);
  assert.ok(
    h.frames.some((f) => f.type === "tool" && f.status === "done" && f.name.includes(WEATHER_TOOL)),
    "the weather tool frame is closed as done",
  );
  assert.ok(!h.frames.some((f) => f.type === "confirm_request"), "a read tool: never a confirmation");
});

test("'yarın yağmur var mı' asks for tomorrow's daily forecast with rain and answers evet / hayır at tier 0", async () => {
  const h = harness();
  const reply = await h.say("yarın yağmur var mı");
  assert.match(reply ?? "", /^Evet/, "tomorrow (2026-12-12) is rainy in the sample data");
  assert.equal(h.agent.calls, 0, "no model call");
  const post = h.calls.filter((c) => c.method === "POST");
  assert.equal(post.length, 1);
  assert.equal(post[0]?.url, `${BASE}/api/services/weather/get_forecasts?return_response`);
  assert.deepEqual(JSON.parse(post[0]?.body ?? ""), { entity_id: ENTITY, type: "daily" });
  assert.ok(h.frames.some((f) => f.type === "tool" && f.status === "done"));
});

test("a tool error (HTTP 500) falls back to the model: the model answers, tier 0 speaks no weather error", async () => {
  const h = harness({ status: 500 });
  assert.equal(await h.say("hava nasıl"), "model");
  assert.equal(h.agent.calls, 1, "the turn went to the model");
  assert.equal(h.calls.length, 1, "the tool did try once");
  const said = h.frames.filter((f) => f.type === "assistant_done").map((f) => (f.type === "assistant_done" ? f.text : ""));
  assert.deepEqual(said, ["model"]);
  assert.ok(!JSON.stringify(h.frames).includes("HA secret error text"));
});

test("the weather service off: no `weatherDirect` dep, or not in the policy: the rule falls back to the model, no request", async () => {
  const unwired = harness({ wired: false });
  assert.equal(await unwired.say("hava nasıl"), "model");
  assert.equal(unwired.agent.calls, 1);
  assert.equal(unwired.calls.length, 0);

  const notInPolicy = harness({ service: false });
  assert.equal(await notInPolicy.say("hava nasıl"), "model");
  assert.equal(notInPolicy.agent.calls, 1);
  assert.equal(notInPolicy.calls.length, 0);
});

test("'sıcaklık kaç' is the home-sensor rule, not a weather rule: the weather tool is never called", async () => {
  // Router level: the rule id.
  const d = new TieredRouter({ config: cfg, models: { 1: "m1", 2: "m2", 3: "m3" } }).route({ text: "sıcaklık kaç", source: "text", device: "d" });
  assert.equal(d.rule, "temperature-home");
  assert.ok(!d.rule?.startsWith("weather-"));
  assert.notEqual(d.direct?.service, WEATHER_SERVICE);
  // Session level: no weather request (this session has no HA client, so the turn goes to the model).
  const h = harness();
  assert.equal(await h.say("sıcaklık kaç"), "model");
  assert.equal(h.calls.length, 0, "no weather fetch");
  assert.ok(!h.frames.some((f) => f.type === "tool" && f.name.includes(WEATHER_TOOL)));
});
