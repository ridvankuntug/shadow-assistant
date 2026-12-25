/**
 * The "Hey Shadow" section of the settings (T42, docs/20) without its drawing (ui/WakeSection.tsx): the recordings
 * the Core keeps, training the personal head with them, the sensitivity and the live trial. One thing at a time.
 */
import { WakewordRequestError, type AssistantController } from "../assistant/controller.ts";
import { base64ToBytes, bytesToBase64 } from "../platform/base64.ts";
import type { WakewordHead, WakewordKind, WakewordModel, WakewordRecording } from "../protocol/types.ts";
import type { Capture } from "./capture.ts";
import type { Listening, WakeEngine } from "./engine.ts";
import { baseHead, fits } from "./head.ts";
import { concat } from "./model.ts";
import type { Result } from "./train.ts";
import { decodeWav, encodeWav, RATE } from "./wav.ts";

export type StudioTools = {
  engine(model: WakewordModel): Promise<Pick<WakeEngine, "listen" | "known" | "analyse" | "train">>;
  openCapture(to: MessagePort, onEnded: () => void): Promise<Capture>;
  decodeFile(file: Blob): Promise<Float32Array<ArrayBuffer>>;
};

type Deps = {
  api: AssistantController["wakeword"];
  /** The stored head as the Core last told it. */
  head(): WakewordHead | null;
  /** The model installed on the Core; null: none, then only the recordings can be listened to and deleted. */
  model(): WakewordModel | null;
  load(): Promise<StudioTools>;
  /** The page is in front. */
  visible(): boolean;
  /** Android: asks for the microphone permission (the user just pressed a button that needs it). */
  askPermission?(): Promise<void>;
  play(clip: { mime: string; data: string }): Promise<void>;
  stopPlaying(): void;
};

export type StudioWork =
  | { type: "record"; kind: WakewordKind; startedAt: number }
  | { type: "save" }
  | { type: "upload"; done: number; total: number }
  | { type: "train"; done: number; total: number }
  | { type: "try"; score: number; heard: number }
  | { type: "play"; recordingId: string }
  | { type: "change" };

/** What went wrong or happened, worded in ui/strings.ts (`wakeMessageText`). */
export type StudioMessage =
  | { type: "error"; code: string }
  | { type: "uploaded"; added: number; unreadable: string[]; asOther: string[] }
  | { type: "trained"; before: Result; after: Result };

export type StudioState = {
  recordings: WakewordRecording[] | null;
  work: StudioWork | null;
  message: StudioMessage | null;
};

/** One "Hey Shadow" with room around it. */
export const PHRASE_MS = 2_500;
/** Something else, unless ended before. */
export const OTHER_MS = 60_000;
/** "Dene" ends by itself: the microphone must not stay open because it was forgotten. */
export const TRIAL_MS = 60_000;
/** An upload longer than this is no example of the phrase but a conversation: it counts as "not the phrase". */
export const LONGEST_PHRASE_S = 20;
/** The Core takes at most three minutes in one recording. */
const PIECE = 170 * RATE;
const SHORTEST = 0.3 * RATE;
/** Fewer examples of the phrase say little about a voice. */
export const FEWEST_PHRASES = 3;

export class WakeStudio {
  private readonly deps: Deps;
  private readonly listeners = new Set<() => void>();
  private state: StudioState = { recordings: null, work: null, message: null };
  /** Ends the running recording: `kept`, or thrown away with a reason. */
  private endRecording: ((why: "kept" | "closed" | "failed") => void) | null = null;
  private trialTimer: ReturnType<typeof setTimeout> | undefined;
  private trial: { listening: Listening; capture?: Capture } | null = null;
  private closed = false;

  constructor(deps: Deps) {
    this.deps = deps;
  }

  getState = (): StudioState => this.state;
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private set(patch: Partial<StudioState>): void {
    this.state = { ...this.state, ...patch };
    for (const l of [...this.listeners]) l();
  }

  /** Runs `body` as the one thing going on; its error becomes the message. */
  private async run(work: StudioWork, body: () => Promise<StudioMessage | null | void>): Promise<void> {
    if (this.state.work || this.closed) return;
    this.set({ work, message: null });
    let message: StudioMessage | null;
    try {
      message = (await body()) ?? null;
    } catch (err) {
      message = { type: "error", code: errorCode(err) };
    }
    this.set({ work: null, message });
  }

  /** The section is shown (again after a reconnect). */
  async open(): Promise<void> {
    this.closed = false;
    try {
      this.set({ recordings: (await this.deps.api.list()).recordings });
    } catch (err) {
      this.set({ message: { type: "error", code: errorCode(err) } });
    }
  }

