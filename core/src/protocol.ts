/**
 * Core WebSocket protocol v1 — the single source of the frame types.
 *
 * Documented in docs/02-core-protocol.md. Every frame is a JSON text message
 * with a `type` field. Keep this module dependency-free so it can be copied or
 * imported by clients.
 */

export const PROTOCOL_VERSION = 1;

/** WebSocket close code used for missing/invalid authentication. */
export const CLOSE_UNAUTHORIZED = 4401;
/** WebSocket close code used when the client violates the protocol before auth. */
export const CLOSE_PROTOCOL_ERROR = 4400;

/** Max accepted size of a single client frame (base64 audio included). */
export const MAX_FRAME_BYTES = 36 * 1024 * 1024;
/** Max length of a user_text / speak text. */
export const MAX_TEXT_CHARS = 4000;
/** Max length of a client-generated id. */
export const MAX_ID_CHARS = 128;
/** Max length of a `speak.voice` id; longer values are ignored (default voice). */
export const MAX_VOICE_ID_CHARS = 128;
/**
 * Limits of `speed` / `steps` in `speak` and `speech_prefs` (feature `speech_tuning`); a value
 * outside is clamped. tts-svc clamps to the same ones (services/tts-svc/tts_svc/config.py).
 */
export const SPEECH_SPEED = { min: 0.7, max: 1.5 } as const;
export const SPEECH_STEPS = { min: 5, max: 12 } as const;
/** Max ids in one `names_delete` (the store holds at most 200 names). */
export const MAX_NAMES_DELETE_IDS = 200;
/**
 * Max size of one frame of a `role:"dev"` session (docs/13 §7.7, T21.3), in
 * UTF-8 bytes. A larger frame closes the socket (1009).
 */
export const MAX_DEV_FRAME_BYTES = 64 * 1024;

// ---------------------------------------------------------------- client → core

export interface HelloFrame {
  type: "hello";
  protocol: number;
  token: string;
  client?: string;
  clientVersion?: string;
  /**
   * T21.3 (docs/13 §7.7): `"dev"` = the development Core's write link. Absent =
   * a normal client. Any other value is refused (`bad_request`, close 4400).
   */
  role?: string;
  /** T88.2: why the app's page was loaded; only on the first `hello` of a page, logged by the Core. A value it does not know is dropped. */
  pageStart?: PageStart;
}

/**
 * T88.2: what made the Android shell load its page. `recreated`: the screen was built again;
 * `address_home` / `address_away`: the Core address in use changed to that one.
 */
export type PageStart = "cold" | "recreated" | "renderer_gone" | "address_home" | "address_away" | "policy" | "permission" | "retry";
export const PAGE_STARTS: readonly PageStart[] = ["cold", "recreated", "renderer_gone", "address_home", "address_away", "policy", "permission", "retry"];

export interface UserTextFrame {
  type: "user_text";
  id: string;
  text: string;
  /**
   * T98.1: spoken, and recognized by the phone itself (docs/03 §4.7). Only says so in a `misunderstood` note: for
   * routing, confirmations, speech and the log the turn is a text one.
   */
  onDevice?: true;
}

export interface AudioFrame {
  type: "audio";
  id: string;
  mime: string;
  /** base64 encoded audio bytes (one complete utterance). */
  data: string;
  /**
   * T42 (feature `wakeword`): recorded because "Hey Shadow" was heard. The Core takes the leading phrase off the
   * words; with nothing left it answers `wake_empty` instead of an error.
   */
  wake?: true;
}

export interface ConfirmResponseFrame {
  type: "confirm_response";
  requestId: string;
  approved: boolean;
  /**
   * "Evet, hep bu" (docs/14 Decision 7): approve and keep the offered name.
   * Only honoured with `approved: true` and when the request carried
   * `confirm_request.remember`; otherwise ignored (a plain yes).
   */
  remember?: true;
}

/** How a voice speaks (feature `speech_tuning`); absent fields = tts-svc's defaults. */
export interface SpeechTuning {
  /** Pace relative to the voice's normal one (1), clamped to SPEECH_SPEED. */
  speed?: number;
  /** Quality of voices with `engine: "supertonic"` (higher = better but slower), clamped to SPEECH_STEPS; other voices ignore it. */
  steps?: number;
}

export interface SpeakFrame extends SpeechTuning {
  type: "speak";
  id: string;
  text: string;
  /** tts-svc voice id from a `voices` reply; absent or unknown → default voice. */
  voice?: string;
}

/** Asks for the selectable tts-svc voices; answered by `voices` or `error tts_unavailable`. */
export interface VoicesRequestFrame {
  type: "voices";
  id: string;
}

export interface CancelFrame {
  type: "cancel";
  id: string;
  /**
   * T91.5: the user pressed "Durdur". Absent for every other cancel (before a new message, at push-to-talk):
   * only a stop also takes back what turn `id` was still going to do after its answer. An older Core ignores it.
   */
  stop?: true;
}

export interface HistoryRequestFrame {
  type: "history_request";
  limit?: number;
}

/**
 * T88 (feature `conversation`): this device's own last conversation, asked by a client whose page is
 * empty (it was loaded again). Answered by `conversation`; nothing is run or spoken again.
 */
export interface ConversationRequestFrame {
  type: "conversation_request";
  id: string;
}

/**
 * T88.6 (feature `conversation_new`): "Yeni sohbet". The device's next message starts a new conversation and
 * `conversation_request` gives nothing from before it any more; what still runs or is spoken on this socket is
 * stopped as by "Durdur", an open card is declined. The history keeps everything. Answered by an empty
 * `conversation`, or by `error internal` when the boundary could not be stored. The same id again changes nothing.
 */
export interface ConversationNewFrame {
  type: "conversation_new";
  id: string;
}

/** T88 (feature `conversation`): one turn of this device by its message id. Answered by `turn`. */
export interface TurnRequestFrame {
  type: "turn_request";
  id: string;
  turnId: string;
}

export interface PingFrame {
  type: "ping";
}

/**
 * T60 (feature `push`): whether the app is in front, sent by the Android app after `welcome` and on
 * every change. An answer that ends while it is not goes to the phone as a push notification.
 */
export interface VisibilityFrame {
  type: "visibility";
  visible: boolean;
}

/** How a client wants streamed speech (`speech_chunk`) for its turns. */
export type SpeechMode = "audio" | "text";

/**
 * Opt-in to sentence-by-sentence speech (feature `speech_stream`). Can be sent
 * again at any time; the latest one applies. Before the first one the Core
 * sends no `speech_chunk` frames.
 */
export interface SpeechPrefsFrame extends SpeechTuning {
  type: "speech_prefs";
  /** false: no chunks (voice replies switched off). */
  enabled: boolean;
  /** `audio`: tts-svc clips (web); `text`: lexicon-applied sentence text (native TTS). */
  mode: SpeechMode;
  /** Same rules as `speak.voice`: absent or unknown → default voice. */
  voice?: string;
}

/** Asks for the memory contents (feature `memory`); answered by `memory` or `error`. */
export interface MemoryListFrame {
  type: "memory_list";
  id: string;
}

/** Deletes one memory entry (brief or note); answered by a fresh `memory` frame or `error`. */
export interface MemoryDeleteFrame {
  type: "memory_delete";
  id: string;
  entryId: string;
}

/**
 * Development-tab actions (docs/08-learning-fast-path.md, T7.w.4; `remove_rule` T7.w.8).
 * `accept` ("Kabul", T7.w.11.10, feature `ha_urgency_feedback`): takes an HA urgency
 * suggestion (`kind: "ha_urgency"`); `ignore` on it is "Yok say".
 * `cause_stt` / `cause_understanding` (T28.3, feature `dev_misunderstood`): set the error source of a
 * `misunderstood` note with `input: "voice"` ("Ses tanıma" / "Anlama"); status and count stay.
 */
export type DevAction = "add_rule" | "ignore" | "fixed" | "remove_rule" | "accept" | "cause_stt" | "cause_understanding";
export const DEV_ACTIONS: readonly DevAction[] = ["add_rule", "ignore", "fixed", "remove_rule", "accept", "cause_stt", "cause_understanding"];

/** Asks for the Development items (feature `dev`); answered by `dev` or `error`. */
export interface DevListFrame {
  type: "dev_list";
  id: string;
}

/** Applies one action to one Development item; answered by a fresh `dev` frame or `error`. */
export interface DevActionFrame {
  type: "dev_action";
  id: string;
  /** `items[].itemId` of a `dev` frame. */
  itemId: string;
  action: DevAction;
}

/**
 * Inbox actions (docs/08-learning-fast-path.md, T7.w.5). `read` / `unread` are shared across devices.
 * `suppress` ("Tekrar gösterme", T7.w.11.7, feature `notifications_suppress`): deletes the item like
 * `delete` and keeps its producer key from being shown again until the condition ends (docs/09).
 * `urgent_yes` / `urgent_no` ("Bu acildi" / "Acil değildi", T7.w.11.10, feature
 * `ha_urgency_feedback`): one urgency signal for the item's HA alert type; changes nothing in
 * the inbox. Only for source `ha` alert items (else `bad_request`).
 */
