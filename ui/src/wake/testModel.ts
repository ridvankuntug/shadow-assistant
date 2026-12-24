/// <reference types="node" />
/** The real models in Node, for the tests. */
import { readFileSync } from "node:fs";
import * as ort from "onnxruntime-web/wasm";
import type { ModelInfo } from "./head.ts";
import { WakeModel, type Ort } from "./model.ts";

const file = (name: string) => readFileSync(new URL(`../../../wakeword/model/${name}`, import.meta.url));
export const bytes = (name: string) => Uint8Array.from(file(name));
export const json = (name: string): unknown => JSON.parse(file(name).toString("utf8"));

export function loadTestModel(): Promise<WakeModel> {
  ort.env.wasm.numThreads = 1;
  const negatives = bytes("negatives.i8");
  return WakeModel.load(ort as unknown as Ort, {
    mel: bytes("melspectrogram.onnx"),
    embedding: bytes("embedding_model.onnx"),
    head: bytes("hey_shadow.onnx"),
    info: json("hey_shadow.json") as ModelInfo,
    negatives: new Int8Array(negatives.buffer),
  });
}
