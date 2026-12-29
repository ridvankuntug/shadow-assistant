/**
 * One authenticated WebSocket session: turn handling, permission gate wiring,
 * confirm flow (button / voice / timeout), speech and history.
 *
 * Transport-agnostic: frames come in through `handle()` and go out through
 * the `send` callback, so the whole flow is unit-testable without sockets.
 *
 * A session outlives its socket (T79.3, docs/02 §Turn handover): `drop()`
 * detaches it while work is pending, `resume()` binds it to the same device's
 * next socket, and without one the answer ends in the inbox.
 */
import { createHash, randomUUID } from "node:crypto";
// Type-only: agent.ts loads the provider SDK, which session.ts must never do.
import type { AgentRunner, TurnResult } from "./agent.js";
import { CLAUDE_LOGIN_TURN_MESSAGE, type ModelLoginWatch } from "./claude-login.js";
import { DEFAULT_CONTINUITY_MIN } from "./continuity.js";
import type { ConversationLog, SessionLog } from "./conversation-log.js";
import { piRefused, type DevWriteSink } from "./dev-writes.js";
import {
  classifyToolError,
  groupToolChanges,
  toolNoteKey,
  turnNoteKey,
  type DevNotes,
  type MisunderstoodCause,
  type MisunderstoodInput,
  type NoteStatus,
  type NoteTier,
  type ToolChangeGroup,
  type TurnCommand,
  type TurnNoteInput,
  type TurnNotes,
} from "./dev-notes.js";
import type { DeviceRegistry } from "./device-registry.js";
import type { HealthChangeCode, HealthStore } from "./health/store.js";
import type { JobRunner } from "./jobs/runner.js";
import { isPhantomText } from "./phantom-text.js";
import { withoutPhrase, WakewordError, type WakewordStore } from "./wakeword.js";
import { jobTimesText, type OfficeDays } from "./jobs/schedule.js";
import type { JobSetCode } from "./jobs/store.js";
import type { PcPermissionStore } from "./pc/permissions.js";
import { learnedPcFailure, PC_DIRECT_TEXT, runPcDirectPlan, type PcCallReport, type PcRowTarget } from "./pc/direct.js";
import { PC_GAME_MODE_OFF_TOOL } from "./pc/game-mode.js";
import {
  afterRetry,
  parsePermissionGranted,
  PC_GRANT_RULE,
  PC_GRANT_TEXT,
  PC_RETRY_RULE,
  PC_RETRY_TEXT,
  PC_RETRY_WINDOW_MS,
  refusalToRetry,
  settleRefused,
  type PcGrantScope,
  type PcRetry,
} from "./pc/permission-retry.js";
import { PC_SERVICE, pcToolVisible } from "./pc/tool-availability.js";
import { WAKE_SERVICE, WAKE_TOOL } from "./pc/wake-tool.js";
import { WEATHER_SERVICE, WEATHER_TOOL, runWeatherDirectPlan } from "./weather-tool.js";
import { VACUUM_SERVICE, VACUUM_TOOL, pickVacuum, vacuumGate } from "./vacuum.js";
import { SERIES_SERVICE, seriesGate } from "./series.js";
import { runVacuumDirectPlan } from "./vacuum-tool.js";
import type { PcStateName } from "./pc-state.js";
import { qualifiedToolName, userTextOf, type GatewayToolResult } from "./mcp-gateway.js";
import { wakeMessage, type WakeResult } from "./wake.js";
import { isSwitchRetryOf, RETRY_DOMAIN } from "./switch-retry.js";
import { runDirectPlan, type DenyReason, type DirectOutcome, type GatedCall, type TargetProvenanceHint } from "./direct.js";
import { checkTurn, extractPattern, type LearnPolicy, type ObservedCall } from "./learn/extract.js";
import { emptyResults, hitRate, judgeNextTurn, judgeSilence, LOW_HIT_RATE, type CallTarget, type RuleResult, type RuleRun } from "./learn/outcome.js";
import { checkPcTurn, extractPcPattern, type PcRan } from "./learn/pc-extract.js";
import { isPcRuleId } from "./learn/pc-rules.js";
import type { LearnedRuleRecord, LearnedRuleStore, ObserveResult } from "./learn/store.js";
import { fingerprintOf, verifyTarget, type ConfirmedName, type ConfirmedNameStore, type NameTarget } from "./confirmed-names.js";
import { nameKeys, parseLiveContext, type LiveEntity } from "./live-context.js";
import type { DirectToolClient } from "./mcp-direct.js";
import type { DeviceMaintenance } from "./memory/lifecycle.js";
import { renderMemoryBlock, selectRelevant, SentEntries } from "./memory/match.js";
import { RepeatGuard } from "./repeat-guard.js";
import { DEV_NOTIFICATION_PREFIX } from "./role.js";
import type { MemorySnapshot, MemoryStore } from "./memory/store.js";
import { isEntryId, LESSON_TOPIC, MEMORY_BUDGETS, type MemoryEntry } from "./memory/types.js";
import {
  SessionBusyError,
  SessionClosedError,
  type AttemptHandle,
  type AttemptOutcome,
  type GateCallOptions,
  type PcRefusedCall,
  type PermissionCallback,
  type PermissionDecision,
  type ProviderSession,
  type ToolCallOrigin,
} from "./model-provider.js";
import {
  ConfirmBroker,
  parseVoiceConfirm,
  summarizeToolCall,
  type ConfirmRequest,
  type ConfirmResolution,
  type GateRaise,
  type PermissionPolicy,
  type ToolIdentity,
} from "./permissions.js";
import {
  inQuietHours,
  NotificationsUnavailableError,
  type NotificationItem,
  type NotificationStore,
  type QuietHours,
  type RaiseInput,
  type RaiseResult,
} from "./notifications.js";
import type {
  ClientFrame,
  ConfirmedNameInfo,
  DevAction,
  DevItem,
  ErrorCode,
  MemoryFrame,
  NotificationAction,
  NotificationInfo,
  ServerFrame,
  SpeechMode,
  SpeechTuning,
} from "./protocol.js";
import type { SuppressionRecord, SuppressionStore } from "./notification-suppressions.js";
import type { HaUrgencyStore, UrgencyFeedbackPort, UrgencySuggestion } from "./ha-urgency.js";
import { BASE_DENY_NAME_WORDS, DEFAULT_DIRECT_MESSAGES, LEARNABLE_SERVICE, LIVE_CONTEXT_TOOL, PC_OPEN_RULE_TOOL, staticDenyNameFilter, staticSwitchTarget, type DirectPlan, type PcTargetClaim } from "./router-config.js";
import { ESCALATION_MARKER, type ModelTier, type RouteDecision, type Router, type Tier, type UsageOutcome, type UsageRecord } from "./router.js";
import type { PermissionLevel } from "./services.js";
import { EMPTY_LEXICON, type Lexicon } from "./pronunciation.js";
import { CLOCK_SERVICE, clockAnswer, speakClockTimes } from "./clock.js";
import { clipForTts, describeVoice, SpeechServiceError, type SttClient, type TtsClient } from "./speech.js";
import { SpeechStream } from "./speech-stream.js";
import { buildTurnEnvelope, ESCALATION_CONTINUE, wrapDirectNotes } from "./turn-envelope.js";
import { cleanTurkish, fold } from "./turkish.js";
import { ANSWER_READY_TITLE, delayedDevice, LIMIT_WAIT_CANCELLED, limitWaitText, parseLimitWaitCancel, type LimitRetryQueue } from "./limit-retry.js";
import { parseMisunderstood } from "./misunderstood.js";
import { isNamedCall, isQuestionTurn, nameMatchNeedsSnapshot, namedTarget, PROVENANCE_WINDOW, targetProvenance } from "./write-gate.js";

/** whisper-svc rejects > 25 MB; refuse earlier than that. */
export const MAX_AUDIO_BYTES = 25 * 1024 * 1024;
export const DEFAULT_HISTORY_LIMIT = 20;
export const MAX_HISTORY_LIMIT = 100;
/** Tier-0 exchanges remembered for the model's next turn. */
export const MAX_DIRECT_NOTES = 5;

/** A tier-0 exchange not yet shown to the model; `seq` is its creation order. */
interface DirectNote {
  seq: number;
  text: string;
}

/**
 * One user utterance in the write gate's window (docs/14 Decision 4): the
 * last PROVENANCE_WINDOW of the session, no time limit. Every turn's own text
 * counts, tier-0 turns included (their `<bilgi>` records are the user's
 * words); assistant text never does.
 */
interface UserUtterance {
  /** Raw turn text (not folded: the gate's stemming needs Turkish letters). */
  text: string;
  /**
   * The tier-0 `<ad>` slot that resolved to no entity or to several
   * (`name_not_found` / `name_ambiguous`): the words the "Evet, hep bu" offer
   * stores (Decision 7).
   */
  unresolvedName?: string;
}

/**
 * An "Evet, hep bu" offer on one gate-raised confirm card (docs/14 Decision
 * 7): the user's unresolved words and the fingerprint of the one entity the
 * call reaches. `accepted`: the user chose "Evet, hep bu" for this request.
 */
interface RememberOffer {
  spoken: string;
  keys: string[];
  target: NameTarget;
  accepted: boolean;
}

/** What a session needs of the confirmed-name store (T4.4b). */
export type SessionNames = Pick<ConfirmedNameStore, "lookup" | "verify" | "sweep" | "recordUse" | "add" | "delete" | "list">;

/**
 * `p`, or undefined as soon as `signal` aborts (the shared promise keeps
 * running for other waiters; a cancelled call is denied by the caller).
 */
function untilAborted<T>(p: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  if (signal.aborted) return Promise.resolve(undefined);
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<undefined>((resolve) => {
    onAbort = () => resolve(undefined);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  return Promise.race([p, aborted]).finally(() => {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  });
}

/** Tier-0 fallbacks whose `<ad>` slot is kept as the utterance's unresolved spoken name. */
const UNRESOLVED_NAME_FALLBACKS: ReadonlySet<string> = new Set(["name_not_found", "name_ambiguous"]);

/** Gated calls kept per model turn for learning; a turn with more is never learned from (one action is the limit anyway). */
export const MAX_OBSERVED_CALLS = 8;

/**
 * Learned-rule fallbacks that count toward suspension (docs/08 §Lifecycle):
 * the rule's own failures. Anything else (no client, service disabled,
 * denial, cancel, unreachable service) is neutral.
 */
const LEARNED_FAILURES: ReadonlySet<string> = new Set([
  "name_not_found",
  "name_ambiguous",
  "target_refused",
  "tool_error",
  "live_context_error",
  "live_context_unparseable",
  "no_name",
  "no_brightness",
]);

/** Model tool calls in one turn from which it counts as `wandering` (docs/08 §T7.w.3). */
export const DEFAULT_WANDER_CALLS = 5;
/** Home calls kept per turn to judge the learned rule used before it (T75). */
const MAX_HOME_TARGETS = 16;
/** Distinct tool names kept per turn for the `wandering` note (the note keeps at most 5). */
const MAX_TURN_TOOL_NAMES = 16;

/** close() waits at most this long for turn tails (usage at `settled`, timing, speech) before session_end. */
export const TAIL_WAIT_MS = 3_000;

/** T79.3 (docs/02 §Turn handover): a turn without a socket runs at most this long, counted from each detach. */
export const DETACHED_TURN_MAX_MS = 120_000;
/** T79.3: a finished answer waits this long after the detach for the device to reconnect, then it goes to the inbox. */
export const RECONNECT_GRACE_MS = 15_000;
/** T91: a tool acting after its answer waits at most this long for the answer's speech (a client that is gone, tts-svc hanging). */
export const REPLY_SPEECH_LIMIT_MS = 30_000;
/** T91: how long after a voice turn a client that never sent `speech_prefs` may take to ask for its speech with `speak`. */
export const REPLY_SPEAK_GRACE_MS = 1_500;
/**
 * T91: how long after a `cancel` of the answer's speech the user's next message may take to arrive. Clients
 * send that cancel when push-to-talk is pressed, so this covers saying a short command, not only typing Enter.
 */
export const REPLY_NEXT_INPUT_GRACE_MS = 8_000;
/** Message ids remembered for the repeated-id guard of a resumed session. */
const MAX_ACCEPTED_IDS = 200;
/** Turns whose final frames wait for a pong; only a peer that never answers a ping gets near it. */
const MAX_UNDELIVERED = 5;

/**
 * The inbox item of a turn that lost its socket (T79.3). The whole home sees the inbox, so the item holds
 * neither the question nor the answer (T82.1): the answer is in the conversation history.
 */
export const HANDOVER_NOTICE = {
  source: "turn",
  answerTitle: ANSWER_READY_TITLE,
  noTextTitle: "İstek bitti, yanıt metni yok",
  failedTitle: "İsteğin tamamlanamadı",
  failedBody: "Bağlantı koptu ve istek bitirilemedi.",
  /** The answer could not be written to the history either, so there is nothing to look up. */
  lostBody: "Yanıt sohbet geçmişine kaydedilemedi.",
  wrote: " Başlamış bir işlem yapılmış olabilir; yeniden istemeden önce kontrol et.",
} as const;

const LEVEL_RANK: Record<PermissionLevel, number> = { read: 0, write: 1, confirm: 2 };

/** Error messages of a refused `pc_permission_set` / `pc_permission_delete` (never names a device or a target). */
const PC_SET_MESSAGES: Record<"not_allowed" | "unknown_item" | "pc_permissions_unavailable" | "internal", string> = {
  not_allowed: "this device may not change pc permissions (CORE_PC_PERMISSION_DEVICES)",
  unknown_item: "unknown pc permission row",
  pc_permissions_unavailable: "the pc permission list could not be read",
  internal: "the pc permission list could not be stored",
};

/** Error messages of a refused `job_set`. */
const JOB_SET_MESSAGES: Record<JobSetCode, string> = {
  not_allowed: "this device may not change scheduled jobs (CORE_DEV_DEVICES)",
  unknown_item: "unknown scheduled job",
  bad_request: "invalid time",
  internal: "the scheduled jobs could not be read or stored",
};

/** Error messages of a refused `health_set` / `health_delete`. */
const HEALTH_MESSAGES: Record<HealthChangeCode, string> = {
  not_allowed: "this device may not change the health data (CORE_DEV_DEVICES)",
  unknown_item: "unknown health data type",
  internal: "the health data could not be read or stored",
};

/** What the model is told when the gate denies one of its tool calls. */
const DENY_MESSAGES: Record<GateDeny, string> = {
  tier_service: "This tool is not available in this mode.",
  repeated_error: "This tool failed twice in this form in this turn; do not try it again in the same form. Tell the user what happened.",
  cancelled: "Turn was cancelled.",
  builtin: "Built-in tools are disabled for this assistant.",
  tool_off: "This tool is turned off for this assistant; do not try it again. Tell the user it is not allowed.",
  read_only: "Read-only mode: only read tools may run.",
  timeout: "The user did not confirm in time; do not retry.",
  declined: "The user declined this action; do not retry.",
};

export interface Logger {
  info(msg: string): void;
  warn(msg: string): void;
}

/** What a session needs from the device registry (device-registry.ts). */
export type SessionRegistry = Pick<
  DeviceRegistry,
  "acquire" | "live" | "prewarm" | "beginTurn" | "endTurn" | "fallbackResume" | "turnEnded" | "capabilities"
> &
  // Memory and compaction (docs/06); optional so a registry without them still works.
  Partial<Pick<DeviceRegistry, "contextFrom" | "dropConversation" | "newConversation" | "sentEntries" | "peekSeedNote" | "seedDelivered" | "isHeld" | "beginActivity" | "waitHold">>;

/** What a session needs from the memory store (docs/06); absent = CORE_MEMORY=off. */
export type SessionMemory = Pick<MemoryStore, "entries" | "snapshot" | "forget">;

/** Turn notifications for extraction triggers and compaction (memory/lifecycle.ts). */
export type SessionMaintenance = Pick<DeviceMaintenance, "turnStarted" | "turnEnded" | "modelTurnEnded"> & Partial<Pick<DeviceMaintenance, "newConversation">>;

export interface SessionDeps {
  /** Legacy runner: a fresh query per turn (CORE_AGENT_PERSISTENT=off, and the fallback when a device session cannot start). */
  agent: AgentRunner;
  /** Persistent per-device sessions (docs/07 A1); absent = every turn on `agent`. */
  registry?: SessionRegistry;
  policy: PermissionPolicy;
  router: Router;
  stt: SttClient;
  tts: TtsClient;
  log: ConversationLog;
  /** T88.1: how long a pause ends a conversation (CORE_CONTINUITY_MIN, as for the model's memory of it). Default 30 min. */
  conversationWindowMs?: number;
  logger: Logger;
  confirmTimeoutMs?: number;
  /** Tier 0 MCP client; without it every direct plan falls back to the model. */
  direct?: DirectToolClient;
  /**
   * MCP services per model tier (router.yaml `tierN.services`); absent = all.
   * Legacy runner: only these servers are loaded. Persistent mode: all are
   * loaded and the gate denies tools of other services.
   */
  tierServices?: Partial<Record<ModelTier, readonly string[]>>;
  /** pronunciations.yaml: applied to `speak` text sent to tts-svc only; absent = none. */
  pronunciations?: Lexicon;
  /** The clock behind the tier-0 `clock-*` rules (T89); absent = the system clock. For tests. */
  clock?: () => Date;
  /** Memory store (CORE_MEMORY on): `<hafiza>` blocks and the `memory_list`/`memory_delete` frames. */
  memory?: SessionMemory;
  /**
   * Role dev (docs/13 §7.7): the memory store is read only and a `memory_delete`
   * is forwarded here as `memory_forget {ids:[id]}` instead; absent in role prod.
   */
  devWrites?: DevWriteSink;
  /** Extraction triggers and compaction; absent = none. */
  maintenance?: SessionMaintenance;
  /** Pattern learning (T7.w.2, docs/08); absent = nothing observed, learned outcomes not counted. */
  learning?: SessionLearning;
  /**
   * Turn dev-notes (T7.w.3, `dev-notes/turns.json`); absent = none recorded. Never holds
   * arguments or results; of the user's text only a clipped copy of the turn's command (T69).
   */
  turnNotes?: Pick<TurnNotes, "record">;
  /**
   * T28.3: `misunderstood` notes (the correction phrase "yanlış anladın" right after a turn).
   * Absent = the phrase is not intercepted (it is an ordinary turn). `keepsMisunderstood`
   * false (role dev): the phrase gets a fixed sentence and nothing is recorded.
   */
  misunderstood?: Pick<TurnNotes, "keepsMisunderstood" | "recordMisunderstood">;
  /** Model tool calls per turn from which a `wandering` note is recorded; default DEFAULT_WANDER_CALLS. */
  wanderCalls?: number;
  /** The Development tab (T7.w.4, feature `dev`): `dev_list` / `dev_action`; absent = `bad_request`. */
  dev?: Pick<DevelopmentTab, "view" | "act" | "canManage">;
  /**
   * The notification inbox (T7.w.5, feature `notifications`): the session
   * attaches itself for the `notification` broadcasts, reports its turns (for
   * the urgent speaker), tells when it turns speech on (pending urgent
   * speech, T7.w.11.4) and answers `notifications_list` /
   * `notification_action`; absent = `bad_request`. Its quiet hours also
   * silence the spoken confirm summary (docs/14 Decision 11).
   */
  notifications?: Pick<NotificationCenter, "attach" | "turnStarted" | "speechOn" | "list" | "act" | "quietNow" | "raise">;
  /**
   * The PC permission list (T17.2, feature `pc_permissions`, docs/11 D3):
   * `pc_permissions_list` / `pc_permission_set` / `pc_permission_delete` (T39) /
   * `pc_permissions_seen`; absent = `bad_request`. Only handlePcPermissions() and the
   * T93 buttons (`offerPcPermission`, `handlePcGrant`, `runPcGrant`) use
   * it: no turn, router rule, tool or learned rule reaches `setEnabled` or
   * `deleteRow` (pinned by test/pc-permissions-separation.test.ts).
   */
  pcPermissions?: Pick<PcPermissionStore, "list" | "setEnabled" | "deleteRow" | "markAllSeen" | "canManage">;
  /**
   * The scheduled jobs (T72.3, feature `jobs`, docs/19 D11): `jobs_list` / `job_set`; absent =
   * `bad_request`. Only handleJobs() uses it: no turn, router rule or tool changes a job.
   */
  jobs?: Pick<JobRunner, "available" | "canManage" | "list" | "set">;
  /**
   * The health data types (T101, feature `health`, docs/21 D6): `health_list` / `health_set` /
   * `health_delete`; absent = `bad_request`. Only handleHealth() uses it: no turn, router rule or tool
   * switches or deletes anything.
   */
  health?: Pick<HealthStore, "available" | "canManage" | "list" | "sync" | "set" | "remove">;
  /** T42 (feature `wakeword`): the "Hey Shadow" recordings and the personal head; absent = `wakeword_*` is `bad_request`. */
  wakeword?: Pick<WakewordStore, "head" | "model" | "list" | "add" | "get" | "delete" | "clear" | "setHead" | "setWhileSpeaking">;
  /**
   * T35.1: a short read-only block for the user message of every model turn (the turn envelope,
   * after the memory block), today the PC's open series / film services (pc/sites.ts
   * `watchServicesBlock`); undefined = nothing added. Called once per model turn. It only reads
   * the permission list (through the narrow view in index.ts); the model cannot change it.
   */
  pcTurnContext?: () => string | undefined;
  /**
   * Tier 0 for the PC (docs/11 D7, T36): the gateway's `call` for `shadow-pc` and the PC state.
   * A PC rule runs only through it, with this session's gate, so it takes the same flow as a
   * model call (pc/direct.ts); absent = every PC rule falls back to the model.
   */
  pcDirect?: SessionPcDirect;
  /**
   * The tier-0 wake rule (T36.1, "bilgisayarı aç"): the gateway's `call` for `shadow-wake` and the
   * PC state, run like `pcDirect` (same gate, pc/direct.ts). Separate because `shadow-wake` exists
   * whenever /agent is configured, also while the PC is off; absent = the rule falls back to the model.
   */
  wakeDirect?: SessionPcDirect;
  /**
   * The tier-0 weather rules (T43.2, docs/16 D6): the gateway's `call` for `shadow-weather`, run with
   * this session's gate like `wakeDirect`. Absent (the service is off) = the rules fall back to the model.
   */
  weatherDirect?: SessionWeatherDirect;
  /** The tier-0 vacuum rules (T94): the gateway's `call` for `shadow-vacuum`, with this session's gate. Absent = they fall back to the model. */
  vacuumDirect?: SessionWeatherDirect;
  /**
   * Confirmed device names (docs/14 Decision 6, feature `names`): the tier-0
   * fallback, gate rule 5, the "Evet, hep bu" offer and `names_list` /
   * `names_delete`; absent = none of these (`names_*` get `bad_request`).
   */
  names?: SessionNames;
  /**
   * Router words of the write gate (docs/14), independent of `learning`
   * (decision 12, T4.11); absent = `learning`'s router config when set, else
   * no device words and the built-in deny name words only.
   */
  gateWords?: SessionGateWords;
  /**
   * The Claude login watch (T20, claude-login.ts): told about every model turn
   * that failed on the login and every one that succeeded. Absent = not told.
   */
  modelLogin?: ModelLoginWatch;
  /**
   * Waking the PC (T65.1, `pc_wake` -> `pc_wake_result`; wake.ts `WakeClient`). Absent, or
   * present but not configured: every `pc_wake` is answered `not_configured`.
   */
  wake?: { wake(caller: string): Promise<WakeResult> };
  /** T91, the "Oyun modunu kapat" button: `McpGateway.call(PC_SERVICE, "pc_game_mode_off", …)`. Absent without /agent. */
  pcGameMode?: { off(gate: PermissionCallback, signal: AbortSignal): Promise<GatewayToolResult>; state(): PcStateName };
  /** T79.3: a failure notice was raised for a turn with these open `pc_wake` calls (tool use ids; shutdown): the tool must raise none for them. */
  wakeReported?: (toolUseIds: readonly string[]) => void;
  /**
   * T73.2: requests that hit the usage limit wait here for its reset (limit-retry.ts); absent = they
   * end as `error usage_limit` only (CORE_LIMIT_RETRY=off, and the later run itself).
   */
  limitRetry?: Pick<LimitRetryQueue, "wait" | "waiting" | "cancel">;
  /** A Core note in front of the user's text of every model turn (T73.2: the later run says that it is late). */
  coreNote?: string;
  /** T79.3 times for tests; default DETACHED_TURN_MAX_MS and RECONNECT_GRACE_MS. */
  handover?: { maxMs?: number; graceMs?: number };
  /** T60: takes an answer the user is not there to see (once per turn, whatever is called twice); absent = off. */
  push?: { answer(device: string, turnId: string, text: string): void };
}

/** router.yaml words the write gate uses (index.ts passes `CompiledRouterConfig.learning`). */
export interface SessionGateWords {
  /** Device words per domain (`learning.keywords`): broad calls and area + device word matches. */
  domainWords?: Readonly<Record<string, readonly string[]>>;
  /** Folded deny name words (`learning.denyNameWords`): named targets holding one always ask (T4.8, T4.13). */
  denyNameWords?: Iterable<string>;
}

/** What a session needs for pattern learning. */
export interface SessionLearning {
  store: Pick<LearnedRuleStore, "observe" | "recordOutcome" | "recordResult">;
  policy: LearnPolicy;
  /** router.yaml `learning.min_observations` (only for the "candidate" log line). */
  minObservations?: number;
  /** Learning of PC phrasings (T37, CORE_PC_LEARNING); absent (the default) = nothing about the PC is observed or counted. */
  pc?: SessionPcLearning;
}

/** What a session needs to learn PC phrasings (T37): the second store and, read only, the permission rows. */
export interface SessionPcLearning {
  store: Pick<LearnedRuleStore, "observe" | "recordOutcome" | "recordResult">;
  /** Tier 0's `<hedef>` claim over the rows. */
  claim: PcTargetClaim;
  /** Every row's target, on or off (`PcPermissionStore.targets`). */
  rows(): readonly PcRowTarget[];
}

/** The gated calls of one model turn, for the learner (arguments in memory for the turn only). */
interface TurnObservation {
  calls: ObservedCall[];
  byUseId: Map<string, ObservedCall>;
  /** More than MAX_OBSERVED_CALLS: never learned from. */
  overflow: boolean;
  /** Started by "Hey Shadow": a false wake must not teach anything. */
  wake: boolean;
  /** T37, only with `SessionLearning.pc`: what the PC learner needs beside the gated calls. */
  pc?: {
    /** Tool use ids of every call of the turn, also those that never reached the gate. */
    uses: Set<string>;
    /** PC calls that ended `done`, with their row. */
    ran: PcRan[];
    /** The raw text is a question (`ActiveTurn.question`). */
    question: boolean;
  };
}

export interface SessionInfo {
  sessionId: string;
  device: string;
  client?: string;
  clientVersion?: string;
}

interface ActiveTurn {
  id: string;
  /** Settles when the turn is over and its speech stream has all its text (T91, `replied`). */
  over: Promise<void>;
  abort: AbortController;
  /** T91.5: aborted by the user's "Durdur" (`cancel.stop`), also after the visible end while `replied` waits. */
  stop: AbortController;
  /** T88.6: the user started a new conversation while it ran: it leaves nothing behind for the next turn. */
  left?: boolean;
  text: string;
  /** Turn start (frame received; for voice: transcript ready), epoch ms. */
  startedAt: number;
  /** First `assistant_delta` sent, epoch ms. */
  firstDeltaAt?: number;
  /** Sentence-by-sentence speech for a client that opted in (A2). */
  speech?: SpeechStream;
  /**
   * The model attempt ended cancelled without a user cancel (e.g. the device
   * session closed): like a cancel, nothing more is spoken.
   */
  cancelled?: boolean;
  /** Its `error` line is written (`logTurnError`). */
  errorLogged?: boolean;
  /** Time the turn waited for a running compaction (docs/06), for the `timing` record. */
  waitedForCompactMs?: number;
  /** Set for a turn the learner may look at (`source: "default"`, learning on). */
  observed?: TurnObservation;
  /** T75: targets of the turn's non-read home calls (first MAX_HOME_TARGETS), denied ones included. */
  homeTargets: CallTarget[];
  /** T37 (only while PC learning is on): the rows its PC calls ran for, as targets of the same kind. */
  pcTargets?: CallTarget[];
  /** T75: tier 0 carried the command out (not only an error text). */
  directDone?: boolean;
  /** T75: the learned rule that answered this turn. */
  learnedDone?: string;
  /** Started by "Hey Shadow" (T42): maybe a false wake. */
  wake: boolean;
  /** Model tool calls that reached the Core gate in this turn (all attempts; `wandering`). */
  toolCalls: number;
  /** Their distinct tool names (service-relative), bounded by MAX_TURN_TOOL_NAMES. */
  toolNames: Set<string>;
  /** T87: PC calls of this turn (tier 0 or model) refused by the permission list and not run since. */
  pcRefused?: PcRefusedCall[];
  /** Services whose tools the model called, refused calls included (T85, `noteUnknownName`). */
  services: Set<string>;
  /** T85: the name a tier-0 rule of `service` could not resolve; noted at the turn's end. */
  unknownName?: { name: string; service: string };
  /** Tool use ids the gate allowed: only their `isError` results are `tool_error` notes (a denial is not an error). */
  allowedUseIds: Set<string>;
  /** T98.5: tool use ids whose `isError` answer only says "nothing to do / not there" (`ToolCallOrigin.expectedResult`). */
  expectedUseIds?: Set<string>;
  /**
   * The turn's raw text is a question (`isQuestionTurn`, docs/14 Decision 3),
   * set at turn start: every target-checked write or confirm call of the turn
   * asks first. Holds across tier-0 fallback and tier escalation.
   */
  question: boolean;
  /** This turn's entry in the session's utterance window. */
  utterance: UserUtterance;
  /** How the turn came in (`user_text` / transcribed `audio`). */
  source: "text" | "voice";
  /**
   * T28.3: set where the turn ends normally (an answer, not cancelled, no error): the final
   * tier that answered and the route, for the session's last-completed-turn snapshot.
   */
  completed?: { tier: NoteTier; routeSource: string; routeRule?: string };
  /** The write gate's own live-context read (rule 4), at most once per service and turn; `undefined` = not usable. */
  gateSnapshots?: Map<string, Promise<readonly LiveEntity[] | undefined>>;
  /** Accepted "Evet, hep bu" offers by tool use id: stored once that call's result is not an error. */
  remembers?: Map<string, RememberOffer>;
  /**
   * Model calls the user approved on a card, by tool use id (T70.1): their light → switch retry
   * (same id, `switchRetry`) needs no card of its own. Taken (deleted) by the next gate pass of that id.
   */
  cardApproved?: Map<string, { toolName: string; input: Record<string, unknown> }>;
  /**
   * Repeated-error stop (docs/14 Decision 10): model tool calls only, one per
   * turn, so the count holds across tier-1 -> tier-2 escalation.
   */
  repeats: RepeatGuard;
  /** T79.3: the final frames are out (sent, or held while detached): nothing is left to wait for or to report as failed. */
  finished?: boolean;
  /** T79.3: bound to a new socket while it ran; the next message may barge in once per resume. */
  resumed?: boolean;
  /** T79.3: text was produced before the resume, so no further delta is sent (`assistant_done` brings it all). */
  muted?: boolean;
  /** A confirm summary was spoken: after a lost socket the turn stays silent. */
  spokeConfirm?: boolean;
  /** The gate allowed a `write` or `confirm` call: a failure notice then says something may have been done. */
  wrote?: boolean;
  /** Tool use ids of allowed `pc_wake` calls still open: cut off, the tool raises its own notice (T78.1). */
  wakeCalls?: Set<string>;
}

/** Final frames of one turn or utterance that no pong has confirmed yet (T79.3, docs/02 §Delivery check). */
interface Undelivered {
  id: string;
  /** The turn they belong to; absent for an utterance that never became one and for a fixed reply. */
  turn: ActiveTurn | undefined;
  /** The transcript of a voice turn, sent again in front of the frames. */
  transcript: string | undefined;
  frames: FinalFrame[];
  answer: string;
  failed: boolean;
  /** The last checkpoint sent after these frames. */
  seq: number;
}

type FinalFrame = Extract<ServerFrame, { type: "assistant_done" | "error" }>;
type ConfirmFrame = Extract<ServerFrame, { type: "confirm_request" }>;

/**
 * T28.3: the socket's last completed turn, the only turn a correction phrase can flag.
 * In memory only (not kept across sockets); a new object per turn, so a pinned
 * reference tells whether it is still the same turn.
 */
interface CompletedTurn {
  turnId: string;
  text: string;
  /** For the note only: `voice` also for a text the phone recognized itself (T98.1), whose `ActiveTurn.source` is `text`. */
  input: MisunderstoodInput;
  /** Turn start, epoch ms. */
  startedAt: number;
  tier: NoteTier;
  routeSource: string;
  routeRule?: string;
}

/** T28.3 fixed replies to the correction phrase (Kullanıcı kararı C). */
export const MISUNDERSTOOD_REPLIES = {
  flagged: "Tamam, yanlış anladığımı not ettim.",
  again: "Bunu zaten not ettim.",
  none: "İşaretlenecek bir önceki komut yok.",
  devCore: "Geliştirme çekirdeğinde bu kayıt tutulmuyor.",
} as const;

/** T91: what the "Oyun modunu kapat" button hears when the tool itself is never reached. */
export const GAME_MODE_BUTTON_TEXT = {
  disabled: "Bu çekirdekte bilgisayar komutları kapalı.",
  readOnly: "Çekirdek salt okunur kipte; oyun modu kapatılmadı.",
} as const;

/** T93: the open buttons of the last refused PC call, `frame` as sent. */
interface PcOffer {
  frame: Extract<ServerFrame, { type: "pc_permission_offer" }>;
  call: PcRefusedCall;
  /** End of the refused turn (as `PcRetry.at`). */
  at: number;
  timer: NodeJS.Timeout;
}
/** T93: a pressed button, taken from its offer. */
interface PcGrant extends Pick<PcOffer, "call" | "at"> {
  offerId: string;
  scope: PcGrantScope;
}

/** Resolves with `p`, or after `ms`; leaves no timer behind. Never rejects. */
async function atMost(p: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)));
  await Promise.race([p.then(() => {}, () => {}), limit]);
  clearTimeout(timer);
}