export type NotificationAction = "read" | "unread" | "delete" | "suppress" | "urgent_yes" | "urgent_no";
export const NOTIFICATION_ACTIONS: readonly NotificationAction[] = ["read", "unread", "delete", "suppress", "urgent_yes", "urgent_no"];

/** Asks for the inbox (feature `notifications`); answered by `notifications` or `error`. */
export interface NotificationsListFrame {
  type: "notifications_list";
  id: string;
}

/** Applies one action to one inbox item; answered by a fresh `notifications` frame or `error`. */
export interface NotificationActionFrame {
  type: "notification_action";
  id: string;
  /** `items[].id` of a `notifications` frame (or `item.id` of a `notification` broadcast). */
  notificationId: string;
  action: NotificationAction;
}

/** Asks for the PC permission list (feature `pc_permissions`, docs/11 D3); answered by `pc_permissions` or `error`. */
export interface PcPermissionsListFrame {
  type: "pc_permissions_list";
  id: string;
}

/**
 * Switches one PC permission row; answered by a fresh `pc_permissions` frame or `error`.
 * Only from a device in CORE_PC_PERMISSION_DEVICES (else `not_allowed`). `enabled` is an
 * explicit value, never a toggle, so a repeat is harmless.
 */
export interface PcPermissionSetFrame {
  type: "pc_permission_set";
  id: string;
  /** `rows[].rowId` of a `pc_permissions` frame (`p-` + 16 hex digits). */
  rowId: string;
  enabled: boolean;
}

/**
 * Deletes one PC permission row (T39, feature `pc_permissions_delete`); answered by a fresh
 * `pc_permissions` frame or `error`. Same rule as `pc_permission_set`: only from a device in
 * CORE_PC_PERMISSION_DEVICES (else `not_allowed`). The next refused request for the same target
 * adds the row again, off.
 */
export interface PcPermissionDeleteFrame {
  type: "pc_permission_delete";
  id: string;
  /** `rows[].rowId` of a `pc_permissions` frame (`p-` + 16 hex digits). */
  rowId: string;
}

/** Marks every PC permission row seen (the page was opened; the badge goes to 0); answered by `pc_permissions` or `error`. */
export interface PcPermissionsSeenFrame {
  type: "pc_permissions_seen";
  id: string;
}

/**
 * A button of a `pc_permission_offer` was pressed (T93, feature `pc_permission_offer`). It names nothing but
 * the offer: which command and which row that is, only the Core knows. `id` is the id of the turn that runs
 * the refused call (answer frames as for `user_text`). Only from a device in CORE_PC_PERMISSION_DEVICES.
 */
export interface PcPermissionGrantFrame {
  type: "pc_permission_grant";
  id: string;
  /** `offerId` of the `pc_permission_offer`. */
  offerId: string;
  /** `once`: run the call, the row stays off. `always`: switch the row on, then run the call. */
  scope: "once" | "always";
}

/** Asks for the scheduled jobs (feature `jobs`, docs/19 D11); answered by `jobs` or `error`. */
export interface JobsListFrame {
  type: "jobs_list";
  id: string;
}

/**
 * Sets the switch and the time of one scheduled job; answered by a fresh `jobs` frame or `error`.
 * Only from a device in CORE_DEV_DEVICES (else `not_allowed`). The values are explicit, so a
 * repeat is harmless. Without `office` the job's office days stay as they are.
 */
export interface JobSetFrame {
  type: "job_set";
  id: string;
  /** `items[].jobId` of a `jobs` frame. */
  jobId: string;
  enabled: boolean;
  /** `HH:MM` (00:00-23:59), the Core host's local time. On a job with office days: the time of the other days. */
  time: string;
  /** Only for a job whose `jobs` item has `office` (else `bad_request`). */
  office?: JobOfficeDays;
}

/** Asks for the health data types (feature `health`, docs/21 D6); answered by `health` or `error`. */
export interface HealthListFrame {
  type: "health_list";
  id: string;
}

/**
 * Whether later data of one health data type is stored; answered by a fresh `health` frame or `error`.
 * Only from a device in CORE_DEV_DEVICES (else `not_allowed`). The value is explicit, so a repeat is harmless.
 */
export interface HealthSetFrame {
  type: "health_set";
  id: string;
  /** `items[].typeId` of a `health` frame. */
  typeId: string;
  enabled: boolean;
}

/** Deletes everything stored of one health data type; who and the answer as `health_set`. Clients send it only after a confirmation by touch. */
export interface HealthDeleteFrame {
  type: "health_delete";
  id: string;
  typeId: string;
}

/** The second time of a job, for the marked weekdays (T84.1). `days`: 1 = Monday ... 7 = Sunday, each at most once; none = `time` every day. */
export interface JobOfficeDays {
  time: string;
  days: number[];
}

/** Asks for the confirmed device names (feature `names`, docs/14 Decision 8); answered by `names` or `error`. */
export interface NamesListFrame {
  type: "names_list";
  id: string;
}

/** Deletes confirmed device names by id (any status); answered by a fresh `names` frame or `error`. */
export interface NamesDeleteFrame {
  type: "names_delete";
  id: string;
  /** `names.items[].id` values, 1..MAX_NAMES_DELETE_IDS. Ids no longer listed are ignored. */
  ids: string[];
}

/**
 * Asks the Core to wake the PC (T65.1, feature `pc_wake`, docs/13 §4.4 option C): the Core asks
 * wake-svc on its own box; the client never needs wake-svc's address or token. Authenticated by the
 * socket's device token like every frame after `hello`. Answered by `pc_wake_result` (never `error`).
 */
export interface PcWakeFrame {
  type: "pc_wake";
  id: string;
}

/**
 * Turns game mode on the PC off (T91, feature `pc_game_mode`): the "Oyun modunu kapat" button, the way
 * back while voice does not work. The same tool, permission row and read-only rule as the spoken
 * command. Answered by `pc_game_mode_result` (never `error`) once the PC is done, up to ~2 minutes later.
 */
export interface PcGameModeOffFrame {
  type: "pc_game_mode_off";
  id: string;
}

/**
 * T42 (feature `wakeword`, docs/20): the user's "Hey Shadow" recordings and the personal head. Every request but
 * `wakeword_get` is answered with a fresh `wakeword` frame to this socket, or with `error` and the request id.
 */
export interface WakewordListFrame {
  type: "wakeword_list";
  id: string;
}

/** `phrase`: "Hey Shadow" is said in it. `other`: it is not; used as something that must not wake. */
export type WakewordKind = "phrase" | "other";

export interface WakewordAddFrame {
  type: "wakeword_add";
  id: string;
  kind: WakewordKind;
  /** base64 of a 16 kHz mono 16-bit WAV, 0.3 s to 3 minutes. */
  data: string;
}

/** Answered by `wakeword_recording`. */
export interface WakewordGetFrame {
  type: "wakeword_get";
  id: string;
  recordingId: string;
}

export interface WakewordDeleteFrame {
  type: "wakeword_delete";
  id: string;
  recordingId: string;
}

/** Deletes every recording and the personal head. */
export interface WakewordClearFrame {
  type: "wakeword_clear";
  id: string;
}

/** Stores the personal head for every device (null = the model's own); they get `wakeword_profile`. */
export interface WakewordSetHeadFrame {
  type: "wakeword_set_head";
  id: string;
  head: WakewordHead | null;
}

/** Whether every device listens for "Hey Shadow" also while Shadow speaks; they get `wakeword_profile`. */
export interface WakewordSetWhileSpeakingFrame {
  type: "wakeword_set_while_speaking";
  id: string;
  on: boolean;
}

/** Answered by `wakeword_model`, or `unknown_item` without a model. */
export interface WakewordModelGetFrame {
  type: "wakeword_model_get";
  id: string;
}

/**
 * The installed "Hey Shadow" model (core/src/wakeword-model.ts) without its two files: `hey_shadow.json` as checked at
 * the start. Any difference means another model.
 */
export interface WakewordModel {
  version: string;
  /** Of `hey_shadow.onnx`, 64 lower-case hex digits. */
  sha256: string;
  /** Values in front of the last layer. */
  dim: number;
  /** Embeddings (80 ms each) in one window. */
  frames: number;
  weights: number[];
  bias: number;
  threshold: number;
  /** Rows of `negatives.i8`, `dim` bytes each. */
  negatives: number;
  negativesSha256: string;
}

/**
 * The last layer of the wake word model (wakeword/README.md). Used only while `version` and `sha256` name the model
 * a device has. `recordings` 0: the model's own weights with another `threshold`.
 */
