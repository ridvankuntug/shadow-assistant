/**
 * HTTP + WebSocket server: `GET /health`, `POST /device/state` (T11, see
 * `handleDeviceState`), `GET` / `POST /device/push` (T60, `handleDevicePush`) and `/device/health` (T101, `handleDeviceHealth`),
 * `POST /device/prove` (T104, `handleDeviceProve`; no auth),
 * the `/ws` endpoint and, when configured, the agent
 * channel `/agent` (T13.1, agent-channel.ts) on the plain listeners only.
 *
 * Listeners (docs/13 §4.2, T11.6): `listen` binds the first plain listener
 * (`http`), `listenPlain` further plain addresses with the same routes, and
 * `listenTls` the optional TLS listener: `/ws`, `GET /health` and the UI's
 * static files only (no `/device/…` route, never `/agent`), with the Origin
 * rule on `/ws` (`originAllowed`). Every listener shares the same sessions,
 * auth and shutdown.
 *
 * `GET /health` has no auth; its `inbox` counts (T7.w.4, for the tray) are
 * added only for requests from a loopback address.
 *
 * Authentication: the first frame must be `hello` with a valid device token
 * within HELLO_TIMEOUT_MS; otherwise `{"type":"error","code":"unauthorized"}`
 * is sent and the socket is closed with 4401. With no device tokens configured
 * every connection is refused.
 *
 * `hello.role` (T21.3, docs/13 §7.7): absent = a normal client; `"dev"` = the
 * development Core's write link, checked by `CoreServerOptions.devRole`
 * (dev-role.ts) and served by a `DevLinkSession` instead of a `Session`: it
 * gets `welcome` only (no `state`, `services`, `pc`, no broadcast) and is not
 * in the broadcast set; any other role is `bad_request` + 4400. A device of
 * CORE_DEV_ROLE_DEVICES without `role` is refused (4401), and its bearer token
 * does not work on `POST /device/state` (401).
 *
 * Turn handover (T79.3, docs/02 §Turn handover): a session whose socket is lost
 * while work is pending is detached, not closed. The next accepted `hello` of
 * the same device (the name bound to the token, nothing the client declares) is
 * bound to it. An older socket that still looks open is probed first; a live
 * one (a second tab) keeps its session.
 */
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { Duplex } from "node:stream";
import { WebSocketServer, type RawData, type WebSocket } from "ws";
import { AGENT_PATH, MAX_AGENT_FRAME_BYTES, type AgentChannel } from "./agent-channel.js";
import { authenticate, parseProofRequest, prove, type DeviceTokens } from "./auth.js";
import { DEV_ROLE, devRoleRefusalText, type DevLinkSession, type DevRole, type ListenerKind } from "./dev-role.js";
import {
  MAX_DEVICE_STATE_BYTES,
  parseDeviceStateBody,
  type CaseBatteryReading,
} from "./device-state.js";
import {
  CLOSE_PROTOCOL_ERROR,
  CLOSE_UNAUTHORIZED,
  MAX_DEV_FRAME_BYTES,
  MAX_FRAME_BYTES,
  PROTOCOL_VERSION,
  parseClientFrame,
  type ClientFrame,
  type ProtocolFeature,
  type ServerFrame,
  type ServiceHealth,
} from "./protocol.js";
import { HEALTH_BODY_TIMEOUT_MS, MAX_HEALTH_BYTES, type HealthAnswer, type HealthEndpoint } from "./health/route.js";
import { originAllowed, tlsOrigins, TLS_MIN_VERSION } from "./listeners.js";
import type { PcSnapshot } from "./pc-state.js";
import type { Logger, Session, SessionInfo } from "./session.js";
import { createStaticHandler } from "./static-files.js";
import { readCoreVersion, versionBaseDiffers } from "./version.js";
import type { WakewordStore } from "./wakeword.js";
import { probe, watchLiveness } from "./ws-liveness.js";

export const HELLO_TIMEOUT_MS = 5_000;

/** Longest close reason echoed into the log (a peer's reason is up to 123 bytes, untrusted). */
const CLOSE_REASON_LOG_CHARS = 64;

/**
 * The tail of a device socket's "disconnected" log line (T79.1): close code, the peer's reason
 * (quoted, so control characters cannot forge log lines), who closed it and how long it lived.
 * 1006 is what `ws` reports when the TCP connection ended without a close frame (network drop,
 * the phone's OS cutting the socket); otherwise the side that sent the first close frame.
 * `serverCause` names why this side ended it when no close frame says so (T79.5: a dead peer).
 */
export function describeSocketClose(code: number, reason: string, byServer: boolean, lifetimeMs: number, serverCause?: string): string {
  const parts = [`code ${code}`];
  if (reason !== "") parts.push(`reason ${JSON.stringify(reason.slice(0, CLOSE_REASON_LOG_CHARS))}`);
  parts.push(byServer ? `closed by server${serverCause ? ` (${serverCause})` : ""}` : code === 1006 ? "connection lost without a close frame" : "closed by client");
  parts.push(`after ${Math.max(0, Math.round(lifetimeMs / 1000))} s`);
  return parts.join(", ");
}

