/**
 * The agent channel `/agent` (docs/13 §1, T13.1) and the PC state (§2.1):
 * configuration, source / Origin / token / protocol checks (negative tests
 * first), the handshake, state reports, ping-based drop, `agent_bye`, the
 * development switch, replacement, and `/agent` never on the TLS listener.
 * All on 127.0.0.1; the "wrong source" case configures another address.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect as netConnect, type Socket } from "node:net";
import { after, test } from "node:test";
import { WebSocket } from "ws";
import {
  AgentChannel,
  agentSourceAllowed,
  agentTokenMatches,
  loadAgentConfig,
  parseAgentFrame,
  type AgentChannelOptions,
} from "../src/agent-channel.js";
import { loadDeviceTokens } from "../src/auth.js";
import { MirrorProvider } from "../src/mirror.js";
import { PcStateTracker, type PcSnapshot } from "../src/pc-state.js";
import { createCoreServer, type CoreServer } from "../src/server.js";
import type { Session } from "../src/session.js";
import { makeTestCert } from "./test-cert.js";

const AGENT_TOKEN = "agent-token-0123456789abcdef0123456789";
const DEVICE_TOKEN = "device-token-0123456789abcdef";
const FULL = { session: "active", tray: true, pc: { locked: false, fullscreen: false, gameMode: false } } as const;

// ---------------------------------------------------------------- configuration

test("config: nothing set = off without a warning", () => {
  assert.deepEqual(loadAgentConfig({}), { warnings: [] });
});

test("config: partial, short token or bad source = off with a warning that never holds the token", () => {
  const cases: NodeJS.ProcessEnv[] = [
    { CORE_AGENT_TOKEN: AGENT_TOKEN },
    { CORE_AGENT_SOURCE: "192.0.2.10" },
    { CORE_AGENT_TOKEN: "short-token-0123456789", CORE_AGENT_SOURCE: "192.0.2.10" },
    { CORE_AGENT_TOKEN: "x".repeat(4097), CORE_AGENT_SOURCE: "192.0.2.10" },
    { CORE_AGENT_TOKEN: AGENT_TOKEN, CORE_AGENT_SOURCE: "0.0.0.0" },
    { CORE_AGENT_TOKEN: AGENT_TOKEN, CORE_AGENT_SOURCE: "::1" },
    { CORE_AGENT_TOKEN: AGENT_TOKEN, CORE_AGENT_SOURCE: "::ffff:192.0.2.10" },
    { CORE_AGENT_TOKEN: AGENT_TOKEN, CORE_AGENT_SOURCE: "pc.lan" },
    { CORE_AGENT_TOKEN: AGENT_TOKEN, CORE_AGENT_SOURCE: "192.0.2.10,192.0.2.11" },
  ];
  for (const env of cases) {
    const r = loadAgentConfig(env);
    assert.equal(r.config, undefined, JSON.stringify(env));
    assert.equal(r.warnings.length, 1);
    assert.match(r.warnings[0] as string, /\/agent stays off/);
    assert.ok(!(r.warnings[0] as string).includes(AGENT_TOKEN));
  }
});

test("config: valid token and source; only a digest of the token is kept", () => {
  const r = loadAgentConfig({ CORE_AGENT_TOKEN: ` ${AGENT_TOKEN}\n`, CORE_AGENT_SOURCE: "192.0.2.10" });
  assert.ok(r.config);
  assert.equal(r.config.source, "192.0.2.10");
  assert.equal(r.config.tokenDigest.length, 32);
  assert.ok(!JSON.stringify(r).includes(AGENT_TOKEN));
  assert.equal(agentTokenMatches(r.config, AGENT_TOKEN), true);
  for (const bad of [undefined, null, 42, "", AGENT_TOKEN.slice(0, -1), `${AGENT_TOKEN}x`, AGENT_TOKEN.toUpperCase(), "a".repeat(5000)]) {
    assert.equal(agentTokenMatches(r.config, bad), false, String(bad));
  }
});

test("source rule: the address itself or its IPv4-mapped form; nothing else", () => {
  assert.equal(agentSourceAllowed("192.0.2.10", "192.0.2.10"), true);
  assert.equal(agentSourceAllowed("::ffff:192.0.2.10", "192.0.2.10"), true);
  for (const a of [undefined, "", "192.0.2.11", "192.0.2.100", "127.0.0.1", "::1", "::ffff:192.0.2.11", "192.0.2.10 "]) {
    assert.equal(agentSourceAllowed(a, "192.0.2.10"), false, String(a));
  }
});

test("frames: unknown types are ignored; invalid reports and modes are errors", () => {
  assert.deepEqual(parseAgentFrame('{"type":"teleport"}'), { ok: true, frame: { type: "ignored" } });
  assert.equal(parseAgentFrame("not json").ok, false);
  assert.equal(parseAgentFrame('{"type":"agent_state","session":"maybe","tray":true}').ok, false);
  assert.equal(parseAgentFrame('{"type":"pong","n":"1"}').ok, false);
  assert.deepEqual(parseAgentFrame('{"type":"agent_mode","requestId":"m-1","mode":5}'), {
    ok: false,
    message: "agent_mode: mode must be a string",
    requestId: "m-1",
  });
  const s = parseAgentFrame('{"type":"agent_state","session":"active","tray":false,"pc":{"locked":true,"fullscreen":false,"gameMode":false}}');
  assert.deepEqual(s, { ok: true, frame: { type: "agent_state", report: { session: "active", tray: false, pc: null } } });
  const h = parseAgentFrame('{"type":"agent_hello","token":"t","agentProtocol":1,"capabilities":["voice","teleport","power"]}');
  assert.ok(h.ok && h.frame.type === "agent_hello");
  assert.deepEqual(h.ok && h.frame.type === "agent_hello" ? h.frame.capabilities : null, ["power", "voice"]);
});

// ---------------------------------------------------------------- PC state

test("PC state: off -> full -> no_session -> off; since moves only with the state", () => {
  let t = 1000;
  const s = new PcStateTracker(() => t);
  const seen: PcSnapshot[] = [];
  s.subscribe((x) => seen.push(x));
  assert.deepEqual(s.snapshot(), { state: "off", since: 1000, pc: null });
  t = 2000;
  s.report(FULL);
  assert.deepEqual(s.snapshot(), { state: "full", since: 2000, pc: FULL.pc });
  t = 3000;
  s.report({ ...FULL, pc: { locked: true, fullscreen: false, gameMode: false } });
  assert.equal(s.snapshot().since, 2000, "pc flags are not a state change");
  s.report({ ...FULL, pc: { locked: true, fullscreen: false, gameMode: false } });
  assert.equal(seen.length, 2, "an identical report is not announced");
  t = 4000;
  s.report({ session: "active", tray: false, pc: null });
  assert.deepEqual(s.snapshot(), { state: "no_session", since: 4000, pc: null });
  s.report({ session: "none", tray: true, pc: FULL.pc });
  assert.deepEqual(s.snapshot().pc, null, "no desktop flags outside full");
  t = 5000;
  s.disconnected();
  assert.deepEqual(s.snapshot(), { state: "off", since: 5000, pc: null });
  assert.deepEqual(seen.map((x) => x.state), ["full", "full", "no_session", "off"]);
});

test("PC state: dev survives a drop and ends with the next report", () => {
  const s = new PcStateTracker();
  s.report(FULL);
  s.enterDev();
  s.disconnected();
  assert.equal(s.state, "dev");
  s.report(FULL);
  assert.equal(s.state, "full");
});

test("PC state: a failing listener does not stop the others", () => {
  const s = new PcStateTracker();
  let called = false;
  s.subscribe(() => {
    throw new Error("boom");
  });
  s.subscribe(() => (called = true));
  s.report(FULL);
  assert.equal(called, true);
});

// ---------------------------------------------------------------- endpoint

interface Harness {
  server: CoreServer;
  port: number;
  state: PcStateTracker;
  logs: string[];
  agent: AgentChannel | undefined;
}

const servers: CoreServer[] = [];
const tmpDirs: string[] = [];
after(async () => {
  await Promise.all(servers.map((s) => s.close()));
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
});

async function start(over: Partial<AgentChannelOptions> & { source?: string; withAgent?: boolean } = {}): Promise<Harness> {
  const logs: string[] = [];
  const logger = { info: (m: string) => void logs.push(m), warn: (m: string) => void logs.push(m) };
  const state = new PcStateTracker();
  const cfg = loadAgentConfig({ CORE_AGENT_TOKEN: AGENT_TOKEN, CORE_AGENT_SOURCE: over.source ?? "127.0.0.1" });
  assert.ok(cfg.config);
  const agent =
    over.withAgent === false
      ? undefined
      : new AgentChannel({
          config: cfg.config,
          state,
          logger,
          version: "0.2.61",
          role: "prod",
          helloTimeoutMs: 300,
          pingIntervalMs: 40,
          pongTimeoutMs: 200,
          ...over,
        });
  const server = createCoreServer({
    tokens: loadDeviceTokens({ DEVICE_TOKEN_PHONE: DEVICE_TOKEN }),
    logger,
    version: "0.2.61",
    agent,
    createSession: (info) => ({ info, handle: async () => {}, drop: async () => {}, close: async () => {} }) as unknown as Session,
  });
  servers.push(server);
  const { port } = await server.listen(0, "127.0.0.1");
  return { server, port, state, logs, agent };
}

/** Opens a WebSocket; rejects with the HTTP status of a refused upgrade. */
function open(url: string, headers: Record<string, string> = {}): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers, rejectUnauthorized: false });
    ws.on("open", () => resolve(ws));
    ws.on("unexpected-response", (_req, res) => {
      reject(Object.assign(new Error(`status ${res.statusCode}`), { status: res.statusCode }));
      ws.terminate();
    });
    ws.on("error", reject);
  });
}