export interface WakewordHead {
  version: string;
  /** Of `hey_shadow.onnx`, 64 lower-case hex digits. */
  sha256: string;
  weights: number[];
  bias: number;
  /** Heard at or above this score, between 0 and 1. */
  threshold: number;
  /** ISO 8601. */
  trainedAt: string;
  /** How many recordings it was trained with. */
  recordings: number;
}

export type ClientFrame =
  | HelloFrame
  | UserTextFrame
  | AudioFrame
  | ConfirmResponseFrame
  | SpeakFrame
  | VoicesRequestFrame
  | CancelFrame
  | HistoryRequestFrame
  | ConversationRequestFrame
  | ConversationNewFrame
  | TurnRequestFrame
  | PingFrame
  | VisibilityFrame
  | SpeechPrefsFrame
  | MemoryListFrame
  | MemoryDeleteFrame
  | DevListFrame
  | DevActionFrame
  | NotificationsListFrame
  | NotificationActionFrame
  | PcPermissionsListFrame
  | PcPermissionSetFrame
  | PcPermissionDeleteFrame
  | PcPermissionsSeenFrame
  | PcPermissionGrantFrame
  | JobsListFrame
  | JobSetFrame
  | HealthListFrame
  | HealthSetFrame
  | HealthDeleteFrame
  | NamesListFrame
  | NamesDeleteFrame
  | PcWakeFrame
  | PcGameModeOffFrame
  | WakewordListFrame
  | WakewordAddFrame
  | WakewordGetFrame
  | WakewordDeleteFrame
  | WakewordClearFrame
  | WakewordSetHeadFrame
  | WakewordModelGetFrame
  | WakewordSetWhileSpeakingFrame;

// ------------------------------------------------- role dev session (T21.3)

/** What a `role:"dev"` session may write on the Pi (docs/13 §7.7; payload shapes in docs/02 "Development Core link"). */
export type DevWriteKind = "memory_note" | "memory_update" | "memory_forget" | "dev_note";
export const DEV_WRITE_KINDS: readonly DevWriteKind[] = ["memory_note", "memory_update", "memory_forget", "dev_note"];

/** One memory or dev-notes write of the development Core. `payload` is checked per kind by the Pi (dev-role.ts). */
export interface DevWriteFrame {
  type: "dev_write";
  id: string;
  kind: DevWriteKind;
  payload: Record<string, unknown>;
}

/** One notification of the development Core for the Pi's inbox. `item` is checked by the Pi (dev-role.ts). */
export interface DevNotifyFrame {
  type: "dev_notify";
  id: string;
  item: Record<string, unknown>;
}

/** The only frames a `role:"dev"` session may send after `hello`; they are not part of `ClientFrame`. */
export type DevClientFrame = DevWriteFrame | DevNotifyFrame;

/**
 * Why a `dev_write` / `dev_notify` was not applied (`dev_write_result.code`):
 * `bad_request` the payload is not the fixed shape; `rejected` the Pi's store
 * refused it (`reason` names the store's reason, e.g. `secret`, `duplicate`,
 * `suppressed`, `full`); `unknown_item` nothing it names exists; `unsupported`
 * the Pi does not take this kind (memory off, `memory_update`); `unavailable`
 * the store cannot be read or written now; `internal` anything else.
 */
export type DevWriteErrorCode = "bad_request" | "rejected" | "unknown_item" | "unsupported" | "unavailable" | "internal";

export type DevWriteResultFrame =
  | { type: "dev_write_result"; id: string; ok: true }
  | { type: "dev_write_result"; id: string; ok: false; code: DevWriteErrorCode; message: string; reason?: string };

// ---------------------------------------------------------------- core → client

export type ServerState = "idle" | "thinking" | "awaiting_confirm";
export type ToolStatus = "started" | "done" | "denied" | "error";
export type ConfirmResolvedBy = "button" | "voice" | "timeout";
export type ErrorCode =
  | "unauthorized"
  | "bad_request"
  | "stt_unavailable"
  | "tts_unavailable"
  | "model_error"
  /** T20: the model turn failed because the Core's Claude login was rejected (not logged in, expired, revoked); `message` is a Turkish text to show. */
  | "model_login"
  | "busy"
  | "usage_limit"
  /** Development: the `itemId` is not (or no longer) listed. Notifications: the `notificationId` is unknown (or deleted). */
  | "unknown_item"
  /**
   * Development: the action is not valid for the item, or this device may not do it.
   * Notifications (`urgent_yes` / `urgent_no`): the item's HA alert type is not known yet.
   */
  | "not_allowed"
  /** Notifications: the Core cannot read its notifications file; the inbox is not known (never "empty"). */
  | "notifications_unavailable"
  /** PC permissions: the list could not be loaded at startup; nothing is changed (docs/11 D3 "Store"). */
  | "pc_permissions_unavailable"
  | "internal";

/**
 * Non-fatal notes in `welcome.warnings` (T12.3). `version_base`: the client's
 * `hello.clientVersion` has another `X.Y` than the Core (docs/13 §6.1, M3:
 * accepted with a warning). Clients must ignore names they do not know.
 */
export type ProtocolWarning = "version_base";

/**
 * Optional capabilities a Core lists in `welcome.features`. Clients must
 * ignore names they do not know; a missing name means the feature is off.
 */
export type ProtocolFeature =
  | "speech_stream"
  | "memory"
  | "usage_limit"
  | "dev"
  | "notifications"
  | "notifications_suppress"
  /** T7.w.11.10: `notification_action` `urgent_yes` / `urgent_no` and Development `ha_urgency` suggestions with `accept`. */
  | "ha_urgency_feedback"
  /** T17.2: the PC permission list (`pc_permissions_list` / `pc_permission_set` / `pc_permissions_seen`, `pc_permissions_count`). */
  | "pc_permissions"
  /**
   * T39: `pc_permission_delete` (a row's "Kaldır"). Separate from `pc_permissions` so a client shows
   * the button only to a Core that understands the frame (an older Core answers it `bad_request`).
   */
  | "pc_permissions_delete"
  /** T93: buttons on a refused PC command (`pc_permission_offer`, `pc_permission_grant`, `pc_permission_offer_closed`). */
  | "pc_permission_offer"
  /** T4.4b: confirmed device names (`names_list` / `names_delete` → `names`; docs/14 Decision 8). */
  | "names"
  /** T11.5: the Core runs with CORE_REHEARSAL on (notification producers and urgent speech off); clients show a "prova" band. */
  | "rehearsal"
  /** T21.1 (docs/13 §7.7): the Core runs with SHADOW_ROLE=dev (the development Core); clients show a "GELİŞTİRME" band. */
  | "dev_core"
  /**
   * T21.3 (docs/13 §7.7): this Core takes the development Core's write link (`hello.role:"dev"`);
   * listed only while CORE_DEV_ROLE_DEVICES and CORE_AGENT_SOURCE are set and valid (role prod).
   */
  | "dev_role"
  /** T13.4 (docs/13 §2.4): the Core sends the PC state as `pc` frames; listed only while the agent channel is configured. */
  | "pc_status"
  /** T65.1 (docs/13 §4.4 option C): the Core wakes the PC (`pc_wake` -> `pc_wake_result`); listed only while waking is configured. */
  | "pc_wake"
  /** T91: `pc.gameMode` is sent and `pc_game_mode_off` -> `pc_game_mode_result` turns it off; listed with the agent channel. */
  | "pc_game_mode"
  /**
   * T28.3: the Core records `misunderstood` turn notes (correction phrase) and takes the
   * `dev_action` values `cause_stt` / `cause_understanding`.
   */
  | "dev_misunderstood"
  /** T59.2: `speak` and `speech_prefs` take `speed` and `steps` (an older Core ignores them). */
  | "speech_tuning"
  /** T72.3: scheduled jobs (`jobs_list` / `job_set` -> `jobs`; docs/19); not listed in role dev and rehearsal, where none runs. */
  | "jobs"
  /** T101: health data from the phone (`health_list` / `health_set` / `health_delete` -> `health`; docs/21); not listed in role dev. */
  | "health"
  /** T88: the device's own last conversation and single turns (`conversation_request` -> `conversation`, `turn_request` -> `turn`). */
  | "conversation"
  /** T88.6: `conversation_new` starts a new conversation of the device (an older Core answers it `bad_request`). */
  | "conversation_new"
  /** T60: push notifications are configured: the Core takes `visibility` and serves `/device/push`. */
  | "push"
  /** T42: "Hey Shadow": `audio.wake`, `wakeword_*` and `wakeword_profile` (docs/20); not listed in role dev. */
  | "wakeword";

export interface HistoryItem {
  id: string;
  role: "user" | "assistant";
  text: string;
  ts: number;
}

/** One message of a device's own conversation (T88). `id` is the message id of its turn, as in the live frames. */
export interface ConversationItem extends HistoryItem {
  /** `cancelled`: an answer that was stopped. `unanswered`: a request that ended without an answer (never while it runs). */
  state?: "cancelled" | "unanswered";
}

