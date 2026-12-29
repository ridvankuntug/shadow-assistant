/**
 * Core WebSocket protocol v1 — message shapes (see docs/02-core-protocol.md).
 *
 * Every frame is a JSON text frame with a `type` field. `id` is a
 * client-generated turn id.
 */

export const PROTOCOL_VERSION = 1;

export type ClientKind = "web" | "android";

export type ServerState = "idle" | "thinking" | "awaiting_confirm";

// ---------------------------------------------------------------------------
// Client -> Core

/** This client always sends `client` and `clientVersion`; `client: "core"` with `role` is the development Core's link. */
export type HelloMessage = {
  type: "hello";
  protocol: number;
  token: string;
  client?: ClientKind | "core";
  clientVersion?: string;
  role?: "dev";
  /** T88.2: why the shell loaded this page; only on the first `hello` of a page. */
  pageStart?: PageStart;
};
/** T88.2: why the Android shell loaded its page (docs/03 `getPageStart`); the Core only logs it. */
export type PageStart = "cold" | "recreated" | "renderer_gone" | "address_home" | "address_away" | "policy" | "permission" | "retry";
export const PAGE_STARTS: readonly PageStart[] = ["cold", "recreated", "renderer_gone", "address_home", "address_away", "policy", "permission", "retry"];
/** `onDevice`: spoken, and recognized by the phone itself (T98.1); a Core from before it ignores the field. */
export type UserTextMessage = { type: "user_text"; id: string; text: string; onDevice?: true };
/** `wake`: recorded because "Hey Shadow" was heard (T42); only to a Core with the feature `wakeword`. */
export type AudioMessage = { type: "audio"; id: string; mime: string; data: string; wake?: true };
export type ConfirmResponseMessage = {
  type: "confirm_response";
  requestId: string;
  approved: boolean;
  /**
   * "Evet, hep bu": only with `approved: true` and only for a request that
   * offered `remember` (docs/02 §Confirmation flow); otherwise absent.
   */
  remember?: true;
};
/**
 * How a voice speaks (only to a Core with the `speech_tuning` feature); absent = the default.
 * `speed`: 1 = the voice's normal pace. `steps`: quality of voices with `engine: "supertonic"`.
 */
export type SpeechTuning = { speed?: number; steps?: number };
/** `voice`: a tts-svc voice id from `voices`; absent or unknown -> the Core's default voice. */
export type SpeakMessage = { type: "speak"; id: string; text: string; voice?: string; speed?: number; steps?: number };
/** Asks for the tts-svc voice list (answered by `voices` or `error tts_unavailable`). */
export type VoicesRequestMessage = { type: "voices"; id: string };
/**
 * Barge-in. `stop` (T91.5): the user pressed "Durdur"; the Core then also takes back what the turn was going
 * to do after its answer. An older Core ignores it.
 */
export type CancelMessage = { type: "cancel"; id: string; stop?: true };
export type HistoryRequestMessage = { type: "history_request"; limit?: number };
/** T88 (feature `conversation`): this device's own last conversation, for a page that shows none. */
export type ConversationRequestMessage = { type: "conversation_request"; id: string };
/**
 * "Yeni sohbet" (T88.6, feature `conversation_new`): the device's next message starts a new conversation. The
 * Core stops what still runs here and answers with an empty `conversation` (or `error internal`).
 */
export type ConversationNewMessage = { type: "conversation_new"; id: string };
/** T88 (feature `conversation`): one turn of this device by its message id. */
export type TurnRequestMessage = { type: "turn_request"; id: string; turnId: string };
export type PingMessage = { type: "ping" };
/** Whether the app is in front (T60, only the Android app and only to a Core with the `push` feature). */
export type VisibilityMessage = { type: "visibility"; visible: boolean };
/** How streamed speech is delivered: tts-svc clips (`audio`) or sentence text for native TTS (`text`). */
export type SpeechMode = "audio" | "text";
/**
 * Opt-in to `speech_chunk` frames (only to a Core with the `speech_stream`
 * feature). `voice` as in `speak`; only meaningful in `audio` mode.
 */
export type SpeechPrefsMessage = { type: "speech_prefs"; enabled: boolean; mode: SpeechMode; voice?: string; speed?: number; steps?: number };
/** Asks for the memory contents (Core feature `memory`). */
export type MemoryListMessage = { type: "memory_list"; id: string };
/** Deletes one memory entry; answered by a fresh `memory` frame. */
export type MemoryDeleteMessage = { type: "memory_delete"; id: string; entryId: string };
/**
 * Development-tab actions (Core feature `dev`). `accept` ("Kabul") takes an HA
 * urgency suggestion (`kind: "ha_urgency"`, Core feature `ha_urgency_feedback`).
 * `cause_stt` / `cause_understanding` set the error source of a voice
 * `misunderstood` note (T28.3, Core feature `dev_misunderstood`); no status change.
 */
export type DevAction = "add_rule" | "ignore" | "fixed" | "remove_rule" | "accept" | "cause_stt" | "cause_understanding";
/** Asks for the Development items (Core feature `dev`). */
export type DevListMessage = { type: "dev_list"; id: string };
/** One action on one Development item; answered by a fresh `dev` frame or `error`. */
export type DevActionMessage = { type: "dev_action"; id: string; itemId: string; action: DevAction };
/**
 * Inbox actions (Core feature `notifications`); `read` / `unread` are shared by
 * every device. `delete` is "Gördüm"; `suppress` ("Tekrar gösterme") deletes
 * the item too and keeps its condition hidden while it lasts (Core feature
 * `notifications_suppress`; an older Core answers it with `bad_request`).
 * `urgent_yes` / `urgent_no` ("Bu acildi" / "Acil değildi") are one urgency
 * signal for a Home Assistant alert (source `ha`, Core feature
 * `ha_urgency_feedback`); they change nothing in the inbox.
 */
export type NotificationAction = "read" | "unread" | "delete" | "suppress" | "urgent_yes" | "urgent_no";
/** Asks for the inbox (Core feature `notifications`). */
export type NotificationsListMessage = { type: "notifications_list"; id: string };
/** One action on one inbox item; answered by a fresh `notifications` frame or `error`. */
export type NotificationActionMessage = {
  type: "notification_action";
  id: string;
  notificationId: string;
  action: NotificationAction;
};

/** Asks for the PC permission list (Core feature `pc_permissions`, docs/02 §PC permissions). */
export type PcPermissionsListMessage = { type: "pc_permissions_list"; id: string };
/**
 * Switches one PC permission row to an explicit value (never a toggle); only a
 * device in the Core's CORE_PC_PERMISSION_DEVICES may (else `not_allowed`).
 */
export type PcPermissionSetMessage = { type: "pc_permission_set"; id: string; rowId: string; enabled: boolean };
/**
 * Deletes one PC permission row (T39, Core feature `pc_permissions_delete`); same device rule as
 * `pc_permission_set`. The next refused request for that target adds the row again, off.
 */
export type PcPermissionDeleteMessage = { type: "pc_permission_delete"; id: string; rowId: string };
/** Marks every PC permission row seen (the page was opened). */
export type PcPermissionsSeenMessage = { type: "pc_permissions_seen"; id: string };
/** How a refused PC command is allowed with a button of its answer (T93): this once, or its row is switched on. */
export type PcGrantScope = "once" | "always";
/**
 * A button of a `pc_permission_offer` was pressed (T93). Names only the offer: the Core knows the command.
 * `id` is the id of the turn that runs it. Only ever sent for a tap, a click or a key on the button.
 */
export type PcPermissionGrantMessage = { type: "pc_permission_grant"; id: string; offerId: string; scope: PcGrantScope };
/** Asks for the scheduled jobs (Core feature `jobs`, docs/02 §Scheduled jobs). */
export type JobsListMessage = { type: "jobs_list"; id: string };
/**
 * Sets one job's switch and time (`HH:MM`), both explicit; only a device in the Core's CORE_DEV_DEVICES may (else `not_allowed`).
 * `office` only for a job whose item has it; absent = the office days stay as they are.
 */