const refusedStatus = (p: Promise<unknown>) =>
  p.then(
    () => assert.fail("upgrade was accepted"),
    (err: { status?: number }) => err.status,
  );

type Frame = Record<string, unknown> & { type: string };

/** Collects every frame and the close code of one socket. */
function track(ws: WebSocket) {
  const frames: Frame[] = [];
  const closed = new Promise<{ code: number; reason: string }>((resolve) =>
    ws.on("close", (code, reason) => resolve({ code, reason: reason.toString() })),
  );
  ws.on("message", (d: Buffer) => frames.push(JSON.parse(d.toString()) as Frame));
  const next = (type: string, timeoutMs = 30_000): Promise<Frame> =>
    new Promise((resolve, reject) => {
      const deadline = Date.now() + timeoutMs;
      const poll = () => {
        const i = frames.findIndex((f) => f.type === type);
        if (i >= 0) resolve(frames.splice(i, 1)[0] as Frame);
        else if (Date.now() > deadline) reject(new Error(`timeout waiting for ${type}`));
        else setTimeout(poll, 5);
      };
      poll();
    });
  return { frames, closed, next };
}

const hello = (over: Record<string, unknown> = {}) =>
  JSON.stringify({ type: "agent_hello", agentProtocol: 1, token: AGENT_TOKEN, version: "0.2.57", capabilities: ["power"], state: FULL, ...over });