  /** The section is gone: no microphone and no sound stays on. */
  close(): void {
    this.closed = true;
    this.hide();
    if (this.state.work?.type === "play") this.deps.stopPlaying();
  }

  /** The page went to the background: the microphone is closed at once, a half recording is not kept. */
  hide(): void {
    this.endRecording?.("closed");
    this.stopTrial();
  }

  private async microphone(tools: StudioTools, port: MessagePort, onEnded: () => void): Promise<Capture> {
    let capture: Capture;
    try {
      capture = await tools.openCapture(port, onEnded);
    } catch (err) {
      if (!this.deps.askPermission || !isRefused(err)) throw err;
      await this.deps.askPermission();
      capture = await tools.openCapture(port, onEnded);
    }
    if (!this.closed && this.deps.visible()) return capture;
    capture.stop();
    throw new DOMException("closed", "AbortError");
  }

  record(kind: WakewordKind): Promise<void> {
    return this.run({ type: "save" }, async () => {
      const tools = await this.deps.load();
      const { port1, port2 } = new MessageChannel();
      const steps: Float32Array[] = [];
      const limit = ((kind === "phrase" ? PHRASE_MS : OTHER_MS) / 1000) * RATE;
      const recorded = new Promise<"kept" | "closed" | "failed">((resolve) => {
        this.endRecording = resolve;
        port1.onmessage = (e: MessageEvent<Float32Array>) => {
          // From the first sound on: opening the microphone takes a moment.
          if (steps.length === 0) this.set({ work: { type: "record", kind, startedAt: Date.now() } });
          steps.push(e.data);
          if (steps.length * e.data.length >= limit) resolve("kept");
        };
      });
      let why: Awaited<typeof recorded>;
      try {
        const capture = await this.microphone(tools, port2, () => this.endRecording?.("failed"));
        why = await recorded;
        capture.stop();
      } finally {
        this.endRecording = null;
        port1.close();
      }
      if (why === "failed") return { type: "error", code: "no_microphone" };
      if (why === "closed" || steps.length === 0) return;
      this.set({ work: { type: "save" } });
      await this.add(kind, concat(steps));
    });
  }

  /** Ends a running recording; what was recorded is kept. */
  finishRecording(): void {
    this.endRecording?.("kept");
  }

  private async add(kind: WakewordKind, pcm: Float32Array): Promise<void> {
    this.set({ recordings: (await this.deps.api.add(kind, bytesToBase64(encodeWav(pcm)))).recordings });
  }

  upload(files: readonly File[], kind: WakewordKind): Promise<void> {
    return this.run({ type: "upload", done: 0, total: files.length }, async () => {
      const tools = await this.deps.load();
      const unreadable: string[] = [];
      const asOther: string[] = [];
      let added = 0;
      for (const [i, file] of files.entries()) {
        this.set({ work: { type: "upload", done: i, total: files.length } });
        let pcm: Float32Array;
        try {
          pcm = await tools.decodeFile(file);
        } catch {
          unreadable.push(file.name);
          continue;
        }
        if (pcm.length < SHORTEST) {
          unreadable.push(file.name);
          continue;
        }
        const long = kind === "phrase" && pcm.length > LONGEST_PHRASE_S * RATE;
        if (long) asOther.push(file.name);
        for (let at = 0; at + SHORTEST <= pcm.length; at += PIECE) await this.add(long ? "other" : kind, pcm.slice(at, at + PIECE));
        added++;
      }
      return { type: "uploaded", added, unreadable, asOther };
    });
  }

  play(recordingId: string): Promise<void> {
    return this.run({ type: "play", recordingId }, async () => {
      const { mime, data } = await this.deps.api.get(recordingId);
      if (!this.closed && this.state.work) await this.deps.play({ mime, data });
    });
  }

  stopPlaying(): void {
    this.deps.stopPlaying();
  }

  remove(recordingId: string): Promise<void> {
    return this.run({ type: "change" }, async () => {
      this.set({ recordings: (await this.deps.api.remove(recordingId)).recordings });
    });
  }

  clear(): Promise<void> {
    return this.run({ type: "change" }, async () => {
      this.set({ recordings: (await this.deps.api.clear()).recordings });
    });
  }

  /** Back to the model's own head; the recordings stay. */
  forgetHead(): Promise<void> {
    return this.run({ type: "change" }, async () => {
      await this.deps.api.setHead(null);
    });
  }

  /** The threshold in use: the stored one if it belongs to this model. */
  threshold(): number {
    const model = this.deps.model();
    const head = this.deps.head();
    return !model ? 0.5 : fits(model, head) ? head.threshold : baseHead(model).threshold;
  }

