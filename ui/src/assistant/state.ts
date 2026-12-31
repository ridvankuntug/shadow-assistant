/**
 * Assistant UI state: a pure reducer over Core protocol messages and local
 * events (microphone, playback), plus derivation of the five visible phases.
 *
 * Server-side states (idle / thinking / awaiting_confirm) come from the Core;
 * listening and speaking are local (microphone / playback), see §5.
 */
import type { StatusEvent } from "../protocol/client.ts";
import { applyTurn, clearCut, markCut, markLost, restoreConversation } from "./restore.ts";
import type {
  WakewordHead,
  WakewordModel,
  ConfirmRemember,
  ConfirmResolvedBy,
  ConversationItem,
  CoreFeature,
  DeviceNameItem,
  HealthItem,
  HealthMessage,
  JobItem,
  JobOfficeDays,
  DevAction,
  DevItem,
  HistoryItem,
  MemoryMessage,
  NotificationAction,
  NotificationInfo,
  PcPermissionRow,
  PcState,
  PcWakeResult,
  ServerMessage,
  ServerState,
  ServiceHealth,
  ToolStatus,
  Voice,
} from "../protocol/types.ts";

export type Phase = "idle" | "listening" | "thinking" | "speaking" | "awaiting_confirm";

export type CaptureState = "off" | "starting" | "recording" | "sending";

export type ChatMessage = {
  /** `${turnId}:${role}` — unique per turn and side. */
  key: string;
  turnId: string;
  role: "user" | "assistant";
  text: string;
  /** User audio awaiting its transcript, or assistant text still streaming. */
  pending: boolean;
  tools: { name: string; status: ToolStatus }[];
  cancelled?: boolean;
  failed?: boolean;
  /**
   * T88.5: the connection was lost before the answer was complete (on the last message of the turn).
   * `asking`: the Core will be asked for it; `lost`: it has none, the message stays as it is.
   */
  unfinished?: "asking" | "lost";
  /** The connection was lost in mid-answer: the Core sends the rest only with `assistant_done`, but may speak it before. */
  partial?: true;
  /** T88.1: shown again after a reload, but the model does not remember it. */
  forgotten?: true;
  /** T93: this answer refused a PC command that can be allowed right here. */
  permission?: PermissionOffer;
};

/**
 * The permission buttons of a refused PC command (T93, Core feature `pc_permission_offer`). `open`: both can be
 * pressed; `sent`: one was, in turn `grantId`. The rest is only a line of text, by the Core's word.
 */
export type PermissionOffer = {
  offerId: string;
  label: string;
  action: string;
  state: "open" | "sent" | "once" | "always" | "expired";
  grantId?: string;
};

/** T88.4: the answer an inbox item points to, asked for with `turn_request`. */
export type AnswerView = {
  turnId: string;
  requestId: string | null;
  /** `missing`: the Core has no such answer (or cannot be asked); the history is shown instead. */
  status: "loading" | "ready" | "missing";
  items: ConversationItem[];
};

export type PendingConfirm = {
  requestId: string;
  turnId: string;
  tool: string;
  summary: string;
  expiresAt: number;
  /** A button answer was sent; waiting for `confirm_resolved`. */
  responding: boolean;
  /** The card offers "Evet, hep bu" for these words and this device (docs/14 Decision 7). */
  remember?: ConfirmRemember;
};

export type Notice = {
  /** Core error code or a local code (mic_*, playback_failed, too_short…). */
  code: string;
  message?: string;
  turnId?: string;
  /** `usage_limit`: when the limit resets (epoch ms), if the Core knows it. */
  retryAt?: number;
};

export type ActiveTurn = {
  id: string;
  /**
   * The Core has shown activity for this turn. A `state: idle` only ends the
   * turn after that — otherwise the idle that answers a barge-in `cancel` could
   * end the new turn that was sent right after it.
   */
  seen: boolean;
};

/**
 * The tts-svc voice list (settings picker, core TTS mode only). `unavailable`
 * covers `error tts_unavailable`, any other error for the request and a Core
 * that never answers (older Core without `voices`).
 */
export type VoiceCatalog = {
  status: "idle" | "loading" | "ready" | "unavailable";
  /** Id of the `voices` request in flight (or last answered). */
  requestId: string | null;
  /** The Core's default voice id (used when the user chose none). */
  defaultVoice: string | null;
  voices: Voice[];
};

/** The memory contents as the Core last sent them (`memory` frame without type/id). */
export type MemoryContents = Pick<MemoryMessage, "brief" | "topics" | "warnings">;

/**
 * The memory settings panel (Core feature `memory`). One request at a time:
 * `memory_list` (refresh) or `memory_delete` (`deleting` = its entry id).
 * `error` keeps the last contents; `errorCode` is the Core error code or
 * `timeout` / `connection` (local). Closing the panel abandons the request
 * in flight (`memory_closed`): its late answer or error changes nothing.
 */
export type MemoryView = {
  status: "idle" | "loading" | "ready" | "error";
  /** Id of the request in flight (or last answered). */
  requestId: string | null;
  deleting: string | null;
  contents: MemoryContents | null;
  errorCode: string | null;
  errorMessage: string | null;
  /**
   * Earlier request ids replaced by a newer one or abandoned by closing the
   * panel. A late error for one of them is dropped instead of becoming a
   * chat notice (as `DevView.staleIds`).
   */
  staleIds: string[];
};

/**
 * The Development panel (Core feature `dev`). One request at a time:
 * `dev_list` (refresh) or `dev_action` (`acting` = its item and action).
 * `error` keeps the last items; `errorCode` is the Core error code or
 * `timeout` / `connection` (local). `open` is the badge count, null until the
 * Core told one (a `dev` answer or a `dev_count` broadcast).
 */
export type DevView = {
  status: "idle" | "loading" | "ready" | "error";
  /** Id of the request in flight (or last answered). */
  requestId: string | null;
  acting: { itemId: string; action: DevAction } | null;
  items: DevItem[] | null;
  open: number | null;
  /** This device may use `add_rule` / `remove_rule` (from the last `dev` answer; false until then). */
  canManage: boolean;
  errorCode: string | null;
  errorMessage: string | null;
  /**
   * Earlier request ids replaced by a newer one (e.g. "Yenile" after a
   * timeout). A late error for one of them is dropped instead of becoming a
   * chat notice.
   */
  staleIds: string[];
};

/**
 * The notification inbox (Core feature `notifications`). Same request model
 * as the Development panel: one `notifications_list` / `notification_action`
 * at a time (`acting` = its item and action), `error` keeps the last items.
 * `items` is the whole inbox (most recently updated first) once a list
 * arrived; the `notification` / `notification_removed` broadcasts keep it
 * current. `unread` is the badge count, null until the Core told one.
 * `unavailable`: the Core answered the latest request with
 * `notifications_unavailable` (it cannot read its notifications file): the
 * inbox is unknown, not empty; cleared by the next `notifications` reply.
 */
export type NotificationsView = {
  status: "idle" | "loading" | "ready" | "error";
  requestId: string | null;
  acting: { notificationId: string; action: NotificationAction } | null;
  items: NotificationInfo[] | null;
  unread: number | null;
  unavailable: boolean;
  errorCode: string | null;
  errorMessage: string | null;
  /** Replaced request ids whose late errors are dropped (as `DevView.staleIds`). */
  staleIds: string[];
  /**
   * The last urgency signal ("Bu acildi" / "Acil değildi") the Core accepted (its
   * `notifications` reply arrived); absent / null until then. An error or timeout never sets it.
   */
  feedback?: { notificationId: string; action: "urgent_yes" | "urgent_no" } | null;
};

/**
 * The PC permission page "İzinler" (Core feature `pc_permissions`, docs/11 D3).
 * Same request model as the Development panel: one `pc_permissions_list` /
 * `pc_permission_set` / `pc_permission_delete` / `pc_permissions_seen` at a
 * time (`acting` = the switch or the delete being sent, or `seen`), `error`
 * keeps the last rows. `unseen` is the badge
 * count, null until the Core told one. `available` false: the Core could not
 * load its list (null until a list arrived). `canManage`: this device may
 * switch rows (from the last answer; false until then).
 */
/** What the İzinler page is sending: a switch, a delete (T39) or `seen`. */
export type PcPermissionActing = { rowId: string; enabled: boolean } | { rowId: string; remove: true } | "seen";

export type PcPermissionsView = {
  status: "idle" | "loading" | "ready" | "error";
  requestId: string | null;
  acting: PcPermissionActing | null;
  rows: PcPermissionRow[] | null;
  unseen: number | null;
  canManage: boolean;
  available: boolean | null;
  errorCode: string | null;
  errorMessage: string | null;
  /** Replaced request ids whose late errors are dropped (as `DevView.staleIds`). */
  staleIds: string[];
};

/**
 * "Zamanlanmış işler" in the settings (Core feature `jobs`, docs/19 D11). Same request model as
 * the "Cihaz adları" panel: one `jobs_list` / `job_set` at a time (`acting` = the change being
 * sent), `error` keeps the last items, closing the settings abandons the request (`jobs_closed`).
 */
export type JobsView = {
  status: "idle" | "loading" | "ready" | "error";
  requestId: string | null;
  acting: { jobId: string; enabled: boolean } | null;
  items: JobItem[] | null;
  canManage: boolean;
  errorCode: string | null;
  errorMessage: string | null;
  staleIds: string[];
};

/**
 * "Sağlık" in the settings (Core feature `health`, docs/21 D6): the request model of `JobsView`.
 * `errorTypeId`: the type whose switch or delete failed (its row says so); null = the list.
 */
export type HealthView = {
  status: "idle" | "loading" | "ready" | "error";
  requestId: string | null;
  acting: HealthChange | null;
  items: HealthItem[] | null;
  canManage: boolean;
  sync: HealthMessage["sync"] | null;
  errorTypeId: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  staleIds: string[];
};
export type HealthChange = { typeId: string; to: "on" | "off" | "deleted" };

