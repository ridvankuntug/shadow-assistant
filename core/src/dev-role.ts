/**
 * The Pi side of the development Core's write link (docs/13 §7.7, M7, K10a;
 * T21.3). The development Core (SHADOW_ROLE=dev, on the PC) never writes
 * memory or dev-notes itself; it sends them, and its notifications, to the
 * Pi Core over a `/ws` connection that says `hello.role:"dev"`.
 *
 * Who may open it (all checked by server.ts with `DevRole.refusal`, after the
 * token and protocol checks every hello gets):
 * - the feature is on: `CORE_DEV_ROLE_DEVICES` lists at least one device,
 *   `CORE_AGENT_SOURCE` is one IPv4 address (not 0.0.0.0) and the Core runs in
 *   role prod (a development Core never takes the link: its stores are read
 *   only). Otherwise every `role:"dev"` hello is refused and `welcome` does not
 *   list `dev_role`;
 * - the token's device is in `CORE_DEV_ROLE_DEVICES`;
 * - the connection came in on a plain listener, never the TLS one (the TLS
 *   listener is for browsers on the LAN; docs/13 §4.2);
 * - the socket's peer address (`req.socket.remoteAddress`, never a header) is
 *   `CORE_AGENT_SOURCE`, also in its IPv4-mapped IPv6 form, the same rule as
 *   `/agent` (docs/13 §1.2). A loopback peer passes only when
 *   `CORE_AGENT_SOURCE` itself is 127.0.0.1.
 * A refusal is `error unauthorized` + close 4401, the same answer whichever
 * check failed (the log line names it). A device in `CORE_DEV_ROLE_DEVICES`
 * that says hello without `role` is refused the same way (`isDevDevice`): its
 * token is a write-link token, never a normal client's, also while the
 * feature is off. Its `POST /device/state` gets 401 for the same reason.
 *
 * What the session may do (`DevLinkSession`): send `dev_write` and
 * `dev_notify` only (protocol.ts `parseDevClientFrame`); every other frame,
 * `ping` included, gets `error not_allowed` and does nothing. No `Session` is
 * built for it, so it has no model turn, no PC / HA tool, no history, no
 * confirmation, no speech; it is not attached to the notification center and
 * not in the server's broadcast set, so it receives none of `state`,
 * `services`, `pc`, `dev_count`, `pc_permissions_count`, `notification`, and
 * never counts as a speaker for urgent speech. It gets `welcome`, then one
 * `dev_write_result` per frame (also for `dev_notify`), in frame order.
 *
 * Limits: a frame over MAX_DEV_FRAME_BYTES (text or binary) closes the socket
 * (1009, server.ts) and nothing after it is applied; the socket layer itself
 * still buffers a frame up to MAX_FRAME_BYTES first, as for every client;
 * at most DEV_RATE_MAX frames (binary and refused ones included) per DEV_RATE_WINDOW_MS per session and at most
 * DEV_QUEUE_MAX frames waiting, beyond either `error busy` (nothing applied);
 * at most MAX_DEV_NOTIFICATIONS `dev` items in the inbox (NotificationStore
 * `sourceLimits`), beyond `rejected` / `full`; at most MAX_CATALOG_SERVICES
 * services in the dev-notes catalog for a `catalog` op to add one.
 *
 * Writes go through the Pi's own stores and their checks (`devWriteHandlers`):
 * memory through `MemoryStore.add` / `forget` (normal form, output filters,
 * tombstones, budgets), dev-notes through `DevNotes` / `TurnNotes`,
 * notifications through `NotificationCenter.raise`. Every payload is checked
 * first against its fixed shape (docs/02 "Development Core link"): an unknown
 * field, a wrong type or an over-long value is `bad_request` and nothing is
 * written. New records carry `origin:"dev"`. The link does not depend on the
 * PC's development switch (`agent_mode`): it only needs the settings above.
 */
