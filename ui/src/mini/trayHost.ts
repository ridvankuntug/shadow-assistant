/**
 * The bridge to the PC tray's mini window (T41.2, docs/13 §3.3; deploy/windows/tray MiniTalk.cs): the tray shows this
 * page at `?mini` in a WebView2 and the two talk over WebView2's web messages. Nothing in the address starts anything:
 * only the tray's messages do, so no link can open the microphone.
 */

/**
 * How the window looks. `hidden`: nothing to show; `bubble`: one line (listening, thinking); `panel`: an answer, a
 * card or a message; `setup`: the connection form, the only one that takes the keyboard.
 */
export type MiniView = "hidden" | "bubble" | "panel" | "setup";

export type HostMessage =
  /** `listening`: from the press until it is sent; the tray holds the Esc key only then. `height`: CSS pixels. */
  | { type: "view"; view: MiniView; height: number; listening: boolean }
  /** "Büyüt": open the full UI in the browser. */
  | { type: "open" };

/**
 * `talk` with `end: "press"`: start listening; the next one sends. `cancel`: Esc. `pointer`: the pointer came over the
 * window or left it; the tray looks, because a window that opens or resizes under a resting pointer gets no event.
 */
export type TrayMessage = { type: "talk"; end: "press" } | { type: "cancel" } | { type: "pointer"; over: boolean };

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
  const m = data as { type?: unknown; end?: unknown; over?: unknown };
  if (m.type === "cancel") return { type: "cancel" };
  if (m.type === "pointer" && typeof m.over === "boolean") return { type: "pointer", over: m.over };
  return m.type === "talk" && m.end === "press" ? { type: "talk", end: "press" } : null;
}
