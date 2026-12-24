/** The page's side of the wake word thread (worker.ts). One for the whole page, started when first used. */
import type { WakewordHead } from "../protocol/types.ts";
import type { WakeEvent } from "./pipeline.ts";
import type { Result, Trained, TrainRecording } from "./train.ts";

type Ask =
  | { type: "known"; ids: string[] }
  | { type: "analyse"; recording: TrainRecording }
  | { type: "forget"; id: string | null }
  | { type: "train"; ids: string[]; threshold: number; head: WakewordHead | null }
  | { type: "evaluate"; ids: string[]; head: WakewordHead | null };

export type ToWorker =
  | { type: "listen"; session: number; port: MessagePort; head: WakewordHead | null; withCommand: boolean }
  | { type: "head"; head: WakewordHead | null }
  | { type: "finish" }
  | { type: "stop" }
  | { type: "ask"; n: number; ask: Ask };

export type FromWorker =
  | { type: "wake"; session: number; event: WakeEvent }
  | { type: "failed"; message: string }
  | { type: "answer"; n: number; value?: unknown; error?: string };

export type Listening = {
  /** Where the microphone sends its steps. */
  port: MessagePort;
  setHead(head: WakewordHead | null): void;
  finish(): void;
  stop(): void;
};

export class WakeEngine {
  private readonly worker: Worker;
  private readonly asked = new Map<number, { resolve(v: unknown): void; reject(e: Error): void }>();
  private n = 0;
  private session = 0;
  private onWake: { event(e: WakeEvent): void; failed(message: string): void } | null = null;

  constructor(worker = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" })) {
    this.worker = worker;
    worker.onmessage = ({ data: m }: MessageEvent<FromWorker>) => {
      if (m.type === "wake") {
        if (m.session === this.session) this.onWake?.event(m.event);
      } else if (m.type === "failed") this.onWake?.failed(m.message);
      else {
        const a = this.asked.get(m.n);
        this.asked.delete(m.n);
        if (m.error === undefined) a?.resolve(m.value);
        else a?.reject(new Error(m.error));
      }
    };
    // The script itself did not load.
    worker.onerror = () => this.broken("the wake word thread did not start");
  }

  private broken(message: string): void {
    this.onWake?.failed(message);
    for (const a of this.asked.values()) a.reject(new Error(message));
    this.asked.clear();
  }

  private post(m: ToWorker, transfer: Transferable[] = []): void {
    this.worker.postMessage(m, transfer);
  }

  /** One at a time: a new one replaces the last. */
  listen(o: { head: WakewordHead | null; withCommand: boolean; onEvent(e: WakeEvent): void; onFailed(message: string): void }): Listening {
    const session = ++this.session;
    const { port1, port2 } = new MessageChannel();
    this.onWake = { event: o.onEvent, failed: o.onFailed };
    this.post({ type: "listen", session, port: port2, head: o.head, withCommand: o.withCommand }, [port2]);
    const mine = (act: () => void) => () => {
      if (this.session === session) act();
    };
    return {
      port: port1,
      setHead: (head) => mine(() => this.post({ type: "head", head }))(),
      finish: mine(() => this.post({ type: "finish" })),
      stop: mine(() => {
        this.session++;
        this.onWake = null;
        this.post({ type: "stop" });
      }),
    };
  }

  private ask<T>(ask: Ask, transfer: Transferable[] = []): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const n = ++this.n;
      this.asked.set(n, { resolve: resolve as (v: unknown) => void, reject });
      this.post({ type: "ask", n, ask }, transfer);
    });
  }

  /** Which of these recordings need no `analyse` any more. */
  known = (ids: string[]) => this.ask<string[]>({ type: "known", ids });
  /** Takes the samples over. */
  analyse = (recording: TrainRecording) => this.ask<null>({ type: "analyse", recording }, [recording.pcm.buffer]);
  /** `null`: all. */
  forget = (id: string | null) => this.ask<null>({ type: "forget", id });
  /** With the analysed recordings; `head`: the stored one, for the comparison. */
  train = (ids: string[], threshold: number, head: WakewordHead | null) => this.ask<Trained>({ type: "train", ids, threshold, head });
  evaluate = (ids: string[], head: WakewordHead | null) => this.ask<Result>({ type: "evaluate", ids, head });
}

let shared: WakeEngine | null = null;
export const wakeEngine = (): WakeEngine => (shared ??= new WakeEngine());