/** Reply to `conversation_request` and `conversation_new`, to the requesting socket only. */
export interface ConversationFrame {
  type: "conversation";
  id: string;
  /** Oldest first; empty when the last conversation is older than the continuity window (CORE_CONTINUITY_MIN) or a new one was started. */
  items: ConversationItem[];
  /** How many of the first items the model no longer remembers. */
  forgotten: number;
}

/** Reply to `turn_request`, to the requesting socket only. */
export interface TurnFrame {
  type: "turn";
  id: string;
  turnId: string;
  /** The request and, once there is one, its whole answer; empty = not found (or not this device's). */
  items: ConversationItem[];
  /** The turn has no answer yet and still runs: it comes with the ordinary frames. */
  running?: true;
}

/** Health of one services.yaml entry, as seen by the Core's health monitor. */
export type ServiceHealthStatus = "ok" | "loading" | "down" | "disabled";

export interface ServiceHealth {
  /** services.yaml name, e.g. `whisper-svc`, `home-assistant`. */
  name: string;
  status: ServiceHealthStatus;
  /** Epoch ms of the last check (for `disabled`: when the snapshot was taken). */
  checkedAt: number;
  /**
   * Short machine-readable reason, never a URL, host or token:
   * `timeout`, `unreachable`, `unauthorized`, `error`, `bad_response`,
   * `http_<status>`, `not_found`, `not_configured`, `off`, `idle` (status `ok`:
   * model unloaded, reloads on the next request).
   */
  detail?: string;
}

/** One entry of a `voices` reply. */
export interface VoiceInfo {
  /** tts-svc voice id, e.g. `tr_TR-dfki-medium`; send it back as `speak.voice`. */
  id: string;
  /** Human-readable (Turkish) name, e.g. `DFKI (orta kalite)`. */
  label: string;
  /** Piper quality (`x_low` | `low` | `medium` | `high`); absent for ids not in Piper's naming scheme. */
  quality?: string;
  /** Only for voices that take `steps` (feature `speech_tuning`). */
  engine?: "supertonic";
}

/**
 * One streamed piece of a turn's spoken answer. `seq` starts at 0 per turn and
 * has no gaps; the last frame has `final: true` and may carry no payload.
 * `audio` mode: `mime` + `data` (base64); `text` mode: `text`.
 */
export interface SpeechChunkFrame {
  type: "speech_chunk";
  id: string;
  seq: number;
  final: boolean;
  mime?: string;
  data?: string;
  text?: string;
}

export interface MemoryEntry {
  /** Stable entry id, e.g. `m-7f3a9c`; send it back as `memory_delete.entryId`. */
  id: string;
  text: string;
  /** Epoch ms of the last change (topic notes). */
  updatedAt?: number;
}

export interface MemoryTopic {
  topic: string;
  title: string;
  chars: number;
  entries: MemoryEntry[];
}

/** `code`: `note_over_budget` | `note_full` | `memory_full` (clients show unknown codes as-is). */
export interface MemoryWarning {
  code: string;
  topic?: string;
}

export interface MemoryFrame {
  type: "memory";
  /** The `memory_list` / `memory_delete` request id. */
  id: string;
  brief: { chars: number; budget: number; entries: MemoryEntry[] };
  topics: MemoryTopic[];
  warnings: MemoryWarning[];
}

/** `rule`: a learned fast-path rule; `note`: a dev-note (tools.json / turns.json). */
export type DevItemType = "rule" | "note";

/** The generalization of a learned rule, shown before "Kuralı ekle". */
export interface DevRuleInfo {
  /** Pattern tokens; slots are `<ad>` (device name), `<sayi>` (number) and `<hedef>` (app, game or site on the PC; T37). */
  tokens: string[];
  tool: string;
  domains: string[];
  /** Range of the numbers observed for `<sayi>`, if the pattern has one. */
  numberRange?: { min: number; max: number };
  observations: number;
  /**
   * T75: how the uses since the last activation turned out. Only on active and
   * suspended rules; `unknown` uses are not part of the rate.
   */
  results?: { worked: number; mixed: number; failed: number; unknown: number };
  /** T75: percent of the known results that worked; absent while there are too few to say. */
  hitRate?: number;
  /** T75: an active rule with a low hit rate: the tab suggests a review. The Core never changes the rule itself. */
  lowHitRate?: true;
}

/** One triggering user command of a turn note (T69): clipped copy (≤ 120 characters) and turn start (ISO 8601). */
export interface DevCommand {
  text: string;
  at: string;
}

/** One Development item. Display only: the fields of the files, nothing more. */
export interface DevItem {
  /** Opaque id; send it back as `dev_action.itemId`. */
  itemId: string;
  type: DevItemType;
  /**
   * Note kind (e.g. `new_tool`, `tool_changes`, `wandering`, `unknown_name`) or, for rules, `learned_rule`.
   * `ha_urgency` (T7.w.11.10): an HA alert urgency suggestion (`status: "open"`); actions
   * `accept` ("Kabul") and `ignore` ("Yok say").
   */
  kind: string;
  /** Rules: `candidate` | `active` | `suspended`; notes: `open` | `ignored` | `fixed`. Clients show unknown values as-is. */
  status: string;
  /** Short Turkish text. */
  message: string;
  count: number;
  /** ISO 8601 times, as stored in the files. */
  firstSeen: string;
  lastSeen: string;
  /** Only for `type: "rule"`. */
  rule?: DevRuleInfo;
  /**
   * Turn notes only (T69): the last (at most 3) commands that produced the note,
   * newest first. Absent on notes recorded before T69 and on other items.
   */
  commands?: DevCommand[];
  /**
   * `tool_changes` notes only (T27): the tool names added and removed on that
   * service and day, each sorted. Absent on other items.
   */
  changes?: DevToolChanges;
  /** `misunderstood` notes only (T28.3): how the flagged turn came in. Clients drop unknown values. */
  input?: DevInput;
  /** `misunderstood` notes only (T28.3): the error source (`unknown` until the user sets it on a voice note). */
  cause?: DevCause;
  /** `misunderstood` notes only (T28.3): the final tier that answered the flagged turn. */
  tier?: number;
  /** `misunderstood` notes only (T28.3): the rule id that routed the flagged turn (absent without a rule). */
  route?: string;
}

/** How a flagged turn came in (T28.3): `voice` (`audio`, transcribed by the Core, or `user_text` with `onDevice`) or `text` (typed). */
export type DevInput = "voice" | "text";
/** Error source of a `misunderstood` note (T28.3). */
export type DevCause = "stt" | "understanding" | "unknown";

/** The tools of one `tool_changes` item (T27). */
export interface DevToolChanges {
  added: string[];
  removed: string[];
}

export interface DevFrame {
  type: "dev";
  /** The `dev_list` / `dev_action` request id. */
  id: string;
  items: DevItem[];
  /** Badge count: rule candidates + suspended rules + open notes. */
  open: number;
  /** Whether this device may use `add_rule` / `remove_rule` (CORE_DEV_DEVICES). */
  canManage: boolean;
}

/**
 * The Development badge count changed. Sent only by a Core that lists `dev` in
 * `welcome.features`, to every authenticated socket (whatever the client);
 * clients that do not know the frame ignore it.
 */
export interface DevCountFrame {
  type: "dev_count";
  open: number;
}

/** `normal`: inbox, tray count, quiet phone notification; `urgent`: also spoken once on one device. */
export type NotificationUrgency = "normal" | "urgent";

/**
 * One inbox item, as stored (docs/08 §Item) without the producer's dedupe
 * `key`. Display only; clients show unknown `source` values as-is.
 */
export interface NotificationInfo {
  /** `n-` + 16 hex chars; send it back as `notification_action.notificationId`. */
  id: string;
  /** Short producer name (`service`, `backup`, `ha`, `device-state`, `test`). */
  source: string;
  urgency: NotificationUrgency;
  title: string;
  /** May be empty. */
  body: string;
  /** ISO 8601. */
  createdAt: string;
  updatedAt: string;
  /** ISO 8601 when read (on any device), null while unread. */
  readAt: string | null;
  /** How many times the producer raised it (1 for a new item); a mere text update does not count. */
  raised: number;
  /**
   * T21.3: `"dev"` for an item the development Core sent over its write link
   * (`dev_notify`); its title then starts with `[dev] `. Absent = the Core's own item.
   */
  origin?: "dev";
  /**
   * T49: `false` on an item of the urgency-feedback source that never takes
   * `urgent_yes` / `urgent_no` (the HA item `ha:access`); clients then do not
   * offer "Bu acildi" / "Acil değildi". Absent = as before (offered by `source`).
   */
  urgencyFeedback?: false;
  /**
   * T76: one line (at most 200 characters) to say instead of title + body when the
   * frame has `speak: true`. Its presence alone never makes a client speak.
   */
  spoken?: string;
  /** T88.4: the turn whose answer the item announces, for `turn_request`. An id only: the item holds no text of it (T82.1). */
  turnId?: string;
}

