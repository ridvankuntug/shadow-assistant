/**
 * T21.4 (docs/13 §7.7, M7; T21.1 and T21.3 rest): the development Core's side
 * of the write link. Settings, writes and notifications reaching a real Pi
 * Core server in this process (createCoreServer + DevRole over temp stores),
 * every way a write is dropped into `dev/dropped-writes.jsonl` (no link, not
 * configured, refused, timeout, busy, too large, disconnect, the Pi's ok:false,
 * shutdown), the reconnect rules (backoff, slow retry after a refusal), the
 * `dev_link` frame for the UI band, and the notification forwarder. The token
 * value never shows up in a log line or the dropped-writes file. Nothing real:
 * the Pi is 127.0.0.1 in this process, folders are temp folders.
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { WebSocket, WebSocketServer } from "ws";
import { loadDeviceTokens } from "../src/auth.js";
import { DevNotes, TurnNotes } from "../src/dev-notes.js";
import {
  DEV_LINK_MAX_PENDING,
  DEV_NOTIFY_REMEMBERED_KEYS,
  DevLinkSink,
  devNotifyForwarder,
  devNotifyKey,
  loadDevLinkConfig,
  type DevLinkConfig,
  type DevLinkTimings,
  type DevNotifyItem,
} from "../src/dev-link.js";
import { DevRole, devWriteHandlers } from "../src/dev-role.js";
import { DROPPED_WRITES_FILE, DroppedWriteSink, type DevWriteOutcome } from "../src/dev-writes.js";
import { MemoryStore } from "../src/memory/store.js";
import { MAX_KEY_CHARS, NotificationStore, type NotificationItem } from "../src/notifications.js";
import { MAX_DEV_FRAME_BYTES, type ServerFrame } from "../src/protocol.js";
import { createCoreServer, type CoreServer } from "../src/server.js";
import { NotificationCenter, type Session } from "../src/session.js";

const DEV_TOKEN = "devcore-token-0123456789abcdef";
const PHONE_TOKEN = "phone-token-0123456789abcdef";
const quiet = { info: () => {}, warn: () => {} };
const base = mkdtempSync(join(tmpdir(), "shadow-dev-link-test-"));
after(() => rmSync(base, { recursive: true, force: true }));
let dirs = 0;
const freshDir = (): string => join(base, `d${++dirs}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(cond: () => boolean, what: string, ms = 30_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timeout waiting for ${what}`);
    await sleep(10);
  }
}

// ---------------------------------------------------------------------------
// Settings

test("loadDevLinkConfig: ws://host:port/ws plus a token of 16+ characters; anything else is off with a warning that echoes no value", () => {
  const off = loadDevLinkConfig({});
  assert.equal(off.config, undefined);
  assert.match(off.warning ?? "", /SHADOW_DEV_PI_URL \/ SHADOW_DEV_PI_TOKEN not set/);

  const on = loadDevLinkConfig({ SHADOW_DEV_PI_URL: " ws://192.0.2.10:8700/ws ", SHADOW_DEV_PI_TOKEN: ` ${DEV_TOKEN} ` });
  assert.deepEqual(on.config, { url: "ws://192.0.2.10:8700/ws", token: DEV_TOKEN });
  assert.equal(on.warning, undefined);

  const secretish = "s3cr3t-value-0123456789";
  for (const url of [
    "wss://192.0.2.10:8700/ws",
    "http://192.0.2.10:8700/ws",
    `ws://user:${secretish}@192.0.2.10:8700/ws`,
    `ws://192.0.2.10:8700/ws?token=${secretish}`,
    "ws://192.0.2.10:8700/ws#x",
    "ws://192.0.2.10:8700/",
    "ws://192.0.2.10:8700/agent",
    "192.0.2.10:8700",
    "not a url",
  ]) {
    const r = loadDevLinkConfig({ SHADOW_DEV_PI_URL: url, SHADOW_DEV_PI_TOKEN: DEV_TOKEN });
    assert.equal(r.config, undefined, url);
    assert.match(r.warning ?? "", /SHADOW_DEV_PI_URL is not ws:/, url);
    assert.ok(!(r.warning ?? "").includes(secretish), url);
    assert.ok(!(r.warning ?? "").includes(DEV_TOKEN), url);
  }
  assert.match(loadDevLinkConfig({ SHADOW_DEV_PI_TOKEN: DEV_TOKEN }).warning ?? "", /SHADOW_DEV_PI_URL not set/);
  const short = loadDevLinkConfig({ SHADOW_DEV_PI_URL: "ws://192.0.2.10:8700/ws", SHADOW_DEV_PI_TOKEN: "short-token" });
  assert.equal(short.config, undefined);
  assert.match(short.warning ?? "", /SHADOW_DEV_PI_TOKEN shorter than 16/);
  assert.ok(!(short.warning ?? "").includes("short-token"));
  assert.match(loadDevLinkConfig({ SHADOW_DEV_PI_URL: "ws://192.0.2.10:8700/ws" }).warning ?? "", /SHADOW_DEV_PI_TOKEN not set/);
});

// ---------------------------------------------------------------------------
// Helpers

interface DevSide {
  link: DevLinkSink;
  stateDir: string;
  logs: string[];
  events: boolean[];
  records(): Array<Record<string, unknown>>;
}

const FAST: Partial<DevLinkTimings> = { retryMinMs: 20, retryMaxMs: 80, refusedRetryMs: 60_000, connectTimeoutMs: 1000, resultTimeoutMs: 1000, pingMs: 60_000, closeGraceMs: 200 };

function devSide(config: DevLinkConfig | undefined, timings: Partial<DevLinkTimings> = {}): DevSide {
  const stateDir = join(freshDir(), "dev");
  const logs: string[] = [];
  const log = (_l: "info" | "warn", m: string) => void logs.push(m);
  const link = new DevLinkSink({
    ...(config ? { config } : {}),
    dropped: new DroppedWriteSink({ stateDir, log, now: () => 42 }),
    log,
    clientVersion: "0.2.61",
    timings: { ...FAST, ...timings },
  });
  const events: boolean[] = [];
  link.subscribe((c) => events.push(c));
  return {
    link,
    stateDir,
    logs,
    events,
    records: () => {
      const f = join(stateDir, DROPPED_WRITES_FILE);
      return existsSync(f)
        ? readFileSync(f, "utf8")
            .trim()
            .split("\n")
            .map((l) => JSON.parse(l) as Record<string, unknown>)
        : [];
    },
  };
}

interface PiCore {
  server: CoreServer;
  url: string;
  memory: MemoryStore;
  center: NotificationCenter;
  phoneFrames: ServerFrame[];
  logs: string[];
}

/** A Pi Core server in this process taking the link from 127.0.0.1 (as dev-role.test.ts). */
async function piCore(o: { token?: string; enabled?: boolean } = {}): Promise<PiCore> {
  const dir = freshDir();
  const memory = new MemoryStore({ dir: join(dir, "memory"), retryDelaysMs: [] });
  const store = new NotificationStore({ dir: join(dir, "notifications"), coalesceMs: 0, retryDelaysMs: [], sourceLimits: { dev: 100 } });
  const center = new NotificationCenter({ store, logger: quiet });
  const logs: string[] = [];
  const logger = { info: (m: string) => void logs.push(m), warn: (m: string) => void logs.push(m) };
  const handlers = devWriteHandlers({
    memory,
    toolNotes: new DevNotes({ dir: join(dir, "dev-notes") }),
    turnNotes: new TurnNotes({ dir: join(dir, "dev-notes"), coalesceMs: 0 }),
    notifications: center,
  });
  const enabled = o.enabled ?? true;
  const server = createCoreServer({
    tokens: loadDeviceTokens({ DEVICE_TOKEN_PHONE: PHONE_TOKEN, DEVICE_TOKEN_DEVCORE: o.token ?? DEV_TOKEN }),
    logger,
    helloTimeoutMs: 1000,
    features: ["notifications", ...(enabled ? (["dev_role"] as const) : [])],
    devRole: new DevRole({ config: { devices: new Set(["devcore"]), source: "127.0.0.1", enabled }, handlers, logger }),
    createSession: (info, send) => {
      const detach = center.attach({ sessionId: info.sessionId, device: info.device, speaks: () => false, deliver: send });
      return { info, handle: async () => {}, drop: async () => detach(), close: async () => detach() } as unknown as Session;
    },
  });
  const { port } = await server.listen(0, "127.0.0.1");
  const p: PiCore = { server, url: `ws://127.0.0.1:${port}/ws`, memory, center, phoneFrames: [], logs };
  return p;
}

