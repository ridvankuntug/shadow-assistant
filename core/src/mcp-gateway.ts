/**
 * Core MCP gateway (T7.y): the one place model tool calls go through, whatever
 * the model provider. Provider-neutral: nothing here imports a model SDK. A
 * provider adapter only presents the catalog and forwards calls
 * (`gateway-sdk.ts` for the Claude Agent SDK today; a stdio MCP bridge later).
 *
 * - Mirror: a remote MCP service's tool list (Home Assistant over SSE) is
 *   fetched over the Core's own shared connection (`mcp-direct.ts`, the same
 *   one tier 0 uses) and offered with the same names, descriptions and JSON
 *   schemas. The model never sees the service URL or token.
 * - Local tools (vault, memory) are Core code with zod schemas; their
 *   arguments are validated before the gate, as the CLI used to do.
 * - Every call: known tool? → the Core's permission gate (`Session.gate()`
 *   via a provider-neutral `PermissionCallback`: levels, confirm by button or
 *   voice, cancel, read-only, tier services) → forward. A denial, an
 *   unavailable service or a cancel never throws: it is a normal tool result
 *   with `isError: true`, so the turn goes on.
 * - Each fresh remote list is classified by the permission policy and handed
 *   to dev-notes ("new tool: classify", added/removed tools, stale rules).
 * - A call naming a tool the gateway does not offer is a turn dev-note
 *   (`missing_capability`, reason `unknown_tool`; T7.w.3), recorded before the
 *   gate, with the turn id of the gate the call came through (`BoundGate.turnId`
 *   / `GatewayGate.turnId`, T7.w.10j) when it has one.
 */
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { CatalogEntry, DevNotes, TurnCommand, TurnNotes } from "./dev-notes.js";
import { externalText, serviceInstructions } from "./external-text.js";
import { DirectUnavailableError, untilAborted, type RemoteMcpClient } from "./mcp-direct.js";
import type { PermissionCallback, ToolCallOrigin } from "./model-provider.js";
import { LIVE_CONTEXT_TOOL } from "./router-config.js";
import { isNotFoundError, RETRY_DOMAIN, switchRetryArgs, withSwitchRetry } from "./switch-retry.js";

/** One tool as the gateway offers it. */
export interface GatewayTool {
  name: string;
  description?: string;
  /** JSON Schema (object) of the arguments. */
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, unknown>;
}

export interface GatewayToolResult {
  content: Array<{ type: "text"; text: string }>;
  isError: boolean;
}

/** What a local tool's `prepare`, `handler` and `notRun` get besides the arguments. */
export interface LocalCallContext {
  /** Who made the call (the Core gate's `origin`; empty when the gate has none). */
  origin: ToolCallOrigin;
  toolUseID: string;
  /** The Core turn id the call is bound to (`BoundGate.turnId`), when known (a per-turn limit, T43.3). */
  turnId?: string;
  /**
   * The call's cancel signal (set by the gateway; absent when a handler is called directly). The
   * handler's also aborts when the availability hook interrupts the call (the PC left the channel,
   * `ToolAvailability.interruptions`), so a handler about to take an irreversible step stops too.
   */
  signal?: AbortSignal;
  /**
   * Whether the turn the call is bound to is still the running one (set by the gateway). A handler
   * that waits before an irreversible step checks it, with `signal`, right before that step
   * (docs/11 D4 "turn still current").
   */
  isCurrent?: () => boolean;
  /**
   * What is left of the call's time limits, in ms: the caller's (the SDK's per-call limit) and the
   * turn's own (`BoundGate.timeLeftMs`), whichever ends first; set by the gateway only when there is
   * one. A handler that waits on purpose (`pc_wake` waiting for the PC, T68.3) ends its wait before
   * it, so its answer still reaches the model.
   */
  timeLeftMs?: () => number;
  /** Once `prepare` returned a plan (so for `handler` and a later `notRun`): its `data` (docs/11 D4: the resolved target). */
  prepared?: unknown;
  /**
   * Tier 0 (T36): the permission row the call was claimed for; a PC tool whose target resolves to
   * another row runs nothing. Absent for model calls.
   */
  expectRowId?: string;
  /**
   * T93 "Bir kez izin ver": the user granted this one call by hand, so the PC flow takes the row `expectRowId`
   * for on although it is off or missing. It lives in this call's context only; every other check stays.
   * Set by the session's button handler alone, never for model calls.
   */
  grantOnce?: true;
}

/**
 * What a model-free caller (tier 0, docs/11 D7, T36) tells the user about a local tool's result:
 * the Turkish text alone, without the instructions the model text carries, and the outcome.
 * Never sent to the model; the gateway keeps it off the result object (`userTextOf`).
 */
export interface LocalUserText {
  text: string;
  status: "done" | "denied" | "error";
  /** The target of the call does not exist (any more) or may never be opened (T37, shadow-pc): not a row that is off. */
  targetGone?: true;
}

/** A local tool's result: the text for the model, and optionally the one for a model-free caller. */
export interface LocalToolResult {
  text: string;
  isError: boolean;
  user?: LocalUserText;
}

/** A `prepare` answer that lets the call go on to the gate (docs/11 D4). */
export interface LocalCallPlan {
  /** The confirmation text (Turkish, names the target) the gate uses instead of its own if it asks. */
  summary?: string;
  /** Ask even when the tool's level would not (docs/11 D8 fullscreen). Never lowers a level. */
  confirm?: boolean;
  /** Handed to the handler as `ctx.prepared`, so it runs what was checked (and confirmed). */
  data?: unknown;
}

