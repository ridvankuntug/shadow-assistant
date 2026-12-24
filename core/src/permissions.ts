/**
 * Permission gate: maps every tool call the model attempts to a level from
 * services.yaml and decides allow / log / ask-the-user / deny.
 *
 *   read     → allowed
 *   write    → allowed and recorded (conversation log + process log)
 *   confirm  → paused until the user approves (button or voice); timeout = deny
 *   deny     → a services.yaml rule turned the tool off (T27): always denied,
 *              never asked; the model is told the tool is off
 *   built-in → always denied (the model only gets MCP tools)
 *   unknown  → confirm (safe default)
 *
 * Tools of a mirrored MCP service (`kind: mcp`, e.g. Home Assistant) that no
 * services.yaml rule names (exact or glob) are "unclassified": they are held at
 * `confirm` whatever the service default says, until a rule classifies them
 * (T7.y; the gateway records them in dev-notes as "new tool: classify").
 *
 * Tool-name globs match case-insensitively so `*Lock*` also catches `lock__…`.
 */
import { randomUUID } from "node:crypto";
import { isGlob, matchGlob } from "./glob.js";
import type { PermissionLevel, ServiceDef } from "./services.js";
import type { ConfirmResolvedBy } from "./protocol.js";

export const DEFAULT_CONFIRM_TIMEOUT_MS = 60_000;

export interface ToolIdentity {
  /** Name as the SDK reports it, e.g. `mcp__home-assistant__intent__HassTurnOff`. */
  full: string;
  /** Configured service the tool belongs to, if any. */
  service?: string;
  /** Tool name inside the service, e.g. `intent__HassTurnOff`. */
  tool: string;
  /** True for anything that is not an `mcp__` tool (Bash, Read, WebFetch, …). */
  builtin: boolean;
}

export interface LevelDecision {
  identity: ToolIdentity;
  /** `deny`: a built-in tool (`builtin_tool`) or a services.yaml `deny` rule (`rule:<pattern>`). */
  level: PermissionLevel | "deny";
  /** Short machine-readable reason, recorded in logs. */
  reason: string;
}

/**
 * Splits an SDK tool name into service + tool. The SDK names MCP tools
 * `mcp__<server>__<tool>`; HA's own tool names contain `__` as well
 * (`homeassistant__GetLiveContext`), so we match the configured service name
 * as a prefix instead of splitting on every `__`.
 */
export function identifyTool(full: string, serviceNames: readonly string[]): ToolIdentity {
  if (!full.startsWith("mcp__")) return { full, tool: full, builtin: true };
  const rest = full.slice("mcp__".length);
  // Longest match first so `foo-bar` wins over `foo`.
  const sorted = [...serviceNames].sort((a, b) => b.length - a.length);
  for (const name of sorted) {
    if (rest.startsWith(`${name}__`)) {
      return { full, service: name, tool: rest.slice(name.length + 2), builtin: false };
    }
  }
  const sep = rest.indexOf("__");
  return { full, tool: sep >= 0 ? rest.slice(sep + 2) : rest, builtin: false };
}

export interface PolicyOptions {
  /**
   * Smoke-test safety switch: everything that is not `read` is denied
   * without asking. Set via CORE_READ_ONLY=1.
   */
  readOnly?: boolean;
}

export class PermissionPolicy {
  private readonly byName: Map<string, ServiceDef>;

  constructor(
    services: readonly ServiceDef[],
    readonly options: PolicyOptions = {},
  ) {
    this.byName = new Map(services.filter((s) => s.enabled).map((s) => [s.name, s]));
  }

  get serviceNames(): string[] {
    return [...this.byName.keys()];
  }

