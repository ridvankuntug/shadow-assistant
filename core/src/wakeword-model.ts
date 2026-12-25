/**
 * The "Hey Shadow" model (T42, docs/20, wakeword/README.md). It is not part of this repository or of any package: the
 * user puts it into `<state dir>/wakeword/model/`, and the clients get it from here over their authenticated socket.
 *
 * Read once at the start: a client never gets half of a model that is being replaced. The three names are fixed;
 * nothing a client sends reaches a path. Anything missing or wrong means "no model": one log line, and everything
 * else works.
 */
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { isWakewordHead, type WakewordModel } from "./protocol.js";

export const WAKEWORD_MODEL_DIR = "model";
export const WAKEWORD_MODEL_FILES = { onnx: "hey_shadow.onnx", info: "hey_shadow.json", negatives: "negatives.i8" } as const;
/** Far above any model of this kind; together (as base64) they still fit into one frame. */
export const MAX_WAKEWORD_MODEL_BYTES = { onnx: 4 * 1024 * 1024, info: 64 * 1024, negatives: 2 * 1024 * 1024 } as const;
/** Embeddings in one window (80 ms each). */
const MAX_FRAMES = 100;

export interface LoadedWakewordModel {
  info: WakewordModel;
  onnx: Buffer;
  negatives: Buffer;
}

/** What is wrong with the files, for the log. */
class ModelProblem extends Error {}

const sha256 = (b: Buffer): string => createHash("sha256").update(b).digest("hex");

/** The model of the folder, or null. Never throws. */
export async function loadWakewordModel(dir: string, log: { info(msg: string): void; warn(msg: string): void }): Promise<LoadedWakewordModel | null> {
  const names = Object.values(WAKEWORD_MODEL_FILES);
  try {
    const missing: string[] = [];
    for (const name of names) if (!(await size(join(dir, name)))) missing.push(name);
    if (missing.length === names.length) {
      log.info(`[shadow-core] wake word: no "Hey Shadow" model in ${dir}; devices do not listen`);
      return null;
    }
    if (missing.length > 0) throw new ModelProblem(`${missing.join(", ")} missing`);
    const model = check(await read(dir, "onnx"), await read(dir, "info"), await read(dir, "negatives"));
    log.info(`[shadow-core] wake word: model ${model.info.version} (sha256 ${model.info.sha256.slice(0, 12)}…)`);
    return model;
  } catch (err) {
    const why = err instanceof ModelProblem ? err.message : ((err as NodeJS.ErrnoException)?.code ?? "error");
    log.warn(`[shadow-core] wake word: the model in ${dir} is not used: ${why}; devices do not listen`);
    return null;
  }
}

async function size(path: string): Promise<number | undefined> {
  try {
    const s = await stat(path);
    if (!s.isFile()) throw new ModelProblem(`${path} is not a file`);
    return s.size;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

async function read(dir: string, file: keyof typeof WAKEWORD_MODEL_FILES): Promise<Buffer> {
  const path = join(dir, WAKEWORD_MODEL_FILES[file]);
  if (((await size(path)) ?? 0) > MAX_WAKEWORD_MODEL_BYTES[file]) throw new ModelProblem(`${WAKEWORD_MODEL_FILES[file]} is too large`);
  return readFile(path);
}

function check(onnx: Buffer, json: Buffer, negatives: Buffer): LoadedWakewordModel {
  let raw: unknown;
  try {
    raw = JSON.parse(json.toString("utf8"));
  } catch {
    throw new ModelProblem("hey_shadow.json is not JSON");
  }
  const o = (typeof raw === "object" && raw !== null ? raw : {}) as Partial<Record<keyof WakewordModel, unknown>>;
  // The last layer has the shape of a personal head.
  const head = { version: o.version, sha256: o.sha256, weights: o.weights, bias: o.bias, threshold: o.threshold ?? 0.5, trainedAt: "2026-01-01", recordings: 0 };
  const whole = (v: unknown, max: number): v is number => Number.isInteger(v) && (v as number) > 0 && (v as number) <= max;
  if (!isWakewordHead(head)) throw new ModelProblem("hey_shadow.json has no usable version, sha256, weights, bias or threshold");
  const { dim, frames, negatives: rows } = o;
  if (dim !== head.weights.length) throw new ModelProblem("hey_shadow.json: dim is not the number of weights");
  if (!whole(frames, MAX_FRAMES)) throw new ModelProblem("hey_shadow.json: frames is not usable");
  if (!whole(rows, MAX_WAKEWORD_MODEL_BYTES.negatives) || negatives.length !== rows * dim) throw new ModelProblem("negatives.i8 is not negatives × dim bytes");
  if (sha256(onnx) !== head.sha256) throw new ModelProblem("hey_shadow.onnx is not the file that hey_shadow.json names (sha256)");
  return {
    info: {
      version: head.version,
      sha256: head.sha256,
      dim,
      frames,
      weights: head.weights,
      bias: head.bias,
      threshold: head.threshold,
      negatives: rows,
      negativesSha256: sha256(negatives),
    },
    onnx,
    negatives,
  };
}
