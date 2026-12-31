/**
 * AssistantController: wires the Core client, the platform adapter and the
 * state reducer together. All side effects (sending frames, microphone,
 * playback, haptics) live here; React only renders `getState()`.
 *
 * Framework-free so the flows (push-to-talk, barge-in, confirm, speech) can be
 * unit-tested with a fake adapter and a fake socket.
 */
import { CoreClient, type CoreClientOptions, type StatusEvent } from "../protocol/client.ts";
import type {
  ClientMessage,
  DevAction,
  JobOfficeDays,
  NotificationAction,
  NotificationInfo,
  PcGrantScope,
  NotificationMessage,
  PageStart,
  ServerMessage,
  SpeechChunkMessage,
  SpeechPrefsMessage,
  SpeechTuning,
  WakewordHead,
  WakewordKind,
  WakewordMessage,
  WakewordModelMessage,
  WakewordRecordingMessage,
  WakewordRequest,
} from "../protocol/types.ts";
import { STORAGE_KEYS, toPlatformError, type AudioClip, type DeviceSpeechCapability, type PlatformAdapter, type PlatformErrorCode } from "../platform/types.ts";
import { sttBlocked, sttStatus } from "../ui/serviceHealth.ts";
import { announcementsOverflowText } from "../ui/strings.ts";
import { isAnswered, turnsToAsk } from "./restore.ts";
import {
  bargeInTarget,
  canGrantPermission,
  canPreviewVoice,
  canStartConversation,
  confirmPending,
  currentConfirm,
  devAvailable,
  devItemActions,
  devMisunderstoodAvailable,
  hasFeature,
  initialState,
  isCancelled,
  memoryAvailable,
  healthAvailable,
  type HealthChange,
  jobsAvailable,
  sameOfficeDays,
  namesAvailable,
  notificationsAvailable,
  notificationsUnavailable,
  notificationToggleAction,
  notificationsSuppressAvailable,
  notificationsUrgencyFeedbackAvailable,
  pcPermissionsAvailable,
  pcPermissionsDeleteAvailable,
  type PcPermissionActing,
  pcWakeOffered,
  urgencyFeedbackOffered,
  reducer,
  shouldPlaySpeech,
  type Action,
  type AssistantState,
} from "./state.ts";

/** Taps shorter than this are treated as accidental and not sent. */
export const MIN_UTTERANCE_MS = 300;
/** Push-to-talk auto-stops after this long. */
export const MAX_UTTERANCE_MS = 60_000;
/** tts-svc rejects longer texts (413). */
export const MAX_SPEAK_CHARS = 2000;
export const HISTORY_LIMIT = 20;
/** A `wakeword_*` request (T42) without an answer; long, since a recording of three minutes is 8 MB to send. */
export const WAKEWORD_TIMEOUT_MS = 60_000;
/**
 * A "Hey Shadow" recording without `transcript`, `wake_empty` or `error` is given up after this, so that a lost answer
 * leaves nobody deaf. Longer than the Core waits for speech to text (60 s).
 */
export const WAKE_ANSWER_MS = 65_000;
const WAKEWORD_ID = "wakeword-";

/**
 * Who records after "Hey Shadow" (T42): the listener that heard it, not `PlatformAdapter.mic`. `finish`: the user
 * says the command is over (answered with `sendWake`); `cancel`: it is not wanted any more (no answer).
 */
export type WakeSource = { finish(): void; cancel(): void };

/** A `wakeword_*` request that failed: the Core's error code, or `not_connected` / `timeout`. */
export class WakewordRequestError extends Error {
  readonly code: string;
  constructor(code: string, message = code) {
    super(message);
    this.code = code;
  }
}

type WakewordAnswer = WakewordMessage | WakewordRecordingMessage | WakewordModelMessage;
/**
 * After cancelling a running server turn, a new turn frame waits this long at
 * most for the Core's `state: idle`. The Core aborts asynchronously and
 * answers `busy` to a new turn until the old one has wound down.
 */
export const CANCEL_SETTLE_MS = 2_000;
/**
 * A `voices` request without an answer after this long is shown as
 * unavailable (e.g. an older Core that does not know the frame). A late answer
 * still fills the list.
 */
export const VOICES_TIMEOUT_MS = 8_000;
/**
 * A `memory_list` / `memory_delete` without an answer after this long is
 * shown as failed in the memory panel. A late answer still fills it.
 */
export const MEMORY_TIMEOUT_MS = 8_000;
/** Same for `dev_list` / `dev_action` in the Development panel. */
export const DEV_TIMEOUT_MS = 8_000;
/** Same for `notifications_list` / `notification_action` in the inbox. */
export const NOTIFICATIONS_TIMEOUT_MS = 8_000;
/** Same for `pc_permissions_list` / `pc_permission_set` / `pc_permissions_seen` on the İzinler page. */
export const PC_PERMISSIONS_TIMEOUT_MS = 8_000;
/** Same for `names_list` / `names_delete` in the "Cihaz adları" panel. */
export const NAMES_TIMEOUT_MS = 8_000;
/** Same for `jobs_list` / `job_set` in the settings. */
export const JOBS_TIMEOUT_MS = 8_000;
/** Same for `health_list` / `health_set` / `health_delete` in the settings. */
export const HEALTH_TIMEOUT_MS = 8_000;
/** T88: no `turn` by then: the cut message stays marked, the tapped answer is looked for in the history. */
export const TURN_TIMEOUT_MS = 8_000;
/** Cut turns asked for after a reconnect; there is hardly ever more than one. */
const MAX_TURNS_ASKED = 5;
/**
 * A `pc_wake` without an answer after this long says the result is not known (T65.2). The Core
 * asks wake-svc with its own 5 s limit, so a working Core answers well within it; a late answer
 * still replaces the text.
 */
export const PC_WAKE_TIMEOUT_MS = 15_000;
/** Same for `pc_game_mode_off` (T91): the Core waits up to 120 s for the PC (docker) before it answers. */
export const GAME_MODE_OFF_TIMEOUT_MS = 130_000;
/**
 * While the Core cannot read its notifications file ("!" badge), the inbox is
 * asked for again this often, so the badge recovers without a reconnect once
 * the Core can read it (the Core retries on the same period, T7.w.13).
 */
export const NOTIFICATIONS_RETRY_MS = 60_000;
/**
 * Catch-up on connect: up to this many normal items are shown one by one;
 * more become one summary notification (urgent items are always separate).
 */
export const MAX_SEPARATE_CATCH_UP = 3;
/**
 * `NotifyItem.id` of the catch-up summary. Core item ids start with `n-`, so
 * it never replaces an item; the next summary replaces this one.
 */
export const CATCH_UP_SUMMARY_ID = "summary";
/** `NotifyItem.id` of a finished answer: this and its turn id (as core/src/push/push.ts sends it). */
export const TURN_ITEM_PREFIX = "turn:";

/** T60: an answer has the id its push notification has too, so the phone takes them as one. */
const notifyId = (item: NotificationInfo): string => (item.turnId ? TURN_ITEM_PREFIX + item.turnId : item.id);

/** Title / body of the catch-up summary notification. */
export function catchUpSummaryText(count: number): { title: string; body: string } {
  return { title: `${count} yeni bildirim`, body: "Ayrıntılar Bildirimler panelinde." };
}
/**
 * Urgent items waiting to be spoken (the UI was busy); more are not queued.
 * A dropped one stays in the inbox and is not lost silently: the chat shows
 * the `announcements_dropped` notice (T48), and the dropped ones are counted
 * and spoken as one summary sentence after the queue (T48.3).
 */
const MAX_ANNOUNCEMENTS = 5;
/**
 * Streamed speech: after `assistant_done`, a turn whose queue waits for more
 * chunks is closed when no chunk (and no `final`) arrived for this long, so a
 * lost `final` cannot leave the UI "speaking" forever. Above the Core's 30 s
 * tts-svc timeout for one chunk.
 */
export const SPEECH_FINAL_TIMEOUT_MS = 35_000;
/** How many invalidated turn ids are remembered to silence their late chunks. */
const MAX_DROPPED_SPEECH = 16;
/** Spoken by the "Dene" button in the voice picker. */
export const VOICE_SAMPLE_TEXT = "Merhaba, ben Shadow. Sesim kulağına nasıl geliyor?";

type TurnFrame = Extract<ClientMessage, { type: "user_text" } | { type: "audio" }>;

/**
 * One playable piece of a streamed answer: a tts-svc clip, or the answer text
 * for the native fallback (`tts.fallback`) when the Core could not synthesize it.
 */
type SpeechItem = { clip: AudioClip } | { text: string };

/**
 * The streamed speech of one turn (`speech_chunk` frames), played one item
 * after another. `closed`: drained after `final`, stopped (barge-in,
 * stopSpeaking, a failed clip) or replaced by a newer turn; later chunks of
 * the turn are ignored.
 */
type SpeechQueue = {
  turnId: string;
  items: SpeechItem[];
  nextSeq: number;
  final: boolean;
  /** `assistant_done` arrived for the turn (arms SPEECH_FINAL_TIMEOUT_MS). */
  done: boolean;
  /** An item is playing. */
  busy: boolean;
  /** That item, or the last one. */
  current?: SpeechItem;
  /** `playback_started` was dispatched (the speaking phase is on). */
  started: boolean;
  closed: boolean;
  /** At least one Core clip arrived: a later synthesis failure is not spoken natively (it would repeat it). */
  audio: boolean;
  /**
   * Native fallback chosen before `assistant_done`: the queue waits for the
   * answer text instead of ending at `final`.
   */
  awaitingText: boolean;
  /**
   * The user talked over the spoken confirm summary (docs/14 Decision 11):
   * chunks that arrive while the confirm is still pending stay silent; the
   * answer after it is spoken.
   */
  muted?: boolean;
  /** T105: began while the controller was quiet: never spoken, also when that ends before the answer does. */
  silent: boolean;
};

export interface CoreClientLike {
  start(): void;
  stop(): void;
  reconnectNow(restartOpening?: boolean): void;
  send(msg: Exclude<ClientMessage, { type: "hello" }>): boolean;
}

export type ControllerDeps = {
  adapter: PlatformAdapter;
  clientVersion: string;
  /** T88.2: why the shell loaded this page, sent with the page's first `hello`. */
  pageStart?: PageStart;
  createClient?: (opts: CoreClientOptions) => CoreClientLike;
  newId?: () => string;
};

const DEVICE_SPEECH_NOTICES: ReadonlySet<PlatformErrorCode> = new Set<PlatformErrorCode>([
  "permission_denied",
  "not_supported",
  "language_unavailable",
  "busy",
  "no_speech",
  "capture_aborted",
]);

/** T97.1: the notice for a failed on-device recognition; everything without its own text is "did not answer". */
const deviceSpeechNotice = (code: PlatformErrorCode): string => `speech_${DEVICE_SPEECH_NOTICES.has(code) ? code : "failed"}`;

/** T97.1: this long after the recognizer ended and sent an utterance itself, a tap still means "I have finished". */
const LATE_TAP_MS = 1500;

let idSeq = 0;
const defaultNewId = () => `t${Date.now().toString(36)}${(++idSeq).toString(36)}`;

/** Cuts long replies for TTS at a sentence/word boundary when possible. */
export function clipForSpeech(text: string, max = MAX_SPEAK_CHARS): string {
  const t = text.trim();
  if (t.length <= max) return t;
  const head = t.slice(0, max);
  const cut = Math.max(head.lastIndexOf(". "), head.lastIndexOf("! "), head.lastIndexOf("? "));
  if (cut > max * 0.5) return head.slice(0, cut + 1);
  const space = head.lastIndexOf(" ");
  return space > 0 ? head.slice(0, space) : head;
}

/**
 * T97.1: the talk button uses the phone's own on-device recognizer: only while the Core's speech to text is not
 * available. With it, or on a host without one, nothing changes.
 */
export function talksOnDevice(s: AssistantState, adapter: Pick<PlatformAdapter, "deviceSpeech">): boolean {
  return adapter.deviceSpeech !== undefined && sttBlocked(sttStatus(s.services));
}