  levelFor(fullName: string, input: Record<string, unknown> = {}): LevelDecision {
    const identity = identifyTool(fullName, this.serviceNames);
    if (identity.builtin) return { identity, level: "deny", reason: "builtin_tool" };
    const svc = identity.service ? this.byName.get(identity.service) : undefined;
    if (!svc) return { identity, level: "confirm", reason: "unknown_service" };

    // 1) exact rule, 2) first matching glob in file order, 3) service default
    //    (a mirrored MCP service's unclassified tool: at least confirm).
    let level: PermissionLevel = svc.permission;
    let reason = "service_default";
    const rule = findRule(svc, identity.tool);
    // A `deny` rule (T27): the tool is turned off; no argument can change that.
    if (rule?.level === "deny") return { identity, level: "deny", reason: `rule:${rule.pattern}` };
    if (rule) {
      level = rule.level;
      reason = `rule:${rule.pattern}`;
    } else if (svc.kind === "mcp" && level !== "confirm") {
      level = "confirm";
      reason = "unclassified_tool";
    }

    // 4) risky argument values escalate to confirm (never lower).
    if (level !== "confirm") {
      const hit = matchConfirmInputs(svc.confirmInputs, input);
      if (hit) return { identity, level: "confirm", reason: `input:${hit}` };
    }
    return { identity, level, reason };
  }

  /**
   * Whether a services.yaml rule (exact or glob) names this tool of this
   * service, and the level a call without risky arguments gets.
   */
  classifyTool(service: string, tool: string): { classified: boolean; level: PermissionLevel | "deny" } {
    const svc = this.byName.get(service);
    const level = this.levelFor(`mcp__${service}__${tool}`).level;
    return { classified: svc !== undefined && findRule(svc, tool) !== undefined, level };
  }

  /**
   * The services.yaml `confirm_inputs` value of the tool's service that `input`
   * hits (`"<arg>=<value>"`), or undefined. The write gate (docs/14 decision 9)
   * asks it with a named call's resolved `domain` / `device_class`.
   */
  confirmInputHit(identity: ToolIdentity, input: Record<string, unknown>): string | undefined {
    const svc = identity.service ? this.byName.get(identity.service) : undefined;
    return svc ? matchConfirmInputs(svc.confirmInputs, input) : undefined;
  }

  /** Whether the tool's service has services.yaml `target_check: true` (the write gate, docs/14). */
  targetChecked(identity: ToolIdentity): boolean {
    const svc = identity.service ? this.byName.get(identity.service) : undefined;
    return svc?.targetCheck === true;
  }

  /** The exact (non-glob) tool names the service's rules mention. */
  exactToolRules(service: string): string[] {
    return (this.byName.get(service)?.tools ?? []).filter((r) => !isGlob(r.pattern)).map((r) => r.pattern);
  }
}

function findRule(svc: ServiceDef, tool: string): ServiceDef["tools"][number] | undefined {
  return (
    svc.tools.find((r) => !isGlob(r.pattern) && r.pattern === tool) ??
    svc.tools.find((r) => isGlob(r.pattern) && matchGlob(r.pattern, tool, true))
  );
}

function matchConfirmInputs(rules: Record<string, string[]>, input: Record<string, unknown>): string | undefined {
  for (const [arg, values] of Object.entries(rules)) {
    const v = input[arg];
    const candidates = Array.isArray(v) ? v : [v];
    for (const c of candidates) {
      if (typeof c === "string" && values.includes(c.trim().toLowerCase())) return `${arg}=${c}`;
    }
  }
  return undefined;
}

// ---------------------------------------------------------------- voice answers

const YES_WORDS = new Set(["evet", "onayla", "onayliyorum", "tamam", "olur"]);
const NO_WORDS = new Set(["hayir", "iptal", "vazgec", "vazgectim"]);
const FILLER_WORDS = new Set(["lutfen", "et"]);
const MAX_ANSWER_WORDS = 3;