/** The client's next message after some moment (T91, `Session.nextInputHandled`). */
interface NextInput {
  /** Set when it came; `done` settles when it is dealt with (for a turn, transcription included: when that is over). */
  input?: { id: string; done: Promise<void> };
  arrived: Promise<void>;
  arrive(input: { id: string; done: Promise<void> }): void;
}

function nextInput(): NextInput {
  let resolve!: () => void;
  const next: NextInput = {
    arrived: new Promise<void>((r) => (resolve = r)),
    arrive(input) {
      next.input = input;
      resolve();
    },
  };
  return next;
}

/** Latest `speech_prefs` of the client; absent = no `speech_chunk` frames. */
interface SpeechPrefs {
  mode: SpeechMode;
  voice?: string;
  tuning: SpeechTuning;
}

const tuningOf = ({ speed, steps }: SpeechTuning): SpeechTuning => ({ speed, steps });

/** Messages the model gets for gate denials. */
type GateDeny = DenyReason | "tier_service" | "repeated_error";

/** What the session needs to run a PC tier-0 plan (index.ts: the gateway and the PC state tracker). */
export interface SessionPcDirect {
  /** `McpGateway.call(PC_SERVICE, tool, args, gate, {signal, expectRowId, grantOnce})`; never throws. */
  call(tool: string, args: Record<string, unknown>, gate: PermissionCallback, signal: AbortSignal, expectRowId?: string, grantOnce?: true): Promise<GatewayToolResult>;
  state(): PcStateName;
}
export interface SessionWeatherDirect {
  /** `McpGateway.call(WEATHER_SERVICE, tool, args, gate, {signal})`; never throws. */
  call(tool: string, args: Record<string, unknown>, gate: PermissionCallback, signal: AbortSignal): Promise<GatewayToolResult>;
}
/** The level the gate applied (`deny`: built-in tool or a services.yaml `deny` rule). */
type GateLevel = PermissionLevel | "deny";
/** `authorize` result; `gate`: the write gate raised the call to `confirm` (never learned from). */
type AuthorizeResult =
  /** `confirmed`: the user approved this call on a confirmation card (T70.1). */
  | { allowed: true; level: GateLevel; gate?: GateRaise; remember?: RememberOffer; confirmed?: true }
  | {
      allowed: false;
      reason: DenyReason;
      level: GateLevel;
      gate?: GateRaise;
      /** The open card was closed by a cancel, not by the user's "no" (the model still hears `declined`). */
      cancelled?: true;
    };

export class Session {
  private turn: ActiveTurn | null = null;
  /** SDK session id carried across turns so the model keeps the conversation context. */
  private sdkSessionId: string | undefined;
  private readonly broker: ConfirmBroker;
  private readonly slog: SessionLog;
  private readonly side = new AbortController();
  /** Accepted messages that are not a turn yet, by id (so `cancel` can stop them): audio being transcribed, a barge-in waiting for the old turn. */
  private readonly transcribing = new Map<string, AbortController>();
  /** Settles when the running turn has finished (used by close()). */
  private turnDone: Promise<void> | null = null;
  private closing: Promise<void> | null = null;
  private closed = false;
  /** T79.3: since when no socket is bound (epoch ms); undefined while one is. */
  private detachedAt: number | undefined;
  /**
   * T60: whether the app is in front (`visibility`; a client that never says so counts as visible). Kept
   * over a lost socket; `unknown` after an Android app came back, until it says: it may have reconnected
   * in the background.
   */
  private page: "visible" | "hidden" | "unknown" = "visible";
  /** T60: answers (turn id → text) that wait for `page` to be known: only a hidden page needs the push. */
  private readonly heldPushes = new Map<string, string>();
  /** Counts the detaches: what came in under an older number came from an earlier socket. */
  private epoch = 0;
  private limitTimer: NodeJS.Timeout | undefined;
  private graceTimer: NodeJS.Timeout | undefined;
  /** RECONNECT_GRACE_MS is over since the last detach. */
  private graceOver = false;
  /** Final frames without a pong, oldest first. */
  private undelivered: Undelivered[] = [];
  private checkpointSeq = 0;
  /** Ids of accepted `user_text` / `audio` messages with their `epoch`. */
  private readonly accepted = new Map<string, number>();
  /** Open confirm cards by request id, as sent (a resume sends them again unchanged). */
  private readonly cards = new Map<string, ConfirmFrame>();
  /** Messages a resume named before they became a turn: without one they still owe the client a `state idle`. */
  private readonly announced = new Set<string>();
  private latestWork = 0;
  private readonly startedAt = Date.now();
  /** Settles when the session has ended (`drop()`). */
  private readonly ended: Promise<void>;
  private markEnded!: () => void;
  /** Tier-0 exchanges not yet shown to the model. */
  private readonly directNotes: DirectNote[] = [];
  /** T88.6: notes with a lower `seq` belong to a conversation the user has left. */
  private notesFrom = 0;
  /** T88.6: the last `conversation_new` carried out (a client that got no reply sends it again). */
  private newConversationId: string | undefined;
  /** Ids whose answer could not be written to the conversation log. */
  private readonly unlogged = new Set<string>();
  /** The last PROVENANCE_WINDOW user utterances of this session, oldest first (the write gate's window). */
  private readonly utterances: UserUtterance[] = [];
  /** "Evet, hep bu" offers of the pending confirm cards, by request id (only these may be accepted). */
  private readonly offers = new Map<string, RememberOffer>();
  /** Sequence number of the next tier-0 note (keeps refused batches in creation order). */
  private noteSeq = 0;
  private speechPrefs: SpeechPrefs | undefined;
  /** The client knows `speech_prefs` (it sent some, on or off): it never asks for an answer with `speak`. */
  private prefsSeen = false;
  /** `speak` requests being synthesized, by id, and who waits for one to come (`clientSpoke`, T91). */
  private readonly speakRequests = new Map<string, Promise<void>>();
  private readonly awaitedSpeak = new Map<string, () => void>();
  /** What the client says next (T91, `replied`): replaced by every `cancel`, and by a message that follows another one. */
  private nextInput: NextInput | undefined;
  /** Turns a tool still waits for to act after their answer (`replied`), by id: "Durdur" takes that back (T91.5). */
  private readonly awaited = new Map<string, ActiveTurn>();
  /**
   * T28.3: the last turn that ended normally; cleared when a turn starts (a cancelled or
   * failed turn leaves it cleared). Never replaced by a correction phrase.
   */
  private lastCompleted: CompletedTurn | undefined;
  /** T87: the PC call "izin verdim" runs again (pc/permission-retry.ts), until the user's next words. */
  private pcRetry: PcRetry | undefined;
  /** T93: the buttons for `pcRetry`, while they can be used. */
  private pcOffer: PcOffer | undefined;
  /** T75: the learned-rule run of `lastCompleted`, until it is judged (docs/08 §Outcome tracking). */
  private learnedRun: RuleRun | undefined;
  /**
   * T75: runs whose first reaction is the utterance `by`, spoken but still being transcribed. `later`: the result by
   * what was typed meanwhile; it counts only if `by` gives none.
   */
  private readonly awaitedRuns = new Map<RuleRun, { by: string; later?: RuleResult }>();
  /** Speech streams of turns still being spoken, by turn id (a late `cancel` stops them). */
  private readonly speaking = new Map<string, SpeechStream>();
  /** Work that finishes after a turn's visible end (usage at `settled`, timing); close() waits for it, bounded. */
  private readonly tails = new Set<Promise<unknown>>();
  /** Memory entries already sent in this socket's conversation, when no registry keeps them per device (legacy mode). */
  private readonly sentHere = new SentEntries();
  /** The "result not paired" learning note is logged once per session. */
  private unpairedLogged = false;
  /** This socket as the notification center sees it (undefined without the center). */
  private notificationListener: NotificationListener | undefined;
  /** Stops the notification broadcasts to this socket (detach, close()). */
  private detachNotifications: (() => void) | undefined;
  /** Device words per domain for the write gate (`SessionDeps.gateWords`, T4.11). */
  private readonly gateDomainWords: Readonly<Record<string, readonly string[]>> | undefined;
  /** No deny name word in the entity's names, aliases or areas: tier 0's static light-set filter (T4.8). */
  private readonly gateNameAllowed: (entity: LiveEntity) => boolean;

  /**
   * `checkpoint(seq)`: asks the peer to confirm everything sent so far (the server: a WebSocket
   * ping); the answer comes back as `delivered(seq)`. Without it every sent frame counts as delivered.
   */
  constructor(
    private readonly deps: SessionDeps,
    private client: SessionInfo,
    private send: (frame: ServerFrame) => void,
    private checkpoint?: (seq: number) => void,
  ) {
    const info = client;
    this.ended = new Promise((resolve) => (this.markEnded = resolve));
    const routerLearning = deps.learning?.policy.config.learning;
    this.gateDomainWords = deps.gateWords?.domainWords ?? routerLearning?.keywords;
    // The same deny words and the same matcher as tier 0 (router-config.ts), never a copy of them.
    this.gateNameAllowed = staticDenyNameFilter(deps.gateWords?.denyNameWords ?? routerLearning?.denyNameWords ?? BASE_DENY_NAME_WORDS.map(foldKey));
    this.slog = deps.log.session(info.sessionId);
    this.broker = new ConfirmBroker(deps.confirmTimeoutMs, (req, res) => this.onConfirmResolved(req, res));
    void this.slog.append({
      kind: "session_start",
      device: info.device,
      client: info.client,
      clientVersion: info.clientVersion,
    });
    // Start the device's model session now, so the first turn finds it warm (07 §Prewarm).
    deps.registry?.prewarm(info.device);
    // Synchronous with the server's welcome: a broadcast (always after an await) never precedes it.
    this.attachNotifications();
  }

  /** The device, session id and client; the client part changes with a resume. */
  get info(): SessionInfo {
    return this.client;
  }

  private attachNotifications(): void {
    const center = this.deps.notifications;
    if (!center) return;
    this.notificationListener = {
      sessionId: this.info.sessionId,
      device: this.info.device,
      speaks: () => this.speechPrefs !== undefined,
      // T80.1: the Android app says an urgent item with its own TextToSpeech when tts-svc cannot.
      nativeSpeech: this.info.client === "android",
      deliver: (frame) => this.emit(frame),
    };
    this.detachNotifications = center.attach(this.notificationListener);
  }

  get busy(): boolean {
    return this.turn !== null;
  }

  private emit(frame: ServerFrame): void {
    if (!this.closed) this.send(frame);
  }

  private error(code: ErrorCode, message: string, id?: string): void {
    this.emit(id === undefined ? { type: "error", code, message } : { type: "error", id, code, message });
  }

  // ------------------------------------------------------------ turn handover (T79.3, docs/02 §Turn handover)

  /** Something the user still waits for: a turn, an accepted message that is not one yet, or an unconfirmed answer. */
  get pending(): boolean {
    return this.working() || this.undelivered.length > 0;
  }

  /** No socket is bound, and `resume()` can still bind one. */
  get detached(): boolean {
    return this.detachedAt !== undefined && !this.closing;
  }

  /** When the newest message was accepted (epoch ms); of several detached sessions the newest is resumed. */
  get workAt(): number {
    return this.latestWork;
  }

  /** A turn that still owes its answer, or an accepted message on its way to becoming one; not what the user stopped. */
  private working(): boolean {
    if (this.turn && !this.turn.abort.signal.aborted && !this.turn.finished) return true;
    return [...this.transcribing.values()].some((a) => !a.signal.aborted);
  }

  /**
   * The socket is gone. Nothing pending: the session closes. Otherwise it is detached: the turn goes on
   * without output, for at most DETACHED_TURN_MAX_MS. Settles when the session has ended, also after resumes.
   * `aliveAt`: when the peer was last known to be there (a socket that died silently is noticed late, T79.5).
   */
  drop(aliveAt = Date.now()): Promise<void> {
    if (this.closing || this.detachedAt !== undefined) return this.ended;
    this.endQuiet(aliveAt);
    if (!this.pending) return this.close("socket_closed");
    this.detachedAt = Date.now();
    this.epoch++;
    this.announced.clear();
    this.send = () => {};
    this.checkpoint = undefined;
    this.speechPrefs = undefined;
    this.detachNotifications?.();
    // Only a turn cut before its first word may still be spoken after a resume.
    const turn = this.turn;
    for (const [id, stream] of [...this.speaking]) {
      if (!turn || turn.id !== id || turn.text !== "" || turn.spokeConfirm) stream.cancel();
    }
    this.graceOver = false;
    this.limitTimer = setTimeout(() => this.onDetachLimit(), this.deps.handover?.maxMs ?? DETACHED_TURN_MAX_MS);
    this.graceTimer = setTimeout(() => {
      this.graceOver = true;
      this.settleDetached();
    }, this.deps.handover?.graceMs ?? RECONNECT_GRACE_MS);
    this.limitTimer.unref?.();
    this.graceTimer.unref?.();
    this.deps.logger.info(`[shadow-core] session ${this.info.sessionId} of device '${this.info.device}' goes on without a socket`);
    this.settleDetached();
    return this.ended;
  }

  /**
   * Binds a new socket of the same device (the caller checked the token) and sends what it needs to
   * go on: unconfirmed answers, then the running turn with its open cards, or `state idle`. Only for
   * a `detached` session. Nothing is started, approved or extended here.
   */
  resume(client: Pick<SessionInfo, "client" | "clientVersion">, send: (frame: ServerFrame) => void, checkpoint: (seq: number) => void): void {
    if (!this.detached) throw new Error("resume: the session is not detached");
    const sameKind = client.client === this.client.client;
    this.clearDetachTimers();
    this.detachedAt = undefined;
    this.page = client.client === "android" ? "unknown" : "visible";
    this.client = { ...this.client, client: client.client, clientVersion: client.clientVersion };
    this.send = send;
    this.checkpoint = checkpoint;
    this.attachNotifications();
    this.deps.logger.info(`[shadow-core] session ${this.info.sessionId} of device '${this.info.device}' resumed on a new socket`);

    for (const u of this.undelivered) {
      if (!u.failed) this.pushAnswer(u.id, u.answer);
      if (u.transcript !== undefined) this.emit({ type: "transcript", id: u.id, text: u.transcript });
      for (const frame of u.frames) this.emit(frame);
      u.seq = ++this.checkpointSeq;
    }
    if (this.undelivered.length > 0) checkpoint(this.checkpointSeq);
    if (this.pcOffer) this.emit(this.pcOffer.frame); // T93: the client dropped its buttons with the old socket

    const turn = this.turn;
    // Accepted messages that are not a turn yet (audio being transcribed, a waiting barge-in): named like a
    // running turn, so the client can stop them. Next to a live turn there is only an answer to its card.
    const waiting = turn && !turn.finished && !turn.abort.signal.aborted ? [] : [...this.transcribing].filter(([, a]) => !a.signal.aborted);
    for (const [id] of waiting) this.announced.add(id);
    if (this.nameWaiting()) return;
    if (!turn || turn.finished) {
      this.emit({ type: "state", state: "idle" });
      return;
    }
    turn.resumed = true;
    if (turn.text !== "") turn.muted = true;
    if (!sameKind) turn.speech?.cancel();
    if (turn.source === "voice") this.emit({ type: "transcript", id: turn.id, text: turn.utterance.text });
    this.emit({ type: "state", state: this.broker.size > 0 ? "awaiting_confirm" : "thinking" });
    // Names the running turn, so the client can stop it (not one that is being stopped already).
    if (!turn.abort.signal.aborted) this.emit({ type: "assistant_delta", id: turn.id, text: "" });
    for (const card of this.cards.values()) this.emit(card);
  }

  /** Names the announced messages that still wait (`thinking` and one empty delta each), so the client can stop them. False: none. */
  private nameWaiting(): boolean {
    const ids = [...this.announced].filter((id) => this.transcribing.get(id)?.signal.aborted === false);
    if (ids.length === 0) return false;
    this.emit({ type: "state", state: "thinking" });
    for (const id of ids) this.emit({ type: "assistant_delta", id, text: "" });
    return true;
  }

  /**
   * `state idle` at the end of a turn or message. A client takes it as the end of everything it was told
   * of, so announced messages that still wait are named again. The `idle` itself is always sent: a client
   * holds its next message until the one it stopped is over.
   */
  private emitIdle(): void {
    this.emit({ type: "state", state: "idle" });
    this.nameWaiting();
  }

  /** The message is over: a client that was told of it gets the `state idle` no turn sent. */
  private endAnnounced(id: string): void {
    if (this.announced.delete(id) && !this.turn) this.emitIdle();
  }

  /** The peer confirmed everything up to `checkpoint(seq)`. */
  delivered(seq: number): void {
    this.undelivered = this.undelivered.filter((u) => u.seq > seq);
  }

  /**
   * Sends a final frame of a turn (or of an utterance that never became one) and keeps it until a pong
   * confirms it: a write to a dead socket does not fail. What the user stopped is not kept. `failed`:
   * the inbox item reports a failure (every `error` does).
   */
  private sendFinal(frame: FinalFrame, turn?: ActiveTurn, o: { transcript?: string; failed?: boolean } = {}): void {
    this.emit(frame);
    if (turn) turn.finished = true;
    if (this.closing || turn?.abort.signal.aborted) return;
    if (frame.type === "assistant_done" && !o.failed) this.pushAnswer(frame.id, frame.text);
    if (!this.checkpoint && this.detachedAt === undefined) return;
    let u = this.undelivered[this.undelivered.length - 1];
    if (!u || !turn || u.turn !== turn) {
      const transcript = o.transcript ?? (turn?.source === "voice" ? turn.utterance.text : undefined);
      u = { id: frame.id ?? "", turn, transcript, frames: [], answer: "", failed: false, seq: 0 };
      this.undelivered.push(u);
      if (this.undelivered.length > MAX_UNDELIVERED) this.undelivered.shift();
    }
    u.frames.push(frame);
    if (frame.type === "assistant_done") u.answer = frame.text;
    if (frame.type === "error" || o.failed) u.failed = true;
    u.seq = ++this.checkpointSeq;
    this.checkpoint?.(u.seq);
  }

  /**
   * T60: an answer nobody is there to see also goes to the device as a push notification: not while the
   * page is in front, later if that is not known. `gone`: nobody will say any more.
   */
  private pushAnswer(id: string, text: string, gone = false): void {
    if (text.trim() === "" || (this.page === "visible" && !gone)) return;
    if (this.page === "unknown" && !gone) {
      if (this.deps.push) this.heldPushes.set(id, text);
      return;
    }
    safe(() => this.deps.push?.answer(this.info.device, id, text), undefined);
  }

  /** While detached: ends the session once nothing runs and the reconnect grace is over (at once with nothing to hand over). */
  private settleDetached(): void {
    if (!this.detached || this.turn || this.transcribing.size > 0) return;
    if (this.undelivered.length === 0 || this.graceOver) void this.close("socket_closed");
  }

  /** The time without a socket is over: the turn is stopped, `close()` raises the failure notice. */
  private onDetachLimit(): void {
    if (!this.detached) return;
    // An open pc_wake call raises its own outcome when it is cut off (T78.1): no second item.
    void this.close("socket_closed", (this.turn?.wakeCalls?.size ?? 0) > 0);
  }

  private clearDetachTimers(): void {
    clearTimeout(this.limitTimer);
    clearTimeout(this.graceTimer);
  }

  /**
   * Takes what no socket got and raises it to the inbox, one item per request; called once, by `close()`,
   * so nothing can go to a session and to the inbox. A turn still running counts as failed only while
   * detached: with a socket its client sees the close itself.
   */
  private raiseUndelivered(wakeTells: boolean): Promise<unknown> {
    const held = this.undelivered;
    this.undelivered = [];
    const gone = this.detachedAt !== undefined || this.page === "unknown";
    for (const u of held) if (!u.failed) this.heldPushes.set(u.id, u.answer);
    for (const [id, text] of this.heldPushes) this.pushAnswer(id, text, gone);
    this.heldPushes.clear();
    const items: Array<RaiseInput | Promise<RaiseInput>> = held.map((u) => {
      const wrote = u.turn?.wrote === true;
      if (u.failed) return handoverNotice("failed", wrote);
      if (u.answer.trim() === "") return handoverNotice("empty", wrote);
      // Asynchronous only after a failed write: at shutdown the item must be raised at once.
      if (!this.unlogged.has(u.id)) return handoverNotice("answer", wrote, u.id);
      return this.ensureLogged(u.id, u.answer).then((ok) => handoverNotice(ok ? "answer" : "lost", wrote, u.id));
    });
    if (this.detachedAt !== undefined && this.working() && !wakeTells) {
      items.push(handoverNotice("failed", this.turn?.wrote === true));
      // Shutdown: the cut pc_wake calls must not add their own item in the process's last seconds.
      const wakes = [...(this.turn?.wakeCalls ?? [])];
      if (wakes.length > 0) this.deps.wakeReported?.(wakes);
    }
    return Promise.all(items.map(async (item) => this.raiseNotice(item instanceof Promise ? await item : item)));
  }

  /** Writes an answer to the conversation log (the history) and remembers a failed write (`ensureLogged`). */
  private logAnswer(id: string, text: string, cancelled = false): void {
    void this.slog.append({ kind: "assistant", id, text, ...(cancelled ? { cancelled: true } : {}) }).then((ok) => {
      if (!ok) this.unlogged.add(id);
    });
  }

  /** T82.1: whether the answer of `id` is in the history, written once more if that failed. An inbox item points there. */
  async ensureLogged(id: string, text: string): Promise<boolean> {
    await this.slog.flush();
    if (!this.unlogged.has(id)) return true;
    if (!(await this.slog.append({ kind: "assistant", id, text }))) return false;
    this.unlogged.delete(id);
    return true;
  }

  /** Never rejects; no text of the item is logged. */
  private async raiseNotice(item: RaiseInput): Promise<void> {
    try {
      const r = await this.deps.notifications?.raise(item);
      if (!r?.ok) this.deps.logger.warn(`[shadow-core] handover notice not stored: ${r ? r.reason : "no inbox"}`);
    } catch (err) {
      this.deps.logger.warn(`[shadow-core] handover notice failed: ${(err as Error)?.name ?? "error"}`);
    }
  }

  /** Remembers an accepted message id for the repeated-id guard, once: under the socket it came from. */
  private accept(id: string): void {
    this.latestWork = Date.now();
    this.accepted.delete(id);
    this.accepted.set(id, this.epoch);
    if (this.accepted.size > MAX_ACCEPTED_IDS) this.accepted.delete(this.accepted.keys().next().value as string);
  }

  /** Refuses a message this session already accepted from an earlier socket: a resend never runs a turn twice. */
  private refuseRepeated(id: string): boolean {
    const epoch = this.accepted.get(id);
    if (epoch === undefined || epoch === this.epoch) return false;
    const running = this.turn?.id === id || this.transcribing.has(id);
    this.error(running ? "busy" : "bad_request", running ? "a turn is already running" : "this message was already handled", id);
    return true;
  }

  /**
   * A new message while a turn runs: `busy`, unless the turn was resumed and has no card open. Its
   * client may not know it (so it could not stop it): once per resume the message stops the turn, waits
   * for its end and then goes on. False: refused, or stopped while it waited.
   */
  private async bargeIn(id: string): Promise<boolean> {
    const turn = this.turn;
    if (!turn?.resumed || this.broker.size > 0) {
      this.error("busy", "a turn is already running", id);
      return false;
    }
    turn.resumed = false;
    this.accept(id);
    return this.replaceTurn(id, turn);
  }

  /** Stops `turn` for the message `id` and waits for its end. False: refused, or `id` was stopped meanwhile. */
  private async replaceTurn(id: string, turn: ActiveTurn): Promise<boolean> {
    const wait = new AbortController();
    this.transcribing.get(id)?.abort();
    this.transcribing.set(id, wait);
    turn.abort.abort();
    await this.turnDone?.catch(() => {});
    if (this.transcribing.get(id) === wait) this.transcribing.delete(id);
    if (wait.signal.aborted || this.closing) return false;
    if (this.turn) {
      this.error("busy", "a turn is already running", id);
      return false;
    }
    return true;
  }

  /**
   * A failed model turn: `model_error`, or `model_login` with a Turkish text
   * when the provider rejected its login (T20; the login watch is told). `why`
   * is the turn's error string (SDK subtypes and codes, no token).
   */
  private turnFailed(turn: ActiveTurn, why: string, kind: TurnResult["errorKind"]): void {
    const id = turn.id;
    this.deps.logger.warn(`[shadow-core] turn ${id} failed: ${why}`);
    if (kind === "login") {
      this.logTurnError(turn, "model_login", why);
      this.sendFinal({ type: "error", id, code: "model_login", message: CLAUDE_LOGIN_TURN_MESSAGE }, turn);
      this.deps.modelLogin?.turnFailed();
      return;
    }
    this.logTurnError(turn, "model_error", why);
    this.sendFinal({ type: "error", id, code: "model_error", message: "the model could not complete this turn" }, turn);
  }

  /** The turn's `error` line, once: without one (or an answer) `turn_request` takes the turn for a running one (T88). */
  private logTurnError(turn: ActiveTurn, code: ErrorCode, message: string): void {
    if (turn.errorLogged) return;
    turn.errorLogged = true;
    void this.slog.append({ kind: "error", id: turn.id, code, message });
  }

  /** The device already runs a turn (another socket's): this one ends unanswered. */
  private turnBusyElsewhere(turn: ActiveTurn): void {
    const message = "a turn is already running on this device";
    this.logTurnError(turn, "busy", message);
    this.sendFinal({ type: "error", id: turn.id, code: "busy", message }, turn);
  }

  /** Handles one validated client frame (hello is handled by the server). */
  async handle(frame: ClientFrame): Promise<void> {
    // Frames still in flight when the socket closed must not start work: a turn
    // begun now would never be aborted and could write after session_end.
    if (this.closing || this.detachedAt !== undefined) return;
    if (frame.type === "cancel") this.nextInput = nextInput();
    const done = this.handleFrame(frame);
    if (frame.type === "user_text" || frame.type === "audio") {
      if (!this.nextInput || this.nextInput.input) this.nextInput = nextInput();
      this.nextInput.arrive({ id: frame.id, done });
    }
    await done;
  }