export type JobSetMessage = { type: "job_set"; id: string; jobId: string; enabled: boolean; time: string; office?: JobOfficeDays };
/** A job's second time, for the marked weekdays: 1 = Monday ... 7 = Sunday; none = the job's `time` every day (T84.1). */
export type JobOfficeDays = { time: string; days: number[] };
/** Asks for the health data types (Core feature `health`, docs/21 D6). */
export type HealthListMessage = { type: "health_list"; id: string };
/** Whether later data of one type is stored; only a device in the Core's CORE_DEV_DEVICES may (else `not_allowed`). */
export type HealthSetMessage = { type: "health_set"; id: string; typeId: string; enabled: boolean };
/** Deletes everything stored of one type; who as `health_set`. Only ever sent for a press on "Sil" in the row's question. */
export type HealthDeleteMessage = { type: "health_delete"; id: string; typeId: string };
/** Asks for the confirmed device names (Core feature `names`, docs/02 §Device names). */
export type NamesListMessage = { type: "names_list"; id: string };
/** Deletes confirmed device names (1-200 ids); answered by a fresh `names` frame. */
export type NamesDeleteMessage = { type: "names_delete"; id: string; ids: string[] };
/**
 * Asks the Core to wake the PC (T65.1/T65.2, Core feature `pc_wake`): the Core asks wake-svc on its
 * own box; this client never needs wake-svc's address or token. Answered by `pc_wake_result`.
 */
export type PcWakeMessage = { type: "pc_wake"; id: string };
/**
 * "Oyun modunu kapat" (T91, Core feature `pc_game_mode`): the Core turns game mode on the PC off.
 * Answered by `pc_game_mode_result` once the PC is done (docker), up to ~2 minutes later.
 */
export type PcGameModeOffMessage = { type: "pc_game_mode_off"; id: string };

/** "Hey Shadow" (T42, feature `wakeword`, docs/20): the last layer of the wake word model, trained with the user's recordings. */
export type WakewordHead = {
  version: string;
  sha256: string;
  weights: number[];
  bias: number;
  threshold: number;
  /** ISO 8601. */
  trainedAt: string;
  /** 0: the model's own weights with another threshold. */
  recordings: number;
};
/** The "Hey Shadow" model installed on the Core, without its two files (`wakeword_model`). Any difference means another model. */
export type WakewordModel = {
  version: string;
  sha256: string;
  dim: number;
  frames: number;
  weights: number[];
  bias: number;
  threshold: number;
  negatives: number;
  negativesSha256: string;
};
/** `phrase`: "Hey Shadow" is said in it; `other`: it is not. */
export type WakewordKind = "phrase" | "other";
export type WakewordRequest =
  | { type: "wakeword_list"; id: string }
  | { type: "wakeword_add"; id: string; kind: WakewordKind; data: string }
  | { type: "wakeword_get"; id: string; recordingId: string }
  | { type: "wakeword_delete"; id: string; recordingId: string }
  | { type: "wakeword_clear"; id: string }
  | { type: "wakeword_set_head"; id: string; head: WakewordHead | null }
  | { type: "wakeword_set_while_speaking"; id: string; on: boolean }
  | { type: "wakeword_model_get"; id: string };

export type ClientMessage =
  | HelloMessage
  | UserTextMessage
  | AudioMessage
  | ConfirmResponseMessage
  | SpeakMessage
  | VoicesRequestMessage
  | CancelMessage
  | HistoryRequestMessage
  | ConversationRequestMessage
  | ConversationNewMessage
  | TurnRequestMessage
  | PingMessage
  | VisibilityMessage
  | SpeechPrefsMessage
  | MemoryListMessage
  | MemoryDeleteMessage
  | DevListMessage
  | DevActionMessage
  | NotificationsListMessage
  | NotificationActionMessage
  | PcPermissionsListMessage
  | PcPermissionSetMessage
  | PcPermissionDeleteMessage
  | PcPermissionsSeenMessage
  | PcPermissionGrantMessage
  | JobsListMessage
  | JobSetMessage
  | HealthListMessage
  | HealthSetMessage
  | HealthDeleteMessage
  | NamesListMessage
  | NamesDeleteMessage
  | PcWakeMessage
  | PcGameModeOffMessage
  | WakewordRequest;

// ---------------------------------------------------------------------------
// Core -> Client

/** Optional Core capabilities (`welcome.features`), as the Core names them. */
export type CoreFeature =
  | "speech_stream"
  | "memory"
  | "usage_limit"
  | "dev"
  | "notifications"
  | "notifications_suppress"
  | "ha_urgency_feedback"
  | "pc_permissions"
  /** T39: the Core understands `pc_permission_delete`: the İzinler page shows "Kaldır" only with it. */
  | "pc_permissions_delete"
  /** T93: a refused PC command can be allowed on its answer (`pc_permission_offer` -> `pc_permission_grant`). */
  | "pc_permission_offer"
  | "names"
  /** T11.5: the Core runs in rehearsal mode (notification producers and urgent speech off): the UI shows the "prova" band. */
  | "rehearsal"
  /** T21.1: the Core is the development Core (SHADOW_ROLE=dev): the UI shows the "GELİŞTİRME" band. */
  | "dev_core"
  /** T21.3: the Core takes the development Core's write link; nothing for this client. */
  | "dev_role"
  /** T13.4: the Core sends the PC state as `pc` frames (docs/02 *PC state*). */
  | "pc_status"
  /** T65.1: the Core wakes the PC (`pc_wake` -> `pc_wake_result`); listed only while waking is configured on it. */
  | "pc_wake"
  /** T91: `pc.gameMode` says whether game mode is on; `pc_game_mode_off` turns it off. */
  | "pc_game_mode"
  /** T28.3: the Core records `misunderstood` notes and takes `cause_stt` / `cause_understanding` dev actions. */
  | "dev_misunderstood"
  /** T59.2: `speak` and `speech_prefs` take `speed` and `steps`: the settings page shows both only with it. */
  | "speech_tuning"
  /** T72.3: scheduled jobs: the settings page shows "Zamanlanmış işler" only with it. */
  | "jobs"
  /** T101: health data from the phone: the settings page shows "Sağlık" only with it. */
  | "health"
  /** T88: the Core gives this device's last conversation and single turns back (`conversation_request`, `turn_request`). */
  | "conversation"
  /** T88.6: the Core takes `conversation_new`: "Yeni sohbet" is shown only with it. */
  | "conversation_new"
  /** T60: the Core sends push notifications to the Android app: it wants to know whether the app is in front. */
  | "push"
  | "wakeword";
export type WelcomeMessage = {
  type: "welcome";
  protocol: number;
  sessionId: string;
  device: string;
  /** Absent on older Cores (= no optional features). Only string entries are kept; unknown names are unused. */
  features?: string[];
  /** The Core's release version (T12.3); absent on older Cores. Kept only if a string. */
  version?: string;
  /** T12.3 non-fatal notes, e.g. `version_base` (another X.Y than this client). Only string entries are kept. */
  warnings?: string[];
};
export type StateMessage = { type: "state"; state: ServerState };
export type TranscriptMessage = { type: "transcript"; id: string; text: string };
export type AssistantDeltaMessage = { type: "assistant_delta"; id: string; text: string };
export type AssistantDoneMessage = { type: "assistant_done"; id: string; text: string };
export type ToolStatus = "started" | "done" | "denied" | "error";
export type ToolMessage = { type: "tool"; id: string; name: string; status: ToolStatus };
/**
 * "Evet, hep bu" offer of a confirm card (docs/14 Decision 7): `spoken` = the
 * user's words for the device, `target` = the device's canonical name.
 */
