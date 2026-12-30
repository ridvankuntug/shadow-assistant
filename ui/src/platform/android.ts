/**
 * Android adapter: a thin wrapper around the `window.ShadowAndroid` object that
 * the Kotlin shell (T6) injects with `addJavascriptInterface`. All bridge
 * methods take and return strings/numbers only; long-running operations
 * answer asynchronously through `window.__shadowAndroidCallback(requestId, json)`
 * and the shell pushes events through `window.__shadowAndroidEvent(name, json)`.
 *
 * The exact contract is in docs/03-platform-adapter.md — keep both in sync.
 */
import {
  PlatformError,
  type AppInfo,
  type CoreCheck,
  type DeviceClass,
  type DeviceSpeechCapability,
  type GeminiHandoff,
  type HealthAccess,
  type HealthStatus,
  type HealthSyncError,
  type HomeAddress,
  type HomeAddressProblem,
  type OpenedNotification,
  type PlatformAdapter,
  type PlatformErrorCode,
  type ShellCoreStatus,
  type ShellUpdateError,
  type ShellBack,
  type ShellUpdateState,
  type UpdateFlow,
  type Utterance,
} from "./types.ts";
import type { CoreProof } from "../protocol/client.ts";
import { PAGE_STARTS, type PageStart } from "../protocol/types.ts";

export const ANDROID_BRIDGE_VERSION = 1;

