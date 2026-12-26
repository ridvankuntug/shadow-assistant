/**
 * Service health monitor: periodically checks every services.yaml entry and
 * tells subscribers (the WebSocket server) when a status changes.
 *
 * Checks per kind (all read-only, bounded by one timeout):
 *   http  - `GET <url><health>`; 200 → ok, 200 `{"status":"idle"}` → ok with
 *           detail `idle` (model unloaded, reloads on the next request),
 *           503 `{"status":"loading"}` → loading, anything else → down
 *           (the services' /health contract).
 *   mcp   - MCP endpoint handshake: `GET <url>` with the bearer token and
 *           `Accept: text/event-stream`. For SSE (Home Assistant) a 200 event
 *           stream means the endpoint, the token and HA's MCP Server
 *           integration all work; the stream is cancelled right after the
 *           headers, before any MCP message is exchanged — no tool is listed
 *           or called. Streamable-HTTP servers may refuse the GET (400/405);
 *           any non-auth answer below 500 counts as reachable there.
 *           401/403 → `unauthorized`; after that the token is held off
 *           (auth-gate.ts, T20.1: 15 min doubling to 6 h, one probe per hold
 *           shared with the HA WebSocket client) and the check reports
 *           `unauthorized` without a request, so a rejected token does not
 *           feed HA's failed-login count (`ip_ban`) every round.
 *   vault - the vault folder still exists.
 *   memory - the memory folder exists (created if missing) and is writable.
 * Services that are disabled (in the file or by missing env) are reported as
 * `disabled` and never checked.
 *
 * Polling runs continuously (not only while a client is connected): it is a
 * handful of tiny requests per interval, keeps `GET /health` meaningful for
 * the deploy side and lets a new client get a fresh status right after
 * `welcome`. Rounds never overlap: the next one is scheduled only after the
 * previous one finished, and `checkNow()` during a round joins that round.
 *
 * Hysteresis (T7.w.13): a service shown as `ok` or `loading` is shown as `down`
 * only after `downAfter` (default DEFAULT_HEALTH_DOWN_AFTER) failed checks in a
 * row; a single failed check keeps the shown status (and is logged). One
 * check that is not `down` shows that status at once. The first round shows
 * what it found (there is nothing to hold yet). Clients, `GET /health` and the
 * tray all see the shown status (`snapshot()` / `subscribe()`).
 *
 * `detail` is a short code from a fixed vocabulary; error messages (which can
 * contain URLs) are never copied into it.
 *
 * PC-hosted services (T13.3, docs/13 §2.2): whisper-svc and tts-svc run on the
 * PC. With the agent channel on, while the PC state is `off` or `dev` their
 * check sends no request and reports `down` with detail `pc_off` / `pc_dev`
 * ("expected down"). That result is shown at once (no hysteresis: it is a
 * known state, not a lost check), logged as info, and the notification
 * producer raises no outage item for it. In `no_session` / `full` the
 * services are checked as before. A PC state change applies the expected
 * `down` to the shown status at once (`applyExpected`) and runs a round
 * (`followPcState`); a result of a check that started before the PC went off
 * cannot undo it (the round re-reads the state when it ends).
 *
 * Game mode (T91) stops the same two services on purpose. They are still
 * checked (`ok` stays `ok`), but while it is on a failed check shows `disabled`
 * with detail `pc_game_mode` at once: clients show no problem and the
 * notification producer raises nothing and resolves an open item. After game
 * mode a failure counts from zero again (`downAfter`), so the services have
 * time to start. A service that answers with `error` is still a real `down`.
 */
import { access, constants, mkdir, stat } from "node:fs/promises";
import { AuthGate } from "./auth-gate.js";
import type { ServiceHealth, ServiceHealthStatus } from "./protocol.js";
import type { PcStateName } from "./pc-state.js";
import type { ServiceDef } from "./services.js";