export interface CoreServerOptions {
  tokens: DeviceTokens;
  /** `checkpoint(seq)` pings the socket; its pong comes back as `Session.delivered(seq)` (T79.3). */
  createSession: (info: SessionInfo, send: (frame: ServerFrame) => void, checkpoint: (seq: number) => void) => Session;
  logger: Logger;
  helloTimeoutMs?: number;
  /** Interval of the liveness checks on client sockets; default LIVENESS_INTERVAL_MS (ws-liveness.ts). */
  livenessIntervalMs?: number;
  /** How long a `hello` waits for an older socket of the device (T79.3); default TAKEOVER_PROBE_MS (ws-liveness.ts). */
  takeoverProbeMs?: number;
  /** Optional capabilities advertised in `welcome.features`; absent = the field is left out. */
  features?: readonly ProtocolFeature[];
  /**
   * Version for GET /health. Default: `readCoreVersion` over `process.env` (env `CORE_VERSION`,
   * else the repo-root VERSION file, else a dev value), resolved when the server is created,
   * i.e. after `loadDotEnv()` in `main()`, so a `.env` override counts.
   */
  version?: string;
  /** Extra fields for GET /health (e.g. which services are enabled). */
  health?: () => Record<string, unknown>;
  /**
   * Counts for GET /health `inbox` (e.g. `{ dev: 3, notifications: 1, notificationsUnavailable: false, pc: 2 }`),
   * sent **only** to loopback requests (the tray on the same machine): numbers and flags, no titles.
   * Remote callers get the body without `inbox`.
   */
  inbox?: () => Record<string, number | boolean>;
  /** Development badge count (T7.w.4): every change goes to every authenticated socket as `dev_count`. */
  devCount?: DevCountSource;
  /** PC permission badge count (T17.2): every change goes to every authenticated socket as `pc_permissions_count`. */
  pcPermissionsCount?: DevCountSource;
  /**
   * Service health source (HealthMonitor). Authenticated clients get the
   * current list right after `welcome` + `state` and every change as a
   * `services` frame.
   */
  serviceHealth?: ServiceHealthSource;
  /** Store of `POST /device/state` readings; absent = the route answers 404 like any unknown path. */
  deviceState?: DeviceStateSink;
  /** The "Hey Shadow" model, personal head and switch (T42): sent as `wakeword_profile` after `welcome` and on every change. Absent = no frame. */
  wakeword?: Pick<WakewordStore, "head" | "model" | "whileSpeaking" | "subscribe">;
  /** Registration of phones for push notifications (T60); absent (not configured) = `/device/push` answers 404. */
  push?: PushEndpoint;
  /** Health data of the phone (T101, docs/21 D5); absent (role dev) = `/device/health` answers 404. */
  healthData?: HealthEndpoint;
  /** Body timeout of the device routes; default DEVICE_STATE_BODY_TIMEOUT_MS, for health data HEALTH_BODY_TIMEOUT_MS. */
  deviceStateBodyTimeoutMs?: number;
  /** Clock for the reading time checks of `POST /device/state`. */
  now?: () => number;
  /**
   * The agent channel (T13.1). Absent = `/agent` answers 404 like any unknown
   * path. Served on the plain listeners only, never on the TLS listener.
   */
  agent?: AgentChannel;
  /**
   * The PC state (T13.4, docs/13 §2.4; PcStateTracker). Present = every
   * authenticated socket gets a `pc` frame after `welcome` + `state` (+
   * `services`) and on every change of `state` (a change of the desktop flags
   * alone sends nothing). Absent (no agent channel) = no `pc` frame at all.
   */
  pcState?: PcStateSource;
  /**
   * The development Core's write link (T21.3, dev-role.ts). Absent = every
   * `hello.role:"dev"` is refused and no device is a write-link device.
   */
  devRole?: Pick<DevRole, "isDevDevice" | "refusal" | "open">;
  /**
   * Role dev only (T21.4, dev-link.ts): the link to the Pi. Present = every
   * authenticated socket gets `dev_link {connected}` after `welcome` + `state`
   * (+ `services`, `pc`) and on every change. Absent (role prod) = no frame.
   */
  devLink?: DevLinkStatusSource;
}

type ClientHello = Extract<ClientFrame, { type: "hello" }>;

/** One client socket with a session bound to it (T79.3). */
interface BoundSocket {
  readonly session: Session;
  /** Whether the peer answers now; false also when the socket closes meanwhile. */
  probe(): Promise<boolean>;
  /** Drops a silent socket at once; its session is detached (or closed) before this returns. */
  terminate(): void;
}

/** Probe rounds per `hello`: the second one is for a socket that resumed the session during the first. */
const MAX_PROBE_ROUNDS = 2;
/** Frames kept while a `hello` waits for the probe; a client sends a handful (lists, prefs). */
const MAX_EARLY_FRAMES = 200;

export interface DevLinkStatusSource {
  readonly connected: boolean;
  subscribe(listener: (connected: boolean) => void): () => void;
}

export interface PcStateSource {
  snapshot(): PcSnapshot;
  subscribe(listener: (snapshot: PcSnapshot) => void): () => void;
}

export interface DeviceStateSink {
  recordCaseBattery(device: string, reading: CaseBatteryReading): Promise<{ stored: boolean }>;
}

export const DEVICE_STATE_PATH = "/device/state";

export interface PushEndpoint {
  /** The answer to GET: what the phone needs, never the message key. */
  status(device: string): object;
  /** false = unusable body. */
  register(device: string, body: unknown): Promise<boolean>;
}

export const DEVICE_PUSH_PATH = "/device/push";
/** Largest accepted `POST /device/push` body. */
export const MAX_DEVICE_PUSH_BYTES = 4096;

export const DEVICE_HEALTH_PATH = "/device/health";

export const DEVICE_PROVE_PATH = "/device/prove";
/** Largest accepted `POST /device/prove` body; anybody may send one. */
export const MAX_DEVICE_PROVE_BYTES = 1024;

export interface DevCountSource {
  subscribe(listener: (open: number) => void): () => void;
}

/**
 * Whether a socket's peer address is the local machine: `127.0.0.1`, `::1`
 * or the IPv4-mapped `::ffff:127.0.0.1` (a server bound to `::`). Nothing
 * else counts (no `X-Forwarded-For`, no other 127.x address).
 */
export function isLoopbackAddress(address: string | undefined): boolean {
  return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
}

export interface ServiceHealthSource {
  snapshot(): ServiceHealth[] | undefined;
  subscribe(listener: (items: ServiceHealth[]) => void): () => void;
}

export interface TlsListenOptions {
  host: string;
  /** CORE_TLS_HOSTNAME: its origin is allowed on `/ws` next to the IP's. */
  hostname?: string;
  port: number;
  /** PEM certificate (chain) and private key; the key is kept in memory only. */
  cert: Buffer;
  key: Buffer;
  /** Folder of the built UI served as static files. */
  uiDir: string;
  /** CORE_UI_FRAME_ORIGIN: the one origin that may frame the UI; absent = none. Never an allowed `/ws` origin. */
  frameOrigin?: string;
}

