/** The last layer of the wake word model (wakeword/README.md): scoring, the personal head, and when it counts as heard. */
import type { WakewordHead } from "../protocol/types.ts";

/** `wakeword/model/hey_shadow.json`. Every number comes from there: the model is replaced without a code change. */
export type ModelInfo = {
  version: string;
  sha256: string;
  dim: number;
  frames: number;
  weights: number[];
  bias: number;
  negatives: number;
  threshold?: number;
};

export type Head = Pick<WakewordHead, "weights" | "bias" | "threshold">;

const DEFAULT_THRESHOLD = 0.5;
/** Steps in a row at or above the threshold. */
export const HEARD_STEPS = 2;
/** After it was heard: 25 steps of 80 ms. */
export const REST_STEPS = 25;

export const baseHead = (m: ModelInfo): Head => ({ weights: m.weights, bias: m.bias, threshold: m.threshold ?? DEFAULT_THRESHOLD });

/** Whether a stored head was made for this model. */
export const fits = (m: ModelInfo, head: WakewordHead | null | undefined): head is WakewordHead =>
  !!head && head.version === m.version && head.sha256 === m.sha256 && head.weights.length === m.dim;

export const headInUse = (m: ModelInfo, stored: WakewordHead | null | undefined): Head => (fits(m, stored) ? stored : baseHead(m));

export function logit(z: Float32Array, head: Pick<Head, "weights" | "bias">, at = 0): number {
  let s = head.bias;
  for (let i = 0; i < head.weights.length; i++) s += z[at + i] * head.weights[i];
  return s;
}

export const sigmoid = (x: number): number => 1 / (1 + Math.exp(-x));

/** Fed with one score per step; true at the step where the phrase counts as heard. */
export class Detector {
  threshold: number;
  private run = 0;
  private rest = 0;
  constructor(threshold: number) {
    this.threshold = threshold;
  }

  push(score: number): boolean {
    if (this.rest > 0) {
      this.rest--;
      return false;
    }
    this.run = score >= this.threshold ? this.run + 1 : 0;
    if (this.run < HEARD_STEPS) return false;
    this.run = 0;
    this.rest = REST_STEPS;
    return true;
  }
}

/** The steps of a whole recording at which it is heard. */
export function heardAt(scores: ArrayLike<number>, threshold: number): number[] {
  const d = new Detector(threshold);
  const out: number[] = [];
  for (let i = 0; i < scores.length; i++) if (d.push(scores[i])) out.push(i);
  return out;
}
