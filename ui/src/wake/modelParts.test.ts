import { describe, expect, it, vi } from "vitest";
import { bytesToBase64 } from "../platform/base64.ts";
import { parseServerMessage, type WakewordModel } from "../protocol/types.ts";
import { forgetModel, modelParts, type ModelCache } from "./modelParts.ts";
import { sha256 } from "./standIn.ts";

const make = (name: string) => {
  const onnx = new TextEncoder().encode(`network ${name}`);
  const negatives = new TextEncoder().encode(`bank ${name}`);
  const info: WakewordModel = {
    version: name, sha256: sha256(onnx), dim: 1, frames: 16, weights: [1], bias: 0, threshold: 0.5, negatives: negatives.length, negativesSha256: sha256(negatives),
  };
  const answer = { type: "wakeword_model" as const, id: "x", model: info, onnx: bytesToBase64(onnx), negatives: bytesToBase64(negatives) };
  return { info, onnx, negatives, fetch: vi.fn(async () => answer), answer };
};

function memory() {
  const kept = new Map<string, { onnx: Uint8Array; negatives: Uint8Array }>();
  const cache: ModelCache = {
    get: async (k) => kept.get(k),
    put: async (k, p) => {
      kept.clear();
      kept.set(k, { onnx: p.onnx, negatives: p.negatives });
    },
    clear: async () => kept.clear(),
  };
  return { kept, cache };
}

describe("the installed model in the page", () => {
  it("comes from the Core once, then from the cache; another model takes its place", async () => {
    const [a, b] = [make("a"), make("b")];
    const { kept, cache } = memory();
    expect(await modelParts(a.info, a.fetch, cache)).toEqual({ info: a.info, onnx: a.onnx, negatives: a.negatives });
    // Another version or threshold with the same files needs no loading.
    const again = await modelParts({ ...a.info, threshold: 0.7 }, a.fetch, cache);
    expect([a.fetch.mock.calls.length, again.info.threshold]).toEqual([1, 0.7]);
    await modelParts(b.info, b.fetch, cache);
    expect([...kept.keys()]).toEqual([`${b.info.sha256}-${b.info.negativesSha256}`]);
    await forgetModel(cache);
    expect(kept.size).toBe(0);
  });

  it("a damaged file in the cache is loaded again; one from the Core is refused and not kept", async () => {
    const a = make("a");
    const { kept, cache } = memory();
    await modelParts(a.info, a.fetch, cache);
    const [entry] = kept.values();
    entry.onnx = a.onnx.slice(1);
    expect((await modelParts(a.info, a.fetch, cache)).onnx).toEqual(a.onnx);
    kept.clear();
    await expect(modelParts(a.info, async () => ({ ...a.answer, onnx: "AAAA" }), cache)).rejects.toThrow("damaged");
    await expect(modelParts(a.info, make("b").fetch, cache)).rejects.toThrow("another");
    expect(kept.size).toBe(0);
  });

  it("works without a cache and with one that fails", async () => {
    const a = make("a");
    const fail = () => Promise.reject(new Error("quota"));
    for (const cache of [null, { get: fail, put: fail, clear: fail }]) {
      expect((await modelParts(a.info, a.fetch, cache)).onnx).toEqual(a.onnx);
      await forgetModel(cache);
    }
  });

  it("a Core that names no model, or an unusable one, has none", () => {
    const { info } = make("a");
    const of = (o: object) => parseServerMessage(JSON.stringify({ type: "wakeword_profile", head: null, ...o }));
    expect(of({})).toMatchObject({ model: null });
    expect(of({ model: { ...info, weights: [1, 2] } })).toMatchObject({ model: null });
    expect(of({ model: info })).toMatchObject({ model: info });
  });
});
