/**
 * The platform adapter: everything the UI needs from the host (browser or the
 * Android WebView shell). UI components and the assistant controller only
 * talk to this interface — never to getUserMedia, Audio, navigator.vibrate,
 * localStorage or the Android bridge directly.
 *
 * Contract and the Android bridge mapping: docs/03-platform-adapter.md.
 */
import type { CoreProof } from "../protocol/client.ts";
import type { ClientKind, PageStart } from "../protocol/types.ts";

export type DeviceClass = "phone" | "tablet" | "desktop";

export type PlatformErrorCode =
  | "permission_denied" // user or OS refused microphone access
  | "not_supported" // capability missing on this host
  | "busy" // e.g. capture already running / mic in use by another app
  | "not_recording" // stop() without a running capture
  | "capture_aborted" // stop() after the host cut the recording (Android app went to the background); nothing is sent
  | "playback_failed" // audio could not be decoded or played
  | "timeout" // the host did not answer in time (Android bridge)
  | "cancelled" // the host abandoned a pending request (cancelCapture); not shown to the user
  | "language_unavailable" // deviceSpeech: no Turkish language pack for the on-device recognizer
  | "no_speech" // deviceSpeech: nothing was understood
  | "recognizer_failed" // deviceSpeech: any other failure of the recognizer
  | "unknown";

export class PlatformError extends Error {
  readonly code: PlatformErrorCode;
  constructor(code: PlatformErrorCode, message?: string) {
    super(message ?? code);
    this.name = "PlatformError";
    this.code = code;
  }
}

export function toPlatformError(err: unknown): PlatformError {
  if (err instanceof PlatformError) return err;
  const message = err instanceof Error ? err.message : String(err);
  return new PlatformError("unknown", message);
}

/** One complete push-to-talk utterance, ready for the Core `audio` message. */
export type Utterance = {
  /** Base MIME type without parameters, e.g. "audio/webm". */
  mime: string;
  /** Standard base64 (no data: prefix). */
  data: string;
  durationMs: number;
};

export type AudioClip = { mime: string; data: string };

export interface MicrophoneCapability {
  /**
   * `false`: this host can never record (a page that is not a secure context, also an https page framed
   * by an http one), so the UI offers writing only. Absent = may work; start() reports a failure.
   */
  readonly available?: boolean;
  /** Starts capturing. Rejects with PlatformError (permission_denied, busy, not_supported…). */
  start(): Promise<void>;
  /** Stops and returns the encoded utterance. */
  stop(): Promise<Utterance>;
  /** Stops and discards. Never throws. */
  cancel(): void;
  /** 0..1 input loudness for the visuals; 0 when not capturing. Cheap, called every frame. */
  level(): number;
}

/**
 * Speech to text on the device itself (T97.1, Android): the audio never leaves it. Used only while the Core's own
 * speech to text is not available. Shares the microphone, and `mic.level()`, with `mic`: one of them at a time.
 */
export interface DeviceSpeechCapability {
  /** Resolves once the recognizer listens. Rejects with PlatformError; nothing else is tried then. */
  start(): Promise<void>;
  /** The user has finished: the recognized text (never empty). Rejects with PlatformError. */
  stop(): Promise<string>;
  /** Stops and discards, also a result that is still awaited. Never throws. */
  cancel(): void;
  /** The recognizer decided that the running utterance is over: call `stop()` now. Returns unsubscribe. */
  onEnded(listener: () => void): () => void;
}

export interface PlaybackCapability {
  /** Plays a clip; resolves when it finishes or is stopped. Rejects with playback_failed. */
  play(clip: AudioClip): Promise<void>;
  /** Stops current playback (resolves the pending play()). Never throws. */
  stop(): void;
  /** 0..1 output loudness for the visuals; 0 when silent. */
  level(): number;
  /** Call from a user gesture so later playback is allowed by autoplay rules. */
  unlock(): void;
}

/** Speech synthesized on the device (Android TextToSpeech). */
export interface NativeSpeech {
  /** Resolves when speech ends or is stopped. Rejects when it cannot speak. */
  speak(text: string): Promise<void>;
  /** Stops current speech (resolves the pending speak()). Never throws. */
  stop(): void;
}

