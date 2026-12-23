/**
 * The speech bridge (docs/13 §5.2, T15.2 / T15.3): `agent://` base URLs, the
 * `http_request` / `http_response` / `http_cancel` frames of the agent channel,
 * and what happens while the PC cannot be reached. A real server and channel on
 * 127.0.0.1; the PC service is a scripted WebSocket client.
 */
import assert from "node:assert/strict";
import type { Socket } from "node:net";
import { after, test } from "node:test";
import { WebSocket } from "ws";
import { AgentChannel, loadAgentConfig, parseAgentFrame, type AgentChannelOptions } from "../src/agent-channel.js";
import { agentAwareFetch, coreSpeechReady } from "../src/agent-fetch.js";
import { loadDeviceTokens } from "../src/auth.js";
import { buildHealthTargets, followPcState, HealthMonitor } from "../src/health.js";
import { PcStateTracker } from "../src/pc-state.js";
import { createCoreServer, type CoreServer } from "../src/server.js";
import { parseServices } from "../src/services.js";
import type { Session } from "../src/session.js";
import { PiperTtsClient, SpeechServiceError, WhisperClient } from "../src/speech.js";

const AGENT_TOKEN = "agent-token-0123456789abcdef0123456789";
const FULL = { session: "active", tray: true, pc: { locked: false, fullscreen: false, gameMode: false } } as const;
const SERVICES_YAML = `services:
  - { name: whisper-svc, kind: http, url: "\${WHISPER_SVC_URL:-http://127.0.0.1:8701}", health: /health, timeout_ms: 60000 }
  - { name: tts-svc, kind: http, url: "\${TTS_SVC_URL:-http://127.0.0.1:8702}", health: /health, timeout_ms: 30000 }
`;
const AGENT_ENV = { WHISPER_SVC_URL: "agent://whisper-svc", TTS_SVC_URL: "agent://tts-svc" };

type Frame = Record<string, unknown> & { type: string };

const servers: CoreServer[] = [];
const monitors: HealthMonitor[] = [];
after(async () => {
  for (const m of monitors) m.close();
  await Promise.all(servers.map((s) => s.close()));
});

async function start(over: Partial<AgentChannelOptions> = {}) {
  const logs: string[] = [];
  const logger = { info: (m: string) => void logs.push(m), warn: (m: string) => void logs.push(m) };
  const state = new PcStateTracker();
  const cfg = loadAgentConfig({ CORE_AGENT_TOKEN: AGENT_TOKEN, CORE_AGENT_SOURCE: "127.0.0.1" });
  assert.ok(cfg.config);
  const agent = new AgentChannel({ config: cfg.config, state, logger, version: "0.2.61", role: "prod", ...over });
  const server = createCoreServer({
    tokens: loadDeviceTokens({ DEVICE_TOKEN_PHONE: "device-token-0123456789abcdef" }),
    logger,
    version: "0.2.61",
    agent,
    createSession: (info) => ({ info, handle: async () => {}, drop: async () => {}, close: async () => {} }) as unknown as Session,
  });
  servers.push(server);
  const { port } = await server.listen(0, "127.0.0.1");
  const services = parseServices(SERVICES_YAML, AGENT_ENV).services;
  const fetchFn = agentAwareFetch(() => agent, { timeoutMs: (name) => services.find((s) => s.name === name)?.timeoutMs });
  return {
    port,
    state,
    logs,
    agent,
    services,
    fetchFn,
    stt: new WhisperClient("agent://whisper-svc", 60_000, undefined, fetchFn),
    tts: new PiperTtsClient("agent://tts-svc", 30_000, fetchFn),
  };
}

type Harness = Awaited<ReturnType<typeof start>>;