import { isIP } from "node:net";
import { agentSourceAllowed } from "./agent-channel.js";
import type { DeviceTokens } from "./auth.js";
import { parseDeviceList } from "./config.js";
import { normalizeTurnInput, type CatalogEntry, type DevNotes, type NoteStatus, type TurnNoteInput, type TurnNotes } from "./dev-notes.js";
import type { MemoryStore } from "./memory/store.js";
import { noteEntry } from "./memory/tools.js";
import { isEntryId, MEMORY_BUDGETS } from "./memory/types.js";
import { MAX_BODY_CHARS, MAX_KEY_CHARS, MAX_TITLE_CHARS, type RaiseResult } from "./notifications.js";
import {
  onlyKeys,
  parseDevClientFrame,
  type DevClientFrame,
  type DevWriteErrorCode,
  type DevWriteKind,
  type ServerFrame,
} from "./protocol.js";
import type { CoreRole } from "./role.js";
import type { Logger, NotificationCenter, SessionInfo } from "./session.js";

/** The one `hello.role` value the Core knows. */
export const DEV_ROLE = "dev";
/** `source` of the inbox items the development Core sends (`dev_notify`). */
export const DEV_NOTIFICATION_SOURCE = "dev";
/** Most `dev` items the inbox holds (NotificationStore `sourceLimits`). */
export const MAX_DEV_NOTIFICATIONS = 100;
/** Frames per session per window (all frames, also refused ones). */
export const DEV_RATE_MAX = 60;
export const DEV_RATE_WINDOW_MS = 10_000;
/** Frames of one session waiting to be applied. */
export const DEV_QUEUE_MAX = 32;

/** Limits of the payload shapes (docs/02 "Development Core link"). */
export const MAX_CATALOG_TOOLS = 1000;
/** Most services in the Pi's tools.json catalog a `catalog` op may add one to (the catalog is never pruned). */
export const MAX_CATALOG_SERVICES = 64;
export const MAX_NOTE_STATUS_KEY_CHARS = 2048;
const MAX_WIRE_NAME_CHARS = 128;
const MAX_WANDER_TOOLS_WIRE = 50;
/** Tool, service and rule names on the link: identifier characters only (as dev-notes stores them). */
const WIRE_NAME_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const CATALOG_LEVELS: ReadonlySet<string> = new Set(["read", "write", "confirm", "deny"]);

/** Which kind of listener a `/ws` connection came in on. */
export type ListenerKind = "plain" | "tls";

// ---------------------------------------------------------------------------
// Settings

export interface DevRoleConfig {
  /** CORE_DEV_ROLE_DEVICES (lower case, as from DEVICE_TOKEN_<NAME>). */
  devices: ReadonlySet<string>;
  /** CORE_AGENT_SOURCE when it is one usable IPv4 address. */
  source?: string;
  /** Whether `role:"dev"` can be accepted at all (feature `dev_role`). */
  enabled: boolean;
}

/**
 * Listed devices whose token is also another device's token (same digest).
 * `authenticate` answers the first match, so such a token could open a normal
 * session as the other device: the Core refuses to start (index.ts).
 */
export function sharedDevTokens(devices: ReadonlySet<string>, tokens: DeviceTokens): string[] {
  const out: string[] = [];
  for (const d of devices) {
    const mine = tokens.digests.get(d);
    if (!mine) continue;
    for (const [other, digest] of tokens.digests) {
      if (other !== d && digest.equals(mine)) {
        out.push(d);
        break;
      }
    }
  }
  return out;
}

/**
 * Reads CORE_DEV_ROLE_DEVICES and CORE_AGENT_SOURCE (the latter shared with
 * `/agent`, but read here on its own: the link does not need CORE_AGENT_TOKEN).
 * Never throws: a missing or bad setting leaves the link off with a warning.
 */
export function loadDevRoleConfig(
  env: NodeJS.ProcessEnv,
  o: { role: CoreRole; tokens?: DeviceTokens },
): { config: DevRoleConfig; warnings: string[] } {
  const devices = new Set(parseDeviceList(env.CORE_DEV_ROLE_DEVICES));
  const warnings: string[] = [];
  if (devices.size === 0) return { config: { devices, enabled: false }, warnings };
  const raw = env.CORE_AGENT_SOURCE?.trim() ?? "";
  const source = isIP(raw) === 4 && raw !== "0.0.0.0" ? raw : undefined;
  for (const d of devices) {
    if (o.tokens && !o.tokens.digests.has(d)) warnings.push(`CORE_DEV_ROLE_DEVICES: '${d}' has no DEVICE_TOKEN_<NAME>; ignored in practice`);
  }
  if (!source) {
    warnings.push(
      "CORE_DEV_ROLE_DEVICES is set but CORE_AGENT_SOURCE is missing or not one IPv4 address: the development Core's write link is off (the listed devices are still refused as normal clients)",
    );
  }
  if (o.role !== "prod") {
    warnings.push("CORE_DEV_ROLE_DEVICES is ignored in role dev: a development Core never takes the write link (the listed devices are still refused as normal clients)");
  }
  return { config: { devices, ...(source ? { source } : {}), enabled: source !== undefined && o.role === "prod" }, warnings };
}