/** Connects and completes the handshake, answering every ping unless `answerPings` is false. */
async function connectAgent(h: Harness, over: Record<string, unknown> = {}, answerPings = true) {
  const ws = await open(`ws://127.0.0.1:${h.port}/agent`);
  const t = track(ws);
  if (answerPings) {
    ws.on("message", (d: Buffer) => {
      const f = JSON.parse(d.toString()) as Frame;
      if (f.type === "ping" && ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: "pong", n: f.n }));
    });
  }
  ws.send(hello(over));
  const welcome = await t.next("agent_welcome");
  return { ws, ...t, welcome };
}

async function until(cond: () => boolean, timeoutMs = 30_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > end) throw new Error("condition not reached");
    await new Promise((r) => setTimeout(r, 5));
  }
}

test("refused: /agent without a configured agent answers 404 like an unknown path", async () => {
  const h = await start({ withAgent: false });
  assert.equal(await refusedStatus(open(`ws://127.0.0.1:${h.port}/agent`)), 404);
});

test("refused: a connection from another source address gets 403 before the upgrade", async () => {
  const h = await start({ source: "192.0.2.10" });
  assert.equal(await refusedStatus(open(`ws://127.0.0.1:${h.port}/agent`)), 403);
  assert.ok(h.logs.some((l) => l.includes("refused /agent: source address")));
  assert.equal(h.state.state, "off");
});

test("refused: any Origin header gets 403 (no browser page may open /agent)", async () => {
  const h = await start();
  for (const origin of [`http://127.0.0.1:${h.port}`, "null", "https://example.invalid"]) {
    assert.equal(await refusedStatus(open(`ws://127.0.0.1:${h.port}/agent`, { Origin: origin })), 403, origin);
  }
});

test("refused: no hello in time, a non-hello or binary first frame -> 4401", async () => {
  const h = await start();
  const silent = track(await open(`ws://127.0.0.1:${h.port}/agent`));
  assert.equal((await silent.closed).code, 4401);
  assert.equal(silent.frames[0]?.code, "unauthorized");

  for (const first of ['{"type":"agent_state","session":"active","tray":true}', '{"type":"hello","protocol":1,"token":"x"}', "{"]) {
    const ws = await open(`ws://127.0.0.1:${h.port}/agent`);
    const t = track(ws);
    ws.send(first);
    assert.equal((await t.closed).code, 4401, first);
  }
  const bin = await open(`ws://127.0.0.1:${h.port}/agent`);
  const tb = track(bin);
  bin.send(Buffer.from(hello()));
  assert.equal((await tb.closed).code, 4401);
  assert.equal(h.state.state, "off");
});

test("refused: missing or wrong agent token -> error unauthorized, 4401; the token is never logged", async () => {
  const h = await start();
  const wrong = `${AGENT_TOKEN.slice(0, -1)}X`;
  for (const token of [undefined, "", wrong, DEVICE_TOKEN, 12345]) {
    const ws = await open(`ws://127.0.0.1:${h.port}/agent`);
    const t = track(ws);
    ws.send(hello({ token }));
    const closed = await t.closed;
    assert.equal(closed.code, 4401, String(token));
    assert.deepEqual(t.frames, [{ type: "error", code: "unauthorized", message: "invalid token" }]);
  }
  // Wrong token and wrong protocol: the token is checked first.
  const ws = await open(`ws://127.0.0.1:${h.port}/agent`);
  const t = track(ws);
  ws.send(hello({ token: wrong, agentProtocol: 2 }));
  assert.equal((await t.closed).code, 4401);
  assert.equal(h.state.state, "off");
  const all = h.logs.join("\n");
  assert.ok(!all.includes(AGENT_TOKEN) && !all.includes(wrong));
});

test("refused: a device token on /agent and the agent token on /ws do not cross", async () => {
  const h = await start();
  const ws = await open(`ws://127.0.0.1:${h.port}/ws`);
  const t = track(ws);
  ws.send(JSON.stringify({ type: "hello", protocol: 1, token: AGENT_TOKEN }));
  assert.equal((await t.closed).code, 4401);
});