export type ConfirmRemember = { spoken: string; target: string };
export type ConfirmRequestMessage = {
  type: "confirm_request";
  requestId: string;
  id: string;
  tool: string;
  summary: string;
  expiresAt: number;
  /** Absent = plain yes / no card. A malformed offer is dropped (the card stays). */
  remember?: ConfirmRemember;
};
export type ConfirmResolvedBy = "button" | "voice" | "timeout";
export type ConfirmResolvedMessage = {
  type: "confirm_resolved";
  requestId: string;
  approved: boolean;
  by: ConfirmResolvedBy;
};
export type SpeechMessage = { type: "speech"; id: string; mime: string; data: string };
export type HistoryItem = {
  id: string;
  role: "user" | "assistant";
  text: string;
  ts: number;
};
export type HistoryMessage = { type: "history"; items: HistoryItem[] };
/** One message of this device's own conversation (T88); `id` = the message id of its turn. */
export type ConversationItem = {
  id: string;
  role: "user" | "assistant";
  text: string;
  ts: number;
  /** `cancelled`: an answer that was stopped. `unanswered`: a request that ended without one. */
  state?: "cancelled" | "unanswered";
};
/** Answer to `conversation_request` (and, empty, to `conversation_new`), oldest first; the model does not remember the first `forgotten` items. */
export type ConversationMessage = { type: "conversation"; id: string; items: ConversationItem[]; forgotten: number };
/** Answer to `turn_request`: the request and its whole answer, if there are any. `running`: the answer is still to come. */
export type TurnMessage = { type: "turn"; id: string; turnId: string; items: ConversationItem[]; running?: true };
/**
 * `code` as in docs/02 §Errors, kept a string: unknown codes are generic errors.
 * `message`: "" when a Core sent none.
 * `retryAt` (epoch ms): when a `usage_limit` resets, if the Core knows it.
 * `notifications_unavailable`: the Core cannot read its notifications file (inbox unknown, not empty).
 */
export type ErrorMessage = { type: "error"; id?: string; code: string; message: string; retryAt?: number };
export type PongMessage = { type: "pong" };
/** Health of one Core service (docs/02-core-protocol.md, "Service health"). */
export type ServiceHealthStatus = "ok" | "loading" | "down" | "disabled";
export type ServiceHealth = {
  name: string;
  status: ServiceHealthStatus;
  checkedAt: number;
  /** Short code (`timeout`, `unreachable`, …); unknown codes are shown as-is. */
  detail?: string;
};
export type ServicesMessage = { type: "services"; items: ServiceHealth[] };
/** One tts-svc voice. `quality` is free text (e.g. `medium`) and optional; `engine` marks voices that take `steps`. */
export type Voice = { id: string; label: string; quality?: string; engine?: "supertonic" };
export type VoicesMessage = { type: "voices"; id: string; default: string; voices: Voice[] };
/**
 * One sentence of a turn's spoken answer (feature `speech_stream`). `seq`
 * starts at 0 per turn; `final` marks the last frame, which may carry no
 * payload. Audio mode: `mime` + `data`; text mode: `text`.
 */
export type SpeechChunkMessage = {
  type: "speech_chunk";
  id: string;
  seq: number;
  final: boolean;
  mime?: string;
  data?: string;
  text?: string;
};
export type MemoryEntry = { id: string; text: string; updatedAt?: number };
export type MemoryTopic = { topic: string; title: string; chars: number; entries: MemoryEntry[] };
/** `code`: `note_over_budget` | `note_full` | `memory_full`; unknown codes are shown as-is. */
export type MemoryWarning = { code: string; topic?: string };
export type MemoryMessage = {
  type: "memory";
  id: string;
  brief: { chars: number; budget: number; entries: MemoryEntry[] };
  topics: MemoryTopic[];
  warnings: MemoryWarning[];
};
/** `rule`: a learned fast-path rule; `note`: a dev-note. */
export type DevItemType = "rule" | "note";
/** How far a learned rule generalizes; tokens use the slots `<ad>` / `<sayi>`, a PC phrasing `<hedef>` (T37). */
export type DevRuleInfo = {
  tokens: string[];
  tool: string;
  domains: string[];
  numberRange?: { min: number; max: number };
  observations: number;
  /** T75: how the uses since the last activation turned out (active and suspended rules; absent from older Cores). */
  results?: DevRuleResults;
  /** T75: percent of the known results that worked; absent while there are too few. */
  hitRate?: number;
  /** T75: the Core suggests a review of this active rule. */
  lowHitRate?: true;
};
export type DevRuleResults = { worked: number; mixed: number; failed: number; unknown: number };
/**
 * One Development item (display only). `status`: rules `candidate` | `active` |
 * `suspended`, notes `open` | `ignored` | `fixed`; unknown values are shown as-is.
 * `firstSeen` / `lastSeen` are ISO 8601 strings.
 */
/** One triggering user command of a turn note (T69): clipped copy and turn start (ISO 8601). */
export type DevCommand = { text: string; at: string };
/** The tools of a `tool_changes` note (T27): added and removed tool names of one service and day. */
export type DevToolChanges = { added: string[]; removed: string[] };
/** How a `misunderstood` note's turn was entered (T28.3). */
export type DevInput = "voice" | "text";
/** Error source of a `misunderstood` note (T28.3): speech recognition, understanding, or not chosen yet. */
export type DevCause = "stt" | "understanding" | "unknown";
export type DevItem = {
  itemId: string;
  type: DevItemType;
  kind: string;
  status: string;
  message: string;
  count: number;
  firstSeen: string;
  lastSeen: string;
  rule?: DevRuleInfo;
  /** Turn notes only (T69): the last (at most 3) triggering commands, newest first. */
  commands?: DevCommand[];
  /** `tool_changes` notes only (T27): the tool names, shown as a collapsed list. */
  changes?: DevToolChanges;
  /** `misunderstood` notes only (T28.3): how the flagged turn was entered. */
  input?: DevInput;
  /** `misunderstood` notes only (T28.3): the error source; voice notes start `unknown`. */
  cause?: DevCause;
  /** `misunderstood` notes only (T28.3): the tier (0..3) that handled the flagged turn. */
  tier?: number;
  /** `misunderstood` notes only (T28.3): the rule id that routed the flagged turn (absent without a rule). */
  route?: string;
};
export type DevMessage = { type: "dev"; id: string; items: DevItem[]; open: number; canManage: boolean };
/** Badge count change, broadcast to every authenticated socket. */
export type DevCountMessage = { type: "dev_count"; open: number };
/** `urgent`: also spoken once, on the one device the Core picks (`notification.speak`). */
export type NotificationUrgency = "normal" | "urgent";
/**
 * One inbox item (display only). `source` is a short producer name, shown
 * as-is when unknown; times are ISO 8601 strings; `readAt` null = unread.
 */
export type NotificationInfo = {
  id: string;
  source: string;
  urgency: NotificationUrgency;
  title: string;
  body: string;
  createdAt: string;
  updatedAt: string;
  readAt: string | null;
  raised: number;
  /** T21.3: `"dev"` = sent by the development Core (the title then starts with "[dev] "); absent = the Core's own item. */
  origin?: "dev";
  /** T49: `false` = the Core never takes urgency feedback on this item (HA `ha:access`); absent = as `source` says. */
  urgencyFeedback?: false;
  /** T76: the sentence to say instead of title + body (only when the frame has `speak`); absent = title + body. */
  spoken?: string;
  /** T88.4: the turn whose answer the item announces (`turn_request`); an id, never text. */
  turnId?: string;
};
/** Answer to `notifications_list` / `notification_action`. */
export type NotificationsMessage = { type: "notifications"; id: string; items: NotificationInfo[]; unread: number };
/**
 * A new or changed item, broadcast to every authenticated socket. `speak`
 * (only on a just-raised urgent item, to one socket only): say `spoken`, else title + body.
 */