  setWhileSpeaking(on: boolean): Promise<void> {
    return this.run({ type: "change" }, async () => {
      await this.deps.api.setWhileSpeaking(on);
    });
  }

  setThreshold(threshold: number): Promise<void> {
    const model = this.deps.model();
    if (!model || threshold === this.threshold()) return Promise.resolve();
    return this.run({ type: "change" }, async () => {
      const head = this.deps.head();
      await this.deps.api.setHead(
        fits(model, head) ? { ...head, threshold } : { ...asStored(model, baseHead(model)), threshold, recordings: 0 },
      );
    });
  }

  train(): Promise<void> {
    const recordings = this.state.recordings ?? [];
    const model = this.deps.model();
    if (!model) return Promise.resolve();
    return this.run({ type: "train", done: 0, total: recordings.length }, async () => {
      const tools = await this.deps.load();
      const engine = await tools.engine(model);
      // What another device added meanwhile counts too.
      const all = (await this.deps.api.list()).recordings;
      this.set({ recordings: all });
      const known = new Set(await engine.known(all.map((r) => r.recordingId)));
      const used: string[] = [];
      for (const [i, r] of all.entries()) {
        this.set({ work: { type: "train", done: i, total: all.length } });
        if (!known.has(r.recordingId)) {
          let data: string;
          try {
            ({ data } = await this.deps.api.get(r.recordingId));
          } catch (err) {
            if (errorCode(err) === "unknown_item") continue; // deleted on another device just now
            throw err;
          }
          await engine.analyse({ id: r.recordingId, kind: r.kind, pcm: decodeWav(base64ToBytes(data)) });
        }
        used.push(r.recordingId);
        if (this.closed) return;
      }
      this.set({ work: { type: "train", done: all.length, total: all.length } });
      const threshold = this.threshold();
      const { weights, bias, before, after } = await engine.train(used, threshold, this.deps.head());
      if (this.closed) return;
      await this.deps.api.setHead({ ...asStored(model, { weights, bias, threshold }), recordings: used.length });
      return { type: "trained", before, after };
    });
  }

  /** "Dene": the live score until `stopTrial`. */
  async startTrial(): Promise<void> {
    const model = this.deps.model();
    if (this.state.work || this.closed || !model) return;
    const work = { type: "try", score: 0, heard: 0 } as const;
    this.set({ work, message: null });
    try {
      const tools = await this.deps.load();
      const engine = await tools.engine(model);
      if (this.closed || this.state.work !== work) return;
      const listening = engine.listen({
        head: this.deps.head(),
        withCommand: false,
        onEvent: (e) => {
          const w = this.state.work;
          if (w?.type !== "try") return;
          if (e.type === "score") this.set({ work: { ...w, score: e.score } });
          else if (e.type === "heard") this.set({ work: { ...w, heard: w.heard + 1 } });
        },
        onFailed: () => this.endTrial("failed"),
      });
      const trial: { listening: Listening; capture?: Capture } = { listening };
      this.trial = trial;
      this.trialTimer = setTimeout(() => this.endTrial(null), TRIAL_MS);
      await listening.ready;
      if (this.trial !== trial) return;
      const capture = await this.microphone(tools, listening.port, () => {
        if (this.trial === trial) this.endTrial("no_microphone");
      });
      if (this.trial === trial) trial.capture = capture;
      else capture.stop();
    } catch (err) {
      this.endTrial(errorCode(err)); // nothing when it was ended already
    }
  }

  stopTrial(): void {
    if (this.state.work?.type === "try") this.endTrial(null);
  }

  private endTrial(code: string | null): void {
    const trial = this.trial;
    this.trial = null;
    clearTimeout(this.trialTimer);
    trial?.capture?.stop();
    trial?.listening.stop();
    if (this.state.work?.type === "try") this.set({ work: null, message: code === null || code === "closed" ? null : { type: "error", code } });
  }
}

const asStored = (model: WakewordModel, head: Pick<WakewordHead, "weights" | "bias" | "threshold">): Omit<WakewordHead, "recordings"> => ({
  version: model.version,
  sha256: model.sha256,
  weights: head.weights,
  bias: head.bias,
  threshold: head.threshold,
  trainedAt: new Date().toISOString(),
});

const isRefused = (err: unknown): boolean => err instanceof DOMException && err.name === "NotAllowedError";

function errorCode(err: unknown): string {
  if (err instanceof WakewordRequestError) return err.code === "bad_request" && /room/.test(err.message) ? "full" : err.code;
  if (err instanceof DOMException && err.name === "AbortError") return "closed";
  if (isRefused(err) || (err as { code?: unknown } | null)?.code === "permission_denied") return "no_permission";
  return "failed";
}