async function phone(url: string, frames: ServerFrame[]): Promise<WebSocket> {
  const ws = new WebSocket(url);
  ws.on("message", (d) => frames.push(JSON.parse(d.toString()) as ServerFrame));
  await new Promise((r) => ws.on("open", r));
  ws.send(JSON.stringify({ type: "hello", protocol: 1, token: PHONE_TOKEN, client: "web" }));
  await until(() => frames.some((f) => f.type === "state"), "phone state");
  return ws;
}

/** A scripted fake Pi: counts connections and answers hello / writes as told. */
interface FakePi {
  url: string;
  port: number;
  connections: number;
  hellos: Array<Record<string, unknown>>;
  frames: Array<Record<string, unknown>>;
  sockets: Set<WebSocket>;
  close(): Promise<void>;
}

async function fakePi(
  onHello: (ws: WebSocket, hello: Record<string, unknown>) => void,
  onFrame: (ws: WebSocket, f: Record<string, unknown>) => void = () => {},
  port = 0,
): Promise<FakePi> {
  const wss = new WebSocketServer({ host: "127.0.0.1", port, path: "/ws" });
  await new Promise((r) => wss.on("listening", r));
  const actual = (wss.address() as AddressInfo).port;
  const fake: FakePi = {
    url: `ws://127.0.0.1:${actual}/ws`,
    port: actual,
    connections: 0,
    hellos: [],
    frames: [],
    sockets: new Set(),
    close: () =>
      new Promise((r) => {
        for (const s of fake.sockets) s.terminate();
        wss.close(() => r());
      }),
  };
  wss.on("connection", (ws) => {
    fake.connections++;
    fake.sockets.add(ws);
    ws.on("close", () => fake.sockets.delete(ws));
    let helloSeen = false;
    ws.on("message", (d) => {
      const f = JSON.parse(d.toString()) as Record<string, unknown>;
      if (!helloSeen) {
        helloSeen = true;
        fake.hellos.push(f);
        onHello(ws, f);
        return;
      }
      fake.frames.push(f);
      onFrame(ws, f);
    });
  });
  return fake;
}