/** Why a `role:"dev"` hello is refused (logged; the client always gets the same answer). */
export type DevRoleRefusal = "off" | "device" | "listener" | "source";

export function devRoleRefusal(
  config: DevRoleConfig,
  device: string,
  remoteAddress: string | undefined,
  listener: ListenerKind,
): DevRoleRefusal | undefined {
  if (!config.enabled || config.source === undefined) return "off";
  if (!config.devices.has(device)) return "device";
  if (listener !== "plain") return "listener";
  if (!agentSourceAllowed(remoteAddress, config.source)) return "source";
  return undefined;
}

const REFUSAL_TEXT: Readonly<Record<DevRoleRefusal, string>> = {
  off: "the write link is off (CORE_DEV_ROLE_DEVICES / CORE_AGENT_SOURCE)",
  device: "device is not in CORE_DEV_ROLE_DEVICES",
  listener: "not on a plain listener",
  source: "source address is not CORE_AGENT_SOURCE",
};

/** Log text of a refusal (no address, no token). */
export function devRoleRefusalText(r: DevRoleRefusal): string {
  return REFUSAL_TEXT[r];
}

// ---------------------------------------------------------------------------
// Applying writes

export type DevApplyResult = { ok: true } | { ok: false; code: DevWriteErrorCode; message: string; reason?: string };

export interface DevLinkHandlers {
  write(kind: DevWriteKind, payload: Record<string, unknown>): Promise<DevApplyResult>;
  notify(item: Record<string, unknown>): Promise<DevApplyResult>;
}

/** The Pi's stores the link writes to. */
export interface DevWriteTargets {
  /** Absent: memory is off (CORE_MEMORY=off); memory writes are `unsupported`. */
  memory?: Pick<MemoryStore, "add" | "forget">;
  toolNotes: Pick<DevNotes, "recordCatalog" | "setStatus" | "read">;
  turnNotes: Pick<TurnNotes, "record" | "setStatus">;
  /** A dev-notes change was applied (the Development tab recounts its badge). */
  devNotesChanged?: () => void;
  notifications: Pick<NotificationCenter, "raise">;
}

const bad = (message: string): DevApplyResult => ({ ok: false, code: "bad_request", message });
const OK: DevApplyResult = { ok: true };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isStr = (v: unknown, max: number, min = 1): v is string => typeof v === "string" && v.length >= min && v.length <= max;
const isName = (v: unknown): v is string => typeof v === "string" && WIRE_NAME_RE.test(v);
const isNameList = (v: unknown, max: number): v is string[] => Array.isArray(v) && v.length <= max && v.every(isName);

/**
 * `memory_note`: `{kind, text, keywords?}` or `{kind:"lesson", rule, target, keywords?}`.
 * Checked like the tool's arguments (`noteEntry`), then `MemoryStore.add` with
 * `source {by:"tool", origin:"dev"}` runs the store's normal form and filters.
 */
