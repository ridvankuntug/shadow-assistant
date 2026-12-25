/**
 * T65.1: `pc_wake` over the protocol (docs/02, docs/13 §4.4 option C): frame
 * parsing, the session's `pc_wake_result` for every result, the unconfigured
 * Core, and the server: only an authenticated socket reaches the wake; a
 * client without `hello` is closed (4401) and wake-svc is never asked.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { WebSocket } from "ws";
import type { AgentRunner, TurnResult } from "../src/agent.js";
import { loadDeviceTokens } from "../src/auth.js";
import { ConversationLog } from "../src/conversation-log.js";
import { PermissionPolicy } from "../src/permissions.js";
import { CLOSE_UNAUTHORIZED, parseClientFrame, type ServerFrame } from "../src/protocol.js";
import { createCoreServer } from "../src/server.js";
import { Session, type SessionDeps } from "../src/session.js";
import { wakeMessage, WAKE_RESULT_CODES, type WakeResult } from "../src/wake.js";

const base = mkdtempSync(join(tmpdir(), "shadow-session-wake-test-"));
const open: Session[] = [];
after(async () => {
  await Promise.all(open.map((s) => s.close("test_end")));
  rmSync(base, { recursive: true, force: true });
});

const quiet = { info: () => {}, warn: () => {} };
const TOKEN = "browser-token-0123456789abcdef";

class NoModel implements AgentRunner {
  async runTurn(): Promise<TurnResult> {
    return { text: "", inputTokens: 1, outputTokens: 1, durationMs: 1, sessionId: "sdk", tools: [] };
  }
}

class FakeWake {
  calls: string[] = [];
  answer: WakeResult = { result: "sent", waitS: 240 };
  throws = false;
  async wake(caller: string): Promise<WakeResult> {
    this.calls.push(caller);
    if (this.throws) throw new Error("boom");
    return this.answer;
  }
}

let counter = 0;
function deps(wake?: FakeWake, readOnly = false): SessionDeps {
  return {
    agent: new NoModel(),
    policy: new PermissionPolicy([], { readOnly }),
    router: { route: () => ({ model: "m" }) },
    stt: { transcribe: async () => ({ text: "" }) },
    tts: { synthesize: async () => ({ mime: "audio/wav", data: Buffer.from("RIFF") }), voices: async () => ({ default: "v", voices: ["v"] }) },
    log: new ConversationLog(join(base, `d${++counter}`)),
    logger: quiet,
    ...(wake ? { wake } : {}),
  };
}

function harness(wake?: FakeWake, device = "phone", readOnly = false) {
  const frames: ServerFrame[] = [];
  const session = new Session(deps(wake, readOnly), { sessionId: `s${counter}`, device }, (f) => frames.push(f));
  open.push(session);
  const ask = async (id: string) => {
    const parsed = parseClientFrame(JSON.stringify({ type: "pc_wake", id }));
    assert.ok(parsed.ok);
    await session.handle(parsed.frame);
    return frames.filter((f) => "id" in f && f.id === id);
  };
  return { frames, ask };
}

test("pc_wake parses with an id only; malformed is bad_request; the result frame is not a client frame", () => {
  const r = parseClientFrame(JSON.stringify({ type: "pc_wake", id: "w1", token: "ignored", mac: "aa:bb" }));
  assert.deepEqual(r, { ok: true, frame: { type: "pc_wake", id: "w1" } });
  for (const raw of [{ type: "pc_wake" }, { type: "pc_wake", id: "" }, { type: "pc_wake", id: 7 }, { type: "pc_wake", id: "x".repeat(129) }]) {
    assert.equal(parseClientFrame(JSON.stringify(raw)).ok, false, JSON.stringify(raw));
  }
  assert.equal(parseClientFrame(JSON.stringify({ type: "pc_wake_result", id: "w1", result: "sent", message: "" })).ok, false);
});

test("pc_wake_result for every result: result, Turkish message, retryAfterS / waitS when known; caller = the token's device", async () => {
  const wake = new FakeWake();
  const h = harness(wake, "phone");
  for (const result of WAKE_RESULT_CODES) {
    const answer: WakeResult =
      result === "sent" ? { result, waitS: 240 } : result === "locked" || result === "rate_limited" ? { result, retryAfterS: 42 } : { result };
    wake.answer = answer;
    const replies = await h.ask(`w-${result}`);
    assert.deepEqual(replies, [{ type: "pc_wake_result", id: `w-${result}`, message: wakeMessage(answer), ...answer }], result);
  }
  assert.ok(wake.calls.every((c) => c === "device phone"));
  assert.equal(wake.calls.length, WAKE_RESULT_CODES.length);
});

test("no wake configured on this Core: `not_configured`, never an error frame", async () => {
  const h = harness(undefined);
  assert.deepEqual(await h.ask("w1"), [{ type: "pc_wake_result", id: "w1", result: "not_configured", message: wakeMessage({ result: "not_configured" }) }]);
});

test("read-only mode (CORE_READ_ONLY): `read_only`, wake-svc is not asked", async () => {
  const wake = new FakeWake();
  const h = harness(wake, "phone", true);
  assert.deepEqual(await h.ask("w1"), [{ type: "pc_wake_result", id: "w1", result: "read_only", message: wakeMessage({ result: "read_only" }) }]);
  assert.deepEqual(wake.calls, []);
});

test("a throwing wake client is answered `failed`", async () => {
  const wake = new FakeWake();
  wake.throws = true;
  const h = harness(wake);
  const [reply] = await h.ask("w1");
  assert.ok(reply?.type === "pc_wake_result" && reply.result === "failed");
});

// ------------------------------------------------------------------ server

function wsClient(port: number): Promise<{ ws: WebSocket; frames: ServerFrame[]; closed: Promise<number> }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const frames: ServerFrame[] = [];
    const closed = new Promise<number>((r) => ws.on("close", (code) => r(code)));
    ws.on("message", (d) => frames.push(JSON.parse(d.toString()) as ServerFrame));
    ws.on("open", () => resolve({ ws, frames, closed }));
    ws.on("error", reject);
  });
}

async function until(cond: () => boolean, ms = 30_000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timeout");
    await new Promise((r) => setTimeout(r, 10));
  }
}

test("server: pc_wake before hello closes 4401 and never reaches the wake; after hello it is answered; the feature is listed as given", async () => {
  const wake = new FakeWake();
  const server = createCoreServer({
    tokens: loadDeviceTokens({ DEVICE_TOKEN_BROWSER: TOKEN }),
    logger: quiet,
    features: ["pc_wake"],
    createSession: (info, send) => new Session(deps(wake), info, send),
  });
  const { port } = await server.listen(0, "127.0.0.1");
  try {
    const anon = await wsClient(port);
    anon.ws.send(JSON.stringify({ type: "pc_wake", id: "w0" }));
    assert.equal(await anon.closed, CLOSE_UNAUTHORIZED);
    assert.ok(anon.frames.every((f) => f.type !== "pc_wake_result"));

    const wrong = await wsClient(port);
    wrong.ws.send(JSON.stringify({ type: "hello", protocol: 1, token: "not-a-device-token", client: "android" }));
    wrong.ws.send(JSON.stringify({ type: "pc_wake", id: "w0" }));
    assert.equal(await wrong.closed, CLOSE_UNAUTHORIZED);
    assert.deepEqual(wake.calls, []);

    const a = await wsClient(port);
    a.ws.send(JSON.stringify({ type: "hello", protocol: 1, token: TOKEN, client: "android" }));
    await until(() => a.frames.some((f) => f.type === "welcome"));
    const welcome = a.frames.find((f) => f.type === "welcome");
    assert.ok(welcome?.type === "welcome" && welcome.features?.includes("pc_wake"));
    a.ws.send(JSON.stringify({ type: "pc_wake", id: "w1" }));
    await until(() => a.frames.some((f) => f.type === "pc_wake_result"));
    const reply = a.frames.find((f) => f.type === "pc_wake_result");
    assert.ok(reply?.type === "pc_wake_result" && reply.id === "w1" && reply.result === "sent" && reply.waitS === 240);
    assert.deepEqual(wake.calls, ["device browser"]);
    // Nothing secret in what the client got.
    assert.ok(!JSON.stringify(a.frames).includes("Bearer"));
    a.ws.close();
  } finally {
    await server.close();
  }
});