/**
 * The "Cihaz adları" panel (Core feature `names`, docs/14 Decision 8). Same
 * request model as the memory panel: one `names_list` / `names_delete` at a
 * time (`deleting` = the id being deleted), `error` keeps the last items, and
 * closing the panel abandons the request in flight (`names_closed`).
 */
export type NamesView = {
  status: "idle" | "loading" | "ready" | "error";
  /** Id of the request in flight (or last answered). */
  requestId: string | null;
  deleting: string | null;
  items: DeviceNameItem[] | null;
  errorCode: string | null;
  errorMessage: string | null;
  /** Replaced or abandoned request ids whose late errors are dropped (as `MemoryView.staleIds`). */
  staleIds: string[];
};

/**
 * "Bilgisayarı uyandır" (T65.2): the Core wakes the PC (`pc_wake` -> `pc_wake_result`, Core
 * feature `pc_wake`). One request at a time (`pending`); [shown] is the message on screen until
 * the user closes it: `sending` while waiting, the Core's answer, or what the app knows instead
 * (`offline`: not connected, nothing sent; `no_answer`: no answer in time; `connection_lost`: the
 * socket closed before the answer).
 */
export type PcWakeShown = {
  kind: PcWakeResult | "sending" | "offline" | "no_answer" | "connection_lost";
  /** The Core's own text (`pc_wake_result.message`); "" = the app's text for [kind]. */
  message: string;
  retryAfterS?: number;
  waitS?: number;
};
export type PcWakeView = {
  pending: boolean;
  /** The last `pc_wake` sent on this socket: its answer is shown, also after the local timeout. */
  requestId: string | null;
  shown: PcWakeShown | null;
};

/**
 * "Oyun modunu kapat" (T91): `pc_game_mode_off` -> `pc_game_mode_result`. One request at a time (`pending`: the
 * button shows it); [shown] is the message on screen until the user closes it: the Core's answer (`done` / `failed`,
 * its own text) or what the app knows instead (as `PcWakeShown`).
 */
export type GameModeShown = { kind: "done" | "failed" | "offline" | "no_answer" | "connection_lost"; message: string };
export type GameModeView = { pending: boolean; requestId: string | null; shown: GameModeShown | null };

/** A "Dene" voice sample: a `speak` that belongs to no turn. */
export type VoicePreview = { id: string; failed: boolean };

export type AssistantState = {
  connection: StatusEvent;
  /**
   * A welcome arrived since the client started (T44): a failed attempt before
   * the first one is "could not connect", after it "connection lost". Reset
   * when the client stops (`closed`, e.g. another address or token).
   */
  connectedOnce: boolean;
  sessionId: string | null;
  /** `welcome.features` of the connected Core (empty for an older Core). */
  features: string[];
  /** `welcome.version` of the connected Core (T12.3); null for an older Core. */
  coreVersion: string | null;
  /** `welcome.warnings` of this connection (T12.3); empty when none. */
  warnings: string[];
  /** The PC state from the last `pc` frame of this connection (T13.4); null before one (or from a Core without it). */
  pcState: PcState | null;
  /** Game mode on the PC is on, whoever turned it on (`pc.gameMode`, T91). */
  pcGameMode: boolean;
  /** The development Core's link to the Pi from the last `dev_link` frame (T21.4); null before one (or from a Core without it). */
  devLinkConnected: boolean | null;
  serverState: ServerState;
  capture: CaptureState;
  /**
   * Turn whose reply is playing (speaking phase). With streamed speech it is
   * set from the first `speech_chunk` until the turn's queue has drained
   * after its `final` chunk.
   */
  playing: string | null;
  /** Turn whose `speech` clip has been requested but not received yet. */
  awaitingSpeech: string | null;
  /** The last urgent item this device was asked to speak; `id` is its `playing` / `awaitingSpeech` id. It is in no message. */
  announcement: { id: string; text: string } | null;
  activeTurn: ActiveTurn | null;
  /**
   * A turn the user already sent that the controller is holding back until the
   * Core has wound down a cancelled turn (see controller CANCEL_SETTLE_MS). It
   * becomes `activeTurn` only when it is actually sent, so the old turn's late
   * `state` frames cannot be attributed to it.
   */
  queuedTurn: string | null;
  /** Audio sent as a (possible) voice answer to a pending confirmation. */
  voiceAnswer: string | null;
  /**
   * T42: a "Hey Shadow" recording the Core has not answered yet. The turn `over` that ran or was spoken when it was
   * sent goes on until the Core has found words for Shadow in it (`transcript`), or for good when there are none
   * (`wake_empty`). Speech waits and no other recording starts meanwhile.
   */
  wakeTurn: { id: string; over: string | null } | null;
  messages: ChatMessage[];
  history: HistoryItem[];
  historyLoaded: boolean;
  /**
   * Pending confirmations, oldest first. The Core applies a voice answer to the
   * oldest one, so that is the one shown (see currentConfirm).
   */
  confirms: PendingConfirm[];
  lastResolved: { requestId: string; approved: boolean; by: ConfirmResolvedBy } | null;
  /** Recently cancelled turn ids; late frames for them are dropped. */
  cancelled: string[];
  notice: Notice | null;
  /** Latest `services` frame from the Core (empty until the first one). */
  services: ServiceHealth[];
  voices: VoiceCatalog;
  voicePreview: VoicePreview | null;
  memory: MemoryView;
  dev: DevView;
  notifications: NotificationsView;
  pcPermissions: PcPermissionsView;
  jobs: JobsView;
  health: HealthView;
  names: NamesView;
  pcWake: PcWakeView;
  gameModeOff: GameModeView;
  /** The personal "Hey Shadow" head of the Core (T42); undefined before one was named (or from a Core without the feature). */
  wakewordHead: WakewordHead | null | undefined;
  /** T42: the "Hey Shadow" model installed on the Core; null: none, nobody listens. `undefined`: not told yet. */
  wakewordModel: WakewordModel | null | undefined;
  /** T42: "Konuşurken de dinle", for all devices; `undefined`: not told yet, or a Core that does not know it. */
  wakewordWhileSpeaking: boolean | undefined;
  /** T42: the turn whose cut clip is said again after a "Hey Shadow" without a command, until that clip is over. */
  clipAgain: string | null;
  /** T105: the last turn whose answer was not spoken because the user was in a call. */
  silentAnswer: string | null;
  /** The open `conversation_request` of this page (T88.1). */
  restoreId: string | null;
  answer: AnswerView | null;
};

export type Action =
  | { type: "status"; ev: StatusEvent }
  | { type: "server"; msg: ServerMessage }
  | { type: "user_text_sent"; id: string; text: string; queued?: boolean }
  | { type: "audio_sent"; id: string; queued?: boolean; /** Set for a "Hey Shadow" recording (`wakeTurn`). */ over?: string | null }
  | { type: "pc_grant_sent"; id: string; offerId: string }
  | { type: "queued_turn_sent"; id: string }
  | { type: "queued_turn_dropped"; id: string }
  | { type: "capture"; state: CaptureState }
  | { type: "speech_requested"; id: string; announcement?: string }
  | { type: "playback_started"; id: string }
  | { type: "playback_ended"; id: string }
  | { type: "speech_stopped" }
  /** The cut clip of this turn will be said again; null: that is over. */
  | { type: "clip_again"; id: string | null }
  /** This turn's answer is only shown, because of `setQuiet`. */
  | { type: "answer_silent"; id: string }
  | { type: "barge_in"; turnId: string }
  | { type: "confirm_sent"; requestId: string }
  | { type: "notice"; notice: Notice }
  | { type: "dismiss_notice" }
  | { type: "conversation_left" }
  | { type: "restore_requested"; id: string }
  | { type: "turn_lost"; turnId: string }
  | { type: "answer_requested"; turnId: string; id: string | null }
  | { type: "answer_timeout"; id: string }
  | { type: "answer_closed" }
  | { type: "voices_requested"; id: string }
  | { type: "voices_timeout"; id: string }
  | { type: "voice_preview_requested"; id: string }
  | { type: "memory_requested"; id: string; entryId?: string }
  | { type: "memory_timeout"; id: string }
  | { type: "memory_closed" }
  | { type: "dev_requested"; id: string; acting?: { itemId: string; action: DevAction } }
  | { type: "dev_timeout"; id: string }
  | { type: "notifications_requested"; id: string; acting?: { notificationId: string; action: NotificationAction } }
  | { type: "notifications_timeout"; id: string }
  | { type: "pc_permissions_requested"; id: string; acting?: PcPermissionActing }
  | { type: "pc_permissions_timeout"; id: string }
  | { type: "jobs_requested"; id: string; acting?: { jobId: string; enabled: boolean } }
  | { type: "jobs_timeout"; id: string }
  | { type: "jobs_closed" }
  | { type: "health_requested"; id: string; acting?: HealthChange }
  | { type: "health_timeout"; id: string }
  | { type: "health_closed" }
  | { type: "names_requested"; id: string; deleting?: string }
  | { type: "names_timeout"; id: string }
  | { type: "names_closed" }
  | { type: "pc_wake_requested"; id: string }
  | { type: "pc_wake_offline" }
  | { type: "pc_wake_timeout"; id: string }
  | { type: "pc_wake_dismissed" }
  | { type: "game_mode_off_requested"; id: string }
  | { type: "game_mode_off_offline" }
  | { type: "game_mode_off_timeout"; id: string }
  | { type: "game_mode_off_dismissed" };

export const MAX_MESSAGES = 100;
const MAX_CANCELLED = 20;
const MAX_STALE_MEMORY = 8;
const MAX_STALE_DEV = 8;
const MAX_STALE_NOTIFICATIONS = 8;
const MAX_STALE_PC_PERMISSIONS = 8;
const MAX_STALE_NAMES = 8;
const MAX_STALE_JOBS = 8;
const MAX_STALE_HEALTH = 8;