export type NotificationMessage = { type: "notification"; item: NotificationInfo; speak?: true };
/** An item was deleted or resolved; broadcast to every authenticated socket. */
export type NotificationRemovedMessage = { type: "notification_removed"; notificationId: string };
/**
 * One PC permission row (display only). `label` is the target's name; the UI
 * adds the verb of `action` ("Steam · aç"). Unknown `action` / `kind` values
 * are shown as-is. Times are ISO 8601 strings; `changedAt` only after a switch.
 */
export type PcPermissionRow = {
  rowId: string;
  action: string;
  kind: string;
  /**
   * T35.1: the page heading the Core computed (`power`, `apps`, `games`, `sites`, `search`,
   * `watch`, `audio`); "" from older Cores (the page then guesses from `kind` / `action`).
   */
  group: string;
  label: string;
  enabled: boolean;
  seen: boolean;
  requests: number;
  createdAt: string;
  lastRequestedAt: string;
  changedAt?: string;
};
/**
 * Answer to `pc_permissions_list` / `pc_permission_set` / `pc_permissions_seen`.
 * `available: false`: the Core could not load its list (every PC command refused).
 */
export type PcPermissionsMessage = {
  type: "pc_permissions";
  id: string;
  rows: PcPermissionRow[];
  unseen: number;
  canManage: boolean;
  available: boolean;
};
/** The PC state the Core knows (docs/13 §2.1). */
export type PcState = "off" | "no_session" | "full" | "dev";
/** The PC state (T13.4; feature `pc_status`): after welcome and on every change. `since`: epoch ms of the change. */
export type PcMessage = {
  type: "pc";
  state: PcState;
  since: number;
  /** T91 (feature `pc_game_mode`): only while game mode is on. */
  gameMode?: true;
};
/** Answer to `pc_game_mode_off` (T91; only to the requesting socket). `ok`: game mode is off now. `message`: Turkish, shown as is ("" when malformed). */
export type PcGameModeResultMessage = { type: "pc_game_mode_result"; id: string; ok: boolean; message: string };
/**
 * The development Core's link to the Pi (T21.4, docs/02 "Development Core link"; only from a
 * Core with `dev_core`): after welcome and on every change. `connected:false` = the band
 * "[dev] Pi'ye ulaşılamıyor, yazmalar yerelde kaydediliyor".
 */
export type DevLinkMessage = { type: "dev_link"; connected: boolean };
/** Answer to one write of the development Core's link (docs/02 "Development Core link"); never sent to this client. */
export type DevWriteResultMessage =
  | { type: "dev_write_result"; id: string; ok: true }
  | { type: "dev_write_result"; id: string; ok: false; code: DevWriteErrorCode; message: string; reason?: string };
export type DevWriteErrorCode = "bad_request" | "rejected" | "unknown_item" | "unsupported" | "unavailable" | "internal";
/** The answer of turn `id` refused this PC command: the buttons "Bir kez / Her zaman izin ver" go on it (T93). */
export type PcPermissionOfferMessage = { type: "pc_permission_offer"; id: string; offerId: string; label: string; action: string };
/** Why an offer is over; `dropped` covers everything but a used button and the time limit. */
export type PcPermissionOfferClosedBy = PcGrantScope | "expired" | "dropped";
export type PcPermissionOfferClosedMessage = { type: "pc_permission_offer_closed"; offerId: string; by: PcPermissionOfferClosedBy };
/** PC permission badge count change, broadcast to every authenticated socket. */
export type PcPermissionsCountMessage = { type: "pc_permissions_count"; unseen: number };
/**
 * One scheduled job; `title` and `hint` are the Core's texts. `last`: its last run, `outcome` as
 * the Core names it (docs/02 *Scheduled jobs*; an unknown value shows the note only).
 */
export type JobItem = {
  jobId: string;
  title: string;
  hint: string;
  enabled: boolean;
  time: string;
  /** Present = the Core takes office days for this job (not from a Core before T84.1). */
  office?: JobOfficeDays;
  last?: { day: string; outcome: string; note?: string };
};
/** Answer to `jobs_list` / `job_set` (only to the requesting socket). */
export type JobsMessage = { type: "jobs"; id: string; canManage: boolean; items: JobItem[] };

/** One health data type; `label` and `group` are the Core's texts, a new `group` starts a heading. `last`: the last day with data (`YYYY-MM-DD`). */
export type HealthItem = { typeId: string; label: string; group: string; enabled: boolean; last?: string };
/** Answer to `health_list` / `health_set` / `health_delete` (only to the requesting socket). `sync`: the phone's last complete sync, absent = never. */
export type HealthMessage = {
  type: "health";
  id: string;
  canManage: boolean;
  items: HealthItem[];
  sync?: { at: number; device: string; backfill: boolean };
};
/** The device a confirmed name points to, as seen when it was confirmed. `areas` may be empty. */
export type DeviceNameTarget = { name: string; domain: string; areas: string[] };
/**
 * One confirmed device name (display only; never carries the match keys).
 * `status`: `active` | `passive`; unknown values are shown as-is.
 * `missingSince` / `lastUsedAt`: ISO 8601 or null.
 */
export type DeviceNameItem = {
  id: string;
  spoken: string;
  target: DeviceNameTarget;
  status: string;
  missingSince: string | null;
  lastUsedAt: string | null;
  uses: number;
};
/** Answer to `names_list` / `names_delete` (only to the requesting socket). */
export type WakewordRecording = { recordingId: string; kind: WakewordKind; durationMs: number; addedAt: number };
/** Reply to every `wakeword_*` request but `wakeword_get`. */
export type WakewordMessage = { type: "wakeword"; id: string; recordings: WakewordRecording[]; head: WakewordHead | null };
export type WakewordRecordingMessage = { type: "wakeword_recording"; id: string; recordingId: string; mime: "audio/wav"; data: string };
/**
 * For every device: after `welcome` and when the head or the switch changes. `model` null: none is installed, or an
 * older Core. `whileSpeaking`: listen also while Shadow speaks; absent from an older Core.
 */
export type WakewordProfileMessage = { type: "wakeword_profile"; head: WakewordHead | null; model: WakewordModel | null; whileSpeaking: boolean | undefined };
/** Reply to `wakeword_model_get`; the files are base64. */
export type WakewordModelMessage = { type: "wakeword_model"; id: string; model: WakewordModel; onnx: string; negatives: string };
/** An `audio` with `wake` held nothing but "Hey Shadow". */
export type WakeEmptyMessage = { type: "wake_empty"; id: string };

export type NamesMessage = { type: "names"; id: string; items: DeviceNameItem[] };
/** The outcomes of a `pc_wake` this client knows (docs/02); any other value is kept as `failed`. */
export type PcWakeResult = "sent" | "locked" | "rate_limited" | "unreachable" | "not_configured" | "rejected" | "failed" | "read_only";
/**
 * Answer to `pc_wake` (T65.1; only to the requesting socket). `message`: a Turkish text the Core
 * wrote for the user (may be "" when malformed). `retryAfterS`: seconds until a new try can
 * succeed (`locked` / `rate_limited`, when known); `waitS`: how long the PC usually needs (`sent`).
 */
export type PcWakeResultMessage = {
  type: "pc_wake_result";
  id: string;
  result: PcWakeResult;
  message: string;
  retryAfterS?: number;
  waitS?: number;
};

