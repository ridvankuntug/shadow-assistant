/**
 * `core_status` for the tray (docs/13 §1.8, T67): the frame's content (the
 * same numbers as loopback GET /health), the change rule (announced only when
 * something other than `checkedAt` changed), the notification center's inbox
 * trigger, and the sending on /agent: right after `agent_welcome`, never
 * before it, on a change, never twice with the same content.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { WebSocket } from "ws";
import { AgentChannel, loadAgentConfig } from "../src/agent-channel.js";
import { loadDeviceTokens } from "../src/auth.js";
import { coreStatusKey, coreStatusServices, CoreStatusSource, type CoreStatusFrame, type CoreStatusService } from "../src/core-status.js";
import { NotificationStore } from "../src/notifications.js";
import { PcStateTracker } from "../src/pc-state.js";
import type { ServiceHealth } from "../src/protocol.js";
import { createCoreServer, type CoreServer } from "../src/server.js";
import { NotificationCenter, type Session } from "../src/session.js";

const AGENT_TOKEN = "agent-token-0123456789abcdef0123456789";
const FULL = { session: "active", tray: true, pc: { locked: false, fullscreen: false, gameMode: false } } as const;
const SERVICES = [{ name: "home-assistant" }, { name: "whisper-svc" }, { name: "tts-svc" }, { name: "vault" }];

const tmp = mkdtempSync(join(tmpdir(), "shadow-core-status-test-"));
const servers: CoreServer[] = [];
after(async () => {
  await Promise.all(servers.map((s) => s.close()));
  rmSync(tmp, { recursive: true, force: true });
});

// ---------------------------------------------------------------- content

test("services: services.yaml order; unknown with checkedAt 0 before the first round", () => {
  assert.deepEqual(coreStatusServices(SERVICES, undefined), [
    { name: "home-assistant", status: "unknown", checkedAt: 0 },
    { name: "whisper-svc", status: "unknown", checkedAt: 0 },
    { name: "tts-svc", status: "unknown", checkedAt: 0 },
    { name: "vault", status: "unknown", checkedAt: 0 },
  ]);
});

test("services: the shown status and detail; a detail outside the vocabulary becomes error, never free text", () => {
  const snapshot: ServiceHealth[] = [
    { name: "vault", status: "ok", checkedAt: 5 },
    { name: "whisper-svc", status: "ok", checkedAt: 6, detail: "idle" },
    { name: "home-assistant", status: "down", checkedAt: 7, detail: "connect ECONNREFUSED http://10.0.0.1" },
    { name: "tts-svc", status: "disabled", checkedAt: 8, detail: "off" },
  ];
  assert.deepEqual(coreStatusServices(SERVICES, snapshot), [
    { name: "home-assistant", status: "down", checkedAt: 7, detail: "error" },
    { name: "whisper-svc", status: "ok", checkedAt: 6, detail: "idle" },
    { name: "tts-svc", status: "disabled", checkedAt: 8, detail: "off" },
    { name: "vault", status: "ok", checkedAt: 5 },
  ]);
});

test("services: kept within the pipe limits (long names left out, at most 64 lines), so the frame is never refused", () => {
  const many = Array.from({ length: 70 }, (_, i) => ({ name: `s${i}` }));
  const lines = coreStatusServices([{ name: "x".repeat(65) }, { name: "y".repeat(64) }, ...many], undefined);
  assert.equal(lines.length, 64);
  assert.equal(lines[0]?.name, "y".repeat(64));
  assert.ok(lines.every((l) => l.name.length <= 64));
});

/** A source over mutable inputs. */
function source() {
  const s = {
    services: [{ name: "home-assistant", status: "ok", checkedAt: 1 }] as CoreStatusService[],
    inbox: { dev: 2, notifications: 1, notificationsUnavailable: false, pc: 0 },
  };
  const src = new CoreStatusSource({ version: "0.2.61", services: () => s.services, inbox: () => s.inbox });
  const seen: CoreStatusFrame[] = [];
  src.subscribe((f) => seen.push(f));
  return { s, src, seen };
}

test("frame: the §1.8 shape and field names, numbers and flags only", () => {
  const { src } = source();
  assert.deepEqual(src.current(), {
    type: "core_status",
    version: "0.2.61",
    services: [{ name: "home-assistant", status: "ok", checkedAt: 1 }],
    inbox: { dev: 2, notifications: 1, notificationsUnavailable: false, pc: 0 },
  });
  assert.equal(
    JSON.stringify(src.current()),
    '{"type":"core_status","version":"0.2.61","services":[{"name":"home-assistant","status":"ok","checkedAt":1}],"inbox":{"dev":2,"notifications":1,"notificationsUnavailable":false,"pc":0}}',
  );
});