export interface NotificationsFrame {
  type: "notifications";
  /** The `notifications_list` / `notification_action` request id. */
  id: string;
  /** Every item, most recently updated first. */
  items: NotificationInfo[];
  /** Number of unread items (badge). */
  unread: number;
}

/**
 * A new or changed item (raised again, read, unread), broadcast to every
 * authenticated socket. `speak: true` goes to at most one session, only when
 * an urgent item is raised (new, or raised again with renotify); it is never
 * repeated, not even after a reconnect.
 */
export interface NotificationFrame {
  type: "notification";
  item: NotificationInfo;
  speak?: true;
}

/** An item was deleted or resolved; broadcast to every authenticated socket. */
export interface NotificationRemovedFrame {
  type: "notification_removed";
  notificationId: string;
}

/**
 * One PC permission row as clients see it (docs/11 D3): display fields only,
 * never the target id, aliases, search texts or device names. `label` is the
 * target's display name ("Steam", "youtube.com", "Ses düzeyi"); clients add the
 * verb of `action` ("Steam · aç"). Clients show unknown `action` / `kind` values as-is.
 */
export interface PcPermissionInfo {
  /** `p-` + 16 hex digits; send it back as `pc_permission_set.rowId`. */
  rowId: string;
  action: string;
  kind: string;
  /**
   * T35.1: the page heading, computed by the Core from the target (so clients never need its id):
   * `power` (lock, sleep, shut down, restart), `apps`, `games` (Steam / Epic / Battle.net), `sites`,
   * `search` (web, YouTube, YouTube Music), `watch` (Prime Video, HBO Max, Anizium), `audio`
   * (volume, media keys). Clients show an unknown value under a generic heading.
   */
  group: string;
  label: string;
  enabled: boolean;
  /** False while the row was added by a refused request and not yet seen on the page. */
  seen: boolean;
  /** How many requests were refused or ran for this row. */
  requests: number;
  /** ISO 8601. */
  createdAt: string;
  lastRequestedAt: string;
  /** ISO 8601 of the last switch; absent while never switched. */
  changedAt?: string;
}

export interface PcPermissionsFrame {
  type: "pc_permissions";
  /** The `pc_permissions_list` / `pc_permission_set` / `pc_permission_delete` / `pc_permissions_seen` request id. */
  id: string;
  /** Most recently requested first; empty while `available` is false. */
  rows: PcPermissionInfo[];
  /** Badge count: rows not yet seen. */
  unseen: number;
  /** Whether this device may send `pc_permission_set` and `pc_permission_delete` (CORE_PC_PERMISSION_DEVICES). */
  canManage: boolean;
  /** False when the Core could not load its permission list: every PC command is refused, nothing is written. */
  available: boolean;
}

/** How the last run of a scheduled job ended (core/src/jobs/types.ts); clients take an unknown value as "no text". */
export type JobRunOutcome = "started" | "done" | "clear" | "failed" | "timeout" | "cancelled" | "suppressed" | "skipped" | "interrupted";

/** One scheduled job as the settings page shows it (docs/19 D11). */
export interface JobInfo {
  /** Send it back in `job_set.jobId`. */
  jobId: string;
  /** Turkish, from the Core: a new job needs no new client. */
  title: string;
  hint: string;
  enabled: boolean;
  /** `HH:MM`, the Core host's local time. */
  time: string;
  /** Present = this job can have office days and `job_set` takes them (T84.1); no day marked = `time` every day. */
  office?: JobOfficeDays;
  /** Absent while it never ran. `day`: local day `YYYY-MM-DD`; `note`: fixed words and numbers, no device name. */
  last?: { day: string; outcome: JobRunOutcome; note?: string };
}

/** Reply to `jobs_list` / `job_set` (feature `jobs`), to the requesting socket only. */
export interface JobsFrame {
  type: "jobs";
  /** The `jobs_list` / `job_set` request id. */
  id: string;
  /** Whether this device may send `job_set` (CORE_DEV_DEVICES). */
  canManage: boolean;
  items: JobInfo[];
}

/** One health data type as the settings page shows it (docs/21 D6). */
export interface HealthTypeInfo {
  /** Send it back in `health_set.typeId` / `health_delete.typeId`. */
  typeId: string;
  /** Turkish, from the Core: a new type needs no new client. */
  label: string;
  /** Turkish heading; items come in table order, a new value starts a group. */
  group: string;
  enabled: boolean;
  /** Last local day with data, `YYYY-MM-DD`; absent = none. */
  last?: string;
}

/** Reply to `health_list` / `health_set` / `health_delete` (feature `health`), to the requesting socket only. No health value in it. */
export interface HealthFrame {
  type: "health";
  /** The request id. */
  id: string;
  /** Whether this device may send `health_set` / `health_delete` (CORE_DEV_DEVICES). */
  canManage: boolean;
  items: HealthTypeInfo[];
  /** The phone's last complete sync (`at`: epoch ms); absent = never. `backfill`: history is still being read. */
  sync?: { at: number; device: string; backfill: boolean };
}

/** One confirmed device name (docs/14 Decision 6) as the "Cihaz adları" panel shows it. */
export interface ConfirmedNameInfo {
  /** `n-` + 6 hex digits; send it back in `names_delete.ids`. */
  id: string;
  /** The words the user said. */
  spoken: string;
  /** The device fingerprint: canonical name, domain, areas (as seen when confirmed). */
  target: { name: string; domain: string; areas: string[] };
  /** `passive`: missing for 30 days, never used again until a fresh "Evet, hep bu". */
  status: "active" | "passive";
  /** ISO 8601 of the first live context that lacked the device since it was last seen; null while seen. */
  missingSince: string | null;
  /** ISO 8601 of the last tier-0 use; null when never used. */
  lastUsedAt: string | null;
  uses: number;
}

/** Reply to `names_list` / `names_delete` (feature `names`), to the requesting socket only. */
export interface NamesFrame {
  type: "names";
  /** The `names_list` / `names_delete` request id. */
  id: string;
  items: ConfirmedNameInfo[];
}

/**
 * The PC state (T13.4, docs/13 §2.1/§2.4; feature `pc_status`): after
 * `welcome` + `state` (+ `services`) and to every authenticated socket when
 * `state` changes. `since`: epoch ms of that change. Clients treat an unknown
 * `state` as `off`; clients that do not know the frame ignore it.
 * `gameMode` (T91, feature `pc_game_mode`): present and true while game mode is on (whoever turned it
 * on); a change of it sends the frame too.
 */
export interface PcFrame {
  type: "pc";
  state: "off" | "no_session" | "full" | "dev";
  since: number;
  gameMode?: true;
}

/**
 * The development Core's link to the Pi (T21.4, docs/13 §7.7 M7; role dev
 * only, so only with feature `dev_core`): after `welcome` + `state` (+
 * `services`, `pc`) and to every authenticated socket when it changes.
 * `connected:false` (not configured, unreachable or refused): the UI shows
 * "[dev] Pi'ye ulaşılamıyor, yazmalar yerelde kaydediliyor". Clients that do
 * not know the frame ignore it.
 */
export interface DevLinkFrame {
  type: "dev_link";
  connected: boolean;
}

/**
 * Outcome of a `pc_wake` (T65.1), to the requesting socket only. The same result set as the
 * assistant's wake tool (core/src/wake.ts `WakeResultCode`):
 * `sent` wake-svc took it (not proof the PC woke; `waitS` = how long the PC usually needs),
 * `locked` wake-svc locked the Core after wrong tokens, `rate_limited` a wake went out moments ago,
 * `unreachable` wake-svc did not answer, `not_configured` waking is not set up on this Core,
 * `rejected` wake-svc refused the Core's token, `failed` wake-svc could not send,
 * `read_only` the Core runs with CORE_READ_ONLY on (wake-svc is not asked; the tool is denied by the gate).
 * `retryAfterS` (seconds, on `locked` / `rate_limited` when known). `message`: a Turkish text the
 * client can show as is. Clients treat an unknown `result` like `failed` and ignore unknown fields.
 */
export interface PcWakeResultFrame {
  type: "pc_wake_result";
  id: string;
  result: "sent" | "locked" | "rate_limited" | "unreachable" | "not_configured" | "rejected" | "failed" | "read_only";
  message: string;
  retryAfterS?: number;
  waitS?: number;
}

/**
 * Outcome of a `pc_game_mode_off` (T91), to the requesting socket only. `message`: a Turkish text to show
 * as is. `ok`: game mode is off now (also when it was off already).
 */
export interface PcGameModeResultFrame {
  type: "pc_game_mode_result";
  id: string;
  ok: boolean;
  message: string;
}

/**
 * The answer of turn `id` refused one PC command because its row is off: the client may show "Bir kez izin
 * ver" / "Her zaman izin ver" on it (T93, feature `pc_permission_offer`). After the turn's `assistant_done`, to
 * the turn's own socket only and only to a device in CORE_PC_PERMISSION_DEVICES; sent again after a resume.
 */
