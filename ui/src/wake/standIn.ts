/// <reference types="node" />
/**
 * The stand-in for the "Hey Shadow" model in the tests (wakeword/test-model/): the names and shapes of a real one, but
 * its network is random numbers from a fixed seed, and its "phrase" is a row of tones. It knows no speech.
 * `npm run wake:standin` writes the files; both the TypeScript and the C# tests read them.
 */
import { createHash } from "node:crypto";
import { concat, noise, STEP, WakeStream, type WakeModel } from "./model.ts";
import { logit, type Head } from "./head.ts";
import { RATE } from "./wav.ts";

export const DIM = 48;
export const FRAMES = 16;
const EMBEDDING = 96;

// ---- the network as an ONNX file: z = tanh(mean over the window of (features × W))

const varint = (n: number): number[] => (n < 128 ? [n] : [(n % 128) + 128, ...varint(Math.floor(n / 128))]);
const int = (field: number, n: number): Buffer => Buffer.from([...varint(field * 8), ...varint(n)]);
const bytes = (field: number, ...parts: (Buffer | string)[]): Buffer => {
  const body = Buffer.concat(parts.map((p) => (typeof p === "string" ? Buffer.from(p) : p)));
  return Buffer.concat([Buffer.from([...varint(field * 8 + 2), ...varint(body.length)]), body]);
};

const node = (type: string, inputs: string[], output: string, ...attributes: Buffer[]): Buffer =>
  bytes(1, ...inputs.map((i) => bytes(1, i)), bytes(2, output), bytes(4, type), ...attributes);
const FLOAT = 1;
/** A float tensor; the first dimension is free. */
const value = (field: number, name: string, dims: number[]): Buffer =>
  bytes(field, bytes(1, name), bytes(2, bytes(1, int(1, FLOAT), bytes(2, bytes(1, bytes(2, "N")), ...dims.map((d) => bytes(1, int(1, d)))))));

/** The bytes of `hey_shadow.onnx`; always the same. */
export function standInNetwork(): Buffer {
  const weights = noise(EMBEDDING * DIM, 0.02, 42);
  const raw = Buffer.alloc(weights.length * 4);
  weights.forEach((v, i) => raw.writeFloatLE(v, i * 4));
  const graph = bytes(
    7,
    node("MatMul", ["features", "w"], "x"),
    // axes = [1], keepdims = 0
    node("ReduceMean", ["x"], "mean", bytes(5, bytes(1, "axes"), int(8, 1), int(20, 7)), bytes(5, bytes(1, "keepdims"), int(3, 0), int(20, 2))),
    node("Tanh", ["mean"], "embedding"),
    bytes(2, "stand-in"),
    bytes(5, int(1, EMBEDDING), int(1, DIM), int(2, FLOAT), bytes(8, "w"), bytes(9, raw)),
    value(11, "features", [FRAMES, EMBEDDING]),
    value(12, "embedding", [DIM]),
  );
  return Buffer.concat([int(1, 8), bytes(2, "shadow stand-in"), graph, bytes(8, bytes(1, ""), int(2, 13))]);
}

// ---- the sounds

/** `notes` of 0.2 s each, one after another. */
function tones(notes: readonly number[], amplitude: number): Float32Array<ArrayBuffer> {
  const n = 0.2 * RATE;
  const out = new Float32Array(notes.length * n);
  for (let i = 0; i < out.length; i++) {
    const t = (i % n) / RATE;
    const edge = Math.min(1, t * 100, (0.2 - t) * 100);
    out[i] = Math.round(amplitude * edge * (Math.sin(2 * Math.PI * notes[Math.floor(i / n)] * t) + 0.5 * Math.sin(6 * Math.PI * notes[Math.floor(i / n)] * t)));
  }
  return out;
}

/** The "phrase": 4 s, the tones from 1.7 to 2.5 s, else a quiet room. In whole numbers, as a WAV file has them. */
export function standInClip(): Float32Array<ArrayBuffer> {
  const clip = noise(4 * RATE, 12, 5).map(Math.round);
  clip.set(tones([700, 1100, 500, 900], 6000), 1.7 * RATE);
  return clip.map((v) => v + 0); // a WAV file has no -0
}