/**
 * Why a call that reached the gateway was not run, told to the tool
 * (`LocalTool.notRun`): `unavailable` = the availability hook refused it (before
 * `prepare` or after the gate), `declined` / `timeout` = the user's answer to
 * the confirmation, `denied` = anything else (cancelled, read-only, tier, turn over).
 */
export type LocalNotRunReason = "unavailable" | "declined" | "timeout" | "denied";

/**
 * A Core-side tool (vault, memory): zod-validated arguments, text result. The
 * tool itself wraps the external parts of its model text (`externalText`, T71,
 * docs/18); only it knows which parts are the Core's own instructions.
 */
export interface LocalTool {
  name: string;
  description: string;
  shape: z.ZodRawShape;
  /** Refuse a call with any argument `shape` does not name, instead of dropping it silently (T94). */
  strict?: true;
  annotations?: Record<string, unknown>;
  /**
   * Optional step before the gate (docs/11 D4 `prepare`): runs after the arguments are validated
   * and the availability check passed. A `{text, isError}` result ends the call there, without a
   * confirmation (a refused PC permission row must never turn into a "shall I?" card); a `{plan}`
   * or undefined goes on to the gate. A throw ends the call with the tool's "failed" text.
   */
  prepare?(args: Record<string, unknown>, ctx: LocalCallContext): Promise<LocalToolResult | { plan: LocalCallPlan } | undefined>;
  handler(args: Record<string, unknown>, ctx: LocalCallContext): Promise<LocalToolResult>;
  /**
   * Optional: told once when the call ends without reaching `prepare`'s refusal or the handler
   * (see LocalNotRunReason). Not told when `prepare` itself ended the call. Must not throw (a
   * throw is swallowed).
   */
  notRun?(args: Record<string, unknown>, ctx: LocalCallContext, reason: LocalNotRunReason): void;
}

export type GatewaySource =
  | {
      kind: "remote";
      service: string;
      client: RemoteMcpClient;
      timeoutMs?: number;
      /** The service's configured address and token, masked in error texts for the model (`serviceSecrets`). */
      secrets?: ServiceSecrets;
    }
  | { kind: "local"; service: string; tools: readonly LocalTool[] };

/** What the gateway needs from the permission policy to classify a fresh list. */
export interface ToolClassifier {
  classifyTool(service: string, tool: string): { classified: boolean; level: string };
  exactToolRules(service: string): string[];
}

/** A gate bound to one turn: `gate` asks that turn's Core gate; `isCurrent()` says whether that turn still runs. */
export interface BoundGate {
  gate: PermissionCallback;
  isCurrent(): boolean;
  /** The Core turn id of that turn, if known (turn dev-notes; local tools get it as `LocalCallContext.turnId`). */
  turnId?: string;
  /** That turn's command, if known (only copied into turn dev-notes, T69; never logged). */
  turnCommand?: TurnCommand;
  /** Who makes the calls of that turn (the Core gate's `origin`), for local tools' logs (docs/11 D9). */
  origin?: ToolCallOrigin;
  /** What is left of that turn's own time limit (ms), if it has one (`DeviceAgent`'s turn limit; T68.3). */
  timeLeftMs?(): number;
}

/**
 * The gate a provider adapter hands to `call()`. A gate that serves several
 * turns (a persistent session's dispatcher) also has `bindTurn`: the gateway
 * calls it at the very start of a tool call, before any wait, so the call
 * belongs to the turn that was running when it arrived (undefined = no turn:
 * refused). Without `bindTurn` the gate is a per-turn gate and always current;
 * its `turnId` (if set) is the id of that one turn.
 */
export type GatewayGate = PermissionCallback & { bindTurn?: () => BoundGate | undefined; turnId?: string };

/**
 * Which tools may be offered and run right now (T13.2: the PC tools follow
 * the PC state, `pc/tool-availability.ts`). Without it every tool is available.
 */
export interface ToolAvailability {
  /** Null when the tool may be offered and called; otherwise the refusal text for the model. */
  unavailable(service: string, tool: string): string | null;
  /** Called with a service name when its availability may have changed; returns the unsubscribe function. */
  subscribe(listener: (service: string) => void): () => void;
  /**
   * For one call about to be forwarded: a signal that aborts when the call
   * cannot get its answer any more (the PC left the channel), with the text the
   * model gets then. Undefined = such calls are never interrupted. `dispose`
   * must be called once the call is over.
   */
  interruptions(service: string): { signal: AbortSignal; message: string; dispose(): void } | undefined;
}

export interface McpGatewayOptions {
  sources: readonly GatewaySource[];
  /** Hides and refuses tools that cannot run right now (T13.2). */
  availability?: ToolAvailability;
  classifier?: ToolClassifier;
  devNotes?: Pick<DevNotes, "recordCatalog">;
  /** Turn dev-notes: unknown tool names (`missing_capability` / `unknown_tool`). */
  turnNotes?: Pick<TurnNotes, "record">;
  /** A cached remote list younger than this is served without asking the service. Default 60 s. */
  listTtlMs?: number;
  /** Retry interval of `warm()` while a remote service has never been listed. Default 30 s. */
  warmRetryMs?: number;
  /**
   * Period of the background catalog refresh started by `warm()` (same shared
   * connection), so tools added/removed during a long session are seen and
   * noted without a `tools/list` from the model. Default 5 min; 0 = off.
   */
  refreshIntervalMs?: number;
  log?: (level: "info" | "warn", msg: string) => void;
  now?: () => number;
}