/**
 * How assistant replies are spoken. There is a single voice: the Core
 * synthesizes all speech (tts-svc) — streamed `speech_chunk` clips or a
 * `speak` → `speech` clip — and the app plays it through `playback`.
 * `fallback` (Android only) speaks the reply on the device when the Core
 * cannot produce audio (`error` for the turn's speech, e.g. `tts_unavailable`).
 */
export type TtsCapability = {
  mode: "core";
  fallback?: NativeSpeech;
};

export interface KeyValueStorage {
  get(key: string): string | null;
  set(key: string, value: string): void;
  remove(key: string): void;
}

/** An inbox item shown as a system notification (`PlatformAdapter.notify`). */
export type NotifyItem = { id: string; urgent: boolean };

export interface PlatformAdapter {
  readonly kind: "web" | "android";
  /** Value for the Core `hello.client` field. */
  readonly clientKind: ClientKind;
  readonly mic: MicrophoneCapability;
  /** Absent: this host cannot recognize speech without sending the audio somewhere. */
  readonly deviceSpeech?: DeviceSpeechCapability;
  readonly playback: PlaybackCapability;
  readonly tts: TtsCapability;
  readonly storage: KeyValueStorage;
  /** Short haptic feedback; silently ignored where unsupported. */
  vibrate(pattern: number[]): void;
  /**
   * Optional system notification; silently ignored where unsupported. Without
   * `item` it is a confirmation request (one high-importance notification
   * that the next request replaces). With `item` it is an inbox item: its own
   * system notification per `item.id` (raising the item again replaces it), on
   * a quiet channel or, `urgent`, a high-importance one. Dismissing it never
   * changes the item.
   */
  notify(title: string, body: string, item?: NotifyItem): void;
  /**
   * Optional (T60, Android): the page has raise `raise` of the item `id` (as in `NotifyItem`), in front or
   * not. False = this device had it already, as a push notification: it is not notified again.
   */
  claimItem?(id: string, raise: number): boolean;
  /** Optional (T97.2, Android): the ids (`NotifyItem.id`) whose system notification is there now. */
  shownItems?(): string[];
  /** Optional (T97.2, Android): the item is gone from the inbox; its system notification goes too, if there is one. */
  dismissItem?(id: string): void;
  deviceClass(): DeviceClass;
  prefersReducedMotion(): boolean;
  isVisible(): boolean;
  /** Subscribes to foreground/background changes. Returns an unsubscribe function. */
  onVisibilityChange(listener: (visible: boolean) => void): () => void;
  /**
   * Hand-off to Google's Gemini (the app, else its web page), a target the
   * host picks. Present only on hosts that can do it (Android shells from T15
   * on); absent in the browser, where the top bar shows no Gemini button.
   */
  readonly gemini?: GeminiHandoff;
  /** T101: Health Connect on this phone (Android shells that offer it); absent = no phone part in "Sağlık". */
  readonly health?: HealthAccess;
  /**
   * T104 (docs/22): whether the Core at a plain `ws://` address proved that it knows the token; asked before every
   * socket to one. No answer or an error of the shell is `unreachable`; never rejects. Absent = not asked.
   */
  proveCore?(url: string): Promise<CoreProof>;
  /** The installed app (Android shell); absent in the browser (T16.2). */
  readonly app?: AppInfo;
}

export interface GeminiHandoff {
  /**
   * Whether a target exists right now. Asked at start and again each time the
   * app comes back to the foreground (Gemini may have been installed or
   * removed meanwhile, T16.3). Never throws.
   */
  available(): boolean;
  /** Opens the fixed target the host picks. Never throws. */
  open(): void;
  /** The host could not start any target (T16.3). Returns an unsubscribe function. */
  onFailed(listener: () => void): () => void;
}