test("refused: right token, another agentProtocol -> error bad_request, 4400", async () => {
  const h = await start();
  for (const agentProtocol of [2, 0, "1", undefined, 1.5]) {
    const ws = await open(`ws://127.0.0.1:${h.port}/agent`);
    const t = track(ws);
    ws.send(hello({ agentProtocol }));
    const closed = await t.closed;
    assert.equal(closed.code, 4400, String(agentProtocol));
    assert.equal(t.frames[0]?.code, "bad_request");
  }
  assert.equal(h.state.state, "off");
});

test("/agent is never served on the TLS listener, even with the agent configured and the source allowed", async () => {
  const h = await start();
  const uiDir = mkdtempSync(join(tmpdir(), "shadow-agent-ui-"));
  tmpDirs.push(uiDir);
  writeFileSync(join(uiDir, "index.html"), "<!doctype html>");
  const cert = makeTestCert();
  const { port } = await h.server.listenTls({ host: "127.0.0.1", port: 0, cert: Buffer.from(cert.certPem), key: Buffer.from(cert.keyPem), uiDir });
  assert.equal(await refusedStatus(open(`wss://127.0.0.1:${port}/agent`)), 404);
  assert.equal(h.state.state, "off");
});

test("handshake: agent_welcome with role and version; the hello's report sets the state", async () => {
  const h = await start();
  const a = await connectAgent(h);
  assert.deepEqual(a.welcome, { type: "agent_welcome", agentProtocol: 1, version: "0.2.61", role: "prod" });
  assert.equal(h.state.state, "full");
  assert.ok(h.logs.some((l) => l.includes("agent connected")));
  a.ws.close();
  await until(() => h.state.state === "off");
});

test("handshake: another X.Y is accepted with warnings version_base; a hello without a report is no_session", async () => {
  const h = await start({ role: "dev" });
  const a = await connectAgent(h, { version: "0.3.1", state: undefined });
  assert.deepEqual(a.welcome, { type: "agent_welcome", agentProtocol: 1, version: "0.2.61", role: "dev", warnings: ["version_base"] });
  assert.equal(h.state.state, "no_session");
  a.ws.close();
  await until(() => h.state.state === "off");
});

test("state reports: agent_state changes the state; an invalid one is an error and changes nothing", async () => {
  const h = await start();
  const a = await connectAgent(h);
  a.ws.send(JSON.stringify({ type: "agent_state", session: "none", tray: false, pc: null }));
  await until(() => h.state.state === "no_session");
  a.ws.send(JSON.stringify({ type: "agent_state", session: "bogus", tray: true }));
  const err = await a.next("error");
  assert.equal(err.code, "bad_request");
  assert.equal(h.state.state, "no_session");
  a.ws.send(JSON.stringify({ ...FULL, type: "agent_state", pc: { locked: true, fullscreen: false, gameMode: false } }));
  await until(() => h.state.state === "full");
  assert.deepEqual(h.state.snapshot().pc, { locked: true, fullscreen: false, gameMode: false });
  // Unknown frame types are ignored, binary frames after the hello are an error, the socket stays.
  a.ws.send(JSON.stringify({ type: "mirror_list_request" }));
  a.ws.send(Buffer.from("x"));
  assert.equal((await a.next("error")).code, "bad_request");
  assert.equal(a.ws.readyState, a.ws.OPEN);
  a.ws.close();
  await until(() => h.state.state === "off");
});

test("liveness: pings answered keep the channel; no pong for the timeout drops it and the state turns off", async () => {
  const h = await start();
  const live = await connectAgent(h);
  await new Promise((r) => setTimeout(r, 450));
  assert.equal(live.ws.readyState, live.ws.OPEN);
  assert.equal(h.state.state, "full");
  live.ws.close();
  await until(() => h.state.state === "off");

  const mute = await connectAgent(h, {}, false);
  const ping = await mute.next("ping");
  assert.equal(ping.n, 1);
  // A pong for a ping never sent does not count.
  mute.ws.send(JSON.stringify({ type: "pong", n: 999 }));
  await mute.closed;
  assert.equal(h.state.state, "off");
  assert.ok(h.logs.some((l) => l.includes("no pong")));
});

test("drop: a closed socket turns the state off at once", async () => {
  const h = await start({ pongTimeoutMs: 60_000 });
  const a = await connectAgent(h);
  a.ws.terminate();
  await until(() => h.state.state === "off");
});

test("agent_bye: the state turns off at once and the Core closes the channel", async () => {
  const h = await start({ pongTimeoutMs: 60_000 });
  const a = await connectAgent(h);
  a.ws.send(JSON.stringify({ type: "agent_bye", reason: "sleep" }));
  await until(() => h.state.state === "off");
  assert.equal((await a.closed).code, 1000);
  assert.ok(h.logs.some((l) => l.includes("bye: sleep")));
});