export type ServerMessage =
  | WelcomeMessage
  | StateMessage
  | TranscriptMessage
  | AssistantDeltaMessage
  | AssistantDoneMessage
  | ToolMessage
  | ConfirmRequestMessage
  | ConfirmResolvedMessage
  | SpeechMessage
  | HistoryMessage
  | ConversationMessage
  | TurnMessage
  | ErrorMessage
  | ServicesMessage
  | VoicesMessage
  | SpeechChunkMessage
  | MemoryMessage
  | DevMessage
  | DevCountMessage
  | NotificationsMessage
  | NotificationMessage
  | NotificationRemovedMessage
  | PcPermissionsMessage
  | PcPermissionOfferMessage
  | PcPermissionOfferClosedMessage
  | PcPermissionsCountMessage
  | PcMessage
  | DevLinkMessage
  | DevWriteResultMessage
  | JobsMessage
  | HealthMessage
  | NamesMessage
  | WakewordMessage
  | WakewordRecordingMessage
  | WakewordProfileMessage
  | WakewordModelMessage
  | WakeEmptyMessage
  | PcWakeResultMessage
  | PcGameModeResultMessage
  | PongMessage;

// ---------------------------------------------------------------------------
// Validation. The Core is trusted but it is a separate program written in
// parallel, so every inbound frame is checked before it reaches the reducer:
// a malformed frame is dropped instead of crashing the UI.

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (o: Obj, k: string) => typeof o[k] === "string";
const num = (o: Obj, k: string) => typeof o[k] === "number" && Number.isFinite(o[k]);
const bool = (o: Obj, k: string) => typeof o[k] === "boolean";
const oneOf = (o: Obj, k: string, values: readonly string[]) =>
  typeof o[k] === "string" && values.includes(o[k] as string);

const SERVER_STATES = ["idle", "thinking", "awaiting_confirm"] as const;
const TOOL_STATUSES = ["started", "done", "denied", "error"] as const;
const RESOLVED_BY = ["button", "voice", "timeout"] as const;
const SERVICE_STATUSES = ["ok", "loading", "down", "disabled"] as const;
const DEV_ITEM_TYPES = ["rule", "note"] as const;
const OFFER_CLOSED_BY = ["once", "always", "expired", "dropped"] as const;
const PC_STATES = ["off", "no_session", "full", "dev"] as const;
const PC_WAKE_RESULTS = ["sent", "locked", "rate_limited", "unreachable", "not_configured", "rejected", "failed", "read_only"] as const;

function isHistoryItem(v: unknown): v is HistoryItem {
  return (
    isObj(v) &&
    str(v, "id") &&
    oneOf(v, "role", ["user", "assistant"]) &&
    str(v, "text") &&
    num(v, "ts")
  );
}

/**
 * One `services` item, or null when malformed. A status this client does not
 * know is treated as `down` (the protocol says: not ok); an over-long detail
 * is cut so it cannot flood the UI.
 */
function toServiceHealth(v: unknown): ServiceHealth | null {
  if (!isObj(v) || !str(v, "name") || !str(v, "status") || !num(v, "checkedAt")) return null;
  if (v.detail !== undefined && !str(v, "detail")) return null;
  const status = oneOf(v, "status", SERVICE_STATUSES) ? (v.status as ServiceHealthStatus) : "down";
  const item: ServiceHealth = { name: (v.name as string).slice(0, 64), status, checkedAt: v.checkedAt as number };
  if (typeof v.detail === "string" && v.detail) item.detail = v.detail.slice(0, 64);
  return item;
}

/**
 * One `voices` item, or null when malformed. A missing/empty label falls back
 * to the id; strings are cut so a bad list cannot flood the picker.
 */
function toVoice(v: unknown): Voice | null {
  if (!isObj(v) || !str(v, "id") || !(v.id as string)) return null;
  const id = (v.id as string).slice(0, 128);
  const label = typeof v.label === "string" && v.label.trim() ? v.label.trim().slice(0, 80) : id;
  const voice: Voice = { id, label };
  if (typeof v.quality === "string" && v.quality) voice.quality = v.quality.slice(0, 32);
  if (v.engine === "supertonic") voice.engine = v.engine;
  return voice;
}

/** Valid voices, first occurrence of each id kept, at most 200. */
function uniqueVoices(items: unknown[]): Voice[] {
  const seen = new Set<string>();
  const out: Voice[] = [];
  for (const raw of items) {
    const v = toVoice(raw);
    if (!v || seen.has(v.id)) continue;
    seen.add(v.id);
    out.push(v);
    if (out.length >= 200) break;
  }
  return out;
}

const isSeq = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;

/**
 * A `speech_chunk` with only its known fields, or null when malformed. A
 * payload of the wrong type rejects the frame; empty strings count as absent.
 * Audio data needs a mime type.
 */
function toSpeechChunk(o: Obj): SpeechChunkMessage | null {
  if (!str(o, "id") || !isSeq(o.seq) || !bool(o, "final")) return null;
  for (const k of ["mime", "data", "text"]) if (o[k] !== undefined && !str(o, k)) return null;
  const chunk: SpeechChunkMessage = { type: "speech_chunk", id: o.id as string, seq: o.seq, final: o.final as boolean };
  if (o.data) {
    if (!o.mime) return null;
    chunk.mime = o.mime as string;
    chunk.data = o.data as string;
  }
  if (o.text) chunk.text = o.text as string;
  return chunk;
}

function toMemoryEntry(v: unknown): MemoryEntry | null {
  if (!isObj(v) || !str(v, "id") || !v.id || !str(v, "text")) return null;
  const entry: MemoryEntry = { id: v.id as string, text: v.text as string };
  if (num(v, "updatedAt")) entry.updatedAt = v.updatedAt as number;
  return entry;
}

const memoryEntries = (v: unknown): MemoryEntry[] | null =>
  Array.isArray(v) ? v.map(toMemoryEntry).filter((e): e is MemoryEntry => e !== null) : null;

function toMemoryTopic(v: unknown): MemoryTopic | null {
  if (!isObj(v) || !str(v, "topic") || !num(v, "chars")) return null;
  const entries = memoryEntries(v.entries);
  if (!entries) return null;
  const topic = v.topic as string;
  const title = typeof v.title === "string" && v.title.trim() ? v.title : topic;
  return { topic, title, chars: v.chars as number, entries };
}

function toMemoryWarning(v: unknown): MemoryWarning | null {
  if (!isObj(v) || !str(v, "code")) return null;
  const w: MemoryWarning = { code: v.code as string };
  if (str(v, "topic")) w.topic = v.topic as string;
  return w;
}

/**
 * A `memory` frame with only its known fields, or null when the id or the
 * brief is malformed. Malformed entries, topics and warnings are dropped; a
 * missing `topics`/`warnings` array counts as empty.
 */
function toMemory(o: Obj): MemoryMessage | null {
  const brief = o.brief;
  if (!str(o, "id") || !isObj(brief) || !num(brief, "chars") || !num(brief, "budget")) return null;
  const briefEntries = memoryEntries(brief.entries);
  if (!briefEntries) return null;
  const topics = Array.isArray(o.topics) ? o.topics.map(toMemoryTopic).filter((t): t is MemoryTopic => t !== null) : [];
  const warnings = Array.isArray(o.warnings)
    ? o.warnings.map(toMemoryWarning).filter((w): w is MemoryWarning => w !== null)
    : [];
  return {
    type: "memory",
    id: o.id as string,
    brief: { chars: brief.chars as number, budget: brief.budget as number, entries: briefEntries },
    topics,
    warnings,
  };
}

const isCount = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;
const strings = (v: unknown): string[] | null =>
  Array.isArray(v) && v.every((x) => typeof x === "string") ? (v as string[]) : null;