export interface PcPermissionOfferFrame {
  type: "pc_permission_offer";
  /** The refused turn. */
  id: string;
  /** Opaque, usable once; ends with `pc_permission_offer_closed`. */
  offerId: string;
  /** The refused target and action, as in a `pc_permissions` row. */
  label: string;
  action: string;
}

/**
 * The offer can no longer be used (T93). `once` / `always`: that button was carried out; `expired`: the time is
 * up; `dropped`: anything else (other words of the user, a newer refusal, a new conversation, a failed switch).
 */
export interface PcPermissionOfferClosedFrame {
  type: "pc_permission_offer_closed";
  offerId: string;
  by: "once" | "always" | "expired" | "dropped";
}

/** The PC permission badge count changed; to every authenticated socket (feature `pc_permissions`). */
export interface PcPermissionsCountFrame {
  type: "pc_permissions_count";
  unseen: number;
}

export interface WakewordRecording {
  recordingId: string;
  kind: WakewordKind;
  durationMs: number;
  /** Epoch ms. */
  addedAt: number;
}

/** Reply to the `wakeword_*` requests (feature `wakeword`), to the requesting socket only. Newest recording first. */
export interface WakewordFrame {
  type: "wakeword";
  id: string;
  recordings: WakewordRecording[];
  head: WakewordHead | null;
}

/** Reply to `wakeword_get`. */
export interface WakewordRecordingFrame {
  type: "wakeword_recording";
  id: string;
  recordingId: string;
  mime: "audio/wav";
  /** base64 */
  data: string;
}

/** What every device uses (feature `wakeword`): after `welcome` and to every authenticated socket when the head or the switch changes. */
export interface WakewordProfileFrame {
  type: "wakeword_profile";
  head: WakewordHead | null;
  /** null: none is installed, and no device listens. An older Core does not send it, which means the same. */
  model: WakewordModel | null;
  /** Listen also while Shadow speaks. An older Core does not send it: the devices do not, and offer no switch. */
  whileSpeaking: boolean;
}

/** Reply to `wakeword_model_get`: the installed model with its files. */
export interface WakewordModelFrame {
  type: "wakeword_model";
  id: string;
  model: WakewordModel;
  /** base64 of `hey_shadow.onnx`. */
  onnx: string;
  /** base64 of `negatives.i8`. */
  negatives: string;
}

/** An `audio` with `wake` that held nothing but "Hey Shadow": there is no turn and nothing to show. */
export interface WakeEmptyFrame {
  type: "wake_empty";
  id: string;
}

export type ServerFrame =
  | {
      type: "welcome";
      protocol: number;
      sessionId: string;
      device: string;
      /** Optional capabilities; absent on older Cores (= none). */
      features?: ProtocolFeature[];
      /** The Core's release version (`X.Y` or `X.Y.<n>`, T12.3); absent on older Cores. */
      version?: string;
      /** T12.3 (M3): non-fatal notes on this connection; absent = none. */
      warnings?: ProtocolWarning[];
    }
  | { type: "state"; state: ServerState }
  | { type: "transcript"; id: string; text: string }
  | { type: "assistant_delta"; id: string; text: string }
  | { type: "assistant_done"; id: string; text: string }
  | { type: "tool"; id: string; name: string; status: ToolStatus }
  | {
      type: "confirm_request";
      requestId: string;
      id: string;
      tool: string;
      summary: string;
      expiresAt: number;
      /**
       * Offered "Evet, hep bu" (docs/14 Decision 7): `spoken` = the user's words
       * for the device, `target` = the device's name. Absent = only Evet / Hayır.
       */
      remember?: { spoken: string; target: string };
    }
  | { type: "confirm_resolved"; requestId: string; approved: boolean; by: ConfirmResolvedBy }
  | { type: "speech"; id: string; mime: string; data: string }
  | { type: "history"; items: HistoryItem[] }
  | ConversationFrame
  | TurnFrame
  | SpeechChunkFrame
  | MemoryFrame
  | DevFrame
  | DevCountFrame
  | NotificationsFrame
  | NotificationFrame
  | NotificationRemovedFrame
  | PcPermissionsFrame
  | PcPermissionsCountFrame
  | PcPermissionOfferFrame
  | PcPermissionOfferClosedFrame
  | PcFrame
  | PcWakeResultFrame
  | PcGameModeResultFrame
  | DevLinkFrame
  | JobsFrame
  | HealthFrame
  | NamesFrame
  | WakewordFrame
  | WakewordRecordingFrame
  | WakewordProfileFrame
  | WakewordModelFrame
  | WakeEmptyFrame
  | DevWriteResultFrame
  /** `retryAt` (epoch ms): only on `usage_limit`, when the reset time is known. */
  | { type: "error"; id?: string; code: ErrorCode; message: string; retryAt?: number }
  | { type: "services"; items: ServiceHealth[] }
  | { type: "voices"; id: string; default: string; voices: VoiceInfo[] }
  | { type: "pong" };

// ---------------------------------------------------------------- validation

export type ParseResult =
  | { ok: true; frame: ClientFrame }
  | { ok: false; message: string; id?: string };

/** `pc_permission_set.rowId` / `pc_permission_delete.rowId`: `p-` + 16 lower-case hex digits (core/src/pc/permissions.ts pcRowId). */
const PC_ROW_ID_RE = /^p-[0-9a-f]{16}$/;

const isFiniteNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** `wakeword_*.recordingId`: `p-` (phrase) or `n-`, the time in base 36, 8 hex digits (core/src/wakeword.ts). */
export const WAKEWORD_ID_RE = /^([pn])-([0-9a-z]{6,12})-[0-9a-f]{8}$/;
/** More than any model of this kind has. */
const MAX_WAKEWORD_WEIGHTS = 512;

export function isWakewordHead(v: unknown): v is WakewordHead {
  if (!isObj(v)) return false;
  const { version, sha256, weights, bias, threshold, trainedAt, recordings } = v;
  return (
    typeof version === "string" && /^[\w.+-]{1,32}$/.test(version) &&
    typeof sha256 === "string" && /^[0-9a-f]{64}$/.test(sha256) &&
    Array.isArray(weights) && weights.length > 0 && weights.length <= MAX_WAKEWORD_WEIGHTS && weights.every(isFiniteNumber) &&
    isFiniteNumber(bias) &&
    isFiniteNumber(threshold) && threshold > 0 && threshold < 1 &&
    typeof trainedAt === "string" && trainedAt.length <= 40 && !Number.isNaN(Date.parse(trainedAt)) &&
    Number.isInteger(recordings) && (recordings as number) >= 0
  );
}

/** `job_set.jobId`, and `job_set.time` (as core/src/jobs/schedule.ts isJobTime; this file imports nothing). */
const JOB_ID_RE = /^[a-z][a-z0-9-]{0,63}$/;
const JOB_TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

/** `health_set.typeId` / `health_delete.typeId` (core/src/health/types.ts). */
const HEALTH_TYPE_ID_RE = /^[a-z][a-z0-9_]{0,63}$/;