/** A scripted PC service: answers pings, keeps every other frame in `frames` (in order), hands `http_request`s to `onHttp`. */
async function connectPc(h: Harness, o: { capabilities?: string[]; onHttp?: (f: Frame) => Record<string, unknown> | undefined } = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${h.port}/agent`);
  await new Promise((resolve, reject) => ws.once("open", resolve).once("error", reject));
  const frames: Frame[] = [];
  const send = (f: Record<string, unknown>) => ws.send(JSON.stringify(f));
  ws.on("message", (d: Buffer) => {
    const f = JSON.parse(d.toString()) as Frame;
    if (f.type === "ping") return send({ type: "pong", n: f.n });
    frames.push(f);
    const answer = f.type === "http_request" ? o.onHttp?.(f) : undefined;
    if (answer) send({ type: "http_response", requestId: f.requestId, ...answer });
  });
  send({ type: "agent_hello", agentProtocol: 1, token: AGENT_TOKEN, version: "0.2.61", capabilities: o.capabilities ?? ["power", "voice", "desktop"], state: FULL });
  const next = async (type: string): Promise<Frame> => {
    await until(() => frames.some((f) => f.type === type), `frame ${type}`);
    return frames.splice(frames.findIndex((f) => f.type === type), 1)[0] as Frame;
  };
  await until(() => frames.some((f) => f.type === "agent_welcome"), "agent_welcome");
  /** The TCP socket below, to stop reading (ws has no public accessor). */
  const tcp = (ws as unknown as { _socket: Socket })._socket;
  return { ws, tcp, frames, send, next };
}

async function until(cond: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timeout waiting for ${what}`);
    await sleep(5);
  }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const b64 = (v: string | Buffer) => Buffer.from(v).toString("base64");
const json = (v: unknown, status = 200) => ({ status, contentType: "application/json", body: b64(JSON.stringify(v)) });
const speechError = (code: string) => (err: unknown) => err instanceof SpeechServiceError && err.code === code;
/** Rejects well before any service or health timeout. */
async function fast<T>(p: Promise<T>): Promise<T> {
  const started = Date.now();
  try {
    return await p;
  } finally {
    assert.ok(Date.now() - started < 1000, "must fail fast");
  }
}

// ---------------------------------------------------------------- configuration

test("services.yaml: agent:// is accepted for the two speech services only, each as itself; anything else still stops the start", () => {
  const ok = parseServices(SERVICES_YAML, { ...AGENT_ENV, TTS_SVC_URL: "agent://tts-svc/" });
  assert.deepEqual(ok.services.map((s) => [s.url, s.enabled]), [["agent://whisper-svc", true], ["agent://tts-svc", true]]);
  for (const url of ["agent://tts-svc", "agent://other", "agent://whisper-svc/x", "agent://whisper-svc:1", "agent://u@whisper-svc", "agent://whisper-svc?a=1", "agent://", "ftp://whisper-svc", "file:///x"]) {
    assert.throws(() => parseServices(SERVICES_YAML, { WHISPER_SVC_URL: url }), /valid http\(s\) URL/, url);
  }
  assert.throws(() => parseServices('services: [{ name: other-svc, kind: http, url: "agent://other-svc" }]', {}), /valid http\(s\) URL/);
  assert.throws(() => parseServices('services: [{ name: whisper-svc, kind: mcp, url: "agent://whisper-svc" }]', {}), /valid http\(s\) URL/);
});

test("fetch: http(s) URLs go to the normal fetch unchanged", async () => {
  const calls: unknown[][] = [];
  const f = agentAwareFetch(() => assert.fail("the agent channel is not used"), {
    fetchFn: (async (...a: unknown[]) => (calls.push(a), new Response("x"))) as typeof fetch,
  });
  const init = { method: "POST", body: "b" };
  await f("http://127.0.0.1:8701/transcribe?language=tr", init);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.[0], "http://127.0.0.1:8701/transcribe?language=tr");
  assert.equal(calls[0]?.[1], init);
});

// ---------------------------------------------------------------- the four uses

test("transcription, synthesis, voice list and health checks go through the agent", async () => {
  const h = await start();
  const wav = Buffer.from("RIFF\0\xff-wave", "latin1");
  const pc = await connectPc(h, {
    onHttp: (f) => {
      if (f.path === "/transcribe?language=tr") return json({ text: " salonu aç ", language: "tr", duration_ms: 900 });
      if (f.path === "/synthesize") return { status: 200, contentType: "audio/wav", body: b64(wav) };
      if (f.service === "tts-svc") return json({ status: "ok", voice: "tr_TR-dfki-medium", available: ["tr_TR-dfki-medium"] });
      return json({ status: "idle" });
    },
  });
  const audio = Buffer.from([0, 1, 2, 250, 255]);
  assert.deepEqual(await h.stt.transcribe(audio, "audio/webm;codecs=opus"), { text: "salonu aç", language: "tr", durationMs: 900 });
  const { requestId, ...sent } = await pc.next("http_request");
  assert.match(requestId as string, /^h-[A-Za-z0-9_-]{1,126}$/);
  assert.deepEqual(sent, {
    type: "http_request",
    service: "whisper-svc",
    method: "POST",
    path: "/transcribe?language=tr",
    contentType: "audio/webm",
    body: b64(audio),
    timeoutMs: 60_000,
  });

  assert.deepEqual(await h.tts.synthesize("Günaydın"), { mime: "audio/wav", data: wav });
  const speak = await pc.next("http_request");
  assert.deepEqual([speak.service, speak.method, speak.contentType, speak.timeoutMs], ["tts-svc", "POST", "application/json", 30_000]);
  assert.deepEqual(JSON.parse(Buffer.from(speak.body as string, "base64").toString()), { text: "Günaydın" });

  assert.deepEqual(await h.tts.voices(), { default: "tr_TR-dfki-medium", voices: ["tr_TR-dfki-medium"] });
  const list = await pc.next("http_request");
  assert.deepEqual([list.method, list.path, "body" in list, "contentType" in list], ["GET", "/health", false, false]);

  const monitor = new HealthMonitor(buildHealthTargets(h.services, {}, { fetchFn: h.fetchFn, pcState: h.state }));
  monitors.push(monitor);
  await monitor.checkNow();
  assert.deepEqual(monitor.snapshot()?.map((s) => [s.name, s.status, s.detail]), [["whisper-svc", "ok", "idle"], ["tts-svc", "ok", undefined]]);
  // Nothing of the bodies in the Core's log.
  assert.ok(!h.logs.some((l) => l.includes("salonu") || l.includes("Günaydın") || l.includes(b64(audio))));
});