function toDevRule(v: unknown): DevRuleInfo | null {
  if (!isObj(v) || !str(v, "tool") || !isCount(v.observations)) return null;
  const tokens = strings(v.tokens);
  const domains = strings(v.domains);
  if (!tokens || tokens.length === 0 || !domains) return null;
  const rule: DevRuleInfo = { tokens, tool: v.tool as string, domains, observations: v.observations };
  if (v.numberRange !== undefined) {
    const r = v.numberRange;
    if (!isObj(r) || !num(r, "min") || !num(r, "max")) return null;
    rule.numberRange = { min: r.min as number, max: r.max as number };
  }
  // T75, display only: a malformed value is dropped, the rule kept.
  const n = v.results;
  if (isObj(n) && isCount(n.worked) && isCount(n.mixed) && isCount(n.failed) && isCount(n.unknown)) {
    rule.results = { worked: n.worked, mixed: n.mixed, failed: n.failed, unknown: n.unknown };
    if (isCount(v.hitRate) && v.hitRate <= 100) rule.hitRate = v.hitRate;
    if (v.lowHitRate === true && rule.hitRate !== undefined) rule.lowHitRate = true;
  }
  return rule;
}

/**
 * A valid item with only the known fields, or null. A `rule` item needs a valid
 * `rule` (the user must see how far it generalizes before adding it); a
 * malformed `rule` drops the item.
 */
/** Most commands kept per item (the Core sends at most this many, T69). */
const MAX_DEV_COMMANDS = 3;

/** The valid `{text, at}` entries of a `commands` list (others dropped), or null if none is left. */
function toDevCommands(v: unknown): DevCommand[] | null {
  if (!Array.isArray(v)) return null;
  const out = v
    .filter((c): c is Obj => isObj(c) && str(c, "text") && (c.text as string) !== "" && str(c, "at") && !Number.isNaN(Date.parse(c.at as string)))
    .slice(0, MAX_DEV_COMMANDS)
    .map((c) => ({ text: c.text as string, at: c.at as string }));
  return out.length > 0 ? out : null;
}

/** Most tool names kept per `changes` list (a Core sends at most its note cap, 500). */
const MAX_DEV_CHANGE_TOOLS = 500;

/** The string names of a `changes` list (others dropped). */
function toolNames(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((t): t is string => typeof t === "string" && t !== "").slice(0, MAX_DEV_CHANGE_TOOLS) : [];
}

/** A note's `changes` (T27) with valid names only, or null if not an object or no name is left. */
function toDevChanges(v: unknown): DevToolChanges | null {
  if (!isObj(v)) return null;
  const out = { added: toolNames(v.added), removed: toolNames(v.removed) };
  return out.added.length > 0 || out.removed.length > 0 ? out : null;
}

const DEV_INPUTS: readonly string[] = ["voice", "text"];
const DEV_CAUSES: readonly string[] = ["stt", "understanding", "unknown"];
const MAX_DEV_ROUTE = 128;

function toDevItem(v: unknown): DevItem | null {
  if (!isObj(v) || !str(v, "itemId") || !v.itemId || !oneOf(v, "type", DEV_ITEM_TYPES)) return null;
  for (const k of ["kind", "status", "message", "firstSeen", "lastSeen"]) if (!str(v, k)) return null;
  if (!isCount(v.count)) return null;
  const item: DevItem = {
    itemId: v.itemId as string,
    type: v.type as DevItemType,
    kind: v.kind as string,
    status: v.status as string,
    message: v.message as string,
    count: v.count,
    firstSeen: v.firstSeen as string,
    lastSeen: v.lastSeen as string,
  };
  if (item.type === "rule") {
    const rule = toDevRule(v.rule);
    if (!rule) return null;
    item.rule = rule;
  }
  // Optional and display only: a malformed list is dropped, the item kept.
  const commands = item.type === "note" ? toDevCommands(v.commands) : null;
  if (commands) item.commands = commands;
  const changes = item.type === "note" ? toDevChanges(v.changes) : null;
  if (changes) item.changes = changes;
  // T28.3 `misunderstood` fields: an unknown or malformed value is dropped, the item kept.
  if (item.type === "note" && item.kind === "misunderstood") {
    if (typeof v.input === "string" && DEV_INPUTS.includes(v.input)) item.input = v.input as DevInput;
    if (typeof v.cause === "string" && DEV_CAUSES.includes(v.cause)) item.cause = v.cause as DevCause;
    if (typeof v.tier === "number" && Number.isInteger(v.tier) && v.tier >= 0 && v.tier <= 3) item.tier = v.tier;
    if (typeof v.route === "string" && v.route !== "" && v.route.length <= MAX_DEV_ROUTE) item.route = v.route;
  }
  return item;
}

function toDev(o: Obj): DevMessage | null {
  if (!str(o, "id") || !isCount(o.open) || !bool(o, "canManage") || !Array.isArray(o.items)) return null;
  return {
    type: "dev",
    id: o.id as string,
    items: o.items.map(toDevItem).filter((i): i is DevItem => i !== null),
    open: o.open,
    canManage: o.canManage as boolean,
  };
}

/**
 * A valid inbox item with only the known fields, or null. An unknown
 * `urgency` string reads as `normal` (never spoken), so a newer Core's level
 * still shows in the inbox.
 */
function toNotificationInfo(v: unknown): NotificationInfo | null {
  if (!isObj(v) || !str(v, "id") || !v.id) return null;
  for (const k of ["source", "urgency", "title", "body", "createdAt", "updatedAt"]) if (!str(v, k)) return null;
  if (v.readAt !== null && !str(v, "readAt")) return null;
  if (!isCount(v.raised)) return null;
  return {
    id: v.id as string,
    source: v.source as string,
    urgency: v.urgency === "urgent" ? "urgent" : "normal",
    title: v.title as string,
    body: v.body as string,
    createdAt: v.createdAt as string,
    updatedAt: v.updatedAt as string,
    readAt: v.readAt as string | null,
    raised: v.raised,
    ...(v.origin === "dev" ? { origin: "dev" as const } : {}),
    ...(v.urgencyFeedback === false ? { urgencyFeedback: false as const } : {}),
    ...(str(v, "spoken") ? { spoken: v.spoken as string } : {}),
    ...(str(v, "turnId") && v.turnId ? { turnId: v.turnId as string } : {}),
  };
}

function toNotifications(o: Obj): NotificationsMessage | null {
  if (!str(o, "id") || !isCount(o.unread) || !Array.isArray(o.items)) return null;
  return {
    type: "notifications",
    id: o.id as string,
    items: o.items.map(toNotificationInfo).filter((i): i is NotificationInfo => i !== null),
    unread: o.unread,
  };
}

/**
 * A valid PC permission row with only the known fields, or null. Strings are
 * cut so a bad row cannot flood the page; a malformed `changedAt` is dropped.
 */
function toPcPermissionRow(v: unknown): PcPermissionRow | null {
  if (!isObj(v) || !str(v, "rowId") || !v.rowId) return null;
  for (const k of ["action", "kind", "label", "createdAt", "lastRequestedAt"]) if (!str(v, k)) return null;
  if (!bool(v, "enabled") || !bool(v, "seen") || !isCount(v.requests)) return null;
  const row: PcPermissionRow = {
    rowId: (v.rowId as string).slice(0, 128),
    action: (v.action as string).slice(0, 64),
    kind: (v.kind as string).slice(0, 32),
    group: str(v, "group") ? (v.group as string).slice(0, 32) : "",
    label: (v.label as string).slice(0, 200),
    enabled: v.enabled as boolean,
    seen: v.seen as boolean,
    requests: v.requests,
    createdAt: v.createdAt as string,
    lastRequestedAt: v.lastRequestedAt as string,
  };
  if (str(v, "changedAt")) row.changedAt = v.changedAt as string;
  return row;
}

function toPcPermissions(o: Obj): PcPermissionsMessage | null {
  if (!str(o, "id") || !isCount(o.unseen) || !bool(o, "canManage") || !bool(o, "available") || !Array.isArray(o.rows)) return null;
  return {
    type: "pc_permissions",
    id: o.id as string,
    rows: o.rows.map(toPcPermissionRow).filter((r): r is PcPermissionRow => r !== null),
    unseen: o.unseen,
    canManage: o.canManage as boolean,
    available: o.available as boolean,
  };
}