const welcome = (features: string[] = ["dev_role"]) => JSON.stringify({ type: "welcome", protocol: 1, sessionId: "s", device: "devcore", features });
const NOTE = { kind: "preference", text: "Kullanıcı çay sever." };

function assertNoToken(d: DevSide): void {
  assert.ok(!d.logs.join("\n").includes(DEV_TOKEN), "token in a log line");
  const f = join(d.stateDir, DROPPED_WRITES_FILE);
  if (existsSync(f)) assert.ok(!readFileSync(f, "utf8").includes(DEV_TOKEN), "token in dropped-writes");
}

// ---------------------------------------------------------------------------
// Without settings / without a link

test("not configured: no connection, every write and notification dropped as not_configured with its full content", async () => {
  const d = devSide(undefined);
  d.link.start();
  assert.equal(d.link.state, "not_configured");
  assert.equal(d.link.connected, false);
  assert.deepEqual(await d.link.forward("memory_note", NOTE), { status: "dropped", reason: "not_configured" });
  assert.deepEqual(await d.link.notify({ title: "Yedek alınamadı", body: "ayrıntı" }), { status: "dropped", reason: "not_configured" });
  assert.deepEqual(d.records(), [
    { ts: 42, kind: "memory_note", payload: NOTE, reason: "not_configured" },
    { ts: 42, kind: "notify", payload: { title: "Yedek alınamadı", body: "ayrıntı" }, reason: "not_configured" },
  ]);
  // One warning per drop, kind and reason only.
  assert.ok(d.logs.every((l) => !l.includes("çay")));
  await d.link.close();
  await d.link.flush();
  assert.deepEqual(d.events, []);
});