async function memoryNote(memory: DevWriteTargets["memory"], p: Record<string, unknown>): Promise<DevApplyResult> {
  if (!memory) return { ok: false, code: "unsupported", message: "memory is off on this Core" };
  if (!onlyKeys(p, ["kind", "text", "rule", "target", "keywords"])) return bad("memory_note payload has unknown fields");
  if (p.text !== undefined && !isStr(p.text, MEMORY_BUDGETS.textMaxChars)) return bad(`memory_note.text must be 1..${MEMORY_BUDGETS.textMaxChars} chars`);
  if (p.rule !== undefined && typeof p.rule !== "string") return bad("memory_note.rule must be a string");
  if (p.target !== undefined && !isStr(p.target, MEMORY_BUDGETS.textMaxChars)) return bad("memory_note.target must be a short string");
  const kw = p.keywords;
  if (kw !== undefined && !(Array.isArray(kw) && kw.length <= MEMORY_BUDGETS.keywordsMax && kw.every((k) => isStr(k, 40)))) {
    return bad(`memory_note.keywords must be at most ${MEMORY_BUDGETS.keywordsMax} strings of 1..40 chars`);
  }
  const entry = noteEntry({
    kind: typeof p.kind === "string" ? p.kind : undefined,
    text: p.text as string | undefined,
    rule: p.rule as string | undefined,
    target: p.target as string | undefined,
  });
  if (!entry.ok) return bad("memory_note payload is not a valid note (kind, text or rule + target)");
  const r = await memory.add({
    kind: entry.kind,
    text: entry.text,
    keywords: (kw as string[] | undefined) ?? [],
    source: { by: "tool", origin: "dev" },
  });
  if (r.ok) return OK;
  if (r.reason === "write_failed") return { ok: false, code: "unavailable", message: "memory could not be written", reason: r.reason };
  return { ok: false, code: "rejected", message: "the memory store refused the note", reason: r.reason };
}

/**
 * `memory_forget`: `{ids:[…]}` only, 1..entriesMax entry ids. Existing entries
 * are removed and tombstoned like a UI delete; unknown ids change nothing
 * (none known = `unknown_item`). No `all`, no free text: the Pi forgets only
 * entries that exist.
 */
async function memoryForget(memory: DevWriteTargets["memory"], p: Record<string, unknown>): Promise<DevApplyResult> {
  if (!memory) return { ok: false, code: "unsupported", message: "memory is off on this Core" };
  if (!onlyKeys(p, ["ids"])) return bad("memory_forget payload takes only ids");
  const ids = p.ids;
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > MEMORY_BUDGETS.entriesMax || !ids.every(isEntryId)) {
    return bad(`memory_forget.ids must be 1..${MEMORY_BUDGETS.entriesMax} entry ids`);
  }
  const r = await memory.forget({ ids: [...new Set(ids as string[])] });
  // `pending`: recorded and hidden already; completed before the next store operation (as a UI delete).
  if (!r.ok && !r.pending) return { ok: false, code: "unavailable", message: "memory could not be written" };
  if (r.ok && r.removed.length === 0) return { ok: false, code: "unknown_item", message: "no such memory entry" };
  return OK;
}

/** One `tools` entry of a catalog op. */
function catalogEntry(v: unknown): CatalogEntry | undefined {
  if (!isObj(v) || !onlyKeys(v, ["name", "classified", "level"])) return undefined;
  if (!isName(v.name) || typeof v.classified !== "boolean" || typeof v.level !== "string" || !CATALOG_LEVELS.has(v.level)) return undefined;
  return { name: v.name, classified: v.classified, level: v.level };
}

/** Allowed fields of each turn-note kind on the link (`TurnNoteWire`): [required, optional]. */
const TURN_FIELDS: Readonly<Record<string, readonly [readonly string[], readonly string[]]>> = {
  missing_capability: [["kind", "reason", "tool"], ["service"]],
  wandering: [["kind", "trigger", "tier", "routeSource", "tools"], ["routeRule"]],
  tool_error: [["kind", "service", "tool", "errorClass"], []],
  rule_suspended: [["kind", "ruleId", "reason"], []],
  unknown_name: [["kind", "name"], []],
};

/** Turn-note fields that hold a tool, service, route or rule name: identifier characters only (never stored as "?"). */
const TURN_NAME_FIELDS: ReadonlySet<string> = new Set(["tool", "service", "routeSource", "routeRule", "ruleId"]);

