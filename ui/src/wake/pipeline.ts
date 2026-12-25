/** One listener without a microphone: sound in, "heard" and the command out. Steps are handled one after another. */
import { Command, Loudness } from "./command.ts";
import { Detector, logit, sigmoid, type Head } from "./head.ts";
import { concat, STEP, WakeStream, type WakeModel } from "./model.ts";

export type WakeEvent =
  | { type: "score"; score: number }
  | { type: "heard" }
  /** Said after it, or `null`: nothing. */
  | { type: "command"; pcm: Float32Array<ArrayBuffer> | null };

export class WakePipeline {
  private readonly model: WakeModel;
  private readonly emit: (e: WakeEvent) => void;
  /** Also what follows the phrase (else only the scores and "heard"). */
  private readonly withCommand: boolean;
  private head: Head;
  private readonly detector: Detector;
  /** Shadow speaks now, so its own voice may be in what follows the phrase. */
  speaking = false;
  private loudness = new Loudness();
  private stream: WakeStream | null = null;
  private command: Command | null = null;
  private rest: Float32Array = new Float32Array(0);

  constructor(model: WakeModel, head: Head, withCommand: boolean, emit: (e: WakeEvent) => void) {
    this.model = model;
    this.head = head;
    this.detector = new Detector(head.threshold);
    this.withCommand = withCommand;
    this.emit = emit;
  }

  setHead(head: Head): void {
    this.head = head;
    this.detector.threshold = head.threshold;
  }

  /** The user ended the command by hand. */
  finish(): void {
    if (this.command) this.end(this.command.finish());
  }

  async push(pcm: Float32Array): Promise<void> {
    let x: Float32Array = this.rest.length > 0 ? concat([this.rest, pcm]) : pcm;
    for (; x.length >= STEP; x = x.subarray(STEP)) await this.step(x.slice(0, STEP));
    this.rest = x.slice();
  }

  private async step(pcm: Float32Array): Promise<void> {
    const speech = this.loudness.push(pcm);
    if (this.command) {
      const state = this.command.push(pcm, speech);
      if (state !== "recording") this.end(state);
      return;
    }
    this.stream ??= await WakeStream.start(this.model);
    const z = await this.stream.push(pcm);
    const score = sigmoid(logit(z, this.head));
    this.emit({ type: "score", score });
    if (!this.detector.push(score)) return;
    if (this.withCommand) this.command = new Command(this.speaking);
    this.emit({ type: "heard" });
  }

  private end(state: "done" | "nothing"): void {
    const pcm = state === "done" ? (this.command?.pcm() ?? null) : null;
    this.command = null;
    // The phrase is two commands ago: listen as if just started.
    this.stream = null;
    this.emit({ type: "command", pcm });
  }
}
