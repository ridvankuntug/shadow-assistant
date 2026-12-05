/**
 * The development Core's side of the write link to the Pi (docs/13 §7.7, M7,
 * K10a; T21.1, T21.3, T21.4). Role dev only: a role-prod Core never builds it.
 *
 * A role-dev Core never writes memory or dev-notes itself (dev-writes.ts). This
 * `DevWriteSink` sends each such write as `dev_write`, and each of its own
 * notifications as `dev_notify`, over one `/ws` client connection to the Pi
 * Core's plain LAN listener, with its own device token and `hello.role:"dev"`
 * (Pi side: dev-role.ts; wire contract: docs/02 "Development Core link").
 *
 * Settings (environment / `.env`; read once at startup, `loadDevLinkConfig`):
 * - `SHADOW_DEV_PI_URL`: `ws://<host>:<port>/ws`, plain only (`wss://`, a
 *   user/password, a query or a fragment, another path are refused: the Pi
 *   takes the link on a plain listener only);
 * - `SHADOW_DEV_PI_TOKEN`: the development Core's device token on the Pi (its
 *   `DEVICE_TOKEN_<NAME>` there, listed in the Pi's `CORE_DEV_ROLE_DEVICES`),
 *   at least 16 characters.
 * Missing or invalid: no connection; every write is dropped with
 * `reason:"not_configured"` and one warning is logged at startup (setting
 * names only). The token value never reaches a log line, an error text or the
 * dropped-writes file.
 *
 * M7 (decision (b)): when the Pi does not take a write it is **dropped**: its
 * full content is appended to `dev/dropped-writes.jsonl` (`DroppedWriteSink`)
 * with the reason (dev-writes.ts `DevWriteDropReason`), the write's producer
 * is told (`{status:"dropped"}`), and nothing is ever resent. There is no
 * queue: a write while the link is not up is dropped at once (`no_link`). A
 * write the Pi answers `ok:false` is kept the same way (`reason` = its code,
 * `detail` = its reason), so no loss is silent. `timeout`, `disconnected` and
 * `shutdown` mean the result did not come: the Pi may still have applied it.
 *
 * Link management:
 * - connect, then `hello`; the link is **up** only after a `welcome` that lists
 *   `dev_role`. A `welcome` without it, an `error` before `welcome` or a close
 *   4400 / 4401 count as **refused**: the next attempt waits
 *   `refusedRetryMs` (5 min), so a wrong token is never pressed in a loop;
 * - any other failure (refused connection, no answer within `connectTimeoutMs`,
 *   a drop) retries with a doubling delay from `retryMinMs` to `retryMaxMs`;
 *   the delay starts over only after the link stayed up `stableMs`;
 * - while up, a WebSocket ping every `pingMs`; no pong by the next one
 *   terminates the socket (a Pi that vanished without a close);
 * - each write waits at most `resultTimeoutMs` for its `dev_write_result`; at
 *   most `maxPending` (the Pi's own queue limit) wait at once, beyond that
 *   `busy`; a frame over 64 KiB is never sent (`too_large`), since the Pi
 *   would close the link for it and every other pending write would drop.
 * Link state changes are logged once each (address `host:port`, never the
 * token) and announced to `subscribe` listeners (the UI band, server.ts
 * `dev_link`).
 */
import { createHash } from "node:crypto";
import { WebSocket } from "ws";
import { DroppedWriteSink, type DevWriteDropReason, type DevWriteOutcome, type DevWriteSink, type DroppedKind } from "./dev-writes.js";
import { MAX_KEY_CHARS, type NotificationItem } from "./notifications.js";
import { MAX_DEV_FRAME_BYTES, PROTOCOL_VERSION, type DevWriteErrorCode, type DevWriteKind } from "./protocol.js";