/** The object injected by Kotlin (`@JavascriptInterface` methods). */
export interface ShadowAndroidBridge {
  getInfo(): string;
  startCapture(requestId: string): void;
  stopCapture(requestId: string): void;
  cancelCapture(): void;
  /**
   * Optional (T97.1, the two together): whether the phone can recognize speech itself, without the audio leaving it, and
   * a capture that does so. Its `stopCapture` answers with `text`, its `cancelCapture` is the same one.
   */
  canListenOnDevice?(): boolean;
  startListening?(requestId: string): void;
  getInputLevel(): number;
  playAudio(requestId: string, mime: string, base64: string): void;
  stopAudio(): void;
  getOutputLevel(): number;
  speak(requestId: string, text: string): void;
  stopSpeaking(): void;
  vibrate(patternJson: string): void;
  notify(title: string, body: string): void;
  /**
   * Optional (shells from T7.w.5d on): an inbox item as its own system
   * notification, keyed by `id`, on the quiet or (`urgent`) the urgent channel.
   */
  notifyItem?(id: string, title: string, body: string, urgent: boolean): void;
  /** Optional (shells from T60 on): the page has raise `raise` of item `id`; false = the phone had it already. */
  claimItem?(id: string, raise: number): boolean;
  /** Optional (T97.2, the two together): the ids with a system notification now, as a JSON array; and taking one away. */
  shownItems?(): string;
  dismissItem?(id: string): void;
  /** Optional (shells from T15 on): whether a Gemini target exists on this device. */
  canOpenGemini?(): boolean;
  /** Optional (shells from T15 on): opens Gemini (a fixed target picked by the shell). */
  openGemini?(): void;
  /** Optional (shells from T16.2 on): opens the shell's update screen (a fixed target, no argument). */
  openUpdates?(): void;
  /**
   * Optional (T65.2, the three together): the Core's home address. `getHomeCoreUrl` answers ""
   * when none is stored; `checkHomeCoreUrl` / `setHomeCoreUrl` answer "" when the address is (or
   * would be) stored, else the problem (`invalid`, `cleartext`). "" as the address = none.
   */
  getHomeCoreUrl?(): string;
  checkHomeCoreUrl?(url: string): string;
  setHomeCoreUrl?(url: string): string;
  /** Optional (T64.1): the stored away address, "" when none (with the three above). */
  getAwayCoreUrl?(): string;
  /** Optional (T64.6, with openAppSettings): "Tekrar dene" on the Core screen. */
  retryConnection?(): void;
  /** Optional (T64.6): opens this app's system settings page (a fixed target). */
  openAppSettings?(): void;
  /**
   * Optional (T64.6, the four together): the update screen's buttons. The page passes nothing;
   * the shell answers with the next `updateState` event.
   */
  updateCheck?(): void;
  updateInstall?(): void;
  updateOpenInstallSettings?(): void;
  updateCancel?(): void;
  /**
   * Optional (T64.7): whether the page has an open layer. The shell's Back then comes to the page
   * as the event `back`; without one the shell keeps Android's own Back.
   */
  setBackLayers?(hasLayers: boolean): void;
  /**
   * Optional (T88.4, the two together): the inbox item whose notification was tapped, "" when none.
   * The event `notificationOpened` says that there is a new one; the page clears it once shown.
   */
  getOpenedNotification?(): string;
  clearOpenedNotification?(id: string): void;
  /** Optional (T88.2): why this page was loaded, one of PAGE_STARTS. */
  getPageStart?(): string;
  /** Optional (T101, the four together; docs/21 D7): Health Connect. The event `healthChanged` says to ask `healthStatus` (JSON) again. */
  healthStatus?(): string;
  healthRequest?(): void;
  healthOpenSettings?(): void;
  healthSync?(): void;
  /**
   * Optional (T104, docs/22): asks the Core at `url`, one of the stored addresses, for the proof that it knows the
   * token. Answers with `state`: `proven`, `unauthorized` or `unreachable`.
   */
  proveCore?(requestId: string, url: string): void;
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export type AndroidInfo = {
  bridgeVersion: number;
  appVersion?: string;
  appVersionCode?: number;
  deviceClass?: DeviceClass;
  reducedMotion?: boolean;
};

type CallbackPayload =
  | { ok: true; [key: string]: unknown }
  | { ok: false; error?: { code?: string; message?: string } };

export type AndroidWindow = {
  ShadowAndroid?: unknown;
  __shadowAndroidCallback?: (requestId: string, payload: string | object) => void;
  __shadowAndroidEvent?: (name: string, payload?: string | object) => void;
  document?: { visibilityState?: string; addEventListener?: Document["addEventListener"]; removeEventListener?: Document["removeEventListener"] };
  matchMedia?: (q: string) => { matches: boolean };
};

const REQUIRED_METHODS: (keyof ShadowAndroidBridge)[] = [
  "getInfo",
  "startCapture",
  "stopCapture",
  "cancelCapture",
  "playAudio",
  "stopAudio",
  "speak",
  "stopSpeaking",
  "getItem",
  "setItem",
  "removeItem",
];

/** Timeout for bridge calls that should answer quickly (capture start/stop). */
export const BRIDGE_CALL_TIMEOUT_MS = 15_000;

const KNOWN_CODES: PlatformErrorCode[] = [
  "permission_denied",
  "not_supported",
  "busy",
  "not_recording",
  "capture_aborted",
  "playback_failed",
  "timeout",
  "cancelled",
  "language_unavailable",
  "no_speech",
  "recognizer_failed",
  "unknown",
];

/**
 * The payload of the shell's `coreStatus` event (T64.6); null for anything else, so a
 * malformed event changes nothing on screen.
 */
export function parseCoreStatus(data: Record<string, unknown>): ShellCoreStatus | null {
  switch (data.state) {
    case "ok":
      return { state: "ok" };
    case "localNetwork":
      return { state: "localNetwork" };
    case "unreachable":
    case "cleartext":
      return typeof data.address === "string" && data.address !== ""
        ? { state: data.state, address: data.address }
        : null;
    default:
      return null;
  }
}

const UPDATE_ERRORS: ShellUpdateError[] = [
  "network",
  "noRelease",
  "badRelease",
  "blocked",
  "tooLarge",
  "hash",
  "package",
  "notNewer",
  "signer",
  "generic",
  "conflict",
  "storage",
  "install",
];

const nonEmpty = (v: unknown): v is string => typeof v === "string" && v !== "";

/**
 * The payload of the shell's `updateState` event (T64.6); null for anything else, so a
 * malformed event changes nothing on screen. Only the fields the screen shows are kept.
 */
export function parseUpdateState(data: Record<string, unknown>): ShellUpdateState | null {
  switch (data.state) {
    case "idle":
    case "checking":
    case "needInstallAccess":
    case "needInstallAccessManual":
    case "installing":
    case "waiting":
    case "done":
    case "aborted":
    case "busy":
      return { state: data.state };
    case "upToDate":
      return nonEmpty(data.installed) ? { state: "upToDate", installed: data.installed } : null;
    case "available":
      return nonEmpty(data.version) && nonEmpty(data.installed)
        ? { state: "available", version: data.version, installed: data.installed }
        : null;
    case "downloading":
      return typeof data.percent === "number" && Number.isFinite(data.percent)
        ? { state: "downloading", percent: Math.round(Math.max(0, Math.min(100, data.percent))) }
        : null;
    case "failed": {
      const error = data.error as ShellUpdateError;
      if (!UPDATE_ERRORS.includes(error)) return null;
      return {
        state: "failed",
        error,
        ...(data.retry === "check" || data.retry === "install" ? { retry: data.retry } : {}),
        ...(typeof data.status === "number" && Number.isSafeInteger(data.status) ? { status: data.status } : {}),
      };
    }
    default:
      return null;
  }
}

const HEALTH_ERRORS: HealthSyncError[] = ["network", "forbidden", "no_core", "hc"];
const idList = (v: unknown): string[] => (Array.isArray(v) ? v.filter(nonEmpty) : []);

/** `healthStatus()` (docs/21 D7); null for anything that does not say whether the phone is supported. */
export function parseHealthStatus(data: unknown): HealthStatus | null {
  if (typeof data !== "object" || data === null) return null;
  const o = data as Record<string, unknown>;
  if (o.supported === false) return { supported: false };
  if (o.supported !== true) return null;
  return {
    supported: true,
    known: idList(o.known),
    granted: idList(o.granted),
    background: o.background === true,
    history: o.history === true,
    syncing: o.syncing === true,
    lastOk: typeof o.lastOk === "number" && Number.isFinite(o.lastOk) ? o.lastOk : null,
    // An error of a newer shell is still an error.
    error: nonEmpty(o.error) ? (HEALTH_ERRORS.find((e) => e === o.error) ?? "unknown") : null,
  };
}

export function isAndroidBridge(value: unknown): value is ShadowAndroidBridge {
  if (typeof value !== "object" || value === null) return false;
  const o = value as Record<string, unknown>;
  return REQUIRED_METHODS.every((m) => typeof o[m] === "function");
}

/** Parses getInfo(); throws if the bridge speaks an incompatible version. */
export function parseAndroidInfo(raw: unknown): AndroidInfo {
  const info = typeof raw === "string" ? (JSON.parse(raw) as unknown) : raw;
  if (typeof info !== "object" || info === null) throw new Error("getInfo returned no object");
  const o = info as Record<string, unknown>;
  if (o.bridgeVersion !== ANDROID_BRIDGE_VERSION) {
    throw new Error(`Unsupported ShadowAndroid bridgeVersion ${String(o.bridgeVersion)}`);
  }
  const deviceClass = ["phone", "tablet", "desktop"].includes(o.deviceClass as string)
    ? (o.deviceClass as DeviceClass)
    : undefined;
  return {
    bridgeVersion: ANDROID_BRIDGE_VERSION,
    appVersion: typeof o.appVersion === "string" && o.appVersion !== "" ? o.appVersion : undefined,
    appVersionCode:
      typeof o.appVersionCode === "number" && Number.isSafeInteger(o.appVersionCode) && o.appVersionCode > 0
        ? o.appVersionCode
        : undefined,
    deviceClass,
    reducedMotion: typeof o.reducedMotion === "boolean" ? o.reducedMotion : undefined,
  };
}

function toError(payload: CallbackPayload): PlatformError {
  const e = payload.ok ? undefined : payload.error;
  const code = KNOWN_CODES.includes(e?.code as PlatformErrorCode) ? (e?.code as PlatformErrorCode) : "unknown";
  return new PlatformError(code, e?.message);
}

export function createAndroidAdapter(win: AndroidWindow, timers: { setTimeout: typeof setTimeout; clearTimeout: typeof clearTimeout } = globalThis): PlatformAdapter {
  const bridge = win.ShadowAndroid;
  if (!isAndroidBridge(bridge)) throw new Error("window.ShadowAndroid is missing required methods");
  const info = parseAndroidInfo(bridge.getInfo());

  // --- async request/response plumbing ------------------------------------
  // The shell may answer a request of the page before a reload: its ids must not fit this page's.
  const page = Math.random().toString(36).slice(2);
  let seq = 0;
  const pending = new Map<string, { resolve: (p: CallbackPayload) => void; timer: ReturnType<typeof setTimeout> | null }>();

  win.__shadowAndroidCallback = (requestId, payload) => {
    const entry = pending.get(requestId);
    if (!entry) return; // late answer after a timeout, or unknown id
    pending.delete(requestId);
    if (entry.timer !== null) timers.clearTimeout(entry.timer);
    let parsed: CallbackPayload;
    try {
      parsed = (typeof payload === "string" ? JSON.parse(payload) : payload) as CallbackPayload;
    } catch {
      parsed = { ok: false, error: { code: "unknown", message: "Invalid callback JSON" } };
    }
    entry.resolve(parsed && typeof parsed === "object" ? parsed : { ok: false });
  };

  /** Calls a bridge method with a fresh requestId and waits for its callback. */
  const request = (invoke: (requestId: string) => void, timeoutMs: number | null): Promise<CallbackPayload> =>
    new Promise((resolve) => {
      const requestId = `${page}-${++seq}`;
      const timer =
        timeoutMs === null
          ? null
          : timers.setTimeout(() => {
              pending.delete(requestId);
              resolve({ ok: false, error: { code: "timeout", message: "ShadowAndroid did not answer" } });
            }, timeoutMs);
      pending.set(requestId, { resolve, timer });
      try {
        invoke(requestId);
      } catch (err) {
        pending.delete(requestId);
        if (timer !== null) timers.clearTimeout(timer);
        resolve({ ok: false, error: { code: "unknown", message: err instanceof Error ? err.message : String(err) } });
      }
    });

  // --- lifecycle events from the shell -------------------------------------
  let nativeVisible = true;
  const visibilityListeners = new Set<(visible: boolean) => void>();
  const docVisible = () => win.document?.visibilityState !== "hidden";
  const visible = () => nativeVisible && docVisible();
  const emitVisibility = () => {
    const v = visible();
    for (const l of visibilityListeners) l(v);
  };

  const geminiFailedListeners = new Set<() => void>();
  // The shell's Core check (T64.6): kept, so a screen that subscribes late still gets it.
  let coreStatus: ShellCoreStatus = { state: "ok" };
  const coreStatusListeners = new Set<(status: ShellCoreStatus) => void>();
  // The shell's update screen (T64.6): kept like the Core status.
  let updateState: ShellUpdateState = { state: "idle" };
  const updateListeners = new Set<(state: ShellUpdateState) => void>();
  // The shell's Back (T64.7): sent only while the page said it has an open layer.
  const backListeners = new Set<() => void>();
  // A tapped inbox notification (T88.4): the shell keeps which one.
  const openedListeners = new Set<() => void>();
  const healthListeners = new Set<() => void>();
  // The on-device recognizer (T97.1): the request id of the last startListening, so the end of an older one is ignored.
  let listeningId: string | null = null;
  const speechEndedListeners = new Set<() => void>();

  win.__shadowAndroidEvent = (name, payload) => {
    let data: Record<string, unknown>;
    try {
      data = (typeof payload === "string" ? JSON.parse(payload) : payload ?? {}) as Record<string, unknown>;
    } catch {
      return;
    }
    if (typeof data !== "object" || data === null) return;
    if (name === "visibility" && typeof data.visible === "boolean") {
      nativeVisible = data.visible;
      emitVisibility();
    }
    if (name === "geminiFailed") for (const l of geminiFailedListeners) l();
    if (name === "back") for (const l of backListeners) l();
    if (name === "healthChanged") for (const l of healthListeners) l();
    if (name === "notificationOpened") for (const l of openedListeners) l();
    if (name === "speechEnded" && listeningId !== null && data.id === listeningId) for (const l of speechEndedListeners) l();
    if (name === "coreStatus") {
      const status = parseCoreStatus(data);
      if (status) {
        coreStatus = status;
        for (const l of coreStatusListeners) l(status);
      }
    }
    if (name === "updateState") {
      const next = parseUpdateState(data);
      if (next) {
        updateState = next;
        for (const l of updateListeners) l(next);
      }
    }
  };

  const cancelCapture = () => {
    try {
      bridge.cancelCapture();
    } catch {
      // ignore
    }
  };

  /** A capture's start or stop. */
  const captureCall = async (invoke: (requestId: string) => void) => {
    const res = await request(invoke, BRIDGE_CALL_TIMEOUT_MS);
    // A timed-out start may still succeed later on the native side (e.g. a
    // slow permission dialog); make sure the mic does not stay open.
    if (!res.ok && res.error?.code === "timeout") cancelCapture();
    if (!res.ok) throw toError(res);
    return res;
  };

  const deviceSpeech: DeviceSpeechCapability | undefined = listensOnDevice(bridge)
    ? {
        async start() {
          await captureCall((id) => {
            listeningId = id;
            bridge.startListening?.(id);
          });
        },
        async stop() {
          const res = await captureCall((id) => bridge.stopCapture(id));
          const text = typeof res.text === "string" ? res.text.trim() : "";
          if (text === "") throw new PlatformError("no_speech");
          return text;
        },
        cancel() {
          listeningId = null;
          cancelCapture();
        },
        onEnded(listener) {
          speechEndedListeners.add(listener);
          return () => speechEndedListeners.delete(listener);
        },
      }
    : undefined;

  // Gemini (T15): only with a shell that has both methods. Availability is asked
  // again by the UI on each return to the foreground (T16.3).
  const gemini: GeminiHandoff | undefined =
    typeof bridge.canOpenGemini === "function" && typeof bridge.openGemini === "function"
      ? {
          available() {
            try {
              return bridge.canOpenGemini?.() === true;
            } catch {
              return false; // a broken shell: no Gemini button
            }
          },
          open() {
            try {
              bridge.openGemini?.();
            } catch {
              // ignore
            }
          },
          onFailed(listener) {
            geminiFailedListeners.add(listener);
            return () => geminiFailedListeners.delete(listener);
          },
        }
      : undefined;

  // The installed app (T16.2); the update screen and the home address only with a shell that offers them.
  const app: AppInfo = {
    ...(info.appVersion !== undefined ? { versionName: info.appVersion } : {}),
    ...(info.appVersionCode !== undefined ? { versionCode: info.appVersionCode } : {}),
    ...(typeof bridge.openUpdates === "function"
      ? {
          openUpdates() {
            try {
              bridge.openUpdates?.();
            } catch {
              // ignore
            }
          },
        }
      : {}),
    ...(typeof bridge.getHomeCoreUrl === "function" &&
    typeof bridge.checkHomeCoreUrl === "function" &&
    typeof bridge.setHomeCoreUrl === "function"
      ? { homeAddress: homeAddress(bridge) }
      : {}),
  };

  const call = (fn: () => void) => () => {
    try {
      fn();
    } catch {
      // ignore
    }
  };

  // T64.6: the Core screen only with a shell that offers its buttons (its wake button went with T65.2).
  if (typeof bridge.retryConnection === "function" && typeof bridge.openAppSettings === "function") {
    const coreCheck: CoreCheck = {
      current: () => coreStatus,
      onChange(listener) {
        coreStatusListeners.add(listener);
        return () => coreStatusListeners.delete(listener);
      },
      retry: call(() => bridge.retryConnection?.()),
      openAppSettings: call(() => bridge.openAppSettings?.()),
    };
    app.coreCheck = coreCheck;
  }

  // T64.6: the update screen only with a shell that offers all four of its buttons.
  if (
    typeof bridge.updateCheck === "function" &&
    typeof bridge.updateInstall === "function" &&
    typeof bridge.updateOpenInstallSettings === "function" &&
    typeof bridge.updateCancel === "function"
  ) {
    const update: UpdateFlow = {
      current: () => updateState,
      onChange(listener) {
        updateListeners.add(listener);
        return () => updateListeners.delete(listener);
      },
      check: call(() => bridge.updateCheck?.()),
      install: call(() => bridge.updateInstall?.()),
      openInstallSettings: call(() => bridge.updateOpenInstallSettings?.()),
      cancel: call(() => bridge.updateCancel?.()),
    };
    app.update = update;
  }

  // T64.7: Back comes to the page only with a shell that can be told about its layers.
  if (typeof bridge.setBackLayers === "function") {
    const back: ShellBack = {
      report(hasLayers) {
        try {
          bridge.setBackLayers?.(hasLayers === true);
        } catch {
          // ignore
        }
      },
      onBack(listener) {
        backListeners.add(listener);
        return () => backListeners.delete(listener);
      },
    };
    app.back = back;
  }

  // T101: Health Connect only with a shell that offers all four methods.
  const health: HealthAccess | undefined =
    typeof bridge.healthStatus === "function" &&
    typeof bridge.healthRequest === "function" &&
    typeof bridge.healthOpenSettings === "function" &&
    typeof bridge.healthSync === "function"
      ? {
          status() {
            try {
              return parseHealthStatus(JSON.parse(bridge.healthStatus?.() ?? ""));
            } catch {
              return null;
            }
          },
          request: call(() => bridge.healthRequest?.()),
          openSettings: call(() => bridge.healthOpenSettings?.()),
          sync: call(() => bridge.healthSync?.()),
          onChange(listener) {
            healthListeners.add(listener);
            return () => healthListeners.delete(listener);
          },
        }
      : undefined;

  if (typeof bridge.getOpenedNotification === "function" && typeof bridge.clearOpenedNotification === "function") {
    const opened: OpenedNotification = {
      current() {
        try {
          const id = bridge.getOpenedNotification?.();
          return typeof id === "string" && id !== "" ? id : null;
        } catch {
          return null;
        }
      },
      onOpen(listener) {
        openedListeners.add(listener);
        return () => openedListeners.delete(listener);
      },
      clear(id) {
        try {
          bridge.clearOpenedNotification?.(id);
        } catch {
          // ignore
        }
      },
    };
    app.openedNotification = opened;
  }
  const pageStart = pageStartOf(bridge);
  if (pageStart) app.pageStart = pageStart;

  const safeNumber = (fn: () => number): number => {
    try {
      const n = Number(fn());
      return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 0;
    } catch {
      return 0;
    }
  };

  return {
    kind: "android",
    clientKind: "android",
    mic: {
      async start() {
        await captureCall((id) => bridge.startCapture(id));
      },
      async stop(): Promise<Utterance> {
        const res = await captureCall((id) => bridge.stopCapture(id));
        if (typeof res.mime !== "string" || typeof res.data !== "string") {
          throw new PlatformError("unknown", "stopCapture returned no audio");
        }
        return { mime: res.mime, data: res.data, durationMs: typeof res.durationMs === "number" ? res.durationMs : 0 };
      },
      cancel: cancelCapture,
      level: () => (typeof bridge.getInputLevel === "function" ? safeNumber(() => bridge.getInputLevel()) : 0),
    },
    ...(deviceSpeech ? { deviceSpeech } : {}),
    playback: {
      async play(clip) {
        // No timeout: a clip may legitimately play for a long time.
        const res = await request((id) => bridge.playAudio(id, clip.mime, clip.data), null);
        if (!res.ok) throw toError(res);
      },
      stop() {
        try {
          bridge.stopAudio();
        } catch {
          // ignore
        }
      },
      level: () => (typeof bridge.getOutputLevel === "function" ? safeNumber(() => bridge.getOutputLevel()) : 0),
      unlock() {
        // Native playback has no autoplay restriction.
      },
    },
    // Single voice: the Core speaks (played through playAudio); the bridge's
    // native TextToSpeech is only the fallback when the Core has no audio.
    tts: {
      mode: "core",
      fallback: {
        async speak(text) {
          const res = await request((id) => bridge.speak(id, text), null);
          if (!res.ok) throw toError(res);
        },
        stop() {
          try {
            bridge.stopSpeaking();
          } catch {
            // ignore
          }
        },
      },
    },
    storage: {
      get(key) {
        try {
          const v = bridge.getItem(key);
          return typeof v === "string" ? v : null;
        } catch {
          return null;
        }
      },
      set(key, value) {
        try {
          bridge.setItem(key, value);
        } catch {
          // ignore
        }
      },
      remove(key) {
        try {
          bridge.removeItem(key);
        } catch {
          // ignore
        }
      },
    },
    vibrate(pattern) {
      try {
        bridge.vibrate?.(JSON.stringify(pattern));
      } catch {
        // ignore
      }
    },
    notify(title, body, item) {
      try {
        // An older shell without notifyItem shows the item like a confirmation request.
        if (item && typeof bridge.notifyItem === "function") bridge.notifyItem(item.id, title, body, item.urgent);
        else bridge.notify?.(title, body);
      } catch {
        // ignore
      }
    },
    claimItem(id, raise) {
      try {
        return bridge.claimItem?.(id, raise) !== false;
      } catch {
        return true; // rather shown twice than not at all
      }
    },
    shownItems() {
      try {
        const ids: unknown = JSON.parse(bridge.shownItems?.() ?? "[]");
        return Array.isArray(ids) ? ids.filter((id) => typeof id === "string") : [];
      } catch {
        return [];
      }
    },
    dismissItem(id) {
      try {
        bridge.dismissItem?.(id);
      } catch {
        // ignore
      }
    },
    deviceClass: () => info.deviceClass ?? "phone",
    prefersReducedMotion: () =>
      info.reducedMotion ?? (typeof win.matchMedia === "function" && win.matchMedia("(prefers-reduced-motion: reduce)").matches),
    isVisible: visible,
    onVisibilityChange(listener) {
      visibilityListeners.add(listener);
      const onDoc = () => listener(visible());
      win.document?.addEventListener?.("visibilitychange", onDoc);
      return () => {
        visibilityListeners.delete(listener);
        win.document?.removeEventListener?.("visibilitychange", onDoc);
      };
    },
    ...(gemini ? { gemini } : {}),
    ...(health ? { health } : {}),
    ...(typeof bridge.proveCore === "function"
      ? {
          async proveCore(url: string): Promise<CoreProof> {
            const res = await request((id) => bridge.proveCore?.(id, url), BRIDGE_CALL_TIMEOUT_MS);
            return res.ok && (res.state === "proven" || res.state === "unauthorized") ? res.state : "unreachable";
          },
        }
      : {}),
    app,
  };
}

/** T97.1: asked once; an older shell has neither method. */
function listensOnDevice(bridge: ShadowAndroidBridge): boolean {
  try {
    return typeof bridge.startListening === "function" && bridge.canListenOnDevice?.() === true;
  } catch {
    return false;
  }
}

/** T88.2: only a reason this side knows: it goes to the Core. */
function pageStartOf(bridge: ShadowAndroidBridge): PageStart | undefined {
  try {
    const why = bridge.getPageStart?.();
    return PAGE_STARTS.find((p) => p === why);
  } catch {
    return undefined;
  }
}

/** The shell's answer to a home address check or save: "" = fine, a known problem, anything else = invalid. */
function homeProblem(answer: unknown): HomeAddressProblem | null {
  if (answer === "") return null;
  return answer === "cleartext" ? "cleartext" : "invalid";
}

/** T65.2: the Core's home address through the bridge; a throwing or odd bridge never stores anything silently. */
function homeAddress(bridge: ShadowAndroidBridge): HomeAddress {
  return {
    current() {
      try {
        const url = bridge.getHomeCoreUrl?.();
        return typeof url === "string" ? url : "";
      } catch {
        return "";
      }
    },
    ...(typeof bridge.getAwayCoreUrl === "function"
      ? {
          away() {
            try {
              const url = bridge.getAwayCoreUrl?.();
              return typeof url === "string" ? url : "";
            } catch {
              return "";
            }
          },
        }
      : {}),
    check(url) {
      try {
        return homeProblem(bridge.checkHomeCoreUrl?.(url));
      } catch {
        return "invalid";
      }
    },
    set(url) {
      try {
        return homeProblem(bridge.setHomeCoreUrl?.(url));
      } catch {
        return "invalid";
      }
    },
  };
}