test("development switch: agent_mode dev is acked, dev survives the close and ends with the next hello", async () => {
  const h = await start();
  const a = await connectAgent(h);
  a.ws.send(JSON.stringify({ type: "agent_mode", requestId: "m-0", mode: "prod" }));
  assert.deepEqual(await a.next("error"), { type: "error", requestId: "m-0", code: "bad_request", message: "unknown mode" });
  assert.equal(h.state.state, "full");
  a.ws.send(JSON.stringify({ type: "agent_mode", requestId: "m-1", mode: "dev" }));
  assert.deepEqual(await a.next("agent_mode_ack"), { type: "agent_mode_ack", requestId: "m-1" });
  assert.equal(h.state.state, "dev");
  // A report racing the switch does not end dev.
  a.ws.send(JSON.stringify({ type: "agent_state", ...FULL }));
  a.ws.close(4000, "dev_mode");
  await a.closed;
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(h.state.state, "dev");
  const b = await connectAgent(h);
  assert.equal(h.state.state, "full");
  b.ws.close();
  await until(() => h.state.state === "off");
});

test("one agent at a time: a new one replaces the old (4409) and the old close does not turn the state off", async () => {
  const h = await start({ pongTimeoutMs: 60_000 });
  const first = await connectAgent(h);
  const second = await connectAgent(h, { state: { session: "none", tray: false } });
  const closed = await first.closed;
  assert.deepEqual(closed, { code: 4409, reason: "replaced" });
  assert.equal(h.state.state, "no_session");
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(h.state.state, "no_session");
  second.ws.close();
  await until(() => h.state.state === "off");
});

test("shutdown: the agent is closed with 1001", async () => {
  const h = await start({ pongTimeoutMs: 60_000 });
  servers.splice(servers.indexOf(h.server), 1);
  const a = await connectAgent(h);
  const closing = h.server.close();
  assert.equal((await a.closed).code, 1001);
  await closing;
});

test("pending cap: more than two sockets waiting for agent_hello get 503; a settled one frees its slot", async () => {
  const h = await start({ helloTimeoutMs: 5_000, pongTimeoutMs: 60_000 });
  const w1 = await open(`ws://127.0.0.1:${h.port}/agent`);
  const w2 = await open(`ws://127.0.0.1:${h.port}/agent`);
  assert.equal(await refusedStatus(open(`ws://127.0.0.1:${h.port}/agent`)), 503);
  assert.ok(h.logs.some((l) => l.includes("too many connections waiting")));
  const t1 = track(w1);
  w1.send(hello({ token: "wrong" }));
  assert.equal((await t1.closed).code, 4401);
  const a = await connectAgent(h);
  assert.equal(h.state.state, "full");
  w2.terminate();
  a.ws.close();
  await until(() => h.state.state === "off");
});

test("socket error: an invalid frame from the agent drops the channel at once", async () => {
  const h = await start({ pongTimeoutMs: 60_000 });
  const a = await connectAgent(h);
  // A text frame that is not UTF-8: ws on the Core side raises an error.
  a.ws.send(Buffer.from([0xff, 0xfe, 0xfd]), { binary: false });
  await until(() => h.state.state === "off");
  assert.ok(h.logs.some((l) => l.includes("agent socket error")));
  await a.closed;
});

/**
 * A raw client that upgrades `/agent`, sends one text frame and then ignores everything,
 * including the Core's close frame (no close handshake, no FIN): only the Core's terminate ends it.
 */