  private async handleFrame(frame: ClientFrame): Promise<void> {
    switch (frame.type) {
      case "hello":
        this.error("bad_request", "already authenticated");
        return;
      case "ping":
        this.emit({ type: "pong" });
        return;
      case "visibility":
        this.page = frame.visible ? "visible" : "hidden";
        for (const [id, text] of this.heldPushes) this.pushAnswer(id, text);
        this.heldPushes.clear();
        return;
      case "user_text":
        if (this.refuseRepeated(frame.id)) return;
        if (!this.turn) this.accept(frame.id);
        else if (!(await this.bargeIn(frame.id))) {
          this.endAnnounced(frame.id);
          this.settleDetached();
          return;
        }
        // Checked synchronously: an ordinary turn must start in this same tick (a `cancel` right behind it must find it).
        if (this.cancelsLimitWait(frame.id, frame.text, "text")) return;
        if (this.isMisunderstood(frame.text)) {
          await this.handleMisunderstood(frame.id, frame.text, "text", this.lastCompleted);
          return;
        }
        await this.startTurn(frame.id, frame.text, "text", { at: Date.now(), run: this.learnedRun, onDevice: frame.onDevice === true });
        return;
      case "audio":
        await this.handleAudio(frame.id, frame.mime, frame.data, frame.wake === true);
        return;
      case "confirm_response":
        // Unknown or already-resolved ids are ignored: the button may lose the race to voice/timeout.
        if (frame.approved && frame.remember === true) this.acceptRemember(frame.requestId);
        this.broker.resolve(frame.requestId, frame.approved, "button");
        return;
      case "speak": {
        const speaking = this.handleSpeak(frame.id, frame.text, frame.voice, tuningOf(frame));
        this.speakRequests.set(frame.id, speaking);
        this.awaitedSpeak.get(frame.id)?.();
        await speaking;
        if (this.speakRequests.get(frame.id) === speaking) this.speakRequests.delete(frame.id);
        return;
      }
      case "voices":
        await this.handleVoices(frame.id);
        return;
      case "speech_prefs": {
        this.prefsSeen = true;
        const wasOn = this.speechPrefs !== undefined;
        this.speechPrefs = frame.enabled ? { mode: frame.mode, ...(frame.voice ? { voice: frame.voice } : {}), tuning: tuningOf(frame) } : undefined;
        // Speech just turned on (first prefs after welcome, or on again): urgent items still pending speech are spoken here.
        if (!wasOn && this.speechPrefs && this.notificationListener) await this.deps.notifications?.speechOn(this.notificationListener);
        return;
      }
      case "cancel":
        if (frame.stop) (this.turn?.id === frame.id ? this.turn : this.awaited.get(frame.id))?.stop.abort();
        // An utterance still being transcribed must never become a turn.
        this.transcribing.get(frame.id)?.abort();
        // Barge-in after the visible end: stop the answer that is still being spoken.
        this.speaking.get(frame.id)?.cancel();
        if (this.turn && this.turn.id === frame.id) {
          this.broker.cancelAll(frame.id);
          this.turn.abort.abort();
        }
        return;
      case "history_request": {
        const limit = Math.min(frame.limit ?? DEFAULT_HISTORY_LIMIT, MAX_HISTORY_LIMIT);
        await this.slog.flush(); // include this session's not-yet-written lines
        const items = await this.deps.log.history(limit);
        this.emit({ type: "history", items });
        return;
      }
      case "conversation_request":
        await this.handleConversation(frame.id);
        return;
      case "conversation_new":
        await this.handleConversationNew(frame.id);
        return;
      case "turn_request":
        await this.handleTurn(frame.id, frame.turnId);
        return;
      case "memory_list":
        await this.handleMemory(frame.id);
        return;
      case "memory_delete":
        await this.handleMemory(frame.id, frame.entryId);
        return;
      case "dev_list":
        await this.handleDev(frame.id);
        return;
      case "dev_action":
        await this.handleDev(frame.id, { itemId: frame.itemId, action: frame.action });
        return;
      case "notifications_list":
        await this.handleNotifications(frame.id);
        return;
      case "notification_action":
        await this.handleNotifications(frame.id, { notificationId: frame.notificationId, action: frame.action });
        return;
      case "pc_permissions_list":
        await this.handlePcPermissions(frame.id, "list");
        return;
      case "pc_permission_set":
        await this.handlePcPermissions(frame.id, { rowId: frame.rowId, enabled: frame.enabled });
        return;
      case "pc_permission_delete":
        await this.handlePcPermissions(frame.id, { rowId: frame.rowId, delete: true });
        return;
      case "pc_permissions_seen":
        await this.handlePcPermissions(frame.id, "seen");
        return;
      case "pc_permission_grant":
        await this.handlePcGrant(frame.id, frame.offerId, frame.scope);
        return;
      case "wakeword_list":
      case "wakeword_add":
      case "wakeword_get":
      case "wakeword_delete":
      case "wakeword_clear":
      case "wakeword_set_head":
      case "wakeword_set_while_speaking":
      case "wakeword_model_get":
        await this.handleWakeword(frame);
        return;
      case "jobs_list":
        await this.handleJobs(frame.id);
        return;
      case "job_set":
        await this.handleJobs(frame.id, { jobId: frame.jobId, enabled: frame.enabled, time: frame.time, ...(frame.office ? { office: frame.office } : {}) });
        return;
      case "health_list":
        await this.handleHealth(frame.id);
        return;
      case "health_set":
        await this.handleHealth(frame.id, { typeId: frame.typeId, to: frame.enabled ? "on" : "off" });
        return;
      case "health_delete":
        await this.handleHealth(frame.id, { typeId: frame.typeId, to: "deleted" });
        return;
      case "names_list":
        await this.handleNames(frame.id);
        return;
      case "names_delete":
        await this.handleNames(frame.id, frame.ids);
        return;
      case "pc_wake":
        await this.handlePcWake(frame.id);
        return;
      case "pc_game_mode_off":
        await this.handleGameModeOff(frame.id);
        return;
    }
  }

  // ------------------------------------------------------------ the device's own conversation (T88)

  /** `conversation_request`: what a reloaded page shows again. The device is the one from the token. */
  private async handleConversation(id: string): Promise<void> {
    const { device } = this.info;
    const items = await this.deps.log.conversation(device, this.deps.conversationWindowMs ?? DEFAULT_CONTINUITY_MIN * 60_000);
    // Without a registry the model only knows this session's own turns.
    const from = this.deps.registry?.contextFrom ? await this.deps.registry.contextFrom(device) : this.startedAt;
    const known = items.findIndex((i) => i.ts >= from);
    this.emit({ type: "conversation", id, items, forgotten: known < 0 ? items.length : known });
  }

  /**
   * `conversation_new` (T88.6). Up to the first await in one step: whatever the client sends next is already
   * part of the new conversation. A turn that runs is stopped and ends in the old one (registry `newConversation`).
   * A request waiting for the usage limit stays: its answer goes to the inbox.
   */
  private async handleConversationNew(id: string): Promise<void> {
    if (this.newConversationId !== id) {
      this.newConversationId = id;
      for (const a of this.transcribing.values()) a.abort();
      for (const t of this.awaited.values()) t.stop.abort();
      if (this.turn) {
        this.turn.left = true;
        this.turn.stop.abort();
        this.broker.cancelAll(this.turn.id);
        this.turn.abort.abort();
      }
      for (const s of [...this.speaking.values()]) s.cancel();
      // Nothing said so far reaches the next turn, the model's or a rule's, or the client again.
      this.undelivered = [];
      this.directNotes.length = 0;
      this.notesFrom = this.noteSeq;
      this.utterances.length = 0;
      this.lastCompleted = undefined;
      this.setPcRetry(undefined);
      this.sdkSessionId = undefined;
      this.sentHere.clear();
      const { registry, maintenance } = this.deps;
      const { device } = this.info;
      const stored = this.slog.append({ kind: "conversation_new" });
      maintenance?.newConversation?.(device);
      await registry?.newConversation?.(device);
      if (!(await stored)) {
        this.newConversationId = undefined;
        this.error("internal", "the new conversation could not be stored", id);
        return;
      }
      registry?.prewarm(device);
    }
    this.emit({ type: "conversation", id, items: [], forgotten: 0 });
  }

  /** `turn_request`: one turn of this device, or its later run after a usage limit (the inbox item names that one). */
  private async handleTurn(id: string, turnId: string): Promise<void> {
    const { device } = this.info;
    const found = await this.deps.log.turn([device, delayedDevice(device)], turnId);
    const items = found?.items ?? [];
    // Read last: the turn may have ended while the files were read, then its frames are already sent.
    const running = (found?.running ?? false) || this.turn?.id === turnId || this.transcribing.has(turnId);
    this.emit({ type: "turn", id, turnId, items, ...(running && !items.some((i) => i.role === "assistant") ? { running: true as const } : {}) });
  }

  // ------------------------------------------------------------ waking the PC (T65.1)

  /**
   * `pc_wake`: one wake through wake-svc (wake.ts), answered with `pc_wake_result` to this
   * socket only, never with `error`. The device is the one from the token; it only names the
   * caller in the Core log. wake-svc's own limits decide; the Core adds none. Read-only mode
   * (CORE_READ_ONLY) refuses it like the gate refuses the `write`-level `pc_wake` tool.
   */
  private async handlePcWake(id: string): Promise<void> {
    let r: WakeResult;
    try {
      r = this.deps.policy.options.readOnly
        ? { result: "read_only" }
        : this.deps.wake
          ? await this.deps.wake.wake(`device ${this.info.device}`)
          : { result: "not_configured" };
    } catch (err) {
      // WakeClient.wake never throws; a fake or a future change might.
      this.deps.logger.warn(`[shadow-core] pc_wake failed: ${(err as Error)?.name ?? "error"}`);
      r = { result: "failed" };
    }
    this.emit({
      type: "pc_wake_result",
      id,
      result: r.result,
      message: wakeMessage(r),
      ...(r.retryAfterS !== undefined ? { retryAfterS: r.retryAfterS } : {}),
      ...(r.waitS !== undefined ? { waitS: r.waitS } : {}),
    });
  }

  /**
   * `pc_game_mode_off` (T91): the "Oyun modunu kapat" button. The same gateway tool as the spoken command
   * (PC state, permission row, action log) without a turn, answered with `pc_game_mode_result` once the
   * outcome is known. The gate here only knows read-only mode: the tool's level is `write`, which never asks.
   */
  private async handleGameModeOff(id: string): Promise<void> {
    const reply = (ok: boolean, message: string) => this.emit({ type: "pc_game_mode_result", id, ok, message });
    const pc = this.deps.pcGameMode;
    if (!pc) return reply(false, GAME_MODE_BUTTON_TEXT.disabled);
    if (!pcToolVisible(PC_GAME_MODE_OFF_TOOL, pc.state())) return reply(false, PC_DIRECT_TEXT.state(pc.state()));
    if (this.deps.policy.options.readOnly) return reply(false, GAME_MODE_BUTTON_TEXT.readOnly);
    const { level } = this.deps.policy.levelFor(qualifiedToolName(PC_SERVICE, PC_GAME_MODE_OFF_TOOL));
    const gate: PermissionCallback = Object.assign(
      async (_name: string, input: Record<string, unknown>): Promise<PermissionDecision> =>
        level === "write" ? { behavior: "allow", updatedInput: input } : { behavior: "deny", message: "not a write tool" },
      { origin: { device: this.info.device, sessionId: this.info.sessionId, awaitOutcome: true as const } },
    );
    try {
      const result = await pc.off(gate, this.side.signal);
      const user = userTextOf(result);
      reply(!result.isError, user?.text ?? PC_DIRECT_TEXT.unknown);
    } catch (err) {
      this.deps.logger.warn(`[shadow-core] pc_game_mode_off failed: ${(err as Error)?.name ?? "error"}`);
      reply(false, PC_DIRECT_TEXT.unknown);
    }
  }

  // ------------------------------------------------------------ confirmed device names (docs/14 Decision 8)

  /**
   * `names_list` (no `deleteIds`) and `names_delete`: answered with a fresh
   * `names` frame to this socket only, or an `error` with the request id.
   * Every authenticated device may list and delete (user decision 5). Ids
   * that are not (or no longer) stored are ignored; a write failure stops
   * the batch with `internal` (ids before it stay deleted).
   */
  private async handleNames(id: string, deleteIds?: readonly string[]): Promise<void> {
    const names = this.deps.names;
    if (!names) {
      this.error("bad_request", "device names are disabled", id);
      return;
    }
    try {
      for (const nameId of deleteIds ?? []) {
        const r = await names.delete(nameId);
        // `unknown`: already gone, which is what the user asked for. Only stored (well-formed) ids reach the log.
        if (r.ok) this.deps.logger.info(`[shadow-core] confirmed name ${nameId} deleted by device ${this.info.device}`);
        else if (r.reason !== "unknown") {
          this.error("internal", r.reason === "unavailable" ? "device names are unavailable" : "device names could not be written", id);
          return;
        }
      }
      this.emit({ type: "names", id, items: (await names.list()).map(nameInfo) });
    } catch (err) {
      this.deps.logger.warn(`[shadow-core] device names request failed: ${(err as Error)?.name ?? "error"}`);
      this.error("internal", "device names are unavailable", id);
    }
  }

  /** "Evet, hep bu" for `requestId`: honoured only for an offer this session made on a card still pending. */
  private acceptRemember(requestId: string): void {
    const offer = this.offers.get(requestId);
    if (offer && this.broker.isPending(requestId)) offer.accepted = true;
  }

  // ------------------------------------------------------------ PC permission list (T17.2)

  /**
   * `pc_permissions_list`, `pc_permission_set`, `pc_permission_delete` (T39)
   * and `pc_permissions_seen`: answered with a fresh `pc_permissions` frame to
   * this socket only, or an `error` with the request id. The device is the one
   * from the token (`info.device`), never `hello.client`; the store checks it
   * against CORE_PC_PERMISSION_DEVICES itself. This is the only caller of
   * `deleteRow`, and with `runPcGrant` (T93) of `setEnabled`.
   */
  private async handlePcPermissions(
    id: string,
    op: "list" | "seen" | { rowId: string; enabled: boolean } | { rowId: string; delete: true },
  ): Promise<void> {
    const store = this.deps.pcPermissions;
    if (!store) {
      this.error("bad_request", "pc permissions are disabled", id);
      return;
    }
    try {
      if (op === "seen") {
        const r = await store.markAllSeen();
        if (!r.ok) {
          this.error(r.code, r.code === "internal" ? "the pc permission list could not be stored" : "the pc permission list could not be read", id);
          return;
        }
      } else if (op !== "list" && "delete" in op) {
        const r = await store.deleteRow(this.info.device, op.rowId);
        if (!r.ok) {
          this.error(r.code, PC_SET_MESSAGES[r.code], id);
          return;
        }
      } else if (op !== "list") {
        const r = await store.setEnabled(this.info.device, op.rowId, op.enabled);
        if (!r.ok) {
          this.error(r.code, PC_SET_MESSAGES[r.code], id);
          return;
        }
      }
      const v = await store.list();
      this.emit({ type: "pc_permissions", id, rows: v.rows, unseen: v.unseen, canManage: store.canManage(this.info.device), available: v.available });
    } catch (err) {
      this.deps.logger.warn(`[shadow-core] pc permissions request failed: ${(err as Error)?.name ?? "error"}`);
      this.error("internal", "the pc permission list is unavailable", id);
    }
  }

  // ------------------------------------------------------------ permission buttons on a refused PC command (T93)

  /** Replaces what "izin verdim" runs again (T87). Its buttons go with it (`closePcOffer`). */
  private setPcRetry(next: PcRetry | undefined): void {
    this.closePcOffer("dropped");
    this.pcRetry = next;
  }

  private canOfferPc(): boolean {
    return this.deps.pcDirect !== undefined && this.deps.pcPermissions?.canManage(this.info.device) === true;
  }

  /** Offers the buttons for the call turn `id` was refused; only to a device that may switch permissions. */
  private offerPcPermission(id: string, call: PcRefusedCall, at: number): void {
    if (!this.canOfferPc()) return;
    const timer = setTimeout(() => this.closePcOffer("expired"), PC_RETRY_WINDOW_MS);
    timer.unref?.();
    const frame = { type: "pc_permission_offer", id, offerId: randomUUID(), label: call.label, action: call.action } as const;
    this.pcOffer = { frame, call, at, timer };
    this.emit(frame);
  }

  private closePcOffer(by: "expired" | "dropped"): void {
    const offer = this.takePcOffer();
    if (offer) this.emit({ type: "pc_permission_offer_closed", offerId: offer.frame.offerId, by });
  }

  private takePcOffer(): PcOffer | undefined {
    const offer = this.pcOffer;
    clearTimeout(offer?.timer);
    this.pcOffer = undefined;
    return offer;
  }

  /**
   * `pc_permission_grant`: a button was pressed. The frame only names the offer; what runs is the call this
   * session kept. The offer is taken in the same tick, so a second press finds none. Runs as a turn (`runPcGrant`);
   * while another one runs it is `busy`, as a typed message.
   */
  private async handlePcGrant(id: string, offerId: string, scope: PcGrantScope): Promise<void> {
    if (this.refuseRepeated(id)) return;
    if (this.turn) {
      this.error("busy", "a turn is already running", id);
      return;
    }
    if (!this.deps.pcPermissions?.canManage(this.info.device)) {
      this.error("not_allowed", PC_SET_MESSAGES.not_allowed, id);
      return;
    }
    this.accept(id);
    // The timer may be late (a machine that slept).
    if (this.pcOffer && Date.now() - this.pcOffer.at > PC_RETRY_WINDOW_MS) this.closePcOffer("expired");
    if (this.pcOffer?.frame.offerId !== offerId) {
      this.emit({ type: "pc_permission_offer_closed", offerId, by: "dropped" });
      this.fixedReply(id, PC_GRANT_TEXT.gone);
      return;
    }
    const { call, at } = this.takePcOffer() as PcOffer;
    this.pcRetry = undefined;
    await this.startTurn(id, PC_GRANT_TEXT.pressed(scope, call.label), "text", { at: Date.now(), run: undefined }, { offerId, scope, call, at });
  }

  /**
   * T93: the turn of a pressed button: the refused call once more as a tier-0 plan (same flow and gate, only for
   * the refused row). `always` switches the row on first; `once` hands the grant to this one call and stores nothing.
   * Never the model: what cannot run is said.
   */
  private async runPcGrant(turn: ActiveTurn, text: string, { offerId, scope, call }: PcGrant): Promise<void> {
    await this.waitHold(turn);
    const closed = (by: "once" | "always" | "dropped") => this.emit({ type: "pc_permission_offer_closed", offerId, by });
    if (turn.abort.signal.aborted) closed("dropped"); // runDirect ends the turn as cancelled
    else if (scope === "once") {
      this.deps.logger.info(`[shadow-core] pc permission ${call.rowId} granted for one call by device ${this.info.device}`);
      closed("once");
    } else {
      const switched = await this.deps.pcPermissions?.setEnabled(this.info.device, call.rowId, true).catch(() => undefined);
      closed(switched?.ok ? "always" : "dropped");
      if (!switched?.ok) return this.answerDirect(turn, text, PC_GRANT_TEXT.notSwitched);
    }
    const plan: DirectPlan = { ...pcCallPlan(PC_GRANT_RULE, call), ...(scope === "once" ? { pcGrantOnce: true as const } : {}) };
    if (await this.runDirect(turn, text, { model: "none", tier: 0, rule: PC_GRANT_RULE, source: "static" }, plan)) return;
    this.answerDirect(turn, text, PC_GRANT_TEXT.notRun);
  }

  /** Ends a model-free turn with `answer`; the model is told of the exchange. */
  private answerDirect(turn: ActiveTurn, text: string, answer: string): void {
    turn.text = "";
    this.live(turn, answer);
    this.sendFinal({ type: "assistant_done", id: turn.id, text: answer }, turn);
    this.logAnswer(turn.id, answer);
    // The model never saw this exchange; tell it.
    this.addDirectNote(`Kullanıcı: ${text}\nShadow: ${answer}`);
  }

  // ------------------------------------------------------------ scheduled jobs (T72.3)

  /**
   * `jobs_list` (no `change`) and `job_set`: answered with a fresh `jobs` frame to this socket
   * only, or an `error` with the request id. The device is the one from the token
   * (`info.device`); the store checks it against CORE_DEV_DEVICES itself.
   */
  private async handleJobs(id: string, change?: { jobId: string; enabled: boolean; time: string; office?: OfficeDays }): Promise<void> {
    const jobs = this.deps.jobs;
    if (!jobs) {
      this.error("bad_request", "scheduled jobs are disabled", id);
      return;
    }
    try {
      if (change) {
        const r = await jobs.set(this.info.device, change.jobId, change.enabled, change.time, change.office);
        if (!r.ok) {
          this.error(r.code, JOB_SET_MESSAGES[r.code], id);
          return;
        }
        if (r.changed) this.deps.logger.info(`[shadow-core] job ${change.jobId}: ${change.enabled ? "on" : "off"}, ${jobTimesText(jobs.list().find((j) => j.jobId === change.jobId) ?? change)}, by device ${this.info.device}`);
      }
      if (!jobs.available) {
        this.error("internal", "the scheduled jobs could not be read", id);
        return;
      }
      this.emit({ type: "jobs", id, canManage: jobs.canManage(this.info.device), items: jobs.list() });
    } catch (err) {
      this.deps.logger.warn(`[shadow-core] jobs request failed: ${(err as Error)?.name ?? "error"}`);
      this.error("internal", "the scheduled jobs are unavailable", id);
    }
  }

  // ------------------------------------------------------------ health data (T101)

  /** `health_list` (no `change`), `health_set` and `health_delete`: as handleJobs(); the store checks the device itself. */
  private async handleHealth(id: string, change?: { typeId: string; to: "on" | "off" | "deleted" }): Promise<void> {
    const { health } = this.deps;
    if (!health) {
      this.error("bad_request", "health data is disabled", id);
      return;
    }
    const { device } = this.info;
    try {
      if (change) {
        const r = change.to === "deleted" ? await health.remove(device, change.typeId) : await health.set(device, change.typeId, change.to === "on");
        if (!r.ok) {
          this.error(r.code, HEALTH_MESSAGES[r.code], id);
          return;
        }
        if (r.changed) this.deps.logger.info(`[shadow-core] health ${change.typeId}: ${change.to}, by device ${device}`);
      }
      if (!health.available) {
        this.error("internal", HEALTH_MESSAGES.internal, id);
        return;
      }
      const { sync } = health;
      this.emit({ type: "health", id, canManage: health.canManage(device), items: health.list(), ...(sync ? { sync } : {}) });
    } catch (err) {
      this.deps.logger.warn(`[shadow-core] health request failed: ${(err as Error)?.name ?? "error"}`);
      this.error("internal", HEALTH_MESSAGES.internal, id);
    }
  }

  // ------------------------------------------------------------ "Hey Shadow" (T42)

  /** The `wakeword_*` requests (docs/20): a fresh `wakeword` frame, the recording, the model, or an `error` with the request id. */
  private async handleWakeword(frame: Extract<ClientFrame, { type: `wakeword_${string}` }>): Promise<void> {
    const { id } = frame;
    const store = this.deps.wakeword;
    if (!store) {
      this.error("bad_request", "the wake word is disabled", id);
      return;
    }
    try {
      switch (frame.type) {
        case "wakeword_get": {
          const file = await store.get(frame.recordingId);
          if (file) this.emit({ type: "wakeword_recording", id, recordingId: frame.recordingId, mime: "audio/wav", data: file.toString("base64") });
          else this.error("unknown_item", "no such recording", id);
          return;
        }
        case "wakeword_model_get": {
          const { model } = store;
          if (model) {
            this.emit({ type: "wakeword_model", id, model: model.info, onnx: model.onnx.toString("base64"), negatives: model.negatives.toString("base64") });
          } else this.error("unknown_item", "no model is installed", id);
          return;
        }
        case "wakeword_add":
          await store.add(frame.kind, Buffer.from(frame.data, "base64"));
          break;
        case "wakeword_delete":
          await store.delete(frame.recordingId);
          break;
        case "wakeword_clear":
          await store.clear();
          this.deps.logger.info(`[shadow-core] wake word: recordings and personal head deleted by device ${this.info.device}`);
          break;
        case "wakeword_set_head":
          await store.setHead(frame.head);
          this.deps.logger.info(`[shadow-core] wake word: personal head ${frame.head ? "stored" : "removed"} by device ${this.info.device}`);
          break;
        case "wakeword_set_while_speaking":
          await store.setWhileSpeaking(frame.on);
          this.deps.logger.info(`[shadow-core] wake word: listening while speaking switched ${frame.on ? "on" : "off"} by device ${this.info.device}`);
          break;
      }
      this.emit({ type: "wakeword", id, recordings: await store.list(), head: store.head });
    } catch (err) {
      if (err instanceof WakewordError) {
        this.error(err.code, err.message, id);
        return;
      }
      this.deps.logger.warn(`[shadow-core] wake word request failed: ${(err as NodeJS.ErrnoException)?.code ?? "error"}`);
      this.error("internal", "the wake word recordings are unavailable", id);
    }
  }

  // ------------------------------------------------------------ notifications (T7.w.5)

  /**
   * `notifications_list` (no `action`) and `notification_action`: answered
   * with a fresh `notifications` frame to this socket only, or an `error`
   * with the request id. The change itself reaches every socket as a
   * `notification` / `notification_removed` broadcast (this one included).
   */
  private async handleNotifications(id: string, action?: { notificationId: string; action: NotificationAction }): Promise<void> {
    const center = this.deps.notifications;
    if (!center) {
      this.error("bad_request", "notifications are disabled", id);
      return;
    }
    try {
      if (action) {
        const r = await center.act(this.info.device, action.notificationId, action.action);
        if (!r.ok) {
          this.error(r.code, r.message, id);
          return;
        }
      }
      const v = await center.list();
      this.emit({ type: "notifications", id, items: v.items, unread: v.unread });
    } catch (err) {
      // The store logs why the file could not be read (once, when it became unreadable).
      if (err instanceof NotificationsUnavailableError) {
        this.error("notifications_unavailable", "notifications could not be read", id);
        return;
      }
      this.deps.logger.warn(`[shadow-core] notifications request failed: ${(err as Error)?.name ?? "error"}`);
      this.error("internal", "notifications are unavailable", id);
    }
  }

  // ------------------------------------------------------------ Development tab (T7.w.4)

  /**
   * `dev_list` (no `action`) and `dev_action`: answered with a fresh `dev`
   * frame to this socket only, or an `error` with the request id. The device
   * is the one from the token (`info.device`), never `hello.client`.
   */
  private async handleDev(id: string, action?: { itemId: string; action: DevAction }): Promise<void> {
    const dev = this.deps.dev;
    if (!dev) {
      this.error("bad_request", "development tab is disabled", id);
      return;
    }
    try {
      if (action) {
        const r = await dev.act(this.info.device, action.itemId, action.action);
        if (!r.ok) {
          this.error(r.code, r.message, id);
          return;
        }
      }
      const v = await dev.view();
      this.emit({ type: "dev", id, items: v.items, open: v.open, canManage: dev.canManage(this.info.device) });
    } catch (err) {
      this.deps.logger.warn(`[shadow-core] development request failed: ${(err as Error)?.name ?? "error"}`);
      this.error("internal", "development items are unavailable", id);
    }
  }

  // ------------------------------------------------------------ memory (docs/06)

  /**
   * `memory_list` (no `deleteId`) and `memory_delete`: answered with a fresh
   * `memory` frame to this socket only. A deletion tombstones the entry, like
   * `memory_forget`; an unknown or malformed id is `bad_request`.
   */
  private async handleMemory(id: string, deleteId?: string): Promise<void> {
    const memory = this.deps.memory;
    if (!memory) {
      this.error("bad_request", "memory is disabled", id);
      return;
    }
    try {
      if (deleteId !== undefined) {
        if (!isEntryId(deleteId)) {
          this.error("bad_request", "unknown memory entry", id);
          return;
        }
        const devWrites = this.deps.devWrites;
        if (devWrites) {
          // Role dev: the Pi deletes it; the mirror brings the change back. Nothing is written here.
          const out = await devWrites.forward("memory_forget", { ids: [deleteId] });
          if (out.status !== "forwarded") {
            // T21.4: the Pi has no such entry (as in role prod), or it did not take / never got the delete.
            if (out.reason === "unknown_item") this.error("bad_request", "unknown memory entry", id);
            else if (piRefused(out.reason)) this.error("internal", "the Pi did not take the delete", id);
            else this.error("internal", "the development Core cannot delete memory and the Pi is not reachable", id);
            return;
          }
          this.emit(memoryFrame(id, await memory.snapshot()));
          return;
        }
        const r = await memory.forget({ ids: [deleteId] });
        // `pending`: recorded and hidden already; completed before the next store operation.
        if (!r.ok && !r.pending) {
          this.error("internal", "memory could not be written", id);
          return;
        }
        if (r.ok && r.removed.length === 0) {
          this.error("bad_request", "unknown memory entry", id);
          return;
        }
        this.deps.logger.info(`[shadow-core] memory entry ${deleteId} deleted by device ${this.info.device}`);
      }
      this.emit(memoryFrame(id, await memory.snapshot()));
    } catch (err) {
      this.deps.logger.warn(`[shadow-core] memory request failed: ${(err as Error)?.name ?? "error"}`);
      this.error("internal", "memory is unavailable", id);
    }
  }

  /** The device's (or, without a registry, this socket's) "already sent" set. */
  private sentEntries(): SentEntries {
    return this.deps.registry?.sentEntries?.(this.info.device) ?? this.sentHere;
  }

  /**
   * Memory entries for one model turn, not yet marked as sent: topic entries
   * relevant to `text` (memory/match.ts), and with `withBrief` (legacy runner,
   * whose system prompt has no brief) the brief entries first. Only entries not
   * sent yet in this conversation; `commit()` marks them once the attempt is
   * accepted. Never throws: memory problems leave the turn without a block.
   */
  private async memoryForTurn(text: string, withBrief: boolean): Promise<{ block: string; commit: () => void }> {
    const none = { block: "", commit: () => {} };
    const memory = this.deps.memory;
    if (!memory) return none;
    try {
      const sent = this.sentEntries();
      const fresh = (await memory.entries()).filter((e) => sent.isFresh(e));
      const brief: MemoryEntry[] = [];
      let briefChars = 0;
      // Whole entries in file order within the brief's hard limit, as in the system prompt.
      for (const e of withBrief ? fresh.filter((x) => x.location === "brief") : []) {
        if (briefChars + e.text.length > MEMORY_BUDGETS.briefMaxChars) break;
        brief.push(e);
        briefChars += e.text.length;
      }
      // Lessons (T5) are in the system prompt like the brief; the legacy runner gets them here.
      let lessonChars = 0;
      for (const e of withBrief ? fresh.filter((x) => x.location === LESSON_TOPIC) : []) {
        if (lessonChars + e.text.length > MEMORY_BUDGETS.lessonsPromptMaxChars) break;
        brief.push(e);
        lessonChars += e.text.length;
      }
      const notes = selectRelevant(
        text,
        fresh.filter((e) => e.location !== "brief" && e.location !== LESSON_TOPIC),
      );
      const picked: MemoryEntry[] = [...brief, ...notes];
      if (picked.length === 0) return none;
      return { block: renderMemoryBlock(picked), commit: () => sent.markSent(picked) };
    } catch (err) {
      this.deps.logger.warn(`[shadow-core] memory unavailable for this turn: ${(err as Error)?.name ?? "error"}`);
      return none;
    }
  }