/** A turn note of the link, or a reason it is not one. Enum values are checked by `normalizeTurnInput`. */
function turnNote(v: unknown): TurnNoteInput | string {
  if (!isObj(v) || typeof v.kind !== "string") return "dev_note.note must be an object with a kind";
  const fields = TURN_FIELDS[v.kind];
  if (!fields) return "dev_note.note.kind is unknown";
  const [required, optional] = fields;
  if (!onlyKeys(v, [...required, ...optional])) return "dev_note.note has unknown fields";
  for (const k of required) if (v[k] === undefined) return `dev_note.note.${k} is missing`;
  for (const [k, x] of Object.entries(v)) {
    if (k === "tier") {
      if (typeof x !== "number") return "dev_note.note.tier must be a number";
    } else if (k === "tools") {
      if (!isNameList(x, MAX_WANDER_TOOLS_WIRE)) return `dev_note.note.tools must be at most ${MAX_WANDER_TOOLS_WIRE} names`;
    } else if (TURN_NAME_FIELDS.has(k)) {
      if (!isName(x)) return `dev_note.note.${k} must be a name`;
    } else if (!isStr(x, MAX_WIRE_NAME_CHARS)) return `dev_note.note.${k} must be 1..${MAX_WIRE_NAME_CHARS} chars`;
  }
  const input = v as unknown as TurnNoteInput;
  return normalizeTurnInput(input) ? input : "dev_note.note has an invalid value";
}

/** `dev_note`: one `DevNoteOp` (dev-notes.ts), applied with `origin:"dev"`. */
async function devNote(t: DevWriteTargets, p: Record<string, unknown>): Promise<DevApplyResult> {
  switch (p.op) {
    case "catalog": {
      if (!onlyKeys(p, ["op", "service", "tools", "exactRules"])) return bad("dev_note catalog has unknown fields");
      if (!isName(p.service)) return bad("dev_note.service must be a name");
      if (!Array.isArray(p.tools) || p.tools.length > MAX_CATALOG_TOOLS) return bad(`dev_note.tools must be at most ${MAX_CATALOG_TOOLS} entries`);
      const tools = p.tools.map(catalogEntry);
      if (tools.some((x) => x === undefined)) return bad("dev_note.tools entries must be {name, classified, level}");
      if (!isNameList(p.exactRules, MAX_CATALOG_TOOLS)) return bad("dev_note.exactRules must be names");
      // The catalog keeps every service it has seen: a new one only while there is room.
      const catalog = (await t.toolNotes.read()).catalog;
      if (!Object.hasOwn(catalog, p.service) && Object.keys(catalog).length >= MAX_CATALOG_SERVICES) {
        return { ok: false, code: "rejected", message: "the dev-notes catalog is full", reason: "full" };
      }
      await t.toolNotes.recordCatalog(p.service, tools as CatalogEntry[], p.exactRules, { origin: "dev" });
      t.devNotesChanged?.();
      return OK;
    }
    case "turn": {
      if (!onlyKeys(p, ["op", "note"])) return bad("dev_note turn has unknown fields");
      const note = turnNote(p.note);
      if (typeof note === "string") return bad(note);
      await t.turnNotes.record(note, { origin: "dev" });
      t.devNotesChanged?.();
      return OK;
    }
    case "status": {
      if (!onlyKeys(p, ["op", "file", "key", "status"])) return bad("dev_note status has unknown fields");
      if (p.file !== "tools" && p.file !== "turns") return bad('dev_note.file must be "tools" or "turns"');
      if (!isStr(p.key, MAX_NOTE_STATUS_KEY_CHARS)) return bad(`dev_note.key must be 1..${MAX_NOTE_STATUS_KEY_CHARS} chars`);
      if (p.status !== "ignored" && p.status !== "fixed") return bad('dev_note.status must be "ignored" or "fixed"');
      const notes = p.file === "tools" ? t.toolNotes : t.turnNotes;
      const found = await notes.setStatus(p.key, p.status as NoteStatus);
      if (!found) return { ok: false, code: "unknown_item", message: "no such dev note" };
      t.devNotesChanged?.();
      return OK;
    }
    default:
      return bad('dev_note.op must be "catalog", "turn" or "status"');
  }
}

/** Leading `[dev]` markers (any case, repeated) of a title from the development Core. */
const DEV_TITLE_PREFIX_RE = /^(?:\s*\[dev\])+\s*/i;

/** The title without the development Core's own `[dev]` marker(s): the Pi stores it plain and adds `[dev] ` once when it sends it. */
export function stripDevTitlePrefix(title: string): string {
  return title.replace(DEV_TITLE_PREFIX_RE, "").trim();
}