/** The installed Android app as the shell reports it (T16.2). */
export type AppInfo = {
  /** versionName, e.g. "0.1.57"; absent when the shell does not say. */
  versionName?: string;
  /** versionCode, e.g. 57; absent on shells before T16.2. */
  versionCode?: number;
  /** Opens the shell's update check (Android shells from T16.2 on); absent = not offered here. */
  openUpdates?: () => void;
  /**
   * The Core's optional home address (T65.2, Android shells that offer it): the shell asks it
   * first and falls back to the stored Core address (`shadow.coreUrl`). Edited on the connect
   * screen; absent = no field (always in a browser).
   */
  homeAddress?: HomeAddress;
  /**
   * The shell's own Core check (T64.6, Android shells that offer it): the page draws the
   * "Çekirdeğe ulaşılamıyor", cleartext and local network screens from it. Absent = none
   * (always in a browser).
   */
  coreCheck?: CoreCheck;
  /**
   * The shell's update flow (T64.6, Android shells that offer it): the page draws the update
   * screen from its state; checking, verifying and installing stay in the shell. Absent = no
   * update screen (always in a browser).
   */
  update?: UpdateFlow;
  /**
   * The shell's Back key/gesture (T64.7, Android shells that offer it): the page tells the shell
   * whether it has an open layer, and the shell's Back then comes to the page. Absent = the
   * host's own Back (always in a browser).
   */
  back?: ShellBack;
  /** T88.4: the inbox notification the user tapped (Android shells that say so); absent = a tap only opens the app. */
  openedNotification?: OpenedNotification;
  /** T88.2: why the shell loaded this page (Android shells that say so); goes to the Core's log with the first `hello`. */
  pageStart?: PageStart;
};

/** Why the phone's last health sync failed; `no_core`: the Core has no place for health data. */
export type HealthSyncError = "network" | "forbidden" | "no_core" | "hc" | "unknown";

/** What this phone can read from Health Connect (docs/21 D7): type ids and states, never a value. */
export type HealthStatus =
  | { supported: false }
  | {
      supported: true;
      /** The type ids this phone has, and those the user allowed. */
      known: string[];
      granted: string[];
      background: boolean;
      history: boolean;
      syncing: boolean;
      /** Epoch ms of the last complete sync; it may stand next to a newer `error`. */
      lastOk: number | null;
      error: HealthSyncError | null;
    };

/** Health Connect through the shell (T101). Reading and sending stay in the shell; nothing here throws. */
export interface HealthAccess {
  /** Null = the shell gave no usable answer. */
  status(): HealthStatus | null;
  /** "İzin ver": Android's permission screens, one after the other. */
  request(): void;
  /** Health Connect's own page for this app. */
  openSettings(): void;
  /** "Şimdi eşitle". */
  sync(): void;
  /** Something of `status()` changed: ask again. Returns an unsubscribe function. */
  onChange(listener: () => void): () => void;
}

/** Why the shell refuses a home address: not a usable `ws(s)://` URL, or plain `ws://` to a host the gate refuses. */
export type HomeAddressProblem = "invalid" | "cleartext";

/** The shell's Core home address (T65.2). The shell validates and stores it; nothing here throws. */
export interface HomeAddress {
  /** The stored home address, "" when there is none. */
  current(): string;
  /**
   * The stored away address (T64.1), "" when there is none; the connect screen shows it under the
   * away heading instead of the address in use. Absent with an older shell.
   */
  away?(): string;
  /** Checks an address without storing it: null = it would be stored ("" too: none). */
  check(url: string): HomeAddressProblem | null;
  /** Stores it ("" removes it); the shell then checks the Core again. Null = stored. */
  set(url: string): HomeAddressProblem | null;
}

/** A tapped inbox notification (T88.4). The shell keeps it until `clear`, so it survives a page that loads meanwhile. */
export interface OpenedNotification {
  /** The item id (`NotifyItem.id`) of the last tapped notification not cleared yet, else null. Never throws. */
  current(): string | null;
  /** A notification was tapped; read `current()`. Returns an unsubscribe function. */
  onOpen(listener: () => void): () => void;
  /** The page has shown it (a newer tap stays). Never throws. */
  clear(id: string): void;
}

/** The shell side of the page's Back stack (T64.7, ui/backStack.ts). */
export interface ShellBack {
  /** Whether the page has an open layer (menu, panel, message, screen). Never throws. */
  report(hasLayers: boolean): void;
  /** The shell's Back while the page has an open layer. Returns an unsubscribe function. */
  onBack(listener: () => void): () => void;
}