export const DEFAULT_HEALTH_INTERVAL_MS = 30_000;
export const DEFAULT_HEALTH_TIMEOUT_MS = 3_000;
/**
 * Failed checks in a row before a service is shown as `down`. Two: one lost
 * check (a timeout while the PC is busy, a service restart) no longer flips
 * the UI and tray, and a real outage still shows within two intervals (60 s at
 * the default 30 s). Three would take up to 90 s, and the notification
 * producer (docs/09) waits another 90 s on top of the shown `down`.
 */
export const DEFAULT_HEALTH_DOWN_AFTER = 2;

export type CheckResult = { status: Exclude<ServiceHealthStatus, "disabled">; detail?: string };
/** One check; must honour `signal` (aborted on timeout or close). */
export type HealthCheck = (signal: AbortSignal) => Promise<CheckResult>;

export interface HealthTarget {
  name: string;
  /** Absent → the service is disabled and reported as such. */
  check?: HealthCheck;
  /** Detail for a disabled service (`not_configured` | `off`). */
  disabledDetail?: string;
  /**
   * Detail of an expected `down` right now (`pc_off` / `pc_dev`, T13.3), else undefined. Read
   * before the check (no request then) and again when the round ends.
   */
  expectedDown?: () => string | undefined;
  /** True while a failed check is on purpose (game mode on the PC): shown as `disabled` / `pc_game_mode`. */
  heldByGameMode?: () => boolean;
}

export type FetchFn = typeof fetch;

/** Detail of a PC-hosted service that game mode stopped (status `disabled`). */
export const GAME_MODE_DETAIL = "pc_game_mode";

/**
 * The fixed `detail` vocabulary. Checks only ever produce these, but `detail`
 * is typed as a string, so every value is passed through `safeDetail` before it
 * reaches a client or `GET /health`: anything outside the vocabulary (e.g. a
 * future check that copies an error message, which may contain a URL) becomes
 * `error` instead of leaking free text.
 */
const DETAIL_CODES: ReadonlySet<string> = new Set([
  "timeout",
  "unreachable",
  "unauthorized",
  "error",
  "idle",
  "bad_response",
  "not_found",
  "not_configured",
  "off",
  "pc_off",
  "pc_dev",
  GAME_MODE_DETAIL,
]);
const HTTP_DETAIL = /^http_[1-5][0-9]{2}$/;

export function safeDetail(detail: string | undefined): string | undefined {
  if (detail === undefined || detail === "") return undefined;
  return DETAIL_CODES.has(detail) || HTTP_DETAIL.test(detail) ? detail : "error";
}

/** Services that run on the PC (docs/13 §2.2): expected down while the PC is `off` or `dev`. */
export const PC_HOSTED_SERVICES: ReadonlySet<string> = new Set(["whisper-svc", "tts-svc"]);

/** The detail of an expected `down` of a PC-hosted service, by PC state; undefined = check it. */
export function pcExpectedDownDetail(state: PcStateName): "pc_off" | "pc_dev" | undefined {
  if (state === "off") return "pc_off";
  if (state === "dev") return "pc_dev";
  return undefined;
}

/** Whether a shown status is an expected `down` (PC off / in development mode), not an outage. */
export function isExpectedDown(h: { status: ServiceHealthStatus | "unknown"; detail?: string }): boolean {
  return h.status === "down" && (h.detail === "pc_off" || h.detail === "pc_dev");
}

/** The part of PcStateTracker the health side reads. */
export interface PcStateView {
  readonly state: PcStateName;
  /** The desktop flags; absent in a view that does not know them. */
  snapshot?(): { pc: { gameMode: boolean } | null };
  subscribe(listener: (snapshot: { state: PcStateName; pc?: { gameMode: boolean } | null }) => void): () => void;
}

/**
 * On a change of the PC state or of game mode (not of the other desktop flags): the
 * expected `down` is shown at once (`applyExpected`, synchronous, so the
 * notification producer never acts on a stale `down` after the PC went off),
 * then a round runs so the return to checking shows without waiting for the
 * interval. Returns the unsubscribe function.
 */