  private async handleAudio(id: string, mime: string, data: string, wake: boolean): Promise<void> {
    if (this.refuseRepeated(id)) return;
    try {
      await this.runAudio(id, mime, data, wake);
    } finally {
      this.releaseRuns(id);
      this.endAnnounced(id);
      this.settleDetached();
    }
  }

  private async runAudio(id: string, mime: string, data: string, wake: boolean): Promise<void> {
    const heardAt = Date.now();
    // T75: during a turn (an answer to its card) that turn is the reaction to the rule used before it.
    const heardRun = this.turn ? undefined : this.learnedRun;
    // T42: a card is answered by its buttons or by a press of the talk button, never by what a false alarm picked up.
    if (wake && this.broker.size > 0) {
      this.accept(id);
      this.emit({ type: "wake_empty", id });
      return;
    }
    // Mid-turn audio is only meaningful as a confirm answer, or as a barge-in into a resumed turn.
    const midTurn = this.turn !== null && this.broker.size === 0;
    if (!wake && midTurn && !this.turn?.resumed) {
      this.error("busy", "a turn is already running", id);
      return;
    }
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(data)) {
      this.error("bad_request", "audio.data is not valid base64", id);
      return;
    }
    const audio = Buffer.from(data, "base64");
    if (audio.length === 0 || audio.length > MAX_AUDIO_BYTES) {
      this.error("bad_request", "audio is empty or larger than 25 MB", id);
      return;
    }
    // T42: whether a wake turn replaces the running one is decided by its words.
    if (wake || !midTurn) this.accept(id);
    else if (!(await this.bargeIn(id))) return;
    const epoch = this.epoch;
    // A voice answer belongs to the confirmation that was open when the user
    // spoke, never to one opened while whisper was still working.
    const target = this.broker.oldest()?.requestId;
    // Likewise a correction phrase flags the turn that was the last completed one when the audio came (T28.3).
    const pinned = this.lastCompleted;
    const reacts = () => {
      this.endQuiet(heardAt);
      // T75: and it is the reaction to the learned rule used last by then, not to one typed while it is transcribed.
      if (heardRun && !this.awaitedRuns.has(heardRun)) this.awaitedRuns.set(heardRun, { by: id });
    };
    if (!wake) reacts();
    const abort = new AbortController();
    this.transcribing.get(id)?.abort();
    this.transcribing.set(id, abort);
    let text: string;
    try {
      ({ text } = await this.deps.stt.transcribe(audio, mime, AbortSignal.any([this.side.signal, abort.signal])));
    } catch (err) {
      // T28.3: the user's last utterance did not complete, so a following "yanlış anladın" must not flag the turn
      // before it. Only that turn's snapshot: a turn that completed meanwhile (typed) stays flaggable.
      this.forgetCompleted(pinned);
      if (abort.signal.aborted || this.closed) return; // cancelled by the client
      const code = err instanceof SpeechServiceError ? err.code : "stt_unavailable";
      this.utteranceFailed(id, code, err instanceof Error ? err.message : "transcription failed", target !== undefined);
      return;
    } finally {
      if (this.transcribing.get(id) === abort) this.transcribing.delete(id);
    }
    if (abort.signal.aborted || this.closed) {
      this.forgetCompleted(pinned); // T28.3: as above (cancelled while transcribed)
      return;
    }
    if (wake) {
      const said = withoutPhrase(text);
      const rest = isPhantomText(said) ? "" : said;
      // Nothing was said, or a card opened meanwhile: nothing to say about it. A running turn goes on, and the one
      // before is still the last one.
      if (rest === "" || this.broker.size > 0) {
        this.emit({ type: "wake_empty", id });
        return;
      }
      text = rest;
      reacts();
    } else if (isPhantomText(text)) text = "";
    this.emit({ type: "transcript", id, text });
    // T42: only now is the running turn's place taken. After the transcript: from there on the client ignores what the
    // old turn still says while it ends.
    if (wake && this.turn && !(await this.replaceTurn(id, this.turn))) return;
    if (text === "") {
      this.forgetCompleted(pinned); // T28.3: as above (nothing recognized)
      this.utteranceFailed(id, "bad_request", "no speech recognized", target !== undefined, text);
      return;
    }

