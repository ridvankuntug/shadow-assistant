/** The page's side of the wake word thread (worker.ts). One for the whole page and for one model, started when first used. */
import type { WakewordHead, WakewordModel } from "../protocol/types.ts";
import type { ModelParts } from "./modelParts.ts";
import type { WakeEvent } from "./pipeline.ts";
import type { Trained, TrainRecording } from "./train.ts";

type Ask =
  | { type: "known"; ids: string[] }
  | { type: "analyse"; recording: TrainRecording }
  | { type: "train"; ids: string[]; threshold: number; head: WakewordHead | null };

export type ToWorker =
  /** The phrase model; always the first message. */
  | { type: "model"; parts: ModelParts }
  | { type: "listen"; session: number; port: MessagePort; head: WakewordHead | null; withCommand: boolean }
  | { type: "head"; head: WakewordHead | null }
  | { type: "speaking"; on: boolean }
  | { type: "finish" }
  | { type: "stop" }
  | { type: "ask"; n: number; ask: Ask };

export type FromWorker =
  /** The models are there and the port is listened to. */
  | { type: "ready"; session: number }
  | { type: "wake"; session: number; event: WakeEvent }
  /** `unusable`: this model never works (model.ts `UnusableModel`). */
  | { type: "failed"; message: string; unusable?: boolean }
  | { type: "answer"; n: number; value?: unknown; error?: string };

/** The models are 18 MB to load, perhaps from far away. */
export const READY_TIMEOUT_MS = 90_000;

export type Listening = {
  /** Something takes the steps: only then may the microphone be opened. Rejects when it could not start or was stopped. */
  ready: Promise<void>;
  /** Where the microphone sends its steps. */
  port: MessagePort;
  setHead(head: WakewordHead | null): void;
  /** Whether Shadow speaks now (command.ts `OWN_VOICE_S`). */
  setSpeaking(on: boolean): void;
  finish(): void;
  stop(): void;
};

export class WakeEngine {
  private readonly worker: Pick<Worker, "postMessage" | "terminate" | "onmessage" | "onerror" | "onmessageerror">;
  private readonly asked = new Map<number, { resolve(v: unknown): void; reject(e: Error): void }>();
  private n = 0;
  private session = 0;
  private onWake: { ready(): void; event(e: WakeEvent): void; failed(message: string, unusable: boolean): void; dropped(): void } | null = null;
  /** The thread is gone; `wakeEngine` gives a new one. */
  dead = false;

  constructor(parts: ModelParts, worker: Pick<Worker, "postMessage" | "terminate" | "onmessage" | "onerror" | "onmessageerror"> = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" })) {
    this.worker = worker;
    worker.onmessage = ({ data: m }: MessageEvent<FromWorker>) => {
      if (m.type === "wake") {
        if (m.session === this.session) this.onWake?.event(m.event);
      } else if (m.type === "ready") {
        if (m.session === this.session) this.onWake?.ready();
      } else if (m.type === "failed") this.broken(m.message, m.unusable);
      else {
        const a = this.asked.get(m.n);
        this.asked.delete(m.n);
        if (m.error === undefined) a?.resolve(m.value);
        else a?.reject(new Error(m.error));
      }
    };
    // The script itself did not load, or something in it went wrong for good.
    worker.onerror = () => this.broken("the wake word thread failed");
    worker.onmessageerror = () => this.broken("the wake word thread failed");
    this.post({ type: "model", parts });
  }

  /** Nothing waits for a thread that will not answer: everybody is told, and the next use starts another one. */
  private broken(message: string, unusable = false): void {
    if (this.dead) return;
    this.dead = true;
    this.worker.terminate();
    const onWake = this.onWake;
    this.onWake = null;
    onWake?.failed(message, unusable);
    for (const a of this.asked.values()) a.reject(new Error(message));
    this.asked.clear();
  }

  /** Another model takes its place. */
  replaced(): void {
    this.broken("the wake word model was replaced");
  }

  private post(m: ToWorker, transfer: Transferable[] = []): void {
    if (!this.dead) this.worker.postMessage(m, transfer);
  }

  /** One at a time: a new one replaces the last. */
  listen(o: { head: WakewordHead | null; withCommand: boolean; onEvent(e: WakeEvent): void; onFailed(message: string, unusable: boolean): void }): Listening {
    this.onWake?.dropped();
    const session = ++this.session;
    const { port1, port2 } = new MessageChannel();
    let settle: { resolve(): void; reject(e: Error): void } = { resolve: () => {}, reject: () => {} };
    const ready = new Promise<void>((resolve, reject) => {
      settle = { resolve, reject };
    });
    ready.catch(() => {}); // `onFailed` tells it too
    const timer = setTimeout(() => this.broken("the wake word models did not load in time"), READY_TIMEOUT_MS);
    this.onWake = {
      ready: () => {
        clearTimeout(timer);
        settle.resolve();
      },
      event: o.onEvent,
      failed: (message, unusable) => {
        clearTimeout(timer);
        settle.reject(new Error(message));
        o.onFailed(message, unusable);
      },
      dropped: () => {
        clearTimeout(timer);
        settle.reject(new Error("stopped"));
      },
    };
    if (this.dead) {
      const { failed } = this.onWake;
      this.onWake = null;
      queueMicrotask(() => failed("the wake word thread is gone", false));
    } else this.post({ type: "listen", session, port: port2, head: o.head, withCommand: o.withCommand }, [port2]);
    const mine = (act: () => void) => () => {
      if (this.session === session) act();
    };
    return {
      ready,
      port: port1,
      setHead: (head) => mine(() => this.post({ type: "head", head }))(),
      setSpeaking: (on) => mine(() => this.post({ type: "speaking", on }))(),
      finish: mine(() => this.post({ type: "finish" })),
      stop: mine(() => {
        this.session++;
        this.onWake?.dropped();
        this.onWake = null;
        this.post({ type: "stop" });
      }),
    };
  }

  private ask<T>(ask: Ask, transfer: Transferable[] = []): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (this.dead) {
        reject(new Error("the wake word thread is gone"));
        return;
      }
      const n = ++this.n;
      this.asked.set(n, { resolve: resolve as (v: unknown) => void, reject });
      this.post({ type: "ask", n, ask }, transfer);
    });
  }

  /** Which of these recordings need no `analyse` any more. */
  known = (ids: string[]) => this.ask<string[]>({ type: "known", ids });
  /** Takes the samples over. */
  analyse = (recording: TrainRecording) => this.ask<null>({ type: "analyse", recording }, [recording.pcm.buffer]);
  /** With the analysed recordings; `head`: the stored one, for the comparison. */
  train = (ids: string[], threshold: number, head: WakewordHead | null) => this.ask<Trained>({ type: "train", ids, threshold, head });
}

let shared: { key: string; engine: WakeEngine } | null = null;

/** The engine for this model; `load` gets its files when it is not running yet. */
export async function wakeEngine(
  info: WakewordModel,
  load: (info: WakewordModel) => Promise<ModelParts>,
  start: (parts: ModelParts) => WakeEngine = (parts) => new WakeEngine(parts),
): Promise<WakeEngine> {
  const key = JSON.stringify(info);
  const running = () => (shared?.key === key && !shared.engine.dead ? shared.engine : null);
  const engine = running();
  if (engine) return engine;
  const parts = await load(info);
  const other = running(); // started by the other user of it meanwhile
  if (other) return other;
  shared?.engine.replaced();
  shared = { key, engine: start(parts) };
  return shared.engine;
}
