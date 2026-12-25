/**
 * The wake word models (wakeword/README.md) with ONNX Runtime: sound -> mel frames -> speech embeddings -> `z`, the
 * input of the head. `analyse` takes a whole recording, `WakeStream` 80 ms at a time. Samples are floats in the
 * int16 range at 16 kHz.
 */
import type { InferenceSession, Tensor } from "onnxruntime-common";
import type { ModelInfo } from "./head.ts";

/** The part of onnxruntime-web used here; the tests load it in Node. */
export type Ort = {
  InferenceSession: { create(model: Uint8Array, options?: InferenceSession.SessionOptions): Promise<InferenceSession> };
  Tensor: new (type: "float32", data: Float32Array, dims: number[]) => Tensor;
};

export type ModelFiles = { mel: Uint8Array; embedding: Uint8Array; head: Uint8Array; info: ModelInfo; negatives: Int8Array };

/** Samples of one step (80 ms). */
export const STEP = 1280;
const MEL_BINS = 32;
/** Mel frames per step (10 ms each) and per embedding. */
const MEL_STEP = 8;
const MEL_WINDOW = 76;
const EMBEDDING = 96;
/** Extra samples in front of a step, so its mel frames are those of the whole recording. */
const MEL_CONTEXT = 480;
/** Longest piece given to the mel model at once (10 s), so a long recording needs no large memory. */
const MEL_CHUNK_STEPS = 125;
const BATCH = 32;

/** The phrase model itself does not run: trying again does not help, only another model does. */
export class UnusableModel extends Error {}

export class WakeModel {
  readonly info: ModelInfo;
  readonly negatives: Int8Array;
  private readonly ort: Ort;
  private readonly sessions: { mel: InferenceSession; embedding: InferenceSession; head: InferenceSession };
  private primed: { mel: Float32Array; features: Float32Array } | null = null;

  private constructor(ort: Ort, files: ModelFiles, sessions: WakeModel["sessions"]) {
    this.ort = ort;
    this.info = files.info;
    this.negatives = files.negatives;
    this.sessions = sessions;
  }

  static async load(ort: Ort, files: ModelFiles): Promise<WakeModel> {
    const open = (model: Uint8Array) => ort.InferenceSession.create(model, { executionProviders: ["wasm"] });
    // One after another: the runtime starts with the first.
    const mel = await open(files.mel);
    const embedding = await open(files.embedding);
    const head = await open(files.head).catch((err: unknown) => {
      throw new UnusableModel(`the wake word model does not load: ${String(err)}`);
    });
    const model = new WakeModel(ort, files, { mel, embedding, head });
    // Silence scored once, before anybody opens a microphone for it.
    const { features } = await model.quiet();
    const z = await model.run(head, features, [1, files.info.frames, EMBEDDING]).catch((err: unknown) => {
      throw new UnusableModel(`the wake word model does not run: ${String(err)}`);
    });
    if (z.length !== files.info.dim || !z.every(Number.isFinite)) throw new UnusableModel("the wake word model gives no usable values");
    return model;
  }

  private async run(session: InferenceSession, data: Float32Array, dims: number[]): Promise<Float32Array> {
    const input = new this.ort.Tensor("float32", data, dims);
    const out = (await session.run({ [session.inputNames[0]]: input }))[session.outputNames[0]];
    const result = Float32Array.from(out.data as Float32Array);
    out.dispose();
    input.dispose();
    return result;
  }

  /** Mel frames of `pcm`, one after another in one array. */
  async mel(pcm: Float32Array): Promise<Float32Array> {
    const y = await this.run(this.sessions.mel, pcm, [1, pcm.length]);
    for (let i = 0; i < y.length; i++) y[i] = y[i] / 10 + 2;
    return y;
  }