export const DEV_PI_URL_ENV = "SHADOW_DEV_PI_URL";
export const DEV_PI_TOKEN_ENV = "SHADOW_DEV_PI_TOKEN";
/** Same floor as DEVICE_TOKEN_<NAME> (auth.ts): the Pi ignores a shorter token. */
export const DEV_PI_TOKEN_MIN = 16;

export const DEV_LINK_RESULT_TIMEOUT_MS = 10_000;
export const DEV_LINK_CONNECT_TIMEOUT_MS = 10_000;
export const DEV_LINK_RETRY_MIN_MS = 1_000;
export const DEV_LINK_RETRY_MAX_MS = 60_000;
export const DEV_LINK_REFUSED_RETRY_MS = 5 * 60_000;
export const DEV_LINK_STABLE_MS = 30_000;
export const DEV_LINK_PING_MS = 30_000;
/** The Pi's DEV_QUEUE_MAX (dev-role.ts): more waiting here would only be answered `busy`. */
export const DEV_LINK_MAX_PENDING = 32;
/** `close()`: how long results still in flight are awaited before they are dropped (`shutdown`). */
export const DEV_LINK_CLOSE_GRACE_MS = 1_000;

const PI_CODES: ReadonlySet<string> = new Set<DevWriteErrorCode>(["bad_request", "rejected", "unknown_item", "unsupported", "unavailable", "internal"]);
/** A Pi `reason` is copied into `detail` only when it looks like one of its short codes. */
const DETAIL_RE = /^[a-z][a-z0-9_]{0,39}$/;

// ---------------------------------------------------------------------------
// Settings

export interface DevLinkConfig {
  /** `ws://host:port/ws`, checked. */
  url: string;
  /** Never logged. */
  token: string;
}

/**
 * Reads SHADOW_DEV_PI_URL and SHADOW_DEV_PI_TOKEN. Both unset: no config and
 * one warning (role dev without a link). One missing or invalid: no config and
 * a warning naming the setting; the values are never echoed (a token pasted
 * into the URL must not reach the log).
 */
export function loadDevLinkConfig(env: NodeJS.ProcessEnv): { config?: DevLinkConfig; warning?: string } {
  const rawUrl = env[DEV_PI_URL_ENV]?.trim() ?? "";
  const token = env[DEV_PI_TOKEN_ENV]?.trim() ?? "";
  const off = "the development Core's link to the Pi is off: memory, dev-notes writes and notifications are kept in dev/dropped-writes.jsonl";
  if (rawUrl === "" && token === "") return { warning: `${DEV_PI_URL_ENV} / ${DEV_PI_TOKEN_ENV} not set; ${off}` };
  if (rawUrl === "") return { warning: `${DEV_PI_URL_ENV} not set; ${off}` };
  if (!isLinkUrl(rawUrl)) return { warning: `${DEV_PI_URL_ENV} is not ws://<host>:<port>/ws (plain, no user, query or fragment); ${off}` };
  if (token.length < DEV_PI_TOKEN_MIN) {
    return { warning: `${DEV_PI_TOKEN_ENV} ${token === "" ? "not set" : `shorter than ${DEV_PI_TOKEN_MIN} characters`}; ${off}` };
  }
  return { config: { url: new URL(rawUrl).href, token } };
}

function isLinkUrl(raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  return u.protocol === "ws:" && u.hostname !== "" && u.username === "" && u.password === "" && u.search === "" && u.hash === "" && u.pathname === "/ws";
}

/** `host:port` of the link URL for log lines (no path, nothing else). */
function linkHost(url: string): string {
  const u = new URL(url);
  return u.port ? `${u.hostname}:${u.port}` : u.hostname;
}

// ---------------------------------------------------------------------------
// The sink

/** `item` of a `dev_notify` (docs/02 "Development Core link"): the title without the `[dev]` marker; the Pi adds it. */
export interface DevNotifyItem {
  title: string;
  body?: string;
  key?: string;
}