    if (target !== undefined) {
      const answer = parseVoiceConfirm(text);
      if (answer !== null) {
        void this.slog.append({ kind: "user", id, text, source: "voice" });
        // A spoken yes/no is a user utterance too: it moves the write gate's window (fail-safe: fewer old names count).
        this.pushUtterance({ text });
        // T79.3: a "yes" spoken to a socket that was lost meanwhile approves nothing; the card is asked again.
        const lost = answer.approved && this.epoch !== epoch;
        // If the target was meanwhile resolved (button/timeout), the answer is dropped.
        if (!lost && this.broker.isPending(target)) {
          // "evet hep bu" / "evet hatırla": like the card's "Evet, hep bu" (only where it was offered).
          if (answer.approved && answer.remember) this.acceptRemember(target);
          this.broker.resolve(target, answer.approved, "voice");
        }
        return;
      }
    }
    if (this.turn) {
      this.utteranceFailed(id, "busy", "a turn is already running", target !== undefined, text);
      return;
    }
    if (this.cancelsLimitWait(id, text, "voice")) return;
    if (this.isMisunderstood(text)) {
      await this.handleMisunderstood(id, text, "voice", pinned, heardRun);
      return;
    }
    await this.startTurn(id, text, "voice", { at: heardAt, run: heardRun, wake });
  }

  /** An utterance that ends without a turn. One spoken to a card (`toCard`) is no request of its own: nothing to hand over. */
  private utteranceFailed(id: string, code: ErrorCode, message: string, toCard: boolean, transcript?: string): void {
    if (toCard) this.error(code, message, id);
    else this.sendFinal({ type: "error", id, code, message }, undefined, { transcript });
  }

  /**
   * T73.2: "bekleyen isteği iptal et" while a request of this device waits for the usage limit: drops it,
   * with a fixed reply and no model call. Without one it is an ordinary turn (false).
   */
  private cancelsLimitWait(id: string, text: string, source: "text" | "voice"): boolean {
    const queue = this.deps.limitRetry;
    if (!queue || this.closing || !parseLimitWaitCancel(text) || !queue.waiting(this.info.device)) return false;
    queue.cancel(this.info.device);
    void this.slog.append({ kind: "user", id, text, source });
    this.pushUtterance({ text });
    this.fixedReply(id, LIMIT_WAIT_CANCELLED);
    return true;
  }

  /**
   * T73.2: whether a turn that ended at the usage limit now waits for the reset. Never one that reached a
   * tool, whatever the tool did: it is not run a second time by itself.
   */
  private waitsForLimit(turn: ActiveTurn, retryAt: number, tools: readonly string[] | undefined): boolean {
    if (turn.toolCalls > 0 || turn.wrote || (tools?.length ?? 0) > 0) return false;
    return this.deps.limitRetry?.wait({ device: this.info.device, text: turn.utterance.text, retryAt }) === true;
  }

  /** T28.3: the utterance after turn `pinned` was lost, so nothing may flag that turn any more (nor judge its rule, T75). */
  private forgetCompleted(pinned: CompletedTurn | undefined): void {
    if (pinned === undefined || this.lastCompleted !== pinned) return;
    this.lastCompleted = undefined;
    this.judgeRun(this.learnedRun, (run) => judgeSilence(run, Date.now()));
  }

  /** T75: from `at` on, silence after the open learned-rule run is no sign that it was right. */
  private endQuiet(at: number): void {
    const run = this.learnedRun;
    if (run) run.quietUntil = Math.min(at, run.quietUntil ?? at);
  }

  /**
   * T75: counts the result of `run` once (off the turn path) if it is open or awaited; the result of an awaited run
   * is kept until `releaseRuns`, except the explicit `failed`.
   */
  private judgeRun(run: RuleRun | undefined, judge: (run: RuleRun) => RuleResult): void {
    if (!run) return;
    const awaited = this.awaitedRuns.get(run);
    if (run === this.learnedRun) this.learnedRun = undefined;
    else if (!awaited) return; // judged before
    const result = judge(run);
    if (awaited && result !== "failed") {
      awaited.later = result;
      return;
    }
    this.awaitedRuns.delete(run);
    this.recordRun(run, result);
  }

  /** T75: the utterance `by` (absent: every one) is dealt with; the results kept for it are counted. */
  private releaseRuns(by?: string): void {
    for (const [run, awaited] of this.awaitedRuns) {
      if (by !== undefined && awaited.by !== by) continue;
      this.awaitedRuns.delete(run);
      if (awaited.later !== undefined) this.recordRun(run, awaited.later);
    }
  }

  /** The store a learned rule lives in: the PC rules (T37) have their own. */
  private ruleStore(id: string): SessionLearning["store"] | undefined {
    const learning = this.deps.learning;
    return isPcRuleId(id) ? learning?.pc?.store : learning?.store;
  }

  private recordRun(run: RuleRun, result: RuleResult): void {
    const store = this.ruleStore(run.ruleId);
    if (store) this.track(store.recordResult(run.ruleId, result, run.endedAt));
  }

  /** T28.3: `text` is a correction phrase this Core intercepts (`deps.misunderstood` set); else it is an ordinary turn. */
  private isMisunderstood(text: string): boolean {
    return this.deps.misunderstood !== undefined && parseMisunderstood(text);
  }

  /**
   * T28.3: the correction phrase ("yanlış anladın", `isMisunderstood`) marks the
   * turn `pinned` at frame arrival as misunderstood, if it is still the socket's last
   * completed turn. No model call and not a turn: the utterance and the fixed reply
   * are logged as `user` / `assistant` (no route, usage or timing), the write gate's
   * window moves, nothing goes to the model, the snapshot stays.
   * `heardRun`: for voice, the learned-rule run open at frame arrival (T75).
   */
  private async handleMisunderstood(
    id: string,
    text: string,
    source: "text" | "voice",
    pinned: CompletedTurn | undefined,
    heardRun?: RuleRun,
  ): Promise<void> {
    const store = this.deps.misunderstood;
    if (!store || this.closing) return;
    void this.slog.append({ kind: "user", id, text, source });
    this.pushUtterance({ text });
    let reply: string = MISUNDERSTOOD_REPLIES.none;
    const flags = pinned !== undefined && pinned === this.lastCompleted;
    // Also where no note is kept; and for a run whose turn is no longer the last one, but was when the user spoke.
    this.judgeRun(flags ? this.learnedRun : heardRun, () => "failed");
    if (!store.keepsMisunderstood) {
      reply = MISUNDERSTOOD_REPLIES.devCore;
    } else if (flags) {
      let result: Awaited<ReturnType<typeof store.recordMisunderstood>> = "invalid";
      try {
        result = await store.recordMisunderstood({
          sessionId: this.info.sessionId,
          turnId: pinned.turnId,
          input: pinned.input,
          tier: pinned.tier,
          routeSource: pinned.routeSource,
          ...(pinned.routeRule !== undefined ? { routeRule: pinned.routeRule } : {}),
          command: { text: pinned.text, at: pinned.startedAt },
        });
      } catch {
        // a broken recorder answers like "nothing to flag"
      }
      if (result === "created") reply = MISUNDERSTOOD_REPLIES.flagged;
      else if (result === "exists") reply = MISUNDERSTOOD_REPLIES.again;
    }
    this.fixedReply(id, reply);
  }

  /**
   * A fixed short reply under `id`, sent like a tier-0 answer (state, text, streamed speech when on).
   * Without the `state` frames while a turn runs (one may have started while the note was stored):
   * its client would take our `idle` as the end of that turn.
   */
  private fixedReply(id: string, text: string): void {
    this.announced.delete(id); // sends its own states, like a turn
    const speech = this.openSpeechFor(id, [this.side.signal]);
    const stateFrames = this.turn === null;
    if (stateFrames) this.emit({ type: "state", state: "thinking" });
    this.emit({ type: "assistant_delta", id, text });
    speech?.push(text);
    this.sendFinal({ type: "assistant_done", id, text });
    this.logAnswer(id, text);
    if (speech) void speech.end();
    if (stateFrames && this.turn === null) this.emitIdle();
  }

  /**
   * `heard`: arrival of the utterance and the learned-rule run open then; for voice those of the audio, before it was
   * transcribed (T75). `wake`: "Hey Shadow" started it (T42). `onDevice`: the phone recognized the text (T98.1).
   */
  private startTurn(
    id: string,
    text: string,
    source: "text" | "voice",
    heard: { at: number; run: RuleRun | undefined; wake?: boolean; onDevice?: boolean } = { at: Date.now(), run: this.learnedRun },
    grant?: PcGrant,
  ): Promise<void> {
    // Second guard for paths that awaited (e.g. transcription) after handle()'s check.
    if (this.closing) return Promise.resolve();
    // The device with the latest turn speaks the next urgent notification.
    this.deps.notifications?.turnStarted(this.info.device, this.info.sessionId);
    this.announced.delete(id); // the turn sends its own states
    const done = this.runTurn(id, text, source, heard, grant);
    this.turnDone = done;
    return done;
  }

  private async handleVoices(id: string): Promise<void> {
    try {
      const catalog = await this.deps.tts.voices();
      this.emit({ type: "voices", id, default: catalog.default, voices: catalog.voices.map(describeVoice) });
    } catch (err) {
      this.error("tts_unavailable", err instanceof Error ? err.message : "voice list unavailable", id);
    }
  }

  private async handleSpeak(id: string, text: string, voice: string | undefined, tuning: SpeechTuning): Promise<void> {
    try {
      // Spoken form only ("Shadow" → "Şadov", "14:46" → "on dört kırk altı"); the client keeps displaying its own text.
      // Clip after the lexicon (it can lengthen the text; the Core also accepts
      // longer speak texts than tts-svc), or tts-svc answers 413 and nothing is spoken.
      const timed = speakClockTimes(text);
      const spoken = clipForTts(this.deps.pronunciations?.apply(timed) ?? timed);
      const { mime, data } = await this.deps.tts.synthesize(spoken, this.side.signal, voice, tuning);
      this.emit({ type: "speech", id, mime, data: data.toString("base64") });
    } catch (err) {
      const code = err instanceof SpeechServiceError ? err.code : "tts_unavailable";
      this.error(code, err instanceof Error ? err.message : "synthesis failed", id);
    }
  }

  /** `grant` (T93): a pressed button, not words: `text` describes it, nothing the user said is logged or counted. */
  private async runTurn(
    id: string,
    text: string,
    source: "text" | "voice",
    heard: { at: number; run: RuleRun | undefined; wake?: boolean; onDevice?: boolean },
    grant?: PcGrant,
  ): Promise<void> {
    const utterance: UserUtterance = { text };
    const retry: PcRetry | undefined = grant ? { call: grant.call, at: grant.at } : this.takePcRetry(text, heard.at);
    if (!grant) this.pushUtterance(utterance);
    let markOver!: () => void;
    const turn: ActiveTurn = {
      id,
      over: new Promise<void>((resolve) => (markOver = resolve)),
      abort: new AbortController(),
      stop: new AbortController(),
      text: "",
      startedAt: Date.now(),
      wake: heard.wake === true,
      toolCalls: 0,
      toolNames: new Set(),
      services: new Set(),
      allowedUseIds: new Set(),
      repeats: new RepeatGuard(),
      // The raw text, before the router's prepareText drops the punctuation ("?").
      question: isQuestionTurn(text),
      utterance,
      source,
      homeTargets: [],
    };
    this.turn = turn;
    // T28.3: only the turn that ends next (normally) can be flagged from here on.
    this.lastCompleted = undefined;
    // Any tier, for the whole turn (tier-0 confirmations included): no compaction starts meanwhile.
    const endActivity = this.deps.registry?.beginActivity?.(this.info.device);
    this.deps.maintenance?.turnStarted(this.info.device);
    turn.speech = this.openSpeech(turn);
    this.emit({ type: "state", state: "thinking" });
    if (!grant) void this.slog.append({ kind: "user", id, text, source });

    try {
      if (grant) {
        await this.runPcGrant(turn, text, grant);
        return;
      }
      const decision = await this.deps.router.route({ text, source, device: this.info.device });
      const routeMs = Date.now() - turn.startedAt;
      if (retry) {
        await this.waitHold(turn);
        if (await this.runPcRetry(turn, text, decision, retry)) return;
        await this.runModel(turn, text, decision, routeMs);
        return;
      }
      if (decision.tier === 0 && decision.direct) {
        // A compaction already running: wait for it, so this exchange's note goes
        // to the conversation that follows it (model turns wait in acquire).
        await this.waitHold(turn);
        if (await this.runDirect(turn, text, decision, decision.direct)) return;
        // Fallback: the cheap model takes over (nothing was changed in the home).
        // Silent for a learned rule too; such a recovery turn is never learned from.
        await this.runModel(
          turn,
          text,
          { model: decision.model, tier: 1, escalateTo: decision.escalateTo, rule: decision.rule, source: decision.source },
          routeMs,
        );
        return;
      }
      if (decision.source === "default" && decision.text && this.deps.learning) {
        turn.observed = {
          calls: [],
          byUseId: new Map(),
          overflow: false,
          wake: turn.wake,
          ...(this.deps.learning.pc ? { pc: { uses: new Set<string>(), ran: [], question: turn.question } } : {}),
        };
      }
      await this.runModel(turn, text, decision, routeMs);
    } catch (err) {
      turn.completed = undefined;
      this.deps.logger.warn(`[shadow-core] turn ${id} crashed: ${(err as Error).message}`);
      this.logTurnError(turn, "model_error", (err as Error).message);
      this.sendFinal({ type: "error", id, code: "model_error", message: "the model could not complete this turn" }, turn);
    } finally {
      this.broker.cancelAll(id);
      if (this.turn === turn) this.turn = null;
      const completed = turn.completed !== undefined && !turn.abort.signal.aborted && !turn.cancelled;
      this.noteUnknownName(turn, completed);
      // T87: what "izin verdim" right after this turn runs again (`afterRetry` for a retry that was not refused).
      const refused = refusalToRetry(turn.pcRefused ?? []);
      if (turn.left) this.setPcRetry(undefined);
      else if (refused) {
        const at = Date.now();
        this.setPcRetry({ call: refused, at });
        // T93: only on an answer that is there; a cancelled or failed one has no place for the buttons.
        if (completed) this.offerPcPermission(id, refused, at);
      } else if (retry && !turn.pcRefused) this.setPcRetry(afterRetry(retry, turn.toolNames, Date.now()));
      // T75: this turn is the reaction to the learned rule used before the user spoke. One used since then
      // (typed during the transcription) got no reaction that can be told: it is not counted.
      this.judgeRun(heard.run, (run) =>
        judgeNextTurn(run, {
          text,
          heardAt: heard.at,
          completed,
          direct: turn.directDone === true,
          wake: turn.wake,
          targets: turn.pcTargets ? [...turn.homeTargets, ...turn.pcTargets] : turn.homeTargets,
        }),
      );
      this.learnedRun = undefined;
      if (turn.completed && completed && !grant) {
        this.lastCompleted = {
          turnId: id,
          text,
          input: heard.onDevice ? "voice" : source,
          startedAt: turn.startedAt,
          tier: turn.completed.tier,
          routeSource: turn.completed.routeSource,
          ...(turn.completed.routeRule !== undefined ? { routeRule: turn.completed.routeRule } : {}),
        };
        if (turn.learnedDone !== undefined) {
          this.learnedRun = {
            ruleId: turn.learnedDone,
            text,
            endedAt: Date.now(),
            target: isPcRuleId(turn.learnedDone) ? turn.pcTargets?.at(-1) : turn.homeTargets.at(-1),
            ...(this.detachedAt !== undefined ? { quietUntil: this.detachedAt } : {}),
          };
        }
      }
      this.finishSpeech(turn);
      markOver();
      this.emitIdle();
      endActivity?.();
      this.deps.maintenance?.turnEnded(this.info.device);
      this.settleDetached();
    }
  }

  /** Adds one user utterance to the write gate's window (the last PROVENANCE_WINDOW are kept). */
  private pushUtterance(u: UserUtterance): void {
    this.setPcRetry(undefined); // T87, T93: whatever else the user says ends it and its buttons
    this.utterances.push(u);
    if (this.utterances.length > PROVENANCE_WINDOW) this.utterances.splice(0, this.utterances.length - PROVENANCE_WINDOW);
  }

  /** T87: what `text` runs again: the last turn's refused PC call, if it says the permission was given, soon enough. */
  private takePcRetry(text: string, heardAt: number): PcRetry | undefined {
    const retry = this.pcRetry;
    // Spoken before the refusal (transcribed while that turn ran): not about it.
    if (retry?.call && heardAt < retry.at) return undefined;
    if (!retry || heardAt - retry.at > PC_RETRY_WINDOW_MS || !this.deps.pcDirect || !parsePermissionGranted(text)) return undefined;
    return retry;
  }

  /** T87: runs the refused PC call once more as a tier-0 plan (same flow, row check and gate). False: the model takes the turn. */
  private runPcRetry(turn: ActiveTurn, text: string, routed: RouteDecision, retry: PcRetry): Promise<boolean> {
    return this.runDirect(turn, text, { model: routed.model, tier: 0, rule: PC_RETRY_RULE, source: "static" }, pcCallPlan(PC_RETRY_RULE, retry.call));
  }

  /** Waits while maintenance holds the device (docs/06 §Trigger); a cancel stops the wait. */
  private async waitHold(turn: ActiveTurn): Promise<void> {
    const signal = turn.abort.signal;
    const held = this.deps.registry?.isHeld?.(this.info.device) ? this.deps.registry.waitHold?.(this.info.device) : undefined;
    if (!held || signal.aborted) return;
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<void>((resolve) => {
      onAbort = resolve;
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      await Promise.race([held, aborted]);
    } finally {
      if (onAbort) signal.removeEventListener("abort", onAbort);
    }
  }

  /**
   * `ToolCallOrigin.replied` (T91): the turn is over and every part of its spoken answer has been sent, so
   * the speech services are no longer needed for it (the client plays what it has). At once after a turn
   * without speech; at most REPLY_SPEECH_LIMIT_MS after any other. When the user interrupted that speech or
   * spoke meanwhile, what they said is handled first (`nextInputHandled`): it may take the request back.
   * "Durdur" for this turn before all that is `stopped` (T91.5): the client says it was that button, so an
   * ordinary cancel, the end of the playback or a lost connection never counts as one.
   */
  private async replied(turn: ActiveTurn): Promise<"delivered" | "cancelled" | "stopped"> {
    const { signal } = turn.stop;
    const stopped = new Promise<"stopped">((resolve) => signal.addEventListener("abort", () => resolve("stopped"), { once: true }));
    this.awaited.set(turn.id, turn);
    try {
      const outcome = await Promise.race([this.replyOut(turn), stopped]);
      if (!signal.aborted) return outcome;
      await turn.over; // its last frames go before what is said about it
      return "stopped";
    } finally {
      this.awaited.delete(turn.id);
    }
  }

  private async replyOut(turn: ActiveTurn): Promise<"delivered" | "cancelled"> {
    await turn.over;
    if (turn.cancelled || turn.abort.signal.aborted) return "cancelled";
    const before = this.nextInput;
    if (turn.speech) await atMost(turn.speech.done, REPLY_SPEECH_LIMIT_MS);
    // A client from before `speech_prefs` asks for the whole answer with `speak` (its id is the turn's) after `assistant_done`.
    else if (turn.source === "voice" && !this.prefsSeen) await this.clientSpoke(turn.id);
    if (this.nextInput !== before) await atMost(this.nextInputHandled(), REPLY_SPEECH_LIMIT_MS);
    return "delivered";
  }

  /**
   * T91: the message after the last `cancel` (or the one that came without a cancel) is dealt with and its
   * own answer spoken; at once if none comes within REPLY_NEXT_INPUT_GRACE_MS (a mere "Durdur"). Starts over
   * when that one is interrupted too. A cancel says nothing about why: clients send the same one for
   * "Durdur" and before every new message. The caller bounds the whole wait.
   */
  private async nextInputHandled(): Promise<void> {
    for (;;) {
      const next = this.nextInput;
      if (!next) return;
      if (!next.input) await atMost(next.arrived, REPLY_NEXT_INPUT_GRACE_MS);
      if (next.input) {
        await next.input.done.catch(() => {}); // reported by handle()'s caller
        await this.speaking.get(next.input.id)?.done;
      }
      if (this.nextInput === next) return;
    }
  }

  /**
   * `ToolCallOrigin.tell` (T91.5): a message of its own after an answer. Shown and logged like an answer (so
   * the history and a reloaded page have it), never spoken: it follows a "Durdur".
   */
  private tell(text: string): void {
    if (this.closing) return;
    const id = `tell-${randomUUID()}`;
    this.emit({ type: "assistant_done", id, text });
    // A client that opted in waits for the speech of every answer: there is none.
    if (this.speechPrefs) this.emit({ type: "speech_chunk", id, seq: 0, final: true });
    this.logAnswer(id, text);
    this.addDirectNote(`Kullanıcı Durdur'a bastı.\nShadow: ${text}`);
  }

  private async clientSpoke(id: string): Promise<void> {
    if (!this.speakRequests.has(id)) {
      await atMost(new Promise<void>((resolve) => this.awaitedSpeak.set(id, resolve)), REPLY_SPEAK_GRACE_MS);
      this.awaitedSpeak.delete(id);
    }
    const speaking = this.speakRequests.get(id);
    if (speaking) await atMost(speaking, REPLY_SPEECH_LIMIT_MS);
  }

  // ------------------------------------------------------------ speech (A2)

  /** A speech stream for this turn when the client sent `speech_prefs` (enabled). */
  private openSpeech(turn: ActiveTurn): SpeechStream | undefined {
    return this.openSpeechFor(turn.id, [turn.abort.signal, this.side.signal]);
  }

  /** A speech stream under `id` (a turn, or a fixed reply), registered so a late `cancel` stops it. */
  private openSpeechFor(id: string, signals: AbortSignal[]): SpeechStream | undefined {
    const prefs = this.speechPrefs;
    if (!prefs) return undefined;
    const stream = new SpeechStream({
      turnId: id,
      mode: prefs.mode,
      voice: prefs.voice,
      tuning: prefs.tuning,
      tts: this.deps.tts,
      lexicon: this.deps.pronunciations ?? EMPTY_LEXICON,
      send: (frame) => this.emit(frame),
      onError: (err) => this.error(err.code, err.message, id),
      signals,
    });
    this.speaking.set(id, stream);
    void stream.done.then(() => {
      if (this.speaking.get(id) === stream) this.speaking.delete(id);
    });
    return stream;
  }

  /**
   * Speaks a short confirm summary on the turn's speech stream (docs/14
   * Decision 11): only when the client has speech on (the turn has a stream)
   * and the home is not in quiet hours. The card itself is unchanged.
   */
  private speakConfirm(turn: ActiveTurn, identity: ToolIdentity, input: Record<string, unknown>, offer?: RememberOffer, own?: string): void {
    // Without a socket nobody hears it; the resumed client gets the card itself.
    if (!turn.speech || turn.abort.signal.aborted || this.detachedAt !== undefined) return;
    if (safe(() => this.deps.notifications?.quietNow() ?? false, false)) return;
    // A tool's own text (docs/11 D4/D8) is already a spoken question.
    turn.spokeConfirm = true;
    turn.speech.say(own ?? spokenConfirmSummary(identity, input, offer ? { spoken: offer.spoken, target: offer.target.name } : undefined));
  }

  /** End of the turn's text: the rest is spoken (nothing after a cancel). */
  private finishSpeech(turn: ActiveTurn): void {
    const s = turn.speech;
    if (!s) return;
    if (turn.abort.signal.aborted || turn.cancelled) s.cancel();
    else void s.end();
  }

  /** Sends answer text to the client (and to the turn's speech stream). */
  private live(turn: ActiveTurn, chunk: string): void {
    turn.text += chunk;
    if (turn.abort.signal.aborted) return;
    turn.firstDeltaAt ??= Date.now();
    if (this.detachedAt !== undefined) {
      turn.speech?.cancel(); // its beginning can no longer be heard
      return;
    }
    if (!turn.muted) this.emit({ type: "assistant_delta", id: turn.id, text: chunk });
    turn.speech?.push(chunk);
  }

  /** Keeps work that ends after the visible turn end, so close() can wait for it (bounded). */
  private track(p: Promise<unknown>): void {
    const guarded = p.then(
      () => {},
      (err: unknown) => {
        this.deps.logger.warn(`[shadow-core] turn tail failed: ${(err as Error)?.message ?? String(err)}`);
      },
    );
    this.tails.add(guarded);
    void guarded.then(() => this.tails.delete(guarded));
  }

  /** `timing` log entry (07 §Usage records), written once usage and the first speech are known. */
  private writeTiming(
    turn: ActiveTurn,
    tier: ModelTier,
    routeMs: number,
    doneAt: number,
    tail: Promise<{ sdkDurationMs: number; warm: boolean; queryAgeMs: number }>,
  ): void {
    const speech = turn.speech;
    this.track(
      Promise.all([tail, speech?.done]).then(([t]) => {
        const firstSpeechAt = speech?.firstChunkAt;
        return this.slog.append({
          kind: "timing",
          id: turn.id,
          tier,
          warm: t.warm,
          queryAgeMs: t.queryAgeMs,
          routeMs,
          ...(turn.firstDeltaAt !== undefined ? { firstDeltaMs: turn.firstDeltaAt - turn.startedAt } : {}),
          doneMs: doneAt - turn.startedAt,
          sdkDurationMs: t.sdkDurationMs,
          ...(firstSpeechAt !== undefined ? { firstSpeechMs: firstSpeechAt - turn.startedAt } : {}),
          ...(turn.waitedForCompactMs !== undefined ? { waitedForCompactMs: turn.waitedForCompactMs } : {}),
        });
      }),
    );
  }

  // ------------------------------------------------------------ tier 0

  /** Runs a direct (model-free) plan. Returns false when the turn must fall back to the model. */
  private async runDirect(turn: ActiveTurn, text: string, decision: RouteDecision, plan: DirectPlan): Promise<boolean> {
    const id = turn.id;
    const started = Date.now();
    const tools: string[] = [];
    let outcome: DirectOutcome;
    const client = this.deps.direct;
    if (turn.abort.signal.aborted) {
      // Cancelled while it waited for a compaction: nothing is run.
      outcome = { kind: "cancelled" };
    } else if (plan.service === CLOCK_SERVICE && plan.clock !== undefined) {
      // T89: read from the Core's clock; nothing is called.
      outcome = { kind: "reply", text: clockAnswer(plan.clock, this.deps.clock?.() ?? new Date()), status: "done" };
    } else if (plan.service === PC_SERVICE || plan.service === WAKE_SERVICE) {
      outcome = plan.rule === PC_RETRY_RULE && !plan.pcRetry
        ? { kind: "reply", text: PC_RETRY_TEXT.already, status: "done" }
        : await this.runPcDirect(turn, plan, tools, decision.source === "learned");
      // T87: the row of the retried call is still off.
      if (plan.rule === PC_RETRY_RULE && plan.pcRetry && outcome.kind === "reply" && turn.pcRefused) outcome = { ...outcome, text: PC_RETRY_TEXT.stillOff(plan.pcRetry.label, this.canOfferPc()) };
    } else if (plan.service === WEATHER_SERVICE) {
      outcome = await this.runWeatherDirect(turn, plan, tools, decision.fallbackOnError === true);
    } else if (plan.service === VACUUM_SERVICE) {
      outcome = await this.runVacuumDirect(turn, plan, tools);
    } else if (!client) {
      outcome = { kind: "fallback", reason: "no_direct_client" };
    } else if (!this.deps.policy.serviceNames.includes(plan.service)) {
      // Service disabled (e.g. token missing): the model path decides what to tell the user.
      outcome = { kind: "fallback", reason: "service_disabled" };
    } else {
      // The last call the user approved on a card (T70.1): its light → switch retry needs no card of its own.
      let approved: { tool: string; args: Record<string, unknown> } | undefined;
      const call: GatedCall = async (tool, args, opts) => {
        const full = `mcp__${plan.service}__${tool}`;
        const minLevel = tool === plan.tool ? plan.permission : undefined;
        const prior = approved;
        approved = undefined;
        const carried = opts?.switchRetry === true && prior !== undefined && prior.tool === tool && isSwitchRetryOf(tool, prior.args, args);
        const auth = await this.authorize(turn, full, args, turn.abort.signal, minLevel, opts?.provenance, undefined, carried);
        if (auth.allowed && auth.confirmed && opts?.switchRetry !== true) approved = { tool, args };
        if (!auth.allowed) return { status: "denied", reason: auth.reason };
        tools.push(tool);
        try {
          const result = await client.callTool(plan.service, tool, args, turn.abort.signal);
          this.toolFinished(id, full, result.isError);
          // A result that arrives after the user cancelled the turn is not a tool error (T7.w.10k).
          if (result.isError && !turn.abort.signal.aborted) this.noteToolError(plan.service, tool, result.text, "error", turn);
          return { status: "ok", result };
        } catch (err) {
          if (turn.abort.signal.aborted) return { status: "denied", reason: "cancelled" };
          this.toolFinished(id, full, true);
          const message = (err as Error).message;
          // A thrown call is a transport failure: `unreachable` unless its message says more (e.g. a timeout).
          this.noteToolError(plan.service, tool, message, "unreachable", turn);
          this.deps.logger.warn(`[shadow-core] direct ${plan.service}/${tool} failed: ${message}`);
          return { status: "unavailable", message };
        }
      };
      outcome = await runDirectPlan(plan, call, {
        fallbackOnError: decision.fallbackOnError === true,
        ...(this.deps.names ? { names: this.deps.names } : {}),
        onSwitchRetry: (tool) =>
          this.deps.logger.info(`[shadow-core] direct ${plan.service}/${tool} domain light not found; retrying once with domain ${RETRY_DOMAIN}`),
      });
    }
    if (turn.abort.signal.aborted) outcome = { kind: "cancelled" };
    if (decision.source === "learned" && decision.learnedId !== undefined) this.reportLearned(decision.learnedId, outcome, turn);

    const usage = (o: UsageOutcome): UsageRecord => ({
      turnId: id,
      sessionId: this.info.sessionId,
      tier: 0,
      model: "none",
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      durationMs: Date.now() - started,
      services: tools.length > 0 ? [plan.service] : [],
      tools,
      outcome: o,
    });

    if (outcome.kind === "fallback") {
      if (UNRESOLVED_NAME_FALLBACKS.has(outcome.reason) && plan.name !== undefined) turn.utterance.unresolvedName = plan.name;
      // The spoken name matched no entity (static or learned rule, T7.w.10i). What was meant shows in what the model does with it (T85).
      if (outcome.reason === "name_not_found" && plan.name !== undefined) turn.unknownName = { name: plan.name, service: plan.service };
      void this.slog.append({ kind: "route", id, tier: 0, rule: plan.rule, fallback: outcome.reason });
      this.recordUsage(usage("fallback"));
      return false;
    }
    void this.slog.append({ kind: "route", id, tier: 0, rule: plan.rule });
    if (outcome.kind === "cancelled") {
      this.sendFinal({ type: "assistant_done", id, text: "" }, turn, { failed: true });
      void this.slog.append({ kind: "assistant", id, text: "", cancelled: true });
      this.recordUsage(usage("cancelled"));
      return true;
    }
    this.answerDirect(turn, text, outcome.text);
    // A tier-0 answer is a completed turn, also a short error text ("bulamadım"): it may be what was misunderstood.
    turn.completed = completedRoute(0, decision);
    turn.directDone = outcome.status === "done";
    this.recordUsage(usage(outcome.status === "done" ? "done" : outcome.status));
    return true;
  }

  /**
   * A PC tier-0 plan (docs/11 D7, T36; the wake rule, T36.1): through the gateway's PC flow with this turn's gate
   * (tier 0 in the action log), never around it. `tools` gets the tool once the gate allowed it. `learned` (T37): a
   * learned rule's plan takes the same way and, in addition, never creates a permission row (`ToolCallOrigin.learnedRule`).
   */
  private async runPcDirect(turn: ActiveTurn, plan: DirectPlan, tools: string[], learned = false): Promise<DirectOutcome> {
    // `shadow-wake` (T36.1) or `shadow-pc`: each with its own gateway call.
    const service = plan.service;
    const pc = service === WAKE_SERVICE ? this.deps.wakeDirect : this.deps.pcDirect;
    // Service off (no /agent): the model path decides what to tell the user, as for a disabled HA service.
    if (!pc || !this.deps.policy.serviceNames.includes(service)) return { kind: "fallback", reason: "service_disabled" };
    return runPcDirectPlan(plan, {
      state: () => pc.state(),
      call: (tool, args, expectRowId, grantOnce) =>
        this.gatewayDirectCall(turn, service, tool, tools, (gate) => pc.call(tool, args, gate, turn.abort.signal, expectRowId, grantOnce), learned),
    });
  }

  /** A weather tier-0 plan (T43.2): through the gateway with this turn's gate, as the wake rule. */
  private async runWeatherDirect(turn: ActiveTurn, plan: DirectPlan, tools: string[], fallbackOnError: boolean): Promise<DirectOutcome> {
    const weather = this.deps.weatherDirect;
    // Service off (no HA_WEATHER_ENTITY): the model path decides what to tell the user.
    if (!weather || !this.deps.policy.serviceNames.includes(WEATHER_SERVICE)) return { kind: "fallback", reason: "service_disabled" };
    return runWeatherDirectPlan(
      plan,
      (args) => this.gatewayDirectCall(turn, WEATHER_SERVICE, WEATHER_TOOL, tools, (gate) => weather.call(WEATHER_TOOL, args, gate, turn.abort.signal)),
      fallbackOnError,
    );
  }

  /** A vacuum tier-0 plan (T94): through the gateway with this turn's gate, the write gate included. */
  private async runVacuumDirect(turn: ActiveTurn, plan: DirectPlan, tools: string[]): Promise<DirectOutcome> {
    const vacuum = this.deps.vacuumDirect;
    if (!vacuum || !this.deps.policy.serviceNames.includes(VACUUM_SERVICE)) return { kind: "fallback", reason: "service_disabled" };
    return runVacuumDirectPlan(plan, (args) =>
      this.gatewayDirectCall(turn, VACUUM_SERVICE, VACUUM_TOOL, tools, (gate) => vacuum.call(VACUUM_TOOL, args, gate, turn.abort.signal)),
    );
  }

  /**
   * One tier-0 gateway call of a built-in service (PC, wake, weather, vacuum) with this turn's gate (tier 0):
   * `tools` gets the tool once the gate allowed it, and an allowed call is closed in the tool events.
   */
  private async gatewayDirectCall(
    turn: ActiveTurn,
    service: string,
    tool: string,
    tools: string[],
    invoke: (gate: PermissionCallback) => Promise<GatewayToolResult>,
    learnedRule = false,
  ): Promise<PcCallReport> {
    const gate = this.gate(turn, undefined, 0);
    let decision: PermissionDecision | undefined;
    const watched: PermissionCallback = Object.assign(
      async (name: string, input: Record<string, unknown>, opts: GateCallOptions) => {
        decision = await gate(name, input, opts);
        if (decision.behavior === "allow") tools.push(tool);
        return decision;
      },
      {
        turnId: gate.turnId,
        ...(gate.origin ? { origin: learnedRule ? { ...gate.origin, learnedRule: true as const } : gate.origin } : {}),
        ...(gate.turnCommand ? { turnCommand: gate.turnCommand } : {}),
      },
    );
    const result = await invoke(watched);
    turn.wakeCalls?.clear(); // tier 0 runs one call at a time
    // The gate emitted `started` for an allowed call; this closes it (a refused one was never started).
    if (decision?.behavior === "allow") this.toolFinished(turn.id, qualifiedToolName(service, tool), result.isError);
    return { result, ...(decision ? { gate: decision } : {}), aborted: turn.abort.signal.aborted };
  }

  /**
   * Counts one run of an active learned rule (off the turn path): a success,
   * a fallback of the rule's own (toward suspension) or neutral. A PC rule (T37)
   * fails on its own only when its claimed target is not there any more
   * (`learnedPcFailure`); a row that is off, a PC that is off or a "no" is neutral.
   * The results (T75) leave out a "Hey Shadow" turn, whether it worked or not.
   */
  private reportLearned(id: string, outcome: DirectOutcome, turn: ActiveTurn): void {
    const store = this.ruleStore(id);
    if (!store) return;
    let p: Promise<unknown> | undefined;
    const reason = isPcRuleId(id) ? learnedPcFailure(outcome) : outcome.kind === "fallback" && LEARNED_FAILURES.has(outcome.reason) ? outcome.reason : undefined;
    if (outcome.kind === "reply" && outcome.status === "done") {
      if (!turn.wake) turn.learnedDone = id; // judged later, by what the user does next (T75)
      p = store.recordOutcome(id, "success");
    } else if (reason !== undefined) {
      p = store.recordOutcome(id, "failure", reason, !turn.wake).then((r) => {
        // The reason is an enum value (LEARNED_FAILURES, learnedPcFailure), never a message.
        if (r.suspended) this.note({ kind: "rule_suspended", ruleId: id, reason, turnId: turn.id }, turn);
      });
    }
    if (p) this.track(p);
  }

  // ------------------------------------------------------------ turn dev-notes (T7.w.3)

  /**
   * Records one turn dev-note with the turn's command (T69: TurnNotes keeps a
   * clipped copy; never logged). Never throws; fire and forget (TurnNotes
   * coalesces the writes).
   */
  private note(input: TurnNoteInput, turn: ActiveTurn): void {
    const notes = this.deps.turnNotes;
    if (!notes) return;
    try {
      void notes.record({ ...input, command: turnCommand(turn) }).catch(() => {});
    } catch {
      // a broken recorder must never affect the turn
    }
  }

  /**
   * A model tool result: `isError` of a call the gate allowed is a `tool_error`,
   * classified from its error text (`classifyToolError`; no text = `error`).
   * Denied calls (user, gate) and calls the gateway refused before the gate
   * (unknown tool: `missing_capability`) are not errors; nor is a result of a
   * turn the user cancelled (Durdur, barge-in, socket close), or one that only
   * says the turn was cancelled or is over (T7.w.10k); nor is a PC answer that
   * only says "nothing to do / not there" (T98.5, by its result code).
   */
  private noteModelResult(turn: ActiveTurn, toolUseId: string, name: string | undefined, isError: boolean, errorText?: string): void {
    if (!isError || !turn.allowedUseIds.has(toolUseId) || turn.abort.signal.aborted || !name) return;
    if (turn.expectedUseIds?.has(toolUseId)) return;
    const { identity } = this.deps.policy.levelFor(name);
    if (identity.service === undefined) return;
    this.noteToolError(identity.service, identity.tool, errorText, "error", turn);
  }

  /** One failed tool call as a `tool_error` note; the text is only classified, never stored or logged. */
  private noteToolError(service: string, tool: string, text: string | undefined, fallback: "error" | "unreachable", turn: ActiveTurn): void {
    const verdict = classifyToolError(text, fallback);
    if (verdict === "cancelled") return;
    this.note({ kind: "tool_error", service, tool, errorClass: verdict, turnId: turn.id }, turn);
  }

  /**
   * T85: the `unknown_name` note of a turn whose tier-0 rule did not find the name, written when the turn is
   * over. No note when the model took it to the PC (`shadow-pc` / `shadow-wake`, also when that was refused):
   * the name was an app, not a home device. The Home Assistant alias is suggested only when the model asked
   * that service too. A cancelled or failed turn that never asked it says nothing about the name: no note.
   */
  private noteUnknownName(turn: ActiveTurn, completed: boolean): void {
    const unknown = turn.unknownName;
    if (!unknown || turn.services.has(PC_SERVICE) || turn.services.has(WAKE_SERVICE)) return;
    const homeAsked = turn.services.has(unknown.service);
    if (!homeAsked && !completed) return;
    this.note({ kind: "unknown_name", name: unknown.name, homeAsked, turnId: turn.id }, turn);
  }

  /** The service of a model tool call. From the gate and from the results: a PC call refused before the gate has only the latter. */
  private noteService(turn: ActiveTurn, toolName: string | undefined): void {
    const service = toolName !== undefined ? this.deps.policy.levelFor(toolName).identity.service : undefined;
    if (service !== undefined) turn.services.add(service);
  }

  /** One model tool call reached the gate: counted for `wandering`. */
  private countToolCall(turn: ActiveTurn, toolName: string): void {
    turn.toolCalls++;
    this.noteService(turn, toolName);
    if (turn.toolNames.size < MAX_TURN_TOOL_NAMES) turn.toolNames.add(this.deps.policy.levelFor(toolName).identity.tool);
  }

  /** A model turn with many tool calls, or one the tool-call cap stopped, is `wandering`. */
  private noteWandering(turn: ActiveTurn, decision: RouteDecision, tier: ModelTier, toolCap: boolean): void {
    const limit = this.deps.wanderCalls ?? DEFAULT_WANDER_CALLS;
    if (!toolCap && turn.toolCalls < limit) return;
    this.note({
      kind: "wandering",
      trigger: toolCap ? "tool_cap" : "calls",
      tier,
      routeSource: decision.source ?? "none",
      ...(decision.rule !== undefined ? { routeRule: decision.rule } : {}),
      tools: [...turn.toolNames],
      turnId: turn.id,
    }, turn);
  }

  // ------------------------------------------------------------ pattern learning (T7.w.2)

  /**
   * Keeps one gated call of an observed model turn. A call the write gate
   * raised (`gate`) drops the whole turn: its target was not the user's until
   * the user said yes, so it is never a learning observation (docs/14).
   */
  private observeCall(
    turn: ActiveTurn,
    toolName: string,
    input: Record<string, unknown>,
    toolUseId: string,
    allowed: boolean,
    level: ObservedCall["level"],
    gate?: GateRaise,
  ): void {
    const obs = turn.observed;
    if (!obs || obs.overflow) return;
    if (gate !== undefined || obs.calls.length >= MAX_OBSERVED_CALLS) {
      obs.overflow = true;
      obs.calls.length = 0;
      obs.byUseId.clear();
      return;
    }
    const { identity } = this.deps.policy.levelFor(toolName);
    const call: ObservedCall = {
      ...(identity.service !== undefined ? { service: identity.service } : {}),
      tool: identity.tool,
      args: { ...input },
      level,
      allowed,
    };
    obs.calls.push(call);
    // A tool use id seen twice is not a call we can pair with its result.
    if (obs.byUseId.has(toolUseId)) obs.overflow = true;
    obs.byUseId.set(toolUseId, call);
  }

  /** Pairs a tool result with its observed call. */
  private observeResult(turn: ActiveTurn, toolUseId: string, isError: boolean): void {
    turn.observed?.pc?.uses.add(toolUseId);
    const call = turn.observed?.byUseId.get(toolUseId);
    if (call) call.isError = call.isError === true || isError;
  }

  /**
   * Hands an observed model turn to the learner once every attempt has
   * settled (docs/07 §Turn boundaries), off the turn path. `completed` is
   * read then: the turn ended `done` (not cancelled, no error, no limit).
   */
  private learnAtSettle(turn: ActiveTurn, decision: RouteDecision, settled: Promise<unknown>, completed: () => boolean): void {
    const obs = turn.observed;
    turn.observed = undefined;
    const learning = this.deps.learning;
    const text = decision.text;
    if (!obs || !learning || !text || decision.source !== "default") return;
    this.track(settled.then(() => this.learnFrom(learning, obs, text, completed())));
  }

  private async learnFrom(learning: SessionLearning, obs: TurnObservation, text: NonNullable<RouteDecision["text"]>, completed: boolean): Promise<void> {
    if (obs.overflow) return;
    const policy = this.deps.policy;
    // One single PC call: the PC learner's (T37); for the HA learner below it is no call it knows.
    if (learning.pc && obs.pc && obs.calls.length === 1 && obs.calls[0]?.service === PC_SERVICE) {
      return this.learnPcFrom(learning.pc, learning, obs, obs.pc, text, completed);
    }
    const check = checkTurn({ routedByDefault: true, completed, readOnly: policy.options.readOnly === true, wake: obs.wake, text, calls: obs.calls }, learning.policy);
    if (!check.ok) {
      // Fail closed, but visible: a result the gate's tool use id could not be paired with means nothing is ever learned.
      if (check.reason === "no_result" && !this.unpairedLogged) {
        this.unpairedLogged = true;
        this.deps.logger.info("[shadow-core] learning: a tool result could not be paired with its call; the turn is not learned from");
      }
      return;
    }
    // The learner's own live-context read: only through the direct client and only while it is a `read` tool (no prompt possible).
    const client = this.deps.direct;
    if (!client || !policy.serviceNames.includes(LEARNABLE_SERVICE)) return;
    if (policy.levelFor(`mcp__${LEARNABLE_SERVICE}__${LIVE_CONTEXT_TOOL}`).level !== "read") return;
    let entities;
    try {
      const ctx = await client.callTool(LEARNABLE_SERVICE, LIVE_CONTEXT_TOOL, {}, this.side.signal);
      if (ctx.isError) return;
      entities = parseLiveContext(ctx.text);
    } catch {
      return; // unreachable or unparseable: the observation is dropped silently
    }
    const x = extractPattern(text, check.value, entities, learning.policy);
    if (!x.ok) return;
    this.logCandidate(await learning.store.observe(x.value), learning);
  }

  private logCandidate(r: ObserveResult, learning: SessionLearning): void {
    if (r?.status === "candidate" && r.observations === learning.minObservations) {
      this.deps.logger.info(`[shadow-core] learned rule ${r.id} is a candidate (waits for approval)`);
    }
  }

  /** T37: a turn whose one call opened something on the PC (docs/11 "T37 / T17.11"). The rows are only read. */
  private async learnPcFrom(
    pc: SessionPcLearning,
    learning: SessionLearning,
    obs: TurnObservation,
    seen: NonNullable<TurnObservation["pc"]>,
    text: NonNullable<RouteDecision["text"]>,
    completed: boolean,
  ): Promise<void> {
    const cfg = learning.policy.config;
    const check = checkPcTurn(
      {
        routedByDefault: true,
        completed,
        readOnly: this.deps.policy.options.readOnly === true,
        wake: obs.wake,
        question: seen.question,
        text,
        calls: obs.calls,
        toolUses: new Set([...seen.uses, ...obs.byUseId.keys()]).size,
        ran: seen.ran,
      },
      cfg,
    );
    if (!check.ok) return;
    const x = extractPcPattern(text, check.value, pc.rows(), pc.claim, cfg);
    if (x.ok) this.logCandidate(await pc.store.observe(x.value), learning);
  }

  /**
   * A tier-0 exchange for the model. With a live session that stores notes, it
   * goes into the conversation at once (`appendNote`, no model call); otherwise
   * (legacy runner, no session running, or the note was refused) it is kept and
   * put in front of the next model turn. Either way it is wrapped in the
   * `<bilgi>` delimiters (turn-envelope.ts `wrapDirectNotes`).
   */
  private addDirectNote(note: string): void {
    const registry = this.deps.registry;
    const live = registry?.capabilities.notes ? registry.live(this.info.device) : undefined;
    const entry: DirectNote = { seq: this.noteSeq++, text: note };
    if (!live) {
      this.bufferDirectNotes([entry]);
      return;
    }
    // Older notes still buffered go first, in the same note, so the model sees them in order.
    const batch = [...this.directNotes.splice(0), entry];
    this.track(
      live.appendNote(wrapDirectNotes(batch.map((n) => n.text))).then((ok) => {
        if (!ok) this.bufferDirectNotes(batch);
      }),
    );
  }

  /**
   * Keeps notes for the next model turn, merged with those already buffered in
   * creation order (`seq`): a refused batch can come back after a later note
   * was buffered, and concurrent refused batches can come back in any order.
   * The oldest notes are dropped beyond MAX_DIRECT_NOTES.
   */
  private bufferDirectNotes(notes: readonly DirectNote[]): void {
    this.directNotes.push(...notes.filter((n) => n.seq >= this.notesFrom));
    this.directNotes.sort((a, b) => a.seq - b.seq);
    if (this.directNotes.length > MAX_DIRECT_NOTES) this.directNotes.splice(0, this.directNotes.length - MAX_DIRECT_NOTES);
  }

  // ------------------------------------------------------------ tiers 1-3

  private async runModel(turn: ActiveTurn, text: string, decision: RouteDecision, routeMs: number): Promise<void> {
    const id = turn.id;
    const tier: ModelTier = decision.tier === 1 || decision.tier === 3 ? decision.tier : 2;
    const escalateTo = tier === 1 ? decision.escalateTo : undefined;
    void this.slog.append({ kind: "route", id, tier, model: decision.model, ...(decision.rule ? { rule: decision.rule } : {}), ...(decision.budget ? { budget: true } : {}) });

    const registry = this.deps.registry;
    const device = this.info.device;
    if (!registry) {
      const result = await this.runModelLegacy(turn, text, decision, tier, escalateTo, this.sdkSessionId, routeMs);
      if (!result) return; // cancelled before the call: no model turn
      // T82.9, as below: a request an error left unanswered is not continued.
      if (result.error && !turn.abort.signal.aborted) {
        this.sdkSessionId = undefined;
        this.sentHere.clear(); // the new conversation gets the memory again
      } else if (result.sessionId && !turn.left) this.sdkSessionId = result.sessionId;
      this.deps.maintenance?.modelTurnEnded(device);
      return;
    }
    // One model turn per device across its sockets, also on the legacy fallback
    // (the session's own busy check does not cover a turn that runs beside it).
    if (!registry.beginTurn(device, turn.startedAt)) {
      this.turnBusyElsewhere(turn);
      return;
    }
    try {
      // A compaction in progress makes this turn wait in acquire (docs/06 §Trigger).
      const waitStart = registry.isHeld?.(device) ? Date.now() : undefined;
      const session = await this.acquire(turn, registry);
      if (waitStart !== undefined) turn.waitedForCompactMs = Date.now() - waitStart;
      if (session === "cancelled") {
        this.finishCancelledBeforeModel(turn, tier, decision.model);
        return;
      }
      // The summary of a compacted conversation that could not be stored as a note;
      // the registry keeps it until an attempt carrying it is taken (`seedDelivered`).
      const seed = registry.peekSeedNote?.(device);
      const delivered = seed === undefined ? () => {} : () => registry.seedDelivered?.(device, seed);
      if (session && (await this.runModelPersistent(turn, text, decision, tier, escalateTo, session, routeMs, seed, delivered))) return;
      // No session (start failed, restart backoff) or it closed under us: this turn runs on the legacy runner.
      const base = await registry.fallbackResume(device);
      const result = await this.runModelLegacy(turn, text, decision, tier, escalateTo, base, routeMs, seed, delivered);
      // Cancelled before the call: nothing was sent, so continuity stays where it was.
      if (!result) return;
      // T82.9: the error left the request unanswered in the conversation (see runModelPersistent).
      const failed = result.error !== undefined && !turn.abort.signal.aborted;
      this.track(failed && registry.dropConversation ? registry.dropConversation(device) : registry.turnEnded(device, result.sessionId));
      this.deps.maintenance?.modelTurnEnded(device);
    } finally {
      registry.endTurn(device);
    }
  }

  /** The device's session (undefined: use the legacy runner), or "cancelled" when the turn was cancelled while it started. */
  private async acquire(turn: ActiveTurn, registry: SessionRegistry): Promise<ProviderSession | undefined | "cancelled"> {
    const signal = turn.abort.signal;
    if (signal.aborted) return "cancelled";
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<"cancelled">((resolve) => {
      onAbort = () => resolve("cancelled");
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      return await Promise.race([registry.acquire(this.info.device), aborted]);
    } finally {
      if (onAbort) signal.removeEventListener("abort", onAbort);
    }
  }

  /** T35.1: the PC block of this model turn (`deps.pcTurnContext`); a failure only drops the block. */
  private pcTurnBlock(): string | undefined {
    try {
      return this.deps.pcTurnContext?.();
    } catch (err) {
      this.deps.logger.warn(`[shadow-core] pc turn context failed: ${(err as Error)?.name ?? "error"}`);
      return undefined;
    }
  }

  private finishCancelledBeforeModel(turn: ActiveTurn, tier: ModelTier, model: string): void {
    this.sendFinal({ type: "assistant_done", id: turn.id, text: "" }, turn, { failed: true });
    void this.slog.append({ kind: "assistant", id: turn.id, text: "", cancelled: true });
    this.recordModelUsage(turn, tier, model, { text: "", inputTokens: 0, outputTokens: 0, durationMs: Date.now() - turn.startedAt }, "cancelled");
  }

  /**
   * Legacy runner: a fresh query per turn; tier-1 attempts fork, escalation resumes (behaviour before 07).
   * Undefined when the turn was cancelled before the call (nothing was sent).
   */
  private async runModelLegacy(
    turn: ActiveTurn,
    text: string,
    decision: RouteDecision,
    tier: ModelTier,
    escalateTo: RouteDecision["escalateTo"],
    base: string | undefined,
    routeMs: number,
    seed?: string,
    seedDelivered: () => void = () => {},
  ): Promise<TurnResult | undefined> {
    const id = turn.id;
    // A fresh query per turn: its system prompt has no brief, so the brief goes in the memory block.
    const memory = await this.memoryForTurn(text, true);
    if (turn.abort.signal.aborted) {
      // Cancelled while memory was read: no call, so notes, entries and the seed stay for the next turn.
      this.finishCancelledBeforeModel(turn, tier, decision.model);
      return undefined;
    }
    const notes = this.directNotes.splice(0).map((n) => n.text);
    const prompt = buildTurnEnvelope({ text, notes: seed ? [seed, ...notes] : notes, memoryBlock: memory.block, pcBlock: this.pcTurnBlock(), coreNote: this.deps.coreNote });
    memory.commit();
    seedDelivered();

    let call = await this.callModel(turn, { prompt, model: decision.model, tier, escalatable: escalateTo !== undefined, resume: base });
    let model = decision.model;
    let callTier: ModelTier = tier;
    if (escalateTo && call.escalate && !turn.abort.signal.aborted) {
      this.recordModelUsage(turn, callTier, model, call.result, "escalated");
      void this.slog.append({ kind: "route", id, tier: escalateTo.tier, model: escalateTo.model, escalated: true });
      // If the cheap model already ran tools, continue in its session so nothing is done twice;
      // otherwise start again from the context before this turn.
      const fork = call.result.sessionId;
      const resumeFork = (call.result.tools ?? []).length > 0 && fork !== undefined;
      model = escalateTo.model;
      callTier = escalateTo.tier;
      call = await this.callModel(turn, {
        prompt: resumeFork ? ESCALATION_CONTINUE : prompt,
        model,
        tier: callTier,
        escalatable: false,
        resume: resumeFork ? fork : base,
      });
    }

    const result = call.result;
    const cancelled = turn.abort.signal.aborted;
    const finalText = turn.text;
    if (result.error && !cancelled) {
      this.turnFailed(turn, result.error, result.errorKind);
      if (finalText) this.sendFinal({ type: "assistant_done", id, text: finalText }, turn);
    } else {
      if (!cancelled) {
        this.deps.modelLogin?.turnSucceeded();
        turn.completed = completedRoute(callTier, decision);
      }
      this.sendFinal({ type: "assistant_done", id, text: finalText }, turn);
    }
    const doneAt = Date.now();
    // Also an answer without text: the turn is over, and without a line it would read as still running.
    if (!result.error || finalText || cancelled) {
      this.logAnswer(id, finalText, cancelled);
    }
    this.recordModelUsage(turn, callTier, model, result, cancelled ? "cancelled" : result.error ? "error" : "done");
    this.writeTiming(turn, callTier, routeMs, doneAt, Promise.resolve({ sdkDurationMs: result.durationMs, warm: false, queryAgeMs: 0 }));
    // Legacy results are final on return.
    this.learnAtSettle(turn, decision, Promise.resolve(), () => !cancelled && !result.error);
    // The legacy runner has no tool-call cap of its own (maxTurns ends it as an error): calls only.
    this.noteWandering(turn, decision, callTier, false);
    return result;
  }

  /**
   * One legacy model call. Escalatable (tier 1) calls are buffered: their text reaches
   * the client only once it is clear the model did not hand the turn on, so the
   * escalation marker is never shown or spoken.
   */
  private async callModel(
    turn: ActiveTurn,
    o: { prompt: string; model: string; tier: ModelTier; escalatable: boolean; resume?: string },
  ): Promise<{ result: TurnResult; escalate: boolean }> {
    const id = turn.id;
    let buffer = "";
    const result = await this.deps.agent.runTurn(
      {
        prompt: o.prompt,
        model: o.model,
        resume: o.resume,
        signal: turn.abort.signal,
        canUseTool: this.gate(turn, undefined, o.tier),
        escalatable: o.escalatable,
        // Keep the pre-turn session intact in case the turn is escalated.
        forkSession: o.escalatable,
        mcpServerNames: this.deps.tierServices?.[o.tier],
      },
      {
        onDelta: (chunk) => {
          if (o.escalatable) buffer += chunk;
          else this.live(turn, chunk);
        },
        onToolResult: (toolUseId, name, isError, errorText) => {
          this.toolFinished(id, name, isError);
          turn.wakeCalls?.delete(toolUseId);
          this.noteService(turn, name);
          this.observeResult(turn, toolUseId, isError);
          this.noteModelResult(turn, toolUseId, name, isError, errorText);
          this.rememberResult(turn, toolUseId, isError);
          this.repeatResult(turn, toolUseId, isError, errorText);
        },
      },
    );
    if (!o.escalatable) return { result, escalate: false };
    const marked = buffer.includes(ESCALATION_MARKER);
    const escalate = marked && !result.error && !turn.abort.signal.aborted;
    if (!escalate) {
      const clean = buffer.split(ESCALATION_MARKER).join("").trim();
      if (clean) this.live(turn, clean);
    }
    return { result, escalate };
  }

  /**
   * Persistent mode (07 A1): the turn runs as attempts on the device's live
   * session. Escalation continues in the same session (no fork): the tier-2
   * attempt sees the request, the tier-1 marker and any tool results.
   * Returns false when the session closed before the first attempt was taken
   * (the caller then uses the legacy runner).
   */
  private async runModelPersistent(
    turn: ActiveTurn,
    text: string,
    decision: RouteDecision,
    tier: ModelTier,
    escalateTo: RouteDecision["escalateTo"],
    session: ProviderSession,
    routeMs: number,
    seed?: string,
    seedDelivered: () => void = () => {},
  ): Promise<boolean> {
    const id = turn.id;
    const escalatable = escalateTo !== undefined;
    // Notes buffered while no session was running go in front of the request.
    const notes = this.directNotes.slice();
    // The brief is in this session's system prompt; only relevant topic entries go in the envelope.
    const memory = await this.memoryForTurn(text, false);
    if (turn.abort.signal.aborted) {
      // Cancelled while memory was read: no attempt, so notes, entries and the seed stay for the next turn.
      this.finishCancelledBeforeModel(turn, tier, decision.model);
      return true;
    }
    const noteTexts = notes.map((n) => n.text);
    const envelope = buildTurnEnvelope({
      text,
      escalatable,
      notes: seed ? [seed, ...noteTexts] : noteTexts,
      memoryBlock: memory.block,
      pcBlock: this.pcTurnBlock(),
      coreNote: this.deps.coreNote,
    });
    let model = decision.model;
    let callTier: ModelTier = tier;

    const first = this.attempt(turn, session, { text: envelope, model, tier, escalatable });
    if (first === "closed") return false;
    if (first === "busy") {
      this.turnBusyElsewhere(turn);
      return true;
    }
    // Remove exactly the notes taken (a refused batch may have been merged in meanwhile).
    // Taken at once so a tier-0 note batch cannot pick them up while the attempt waits in the queue.
    for (const n of notes) {
      const i = this.directNotes.indexOf(n);
      if (i >= 0) this.directNotes.splice(i, 1);
    }
    // Accepted is not sent: the attempt may wait behind a model switch or earlier work and end
    // unsent (cancelled meanwhile). Only a sent prompt consumes the entries and the seed.
    const sent = await first.sent;
    if (sent) {
      memory.commit();
      seedDelivered();
    } else if (notes.length > 0) {
      this.bufferDirectNotes(notes);
    }
    let call = first;
    /** Every attempt's `settled`: the learner waits for all of them. */
    const attemptsSettled: Promise<AttemptOutcome>[] = [first.settled];
    let out = await call.done;
    /** The escalation attempt could not start: the turn ends as an error of the first attempt. */
    let escalationFailed = false;
    if (escalateTo && call.escalate() && !turn.abort.signal.aborted) {
      void this.slog.append({ kind: "route", id, tier: escalateTo.tier, model: escalateTo.model, escalated: true });
      const next = this.attempt(turn, session, { text: ESCALATION_CONTINUE, model: escalateTo.model, tier: escalateTo.tier, escalatable: false });
      if (next === "closed" || next === "busy") {
        // Usage stays the first attempt's, recorded once below under its own tier and model.
        escalationFailed = true;
        out = { ...out, status: "error", error: `escalation could not start (session ${next})` };
      } else {
        this.recordAtSettle(turn, callTier, model, call.settled, "escalated");
        model = escalateTo.model;
        callTier = escalateTo.tier;
        call = next;
        attemptsSettled.push(next.settled);
        out = await call.done;
      }
    }

    const cancelled = turn.abort.signal.aborted || out.status === "cancelled";
    turn.cancelled = cancelled;
    const finalText = turn.text;
    // T82.3: the request stays in the provider's conversation without an answer, and the provider joins it with
    // the next message: a later "saat kaç" would also carry out this "ışığı kapat". Never continued. The same after
    // an API error (T82.9). A cancel, a timeout and a dead process leave their own mark after the request. An
    // escalation that could not start or was never sent is no API error: the first attempt was answered.
    const unanswered = out.status === "usage_limit" || (out.status === "error" && !escalationFailed);
    const dropped = unanswered && (await call.sent) && this.deps.registry?.dropConversation !== undefined;
    if (dropped) this.track(this.deps.registry?.dropConversation?.(this.info.device) ?? Promise.resolve());
    if (out.status === "usage_limit" && !cancelled) {
      // The limit message is an error frame, never an answer (07 §Usage limit).
      this.logTurnError(turn, "usage_limit", "usage limit reached");
      if (out.retryAt !== undefined && this.waitsForLimit(turn, out.retryAt, out.tools)) {
        // The turn is over (T73.2). A normal answer, not an `error`: it is spoken, and every client shows it.
        const said = limitWaitText(out.retryAt);
        this.live(turn, finalText ? `\n\n${said}` : said);
        this.sendFinal({ type: "assistant_done", id, text: turn.text }, turn);
        this.logAnswer(id, turn.text);
      } else {
        this.sendFinal({
          type: "error",
          id,
          code: "usage_limit",
          message: "usage limit reached",
          ...(out.retryAt !== undefined ? { retryAt: out.retryAt } : {}),
        }, turn);
      }
    } else if (out.status !== "ok" && !cancelled) {
      this.turnFailed(turn, out.error ?? out.status, out.status === "error" ? out.errorKind : undefined);
      if (finalText) this.sendFinal({ type: "assistant_done", id, text: finalText }, turn);
    } else {
      if (out.status === "ok" && !cancelled) {
        this.deps.modelLogin?.turnSucceeded();
        turn.completed = completedRoute(callTier, decision);
      }
      // Cancelled here without the user's "Durdur" (the device session closed under it): a failure for the user.
      this.sendFinal({ type: "assistant_done", id, text: finalText }, turn, { failed: cancelled });
    }
    const doneAt = Date.now();
    // Also an answer without text: the turn is over, and without a line it would read as still running.
    if (out.status === "ok" || (out.status !== "usage_limit" && (finalText || cancelled))) {
      this.logAnswer(id, finalText, cancelled);
    }
    const settled = call.settled;
    this.recordAtSettle(turn, callTier, model, settled, cancelled ? "cancelled" : escalationFailed ? "error" : undefined);
    this.writeTiming(
      turn,
      callTier,
      routeMs,
      doneAt,
      settled.then((o) => ({ sdkDurationMs: o.durationMs, warm: o.warm, queryAgeMs: o.queryAgeMs })),
    );
    const registry = this.deps.registry;
    const device = this.info.device;
    // An unsent turn did not move the conversation: no continuity update, no model turn counted.
    if (!sent) {
      turn.observed = undefined;
      return true;
    }
    const wanderTier = callTier;
    this.track(
      Promise.all(attemptsSettled).then((all) => this.noteWandering(turn, decision, wanderTier, all.some((o) => o.status === "tool_cap"))),
    );
    let lastStatus: AttemptOutcome["status"] | undefined;
    this.learnAtSettle(
      turn,
      decision,
      Promise.all(attemptsSettled).then((all) => (lastStatus = all[all.length - 1]?.status)),
      () => !cancelled && !escalationFailed && out.status === "ok" && lastStatus === "ok",
    );
    this.track(
      settled.then(async (o) => {
        // The size of a conversation left meanwhile (T88.6) says nothing about the new one.
        const left = turn.left === true || registry?.live(device) !== session;
        if (registry && !dropped) await registry.turnEnded(device);
        // Context size of the live conversation = input of the turn's last model call (docs/06
        // §Trigger). `inputTokens` sums every call of the turn; it is only the upper bound used
        // when the provider reports no per-call size.
        this.deps.maintenance?.modelTurnEnded(device, {
          ...(left ? {} : { contextTokens: o.contextTokens ?? o.inputTokens }),
          ...(o.status === "usage_limit" ? { usageLimited: true, ...(o.retryAt !== undefined ? { retryAt: o.retryAt } : {}) } : {}),
        });
      }),
    );
    return true;
  }

  /** Submits one attempt; "busy" (another socket of this device runs one) or "closed" (the session is gone). */
  private attempt(
    turn: ActiveTurn,
    session: ProviderSession,
    o: { text: string; model: string; tier: ModelTier; escalatable: boolean },
  ):
    | { done: Promise<AttemptOutcome>; settled: Promise<AttemptOutcome>; sent: Promise<boolean>; escalate: () => boolean }
    | "busy"
    | "closed" {
    let buffer = "";
    let handle: AttemptHandle;
    try {
      handle = session.runAttempt({
        text: o.text,
        model: o.model,
        canUseTool: this.gate(turn, this.deps.tierServices?.[o.tier], o.tier),
        signal: turn.abort.signal,
        turnId: turn.id,
        callbacks: {
          onDelta: (chunk) => {
            if (o.escalatable) buffer += chunk;
            else this.live(turn, chunk);
          },
          onToolResult: (toolUseId, name, isError, errorText) => {
            this.toolFinished(turn.id, name, isError);
            turn.wakeCalls?.delete(toolUseId);
            this.noteService(turn, name);
            this.observeResult(turn, toolUseId, isError);
            this.noteModelResult(turn, toolUseId, name, isError, errorText);
            this.rememberResult(turn, toolUseId, isError);
            this.repeatResult(turn, toolUseId, isError, errorText);
          },
        },
      });
    } catch (err) {
      if (err instanceof SessionBusyError) return "busy";
      if (err instanceof SessionClosedError) return "closed";
      throw err;
    }
    let escalate = false;
    const done = handle.done.then((out) => {
      if (o.escalatable) {
        // Buffered tier-1 text is shown only when the model did not hand the turn on.
        escalate = buffer.includes(ESCALATION_MARKER) && out.status === "ok" && !turn.abort.signal.aborted;
        // A cancelled attempt (also one the provider cancelled, without a user
        // abort) shows nothing: turn.cancelled is set only after `done`, too late
        // to stop the speech stream from sending these sentences.
        if (!escalate && out.status !== "usage_limit" && out.status !== "cancelled") {
          const clean = buffer.split(ESCALATION_MARKER).join("").trim();
          if (clean) this.live(turn, clean);
        }
      }
      return out;
    });
    return { done, settled: handle.settled, sent: handle.sent, escalate: () => escalate };
  }

  /** Usage is final only at `settled` (07 §Turn boundaries). `outcome` undefined = from the status. */
  private recordAtSettle(turn: ActiveTurn, tier: ModelTier, model: string, settled: Promise<AttemptOutcome>, outcome?: UsageOutcome): void {
    this.track(
      settled.then((o) => {
        const u: UsageOutcome = outcome ?? (o.status === "ok" ? "done" : o.status === "cancelled" ? "cancelled" : "error");
        this.recordModelUsage(turn, tier, o.model || model, o, u);
      }),
    );
  }

  private recordModelUsage(turn: ActiveTurn, tier: ModelTier, model: string, r: TurnResult, outcome: UsageOutcome): void {
    const tools: string[] = [];
    const services = new Set<string>();
    for (const full of r.tools ?? []) {
      const ident = this.deps.policy.levelFor(full).identity;
      tools.push(ident.tool);
      if (ident.service) services.add(ident.service);
    }
    this.recordUsage({
      turnId: turn.id,
      sessionId: this.info.sessionId,
      tier,
      model,
      inputTokens: r.inputTokens,
      outputTokens: r.outputTokens,
      cacheReadTokens: r.cacheReadTokens,
      cacheWriteTokens: r.cacheWriteTokens,
      durationMs: r.durationMs,
      costUsd: r.costUsd,
      services: [...services],
      tools,
      outcome,
    });
  }

  private recordUsage(u: UsageRecord): void {
    void this.slog.append({
      kind: "usage",
      id: u.turnId,
      tier: u.tier,
      model: u.model,
      inputTokens: u.inputTokens,
      outputTokens: u.outputTokens,
      cacheReadTokens: u.cacheReadTokens,
      cacheWriteTokens: u.cacheWriteTokens,
      durationMs: u.durationMs,
      costUsd: u.costUsd,
      outcome: u.outcome,
    });
    try {
      this.deps.router.onUsage?.(u);
    } catch (err) {
      this.deps.logger.warn(`[shadow-core] router.onUsage failed: ${(err as Error).message}`);
    }
  }

  /** Emits the `tool` done/error frame and logs the result. */
  private toolFinished(id: string, full: string | undefined, isError: boolean): void {
    this.emit({ type: "tool", id, name: this.displayName(full), status: isError ? "error" : "done" });
    void this.slog.append({ kind: "tool_result", id, tool: full ?? "unknown", status: isError ? "error" : "done" });
  }

  /** Tool name shown to the client: service-relative (e.g. `intent__HassTurnOff`). */
  private displayName(full: string | undefined): string {
    if (!full) return "unknown";
    return this.deps.policy.levelFor(full).identity.tool;
  }

  /**
   * The provider-neutral permission callback for one model call. `services`
   * (persistent mode, router.yaml `tierN.services`): tools of any other
   * service are denied ("not available in this mode") without asking.
   */
  gate(turn: ActiveTurn, services?: readonly string[], tier?: Tier): PermissionCallback & { readonly turnId: string } {
    // `turnId`: a per-turn gate tells the gateway which turn its calls belong to
    // (legacy runner; `GatewayGate.turnId`), for turn dev-notes such as `unknown_tool`;
    // `turnCommand`: that turn's command, copied into such a note (T69; never logged).
    // `origin`: who makes the calls, for the PC action log (docs/11 D9).
    const seen = turn.observed?.pc;
    const learnsPc = this.deps.learning?.pc !== undefined;
    const origin: ToolCallOrigin = {
      device: this.info.device,
      sessionId: this.info.sessionId,
      turnId: turn.id,
      ...(tier !== undefined ? { tier } : {}),
      replied: () => this.replied(turn),
      tell: (text) => this.tell(text),
      pcRefused: (call) => void (turn.pcRefused ??= []).push(call),
      pcRan: (call) => {
        turn.pcRefused = settleRefused(turn.pcRefused, call);
        seen?.ran.push({ tool: call.tool, rowId: call.rowId });
        if (learnsPc) (turn.pcTargets ??= []).push({ name: `pc:${call.rowId}` });
      },
      expectedResult: (toolUseID) => void (turn.expectedUseIds ??= new Set()).add(toolUseID),
      ...(seen ? { toolCall: (toolUseID: string) => void seen.uses.add(toolUseID) } : {}),
    };
    const gate = async (toolName: string, input: Record<string, unknown>, opts: GateCallOptions): Promise<PermissionDecision> => {
      this.countToolCall(turn, toolName);
      // A second gate pass for the same tool use id (the light → switch retry, T70) replaces the first
      // one's decision: its allow, pending repeat-guard entry and "Evet, hep bu" offer must not apply to
      // the result the retry returns.
      turn.allowedUseIds.delete(opts.toolUseID);
      turn.repeats.forget(opts.toolUseID);
      turn.remembers?.delete(opts.toolUseID);
      // T70.1: the user's card approval of the light call covers exactly its switch retry, once.
      const approved = turn.cardApproved?.get(opts.toolUseID);
      turn.cardApproved?.delete(opts.toolUseID);
      const carried =
        opts.switchRetry === true &&
        approved !== undefined &&
        approved.toolName === toolName &&
        isSwitchRetryOf(this.deps.policy.levelFor(toolName).identity.tool, approved.input, input);
      // Order: tier service, then the repeated-error stop (before `authorize`, so a blocked call never opens a card).
      let r = services && !this.inTierServices(toolName, services)
        ? this.denyOutsideTier(turn, toolName, input)
        : turn.repeats.isBlocked(toolName, input)
          ? this.denyRepeated(turn, toolName, input)
          : await this.authorize(turn, toolName, input, opts.signal, opts.confirm ? "confirm" : undefined, undefined, opts.summary, carried);
      // Parallel calls: the class may have been blocked while this call waited in `authorize`
      // (live-context read, confirm card); it is still not sent.
      if (r.allowed && turn.repeats.isBlocked(toolName, input)) r = this.denyRepeated(turn, toolName, input);
      this.observeCall(turn, toolName, input, opts.toolUseID, r.allowed, r.level, "gate" in r ? r.gate : undefined);
      if (r.allowed) turn.allowedUseIds.add(opts.toolUseID);
      if (r.allowed && r.level !== "read") {
        const { service, tool } = this.deps.policy.levelFor(toolName).identity;
        if (service === WAKE_SERVICE && tool === WAKE_TOOL) (turn.wakeCalls ??= new Set()).add(opts.toolUseID);
      }
      if (r.allowed) turn.repeats.noteAllowed(opts.toolUseID, toolName, input);
      if (r.allowed && r.remember) (turn.remembers ??= new Map()).set(opts.toolUseID, r.remember);
      if (r.allowed && r.confirmed && opts.switchRetry !== true) (turn.cardApproved ??= new Map()).set(opts.toolUseID, { toolName, input });
      return r.allowed
        ? { behavior: "allow", updatedInput: input, toolUseID: opts.toolUseID }
        : {
            behavior: "deny",
            message: DENY_MESSAGES[r.reason],
            toolUseID: opts.toolUseID,
            // A card closed by a cancel is no user decision (docs/11 D9 logs only real answers).
            reason: "cancelled" in r && r.cancelled ? "cancelled" : r.reason,
          };
    };
    return Object.assign(gate, { turnId: turn.id, origin, turnCommand: turnCommand(turn) });
  }

  private inTierServices(toolName: string, services: readonly string[]): boolean {
    const service = this.deps.policy.levelFor(toolName).identity.service;
    return service !== undefined && services.includes(service);
  }

  /** Same records as a gate denial, for a tool of a service outside the current tier. */
  private denyOutsideTier(turn: ActiveTurn, toolName: string, input: Record<string, unknown>): { allowed: false; reason: GateDeny; level: "deny" } {
    const { identity } = this.deps.policy.levelFor(toolName, input);
    const id = turn.id;
    void this.slog.append({ kind: "tool_call", id, tool: identity.full, level: "deny", reason: "tier_service", input });
    this.emit({ type: "tool", id, name: identity.tool, status: "denied" });
    void this.slog.append({ kind: "permission", id, tool: identity.full, decision: "deny", level: "deny" });
    this.deps.logger.info(`[shadow-core] denied ${identity.full} (not in this tier's services)`);
    this.note({
      kind: "missing_capability",
      reason: "tier_service",
      tool: identity.tool,
      ...(identity.service !== undefined ? { service: identity.service } : {}),
      turnId: id,
    }, turn);
    return { allowed: false, reason: "tier_service", level: "deny" };
  }

  /**
   * Deny records for a call of an argument class that already failed twice the
   * same way in this turn (docs/14 Decision 10). The call is not sent.
   */
  private denyRepeated(turn: ActiveTurn, toolName: string, input: Record<string, unknown>): { allowed: false; reason: GateDeny; level: "deny" } {
    const { identity } = this.deps.policy.levelFor(toolName, input);
    const id = turn.id;
    void this.slog.append({ kind: "tool_call", id, tool: identity.full, level: "deny", reason: "repeated_error", input });
    this.emit({ type: "tool", id, name: identity.tool, status: "denied" });
    void this.slog.append({ kind: "permission", id, tool: identity.full, decision: "deny", level: "deny" });
    this.deps.logger.info(`[shadow-core] denied ${identity.full} (repeated_error: same failure twice in this turn)`);
    return { allowed: false, reason: "repeated_error", level: "deny" };
  }

  /**
   * The permission gate, shared by model tool calls (via `gate`) and tier-0
   * direct calls. `minLevel` (router.yaml rule `permission`) can only raise
   * the services.yaml level, never lower it; nor can the write gate
   * (`writeGate`, docs/14), which runs last. `provenance`: tier 0's hint
   * that the target came from the user's words. `summary`: the tool's own
   * confirmation text (docs/11 D4), shown and spoken instead of the generated one.
   * `carried` (T70.1): the call is the light → switch retry of a call the user
   * approved on a card; a `confirm` level is then allowed without a new card.
   * It changes nothing else: cancel, `deny`, read-only and every other refusal
   * come first; a `read` / `write` level is allowed as always.
   */
  private async authorize(
    turn: ActiveTurn,
    toolName: string,
    input: Record<string, unknown>,
    signal: AbortSignal,
    minLevel?: PermissionLevel,
    provenance?: TargetProvenanceHint,
    summary?: string,
    carried?: boolean,
  ): Promise<AuthorizeResult> {
    const decision = this.deps.policy.levelFor(toolName, input);
    const { identity } = decision;
    if (identity.service === LEARNABLE_SERVICE && decision.level !== "read" && turn.homeTargets.length < MAX_HOME_TARGETS) {
      turn.homeTargets.push(callTarget(input));
    }
    let level = decision.level;
    let reason = decision.reason;
    if (minLevel && level !== "deny" && LEVEL_RANK[minLevel] > LEVEL_RANK[level]) {
      level = minLevel;
      reason = `${reason}+route:${minLevel}`;
    }
    // Not consulted when the call is denied anyway (cancelled, read-only): no live-context read for nothing.
    const gate =
      (level === "write" || level === "confirm") && !turn.abort.signal.aborted && !signal.aborted && !this.deps.policy.options.readOnly
        ? await this.writeGate(turn, identity, input, level, provenance, signal)
        : undefined;
    if (gate) {
      level = "confirm";
      reason = `${reason}+gate:${gate}`;
    }
    const carry = carried === true && level === "confirm";
    if (carry) reason = `${reason}+carried:switch_retry`;
    const tool = identity.tool;
    const id = turn.id;
    void this.slog.append({ kind: "tool_call", id, tool: identity.full, level, reason, input });

    const deny = (why: DenyReason, by?: string, requestId?: string): AuthorizeResult => {
      this.emit({ type: "tool", id, name: tool, status: "denied" });
      void this.slog.append({
        kind: "permission",
        id,
        tool: identity.full,
        decision: "deny",
        level,
        ...(by ? { by } : {}),
        ...(requestId ? { requestId } : {}),
        ...(gate ? { gate } : {}),
      });
      this.deps.logger.info(`[shadow-core] denied ${identity.full} (${reason}${by ? `, by ${by}` : ""})`);
      return { allowed: false, reason: why, level, ...(gate ? { gate } : {}) };
    };
    const allow = (by?: string, requestId?: string): AuthorizeResult => {
      this.emit({ type: "tool", id, name: tool, status: "started" });
      void this.slog.append({
        kind: "permission",
        id,
        tool: identity.full,
        decision: "allow",
        level,
        ...(by ? { by } : {}),
        ...(requestId ? { requestId } : {}),
        ...(gate ? { gate } : {}),
      });
      if (level !== "read") {
        turn.wrote = true;
        this.deps.logger.info(
          `[shadow-core] ${level} tool ${identity.full} allowed for device ${this.info.device}${by ? ` (by ${by})` : ""}`,
        );
      }
      return { allowed: true, level, ...(gate ? { gate } : {}) };
    };

    // `signal`: this call's own abort (the model's tool call), which may fire while the gate read the live context.
    if (turn.abort.signal.aborted || signal.aborted) return deny("cancelled");
    if (level === "deny") {
      // A services.yaml `deny` rule (T27): turned off on purpose, so no "missing capability" note.
      if (!identity.builtin) return deny("tool_off");
      // Tool name only (the SDK's own guard denies most built-ins before they get here).
      this.note({ kind: "missing_capability", reason: "builtin", tool, turnId: id }, turn);
      return deny("builtin");
    }
    if (this.deps.policy.options.readOnly && level !== "read") return deny("read_only");
    if (level === "read" || level === "write") return allow();

    // confirm; the light call's card approval covers its switch retry (T70.1)
    if (carry) return allow("carried");
    const offer = gate === "unknown_target" ? await this.rememberOffer(turn, identity, input, signal) : undefined;
    if (turn.abort.signal.aborted || signal.aborted) return deny("cancelled");
    const { request, result } = this.broker.open(id, tool, summarizeToolCall(identity, input, gate, summary));
    if (offer) this.offers.set(request.requestId, offer);
    const onAbort = () => this.broker.resolve(request.requestId, false, "cancel");
    signal.addEventListener("abort", onAbort, { once: true });
    this.emit({ type: "state", state: "awaiting_confirm" });
    const card: ConfirmFrame = {
      type: "confirm_request",
      requestId: request.requestId,
      id,
      tool,
      summary: request.summary,
      expiresAt: request.expiresAt,
      ...(offer ? { remember: { spoken: offer.spoken, target: offer.target.name } } : {}),
    };
    this.cards.set(request.requestId, card);
    this.emit(card);
    this.speakConfirm(turn, identity, input, offer, summary !== undefined && summary.trim() !== "" ? request.summary : undefined);
    const res = await result;
    this.offers.delete(request.requestId);
    signal.removeEventListener("abort", onAbort);
    if (res.approved) {
      const allowed = allow(res.by, request.requestId);
      if (!allowed.allowed) return allowed;
      return { ...allowed, confirmed: true, ...(offer?.accepted ? { remember: offer } : {}) };
    }
    const denied = deny(res.by === "timeout" ? "timeout" : "declined", res.by, request.requestId);
    return res.by === "cancel" && !denied.allowed ? { ...denied, cancelled: true } : denied;
  }

  /**
   * The "Evet, hep bu" offer for a call the gate raised for an unknown target
   * (docs/14 Decision 7), or undefined. Made only when the call has one
   * `name` target (no `floor`), exactly one distinct unresolved tier-0 name is
   * in the window (the current utterance included), and the call reaches
   * exactly one entity of the gate's live context (its fingerprint is what is
   * stored). Never in a question turn: the caller passes `unknown_target` only.
   * A key is never invented: without an unresolved slot there is no offer.
   */
  private async rememberOffer(turn: ActiveTurn, identity: ToolIdentity, input: Record<string, unknown>, signal: AbortSignal): Promise<RememberOffer | undefined> {
    if (!this.deps.names || identity.service === undefined || turn.question) return undefined;
    const name = input.name;
    const area = input.area;
    if (typeof name !== "string" || input.floor !== undefined || (area !== undefined && typeof area !== "string")) return undefined;
    const domains = callDomains(input.domain);
    if (domains === null) return undefined;
    const unresolved = new Map<string, string>();
    for (const u of this.utterances) {
      if (u.unresolvedName === undefined) continue;
      const k = nameKeys(u.unresolvedName)[0];
      if (k !== undefined) unresolved.set(k, u.unresolvedName);
    }
    if (unresolved.size !== 1) return undefined;
    const spoken = [...unresolved.values()][0] as string;
    // The gate's cached read (already made for this call's rule-4 check).
    const snapshot = await untilAborted(this.gateSnapshot(turn, identity.service), signal);
    if (!snapshot) return undefined;
    const owners = snapshot.filter(
      (e) =>
        e.names.some((x) => foldKey(x) === foldKey(name)) &&
        (area === undefined || e.areas.some((a) => foldKey(a) === foldKey(area))) &&
        (domains === undefined || domains.includes(e.domain)),
    );
    if (owners.length !== 1) return undefined;
    const target = fingerprintOf(owners[0] as LiveEntity);
    // The stored fingerprint must name this one entity: another entity with the same canonical name,
    // domain and areas (reached here through an alias) would make the entry unusable, so no offer.
    if (verifyTarget(target, snapshot).status !== "present") return undefined;
    return { spoken, keys: nameKeys(spoken), target, accepted: false };
  }

  /**
   * A model tool result for the repeated-error stop. Results of a cancelled
   * turn are not counted (docs/14 Decision 10); the guard ignores calls the
   * gate did not allow.
   */
  private repeatResult(turn: ActiveTurn, toolUseId: string, isError: boolean, errorText?: string): void {
    if (turn.abort.signal.aborted) return;
    turn.repeats.recordResult(toolUseId, isError, errorText);
  }

  /**
   * A model tool result: an accepted "Evet, hep bu" offer of that call is
   * stored only when the call succeeded (no `isError`) and the turn was not
   * cancelled meanwhile (docs/14 Decision 7). Off the turn path.
   */
  private rememberResult(turn: ActiveTurn, toolUseId: string, isError: boolean): void {
    const offer = turn.remembers?.get(toolUseId);
    if (!offer) return;
    turn.remembers?.delete(toolUseId);
    const names = this.deps.names;
    if (isError || turn.abort.signal.aborted || !names) return;
    this.track(
      names.add({ spoken: offer.spoken, keys: offer.keys, target: offer.target }).then((r) => {
        if (r.ok) {
          const replaced = r.replaced.length > 0 ? ` (replaces ${r.replaced.join(", ")})` : "";
          this.deps.logger.info(`[shadow-core] confirmed name ${r.entry.id} stored for device ${this.info.device}${replaced}`);
        } else {
          this.deps.logger.warn(`[shadow-core] confirmed name not stored: ${r.reason}`);
        }
      }),
    );
  }

  /**
   * The write gate (docs/14 Decisions 2-4, decisions 9 and 10) for one `write` / `confirm` call of
   * a `target_check` service: why it must ask, or undefined. Only ever raises.
   *
   *   question turn             -> `question_turn` (tier 0 included, whatever its hint)
   *   `confirm` call            -> asks anyway (provenance decides the T4.4b offer only)
   *   tier-0 provenance hint    -> nothing (no text match, no HA read: clear commands stay fast)
   *   target not the user's     -> `unknown_target`; a rule-4 miss without a
   *                                snapshot reads the live context once per turn
   *                                (a failed read leaves the target unknown)
   *   `name` said, but inside a longer phrase (T4.9)
   *                             -> the same read; the match must fit the user's whole
   *                                name phrase ("salon lambası 2" said, "Salon Lambası"
   *                                called -> `unknown_target`); a failed read keeps the match
   *   call with a `name` (T4.8 name only, T4.13 also with `domain` / `device_class`)
   *                             -> the same read, always; `sensitive_target` when the name
   *                                (narrowed by `area` / `domain`) reaches a sensitive
   *                                entity (`gateSensitive`), even when the user named it;
   *                                `unverified_target` when the read fails or the name
   *                                reaches no entity or several
   *
   * The Core's own `vacuum` tool (T94) has its own reading of the user's words
   * (`vacuumGate`, docs/14 decision 15), on tier 0 too. So has the series list (T35.2,
   * `seriesGate`), which looks at the current utterance alone.
   *
   * Live-context reads happen on the model path (and for `vacuum`) only and share the per-turn cache.
   */
  private async writeGate(
    turn: ActiveTurn,
    identity: ToolIdentity,
    input: Record<string, unknown>,
    level: "write" | "confirm",
    provenance: TargetProvenanceHint | undefined,
    signal: AbortSignal,
  ): Promise<GateRaise | undefined> {
    if (!this.deps.policy.targetChecked(identity)) return undefined;
    if (turn.question) return "question_turn";
    if (level === "confirm" || provenance !== undefined) return undefined;
    const window = this.utterances.map((u) => u.text);
    if (identity.service === SERIES_SERVICE) return seriesGate(identity.tool, input, window.at(-1) ?? "");
    if (identity.service === VACUUM_SERVICE) {
      // T94: its targets are Home Assistant's; a target with a deny name word always asks (decision 9).
      const home = await untilAborted(this.gateSnapshot(turn, LEARNABLE_SERVICE), signal);
      const raise = vacuumGate(input, window, home);
      if (raise || !home) return raise;
      const pick = pickVacuum(home, input.name as string | undefined);
      return pick.status === "ok" && !this.gateNameAllowed(pick.entity) ? "sensitive_target" : undefined;
    }
    // Device words per domain (router.yaml `learning.keywords`, also with learning off): broad calls and area + keyword matches.
    const opts = { domainWords: this.gateDomainWords };
    let p = targetProvenance(input, window, undefined, undefined, opts);
    const named = isNamedCall(input);
    const recheck = (p.status === "unknown" && p.needsSnapshot) || (p.status === "known" && p.via === "text" && nameMatchNeedsSnapshot(input, window));
    if (!recheck && !named) return p.status === "unknown" ? "unknown_target" : undefined;
    const snapshot = identity.service !== undefined ? await untilAborted(this.gateSnapshot(turn, identity.service), signal) : undefined;
    if (snapshot && recheck) {
      // Rule 5: only active confirmed names whose fingerprint is present exactly once in this snapshot
      // (the same check tier 0 makes): a missing device is never reached through its old name. HA names
      // and aliases always win (Decision 6, as on tier 0): an entry with a key that is now the folded
      // name or alias of any entity (any domain) is not used, so those words never vouch for the old target.
      const store = this.deps.names;
      const haNames = new Set(snapshot.flatMap((e) => e.names.map(foldKey)));
      const names = store
        ? (await store.list()).filter((n) => store.verify(n, snapshot).status === "present" && !n.keys.some((k) => haNames.has(foldKey(k))))
        : undefined;
      p = targetProvenance(input, window, snapshot, names, opts);
    }
    // An unknown target keeps its reason (and the "Evet, hep bu" rules of Decision 7).
    if (p.status === "unknown") return "unknown_target";
    if (!named) return undefined;
    if (!snapshot) return "unverified_target";
    const target = namedTarget(input, snapshot, (e) => this.gateSensitive(identity, e));
    return target === "sensitive" ? "sensitive_target" : target === "unresolved" ? "unverified_target" : undefined;
  }

  /**
   * Decisions 9 and 14 (T4.8, T4.13): an entity a write with a `name` must always ask for, whatever the
   * provenance: its `domain` / `device_class` hit the service's `confirm_inputs` (a lock,
   * a cover, a door ...), it is a switch without positive plug evidence (tier 0's
   * `staticSwitchTarget`), or a name, alias or area holds a deny name word (tier 0's
   * deny filter, same words). Fans, media players etc. are not raised here.
   */
  private gateSensitive(identity: ToolIdentity, entity: LiveEntity): boolean {
    const deviceClass = entity.attributes.device_class;
    const kind = { domain: entity.domain, ...(typeof deviceClass === "string" ? { device_class: deviceClass } : {}) };
    if (this.deps.policy.confirmInputHit(identity, kind) !== undefined) return true;
    if (entity.domain === "switch" && !staticSwitchTarget(entity)) return true;
    return !this.gateNameAllowed(entity);
  }

  /** The write gate's live context for `service`, read at most once per turn (cached, failures included). */
  private gateSnapshot(turn: ActiveTurn, service: string): Promise<readonly LiveEntity[] | undefined> {
    turn.gateSnapshots ??= new Map();
    let p = turn.gateSnapshots.get(service);
    if (!p) {
      p = this.readGateSnapshot(turn, service);
      turn.gateSnapshots.set(service, p);
    }
    return p;
  }

  private async readGateSnapshot(turn: ActiveTurn, service: string): Promise<readonly LiveEntity[] | undefined> {
    const client = this.deps.direct;
    const policy = this.deps.policy;
    // Same ceiling as the learner's read: only through the direct client and only while the live context is a `read` tool.
    if (!client || !policy.serviceNames.includes(service)) return undefined;
    if (policy.levelFor(`mcp__${service}__${LIVE_CONTEXT_TOOL}`).level !== "read") return undefined;
    try {
      const ctx = await client.callTool(service, LIVE_CONTEXT_TOOL, {}, turn.abort.signal);
      if (ctx.isError) throw new Error("tool error");
      const entities = parseLiveContext(ctx.text);
      // A valid snapshot has at least one entity (docs/14 Decision 6).
      if (entities.length === 0) throw new Error("empty");
      // The missing clock of the confirmed names: an unfiltered read (no arguments); never rejects.
      void this.deps.names?.sweep(entities);
      return entities;
    } catch {
      if (!turn.abort.signal.aborted) this.deps.logger.info(`[shadow-core] write gate: live context of ${service} not usable; target stays unknown`);
      return undefined;
    }
  }

  private onConfirmResolved(req: ConfirmRequest, res: ConfirmResolution): void {
    const by = res.by === "cancel" ? "button" : res.by; // see ConfirmResolution
    this.cards.delete(req.requestId);
    this.emit({ type: "confirm_resolved", requestId: req.requestId, approved: res.approved, by });
    // Back to thinking unless another confirmation is still waiting.
    if (this.turn && this.broker.size === 0) this.emit({ type: "state", state: "thinking" });
  }

  /**
   * The full stop: stops the running turn, denies pending confirms, stops speech calls, and raises to
   * the inbox what no socket got (T79.3). A lost socket goes through `drop()` instead.
   * Idempotent: every caller gets the same promise, settled once all records are written.
   * `wakeTells`: the turn's open `pc_wake` call reports its own outcome, so no failure notice.
   */
  close(reason: string, wakeTells = false): Promise<void> {
    this.closing ??= this.doClose(reason, wakeTells).finally(this.markEnded);
    return this.closing;
  }

  private async doClose(reason: string, wakeTells: boolean): Promise<void> {
    this.clearDetachTimers();
    this.takePcOffer();
    const raised = this.raiseUndelivered(wakeTells);
    this.detachNotifications?.();
    this.broker.cancelAll();
    this.closed = true;
    this.turn?.abort.abort();
    this.side.abort();
    for (const a of this.transcribing.values()) a.abort();
    // Let the aborted turn write its final records before session_end.
    if (this.turnDone) await this.turnDone.catch(() => {});
    this.judgeRun(this.learnedRun, (run) => judgeSilence(run, Date.now()));
    this.releaseRuns();
    // Tails (usage at `settled`, timing) normally end within milliseconds of a cancel; never wait long.
    if (this.tails.size > 0) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        Promise.allSettled([...this.tails]),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, TAIL_WAIT_MS);
          timer.unref?.();
        }),
      ]);
      clearTimeout(timer);
    }
    await raised;
    await this.slog.append({ kind: "session_end", reason });
    await this.slog.flush();
  }
}