export interface CoreServer {
  /** The first plain listener (`listen`). */
  http: Server;
  wss: WebSocketServer;
  /** Binds the first plain listener. */
  listen(port: number, host: string): Promise<{ port: number }>;
  /** Binds one more plain listener with the same routes (e.g. 127.0.0.1 next to the LAN address). */
  listenPlain(port: number, host: string): Promise<{ port: number }>;
  /** Binds the TLS listener (UI files, `/ws` with the Origin rule, `/health`). */
  listenTls(opts: TlsListenOptions): Promise<{ port: number; origin: string; origins: string[] }>;
  close(): Promise<void>;
  /**
   * Shutdown's last chance (T79.3): ends every session now, so answers no socket got are raised to the
   * inbox before this returns, also when the time ran out before `close()`. After `close()` a no-op.
   */
  handOver(): void;
}

/**
 * Upgrade paths per listener kind. `/agent` (T13.1) is routed before these sets, on the plain
 * listeners only and only with `CoreServerOptions.agent` (docs/13 §4.1: never on TLS).
 */
export const PLAIN_UPGRADE_PATHS: ReadonlySet<string> = new Set(["/ws"]);
export const TLS_UPGRADE_PATHS: ReadonlySet<string> = new Set(["/ws"]);

/**
 * T21.6: the error for a listener whose address is taken (EADDRINUSE), naming the address, the
 * likely cause and the setting to change. `setting` is the variable that sets this listener's port.
 * Other listen errors are returned as they are. The Core's `main` logs the message as `fatal:`
 * and exits with code 1 (nothing has been served yet).
 */
export function listenError(err: unknown, host: string, port: number, setting: string): unknown {
  if ((err as NodeJS.ErrnoException | undefined)?.code !== "EADDRINUSE") return err;
  const address = host.includes(":") ? `[${host}]:${port}` : `${host}:${port}`;
  const e = new Error(
    `cannot listen on ${address}: the address is already in use (EADDRINUSE). Most likely another Shadow Core is ` +
      `already running there (a second development Core, or one started by hand or by run-core.ps1); ` +
      `stop it, or set another port with ${setting}.`,
    { cause: err },
  );
  return Object.assign(e, { code: "EADDRINUSE" });
}

/** The port setting named by `listenError` for the plain listeners. */
const PLAIN_PORT_SETTING = "CORE_PORT (the tray's development Core: SHADOW_DEV_CORE_PORT, the same as agent.json dev.port)";

function listenOn(server: Server, port: number, host: string, setting = PLAIN_PORT_SETTING): Promise<{ port: number }> {
  return new Promise((resolve, reject) => {
    const onError = (err: unknown): void => reject(listenError(err, host, port, setting));
    server.once("error", onError);
    server.listen(port, host, () => {
      server.off("error", onError);
      const addr = server.address();
      resolve({ port: typeof addr === "object" && addr ? addr.port : port });
    });
  });
}

/**
 * Answers a refused upgrade and closes the socket once the answer is out (a
 * TLS socket destroyed right after write() would drop the pending record).
 */
function refuseUpgrade(socket: Duplex, status: string): void {
  // Upgrade sockets have no error listener of Node's or ws's here: a peer reset during the
  // answer must not become an unhandled 'error' (process crash).
  socket.on("error", () => socket.destroy());
  socket.once("finish", () => socket.destroy());
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

function rawByteLength(data: RawData): number {
  if (Buffer.isBuffer(data)) return data.length;
  if (Array.isArray(data)) return data.reduce((n, b) => n + b.length, 0);
  return data.byteLength;
}

function rawToString(data: RawData): string {
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  return Buffer.from(data).toString("utf8");
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "Content-Type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

/**
 * Error answer sent before the request body was (fully) read: the connection
 * is closed after the response instead of draining an unread, possibly large
 * body to keep it alive.
 */
function refuse(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  sendJson(res, status, body, { Connection: "close", ...headers });
}

/** The bearer token of the `Authorization` header, or undefined. The query string is never looked at. */
export function bearerToken(header: string | undefined): string | undefined {
  const m = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(header ?? "");
  return m ? m[1] : undefined;
}

/** `application/json`, with or without parameters (`; charset=utf-8`). */
function isJsonContentType(header: string | undefined): boolean {
  return ((header ?? "").split(";")[0] ?? "").trim().toLowerCase() === "application/json";
}

/** Longest time the body of a `POST /device/state` may take to arrive. */
export const DEVICE_STATE_BODY_TIMEOUT_MS = 10_000;

type BodyRead = { ok: true; body: Buffer } | { ok: false; reason: "too_large" | "aborted" };

/**
 * Reads at most `limit` bytes of the body. Stops reading as soon as the body
 * turns out to be larger (`too_large`); a stream error, a connection closed
 * before the end or a body slower than `timeoutMs` is `aborted`.
 */
function readBodyLimited(req: IncomingMessage, limit: number, timeoutMs: number): Promise<BodyRead> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const timer = setTimeout(() => finish({ ok: false, reason: "aborted" }), timeoutMs);
    const finish = (v: BodyRead) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onAbort);
      req.off("close", onAbort);
      if (!v.ok) req.pause();
      resolve(v);
    };
    const onData = (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) finish({ ok: false, reason: "too_large" });
      else chunks.push(chunk);
    };
    const onEnd = () => finish({ ok: true, body: Buffer.concat(chunks) });
    const onAbort = () => finish({ ok: false, reason: "aborted" });
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onAbort);
    req.on("close", onAbort);
  });
}

