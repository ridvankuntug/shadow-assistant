/** The wake word's own thread: the models, the running listener, and the training (engine.ts talks to it). */
import * as ort from "onnxruntime-web/wasm";
import wasmUrl from "onnxruntime-web/ort-wasm-simd-threaded.wasm?url";
import embeddingUrl from "../../../wakeword/model/embedding_model.onnx?url";
import melUrl from "../../../wakeword/model/melspectrogram.onnx?url";
import { headInUse } from "./head.ts";
import { UnusableModel, WakeModel, type Ort } from "./model.ts";
import { WakePipeline } from "./pipeline.ts";
import type { FromWorker, ToWorker } from "./engine.ts";
import type { ModelParts } from "./modelParts.ts";
import { analyse, train, type Analysed } from "./train.ts";

const scope = self as unknown as { postMessage(m: FromWorker, transfer?: Transferable[]): void; onmessage: ((e: MessageEvent<ToWorker>) => void) | null };

/** The phrase model comes from the Core (modelParts.ts), the two general ones and the runtime with the page. */
let parts: ModelParts | null = null;

async function load(): Promise<WakeModel> {
  if (!parts) throw new Error("no wake word model");
  const get = async (url: string) => {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`${res.status} for a wake word file`);
    return new Uint8Array(await res.arrayBuffer());
  };
  const [wasm, mel, embedding] = await Promise.all([wasmUrl, melUrl, embeddingUrl].map(get));
  ort.env.wasm.numThreads = 1; // more need headers the page does not have, and one is enough
  ort.env.wasm.wasmBinary = wasm;
  return WakeModel.load(ort as unknown as Ort, {
    mel,
    embedding,
    head: parts.onnx,
    negatives: new Int8Array(parts.negatives.buffer, parts.negatives.byteOffset, parts.negatives.length),
    info: parts.info,
  });
}

let model: Promise<WakeModel> | null = null;
const loaded = () =>
  (model ??= load().catch((err: unknown) => {
    model = null; // e.g. the Core restarted meanwhile: the next use tries again
    throw err;
  }));
let listener: { port: MessagePort; pipeline: WakePipeline } | null = null;
/** Analysed recordings by id: training again after one more recording is quick. */
const known = new Map<string, Analysed>();
/** Everything one after another: the runtime takes one call at a time. */
let queue: Promise<unknown> = Promise.resolve();
const inTurn = (work: () => Promise<void>) => {
  queue = queue.then(work).catch((err: unknown) => scope.postMessage({ type: "failed", message: err instanceof Error ? err.message : String(err), unusable: err instanceof UnusableModel }));
};

scope.onmessage = ({ data: m }) => {
  switch (m.type) {
    case "model":
      parts = m.parts;
      break;
    case "listen": {
      listener?.port.close();
      const { port, session } = m;
      inTurn(async () => {
        const w = await loaded();
        const pipeline = new WakePipeline(w, headInUse(w.info, m.head), m.withCommand, (event) =>
          scope.postMessage({ type: "wake", session, event }, event.type === "command" && event.pcm ? [event.pcm.buffer] : []),
        );
        listener = { port, pipeline };
        scope.postMessage({ type: "ready", session });
        port.onmessage = (e: MessageEvent<Float32Array>) => {
          inTurn(async () => {
            if (listener?.port === port) await pipeline.push(e.data);
          });
        };
      });
      break;
    }
    case "head":
      inTurn(async () => listener?.pipeline.setHead(headInUse((await loaded()).info, m.head)));
      break;
    case "speaking":
      inTurn(async () => {
        if (listener) listener.pipeline.speaking = m.on;
      });
      break;
    case "finish":
      inTurn(async () => listener?.pipeline.finish());
      break;
    case "stop":
      // After the steps already here, which it no longer hears.
      inTurn(async () => {
        listener?.port.close();
        listener = null;
      });
      break;
    case "ask":
      queue = queue.then(async () => {
        try {
          scope.postMessage({ type: "answer", n: m.n, value: await answer(m.ask) });
        } catch (err) {
          scope.postMessage({ type: "answer", n: m.n, error: err instanceof Error ? err.message : String(err) });
        }
      });
      break;
  }
};

async function answer(ask: Extract<ToWorker, { type: "ask" }>["ask"]): Promise<unknown> {
  const w = await loaded();
  switch (ask.type) {
    case "known":
      return ask.ids.filter((id) => known.has(id));
    case "analyse":
      known.set(ask.recording.id, await analyse(w, ask.recording));
      return null;
    case "train": {
      const recordings = ask.ids.map((id) => known.get(id)).filter((r) => r !== undefined);
      return train(w, recordings, ask.threshold, headInUse(w.info, ask.head));
    }
  }
}