/** The inbox item of a request whose socket was lost; no text of the question or the answer (T82.1), only the turn's id to find it (T88.4). `lost`: the answer is not in the history. */
function handoverNotice(what: "answer" | "empty" | "failed" | "lost", wrote: boolean, turnId?: string): RaiseInput {
  const base = { source: HANDOVER_NOTICE.source, urgency: "normal" } as const;
  if (what === "answer") return { ...base, title: HANDOVER_NOTICE.answerTitle, ...(turnId !== undefined ? { turnId } : {}) };
  if (what === "empty") return { ...base, title: HANDOVER_NOTICE.noTextTitle };
  const body = what === "lost" ? HANDOVER_NOTICE.lostBody : HANDOVER_NOTICE.failedBody;
  return { ...base, title: HANDOVER_NOTICE.failedTitle, body: body + (wrote ? HANDOVER_NOTICE.wrote : "") };
}

/** Folded comparison form of a name or area (as tier 0 and the write gate compare them). */
const foldKey = (s: string) => fold(cleanTurkish(s));

/** T75: the device a home call names, folded for comparison. */
function callTarget(input: Record<string, unknown>): CallTarget {
  const key = (v: unknown) => (typeof v === "string" && v.trim() !== "" ? foldKey(v) : undefined);
  const name = key(input["name"]);
  const area = key(input["area"]);
  return { ...(name !== undefined ? { name } : {}), ...(area !== undefined ? { area } : {}) };
}

