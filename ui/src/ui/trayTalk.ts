/**
 * The tray's talk key in the page (T41, docs/13 §3.3). The tray opens the UI at `#ptt` (start recording) or, when
 * the page is already in front, presses F24 (start; send while recording). Framework-free, web client only.
 */
import type { AssistantState } from "../assistant/state.ts";
import { sttBlocked, sttStatus } from "./serviceHealth.ts";
import { takePttHash, type HashWindow } from "./trayHash.ts";

/** The tray's signal key; no keyboard has it, and the tray does not accept it as the hotkey itself. */
const SIGNAL_KEY = "F24";
/** A wish to talk waits this long for the connection, then it is dropped. */
export const WISH_MS = 15_000;
/** After connecting, how long the first `services` frame (is speech-to-text up?) is waited for. */
export const SERVICES_WAIT_MS = 1_000;

type TalkController = {
  getState(): Pick<AssistantState, "capture" | "connection" | "services">;
  subscribe(listener: () => void): () => void;
  startTalk(): Promise<void>;
  stopTalk(): Promise<void>;
};

type SignalKeyEvent = Pick<KeyboardEvent, "key" | "repeat" | "preventDefault">;

/** The part of `window` this module uses (a fake in tests). */
export type TalkWindow = HashWindow & {
  addEventListener(type: "keydown", listener: (e: SignalKeyEvent) => void, capture: boolean): void;
  removeEventListener(type: "keydown", listener: (e: SignalKeyEvent) => void, capture: boolean): void;
};

export class TrayTalk {
  private readonly controller: TalkController;
  private readonly now: () => number;
  /** When the wish to talk ends; null = none. */
  private wishUntil: number | null = null;
  private servicesUntil: number | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private onLatch: (latched: boolean) => void = () => {};

  constructor(controller: TalkController, now: () => number = () => performance.now()) {
    this.controller = controller;
    this.now = now;
  }

  /** Listens until the returned function is called. `onLatch`: see Composer's `latched`. */
  attach(win: TalkWindow, onLatch: (latched: boolean) => void): () => void {
    this.onLatch = onLatch;
    const onHash = () => {
      if (takePttHash(win)) this.wish();
    };
    const onKey = (e: SignalKeyEvent) => {
      // Only the key counts: the hotkey's modifiers may still be held.
      if (e.key !== SIGNAL_KEY) return;
      e.preventDefault();
      if (!e.repeat) this.toggle();
    };
    // Not inside the controller's dispatch: it may still be handling the frame.
    const unsubscribe = this.controller.subscribe(() => {
      if (this.wishUntil !== null) queueMicrotask(this.tryStart);
    });
    win.addEventListener("hashchange", onHash);
    win.addEventListener("keydown", onKey, true);
    onHash();
    this.tryStart();
    return () => {
      clearTimeout(this.timer);
      unsubscribe();
      win.removeEventListener("hashchange", onHash);
      win.removeEventListener("keydown", onKey, true);
    };
  }

  private toggle(): void {
    const { capture } = this.controller.getState();
    if (capture === "starting" || capture === "recording") {
      this.onLatch(false);
      void this.controller.stopTalk();
    } else if (this.wishUntil !== null && this.now() < this.wishUntil) {
      // Pressed again while still waiting: the user gave up, so the microphone must not open later.
      this.wishUntil = null;
    } else {
      this.wish();
    }
  }

  private wish(): void {
    if (this.controller.getState().capture !== "off") return;
    this.wishUntil = this.now() + WISH_MS;
    this.servicesUntil = null;
    this.tryStart();
  }

  private readonly tryStart = (): void => {
    if (this.wishUntil === null) return;
    if (this.now() >= this.wishUntil) {
      this.wishUntil = null;
      return;
    }
    const s = this.controller.getState();
    if (s.connection.status !== "connected") {
      this.servicesUntil = null;
      return;
    }
    if (s.services.length === 0) {
      if (this.servicesUntil === null) {
        this.servicesUntil = this.now() + SERVICES_WAIT_MS;
        clearTimeout(this.timer);
        this.timer = setTimeout(this.tryStart, SERVICES_WAIT_MS);
      }
      if (this.now() < this.servicesUntil) return;
    }
    this.wishUntil = null;
    // Speech-to-text is down: the composer's note says so.
    if (s.capture !== "off" || sttBlocked(sttStatus(s.services))) return;
    this.onLatch(true);
    void this.controller.startTalk();
  };
}