/** Why an update step failed (bridge event `updateState`, `failed`). */
export type ShellUpdateError =
  | "network"
  | "noRelease"
  | "badRelease"
  | "blocked"
  | "tooLarge"
  | "hash"
  | "package"
  | "notNewer"
  | "signer"
  | "generic"
  | "conflict"
  | "storage"
  | "install";

/**
 * The shell's update screen state (bridge event `updateState`, docs/03 §4.3). `idle`: no screen.
 * `retry`: which step "Tekrar dene" repeats (absent: no retry); `status`: the installer's code.
 */
export type ShellUpdateState =
  | { state: "idle" }
  | { state: "checking" }
  | { state: "upToDate"; installed: string }
  | { state: "available"; version: string; installed: string }
  | { state: "needInstallAccess" }
  | { state: "needInstallAccessManual" }
  | { state: "downloading"; percent: number }
  | { state: "installing" }
  | { state: "waiting" }
  | { state: "done" }
  | { state: "aborted" }
  | { state: "busy" }
  | { state: "failed"; error: ShellUpdateError; retry?: "check" | "install"; status?: number };

/** The shell side of the page's update screen. The decisions stay in the shell; nothing returns a value. */
export interface UpdateFlow {
  /** The last state the shell sent; `idle` until it sends one. */
  current(): ShellUpdateState;
  /** Every state the shell sends. Returns an unsubscribe function. */
  onChange(listener: (state: ShellUpdateState) => void): () => void;
  /** A new check ("Tekrar dene" after a failed check). Never throws. */
  check(): void;
  /** "Güncelle", or "Tekrar dene" after a failed download/install. Never throws. */
  install(): void;
  /** "Ayarları aç": Android's "install unknown apps" page for this app. Never throws. */
  openInstallSettings(): void;
  /** "Vazgeç" / "Kapat": closes the screen. Never throws. */
  cancel(): void;
}

/**
 * What the shell's Core check found (bridge event `coreStatus`). `address`: what the shell
 * tried (`host:port` when unreachable, the host for a refused cleartext address).
 */
export type ShellCoreStatus =
  | { state: "ok" }
  | { state: "unreachable"; address: string }
  | { state: "cleartext"; address: string }
  | { state: "localNetwork" };

/** The shell side of the page's Core screen. The decisions stay in the shell; nothing returns a value. */
export interface CoreCheck {
  /** The last status the shell sent; `ok` until it sends one. */
  current(): ShellCoreStatus;
  /** Every status the shell sends, also a repeat of the same one. Returns an unsubscribe function. */
  onChange(listener: (status: ShellCoreStatus) => void): () => void;
  /** "Tekrar dene": asks for the missing permission again, else checks the Core again. Never throws. */
  retry(): void;
  /** "Ayarları aç": this app's system settings page. Never throws. */
  openAppSettings(): void;
}

/** Storage keys used by the app (documented for the Android side). */
export const STORAGE_KEYS = {
  coreUrl: "shadow.coreUrl",
  token: "shadow.deviceToken",
  quality: "shadow.quality",
  voiceReplies: "shadow.voiceReplies",
  /** tts-svc voice id for Core speech (`speak`, `speech_prefs`); absent = the Core's default. */
  ttsVoice: "shadow.ttsVoice",
  /** "Konuşma hızı" (0.7-1.5, relative to the voice's normal pace); absent = normal. */
  ttsSpeed: "shadow.ttsSpeed",
  /** "Kalite" of Supertonic voices (5-12 steps); absent = the default (8). */
  ttsSteps: "shadow.ttsSteps",
  /**
   * Inbox items already shown as a system notification on this device, as
   * JSON `{ "<item id>": <raised> }`: each raise of an item is shown once
   * (docs/08 §T7.w.5 Delivery, catch-up on connect).
   */
  notificationsShown: "shadow.notificationsShown",
  /** "Hey Shadow ile uyandır" on this device (T42, Android app); "0" = off, absent = on. */
  wakeword: "shadow.wakeword",
} as const;