export function followPcState(monitor: Pick<HealthMonitor, "checkNow" | "applyExpected">, pc: PcStateView): () => void {
  const keyOf = (state: PcStateName, gameMode: boolean | undefined) => `${state}|${gameMode === true}`;
  let last = keyOf(pc.state, pc.snapshot?.().pc?.gameMode);
  return pc.subscribe(({ state, pc: flags }) => {
    const key = keyOf(state, flags?.gameMode);
    if (key === last) return;
    last = key;
    monitor.applyExpected();
    void monitor.checkNow();
  });
}

/** Entry of `services` in `GET /health`: name, flag, status and the short detail code only. */
export interface PublicServiceHealth {
  name: string;
  enabled: boolean;
  status: ServiceHealthStatus | "unknown";
  detail?: string;
}

/**
 * `services` for `GET /health` (unauthenticated): services.yaml order, status
 * `unknown` before the first round. No URL, token or error message: `detail`
 * is re-checked against the vocabulary here as well.
 */
export function publicServiceHealth(
  services: readonly Pick<ServiceDef, "name" | "enabled">[],
  snapshot: readonly ServiceHealth[] | undefined,
): PublicServiceHealth[] {
  const byName = new Map((snapshot ?? []).map((h) => [h.name, h]));
  return services.map((s) => {
    const h = byName.get(s.name);
    const detail = safeDetail(h?.detail);
    return { name: s.name, enabled: s.enabled, status: h?.status ?? "unknown", ...(detail ? { detail } : {}) };
  });
}

interface MonitorLogger {
  info(message: string): void;
  warn(message: string): void;
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

async function discardBody(res: Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    // Already closed or aborted.
  }
}

/** `GET <baseUrl><path>` against the services' `/health` contract. */
export function httpHealthCheck(url: string, fetchFn: FetchFn = fetch): HealthCheck {
  return async (signal) => {
    const res = await fetchFn(url, { method: "GET", headers: { Accept: "application/json" }, signal });
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      body = undefined;
    }
    const reported = isObj(body) && typeof body.status === "string" ? body.status : undefined;
    if (reported === "loading" && (res.ok || res.status === 503)) return { status: "loading" };
    if (res.ok) {
      if (reported === undefined || reported === "ok") return { status: "ok" };
      // Idle-unload contract (whisper-svc): the model is unloaded and reloads on the next request.
      if (reported === "idle") return { status: "ok", detail: "idle" };
      return { status: "down", detail: "error" };
    }
    if (res.status === 503 && reported === "error") return { status: "down", detail: "error" };
    return { status: "down", detail: `http_${res.status}` };
  };
}

/**
 * MCP endpoint handshake (see the module comment); never sends an MCP message.
 * With `gate` (T20.1): a 401/403 tells the gate, and while the gate holds the
 * token off no request is sent; the check answers `down` / `unauthorized` (the
 * last thing known about the token) without touching the server. An `ok`
 * answer (the token went through) tells the gate it was accepted.
 */
export function mcpHealthCheck(
  url: string,
  transport: "sse" | "http",
  token: string | undefined,
  fetchFn: FetchFn = fetch,
  gate?: AuthGate,
): HealthCheck {
  return async (signal) => {
    if (gate && !gate.tryAttempt()) return { status: "down", detail: "unauthorized" };
    const headers: Record<string, string> = { Accept: "text/event-stream" };
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetchFn(url, { method: "GET", headers, signal });
    const type = res.headers.get("content-type") ?? "";
    await discardBody(res);
    if (res.status === 401 || res.status === 403) {
      gate?.rejectedNow();
      return { status: "down", detail: "unauthorized" };
    }
    let result: CheckResult;
    if (transport === "sse") {
      if (res.status !== 200) result = { status: "down", detail: `http_${res.status}` };
      else result = type.toLowerCase().includes("text/event-stream") ? { status: "ok" } : { status: "down", detail: "bad_response" };
    } else if (res.status === 404 || res.status >= 500) result = { status: "down", detail: `http_${res.status}` };
    else result = { status: "ok" };
    // Only a good handshake says the token went through (a 404 / 503 can come before HA's auth check).
    if (result.status === "ok") gate?.accepted();
    return result;
  };
}