test("frame: a count that is not a non-negative integer is sent as 0 (the pipe schema refuses it)", () => {
  const { s, src } = source();
  s.inbox = { dev: -1, notifications: 1.5, notificationsUnavailable: false, pc: Number.NaN };
  assert.deepEqual(src.current().inbox, { dev: 0, notifications: 0, notificationsUnavailable: false, pc: 0 });
});

test("changes: announced when a status, detail or count changes; not for checkedAt alone or no change", () => {
  const { s, src, seen } = source();
  src.changed();
  assert.equal(seen.length, 1, "the first call announces");
  src.changed();
  s.services = [{ name: "home-assistant", status: "ok", checkedAt: 99 }];
  src.changed();
  assert.equal(seen.length, 1, "checkedAt alone is no change");
  s.services = [{ name: "home-assistant", status: "down", checkedAt: 100, detail: "timeout" }];
  src.changed();
  s.inbox = { ...s.inbox, pc: 1 };
  src.changed();
  s.inbox = { ...s.inbox, notificationsUnavailable: true };
  src.changed();
  assert.equal(seen.length, 4);
  assert.deepEqual(seen.map((f) => [f.services[0]?.status, f.inbox.pc, f.inbox.notificationsUnavailable]), [
    ["ok", 0, false],
    ["down", 0, false],
    ["down", 1, false],
    ["down", 1, true],
  ]);
  assert.equal(coreStatusKey(seen[0] as CoreStatusFrame), coreStatusKey({ ...(seen[0] as CoreStatusFrame), services: [{ name: "home-assistant", status: "ok", checkedAt: 5 }] }));
});

test("changes: a failing input or listener is logged and does not stop the others", () => {
  const warns: string[] = [];
  let fail = true;
  const src = new CoreStatusSource(
    {
      version: "1",
      services: () => {
        if (fail) throw new Error("boom http://10.0.0.1");
        return [];
      },
      inbox: () => ({ dev: 0, notifications: 0, notificationsUnavailable: false, pc: 0 }),
    },
    { warn: (m) => warns.push(m) },
  );
  let got = 0;
  src.subscribe(() => {
    throw new Error("listener");
  });
  src.subscribe(() => (got += 1));
  src.changed();
  assert.equal(got, 0);
  fail = false;
  src.changed();
  assert.equal(got, 1);
  assert.equal(warns.length, 2);
  assert.ok(warns.every((w) => !w.includes("10.0.0.1")), "no error message text in the log");
});

// ---------------------------------------------------------------- notification trigger

test("notification center: inbox listeners hear a change of the unread count, not a call that changed nothing", async () => {
  const store = new NotificationStore({ dir: join(tmp, "notifications"), log: () => {} });
  const center = new NotificationCenter({ store, logger: { info: () => {}, warn: () => {} } });
  let calls = 0;
  center.subscribeInbox(() => (calls += 1));
  await center.refresh();
  await new Promise((r) => setImmediate(r));
  assert.equal(calls, 0, "0 unread, as before");
  const r = await center.raise({ source: "backup", key: "k", title: "Yedek alınamadı" });
  assert.ok(r.ok);
  await new Promise((r) => setImmediate(r));
  assert.equal(calls, 1);
  assert.deepEqual(center.healthInbox(), { notifications: 1, notificationsUnavailable: false });
  await center.refresh();
  await new Promise((r) => setImmediate(r));
  assert.equal(calls, 1, "a recount with the same result is no change");
  assert.ok(r.ok && (await center.act("phone", r.item.id, "read")).ok);
  await new Promise((r) => setImmediate(r));
  assert.equal(calls, 2);
  assert.equal(center.healthInbox().notifications, 0);
  center.close();
});

// ---------------------------------------------------------------- over /agent

type Frame = Record<string, unknown> & { type: string };

async function startChannel(src: CoreStatusSource | undefined) {
  const state = new PcStateTracker();
  const cfg = loadAgentConfig({ CORE_AGENT_TOKEN: AGENT_TOKEN, CORE_AGENT_SOURCE: "127.0.0.1" });
  assert.ok(cfg.config);
  const logger = { info: () => {}, warn: () => {} };
  const agent = new AgentChannel({
    config: cfg.config,
    state,
    logger,
    version: "0.2.61",
    role: "prod",
    pingIntervalMs: 1000,
    pongTimeoutMs: 5000,
    ...(src ? { status: src } : {}),
  });
  const server = createCoreServer({
    tokens: loadDeviceTokens({ DEVICE_TOKEN_PHONE: "device-token-0123456789abcdef" }),
    logger,
    version: "0.2.61",
    agent,
    createSession: (info) => ({ info, handle: async () => {}, drop: async () => {}, close: async () => {} }) as unknown as Session,
  });
  servers.push(server);
  const { port } = await server.listen(0, "127.0.0.1");
  return { port, state };
}