/**
 * The spoken form of a confirm card (docs/14 Decision 11): short Turkish, no
 * argument list. The target is the call's `name` (else `area`) when it is a
 * string; a "Evet, hep bu" offer is named too.
 */
export function spokenConfirmSummary(
  identity: Pick<ToolIdentity, "tool">,
  input: Record<string, unknown>,
  remember?: { spoken: string; target: string },
): string {
  const raw = typeof input["name"] === "string" ? input["name"] : typeof input["area"] === "string" ? input["area"] : "";
  const target = raw.trim().slice(0, 60);
  const ask = `Onay gerekiyor: ${target ? `${target}, ` : ""}${identity.tool} çalıştırılsın mı?`;
  if (!remember) return ask;
  return `${ask} İstersen "Evet, hep bu" de; "${remember.spoken}" bundan sonra ${remember.target} olur.`;
}

/** `domain` of an HA intent call: undefined when absent, null when malformed. */
function callDomains(v: unknown): string[] | undefined | null {
  if (v === undefined) return undefined;
  const list = typeof v === "string" ? [v] : Array.isArray(v) ? v : undefined;
  if (!list || list.length === 0 || !list.every((d) => typeof d === "string" && d.trim() !== "")) return null;
  return (list as string[]).map((d) => d.trim());
}

/** One `names` item: the entry without its match keys or creation time. */
function nameInfo(e: ConfirmedName): ConfirmedNameInfo {
  return {
    id: e.id,
    spoken: e.spoken,
    target: { name: e.target.name, domain: e.target.domain, areas: [...e.target.areas] },
    status: e.status,
    missingSince: e.missingSince,
    lastUsedAt: e.lastUsedAt,
    uses: e.uses,
  };
}

/** The `memory` frame (docs/06 §Protocol) from a store snapshot: ids and texts only, no keywords or provenance. */
export function memoryFrame(id: string, snap: MemorySnapshot): MemoryFrame {
  return {
    type: "memory",
    id,
    brief: { chars: snap.brief.chars, budget: snap.brief.budget, entries: snap.brief.entries.map((e) => ({ id: e.id, text: e.text })) },
    topics: snap.topics.map((t) => ({
      topic: t.topic,
      title: t.title,
      chars: t.chars,
      entries: t.entries.map((e) => ({ id: e.id, text: e.text, updatedAt: e.updatedAt })),
    })),
    warnings: snap.warnings.map((w) => (w.topic ? { code: w.code, topic: w.topic } : { code: w.code })),
  };
}

// ---------------------------------------------------------------------------
// Development tab (T7.w.4b; docs/08 §T7.w.4, docs/02 §Development)

/** Where the tab's items come from; each source is optional (learning off = no rules). */
export interface DevelopmentSources {
  rules?: Pick<LearnedRuleStore, "list" | "activate" | "reject" | "remove">;
  /** The learned PC rules (T37), listed and handled like `rules`; absent (CORE_PC_LEARNING off) = not shown. */
  pcRules?: Pick<LearnedRuleStore, "list" | "activate" | "reject" | "remove">;
  /** `dev-notes/tools.json` (MCP gateway's tool lists). */
  toolNotes?: Pick<DevNotes, "read" | "setStatus" | "setStatusAll">;
  /** `dev-notes/turns.json` (T7.w.3); `setCause` (T28.3) absent = the cause actions answer `not_allowed`. */
  turnNotes?: Pick<TurnNotes, "read" | "setStatus"> & Partial<Pick<TurnNotes, "setCause">>;
  /** HA alert urgency suggestions (T7.w.11.10): `kind: "ha_urgency"` items with `accept` / `ignore`. */
  haUrgency?: Pick<HaUrgencyStore, "suggestions" | "accept" | "dismiss">;
  /** CORE_DEV_DEVICES: devices that may `add_rule` / `remove_rule`; empty = nobody (fail closed). */
  managers: readonly string[];
  logger: Logger;
  /** Called with the items after each `view()` (the suggestions card, docs/19 D13). */
  onView?: (items: readonly DevItem[], complete: boolean) => void;
  /** Delay that coalesces `changed()` calls into one recount. Default DEV_RECOUNT_MS. */
  recountMs?: number;
}

export type DevActResult = { ok: true } | { ok: false; code: Extract<ErrorCode, "unknown_item" | "not_allowed" | "internal">; message: string };

/** Device names `LearnedRuleStore.activate()` / `remove()` store as `activatedBy` / `removedBy` (its NAME_RE). */
const ACTIVATING_DEVICE_RE = /^[A-Za-z0-9_.-]{1,128}$/;

/** `changed()` calls within this many ms cause one recount (and at most one `dev_count`). */
export const DEV_RECOUNT_MS = 500;

/** Learned-rule statuses the tab lists (observing, rejected and blocked entries are not shown). */
const LISTED_RULE_STATUSES: ReadonlySet<string> = new Set(["candidate", "active", "suspended"]);
const RULE_MESSAGES: Record<string, string> = {
  candidate: "öğrenilen kural adayı: onay bekliyor",
  active: "öğrenilen kural etkin",
  suspended: "öğrenilen kural askıya alındı",
};

/**
 * Opaque item ids: `r-<rule id>`, `t-<hash>` (tools.json), `n-<hash>` (turns.json), `h-<hash>` (HA urgency
 * suggestion). The hash is of the note's key; for a suggestion of its type key and direction, so an id
 * never stands for the opposite suggestion.
 */
const ruleItemId = (id: string) => `r-${id}`;
const noteItemId = (prefix: "t" | "n" | "h", key: string) => `${prefix}-${createHash("sha256").update(key).digest("hex").slice(0, 16)}`;
const urgencyItemId = (s: Pick<UrgencySuggestion, "type" | "direction">) => noteItemId("h", `${s.type}\u0000${s.direction}`);

/** The suggestion as a Development note (`kind: "ha_urgency"`, always `open` while listed). */
function urgencyItem(s: UrgencySuggestion): DevItem {
  return {
    itemId: urgencyItemId(s),
    type: "note",
    kind: "ha_urgency",
    status: "open",
    message: s.direction === "urgent" ? `HA uyarı türü “${s.type}” acil sayılsın mı?` : `HA uyarı türü “${s.type}” acil saymayalım mı?`,
    count: s.count,
    firstSeen: s.firstAt,
    lastSeen: s.lastAt,
  };
}

interface NoteLike {
  kind: string;
  message: string;
  count: number;
  firstSeen: string;
  lastSeen: string;
  status?: NoteStatus;
  /** Turn notes only (T69). */
  commands?: readonly { text: string; at: string }[];
  /** `misunderstood` notes only (T28.3). */
  input?: MisunderstoodInput;
  cause?: MisunderstoodCause;
  tier?: number;
  routeRule?: string;
}

/** A tier-0 plan the session builds itself: this refused PC call again (T87, T93); without one, its rule only answers. */
function pcCallPlan(rule: string, call: PcRefusedCall | undefined): DirectPlan {
  return {
    rule,
    service: PC_SERVICE,
    tool: PC_OPEN_RULE_TOOL,
    ...(call ? { pcRetry: call } : {}),
    areaAliases: [],
    domains: [],
    keywords: [],
    reply: "",
    maxItems: 1,
    messages: DEFAULT_DIRECT_MESSAGES,
  };
}

/** T28.3: the final tier and the route of a completed turn (route values as the `wandering` note takes them). */
function completedRoute(tier: NoteTier, decision: RouteDecision): NonNullable<ActiveTurn["completed"]> {
  return { tier, routeSource: decision.source ?? "none", ...(decision.rule !== undefined ? { routeRule: decision.rule } : {}) };
}

/** A turn's command as a turn dev-note takes it (T69): the raw text and the turn start. */
function turnCommand(turn: ActiveTurn): TurnCommand {
  return { text: turn.utterance.text, at: turn.startedAt };
}

function noteItem(itemId: string, n: NoteLike): DevItem {
  return {
    itemId,
    type: "note",
    kind: n.kind,
    status: n.status ?? "open",
    message: n.message,
    count: n.count,
    firstSeen: n.firstSeen,
    lastSeen: n.lastSeen,
    ...(n.commands && n.commands.length > 0 ? { commands: n.commands.map((c) => ({ text: c.text, at: c.at })) } : {}),
    ...(n.kind === "misunderstood" ? misunderstoodFields(n) : {}),
  };
}

/** T28.3: the item fields of a `misunderstood` note; `route` is the rule id (absent without a rule). */
function misunderstoodFields(n: NoteLike): Pick<DevItem, "input" | "cause" | "tier" | "route"> {
  const route = n.routeRule;
  return {
    ...(n.input !== undefined ? { input: n.input } : {}),
    ...(n.cause !== undefined ? { cause: n.cause } : {}),
    ...(n.tier !== undefined ? { tier: n.tier } : {}),
    ...(route !== undefined ? { route } : {}),
  };
}

/**
 * The `tool_added` / `tool_removed` notes of one service and day as one item (T27, kind
 * `tool_changes`): the tool names in `changes`; an action on it applies to every member note.
 */
function toolChangesItem(g: ToolChangeGroup): DevItem {
  return {
    itemId: noteItemId("t", g.key),
    type: "note",
    kind: "tool_changes",
    status: g.status ?? "open",
    message: g.message,
    count: g.count,
    firstSeen: g.firstSeen,
    lastSeen: g.lastSeen,
    changes: { added: [...g.added], removed: [...g.removed] },
  };
}

/** T75: results, rate and review suggestion of a rule in use (or suspended); display only. */
function ruleResults(r: LearnedRuleRecord): Pick<NonNullable<DevItem["rule"]>, "results" | "hitRate" | "lowHitRate"> {
  if (r.status !== "active" && r.status !== "suspended") return {};
  const results = r.results ?? emptyResults();
  const rate = hitRate(results);
  return {
    results: { ...results },
    ...(rate !== undefined ? { hitRate: rate } : {}),
    // A suspended rule already asks for a decision.
    ...(rate !== undefined && rate < LOW_HIT_RATE && r.status === "active" ? { lowHitRate: true as const } : {}),
  };
}

function ruleItem(r: LearnedRuleRecord): DevItem {
  return {
    itemId: ruleItemId(r.id),
    type: "rule",
    kind: "learned_rule",
    status: r.status,
    message: RULE_MESSAGES[r.status] ?? "",
    count: r.observations,
    firstSeen: r.firstSeen,
    lastSeen: r.lastSeen,
    // The rule file has no number range (it is optional in the frame).
    rule: { tokens: [...r.tokens], tool: r.tool, domains: [...r.domains], observations: r.observations, ...ruleResults(r) },
  };
}

/**
 * The Development tab over the learned-rule store and both dev-note files:
 * listing, the four actions, and the badge count (`open` = rule candidates
 * + suspended rules + open notes; active rules are listed, not counted). One instance serves every socket; the
 * count goes to `subscribe()` listeners (the server's `dev_count` broadcast)
 * whenever it changes. Display only: items carry the fields of the files.
 */
export class DevelopmentTab {
  private readonly managers: ReadonlySet<string>;
  private readonly listeners = new Set<(open: number) => void>();
  private lastOpen: number | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** Serializes views so a count is never published out of order. */
  private chain: Promise<unknown> = Promise.resolve();
  private closed = false;

  constructor(private readonly o: DevelopmentSources) {
    this.managers = new Set(o.managers);
  }

  /** Whether `device` may use `add_rule` / `remove_rule` (CORE_DEV_DEVICES; unset = nobody). */
  canManage(device: string): boolean {
    return this.managers.has(device);
  }

  /** Last published badge count; undefined before the first view. */
  get open(): number | undefined {
    return this.lastOpen;
  }

  /** Called with the new count whenever it changes. Returns the unsubscribe function. */
  subscribe(listener: (open: number) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Something the tab lists may have changed: recount soon (coalesced). Never throws. */
  changed(): void {
    if (this.timer || this.closed) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.view().catch((err: unknown) => this.o.logger.warn(`[shadow-core] development count failed: ${(err as Error)?.name ?? "error"}`));
    }, this.o.recountMs ?? DEV_RECOUNT_MS);
    this.timer.unref?.();
  }

  /** Stops pending recounts and drops the listeners (shutdown). */
  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.listeners.clear();
  }

  /** The current items and badge count; publishes the count if it changed. */
  view(): Promise<{ items: DevItem[]; open: number }> {
    const run = this.chain.then(async () => {
      const v = await this.collect();
      this.publish(v.open);
      safe(() => this.o.onView?.(v.items, v.complete), undefined);
      return v;
    });
    this.chain = run.catch(() => {});
    return run;
  }

  /**
   * One action by `device` (from its token). Idempotent: an action whose
   * result is already in place (`add_rule` on an active rule, `ignore` or
   * `remove_rule` on a rejected one, the same note status again) succeeds
   * without a change. `ignore` rejects a candidate or a suspended rule, never
   * an active one; `remove_rule` rejects an active rule only (T7.w.8).
   */
  async act(device: string, itemId: string, action: DevAction): Promise<DevActResult> {
    if (action === "add_rule" && !this.canManage(device)) {
      return { ok: false, code: "not_allowed", message: "this device may not add rules (CORE_DEV_DEVICES)" };
    }
    if (action === "remove_rule" && !this.canManage(device)) {
      return { ok: false, code: "not_allowed", message: "this device may not remove rules (CORE_DEV_DEVICES)" };
    }
    if (itemId.startsWith("r-")) return this.actOnRule(device, itemId, action);
    if (itemId.startsWith("t-") || itemId.startsWith("n-")) return this.actOnNote(device, itemId, action);
    if (itemId.startsWith("h-")) return this.actOnUrgency(device, itemId, action);
    return unknownItem();
  }

  /**
   * An HA urgency suggestion (T7.w.11.10): `accept` ("Kabul") sets the type's level, `ignore`
   * ("Yok say") keeps it; both clear the counter, so the item leaves the list. Any device (it
   * changes only whether an HA alert type is spoken, not how the home is controlled).
   */
  private async actOnUrgency(device: string, itemId: string, action: DevAction): Promise<DevActResult> {
    const store = this.o.haUrgency;
    if (!store) return unknownItem();
    const s = (await store.suggestions())?.find((x) => urgencyItemId(x) === itemId);
    if (!s) return unknownItem();
    if (action !== "accept" && action !== "ignore") return notAllowed();
    const r = action === "accept" ? await store.accept(s.type, s.direction) : await store.dismiss(s.type, s.direction);
    if (r === "unknown") return unknownItem();
    if (r === "unavailable") return { ok: false, code: "internal", message: "the HA urgency record could not be stored" };
    this.o.logger.info(`[shadow-core] ha urgency suggestion ${action === "accept" ? "accepted" : "ignored"} by device ${device}`);
    return { ok: true };
  }

  private async actOnRule(device: string, itemId: string, action: DevAction): Promise<DevActResult> {
    // `r-lp-…` is a PC rule (T37): its own store.
    const rules = itemId.startsWith(ruleItemId("lp-")) ? this.o.pcRules : this.o.rules;
    if (!rules) return unknownItem();
    const find = async () => (await rules.list()).find((r) => ruleItemId(r.id) === itemId);
    const rule = await find();
    if (!rule) return unknownItem();
    const listed = LISTED_RULE_STATUSES.has(rule.status);
    const notValid = (): DevActResult => (listed ? notAllowed() : unknownItem());
    switch (action) {
      case "add_rule": {
        if (rule.status === "active") return { ok: true };
        // A candidate ("Kuralı ekle") or a suspended rule ("Yeniden aç", T7.w.8); both re-validated by the store.
        if (rule.status !== "candidate" && rule.status !== "suspended") return notValid();
        // The store keeps `activatedBy` only in this form; say so instead of blaming router.yaml.
        if (!ACTIVATING_DEVICE_RE.test(device)) {
          return { ok: false, code: "not_allowed", message: "this device name cannot be stored as the approving device" };
        }
        const r = await rules.activate(rule.id, device);
        if (r.ok) {
          const verb = rule.status === "suspended" ? "re-opened" : "activated";
          this.o.logger.info(`[shadow-core] learned rule ${rule.id} ${verb} by device ${device}`);
          return { ok: true };
        }
        if (r.reason === "not_candidate") return (await find())?.status === "active" ? { ok: true } : notAllowed();
        if (r.reason === "unknown") return unknownItem();
        if (r.reason === "not_allowed") return { ok: false, code: "not_allowed", message: "the rule is no longer allowed by router.yaml" };
        return { ok: false, code: "internal", message: "the rule could not be stored" };
      }
      case "ignore": {
        if (rule.status === "rejected") return { ok: true };
        // Candidates and suspended rules; an active rule is removed with `remove_rule` (CORE_DEV_DEVICES only).
        if (rule.status !== "candidate" && rule.status !== "suspended") return notValid();
        if (await rules.reject(rule.id)) {
          this.o.logger.info(`[shadow-core] learned rule ${rule.id} rejected by device ${device}`);
          return { ok: true };
        }
        return (await find())?.status === "rejected" ? { ok: true } : notAllowed();
      }
      case "remove_rule": {
        // Already rejected (removed, or ignored earlier): the result is in place.
        if (rule.status === "rejected") return { ok: true };
        // Active rules only; a candidate or a suspended rule is "Yok say" (`ignore`).
        if (rule.status !== "active") return notValid();
        if (!ACTIVATING_DEVICE_RE.test(device)) {
          return { ok: false, code: "not_allowed", message: "this device name cannot be stored as the removing device" };
        }
        const r = await rules.remove(rule.id, device);
        if (r.ok) {
          this.o.logger.info(`[shadow-core] learned rule ${rule.id} removed by device ${device}`);
          return { ok: true };
        }
        if (r.reason === "not_active") return (await find())?.status === "rejected" ? { ok: true } : notAllowed();
        if (r.reason === "unknown") return unknownItem();
        if (r.reason === "not_allowed") {
          return { ok: false, code: "not_allowed", message: "this device name cannot be stored as the removing device" };
        }
        return { ok: false, code: "internal", message: "the rule could not be stored" };
      }
      case "fixed":
      case "accept":
      case "cause_stt":
      case "cause_understanding":
        return notValid();
    }
  }

  private async actOnNote(device: string, itemId: string, action: DevAction): Promise<DevActResult> {
    const found = await this.findNote(itemId);
    if (!found) return unknownItem();
    if (action === "add_rule" || action === "remove_rule" || action === "accept") return notAllowed();
    // T28.3: the cause actions set the cause of a voice `misunderstood` note; status, count and
    // lastSeen stay. Handled before the status branch, which turns any other action into `fixed`.
    if (action === "cause_stt" || action === "cause_understanding") {
      const setCause = this.o.turnNotes?.setCause;
      if (found.turnKey === undefined || !setCause) return notAllowed();
      const cause = action === "cause_stt" ? "stt" : "understanding";
      const r = await setCause.call(this.o.turnNotes, found.turnKey, cause);
      if (r === "not_found") return unknownItem();
      if (r === "not_allowed") return notAllowed();
      this.o.logger.info(`[shadow-core] dev-note ${itemId} cause set to ${cause} by device ${device}`);
      return { ok: true };
    }
    const status: NoteStatus = action === "ignore" ? "ignored" : "fixed";
    if (!(await found.set(status))) return unknownItem();
    this.o.logger.info(`[shadow-core] dev-note ${itemId} marked ${status} by device ${device}`);
    return { ok: true };
  }

  /** The note behind `itemId`; `turnKey`: its turns.json key (only turn notes have one). */
  private async findNote(itemId: string): Promise<{ set: (s: NoteStatus) => Promise<boolean>; turnKey?: string } | undefined> {
    if (itemId.startsWith("t-") && this.o.toolNotes) {
      const src = this.o.toolNotes;
      const notes = (await src.read()).notes;
      for (const n of notes) {
        const key = toolNoteKey(n);
        if (noteItemId("t", key) === itemId) return { set: (s) => src.setStatus(key, s) };
      }
      // A `tool_changes` item (T27): the status goes to each of its notes, as they are now.
      for (const g of groupToolChanges(notes).groups) {
        if (noteItemId("t", g.key) !== itemId) continue;
        return { set: (s) => src.setStatusAll(g.notes.map(toolNoteKey), s) };
      }
    }
    if (itemId.startsWith("n-") && this.o.turnNotes) {
      const src = this.o.turnNotes;
      for (const n of (await src.read()).notes) {
        const key = turnNoteKey(n);
        if (noteItemId("n", key) === itemId) return { set: (s) => src.setStatus(key, s), turnKey: key };
      }
    }
    return undefined;
  }

  /** `complete: false`: the urgency file cannot be read, so its suggestions are missing from `items`. */
  private async collect(): Promise<{ items: DevItem[]; open: number; complete: boolean }> {
    const [homeRules, pcRules, tools, turns, urgency] = await Promise.all([
      this.o.rules ? this.o.rules.list() : Promise.resolve([]),
      this.o.pcRules ? this.o.pcRules.list() : Promise.resolve([]),
      this.o.toolNotes ? this.o.toolNotes.read().then((f) => f.notes) : Promise.resolve([]),
      this.o.turnNotes ? this.o.turnNotes.read().then((f) => f.notes) : Promise.resolve([]),
      this.o.haUrgency ? this.o.haUrgency.suggestions() : Promise.resolve([]),
    ]);
    const ruleItems = [...homeRules, ...pcRules].filter((r) => LISTED_RULE_STATUSES.has(r.status)).map(ruleItem);
    // Added / removed tools: one item per service and day (T27), not one per tool.
    const toolGroups = groupToolChanges(tools);
    const noteItems = [
      ...toolGroups.others.map((n) => noteItem(noteItemId("t", toolNoteKey(n)), n)),
      ...toolGroups.groups.map(toolChangesItem),
      ...turns.map((n) => noteItem(noteItemId("n", turnNoteKey(n)), n)),
      ...(urgency ?? []).map(urgencyItem),
    ].sort((a, b) => Date.parse(b.lastSeen) - Date.parse(a.lastSeen));
    const open =
      ruleItems.filter((i) => i.status === "candidate" || i.status === "suspended").length +
      noteItems.filter((i) => i.status === "open").length;
    return { items: [...ruleItems, ...noteItems], open, complete: urgency !== undefined };
  }

  private publish(open: number): void {
    if (open === this.lastOpen) return;
    this.lastOpen = open;
    for (const l of [...this.listeners]) {
      try {
        l(open);
      } catch {
        // a listener must not break the count
      }
    }
  }
}