export const initialState: AssistantState = {
  connection: { status: "closed", attempt: 0 },
  connectedOnce: false,
  sessionId: null,
  features: [],
  coreVersion: null,
  warnings: [],
  pcState: null,
  pcGameMode: false,
  devLinkConnected: null,
  serverState: "idle",
  capture: "off",
  playing: null,
  awaitingSpeech: null,
  announcement: null,
  activeTurn: null,
  queuedTurn: null,
  voiceAnswer: null,
  wakeTurn: null,
  messages: [],
  history: [],
  historyLoaded: false,
  confirms: [],
  lastResolved: null,
  cancelled: [],
  notice: null,
  services: [],
  voices: { status: "idle", requestId: null, defaultVoice: null, voices: [] },
  voicePreview: null,
  memory: { status: "idle", requestId: null, deleting: null, contents: null, errorCode: null, errorMessage: null, staleIds: [] },
  dev: {
    status: "idle",
    requestId: null,
    acting: null,
    items: null,
    open: null,
    canManage: false,
    errorCode: null,
    errorMessage: null,
    staleIds: [],
  },
  notifications: {
    status: "idle",
    requestId: null,
    acting: null,
    items: null,
    unread: null,
    unavailable: false,
    errorCode: null,
    errorMessage: null,
    staleIds: [],
  },
  pcPermissions: {
    status: "idle",
    requestId: null,
    acting: null,
    rows: null,
    unseen: null,
    canManage: false,
    available: null,
    errorCode: null,
    errorMessage: null,
    staleIds: [],
  },
  jobs: { status: "idle", requestId: null, acting: null, items: null, canManage: false, errorCode: null, errorMessage: null, staleIds: [] },
  health: { status: "idle", requestId: null, acting: null, items: null, canManage: false, sync: null, errorTypeId: null, errorCode: null, errorMessage: null, staleIds: [] },
  names: { status: "idle", requestId: null, deleting: null, items: null, errorCode: null, errorMessage: null, staleIds: [] },
  pcWake: { pending: false, requestId: null, shown: null },
  gameModeOff: { pending: false, requestId: null, shown: null },
  wakewordHead: undefined,
  wakewordModel: undefined,
  wakewordWhileSpeaking: undefined,
  clipAgain: null,
  silentAnswer: null,
  restoreId: null,
  answer: null,
};

// ---------------------------------------------------------------------------
// Phase derivation

/** What sounds like "Hey Shadow" in Shadow's own voice. */
const OWN_PHRASE_RE = /(?<!\p{L})hey(?!\p{L})|shadow|şado/iu;

/**
 * T42: Shadow speaks and "Hey Shadow" is listened for all the same: the user can cut in. Not when Shadow may say
 * something like it, which would wake it (docs/20): the whole text must be known. Nor while a clip is said again after a
 * wake that led to nothing: if the clip itself was the cause, it would go on for ever.
 */
export function listensWhileSpeaking(s: AssistantState): boolean {
  const turn = s.playing;
  if (turn === null || s.wakewordWhileSpeaking !== true || s.clipAgain === turn) return false;
  const answer = s.messages.find((m) => m.turnId === turn && m.role === "assistant");
  const text = s.announcement?.id === turn ? s.announcement.text : answer?.partial ? "" : (answer?.text ?? "");
  return text.trim() !== "" && !OWN_PHRASE_RE.test(text);
}

/** The confirmation shown on screen (the oldest pending one). */
export function currentConfirm(s: AssistantState): PendingConfirm | null {
  return s.confirms[0] ?? null;
}

export function derivePhase(s: AssistantState): Phase {
  // Holding the talk button always reads as listening, even while a confirm is
  // pending — that is how the user answers it by voice.
  if (s.capture === "starting" || s.capture === "recording") return "listening";
  if (s.confirms.length > 0 || s.serverState === "awaiting_confirm") return "awaiting_confirm";
  if (s.playing) return "speaking";
  if (
    s.serverState === "thinking" ||
    s.activeTurn !== null ||
    s.queuedTurn !== null ||
    s.voiceAnswer !== null ||
    s.wakeTurn !== null ||
    s.awaitingSpeech !== null ||
    s.capture === "sending"
  ) {
    return "thinking";
  }
  return "idle";
}

/**
 * The turn a barge-in has to cancel, or null. Nothing is cancelled while a
 * confirm is pending: the user is about to answer it by voice, and cancelling
 * would throw the paused turn away.
 */
export function bargeInTarget(s: AssistantState): string | null {
  // serverState covers the gap between `state: awaiting_confirm` and its
  // `confirm_request` frame.
  if (s.confirms.length > 0 || s.serverState === "awaiting_confirm") return null;
  return s.playing ?? s.awaitingSpeech ?? s.activeTurn?.id ?? s.queuedTurn ?? null;
}

/**
 * Whether the "Durdur" button has something to stop (`controller.stop()` is a
 * barge-in without listening). Hidden while recording, and while a confirm is
 * pending: stop() never cancels the paused turn — the confirm is answered with
 * its own buttons or by voice.
 */
export function canStop(s: AssistantState): boolean {
  if (s.capture === "starting" || s.capture === "recording") return false;
  return bargeInTarget(s) !== null;
}

/**
 * A voice sample may be played: nothing of a turn is in flight (a sample would
 * otherwise become the barge-in target instead of the turn), no confirm is
 * pending and the mic is off. A reply that is only being spoken is fine; the
 * sample replaces it.
 */
export function canPreviewVoice(s: AssistantState): boolean {
  return (
    s.connection.status === "connected" &&
    s.capture === "off" &&
    !confirmPending(s) &&
    s.serverState === "idle" &&
    s.activeTurn === null &&
    s.queuedTurn === null &&
    s.voiceAnswer === null &&
    s.wakeTurn === null
  );
}

/** A confirmation is pending (an utterance now is a possible voice answer). */
export function confirmPending(s: AssistantState): boolean {
  return s.confirms.length > 0 || s.serverState === "awaiting_confirm";
}

export function isCancelled(s: AssistantState, turnId: string): boolean {
  return s.cancelled.includes(turnId);
}

/** The connected Core advertised `feature` in its `welcome`. */
export function hasFeature(s: AssistantState, feature: CoreFeature): boolean {
  return s.features.includes(feature);
}

/** "Yeni sohbet" is offered (T88.6): there is something to clear, and the Core can start a new conversation. */
export function canStartConversation(s: AssistantState): boolean {
  return s.connection.status === "connected" && hasFeature(s, "conversation_new") && s.messages.length > 0;
}

/**
 * The permission buttons of an answer can be pressed (T93): nothing else runs, waits or is being recorded, so the
 * refused command never starts next to another turn. An answer that is only being spoken is fine (it is stopped).
 */
export function canGrantPermission(s: AssistantState): boolean {
  return (
    s.connection.status === "connected" &&
    hasFeature(s, "pc_permission_offer") &&
    s.capture === "off" &&
    s.serverState === "idle" &&
    !confirmPending(s) &&
    s.activeTurn === null &&
    s.queuedTurn === null &&
    s.voiceAnswer === null &&
    s.wakeTurn === null
  );
}

/** The memory panel may be offered: connected to a Core with the `memory` feature. */
export function memoryAvailable(s: AssistantState): boolean {
  return s.connection.status === "connected" && hasFeature(s, "memory");
}

/** The same office time and the same marked days, in any order. */
export function sameOfficeDays(a: JobOfficeDays, b: JobOfficeDays): boolean {
  return a.time === b.time && a.days.length === b.days.length && a.days.every((d) => b.days.includes(d));
}

/** The settings may show "Sağlık": connected to a Core with the `health` feature. */
export function healthAvailable(s: AssistantState): boolean {
  return s.connection.status === "connected" && hasFeature(s, "health");
}

/** The settings may show "Zamanlanmış işler": connected to a Core with the `jobs` feature. */
export function jobsAvailable(s: AssistantState): boolean {
  return s.connection.status === "connected" && hasFeature(s, "jobs");
}

/** The "Cihaz adları" panel may be offered: connected to a Core with the `names` feature (independent of `memory`). */
export function namesAvailable(s: AssistantState): boolean {
  return s.connection.status === "connected" && hasFeature(s, "names");
}

/** The Development panel and badge may be offered: connected to a Core with the `dev` feature. */
export function devAvailable(s: AssistantState): boolean {
  return s.connection.status === "connected" && hasFeature(s, "dev");
}

/** The Development badge count (0 = no badge): only while the panel is available. */
export function devBadgeCount(s: AssistantState): number {
  return devAvailable(s) ? (s.dev.open ?? 0) : 0;
}

/**
 * The actions offered for an item, per the docs/08 action table: a rule
 * candidate or a suspended rule can be added / re-opened (only when this
 * device may: `canManage`) or ignored, an active rule removed (`canManage`
 * only), an open note fixed or ignored. Ignored / fixed notes and unknown
 * statuses get none. A voice `misunderstood` note additionally offers the two
 * cause actions (T28.3, `causeEnabled`), whatever its status: setting the cause
 * changes no status. Text notes are always `understanding` and never get them.
 */
export function devItemActions(item: DevItem, canManage: boolean, causeEnabled = false): DevAction[] {
  // An HA urgency suggestion: "Kabul" / "Yok say" (any device).
  if (item.type === "note" && item.kind === HA_URGENCY_KIND) return item.status === "open" ? ["accept", "ignore"] : [];
  if (item.type === "note" && item.kind === MISUNDERSTOOD_KIND) {
    const base: DevAction[] = item.status === "open" ? ["fixed", "ignore"] : [];
    return item.input === "voice" && causeEnabled ? [...base, "cause_stt", "cause_understanding"] : base;
  }
  if (item.type === "rule") {
    if (item.status === "candidate" || item.status === "suspended") return canManage ? ["add_rule", "ignore"] : ["ignore"];
    return item.status === "active" && canManage ? ["remove_rule"] : [];
  }
  return item.status === "open" ? ["fixed", "ignore"] : [];
}

/** Development note kind of a turn the user flagged with "yanlış anladın" (Core feature `dev_misunderstood`). */
export const MISUNDERSTOOD_KIND = "misunderstood";

/** The cause buttons may be offered: the Development tab is available and the Core has `dev_misunderstood`. */
export function devMisunderstoodAvailable(s: AssistantState): boolean {
  return devAvailable(s) && hasFeature(s, "dev_misunderstood");
}