/** Not the phrase. */
const others = (): Float32Array<ArrayBuffer>[] => [
  ...[12, 60, 300, 900, 5000].map((a, i) => noise(5 * RATE, a, 20 + i)),
  // Something that suddenly gets loud.
  ...[60, 900].map((a, i) => concat([noise(3 * RATE, a, 50 + i), noise(2 * RATE, 4000, 60 + i)])),
  ...[[250, 250, 250, 250], [2500, 3000, 2500, 3000], [1700, 200, 1700, 200]].map((notes, i) =>
    concat([noise(2 * RATE, 12, 30 + i), tones(notes, 6000), noise(2 * RATE, 12, 40 + i)]),
  ),
];

// ---- the last layer and the bank of negatives

const rowsOf = (z: Float32Array): Float32Array[] => Array.from({ length: z.length / DIM }, (_, i) => z.subarray(i * DIM, (i + 1) * DIM));

/** Every step of a stream over `pcm`: what a listener scores. */
export async function streamed(model: WakeModel, pcm: Float32Array): Promise<Float32Array[]> {
  const stream = await WakeStream.start(model);
  const out: Float32Array[] = [];
  for (let at = 0; at + STEP <= pcm.length; at += STEP) out.push(await stream.push(pcm.slice(at, at + STEP)));
  return out;
}

/** What `hey_shadow.json` and `negatives.i8` hold besides the network's hash; `model` needs only the network. */
export async function standInHead(model: WakeModel): Promise<Pick<Head, "weights" | "bias"> & { negatives: Int8Array }> {
  const wrong: Float32Array[] = [];
  for (const pcm of others()) wrong.push(...rowsOf(await model.analyse(pcm)));
  // Where the whole of the tones is in the window.
  const phrase = rowsOf(await model.analyse(standInClip())).slice(8, 14);
  const mean = (rows: Float32Array[]) => Array.from({ length: DIM }, (_, i) => rows.reduce((s, r) => s + r[i], 0) / rows.length);
  // Fisher's line between the two groups, with a ridge; no training.
  const [p, w] = [mean(phrase), mean(wrong)];
  const a = Array.from({ length: DIM }, (_, i) =>
    Array.from({ length: DIM }, (_, j) => wrong.reduce((s, r) => s + (r[i] - w[i]) * (r[j] - w[j]), 0) / wrong.length + (i === j ? 1e-3 : 0)),
  );
  const line = solve(a, p.map((v, i) => v - w[i]));
  const at = (r: ArrayLike<number>) => line.reduce((s, v, i) => s + v * r[i], 0);
  const low = Math.max(...wrong.map(at));
  const high = Math.min(...phrase.map(at));
  // The threshold (0.5) in the middle, 6 to either side.
  const scale = 12 / (high - low);
  const round = (v: number) => Number(v.toFixed(5));
  return {
    weights: line.map((v) => round(v * scale)),
    bias: round((-scale * (high + low)) / 2),
    negatives: Int8Array.from(wrong.flatMap((r) => Array.from(r, (v) => Math.round(v * 127)))),
  };
}

/** Gauss with pivoting. */
function solve(a: number[][], b: number[]): number[] {
  const m = a.map((row, i) => [...row, b[i]]);
  const n = b.length;
  for (let c = 0; c < n; c++) {
    let best = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(m[r][c]) > Math.abs(m[best][c])) best = r;
    [m[c], m[best]] = [m[best], m[c]];
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = m[r][c] / m[c][c];
      for (let k = c; k <= n; k++) m[r][k] -= f * m[c][k];
    }
  }
  return m.map((row, i) => row[n] / row[i]);
}

export const sha256 = (b: Uint8Array): string => createHash("sha256").update(b).digest("hex");

export const logitsOf = (rows: Float32Array[], head: Pick<Head, "weights" | "bias">): number[] => rows.map((z) => Number(logit(z, head).toFixed(4)));
export { rowsOf };