/** The "Evet, hep bu" offer, or null when it is missing or malformed (both strings needed, non-blank). */
function toConfirmRemember(v: unknown): ConfirmRemember | null {
  if (!isObj(v) || !str(v, "spoken") || !str(v, "target")) return null;
  const spoken = (v.spoken as string).trim();
  const target = (v.target as string).trim();
  if (!spoken || !target) return null;
  return { spoken: spoken.slice(0, 200), target: target.slice(0, 200) };
}

/** A `confirm_request` with only its known fields; a malformed `remember` is dropped, not the card. */
function toConfirmRequest(o: Obj): ConfirmRequestMessage | null {
  if (!str(o, "requestId") || !str(o, "id") || !str(o, "tool") || !str(o, "summary") || !num(o, "expiresAt")) return null;
  const msg: ConfirmRequestMessage = {
    type: "confirm_request",
    requestId: o.requestId as string,
    id: o.id as string,
    tool: o.tool as string,
    summary: o.summary as string,
    expiresAt: o.expiresAt as number,
  };
  const remember = toConfirmRemember(o.remember);
  if (remember) msg.remember = remember;
  return msg;
}

const isoOrNull = (o: Obj, k: string) => o[k] === null || str(o, k);

/**
 * A valid confirmed name with only the known fields, or null. Strings are cut
 * so a bad item cannot flood the panel.
 */
function toDeviceNameItem(v: unknown): DeviceNameItem | null {
  if (!isObj(v) || !str(v, "id") || !v.id || !str(v, "spoken") || !str(v, "status")) return null;
  if (!isoOrNull(v, "missingSince") || !isoOrNull(v, "lastUsedAt") || !isCount(v.uses)) return null;
  const t = v.target;
  if (!isObj(t) || !str(t, "name") || !str(t, "domain")) return null;
  const areas = strings(t.areas);
  if (!areas) return null;
  return {
    // Sent back in `names_delete`: never cut.
    id: v.id as string,
    spoken: (v.spoken as string).slice(0, 200),
    target: {
      name: (t.name as string).slice(0, 200),
      domain: (t.domain as string).slice(0, 64),
      areas: areas.map((a) => a.slice(0, 100)),
    },
    status: (v.status as string).slice(0, 32),
    missingSince: v.missingSince as string | null,
    lastUsedAt: v.lastUsedAt as string | null,
    uses: v.uses,
  };
}

/** A valid scheduled job with only the known fields, or null. A malformed `last` or `office` is dropped, the job stays. */
/** The valid messages, with only a known `state`. */
function toConversationItems(v: unknown[]): ConversationItem[] {
  return v.filter(isHistoryItem).map((i) => {
    const state = (i as ConversationItem).state;
    return { id: i.id, role: i.role, text: i.text, ts: i.ts, ...(state === "cancelled" || state === "unanswered" ? { state } : {}) };
  });
}

function toJobItem(v: unknown): JobItem | null {
  if (!isObj(v) || !str(v, "jobId") || !v.jobId || !str(v, "title") || !str(v, "hint") || !str(v, "time") || !bool(v, "enabled")) return null;
  const job: JobItem = {
    // Sent back in `job_set`: never cut.
    jobId: v.jobId as string,
    title: (v.title as string).slice(0, 100),
    hint: (v.hint as string).slice(0, 300),
    enabled: v.enabled as boolean,
    time: v.time as string,
  };
  const o = v.office;
  if (isObj(o) && str(o, "time") && Array.isArray(o.days) && o.days.every((d) => Number.isInteger(d) && d >= 1 && d <= 7)) {
    job.office = { time: o.time as string, days: [...new Set(o.days as number[])] };
  }
  const l = v.last;
  if (isObj(l) && str(l, "day") && str(l, "outcome")) {
    job.last = { day: (l.day as string).slice(0, 10), outcome: (l.outcome as string).slice(0, 32), ...(str(l, "note") ? { note: (l.note as string).slice(0, 200) } : {}) };
  }
  return job;
}

function toJobs(o: Obj): JobsMessage | null {
  if (!str(o, "id") || !bool(o, "canManage") || !Array.isArray(o.items)) return null;
  return {
    type: "jobs",
    id: o.id as string,
    canManage: o.canManage as boolean,
    items: o.items.map(toJobItem).filter((i): i is JobItem => i !== null),
  };
}

/** A valid health data type with only the known fields, or null. A malformed `last` is dropped, the type stays. */
function toHealthItem(v: unknown): HealthItem | null {
  if (!isObj(v) || !str(v, "typeId") || !v.typeId || !str(v, "label") || !str(v, "group") || !bool(v, "enabled")) return null;
  return {
    // Sent back in `health_set` / `health_delete`: never cut.
    typeId: v.typeId as string,
    label: (v.label as string).slice(0, 100),
    group: (v.group as string).slice(0, 100),
    enabled: v.enabled as boolean,
    ...(str(v, "last") && /^\d{4}-\d{2}-\d{2}$/.test(v.last as string) ? { last: v.last as string } : {}),
  };
}

function toHealth(o: Obj): HealthMessage | null {
  if (!str(o, "id") || !bool(o, "canManage") || !Array.isArray(o.items)) return null;
  const s = o.sync;
  return {
    type: "health",
    id: o.id as string,
    canManage: o.canManage as boolean,
    items: o.items.map(toHealthItem).filter((i): i is HealthItem => i !== null),
    ...(isObj(s) && num(s, "at") && str(s, "device") && bool(s, "backfill")
      ? { sync: { at: s.at as number, device: (s.device as string).slice(0, 100), backfill: s.backfill as boolean } }
      : {}),
  };
}

function toNames(o: Obj): NamesMessage | null {
  if (!str(o, "id") || !Array.isArray(o.items)) return null;
  return {
    type: "names",
    id: o.id as string,
    items: o.items.map(toDeviceNameItem).filter((i): i is DeviceNameItem => i !== null),
  };
}

/** Seconds above 0 up to 24 h, rounded up to whole seconds; else undefined (the text then names no wait). */
function seconds(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) && v > 0 && v <= 86_400 ? Math.ceil(v) : undefined;
}

/** `pc_wake_result`: needs an id; an unknown `result` counts as `failed` (docs/02), a bad wait is dropped. */
function toPcWakeResult(o: Obj): PcWakeResultMessage | null {
  if (!str(o, "id")) return null;
  const retryAfterS = seconds(o.retryAfterS);
  const waitS = seconds(o.waitS);
  return {
    type: "pc_wake_result",
    id: o.id as string,
    result: oneOf(o, "result", PC_WAKE_RESULTS) ? (o.result as PcWakeResult) : "failed",
    message: str(o, "message") ? (o.message as string).slice(0, 500) : "",
    ...(retryAfterS !== undefined ? { retryAfterS } : {}),
    ...(waitS !== undefined ? { waitS } : {}),
  };
}

const DEV_WRITE_ERRORS = ["bad_request", "rejected", "unknown_item", "unsupported", "unavailable", "internal"] as const;

function toDevWriteResult(o: Obj): DevWriteResultMessage | null {
  if (!str(o, "id")) return null;
  const id = o.id as string;
  if (o.ok === true) return { type: "dev_write_result", id, ok: true };
  if (o.ok !== false || !oneOf(o, "code", DEV_WRITE_ERRORS) || !str(o, "message")) return null;
  return {
    type: "dev_write_result",
    id,
    ok: false,
    code: o.code as DevWriteErrorCode,
    message: o.message as string,
    ...(str(o, "reason") ? { reason: o.reason as string } : {}),
  };
}

/** `speak` is kept only when it is exactly `true`. */
function toNotification(o: Obj): NotificationMessage | null {
  const item = toNotificationInfo(o.item);
  if (!item) return null;
  return o.speak === true ? { type: "notification", item, speak: true } : { type: "notification", item };
}

/**
 * Parses one raw text frame. Returns null for anything that is not a valid,
 * known v1 server message (unknown types are ignored for forward
 * compatibility).
 */