/**
 * `dev_notify`: `item {title, body?, key?}`. Stored as source `dev`, urgency
 * `normal` (never spoken: decision 4 / R1), `origin:"dev"`, the title without
 * a `[dev]` marker; clients get it with `[dev] ` in front (NotificationCenter).
 * A `key` dedupes like a producer's key (in the `dev` source only, so it never
 * touches the Pi's own items); "Tekrar gösterme" works on it as on any keyed item.
 */
async function devNotify(t: DevWriteTargets, item: Record<string, unknown>): Promise<DevApplyResult> {
  if (!onlyKeys(item, ["title", "body", "key"])) return bad("dev_notify.item has unknown fields");
  if (!isStr(item.title, MAX_TITLE_CHARS + 32)) return bad(`dev_notify.item.title must be 1..${MAX_TITLE_CHARS} chars`);
  const title = stripDevTitlePrefix(item.title);
  if (title.length === 0 || title.length > MAX_TITLE_CHARS) return bad(`dev_notify.item.title must be 1..${MAX_TITLE_CHARS} chars`);
  if (item.body !== undefined && !isStr(item.body, MAX_BODY_CHARS, 0)) return bad(`dev_notify.item.body must be at most ${MAX_BODY_CHARS} chars`);
  if (item.key !== undefined && !isStr(item.key, MAX_KEY_CHARS)) return bad(`dev_notify.item.key must be 1..${MAX_KEY_CHARS} chars`);
  const r: RaiseResult = await t.notifications.raise({
    source: DEV_NOTIFICATION_SOURCE,
    ...(item.key !== undefined ? { key: item.key } : {}),
    urgency: "normal",
    title,
    body: (item.body as string | undefined) ?? "",
    origin: "dev",
  });
  if (r.ok) return OK;
  switch (r.reason) {
    case "suppressed":
    case "full":
      return { ok: false, code: "rejected", message: "the inbox did not take the notification", reason: r.reason };
    case "unavailable":
      return { ok: false, code: "unavailable", message: "the notifications file cannot be read" };
    case "invalid":
      return bad("dev_notify.item is not a valid notification");
    default:
      return { ok: false, code: "internal", message: "notification not raised" };
  }
}

/** The handlers of the link over the Pi's stores (module comment). */
export function devWriteHandlers(t: DevWriteTargets): DevLinkHandlers {
  return {
    write: (kind, payload) => {
      switch (kind) {
        case "memory_note":
          return memoryNote(t.memory, payload);
        case "memory_forget":
          return memoryForget(t.memory, payload);
        case "dev_note":
          return devNote(t, payload);
        case "memory_update":
          // Reserved (docs/13 §7.7): nothing produces it yet; no shape, so nothing is written.
          return Promise.resolve({ ok: false, code: "unsupported", message: "memory_update is not taken by this Core" });
        default:
          return Promise.resolve(bad("unknown kind"));
      }
    },
    notify: (item) => devNotify(t, item),
  };
}

// ---------------------------------------------------------------------------
// Session

export interface DevLinkSessionOptions {
  info: SessionInfo;
  send: (frame: ServerFrame) => void;
  handlers: DevLinkHandlers;
  logger: Logger;
  now?: () => number;
  rateMax?: number;
  rateWindowMs?: number;
  queueMax?: number;
}

/**
 * One `role:"dev"` connection (module comment). Frames are applied one after
 * the other in arrival order (a note and a later forget of it stay in order);
 * each gets one `dev_write_result` with its id.
 */
export class DevLinkSession {
  readonly info: SessionInfo;
  /** Arrival times of the frames in the current window. */
  private readonly arrivals: number[] = [];
  private waiting = 0;
  private chain: Promise<void> = Promise.resolve();
  private closed = false;
  /** Start of the window whose rate refusal was logged (one line per window). */
  private loggedWindow = -Infinity;

  constructor(private readonly o: DevLinkSessionOptions) {
    this.info = o.info;
  }

  /** Set by `close()`: no frame is taken any more. */
  get isClosed(): boolean {
    return this.closed;
  }

  /** A binary frame (its size is checked by the server): counted like any frame, then refused. */
  receiveBinary(): void {
    if (this.closed) return;
    if (!this.withinRate()) {
      this.o.send({ type: "error", code: "busy", message: "too many frames on the dev link; slow down" });
      return;
    }
    this.o.send({ type: "error", code: "bad_request", message: "binary frames are not supported" });
  }