/**
 * - `not_configured`: no settings (never changes);
 * - `connecting`: an attempt is running (also the first one);
 * - `up`: `welcome` with `dev_role` received;
 * - `down`: unreachable or dropped, a retry is scheduled;
 * - `refused`: the Pi refused the hello or does not take the link, a slow retry is scheduled;
 * - `closed`: `close()` / `flush()` ran.
 */
export type DevLinkState = "not_configured" | "connecting" | "up" | "down" | "refused" | "closed";

export interface DevLinkTimings {
  resultTimeoutMs: number;
  connectTimeoutMs: number;
  retryMinMs: number;
  retryMaxMs: number;
  refusedRetryMs: number;
  stableMs: number;
  pingMs: number;
  maxPending: number;
  closeGraceMs: number;
}

export interface DevLinkSinkOptions {
  config?: DevLinkConfig;
  /** Where dropped writes go (the role-dev `dev/dropped-writes.jsonl`). */
  dropped: DroppedWriteSink;
  log: (level: "info" | "warn", message: string) => void;
  /** `hello.clientVersion`: the Core's version. */
  clientVersion?: string;
  timings?: Partial<DevLinkTimings>;
  now?: () => number;
}

interface Pending {
  kind: DroppedKind;
  payload: unknown;
  timer: ReturnType<typeof setTimeout>;
  settle: (outcome: DevWriteOutcome) => void;
}

const DEFAULT_TIMINGS: DevLinkTimings = {
  resultTimeoutMs: DEV_LINK_RESULT_TIMEOUT_MS,
  connectTimeoutMs: DEV_LINK_CONNECT_TIMEOUT_MS,
  retryMinMs: DEV_LINK_RETRY_MIN_MS,
  retryMaxMs: DEV_LINK_RETRY_MAX_MS,
  refusedRetryMs: DEV_LINK_REFUSED_RETRY_MS,
  stableMs: DEV_LINK_STABLE_MS,
  pingMs: DEV_LINK_PING_MS,
  maxPending: DEV_LINK_MAX_PENDING,
  closeGraceMs: DEV_LINK_CLOSE_GRACE_MS,
};

/** The Pi link (module comment). `start()` once; `close()` / `flush()` at shutdown. */
export class DevLinkSink implements DevWriteSink {
  private readonly t: DevLinkTimings;
  private st: DevLinkState;
  private ws: WebSocket | undefined;
  private readonly pending = new Map<string, Pending>();
  /** `close()` waiting for the pending writes to settle. */
  private drainWaiters: Array<() => void> = [];
  private readonly listeners = new Set<(connected: boolean) => void>();
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private connectTimer: ReturnType<typeof setTimeout> | undefined;
  private pingTimer: ReturnType<typeof setInterval> | undefined;
  private awaitingPong = false;
  /** The current attempt was refused by the Pi (close code / welcome without dev_role / error before welcome). */
  private attemptRefused = false;
  /** Consecutive failed attempts since the link was last stable (backoff exponent). */
  private failures = 0;
  private upSince = 0;
  private seq = 0;
  /** The last state written to the log (a state is logged once, not on every retry). */
  private loggedState: DevLinkState | undefined;

  constructor(private readonly o: DevLinkSinkOptions) {
    this.t = { ...DEFAULT_TIMINGS, ...o.timings };
    this.st = o.config ? "down" : "not_configured";
  }

  get state(): DevLinkState {
    return this.st;
  }

  /** The band's input: true only while the link is up. */
  get connected(): boolean {
    return this.st === "up";
  }