test("answers of the services keep their meaning: 4xx is bad_request, 503 and the forwarder's errors are unavailable", async () => {
  const h = await start();
  let answer: Record<string, unknown> = {};
  await connectPc(h, { onHttp: () => answer });
  const heard = () => h.stt.transcribe(Buffer.from("a"), "audio/webm");
  answer = json({ error: "bad_audio" }, 400);
  await assert.rejects(heard(), speechError("bad_request"));
  answer = json({ status: "loading" }, 503);
  await assert.rejects(heard(), speechError("stt_unavailable"));
  for (const error of ["unreachable", "timeout", "not_allowed", "too_large", "busy", "a_code_of_a_newer_service"]) {
    answer = { error };
    await assert.rejects(heard(), speechError("stt_unavailable"), error);
    await assert.rejects(h.tts.synthesize("x"), speechError("tts_unavailable"), error);
  }
  answer = { status: 204 };
  await assert.rejects(heard(), speechError("stt_unavailable"));
});

// ---------------------------------------------------------------- PC not reachable (T15.3), old service

test("PC off, in development mode, or an older service without the forwarder: nothing is sent and every use fails at once", async () => {
  const h = await start();
  const monitor = new HealthMonitor(buildHealthTargets(h.services, {}, { fetchFn: h.fetchFn, pcState: h.state }), { downAfter: 1 });
  monitors.push(monitor);
  const allFail = async (detail: string) => {
    assert.equal(h.agent.httpAvailable(), false);
    await fast(assert.rejects(h.stt.transcribe(Buffer.from("a"), "audio/webm"), speechError("stt_unavailable")));
    await fast(assert.rejects(h.tts.synthesize("x"), speechError("tts_unavailable")));
    await fast(assert.rejects(h.tts.voices(), speechError("tts_unavailable")));
    await fast(monitor.checkNow());
    assert.deepEqual(monitor.snapshot()?.map((s) => [s.status, s.detail]), [["down", detail], ["down", detail]]);
  };
  await allFail("pc_off");

  // A service from before T15.2: its hello has no `voice`.
  const old = await connectPc(h, { capabilities: ["power", "desktop"] });
  await allFail("unreachable");
  assert.ok(!old.frames.some((f) => f.type.startsWith("http_")));
  assert.equal(old.ws.readyState, WebSocket.OPEN, "the channel is not disturbed");

  const pc = await connectPc(h);
  assert.equal(h.agent.httpAvailable(), true);
  pc.send({ type: "agent_mode", requestId: "m-1", mode: "dev" });
  await pc.next("agent_mode_ack");
  await allFail("pc_dev");
  assert.ok(!pc.frames.some((f) => f.type.startsWith("http_")));

  const none = new WhisperClient("agent://whisper-svc", 60_000, undefined, agentAwareFetch(() => undefined));
  await fast(assert.rejects(none.transcribe(Buffer.from("a"), "audio/webm"), speechError("stt_unavailable")));
});