export function vaultHealthCheck(dir: string): HealthCheck {
  return async () => {
    try {
      return (await stat(dir)).isDirectory() ? { status: "ok" } : { status: "down", detail: "not_found" };
    } catch {
      return { status: "down", detail: "not_found" };
    }
  };
}

/**
 * Memory folder check: created if missing (the store would create it on the
 * first write anyway), then tested for write access. Never reads or writes a
 * memory file.
 *
 * `readOnly` (role dev, docs/13 §7.7: the folder is the Pi's, in the mirror):
 * nothing is created and write access is not asked for; a missing folder is
 * `ok` (the store reads it as an empty memory), anything else but a folder is
 * `not_found`.
 */
export function memoryHealthCheck(dir: string, readOnly = false): HealthCheck {
  return async () => {
    if (readOnly) {
      try {
        return (await stat(dir)).isDirectory() ? { status: "ok" } : { status: "down", detail: "not_found" };
      } catch (err) {
        return (err as NodeJS.ErrnoException).code === "ENOENT" ? { status: "ok" } : { status: "down", detail: "error" };
      }
    }
    try {
      await mkdir(dir, { recursive: true });
      if (!(await stat(dir)).isDirectory()) return { status: "down", detail: "not_found" };
      await access(dir, constants.W_OK);
      return { status: "ok" };
    } catch {
      return { status: "down", detail: "error" };
    }
  };
}

/**
 * One target per service, in services.yaml order. `vaultDir` is the resolved
 * SHADOW_VAULT_DIR (index.ts disables the vault service without it);
 * `memoryDir` is `<SHADOW_DATA_DIR>/memory` when memory is enabled.
 * Every MCP check holds a rejected token off (T20.1): with the gate of
 * `authGates` for its `token_env` (shared with other users of that token, e.g.
 * the HA WebSocket client), else with a gate of its own.
 * With `pcState` (only when the agent channel is on), PC-hosted services are
 * not checked while the PC is `off` or `dev` (`expectedDown`, T13.3).
 */
export function buildHealthTargets(
  services: readonly ServiceDef[],
  env: NodeJS.ProcessEnv,
  opts: {
    vaultDir?: string;
    memoryDir?: string;
    /** Role dev: the memory folder is the mirror's, checked without creating or writing (`memoryHealthCheck`). */
    memoryReadOnly?: boolean;
    fetchFn?: FetchFn;
    authGates?: ReadonlyMap<string, AuthGate>;
    pcState?: Pick<PcStateView, "state" | "snapshot">;
  } = {},
): HealthTarget[] {
  const fetchFn = opts.fetchFn ?? fetch;
  return services.map((s): HealthTarget => {
    if (!s.enabled) return { name: s.name, disabledDetail: s.disabledReason ? "not_configured" : "off" };
    if (s.kind === "http" && s.url) {
      // Without a health path there is nothing to poll; say so instead of claiming "ok".
      if (!s.health) return { name: s.name, disabledDetail: "not_configured" };
      const check = httpHealthCheck(`${s.url}${s.health}`, fetchFn);
      const pc = opts.pcState;
      if (!pc || !PC_HOSTED_SERVICES.has(s.name)) return { name: s.name, check };
      return {
        name: s.name,
        check,
        expectedDown: () => pcExpectedDownDetail(pc.state),
        heldByGameMode: () => pc.snapshot?.().pc?.gameMode === true,
      };
    }
    if (s.kind === "mcp" && s.url) {
      // Trimmed like the other users of the token (ha-producer, mcp-direct).
      const token = s.tokenEnv ? env[s.tokenEnv]?.trim() || undefined : undefined;
      const gate = (s.tokenEnv ? opts.authGates?.get(s.tokenEnv) : undefined) ?? new AuthGate();
      return { name: s.name, check: mcpHealthCheck(s.url, s.transport ?? "sse", token, fetchFn, gate) };
    }
    if (s.kind === "vault" && opts.vaultDir) return { name: s.name, check: vaultHealthCheck(opts.vaultDir) };
    if (s.kind === "memory" && opts.memoryDir) return { name: s.name, check: memoryHealthCheck(opts.memoryDir, opts.memoryReadOnly ?? false) };
    return { name: s.name, disabledDetail: "not_configured" };
  });
}

