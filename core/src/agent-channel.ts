/**
 * The agent channel `/agent` (docs/13 §1, T13.1): the PC service's one
 * outbound WebSocket to the Core. This module owns its configuration, its
 * frames and the per-connection logic; server.ts routes the upgrade here.
 *
 * Who may connect (docs/13 §1.2), in this order, all before a session exists:
 * 1. Source address before the upgrade (server.ts, `sourceAllowed`): exactly
 *    `CORE_AGENT_SOURCE` (one IPv4 address, also in its IPv4-mapped IPv6
 *    form); no `Origin` header. Otherwise `403` and no upgrade. Only the plain
 *    listeners route `/agent`; the TLS listener never does.
 * 2. `agent_hello` within 5 s with a token equal to `CORE_AGENT_TOKEN`
 *    (constant time over sha256 digests, like auth.ts). Wrong or late:
 *    `error unauthorized`, close 4401.
 * 3. `agentProtocol` equal to AGENT_PROTOCOL_VERSION, else `error bad_request`,
 *    close 4400 (M3).
 *
 * Configuration (`loadAgentConfig`): the endpoint is on only when both
 * `CORE_AGENT_TOKEN` (at least 32 characters; on the Pi a credstore
 * credential) and `CORE_AGENT_SOURCE` are set and valid. Otherwise `/agent`
 * answers 404 like an unknown path and the start log says why. A bad or
 * partial setting does not stop the Core: the endpoint is optional, and a
 * refusing start would make the Pi updater roll back every release.
 *
 * After the handshake: one agent at a time (a new one replaces the old, 4409
 * `replaced`); the Core pings every 5 s and drops the channel 15 s after the
 * last matching pong; close, socket error and `agent_bye` drop it at once.
 * Every drop turns the PC state (pc-state.ts) to `off`, unless the service
 * announced the development switch (`agent_mode`), which keeps `dev`.
 *
 * Commands (docs/13 §1.7, T14.3/T14.4): `request()` sends one `pc_request`
 * and resolves with the matching `pc_response` of the same connection, or
 * with `timeout` after 10 s, or with `interrupted` when that connection ends
 * first (drop, `agent_bye`, replacement 4409, shutdown). Nothing is retried
 * or queued (§1.5); `interrupted` and `timeout` are produced here only.
 *
 * Core status (docs/13 §1.8, T67): with a `status` source, the current
 * `core_status` frame goes out right after `agent_welcome` and then on every
 * change the source announces (core-status.ts), to the active connection only.
 * A connection never gets the same content (ignoring `checkedAt`) twice in a row.
 *
 * Mirror (docs/13 §7.4, T13.6): `mirror_list_request` and `mirror_get` are
 * answered by the MirrorSource (mirror.ts) with `mirror_list` / `mirror_chunk`,
 * or with `error` and a `mirror_*` code. Answers are async and matched by
 * `requestId` only, so they may arrive out of order.
 *
 * Speech forwarder (docs/13 §5.2, T15.2): `http()` sends one `http_request` and
 * resolves with its `http_response`, or with an error code. Only to an agent
 * whose hello has the `voice` capability (an older service has no forwarder:
 * `unavailable` at once), and not while the PC state is `dev`. One body is
 * written to the socket at a time, so commands and pings wait behind at most
 * one of them, and the pong deadline allows for the time a body needs. Bodies
 * (audio, texts) are never logged.
 *
 * The token is never logged, never echoed and never kept in clear text.
 */
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import type { RawData, WebSocket } from "ws";
import { coreStatusKey, type CoreStatusFrame, type CoreStatusView } from "./core-status.js";
import { MirrorError, type MirrorChunk, type MirrorErrorCode, type MirrorFileEntry, type MirrorSource } from "./mirror.js";
import type { AgentStateReport, PcDesktopState, PcStateTracker } from "./pc-state.js";
import { versionBaseDiffers } from "./version.js";

export const AGENT_PATH = "/agent";
export const AGENT_PROTOCOL_VERSION = 1;
/** docs/13 §1.2; the same floor as install-core.sh's AGENT_TOKEN_MIN. */
export const MIN_AGENT_TOKEN_LENGTH = 32;
/**
 * Longest token compared at all: the credential cap (credentials.ts MAX_CREDENTIAL_BYTES), which is
 * also all install-core.sh set-secret allows for CORE_AGENT_TOKEN.
 */
export const MAX_AGENT_TOKEN_LENGTH = 4096;
/** docs/13 §1.1: a 25 MB speech body in base64 is about 34 MB. */
export const MAX_AGENT_FRAME_BYTES = 40 * 1024 * 1024;
export const AGENT_HELLO_TIMEOUT_MS = 5_000;
export const AGENT_PING_INTERVAL_MS = 5_000;
/** Three missed ping rounds (docs/13 §1.4). */
export const AGENT_PONG_TIMEOUT_MS = 15_000;
/**
 * Sockets past the source check but before a valid hello. Each may buffer up to one
 * MAX_AGENT_FRAME_BYTES frame for at most the hello timeout; the cap bounds that memory.
 * More upgrades get 503 until one settles (the service retries with backoff).
 */
export const MAX_PENDING_AGENTS = 2;
/** After our close frame, a peer that does not finish the close handshake is cut off. */
export const AGENT_CLOSE_GRACE_MS = 1_000;