/** Messages the model gets; no URL, token or transport detail. */
export const GATEWAY_MESSAGES = {
  unknownService: (s: string) => `Unknown tool service '${s}'.`,
  unknownTool: (t: string) => `Unknown tool '${t}'.`,
  unavailable: (s: string) => `The service '${s}' is not reachable right now. Tell the user; do not retry immediately.`,
  cancelled: "Turn was cancelled.",
  noTurn: "The turn this call belonged to is over; the action was not run.",
  tooLate: "The approval came too late to run the action within this tool call's time limit; it was not run. Ask the user again if needed.",
  gateFailed: "The permission check failed; the action was not run.",
  invalidArgs: (t: string, detail: string) => `Invalid arguments for '${t}': ${detail}`,
  failed: (t: string) => `The tool '${t}' failed.`,
  rejected: (t: string) => `The service did not accept the call to '${t}' (unknown tool or invalid arguments).`,
} as const;

/**
 * Results that carry the remote service's own tool-level "not found" error
 * (set in `forward`, read by the light → switch retry in `call`). A marker on
 * the result object rather than a text check, so a gate denial or a Core
 * message can never look like HA's "not found".
 */
const remoteNotFound = new WeakSet<GatewayToolResult>();

/**
 * The user text of a local tool's result (`LocalToolResult.user`), kept beside the result object
 * rather than on it, so no provider adapter can pass it to the model by spreading the result.
 */
const userTexts = new WeakMap<GatewayToolResult, LocalUserText>();

/** The user text a local tool gave with this result (tier 0, T36); undefined for every other result. */
export function userTextOf(r: GatewayToolResult): LocalUserText | undefined {
  return userTexts.get(r);
}

/** A local tool's result as a gateway result, its user text (if any) kept in `userTexts`. */
function localResult(r: LocalToolResult): GatewayToolResult {
  const out = text(r.text, r.isError);
  if (r.user) userTexts.set(out, { text: r.user.text, status: r.user.status, ...(r.user.targetGone ? { targetGone: true as const } : {}) });
  return out;
}

export const DEFAULT_LIST_TTL_MS = 60_000;
export const DEFAULT_WARM_RETRY_MS = 30_000;
export const DEFAULT_REFRESH_INTERVAL_MS = 5 * 60_000;
const DEFAULT_REMOTE_TIMEOUT_MS = 15_000;

/** The Core's canonical tool name, the one the permission policy parses (`mcp__<service>__<tool>`). */
export function qualifiedToolName(service: string, tool: string): string {
  return `mcp__${service}__${tool}`;
}

interface RemoteCache {
  tools: GatewayTool[];
  names: Set<string>;
  instructions?: string;
  fetchedAt: number;
  /** JSON of `tools`, to tell a real change from a refresh. */
  fingerprint: string;
}

/**
 * Values that name one remote service, masked literally in its error texts
 * (`redactEndpoints`). Held in memory only; never logged.
 */
export interface ServiceSecrets {
  /** Host names / host:port forms of the service URL. */
  addresses: readonly string[];
  /** The service's credentials (bearer token). */
  credentials: readonly string[];
}

/**
 * The literal values to mask for a service configured at `url` with `token`:
 * the URL's host with and without port (an IPv6 host bracketed and bare) and
 * the token. Values too short to be specific are left to the patterns.
 */
export function serviceSecrets(url: string | undefined, token: string | undefined): ServiceSecrets {
  const addresses = new Set<string>();
  if (url) {
    try {
      const u = new URL(url);
      if (u.host) addresses.add(u.host);
      if (u.hostname) {
        addresses.add(u.hostname);
        if (u.hostname.startsWith("[")) addresses.add(u.hostname.slice(1, -1));
      }
    } catch {
      // an invalid URL is refused by services.yaml parsing; nothing to add
    }
  }
  return {
    addresses: [...addresses].filter((a) => a.length >= 2),
    credentials: token && token.length >= 8 ? [token] : [],
  };
}

const escapeRe = (v: string) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A bare IPv6 candidate is masked only if it is one: it has `::` or all 8 groups (so `10:30:15` stays). */
function bareIpv6(m: string): string {
  return m.includes("::") || (m.match(/:/g)?.length ?? 0) >= 7 ? "[address]" : m;
}

/**
 * Strips what could name the service's address or credentials from a remote
 * error text before the model sees it. First the configured values of the
 * service (`secrets`: its host, host:port and token), then patterns: URLs
 * (bracketed IPv6 hosts included), `Bearer` and `token=`/`password:`-style
 * credentials, JWT-like strings, IPv6 (bracketed or bare), IPv4, `host:port`
 * (single-label hosts too), names with two or more dots ending in a letter
 * TLD and `.local` names. Entity ids such as `light.kitchen` or `sensor.x_y`
 * (one dot, no port) and times such as `10:30` are kept.
 */