export interface HealthMonitorOptions {
  intervalMs?: number;
  timeoutMs?: number;
  /** Failed checks in a row before `down` is shown (default DEFAULT_HEALTH_DOWN_AFTER; 1 = no hysteresis). */
  downAfter?: number;
  logger?: MonitorLogger;
  now?: () => number;
}

export type HealthListener = (items: ServiceHealth[]) => void;

export class HealthMonitor {
  private readonly intervalMs: number;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private readonly downAfter: number;
  /** Failed checks in a row per target (targets order); reset by any other result. */
  private readonly failures: number[];
  private readonly listeners = new Set<HealthListener>();
  /** Aborts in-flight checks on close(). */
  private readonly stopper = new AbortController();
  private current: ServiceHealth[] | undefined;
  private running: Promise<void> | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private started = false;
  private closed = false;

  constructor(
    private readonly targets: readonly HealthTarget[],
    private readonly opts: HealthMonitorOptions = {},
  ) {
    this.intervalMs = opts.intervalMs ?? DEFAULT_HEALTH_INTERVAL_MS;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS;
    this.now = opts.now ?? Date.now;
    const n = opts.downAfter ?? DEFAULT_HEALTH_DOWN_AFTER;
    this.downAfter = Number.isInteger(n) && n >= 1 ? n : DEFAULT_HEALTH_DOWN_AFTER;
    this.failures = targets.map(() => 0);
  }

  /** Latest statuses (services.yaml order), or undefined before the first round finished. */
  snapshot(): ServiceHealth[] | undefined {
    return this.current?.map((i) => ({ ...i }));
  }

  /** Called with the full list after the first round and whenever a status or detail changes. */
  subscribe(listener: HealthListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Shows the expected `down` of every target that has one now (T13.3), without a check, and
   * tells subscribers when that changed something. No-op before the first round.
   */
  applyExpected(): void {
    const prev = this.current;
    if (this.closed || !prev) return;
    const items = prev.map((p, idx) => this.expectedNow(idx) ?? p);
    this.publish(prev, items);
  }

  /** Runs the first round now and then one round per interval. */
  start(): void {
    if (this.started || this.closed) return;
    this.started = true;
    void this.checkNow();
  }

  /** Runs a round now; joins the running one instead of starting a second. */
  checkNow(): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (this.running) return this.running;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.running = this.round().finally(() => {
      this.running = null;
      this.schedule();
    });
    return this.running;
  }

  /** Stops the timer, aborts in-flight checks and waits for the round to settle. */
  async close(): Promise<void> {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.stopper.abort();
    this.listeners.clear();
    await this.running?.catch(() => {});
  }