function unknownItem(): DevActResult {
  return { ok: false, code: "unknown_item", message: "unknown development item" };
}

function notAllowed(): DevActResult {
  return { ok: false, code: "not_allowed", message: "this action is not valid for the item" };
}

// ---------------------------------------------------------------------------
// Notifications (T7.w.5b; docs/08 §T7.w.5 Delivery, docs/02 §Notifications)

/** One authenticated socket as the notification center sees it. */
export interface NotificationListener {
  readonly sessionId: string;
  /** From the token. */
  readonly device: string;
  /** Whether the client has speech on (`speech_prefs` enabled); only such a socket is asked to speak. */
  speaks(): boolean;
  /**
   * T80.1: the client can say an urgent item with its own voice when tts-svc cannot (the Android
   * app's native TextToSpeech fallback; from `hello.client`). Absent/false (the web page): it can
   * only play tts-svc audio, so it is asked to speak only while `coreSpeechReady` says tts-svc is up.
   * Such a socket is also preferred as the speaker (phone first).
   */
  readonly nativeSpeech?: boolean;
  deliver(frame: ServerFrame): void;
}

/**
 * T80.1: an urgent item pending speech longer than this (since the raise that made it pending) is
 * no longer spoken when a socket that can say it turns speech on. Longer than the default quiet
 * hours (00:00-09:00), so an item from the night is still spoken in the morning.
 */
export const PENDING_SPEECH_MAX_AGE_MS = 12 * 60 * 60 * 1000;

/** While the notifications file cannot be read, the center tries to read it again this often (T7.w.13). */
export const NOTIFICATIONS_RETRY_MS = 60_000;

export interface NotificationCenterOptions {
  store: Pick<NotificationStore, "raise" | "resolve" | "get" | "markRead" | "markUnread" | "delete" | "list" | "unreadCount" | "flush">;
  logger: Logger;
  /** Default NOTIFICATIONS_RETRY_MS. */
  retryMs?: number;
  /** Timer for the retry (tests: a fake fired by hand). Returns a cancel function. Default: setTimeout, unref'd. */
  setTimer?: (fn: () => void, ms: number) => () => void;
  /**
   * Quiet hours for urgent speech (T7.w.11.9): inside the window no socket is asked to speak.
   * Default none (never quiet); the Core passes CORE_QUIET_HOURS (default 00:00-09:00).
   */
  quietHours?: QuietHours | null;
  /** Clock for the quiet-hours check and the pending-speech age (tests: a fake). Default: the real local time. */
  now?: () => Date;
  /**
   * T80.1: whether tts-svc can synthesize now (the Core: its voice list answers). A socket without
   * `nativeSpeech` is asked to speak an urgent item only when this resolves true; otherwise the item
   * stays pending for a socket that can say it. Must not take long (the raise waits for it). A
   * rejection counts as false. Default: always ready (speech as before T80.1).
   */
  coreSpeechReady?: () => Promise<boolean>;
  /**
   * Urgent speech at all (T11.5). Default true. False (the Core: CORE_REHEARSAL on): no socket
   * is ever asked to speak, nothing is kept pending (`speechOn()` speaks nothing); items are
   * still raised, broadcast and listed. In rehearsal the producers are not started either: this
   * is the second guard, so that no item reaching the inbox there is spoken next to the live Core.
   */
  urgentSpeech?: boolean;
  /**
   * Put in front of every title sent to clients (T21.1: `[dev] ` in role dev, docs/13 §7.7),
   * unless the title already starts with it. Default none. Presentation only: the store keeps
   * the producer's title, so a producer comparing its open items with the store (e.g. after a
   * restart) sees its own text.
   */
  titlePrefix?: string;
  /**
   * Called after every successful raise (not a suppressed or failed one), after the broadcast
   * (T21.1/T21.4, role dev: the item also goes to the Pi, dev-link.ts `devNotifyForwarder`).
   * Must not throw (an exception is logged and ignored); the raise's result does not wait for it.
   * `shown`: the item as clients get it (T60: its push).
   */
  onRaised?: (item: NotificationItem, how: { created: boolean; renotify: boolean; shown: NotificationInfo }) => void;
  /** Called for every item that was resolved, deleted or suppressed, after the broadcast, as `onRaised` (T97.2: it leaves the phones). */
  onRemoved?: (item: NotificationItem) => void;
  /**
   * "Tekrar gösterme" records (T7.w.11.7, docs/09). Absent: no suppression (the
   * `suppress` action then deletes like `delete` and records nothing).
   */
  suppressions?: Pick<SuppressionStore, "has" | "add" | "remove" | "list" | "flush">;
  /**
   * "Bu acildi" / "Acil değildi" (T7.w.11.10, `urgent_yes` / `urgent_no`). Absent: those
   * actions answer `bad_request`.
   */
  urgencyFeedback?: UrgencyFeedbackPort;
}

/** The retry never keeps the process alive; shutdown calls close(). */
const unrefRetryTimer = (fn: () => void, ms: number): (() => void) => {
  const t = setTimeout(fn, ms);
  t.unref?.();
  return () => clearTimeout(t);
};

export type NotificationActResult =
  | { ok: true }
  | { ok: false; code: Extract<ErrorCode, "unknown_item" | "bad_request" | "not_allowed" | "internal">; message: string };

/** The item as clients see it: the stored fields without the producer's dedupe `key`. */
export function notificationInfo(item: NotificationItem): NotificationInfo {
  return {
    id: item.id,
    source: item.source,
    urgency: item.urgency,
    title: item.title,
    body: item.body,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    readAt: item.readAt,
    raised: item.raised,
    ...(item.origin !== undefined ? { origin: item.origin } : {}),
    ...(item.spoken !== undefined ? { spoken: item.spoken } : {}),
    ...(item.turnId !== undefined ? { turnId: item.turnId } : {}),
  };
}

/**
 * The one inbox of the home over the notification store: the producer API
 * (`raise` / `resolve`), the user's list and actions, and the broadcasts.
 * Every change goes to every attached socket as `notification` (new or
 * changed) or `notification_removed`. One instance serves every socket; all
 * changes run on one chain, so broadcasts follow the store's order.
 *
 * Urgent speech: when an urgent item is raised (new, or raised again with
 * `renotify`), exactly one socket gets `speak: true`: among the sockets with
 * speech on, the one whose device had the most recent turn (ties: the
 * socket's own latest turn, then the newest socket).
 *
 * Who can say it (T80.1): a socket with `nativeSpeech` (the phone) always can
 * and is preferred over any other; a socket without it (the web page) plays
 * tts-svc audio only, so it is picked only when no native socket has speech on
 * and `coreSpeechReady()` answers true. Otherwise nobody is asked and the item
 * is pending speech (below), so it is not used up on a socket that would stay
 * silent.
 *
 * Pending speech (T7.w.11.4, docs/09): when no socket has speech on at that
 * raise, the item id is kept (in memory only). The next socket that turns
 * speech on (`speechOn()`) gets `notification {item, speak: true}` for each
 * pending item that still exists and is still urgent and unread, then the set
 * is empty, so each is spoken once, on one socket. Read, delete and resolve
 * cancel it. Nothing else speaks: a `notifications` list never carries
 * `speak`, and an item already spoken is not spoken on a reconnect.
 *
 * Rehearsal (T11.5, `urgentSpeech: false`): no urgent item is spoken and none
 * is kept pending; the inbox works as always.
 *
 * Quiet hours (T7.w.11.9, `quietHours`): inside the window an urgent item is
 * raised and broadcast but no socket gets `speak: true`; it is pending speech,
 * and a `speechOn()` inside the window speaks nothing and keeps the ids. After
 * the window the next `speechOn()` speaks them once (see `canSpeak`).
 *
 * Freshness (T80.1): a pending id older than PENDING_SPEECH_MAX_AGE_MS (since
 * the raise that made it pending) is dropped unspoken; the item stays in the
 * inbox. The limit is longer than the default quiet-hours window, so an item
 * from the night is still spoken after it.
 *
 * Suppression ("Tekrar gösterme", T7.w.11.7, `suppressions`): the `suppress`
 * action deletes the item like `delete` (same broadcast) and records its
 * `source` + `key`. While the record exists, `raise()` of that key answers
 * `suppressed` and creates, changes, broadcasts and speaks nothing (no pending
 * speech either). `resolve(source, key)` removes the record (the condition
 * ended), so the next occurrence is shown again. Producers adopt the records
 * at startup (`suppressed()`) like their open items.
 *
 * While the store cannot read its file, `list()`, `act()` and `resolve()`
 * reject with NotificationsUnavailableError (the session answers
 * `notifications_unavailable`), `raise()` answers `unavailable`, `unread`
 * keeps its last value and `unavailable` is true (/health `inbox`, T7.w.12)
 * until a later call reads the file again (`refresh()`, `list()`, an action, a producer call).
 * While `unavailable` is true the center itself calls `refresh()` once per
 * `retryMs` (T7.w.13), so the flag clears without a client or producer;
 * `close()` (shutdown) stops it.
 */
export class NotificationCenter {
  /** Attached sockets → attach order. */
  private readonly listeners = new Map<NotificationListener, number>();
  /** Order of the latest turn per device and per socket. */
  private readonly deviceTurns = new Map<string, number>();
  private readonly sessionTurns = new Map<string, number>();
  /** One counter for attach and turn order (no clock ties). */
  private seq = 0;
  /**
   * Ids of urgent items raised while no socket could speak them, in raise order (T7.w.11.4), with the
   * time (ms) of the raise that made them pending (T80.1 freshness). In memory only.
   */
  private readonly pendingSpeech = new Map<string, number>();
  private lastUnread = 0;
  /** The last store call could not read the file (cleared by the next one that could). */
  private lastUnavailable = false;
  /** Serializes store calls, their broadcasts and the unread count. */
  private chain: Promise<unknown> = Promise.resolve();
  /** Cancels the scheduled retry read; undefined when none is scheduled. */
  private cancelRetry: (() => void) | undefined;
  private closed = false;
  /** Listeners of the `healthInbox()` fields (the tray's `core_status`, docs/13 §1.8). */
  private readonly inboxListeners = new Set<() => void>();
  /** `healthInbox()` as last announced to `inboxListeners`. */
  private announcedInbox = "0:false";

  constructor(private readonly o: NotificationCenterOptions) {}

  /**
   * Called after a store call on the chain changed the unread count or the
   * `unavailable` flag (the fields of `healthInbox()`). Returns the unsubscribe function.
   */
  subscribeInbox(listener: () => void): () => void {
    this.inboxListeners.add(listener);
    return () => this.inboxListeners.delete(listener);
  }

  /**
   * The wire form of `item`, with `titlePrefix` in front of its title (not twice). An item of
   * the development Core's write link (`origin:"dev"`, T21.3) always gets `[dev] `, also on a
   * Core without `titlePrefix` (the Pi); its stored title has no prefix (dev-role.ts strips it).
   */
  private info(item: NotificationItem): NotificationInfo {
    const info = notificationInfo(item);
    // T49: an item the urgency feedback never accepts (e.g. `ha:access`) tells clients to hide the buttons.
    if (this.o.urgencyFeedback?.refuses?.(item)) info.urgencyFeedback = false;
    const prefix = item.origin === "dev" ? DEV_NOTIFICATION_PREFIX : this.o.titlePrefix;
    if (!prefix || info.title.startsWith(prefix.trim())) return info;
    return { ...info, title: prefix + info.title };
  }

  /** Unread items after the last change (sync, for /health `inbox`); `refresh()` once at startup. */
  get unread(): number {
    return this.lastUnread;
  }

  /**
   * The notifications file could not be read on the last attempt (sync, for /health
   * `inbox.notificationsUnavailable`): `unread` is then a stale count (startup: 0), not "nothing unread".
   */
  get unavailable(): boolean {
    return this.lastUnavailable;
  }

  /**
   * The notification fields of GET /health `inbox` (loopback only): `notifications` is the
   * unread count as before; `notificationsUnavailable` (T7.w.12) tells a stale count apart from a real 0.
   */
  healthInbox(): { notifications: number; notificationsUnavailable: boolean } {
    return { notifications: this.lastUnread, notificationsUnavailable: this.lastUnavailable };
  }

  /** Re-reads the unread count from the store. Never rejects: an unreadable file keeps the last count (startup: 0) and sets `unavailable`. */
  refresh(): Promise<number> {
    return this.serial(() => this.recount()).catch(() => this.lastUnread);
  }

  /** Starts the broadcasts to one socket. Returns the detach function (socket closed). */
  attach(listener: NotificationListener): () => void {
    this.listeners.set(listener, ++this.seq);
    return () => {
      this.listeners.delete(listener);
      this.sessionTurns.delete(listener.sessionId);
    };
  }

  /** A turn started on `device` (socket `sessionId`): that device speaks the next urgent item. */
  turnStarted(device: string, sessionId: string): void {
    const n = ++this.seq;
    this.deviceTurns.set(device, n);
    this.sessionTurns.set(sessionId, n);
  }

  /**
   * Producer API: creates an item or updates the keyed one (NotificationStore.raise) and broadcasts it.
   * Only a new urgent item, or an urgent raise with `renotify`, is spoken: a producer that raises a
   * keyed item again as urgent (e.g. normal → urgent) must pass `renotify: true` to have it spoken.
   */
  raise(input: RaiseInput): Promise<RaiseResult> {
    return this.serial(async () => {
      if (await this.isSuppressed(input?.source, input?.key)) return { ok: false, reason: "suppressed" } as const;
      const r = await this.o.store.raise(input);
      if (!r.ok) {
        if (r.reason === "unavailable") this.lastUnavailable = true;
        else await this.settle();
        return r;
      }
      const speak = this.o.urgentSpeech !== false && r.item.urgency === "urgent" && (r.created || input.renotify === true);
      const speaker = speak ? await this.speaker() : undefined;
      if (speak && !speaker) this.pendingSpeech.set(r.item.id, this.nowMs());
      else if (speaker) this.pendingSpeech.delete(r.item.id); // spoken now; an older pending entry is used up
      this.broadcast({ type: "notification", item: this.info(r.item) }, speaker);
      this.forward(() => this.o.onRaised?.(r.item, { created: r.created, renotify: input.renotify === true, shown: this.info(r.item) }));
      await this.recount();
      return r;
    });
  }

  /**
   * Producer API: removes the keyed item (the condition is over) and broadcasts the removal. Resolves whether one was removed;
   * rejects with NotificationsUnavailableError when the file cannot be read (the producer retries later). Also removes a
   * "Tekrar gösterme" record of the key (T7.w.11.7), after the store call, so a rejected call leaves it for the retry.
   */
  resolve(source: string, key: string): Promise<boolean> {
    return this.serial(async () => {
      const item = await this.o.store.resolve(source, key);
      if (this.o.suppressions && (await this.o.suppressions.remove(source, key))) {
        this.o.logger.info(`[shadow-core] notification suppression of a "${source}" key ended (resolved)`);
      }
      if (!item) {
        await this.settle();
        return false;
      }
      await this.removed(item);
      return true;
    });
  }

  /** After the store removed `item`: nothing says or shows it any more. */
  private async removed(item: NotificationItem): Promise<void> {
    this.pendingSpeech.delete(item.id);
    this.broadcast({ type: "notification_removed", notificationId: item.id });
    this.forward(() => this.o.onRemoved?.(item));
    await this.recount();
  }

  /** Runs `onRaised` / `onRemoved`; a throw is logged only. */
  private forward(call: () => void): void {
    try {
      call();
    } catch (err) {
      this.o.logger.warn(`[shadow-core] notification forward failed: ${(err as Error)?.name ?? "error"}`);
    }
  }

  /**
   * `listener` turned speech on (its first `speech_prefs` with `enabled:true`
   * after `welcome`, or on again after off): it alone gets
   * `notification {item, speak: true}` for each item pending speech that
   * still exists and is still urgent and unread (oldest raise first); every
   * pending id is then used up (spoken or dropped), so a second socket speaks
   * nothing. A listener that is detached or no longer speaks consumes nothing.
   * T80.1: the phone first. When `listener` has no `nativeSpeech` and a socket
   * with it has speech on, that socket says the pending items instead (picked
   * again after the tts-svc check); a listener without it, with no such socket,
   * consumes nothing while tts-svc is not ready.
   * An id older than PENDING_SPEECH_MAX_AGE_MS is dropped unspoken.
   * While the file cannot be read the ids stay pending. Never rejects.
   */
  speechOn(listener: NotificationListener): Promise<void> {
    if (this.o.urgentSpeech === false || this.pendingSpeech.size === 0) return Promise.resolve();
    return this.serial(async () => {
      let target = this.pendingTarget(listener);
      if (!target) return;
      if (!this.native(target)) {
        const ready = await this.coreReady();
        // Again after the await: a phone may have turned speech on meanwhile (its own speechOn waits behind this one).
        target = this.pendingTarget(listener);
        if (!target || (!this.native(target) && !ready)) return;
      }
      const to = target;
      for (const [id, at] of [...this.pendingSpeech]) {
        // Checked again after each read: the socket may close or turn speech off meanwhile.
        if (!this.listeners.has(to) || !this.canSpeak(to)) return;
        if (this.nowMs() - at > PENDING_SPEECH_MAX_AGE_MS) {
          this.pendingSpeech.delete(id); // too old to be news: stays in the inbox, unspoken
          continue;
        }
        const item = await this.o.store.get(id);
        // A suppressed key is never spoken (suppress deletes the item; this guards a record added otherwise).
        const suppressed = item !== undefined && (await this.isSuppressed(item.source, item.key));
        // Only after the last await: an id is used up only by a socket that can still speak it.
        if (!this.listeners.has(to) || !this.canSpeak(to)) return;
        if (!this.pendingSpeech.delete(id)) continue;
        if (!item || suppressed || item.urgency !== "urgent" || item.readAt !== null) continue;
        safe(() => to.deliver({ type: "notification", item: this.info(item), speak: true }), undefined);
      }
      await this.settle();
    }).catch(() => {});
  }

  /**
   * The "Tekrar gösterme" records (T7.w.11.7) of `source` (all when absent): producers adopt them at
   * startup like their open items, so a condition that ended while the Core was down still clears its
   * record. Rejects while the suppression file cannot be read (SuppressionsUnavailableError): the
   * producer keeps running and re-reads it later, instead of adopting "nothing suppressed".
   */
  async suppressed(source?: string): Promise<Array<Pick<SuppressionRecord, "source" | "key">>> {
    const all = this.o.suppressions ? await this.o.suppressions.list() : [];
    return all.filter((r) => source === undefined || r.source === source).map((r) => ({ source: r.source, key: r.key }));
  }

  /** All items (most recently updated first) and the unread count. */
  list(): Promise<{ items: NotificationInfo[]; unread: number }> {
    return this.serial(async () => {
      const items = await this.o.store.list((i) => this.info(i));
      const unread = items.filter((i) => i.readAt === null).length;
      // The file was read: this is the current count (also after an unreadable spell).
      this.lastUnread = unread;
      this.lastUnavailable = false;
      return { items, unread };
    });
  }

  /**
   * One user action by `device` (from its token). `read` / `unread` are
   * idempotent (no broadcast when nothing changed); `delete` of an unknown
   * or already deleted item is `unknown_item`. `suppress` (T7.w.11.7) is
   * `delete` plus a "Tekrar gösterme" record of the item's `source` + `key`
   * (a keyless item cannot recur: it is only deleted).
   */
  act(device: string, notificationId: string, action: NotificationAction): Promise<NotificationActResult> {
    return this.serial(async () => {
      const r = await this.actOnStore(device, notificationId, action);
      // Every answer here read the file; one that changed nothing has not recounted yet.
      await this.settle();
      return r;
    });
  }

  /** `act()` on the chain: the store call, its broadcast and the recount of a change. */
  private async actOnStore(device: string, notificationId: string, action: NotificationAction): Promise<NotificationActResult> {
    if (action === "urgent_yes" || action === "urgent_no") {
      // A signal for the item's alert type (T7.w.11.10): nothing in the inbox changes, nothing is broadcast.
      const feedback = this.o.urgencyFeedback;
      if (!feedback) return { ok: false, code: "bad_request", message: "urgency feedback is disabled" };
      const item = await this.o.store.get(notificationId);
      if (!item) return unknownNotification();
      const r = await feedback.feedback(item, action === "urgent_yes" ? "urgent" : "normal");
      // No item id or type in the log (the type can hold an HA notification id).
      if (r.ok) this.o.logger.info(`[shadow-core] notification urgency feedback (${action}) by device ${device}`);
      return r;
    }
    if (action === "suppress") {
      const item = await this.o.store.get(notificationId);
      if (!item) return unknownNotification();
      if (!(await this.o.store.delete(notificationId))) return unknownNotification();
      // After the delete: an unreadable inbox rejects above and records nothing.
      const recorded = item.key !== undefined && this.o.suppressions ? await this.o.suppressions.add(item.source, item.key) : false;
      this.o.logger.info(
        `[shadow-core] notification ${notificationId} deleted by device ${device} (${recorded ? "not shown again until resolved" : "suppress: nothing recorded"})`,
      );
      await this.removed(item);
      return { ok: true };
    }
    if (action === "delete") {
      const item = await this.o.store.get(notificationId);
      if (!item || !(await this.o.store.delete(notificationId))) return unknownNotification();
      this.o.logger.info(`[shadow-core] notification ${notificationId} deleted by device ${device}`);
      await this.removed(item);
      return { ok: true };
    }
    const before = await this.o.store.get(notificationId);
    if (!before) return unknownNotification();
    const after = action === "read" ? await this.o.store.markRead(notificationId) : await this.o.store.markUnread(notificationId);
    if (!after) return unknownNotification();
    // Read on any device cancels pending speech; marking it unread again does not bring it back.
    if (action === "read") this.pendingSpeech.delete(notificationId);
    if (after.readAt !== before.readAt) {
      this.broadcast({ type: "notification", item: this.info(after) });
      await this.recount();
    }
    return { ok: true };
  }

  /** Waits for the changes in flight, then retries a failed store write (shutdown). Never rejects. */
  flush(): Promise<boolean> {
    return this.serial(async () => {
      const written = await this.o.store.flush();
      await this.o.suppressions?.flush();
      return written;
    }).catch(() => false);
  }

  /** Whether a raise / pending speech of `source` + `key` is suppressed. Keyless or no store: never. Never rejects. */
  private async isSuppressed(source: unknown, key: unknown): Promise<boolean> {
    if (!this.o.suppressions || typeof source !== "string" || typeof key !== "string") return false;
    try {
      return await this.o.suppressions.has(source, key);
    } catch {
      return false;
    }
  }

  /** Stops the retry read (shutdown); no new one is scheduled afterwards. Calls still work. */
  close(): void {
    this.closed = true;
    this.stopRetry();
  }

  /**
   * After every call on the chain: while the file is unreadable, keep one
   * retry read scheduled (`refresh()`, which comes back here); once it could
   * be read, cancel it.
   */
  private syncRetry(): void {
    if (!this.lastUnavailable || this.closed) {
      this.stopRetry();
      return;
    }
    if (this.cancelRetry) return;
    try {
      this.cancelRetry = (this.o.setTimer ?? unrefRetryTimer)(() => {
        this.cancelRetry = undefined;
        void this.refresh();
      }, this.o.retryMs ?? NOTIFICATIONS_RETRY_MS);
    } catch (err) {
      this.o.logger.warn(`[shadow-core] notifications retry not scheduled: ${(err as Error)?.name ?? "error"}`);
    }
  }

  private stopRetry(): void {
    const cancel = this.cancelRetry;
    this.cancelRetry = undefined;
    cancel?.();
  }

  /**
   * The socket that speaks an urgent item now, or undefined (no socket can say it). A socket with
   * `nativeSpeech` first (T80.1); only without one, a socket that plays tts-svc audio, and that one
   * only while `coreSpeechReady()` is true. Picked again after that await (sockets may change): a
   * phone that turned speech on meanwhile is the speaker whatever the check answered.
   */
  private async speaker(): Promise<NotificationListener | undefined> {
    const native = this.pick(true);
    if (native) return native;
    if (!this.pick(false)) return undefined;
    const ready = await this.coreReady();
    return this.pick(true) ?? (ready ? this.pick(false) : undefined);
  }

  /**
   * Who says the pending items when `listener` turns speech on (T80.1): undefined when it is detached
   * or cannot speak now; itself when it has `nativeSpeech`; else the best socket with it, if any (the
   * phone first), else itself (then only while tts-svc is ready, checked by the caller).
   */
  private pendingTarget(listener: NotificationListener): NotificationListener | undefined {
    if (!this.listeners.has(listener) || !this.canSpeak(listener)) return undefined;
    if (this.native(listener)) return listener;
    return this.pick(true) ?? listener;
  }

  /** The best socket with speech on, by turn order; `nativeOnly`: among `nativeSpeech` sockets only (else among all, native first). */
  private pick(nativeOnly: boolean): NotificationListener | undefined {
    let best: { l: NotificationListener; rank: number[] } | undefined;
    for (const [l, attached] of this.listeners) {
      const native = this.native(l);
      if ((nativeOnly && !native) || !this.canSpeak(l)) continue;
      const rank = [native ? 1 : 0, this.deviceTurns.get(l.device) ?? 0, this.sessionTurns.get(l.sessionId) ?? 0, attached];
      if (!best || compareRank(rank, best.rank) > 0) best = { l, rank };
    }
    return best?.l;
  }

  private native(l: NotificationListener): boolean {
    return safe(() => l.nativeSpeech === true, false);
  }

  /** `coreSpeechReady()`; absent = ready, a rejection or a throw = not ready. */
  private async coreReady(): Promise<boolean> {
    const ready = this.o.coreSpeechReady;
    if (!ready) return true;
    try {
      return (await ready()) === true;
    } catch {
      return false;
    }
  }

  private nowMs(): number {
    return safe(() => (this.o.now ?? (() => new Date()))().getTime(), Date.now());
  }

  /**
   * Whether `l` may be asked to speak an urgent item now. The one check for both
   * the raise path (`speaker()`) and pending speech (`speechOn()`).
   *
   * Quiet hours (T7.w.11.9): inside the window nobody speaks. A raise then finds
   * no speaker, so the item goes to the pending-speech set; `speechOn()` stops
   * before using any id up, so the ids stay pending. Nothing is spoken by itself
   * when the window ends: a socket that already has speech on at its end speaks
   * the pending items only when it (or another socket) next turns speech on, or
   * a later urgent raise is spoken by it (that raise only).
   */
  private canSpeak(l: NotificationListener): boolean {
    if (this.quietNow()) return false;
    return safe(() => l.speaks(), false);
  }

  /**
   * Inside the quiet-hours window now. A failing clock counts as not quiet (speech as before T7.w.11.9).
   * Also asked by the session before it speaks a confirm summary (docs/14 Decision 11).
   */
  quietNow(): boolean {
    const q = this.o.quietHours;
    if (!q) return false;
    return safe(() => inQuietHours(q, (this.o.now ?? (() => new Date()))()), false);
  }

  private broadcast(frame: ServerFrame, speaker?: NotificationListener): void {
    for (const l of [...this.listeners.keys()]) {
      const out: ServerFrame = l === speaker && frame.type === "notification" ? { ...frame, speak: true } : frame;
      safe(() => l.deliver(out), undefined);
    }
  }

  /**
   * After a call that answered without recounting (nothing changed, unknown id, a full
   * store): if the flag is still set from an unreadable spell, recount now, so /health
   * shows the real count again. A recount that still cannot read leaves the flag set.
   */
  private async settle(): Promise<void> {
    if (!this.lastUnavailable) return;
    try {
      await this.recount();
    } catch (err) {
      if (!(err instanceof NotificationsUnavailableError)) throw err;
    }
  }

  private async recount(): Promise<number> {
    this.lastUnread = await this.o.store.unreadCount();
    this.lastUnavailable = false;
    return this.lastUnread;
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn);
    this.chain = run.catch((err: unknown) => {
      // An unreadable file is logged by the store, once per spell (when it becomes unreadable and when it recovers).
      if (err instanceof NotificationsUnavailableError) this.lastUnavailable = true;
      else this.o.logger.warn(`[shadow-core] notifications failed: ${(err as Error)?.name ?? "error"}`);
    }).then(() => {
      this.syncRetry();
      this.announceInbox();
    });
    return run;
  }

  /** Tells the inbox listeners when `healthInbox()` changed since the last announcement. */
  private announceInbox(): void {
    const now = `${this.lastUnread}:${this.lastUnavailable}`;
    if (now === this.announcedInbox) return;
    this.announcedInbox = now;
    for (const l of [...this.inboxListeners]) safe(l, undefined);
  }
}

function compareRank(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return (a[i] ?? 0) - (b[i] ?? 0);
  return 0;
}

/** A listener must never break a broadcast or the speaker choice. */
function safe<T>(fn: () => T, fallback: T): T {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

function unknownNotification(): NotificationActResult {
  return { ok: false, code: "unknown_item", message: "unknown notification" };
}
