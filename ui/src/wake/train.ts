/**
 * The personal head (docs/20): the model's last layer, trained again with the user's recordings. Logistic regression
 * on `z`, started at the model's own head and pulled towards it, so a few recordings shift it but cannot break it.
 * Everything runs in the page in seconds.
 */
import type { WakewordKind } from "../protocol/types.ts";
import { baseHead, heardAt, logit, sigmoid, type Head } from "./head.ts";
import { concat, noise, STEP, type WakeModel } from "./model.ts";
import { RATE } from "./wav.ts";

export type TrainRecording = { id: string; kind: WakewordKind; pcm: Float32Array };

/** What one recording gives: the `z` of every step, and for a phrase the ones to learn as "heard". */
export type Analysed = { id: string; kind: WakewordKind; seconds: number; z: Float32Array; positives: Float32Array[] };

/** Quiet around a recording: a window is 2 s, a recording may be shorter. */
const BEFORE = 24 * STEP;
const AFTER = 10 * STEP;
/** The noise mixes and peak levels (int16) a phrase is learned with besides as it is. */
const VARIANTS = [
  { peak: 20_000, snrDb: 25 },
  { peak: 6_000, snrDb: 12 },
  { peak: 1_500, snrDb: 18 },
];

const rms = (x: Float32Array): number => Math.sqrt(x.reduce((s, v) => s + v * v, 0) / Math.max(1, x.length));
const peak = (x: Float32Array): number => x.reduce((m, v) => Math.max(m, Math.abs(v)), 0);

/** Noise like a room or a fan: more of it in the low tones. */
function roomNoise(length: number, level: number, seed: number): Float32Array {
  const out = noise(length, 1, seed);
  let low = 0;
  for (let i = 0; i < length; i++) {
    low = 0.97 * low + 0.03 * out[i];
    out[i] = 0.3 * out[i] + 6 * low;
  }
  const scale = level / (rms(out) + 1e-9);
  return out.map((v) => v * scale);
}

function padded(pcm: Float32Array): Float32Array {
  // Near silence, as loud as the recording's own quietest moments would be.
  return concat([noise(BEFORE, 12, 5), pcm, noise(AFTER, 12, 6)]);
}

const row = (z: Float32Array, i: number, dim: number): Float32Array => z.slice(i * dim, (i + 1) * dim);

function bestStep(z: Float32Array, dim: number, head: Head): number {
  let best = 0;
  let max = -Infinity;
  for (let i = 0; i * dim < z.length; i++) {
    const l = logit(z, head, i * dim);
    if (l > max) [best, max] = [i, l];
  }
  return best;
}

export async function analyse(model: WakeModel, r: TrainRecording): Promise<Analysed> {
  const { dim } = model.info;
  const base = baseHead(model.info);
  const x = padded(r.pcm);
  const z = await model.analyse(x);
  const out: Analysed = { id: r.id, kind: r.kind, seconds: r.pcm.length / RATE, z, positives: [] };
  if (r.kind === "other") return out;
  const steps = z.length / dim;
  const best = bestStep(z, dim, base);
  for (const i of [best - 1, best, best + 1]) if (i >= 0 && i < steps) out.positives.push(row(z, i, dim));
  // Louder, quieter and noisier, only around the phrase.
  const end = best * STEP + 2 * RATE;
  const part = x.slice(Math.max(0, end - 2.6 * RATE), end + 0.4 * RATE);
  let seed = 11;
  for (const v of VARIANTS) {
    const hiss = roomNoise(part.length, rms(part) * 10 ** (-v.snrDb / 20), seed++);
    const mix = part.map((s, i) => s + hiss[i]);
    const gain = v.peak / (peak(mix) + 1);
    const zv = await model.analyse(mix.map((s) => s * gain));
    const b = bestStep(zv, dim, base);
    for (const i of [b, b + 1]) if (i * dim < zv.length) out.positives.push(row(zv, i, dim));
  }
  return out;
}

/** How strongly the head is held at the model's own; small because `z` is between -1 and 1. */
const PULL = 0.003;
const ROUNDS = 400;
const RATE_OF_CHANGE = 0.02;

/**
 * Phrases count as much together as the training bank, the user's other recordings half as much. Afterwards the bias
 * is lowered until the head is above `threshold` on what is not the phrase no more often than the model's own: else
 * most of the learning would be a lower bar, more of everything heard, instead of a better ear for this voice.
 */