function rawAgent(port: number, text: string): Promise<{ sock: Socket; ended: Promise<void> }> {
  return new Promise((resolve, reject) => {
    const sock = netConnect(port, "127.0.0.1");
    sock.on("error", () => {});
    const ended = new Promise<void>((r) => sock.on("close", () => r()));
    sock.once("connect", () =>
      sock.write(
        `GET /agent HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${Buffer.alloc(16, 7).toString("base64")}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
      ),
    );
    let head = "";
    const onData = (d: Buffer) => {
      head += d.toString("latin1");
      if (!head.includes("\r\n\r\n")) return;
      sock.off("data", onData);
      if (!head.startsWith("HTTP/1.1 101")) return reject(new Error(head.split("\r\n")[0]));
      const payload = Buffer.from(text, "utf8");
      assert.ok(payload.length < 126);
      const mask = Buffer.from([1, 2, 3, 4]);
      const masked = Buffer.from(payload.map((b, i) => b ^ (mask[i % 4] as number)));
      sock.write(Buffer.concat([Buffer.from([0x81, 0x80 | payload.length]), mask, masked]));
      resolve({ sock, ended });
    };
    sock.on("data", onData);
  });
}

test("pending cap: a rejected socket that ignores the close keeps its slot until it is cut off", async () => {
  const h = await start({ helloTimeoutMs: 5_000, pongTimeoutMs: 60_000 });
  const raw = await rawAgent(h.port, JSON.stringify({ type: "agent_hello", agentProtocol: 1, token: "wrong" }));
  await until(() => h.logs.some((l) => l.includes("invalid agent token")));
  const w2 = await open(`ws://127.0.0.1:${h.port}/agent`);
  // The rejected peer has not closed: it still counts, so a third socket is refused.
  assert.equal(await refusedStatus(open(`ws://127.0.0.1:${h.port}/agent`)), 503);
  // The Core cuts it off after the close grace; then its slot is free again.
  await raw.ended;
  const a = await connectAgent(h);
  assert.equal(h.state.state, "full");
  w2.terminate();
  a.ws.close();
  await until(() => h.state.state === "off");
});

// ---------------------------------------------------------------- commands (T14.3 / T14.4, docs/13 §1.5, §1.7)

test("frames: pc_response is parsed with a known code only; interrupted and timeout never come from the PC", () => {
  assert.deepEqual(parseAgentFrame('{"type":"pc_response","requestId":"r-1","ok":true,"code":"done","data":{"n":1}}'), {
    ok: true,
    frame: { type: "pc_response", response: { requestId: "r-1", ok: true, code: "done", data: { n: 1 } } },
  });
  assert.deepEqual(parseAgentFrame('{"type":"pc_response","requestId":"r-1","ok":false,"code":"no_session","data":null}'), {
    ok: true,
    frame: { type: "pc_response", response: { requestId: "r-1", ok: false, code: "no_session" } },
  });
  for (const code of ["interrupted", "timeout", "teleported", 5]) {
    const r = parseAgentFrame(JSON.stringify({ type: "pc_response", requestId: "r-2", ok: false, code }));
    assert.deepEqual(r, { ok: false, message: "pc_response: unknown code", requestId: "r-2" }, String(code));
  }
  assert.equal(parseAgentFrame('{"type":"pc_response","requestId":"","ok":true,"code":"done"}').ok, false);
  assert.equal(parseAgentFrame(`{"type":"pc_response","requestId":"${"r".repeat(129)}","ok":true,"code":"done"}`).ok, false);
  assert.equal(parseAgentFrame('{"type":"pc_response","requestId":"r-3","ok":"yes","code":"done"}').ok, false);
});

test("request: no agent -> interrupted at once, nothing sent", async () => {
  const h = await start();
  const r = await h.agent!.request({ op: "run", action: "pc_lock" });
  assert.equal(r.ok, false);
  assert.equal(r.code, "interrupted");
});

test("request: pc_request goes out with a fresh requestId; the matching pc_response resolves it", async () => {
  const h = await start({ pongTimeoutMs: 60_000 });
  const a = await connectAgent(h);
  const pending = h.agent!.request({ op: "run", action: "pc_volume", target: "", params: { op: "set", percent: 30 } });
  const sent = await a.next("pc_request");
  assert.match(sent.requestId as string, /^r-[A-Za-z0-9_-]{1,126}$/);
  assert.deepEqual({ ...sent, requestId: "x" }, { type: "pc_request", requestId: "x", op: "run", action: "pc_volume", target: "", params: { op: "set", percent: 30 } });
  // An answer to another id matches nothing and is dropped.
  a.ws.send(JSON.stringify({ type: "pc_response", requestId: "r-other", ok: true, code: "done" }));
  a.ws.send(JSON.stringify({ type: "pc_response", requestId: sent.requestId, ok: true, code: "done", data: { level: 30 } }));
  assert.deepEqual(await pending, { requestId: sent.requestId, ok: true, code: "done", data: { level: 30 } });
  assert.ok(h.logs.some((l) => l.includes("pc_response for no open request")));
  // A second, ops-only request: no action / target / params fields on the wire.
  const apps = h.agent!.request({ op: "apps" });
  const sentApps = await a.next("pc_request");
  assert.deepEqual(Object.keys(sentApps).sort(), ["op", "requestId", "type"]);
  assert.notEqual(sentApps.requestId, sent.requestId);
  a.ws.send(JSON.stringify({ type: "pc_response", requestId: sentApps.requestId, ok: false, code: "no_session" }));
  assert.equal((await apps).code, "no_session");
  a.ws.close();
  await until(() => h.state.state === "off");
});

test("request: no answer in time -> timeout; a late answer is dropped", async () => {
  const h = await start({ pongTimeoutMs: 60_000 });
  const a = await connectAgent(h);
  const pending = h.agent!.request({ op: "run", action: "pc_sleep" }, { timeoutMs: 80 });
  const sent = await a.next("pc_request");
  const r = await pending;
  assert.deepEqual(r, { requestId: sent.requestId, ok: false, code: "timeout" });
  a.ws.send(JSON.stringify({ type: "pc_response", requestId: sent.requestId, ok: true, code: "done" }));
  await until(() => h.logs.some((l) => l.includes("pc_response for no open request")));
  assert.equal(h.state.state, "full", "a late answer does not disturb the channel");
  a.ws.close();
  await until(() => h.state.state === "off");
});

test("request: an invalid pc_response is a bad_request error and leaves the request open until its timeout", async () => {
  const h = await start({ pongTimeoutMs: 60_000 });
  const a = await connectAgent(h);
  const pending = h.agent!.request({ op: "run", action: "pc_lock" }, { timeoutMs: 150 });
  const sent = await a.next("pc_request");
  a.ws.send(JSON.stringify({ type: "pc_response", requestId: sent.requestId, ok: false, code: "interrupted" }));
  assert.deepEqual(await a.next("error"), { type: "error", requestId: sent.requestId, code: "bad_request", message: "pc_response: unknown code" });
  assert.equal((await pending).code, "timeout");
  a.ws.close();
  await until(() => h.state.state === "off");
});

test("request: a drop, agent_bye or shutdown ends every open request with interrupted", async () => {
  // Socket closed.
  {
    const h = await start({ pongTimeoutMs: 60_000 });
    const a = await connectAgent(h);
    const one = h.agent!.request({ op: "run", action: "pc_open_app", target: "steam" });
    const two = h.agent!.request({ op: "games" });
    await a.next("pc_request");
    await a.next("pc_request");
    a.ws.terminate();
    assert.deepEqual([(await one).code, (await two).code], ["interrupted", "interrupted"]);
    await until(() => h.state.state === "off");
  }
  // Planned goodbye.
  {
    const h = await start({ pongTimeoutMs: 60_000 });
    const a = await connectAgent(h);
    const one = h.agent!.request({ op: "run", action: "pc_media", params: { op: "next" } });
    await a.next("pc_request");
    a.ws.send(JSON.stringify({ type: "agent_bye", reason: "sleep" }));
    assert.equal((await one).code, "interrupted");
  }
  // Missed pongs.
  {
    const h = await start({ pongTimeoutMs: 150 });
    const a = await connectAgent(h, {}, false);
    const one = h.agent!.request({ op: "run", action: "pc_lock" }, { timeoutMs: 5_000 });
    await a.next("pc_request");
    assert.equal((await one).code, "interrupted");
    await a.closed;
  }
  // Core shutdown.
  {
    const h = await start({ pongTimeoutMs: 60_000 });
    servers.splice(servers.indexOf(h.server), 1);
    const a = await connectAgent(h);
    const one = h.agent!.request({ op: "run", action: "pc_lock" });
    await a.next("pc_request");
    const closing = h.server.close();
    assert.equal((await one).code, "interrupted");
    await closing;
  }
});

test("request: a replacing agent (4409) interrupts the old one's open requests and cannot answer them", async () => {
  const h = await start({ pongTimeoutMs: 60_000 });
  const first = await connectAgent(h);
  const old = h.agent!.request({ op: "run", action: "pc_restart" });
  const sent = await first.next("pc_request");
  const second = await connectAgent(h);
  assert.deepEqual(await old, { requestId: sent.requestId, ok: false, code: "interrupted" });
  assert.equal((await first.closed).code, 4409);
  // The new agent answering the old id matches nothing.
  second.ws.send(JSON.stringify({ type: "pc_response", requestId: sent.requestId, ok: true, code: "done" }));
  await until(() => h.logs.some((l) => l.includes("pc_response for no open request")));
  // Requests now go to the new agent.
  const next = h.agent!.request({ op: "apps" });
  const sentNew = await second.next("pc_request");
  second.ws.send(JSON.stringify({ type: "pc_response", requestId: sentNew.requestId, ok: true, code: "done", data: [] }));
  assert.deepEqual(await next, { requestId: sentNew.requestId, ok: true, code: "done", data: [] });
  second.ws.close();
  await until(() => h.state.state === "off");
});

// ---------------------------------------------------------------- mirror (docs/13 §7.4, T13.6)

test("frames: mirror_list_request and mirror_get are parsed; bad shapes are bad_request with the requestId", () => {
  assert.deepEqual(parseAgentFrame('{"type":"mirror_list_request","requestId":"l-1","root":"data","extra":1}'), {
    ok: true,
    frame: { type: "mirror_list_request", requestId: "l-1", root: "data" },
  });
  assert.deepEqual(parseAgentFrame('{"type":"mirror_get","requestId":"g-1","root":"daily","path":"a.md","offset":0}'), {
    ok: true,
    frame: { type: "mirror_get", requestId: "g-1", root: "daily", path: "a.md", offset: 0 },
  });
  assert.deepEqual(parseAgentFrame('{"type":"mirror_list_request","root":"data"}'), { ok: false, message: "mirror_list_request: invalid requestId" });
  for (const bad of [
    '{"type":"mirror_list_request","requestId":"x","root":5}',
    '{"type":"mirror_get","requestId":"x","root":"data","offset":0}',
    '{"type":"mirror_get","requestId":"x","root":"data","path":"a","offset":-1}',
    '{"type":"mirror_get","requestId":"x","root":"data","path":"a","offset":1.5}',
    '{"type":"mirror_get","requestId":"x","root":"data","path":"a","offset":"0"}',
  ]) {
    const r = parseAgentFrame(bad);
    assert.equal(r.ok, false, bad);
    assert.equal(!r.ok && r.requestId, "x", bad);
  }
});

test("mirror over /agent: list, chunks reassemble to the source, errors carry mirror codes", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "shadow-agent-mirror-"));
  tmpDirs.push(dataDir);
  const big = Buffer.alloc(2 * 1024 * 1024 + 5, 7);
  writeFileSync(join(dataDir, "big.bin"), big);
  writeFileSync(join(dataDir, "a.json"), '{"v":1}');
  mkdirSync(join(dataDir, "dev"));
  writeFileSync(join(dataDir, "dev", "dropped-writes.jsonl"), "x\n");
  const h = await start({ pongTimeoutMs: 60_000, mirror: new MirrorProvider({ roots: { data: dataDir } }) });
  const a = await connectAgent(h, { capabilities: ["mirror"] });

  a.ws.send(JSON.stringify({ type: "mirror_list_request", requestId: "l-1", root: "data" }));
  const list = await a.next("mirror_list");
  assert.equal(list.requestId, "l-1");
  assert.equal(list.root, "data");
  const files = list.files as { path: string; size: number; sha256: string }[];
  assert.deepEqual(files.map((f) => f.path), ["a.json", "big.bin"], "dev/ is not listed");

  // First sync: fetch big.bin chunk by chunk (one mirror_get -> one mirror_chunk).
  const parts: Buffer[] = [];
  let offset = 0;
  for (let i = 0; ; i++) {
    a.ws.send(JSON.stringify({ type: "mirror_get", requestId: `g-${i}`, root: "data", path: "big.bin", offset }));
    const c = await a.next("mirror_chunk");
    assert.equal(c.requestId, `g-${i}`);
    assert.equal(c.sha256, files[1]?.sha256);
    assert.equal(c.size, big.length);
    assert.equal(c.offset, offset);
    const data = Buffer.from(c.data as string, "base64");
    assert.ok(data.length <= 1024 * 1024);
    parts.push(data);
    offset += data.length;
    if (c.final === true) break;
  }
  assert.deepEqual(Buffer.concat(parts), big);

  const errors: [Record<string, unknown>, string][] = [
    [{ type: "mirror_list_request", requestId: "e-1", root: "vault" }, "mirror_bad_root"],
    [{ type: "mirror_list_request", requestId: "e-2", root: "daily" }, "mirror_root_unavailable"],
    [{ type: "mirror_get", requestId: "e-3", root: "data", path: "../secret", offset: 0 }, "mirror_bad_path"],
    [{ type: "mirror_get", requestId: "e-4", root: "data", path: "dev/dropped-writes.jsonl", offset: 0 }, "mirror_bad_path"],
    [{ type: "mirror_get", requestId: "e-5", root: "data", path: "gone.json", offset: 0 }, "mirror_not_found"],
    [{ type: "mirror_get", requestId: "e-6", root: "data", path: "a.json", offset: 99 }, "mirror_bad_offset"],
    [{ type: "mirror_get", requestId: "e-7", root: "data", path: "a.json", offset: -1 }, "bad_request"],
  ];
  for (const [frame, code] of errors) {
    a.ws.send(JSON.stringify(frame));
    const e = await a.next("error");
    assert.equal(e.requestId, frame.requestId);
    assert.equal(e.code, code, String(frame.requestId));
    assert.ok(!String(e.message).includes(dataDir), "no absolute path in the message");
  }
  a.ws.close();
  await until(() => h.state.state === "off");
});

