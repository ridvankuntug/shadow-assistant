/**
 * "Hey Shadow" in the app (T42, docs/20): listens while the page is in front and nothing else has the microphone, also
 * while Shadow speaks unless that is switched off. The models and the microphone are loaded on first use (`Tools`). Framework-free.
 *
 * It never asks for the microphone: where the permission is missing the host refuses at once, and it is tried again
 * after the user's own first recording, on the next return to the app, and when the setting is switched on.
 */
import type { AssistantController, WakeSource } from "../assistant/controller.ts";
import { confirmPending, hasFeature, listensWhileSpeaking, type AssistantState } from "../assistant/state.ts";
import { bytesToBase64 } from "../platform/base64.ts";
import type { WakewordHead, WakewordModel } from "../protocol/types.ts";
import { sttBlocked, sttStatus } from "../ui/serviceHealth.ts";
import type { Capture } from "./capture.ts";
import type { Listening, WakeEngine } from "./engine.ts";
import type { WakeEvent } from "./pipeline.ts";

/** Loaded when first needed (tools.ts). */
export type Tools = {
  engine(model: WakewordModel): Promise<Pick<WakeEngine, "listen">>;
  openCapture(to: MessagePort, onEnded: () => void): Promise<Capture>;
  encodeWav(pcm: Float32Array): Uint8Array;
};

/**
 * `blocked`: no microphone permission. `unusable`: the installed model does not run; not tried again with it until the
 * page is reloaded. `failed`: anything else; tried again after a while and on the next return to the app.
 */
export type ListenerStatus = "off" | "starting" | "listening" | "blocked" | "unusable" | "failed";

/** After a failure (the microphone was taken away, the models did not load) it is tried again this often. */
export const RETRY_MS = 15_000;

type Controller = Pick<AssistantController, "getState" | "subscribe" | "beginWake" | "sendWake">;

/** Whether there is a model, and the assistant leaves the microphone alone and says nothing that would wake it. */
export const mayListen = (s: AssistantState): boolean =>
  s.connection.status === "connected" &&
  hasFeature(s, "wakeword") &&
  !!s.wakewordModel &&
  s.capture === "off" &&
  (s.playing === null || listensWhileSpeaking(s)) &&
  s.awaitingSpeech === null &&
  s.wakeTurn === null &&
  !confirmPending(s) &&
  !sttBlocked(sttStatus(s.services));

export class WakeListener {
  private readonly controller: Controller;
  private readonly load: () => Promise<Tools>;
  private readonly listeners = new Set<() => void>();
  private current: ListenerStatus = "off";
  private enabled = false;
  private visible = false;
  private held = false;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private lastCapture: AssistantState["capture"] = "off";
  /** The model that does not run; compared by content, since a reconnect names it again. */
  private unusable: string | null = null;
  /** The running session; another value means a late step of an old one. */
  private session: { listening?: Listening; capture?: Capture; model: WakewordModel; head: WakewordHead | null; speaking: boolean; source?: WakeSource } | null = null;

  constructor(controller: Controller, load: () => Promise<Tools>) {
    this.controller = controller;
    this.load = load;
  }

  status = (): ListenerStatus => this.current;
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** Follows the controller until the returned function is called. */
  attach(): () => void {
    this.lastCapture = this.controller.getState().capture;
    const unsubscribe = this.controller.subscribe(this.sync);
    this.sync();
    return () => {
      unsubscribe();
      this.close("off");
    };
  }

  /** `enabled`: the setting of this device. `held`: the settings use the microphone themselves. */
  set(o: { enabled: boolean; visible: boolean; held: boolean }): void {
    const again = (o.enabled && !this.enabled) || (o.visible && !this.visible) || (!o.held && this.held);
    this.enabled = o.enabled;
    this.visible = o.visible;
    this.held = o.held;
    if (again) this.forgive();
    this.sync();
  }

  /** A refused or failed start may work now. */
  private forgive(): void {
    if (this.current === "blocked" || this.current === "failed") this.show("off");
  }