test("Pi unreachable: the link stays down and retries; a write is dropped at once as no_link (no queue, no resend)", async () => {
  // A port that was just free: nothing listens there.
  const probe = await fakePi(() => {});
  const url = probe.url;
  await probe.close();
  const d = devSide({ url, token: DEV_TOKEN });
  d.link.start();
  await until(() => d.link.state === "down", "down");
  const t0 = Date.now();
  assert.deepEqual(await d.link.forward("dev_note", { op: "status", file: "turns", key: "k", status: "fixed" }), { status: "dropped", reason: "no_link" });
  assert.ok(Date.now() - t0 < 500, "dropped without waiting");
  assert.equal(d.records().length, 1);
  assert.equal(d.records()[0]?.reason, "no_link");
  // "Pi not reachable" is logged once, not on every retry.
  await sleep(200);
  assert.equal(d.logs.filter((l) => l.includes("Pi not reachable")).length, 1);
  await d.link.close();
  assert.equal(d.link.state, "closed");
  assertNoToken(d);
});

// ---------------------------------------------------------------------------
// Against a real Pi Core server

test("up: writes and notifications reach the Pi's stores with origin dev; the Pi's ok:false is dropped with its code and reason", async () => {
  const p = await piCore();
  const phoneFrames: ServerFrame[] = [];
  const ph = await phone(p.url, phoneFrames);
  const d = devSide({ url: p.url, token: DEV_TOKEN });
  try {
    d.link.start();
    await until(() => d.link.connected, "link up");
    assert.deepEqual(d.events, [true]);
    assert.ok(d.logs.some((l) => /development Core link: up \(127\.0\.0\.1:\d+\)/.test(l)));

    assert.deepEqual(await d.link.forward("memory_note", NOTE), { status: "forwarded" });
    const entries = await p.memory.entries();
    assert.equal(entries.length, 1);
    assert.equal(entries[0]?.source.origin, "dev");

    // The same note again: the Pi refuses it (duplicate) -> kept with reason + detail.
    assert.deepEqual(await d.link.forward("memory_note", NOTE), { status: "dropped", reason: "rejected", detail: "duplicate" });
    assert.deepEqual(await d.link.forward("memory_forget", { ids: ["m-0a0b0c"] }), { status: "dropped", reason: "unknown_item" });
    assert.deepEqual(await d.link.forward("memory_update", { x: 1 }), { status: "dropped", reason: "unsupported" });
    assert.deepEqual(
      d.records().map((r) => [r.kind, r.reason, r.detail]),
      [
        ["memory_note", "rejected", "duplicate"],
        ["memory_forget", "unknown_item", undefined],
        ["memory_update", "unsupported", undefined],
      ],
    );
    assert.deepEqual(d.records()[0]?.payload, NOTE);

    // A notification: the phone sees it with one [dev] prefix.
    assert.deepEqual(await d.link.notify({ title: "whisper-svc yanıt vermiyor", body: "geliştirme", key: "service:whisper-svc" }), { status: "forwarded" });
    await until(() => phoneFrames.some((f) => f.type === "notification"), "phone notification");
    const n = phoneFrames.find((f) => f.type === "notification");
    assert.ok(n?.type === "notification" && n.item.title === "[dev] whisper-svc yanıt vermiyor" && n.item.origin === "dev");

    // The hello carried role dev, client core and the version; never logged.
    assertNoToken(d);
    assert.ok(!p.logs.join("\n").includes(DEV_TOKEN));
  } finally {
    ph.close();
    await d.link.close();
    await p.server.close();
  }
});

