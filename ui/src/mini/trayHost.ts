/**
 * The bridge to the PC tray's mini window (T41.2, docs/13 §3.3; deploy/windows/tray MiniTalk.cs): the tray shows this
 * page at `?mini` in a WebView2 and the two talk over WebView2's web messages. Nothing in the address starts anything:
 * only the tray's messages do, so no link can open the microphone.
 */

import type { MicrophoneState } from "../platform/web.ts";
import type { WakewordHead, WakewordModel } from "../protocol/types.ts";

/**
 * How the window looks. `hidden`: nothing to show; `bubble`: one line (listening, thinking); `panel`: an answer, a
 * card or a message; `setup`: the connection form, the only one that takes the keyboard.
 */
export type MiniView = "hidden" | "bubble" | "panel" | "setup";

export type HostMessage =
  /** `listening`: from the press until it is sent; the tray holds the Esc key only then. `height`: CSS pixels. */
  | { type: "view"; view: MiniView; height: number; listening: boolean }
  /** "Büyüt": open the full UI in the browser. */
  | { type: "open" }
  /**
   * T42: the "Hey Shadow" model installed on the Core (null: none), before `wakeProfile`; the tray asks for the file
   * when it does not have it (`wakeModel` with `send`).
   */
  | { type: "wakeModel"; model: WakewordModel | null }
  /** `onnx`: base64 of `hey_shadow.onnx`; the tray checks it against the hash of the model named last. */
  | { type: "wakeModelFile"; onnx: string }
  /** T42: the personal "Hey Shadow" head for the tray's own listener; after connecting and when it changes. */
  | { type: "wakeProfile"; head: WakewordHead | null }
  /**
   * T42: true while this page records, Shadow speaks or a card is open; the tray does not listen then. `speaking`: only
   * because Shadow speaks, and the tray is to listen all the same (an older one does not).
   */
  | { type: "wakeBusy"; busy: boolean; speaking?: true }
  /**
   * T42 "Yanlış uyandı": the tray stores the sound that woke it. Sent before the window hides, which makes the tray
   * forget that sound, and only when the tray offered it (`wake` with `report`).
   */
  | { type: "falseWake" }
  /**
   * T97.4: this page's own recording, at every change; the tray tells the user when it waits for audio too long. An
   * older tray logs the message as unknown and does nothing.
   */
  | { type: "microphone"; state: MicrophoneState };

/**
 * `talk` with `end: "press"`: start listening; the next one sends. `cancel`: Esc. `pointer`: the pointer came over the
 * window or left it; the tray looks, because a window that opens or resizes under a resting pointer gets no event.
 */
export type TrayMessage =
  | { type: "talk"; end: "press" }
  | { type: "cancel" }
  | { type: "pointer"; over: boolean }
  /**
   * T105: another program uses the microphone (a call): answers are shown, not spoken. At every change, and after a
   * `wakeBusy` while it is on, so a page that was loaded again learns it. An older tray never says it.
   */
  | { type: "quiet"; on: boolean }
  /** T42: the tray wants the file of the model named last. */
  | { type: "wakeModel"; state: "send" }
  /**
   * T42: the tray heard "Hey Shadow" and records the rest itself: `listening`, then `audio` (base64 WAV) or `cancel`
   * (nothing was said). `report`: `falseWake` may follow; an older tray does not say it.
   */
  | { type: "wake"; state: "listening"; report: boolean }
  | { type: "wake"; state: "cancel" }
  | { type: "wake"; state: "audio"; data: string };

export type TrayHost = {
  /** Held back until somebody listens: the tray answers the first message, and WebView2 drops what nobody hears. */
  post(message: HostMessage): void;
  /** Returns an unsubscribe function. */
  onMessage(listener: (message: TrayMessage) => void): () => void;
};

type WebView = {
  postMessage(message: unknown): void;
  addEventListener(type: "message", listener: (e: { data: unknown }) => void): void;
  removeEventListener(type: "message", listener: (e: { data: unknown }) => void): void;
};

/** The part of `window` this module uses (a fake in tests). */
export type MiniWindow = { location: { search: string }; chrome?: { webview?: WebView } };

/** Null outside the tray's window: a browser at `?mini` gets the full UI. */
export function trayHost(win: MiniWindow): TrayHost | null {
  const webview = win.chrome?.webview;
  if (!webview || !new URLSearchParams(win.location.search).has("mini")) return null;
  let early: HostMessage[] | null = [];
  return {
    post(message) {
      if (early) early.push(message);
      else webview.postMessage(message);
    },
    onMessage(listener) {
      const onEvent = (e: { data: unknown }) => {
        const message = parse(e.data);
        if (message) listener(message);
      };
      webview.addEventListener("message", onEvent);
      const held = early ?? [];
      early = null;
      for (const message of held) webview.postMessage(message);
      return () => webview.removeEventListener("message", onEvent);
    },
  };
}

/** An end mode this page does not know starts nothing: the recording would never be sent. */
function parse(data: unknown): TrayMessage | null {
  if (typeof data !== "object" || data === null) return null;
  const m = data as { type?: unknown; end?: unknown; over?: unknown; on?: unknown; state?: unknown; mime?: unknown; data?: unknown; report?: unknown };
  if (m.type === "cancel") return { type: "cancel" };
  if (m.type === "pointer" && typeof m.over === "boolean") return { type: "pointer", over: m.over };
  if (m.type === "quiet" && typeof m.on === "boolean") return { type: "quiet", on: m.on };
  if (m.type === "wakeModel") return m.state === "send" ? { type: "wakeModel", state: "send" } : null;
  if (m.type === "wake") {
    if (m.state === "listening") return { type: "wake", state: "listening", report: m.report === true };
    if (m.state === "cancel") return { type: "wake", state: "cancel" };
    return m.state === "audio" && m.mime === "audio/wav" && typeof m.data === "string" && m.data !== "" ? { type: "wake", state: "audio", data: m.data } : null;
  }
  return m.type === "talk" && m.end === "press" ? { type: "talk", end: "press" } : null;
}