/** Closes with `code`, and terminates the socket if the peer has not closed within the grace time. */
function closeSocket(ws: WebSocket, code: number, reason: string): void {
  ws.close(code, reason);
  const kill = setTimeout(() => ws.terminate(), AGENT_CLOSE_GRACE_MS);
  kill.unref();
  ws.once("close", () => clearTimeout(kill));
}
export const CLOSE_AGENT_UNAUTHORIZED = 4401;
export const CLOSE_AGENT_PROTOCOL = 4400;
export const CLOSE_AGENT_REPLACED = 4409;
export const AGENT_CAPABILITIES = ["power", "desktop", "voice", "mirror"] as const;
export type AgentCapability = (typeof AGENT_CAPABILITIES)[number];
export const AGENT_BYE_REASONS = ["sleep", "shutdown", "restart", "stopping", "update"] as const;
const MAX_REQUEST_ID_CHARS = 128;
const MAX_VERSION_CHARS = 64;
/** Longest root name looked at; real names are checked by the mirror (`mirror_bad_root`). */
const MAX_MIRROR_ROOT_CHARS = 32;
/** docs/13 §1.7 (docs/11): the Core waits this long for every `pc_request`, then `timeout`, no retry. */
export const AGENT_REQUEST_TIMEOUT_MS = 10_000;
/** docs/13 §5.2: largest request and response body of the speech forwarder (the `audio` limit). */
export const MAX_AGENT_HTTP_BODY_BYTES = 25 * 1024 * 1024;
/** Longest `timeoutMs` the service accepts (SpeechForwarder.MaxTimeout). */
export const MAX_AGENT_HTTP_TIMEOUT_MS = 120_000;
/** The Core waits this much longer than `timeoutMs`, so the service's own `timeout` arrives first. */
export const AGENT_HTTP_GRACE_MS = 5_000;
/**
 * Slowest link a large frame is given time for (bytes per ms, 1 MiB/s): a ping or pong queued
 * behind a frame of N bytes may be N / this late before the channel counts as gone. The service
 * uses the same rate (AgentLink.BulkBytesPerSecond).
 */
export const AGENT_BULK_BYTES_PER_MS = (1024 * 1024) / 1000;
export const AGENT_HTTP_ERRORS = ["unreachable", "timeout", "not_allowed", "too_large", "busy"] as const;
/**
 * The service's codes plus the ones only the Core produces: `unavailable` (no agent, `dev`, or an
 * agent without the forwarder: nothing was sent), `interrupted` (the connection ended),
 * `aborted` (the caller's signal) and `bad_response` (an answer that is not usable).
 */
export type AgentHttpError = (typeof AGENT_HTTP_ERRORS)[number] | "unavailable" | "interrupted" | "aborted" | "bad_response";
const MAX_CONTENT_TYPE_CHARS = 128;

/** One local HTTP request for the PC (docs/13 §5.2); the service's allow-list decides whether it runs. */
export interface AgentHttpRequest {
  service: string;
  method: string;
  /** Path with query. */
  path: string;
  contentType?: string;
  body?: Uint8Array;
  timeoutMs: number;
}

export type AgentHttpResult =
  | { ok: true; status: number; contentType?: string; body: Buffer }
  | { ok: false; error: AgentHttpError };

export const PC_REQUEST_OPS = ["run", "apps", "games"] as const;
export type PcRequestOp = (typeof PC_REQUEST_OPS)[number];
/** Codes the PC side may answer with (docs/11 plus docs/13 §1.7). */
export const PC_RESPONSE_CODES = ["done", "not_found", "locked", "unsupported", "failed", "no_session", "already_locked", "rejected", "no_media"] as const;
/** The PC side's codes plus the two only the Core produces. */
export type PcResponseCode = (typeof PC_RESPONSE_CODES)[number] | "interrupted" | "timeout";

/** One command for the PC (docs/13 §1.7); the channel adds the `requestId`. */
export interface PcRequest {
  op: PcRequestOp;
  /** Required for `run` (a docs/11 action, e.g. `pc_open_app`). */
  action?: string;
  target?: string;
  params?: Record<string, unknown>;
}

/** The answer to one `request()`. */
export interface PcResponse {
  requestId: string;
  ok: boolean;
  code: PcResponseCode;
  data?: unknown;
}

export interface AgentConfig {
  /** sha256 of CORE_AGENT_TOKEN; the clear value is not kept. */
  tokenDigest: Buffer;
  /** CORE_AGENT_SOURCE: one IPv4 address. */
  source: string;
}

