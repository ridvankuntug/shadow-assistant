/**
 * T13.4 (docs/13 §2.4): the PC state reaches `/ws` clients as `pc` frames —
 * after `welcome` + `state` (+ `services`) on connect and to every
 * authenticated socket when `state` changes. Without a PC state source (no
 * agent channel) no `pc` frame is sent at all.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { WebSocket } from "ws";
import { loadDeviceTokens } from "../src/auth.js";
import { HealthMonitor } from "../src/health.js";
import { PcStateTracker, type AgentStateReport } from "../src/pc-state.js";
import type { ServerFrame } from "../src/protocol.js";
import { createCoreServer, type CoreServerOptions } from "../src/server.js";
import type { Session } from "../src/session.js";

const quiet = { info: () => {}, warn: () => {} };
const TOKEN = "browser-token-0123456789abcdef";
const PHONE = "phone-token-0123456789abcdef00";

const FULL: AgentStateReport = { session: "active", tray: true, pc: { locked: false, fullscreen: false, gameMode: false } };
const NO_SESSION: AgentStateReport = { session: "none", tray: false, pc: null };

type Client = { ws: WebSocket; frames: ServerFrame[]; wait(n: number, type: string): Promise<ServerFrame[]> };

function wsClient(port: number): Promise<Client> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const frames: ServerFrame[] = [];
    const waiters: Array<() => void> = [];
    ws.on("message", (d) => {
      frames.push(JSON.parse(d.toString()) as ServerFrame);
      waiters.splice(0).forEach((w) => w());
    });
    const wait = (n: number, type: string) =>
      new Promise<ServerFrame[]>((res, rej) => {
        const check = () => {
          const got = frames.filter((f) => f.type === type);
          if (got.length >= n) res(got);
          else waiters.push(check);
        };
        setTimeout(() => rej(new Error(`timeout waiting for ${n}× ${type}`)), 2000).unref();
        check();
      });
    ws.on("open", () => resolve({ ws, frames, wait }));
    ws.on("error", reject);
  });
}

function server(extra: Partial<CoreServerOptions>) {
  return createCoreServer({
    tokens: loadDeviceTokens({ DEVICE_TOKEN_BROWSER: TOKEN, DEVICE_TOKEN_PHONE: PHONE }),
    logger: quiet,
    // Answers `ping` itself (as the real Session does), so a test can wait for everything sent before it.
    createSession: (info, send) =>
      ({
        info,
        handle: async (f: { type: string }) => {
          if (f.type === "ping") send({ type: "pong" });
        },
        drop: async () => {},
        close: async () => {},
      }) as unknown as Session,
    ...extra,
  });
}

async function hello(port: number, token = TOKEN): Promise<Client> {
  const c = await wsClient(port);
  c.ws.send(JSON.stringify({ type: "hello", protocol: 1, token, client: "web" }));
  await c.wait(1, "state");
  return c;
}

/** A ping round trip: every frame the server sent before the pong has arrived. */
async function settle(c: Client): Promise<void> {
  const n = c.frames.filter((f) => f.type === "pong").length;
  c.ws.send(JSON.stringify({ type: "ping" }));
  await c.wait(n + 1, "pong");
}

test("pc: sent after welcome + state + services with the current state and since", async () => {
  let now = 1_000;
  const pc = new PcStateTracker(() => now);
  const monitor = new HealthMonitor([{ name: "a", check: async () => ({ status: "ok" }) }]);
  await monitor.checkNow();
  const s = server({ pcState: pc, serviceHealth: monitor, features: ["pc_status"] });
  const { port } = await s.listen(0, "127.0.0.1");
  try {
    const c = await hello(port);
    const [first] = await c.wait(1, "pc");
    assert.deepEqual(c.frames.slice(0, 4).map((f) => f.type), ["welcome", "state", "services", "pc"]);
    assert.deepEqual(first, { type: "pc", state: "off", since: 1_000 });
    const welcome = c.frames[0];
    assert.ok(welcome?.type === "welcome" && welcome.features?.includes("pc_status"));

    // A later connection sees the state as it is then, with the time of its change.
    now = 2_000;
    pc.report(FULL);
    now = 3_000;
    const d = await hello(port, PHONE);
    assert.deepEqual((await d.wait(1, "pc"))[0], { type: "pc", state: "full", since: 2_000 });
    c.ws.close();
    d.ws.close();
  } finally {
    await s.close();
    await monitor.close();
  }
});