/** The inbox and its badge may be offered: connected to a Core with the `notifications` feature. */
export function notificationsAvailable(s: AssistantState): boolean {
  return s.connection.status === "connected" && hasFeature(s, "notifications");
}

/** Development note kind of an HA urgency suggestion (Core feature `ha_urgency_feedback`). */
export const HA_URGENCY_KIND = "ha_urgency";
/** Inbox source of Home Assistant alerts: the only items with "Bu acildi" / "Acil değildi". */
export const HA_SOURCE = "ha";

/** "Bu acildi" / "Acil değildi" may be offered: the inbox is available and the Core has `ha_urgency_feedback`. */
export function notificationsUrgencyFeedbackAvailable(s: AssistantState): boolean {
  return notificationsAvailable(s) && hasFeature(s, "ha_urgency_feedback");
}

/** The two urgency signals are offered on this item: an HA alert, with the feature. */
export function urgencyFeedbackOffered(item: NotificationInfo, available: boolean): boolean {
  // T49: the Core marks an `ha` item that never takes feedback (`ha:access`) with `urgencyFeedback:false`.
  return available && item.source === HA_SOURCE && item.urgencyFeedback !== false;
}

/** "Tekrar gösterme" (`suppress`) may be offered: the inbox is available and the Core has `notifications_suppress`. */
export function notificationsSuppressAvailable(s: AssistantState): boolean {
  return notificationsAvailable(s) && hasFeature(s, "notifications_suppress");
}

/** The inbox badge count (0 = no count): only while the inbox is available. */
export function notificationsBadgeCount(s: AssistantState): number {
  return notificationsAvailable(s) ? (s.notifications.unread ?? 0) : 0;
}

/** The Core could not read its notifications file (badge "!", panel "Bildirimler okunamadı"): only while the inbox is available. */
export function notificationsUnavailable(s: AssistantState): boolean {
  return notificationsAvailable(s) && s.notifications.unavailable;
}

/**
 * The "prova" band (T11.5): connected to a Core that announces `rehearsal`.
 * A welcome without it (e.g. after reconnecting to the live Core) removes it.
 */
export function rehearsalBand(s: AssistantState): boolean {
  return s.connection.status === "connected" && hasFeature(s, "rehearsal");
}

/**
 * The "dev" band (T21.1, docs/13 §7.7): connected to the development Core (`dev_core`).
 * A welcome without it (e.g. after reconnecting to the Pi Core) removes it.
 */
export function devCoreBand(s: AssistantState): boolean {
  return s.connection.status === "connected" && hasFeature(s, "dev_core");
}

/**
 * The "[dev] Pi'ye ulaşılamıyor" band (T21.4, docs/13 §7.7 M7): connected to the
 * development Core (`dev_core`) and its last `dev_link` said the Pi link is not
 * up. Nothing before the first `dev_link` (an older development Core sends none).
 */
export function devLinkDownBand(s: AssistantState): boolean {
  return devCoreBand(s) && s.devLinkConnected === false;
}

/**
 * The version band (T12.3, docs/13 §6.1 M3): connected to a Core that flagged
 * `version_base` (another X.Y than this client). A welcome without it removes it.
 */
export function versionBaseBand(s: AssistantState): boolean {
  return s.connection.status === "connected" && s.warnings.includes("version_base");
}

/**
 * The PC band (T13.4, docs/13 §2.2 "UI band"): connected to a Core with
 * `pc_status` that reported `off`, `no_session` or `dev`; `full` and "not yet
 * known" show nothing. The wake button is not part of it (T22.2).
 */
export function pcBand(s: AssistantState): Exclude<PcState, "full"> | null {
  if (s.connection.status !== "connected" || !hasFeature(s, "pc_status")) return null;
  return s.pcState === null || s.pcState === "full" ? null : s.pcState;
}

/**
 * "Bilgisayarı uyandır" is offered (T65.2): the Core listed `pc_wake` in its last welcome. Kept
 * while the connection is down (the entry then says why nothing is sent); the PC band shows it
 * only while connected anyway.
 */
export function pcWakeOffered(s: AssistantState): boolean {
  return hasFeature(s, "pc_wake");
}

/**
 * The game mode band with "Oyun modunu kapat" (T91): connected to a Core with `pc_game_mode` that reports
 * game mode on. Voice does not work then, so this button (or typing) is the way back.
 */
export function gameModeBand(s: AssistantState): boolean {
  return s.connection.status === "connected" && hasFeature(s, "pc_game_mode") && s.pcGameMode;
}

/** The PC band offers "Bilgisayarı uyandır" only for `off` (docs/13 §2.2; never in `dev`, P2). */
export function pcBandOffersWake(band: ReturnType<typeof pcBand>): boolean {
  return band === "off";
}

/** The İzinler page and its count may be offered: connected to a Core with the `pc_permissions` feature. */
export function pcPermissionsAvailable(s: AssistantState): boolean {
  return s.connection.status === "connected" && hasFeature(s, "pc_permissions");
}

/**
 * The İzinler page may offer "Kaldır" (T39): the Core also lists `pc_permissions_delete`. An older
 * Core would answer the frame `bad_request`, so without the feature the button is not shown.
 */
export function pcPermissionsDeleteAvailable(s: AssistantState): boolean {
  return pcPermissionsAvailable(s) && hasFeature(s, "pc_permissions_delete");
}

/** The İzinler count (0 = no count): rows not yet seen, only while the page is available. */
export function pcPermissionsBadgeCount(s: AssistantState): number {
  return pcPermissionsAvailable(s) ? (s.pcPermissions.unseen ?? 0) : 0;
}

/** Actions that ask every time even with the switch on (docs/11 decision 5). */
export const RISKY_PC_ACTIONS: readonly string[] = ["force_close_app", "sleep", "shutdown", "restart"];

export function isRiskyPcAction(action: string): boolean {
  return RISKY_PC_ACTIONS.includes(action);
}

/**
 * The page's headings (T35.1), in page order. `other` collects a group this
 * client does not know (a newer Core) and rows it cannot place.
 */
export const PC_PERMISSION_GROUP_ORDER = ["power", "apps", "games", "sites", "search", "watch", "audio", "other"] as const;
export type PcPermissionGroupKey = (typeof PC_PERMISSION_GROUP_ORDER)[number];

/**
 * The heading of one row: the Core's `group` (T35.1); from an older Core
 * without it, the best guess from `kind` / `action`. That guess cannot tell
 * series / film searches from the other media searches (both `media_search`),
 * so it puts them all under "search".
 */
export function pcPermissionGroupOf(r: PcPermissionRow): PcPermissionGroupKey {
  if (r.group) return (PC_PERMISSION_GROUP_ORDER as readonly string[]).includes(r.group) ? (r.group as PcPermissionGroupKey) : "other";
  switch (r.kind) {
    case "app":
      return "apps";
    case "steam":
    case "epic":
    case "battlenet":
      return "games";
    case "site":
      return "sites";
    case "search":
      return "search";
    case "system":
      if (r.action === "volume" || r.action === "media") return "audio";
      return ["lock", "sleep", "shutdown", "restart"].includes(r.action) ? "power" : "other";
    default:
      return "other";
  }
}

/** One heading of the page with its rows; `fresh` marks a row "yeni". */
export type PcPermissionSection = { group: PcPermissionGroupKey; rows: Array<{ row: PcPermissionRow; fresh: boolean }> };

/**
 * The page's sections (docs/11 D3 UI, T35.1): one per heading in
 * PC_PERMISSION_GROUP_ORDER, a heading without rows left out. Inside a heading
 * the new rows first (marked), then the ones that are on, then the ones that
 * are off, each in the Core's order (most recently requested first). A row is
 * new while the Core reports it unseen or while it is in `freshIds` (the rows
 * that were new when the page opened: they stay marked after
 * `pc_permissions_seen` until the page is closed).
 */
export function pcPermissionSections(rows: readonly PcPermissionRow[], freshIds: ReadonlySet<string> = new Set()): PcPermissionSection[] {
  const isFresh = (r: PcPermissionRow) => !r.seen || freshIds.has(r.rowId);
  const rank = (r: PcPermissionRow) => (isFresh(r) ? 0 : r.enabled ? 1 : 2);
  const out: PcPermissionSection[] = [];
  for (const group of PC_PERMISSION_GROUP_ORDER) {
    const list = rows.filter((r) => pcPermissionGroupOf(r) === group);
    if (list.length === 0) continue;
    // Array.prototype.sort is stable: the Core's order is kept within each rank.
    const sorted = [...list].sort((a, b) => rank(a) - rank(b));
    out.push({ group, rows: sorted.map((row) => ({ row, fresh: isFresh(row) })) });
  }
  return out;
}

/** The action that toggles an item: `read` while unread, `unread` once read. */
export function notificationToggleAction(item: NotificationInfo): "read" | "unread" {
  return item.readAt === null ? "read" : "unread";
}