/** `job_set.office` (as core/src/jobs/schedule.ts isOfficeDays). */
function isOfficeDays(v: unknown): v is JobOfficeDays {
  if (!isObj(v) || typeof v.time !== "string" || !JOB_TIME_RE.test(v.time) || !Array.isArray(v.days)) return false;
  return new Set(v.days).size === v.days.length && v.days.every((d) => Number.isInteger(d) && d >= 1 && d <= 7);
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isId(v: unknown): v is string {
  return typeof v === "string" && v.length > 0 && v.length <= MAX_ID_CHARS;
}

function isText(v: unknown): v is string {
  return typeof v === "string" && v.trim().length > 0 && v.length <= MAX_TEXT_CHARS;
}

/**
 * `speed` and `steps` of a frame: absent and null mean "default", finite numbers are clamped
 * (`steps` also rounded). Null when one of them is something else.
 */
function parseTuning(data: Record<string, unknown>): SpeechTuning | null {
  const out: SpeechTuning = {};
  for (const [key, { min, max }] of [["speed", SPEECH_SPEED], ["steps", SPEECH_STEPS]] as const) {
    const v = data[key];
    if (v === undefined || v === null) continue;
    if (typeof v !== "number" || !Number.isFinite(v)) return null;
    out[key] = Math.min(max, Math.max(min, key === "steps" ? Math.round(v) : v));
  }
  return out;
}

function optStr(v: unknown, max = 64): boolean {
  return v === undefined || (typeof v === "string" && v.length <= max);
}

/**
 * Parses and validates one raw client frame. Unknown fields are ignored;
 * unknown `type`s and malformed frames are rejected with a message suitable
 * for a `bad_request` error (never echoes the token).
 */
export function parseClientFrame(raw: string): ParseResult {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return { ok: false, message: "frame is not valid JSON" };
  }
  if (!isObj(data) || typeof data.type !== "string") {
    return { ok: false, message: "frame must be an object with a string `type`" };
  }
  const id = isId(data.id) ? data.id : undefined;
  const bad = (message: string): ParseResult => ({ ok: false, message, id });

  switch (data.type) {
    case "hello":
      if (typeof data.protocol !== "number") return bad("hello.protocol must be a number");
      if (typeof data.token !== "string") return bad("hello.token must be a string");
      if (!optStr(data.client) || !optStr(data.clientVersion)) return bad("hello.client/clientVersion invalid");
      // Any value is passed on as a string (a non-string as ""): the server refuses a role it does not
      // know with bad_request (4400) after the token check, so a malformed role is never "hello required".
      return {
        ok: true,
        frame: {
          type: "hello",
          protocol: data.protocol,
          token: data.token,
          client: data.client as string | undefined,
          clientVersion: data.clientVersion as string | undefined,
          ...(data.role !== undefined ? { role: typeof data.role === "string" ? data.role : "" } : {}),
          ...(PAGE_STARTS.includes(data.pageStart as PageStart) ? { pageStart: data.pageStart as PageStart } : {}),
        },
      };
    case "user_text":
      if (!isId(data.id)) return bad("user_text.id must be a non-empty string");
      if (!isText(data.text)) return bad(`user_text.text must be 1..${MAX_TEXT_CHARS} chars`);
      if (data.onDevice !== undefined && typeof data.onDevice !== "boolean") return bad("user_text.onDevice must be a boolean");
      return { ok: true, frame: { type: "user_text", id: data.id, text: data.text, ...(data.onDevice ? { onDevice: true as const } : {}) } };
    case "audio":
      if (!isId(data.id)) return bad("audio.id must be a non-empty string");
      if (typeof data.mime !== "string" || !/^audio\/[\w.+-]+(;.*)?$/i.test(data.mime)) {
        return bad("audio.mime must be an audio/* mime type");
      }
      if (typeof data.data !== "string" || data.data.length === 0) return bad("audio.data must be base64");
      if (data.wake !== undefined && typeof data.wake !== "boolean") return bad("audio.wake must be a boolean");
      return { ok: true, frame: { type: "audio", id: data.id, mime: data.mime, data: data.data, ...(data.wake ? { wake: true as const } : {}) } };
    case "confirm_response":
      if (!isId(data.requestId)) return bad("confirm_response.requestId must be a string");
      if (typeof data.approved !== "boolean") return bad("confirm_response.approved must be a boolean");
      if (data.remember !== undefined && typeof data.remember !== "boolean") return bad("confirm_response.remember must be a boolean");
      return {
        ok: true,
        frame: {
          type: "confirm_response",
          requestId: data.requestId,
          approved: data.approved,
          ...(data.remember === true ? { remember: true as const } : {}),
        },
      };
    case "speak": {
      if (!isId(data.id)) return bad("speak.id must be a non-empty string");
      if (!isText(data.text)) return bad(`speak.text must be 1..${MAX_TEXT_CHARS} chars`);
      const voice = data.voice;
      if (voice !== undefined && voice !== null && typeof voice !== "string") return bad("speak.voice must be a string");
      // Empty or over-long ids cannot name a voice: treated as absent (default voice), not as an error.
      const usable = typeof voice === "string" && voice.length > 0 && voice.length <= MAX_VOICE_ID_CHARS;
      const tuning = parseTuning(data);
      if (!tuning) return bad("speak.speed and speak.steps must be numbers");
      return { ok: true, frame: { type: "speak", id: data.id, text: data.text, ...(usable ? { voice } : {}), ...tuning } };
    }
    case "voices":
      if (!isId(data.id)) return bad("voices.id must be a non-empty string");
      return { ok: true, frame: { type: "voices", id: data.id } };
    case "cancel":
      if (!isId(data.id)) return bad("cancel.id must be a non-empty string");
      return { ok: true, frame: { type: "cancel", id: data.id, ...(data.stop === true ? { stop: true as const } : {}) } };
    case "history_request": {
      const limit = data.limit;
      if (limit !== undefined && (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1)) {
        return bad("history_request.limit must be a positive integer");
      }
      return { ok: true, frame: { type: "history_request", limit: limit as number | undefined } };
    }
    case "ping":
      return { ok: true, frame: { type: "ping" } };
    case "visibility":
      if (typeof data.visible !== "boolean") return bad("visibility.visible must be a boolean");
      return { ok: true, frame: { type: "visibility", visible: data.visible } };
    case "speech_prefs": {
      if (typeof data.enabled !== "boolean") return bad("speech_prefs.enabled must be a boolean");
      if (data.mode !== "audio" && data.mode !== "text") return bad('speech_prefs.mode must be "audio" or "text"');
      const voice = data.voice;
      if (voice !== undefined && voice !== null && typeof voice !== "string") return bad("speech_prefs.voice must be a string");
      // Same rule as speak.voice: unusable ids mean the default voice.
      const usable = typeof voice === "string" && voice.length > 0 && voice.length <= MAX_VOICE_ID_CHARS;
      const tuning = parseTuning(data);
      if (!tuning) return bad("speech_prefs.speed and speech_prefs.steps must be numbers");
      const frame: SpeechPrefsFrame = { type: "speech_prefs", enabled: data.enabled, mode: data.mode, ...tuning };
      if (usable) frame.voice = voice;
      return { ok: true, frame };
    }
    case "memory_list":
      if (!isId(data.id)) return bad("memory_list.id must be a non-empty string");
      return { ok: true, frame: { type: "memory_list", id: data.id } };
    case "memory_delete":
      if (!isId(data.id)) return bad("memory_delete.id must be a non-empty string");
      if (!isId(data.entryId)) return bad("memory_delete.entryId must be a non-empty string");
      return { ok: true, frame: { type: "memory_delete", id: data.id, entryId: data.entryId } };
    case "dev_list":
      if (!isId(data.id)) return bad("dev_list.id must be a non-empty string");
      return { ok: true, frame: { type: "dev_list", id: data.id } };
    case "dev_action": {
      if (!isId(data.id)) return bad("dev_action.id must be a non-empty string");
      if (!isId(data.itemId)) return bad("dev_action.itemId must be a non-empty string");
      const action = data.action;
      if (typeof action !== "string" || !(DEV_ACTIONS as readonly string[]).includes(action)) {
        return bad(`dev_action.action must be one of ${DEV_ACTIONS.join(", ")}`);
      }
      return { ok: true, frame: { type: "dev_action", id: data.id, itemId: data.itemId, action: action as DevAction } };
    }
    case "notifications_list":
      if (!isId(data.id)) return bad("notifications_list.id must be a non-empty string");
      return { ok: true, frame: { type: "notifications_list", id: data.id } };
    case "notification_action": {
      if (!isId(data.id)) return bad("notification_action.id must be a non-empty string");
      if (!isId(data.notificationId)) return bad("notification_action.notificationId must be a non-empty string");
      const action = data.action;
      if (typeof action !== "string" || !(NOTIFICATION_ACTIONS as readonly string[]).includes(action)) {
        return bad(`notification_action.action must be one of ${NOTIFICATION_ACTIONS.join(", ")}`);
      }
      return {
        ok: true,
        frame: { type: "notification_action", id: data.id, notificationId: data.notificationId, action: action as NotificationAction },
      };
    }
    case "pc_permissions_list":
      if (!isId(data.id)) return bad("pc_permissions_list.id must be a non-empty string");
      return { ok: true, frame: { type: "pc_permissions_list", id: data.id } };
    case "pc_permission_set":
      if (!isId(data.id)) return bad("pc_permission_set.id must be a non-empty string");
      if (typeof data.rowId !== "string" || !PC_ROW_ID_RE.test(data.rowId)) return bad("pc_permission_set.rowId must be p- and 16 hex digits");
      if (typeof data.enabled !== "boolean") return bad("pc_permission_set.enabled must be a boolean");
      return { ok: true, frame: { type: "pc_permission_set", id: data.id, rowId: data.rowId, enabled: data.enabled } };
    case "pc_permission_delete":
      if (!isId(data.id)) return bad("pc_permission_delete.id must be a non-empty string");
      if (typeof data.rowId !== "string" || !PC_ROW_ID_RE.test(data.rowId)) return bad("pc_permission_delete.rowId must be p- and 16 hex digits");
      return { ok: true, frame: { type: "pc_permission_delete", id: data.id, rowId: data.rowId } };
    case "pc_permissions_seen":
      if (!isId(data.id)) return bad("pc_permissions_seen.id must be a non-empty string");
      return { ok: true, frame: { type: "pc_permissions_seen", id: data.id } };
    case "pc_permission_grant":
      if (!isId(data.id)) return bad("pc_permission_grant.id must be a non-empty string");
      if (!isId(data.offerId)) return bad("pc_permission_grant.offerId must be a non-empty string");
      if (data.scope !== "once" && data.scope !== "always") return bad("pc_permission_grant.scope must be once or always");
      return { ok: true, frame: { type: "pc_permission_grant", id: data.id, offerId: data.offerId, scope: data.scope } };
    case "jobs_list":
      if (!isId(data.id)) return bad("jobs_list.id must be a non-empty string");
      return { ok: true, frame: { type: "jobs_list", id: data.id } };
    case "job_set":
      if (!isId(data.id)) return bad("job_set.id must be a non-empty string");
      if (typeof data.jobId !== "string" || !JOB_ID_RE.test(data.jobId)) return bad("job_set.jobId must be a job id");
      if (typeof data.enabled !== "boolean") return bad("job_set.enabled must be a boolean");
      if (typeof data.time !== "string" || !JOB_TIME_RE.test(data.time)) return bad("job_set.time must be HH:MM");
      if (data.office !== undefined && !isOfficeDays(data.office)) return bad("job_set.office must be {time: HH:MM, days: weekdays 1-7}");
      return {
        ok: true,
        frame: {
          type: "job_set",
          id: data.id,
          jobId: data.jobId,
          enabled: data.enabled,
          time: data.time,
          ...(data.office ? { office: { time: data.office.time, days: data.office.days } } : {}),
        },
      };
    case "health_list":
      if (!isId(data.id)) return bad("health_list.id must be a non-empty string");
      return { ok: true, frame: { type: "health_list", id: data.id } };
    case "health_set":
      if (!isId(data.id)) return bad("health_set.id must be a non-empty string");
      if (typeof data.typeId !== "string" || !HEALTH_TYPE_ID_RE.test(data.typeId)) return bad("health_set.typeId must be a health data type id");
      if (typeof data.enabled !== "boolean") return bad("health_set.enabled must be a boolean");
      return { ok: true, frame: { type: "health_set", id: data.id, typeId: data.typeId, enabled: data.enabled } };
    case "health_delete":
      if (!isId(data.id)) return bad("health_delete.id must be a non-empty string");
      if (typeof data.typeId !== "string" || !HEALTH_TYPE_ID_RE.test(data.typeId)) return bad("health_delete.typeId must be a health data type id");
      return { ok: true, frame: { type: "health_delete", id: data.id, typeId: data.typeId } };
    case "names_list":
      if (!isId(data.id)) return bad("names_list.id must be a non-empty string");
      return { ok: true, frame: { type: "names_list", id: data.id } };
    case "names_delete": {
      if (!isId(data.id)) return bad("names_delete.id must be a non-empty string");
      const ids = data.ids;
      if (!Array.isArray(ids) || ids.length === 0 || ids.length > MAX_NAMES_DELETE_IDS || !ids.every(isId)) {
        return bad(`names_delete.ids must be 1..${MAX_NAMES_DELETE_IDS} non-empty strings`);
      }
      return { ok: true, frame: { type: "names_delete", id: data.id, ids: [...new Set(ids as string[])] } };
    }
    case "conversation_request":
      if (!isId(data.id)) return bad("conversation_request.id must be a non-empty string");
      return { ok: true, frame: { type: "conversation_request", id: data.id } };
    case "conversation_new":
      if (!isId(data.id)) return bad("conversation_new.id must be a non-empty string");
      return { ok: true, frame: { type: "conversation_new", id: data.id } };
    case "turn_request":
      if (!isId(data.id)) return bad("turn_request.id must be a non-empty string");
      if (!isId(data.turnId)) return bad("turn_request.turnId must be a non-empty string");
      return { ok: true, frame: { type: "turn_request", id: data.id, turnId: data.turnId } };
    case "wakeword_list":
      if (!isId(data.id)) return bad("wakeword_list.id must be a non-empty string");
      return { ok: true, frame: { type: "wakeword_list", id: data.id } };
    case "wakeword_clear":
      if (!isId(data.id)) return bad("wakeword_clear.id must be a non-empty string");
      return { ok: true, frame: { type: "wakeword_clear", id: data.id } };
    case "wakeword_set_while_speaking":
      if (!isId(data.id)) return bad("wakeword_set_while_speaking.id must be a non-empty string");
      if (typeof data.on !== "boolean") return bad("wakeword_set_while_speaking.on must be a boolean");
      return { ok: true, frame: { type: "wakeword_set_while_speaking", id: data.id, on: data.on } };
    case "wakeword_model_get":
      if (!isId(data.id)) return bad("wakeword_model_get.id must be a non-empty string");
      return { ok: true, frame: { type: "wakeword_model_get", id: data.id } };
    case "wakeword_add":
      if (!isId(data.id)) return bad("wakeword_add.id must be a non-empty string");
      if (data.kind !== "phrase" && data.kind !== "other") return bad("wakeword_add.kind must be phrase or other");
      if (typeof data.data !== "string" || data.data.length === 0) return bad("wakeword_add.data must be base64");
      return { ok: true, frame: { type: "wakeword_add", id: data.id, kind: data.kind, data: data.data } };
    case "wakeword_get":
    case "wakeword_delete":
      if (!isId(data.id)) return bad(`${data.type}.id must be a non-empty string`);
      if (typeof data.recordingId !== "string" || !WAKEWORD_ID_RE.test(data.recordingId)) return bad(`${data.type}.recordingId must be a recording id`);
      return { ok: true, frame: { type: data.type, id: data.id, recordingId: data.recordingId } };
    case "wakeword_set_head": {
      if (!isId(data.id)) return bad("wakeword_set_head.id must be a non-empty string");
      const head = data.head;
      if (head === null) return { ok: true, frame: { type: "wakeword_set_head", id: data.id, head } };
      if (!isWakewordHead(head)) return bad("wakeword_set_head.head must be a head or null");
      const { version, sha256, weights, bias, threshold, trainedAt, recordings } = head;
      return { ok: true, frame: { type: "wakeword_set_head", id: data.id, head: { version, sha256, weights, bias, threshold, trainedAt, recordings } } };
    }
    case "pc_wake":
      if (!isId(data.id)) return bad("pc_wake.id must be a non-empty string");
      return { ok: true, frame: { type: "pc_wake", id: data.id } };
    case "pc_game_mode_off":
      if (!isId(data.id)) return bad("pc_game_mode_off.id must be a non-empty string");
      return { ok: true, frame: { type: "pc_game_mode_off", id: data.id } };
    default:
      return bad(`unknown frame type`);
  }
}