export interface AgentConfigResult {
  /** Absent: the endpoint is off. */
  config?: AgentConfig;
  /** Start-log lines; never hold the token. */
  warnings: string[];
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/** Reads CORE_AGENT_TOKEN and CORE_AGENT_SOURCE; any problem leaves the endpoint off with a warning. */
export function loadAgentConfig(env: NodeJS.ProcessEnv): AgentConfigResult {
  const token = env.CORE_AGENT_TOKEN?.trim() ?? "";
  const source = env.CORE_AGENT_SOURCE?.trim() ?? "";
  if (token === "" && source === "") return { warnings: [] };
  const off = (why: string): AgentConfigResult => ({ warnings: [`${why}; /agent stays off`] });
  if (token === "") return off("CORE_AGENT_SOURCE is set but CORE_AGENT_TOKEN is not");
  if (source === "") return off("CORE_AGENT_TOKEN is set but CORE_AGENT_SOURCE is not");
  if (token.length < MIN_AGENT_TOKEN_LENGTH) return off(`CORE_AGENT_TOKEN is shorter than ${MIN_AGENT_TOKEN_LENGTH} characters`);
  if (token.length > MAX_AGENT_TOKEN_LENGTH) return off(`CORE_AGENT_TOKEN is longer than ${MAX_AGENT_TOKEN_LENGTH} characters`);
  // The value is not echoed: the message stays the same whatever was typed.
  if (isIP(source) !== 4 || source === "0.0.0.0") return off("CORE_AGENT_SOURCE must be one IPv4 address (not 0.0.0.0)");
  return { config: { tokenDigest: digest(token), source }, warnings: [] };
}

/** Whether a socket's peer is the configured agent address (plain or IPv4-mapped IPv6 form); headers are never read. */
export function agentSourceAllowed(remoteAddress: string | undefined, source: string): boolean {
  return remoteAddress === source || remoteAddress === `::ffff:${source}`;
}

/** Constant-time token check: both sides are hashed to a fixed length first. */
export function agentTokenMatches(config: AgentConfig, presented: unknown): boolean {
  if (typeof presented !== "string" || presented.length === 0 || presented.length > MAX_AGENT_TOKEN_LENGTH) return false;
  return timingSafeEqual(digest(presented), config.tokenDigest);
}

// ---------------------------------------------------------------- frames

export interface AgentHelloFrame {
  type: "agent_hello";
  /** Unchecked here: the token is compared first, the protocol only afterwards (docs/13 §1.2 order). */
  token: unknown;
  agentProtocol: unknown;
  version?: string;
  capabilities: AgentCapability[];
  /** Null when the hello carried no valid report. */
  state: AgentStateReport | null;
}

export type AgentFrame =
  | AgentHelloFrame
  | { type: "agent_state"; report: AgentStateReport }
  | { type: "pong"; n: number }
  | { type: "agent_bye"; reason: string }
  | { type: "agent_mode"; requestId: string; mode: string }
  | { type: "pc_response"; response: PcResponse }
  | { type: "http_response"; requestId: string; result: AgentHttpResult }
  | { type: "mirror_list_request"; requestId: string; root: string }
  | { type: "mirror_get"; requestId: string; root: string; path: string; offset: number }
  | { type: "ignored" };

export type AgentParseResult = { ok: true; frame: AgentFrame } | { ok: false; message: string; requestId?: string };

export type AgentServerFrame =
  | { type: "agent_welcome"; agentProtocol: number; version: string; role: "prod" | "dev"; warnings?: ["version_base"] }
  | { type: "ping"; n: number }
  | { type: "agent_mode_ack"; requestId: string }
  | { type: "pc_request"; requestId: string; op: PcRequestOp; action?: string; target?: string; params?: Record<string, unknown> }
  | { type: "http_request"; requestId: string; service: string; method: string; path: string; contentType?: string; body?: string; timeoutMs: number }
  | { type: "http_cancel"; requestId: string }
  | CoreStatusFrame
  | { type: "mirror_list"; requestId: string; root: string; files: MirrorFileEntry[] }
  | ({ type: "mirror_chunk"; requestId: string } & MirrorChunk)
  | { type: "error"; requestId?: string; code: "unauthorized" | "bad_request" | "internal" | MirrorErrorCode; message: string };

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function parseDesktop(v: unknown): PcDesktopState | null {
  if (!isObject(v)) return null;
  const { locked, fullscreen, gameMode } = v;
  if (typeof locked !== "boolean" || typeof fullscreen !== "boolean" || typeof gameMode !== "boolean") return null;
  // Optional (T91, T97.3): only a tray and a service that both know them deliver them.
  return {
    locked,
    fullscreen,
    gameMode,
    ...(v.gameModeControl === true ? { gameModeControl: true as const } : {}),
    ...(typeof v.speechContainersLeft === "boolean" ? { speechContainersLeft: v.speechContainersLeft } : {}),
  };
}

/** A state report (docs/13 §1.6); null when `session` or `tray` is invalid. An invalid `pc` is read as null. */
export function parseStateReport(v: unknown): AgentStateReport | null {
  if (!isObject(v)) return null;
  if (v.session !== "none" && v.session !== "active") return null;
  if (typeof v.tray !== "boolean") return null;
  return { session: v.session, tray: v.tray, pc: v.tray ? parseDesktop(v.pc) : null };
}

/** The result in an `http_response`, or why it is not usable (never quotes the frame). */
function parseHttpResult(v: Record<string, unknown>): AgentHttpResult | string {
  if (v.error !== undefined) {
    // A code this Core does not know (a newer service) is still a failed request.
    return typeof v.error === "string"
      ? { ok: false, error: AGENT_HTTP_ERRORS.find((e) => e === v.error) ?? "unreachable" }
      : "error must be a string";
  }
  // 200-599 is what a fetch Response can carry; an interim 1xx is never a final answer.
  if (!Number.isInteger(v.status) || (v.status as number) < 200 || (v.status as number) > 599) return "invalid status";
  if (v.contentType !== undefined && (typeof v.contentType !== "string" || v.contentType.length > MAX_CONTENT_TYPE_CHARS || !/^[\x20-\x7e]*$/.test(v.contentType))) {
    return "invalid contentType";
  }
  const data = v.body ?? "";
  if (typeof data !== "string" || data.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) return "body is not base64";
  const body = Buffer.from(data, "base64");
  if (body.length > MAX_AGENT_HTTP_BODY_BYTES) return "body is too large";
  return { ok: true, status: v.status as number, ...(v.contentType ? { contentType: v.contentType as string } : {}), body };
}

/** Parses one text frame of the agent. Unknown types are `ignored` (docs/13 §1.9). */
export function parseAgentFrame(raw: string): AgentParseResult {
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return { ok: false, message: "frame is not valid JSON" };
  }
  if (!isObject(v) || typeof v.type !== "string") return { ok: false, message: "frame has no type" };
  switch (v.type) {
    case "agent_hello": {
      const capabilities = Array.isArray(v.capabilities)
        ? AGENT_CAPABILITIES.filter((c) => (v.capabilities as unknown[]).includes(c))
        : [];
      const version = typeof v.version === "string" && v.version.length <= MAX_VERSION_CHARS ? v.version : undefined;
      return {
        ok: true,
        frame: { type: "agent_hello", token: v.token, agentProtocol: v.agentProtocol, ...(version ? { version } : {}), capabilities, state: parseStateReport(v.state) },
      };
    }
    case "agent_state": {
      const report = parseStateReport(v);
      return report ? { ok: true, frame: { type: "agent_state", report } } : { ok: false, message: "agent_state: invalid session or tray" };
    }
    case "pong":
      return Number.isSafeInteger(v.n) ? { ok: true, frame: { type: "pong", n: v.n as number } } : { ok: false, message: "pong: n must be an integer" };
    case "agent_bye": {
      const reason = (AGENT_BYE_REASONS as readonly unknown[]).includes(v.reason) ? (v.reason as string) : "unknown";
      return { ok: true, frame: { type: "agent_bye", reason } };
    }
    case "agent_mode": {
      if (typeof v.requestId !== "string" || v.requestId === "" || v.requestId.length > MAX_REQUEST_ID_CHARS) {
        return { ok: false, message: "agent_mode: invalid requestId" };
      }
      if (typeof v.mode !== "string") return { ok: false, message: "agent_mode: mode must be a string", requestId: v.requestId };
      return { ok: true, frame: { type: "agent_mode", requestId: v.requestId, mode: v.mode } };
    }
    case "pc_response": {
      if (typeof v.requestId !== "string" || v.requestId === "" || v.requestId.length > MAX_REQUEST_ID_CHARS) {
        return { ok: false, message: "pc_response: invalid requestId" };
      }
      const requestId = v.requestId;
      if (typeof v.ok !== "boolean") return { ok: false, message: "pc_response: ok must be a boolean", requestId };
      if (!(PC_RESPONSE_CODES as readonly unknown[]).includes(v.code)) return { ok: false, message: "pc_response: unknown code", requestId };
      const response: PcResponse = { requestId, ok: v.ok, code: v.code as PcResponseCode, ...(v.data !== undefined && v.data !== null ? { data: v.data } : {}) };
      return { ok: true, frame: { type: "pc_response", response } };
    }
    case "http_response": {
      if (typeof v.requestId !== "string" || v.requestId === "" || v.requestId.length > MAX_REQUEST_ID_CHARS) {
        return { ok: false, message: "http_response: invalid requestId" };
      }
      const result = parseHttpResult(v);
      if (typeof result === "string") return { ok: false, message: `http_response: ${result}`, requestId: v.requestId };
      return { ok: true, frame: { type: "http_response", requestId: v.requestId, result } };
    }
    case "mirror_list_request":
    case "mirror_get": {
      const type = v.type;
      if (typeof v.requestId !== "string" || v.requestId === "" || v.requestId.length > MAX_REQUEST_ID_CHARS) {
        return { ok: false, message: `${type}: invalid requestId` };
      }
      const requestId = v.requestId;
      if (typeof v.root !== "string" || v.root.length > MAX_MIRROR_ROOT_CHARS) return { ok: false, message: `${type}: root must be a string`, requestId };
      if (type === "mirror_list_request") return { ok: true, frame: { type, requestId, root: v.root } };
      // Path content is the mirror's to judge (mirror_bad_path); here only the types.
      if (typeof v.path !== "string") return { ok: false, message: "mirror_get: path must be a string", requestId };
      if (!Number.isSafeInteger(v.offset) || (v.offset as number) < 0) {
        return { ok: false, message: "mirror_get: offset must be a non-negative integer", requestId };
      }
      return { ok: true, frame: { type, requestId, root: v.root, path: v.path, offset: v.offset as number } };
    }
    default:
      return { ok: true, frame: { type: "ignored" } };
  }
}