test("refused: a wrong token (4401) or a Pi without dev_role is not retried in a tight loop; writes drop as no_link", async () => {
  const p = await piCore({ token: "another-token-0123456789abcdef" });
  const d = devSide({ url: p.url, token: DEV_TOKEN });
  try {
    d.link.start();
    await until(() => d.link.state === "refused", "refused");
    await sleep(300); // retryMinMs is 20 ms: a normal retry would have run many times by now
    assert.equal(d.link.state, "refused");
    assert.equal(p.logs.filter((l) => l.includes("refused") || l.includes("unauthorized")).length <= 1, true);
    assert.deepEqual(await d.link.forward("memory_note", NOTE), { status: "dropped", reason: "no_link" });
    assert.equal(d.logs.filter((l) => l.includes("refused the link")).length, 1);
    assertNoToken(d);
  } finally {
    await d.link.close();
    await p.server.close();
  }

  // A Pi whose link is off (CORE_DEV_ROLE_DEVICES set, source missing): 4401 as well.
  const off = await piCore({ enabled: false });
  const d2 = devSide({ url: off.url, token: DEV_TOKEN });
  try {
    d2.link.start();
    await until(() => d2.link.state === "refused", "refused (off)");
  } finally {
    await d2.link.close();
    await off.server.close();
  }

  // A welcome without dev_role (an older Pi that ignores role): closed, slow retry, never "up".
  const fake = await fakePi((ws) => ws.send(welcome(["notifications"])));
  const d3 = devSide({ url: fake.url, token: DEV_TOKEN });
  try {
    d3.link.start();
    await until(() => d3.link.state === "refused", "refused (no dev_role)");
    await sleep(200);
    assert.equal(fake.connections, 1);
    assert.deepEqual(d3.events, []);
    assert.deepEqual(fake.hellos[0], { type: "hello", protocol: 1, token: DEV_TOKEN, client: "core", clientVersion: "0.2.61", role: "dev" });
  } finally {
    await d3.link.close();
    await fake.close();
  }
});

// ---------------------------------------------------------------------------
// Edge cases against a scripted Pi

test("timeout, busy, too large and the local pending cap each drop the write with its reason", async () => {
  // Answers: "busy-*" ids get error busy, "slow-*" nothing, the rest ok.
  const fake = await fakePi(
    (ws) => ws.send(welcome()),
    (ws, f) => {
      const id = String((f.payload as { text?: string } | undefined)?.text ?? "");
      if (id.startsWith("busy")) ws.send(JSON.stringify({ type: "error", id: f.id, code: "busy", message: "slow down" }));
      else if (id.startsWith("slow")) return;
      else ws.send(JSON.stringify({ type: "dev_write_result", id: f.id, ok: true }));
    },
  );
  const d = devSide({ url: fake.url, token: DEV_TOKEN }, { resultTimeoutMs: 150 });
  try {
    d.link.start();
    await until(() => d.link.connected, "up");
    assert.deepEqual(await d.link.forward("memory_note", { kind: "fact", text: "ok-1" }), { status: "forwarded" });
    assert.deepEqual(await d.link.forward("memory_note", { kind: "fact", text: "busy-1" }), { status: "dropped", reason: "busy" });
    assert.deepEqual(await d.link.forward("memory_note", { kind: "fact", text: "slow-1" }), { status: "dropped", reason: "timeout" });
    const big = { kind: "fact", text: "x".repeat(MAX_DEV_FRAME_BYTES) };
    assert.deepEqual(await d.link.forward("memory_note", big), { status: "dropped", reason: "too_large" });
    assert.equal(fake.frames.some((f) => (f.payload as { text?: string }).text === big.text), false, "never sent");

    // More than DEV_LINK_MAX_PENDING waiting at once: the extra one is busy right away.
    const many = Array.from({ length: DEV_LINK_MAX_PENDING + 1 }, (_, i) => d.link.forward("memory_note", { kind: "fact", text: `slow-${i}` }));
    const outs = await Promise.all(many);
    assert.equal(outs.filter((o) => o.status === "dropped" && o.reason === "busy").length, 1);
    assert.equal(outs.filter((o) => o.status === "dropped" && o.reason === "timeout").length, DEV_LINK_MAX_PENDING);
    // Every drop is a record: nothing lost silently.
    assert.equal(d.records().length, 3 + DEV_LINK_MAX_PENDING + 1);
    assert.equal(d.link.connected, true);
  } finally {
    await d.link.close();
    await fake.close();
  }
});