  private schedule(): void {
    if (this.closed || !this.started || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.checkNow();
    }, this.intervalMs);
    // The HTTP server keeps the process alive; the monitor alone must not.
    this.timer.unref?.();
  }

  /** The expected `down` of target `idx` right now (failure count reset), or undefined. */
  private expectedNow(idx: number): ServiceHealth | undefined {
    const t = this.targets[idx];
    const detail = t?.check ? safeDetail(t.expectedDown?.()) : undefined;
    if (!t || !detail) return undefined;
    this.failures[idx] = 0;
    return { name: t.name, status: "down", checkedAt: this.now(), detail };
  }

  private async runOne(t: HealthTarget, idx: number): Promise<ServiceHealth> {
    const check = t.check;
    if (!check) {
      const detail = safeDetail(t.disabledDetail);
      return { name: t.name, status: "disabled", checkedAt: this.now(), ...(detail ? { detail } : {}) };
    }
    const expected = this.expectedNow(idx);
    if (expected) return expected;
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const signal = AbortSignal.any([timeout, this.stopper.signal]);
    let result: CheckResult;
    try {
      // The race guards against a check that ignores its signal.
      result = await new Promise<CheckResult>((resolve, reject) => {
        const onAbort = () => reject(signal.reason ?? new Error("aborted"));
        if (signal.aborted) return onAbort();
        signal.addEventListener("abort", onAbort, { once: true });
        check(signal).then(
          (r) => {
            signal.removeEventListener("abort", onAbort);
            resolve(r);
          },
          (err: unknown) => {
            signal.removeEventListener("abort", onAbort);
            reject(err);
          },
        );
      });
    } catch {
      result = { status: "down", detail: timeout.aborted ? "timeout" : "unreachable" };
    }
    const detail = safeDetail(result.detail);
    return { name: t.name, status: result.status, checkedAt: this.now(), ...(detail ? { detail } : {}) };
  }

  /**
   * The status to show for one check result: a `down` result is held back
   * (the previous status, with the new `checkedAt`) until `downAfter` in a
   * row, unless `down` is already shown or nothing was shown yet. An expected
   * `down` (PC off / dev) is shown at once and is not a failure; a real
   * failure right after it is shown at once too (`down` is already shown).
   * A failure during game mode is shown as `disabled` at once and does not count.
   */
  private shown(idx: number, raw: ServiceHealth, prev: ServiceHealth | undefined): ServiceHealth {
    if (raw.status !== "down" || isExpectedDown(raw)) {
      this.failures[idx] = 0;
      return raw;
    }
    if (raw.detail !== "error" && this.targets[idx]?.heldByGameMode?.()) {
      this.failures[idx] = 0;
      return { ...raw, status: "disabled", detail: GAME_MODE_DETAIL };
    }
    const n = (this.failures[idx] ?? 0) + 1;
    this.failures[idx] = n;
    if (!prev || prev.status === "down" || n >= this.downAfter) return raw;
    this.opts.logger?.info(
      `[shadow-core] health: ${raw.name} check failed${raw.detail ? ` (${raw.detail})` : ""}; shown as down after ${this.downAfter} in a row (${n}/${this.downAfter})`,
    );
    return { ...prev, checkedAt: raw.checkedAt };
  }

  private async round(): Promise<void> {
    const raw = await Promise.all(this.targets.map((t, idx) => this.runOne(t, idx)));
    if (this.closed) return;
    const prev = this.current;
    // Re-read the expected state: a check that started before the PC went off must not undo it.
    const items = raw.map((r, idx) => this.expectedNow(idx) ?? this.shown(idx, r, prev?.[idx]));
    this.publish(prev, items);
  }

  /** Stores the shown list; logs and broadcasts when a status or detail changed (or on the first one). */
  private publish(prev: ServiceHealth[] | undefined, items: ServiceHealth[]): void {
    this.current = items;
    const changed =
      !prev ||
      items.some((i, idx) => {
        const p = prev[idx];
        return !p || p.status !== i.status || p.detail !== i.detail;
      });
    if (!changed) return;
    for (const i of items) {
      const p = prev?.find((x) => x.name === i.name);
      if (p && p.status === i.status && p.detail === i.detail) continue;
      if (!p && i.status === "ok") continue;
      const line = `[shadow-core] health: ${i.name} ${i.status}${i.detail ? ` (${i.detail})` : ""}`;
      if (i.status === "down" && !isExpectedDown(i)) this.opts.logger?.warn(line);
      else this.opts.logger?.info(line);
    }
    for (const l of [...this.listeners]) {
      try {
        l(this.snapshot() ?? []);
      } catch (err) {
        this.opts.logger?.warn(`[shadow-core] health listener failed: ${(err as Error).message}`);
      }
    }
  }
}