  private show(status: ListenerStatus): void {
    clearTimeout(this.retry);
    if (status === "failed") {
      this.retry = setTimeout(() => {
        this.forgive();
        this.sync();
      }, RETRY_MS);
    }
    if (status === this.current) return;
    this.current = status;
    for (const l of [...this.listeners]) l();
  }

  /** Inside the controller's dispatch, so the microphone is closed before a recording or a sound starts. */
  private readonly sync = (): void => {
    const s = this.controller.getState();
    // The user's own recording: the permission is there now.
    if (this.lastCapture !== "off" && s.capture === "off") this.forgive();
    this.lastCapture = s.capture;
    const wanted = this.enabled && this.visible && !this.held;
    // While its own command is recorded, `capture` is this listener's.
    if (!wanted || !(this.session?.source || mayListen(s))) {
      if (this.session) this.close("off");
      return;
    }
    const head = s.wakewordHead ?? null;
    const model = s.wakewordModel;
    // Another model than the running one (after a restart of the Core).
    if (this.session && this.session.model !== model) this.close("off");
    if (!model) return;
    if (this.unusable !== null) {
      if (this.unusable === JSON.stringify(model)) {
        this.show("unusable");
        return;
      }
      this.unusable = null;
      this.show("off");
    }
    if (this.session) {
      const speaking = s.playing !== null;
      if (this.session.speaking !== speaking) {
        this.session.speaking = speaking;
        this.session.listening?.setSpeaking(speaking);
      }
      if (this.session.head === head) return;
      this.session.head = head;
      this.session.listening?.setHead(head);
    } else if (this.current === "off") void this.open(model, head);
  };

  private async open(model: WakewordModel, head: WakewordHead | null): Promise<void> {
    const session: NonNullable<WakeListener["session"]> = { model, head, speaking: this.controller.getState().playing !== null };
    this.session = session;
    this.show("starting");
    try {
      const tools = await this.load();
      if (this.session !== session) return;
      const engine = await tools.engine(model);
      if (this.session !== session) return;
      const listening = engine.listen({
        head: session.head,
        withCommand: true,
        onEvent: (e) => {
          if (this.session === session) this.onEvent(tools, session, e);
        },
        onFailed: (_message, unusable) => {
          if (this.session !== session) return;
          if (unusable) this.unusable = JSON.stringify(model);
          this.close(unusable ? "unusable" : "failed");
        },
      });
      session.listening = listening;
      if (session.speaking) listening.setSpeaking(true);
      // Never a microphone nobody listens to.
      await listening.ready;
      if (this.session !== session) return;
      const capture = await tools.openCapture(listening.port, () => {
        if (this.session === session) this.close("failed");
      });
      if (this.session !== session) {
        capture.stop();
        return;
      }
      session.capture = capture;
      this.show("listening");
    } catch (err) {
      if (this.session === session) this.close(err instanceof DOMException && err.name === "NotAllowedError" ? "blocked" : "failed");
    }
  }

  private onEvent(tools: Tools, session: NonNullable<WakeListener["session"]>, e: WakeEvent): void {
    if (e.type === "heard") {
      const source: WakeSource = {
        finish: () => session.listening?.finish(),
        cancel: () => {
          session.source = undefined;
          // A fresh start: what is being said now is no command.
          if (this.session === session) this.close("off");
        },
      };
      session.source = source;
      if (!this.controller.beginWake(source)) source.cancel();
    } else if (e.type === "command" && session.source) {
      const { source } = session;
      session.source = undefined;
      this.controller.sendWake(source, e.pcm ? bytesToBase64(tools.encodeWav(e.pcm)) : null);
    }
  }

  private close(status: ListenerStatus): void {
    const session = this.session;
    this.session = null;
    session?.capture?.stop();
    session?.listening?.stop();
    const source = session?.source;
    if (session) session.source = undefined;
    // Gone to the background in the middle of a command: not sent.
    if (source) this.controller.sendWake(source, null);
    this.show(status);
  }
}