export class AssistantController {
  private state: AssistantState = initialState;
  private readonly listeners = new Set<() => void>();
  private readonly adapter: PlatformAdapter;
  private readonly deps: ControllerDeps;
  private readonly newId: () => string;
  private client: CoreClientLike | null = null;
  private releaseRequested = false;
  /**
   * Bumped by every start/cancel of a recording. An async mic step whose
   * generation is no longer current was cancelled meanwhile and must not
   * change state or send anything.
   */
  private captureGen = 0;
  /**
   * A `mic.start()` call has not settled yet (even if its recording was
   * cancelled meanwhile). No new recording may start until it does: the stale
   * start, once it settles, releases the mic with `mic.cancel()`, which on the
   * host is not tied to a request and would kill a newer recording.
   */
  private micStartInFlight = false;
  private maxTimer: ReturnType<typeof setTimeout> | null = null;
  /** T42: the running recording is this listener's. */
  private wake: WakeSource | null = null;
  /**
   * T97.1: the running capture is the on-device recognizer's; `off` ends the subscription to its own end.
   * `cardSeen`: a card was open at some moment of it (set in `dispatch`), also if it is gone again.
   * `selfEnded`: the recognizer ended it, not the user.
   */
  private deviceTalk: { speech: DeviceSpeechCapability; off: () => void; cardSeen: boolean; selfEnded: boolean } | null = null;
  /** T97.1: when an utterance that the recognizer ended was sent. */
  private selfSentAt = Number.NEGATIVE_INFINITY;
  private wakeAnswerTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly wakewordRequests = new Map<string, { resolve(m: WakewordAnswer): void; reject(e: WakewordRequestError): void; timer: ReturnType<typeof setTimeout> }>();
  /** Speak assistant replies aloud (user setting). */
  private voiceReplies = true;
  /** T105: see `setQuiet`. */
  private quiet = false;
  /** A server turn was cancelled and its `state: idle` has not arrived yet. */
  private cancelling = false;
  private queuedTurn: TurnFrame | null = null;
  private settleTimer: ReturnType<typeof setTimeout> | null = null;
  /** tts-svc voice for `speak` (user setting); null = the Core's default. */
  private voice: string | null = null;
  /** Speed and quality of that voice (user settings); absent fields = the default. */
  private tuning: SpeechTuning = {};
  private voicesTimer: ReturnType<typeof setTimeout> | null = null;
  private memoryTimer: ReturnType<typeof setTimeout> | null = null;
  private devTimer: ReturnType<typeof setTimeout> | null = null;
  private pcPermissionsTimer: ReturnType<typeof setTimeout> | null = null;
  private namesTimer: ReturnType<typeof setTimeout> | null = null;
  private jobsTimer: ReturnType<typeof setTimeout> | null = null;
  private healthTimer: ReturnType<typeof setTimeout> | null = null;
  private pcWakeTimer: ReturnType<typeof setTimeout> | null = null;
  private gameModeTimer: ReturnType<typeof setTimeout> | null = null;
  /** Open `turn_request`s by request id (T88). */
  private readonly turnTimers = new Map<string, { turnId: string; timer: ReturnType<typeof setTimeout> }>();
  private pageStart: PageStart | undefined;
  /** This page has its conversation back, or the user started a new one: never asked for again (T88.1). */
  private restored = false;
  /** The `conversation_new` the Core has not answered yet: sent again after a reconnect (T88.6). */
  private newConversationId: string | null = null;
  /** The İzinler page is open: a list that arrives with new rows is answered with `pc_permissions_seen`. */
  private pcPermissionsOpen = false;
  private notificationsTimer: ReturnType<typeof setTimeout> | null = null;
  /** Next inbox request while the inbox is unavailable (NOTIFICATIONS_RETRY_MS). */
  private notificationsRetryTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * Set by `welcome`: the next inbox list is the catch-up of this connection
   * (unread items not yet shown on this device go to the system once).
   */
  private catchUpPending = false;
  /** T97.2: the items with a system notification when that list was asked for. */
  private notifiedBefore: string[] = [];
  /** T98.3: the items the summary notification on this device stands for; null = none there, or not known yet. */
  private summarized: Set<string> | null = null;
  /**
   * Texts of urgent items the Core asked this device to speak
   * (`notification.speak`), waiting until no turn, recording, confirm or
   * reply speech is in the way. Dropped with the connection.
   */
  private readonly announcements: string[] = [];
  /**
   * Urgent items not queued because `announcements` was full; spoken as one
   * summary ("N acil uyarı daha var") once the queue is empty, then reset.
   * Cleared together with `announcements`.
   */
  private announcementsOverflow = 0;
  /** A flushAnnouncement() microtask is queued. */
  private flushScheduled = false;
  /**
   * The last `speech_prefs` this connection sent, null before the first one
   * (or when the Core lacks `speech_stream`). Its `enabled` decides whether
   * replies are spoken from chunks or with `speak` after `assistant_done`.
   */
  private sentPrefs: SpeechPrefsMessage | null = null;
  /** T60: the last `visibility` this connection sent, null before the first one. */
  private sentVisible: boolean | null = null;
  private offVisibility: (() => void) | null = null;
  private speech: SpeechQueue | null = null;
  /** Last turn with `assistant_done`, for a queue whose first chunk comes later. */
  private lastDoneTurn: string | null = null;
  /** T60: the last answer the page got, until it was in front with it (`claimAnswer`). */
  private unseenAnswer: string | null = null;
  /** Its answer text (for the native fallback when synthesis fails after `assistant_done`). */
  private lastDoneText = "";
  /** The reply text of the last `speak` sent after `assistant_done` (native fallback when it fails). */
  private speakRequest: { id: string; text: string } | null = null;
  /**
   * Turns whose text ended (`assistant_done` or a turn error) before their
   * first `speech_chunk`: there is no queue for them yet, so `bargeInTarget`
   * cannot see them. Invalidated (moved to `droppedSpeech`) by a stop,
   * barge-in, new turn or connection change.
   */
  private readonly pendingSpeech = new Set<string>();
  /** Turns whose late chunks must stay silent (see `pendingSpeech`). */
  private readonly droppedSpeech = new Set<string>();
  private speechFinalTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(deps: ControllerDeps) {
    this.deps = deps;
    this.adapter = deps.adapter;
    this.newId = deps.newId ?? defaultNewId;
    this.pageStart = deps.pageStart;
  }

  // --- store interface (useSyncExternalStore) ------------------------------

  getState = (): AssistantState => this.state;