export function createCoreServer(opts: CoreServerOptions): CoreServer {
  const now = opts.now ?? Date.now;
  const version = opts.version ?? readCoreVersion({ env: process.env });

  /** The device of a valid `Authorization: Bearer` header, or null. A write-link device (T21.3) is never one. */
  const deviceOf = (req: IncomingMessage): string | null => {
    const token = bearerToken(req.headers.authorization);
    const device = token !== undefined && opts.tokens.digests.size > 0 ? authenticate(opts.tokens, token) : null;
    return device !== null && opts.devRole?.isDevDevice(device) ? null : device;
  };

  /**
   * `POST /device/state` (docs/02-core-protocol.md, "Device state"). Order:
   * method (405) → bearer token from the header, before any body byte is
   * read (401) → content type (415) → size, declared or counted (413) → JSON
   * and fields (400) → store → 204. The device name comes from the token,
   * never from the body; the token is never logged.
   */
  async function handleDeviceState(req: IncomingMessage, res: ServerResponse, sink: DeviceStateSink): Promise<void> {
    if (req.method !== "POST") {
      refuse(res, 405, { error: "method_not_allowed" }, { Allow: "POST" });
      return;
    }
    const device = deviceOf(req);
    if (!device) {
      opts.logger.warn("[shadow-core] rejected device state: invalid device token");
      refuse(res, 401, { error: "unauthorized" });
      return;
    }
    const body = await readJsonBody(req, res, MAX_DEVICE_STATE_BYTES);
    if (!body) return;
    const parsed = parseDeviceStateBody(body.value, now());
    if (!parsed.ok) {
      sendJson(res, 400, { error: "bad_request", message: parsed.message });
      return;
    }
    try {
      const r = await sink.recordCaseBattery(device, parsed.caseBattery);
      opts.logger.info(
        `[shadow-core] device '${device}' case battery ${r.stored ? "stored" : "ignored (older than the stored reading)"}`,
      );
    } catch (err) {
      opts.logger.warn(`[shadow-core] device '${device}' state not stored: ${(err as Error)?.name ?? "error"}`);
      sendJson(res, 500, { error: "internal" });
      return;
    }
    res.writeHead(204);
    res.end();
  }

  /** A JSON body of at most `limit` bytes (415, 413, 400); undefined when it answered or dropped the connection. */
  async function readJsonBody(req: IncomingMessage, res: ServerResponse, limit: number, timeoutMs = DEVICE_STATE_BODY_TIMEOUT_MS): Promise<{ value: unknown } | undefined> {
    if (!isJsonContentType(req.headers["content-type"])) {
      refuse(res, 415, { error: "unsupported_media_type" });
      return undefined;
    }
    const declared = req.headers["content-length"];
    if (declared !== undefined && Number(declared) > limit) {
      refuse(res, 413, { error: "payload_too_large" });
      return undefined;
    }
    const read = await readBodyLimited(req, limit, opts.deviceStateBodyTimeoutMs ?? timeoutMs);
    if (!read.ok) {
      if (read.reason === "too_large") refuse(res, 413, { error: "payload_too_large" });
      // Client gone, broken or too slow: no answer, drop the connection.
      else req.socket.destroy();
      return undefined;
    }
    try {
      return { value: JSON.parse(read.body.toString("utf8")) };
    } catch {
      sendJson(res, 400, { error: "bad_request", message: "body is not valid JSON" });
      return undefined;
    }
  }

  /**
   * `/device/push` (T60, docs/02 "Push notifications"), checked in the order of `/device/state`. GET: the
   * Firebase client values and the id of the key the Core has for this device. POST: the phone's
   * FCM token and message key. The device comes from the token; no value of a body is logged.
   */
  async function handleDevicePush(req: IncomingMessage, res: ServerResponse, push: PushEndpoint): Promise<void> {
    if (req.method !== "GET" && req.method !== "POST") {
      refuse(res, 405, { error: "method_not_allowed" }, { Allow: "GET, POST" });
      return;
    }
    const device = deviceOf(req);
    if (!device) {
      opts.logger.warn("[shadow-core] rejected push registration: invalid device token");
      refuse(res, 401, { error: "unauthorized" });
      return;
    }
    if (req.method === "GET") {
      sendJson(res, 200, push.status(device), { "Cache-Control": "no-store" });
      return;
    }
    const body = await readJsonBody(req, res, MAX_DEVICE_PUSH_BYTES);
    if (!body) return;
    if (!(await push.register(device, body.value))) {
      sendJson(res, 400, { error: "bad_request", message: "token, keyId and key are required" });
      return;
    }
    opts.logger.info(`[shadow-core] device '${device}' registered for push notifications`);
    res.writeHead(204);
    res.end();
  }

  /**
   * `/device/health` (T101, docs/21 D5): GET = what to send, POST = one type's records. Method and token
   * as `/device/state`, then who may (403) and the rate (429), both before the body is read.
   */
  async function handleDeviceHealth(req: IncomingMessage, res: ServerResponse, health: HealthEndpoint): Promise<void> {
    if (req.method !== "GET" && req.method !== "POST") {
      refuse(res, 405, { error: "method_not_allowed" }, { Allow: "GET, POST" });
      return;
    }
    const device = deviceOf(req);
    if (!device) {
      opts.logger.warn("[shadow-core] rejected health data: invalid device token");
      refuse(res, 401, { error: "unauthorized" });
      return;
    }
    const entered = health.enter(device, req.method === "POST");
    if ("status" in entered) {
      refuse(res, entered.status, entered.body, entered.retryAfter === undefined ? {} : { "Retry-After": String(entered.retryAfter) });
      return;
    }
    try {
      let answer: HealthAnswer;
      if (req.method === "GET") answer = health.status();
      else {
        const body = await readJsonBody(req, res, MAX_HEALTH_BYTES, HEALTH_BODY_TIMEOUT_MS);
        if (!body) return;
        answer = await health.upload(device, body.value);
      }
      sendJson(res, answer.status, answer.body, { "Cache-Control": "no-store" });
    } finally {
      entered.release();
    }
  }

  /**
   * `POST /device/prove` (T104, docs/22): shows a phone that this Core knows its token, before the phone sends
   * it. No bearer token: the phone does not trust the address yet. Only who knows a token gets a signature.
   */
  async function handleDeviceProve(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== "POST") {
      refuse(res, 405, { error: "method_not_allowed" }, { Allow: "POST" });
      return;
    }
    const body = await readJsonBody(req, res, MAX_DEVICE_PROVE_BYTES);
    if (!body) return;
    const asked = parseProofRequest(body.value);
    if (!asked) {
      sendJson(res, 400, { error: "bad_request", message: "nonce and mac must be 64 lower-case hex digits" });
      return;
    }
    const proof = prove(opts.tokens, asked);
    if (!proof || opts.devRole?.isDevDevice(proof.device)) {
      opts.logger.warn("[shadow-core] rejected proof request: no device token matches");
      // `service` tells the phone that a Core answered and its token is wrong, not that something else is here.
      sendJson(res, 401, { error: "unauthorized", service: "core" }, { "Cache-Control": "no-store" });
      return;
    }
    sendJson(res, 200, { service: "core", mac: proof.mac }, { "Cache-Control": "no-store" });
  }

  /** The device route of `path`, when it is served. */
  const deviceRoute = (path: string | undefined): ((req: IncomingMessage, res: ServerResponse) => Promise<void>) | undefined => {
    const { deviceState, push, healthData } = opts;
    if (path === DEVICE_PROVE_PATH) return handleDeviceProve;
    if (path === DEVICE_STATE_PATH && deviceState) return (req, res) => handleDeviceState(req, res, deviceState);
    if (path === DEVICE_PUSH_PATH && push) return (req, res) => handleDevicePush(req, res, push);
    if (path === DEVICE_HEALTH_PATH && healthData) return (req, res) => handleDeviceHealth(req, res, healthData);
    return undefined;
  };

  /** `GET /health`; true when it answered. */
  const serveHealth = (req: IncomingMessage, res: ServerResponse, path: string | undefined): boolean => {
    if (req.method !== "GET" || path !== "/health") return false;
    const inbox = opts.inbox && isLoopbackAddress(req.socket.remoteAddress) ? { inbox: opts.inbox() } : {};
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: "ok", service: "core", version, ...(opts.health?.() ?? {}), ...inbox }));
    return true;
  };

  const onRequest = (req: IncomingMessage, res: ServerResponse) => {
    const path = (req.url ?? "/").split("?")[0];
    const route = deviceRoute(path);
    if (route) {
      route(req, res).catch(() => {
        if (!res.headersSent) refuse(res, 500, { error: "internal" });
        else res.destroy();
      });
      return;
    }
    if (serveHealth(req, res, path)) return;
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "not_found" }));
  };
  /** Every listener, for close(). */
  const servers: Server[] = [];
  const createPlain = (): Server => {
    const server = createServer(onRequest);
    // `Expect: 100-continue`: Node would ask for the body at once; for the
    // device paths the token is checked first, so an unauthenticated
    // client is answered 401 without being invited to send its body
    // (DEVICE_PROVE_PATH has no token, its body is the question).
    server.on("checkContinue", (req: IncomingMessage, res: ServerResponse) => {
      const path = (req.url ?? "/").split("?")[0];
      const refuseFirst = deviceRoute(path) !== undefined && (req.method !== "POST" || (path !== DEVICE_PROVE_PATH && !deviceOf(req)));
      if (!refuseFirst) res.writeContinue();
      onRequest(req, res);
    });
    server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      if (opts.agent && agentWss && (req.url ?? "/").split("?")[0] === AGENT_PATH) onAgentUpgrade(req, socket, head, opts.agent, agentWss);
      else onUpgrade(req, socket, head, PLAIN_UPGRADE_PATHS, "plain");
    });
    servers.push(server);
    return server;
  };

  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES });
  /** The agent's own server: its frame limit is larger (docs/13 §1.1). */
  const agentWss = opts.agent ? new WebSocketServer({ noServer: true, maxPayload: MAX_AGENT_FRAME_BYTES }) : undefined;
  /** Open sessions (also write-link sessions); close() waits for their records to be flushed. */
  const sessions = new Set<{ close(reason: string): Promise<void> }>();
  /** Client sockets with a session (T79.3). A session is bound to at most one. */
  const bound = new Set<BoundSocket>();
  /** Sessions without a socket that a `hello` of their device may resume (T79.3); they are in `sessions` too. */
  const detached = new Set<Session>();
  /** The kind of listener each `/ws` upgrade came in on (T21.3: role dev only on a plain one). */
  const listenerOf = new WeakMap<IncomingMessage, ListenerKind>();
  /** Set by close(): no new upgrades or sessions are accepted from then on. */
  let shuttingDown = false;
  /** Senders of authenticated sockets (service health broadcasts). */
  const authed = new Set<(frame: ServerFrame) => void>();
  const unsubscribeHealth = opts.serviceHealth?.subscribe((items) => {
    for (const send of authed) send({ type: "services", items });
  });
  // Clients that do not know `dev_count` ignore it (docs/02 §Development).
  const unsubscribeDev = opts.devCount?.subscribe((open) => {
    for (const send of authed) send({ type: "dev_count", open });
  });
  // Same for the PC permission badge (docs/02 §PC permissions); no sound, no notification.
  const unsubscribePc = opts.pcPermissionsCount?.subscribe((unseen) => {
    for (const send of authed) send({ type: "pc_permissions_count", unseen });
  });
  // The PC state (docs/13 §2.4): `state`, `since` and game mode (T91); a change of the other flags alone is not sent.
  const pcFrame = (snap: PcSnapshot): ServerFrame => ({
    type: "pc",
    state: snap.state,
    since: snap.since,
    ...(snap.pc?.gameMode ? { gameMode: true as const } : {}),
  });
  const pcKey = (snap: PcSnapshot) => `${snap.state}|${snap.pc?.gameMode === true}`;
  let lastPc = opts.pcState ? pcKey(opts.pcState.snapshot()) : undefined;
  const unsubscribePcState = opts.pcState?.subscribe((snap) => {
    if (pcKey(snap) === lastPc) return;
    lastPc = pcKey(snap);
    for (const send of authed) send(pcFrame(snap));
  });
  // Role dev (T21.4): the "[dev] Pi'ye ulaşılamıyor" band follows the link.
  const unsubscribeDevLink = opts.devLink?.subscribe((connected) => {
    for (const send of authed) send({ type: "dev_link", connected });
  });

  const { wakeword } = opts;
  const wakewordProfile = (w: NonNullable<typeof wakeword>): ServerFrame => ({
    type: "wakeword_profile",
    head: w.head,
    model: w.model?.info ?? null,
    whileSpeaking: w.whileSpeaking,
  });
  const unsubscribeWakeword = wakeword?.subscribe(() => {
    for (const send of authed) send(wakewordProfile(wakeword));
  });

  /**
   * WebSocket upgrade on any listener: only the listener's own paths; with
   * `origins` (the TLS listener) the Origin rule is checked before the
   * handshake (403), so a foreign page never reaches the hello frame.
   */
  const onUpgrade = (
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    paths: ReadonlySet<string>,
    listener: ListenerKind,
    origins?: readonly string[],
  ) => {
    const path = (req.url ?? "/").split("?")[0] ?? "";
    if (shuttingDown) {
      refuseUpgrade(socket, "503 Service Unavailable");
      return;
    }
    if (!paths.has(path)) {
      refuseUpgrade(socket, "404 Not Found");
      return;
    }
    if (origins !== undefined && !originAllowed(req.headers.origin, origins)) {
      // The value itself is not logged: it is client-controlled.
      opts.logger.warn("[shadow-core] refused /ws on the TLS listener: Origin is not the listener's own");
      refuseUpgrade(socket, "403 Forbidden");
      return;
    }
    listenerOf.set(req, listener);
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
  };

  /**
   * `/agent` on a plain listener (docs/13 §1.2): the source address and the
   * absence of an `Origin` header are checked before the upgrade (403);
   * the token and protocol after it, in AgentChannel. Neither the address nor
   * any header value is logged.
   */
  const onAgentUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer, agent: AgentChannel, server: WebSocketServer) => {
    if (shuttingDown) {
      refuseUpgrade(socket, "503 Service Unavailable");
      return;
    }
    if (!agent.sourceAllowed(req.socket.remoteAddress)) {
      opts.logger.warn("[shadow-core] refused /agent: source address is not CORE_AGENT_SOURCE");
      refuseUpgrade(socket, "403 Forbidden");
      return;
    }
    if (req.headers.origin !== undefined) {
      opts.logger.warn("[shadow-core] refused /agent: request has an Origin header");
      refuseUpgrade(socket, "403 Forbidden");
      return;
    }
    if (!agent.hasPendingRoom()) {
      opts.logger.warn("[shadow-core] refused /agent: too many connections waiting for agent_hello");
      refuseUpgrade(socket, "503 Service Unavailable");
      return;
    }
    server.handleUpgrade(req, socket, head, (ws) => agent.accept(ws, () => req.socket.bytesRead));
  };

  const http = createPlain();

  wss.on("connection", (ws: WebSocket, req: IncomingMessage) => {
    const send = (frame: ServerFrame) => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(frame));
    };
    const openedAt = now();
    /** Set when this side sends the first close frame, so the close log names the initiator. */
    let closedByServer = false;
    let serverCause: string | undefined;
    /** Stops the liveness checks (T79.5); they run from `welcome` to the close event. */
    let stopLiveness = () => {};
    /** From `welcome` on, for a client socket and for the development Core's write link. */
    const startLiveness = () => {
      stopLiveness = watchLiveness(
        {
          bytesRead: () => req.socket.bytesRead,
          // Not while closing: `ws` ends a socket whose close handshake stays unanswered itself.
          ping: () => {
            if (ws.readyState === ws.OPEN) ws.ping();
          },
          onDead: () => {
            if (ws.readyState !== ws.OPEN) return;
            closedByServer = true;
            serverCause = "no answer to pings";
            // No close handshake with a silent peer; the close event below releases the session as usual.
            ws.terminate();
          },
        },
        opts.livenessIntervalMs,
      );
    };
    const reject = (code: number, frame: ServerFrame) => {
      send(frame);
      closedByServer = true;
      ws.close(code, frame.type === "error" ? frame.code : "closing");
    };

    let session: Session | null = null;
    /** This connection in `bound`, while `session` is set. */
    let self: BoundSocket | null = null;
    /** Frames that came while `hello` waits for the probe of an older socket, in order; undefined = no wait. */
    let early: Array<{ data: RawData; isBinary: boolean }> | undefined;
    let earlyBytes = 0;
    /** Set once the session was given up: nothing more of this socket is handled. */
    let done = false;
    /** The device for the close log (the session may be gone by then). */
    let deviceName: string | undefined;
    /** Set instead of `session` for a `role:"dev"` connection (T21.3). */
    let devLink: DevLinkSession | null = null;
    const helloTimer = setTimeout(
      () => reject(CLOSE_UNAUTHORIZED, { type: "error", code: "unauthorized", message: "hello timeout" }),
      opts.helloTimeoutMs ?? HELLO_TIMEOUT_MS,
    );

    /** Asks the peer to confirm what was sent so far: a ping whose payload comes back in the pong. */
    const checkpoint = (seq: number) => {
      if (ws.readyState === ws.OPEN) ws.ping(String(seq));
    };
    /** T75: the last frame or pong of the peer: a silently dead socket is noticed up to 2 minutes later. */
    let lastHeard = Date.now();
    ws.on("pong", (data: Buffer) => {
      lastHeard = Date.now();
      const payload = data.toString("latin1");
      // The liveness and probe pings have no payload.
      if (session && /^\d{1,15}$/.test(payload)) session.delivered(Number(payload));
    });

    /** Gives the session up, once: from then on this connection cannot reach it, whoever holds it next. */
    const release = (aliveAt = lastHeard) => {
      done = true;
      stopLiveness();
      authed.delete(send);
      if (self) bound.delete(self);
      self = null;
      const s = session;
      session = null;
      if (!s) return;
      void s.drop(aliveAt).finally(() => {
        sessions.delete(s);
        detached.delete(s);
      });
      if (s.detached) detached.add(s);
    };

    /**
     * An accepted `hello`: older sockets of the device with pending work are probed (none: no wait),
     * silent ones dropped, then the newest detached session is resumed or a new one created.
     */
    const bind = async (hello: ClientHello, device: string): Promise<void> => {
      const probed = new Set<BoundSocket>();
      for (let round = 0; round < MAX_PROBE_ROUNDS; round++) {
        const older = [...bound].filter((b) => !probed.has(b) && b.session.info.device === device && b.session.pending);
        if (older.length === 0) break;
        early ??= [];
        await Promise.all(
          older.map(async (b) => {
            probed.add(b);
            if (!(await b.probe())) b.terminate();
          }),
        );
      }
      if (ws.readyState !== ws.OPEN) return; // lost while it waited: nothing was bound to it
      if (shuttingDown) {
        reject(1001, { type: "error", code: "internal", message: "server shutting down" });
        return;
      }
      open(hello, device);
      const waiting = early ?? [];
      early = undefined;
      for (const f of waiting) onMessage(f.data, f.isBinary);
    };

    /** Binds a session to this socket and greets the client. Synchronous: no other `hello` can take the same session. */
    const open = (hello: ClientHello, device: string): void => {
      const client = { client: hello.client, clientVersion: hello.clientVersion };
      const kept = [...detached].filter((s) => s.detached && s.info.device === device).sort((a, b) => b.workAt - a.workAt)[0];
      const bindTo = kept ?? opts.createSession({ sessionId: randomUUID(), device, ...client }, send, checkpoint);
      session = bindTo;
      deviceName = device;
      self = {
        session: bindTo,
        probe: () =>
          probe(
            {
              bytesRead: () => req.socket.bytesRead,
              ping: () => ws.ping(),
              isOpen: () => ws.readyState === ws.OPEN && !done,
            },
            opts.takeoverProbeMs,
          ),
        terminate: () => {
          if (done) return;
          closedByServer = true;
          serverCause = "no answer to a ping, the device connected again";
          ws.terminate();
          release();
        },
      };
      bound.add(self);
      const sessionId = bindTo.info.sessionId;
      opts.logger.info(`[shadow-core] device '${device}' connected (session ${sessionId}${hello.pageStart ? `, page: ${hello.pageStart}` : ""})`);
      send({
        type: "welcome",
        protocol: PROTOCOL_VERSION,
        sessionId,
        device,
        ...(opts.features && opts.features.length > 0 ? { features: [...opts.features] } : {}),
        version,
        // M3 (docs/13 §6.1): another X.Y is accepted, only flagged; patch numbers are never compared.
        ...(versionBaseDiffers(version, hello.clientVersion) ? { warnings: ["version_base" as const] } : {}),
      });
      if (kept) {
        detached.delete(kept);
        kept.resume(client, send, checkpoint); // sends the state itself
      } else {
        sessions.add(bindTo);
        send({ type: "state", state: "idle" });
      }
      const items = opts.serviceHealth?.snapshot();
      if (items) send({ type: "services", items });
      if (opts.pcState) send(pcFrame(opts.pcState.snapshot()));
      if (opts.devLink) send({ type: "dev_link", connected: opts.devLink.connected });
      if (wakeword) send(wakewordProfile(wakeword));
      authed.add(send);
      startLiveness();
    };

    const onMessage = (data: RawData, isBinary: boolean): void => {
      lastHeard = Date.now();
      if (done) return;
      if (early) {
        early.push({ data, isBinary });
        earlyBytes += rawByteLength(data);
        // Together no more than one frame may hold; the wait is only seconds long.
        if (earlyBytes > MAX_FRAME_BYTES || early.length > MAX_EARLY_FRAMES) {
          early.length = 0;
          done = true;
          closedByServer = true;
          ws.close(1009, "too much before welcome");
        }
        return;
      }
      if (devLink) {
        // The write link (T21.3): small text frames only. Nothing more is taken once it is closing
        // (frames already in the socket's buffer after a 1009 are dropped, never applied).
        if (ws.readyState !== ws.OPEN || devLink.isClosed) return;
        if (rawByteLength(data) > MAX_DEV_FRAME_BYTES) {
          opts.logger.warn(`[shadow-core] dev link (device '${devLink.info.device}'): frame over ${MAX_DEV_FRAME_BYTES} bytes; closing`);
          void devLink.close();
          closedByServer = true;
          ws.close(1009, "frame too large");
          return;
        }
        if (isBinary) devLink.receiveBinary();
        else devLink.receive(rawToString(data));
        return;
      }
      if (isBinary) {
        if (!session) {
          clearTimeout(helloTimer);
          reject(CLOSE_UNAUTHORIZED, { type: "error", code: "unauthorized", message: "hello required" });
        } else send({ type: "error", code: "bad_request", message: "binary frames are not supported" });
        return;
      }
      const parsed = parseClientFrame(rawToString(data));

      if (!session) {
        clearTimeout(helloTimer);
        if (!parsed.ok || parsed.frame.type !== "hello") {
          reject(CLOSE_UNAUTHORIZED, { type: "error", code: "unauthorized", message: "hello required" });
          return;
        }
        if (shuttingDown) {
          // Upgraded before close() began; refuse instead of opening a session close() won't wait for.
          reject(1001, { type: "error", code: "internal", message: "server shutting down" });
          return;
        }
        const hello = parsed.frame;
        const device = opts.tokens.digests.size > 0 ? authenticate(opts.tokens, hello.token) : null;
        if (!device) {
          opts.logger.warn("[shadow-core] rejected connection: invalid device token");
          reject(CLOSE_UNAUTHORIZED, { type: "error", code: "unauthorized", message: "invalid token" });
          return;
        }
        if (hello.protocol !== PROTOCOL_VERSION) {
          reject(CLOSE_PROTOCOL_ERROR, {
            type: "error",
            code: "bad_request",
            message: `unsupported protocol ${hello.protocol}; server speaks ${PROTOCOL_VERSION}`,
          });
          return;
        }
        if (hello.role !== undefined && hello.role !== DEV_ROLE) {
          reject(CLOSE_PROTOCOL_ERROR, { type: "error", code: "bad_request", message: "unknown role" });
          return;
        }
        if (hello.role === DEV_ROLE) {
          // Same answer whichever check failed; the log names it (no address, no token).
          const refused = opts.devRole ? opts.devRole.refusal(device, req.socket.remoteAddress, listenerOf.get(req) ?? "tls") : "off";
          if (refused !== undefined || !opts.devRole) {
            opts.logger.warn(`[shadow-core] refused role dev for device '${device}': ${devRoleRefusalText(refused ?? "off")}`);
            reject(CLOSE_UNAUTHORIZED, { type: "error", code: "unauthorized", message: "role dev not allowed" });
            return;
          }
          const sessionId = randomUUID();
          const link = opts.devRole.open({ sessionId, device, client: hello.client, clientVersion: hello.clientVersion }, send);
          devLink = link;
          sessions.add(link);
          opts.logger.info(`[shadow-core] device '${device}' connected as the development Core's write link (session ${sessionId})`);
          // `welcome` only: no state, services or pc frame, and not in `authed` (no broadcast reaches it).
          send({
            type: "welcome",
            protocol: PROTOCOL_VERSION,
            sessionId,
            device,
            ...(opts.features && opts.features.length > 0 ? { features: [...opts.features] } : {}),
            version,
            ...(versionBaseDiffers(version, hello.clientVersion) ? { warnings: ["version_base" as const] } : {}),
          });
          startLiveness();
          return;
        }
        if (opts.devRole?.isDevDevice(device)) {
          opts.logger.warn(`[shadow-core] refused device '${device}' as a normal client: it is in CORE_DEV_ROLE_DEVICES (role dev only)`);
          reject(CLOSE_UNAUTHORIZED, { type: "error", code: "unauthorized", message: "this device connects only with role dev" });
          return;
        }
        // Without an older socket to probe this runs to its end synchronously.
        bind(hello, device).catch((err: Error) => {
          opts.logger.warn(`[shadow-core] hello failed: ${err.message}`);
          reject(1011, { type: "error", code: "internal", message: "internal error" });
        });
        return;
      }

      if (!parsed.ok) {
        send(
          parsed.id === undefined
            ? { type: "error", code: "bad_request", message: parsed.message }
            : { type: "error", id: parsed.id, code: "bad_request", message: parsed.message },
        );
        return;
      }
      // Not awaited: a confirm_response must be handled while a turn is running.
      const current = session;
      current.handle(parsed.frame).catch((err: Error) => {
        opts.logger.warn(`[shadow-core] frame handling failed: ${err.message}`);
        send({ type: "error", code: "internal", message: "internal error" });
      });
    };
    ws.on("message", onMessage);

    ws.on("close", (code: number, reason: Buffer) => {
      clearTimeout(helloTimer);
      // close() sends 1001 to every client; shuttingDown is set before that.
      const how = describeSocketClose(code, reason.toString("utf8"), closedByServer || shuttingDown, now() - openedAt, serverCause);
      if (devLink) {
        const l = devLink;
        opts.logger.info(`[shadow-core] device '${l.info.device}' (write link) disconnected (${how})`);
        void l.close().finally(() => sessions.delete(l));
      }
      if (deviceName !== undefined) opts.logger.info(`[shadow-core] device '${deviceName}' disconnected (${how})`);
      // Without a close frame (1006) the peer may have been gone since its last sign of life.
      release(code === 1006 ? lastHeard : Date.now());
    });
    ws.on("error", (err) => {
      // A bad incoming frame (ws codes WS_ERR_*, e.g. over maxPayload): ws itself closes with
      // 1009/1002 and the close event may report 1006, which would otherwise read as a network drop.
      // A failed write (EPIPE and the like) is not ours to claim: the link is already gone.
      if ((err as NodeJS.ErrnoException).code?.startsWith("WS_ERR_")) closedByServer = true;
      opts.logger.warn(`[shadow-core] socket error: ${err.message}`);
    });
  });

  return {
    http,
    wss,
    listen(port, host) {
      return listenOn(http, port, host);
    },
    listenPlain(port, host) {
      return listenOn(createPlain(), port, host);
    },
    async listenTls(t) {
      const files = createStaticHandler(t.uiDir, t.frameOrigin);
      /** Set once bound (the port may be 0 in tests); no upgrade is accepted before. */
      const bound: { origins?: string[] } = {};
      const server = createHttpsServer({ cert: t.cert, key: t.key, minVersion: TLS_MIN_VERSION }, (req, res) => {
        const path = (req.url ?? "/").split("?")[0];
        if (serveHealth(req, res, path)) return;
        files(req, res).catch(() => {
          if (!res.headersSent) res.writeHead(500).end();
          else res.destroy();
        });
      });
      server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
        if (bound.origins === undefined) refuseUpgrade(socket, "503 Service Unavailable");
        else onUpgrade(req, socket, head, TLS_UPGRADE_PATHS, "tls", bound.origins);
      });
      servers.push(server);
      const { port } = await listenOn(server, t.port, t.host, "CORE_TLS_PORT");
      const origins = tlsOrigins(t.host, port, t.hostname);
      bound.origins = origins;
      return { port, origin: origins[0] as string, origins: [...origins] };
    },
    handOver() {
      shuttingDown = true;
      for (const s of sessions) void s.close("server_shutdown").catch(() => {});
    },
    async close() {
      shuttingDown = true;
      unsubscribeHealth?.();
      unsubscribeDev?.();
      unsubscribePc?.();
      unsubscribePcState?.();
      unsubscribeDevLink?.();
      unsubscribeWakeword?.();
      authed.clear();
      opts.agent?.close();
      for (const client of wss.clients) client.close(1001, "server shutting down");
      await Promise.all([...sessions].map((s) => s.close("server_shutdown").catch(() => {})));
      // Peers that never answered the close handshake would keep http.close() waiting.
      for (const client of wss.clients) client.terminate();
      for (const client of agentWss?.clients ?? []) client.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      if (agentWss) await new Promise<void>((resolve) => agentWss.close(() => resolve()));
      // A listener that never bound (listen failed or was not called) has nothing to close.
      await Promise.all(servers.map((s) => (s.listening ? new Promise<void>((resolve) => s.close(() => resolve())) : undefined)));
    },
  };
}