  /** Every change of `connected` (server.ts `dev_link`). Returns the unsubscribe function. */
  subscribe(listener: (connected: boolean) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Opens the first connection (nothing without settings). */
  start(): void {
    if (this.o.config && this.st === "down" && !this.ws && !this.retryTimer) this.connect();
  }

  forward(kind: DevWriteKind, payload: unknown): Promise<DevWriteOutcome> {
    return this.send(kind, payload, (id) => ({ type: "dev_write", id, kind, payload }));
  }

  /** One of the Core's notifications to the Pi (`dev_notify`); dropped as `kind:"notify"` like a write. */
  notify(item: DevNotifyItem): Promise<DevWriteOutcome> {
    return this.send("notify", item, (id) => ({ type: "dev_notify", id, item }));
  }

  /**
   * Shutdown, first step: no new connection, results in flight get up to
   * `closeGraceMs`, the rest is dropped (`shutdown`), the socket is closed.
   */
  async close(): Promise<void> {
    if (this.st !== "closed" && this.st !== "not_configured") {
      this.stopRetry();
      if (this.pending.size > 0) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, this.t.closeGraceMs);
          timer.unref?.();
          this.drainWaiters.push(() => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
      this.shutdownNow();
    }
    await this.o.dropped.flush();
  }

  /**
   * `DevWriteSink.flush` (shutdown, also when `close()` did not run or ran out
   * of time): whatever still waits for a result is dropped now (`shutdown`),
   * then the appends finish. Never rejects.
   */
  async flush(): Promise<void> {
    this.shutdownNow();
    await this.o.dropped.flush();
  }

  // -------------------------------------------------------------------------

  private send(kind: DroppedKind, payload: unknown, frame: (id: string) => Record<string, unknown>): Promise<DevWriteOutcome> {
    if (this.st === "not_configured") return this.drop(kind, payload, "not_configured");
    if (this.st === "closed") return this.drop(kind, payload, "shutdown");
    const ws = this.ws;
    if (this.st !== "up" || !ws || ws.readyState !== WebSocket.OPEN) return this.drop(kind, payload, "no_link");
    if (this.pending.size >= this.t.maxPending) return this.drop(kind, payload, "busy");
    const id = `w-${++this.seq}`;
    let text: string;
    try {
      text = JSON.stringify(frame(id));
    } catch {
      return this.drop(kind, payload, "bad_request");
    }
    if (Buffer.byteLength(text, "utf8") > MAX_DEV_FRAME_BYTES) return this.drop(kind, payload, "too_large");
    return new Promise<DevWriteOutcome>((resolve) => {
      const timer = setTimeout(() => this.settle(id, "timeout"), this.t.resultTimeoutMs);
      timer.unref?.();
      this.pending.set(id, { kind, payload, timer, settle: resolve });
      ws.send(text, (err) => {
        if (err) this.settle(id, "disconnected");
      });
    });
  }

  /** Ends one pending write: `ok` = forwarded, else dropped with `reason` (and the Pi's `detail`). */
  private settle(id: string, result: "ok" | DevWriteDropReason, detail?: string): void {
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    clearTimeout(p.timer);
    if (this.pending.size === 0) for (const w of this.drainWaiters.splice(0)) w();
    if (result === "ok") {
      p.settle({ status: "forwarded" });
      return;
    }
    void this.drop(p.kind, p.payload, result, detail).then(p.settle);
  }

  private drop(kind: DroppedKind, payload: unknown, reason: DevWriteDropReason, detail?: string): Promise<DevWriteOutcome> {
    return this.o.dropped.drop(kind, payload, reason, detail);
  }

  private dropAllPending(reason: DevWriteDropReason): void {
    for (const id of [...this.pending.keys()]) this.settle(id, reason);
  }

  private shutdownNow(): void {
    if (this.st === "not_configured") return;
    this.stopRetry();
    this.dropAllPending("shutdown");
    const ws = this.ws;
    this.ws = undefined;
    this.clearSocketTimers();
    this.setState("closed");
    if (ws) {
      ws.removeAllListeners();
      ws.on("error", () => {});
      try {
        ws.terminate();
      } catch {
        // already gone
      }
    }
  }

  private stopRetry(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
  }

  private clearSocketTimers(): void {
    if (this.connectTimer) clearTimeout(this.connectTimer);
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.connectTimer = undefined;
    this.pingTimer = undefined;
    this.awaitingPong = false;
  }

  private connect(): void {
    const config = this.o.config;
    if (!config || this.st === "closed") return;
    this.retryTimer = undefined;
    this.attemptRefused = false;
    this.setState("connecting");
    let ws: WebSocket;
    try {
      ws = new WebSocket(config.url, { handshakeTimeout: this.t.connectTimeoutMs, maxPayload: MAX_DEV_FRAME_BYTES, perMessageDeflate: false });
    } catch {
      this.scheduleRetry();
      return;
    }
    this.ws = ws;
    // Connect + welcome within connectTimeoutMs, or the attempt fails.
    this.connectTimer = setTimeout(() => {
      if (this.ws === ws && this.st === "connecting") ws.terminate();
    }, this.t.connectTimeoutMs);
    this.connectTimer.unref?.();
    ws.on("open", () => {
      const hello = {
        type: "hello",
        protocol: PROTOCOL_VERSION,
        token: config.token,
        client: "core",
        ...(this.o.clientVersion ? { clientVersion: this.o.clientVersion } : {}),
        role: "dev",
      };
      ws.send(JSON.stringify(hello));
    });
    ws.on("message", (data, isBinary) => {
      if (this.ws !== ws || isBinary) return;
      this.onFrame(ws, data.toString());
    });
    ws.on("pong", () => {
      this.awaitingPong = false;
    });
    // Nothing logged per attempt: `close` follows and the state change is logged once.
    ws.on("error", () => {});
    ws.on("close", (code) => {
      if (this.ws !== ws) return;
      this.onClosed(code);
    });
  }

  private onFrame(ws: WebSocket, raw: string): void {
    let f: Record<string, unknown>;
    try {
      const v: unknown = JSON.parse(raw);
      if (typeof v !== "object" || v === null || Array.isArray(v)) return;
      f = v as Record<string, unknown>;
    } catch {
      return;
    }
    if (this.st === "connecting") {
      if (f.type === "welcome") {
        const features = Array.isArray(f.features) ? f.features : [];
        if (!features.includes("dev_role")) {
          // A Pi without the link on (or an older one): not usable, retry slowly.
          this.attemptRefused = true;
          ws.close(1000);
          return;
        }
        if (this.connectTimer) clearTimeout(this.connectTimer);
        this.connectTimer = undefined;
        this.upSince = (this.o.now ?? Date.now)();
        this.setState("up");
        this.startPing(ws);
      } else if (f.type === "error") {
        // `unauthorized` / `bad_request` before welcome: the Pi closes with 4401 / 4400 next.
        this.attemptRefused = true;
      }
      return;
    }
    if (this.st !== "up") return;
    const id = typeof f.id === "string" ? f.id : undefined;
    if (f.type === "dev_write_result" && id !== undefined) {
      if (f.ok === true) {
        this.settle(id, "ok");
        return;
      }
      const code = typeof f.code === "string" && PI_CODES.has(f.code) ? (f.code as DevWriteErrorCode) : "internal";
      const detail = typeof f.reason === "string" && DETAIL_RE.test(f.reason) ? f.reason : undefined;
      this.settle(id, code, detail);
      return;
    }
    if (f.type === "error" && id !== undefined) {
      // `busy` (rate / queue) or a frame the Pi did not parse.
      this.settle(id, f.code === "busy" ? "busy" : f.code === "bad_request" ? "bad_request" : "internal");
    }
  }

  private startPing(ws: WebSocket): void {
    this.awaitingPong = false;
    this.pingTimer = setInterval(() => {
      if (this.ws !== ws) return;
      if (this.awaitingPong) {
        ws.terminate();
        return;
      }
      this.awaitingPong = true;
      try {
        ws.ping();
      } catch {
        ws.terminate();
      }
    }, this.t.pingMs);
    this.pingTimer.unref?.();
  }

  private onClosed(code: number): void {
    const wasUp = this.st === "up";
    this.ws = undefined;
    this.clearSocketTimers();
    this.dropAllPending("disconnected");
    if (this.st === "closed") return;
    const refused = this.attemptRefused || code === 4400 || code === 4401;
    if (wasUp && (this.o.now ?? Date.now)() - this.upSince >= this.t.stableMs) this.failures = 0;
    this.scheduleRetry(refused);
  }

  private scheduleRetry(refused = false): void {
    if (this.st === "closed") return;
    let delay: number;
    if (refused) {
      delay = this.t.refusedRetryMs;
      this.setState("refused");
    } else {
      delay = Math.min(this.t.retryMaxMs, this.t.retryMinMs * 2 ** Math.min(this.failures, 16));
      this.setState("down");
    }
    this.failures++;
    this.retryTimer = setTimeout(() => this.connect(), delay);
    this.retryTimer.unref?.();
  }

  private setState(next: DevLinkState): void {
    const wasConnected = this.st === "up";
    this.st = next;
    if (next !== "connecting" && next !== this.loggedState) {
      this.loggedState = next;
      const where = this.o.config ? linkHost(this.o.config.url) : "";
      const text: Record<DevLinkState, string> = {
        not_configured: "off (not configured)",
        connecting: "connecting",
        up: `up (${where})`,
        down: `Pi not reachable (${where}); writes are kept in dev/dropped-writes.jsonl, retrying`,
        refused: `the Pi refused the link (${where}): check ${DEV_PI_TOKEN_ENV} and the Pi's CORE_DEV_ROLE_DEVICES / CORE_AGENT_SOURCE; retrying every ${Math.round(this.t.refusedRetryMs / 1000)} s`,
        closed: "closed",
      };
      this.o.log(next === "up" || next === "closed" ? "info" : "warn", `[shadow-core] development Core link: ${text[next]}`);
    }
    if (wasConnected !== (next === "up")) for (const l of this.listeners) l(next === "up");
  }
}

// ---------------------------------------------------------------------------
// Notifications

/** Keys remembered by the notification forwarder (oldest forgotten first). */
export const DEV_NOTIFY_REMEMBERED_KEYS = 500;

/**
 * The Pi `key` of one of the Core's keyed items: `<source>:<key>` (the Pi keeps
 * every link item in one `dev` source, so the producer is part of the key),
 * or `<source>:h-<sha256 prefix>` when that would be over 128 characters.
 */
export function devNotifyKey(source: string, key: string): string {
  const plain = `${source}:${key}`;
  if (plain.length <= MAX_KEY_CHARS) return plain;
  return `${source}:h-${createHash("sha256").update(key).digest("hex").slice(0, 40)}`;
}

/**
 * NotificationCenter `onRaised` in role dev (T21.1): each raised item also goes
 * to the Pi as `dev_notify` (title as stored, i.e. without `[dev]`). A keyed
 * item raised again with the same title and body and without `renotify` is not
 * sent again (producers re-raise open conditions; the Pi already has it, or
 * it was dropped and is not resent). The item stays in this Core's own inbox
 * either way.
 */
export function devNotifyForwarder(
  link: Pick<DevLinkSink, "notify">,
): (item: NotificationItem, how: { created: boolean; renotify: boolean }) => void {
  const last = new Map<string, string>();
  return (item, how) => {
    const key = item.key !== undefined ? devNotifyKey(item.source, item.key) : undefined;
    if (key !== undefined) {
      const fp = JSON.stringify([item.title, item.body]);
      if (!how.created && !how.renotify && last.get(key) === fp) return;
      last.delete(key);
      last.set(key, fp);
      if (last.size > DEV_NOTIFY_REMEMBERED_KEYS) last.delete(last.keys().next().value as string);
    }
    void link.notify({ title: item.title, ...(item.body ? { body: item.body } : {}), ...(key !== undefined ? { key } : {}) });
  };
}