  /** The `hello.clientVersion` this controller sends (T12.3: shown in the version band). */
  get clientVersion(): string {
    return this.deps.clientVersion;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private dispatch(action: Action): void {
    const next = reducer(this.state, action);
    if (next === this.state) return;
    const held = this.state.wakeTurn !== null;
    this.state = next;
    if (this.deviceTalk && confirmPending(next)) this.deviceTalk.cardSeen = true;
    for (const l of this.listeners) l();
    // T42: it was not meant for Shadow (or the connection is gone): what was held back is spoken now. Later, so a
    // turn that is being replaced is closed first.
    if (held && next.wakeTurn === null) {
      clearTimeout(this.wakeAnswerTimer);
      queueMicrotask(() => this.pumpSpeech());
    }
    if (this.hasAnnouncements()) this.scheduleAnnouncement();
    this.syncNotificationsRetry();
  }

  /**
   * Keeps one retry of the inbox request scheduled while connected and the
   * inbox is unavailable; cancels it otherwise (a list that answered, a
   * dropped socket). A request still in flight when it fires answers for
   * itself (`requestNotifications` sends nothing then).
   */
  private syncNotificationsRetry(): void {
    if (!this.connected || !notificationsUnavailable(this.state)) {
      this.clearNotificationsRetryTimer();
      return;
    }
    if (this.notificationsRetryTimer !== null) return;
    this.notificationsRetryTimer = setTimeout(() => {
      this.notificationsRetryTimer = null;
      this.requestNotifications();
      this.syncNotificationsRetry();
    }, NOTIFICATIONS_RETRY_MS);
  }

  private get connected(): boolean {
    return this.state.connection.status === "connected";
  }

  // --- connection ------------------------------------------------------------

  connect(url: string, token: string): void {
    this.client?.stop();
    this.resetCancelling();
    const create = this.deps.createClient ?? ((o: CoreClientOptions) => new CoreClient(o));
    const client = create({
      url,
      token,
      client: this.adapter.clientKind,
      clientVersion: this.deps.clientVersion,
      ...(this.pageStart ? { pageStart: this.pageStart } : {}),
      ...(this.adapter.proveCore ? { prove: this.adapter.proveCore } : {}),
      onMessage: (msg) => {
        if (this.client === client) this.handleServer(msg);
      },
      onStatus: (ev: StatusEvent) => {
        if (this.client !== client) return;
        if (ev.status !== "connected") this.connectionLost();
        this.dispatch({ type: "status", ev });
      },
    });
    this.client = client;
    this.offVisibility ??= this.adapter.onVisibilityChange(() => {
      this.syncVisibility();
      this.claimAnswer();
    });
    client.start();
  }

  disconnect(): void {
    const c = this.client;
    this.client = null;
    c?.stop();
    // `c.stop()` reports through onStatus, which ignores the old client now
    // (`this.client` is already null): do its cleanup here.
    this.connectionLost();
    this.dispatch({ type: "status", ev: { status: "closed", attempt: 0 } });
  }

  /** The socket is gone (dropped or closed by `disconnect`). */
  private connectionLost(): void {
    for (const id of [...this.wakewordRequests.keys()]) this.settleWakeword(id)?.reject(new WakewordRequestError("not_connected"));
    // A queued turn cannot survive a dropped socket; the reducer marks it failed.
    this.resetCancelling();
    // A memory or Development request in flight is failed by the reducer ("connection").
    this.clearMemoryTimer();
    this.clearDevTimer();
    this.clearPcPermissionsTimer();
    this.clearHealthTimer();
    this.clearNamesTimer();
    this.clearPcWakeTimer();
    this.clearGameModeTimer();
    this.clearNotificationsTimer();
    this.clearTurnTimers();
    // The Core picked this socket to speak them; a new connection never speaks them again.
    this.clearAnnouncements();
    // No more chunks can come: play what arrived, then end. The next Core
    // session needs its own speech_prefs; old turn ids are meaningless there.
    this.sentPrefs = null;
    this.sentVisible = null;
    this.endSpeechStream();
    this.pendingSpeech.clear();
    this.droppedSpeech.clear();
  }

  /** Called when the app returns to the foreground. */
  resume(): void {
    this.client?.reconnectNow();
  }

  /** "Tekrar dene" reached the Core (the shell's check): connect now, not when the backoff ends. */
  coreReached(): void {
    this.client?.reconnectNow(true);
  }

  dispose(): void {
    this.disconnect();
    this.offVisibility?.();
    this.offVisibility = null;
    this.cancelTalk();
    this.resetCancelling();
    this.clearVoicesTimer();
    this.clearMemoryTimer();
    this.clearDevTimer();
    this.clearPcPermissionsTimer();
    this.clearHealthTimer();
    this.clearNamesTimer();
    this.clearPcWakeTimer();
    this.clearGameModeTimer();
    this.clearNotificationsTimer();
    this.clearNotificationsRetryTimer();
    this.stopLocalAudio();
  }

  private send(msg: Exclude<ClientMessage, { type: "hello" }>): boolean {
    if (this.client?.send(msg)) return true;
    this.dispatch({ type: "notice", notice: { code: "not_connected" } });
    return false;
  }

  // --- user actions ------------------------------------------------------------

  sendText(text: string): boolean {
    const t = text.trim();
    if (!t) return false;
    if (!this.connected) {
      this.dispatch({ type: "notice", notice: { code: "not_connected" } });
      return false;
    }
    // The Core only checks spoken answers against a pending confirm; typed text
    // would just be refused as `busy`.
    if (confirmPending(this.state)) {
      this.dispatch({ type: "notice", notice: { code: "confirm_pending" } });
      return false;
    }
    // Typing wins over a recording in progress: it would otherwise be sent as
    // a second turn without a barge-in.
    this.cancelTalk(false);
    this.adapter.playback.unlock();
    this.bargeIn();
    const id = this.newId();
    const sent = this.sendTurn({ type: "user_text", id, text: t });
    if (!sent) return false;
    this.dispatch({ type: "user_text_sent", id, text: t, queued: sent === "queued" });
    return true;
  }

  /**
   * "Bir kez izin ver" / "Her zaman izin ver" on a refused PC command (T93). Only the buttons call this: no word,
   * typed or spoken, does. Sends the Core's own offer id; never while a turn runs (`canGrantPermission`).
   * The Core answers with a turn of its own. False: nothing was sent.
   */
  grantPermission(offerId: string, scope: PcGrantScope): boolean {
    const open = this.state.messages.some((m) => m.permission?.offerId === offerId && m.permission.state === "open");
    if (!open || !canGrantPermission(this.state) || this.cancelling) return false;
    this.adapter.playback.unlock();
    this.bargeIn(); // the refusal may still be spoken
    const id = this.newId();
    if (!this.send({ type: "pc_permission_grant", id, offerId, scope })) return false;
    this.dispatch({ type: "pc_grant_sent", id, offerId });
    this.adapter.vibrate([10]);
    return true;
  }

  /** Push-to-talk pressed. Barges in on anything in flight first. */
  async startTalk(): Promise<void> {
    if (this.state.capture !== "off" || this.micStartInFlight) return;
    const speech = talksOnDevice(this.state, this.adapter) ? this.adapter.deviceSpeech : undefined;
    // T97.1: the Core takes a spoken answer to a card only as `audio`; this path has text, which never answers one.
    if (speech && confirmPending(this.state)) {
      this.noticeCardButtons();
      return;
    }
    this.adapter.playback.unlock();
    this.bargeIn();
    this.releaseRequested = false;
    this.selfSentAt = Number.NEGATIVE_INFINITY;
    const gen = ++this.captureGen;
    this.dispatch({ type: "capture", state: "starting" });
    this.micStartInFlight = true;
    const source = speech ?? this.adapter.mic;
    // For the whole capture, also if the PC comes back meanwhile.
    if (speech) this.deviceTalk = { speech, off: speech.onEnded(() => this.deviceTalkEnded()), cardSeen: false, selfEnded: false };
    try {
      await source.start();
    } catch (err) {
      if (gen !== this.captureGen) return;
      this.micFailed(err);
      return;
    } finally {
      this.micStartInFlight = false;
    }
    if (gen !== this.captureGen) {
      // Cancelled while the mic was starting.
      source.cancel();
      return;
    }
    this.dispatch({ type: "capture", state: "recording" });
    this.adapter.vibrate([12]);
    this.maxTimer = setTimeout(() => void this.stopTalk(), MAX_UTTERANCE_MS);
    if (this.releaseRequested) await this.stopTalk();
  }

  /** Push-to-talk released: encode and send the utterance. */
  async stopTalk(): Promise<void> {
    // T97.1: a card was open meanwhile, so the words are not sent (`sendDeviceTalk`): no need to wait for them.
    if (this.deviceTalk?.cardSeen) {
      this.cancelTalk();
      this.noticeCardButtons();
      return;
    }
    if (this.state.capture === "starting") {
      this.releaseRequested = true;
      return;
    }
    if (this.state.capture !== "recording") return;
    if (this.wake) {
      this.wake.finish(); // ends in sendWake
      return;
    }
    this.clearMaxTimer();
    if (this.deviceTalk) {
      await this.sendDeviceTalk(this.deviceTalk.speech);
      return;
    }
    const gen = this.captureGen;
    this.dispatch({ type: "capture", state: "sending" });
    let utterance;
    try {
      utterance = await this.adapter.mic.stop();
    } catch (err) {
      if (gen !== this.captureGen) return;
      this.micFailed(err);
      return;
    }
    if (gen !== this.captureGen) return; // cancelled while encoding: do not send
    // durationMs 0 means "unknown" (a host that does not measure it).
    if (!utterance.data || (utterance.durationMs > 0 && utterance.durationMs < MIN_UTTERANCE_MS)) {
      this.dispatch({ type: "capture", state: "off" });
      this.dispatch({ type: "notice", notice: { code: "too_short" } });
      return;
    }
    const id = this.newId();
    const sent = this.sendTurn({ type: "audio", id, mime: utterance.mime, data: utterance.data });
    if (!sent) {
      this.dispatch({ type: "capture", state: "off" });
      return;
    }
    this.dispatch({ type: "audio_sent", id, queued: sent === "queued" });
  }

  /**
   * T97.1: the recognized text is a turn like a typed one. If a card was open at any moment from the press to the
   * result, the words are dropped, also when it is gone again: they may be its answer, which the Core does not take as
   * text, and after the card they would be a turn of their own.
   */
  private async sendDeviceTalk(speech: DeviceSpeechCapability): Promise<void> {
    const gen = this.captureGen;
    this.dispatch({ type: "capture", state: "sending" });
    let text;
    try {
      text = await speech.stop();
    } catch (err) {
      if (gen === this.captureGen) this.micFailed(err);
      return;
    }
    if (gen !== this.captureGen) return;
    const cardSeen = this.deviceTalk?.cardSeen;
    const selfEnded = this.deviceTalk?.selfEnded;
    this.endDeviceTalk();
    this.dispatch({ type: "capture", state: "off" });
    if (cardSeen) {
      this.noticeCardButtons();
      return;
    }
    const id = this.newId();
    // `onDevice` only names the turn as spoken in a "yanlış anladın" note (T98.1); it gives the text no right.
    const sent = this.sendTurn({ type: "user_text", id, text, onDevice: true });
    if (!sent) return;
    if (selfEnded) this.selfSentAt = Date.now();
    this.dispatch({ type: "user_text_sent", id, text, queued: sent === "queued" });
  }

  private deviceTalkEnded(): void {
    if (this.deviceTalk) this.deviceTalk.selfEnded = true;
    void this.stopTalk();
  }

  /**
   * T97.1: the recognizer has just ended and sent an utterance itself. In tap-to-talk the user's own "send" tap may
   * come right after that; taken as a new start it would interrupt the turn it was meant to send.
   */
  justSentItself(): boolean {
    return Date.now() - this.selfSentAt < LATE_TAP_MS;
  }

  /** Says that only its buttons answer a card now. */
  private noticeCardButtons(): void {
    this.dispatch({ type: "notice", notice: { code: "confirm_buttons" } });
  }

  private endDeviceTalk(): void {
    this.deviceTalk?.off();
    this.deviceTalk = null;
  }

  /**
   * Abandons the current recording without sending it. An answer cut off by "Hey Shadow" goes on; not with
   * `speakOn: false`, for a caller that ends the speech itself right after this (else a bit of it would be heard).
   */
  cancelTalk(speakOn = true): void {
    this.clearMaxTimer();
    this.releaseRequested = false;
    this.captureGen++;
    if (this.state.capture === "off") return;
    const wake = this.wake;
    this.wake = null;
    if (wake) wake.cancel();
    else (this.deviceTalk?.speech ?? this.adapter.mic).cancel();
    this.endDeviceTalk();
    this.dispatch({ type: "capture", state: "off" });
    if (wake && speakOn) this.pumpSpeech();
  }

  /**
   * "Hey Shadow" was heard (T42, docs/20): the listener records. It may be a false alarm, so a running turn goes on
   * and only its speech waits (`speechHeld`): it stops at once, and unless a command comes it goes on with the clip
   * that was cut (one sentence or a few), from its beginning, not listened over this time (`clipAgain`). A single whole
   * clip (`play`) ends; its text stays. False: something else has the microphone, the Core still works on the recording
   * before (its command could stop this one), or a card is open, which a false alarm must not answer; the listener
   * drops it.
   */
  beginWake(source: WakeSource): boolean {
    if (this.state.capture !== "off" || this.micStartInFlight || this.state.wakeTurn !== null || confirmPending(this.state)) return false;
    this.adapter.playback.unlock();
    this.captureGen++;
    this.wake = source;
    const q = this.speech;
    if (q && !q.closed && q.busy && q.current && q.items[0] !== q.current) {
      q.items.unshift(q.current);
      this.dispatch({ type: "clip_again", id: q.turnId });
    }
    this.adapter.playback.stop();
    this.adapter.tts.fallback?.stop();
    this.dispatch({ type: "capture", state: "recording" });
    this.adapter.vibrate([12]);
    // The listener ends it much earlier.
    this.maxTimer = setTimeout(() => this.cancelTalk(), MAX_UTTERANCE_MS);
    return true;
  }

  /**
   * The command of `source` (base64 WAV), or null: nothing was said. A cancelled one is not sent. Returns the id of its
   * turn; null: not sent.
   */
  sendWake(source: WakeSource, data: string | null): string | null {
    if (this.wake !== source) return null;
    this.wake = null;
    this.clearMaxTimer();
    // A card opened meanwhile is not answered by it.
    if (data !== null && !confirmPending(this.state)) {
      const id = this.newId();
      const audio = { type: "audio", id, mime: "audio/wav", data } as const;
      if (hasFeature(this.state, "wakeword")) {
        // At once, also next to a running turn: the Core ends that one only if this is meant for Shadow.
        if (this.send({ ...audio, wake: true })) {
          this.dispatch({ type: "audio_sent", id, over: bargeInTarget(this.state) });
          this.wakeAnswerTimer = setTimeout(() => this.giveUpWake(id), WAKE_ANSWER_MS);
          return id;
        }
      } else {
        // An older Core takes it as an ordinary recording.
        this.bargeIn();
        const sent = this.sendTurn(audio);
        if (sent) {
          this.dispatch({ type: "audio_sent", id, queued: sent === "queued" });
          return id;
        }
      }
    }
    this.dispatch({ type: "capture", state: "off" });
    this.pumpSpeech();
    return null;
  }

  /**
   * The user says that the wake behind the turn `id` was a false alarm. While the Core still works on the recording, what
   * it interrupted goes on; later the turn and its speech stop as with "Durdur". Urgent items that wait to be spoken are
   * not part of it and stay. A turn that waits for a card is left alone.
   */
  dropWakeTurn(id: string): void {
    if (this.state.wakeTurn?.id === id) {
      this.giveUpWake(id);
      return;
    }
    if (confirmPending(this.state)) return;
    const target = bargeInTarget(this.state);
    // Without a target its speech may still be on the way.
    if (target === id || target === null) this.bargeIn(true);
  }

  /** T42: nothing is spoken while a listener records, nor until the Core has said whether that was for Shadow. */
  private speechHeld(): boolean {
    return this.wake !== null || this.state.wakeTurn !== null;
  }

  /** The Core took the recording of "Hey Shadow" as a new turn and ended the one that ran: the same here. */
  private wakeAccepted(over: string | null): void {
    // An answer that was complete but still held back is no barge-in target.
    const held = this.speech && !this.speech.closed ? this.speech.turnId : null;
    const target = bargeInTarget(this.state);
    if (target && this.queuedTurn?.id === target) this.queuedTurn = null;
    else if (target) this.sendCancel(target); // what is still being spoken
    this.dropPendingSpeech();
    this.stopLocalAudio();
    for (const turnId of new Set([over, target, held])) if (turnId !== null) this.dispatch({ type: "barge_in", turnId });
  }

  /** The recording `id` was a false alarm, or the Core never said what was in it. */
  private giveUpWake(id: string): void {
    if (this.state.wakeTurn?.id !== id) return;
    this.sendCancel(id);
    this.dispatch({ type: "barge_in", turnId: id }); // a late answer is ignored
    this.dispatch({ type: "server", msg: { type: "wake_empty", id } });
  }

  /** The stored "Hey Shadow" recordings, the personal head and the installed model (T42, docs/20). These reject with WakewordRequestError. */
  readonly wakeword = {
    list: () => this.askWakeword<WakewordMessage>({ type: "wakeword_list" }),
    add: (kind: WakewordKind, data: string) => this.askWakeword<WakewordMessage>({ type: "wakeword_add", kind, data }),
    get: (recordingId: string) => this.askWakeword<WakewordRecordingMessage>({ type: "wakeword_get", recordingId }),
    remove: (recordingId: string) => this.askWakeword<WakewordMessage>({ type: "wakeword_delete", recordingId }),
    clear: () => this.askWakeword<WakewordMessage>({ type: "wakeword_clear" }),
    setWhileSpeaking: (on: boolean) => this.askWakeword<WakewordMessage>({ type: "wakeword_set_while_speaking", on }),
    setHead: (head: WakewordHead | null) => this.askWakeword<WakewordMessage>({ type: "wakeword_set_head", head }),
    model: () => this.askWakeword<WakewordModelMessage>({ type: "wakeword_model_get" }),
  };

  private askWakeword<T extends WakewordAnswer>(frame: WakewordRequest extends infer R ? (R extends WakewordRequest ? Omit<R, "id"> : never) : never): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const id = WAKEWORD_ID + this.newId();
      if (!hasFeature(this.state, "wakeword") || !this.client?.send({ ...frame, id } as WakewordRequest)) {
        reject(new WakewordRequestError("not_connected"));
        return;
      }
      const timer = setTimeout(() => this.settleWakeword(id)?.reject(new WakewordRequestError("timeout")), WAKEWORD_TIMEOUT_MS);
      this.wakewordRequests.set(id, { resolve: (m) => resolve(m as T), reject, timer });
    });
  }

  private settleWakeword(id: string) {
    const request = this.wakewordRequests.get(id);
    clearTimeout(request?.timer);
    this.wakewordRequests.delete(id);
    return request;
  }

  /** Stops speaking / the turn in flight without starting to listen. */
  stop(): void {
    // "Durdur" also silences urgent items still waiting to be spoken (they stay in the inbox).
    this.clearAnnouncements();
    this.bargeIn(true);
  }

  /**
   * Stops only the spoken reply (local audio and a pending `speech` clip);
   * the model turn keeps running. Used when voice replies are switched off.
   */
  stopSpeaking(): void {
    this.clearAnnouncements();
    this.dropPendingSpeech();
    this.stopLocalAudio();
    this.dispatch({ type: "speech_stopped" });
  }

  /**
   * The user hands over to another app (the Gemini button, T15): nothing keeps
   * listening or speaking, also later in the turn in flight (a first
   * `speech_chunk` or the after-answer `speak` still to come). Its text still arrives.
   */
  leaveForOtherApp(): void {
    this.cancelTalk(false);
    for (const turn of [this.state.activeTurn?.id, this.state.queuedTurn]) if (turn) this.droppedSpeech.add(turn);
    this.stopSpeaking(); // also trims droppedSpeech
  }

  /** The host could not open Gemini (T16.3): a short hint in the notice card. */
  geminiFailed(): void {
    this.dispatch({ type: "notice", notice: { code: "gemini_failed" } });
  }

  /**
   * Answers the shown confirmation. `remember` ("Evet, hep bu") is sent only
   * with `approved` and only when the card offered it; otherwise the answer
   * is a plain yes / no.
   */
  respondConfirm(approved: boolean, remember = false): void {
    const c = currentConfirm(this.state);
    if (!c || c.responding) return;
    const frame: ClientMessage =
      approved && remember && c.remember
        ? { type: "confirm_response", requestId: c.requestId, approved, remember: true }
        : { type: "confirm_response", requestId: c.requestId, approved };
    if (this.send(frame)) {
      this.dispatch({ type: "confirm_sent", requestId: c.requestId });
      this.adapter.vibrate([10]);
    }
  }

  requestHistory(limit = HISTORY_LIMIT): void {
    if (this.connected) this.client?.send({ type: "history_request", limit });
  }

  setVoiceReplies(enabled: boolean): void {
    this.voiceReplies = enabled;
    if (!enabled) this.clearAnnouncements();
    this.syncSpeechPrefs();
  }

  /**
   * T105: answers are shown and not spoken for now (the user is in a call). One that is already being spoken goes on, and
   * urgent items are spoken as always; so this is not `setVoiceReplies(false)`, with which the Core would pick no such item
   * for this device.
   */
  setQuiet(quiet: boolean): void {
    this.quiet = quiet;
    if (quiet && this.speech && !this.speech.started && !this.speech.closed) this.silence(this.speech);
    this.syncSpeechPrefs();
  }

  private silence(q: SpeechQueue): void {
    q.silent = true;
    this.dispatch({ type: "answer_silent", id: q.turnId });
  }

  /** Voice id sent with every `speak` and in `speech_prefs`; null or "" = the Core's default. */
  setVoice(voice: string | null): void {
    this.voice = voice || null;
    this.syncSpeechPrefs();
  }

  /** Speed and quality sent like the voice, only to a Core with `speech_tuning`. */
  setSpeechTuning(tuning: SpeechTuning): void {
    this.tuning = tuning;
    this.syncSpeechPrefs();
  }

  /** The `voice`, `speed` and `steps` fields of a frame: only those that are set. */
  private voiceFields(voice: string | null): { voice?: string } & SpeechTuning {
    const { speed, steps } = hasFeature(this.state, "speech_tuning") ? this.tuning : {};
    return {
      ...(voice ? { voice } : {}),
      ...(speed !== undefined ? { speed } : {}),
      ...(steps !== undefined ? { steps } : {}),
    };
  }

  /**
   * Asks the Core for the tts-svc voice list. Does nothing while not
   * connected or while a request is already in flight.
   */
  requestVoices(): void {
    if (!this.connected) return;
    if (this.state.voices.status === "loading") return;
    const id = this.newId();
    if (!this.client?.send({ type: "voices", id })) return;
    this.dispatch({ type: "voices_requested", id });
    this.clearVoicesTimer();
    this.voicesTimer = setTimeout(() => {
      this.voicesTimer = null;
      this.dispatch({ type: "voices_timeout", id });
    }, VOICES_TIMEOUT_MS);
  }

  /**
   * "Dene": speaks a short sample with `voice` (null = the Core's default)
   * and the current speed and quality,
   * and plays it like a reply. Only while no turn is in flight
   * (canPreviewVoice); a reply being spoken is stopped first.
   */
  previewVoice(voice: string | null): boolean {
    if (!canPreviewVoice(this.state)) return false;
    this.adapter.playback.unlock();
    this.stopSpeaking();
    const id = this.newId();
    if (!this.send({ type: "speak", id, text: VOICE_SAMPLE_TEXT, ...this.voiceFields(voice) })) return false;
    this.dispatch({ type: "voice_preview_requested", id });
    return true;
  }

  /**
   * Asks the Core for the memory contents (`memory_list`). Only with the
   * `memory` feature, while connected and no memory request is in flight.
   */
  requestMemory(): boolean {
    return this.sendMemory((id) => ({ type: "memory_list", id }));
  }

  /** Deletes one memory entry; the Core answers with the fresh contents. Same guards as requestMemory. */
  deleteMemoryEntry(entryId: string): boolean {
    if (!entryId) return false;
    return this.sendMemory((id) => ({ type: "memory_delete", id, entryId }), entryId);
  }

  /**
   * The memory panel was closed (close button, Escape, backdrop): the
   * request in flight is abandoned, so its late answer or error is ignored
   * and no timeout fires for it. A delete already sent stays done on the
   * Core; the next open lists the contents anew.
   */
  closeMemory(): void {
    this.clearMemoryTimer();
    this.dispatch({ type: "memory_closed" });
  }

  private sendMemory(frame: (id: string) => Extract<ClientMessage, { type: "memory_list" | "memory_delete" }>, entryId?: string): boolean {
    if (!memoryAvailable(this.state) || this.state.memory.status === "loading") return false;
    const id = this.newId();
    if (!this.client?.send(frame(id))) return false;
    this.dispatch(entryId === undefined ? { type: "memory_requested", id } : { type: "memory_requested", id, entryId });
    this.clearMemoryTimer();
    this.memoryTimer = setTimeout(() => {
      this.memoryTimer = null;
      this.dispatch({ type: "memory_timeout", id });
    }, MEMORY_TIMEOUT_MS);
    return true;
  }

  /**
   * Asks the Core for the Development items (`dev_list`). Only with the `dev`
   * feature, while connected and no Development request is in flight. Also
   * sent after `welcome`, for the badge count.
   */
  requestDev(): boolean {
    return this.sendDev((id) => ({ type: "dev_list", id }));
  }

  /**
   * One action on one listed item; the Core answers with the fresh list. Only
   * actions `devItemActions` offers for the item as last listed are sent (so
   * `add_rule` / `remove_rule` need `canManage`); the Core checks again and may still answer
   * `not_allowed` / `unknown_item`. "Kuralı ekle", "Yeniden aç" and "Kaldır" are confirmed in the panel
   * before this is called.
   */
  devAction(itemId: string, action: DevAction): boolean {
    const item = this.state.dev.items?.find((i) => i.itemId === itemId);
    if (!item || !devItemActions(item, this.state.dev.canManage, devMisunderstoodAvailable(this.state)).includes(action)) return false;
    return this.sendDev((id) => ({ type: "dev_action", id, itemId, action }), { itemId, action });
  }

  private sendDev(
    frame: (id: string) => Extract<ClientMessage, { type: "dev_list" | "dev_action" }>,
    acting?: { itemId: string; action: DevAction },
  ): boolean {
    if (!devAvailable(this.state) || this.state.dev.status === "loading") return false;
    const id = this.newId();
    if (!this.client?.send(frame(id))) return false;
    this.dispatch(acting ? { type: "dev_requested", id, acting } : { type: "dev_requested", id });
    this.clearDevTimer();
    this.devTimer = setTimeout(() => {
      this.devTimer = null;
      this.dispatch({ type: "dev_timeout", id });
    }, DEV_TIMEOUT_MS);
    return true;
  }

  /**
   * Asks the Core for the PC permission list (`pc_permissions_list`). Only with
   * the `pc_permissions` feature, while connected and no request of the page is
   * in flight. Also sent after `welcome`, for the İzinler count.
   */
  requestPcPermissions(): boolean {
    return this.sendPcPermissions((id) => ({ type: "pc_permissions_list", id }));
  }

  /**
   * The İzinler page opened: lists the rows; once a list arrives with rows not
   * yet seen, `pc_permissions_seen` follows (the count goes to 0). No sound,
   * vibration or notification, ever (docs/11 D3 UI).
   */
  openPcPermissions(): void {
    this.pcPermissionsOpen = true;
    this.requestPcPermissions();
  }

  /** The İzinler page closed: later lists no longer mark anything seen. */
  closePcPermissions(): void {
    this.pcPermissionsOpen = false;
  }

  /**
   * One switch, tapped on the page: sets the row to `enabled` (an explicit
   * value). Only sent for a listed row whose value differs, while the list is
   * available and this device may switch (`canManage`); the Core checks the
   * device again and may still answer `not_allowed`. Never called for a turn.
   */
  setPcPermission(rowId: string, enabled: boolean): boolean {
    const p = this.state.pcPermissions;
    const row = p.rows?.find((r) => r.rowId === rowId);
    if (!row || row.enabled === enabled || !p.canManage || p.available !== true) return false;
    return this.sendPcPermissions((id) => ({ type: "pc_permission_set", id, rowId, enabled }), { rowId, enabled });
  }

  /**
   * "Kaldır" on the page, after its confirmation (T39): deletes one row. Only
   * with the Core feature `pc_permissions_delete`, for a listed row, while the
   * list is available and this device may change it (`canManage`); the Core
   * checks the device again. Never called for a turn.
   */
  deletePcPermission(rowId: string): boolean {
    const p = this.state.pcPermissions;
    if (!pcPermissionsDeleteAvailable(this.state)) return false;
    if (!p.rows?.some((r) => r.rowId === rowId) || !p.canManage || p.available !== true) return false;
    return this.sendPcPermissions((id) => ({ type: "pc_permission_delete", id, rowId }), { rowId, remove: true });
  }

  private sendPcPermissions(
    frame: (id: string) => Extract<ClientMessage, { type: "pc_permissions_list" | "pc_permission_set" | "pc_permission_delete" | "pc_permissions_seen" }>,
    acting?: PcPermissionActing,
  ): boolean {
    if (!pcPermissionsAvailable(this.state) || this.state.pcPermissions.status === "loading") return false;
    const id = this.newId();
    if (!this.client?.send(frame(id))) return false;
    this.dispatch(acting ? { type: "pc_permissions_requested", id, acting } : { type: "pc_permissions_requested", id });
    this.clearPcPermissionsTimer();
    this.pcPermissionsTimer = setTimeout(() => {
      this.pcPermissionsTimer = null;
      this.dispatch({ type: "pc_permissions_timeout", id });
    }, PC_PERMISSIONS_TIMEOUT_MS);
    return true;
  }

  /** Asks the Core for the scheduled jobs (`jobs_list`). Only with the `jobs` feature, while connected and no such request is in flight. */
  requestJobs(): boolean {
    return this.sendJobs((id) => ({ type: "jobs_list", id }));
  }

  /**
   * One job's switch and time, set in the settings (`job_set`, both explicit). Only for a listed
   * job, a change, and a device that may (`canManage`); the Core checks the device again.
   * `office` is sent only when it changed: absent, the Core keeps its own (also one just set on another device).
   */
  setJob(jobId: string, enabled: boolean, time: string, office?: JobOfficeDays): boolean {
    const j = this.state.jobs;
    const job = j.items?.find((i) => i.jobId === jobId);
    if (!job || !j.canManage) return false;
    const newOffice = office && job.office && !sameOfficeDays(office, job.office) ? office : undefined;
    if (job.enabled === enabled && job.time === time && !newOffice) return false;
    return this.sendJobs((id) => ({ type: "job_set", id, jobId, enabled, time, ...(newOffice ? { office: newOffice } : {}) }), { jobId, enabled });
  }

  /** The settings were closed: as closeNames, the request in flight is abandoned. */
  closeJobs(): void {
    this.clearJobsTimer();
    this.dispatch({ type: "jobs_closed" });
  }

  private sendJobs(frame: (id: string) => Extract<ClientMessage, { type: "jobs_list" | "job_set" }>, acting?: { jobId: string; enabled: boolean }): boolean {
    if (!jobsAvailable(this.state) || this.state.jobs.status === "loading") return false;
    const id = this.newId();
    if (!this.client?.send(frame(id))) return false;
    this.dispatch({ type: "jobs_requested", id, ...(acting ? { acting } : {}) });
    this.clearJobsTimer();
    this.jobsTimer = setTimeout(() => {
      this.jobsTimer = null;
      this.dispatch({ type: "jobs_timeout", id });
    }, JOBS_TIMEOUT_MS);
    return true;
  }

  /** Asks the Core for the health data types (`health_list`). Only with the `health` feature, while connected and no such request is in flight. */
  requestHealth(): boolean {
    return this.sendHealth((id) => ({ type: "health_list", id }));
  }

  /** Whether later data of a listed type is stored (`health_set`); only a change, by a device that may (`canManage`). */
  setHealth(typeId: string, enabled: boolean): boolean {
    const h = this.state.health;
    if (!h.canManage || h.items?.find((i) => i.typeId === typeId)?.enabled !== !enabled) return false;
    return this.sendHealth((id) => ({ type: "health_set", id, typeId, enabled }), { typeId, to: enabled ? "on" : "off" });
  }

  /** Deletes everything stored of a listed type (`health_delete`). Only for a press on "Sil" in the row's question, never for speech. */
  deleteHealth(typeId: string): boolean {
    const h = this.state.health;
    if (!h.canManage || !h.items?.some((i) => i.typeId === typeId)) return false;
    return this.sendHealth((id) => ({ type: "health_delete", id, typeId }), { typeId, to: "deleted" });
  }

  /** The settings were closed: as closeJobs. */
  closeHealth(): void {
    this.clearHealthTimer();
    this.dispatch({ type: "health_closed" });
  }

  private sendHealth(frame: (id: string) => Extract<ClientMessage, { type: "health_list" | "health_set" | "health_delete" }>, acting?: HealthChange): boolean {
    if (!healthAvailable(this.state) || this.state.health.status === "loading") return false;
    const id = this.newId();
    if (!this.client?.send(frame(id))) return false;
    this.dispatch({ type: "health_requested", id, ...(acting ? { acting } : {}) });
    this.clearHealthTimer();
    this.healthTimer = setTimeout(() => {
      this.healthTimer = null;
      this.dispatch({ type: "health_timeout", id });
    }, HEALTH_TIMEOUT_MS);
    return true;
  }

  /**
   * Asks the Core for the confirmed device names (`names_list`). Only with the
   * `names` feature, while connected and no request of the panel is in flight.
   */
  requestNames(): boolean {
    return this.sendNames((id) => ({ type: "names_list", id }));
  }

  /**
   * Deletes one listed confirmed name (`names_delete`); the Core answers with
   * the fresh list. Only for an id in the last list ("Silinsin mi?" is asked
   * in the panel first). Same guards as requestNames.
   */
  deleteName(nameId: string): boolean {
    if (!nameId || !this.state.names.items?.some((i) => i.id === nameId)) return false;
    return this.sendNames((id) => ({ type: "names_delete", id, ids: [nameId] }), nameId);
  }

  /** The panel was closed: as closeMemory, its request in flight is abandoned. */
  closeNames(): void {
    this.clearNamesTimer();
    this.dispatch({ type: "names_closed" });
  }

  private sendNames(frame: (id: string) => Extract<ClientMessage, { type: "names_list" | "names_delete" }>, deleting?: string): boolean {
    if (!namesAvailable(this.state) || this.state.names.status === "loading") return false;
    const id = this.newId();
    if (!this.client?.send(frame(id))) return false;
    this.dispatch(deleting === undefined ? { type: "names_requested", id } : { type: "names_requested", id, deleting });
    this.clearNamesTimer();
    this.namesTimer = setTimeout(() => {
      this.namesTimer = null;
      this.dispatch({ type: "names_timeout", id });
    }, NAMES_TIMEOUT_MS);
    return true;
  }

  /**
   * "Bilgisayarı uyandır" (T65.2): asks the Core to wake the PC (`pc_wake`); the answer
   * (`pc_wake_result`) is shown as a message. Only with the Core feature `pc_wake`, one request
   * at a time. Not connected: nothing is sent, the message says why. Only ever sent for a user
   * action. True if the frame went out.
   */
  wakePc(): boolean {
    if (!pcWakeOffered(this.state) || this.state.pcWake.pending) return false;
    if (!this.connected) {
      this.dispatch({ type: "pc_wake_offline" });
      return false;
    }
    const id = this.newId();
    if (!this.client?.send({ type: "pc_wake", id })) {
      this.dispatch({ type: "pc_wake_offline" });
      return false;
    }
    this.dispatch({ type: "pc_wake_requested", id });
    this.clearPcWakeTimer();
    this.pcWakeTimer = setTimeout(() => {
      this.pcWakeTimer = null;
      this.dispatch({ type: "pc_wake_timeout", id });
    }, PC_WAKE_TIMEOUT_MS);
    return true;
  }

  /**
   * "Oyun modunu kapat" (T91, the game mode band): asks the Core to turn it off (`pc_game_mode_off`); the button
   * waits (`gameModeOff.pending`) and the answer is shown as a message. One request at a time. True if it went out.
   */
  gameModeOff(): boolean {
    if (!hasFeature(this.state, "pc_game_mode") || this.state.gameModeOff.pending) return false;
    const id = this.newId();
    if (!this.connected || !this.client?.send({ type: "pc_game_mode_off", id })) {
      this.dispatch({ type: "game_mode_off_offline" });
      return false;
    }
    this.dispatch({ type: "game_mode_off_requested", id });
    this.clearGameModeTimer();
    this.gameModeTimer = setTimeout(() => {
      this.gameModeTimer = null;
      this.dispatch({ type: "game_mode_off_timeout", id });
    }, GAME_MODE_OFF_TIMEOUT_MS);
    return true;
  }

  /** The user closed the game mode message. A request in flight goes on. */
  dismissGameModeOff(): void {
    this.dispatch({ type: "game_mode_off_dismissed" });
  }

  /** The user closed the wake message (its button, a swipe or Back). A request in flight goes on. */
  dismissPcWake(): void {
    this.dispatch({ type: "pc_wake_dismissed" });
  }

  /**
   * Asks the Core for the inbox (`notifications_list`). Only with the
   * `notifications` feature, while connected and no inbox request is in
   * flight. Also sent after `welcome`, for the badge and the catch-up.
   */
  requestNotifications(): boolean {
    // Before the list is made: one that comes as a push meanwhile may be newer than the list.
    const notified = this.catchUpPending ? (this.adapter.shownItems?.() ?? []) : [];
    const sent = this.sendNotifications((id) => ({ type: "notifications_list", id }));
    if (sent) this.notifiedBefore = notified; // else the list on its way is older than these
    return sent;
  }

  /**
   * One action on one listed item; the Core answers with the fresh inbox.
   * `read` only for an unread item, `unread` only for a read one, `delete`
   * ("Gördüm") always, `suppress` ("Tekrar gösterme") only with the Core
   * feature `notifications_suppress` (the panel asks first for both),
   * `urgent_yes` / `urgent_no` ("Bu acildi" / "Acil değildi") only on a Home
   * Assistant item (source `ha`) with the Core feature `ha_urgency_feedback`.
   * Only ever sent for a user action.
   */
  notificationAction(notificationId: string, action: NotificationAction): boolean {
    const item = this.state.notifications.items?.find((i) => i.id === notificationId);
    if (!item) return false;
    const allowed =
      action === "delete" ||
      (action === "suppress" && notificationsSuppressAvailable(this.state)) ||
      ((action === "urgent_yes" || action === "urgent_no") &&
        urgencyFeedbackOffered(item, notificationsUrgencyFeedbackAvailable(this.state))) ||
      action === notificationToggleAction(item);
    if (!allowed) return false;
    return this.sendNotifications((id) => ({ type: "notification_action", id, notificationId, action }), { notificationId, action });
  }

  private sendNotifications(
    frame: (id: string) => Extract<ClientMessage, { type: "notifications_list" | "notification_action" }>,
    acting?: { notificationId: string; action: NotificationAction },
  ): boolean {
    if (!notificationsAvailable(this.state) || this.state.notifications.status === "loading") return false;
    const id = this.newId();
    if (!this.client?.send(frame(id))) return false;
    this.dispatch(acting ? { type: "notifications_requested", id, acting } : { type: "notifications_requested", id });
    this.clearNotificationsTimer();
    this.notificationsTimer = setTimeout(() => {
      this.notificationsTimer = null;
      this.dispatch({ type: "notifications_timeout", id });
    }, NOTIFICATIONS_TIMEOUT_MS);
    return true;
  }

  dismissNotice(): void {
    this.dispatch({ type: "dismiss_notice" });
  }

  /**
   * "Yeni sohbet" (T88.6): the chat empties and the Core starts a new conversation; the history keeps the old one.
   * What is running or being spoken is stopped as by "Durdur"; a recording is dropped and an open card declined.
   */
  newConversation(): boolean {
    if (!canStartConversation(this.state)) return false;
    this.cancelTalk(false);
    this.bargeIn(true);
    const id = this.newId();
    if (!this.send({ type: "conversation_new", id })) return false;
    this.newConversationId = id;
    this.restored = true;
    // A turn waiting for its card is no barge-in target: the Core stops it with the conversation.
    if (this.state.serverState !== "idle" && !this.cancelling) this.awaitCancelled();
    this.queuedTurn = null;
    this.stopLocalAudio();
    this.dispatch({ type: "conversation_left" });
    return true;
  }

  /**
   * T88.4: the whole answer of `turnId` (an inbox item was tapped), shown from `state.answer`. When the
   * Core does not have it, cannot be asked or does not answer it is `missing`, and the history is refreshed for it.
   */
  openAnswer(turnId: string): void {
    this.askAnswer(turnId);
    this.answerMissing();
  }

  closeAnswer(): void {
    this.dispatch({ type: "answer_closed" });
  }

  // --- internals -------------------------------------------------------------

  private askAnswer(turnId: string): void {
    this.dispatch({ type: "answer_requested", turnId, id: turnId ? this.askTurn(turnId) : null });
  }

  private answerMissing(): void {
    if (this.state.answer?.status === "missing") this.requestHistory();
  }

  /** Sends one `turn_request`; its id, or null when the Core cannot be asked. */
  private askTurn(turnId: string): string | null {
    if (!hasFeature(this.state, "conversation")) return null;
    const id = this.newId();
    if (!this.client?.send({ type: "turn_request", id, turnId })) return null;
    const timer = setTimeout(() => {
      this.turnTimers.delete(id);
      this.dispatch({ type: "turn_lost", turnId });
      if (this.state.answer?.requestId !== id) return;
      this.dispatch({ type: "answer_timeout", id });
      this.answerMissing();
    }, TURN_TIMEOUT_MS);
    this.turnTimers.set(id, { turnId, timer });
    return id;
  }

  /**
   * After a welcome: a "Yeni sohbet" the Core may never have got is sent again (the same id: one it did carry out
   * changes nothing on the same Core session). Not once something was answered since: then it had arrived.
   */
  private resendNewConversation(): void {
    const id = this.newConversationId;
    if (id === null) return;
    const answered = this.state.messages.some((m) => m.role === "assistant");
    if (answered || !hasFeature(this.state, "conversation_new") || !this.client?.send({ type: "conversation_new", id })) this.newConversationId = null;
  }

  /** After a welcome (T88): the conversation of a page that shows none, and the ends of turns the last connection cut off. */
  private restore(): void {
    if (!hasFeature(this.state, "conversation")) return;
    if (this.state.messages.length > 0) this.restored = true;
    if (!this.restored) {
      const id = this.newId();
      if (this.client?.send({ type: "conversation_request", id })) this.dispatch({ type: "restore_requested", id });
    }
    for (const turnId of turnsToAsk(this.state.messages).slice(-MAX_TURNS_ASKED)) this.askTurn(turnId);
    // An answer tapped while the connection was already gone.
    if (this.state.answer?.status === "loading") this.askAnswer(this.state.answer.turnId);
  }

  /** The inbox names an answer: a question on screen that waits for it gets it (its turn outlived the connection). */
  private takeAnswers(items: readonly NotificationInfo[]): void {
    const asked = new Set([...this.turnTimers.values()].map((t) => t.turnId));
    for (const { turnId } of items) {
      if (turnId === undefined || asked.has(turnId) || isAnswered(this.state.messages, turnId)) continue;
      if (this.state.messages.some((m) => m.turnId === turnId)) this.askTurn(turnId);
    }
  }

  private clearTurnTimers(): void {
    for (const { timer } of this.turnTimers.values()) clearTimeout(timer);
    this.turnTimers.clear();
  }

  /**
   * Barge-in: stop local audio at once and tell the Core to drop the turn.
   * Late deltas/speech for that turn are then ignored (state.cancelled).
   * `stop`: the user pressed "Durdur", which the Core is told (T91.5).
   */
  private bargeIn(stop = false): void {
    const wake = this.state.wakeTurn;
    if (wake) {
      this.sendCancel(wake.id);
      this.dispatch({ type: "barge_in", turnId: wake.id });
    }
    const target = bargeInTarget(this.state);
    this.dropPendingSpeech();
    if (!target && this.silenceForConfirm()) return;
    this.stopLocalAudio();
    if (!target) return;
    if (this.queuedTurn?.id === target) {
      // Never reached the Core: drop it locally. The earlier cancel is still
      // settling, so `cancelling` and its timer stay as they are.
      this.queuedTurn = null;
      this.dispatch({ type: "barge_in", turnId: target });
      return;
    }
    const serverTurnRunning = this.state.activeTurn?.id === target;
    if (this.sendCancel(target, stop) && serverTurnRunning) this.awaitCancelled();
    this.dispatch({ type: "barge_in", turnId: target });
  }

  private sendCancel(id: string, stop = false): boolean {
    return this.connected && this.client?.send({ type: "cancel", id, ...(stop ? { stop: true as const } : {}) }) === true;
  }

  /** Holds new turns until the cancelled one has wound down (`state: idle`), at most CANCEL_SETTLE_MS. */
  private awaitCancelled(): void {
    this.resetCancelling();
    this.cancelling = true;
    this.settleTimer = setTimeout(() => this.flushQueuedTurn(), CANCEL_SETTLE_MS);
  }

  /**
   * Talking while the active turn waits for a confirm (docs/14 Decision 11):
   * the spoken card summary stops, but the turn's queue stays open (closing
   * it would drop the answer after the confirm, e.g. after a spoken "evet").
   * False when there is no such queue (the caller stops audio as usual).
   */
  private silenceForConfirm(): boolean {
    const q = this.speech;
    if (!q || q.closed || q.turnId !== this.state.activeTurn?.id) return false;
    q.items = [];
    q.muted = true;
    // Resolves the pending play(): the queue pumps on and waits for the next chunk.
    this.adapter.playback.stop();
    this.adapter.tts.fallback?.stop();
    // Nothing was playing (a "Hey Shadow" had cut it off): nothing else would end a queue that has its last chunk.
    if (!q.busy) this.pumpSpeech();
    return true;
  }

  /** Stops the clip or native fallback speech now playing and clears the streamed-speech queue. */
  private stopLocalAudio(): void {
    this.closeSpeech();
    this.adapter.playback.stop();
    this.adapter.tts.fallback?.stop();
  }

  /**
   * Sends a new turn, or holds it until the cancelled turn has wound down on
   * the Core (its `state: idle`), at most CANCEL_SETTLE_MS. Returns false only
   * when it cannot be sent at all (not connected).
   */
  private sendTurn(frame: TurnFrame): "sent" | "queued" | false {
    // The callers barged in already; a turn that ended meanwhile must not speak over the new one.
    this.dropPendingSpeech();
    if (!this.cancelling || !this.connected) return this.send(frame) ? "sent" : false;
    this.queuedTurn = frame;
    return "queued";
  }

  private flushQueuedTurn(): void {
    const frame = this.queuedTurn;
    this.resetCancelling();
    if (!frame) return;
    if (this.send(frame)) this.dispatch({ type: "queued_turn_sent", id: frame.id });
    else this.dispatch({ type: "queued_turn_dropped", id: frame.id });
  }

  private resetCancelling(): void {
    if (this.settleTimer !== null) clearTimeout(this.settleTimer);
    this.settleTimer = null;
    this.cancelling = false;
    this.queuedTurn = null;
  }

  /**
   * A mic step failed: capture goes off. `cancelled` (the host abandoned the
   * request after cancelCapture) is not an error for the user, so no notice.
   */
  private micFailed(err: unknown): void {
    const onDevice = this.deviceTalk !== null;
    this.endDeviceTalk();
    this.dispatch({ type: "capture", state: "off" });
    const e = toPlatformError(err);
    if (e.code === "cancelled") return;
    if (onDevice) {
      this.dispatch({ type: "notice", notice: { code: deviceSpeechNotice(e.code) } });
      return;
    }
    this.dispatch({ type: "notice", notice: { code: `mic_${e.code}`, message: e.message } });
  }

  private clearVoicesTimer(): void {
    if (this.voicesTimer !== null) clearTimeout(this.voicesTimer);
    this.voicesTimer = null;
  }

  private clearMemoryTimer(): void {
    if (this.memoryTimer !== null) clearTimeout(this.memoryTimer);
    this.memoryTimer = null;
  }

  private clearDevTimer(): void {
    if (this.devTimer !== null) clearTimeout(this.devTimer);
    this.devTimer = null;
  }

  private clearPcPermissionsTimer(): void {
    if (this.pcPermissionsTimer !== null) clearTimeout(this.pcPermissionsTimer);
    this.pcPermissionsTimer = null;
  }

  private clearJobsTimer(): void {
    if (this.jobsTimer !== null) clearTimeout(this.jobsTimer);
    this.jobsTimer = null;
  }

  private clearHealthTimer(): void {
    if (this.healthTimer !== null) clearTimeout(this.healthTimer);
    this.healthTimer = null;
  }

  private clearNamesTimer(): void {
    if (this.namesTimer !== null) clearTimeout(this.namesTimer);
    this.namesTimer = null;
  }

  private clearGameModeTimer(): void {
    if (this.gameModeTimer !== null) clearTimeout(this.gameModeTimer);
    this.gameModeTimer = null;
  }

  private clearPcWakeTimer(): void {
    if (this.pcWakeTimer !== null) clearTimeout(this.pcWakeTimer);
    this.pcWakeTimer = null;
  }

  private clearNotificationsTimer(): void {
    if (this.notificationsTimer !== null) clearTimeout(this.notificationsTimer);
    this.notificationsTimer = null;
  }

  private clearNotificationsRetryTimer(): void {
    if (this.notificationsRetryTimer !== null) clearTimeout(this.notificationsRetryTimer);
    this.notificationsRetryTimer = null;
  }

  private clearMaxTimer(): void {
    if (this.maxTimer !== null) clearTimeout(this.maxTimer);
    this.maxTimer = null;
  }

  private handleServer(msg: ServerMessage): void {
    // T42: these belong to the settings section that asked, also a late one; never to a turn.
    if ("id" in msg && msg.id?.startsWith(WAKEWORD_ID)) {
      const request = this.settleWakeword(msg.id);
      if (msg.type === "error") request?.reject(new WakewordRequestError(msg.code, msg.message));
      else if (msg.type === "wakeword" || msg.type === "wakeword_recording" || msg.type === "wakeword_model") request?.resolve(msg);
      return;
    }
    const wakeTurn = this.state.wakeTurn;
    if (msg.type === "transcript" && msg.id === wakeTurn?.id) this.wakeAccepted(wakeTurn.over);
    // Read before the reducer clears `awaitingSpeech` for the error.
    const failedSpeak = msg.type === "error" ? this.failedSpeakReply(msg.id) : null;
    // Read before the reducer clears `acting`: only a list (not a switch or a seen) leads to `pc_permissions_seen`.
    const pcListAnswer =
      msg.type === "pc_permissions" && msg.id === this.state.pcPermissions.requestId && this.state.pcPermissions.acting === null;
    const removed = msg.type === "notification_removed" ? this.state.notifications.items?.find((i) => i.id === msg.notificationId) : undefined;
    this.dispatch({ type: "server", msg });
    switch (msg.type) {
      case "welcome":
        this.clearVoicesTimer(); // the reducer reset the voice list
        this.clearMemoryTimer(); // and the memory view
        this.clearDevTimer(); // and the Development view
        this.clearPcPermissionsTimer(); // and the İzinler page
        this.clearJobsTimer(); // and the scheduled jobs
        this.clearHealthTimer(); // and the health data types
        this.clearNamesTimer(); // and the device names
        this.clearNotificationsTimer(); // and the inbox
        this.catchUpPending = true;
        this.sentPrefs = null; // a new Core session: opt in again
        this.syncSpeechPrefs();
        this.sentVisible = null;
        this.syncVisibility();
        this.pageStart = undefined;
        this.requestHistory();
        this.resendNewConversation();
        this.restore();
        // The badge count: the Core sends `dev_count` only when it changes.
        this.requestDev();
        // The inbox badge and the catch-up of unread items not yet shown here.
        this.requestNotifications();
        // The İzinler count: the Core sends `pc_permissions_count` only when it changes.
        this.requestPcPermissions();
        break;
      case "conversation":
        this.restored = true;
        if (msg.id === this.newConversationId) this.newConversationId = null;
        break;
      case "turn": {
        const open = this.turnTimers.get(msg.id);
        if (open) clearTimeout(open.timer);
        this.turnTimers.delete(msg.id);
        if (this.state.answer?.requestId === msg.id) this.answerMissing();
        break;
      }
      case "voices":
        if (msg.id === this.state.voices.requestId) this.clearVoicesTimer();
        break;
      case "memory":
        if (msg.id === this.state.memory.requestId) this.clearMemoryTimer();
        break;
      case "jobs":
        if (msg.id === this.state.jobs.requestId) this.clearJobsTimer();
        break;
      case "health":
        if (msg.id === this.state.health.requestId) this.clearHealthTimer();
        break;
      case "names":
        if (msg.id === this.state.names.requestId) this.clearNamesTimer();
        break;
      case "pc_wake_result":
        if (!this.state.pcWake.pending) this.clearPcWakeTimer();
        break;
      case "pc_game_mode_result":
        if (!this.state.gameModeOff.pending) this.clearGameModeTimer();
        break;
      // Development frames are silent: no notify, vibration or sound (docs/08 §T7.w.4).
      case "dev":
        if (msg.id === this.state.dev.requestId) this.clearDevTimer();
        break;
      // PC permission frames are silent too: no notify, vibration or sound (docs/11 D3 UI).
      case "pc_permissions":
        if (msg.id !== this.state.pcPermissions.requestId) break;
        this.clearPcPermissionsTimer();
        // The page is open and shows rows not yet seen: the user sees them now.
        if (pcListAnswer && this.pcPermissionsOpen && msg.available && msg.rows.some((r) => !r.seen)) {
          this.sendPcPermissions((id) => ({ type: "pc_permissions_seen", id }), "seen");
        }
        break;
      case "notifications":
        if (msg.id !== this.state.notifications.requestId) break;
        this.clearNotificationsTimer();
        this.takeAnswers(msg.items);
        if (this.catchUpPending) {
          this.catchUpPending = false;
          this.catchUp(msg.items);
        }
        this.settleSummary();
        break;
      case "notification":
        this.takeAnswers([msg.item]);
        this.onNotification(msg);
        this.settleSummary();
        break;
      case "notification_removed":
        this.adapter.dismissItem?.(msg.notificationId);
        if (removed?.turnId) this.adapter.dismissItem?.(notifyId(removed));
        this.settleSummary();
        break;
      case "state":
        if (msg.state === "idle" && this.cancelling) this.flushQueuedTurn();
        break;
      case "assistant_delta":
        // An empty delta names the turn a reconnect goes on with (docs/02 *Turn handover*). One that
        // was cancelled here still runs: the `cancel` was lost with the old socket.
        if (msg.text === "" && isCancelled(this.state, msg.id) && this.sendCancel(msg.id)) this.awaitCancelled();
        break;
      case "assistant_done":
        this.unseenAnswer = msg.id;
        this.claimAnswer();
        if (this.speechStreaming()) {
          // The Core speaks this turn through speech_chunk; a `speak` now would say it twice.
          this.speechTurnEnded(msg.id, msg.text);
          break;
        }
        if (this.voiceReplies && !isCancelled(this.state, msg.id) && !this.droppedSpeech.has(msg.id) && msg.text.trim()) {
          if (this.quiet) this.dispatch({ type: "answer_silent", id: msg.id });
          else this.speakReply(msg.id, msg.text);
        }
        break;
      case "speech_chunk":
        this.onSpeechChunk(msg);
        break;
      case "error":
        if (msg.id === this.newConversationId) this.newConversationId = null;
        if (msg.id !== undefined && msg.id === this.state.memory.requestId) {
          this.clearMemoryTimer();
          break;
        }
        // A late error for a closed/replaced memory request: not about a turn.
        if (msg.id !== undefined && this.state.memory.staleIds.includes(msg.id)) break;
        if (msg.id !== undefined && msg.id === this.state.dev.requestId) {
          this.clearDevTimer();
          break;
        }
        // A late error for an earlier Development request: not about a turn.
        if (msg.id !== undefined && this.state.dev.staleIds.includes(msg.id)) break;
        // Same for the İzinler page.
        if (msg.id !== undefined && msg.id === this.state.pcPermissions.requestId) {
          this.clearPcPermissionsTimer();
          break;
        }
        if (msg.id !== undefined && this.state.pcPermissions.staleIds.includes(msg.id)) break;
        // Same for "Sağlık" in the settings.
        if (msg.id !== undefined && msg.id === this.state.health.requestId) {
          this.clearHealthTimer();
          break;
        }
        if (msg.id !== undefined && this.state.health.staleIds.includes(msg.id)) break;
        // Same for the "Cihaz adları" panel.
        if (msg.id !== undefined && msg.id === this.state.names.requestId) {
          this.clearNamesTimer();
          break;
        }
        if (msg.id !== undefined && this.state.names.staleIds.includes(msg.id)) break;
        // Same for the inbox.
        if (msg.id !== undefined && msg.id === this.state.notifications.requestId) {
          this.clearNotificationsTimer();
          break;
        }
        if (msg.id !== undefined && this.state.notifications.staleIds.includes(msg.id)) break;
        if (failedSpeak) {
          this.speakNatively(failedSpeak.id, failedSpeak.text, msg.code);
          break;
        }
        // Errors of the voice list or the "Dene" sample are not about a turn's speech.
        if (msg.id !== undefined && (msg.id === this.state.voices.requestId || msg.id === this.state.voicePreview?.id)) break;
        if (msg.id !== undefined && msg.code === "tts_unavailable" && this.speechStreaming()) {
          this.streamSynthesisFailed(msg.id);
          break;
        }
        // A failed turn may never send its `final` chunk. (tts_unavailable is
        // followed by one and does not end the turn.)
        if (msg.id !== undefined && msg.code !== "tts_unavailable" && this.speechStreaming()) this.speechTurnEnded(msg.id);
        break;
      case "speech":
        // A whole clip cannot wait: the text stays.
        if (this.speechHeld()) this.dispatch({ type: "speech_stopped" });
        else if (this.quiet && this.state.awaitingSpeech === msg.id && this.state.announcement?.id !== msg.id) {
          this.dispatch({ type: "answer_silent", id: msg.id });
          this.dispatch({ type: "speech_stopped" });
        } else if (shouldPlaySpeech(this.state, msg.id)) this.play(msg.id, { mime: msg.mime, data: msg.data });
        break;
      case "confirm_request":
        if (isCancelled(this.state, msg.id)) break; // dropped by the reducer too
        this.adapter.vibrate([30, 60, 30]);
        if (!this.adapter.isVisible()) this.adapter.notify("Shadow onay bekliyor", msg.summary);
        break;
      default:
        break;
    }
  }

  // --- notifications (docs/08 §T7.w.5 Delivery) -------------------------------

  /**
   * A new or changed inbox item. `speak`: this device was picked to say it
   * (once). An unread item whose current raise was not shown on this device
   * goes to the system notification while the app is not visible; in front
   * the inbox badge shows it, so it only counts as shown. Read items count as
   * shown too, so marking one unread again (here or elsewhere) never pops a
   * notification. The device may have it already as a push (`claim`). Being spoken or shown never marks an item read.
   */
  private onNotification(msg: NotificationMessage): void {
    const item = msg.item;
    if (msg.speak) this.announce(item);
    const shown = this.loadShown();
    if (shown[item.id] === item.raised) return;
    if (this.claim(item) && item.readAt === null && !this.adapter.isVisible()) this.showItem(item);
    shown[item.id] = item.raised;
    this.saveShown(shown);
  }

  /**
   * The first inbox list of a connection: every unread item whose current
   * raise was not shown on this device yet is shown once (oldest first, so
   * the newest ends on top). More than MAX_SEPARATE_CATCH_UP normal items
   * become one summary notification instead; urgent items are always shown
   * on their own, after it (on top). The catch-up never speaks: an urgent
   * item is spoken once, when the Core raises it (`notification.speak`).
   * Summarized items count as shown. The record is then cut to the listed
   * items. T97.2: a system notification whose item is not listed any more goes
   * (removed while the phone could not be told); an answer's (`turn:`) stays,
   * since it need not have an item.
   */
  private catchUp(items: NotificationInfo[]): void {
    const listed = new Set(items.map((i) => i.id));
    for (const id of this.notifiedBefore) if (id.startsWith("n-") && !listed.has(id)) this.adapter.dismissItem?.(id);
    // T98.3: a summary from before a page restart: what it counted is not known, so it stands for all that is unread.
    if (!this.notifiedBefore.includes(CATCH_UP_SUMMARY_ID)) this.summarized = null;
    else this.summarized ??= new Set(items.filter((i) => i.readAt === null).map((i) => i.id));
    this.notifiedBefore = [];
    const shown = this.loadShown();
    const next: Record<string, number> = {};
    const fresh: NotificationInfo[] = [];
    for (const item of [...items].reverse()) {
      if (shown[item.id] !== item.raised && this.claim(item) && item.readAt === null) fresh.push(item);
      next[item.id] = item.raised;
    }
    const normal = fresh.filter((i) => i.urgency !== "urgent");
    if (normal.length > MAX_SEPARATE_CATCH_UP) {
      const { title, body } = catchUpSummaryText(normal.length);
      this.adapter.notify(title, body, { id: CATCH_UP_SUMMARY_ID, urgent: false });
      // It replaces one that is still there, so it stands for that one's items too.
      this.summarized = new Set([...(this.summarized ?? []), ...normal.map((i) => i.id)]);
      for (const item of fresh) if (item.urgency === "urgent") this.showItem(item);
    } else {
      for (const item of fresh) this.showItem(item);
    }
    this.saveShown(next);
  }

  /**
   * T98.3: takes the summary notification away once none of the items it stands for is unread any more (read, deleted
   * or resolved, here or elsewhere). Not before the first list of a connection: the items may be out of date.
   */
  private settleSummary(): void {
    const items = this.state.notifications.items;
    const counted = this.summarized;
    if (counted === null || items === null || this.catchUpPending) return;
    if (items.some((i) => i.readAt === null && counted.has(i.id))) return;
    this.summarized = null;
    this.adapter.dismissItem?.(CATCH_UP_SUMMARY_ID);
  }

  private showItem(item: NotificationInfo): void {
    this.adapter.notify(item.title, item.body, { id: notifyId(item), urgent: item.urgency === "urgent" });
  }

  /** T60: tells the device that this raise of the item is here; false = it showed it already, as a push notification. */
  private claim(item: NotificationInfo): boolean {
    return this.adapter.claimItem?.(notifyId(item), item.turnId ? 1 : item.raised) ?? true;
  }

  /** T60: an answer the page has while it is in front needs no push notification any more. */
  private claimAnswer(): void {
    if (this.unseenAnswer === null || !this.adapter.isVisible()) return;
    this.adapter.claimItem?.(TURN_ITEM_PREFIX + this.unseenAnswer, 1);
    this.unseenAnswer = null;
  }

  /** `{ id: raised }` of items already shown here; anything unreadable reads as none. */
  private loadShown(): Record<string, number> {
    const out: Record<string, number> = {};
    try {
      const v: unknown = JSON.parse(this.adapter.storage.get(STORAGE_KEYS.notificationsShown) ?? "{}");
      if (v && typeof v === "object" && !Array.isArray(v)) {
        for (const [k, n] of Object.entries(v)) if (typeof n === "number") out[k] = n;
      }
    } catch {
      // A damaged record: start over (at worst an item is shown once more).
    }
    return out;
  }

  private saveShown(shown: Record<string, number>): void {
    this.adapter.storage.set(STORAGE_KEYS.notificationsShown, JSON.stringify(shown));
  }

  /** Queues the sentence (`spoken`, else title + body) of an urgent item for the usual speech path (only with voice replies on). */
  private announce(item: NotificationInfo): void {
    if (!this.voiceReplies) return;
    const text = clipForSpeech(item.spoken?.trim() || [item.title, item.body].map((t) => t.trim()).filter(Boolean).join(". "));
    if (!text) return;
    if (this.announcements.length >= MAX_ANNOUNCEMENTS) {
      // Not spoken on its own: counted for the summary after the queue, and
      // the chat says so. Another notice already shown (e.g. usage_limit with
      // its reset time) is not replaced.
      this.announcementsOverflow++;
      if (this.state.notice === null) this.dispatch({ type: "notice", notice: { code: "announcements_dropped" } });
      return;
    }
    this.announcements.push(text);
    this.scheduleAnnouncement();
  }

  /** Urgent items (or an overflow summary) still wait to be spoken. */
  private hasAnnouncements(): boolean {
    return this.announcements.length > 0 || this.announcementsOverflow > 0;
  }

  /** Drops the waiting urgent items and the overflow count (they stay in the inbox). */
  private clearAnnouncements(): void {
    this.announcements.length = 0;
    this.announcementsOverflow = 0;
  }

  /**
   * Runs flushAnnouncement() once the current call has finished its side
   * effects. Never synchronously from dispatch(): an intermediate state (e.g.
   * `barge_in` before `capture: starting`, or a speech error before the
   * native fallback starts) would look free.
   */
  private scheduleAnnouncement(): void {
    if (this.flushScheduled) return;
    this.flushScheduled = true;
    queueMicrotask(() => {
      this.flushScheduled = false;
      this.flushAnnouncement();
    });
  }

  /**
   * Speaks the next queued urgent item once nothing else is in the way, as a
   * `speak` like a reply after `assistant_done`: the Core voice, the native
   * fallback when synthesis fails, "Durdur" and barge-in stop it. After the
   * last queued item, the overflow count is spoken as one summary the same way.
   */
  private flushAnnouncement(): void {
    if (!this.hasAnnouncements()) return;
    if (!this.voiceReplies) {
      this.clearAnnouncements();
      return;
    }
    const s = this.state;
    if (!canPreviewVoice(s) || s.playing !== null || s.awaitingSpeech !== null) return;
    if (this.speech !== null && !this.speech.closed) return;
    // Streamed speech of the last answer may still come (its first chunk is
    // late). Only an answer with text waits: an empty or failed turn may never
    // send a chunk and must not hold the queue.
    const t = this.lastDoneTurn;
    if (t !== null && this.pendingSpeech.has(t) && this.lastDoneText.trim()) return;
    let text = this.announcements.shift();
    if (text === undefined) {
      text = announcementsOverflowText(this.announcementsOverflow);
      this.announcementsOverflow = 0;
    }
    if (text) this.speakReply(this.newId(), text, text);
  }

  // --- streamed speech (speech_stream) ---------------------------------------

  /** Replies are spoken from `speech_chunk` frames (this connection opted in). */
  private speechStreaming(): boolean {
    return this.sentPrefs?.enabled === true;
  }

  /**
   * Sends `speech_prefs` when the Core has `speech_stream` and the wanted
   * prefs differ from the last ones sent. Mode `audio` (the Core is the
   * single voice) with the chosen voice, speed and quality; `text` only while
   * quiet, so the Core makes no speech that nobody plays.
   */
  private syncSpeechPrefs(): void {
    if (!this.connected || !hasFeature(this.state, "speech_stream")) return;
    const prefs: SpeechPrefsMessage = { type: "speech_prefs", enabled: this.voiceReplies, mode: this.quiet ? "text" : "audio", ...this.voiceFields(this.voice) };
    const last = this.sentPrefs;
    if (last && last.enabled === prefs.enabled && last.mode === prefs.mode && last.voice === prefs.voice && last.speed === prefs.speed && last.steps === prefs.steps) return;
    if (this.client?.send(prefs)) this.sentPrefs = prefs;
  }

  /** T60: tells a Core that sends push notifications whether the Android app is in front (they go to that app only). */
  private syncVisibility(): void {
    if (this.adapter.kind !== "android" || !this.connected || !hasFeature(this.state, "push")) return;
    const visible = this.adapter.isVisible();
    if (visible !== this.sentVisible && this.client?.send({ type: "visibility", visible })) this.sentVisible = visible;
  }

  /**
   * The turn's text is over (`assistant_done` or a turn error): from now on
   * its queue waits at most SPEECH_FINAL_TIMEOUT_MS for further chunks.
   */
  private speechTurnEnded(turnId: string, text?: string): void {
    this.lastDoneTurn = turnId;
    this.lastDoneText = text ?? "";
    const q = this.speech;
    if (q?.turnId !== turnId) {
      if (!this.droppedSpeech.has(turnId)) this.pendingSpeech.add(turnId);
      return;
    }
    if (q.awaitingText) {
      // Synthesis failed before the answer was complete: speak it natively now
      // (a turn error brings no text; the queue just ends).
      q.awaitingText = false;
      if (!q.closed && text?.trim()) q.items.push({ text: clipForSpeech(text) });
      this.pumpSpeech();
    }
    if (q.closed || q.final) return;
    q.done = true;
    this.armSpeechFinalTimer();
  }

  private onSpeechChunk(msg: SpeechChunkMessage): void {
    // Cancelled turns and chunks that were in flight when voice replies went off.
    if (!this.voiceReplies || isCancelled(this.state, msg.id)) return;
    if (this.droppedSpeech.has(msg.id)) {
      if (msg.final) this.droppedSpeech.delete(msg.id); // nothing more comes for it
      return;
    }
    const q = this.queueFor(msg.id);
    if (q.closed || msg.seq < q.nextSeq) return; // stopped, or a repeated frame
    q.nextSeq = msg.seq + 1;
    if (q.muted && !confirmPending(this.state)) q.muted = false;
    // Asked for as text while quiet; that may have ended since.
    if (msg.text && !msg.data && !q.silent) this.silence(q);
    // Only audio is playable (mode `audio`); a `text` payload is ignored.
    if (msg.data && msg.mime && !q.muted) {
      q.items.push({ clip: { mime: msg.mime, data: msg.data } });
      q.audio = true;
    }
    if (msg.final) q.final = true;
    if (q.done && !q.final) this.armSpeechFinalTimer();
    else if (q.final) this.clearSpeechFinalTimer();
    this.pumpSpeech();
  }

  /** The queue of `turnId`, created (replacing what is left of an older turn) when needed. */
  private queueFor(turnId: string): SpeechQueue {
    const q = this.speech;
    if (q && q.turnId === turnId) return q;
    this.pendingSpeech.delete(turnId);
    // A newer turn: whatever is left of the previous one stops.
    if (q && !q.closed) {
      this.stopLocalAudio();
      if (q.started) this.dispatch({ type: "playback_ended", id: q.turnId });
    }
    const next: SpeechQueue = {
      turnId,
      items: [],
      nextSeq: 0,
      final: false,
      done: this.lastDoneTurn === turnId,
      busy: false,
      started: false,
      closed: false,
      audio: false,
      awaitingText: false,
      silent: false,
    };
    this.speech = next;
    if (this.quiet) this.silence(next);
    return next;
  }

  /**
   * `error tts_unavailable` for a streamed turn: the Core stops synthesizing
   * and sends `final`. With a native fallback and no Core clip received yet,
   * the whole answer is spoken natively instead — now when its text is known,
   * else at `assistant_done`. After a clip, the rest stays silent (the chunk
   * texts are unknown, and repeating the start would speak it twice).
   */
  private streamSynthesisFailed(turnId: string): void {
    if (!this.adapter.tts.fallback || !this.voiceReplies || isCancelled(this.state, turnId)) return;
    if (this.droppedSpeech.has(turnId)) return;
    const current = this.speech?.turnId === turnId ? this.speech : null;
    if (current && (current.closed || current.audio)) return;
    const q = this.queueFor(turnId);
    if (q.done) {
      const text = this.lastDoneTurn === turnId ? this.lastDoneText : "";
      if (!text.trim()) return;
      q.items.push({ text: clipForSpeech(text) });
      if (!q.final) this.armSpeechFinalTimer(); // as for a queue created after `assistant_done`
    } else {
      q.awaitingText = true;
    }
    this.dismissNoticeFor(turnId, "tts_unavailable");
    this.pumpSpeech();
  }

  /** Turns still waiting for their first chunk will not be spoken any more. */
  private dropPendingSpeech(): void {
    for (const id of this.pendingSpeech) this.droppedSpeech.add(id);
    this.pendingSpeech.clear();
    // A turn that never sends a `final` (e.g. a model error) stays here until
    // the connection changes; keep only the newest few (Set = insertion order).
    for (const id of this.droppedSpeech) {
      if (this.droppedSpeech.size <= MAX_DROPPED_SPEECH) break;
      this.droppedSpeech.delete(id);
    }
  }

  /** Plays the next queued item when nothing is playing; ends the queue after `final`. */
  private pumpSpeech(): void {
    const q = this.speech;
    if (!q || q.closed || q.busy || this.speechHeld()) return;
    if (q.silent) q.items = [];
    const item = q.items.shift();
    if (!item) {
      if (q.final && !q.awaitingText) this.finishSpeech(q);
      return;
    }
    q.busy = true;
    q.current = item;
    if (!q.started) {
      q.started = true;
      this.dispatch({ type: "playback_started", id: q.turnId });
    }
    let playing: Promise<void>;
    try {
      const fallback = this.adapter.tts.fallback;
      if ("clip" in item) playing = this.adapter.playback.play(item.clip);
      else playing = fallback ? fallback.speak(item.text) : Promise.resolve();
    } catch (err) {
      playing = Promise.reject(err);
    }
    playing.then(
      () => {
        q.busy = false;
        // Said to its end, not cut (then it waits to be said again).
        if (this.state.clipAgain === q.turnId && q.items[0] !== item) this.dispatch({ type: "clip_again", id: null });
        this.pumpSpeech();
      },
      (err: unknown) => {
        q.busy = false;
        if (q.closed || isCancelled(this.state, q.turnId)) return;
        const code = "clip" in item ? "playback_failed" : "tts_failed";
        this.dispatch({ type: "notice", notice: { code, message: toPlatformError(err).message } });
        // The rest of this answer would most likely fail the same way.
        this.finishSpeech(q);
      },
    );
  }

  /** The queue is done: the speaking phase ends. */
  private finishSpeech(q: SpeechQueue): void {
    q.closed = true;
    q.items = [];
    this.clearSpeechFinalTimer();
    if (q.started) this.dispatch({ type: "playback_ended", id: q.turnId });
    // A queue that never played dispatches nothing: wake a waiting urgent item here.
    else if (this.hasAnnouncements()) this.scheduleAnnouncement();
  }

  /** Stops the queue without dispatching (the caller updates the state). */
  private closeSpeech(): void {
    const q = this.speech;
    if (!q || q.closed) return;
    q.closed = true;
    q.items = [];
    this.clearSpeechFinalTimer();
  }

  /** No more chunks will come for the current queue: play the rest, then end. */
  private endSpeechStream(): void {
    const q = this.speech;
    if (!q || q.closed) return;
    q.final = true;
    q.awaitingText = false; // no `assistant_done` can come any more
    this.clearSpeechFinalTimer();
    this.pumpSpeech();
  }

  private armSpeechFinalTimer(): void {
    this.clearSpeechFinalTimer();
    this.speechFinalTimer = setTimeout(() => {
      this.speechFinalTimer = null;
      this.endSpeechStream();
    }, SPEECH_FINAL_TIMEOUT_MS);
  }

  private clearSpeechFinalTimer(): void {
    if (this.speechFinalTimer !== null) clearTimeout(this.speechFinalTimer);
    this.speechFinalTimer = null;
  }

  // --- speak after assistant_done (Core without speech_stream, or not opted in) ---

  private speakReply(id: string, text: string, announcement?: string): void {
    const clipped = clipForSpeech(text);
    if (this.client?.send({ type: "speak", id, text: clipped, ...this.voiceFields(this.voice) })) {
      this.speakRequest = { id, text: clipped };
      this.dispatch({ type: "speech_requested", id, announcement });
    }
  }

  /**
   * The reply `speak` that an incoming `error` answers, if it still waits
   * for its clip (not stopped, cancelled or replaced) and a native fallback
   * exists. The "Dene" sample has no fallback (it previews a Core voice).
   */
  private failedSpeakReply(id: string | undefined): { id: string; text: string } | null {
    const r = this.speakRequest;
    if (!this.adapter.tts.fallback || !r || id === undefined || r.id !== id) return null;
    return shouldPlaySpeech(this.state, id) ? r : null;
  }

  /** The Core could not synthesize the reply: the host speaks it instead. */
  private speakNatively(id: string, text: string, errorCode: string): void {
    const fallback = this.adapter.tts.fallback;
    if (!fallback) return;
    this.speakRequest = null;
    this.dismissNoticeFor(id, errorCode);
    this.dispatch({ type: "playback_started", id });
    let speaking: Promise<void>;
    try {
      speaking = fallback.speak(text);
    } catch (err) {
      speaking = Promise.reject(err);
    }
    speaking
      .catch((err) => {
        if (!isCancelled(this.state, id)) {
          this.dispatch({ type: "notice", notice: { code: "tts_failed", message: toPlatformError(err).message } });
        }
      })
      .finally(() => this.dispatch({ type: "playback_ended", id }));
  }

  /** The Core's speech error notice is moot when the fallback speaks the reply. */
  private dismissNoticeFor(turnId: string, code: string): void {
    const n = this.state.notice;
    if (n && n.turnId === turnId && n.code === code) this.dispatch({ type: "dismiss_notice" });
  }

  private play(id: string, clip: { mime: string; data: string }): void {
    this.dispatch({ type: "playback_started", id });
    this.adapter.playback
      .play(clip)
      .catch((err) => {
        this.dispatch({ type: "notice", notice: { code: "playback_failed", message: toPlatformError(err).message } });
      })
      .finally(() => this.dispatch({ type: "playback_ended", id }));
  }
}