test("disconnect: pending writes drop as disconnected; the link comes back with backoff and the band follows (false, true)", async () => {
  const fake = await fakePi((ws) => ws.send(welcome()));
  const d = devSide({ url: fake.url, token: DEV_TOKEN });
  d.link.start();
  await until(() => d.link.connected, "up");
  const pending = d.link.forward("memory_note", NOTE);
  await until(() => fake.frames.length === 1, "frame at the Pi");
  const port = fake.port;
  await fake.close();
  assert.deepEqual(await pending, { status: "dropped", reason: "disconnected" });
  await until(() => d.link.state === "down", "down");
  assert.deepEqual(d.events, [true, false]);
  // The Pi comes back on the same port: the link reconnects by itself.
  const again = await fakePi((ws) => ws.send(welcome()), () => {}, port);
  try {
    await until(() => d.link.connected, "up again");
    assert.deepEqual(d.events, [true, false, true]);
    // Nothing was resent.
    assert.equal(again.frames.length, 0);
  } finally {
    await d.link.close();
    await again.close();
  }
  assert.equal(d.records().length, 1);
  assert.equal(d.records()[0]?.reason, "disconnected");
});

test("no welcome in time: the attempt is ended and retried (not refused)", async () => {
  const fake = await fakePi(() => {});
  const d = devSide({ url: fake.url, token: DEV_TOKEN }, { connectTimeoutMs: 100, retryMinMs: 50 });
  try {
    d.link.start();
    await until(() => fake.connections >= 2, "a second attempt");
    assert.notEqual(d.link.state, "refused");
  } finally {
    await d.link.close();
    await fake.close();
  }
});

test("shutdown: close() gives results in flight a grace, flush() drops the rest as shutdown; later writes are dropped too", async () => {
  const fake = await fakePi((ws) => ws.send(welcome()));
  const d = devSide({ url: fake.url, token: DEV_TOKEN }, { closeGraceMs: 100, resultTimeoutMs: 10_000 });
  d.link.start();
  await until(() => d.link.connected, "up");
  const pending = d.link.forward("memory_note", NOTE);
  const t0 = Date.now();
  await d.link.close();
  assert.ok(Date.now() - t0 < 2000);
  assert.deepEqual(await pending, { status: "dropped", reason: "shutdown" });
  assert.equal(d.link.state, "closed");
  assert.deepEqual(await d.link.forward("dev_note", { op: "status", file: "tools", key: "k", status: "ignored" }), { status: "dropped", reason: "shutdown" });
  await sleep(100);
  assert.equal(fake.connections, 1, "no reconnect after close");
  assert.deepEqual(
    d.records().map((r) => r.reason),
    ["shutdown", "shutdown"],
  );
  await fake.close();

  // flush() alone (close() did not run): pending dropped at once.
  const fake2 = await fakePi((ws) => ws.send(welcome()));
  const d2 = devSide({ url: fake2.url, token: DEV_TOKEN }, { resultTimeoutMs: 10_000 });
  d2.link.start();
  await until(() => d2.link.connected, "up");
  const p2 = d2.link.forward("memory_note", NOTE);
  await d2.link.flush();
  assert.deepEqual(await p2, { status: "dropped", reason: "shutdown" });
  assert.equal(d2.records().length, 1);
  await fake2.close();
});