/** Inbox order (as the Core lists it): most recently updated first, then by id. */
function byUpdated(a: NotificationInfo, b: NotificationInfo): number {
  return Date.parse(b.updatedAt) - Date.parse(a.updatedAt) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/**
 * Applies a `notification` broadcast (new or changed item) to the loaded
 * inbox. Before the first list the item is not stored: that list is computed
 * after the change (frames on one socket keep their order), so it holds the
 * item. The badge moves by the item's own unread change.
 */
function upsertNotification(n: NotificationsView, item: NotificationInfo): NotificationsView {
  if (n.items === null) return n;
  const old = n.items.find((i) => i.id === item.id);
  const delta = (item.readAt === null ? 1 : 0) - (old && old.readAt === null ? 1 : 0);
  const items = [...n.items.filter((i) => i.id !== item.id), item].sort(byUpdated);
  return { ...n, items, unread: n.unread === null ? null : Math.max(0, n.unread + delta) };
}

/** Applies a `notification_removed` broadcast. */
function removeNotification(n: NotificationsView, id: string): NotificationsView {
  if (n.items === null) return n;
  const old = n.items.find((i) => i.id === id);
  if (!old) return n;
  const unread = n.unread === null ? null : Math.max(0, n.unread - (old.readAt === null ? 1 : 0));
  return { ...n, items: n.items.filter((i) => i.id !== id), unread };
}

/** A failed or unanswered inbox request (keeps the shown items). Only the Core's `notifications_unavailable` sets `unavailable`. */
function notificationsFailed(n: NotificationsView, code: string, message?: string): NotificationsView {
  return {
    ...n,
    status: "error",
    acting: null,
    unavailable: n.unavailable || code === "notifications_unavailable",
    errorCode: code,
    errorMessage: message ?? null,
  };
}

/** A failed or unanswered PC permission request (keeps the shown rows). */
function pcPermissionsFailed(p: PcPermissionsView, code: string, message?: string): PcPermissionsView {
  return { ...p, status: "error", acting: null, errorCode: code, errorMessage: message ?? null };
}

/** A failed or unanswered Development request (keeps the shown items). */
function devFailed(d: DevView, code: string, message?: string): DevView {
  return { ...d, status: "error", acting: null, errorCode: code, errorMessage: message ?? null };
}

/** A failed or unanswered scheduled-jobs request (keeps the shown items). */
function jobsFailed(j: JobsView, code: string, message?: string): JobsView {
  return { ...j, status: "error", acting: null, errorCode: code, errorMessage: message ?? null };
}

/** A failed or unanswered health request (keeps the shown items); a failed change is said in its row. */
function healthFailed(h: HealthView, code: string, message?: string): HealthView {
  return { ...h, status: "error", acting: null, errorTypeId: h.acting?.typeId ?? null, errorCode: code, errorMessage: message ?? null };
}

/** A failed or unanswered device-names request (keeps the shown items). */
function namesFailed(n: NamesView, code: string, message?: string): NamesView {
  return { ...n, status: "error", deleting: null, errorCode: code, errorMessage: message ?? null };
}

/** A failed or unanswered memory request (keeps the shown contents). */
function memoryFailed(m: MemoryView, code: string, message?: string): MemoryView {
  return { ...m, status: "error", deleting: null, errorCode: code, errorMessage: message ?? null };
}

/** Should an incoming `speech` clip be played? */
export function shouldPlaySpeech(s: AssistantState, turnId: string): boolean {
  return s.awaitingSpeech === turnId && !isCancelled(s, turnId);
}

// ---------------------------------------------------------------------------
// Helpers

export const keyOf = (turnId: string, role: ChatMessage["role"]) => `${turnId}:${role}`;

function upsertMessage(
  messages: ChatMessage[],
  turnId: string,
  role: ChatMessage["role"],
  update: (m: ChatMessage) => ChatMessage,
): ChatMessage[] {
  const key = keyOf(turnId, role);
  const i = messages.findIndex((m) => m.key === key);
  if (i >= 0) {
    const next = messages.slice();
    next[i] = update(messages[i]);
    return next;
  }
  const created = update({ key, turnId, role, text: "", pending: true, tools: [] });
  return [...messages, created].slice(-MAX_MESSAGES);
}

/**
 * Server activity for `turnId`: marks the active turn as seen. A frame for a
 * pending voice answer means the Core started a real turn from it (the confirm
 * had already gone, e.g. by timeout), so it becomes the active turn. So does a
 * turn this side does not know while the Core is not idle: after a reconnect
 * the Core goes on with the turn of the lost socket (docs/02 *Turn handover*),
 * and only an active turn can be stopped.
 */
function touchTurn(s: AssistantState, turnId: string): Pick<AssistantState, "activeTurn" | "voiceAnswer"> {
  if (s.voiceAnswer === turnId) return { activeTurn: { id: turnId, seen: true }, voiceAnswer: null };
  const adopt = !s.activeTurn && s.serverState !== "idle" && !isCancelled(s, turnId);
  const activeTurn = adopt || s.activeTurn?.id === turnId ? { id: turnId, seen: true } : s.activeTurn;
  return { activeTurn, voiceAnswer: s.voiceAnswer };
}

/** Marks the messages of a turn that never reached the Core as failed. */
function failTurn(messages: ChatMessage[], turnId: string): ChatMessage[] {
  return messages.map((m) => (m.turnId === turnId ? { ...m, pending: false, failed: true } : m));
}

/** Changes the permission buttons that `match`; `undefined` takes them away. */
function updateOffers(
  messages: ChatMessage[],
  match: (o: PermissionOffer) => boolean,
  update: (o: PermissionOffer) => PermissionOffer | undefined,
): ChatMessage[] {
  if (!messages.some((m) => m.permission && match(m.permission))) return messages;
  return messages.map((m) => {
    if (!m.permission || !match(m.permission)) return m;
    const { permission, ...rest } = m;
    const next = update(permission);
    return next ? { ...rest, permission: next } : rest;
  });
}

/** Buttons not used yet end with their Core session; a Core that kept it offers them again. */
const dropOffers = (messages: ChatMessage[]): ChatMessage[] =>
  updateOffers(messages, (o) => o.state === "open" || o.state === "sent", () => undefined);

/** A new user turn: active at once, or held back by the controller (queued). */
function startTurn(s: AssistantState, id: string, queued?: boolean): Pick<AssistantState, "activeTurn" | "queuedTurn"> {
  return queued ? { activeTurn: s.activeTurn, queuedTurn: id } : { activeTurn: { id, seen: false }, queuedTurn: s.queuedTurn };
}

// ---------------------------------------------------------------------------
// Reducer

export function reducer(s: AssistantState, a: Action): AssistantState {
  switch (a.type) {
    case "status": {
      const connectedOnce = a.ev.status === "connected" ? true : a.ev.status === "closed" ? false : s.connectedOnce;
      const next = { ...s, connection: a.ev, connectedOnce };
      // 4400 arrives right after an id-less `error bad_request`; the
      // "incompatible" banner says it all, so that notice is dropped.
      if (a.ev.status === "incompatible" && s.notice && !s.notice.turnId) next.notice = null;
      if (a.ev.status === "connected") return { ...next, notice: s.notice?.code === "connection" ? null : s.notice };
      // Nothing in flight is known to go on: a Core that kept the turn names it
      // again after the next welcome (touchTurn). A queued turn was never sent.
      const kept = s.queuedTurn ? failTurn(s.messages, s.queuedTurn) : s.messages;
      // The Core may have finished them: the controller asks after the next welcome (T88.5).
      const cut = kept.filter((m) => m.pending || m.turnId === s.activeTurn?.id).map((m) => m.turnId);
      const messages = dropOffers(markCut(kept, cut));
      return {
        ...next,
        voices: s.voices.status === "loading" ? initialState.voices : s.voices,
        // Its answer can no longer arrive.
        memory: s.memory.status === "loading" ? memoryFailed(s.memory, "connection") : s.memory,
        dev: s.dev.status === "loading" ? devFailed(s.dev, "connection") : s.dev,
        notifications: s.notifications.status === "loading" ? notificationsFailed(s.notifications, "connection") : s.notifications,
        pcPermissions: s.pcPermissions.status === "loading" ? pcPermissionsFailed(s.pcPermissions, "connection") : s.pcPermissions,
        jobs: s.jobs.status === "loading" ? jobsFailed(s.jobs, "connection") : s.jobs,
        health: s.health.status === "loading" ? healthFailed(s.health, "connection") : s.health,
        names: s.names.status === "loading" ? namesFailed(s.names, "connection") : s.names,
        // A wake's answer can no longer arrive; whether wake-svc got it is not known.
        pcWake: s.pcWake.pending
          ? { pending: false, requestId: null, shown: { kind: "connection_lost", message: "" } }
          : { ...s.pcWake, requestId: null },
        gameModeOff: s.gameModeOff.pending
          ? { pending: false, requestId: null, shown: { kind: "connection_lost", message: "" } }
          : { ...s.gameModeOff, requestId: null },
        serverState: "idle",
        activeTurn: null,
        queuedTurn: null,
        voiceAnswer: null,
        wakeTurn: null,
        awaitingSpeech: null,
        confirms: [],
        messages: messages.map((m) =>
          m.pending ? { ...m, pending: false, failed: m.role === "user" && !m.text, ...(m.role === "assistant" && m.text !== "" ? { partial: true as const } : {}) } : m,
        ),
      };
    }

    case "user_text_sent":
      return {
        ...s,
        ...startTurn(s, a.id, a.queued),
        messages: upsertMessage(s.messages, a.id, "user", (m) => ({ ...m, text: a.text, pending: false })),
        notice: null,
      };

    case "audio_sent": {
      // While a confirm is pending the utterance is first a possible voice
      // answer: it must not replace the paused turn as the active one.
      const turn =
        a.over !== undefined ? { wakeTurn: { id: a.id, over: a.over } } : confirmPending(s) && !a.queued ? { voiceAnswer: a.id } : startTurn(s, a.id, a.queued);
      return {
        ...s,
        ...turn,
        capture: "off",
        messages: upsertMessage(s.messages, a.id, "user", (m) => ({ ...m, pending: true })),
        notice: null,
      };
    }

    case "pc_grant_sent":
      return {
        ...s,
        activeTurn: { id: a.id, seen: false },
        // The turn has no words of the user, so its answer stands there from the start: a connection lost before
        // its first frame leaves something to mark and to ask for (T88.5), as the question of a typed turn does.
        messages: upsertMessage(
          updateOffers(s.messages, (o) => o.offerId === a.offerId, (o) => ({ ...o, state: "sent", grantId: a.id })),
          a.id,
          "assistant",
          (m) => m,
        ),
        notice: null,
      };

    case "queued_turn_sent":
      return s.queuedTurn === a.id ? { ...s, queuedTurn: null, activeTurn: { id: a.id, seen: false } } : s;

    case "queued_turn_dropped":
      return s.queuedTurn === a.id ? { ...s, queuedTurn: null, messages: failTurn(s.messages, a.id) } : s;

    case "capture":
      return { ...s, capture: a.state };

    case "speech_requested":
      return {
        ...s,
        awaitingSpeech: a.id,
        announcement: a.announcement === undefined ? s.announcement : { id: a.id, text: a.announcement },
      };

    case "playback_started":
      return { ...s, playing: a.id, awaitingSpeech: s.awaitingSpeech === a.id ? null : s.awaitingSpeech };

    case "playback_ended":
      return s.playing === a.id ? { ...s, playing: null } : s;

    case "clip_again":
      return { ...s, clipAgain: a.id };

    case "answer_silent":
      return { ...s, silentAnswer: a.id };

    case "speech_stopped":
      return { ...s, playing: null, awaitingSpeech: null };

    case "barge_in":
      return {
        ...s,
        playing: s.playing === a.turnId ? null : s.playing,
        awaitingSpeech: s.awaitingSpeech === a.turnId ? null : s.awaitingSpeech,
        activeTurn: s.activeTurn?.id === a.turnId ? null : s.activeTurn,
        queuedTurn: s.queuedTurn === a.turnId ? null : s.queuedTurn,
        wakeTurn: s.wakeTurn?.id === a.turnId ? null : s.wakeTurn,
        cancelled: [...s.cancelled.filter((id) => id !== a.turnId), a.turnId].slice(-MAX_CANCELLED),
        messages: s.messages.map((m) =>
          m.turnId === a.turnId && ((m.role === "assistant" && m.pending) || s.queuedTurn === a.turnId)
            ? { ...m, pending: false, cancelled: true }
            : m,
        ),
      };

    case "confirm_sent":
      return {
        ...s,
        confirms: s.confirms.map((c) => (c.requestId === a.requestId ? { ...c, responding: true } : c)),
      };

    case "notice":
      return { ...s, notice: a.notice };

    case "dismiss_notice":
      return { ...s, notice: null };

    case "conversation_left": {
      // Nothing of it may come back: not a restore still on its way, not a late frame of a turn (`cancelled`).
      const left = [
        ...s.messages.filter((m) => m.pending).map((m) => m.turnId),
        ...s.confirms.map((c) => c.turnId),
        ...[s.activeTurn?.id, s.queuedTurn, s.voiceAnswer, s.wakeTurn?.id, s.playing, s.awaitingSpeech].filter((id) => typeof id === "string"),
      ];
      return {
        ...s,
        messages: [],
        restoreId: null,
        // No card is open any more; its turn still winds down on the Core.
        serverState: s.serverState === "awaiting_confirm" ? "thinking" : s.serverState,
        activeTurn: null,
        queuedTurn: null,
        voiceAnswer: null,
        wakeTurn: null,
        playing: null,
        awaitingSpeech: null,
        confirms: [],
        lastResolved: null,
        notice: null,
        cancelled: [...new Set([...s.cancelled, ...left])].slice(-MAX_CANCELLED),
      };
    }

    case "restore_requested":
      return { ...s, restoreId: a.id };

    case "turn_lost":
      return { ...s, messages: markLost(s.messages, a.turnId) };

    case "answer_requested":
      return { ...s, answer: { turnId: a.turnId, requestId: a.id, status: a.id === null ? "missing" : "loading", items: [] } };

    case "answer_timeout":
      return s.answer?.status === "loading" && s.answer.requestId === a.id ? { ...s, answer: { ...s.answer, status: "missing" } } : s;

    case "answer_closed":
      return s.answer ? { ...s, answer: null } : s;

    case "voices_requested":
      return { ...s, voices: { ...s.voices, status: "loading", requestId: a.id } };

    case "voices_timeout":
      return s.voices.status === "loading" && s.voices.requestId === a.id
        ? { ...s, voices: { ...s.voices, status: "unavailable" } }
        : s;

    case "voice_preview_requested":
      return { ...s, voicePreview: { id: a.id, failed: false }, awaitingSpeech: a.id };

    case "memory_requested": {
      const prev = s.memory.requestId;
      const staleIds = prev && prev !== a.id ? [...s.memory.staleIds, prev].slice(-MAX_STALE_MEMORY) : s.memory.staleIds;
      return {
        ...s,
        memory: { ...s.memory, status: "loading", requestId: a.id, deleting: a.entryId ?? null, errorCode: null, errorMessage: null, staleIds },
      };
    }

    case "memory_timeout":
      return s.memory.status === "loading" && s.memory.requestId === a.id
        ? { ...s, memory: memoryFailed(s.memory, "timeout") }
        : s;

    case "memory_closed": {
      // The panel was closed: the request in flight (or its late answer after
      // a timeout) no longer belongs to anything shown. A delete already sent
      // cannot be taken back (no frame for it); the next open lists anew.
      const m = s.memory;
      if (m.requestId === null) return s;
      return {
        ...s,
        memory: {
          ...m,
          status: m.contents ? "ready" : "idle",
          requestId: null,
          deleting: null,
          errorCode: null,
          errorMessage: null,
          staleIds: [...m.staleIds, m.requestId].slice(-MAX_STALE_MEMORY),
        },
      };
    }

    case "dev_requested": {
      const prev = s.dev.requestId;
      const staleIds = prev && prev !== a.id ? [...s.dev.staleIds, prev].slice(-MAX_STALE_DEV) : s.dev.staleIds;
      return {
        ...s,
        dev: { ...s.dev, status: "loading", requestId: a.id, acting: a.acting ?? null, errorCode: null, errorMessage: null, staleIds },
      };
    }

    case "dev_timeout":
      return s.dev.status === "loading" && s.dev.requestId === a.id ? { ...s, dev: devFailed(s.dev, "timeout") } : s;

    case "notifications_requested": {
      const n = s.notifications;
      const prev = n.requestId;
      const staleIds = prev && prev !== a.id ? [...n.staleIds, prev].slice(-MAX_STALE_NOTIFICATIONS) : n.staleIds;
      return {
        ...s,
        notifications: { ...n, status: "loading", requestId: a.id, acting: a.acting ?? null, errorCode: null, errorMessage: null, staleIds },
      };
    }

    case "notifications_timeout":
      return s.notifications.status === "loading" && s.notifications.requestId === a.id
        ? { ...s, notifications: notificationsFailed(s.notifications, "timeout") }
        : s;

    case "pc_permissions_requested": {
      const p = s.pcPermissions;
      const prev = p.requestId;
      const staleIds = prev && prev !== a.id ? [...p.staleIds, prev].slice(-MAX_STALE_PC_PERMISSIONS) : p.staleIds;
      return {
        ...s,
        pcPermissions: { ...p, status: "loading", requestId: a.id, acting: a.acting ?? null, errorCode: null, errorMessage: null, staleIds },
      };
    }

    case "pc_permissions_timeout":
      return s.pcPermissions.status === "loading" && s.pcPermissions.requestId === a.id
        ? { ...s, pcPermissions: pcPermissionsFailed(s.pcPermissions, "timeout") }
        : s;

    case "jobs_requested": {
      const j = s.jobs;
      const staleIds = j.requestId && j.requestId !== a.id ? [...j.staleIds, j.requestId].slice(-MAX_STALE_JOBS) : j.staleIds;
      return { ...s, jobs: { ...j, status: "loading", requestId: a.id, acting: a.acting ?? null, errorCode: null, errorMessage: null, staleIds } };
    }

    case "jobs_timeout":
      return s.jobs.status === "loading" && s.jobs.requestId === a.id ? { ...s, jobs: jobsFailed(s.jobs, "timeout") } : s;

    case "jobs_closed": {
      // As `names_closed`; a change already sent stays done on the Core.
      const j = s.jobs;
      if (j.requestId === null) return s;
      return {
        ...s,
        jobs: {
          ...j,
          status: j.items ? "ready" : "idle",
          requestId: null,
          acting: null,
          errorCode: null,
          errorMessage: null,
          staleIds: [...j.staleIds, j.requestId].slice(-MAX_STALE_JOBS),
        },
      };
    }

    case "health_requested": {
      const h = s.health;
      const staleIds = h.requestId && h.requestId !== a.id ? [...h.staleIds, h.requestId].slice(-MAX_STALE_HEALTH) : h.staleIds;
      return { ...s, health: { ...h, status: "loading", requestId: a.id, acting: a.acting ?? null, errorTypeId: null, errorCode: null, errorMessage: null, staleIds } };
    }

    case "health_timeout":
      return s.health.status === "loading" && s.health.requestId === a.id ? { ...s, health: healthFailed(s.health, "timeout") } : s;

    case "health_closed": {
      // As `jobs_closed`.
      const h = s.health;
      if (h.requestId === null) return s;
      return {
        ...s,
        health: {
          ...h,
          status: h.items ? "ready" : "idle",
          requestId: null,
          acting: null,
          errorTypeId: null,
          errorCode: null,
          errorMessage: null,
          staleIds: [...h.staleIds, h.requestId].slice(-MAX_STALE_HEALTH),
        },
      };
    }

    case "names_requested": {
      const prev = s.names.requestId;
      const staleIds = prev && prev !== a.id ? [...s.names.staleIds, prev].slice(-MAX_STALE_NAMES) : s.names.staleIds;
      return {
        ...s,
        names: { ...s.names, status: "loading", requestId: a.id, deleting: a.deleting ?? null, errorCode: null, errorMessage: null, staleIds },
      };
    }

    case "pc_wake_requested":
      return { ...s, pcWake: { pending: true, requestId: a.id, shown: { kind: "sending", message: "" } } };

    case "pc_wake_offline":
      return { ...s, pcWake: { ...s.pcWake, shown: { kind: "offline", message: "" } } };

    case "pc_wake_timeout":
      // The id stays: a late answer still replaces this text.
      return s.pcWake.pending && s.pcWake.requestId === a.id
        ? { ...s, pcWake: { ...s.pcWake, pending: false, shown: { kind: "no_answer", message: "" } } }
        : s;

    case "pc_wake_dismissed":
      return s.pcWake.shown === null ? s : { ...s, pcWake: { ...s.pcWake, shown: null } };

    case "game_mode_off_requested":
      return { ...s, gameModeOff: { pending: true, requestId: a.id, shown: null } };

    case "game_mode_off_offline":
      return { ...s, gameModeOff: { ...s.gameModeOff, shown: { kind: "offline", message: "" } } };

    case "game_mode_off_timeout":
      // The id stays: a late answer still replaces this text.
      return s.gameModeOff.pending && s.gameModeOff.requestId === a.id
        ? { ...s, gameModeOff: { ...s.gameModeOff, pending: false, shown: { kind: "no_answer", message: "" } } }
        : s;

    case "game_mode_off_dismissed":
      return s.gameModeOff.shown === null ? s : { ...s, gameModeOff: { ...s.gameModeOff, shown: null } };

    case "names_timeout":
      return s.names.status === "loading" && s.names.requestId === a.id ? { ...s, names: namesFailed(s.names, "timeout") } : s;

    case "names_closed": {
      // As `memory_closed`: the request in flight no longer belongs to anything
      // shown; a delete already sent stays done on the Core.
      const n = s.names;
      if (n.requestId === null) return s;
      return {
        ...s,
        names: {
          ...n,
          status: n.items ? "ready" : "idle",
          requestId: null,
          deleting: null,
          errorCode: null,
          errorMessage: null,
          staleIds: [...n.staleIds, n.requestId].slice(-MAX_STALE_NAMES),
        },
      };
    }

    case "server":
      return reduceServer(s, a.msg);
  }
}

function reduceServer(s: AssistantState, msg: ServerMessage): AssistantState {
  switch (msg.type) {
    case "welcome":
      return {
        ...s,
        sessionId: msg.sessionId,
        features: msg.features ?? [],
        coreVersion: msg.version ?? null,
        warnings: msg.warnings ?? [],
        // A (possibly different) Core sends its own `pc` right after welcome, if it has the feature.
        pcState: null,
        pcGameMode: false,
        wakewordHead: undefined,
        wakewordModel: undefined,
        wakewordWhileSpeaking: undefined,
        // Same for `dev_link` (role dev only).
        devLinkConnected: null,
        serverState: "idle",
        activeTurn: null,
        queuedTurn: null,
        voiceAnswer: null,
        wakeTurn: null,
        awaitingSpeech: null,
        confirms: [],
        // A (possibly different) Core sends its own list right after welcome.
        services: [],
        // Its voices may differ too; the settings panel asks again.
        voices: initialState.voices,
        voicePreview: null,
        // Another Core may have other (or no) memory; the panel asks again.
        memory: initialState.memory,
        // Same for the Development items and the badge (the controller asks again).
        dev: initialState.dev,
        // And the inbox (the controller asks again, also for the phone catch-up).
        notifications: initialState.notifications,
        // And the PC permission list and its count (the controller asks again).
        pcPermissions: initialState.pcPermissions,
        // And the scheduled jobs (the settings ask again).
        jobs: initialState.jobs,
        // And the health data types (same).
        health: initialState.health,
        // And the confirmed device names (the panel asks again).
        names: initialState.names,
      };

    case "state": {
      let activeTurn = s.activeTurn;
      if (msg.state !== "idle" && activeTurn) activeTurn = { ...activeTurn, seen: true };
      if (msg.state === "idle" && activeTurn?.seen) activeTurn = null;
      // A turn starting while nothing else runs and no confirm is left can only
      // be the pending voice answer, which the Core took as a new request
      // (its confirm had already gone). Own it now so it can be cancelled.
      let voiceAnswer = s.voiceAnswer;
      if (msg.state === "thinking" && !activeTurn && voiceAnswer && s.confirms.length === 0) {
        activeTurn = { id: voiceAnswer, seen: true };
        voiceAnswer = null;
      }
      // awaiting_confirm without its confirm_request yet still shows the phase;
      // leaving it clears a card the Core no longer waits for.
      const confirms = msg.state === "idle" ? [] : s.confirms;
      return { ...s, serverState: msg.state, activeTurn, voiceAnswer, confirms };
    }

    case "transcript":
      // Spoken into a conversation the user has left (T88.6).
      if (isCancelled(s, msg.id) && !s.messages.some((m) => m.turnId === msg.id)) return s;
      return {
        ...s,
        // A transcript alone does not promote a voice answer: the Core may
        // still apply it to the confirm (then `confirm_resolved` follows).
        // Not `seen`: the replaced turn's `idle` still comes (T42).
        activeTurn: s.wakeTurn?.id === msg.id ? { id: msg.id, seen: false } : s.voiceAnswer === msg.id ? s.activeTurn : touchTurn(s, msg.id).activeTurn,
        wakeTurn: s.wakeTurn?.id === msg.id ? null : s.wakeTurn,
        messages: upsertMessage(clearCut(s.messages, msg.id), msg.id, "user", (m) => ({ ...m, text: msg.text, pending: false, failed: false })),
      };

    case "assistant_delta":
      if (isCancelled(s, msg.id)) return s;
      return {
        ...s,
        ...touchTurn(s, msg.id),
        messages: upsertMessage(clearCut(s.messages, msg.id), msg.id, "assistant", (m) => ({ ...m, text: m.text + msg.text, pending: true })),
      };

    case "assistant_done":
      if (isCancelled(s, msg.id)) return s;
      return {
        ...s,
        ...touchTurn(s, msg.id),
        messages: upsertMessage(clearCut(s.messages, msg.id), msg.id, "assistant", (m) => ({ ...m, text: msg.text, pending: false, partial: undefined })),
      };

    case "pc_permission_offer":
      // Not marked as turn activity: the turn is over. Without its answer on screen there is no place for the buttons.
      return {
        ...s,
        messages: s.messages.map((m) =>
          m.key === keyOf(msg.id, "assistant")
            ? { ...m, permission: { offerId: msg.offerId, label: msg.label, action: msg.action, state: "open" as const } }
            : m,
        ),
      };

    case "pc_permission_offer_closed": {
      const { by, offerId } = msg;
      return { ...s, messages: updateOffers(s.messages, (o) => o.offerId === offerId, (o) => (by === "dropped" ? undefined : { ...o, state: by })) };
    }

    case "tool":
      if (isCancelled(s, msg.id)) return s;
      return {
        ...s,
        ...touchTurn(s, msg.id),
        messages: upsertMessage(clearCut(s.messages, msg.id), msg.id, "assistant", (m) => {
          const tools = m.tools.filter((t) => t.name !== msg.name);
          return { ...m, tools: [...tools, { name: msg.name, status: msg.status }] };
        }),
      };

    case "confirm_request":
      // Raced with our cancel: the Core denies it itself (confirm_resolved).
      if (isCancelled(s, msg.id)) return s;
      return {
        ...s,
        ...touchTurn(s, msg.id),
        confirms: [
          ...s.confirms.filter((c) => c.requestId !== msg.requestId),
          {
            requestId: msg.requestId,
            turnId: msg.id,
            tool: msg.tool,
            summary: msg.summary,
            expiresAt: msg.expiresAt,
            responding: false,
            ...(msg.remember ? { remember: msg.remember } : {}),
          },
        ],
      };

    case "confirm_resolved":
      // Only report requests that were shown (not ones dropped above).
      if (!s.confirms.some((c) => c.requestId === msg.requestId)) {
        return msg.by === "voice" ? { ...s, voiceAnswer: null } : s;
      }
      return {
        ...s,
        confirms: s.confirms.filter((c) => c.requestId !== msg.requestId),
        // A voice resolution consumed the pending voice answer.
        voiceAnswer: msg.by === "voice" ? null : s.voiceAnswer,
        lastResolved: { requestId: msg.requestId, approved: msg.approved, by: msg.by },
      };

    case "speech":
    case "speech_chunk":
      // Playback itself is a side effect (controller); nothing to store here.
      return s;

    case "memory":
      // Only the answer to the latest request of the open panel; it still
      // counts after the local timeout (a slow Core). Closing the panel or a
      // newer request makes it stale.
      if (s.memory.requestId === null || msg.id !== s.memory.requestId) return s;
      return {
        ...s,
        memory: {
          status: "ready",
          requestId: msg.id,
          deleting: null,
          contents: { brief: msg.brief, topics: msg.topics, warnings: msg.warnings },
          errorCode: null,
          errorMessage: null,
          staleIds: s.memory.staleIds,
        },
      };

    case "history":
      return { ...s, history: msg.items, historyLoaded: true };

    case "conversation":
      if (s.restoreId === null || msg.id !== s.restoreId) return s;
      return { ...s, restoreId: null, messages: restoreConversation(s.messages, msg.items, msg.forgotten) };

    case "turn": {
      const messages = applyTurn(s.messages, msg.turnId, msg.items, msg.running === true);
      if (s.answer?.requestId !== msg.id) return { ...s, messages };
      const found = msg.items.some((i) => i.role === "assistant");
      return { ...s, messages, answer: { ...s.answer, status: found ? "ready" : "missing", items: found ? msg.items : [] } };
    }

    case "error": {
      // Errors of the voice picker stay in the picker, not in the chat.
      if (msg.id !== undefined && msg.id === s.voices.requestId) {
        return s.voices.status === "loading" ? { ...s, voices: { ...s.voices, status: "unavailable" } } : s;
      }
      // Errors of the memory panel stay in the panel.
      if (msg.id !== undefined && msg.id === s.memory.requestId) {
        return s.memory.status === "loading" ? { ...s, memory: memoryFailed(s.memory, msg.code, msg.message) } : s;
      }
      if (msg.id !== undefined && s.memory.staleIds.includes(msg.id)) return s;
      // So do errors of the Development panel (unknown_item, not_allowed, …).
      if (msg.id !== undefined && msg.id === s.dev.requestId) {
        return s.dev.status === "loading" ? { ...s, dev: devFailed(s.dev, msg.code, msg.message) } : s;
      }
      if (msg.id !== undefined && s.dev.staleIds.includes(msg.id)) return s;
      // And errors of the inbox. An action on an item that is no longer listed
      // (another device deleted it and its `notification_removed` came first)
      // answers `unknown_item`: the wanted outcome, not an error.
      if (msg.id !== undefined && msg.id === s.notifications.requestId) {
        const n = s.notifications;
        if (n.status !== "loading") return s;
        const target = n.acting?.notificationId;
        const gone = msg.code === "unknown_item" && target !== undefined && !n.items?.some((i) => i.id === target);
        return { ...s, notifications: gone ? { ...n, status: "ready", acting: null } : notificationsFailed(n, msg.code, msg.message) };
      }
      if (msg.id !== undefined && s.notifications.staleIds.includes(msg.id)) return s;
      // And errors of the İzinler page (not_allowed, unknown_item, pc_permissions_unavailable, …).
      if (msg.id !== undefined && msg.id === s.pcPermissions.requestId) {
        return s.pcPermissions.status === "loading" ? { ...s, pcPermissions: pcPermissionsFailed(s.pcPermissions, msg.code, msg.message) } : s;
      }
      if (msg.id !== undefined && s.pcPermissions.staleIds.includes(msg.id)) return s;
      // And errors of "Zamanlanmış işler" in the settings (not_allowed, unknown_item, internal).
      if (msg.id !== undefined && msg.id === s.jobs.requestId) {
        return s.jobs.status === "loading" ? { ...s, jobs: jobsFailed(s.jobs, msg.code, msg.message) } : s;
      }
      if (msg.id !== undefined && s.jobs.staleIds.includes(msg.id)) return s;
      // And errors of "Sağlık" in the settings (not_allowed, unknown_item, internal).
      if (msg.id !== undefined && msg.id === s.health.requestId) {
        return s.health.status === "loading" ? { ...s, health: healthFailed(s.health, msg.code, msg.message) } : s;
      }
      if (msg.id !== undefined && s.health.staleIds.includes(msg.id)) return s;
      // And errors of the "Cihaz adları" panel (bad_request, internal).
      if (msg.id !== undefined && msg.id === s.names.requestId) {
        return s.names.status === "loading" ? { ...s, names: namesFailed(s.names, msg.code, msg.message) } : s;
      }
      if (msg.id !== undefined && s.names.staleIds.includes(msg.id)) return s;
      if (msg.id !== undefined && msg.id === s.voicePreview?.id) {
        return {
          ...s,
          voicePreview: { id: msg.id, failed: true },
          awaitingSpeech: s.awaitingSpeech === msg.id ? null : s.awaitingSpeech,
        };
      }
      if (msg.code === "unauthorized") return { ...s, notice: { code: msg.code, message: msg.message } };
      const id = msg.id;
      // With streamed speech a synthesis failure can arrive while the turn is
      // still running (the text answer goes on, a `final` chunk follows): it
      // must not end or fail the turn. Before streaming it only ever answered
      // a `speak`, after the turn.
      if (msg.code === "tts_unavailable") {
        return {
          ...s,
          notice: { code: msg.code, message: msg.message, turnId: id },
          awaitingSpeech: id !== undefined && s.awaitingSpeech === id ? null : s.awaitingSpeech,
        };
      }
      // `busy` for a voice answer: it was not a yes/no and the paused turn is
      // still running, so the confirm still needs an answer.
      const code = id && id === s.voiceAnswer && msg.code === "busy" ? "not_an_answer" : msg.code;
      const notice: Notice = { code, message: msg.message, turnId: id };
      if (msg.code === "usage_limit" && msg.retryAt !== undefined) notice.retryAt = msg.retryAt;
      const next: AssistantState = { ...s, notice };
      if (!id) return next;
      return {
        ...next,
        voiceAnswer: s.voiceAnswer === id ? null : s.voiceAnswer,
        wakeTurn: s.wakeTurn?.id === id ? null : s.wakeTurn,
        activeTurn: s.activeTurn?.id === id ? null : s.activeTurn,
        awaitingSpeech: s.awaitingSpeech === id ? null : s.awaitingSpeech,
        // T93: refused by the Core (`busy`, `not_allowed`): the notice says why.
        messages: updateOffers(s.messages, (o) => o.state === "sent" && o.grantId === id, () => undefined).map((m) =>
          m.turnId === id && m.pending ? { ...m, pending: false, failed: m.role === "user" ? !m.text : true } : m,
        ),
      };
    }

    case "services":
      return { ...s, services: msg.items };

    case "pc":
      return msg.state === s.pcState && (msg.gameMode === true) === s.pcGameMode
        ? s
        : { ...s, pcState: msg.state, pcGameMode: msg.gameMode === true };

    case "dev_link":
      return msg.connected === s.devLinkConnected ? s : { ...s, devLinkConnected: msg.connected };

    case "voices":
      // Only the answer to the latest request; it still counts after the
      // local timeout (a slow tts-svc), but never replaces a ready list.
      if (msg.id !== s.voices.requestId || s.voices.status === "ready") return s;
      return { ...s, voices: { status: "ready", requestId: msg.id, defaultVoice: msg.default, voices: msg.voices } };

    case "wakeword_profile":
      return {
        ...s,
        wakewordHead: msg.head,
        // The same object while it is the same model, so a new head does not look like a new model.
        wakewordModel: JSON.stringify(msg.model) === JSON.stringify(s.wakewordModel) ? s.wakewordModel : msg.model,
        wakewordWhileSpeaking: msg.whileSpeaking,
      };

    case "wake_empty":
      // T42: only "Hey Shadow" was said, or it was a false alarm: as if nothing had been sent.
      return {
        ...s,
        activeTurn: s.activeTurn?.id === msg.id ? null : s.activeTurn,
        voiceAnswer: s.voiceAnswer === msg.id ? null : s.voiceAnswer,
        wakeTurn: s.wakeTurn?.id === msg.id ? null : s.wakeTurn,
        messages: s.messages.filter((m) => m.turnId !== msg.id),
      };

    case "wakeword": // answers of the settings section, taken by the controller
    case "wakeword_recording":
    case "wakeword_model":
    case "pong":
    case "dev_write_result": // only on the development Core's link
      return s;

    case "dev":
      // Only the answer to the latest request (as with memory); it still
      // counts after the local timeout.
      if (msg.id !== s.dev.requestId) return s;
      return {
        ...s,
        dev: {
          status: "ready",
          requestId: msg.id,
          acting: null,
          items: msg.items,
          open: msg.open,
          canManage: msg.canManage,
          errorCode: null,
          errorMessage: null,
          staleIds: s.dev.staleIds,
        },
      };

    case "dev_count":
      // Badge only; the list is refreshed when the panel opens (or "Yenile").
      return msg.open === s.dev.open ? s : { ...s, dev: { ...s.dev, open: msg.open } };

    case "notifications":
      // Only the answer to the latest request (as with dev); it still counts
      // after the local timeout.
      if (msg.id !== s.notifications.requestId) return s;
      {
        const acted = s.notifications.acting;
        const feedback =
          acted && (acted.action === "urgent_yes" || acted.action === "urgent_no")
            ? { notificationId: acted.notificationId, action: acted.action }
            : (s.notifications.feedback ?? null);
        return {
          ...s,
          notifications: {
            status: "ready",
            requestId: msg.id,
            acting: null,
            items: msg.items,
            unread: msg.unread,
            unavailable: false,
            errorCode: null,
            errorMessage: null,
            staleIds: s.notifications.staleIds,
            feedback,
          },
        };
      }

    case "notification":
      return { ...s, notifications: upsertNotification(s.notifications, msg.item) };

    case "notification_removed":
      return { ...s, notifications: removeNotification(s.notifications, msg.notificationId) };

    case "pc_permissions":
      // Only the answer to the latest request (as with dev); it still counts after the local timeout.
      if (msg.id !== s.pcPermissions.requestId) return s;
      return {
        ...s,
        pcPermissions: {
          status: "ready",
          requestId: msg.id,
          acting: null,
          rows: msg.rows,
          unseen: msg.unseen,
          canManage: msg.canManage,
          available: msg.available,
          errorCode: null,
          errorMessage: null,
          staleIds: s.pcPermissions.staleIds,
        },
      };

    case "jobs":
      // Only the answer to the latest request, as with names.
      if (s.jobs.requestId === null || msg.id !== s.jobs.requestId) return s;
      return {
        ...s,
        jobs: { ...s.jobs, status: "ready", acting: null, items: msg.items, canManage: msg.canManage, errorCode: null, errorMessage: null },
      };

    case "health":
      if (s.health.requestId === null || msg.id !== s.health.requestId) return s;
      return {
        ...s,
        health: {
          ...s.health,
          status: "ready",
          acting: null,
          items: msg.items,
          canManage: msg.canManage,
          sync: msg.sync ?? null,
          errorTypeId: null,
          errorCode: null,
          errorMessage: null,
        },
      };

    case "names":
      // Only the answer to the latest request of the open panel (as with
      // memory); it still counts after the local timeout.
      if (s.names.requestId === null || msg.id !== s.names.requestId) return s;
      return {
        ...s,
        names: {
          status: "ready",
          requestId: msg.id,
          deleting: null,
          items: msg.items,
          errorCode: null,
          errorMessage: null,
          staleIds: s.names.staleIds,
        },
      };

    case "pc_wake_result": {
      if (s.pcWake.requestId === null || msg.id !== s.pcWake.requestId) return s;
      const shown: PcWakeShown = {
        kind: msg.result,
        message: msg.message.trim(),
        ...(msg.retryAfterS !== undefined ? { retryAfterS: msg.retryAfterS } : {}),
        ...(msg.waitS !== undefined ? { waitS: msg.waitS } : {}),
      };
      return { ...s, pcWake: { pending: false, requestId: null, shown } };
    }

    case "pc_game_mode_result":
      if (s.gameModeOff.requestId === null || msg.id !== s.gameModeOff.requestId) return s;
      return { ...s, gameModeOff: { pending: false, requestId: null, shown: { kind: msg.ok ? "done" : "failed", message: msg.message.trim() } } };

    case "pc_permissions_count":
      // Count only; the rows are refreshed when the page opens (or "Yenile").
      return msg.unseen === s.pcPermissions.unseen ? s : { ...s, pcPermissions: { ...s.pcPermissions, unseen: msg.unseen } };
  }
}
