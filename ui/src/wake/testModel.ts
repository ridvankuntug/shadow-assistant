/// <reference types="node" />
/** The two real feature models and the stand-in for the phrase model (standIn.ts) in Node, for the tests. */
import { readFileSync } from "node:fs";
import * as ort from "onnxruntime-web/wasm";
import type { ModelInfo } from "./head.ts";
import { WakeModel, type ModelFiles, type Ort } from "./model.ts";

const file = (folder: string, name: string) => readFileSync(new URL(`../../../wakeword/${folder}/${name}`, import.meta.url));
export const bytes = (name: string) => Uint8Array.from(file("test-model", name));
export const json = (name: string): unknown => JSON.parse(file("test-model", name).toString("utf8"));

export function loadWith(phrase: Pick<ModelFiles, "head" | "info" | "negatives">): Promise<WakeModel> {
  ort.env.wasm.numThreads = 1;
  return WakeModel.load(ort as unknown as Ort, {
    mel: Uint8Array.from(file("model", "melspectrogram.onnx")),
    embedding: Uint8Array.from(file("model", "embedding_model.onnx")),
    ...phrase,
  });
}

export const loadTestModel = (): Promise<WakeModel> =>
  loadWith({
    head: bytes("hey_shadow.onnx"),
    info: json("hey_shadow.json") as ModelInfo,
    negatives: new Int8Array(bytes("negatives.i8").buffer),
  });