test("a dead socket without a close is found by the WebSocket ping", async () => {
  // The fake never answers pings: autoPong off on its side.
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0, path: "/ws", autoPong: false });
  await new Promise((r) => wss.on("listening", r));
  wss.on("connection", (ws) => ws.once("message", () => ws.send(welcome())));
  const d = devSide({ url: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}/ws`, token: DEV_TOKEN }, { pingMs: 50 });
  try {
    d.link.start();
    await until(() => d.link.connected, "up");
    await until(() => d.events.includes(false), "down after missing pongs");
  } finally {
    await d.link.close();
    for (const c of wss.clients) c.terminate();
    await new Promise((r) => wss.close(r));
  }
});

// ---------------------------------------------------------------------------
// Notifications

test("devNotifyForwarder: title as stored, key with the source, a re-raise with the same content is not sent again", () => {
  const sent: DevNotifyItem[] = [];
  const link = { notify: (i: DevNotifyItem) => (sent.push(i), Promise.resolve({ status: "forwarded" } as DevWriteOutcome)) };
  const fwd = devNotifyForwarder(link);
  const item = (over: Partial<NotificationItem> = {}): NotificationItem =>
    ({ id: "n-0000000000000001", source: "service", key: "whisper-svc", urgency: "urgent", title: "whisper-svc yanıt vermiyor", body: "", createdAt: "", updatedAt: "", readAt: null, raised: 1, ...over }) as NotificationItem;
  fwd(item({ spoken: "Söylenecek cümle." }), { created: true, renotify: false }); // `spoken` is not sent: the Pi refuses unknown fields
  fwd(item(), { created: false, renotify: false }); // same content: not again
  fwd(item({ body: "3 dakikadır" }), { created: false, renotify: false });
  fwd(item({ body: "3 dakikadır" }), { created: false, renotify: true }); // renotify: again
  fwd(item({ key: undefined, title: "Anahtarsız" }), { created: true, renotify: false });
  fwd(item({ key: undefined, title: "Anahtarsız" }), { created: true, renotify: false });
  assert.deepEqual(sent, [
    { title: "whisper-svc yanıt vermiyor", key: "service:whisper-svc" },
    { title: "whisper-svc yanıt vermiyor", body: "3 dakikadır", key: "service:whisper-svc" },
    { title: "whisper-svc yanıt vermiyor", body: "3 dakikadır", key: "service:whisper-svc" },
    { title: "Anahtarsız" },
    { title: "Anahtarsız" },
  ]);
  const long = devNotifyKey("ha", "k".repeat(200));
  assert.ok(long.length <= MAX_KEY_CHARS && long.startsWith("ha:h-"));
  assert.equal(devNotifyKey("ha", "k".repeat(200)), long);
  assert.ok(DEV_NOTIFY_REMEMBERED_KEYS > 0);
});

test("NotificationCenter onRaised: called after a raise and an update, not for a suppressed key; the item stays in the inbox", async () => {
  const store = new NotificationStore({ dir: join(freshDir(), "notifications"), coalesceMs: 0, retryDelaysMs: [] });
  const calls: Array<[string, boolean, boolean]> = [];
  const suppressed = new Set(["ha:blocked"]);
  const center = new NotificationCenter({
    store,
    logger: quiet,
    titlePrefix: "[dev] ",
    suppressions: { has: async (s: string, k: string) => suppressed.has(`${s}:${k}`), add: async () => true, remove: async () => false, list: async () => [], flush: async () => {} } as never,
    onRaised: (item, how) => {
      calls.push([item.title, how.created, how.renotify]);
      if (item.title === "patlar") throw new Error("boom");
    },
  });
  assert.equal((await center.raise({ source: "ha", key: "a", title: "Kapı açık" })).ok, true);
  assert.equal((await center.raise({ source: "ha", key: "a", title: "Kapı açık", renotify: true })).ok, true);
  assert.equal((await center.raise({ source: "ha", key: "blocked", title: "Gizlenen" })).ok, false);
  assert.equal((await center.raise({ source: "ha", title: "patlar" })).ok, true);
  assert.deepEqual(calls, [
    ["Kapı açık", true, false],
    ["Kapı açık", false, true],
    ["patlar", true, false],
  ]);
  assert.equal((await store.list()).length, 2);
});

test("NotificationCenter + link down: the item stays in the development inbox and the notify is kept as kind notify", async () => {
  const d = devSide(undefined);
  const store = new NotificationStore({ dir: join(freshDir(), "notifications"), coalesceMs: 0, retryDelaysMs: [] });
  const center = new NotificationCenter({ store, logger: quiet, titlePrefix: "[dev] ", onRaised: devNotifyForwarder(d.link) });
  await center.raise({ source: "backup", key: "stale", urgency: "urgent", title: "Yedek eski", body: "2 gün" });
  await d.link.flush();
  assert.equal((await store.list()).length, 1);
  assert.deepEqual(d.records(), [{ ts: 42, kind: "notify", payload: { title: "Yedek eski", body: "2 gün", key: "backup:stale" }, reason: "not_configured" }]);
});

// ---------------------------------------------------------------------------
// The band frame

test("server devLink: dev_link after welcome and on every change; absent (role prod) = no frame", async () => {
  const listeners = new Set<(c: boolean) => void>();
  let connected = false;
  const mk = (withLink: boolean) =>
    createCoreServer({
      tokens: loadDeviceTokens({ DEVICE_TOKEN_PHONE: PHONE_TOKEN }),
      logger: quiet,
      features: ["dev_core"],
      ...(withLink
        ? {
            devLink: {
              get connected() {
                return connected;
              },
              subscribe: (l: (c: boolean) => void) => (listeners.add(l), () => listeners.delete(l)),
            },
          }
        : {}),
      createSession: (info) => ({ info, handle: async () => {}, drop: async () => {}, close: async () => {} }) as unknown as Session,
    });
  const s = mk(true);
  const { port } = await s.listen(0, "127.0.0.1");
  const frames: ServerFrame[] = [];
  const ws = await phone(`ws://127.0.0.1:${port}/ws`, frames);
  try {
    await until(() => frames.some((f) => f.type === "dev_link"), "dev_link");
    assert.deepEqual(frames.find((f) => f.type === "dev_link"), { type: "dev_link", connected: false });
    connected = true;
    listeners.forEach((l) => l(true));
    await until(() => frames.filter((f) => f.type === "dev_link").length === 2, "second dev_link");
    assert.deepEqual(frames.filter((f) => f.type === "dev_link").at(-1), { type: "dev_link", connected: true });
  } finally {
    ws.close();
    await s.close();
  }
  assert.equal(listeners.size, 0, "unsubscribed on close");

  const prod = mk(false);
  const p = await prod.listen(0, "127.0.0.1");
  const f2: ServerFrame[] = [];
  const ws2 = await phone(`ws://127.0.0.1:${p.port}/ws`, f2);
  await sleep(50);
  assert.equal(f2.some((f) => f.type === "dev_link"), false);
  ws2.close();
  await prod.close();
});

test("DroppedWriteSink.flush also waits for a drop queued while it waited (a late raise at shutdown)", async () => {
  const d = devSide(undefined);
  const first = d.link.notify({ title: "ilk" });
  let late: Promise<DevWriteOutcome> | undefined;
  void first.then(() => {
    late = d.link.notify({ title: "geç" });
  });
  await d.link.flush();
  assert.ok(late, "the late drop was queued during the flush");
  assert.deepEqual(
    d.records().map((r) => (r.payload as { title: string }).title),
    ["ilk", "geç"],
  );
});