test("pc: a state change reaches every authenticated socket, none to an unauthenticated one; flags alone send nothing", async () => {
  let now = 10;
  const pc = new PcStateTracker(() => now);
  const s = server({ pcState: pc });
  const { port } = await s.listen(0, "127.0.0.1");
  try {
    const anon = await wsClient(port);
    const a = await hello(port);
    const b = await hello(port, PHONE);
    await a.wait(1, "pc");
    await b.wait(1, "pc");

    now = 20;
    pc.report(FULL);
    assert.deepEqual((await a.wait(2, "pc"))[1], { type: "pc", state: "full", since: 20 });
    assert.deepEqual((await b.wait(2, "pc"))[1], { type: "pc", state: "full", since: 20 });

    // Locked / fullscreen ride inside `full` (docs/13 §2.1): not a state change, no frame (game mode: next test).
    now = 30;
    pc.report({ ...FULL, pc: { locked: true, fullscreen: false, gameMode: false } });
    await settle(a);
    assert.equal(a.frames.filter((f) => f.type === "pc").length, 2);

    now = 40;
    pc.report(NO_SESSION);
    now = 50;
    pc.enterDev();
    now = 60;
    pc.disconnected(); // `dev` is held: no change, no frame
    const got = await a.wait(4, "pc");
    await settle(a);
    assert.deepEqual(
      a.frames.filter((f) => f.type === "pc"),
      [
        { type: "pc", state: "off", since: 10 },
        { type: "pc", state: "full", since: 20 },
        { type: "pc", state: "no_session", since: 40 },
        { type: "pc", state: "dev", since: 50 },
      ],
    );
    assert.equal(got.length, 4);
    assert.equal(anon.frames.some((f) => f.type === "pc"), false);
    anon.ws.close();
    a.ws.close();
    b.ws.close();
  } finally {
    await s.close();
  }
});

test("pc: game mode on and off reach every socket, also one that connects later (T91)", async () => {
  let now = 10;
  const pc = new PcStateTracker(() => now);
  const s = server({ pcState: pc });
  const { port } = await s.listen(0, "127.0.0.1");
  try {
    pc.report(FULL);
    const a = await hello(port);
    await a.wait(1, "pc");
    now = 20;
    const on = { ...FULL, pc: { locked: false, fullscreen: true, gameMode: true } };
    pc.report(on);
    // `since` belongs to the state, which did not change.
    assert.deepEqual((await a.wait(2, "pc"))[1], { type: "pc", state: "full", since: 10, gameMode: true });
    const late = await hello(port, PHONE);
    assert.deepEqual((await late.wait(1, "pc"))[0], { type: "pc", state: "full", since: 10, gameMode: true });
    pc.report({ ...on, pc: { ...on.pc, locked: true } });
    pc.report(FULL);
    assert.deepEqual((await a.wait(3, "pc"))[2], { type: "pc", state: "full", since: 10 });
    now = 30;
    pc.report(on);
    pc.disconnected();
    assert.deepEqual((await a.wait(5, "pc"))[4], { type: "pc", state: "off", since: 30 });
    a.ws.close();
    late.ws.close();
  } finally {
    await s.close();
  }
});

test("pc: without a PC state source (no agent channel) no pc frame is sent", async () => {
  const s = server({});
  const { port } = await s.listen(0, "127.0.0.1");
  try {
    const c = await hello(port);
    await settle(c);
    assert.equal(c.frames.some((f) => f.type === "pc"), false);
    const welcome = c.frames[0];
    assert.ok(welcome?.type === "welcome" && !welcome.features?.includes("pc_status"));
    c.ws.close();
  } finally {
    await s.close();
  }
});

test("pc: close() unsubscribes from the PC state", async () => {
  const pc = new PcStateTracker();
  let listeners = 0;
  const source = {
    snapshot: () => pc.snapshot(),
    subscribe: (l: Parameters<PcStateTracker["subscribe"]>[0]) => {
      listeners++;
      const off = pc.subscribe(l);
      return () => {
        listeners--;
        off();
      };
    },
  };
  const s = server({ pcState: source });
  await s.listen(0, "127.0.0.1");
  assert.equal(listeners, 1);
  await s.close();
  assert.equal(listeners, 0);
});