  /** One text frame of the socket (its size is checked by the server). */
  receive(raw: string): void {
    if (this.closed) return;
    const parsed = parseDevClientFrame(raw);
    const id = parsed.ok ? parsed.frame.id : parsed.id;
    if (!this.withinRate()) {
      this.o.send({ type: "error", ...(id !== undefined ? { id } : {}), code: "busy", message: "too many frames on the dev link; slow down" });
      return;
    }
    if (!parsed.ok) {
      if (parsed.code === "not_allowed") this.o.logger.warn(`[shadow-core] dev link (device '${this.info.device}'): frame not allowed on a role dev session`);
      this.o.send({ type: "error", ...(id !== undefined ? { id } : {}), code: parsed.code, message: parsed.message });
      return;
    }
    if (this.waiting >= (this.o.queueMax ?? DEV_QUEUE_MAX)) {
      this.o.send({ type: "error", id: parsed.frame.id, code: "busy", message: "too many dev frames waiting; slow down" });
      return;
    }
    const frame = parsed.frame;
    this.waiting++;
    this.chain = this.chain
      .then(() => this.apply(frame))
      .finally(() => {
        this.waiting--;
      });
  }

  /** Waits for the frames already taken (shutdown: before the stores are flushed); no new one is taken. */
  close(): Promise<void> {
    this.closed = true;
    return this.chain;
  }

  private withinRate(): boolean {
    const now = (this.o.now ?? Date.now)();
    const windowMs = this.o.rateWindowMs ?? DEV_RATE_WINDOW_MS;
    while (this.arrivals.length > 0 && now - (this.arrivals[0] as number) >= windowMs) this.arrivals.shift();
    if (this.arrivals.length >= (this.o.rateMax ?? DEV_RATE_MAX)) {
      const start = this.arrivals[0] as number;
      if (start !== this.loggedWindow) {
        this.loggedWindow = start;
        this.o.logger.warn(`[shadow-core] dev link (device '${this.info.device}'): rate limit reached; frames refused`);
      }
      return false;
    }
    this.arrivals.push(now);
    return true;
  }

  private async apply(frame: DevClientFrame): Promise<void> {
    let r: DevApplyResult;
    try {
      r = frame.type === "dev_write" ? await this.o.handlers.write(frame.kind, frame.payload) : await this.o.handlers.notify(frame.item);
    } catch (err) {
      this.o.logger.warn(`[shadow-core] dev link write failed: ${(err as Error)?.name ?? "error"}`);
      r = { ok: false, code: "internal", message: "internal error" };
    }
    // Kind and result only: never the payload (it can hold user text).
    const what = frame.type === "dev_write" ? `dev_write ${frame.kind}` : "dev_notify";
    const outcome = r.ok ? "applied" : `not applied (${r.code}${r.reason ? `: ${r.reason}` : ""})`;
    this.o.logger.info(`[shadow-core] dev link (device '${this.info.device}'): ${what} ${outcome}`);
    this.o.send({ type: "dev_write_result", id: frame.id, ...r });
  }
}

// ---------------------------------------------------------------------------
// What server.ts uses

export interface DevRoleOptions {
  config: DevRoleConfig;
  handlers: DevLinkHandlers;
  logger: Logger;
  now?: () => number;
}

export class DevRole {
  constructor(private readonly o: DevRoleOptions) {}

  /** Feature `dev_role` in `welcome`. */
  get enabled(): boolean {
    return this.o.config.enabled;
  }

  /** A write-link device: refused as a normal client and on `POST /device/state` (module comment). */
  isDevDevice(device: string): boolean {
    return this.o.config.devices.has(device);
  }

  refusal(device: string, remoteAddress: string | undefined, listener: ListenerKind): DevRoleRefusal | undefined {
    return devRoleRefusal(this.o.config, device, remoteAddress, listener);
  }

  open(info: SessionInfo, send: (frame: ServerFrame) => void): DevLinkSession {
    return new DevLinkSession({ info, send, handlers: this.o.handlers, logger: this.o.logger, ...(this.o.now ? { now: this.o.now } : {}) });
  }
}