// ---------------------------------------------------------------- channel

export interface AgentChannelLogger {
  info(msg: string): void;
  warn(msg: string): void;
}

export interface AgentChannelOptions {
  config: AgentConfig;
  state: PcStateTracker;
  logger: AgentChannelLogger;
  /** The Core's release version, sent in `agent_welcome`. */
  version: string;
  /** `prod` (Pi) or `dev` (development Core). */
  role: "prod" | "dev";
  /** Answers the mirror frames (docs/13 §7.4); absent: every mirror request gets `mirror_root_unavailable`. */
  mirror?: MirrorSource;
  /** The `core_status` source (docs/13 §1.8); absent: no `core_status` is sent. */
  status?: CoreStatusView;
  helloTimeoutMs?: number;
  pingIntervalMs?: number;
  pongTimeoutMs?: number;
}

/** What is known of the authenticated agent. */
export interface AgentInfo {
  version?: string;
  capabilities: AgentCapability[];
  /** Epoch ms of the welcome. */
  connectedAt: number;
}

interface Connection {
  ws: WebSocket;
  info: AgentInfo;
  /** Open `pc_request`s of this connection by requestId; only this connection's answers match them. */
  pending: Map<string, (response: PcResponse) => void>;
  /** Open `http_request`s of this connection by requestId. */
  http: Map<string, (result: AgentHttpResult) => void>;
  /** `http_request` frames not yet given to the socket, oldest first (`pumpHttp`). */
  httpQueue: { requestId: string; text: string }[];
  /** One `http_request` is being written to the socket. */
  httpSending: boolean;
  /** Epoch ms until which a pong may be late behind an `http_request` body on its way out. */
  uploadUntil: number;
  /** Epoch ms until which the answer of a request given up here may still be arriving. */
  lateAnswerUntil: number;
  /**
   * `agent_welcome` has been sent: `core_status` may follow. Set after the welcome, so a change
   * announced during the handshake (the hello's report changes the PC state, and with it the health
   * of PC-hosted services) never reaches the agent before its welcome.
   */
  welcomed: boolean;
  /** `coreStatusKey` of the last `core_status` sent on this connection. */
  statusSent?: string;
}