  /** One embedding per `MEL_STEP` frames. */
  async embed(mel: Float32Array): Promise<Float32Array> {
    const size = MEL_WINDOW * MEL_BINS;
    const n = Math.max(0, Math.floor((mel.length / MEL_BINS - MEL_WINDOW) / MEL_STEP) + 1);
    const out = new Float32Array(n * EMBEDDING);
    for (let i = 0; i < n; i += BATCH) {
      const b = Math.min(BATCH, n - i);
      const x = new Float32Array(b * size);
      for (let j = 0; j < b; j++) {
        const at = (i + j) * MEL_STEP * MEL_BINS;
        x.set(mel.subarray(at, at + size), j * size);
      }
      out.set(await this.run(this.sessions.embedding, x, [b, MEL_WINDOW, MEL_BINS, 1]), i * EMBEDDING);
    }
    return out;
  }

  /** One `z` per window of `frames` embeddings. */
  async z(features: Float32Array): Promise<Float32Array> {
    const { frames, dim } = this.info;
    const size = frames * EMBEDDING;
    const n = Math.max(0, features.length / EMBEDDING - frames + 1);
    const out = new Float32Array(n * dim);
    for (let i = 0; i < n; i += BATCH) {
      const b = Math.min(BATCH, n - i);
      const x = new Float32Array(b * size);
      for (let j = 0; j < b; j++) x.set(features.subarray((i + j) * EMBEDDING, (i + j) * EMBEDDING + size), j * size);
      out.set(await this.run(this.sessions.head, x, [b, frames, EMBEDDING]), i * dim);
    }
    return out;
  }

  /** Every `z` of a recording (`info.dim` values each); none for one shorter than a window (2 s). */
  async analyse(pcm: Float32Array): Promise<Float32Array> {
    const parts: Float32Array[] = [];
    const chunk = MEL_CHUNK_STEPS * STEP;
    // Frames of 512 samples every 160: a piece of N steps and the 352 samples behind it have 8 N frames.
    for (let at = 0; at + 512 <= pcm.length; at += chunk) parts.push(await this.mel(pcm.subarray(at, Math.min(pcm.length, at + chunk + 352))));
    return this.z(await this.embed(concat(parts)));
  }

  /** What the rings of a stream hold after two seconds of a quiet room, so it can hear from its first step on. */
  async quiet(): Promise<{ mel: Float32Array; features: Float32Array }> {
    if (!this.primed) {
      const mel = await this.mel(noise((this.info.frames + 12) * STEP, 20));
      const features = await this.embed(mel);
      this.primed = { mel: mel.slice(-MEL_WINDOW * MEL_BINS), features: features.slice(-this.info.frames * EMBEDDING) };
    }
    return { mel: this.primed.mel.slice(), features: this.primed.features.slice() };
  }
}

/** The running input of a listener. */
export class WakeStream {
  private readonly model: WakeModel;
  private readonly tail = new Float32Array(MEL_CONTEXT);
  private readonly mel: Float32Array;
  private readonly features: Float32Array;

  private constructor(model: WakeModel, rings: { mel: Float32Array; features: Float32Array }) {
    this.model = model;
    this.mel = rings.mel;
    this.features = rings.features;
  }

  static async start(model: WakeModel): Promise<WakeStream> {
    return new WakeStream(model, await model.quiet());
  }

  /** The `z` of the last two seconds after these `STEP` samples. */
  async push(step: Float32Array): Promise<Float32Array> {
    const x = new Float32Array(MEL_CONTEXT + STEP);
    x.set(this.tail);
    x.set(step, MEL_CONTEXT);
    this.tail.set(x.subarray(STEP));
    shiftIn(this.mel, await this.model.mel(x));
    shiftIn(this.features, await this.model.embed(this.mel));
    return this.model.z(this.features);
  }
}

function shiftIn(ring: Float32Array, next: Float32Array): void {
  ring.copyWithin(0, next.length);
  ring.set(next, ring.length - next.length);
}

export function concat(parts: readonly Float32Array[]): Float32Array<ArrayBuffer> {
  const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** White noise, the same on every call with the same seed. */
export function noise(length: number, amplitude: number, seed = 1): Float32Array<ArrayBuffer> {
  const out = new Float32Array(length);
  let s = seed >>> 0 || 1;
  for (let i = 0; i < length; i++) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    out[i] = (s / 0xffffffff - 0.5) * 2 * amplitude;
  }
  return out;
}