test("the health round started by the hello itself is sent after agent_welcome and answered", async () => {
  const h = await start();
  const monitor = new HealthMonitor(buildHealthTargets(h.services, {}, { fetchFn: h.fetchFn, pcState: h.state }), { downAfter: 1 });
  monitors.push(monitor);
  await monitor.checkNow();
  followPcState(monitor, h.state);
  const pc = await connectPc(h, { onHttp: () => json({ status: "ok" }) });
  await until(() => monitor.snapshot()?.every((s) => s.status === "ok") === true, "both services ok");
  assert.deepEqual(pc.frames.slice(0, 3).map((f) => f.type), ["agent_welcome", "http_request", "http_request"]);
});

// ---------------------------------------------------------------- cancel, drop, bad frames

test("cancel: an aborted request sends http_cancel; its late answer is ignored", async () => {
  const h = await start();
  const pc = await connectPc(h);
  const abort = new AbortController();
  const heard = h.stt.transcribe(Buffer.from("a"), "audio/webm", abort.signal);
  const { requestId } = await pc.next("http_request");
  abort.abort();
  await fast(assert.rejects(heard, speechError("stt_unavailable")));
  assert.deepEqual(await pc.next("http_cancel"), { type: "http_cancel", requestId });
  pc.send({ type: "http_response", requestId, ...json({ text: "geç" }) });
  await assert.rejects(h.stt.transcribe(Buffer.from("a"), "audio/webm", abort.signal), speechError("stt_unavailable"));
  await sleep(50);
  assert.ok(!pc.frames.some((f) => f.type === "http_request" || f.type === "error"), "an aborted signal sends nothing");
  assert.equal(pc.ws.readyState, WebSocket.OPEN);
});

test("timeout: without an answer the Core gives up 5 s after timeoutMs and cancels", async () => {
  const h = await start();
  const pc = await connectPc(h);
  const started = Date.now();
  assert.deepEqual(await h.agent.http({ service: "tts-svc", method: "GET", path: "/health", timeoutMs: 100 }), { ok: false, error: "timeout" });
  assert.ok(Date.now() - started >= 5_000);
  await pc.next("http_cancel");
});

test("drop: a lost connection or agent_bye ends every open request at once", async () => {
  for (const end of ["terminate", "bye"] as const) {
    const h = await start();
    const pc = await connectPc(h);
    const heard = h.stt.transcribe(Buffer.from("a"), "audio/webm");
    const spoken = h.tts.synthesize("x");
    await pc.next("http_request");
    await pc.next("http_request");
    const failed = Promise.all([assert.rejects(heard, speechError("stt_unavailable")), assert.rejects(spoken, speechError("tts_unavailable"))]);
    if (end === "terminate") pc.ws.terminate();
    else pc.send({ type: "agent_bye", reason: "sleep" });
    await fast(failed);
  }
});

test("bad http_response: error bad_request like other bad frames, its request fails at once, the channel stays", async () => {
  const h = await start();
  const pc = await connectPc(h);
  for (const bad of [{ status: 99 }, { status: "200" }, { status: 200, body: "%%" }, { status: 200, body: "AAA" }, { status: 200, contentType: "a\r\nb: c" }, { error: 5 }, {}]) {
    const heard = assert.rejects(h.stt.transcribe(Buffer.from("a"), "audio/webm"), speechError("stt_unavailable"));
    const { requestId } = await pc.next("http_request");
    pc.send({ type: "http_response", requestId, ...bad });
    await fast(heard);
    const error = await pc.next("error");
    assert.deepEqual([error.requestId, error.code], [requestId, "bad_request"], JSON.stringify(bad));
  }
  pc.send({ type: "http_response", status: 200 });
  assert.equal((await pc.next("error")).message, "http_response: invalid requestId");
  assert.equal(pc.ws.readyState, WebSocket.OPEN);
  const big = parseAgentFrame(JSON.stringify({ type: "http_response", requestId: "h-1", status: 200, body: "A".repeat(4 * Math.ceil((25 * 1024 * 1024 + 1) / 3)) }));
  assert.deepEqual(big, { ok: false, message: "http_response: body is too large", requestId: "h-1" });
  assert.deepEqual(await h.agent.http({ service: "whisper-svc", method: "POST", path: "/transcribe", body: new Uint8Array(25 * 1024 * 1024 + 1), timeoutMs: 1000 }), {
    ok: false,
    error: "too_large",
  });
});

// ---------------------------------------------------------------- large frames

