/**
 * Provider-neutral model interface (docs/07-speed.md §A1 Components).
 *
 * Every model call goes through the Core; the Core talks to a model only through
 * these types, so a provider (Claude Agent SDK today; Codex or Ollama later) can be
 * swapped without touching the registry, session, continuity or memory code.
 * Nothing here may import a provider SDK.
 *
 * - `ModelProvider` opens per-device live sessions and runs one-shot background
 *   calls (memory extraction, Core-side compaction summary).
 * - `ProviderSession` is one live conversation: attempts, notes, model switch,
 *   cancel, optional compaction.
 * - Tools: every provider gets the same Core MCP gateway (`mcp-gateway.ts`, T7.y);
 *   the permission gate is passed in per attempt as a neutral `PermissionCallback`
 *   and runs inside the gateway's tool call, so the decision stays in the Core.
 */
import type { TurnCallbacks, TurnResult } from "./agent.js";
import type { TurnCommand } from "./dev-notes.js";

export type { TurnCallbacks, TurnResult };

/** The gate's answer for one tool call. */
export type PermissionDecision =
  | { behavior: "allow"; updatedInput?: Record<string, unknown>; toolUseID?: string }
  | {
      behavior: "deny";
      message: string;
      toolUseID?: string;
      /** Why (the Core gate's deny reason, e.g. `declined`, `timeout`); absent when unknown. For logs, not for the model. */
      reason?: string;
    };

/** A PC call refused because its permission row is off or missing (T87): what running it again needs. */
export interface PcRefusedCall {
  tool: string;
  args: Record<string, unknown>;
  /** The refused row; a retry must resolve to it. */
  rowId: string;
  /** The row's name on the "İzinler" page. */
  label: string;
  /** The row's action (T93, shown next to the label). */
  action: string;
}

/**
 * Who made a tool call (docs/11 D9 action log): the Core gate of a turn sets it;
 * the gateway hands it to local tools. Every field may be missing (a gate that
 * is not the Core's, tests).
 */
export interface ToolCallOrigin {
  device?: string;
  sessionId?: string;
  turnId?: string;
  tier?: number;
  /**
   * Resolves once the turn has ended and its spoken answer is out (T91; bounded, never rejects):
   * `cancelled` when the user cancelled the turn before that, `stopped` when the user pressed "Durdur" before
   * that (T91.5), also while the answer was only being spoken. For a tool that must act after its answer.
   */
  replied?: () => Promise<"delivered" | "cancelled" | "stopped">;
  /** Shows the user a message after the answer (T91.5: what `stopped` took back); not spoken. Never throws. */
  tell?: (text: string) => void;
  /** Told of a PC call the permission list refused (T87, pc/permission-retry.ts); synchronous, never throws. */
  pcRefused?: (call: PcRefusedCall) => void;
  /** Told of a PC call that ran successfully (T87): it settles an earlier refusal of the same row and tool; as `pcRefused`. */
  pcRan?: (call: Pick<PcRefusedCall, "tool" | "rowId">) => void;
  /**
   * Told that this call's `isError` answer only says "nothing to do / not there" (T98.5, `PC_EXPECTED_CODES` in
   * pc/tools.ts), so it is no `tool_error` note; called before the result is returned; synchronous, never throws.
   */
  expectedResult?: (toolUseID: string) => void;
  /**
   * Told of every tool call that reached the gateway for this turn, also one that ends before the gate (T37: only a
   * turn with one single call may teach a PC phrasing). Set only while that learning is on; synchronous, never throws.
   */
  toolCall?: (toolUseID: string) => void;
  /** T37: a learned rule makes the call, so a row that is missing by now is never created: nothing runs. */
  learnedRule?: true;
  /** The caller waits for the real outcome however long it takes (a UI button, T91), not for a quick answer. */
  awaitOutcome?: true;
}

/** Per-call options of the gate. */
export interface GateCallOptions {
  signal: AbortSignal;
  toolUseID: string;
  /**
   * The confirmation text to show and speak if the gate asks (docs/11 D4: a
   * local tool's `prepare` names the resolved target); absent = the gate's own.
   */
  summary?: string;
  /** Ask even when the tool's level would not (docs/11 D8 fullscreen). Never lowers a level. */
  confirm?: boolean;
  /**
   * This pass is the light → switch retry (T70) of the call with the same
   * `toolUseID`. The Core gate then does not ask again when the user approved
   * that call on a card and this is exactly its retry (T70.1, switch-retry.ts
   * `isSwitchRetryOf`); it never turns a refusal into an allow.
   */
  switchRetry?: boolean;
}

/**
 * The Core's permission gate for one tool call (provider-neutral). `origin`: see ToolCallOrigin.
 * `turnCommand` (T69): the command of the gate's turn, only for the gateway's turn dev-notes
 * (copied clipped into the note); never logged, never part of `origin`.
 */
export type PermissionCallback = ((toolName: string, input: Record<string, unknown>, ctx: GateCallOptions) => Promise<PermissionDecision>) & {
  readonly origin?: ToolCallOrigin;
  readonly turnCommand?: TurnCommand;
};

/**
 * How an attempt ended.
 * - `ok`: normal answer. `error`: model/API error, text may be partial.
 * - `cancelled`: `interrupt()`, the request signal, or `close()`.
 * - `usage_limit`: the provider's usage limit is reached (`retryAt` when known); no retry, no escalation.
 * - `timeout`: the host time limit passed. `tool_cap`: too many tool calls.
 * - `dead`: the session's backend died mid-attempt.
 */