export function fit(model: WakeModel, recordings: readonly Analysed[], threshold: number): Pick<Head, "weights" | "bias"> {
  const { dim } = model.info;
  const base = baseHead(model.info);
  const groups: { y: number; weight: number; x: Float32Array; n: number }[] = [];
  const phrases = recordings.filter((r) => r.kind === "phrase" && r.positives.length > 0);
  // Every recording counts the same, whatever it gave.
  for (const r of phrases) groups.push({ y: 1, weight: 1 / phrases.length, x: concat(r.positives), n: r.positives.length });
  groups.push({ y: 0, weight: 1, x: Float32Array.from(model.negatives, (v) => v / 127), n: model.info.negatives });
  const others = recordings.filter((r) => r.kind === "other");
  const steps = others.reduce((n, r) => n + r.z.length / dim, 0);
  if (steps > 0) groups.push({ y: 0, weight: 0.5, x: concat(others.map((r) => r.z)), n: steps });

  const start = Float64Array.from([...base.weights, base.bias]);
  const w = start.slice();
  const m = new Float64Array(dim + 1);
  const v = new Float64Array(dim + 1);
  for (let round = 1; round <= ROUNDS; round++) {
    const g = new Float64Array(dim + 1);
    for (let i = 0; i <= dim; i++) g[i] = 2 * PULL * (w[i] - start[i]);
    for (const { y, weight, x, n } of groups) {
      for (let j = 0; j < n; j++) {
        const at = j * dim;
        let l = w[dim];
        for (let i = 0; i < dim; i++) l += x[at + i] * w[i];
        const e = ((sigmoid(l) - y) * weight) / n;
        for (let i = 0; i < dim; i++) g[i] += e * x[at + i];
        g[dim] += e;
      }
    }
    // Adam: no step size to tune for a new model.
    for (let i = 0; i <= dim; i++) {
      m[i] = 0.9 * m[i] + 0.1 * g[i];
      v[i] = 0.999 * v[i] + 0.001 * g[i] * g[i];
      w[i] -= (RATE_OF_CHANGE * (m[i] / (1 - 0.9 ** round))) / (Math.sqrt(v[i] / (1 - 0.999 ** round)) + 1e-9);
    }
  }
  const learned = { weights: [...w.slice(0, dim)].map((x) => Number(x.toFixed(6))), bias: w[dim] };
  const bar = Math.log(threshold / (1 - threshold));
  /** How far above the bar each row of what is not the phrase is, highest first. */
  const above = (head: Pick<Head, "weights" | "bias">) =>
    groups
      .filter((g) => g.y === 0)
      .flatMap((g) => Array.from({ length: g.n }, (_, j) => logit(g.x, head, j * dim) - bar))
      .sort((a, b) => b - a);
  const allowed = above(base).filter((l) => l >= 0).length;
  const excess = above(learned)[allowed] ?? -1;
  return { ...learned, bias: Number((learned.bias - Math.max(0, excess + 0.001)).toFixed(6)) };
}

/** Of the phrase recordings how many are heard; how often the others wake it, and in how many seconds of them. */
export type Result = { phrases: number; heard: number; otherSeconds: number; falseAlarms: number };

export function evaluate(model: WakeModel, recordings: readonly Analysed[], headFor: (r: Analysed) => Head): Result {
  const { dim } = model.info;
  const out: Result = { phrases: 0, heard: 0, otherSeconds: 0, falseAlarms: 0 };
  for (const r of recordings) {
    const head = headFor(r);
    const scores = Array.from({ length: r.z.length / dim }, (_, i) => sigmoid(logit(r.z, head, i * dim)));
    const times = heardAt(scores, head.threshold).length;
    if (r.kind === "phrase") {
      out.phrases++;
      if (times > 0) out.heard++;
    } else {
      out.otherSeconds += r.seconds;
      out.falseAlarms += times;
    }
  }
  return out;
}

const FOLDS = 5;

export type Trained = { weights: number[]; bias: number; before: Result; after: Result };

/**
 * `after` is measured honestly: each recording by a head trained without it (5 parts), since a recording that was
 * learned is always recognised. The head returned has learned them all.
 */
export function train(model: WakeModel, recordings: readonly Analysed[], threshold: number, current: Head): Trained {
  const fold = new Map<Analysed, number>();
  for (const kind of ["phrase", "other"] as const) recordings.filter((r) => r.kind === kind).forEach((r, i) => fold.set(r, i % FOLDS));
  const heads: Head[] = [];
  for (let f = 0; f < FOLDS; f++) heads.push({ ...fit(model, recordings.filter((r) => fold.get(r) !== f), threshold), threshold });
  return {
    ...fit(model, recordings, threshold),
    before: evaluate(model, recordings, () => current),
    after: evaluate(model, recordings, (r) => heads[fold.get(r) as number]),
  };
}