test("a large upload neither drops the channel nor lets more than one body go ahead of a command", async () => {
  const h = await start({ pingIntervalMs: 50, pongTimeoutMs: 400 });
  const pc = await connectPc(h, { onHttp: () => json({ text: "uzun" }) });
  pc.tcp.pause(); // a slow link: nothing is read, so no pong is sent either
  const audio = Buffer.alloc(20 * 1024 * 1024, 7);
  const first = h.stt.transcribe(audio, "audio/wav");
  const second = h.stt.transcribe(audio, "audio/wav");
  const command = h.agent.request({ op: "run", action: "pc_lock" });
  await sleep(1_200); // three pong timeouts
  assert.equal(h.state.state, "full");
  pc.tcp.resume();
  const lock = await pc.next("pc_request");
  assert.equal(pc.frames.filter((f) => f.type === "http_request").length, 1, "the second body waits for the first, the command does not");
  pc.send({ type: "pc_response", requestId: lock.requestId, ok: true, code: "done" });
  assert.equal((await command).code, "done");
  assert.equal((await first).text, "uzun");
  assert.equal((await second).text, "uzun");
  assert.equal(h.state.state, "full");
});

test("development mode ends the requests that still wait behind a body, unsent", async () => {
  const h = await start();
  const pc = await connectPc(h);
  pc.tcp.pause(); // the bodies stay on their way out, the last request waits
  // Several: Windows takes the first ones whole into its send buffer.
  const bodies = [1, 2, 3, 4].map(() => assert.rejects(h.stt.transcribe(Buffer.alloc(8 * 1024 * 1024, 7), "audio/wav"), speechError("stt_unavailable")));
  const waiting = assert.rejects(h.tts.synthesize("bekleyen"), speechError("tts_unavailable"));
  await sleep(50);
  pc.send({ type: "agent_mode", requestId: "m-1", mode: "dev" });
  await fast(waiting);
  assert.equal(h.state.state, "dev");
  pc.tcp.resume();
  await pc.next("agent_mode_ack");
  await sleep(50);
  assert.ok(!pc.frames.some((f) => f.service === "tts-svc"), "the waiting request is never sent");
  pc.ws.terminate();
  await Promise.all(bodies);
});

test("a PC that dies while a body is on its way out is dropped after the time the body gets", async () => {
  const h = await start({ pingIntervalMs: 50, pongTimeoutMs: 400 });
  const pc = await connectPc(h);
  pc.tcp.pause(); // never read again
  const started = Date.now();
  await assert.rejects(h.stt.transcribe(Buffer.alloc(2 * 1024 * 1024, 7), "audio/wav"), speechError("stt_unavailable"));
  assert.equal(h.state.state, "off");
  assert.ok(h.logs.some((l) => l.includes("no pong")));
  const took = Date.now() - started; // 2 MiB as base64 at 1 MiB/s = 2.7 s, plus the pong timeouts
  assert.ok(took > 1_500 && took < 6_000, `dropped after ${took} ms`);
});

test("T80.1: a cached voice list does not make the Core able to speak once the PC is gone", async () => {
  const h = await start();
  const pc = await connectPc(h, { onHttp: () => json({ status: "ok", voice: "tr_TR-dfki-medium" }) });
  const ready = (viaAgent: boolean) => coreSpeechReady(viaAgent, h.agent, () => h.tts.voices());
  assert.equal(await ready(true), true);
  pc.ws.terminate();
  await until(() => h.state.state === "off", "off");
  await h.tts.voices(); // still answered from the cache
  assert.equal(await ready(true), false);
  assert.equal(await ready(false), true, "with an http(s) URL only the voice list counts");
  assert.equal(await coreSpeechReady(true, undefined, () => h.tts.voices()), false);
  assert.equal(await coreSpeechReady(false, undefined, () => Promise.reject(new Error("down"))), false);
});

test("a large answer that keeps arriving keeps the channel; a peer that stops is still dropped", async () => {
  const h = await start({ pingIntervalMs: 50, pongTimeoutMs: 400 });
  const pc = await connectPc(h);
  const spoken = h.tts.synthesize("uzun metin");
  const { requestId } = await pc.next("http_request");
  // One frame in parts over three pong timeouts; pongs cannot be sent in between.
  pc.ws.removeAllListeners("message");
  const wav = Buffer.alloc(3 * 1024 * 1024, 9);
  const text = JSON.stringify({ type: "http_response", requestId, status: 200, contentType: "audio/wav", body: b64(wav) });
  const part = Math.ceil(text.length / 12);
  for (let i = 0; i < 12; i++) {
    pc.ws.send(text.slice(i * part, (i + 1) * part), { fin: i === 11 });
    await sleep(100);
  }
  assert.ok((await spoken).data.equals(wav));
  // From here on nothing answers: the usual drop.
  await until(() => h.state.state === "off", "the drop", 3_000);
  assert.ok(h.logs.some((l) => l.includes("no pong")));
});