export type AttemptStatus = "ok" | "error" | "cancelled" | "usage_limit" | "timeout" | "tool_cap" | "dead";

export interface AttemptRequest {
  /** The turn envelope (turn-envelope.ts `buildTurnEnvelope`). */
  text: string;
  /** Model for this attempt; the session switches only when it differs from the current one. */
  model: string;
  /** This attempt's permission gate. */
  canUseTool: PermissionCallback;
  callbacks: TurnCallbacks;
  /** Aborting it interrupts the attempt (barge-in / socket close). */
  signal?: AbortSignal;
  /**
   * The Core turn this attempt serves (opaque id). The session hands it to the
   * gateway with each call it binds (`BoundGate.turnId`), so the gateway's turn
   * dev-notes point at the turn (T7.w.10j). Absent = no turn id.
   */
  turnId?: string;
}

/** Result of one attempt: neutral usage fields come from `TurnResult`. */
export interface AttemptOutcome extends TurnResult {
  status: AttemptStatus;
  /** Model that answered (else the requested model). */
  model: string;
  /** `usage_limit` only: reset time (epoch ms) when known. */
  retryAt?: number;
  /** The session was ready before this attempt was submitted. */
  warm: boolean;
  /** Age of the session when the attempt was submitted (ms). */
  queryAgeMs: number;
  /** Submit → visible end (ms). */
  doneMs: number;
}

export interface AttemptHandle {
  /** User-facing end. Usage fields may still be 0. */
  done: Promise<AttemptOutcome>;
  /** Internal end: usage and cost are final. Never rejects. */
  settled: Promise<AttemptOutcome>;
  /**
   * True once the prompt has actually been handed to the backend; false when the
   * attempt ended without being sent (cancelled while queued, model switch failed,
   * session closed). Resolves no later than `settled`; never rejects.
   */
  sent: Promise<boolean>;
}

export interface ProviderCapabilities {
  /** Model switch inside a live session (else a model change means a new session). */
  setModel: boolean;
  /** `ProviderSession.compact()` exists; otherwise the Core summarizes and reseeds (06). */
  compact: boolean;
  /** `appendNote()` stores a note without a model call; otherwise the Core prefixes notes to the next prompt. */
  notes: boolean;
  /** A session can be continued by id after a restart (continuity, 07 A4). */
  resume: boolean;
}

export class SessionBusyError extends Error {
  constructor() {
    super("an attempt is already running on this device");
    this.name = "SessionBusyError";
  }
}

export class SessionClosedError extends Error {
  constructor(reason: string) {
    super(`model session is not running: ${reason}`);
    this.name = "SessionClosedError";
  }
}

/** One live conversation of one device with one provider. */
export interface ProviderSession {
  /** `ModelProvider.id`; continuity stores `{ provider, sessionId }`. */
  readonly provider: string;
  readonly sessionId: string | undefined;
  readonly model: string;
  /** An attempt has not reached its visible end (`runAttempt` would throw `SessionBusyError`). */
  readonly busy: boolean;
  readonly isClosed: boolean;
  /** Resolves when the backend is up; rejects if start-up fails. */
  ready(): Promise<void>;
  /** Throws `SessionBusyError` / `SessionClosedError`. */
  runAttempt(req: AttemptRequest): AttemptHandle;
  /** Adds a record to the conversation without a model call; false if the session is gone. */
  appendNote(text: string): Promise<boolean>;
  /** Switches the model for the next attempts (queued behind running work). */
  setModel(model: string): Promise<void>;
  /** Barge-in: interrupts the running attempt. */
  interrupt(): Promise<void>;
  /** Present only when `capabilities.compact`: shrinks the context in place; false on failure. */
  compact?(instructions: string): Promise<boolean>;
  /** Ends the session; in-flight work resolves as `cancelled`. */
  close(): void;
}

export interface OpenSessionOptions {
  device: string;
  model: string;
  /** Session id to continue (only if `capabilities.resume`). */
  resume?: string;
  /**
   * Text appended to the provider's static system prompt for the life of the
   * session (the memory brief, docs/06 §The brief). A change needs a new session.
   */
  systemAppend?: string;
  onSessionId?: (sessionId: string) => void;
  onDead?: (reason: string) => void;
  onIdleClose?: () => void;
}

/** A background call outside any conversation (memory extraction, compaction summary). */
export interface OneShotRequest {
  model: string;
  /** System instructions (optional). */
  system?: string;
  prompt: string;
  /** JSON schema for a structured answer; the result then carries `json`. */
  schema?: Record<string, unknown>;
  maxTokens: number;
  signal?: AbortSignal;
}

export interface OneShotResult {
  status: "ok" | "error" | "cancelled" | "usage_limit";
  text: string;
  /** The structured answer when a schema was given and the provider returned one. */
  json?: unknown;
  inputTokens: number;
  outputTokens: number;
  costUsd?: number;
  /** `usage_limit` only, epoch ms. */
  retryAt?: number;
  error?: string;
  model: string;
}

export interface ModelProvider {
  /** Stable id, e.g. `claude-sdk`. */
  readonly id: string;
  readonly capabilities: ProviderCapabilities;
  openSession(o: OpenSessionOptions): ProviderSession;
  oneShot(req: OneShotRequest): Promise<OneShotResult>;
}