export function redactEndpoints(t: string, secrets?: ServiceSecrets): string {
  let out = t;
  if (secrets) {
    for (const c of [...secrets.credentials].sort((a, b) => b.length - a.length)) out = out.split(c).join("[credentials]");
    for (const a of [...secrets.addresses].sort((x, y) => y.length - x.length)) {
      out = out.replace(new RegExp(`(?<![\\w.-])${escapeRe(a)}(?![\\w-])`, "gi"), "[address]");
    }
  }
  return out
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/(?:\[[^\]\s]*\]|[^\s'"<>()[\]])+/gi, "[address]")
    .replace(/\bbearer(?:\s*=\s*|\s+)[^\s'",;]+/gi, "[credentials]")
    .replace(
      /(?<![\w-])(access_token|refresh_token|api_key|apikey|token|key|password|passwd|secret|authorization)(\s*[=:]\s*)(?!\[credentials\])[^\s'",;&]+/gi,
      "$1$2[credentials]",
    )
    .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, "[credentials]")
    .replace(/\[[0-9a-f]*:[0-9a-f:.]*(?:%[\w.]+)?\](?::\d{1,5})?/gi, "[address]")
    .replace(/(?<![\w:.])[0-9a-f]{0,4}(?::[0-9a-f]{0,4}){2,8}(?:%[\w.]+)?(?![\w:])/gi, bareIpv6)
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?\b/g, "[address]")
    .replace(/(?<![\w.-])(?=[\w.-]*[a-z])[a-z0-9-]+(?:\.[a-z0-9-]+)*:\d{2,5}\b/gi, "[address]")
    .replace(/(?<![\w.-])(?:[a-z0-9-]+\.){2,}[a-z]{2,}\b(?![\w-])/gi, "[address]")
    .replace(/\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.local\b/gi, "[address]");
}

/**
 * Mirrored schema as the model sees it. `GetLiveContext` loses its `name`
 * property (T6): a name filter made HA return errors, and taking the field out
 * of the schema stops the model from sending it at all, which an instruction
 * cannot guarantee. Other tools are mirrored unchanged.
 */
export function modelSchema(tool: string, schema: Record<string, unknown>): Record<string, unknown> {
  if (tool !== LIVE_CONTEXT_TOOL) return schema;
  const props = schema.properties;
  if (!props || typeof props !== "object" || !("name" in props)) return schema;
  const rest = { ...(props as Record<string, unknown>) };
  delete rest.name;
  const out: Record<string, unknown> = { ...schema, properties: rest };
  if (Array.isArray(schema.required)) out.required = schema.required.filter((r) => r !== "name");
  return out;
}

function text(t: string, isError: boolean): GatewayToolResult {
  return { content: [{ type: "text", text: t }], isError };
}

const localSchema = (t: LocalTool) => (t.strict ? z.strictObject(t.shape) : z.object(t.shape));

function localToolDef(t: LocalTool): GatewayTool {
  const schema = z.toJSONSchema(localSchema(t)) as Record<string, unknown>;
  delete schema.$schema;
  return { name: t.name, description: t.description, inputSchema: schema, ...(t.annotations ? { annotations: t.annotations } : {}) };
}

export class McpGateway {
  private readonly sources = new Map<string, GatewaySource>();
  private readonly cache = new Map<string, RemoteCache>();
  private readonly inflight = new Map<string, Promise<RemoteCache>>();
  private readonly listeners = new Set<(service: string) => void>();
  private readonly now: () => number;
  private warmTimer: NodeJS.Timeout | undefined;
  private refreshTimer: NodeJS.Timeout | undefined;
  private readonly unsubscribers: Array<() => void> = [];
  private closed = false;

  constructor(private readonly o: McpGatewayOptions) {
    for (const s of o.sources) this.sources.set(s.service, s);
    this.now = o.now ?? Date.now;
    // A service that announces a changed list (`notifications/tools/list_changed`) is listed again at once.
    const clients = new Set<RemoteMcpClient>();
    for (const s of o.sources) if (s.kind === "remote") clients.add(s.client);
    for (const c of clients) {
      const off = c.onToolListChanged?.((service) => {
        const src = this.sources.get(service);
        if (src?.kind === "remote" && src.client === c && !this.closed) this.backgroundRefresh(src);
      });
      if (off) this.unsubscribers.push(off);
    }
    // Availability (PC state, T13.2) changes the offered list: live sessions list again.
    if (o.availability) {
      this.unsubscribers.push(
        o.availability.subscribe((service) => {
          if (this.sources.has(service) && !this.closed) this.notifyToolsChanged(service);
        }),
      );
    }
  }

  private notifyToolsChanged(service: string): void {
    for (const l of [...this.listeners]) {
      try {
        l(service);
      } catch {
        // a listener must not break the caller
      }
    }
  }

  /** Drops the tools `availability` refuses right now. */
  private offered(service: string, tools: GatewayTool[]): GatewayTool[] {
    const a = this.o.availability;
    return a ? tools.filter((t) => a.unavailable(service, t.name) === null) : tools;
  }

  /** Service names in source order (one presented server per service). */
  get services(): string[] {
    return [...this.sources.keys()];
  }

  /** The cached `initialize` instructions of a remote service as the model gets them, if it has been listed. */
  instructions(service: string): string | undefined {
    const text = this.cache.get(service)?.instructions;
    return text === undefined ? undefined : serviceInstructions(service, text);
  }

  /** Called with the service name whenever a remote tool list really changed. Returns the unsubscribe function. */
  onToolsChanged(listener: (service: string) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * The tools of one service. Remote: the cached list is served at once (a
   * session start never waits on the service once it has been listed); a
   * list older than the TTL is refreshed in the background, and a real change
   * reaches live sessions through `onToolsChanged`. Only a service that was
   * never listed is fetched in line; that throws if the service is down.
   * Tools `availability` refuses right now are left out (T13.2).
   */
  async listTools(service: string, signal?: AbortSignal): Promise<GatewayTool[]> {
    const src = this.sources.get(service);
    if (!src) return [];
    if (src.kind === "local") return this.offered(service, src.tools.map(localToolDef));
    const cached = this.cache.get(service);
    if (!cached) return this.offered(service, (await this.refresh(src, signal)).tools);
    if (this.now() - cached.fetchedAt >= (this.o.listTtlMs ?? DEFAULT_LIST_TTL_MS)) this.backgroundRefresh(src);
    return this.offered(service, cached.tools);
  }

  /**
   * Waits (at most `timeoutMs`) until every remote service has been listed, so
   * a model session about to start gets the services' instructions. Never
   * throws; resolves false when a service is still unlisted at the deadline or
   * its listing failed. Services already listed cost no wait.
   */
  async whenListed(timeoutMs: number): Promise<boolean> {
    const pending = [...this.sources.values()].filter(
      (s): s is Extract<GatewaySource, { kind: "remote" }> => s.kind === "remote" && !this.cache.has(s.service),
    );
    if (pending.length === 0) return true;
    if (timeoutMs <= 0 || this.closed) return false;
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
      timer.unref?.();
    });
    const listed = Promise.all(pending.map((s) => this.refresh(s).then(() => true, () => false))).then((r) => r.every(Boolean));
    try {
      return await Promise.race([listed, deadline]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Lists every remote service once (at Core start), so the first model
   * session already gets the instructions and the catalog. A service that
   * cannot be listed is retried every `warmRetryMs` until it answers once.
   * Also starts the periodic catalog refresh (`refreshIntervalMs`).
   */
  async warm(): Promise<void> {
    this.startPeriodicRefresh();
    const pending: string[] = [];
    await Promise.all(
      [...this.sources.values()].map(async (src) => {
        if (src.kind !== "remote" || this.cache.has(src.service)) return;
        try {
          await this.refresh(src);
        } catch (err) {
          pending.push(src.service);
          this.o.log?.("warn", `[shadow-core] gateway: ${src.service} tool list failed: ${(err as Error)?.message ?? String(err)}`);
        }
      }),
    );
    if (pending.length > 0 && !this.closed) {
      clearTimeout(this.warmTimer);
      this.warmTimer = setTimeout(() => void this.warm(), this.o.warmRetryMs ?? DEFAULT_WARM_RETRY_MS);
      this.warmTimer.unref?.();
    }
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.warmTimer);
    clearInterval(this.refreshTimer);
    this.refreshTimer = undefined;
    for (const off of this.unsubscribers.splice(0)) off();
    this.listeners.clear();
  }

  private startPeriodicRefresh(): void {
    const every = this.o.refreshIntervalMs ?? DEFAULT_REFRESH_INTERVAL_MS;
    if (this.refreshTimer || this.closed || every <= 0) return;
    if (![...this.sources.values()].some((s) => s.kind === "remote")) return;
    this.refreshTimer = setInterval(() => {
      for (const src of this.sources.values()) if (src.kind === "remote") this.backgroundRefresh(src);
    }, every);
    this.refreshTimer.unref?.();
  }

  /** A refresh nobody waits for; a failure keeps the last good list and is only logged. */
  private backgroundRefresh(src: Extract<GatewaySource, { kind: "remote" }>): void {
    this.refresh(src).catch((err: unknown) =>
      this.o.log?.("warn", `[shadow-core] gateway: ${src.service} tool list refresh failed: ${(err as Error)?.message ?? String(err)}`),
    );
  }

  private refresh(src: Extract<GatewaySource, { kind: "remote" }>, signal?: AbortSignal): Promise<RemoteCache> {
    let p = this.inflight.get(src.service);
    if (!p) {
      // One shared fetch per service, bounded by the service timeout; a caller's
      // own signal only stops that caller from waiting.
      p = this.fetchRemote(src).finally(() => this.inflight.delete(src.service));
      this.inflight.set(src.service, p);
    }
    return signal ? untilAborted(p, signal) : p;
  }

  private async fetchRemote(src: Extract<GatewaySource, { kind: "remote" }>): Promise<RemoteCache> {
    const list = await src.client.listTools(src.service, AbortSignal.timeout(src.timeoutMs ?? DEFAULT_REMOTE_TIMEOUT_MS));
    const tools: GatewayTool[] = list.tools.map((t) => ({
      name: t.name,
      ...(t.description !== undefined ? { description: t.description } : {}),
      inputSchema: modelSchema(t.name, t.inputSchema && typeof t.inputSchema === "object" ? t.inputSchema : { type: "object" }),
      ...(t.annotations ? { annotations: t.annotations } : {}),
    }));
    const entry: RemoteCache = {
      tools,
      names: new Set(tools.map((t) => t.name)),
      ...(list.instructions ? { instructions: list.instructions } : {}),
      fetchedAt: this.now(),
      fingerprint: JSON.stringify([tools, list.instructions ?? null]),
    };
    const previous = this.cache.get(src.service);
    this.cache.set(src.service, entry);
    this.recordCatalog(src.service, tools);
    // The first list also notifies: a session that started while the service
    // was down got an empty list and must ask again.
    if (!previous || previous.fingerprint !== entry.fingerprint) {
      if (previous) this.o.log?.("info", `[shadow-core] gateway: ${src.service} tool list changed (${tools.length} tools)`);
      this.notifyToolsChanged(src.service);
    }
    return entry;
  }

  private recordCatalog(service: string, tools: readonly GatewayTool[]): void {
    const c = this.o.classifier;
    if (!c || !this.o.devNotes) return;
    const entries: CatalogEntry[] = tools.map((t) => {
      const k = c.classifyTool(service, t.name);
      return { name: t.name, classified: k.classified, level: k.level };
    });
    const unclassified = entries.filter((e) => !e.classified).length;
    if (unclassified > 0) this.o.log?.("info", `[shadow-core] gateway: ${service} has ${unclassified} unclassified tool(s) (confirm until classified)`);
    void this.o.devNotes.recordCatalog(service, entries, c.exactToolRules(service));
  }

  /**
   * One model tool call: known tool → gate → forward. Never throws; every
   * failure is a tool result with `isError: true`.
   *
   * Light → switch retry (T70, `switch-retry.ts`): an on/off intent with
   * `domain` exactly `light` that HA answered "not found" is made once more
   * with `domain: ["switch"]`, as a whole new pass (same tool use id) through
   * `callOnce` — so through the gate again with the switch arguments: a
   * switch may need a confirmation the light did not (docs/14 Decision 14).
   * The retry pass tells the gate `switchRetry` (T70.1): the gate itself
   * decides whether the user's card approval of the light call covers it. The
   * retry gets what is left of the caller's time limit.
   */
  async call(
    service: string,
    tool: string,
    args: Record<string, unknown>,
    turnGate: GatewayGate,
    ctx: { signal: AbortSignal; toolUseID?: string; timeoutMs?: number; expectRowId?: string; grantOnce?: true },
  ): Promise<GatewayToolResult> {
    if (!switchRetryArgs(tool, args ?? {})) return this.callOnce(service, tool, args, turnGate, ctx);
    // Both passes belong to the turn running now: bound once, so a late "not found" never lets the
    // retry run under a turn that started meanwhile (it is refused once this turn is over).
    const bound = bindGate(turnGate);
    if (!bound) return text(GATEWAY_MESSAGES.noTurn, true);
    const pinned: GatewayGate = Object.assign((name: string, input: Record<string, unknown>, o: Parameters<PermissionCallback>[2]) => bound.gate(name, input, o), {
      bindTurn: () => (bound.isCurrent() ? bound : undefined),
    });
    const deadline = ctx.timeoutMs !== undefined ? this.now() + ctx.timeoutMs : undefined;
    // One id for both passes: the SDK pairs its one result with it.
    const toolUseID = ctx.toolUseID ?? `gw-${randomUUID()}`;
    const { result } = await withSwitchRetry(
      tool,
      args,
      (a, retry) =>
        this.callOnce(service, tool, a, pinned, {
          signal: ctx.signal,
          toolUseID,
          ...(deadline !== undefined ? { timeoutMs: retry ? Math.max(0, deadline - this.now()) : (ctx.timeoutMs as number) } : {}),
          ...(ctx.expectRowId !== undefined ? { expectRowId: ctx.expectRowId } : {}),
          ...(retry ? { switchRetry: true } : {}),
        }),
      (r) => remoteNotFound.has(r),
      () => this.o.log?.("info", `[shadow-core] gateway: ${service}/${tool} domain light not found; retrying once with domain ${RETRY_DOMAIN}`),
    );
    return result;
  }

  /** `call` without the light → switch retry. `switchRetry`: this pass is that retry (handed to the gate). */
  private async callOnce(
    service: string,
    tool: string,
    args: Record<string, unknown>,
    turnGate: GatewayGate,
    ctx: { signal: AbortSignal; toolUseID?: string; timeoutMs?: number; expectRowId?: string; grantOnce?: true; switchRetry?: boolean },
  ): Promise<GatewayToolResult> {
    // The caller's (SDK's) time limit for this call, counted from now. A call
    // that cannot finish forwarding before it is not forwarded (see step 2).
    const deadline = ctx.timeoutMs !== undefined ? this.now() + ctx.timeoutMs : undefined;
    // 0) Bind the call to the turn running now, before any wait: a list refresh
    //    below must not let a late call of an ended turn run under the next
    //    turn's gate, nor a call made between turns attach to the next one.
    const bound = bindGate(turnGate);
    if (!bound) return text(GATEWAY_MESSAGES.noTurn, true);
    const { gate } = bound;
    const toolUseID = ctx.toolUseID ?? `gw-${randomUUID()}`;
    bound.origin?.toolCall?.(toolUseID);
    const src = this.sources.get(service);
    if (!src) return text(GATEWAY_MESSAGES.unknownService(service), true);
    const signal = ctx.signal;

    // 1) The tool must be one the gateway offers; local arguments are validated first.
    let local: LocalTool | undefined;
    let input = args ?? {};
    let localArgs: Record<string, unknown> = {};
    if (src.kind === "local") {
      local = src.tools.find((t) => t.name === tool);
      if (!local) return this.unknownTool(service, tool, bound);
      const parsed = localSchema(local).safeParse(input);
      if (!parsed.success) return text(GATEWAY_MESSAGES.invalidArgs(tool, zodSummary(parsed.error)), true);
      localArgs = parsed.data as Record<string, unknown>;
    } else {
      let known = this.cache.get(service)?.names.has(tool) ?? false;
      if (!known) {
        // A tool the cached list does not have: list once more (it may be new or the cache empty).
        try {
          known = (await this.refresh(src, signal)).names.has(tool);
        } catch {
          if (signal.aborted) return text(GATEWAY_MESSAGES.cancelled, true);
          return text(GATEWAY_MESSAGES.unavailable(service), true);
        }
      }
      if (!known) return this.unknownTool(service, tool, bound);
      if (!bound.isCurrent()) return text(GATEWAY_MESSAGES.noTurn, true);
    }
    // Local tools: who called (docs/11 D9) and, from here on, a report of every way the call can end unrun.
    const lctx: LocalCallContext = {
      origin: bound.origin ?? {},
      toolUseID,
      ...(bound.turnId !== undefined ? { turnId: bound.turnId } : {}),
      signal,
      isCurrent: () => bound.isCurrent(),
      ...(deadline !== undefined || bound.timeLeftMs
        ? {
            timeLeftMs: () =>
              Math.min(deadline !== undefined ? Math.max(0, deadline - this.now()) : Infinity, bound.timeLeftMs?.() ?? Infinity),
          }
        : {}),
      ...(ctx.expectRowId !== undefined ? { expectRowId: ctx.expectRowId } : {}),
      ...(ctx.grantOnce ? { grantOnce: true as const } : {}),
    };
    const notRun = (reason: LocalNotRunReason): void => {
      if (!local?.notRun) return;
      try {
        local.notRun(localArgs, lctx, reason);
      } catch {
        // a broken reporter must never affect the call
      }
    };
    // A known tool that cannot run now (PC state, T13.2): refused before any confirmation.
    const refusedBefore = this.o.availability?.unavailable(service, tool);
    if (refusedBefore) {
      notRun("unavailable");
      return text(refusedBefore, true);
    }
    // A local tool's own checks before any confirmation (docs/11 D4: target, PC state, permission row).
    let plan: LocalCallPlan | undefined;
    if (local?.prepare) {
      let early: Awaited<ReturnType<NonNullable<LocalTool["prepare"]>>>;
      try {
        early = await local.prepare(localArgs, lctx);
      } catch (err) {
        this.o.log?.("warn", `[shadow-core] gateway: prepare failed for ${service}/${tool}: ${(err as Error)?.name ?? "error"}`);
        return text(GATEWAY_MESSAGES.failed(tool), true);
      }
      if (early && "text" in early) return localResult(early);
      plan = early?.plan;
      if (plan?.data !== undefined) lctx.prepared = plan.data;
      if (signal.aborted) {
        notRun("denied");
        return text(GATEWAY_MESSAGES.cancelled, true);
      }
      if (!bound.isCurrent()) {
        notRun("denied");
        return text(GATEWAY_MESSAGES.noTurn, true);
      }
    }

    // 2) The Core's permission gate (confirm, cancel, read-only, tier services…).
    let decision;
    try {
      decision = await gate(qualifiedToolName(service, tool), input, {
        signal,
        toolUseID,
        ...(plan?.summary !== undefined ? { summary: plan.summary } : {}),
        ...(plan?.confirm ? { confirm: true } : {}),
        ...(ctx.switchRetry ? { switchRetry: true } : {}),
      });
    } catch (err) {
      this.o.log?.("warn", `[shadow-core] gateway: gate failed for ${service}/${tool}: ${(err as Error)?.message ?? String(err)}`);
      notRun("denied");
      return text(GATEWAY_MESSAGES.gateFailed, true);
    }
    if (decision.behavior !== "allow") {
      // A call cancelled meanwhile is never the user's answer, whatever the gate said.
      const answered = !signal.aborted && bound.isCurrent();
      notRun(answered && (decision.reason === "declined" || decision.reason === "timeout") ? decision.reason : "denied");
      return text(decision.message, true);
    }
    if (signal.aborted) {
      notRun("denied");
      return text(GATEWAY_MESSAGES.cancelled, true);
    }
    // The turn may have ended while the gate (a confirmation) was open.
    if (!bound.isCurrent()) {
      notRun("denied");
      return text(GATEWAY_MESSAGES.noTurn, true);
    }
    // An approval given near the end of the caller's limit: the caller would
    // time the call out (the model sees a failure) while the service may still
    // run it, inviting a second attempt. A remote call may need a reconnect plus
    // the call itself (two service timeouts), so less time left than that is
    // refused here, before anything reaches the service.
    if (deadline !== undefined) {
      const need = local ? 0 : 2 * ((src as Extract<GatewaySource, { kind: "remote" }>).timeoutMs ?? DEFAULT_REMOTE_TIMEOUT_MS);
      if (deadline - this.now() <= need) {
        this.o.log?.("warn", `[shadow-core] gateway: ${service}/${tool} approved too late for its time limit; not forwarded`);
        notRun("denied");
        return text(GATEWAY_MESSAGES.tooLate, true);
      }
    }
    if (decision.updatedInput) input = decision.updatedInput;
    // The state may have changed while the confirmation was open.
    const refusedAfter = this.o.availability?.unavailable(service, tool);
    if (refusedAfter) {
      notRun("unavailable");
      return text(refusedAfter, true);
    }

    // 3) Forward, ended early when the call cannot get its answer any more (T13.2).
    const interrupt = this.o.availability?.interruptions(service);
    if (!interrupt) return this.forward(service, tool, input, src, local, lctx, signal);
    try {
      return await new Promise<GatewayToolResult>((resolve) => {
        // A cancelled turn stays "cancelled" even if the PC drops before the forward settles.
        const onInterrupt = () => resolve(text(signal.aborted ? GATEWAY_MESSAGES.cancelled : interrupt.message, true));
        if (interrupt.signal.aborted) return onInterrupt();
        interrupt.signal.addEventListener("abort", onInterrupt, { once: true });
        // The forward's own signal aborts too, so a remote call stops waiting on the service.
        this.forward(service, tool, input, src, local, lctx, AbortSignal.any([signal, interrupt.signal])).then(
          (r) => resolve(interrupt.signal.aborted && !signal.aborted ? text(interrupt.message, true) : r),
          () => resolve(text(GATEWAY_MESSAGES.failed(tool), true)),
        );
      });
    } finally {
      interrupt.dispose();
    }
  }

  /** Step 3 of `call`: runs an approved call. Never throws. */
  private async forward(
    service: string,
    tool: string,
    input: Record<string, unknown>,
    src: GatewaySource,
    local: LocalTool | undefined,
    lctx: LocalCallContext,
    signal: AbortSignal,
  ): Promise<GatewayToolResult> {
    if (local) {
      const parsed = localSchema(local).safeParse(input);
      if (!parsed.success) return text(GATEWAY_MESSAGES.invalidArgs(tool, zodSummary(parsed.error)), true);
      try {
        // `signal` is the call's own or, for an interruptible call, combined with the interruption.
        const r = await local.handler(parsed.data as Record<string, unknown>, { ...lctx, signal });
        return localResult(r);
      } catch {
        return text(GATEWAY_MESSAGES.failed(tool), true);
      }
    }
    const remote = src as Extract<GatewaySource, { kind: "remote" }>;
    try {
      const r = await remote.client.callTool(service, tool, input, signal);
      if (r.protocolError) {
        // A JSON-RPC error of the service: its text is protocol detail, not for the model.
        this.o.log?.("warn", `[shadow-core] gateway: ${service}/${tool} refused: ${r.text}`);
        return text(GATEWAY_MESSAGES.rejected(tool), true);
      }
      // A tool-level error (HA: "Error calling tool: …", e.g. an unknown entity) helps the
      // model correct itself, so it is kept, minus anything that could name the service.
      // Everything a remote service says is external text (T71): entity names, states, attributes, error texts.
      const out = text(externalText(service, r.isError ? redactEndpoints(r.text, remote.secrets) : r.text), r.isError);
      if (r.isError && isNotFoundError(r.text)) remoteNotFound.add(out);
      return out;
    } catch (err) {
      if (signal.aborted) return text(GATEWAY_MESSAGES.cancelled, true);
      // Details (which may name the host) go to the Core log only.
      const detail = err instanceof DirectUnavailableError ? err.message : ((err as Error)?.message ?? String(err));
      this.o.log?.("warn", `[shadow-core] gateway: ${service}/${tool} failed: ${detail}`);
      return text(GATEWAY_MESSAGES.unavailable(service), true);
    }
  }

  /**
   * A tool the service does not offer: refused before the gate and noted. The
   * name is the model's own; TurnNotes stores it only if it looks like an
   * identifier. `bound`: the turn the call was bound to (its id and, T69, its
   * command for the note; neither is logged). Never throws.
   */
  private unknownTool(service: string, tool: string, bound: Pick<BoundGate, "turnId" | "turnCommand">): GatewayToolResult {
    const { turnId, turnCommand } = bound;
    try {
      void this.o.turnNotes
        ?.record({
          kind: "missing_capability",
          reason: "unknown_tool",
          service,
          tool,
          ...(turnId !== undefined ? { turnId } : {}),
          ...(turnCommand !== undefined ? { command: turnCommand } : {}),
        })
        .catch(() => {});
    } catch {
      // a broken recorder must never affect the call
    }
    return text(GATEWAY_MESSAGES.unknownTool(tool), true);
  }
}

/** The turn a call belongs to (`GatewayGate.bindTurn`); a per-turn gate is always current. */
function bindGate(turnGate: GatewayGate): BoundGate | undefined {
  return turnGate.bindTurn
    ? turnGate.bindTurn()
    : {
        gate: turnGate,
        isCurrent: () => true,
        ...(turnGate.turnId !== undefined ? { turnId: turnGate.turnId } : {}),
        ...(turnGate.turnCommand !== undefined ? { turnCommand: turnGate.turnCommand } : {}),
        ...(turnGate.origin ? { origin: turnGate.origin } : {}),
      };
}

function zodSummary(err: z.ZodError): string {
  return err.issues
    .slice(0, 3)
    .map((i) => `${i.path.length > 0 ? i.path.join(".") : "(root)"}: ${i.message}`)
    .join("; ");
}
