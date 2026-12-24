/**
 * The talk key in the mini window (T41.2): the first press starts a recording, the next one sends it. The window may
 * have just been opened, so a press is a wish that waits for the connection. Framework-free.
 */
import type { AssistantState } from "../assistant/state.ts";
import { sttBlocked, sttStatus } from "../ui/serviceHealth.ts";

/** A wish to talk waits this long for the connection, then it is dropped (`offline`). */
export const WISH_MS = 15_000;
/** After connecting, how long the first `services` frame (is speech-to-text up?) is waited for. */
export const SERVICES_WAIT_MS = 1_000;

type TalkController = {
  getState(): Pick<AssistantState, "capture" | "connection" | "services">;
  subscribe(listener: () => void): () => void;
  startTalk(): Promise<void>;
  stopTalk(): Promise<void>;
  cancelTalk(): void;
};

/** `waiting`: for the connection. `offline` / `stt`: the last press started nothing because of that. */
export type TalkStatus = "none" | "waiting" | "offline" | "stt";

export class MiniTalk {
  private readonly controller: TalkController;
  private readonly listeners = new Set<() => void>();
  private current: TalkStatus = "none";
  private wishTimer: ReturnType<typeof setTimeout> | undefined;
  private servicesTimer: ReturnType<typeof setTimeout> | undefined;
  private servicesWaited = false;

  constructor(controller: TalkController) {
    this.controller = controller;
  }

  // --- store interface (useSyncExternalStore)
  status = (): TalkStatus => this.current;
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** Follows the controller until the returned function is called. */
  attach(): () => void {
    // Not inside the controller's dispatch: it may still be handling the frame.
    const unsubscribe = this.controller.subscribe(() => {
      if (this.current === "waiting") queueMicrotask(this.tryStart);
    });
    return () => {
      unsubscribe();
      this.set("none");
    };
  }

  press(): void {
    const { capture } = this.controller.getState();
    if (capture === "starting" || capture === "recording") void this.controller.stopTalk();
    // Pressed again while still waiting: the user gave up, so the microphone must not open later.
    else if (this.current === "waiting") this.set("none");
    else if (capture === "off") {
      this.set("waiting");
      this.wishTimer = setTimeout(() => this.set("offline"), WISH_MS);
      this.tryStart();
    }
  }

  /** Drops a wish, a recording that was not sent yet and the reason the last press started nothing. */
  cancel(): void {
    this.set("none");
    this.controller.cancelTalk();
  }

  private set(status: TalkStatus): void {
    clearTimeout(this.wishTimer);
    clearTimeout(this.servicesTimer);
    this.servicesTimer = undefined;
    this.servicesWaited = false;
    if (status === this.current) return;
    this.current = status;
    for (const l of [...this.listeners]) l();
  }

  private readonly tryStart = (): void => {
    if (this.current !== "waiting") return;
    const s = this.controller.getState();
    if (s.connection.status !== "connected") return;
    if (s.services.length === 0 && !this.servicesWaited) {
      this.servicesTimer ??= setTimeout(() => {
        this.servicesWaited = true;
        this.tryStart();
      }, SERVICES_WAIT_MS);
      return;
    }
    if (sttBlocked(sttStatus(s.services))) {
      this.set("stt");
      return;
    }
    // Started before the wish ends: the window goes from waiting to listening without a gap.
    void this.controller.startTalk();
    this.set("none");
  };
}