/** Ends every open request of `conn` with `interrupted` (docs/13 §1.5): the command may have run. */
function interruptPending(conn: Connection): void {
  conn.httpQueue = [];
  for (const settle of [...conn.http.values()]) settle({ ok: false, error: "interrupted" });
  const open = [...conn.pending];
  conn.pending.clear();
  for (const [requestId, settle] of open) settle({ requestId, ok: false, code: "interrupted" });
}

function rawToString(data: RawData): string {
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  return Buffer.from(data).toString("utf8");
}

export class AgentChannel {
  private active: Connection | null = null;
  private closing = false;
  /** Upgraded sockets without a valid hello yet (MAX_PENDING_AGENTS). */
  private pendingCount = 0;
  private readonly unsubscribeStatus: (() => void) | undefined;

  constructor(private readonly opts: AgentChannelOptions) {
    this.unsubscribeStatus = opts.status?.subscribe((frame) => {
      if (this.active?.welcomed) this.sendStatus(this.active, frame);
    });
  }

  /** The configured source rule (checked by server.ts before the upgrade). */
  sourceAllowed(remoteAddress: string | undefined): boolean {
    return agentSourceAllowed(remoteAddress, this.opts.config.source);
  }

  /** The authenticated agent, or null. */
  agent(): AgentInfo | null {
    return this.active ? { ...this.active.info, capabilities: [...this.active.info.capabilities] } : null;
  }

  /**
   * Whether another unauthenticated socket may be upgraded (server.ts answers 503 otherwise).
   * `accept` counts it: ws's handleUpgrade calls back synchronously (no verifyClient), so no
   * second upgrade can slip in between this check and the count.
   */
  hasPendingRoom(): boolean {
    return this.pendingCount < MAX_PENDING_AGENTS;
  }