/** Connects, sends the hello and collects every frame in order (pings answered). */
async function connect(port: number) {
  const ws = await new Promise<WebSocket>((resolve, reject) => {
    const s = new WebSocket(`ws://127.0.0.1:${port}/agent`);
    s.on("open", () => resolve(s));
    s.on("error", reject);
  });
  const frames: Frame[] = [];
  ws.on("message", (d: Buffer) => {
    const f = JSON.parse(d.toString()) as Frame;
    if (f.type === "ping") ws.send(JSON.stringify({ type: "pong", n: f.n }));
    else frames.push(f);
  });
  ws.send(JSON.stringify({ type: "agent_hello", agentProtocol: 1, token: AGENT_TOKEN, version: "0.2.61", capabilities: ["power"], state: FULL }));
  await until(() => frames.some((f) => f.type === "agent_welcome"));
  return { ws, frames };
}

async function until(cond: () => boolean, timeoutMs = 30_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > end) throw new Error("condition not reached");
    await new Promise((r) => setTimeout(r, 5));
  }
}

const settle = () => new Promise((r) => setTimeout(r, 60));
const statuses = (frames: Frame[]) => frames.filter((f) => f.type === "core_status");

test("/agent: core_status right after agent_welcome; a change is sent; the same content (or checkedAt only) is not", async () => {
  const { s, src } = source();
  const { port } = await startChannel(src);
  const a = await connect(port);
  await until(() => statuses(a.frames).length === 1);
  assert.deepEqual(a.frames.slice(0, 2).map((f) => f.type), ["agent_welcome", "core_status"]);
  assert.deepEqual(a.frames[1], src.current());

  src.changed(); // first announcement of the source: same content as the welcome-time frame
  s.services = [{ name: "home-assistant", status: "ok", checkedAt: 50 }];
  src.changed();
  await settle();
  assert.equal(statuses(a.frames).length, 1, "nothing new for the tray");

  s.inbox = { ...s.inbox, dev: 3 };
  src.changed();
  await until(() => statuses(a.frames).length === 2);
  assert.deepEqual((statuses(a.frames)[1] as Frame).inbox, { dev: 3, notifications: 1, notificationsUnavailable: false, pc: 0 });

  // A new connection (reconnect) gets the current frame after its own welcome.
  a.ws.close();
  const b = await connect(port);
  await until(() => statuses(b.frames).length === 1);
  assert.deepEqual(b.frames.slice(0, 2).map((f) => f.type), ["agent_welcome", "core_status"]);
  assert.equal((statuses(b.frames)[0] as Frame & { inbox: { dev: number } }).inbox.dev, 3);
  b.ws.close();
});

test("/agent: a change announced during the handshake never reaches the agent before agent_welcome", async () => {
  const { s, src } = source();
  const h = await startChannel(src);
  // The hello's report turns the PC state to full; in index.ts that changes PC-hosted health and announces.
  h.state.subscribe(() => {
    s.services = [{ name: "home-assistant", status: "loading", checkedAt: 2 }];
    src.changed();
  });
  const a = await connect(h.port);
  await until(() => statuses(a.frames).length >= 1);
  await settle();
  assert.equal(a.frames[0]?.type, "agent_welcome");
  assert.equal(statuses(a.frames).length, 1, "one frame, after the welcome");
  assert.equal(((statuses(a.frames)[0] as Frame).services as CoreStatusService[])[0]?.status, "loading");
  a.ws.close();
});

test("/agent: without a status source no core_status is sent", async () => {
  const { port } = await startChannel(undefined);
  const a = await connect(port);
  await settle();
  assert.equal(statuses(a.frames).length, 0);
  a.ws.close();
});

test("a service that game mode stopped goes to the tray as down (its own \"oyun modu\" text needs that)", () => {
  assert.deepEqual(coreStatusServices([{ name: "whisper-svc" }, { name: "old" }], [
    { name: "whisper-svc", status: "disabled", checkedAt: 5, detail: "pc_game_mode" },
    { name: "old", status: "disabled", checkedAt: 5, detail: "off" },
  ]), [
    { name: "whisper-svc", status: "down", checkedAt: 5, detail: "pc_game_mode" },
    { name: "old", status: "disabled", checkedAt: 5, detail: "off" },
  ]);
});
