/**
 * The installed "Hey Shadow" model, which is not part of this bundle (docs/20): the Core has it, and the page keeps the
 * last one it got, so a start or a reconnect does not load it again. Kept only until the Core names another one.
 */
import type { AssistantController } from "../assistant/controller.ts";
import { base64ToBytes } from "../platform/base64.ts";
import type { WakewordModel } from "../protocol/types.ts";

export type ModelParts = { info: WakewordModel; onnx: Uint8Array; negatives: Uint8Array };
export type ModelFetch = AssistantController["wakeword"]["model"];

/** Holds one model at most. */
export type ModelCache = {
  get(key: string): Promise<Omit<ModelParts, "info"> | undefined>;
  /** Replaces whatever is there. */
  put(key: string, parts: Omit<ModelParts, "info">): Promise<void>;
  clear(): Promise<void>;
};

const keyOf = (m: WakewordModel): string => `${m.sha256}-${m.negativesSha256}`;

async function sha256(bytes: Uint8Array): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>);
  return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join("");
}

const intact = async (info: WakewordModel, p: Omit<ModelParts, "info">): Promise<boolean> =>
  (await sha256(p.onnx)) === info.sha256 && (await sha256(p.negatives)) === info.negativesSha256;

/** The files of the model the Core named: from the cache, else from the Core. Rejects when neither has them. */
export async function modelParts(info: WakewordModel, fetchModel: ModelFetch, cache: ModelCache | null = pageCache()): Promise<ModelParts> {
  // A page on a plain http address cannot check a hash: it keeps nothing and takes what the Core has checked itself.
  const checks = globalThis.crypto?.subtle !== undefined;
  const key = keyOf(info);
  if (checks) {
    const kept = await cache?.get(key).catch(() => undefined);
    if (kept && (await intact(info, kept))) return { info, ...kept };
  }
  const answer = await fetchModel();
  if (keyOf(answer.model) !== key) throw new Error("the Core has another wake word model now");
  const parts = { onnx: base64ToBytes(answer.onnx), negatives: base64ToBytes(answer.negatives) };
  if (checks) {
    if (!(await intact(info, parts))) throw new Error("the wake word model arrived damaged");
    await cache?.put(key, parts).catch(() => {}); // no room: it is loaded again next time
  }
  return { info, ...parts };
}

/** The Core has no model (any more). */
export const forgetModel = async (cache: ModelCache | null = pageCache()): Promise<void> => {
  await cache?.clear().catch(() => {});
};

const DB = "shadow-wakeword";
const STORE = "model";

/** IndexedDB: the files are too large for localStorage, and the Cache API needs a secure address. */
function pageCache(): ModelCache | null {
  if (typeof indexedDB === "undefined") return null;
  const run = <T>(mode: IDBTransactionMode, work: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> =>
    new Promise((resolve, reject) => {
      const open = indexedDB.open(DB, 1);
      open.onupgradeneeded = () => void open.result.createObjectStore(STORE);
      open.onerror = () => reject(open.error ?? new Error("no cache"));
      open.onsuccess = () => {
        const db = open.result;
        const tx = db.transaction(STORE, mode);
        const request = work(tx.objectStore(STORE));
        tx.oncomplete = () => {
          db.close();
          resolve(request.result);
        };
        tx.onabort = () => {
          db.close();
          reject(tx.error ?? new Error("no cache"));
        };
      };
    });
  return {
    get: (key) => run("readonly", (s) => s.get(key) as IDBRequest<Omit<ModelParts, "info"> | undefined>),
    put: async (key, parts) => {
      await run("readwrite", (s) => {
        s.clear();
        return s.put(parts, key);
      });
    },
    clear: () => run("readwrite", (s) => s.clear()),
  };
}