  /**
   * Takes one upgraded socket (source and Origin already checked). `bytesRead`: total bytes
   * received on it, to tell a large answer still arriving from a dead peer.
   */
  accept(ws: WebSocket, bytesRead: () => number = () => 0): void {
    this.pendingCount += 1;
    let pending = true;
    /** The socket stops counting as pending: authenticated, rejected or closed. */
    const settle = () => {
      if (!pending) return;
      pending = false;
      this.pendingCount -= 1;
    };
    const { logger } = this.opts;
    const send = (frame: AgentServerFrame) => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(frame));
    };
    /** Set once the socket is being closed by us: later frames are not looked at. */
    let done = false;
    const reject = (code: number, error: "unauthorized" | "bad_request" | "internal", message: string) => {
      done = true;
      // The slot stays counted until the socket's close event: a peer that ignores our close
      // frame keeps buffering until closeSocket's terminate, and must not free room for more.
      send({ type: "error", code: error, message });
      closeSocket(ws, code, error);
    };
    let conn: Connection | null = null;
    let pingTimer: NodeJS.Timeout | undefined;
    let deadline: NodeJS.Timeout | undefined;
    let sent = 0;
    let matched = 0;

    const stopTimers = () => {
      clearTimeout(helloTimer);
      clearInterval(pingTimer);
      clearTimeout(deadline);
    };
    /** This connection stops being the agent channel; the PC state follows. */
    const drop = (why: string) => {
      if (conn === null) return;
      // Also for a replaced connection: its open requests can no longer be answered.
      interruptPending(conn);
      if (this.active !== conn) return;
      this.active = null;
      logger.info(`[shadow-core] agent disconnected (${why})`);
      this.opts.state.disconnected();
    };
    const armDeadline = (ms = this.pongTimeoutMs) => {
      clearTimeout(deadline);
      const seen = bytesRead();
      deadline = setTimeout(() => {
        if (conn !== null) {
          // docs/13 §5.2: pings and pongs cannot pass a speech body. One going out gets the time its
          // size needs; one coming in keeps the channel while its bytes keep arriving.
          const now = Date.now();
          if (conn.uploadUntil > now) return armDeadline(conn.uploadUntil - now + this.pongTimeoutMs);
          if ((conn.http.size > 0 || conn.lateAnswerUntil > now) && bytesRead() !== seen) return armDeadline();
        }
        logger.warn(`[shadow-core] agent: no pong for ${Math.round(this.pongTimeoutMs / 1000)} s`);
        drop("pong timeout");
        done = true;
        stopTimers();
        ws.terminate();
      }, ms);
    };

    const helloTimer = setTimeout(() => {
      logger.warn("[shadow-core] rejected agent: no agent_hello in time");
      reject(CLOSE_AGENT_UNAUTHORIZED, "unauthorized", "hello timeout");
    }, this.opts.helloTimeoutMs ?? AGENT_HELLO_TIMEOUT_MS);

    if (this.closing) {
      clearTimeout(helloTimer);
      reject(1001, "internal", "server shutting down");
      return;
    }

    ws.on("message", (data: RawData, isBinary: boolean) => {
      if (done) return;
      if (conn === null) {
        clearTimeout(helloTimer);
        const parsed = isBinary ? null : parseAgentFrame(rawToString(data));
        if (parsed === null || !parsed.ok || parsed.frame.type !== "agent_hello") {
          logger.warn("[shadow-core] rejected agent: first frame is not agent_hello");
          reject(CLOSE_AGENT_UNAUTHORIZED, "unauthorized", "agent_hello required");
          return;
        }
        if (this.closing) {
          reject(1001, "internal", "server shutting down");
          return;
        }
        const hello = parsed.frame;
        if (!agentTokenMatches(this.opts.config, hello.token)) {
          logger.warn("[shadow-core] rejected agent: invalid agent token");
          reject(CLOSE_AGENT_UNAUTHORIZED, "unauthorized", "invalid token");
          return;
        }
        if (hello.agentProtocol !== AGENT_PROTOCOL_VERSION) {
          logger.warn("[shadow-core] rejected agent: unsupported agentProtocol");
          reject(
            CLOSE_AGENT_PROTOCOL,
            "bad_request",
            `unsupported agentProtocol; server speaks ${AGENT_PROTOCOL_VERSION}`,
          );
          return;
        }
        settle();
        conn = {
          ws,
          info: { ...(hello.version ? { version: hello.version } : {}), capabilities: hello.capabilities, connectedAt: Date.now() },
          pending: new Map(),
          http: new Map(),
          httpQueue: [],
          httpSending: false,
          uploadUntil: 0,
          lateAnswerUntil: 0,
          welcomed: false,
        };
        const previous = this.active;
        this.active = conn;
        if (previous) {
          logger.info("[shadow-core] agent replaced by a new connection");
          interruptPending(previous);
          closeSocket(previous.ws, CLOSE_AGENT_REPLACED, "replaced");
        }
        // No valid report in the hello: the channel is up, so the PC is on; nothing more is known.
        this.opts.state.report(hello.state ?? { session: "none", tray: false, pc: null });
        logger.info(`[shadow-core] agent connected (version ${hello.version ?? "unknown"}, pc ${this.opts.state.state})`);
        send({
          type: "agent_welcome",
          agentProtocol: AGENT_PROTOCOL_VERSION,
          version: this.opts.version,
          role: this.opts.role,
          ...(versionBaseDiffers(this.opts.version, hello.version) ? { warnings: ["version_base"] as ["version_base"] } : {}),
        });
        // docs/13 §1.8: the tray's status right after the welcome.
        conn.welcomed = true;
        if (this.opts.status) this.sendStatus(conn, this.currentStatus());
        // The hello's report may already have started a health check of the speech services.
        this.pumpHttp(conn);
        pingTimer = setInterval(() => {
          sent += 1;
          send({ type: "ping", n: sent });
        }, this.opts.pingIntervalMs ?? AGENT_PING_INTERVAL_MS);
        armDeadline();
        return;
      }

      if (isBinary) {
        send({ type: "error", code: "bad_request", message: "binary frames are not supported" });
        return;
      }
      const parsed = parseAgentFrame(rawToString(data));
      if (!parsed.ok) {
        // An unusable http_response ends its request now, not at its timeout.
        if (parsed.requestId) conn.http.get(parsed.requestId)?.({ ok: false, error: "bad_response" });
        send({ type: "error", ...(parsed.requestId ? { requestId: parsed.requestId } : {}), code: "bad_request", message: parsed.message });
        return;
      }
      const frame = parsed.frame;
      switch (frame.type) {
        case "agent_hello":
          send({ type: "error", code: "bad_request", message: "already authenticated" });
          return;
        case "pong":
          // Only an answer to a ping actually sent, and newer than the last one counted.
          if (frame.n > matched && frame.n <= sent) {
            matched = frame.n;
            armDeadline();
          }
          return;
        case "agent_state":
          // `dev` ends only with a new agent's hello (docs/13 §2.3); a report racing the switch is ignored.
          if (this.active === conn && this.opts.state.state !== "dev") this.opts.state.report(frame.report);
          return;
        case "agent_mode":
          if (frame.mode !== "dev") {
            send({ type: "error", requestId: frame.requestId, code: "bad_request", message: "unknown mode" });
            return;
          }
          if (this.active !== conn) return;
          this.opts.state.enterDev();
          // docs/13 §2.2: nothing goes to the services from here on, also not what still waited.
          for (const q of conn.httpQueue.splice(0)) conn.http.get(q.requestId)?.({ ok: false, error: "unavailable" });
          logger.info("[shadow-core] agent: development switch announced; pc state dev");
          send({ type: "agent_mode_ack", requestId: frame.requestId });
          return;
        case "pc_response": {
          const settle = conn.pending.get(frame.response.requestId);
          if (settle === undefined) {
            // Late (after its timeout) or never asked: nothing waits for it.
            logger.warn("[shadow-core] agent: pc_response for no open request dropped");
            return;
          }
          conn.pending.delete(frame.response.requestId);
          settle(frame.response);
          return;
        }
        case "http_response": {
          const settle = conn.http.get(frame.requestId);
          // Cancelled or timed out meanwhile: nothing waits for it.
          if (settle === undefined) return;
          settle(frame.result);
          // As good as a pong, and the pong itself may have waited behind this frame.
          armDeadline();
          return;
        }
        case "mirror_list_request":
        case "mirror_get":
          void this.serveMirror(frame, send);
          return;
        case "agent_bye":
          drop(`bye: ${frame.reason}`);
          done = true;
          stopTimers();
          closeSocket(ws, 1000, "bye");
          return;
        case "ignored":
          return;
      }
    });

    ws.on("close", (code: number) => {
      settle();
      stopTimers();
      drop(`closed ${code}`);
    });
    // docs/13 §1.4: a socket error drops the channel at once, without waiting for a close.
    ws.on("error", (err: Error) => {
      logger.warn(`[shadow-core] agent socket error: ${err.message}`);
      done = true;
      settle();
      stopTimers();
      drop("socket error");
      ws.terminate();
    });
  }

  /** Server shutdown: no new agents; the current one is closed (1001). The PC state is left as is. */
  close(): void {
    this.closing = true;
    this.unsubscribeStatus?.();
    const current = this.active;
    this.active = null;
    if (current) {
      interruptPending(current);
      closeSocket(current.ws, 1001, "server shutting down");
    }
  }

  /**
   * Sends one `pc_request` to the current agent (docs/13 §1.7) and resolves with its
   * `pc_response`. Never rejects: `timeout` after `timeoutMs` (default 10 s; a later answer is
   * dropped), `interrupted` when the connection ends first (drop, bye, replacement, shutdown)
   * or when there is no agent to send to (only a call racing a state change gets that far: the
   * PC tools are hidden while the channel is down). Nothing is retried or queued.
   */
  request(req: PcRequest, opts: { timeoutMs?: number } = {}): Promise<PcResponse> {
    const requestId = `r-${randomUUID()}`;
    const conn = this.active;
    if (conn === null || conn.ws.readyState !== conn.ws.OPEN) {
      return Promise.resolve({ requestId, ok: false, code: "interrupted" });
    }
    const frame: AgentServerFrame = {
      type: "pc_request",
      requestId,
      op: req.op,
      ...(req.action !== undefined ? { action: req.action } : {}),
      ...(req.target !== undefined ? { target: req.target } : {}),
      ...(req.params !== undefined ? { params: req.params } : {}),
    };
    return new Promise<PcResponse>((resolve) => {
      const timer = setTimeout(() => {
        if (conn.pending.delete(requestId)) resolve({ requestId, ok: false, code: "timeout" });
      }, opts.timeoutMs ?? AGENT_REQUEST_TIMEOUT_MS);
      conn.pending.set(requestId, (response) => {
        clearTimeout(timer);
        resolve(response);
      });
      conn.ws.send(JSON.stringify(frame), (err) => {
        if (!err) return;
        // Not sent: the socket is going away, and its drop interrupts the rest.
        const settle = conn.pending.get(requestId);
        if (settle === undefined) return;
        conn.pending.delete(requestId);
        settle({ requestId, ok: false, code: "interrupted" });
      });
    });
  }

  /** Whether `http()` can reach the PC's speech forwarder now (docs/13 §2.2: never in `off` / `dev`). */
  httpAvailable(): boolean {
    const conn = this.active;
    return conn !== null && conn.ws.readyState === conn.ws.OPEN && conn.info.capabilities.includes("voice") && this.opts.state.state !== "dev";
  }

  /**
   * Sends one `http_request` (docs/13 §5.2) and resolves with its `http_response`. Never rejects:
   * see AgentHttpError. An aborted `signal` or the Core's own timeout sends `http_cancel`, which
   * ends the local request on the PC. Nothing is retried, and nothing outlives the connection.
   */
  http(req: AgentHttpRequest, signal?: AbortSignal): Promise<AgentHttpResult> {
    const conn = this.active;
    if (signal?.aborted) return Promise.resolve({ ok: false, error: "aborted" });
    if (conn === null || !this.httpAvailable()) return Promise.resolve({ ok: false, error: "unavailable" });
    if ((req.body?.length ?? 0) > MAX_AGENT_HTTP_BODY_BYTES) return Promise.resolve({ ok: false, error: "too_large" });
    const requestId = `h-${randomUUID()}`;
    const timeoutMs = Math.max(1, Math.min(Math.round(req.timeoutMs), MAX_AGENT_HTTP_TIMEOUT_MS));
    const frame: AgentServerFrame = {
      type: "http_request",
      requestId,
      service: req.service,
      method: req.method,
      path: req.path,
      ...(req.contentType !== undefined ? { contentType: req.contentType } : {}),
      ...(req.body !== undefined ? { body: Buffer.from(req.body.buffer, req.body.byteOffset, req.body.byteLength).toString("base64") } : {}),
      timeoutMs,
    };
    return new Promise<AgentHttpResult>((resolve) => {
      const giveUp = (error: "aborted" | "timeout") => {
        const queued = conn.httpQueue.findIndex((q) => q.requestId === requestId);
        if (queued >= 0) conn.httpQueue.splice(queued, 1);
        else {
          conn.lateAnswerUntil = Date.now() + MAX_AGENT_FRAME_BYTES / AGENT_BULK_BYTES_PER_MS;
          const cancel: AgentServerFrame = { type: "http_cancel", requestId };
          if (conn.ws.readyState === conn.ws.OPEN) conn.ws.send(JSON.stringify(cancel));
        }
        settle({ ok: false, error });
      };
      const onAbort = () => giveUp("aborted");
      const timer = setTimeout(() => giveUp("timeout"), timeoutMs + AGENT_HTTP_GRACE_MS);
      const settle = (result: AgentHttpResult) => {
        if (!conn.http.delete(requestId)) return;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve(result);
      };
      conn.http.set(requestId, settle);
      signal?.addEventListener("abort", onAbort, { once: true });
      conn.httpQueue.push({ requestId, text: JSON.stringify(frame) });
      this.pumpHttp(conn);
    });
  }

  /**
   * Gives the next waiting `http_request` to the socket once the one before has left it, so any
   * other frame waits behind at most one body. Nothing goes out before `agent_welcome`.
   */
  private pumpHttp(conn: Connection): void {
    if (!conn.welcomed || conn.httpSending || conn.ws.readyState !== conn.ws.OPEN) return;
    const next = conn.httpQueue.shift();
    if (next === undefined) return;
    conn.httpSending = true;
    // Written out is not yet received (kernel buffers), so the allowance runs its full time.
    conn.uploadUntil = Math.max(conn.uploadUntil, Date.now()) + next.text.length / AGENT_BULK_BYTES_PER_MS;
    conn.ws.send(next.text, (err) => {
      conn.httpSending = false;
      if (err) conn.http.get(next.requestId)?.({ ok: false, error: "interrupted" });
      else this.pumpHttp(conn);
    });
  }

  /**
   * Answers one mirror request on the socket it came from. Never rejects: a
   * MirrorError becomes `error` with its code; anything else is logged
   * (without paths) and answered `mirror_failed`. `send` drops the answer
   * when the socket has closed meanwhile.
   */
  private async serveMirror(
    frame: Extract<AgentFrame, { type: "mirror_list_request" | "mirror_get" }>,
    send: (frame: AgentServerFrame) => void,
  ): Promise<void> {
    const { requestId } = frame;
    const mirror = this.opts.mirror;
    try {
      if (mirror === undefined) throw new MirrorError("mirror_root_unavailable", "mirror is not configured");
      if (frame.type === "mirror_list_request") {
        const files = await mirror.list(frame.root);
        send({ type: "mirror_list", requestId, root: frame.root, files });
      } else {
        const chunk = await mirror.get(frame.root, frame.path, frame.offset);
        send({ type: "mirror_chunk", requestId, ...chunk });
      }
    } catch (err) {
      if (err instanceof MirrorError) {
        send({ type: "error", requestId, code: err.code, message: err.message });
        return;
      }
      this.opts.logger.warn(`[shadow-core] agent: ${frame.type} failed: ${err instanceof Error ? err.name : "unknown error"}`);
      send({ type: "error", requestId, code: "mirror_failed", message: "mirror request failed" });
    }
  }

  /** The status source's current frame, or undefined when it cannot be built (logged; the next change sends it). */
  private currentStatus(): CoreStatusFrame | undefined {
    try {
      return this.opts.status?.current();
    } catch (err) {
      this.opts.logger.warn(`[shadow-core] agent: core_status not built: ${err instanceof Error ? err.name : "unknown error"}`);
      return undefined;
    }
  }

  /** Sends `frame` on `conn` unless it carries what that connection already has. */
  private sendStatus(conn: Connection, frame: CoreStatusFrame | undefined): void {
    if (!frame || conn.ws.readyState !== conn.ws.OPEN) return;
    const key = coreStatusKey(frame);
    if (key === conn.statusSent) return;
    conn.statusSent = key;
    conn.ws.send(JSON.stringify(frame));
  }

  private get pongTimeoutMs(): number {
    return this.opts.pongTimeoutMs ?? AGENT_PONG_TIMEOUT_MS;
  }
}