export type DevParseResult =
  | { ok: true; frame: DevClientFrame }
  | { ok: false; code: "bad_request" | "not_allowed"; message: string; id?: string };

/** Whether `o` has no key outside `allowed` (the dev link's frames and payloads are strict). */
export function onlyKeys(o: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(o).every((k) => allowed.includes(k));
}

/**
 * Parses one frame of a `role:"dev"` session (docs/13 §7.7, T21.3). Only
 * `dev_write` and `dev_notify` are taken; every other `type` (a known client
 * frame such as `user_text` or `ping`, or an unknown one) is `not_allowed`.
 * Unlike `parseClientFrame` the two frames are strict: an unknown field is
 * `bad_request`. The payload / item itself is checked by the receiver.
 */
export function parseDevClientFrame(raw: string): DevParseResult {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return { ok: false, code: "bad_request", message: "frame is not valid JSON" };
  }
  if (!isObj(data) || typeof data.type !== "string") {
    return { ok: false, code: "bad_request", message: "frame must be an object with a string `type`" };
  }
  const id = isId(data.id) ? data.id : undefined;
  const bad = (message: string): DevParseResult => ({ ok: false, code: "bad_request", message, ...(id !== undefined ? { id } : {}) });
  switch (data.type) {
    case "dev_write": {
      if (!onlyKeys(data, ["type", "id", "kind", "payload"])) return bad("dev_write has unknown fields");
      if (!isId(data.id)) return bad("dev_write.id must be a non-empty string");
      const kind = data.kind;
      if (typeof kind !== "string" || !(DEV_WRITE_KINDS as readonly string[]).includes(kind)) {
        return bad(`dev_write.kind must be one of ${DEV_WRITE_KINDS.join(", ")}`);
      }
      if (!isObj(data.payload)) return bad("dev_write.payload must be an object");
      return { ok: true, frame: { type: "dev_write", id: data.id, kind: kind as DevWriteKind, payload: data.payload } };
    }
    case "dev_notify":
      if (!onlyKeys(data, ["type", "id", "item"])) return bad("dev_notify has unknown fields");
      if (!isId(data.id)) return bad("dev_notify.id must be a non-empty string");
      if (!isObj(data.item)) return bad("dev_notify.item must be an object");
      return { ok: true, frame: { type: "dev_notify", id: data.id, item: data.item } };
    default:
      return { ok: false, code: "not_allowed", message: "a role dev session may send only dev_write and dev_notify", ...(id !== undefined ? { id } : {}) };
  }
}