/** Lower-cases (Turkish rules), strips diacritics and punctuation. */
export function normalizeTurkish(text: string): string {
  return text
    .toLocaleLowerCase("tr-TR")
    .replace(/ı/g, "i")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** "Evet, hep bu" by voice (docs/14 Decision 7): one of these next to a yes-word. */
const REMEMBER_WORDS = new Set(["hep", "hatirla"]);
/** Allowed only together with a remember word ("evet hep bu"). */
const REMEMBER_FILLERS = new Set(["bu"]);

/** A voice confirm answer: `remember` = "evet hep bu" / "evet hatırla" (approve and keep the name). */
export interface VoiceAnswer {
  approved: boolean;
  remember: boolean;
}

/**
 * Interprets a short transcript as a confirm answer. Only a whole short
 * utterance made of yes-words (or no-words) counts; anything mixed or longer
 * returns null so it is not mistaken for an answer. A yes with `hep` or
 * `hatırla` ("evet hep bu", "evet hatırla", at most 3 words) also asks to
 * remember the name; a remember word without a yes-word, or next to a
 * no-word, is no answer.
 */
export function parseVoiceConfirm(text: string): VoiceAnswer | null {
  const words = normalizeTurkish(text).split(" ").filter(Boolean);
  if (words.length === 0 || words.length > MAX_ANSWER_WORDS) return null;
  let yes = 0;
  let no = 0;
  let remember = 0;
  let rememberFillers = 0;
  for (const w of words) {
    if (YES_WORDS.has(w)) yes++;
    else if (NO_WORDS.has(w)) no++;
    else if (REMEMBER_WORDS.has(w)) remember++;
    else if (REMEMBER_FILLERS.has(w)) rememberFillers++;
    else if (!FILLER_WORDS.has(w)) return null;
  }
  if (rememberFillers > 0 && remember === 0) return null;
  if (yes > 0 && no === 0) return { approved: true, remember: remember > 0 };
  if (no > 0 && yes === 0 && remember === 0) return { approved: false, remember: false };
  return null;
}

/** `parseVoiceConfirm` without the remember part: true (yes), false (no) or null. */
export function parseVoiceAnswer(text: string): boolean | null {
  return parseVoiceConfirm(text)?.approved ?? null;
}

// ---------------------------------------------------------------- confirm broker

/**
 * `cancel` is internal (turn cancelled / socket closed). On the wire it is
 * reported as `by: "button"` (a client action) with `approved: false`, because
 * the v1 contract only knows button | voice | timeout.
 */
export type ConfirmResolution = { approved: boolean; by: ConfirmResolvedBy | "cancel" };

export interface ConfirmRequest {
  requestId: string;
  turnId: string;
  tool: string;
  summary: string;
  expiresAt: number;
}

interface Pending {
  request: ConfirmRequest;
  resolve: (r: ConfirmResolution) => void;
  timer: NodeJS.Timeout;
}

/**
 * Holds pending confirmations for one session. The first resolution wins
 * (button, voice, timeout or cancel); later ones are ignored and `resolve`
 * returns false, so `confirm_resolved` is emitted exactly once.
 */
export class ConfirmBroker {
  private readonly pending = new Map<string, Pending>();

  constructor(
    private readonly timeoutMs: number = DEFAULT_CONFIRM_TIMEOUT_MS,
    private readonly onResolved: (req: ConfirmRequest, res: ConfirmResolution) => void = () => {},
    private readonly now: () => number = Date.now,
  ) {}

  open(turnId: string, tool: string, summary: string): { request: ConfirmRequest; result: Promise<ConfirmResolution> } {
    const request: ConfirmRequest = {
      requestId: `c-${randomUUID()}`,
      turnId,
      tool,
      summary,
      expiresAt: this.now() + this.timeoutMs,
    };
    let resolveFn!: (r: ConfirmResolution) => void;
    const result = new Promise<ConfirmResolution>((res) => (resolveFn = res));
    const timer = setTimeout(() => this.resolve(request.requestId, false, "timeout"), this.timeoutMs);
    timer.unref?.();
    this.pending.set(request.requestId, { request, resolve: resolveFn, timer });
    return { request, result };
  }

  /** Returns true if this call resolved the request (first wins). */
  resolve(requestId: string, approved: boolean, by: ConfirmResolution["by"]): boolean {
    const p = this.pending.get(requestId);
    if (!p) return false;
    this.pending.delete(requestId);
    clearTimeout(p.timer);
    // An answer arriving after expiresAt (timer delayed by a busy event loop)
    // counts as a timeout. A timeout or cancel can never approve.
    const effective: ConfirmResolution["by"] = by !== "cancel" && this.now() >= p.request.expiresAt ? "timeout" : by;
    const res: ConfirmResolution = {
      approved: effective === "timeout" || effective === "cancel" ? false : approved,
      by: effective,
    };
    this.onResolved(p.request, res);
    p.resolve(res);
    return true;
  }

  isPending(requestId: string): boolean {
    return this.pending.has(requestId);
  }

  /** The oldest pending request — the one a voice answer applies to. */
  oldest(): ConfirmRequest | undefined {
    const first = this.pending.values().next();
    return first.done ? undefined : first.value.request;
  }

  get size(): number {
    return this.pending.size;
  }

  /** Denies every pending request (turn cancelled / socket closed). */
  cancelAll(turnId?: string): void {
    for (const p of [...this.pending.values()]) {
      if (turnId === undefined || p.request.turnId === turnId) this.resolve(p.request.requestId, false, "cancel");
    }
  }
}

// ---------------------------------------------------------------- summary

function clip(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/**
 * Why the write gate (docs/14) raised a call to `confirm`; `question_turn` wins over
 * `unknown_target`, which wins over the named-target checks of decisions 9 and 14 (T4.8, T4.13):
 * `sensitive_target` (a lock, a non-outlet switch, a deny-name or `confirm_inputs`
 * target) and `unverified_target` (no usable live context, or the name reaches no
 * entity or several). `not_as_said` (T94, vacuum commands only): the user's sentence is not
 * recognised as a wish for exactly this command. `not_own_words` (T35.2, the series list only):
 * the user's current sentence does not itself ask for this change (series.ts `seriesGate`).
 */
export type GateRaise = "question_turn" | "unknown_target" | "sensitive_target" | "unverified_target" | "not_as_said" | "not_own_words";

/** Card text the write gate appends to the summary (docs/14 Decision 5). */
export const GATE_SUMMARY_SUFFIX: Record<GateRaise, string> = {
  question_turn: "Soru sordun; yine de yapılsın mı?",
  unknown_target: "Bu cihazın adını söylemedin.",
  sensitive_target: "Bu cihaz için her zaman onay gerekiyor.",
  unverified_target: "Cihaz canlı listede doğrulanamadı.",
  not_as_said: "Söylediğin bundan farklı olabilir; komut hemen ve tüm ev için geçerli.",
  not_own_words: "Son cümlende bunu açıkça istemedin.",
};

const MAX_SUMMARY_CHARS = 300;

/**
 * Human-readable Turkish description of a tool call for the confirm dialog.
 * `gate`: the write gate raised the call; its reason is appended and never
 * clipped away (the call description is shortened instead). `own`: the tool's
 * own text (docs/11 D4, a local tool's `prepare`), used instead of the
 * generated description.
 */
export function summarizeToolCall(identity: ToolIdentity, input: Record<string, unknown>, gate?: GateRaise, own?: string): string {
  if (own !== undefined && own.trim() !== "") {
    if (!gate) return clip(own, MAX_SUMMARY_CHARS);
    const suffix = ` ${GATE_SUMMARY_SUFFIX[gate]}`;
    return `${clip(own, MAX_SUMMARY_CHARS - suffix.length)}${suffix}`;
  }
  const parts: string[] = [];
  for (const [k, v] of Object.entries(input)) {
    if (v === undefined || v === null || v === "") continue;
    const val = Array.isArray(v) ? v.join(", ") : typeof v === "object" ? JSON.stringify(v) : String(v);
    parts.push(`${k}: ${clip(val, 60)}`);
    if (parts.length >= 5) break;
  }
  const where = identity.service ? `${identity.service} / ` : "";
  const args = parts.length > 0 ? ` (${parts.join("; ")})` : "";
  const base = `${where}${identity.tool} çalıştırılsın mı?${args}`;
  if (!gate) return clip(base, MAX_SUMMARY_CHARS);
  const suffix = ` ${GATE_SUMMARY_SUFFIX[gate]}`;
  return `${clip(base, MAX_SUMMARY_CHARS - suffix.length)}${suffix}`;
}
