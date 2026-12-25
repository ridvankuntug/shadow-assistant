/**
 * The talk key in the mini window (T41.2): the first press starts a recording, the next one sends it. The window may
 * have just been opened, so a press is a wish that waits for the connection. Framework-free.
 */
import type { WakeSource } from "../assistant/controller.ts";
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
  cancelTalk(speakOn?: boolean): void;
  beginWake(source: WakeSource): boolean;
  sendWake(source: WakeSource, data: string | null): string | null;
  dropWakeTurn(id: string): void;
};

/** `waiting`: for the connection. `offline` / `stt`: the last press started nothing because of that. */
export type TalkStatus = "none" | "waiting" | "offline" | "stt";

/**
 * T42: the latest "Hey Shadow", as long as the user may call it wrong ("Yanlış uyandı"). `turn`: what it was sent as;
 * null: still recorded, waiting for the connection, or not sent because of `offline` / `stt`.
 */
export type WakeReport = { turn: string | null };

export class MiniTalk {
  private readonly controller: TalkController;
  private readonly listeners = new Set<() => void>();
  private current: TalkStatus = "none";
  private wishTimer: ReturnType<typeof setTimeout> | undefined;
  private servicesTimer: ReturnType<typeof setTimeout> | undefined;
  private servicesWaited = false;
  /** T42: the tray's running "Hey Shadow" recording; `data` once it is complete but there is no connection yet. */
  private wake: { source: WakeSource; data?: string } | null = null;
  private report: WakeReport | null = null;

  constructor(controller: TalkController) {
    this.controller = controller;
  }

  // --- store interface (useSyncExternalStore)
  status = (): TalkStatus => this.current;
  wakeReport = (): WakeReport | null => this.report;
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

  /** T42: the tray heard "Hey Shadow" and records. Not while the recording before still waits for the connection. */
  wakeListening(report = false): void {
    // The tray has the sound of the newest one only.
    this.setReport(null);
    if (this.wake?.data !== undefined) return;
    this.set("none");
    this.wake = null;
    const wake = {
      source: {
        // Only the tray can end its recording, by silence.
        finish: () => {},
        cancel: () => {
          if (this.wake !== wake) return;
          this.wake = null;
          this.setReport(null);
        },
      },
    };
    // Before the controller tells everyone: whoever asks must know whose recording it is.
    this.wake = wake;
    if (report) this.setReport({ turn: null });
    if (this.controller.beginWake(wake.source)) return;
    this.wake = null;
    this.setReport(null);
  }

  /** The tray's recording: sent like after a second press, once there is a connection. Dropped when it was cancelled here. */
  wakeAudio(data: string): void {
    if (!this.wake || this.wake.data !== undefined) return;
    this.wake.data = data;
    this.set("waiting");
    this.wishTimer = setTimeout(() => this.dropWake("offline"), WISH_MS);
    this.tryStart();
  }

  wakeCancel(): void {
    if (this.wake && this.wake.data === undefined) this.dropWake("none");
  }

  private dropWake(status: TalkStatus): void {
    const wake = this.wake;
    this.wake = null;
    if (status === "none") this.setReport(null);
    this.set(status);
    if (wake) this.controller.sendWake(wake.source, null);
  }

  /**
   * "Yanlış uyandı": the wake ends as a false alarm does, so what it interrupted goes on; an answer to it stops. False:
   * there is none any more (a second click).
   */
  dropFalseWake(): boolean {
    const report = this.report;
    if (!report) return false;
    if (report.turn === null) this.cancel();
    else {
      this.setReport(null);
      this.controller.dropWakeTurn(report.turn);
    }
    return true;
  }

  /** Whether the tray is recording a command now (then it may go on listening). */
  wakeRuns(): boolean {
    return this.wake !== null && this.wake.data === undefined;
  }

  press(): void {
    // The key while the tray records after "Hey Shadow": this press wins.
    // An answer it cut off goes on only if this press cannot start at once: then nothing else would end it.
    if (this.wake) this.cancel(!this.canStart());
    this.setReport(null);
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

  /** Whether `tryStart` would start a recording now. */
  private canStart(): boolean {
    const s = this.controller.getState();
    return s.connection.status === "connected" && s.services.length > 0 && !sttBlocked(sttStatus(s.services));
  }

  /**
   * Drops a wish, a recording that was not sent yet and the reason the last press started nothing. `speakOn`: as in the
   * controller's `cancelTalk`.
   */
  cancel(speakOn = true): void {
    this.wake = null;
    this.setReport(null);
    this.set("none");
    this.controller.cancelTalk(speakOn);
  }

  private setReport(report: WakeReport | null): void {
    if (report === this.report) return;
    this.report = report;
    for (const l of [...this.listeners]) l();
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
      if (this.wake) this.dropWake("stt");
      else this.set("stt");
      return;
    }
    const wake = this.wake;
    if (wake?.data !== undefined) {
      this.wake = null;
      const turn = this.controller.sendWake(wake.source, wake.data);
      if (this.report) this.setReport(turn === null ? null : { turn });
      this.set("none");
      return;
    }
    // Started before the wish ends: the window goes from waiting to listening without a gap.
    void this.controller.startTalk();
    this.set("none");
  };
}