test("mirror over /agent: without a configured mirror every request is mirror_root_unavailable", async () => {
  const h = await start({ pongTimeoutMs: 60_000 });
  const a = await connectAgent(h);
  a.ws.send(JSON.stringify({ type: "mirror_list_request", requestId: "l-1", root: "data" }));
  assert.deepEqual(await a.next("error"), { type: "error", requestId: "l-1", code: "mirror_root_unavailable", message: "mirror is not configured" });
  a.ws.close();
  await until(() => h.state.state === "off");
});

test("agent_state.pc.gameModeControl (T91) is optional: only `true` is kept, and a change of it is announced", () => {
  const pcOf = (extra: string) => {
    const r = parseAgentFrame(`{"type":"agent_state","session":"active","tray":true,"pc":{"locked":false,"fullscreen":false,"gameMode":true${extra}}}`);
    assert.ok(r.ok && r.frame.type === "agent_state");
    return r.frame.report.pc;
  };
  const old = { locked: false, fullscreen: false, gameMode: true };
  assert.deepEqual(pcOf(""), old);
  assert.deepEqual(pcOf(',"gameModeControl":false'), old);
  assert.deepEqual(pcOf(',"gameModeControl":"yes"'), old);
  assert.deepEqual(pcOf(',"gameModeControl":true'), { ...old, gameModeControl: true });
  const s = new PcStateTracker();
  let changes = 0;
  s.subscribe(() => changes++);
  s.report({ ...FULL, pc: old });
  s.report({ ...FULL, pc: { ...old, gameModeControl: true } });
  assert.equal(changes, 2);
  assert.equal(s.snapshot().pc?.gameModeControl, true);
});

test("agent_state.pc.speechContainersLeft (T97.3) is optional: only true and false are kept, and a change of it is announced", () => {
  const pcOf = (extra: string) => {
    const r = parseAgentFrame(`{"type":"agent_state","session":"active","tray":true,"pc":{"locked":false,"fullscreen":false,"gameMode":true${extra}}}`);
    assert.ok(r.ok && r.frame.type === "agent_state");
    return r.frame.report.pc;
  };
  const old = { locked: false, fullscreen: false, gameMode: true };
  assert.deepEqual(pcOf(""), old);
  assert.deepEqual(pcOf(',"speechContainersLeft":"yes"'), old);
  assert.deepEqual(pcOf(',"speechContainersLeft":null'), old);
  const s = new PcStateTracker();
  const seen: unknown[] = [];
  s.subscribe((snap) => seen.push(snap.pc?.speechContainersLeft));
  for (const extra of ["", ',"speechContainersLeft":true', ',"speechContainersLeft":true', ',"speechContainersLeft":false']) s.report({ ...FULL, pc: pcOf(extra) });
  assert.deepEqual(seen, [undefined, true, false]);
});