/** Null for anything that is no usable head: the device then keeps to the model's own. */
function toWakewordHead(v: unknown): WakewordHead | null {
  if (!isObj(v) || !str(v, "version") || !str(v, "sha256") || !str(v, "trainedAt")) return null;
  if (!num(v, "bias") || !num(v, "threshold") || !num(v, "recordings")) return null;
  return Array.isArray(v.weights) && v.weights.every((w) => typeof w === "number") ? (v as WakewordHead) : null;
}

/** Null for anything that is no usable model: nobody listens then. */
function toWakewordModel(v: unknown): WakewordModel | null {
  if (!isObj(v) || !str(v, "version") || !str(v, "sha256") || !str(v, "negativesSha256")) return null;
  if (!num(v, "dim") || !num(v, "frames") || !num(v, "bias") || !num(v, "threshold") || !num(v, "negatives")) return null;
  return Array.isArray(v.weights) && v.weights.length === v.dim && v.weights.every((w) => typeof w === "number") ? (v as WakewordModel) : null;
}

const isWakewordRecording = (v: unknown): v is WakewordRecording =>
  isObj(v) && str(v, "recordingId") && oneOf(v, "kind", ["phrase", "other"]) && num(v, "durationMs") && num(v, "addedAt");

export function parseServerMessage(raw: string): ServerMessage | null {
  let o: unknown;
  try {
    o = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isObj(o) || typeof o.type !== "string") return null;
  switch (o.type) {
    case "welcome": {
      if (!num(o, "protocol") || !str(o, "sessionId")) return null;
      // A malformed `features` must not cost the connection: it means "none".
      // Same for `version` and `warnings` (T12.3).
      const { features, version, warnings, ...rest } = o;
      const welcome = rest as WelcomeMessage;
      if (Array.isArray(features)) welcome.features = features.filter((f): f is string => typeof f === "string");
      if (typeof version === "string") welcome.version = version;
      if (Array.isArray(warnings)) welcome.warnings = warnings.filter((w): w is string => typeof w === "string");
      return welcome;
    }
    case "state":
      return oneOf(o, "state", SERVER_STATES) ? (o as StateMessage) : null;
    case "transcript":
    case "assistant_delta":
    case "assistant_done":
      return str(o, "id") && str(o, "text") ? (o as ServerMessage) : null;
    case "tool":
      return str(o, "id") && str(o, "name") && oneOf(o, "status", TOOL_STATUSES)
        ? (o as ToolMessage)
        : null;
    case "confirm_request":
      return toConfirmRequest(o);
    case "confirm_resolved":
      return str(o, "requestId") && bool(o, "approved") && oneOf(o, "by", RESOLVED_BY)
        ? (o as ConfirmResolvedMessage)
        : null;
    case "speech":
      return str(o, "id") && str(o, "mime") && str(o, "data") ? (o as SpeechMessage) : null;
    case "history":
      return Array.isArray(o.items)
        ? { type: "history", items: o.items.filter(isHistoryItem) }
        : null;
    case "conversation":
      return str(o, "id") && isCount(o.forgotten) && Array.isArray(o.items)
        ? { type: "conversation", id: o.id as string, items: toConversationItems(o.items), forgotten: o.forgotten }
        : null;
    case "turn":
      return str(o, "id") && str(o, "turnId") && Array.isArray(o.items)
        ? {
            type: "turn",
            id: o.id as string,
            turnId: o.turnId as string,
            items: toConversationItems(o.items),
            ...(o.running === true ? { running: true as const } : {}),
          }
        : null;
    case "services":
      return Array.isArray(o.items)
        ? { type: "services", items: o.items.map(toServiceHealth).filter((i): i is ServiceHealth => i !== null) }
        : null;
    case "voices":
      return str(o, "id") && str(o, "default") && Array.isArray(o.voices)
        ? {
            type: "voices",
            id: o.id as string,
            default: o.default as string,
            voices: uniqueVoices(o.voices),
          }
        : null;
    case "error": {
      if (!str(o, "code") || (o.id !== undefined && !str(o, "id"))) return null;
      // A malformed `retryAt` is dropped; the error itself still counts.
      const { retryAt, ...rest } = o;
      const error = { ...rest, message: str(o, "message") ? o.message : "" } as ErrorMessage;
      if (typeof retryAt === "number" && Number.isFinite(retryAt)) error.retryAt = retryAt;
      return error;
    }
    case "speech_chunk":
      return toSpeechChunk(o);
    case "memory":
      return toMemory(o);
    case "dev":
      return toDev(o);
    case "dev_count":
      return isCount(o.open) ? { type: "dev_count", open: o.open } : null;
    case "notifications":
      return toNotifications(o);
    case "notification":
      return toNotification(o);
    case "notification_removed":
      return str(o, "notificationId") && o.notificationId
        ? { type: "notification_removed", notificationId: o.notificationId as string }
        : null;
    case "pc_permissions":
      return toPcPermissions(o);
    case "pc_permission_offer":
      return str(o, "id") && str(o, "offerId") && str(o, "label") && str(o, "action")
        ? { type: "pc_permission_offer", id: o.id as string, offerId: o.offerId as string, label: o.label as string, action: o.action as string }
        : null;
    case "pc_permission_offer_closed":
      // An unknown reason still ends the offer.
      return str(o, "offerId")
        ? {
            type: "pc_permission_offer_closed",
            offerId: o.offerId as string,
            by: oneOf(o, "by", OFFER_CLOSED_BY) ? (o.by as PcPermissionOfferClosedBy) : "dropped",
          }
        : null;
    case "pc_permissions_count":
      return isCount(o.unseen) ? { type: "pc_permissions_count", unseen: o.unseen } : null;
    case "pc":
      // A `state` this client does not know counts as `off` (docs/02 *PC state*); a missing `since` drops the frame.
      if (!str(o, "state") || !num(o, "since")) return null;
      return {
        type: "pc",
        state: oneOf(o, "state", PC_STATES) ? (o.state as PcState) : "off",
        since: o.since as number,
        ...(o.gameMode === true ? { gameMode: true as const } : {}),
      };
    case "dev_link":
      return typeof o.connected === "boolean" ? { type: "dev_link", connected: o.connected } : null;
    case "dev_write_result":
      return toDevWriteResult(o);
    case "jobs":
      return toJobs(o);
    case "health":
      return toHealth(o);
    case "wakeword":
      return str(o, "id") && Array.isArray(o.recordings)
        ? { type: "wakeword", id: o.id as string, recordings: o.recordings.filter(isWakewordRecording), head: toWakewordHead(o.head) }
        : null;
    case "wakeword_recording":
      return str(o, "id") && str(o, "recordingId") && str(o, "mime") && str(o, "data") ? (o as WakewordRecordingMessage) : null;
    case "wakeword_profile":
      return { type: "wakeword_profile", head: toWakewordHead(o.head), model: toWakewordModel(o.model), whileSpeaking: typeof o.whileSpeaking === "boolean" ? o.whileSpeaking : undefined };
    case "wakeword_model": {
      const model = toWakewordModel(o.model);
      return model && str(o, "id") && str(o, "onnx") && str(o, "negatives") ? { ...(o as WakewordModelMessage), model } : null;
    }
    case "wake_empty":
      return str(o, "id") ? (o as WakeEmptyMessage) : null;
    case "names":
      return toNames(o);
    case "pc_wake_result":
      return toPcWakeResult(o);
    case "pc_game_mode_result":
      if (!str(o, "id") || !bool(o, "ok")) return null;
      return {
        type: "pc_game_mode_result",
        id: o.id as string,
        ok: o.ok as boolean,
        message: str(o, "message") ? (o.message as string).slice(0, 500) : "",
      };
    case "pong":
      return { type: "pong" };
    default:
      return null;
  }
}
