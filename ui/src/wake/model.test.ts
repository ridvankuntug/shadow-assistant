/// <reference types="node" />
import { beforeAll, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { baseHead, headInUse, heardAt, logit, sigmoid, type Head } from "./head.ts";
import { noise, STEP, WakeStream, type WakeModel } from "./model.ts";
import { bytes, json, loadTestModel } from "./testModel.ts";
import { decodeWav } from "./wav.ts";

// Real models: slow on a busy machine.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

/** Parity with the training pipeline (wakeword/README.md); the Windows tray has the same test. */
describe("wake word model", () => {
  let model: WakeModel;
  let head: Head;
  const fixture = decodeWav(bytes("fixture.wav"));
  const { logits } = json("fixture.json") as { logits: number[] };
  beforeAll(async () => {
    model = await loadTestModel();
    head = baseHead(model.info);
  });

  const scoresOf = (z: Float32Array) => Array.from({ length: z.length / model.info.dim }, (_, i) => logit(z, head, i * model.info.dim));

  it("the files belong together", () => {
    expect(createHash("sha256").update(bytes("hey_shadow.onnx")).digest("hex")).toBe(model.info.sha256);
    expect(model.negatives.length).toBe(model.info.negatives * model.info.dim);
    expect(model.info.weights.length).toBe(model.info.dim);
  });

  it("a whole recording gives the fixture's logits", async () => {
    const got = scoresOf(await model.analyse(fixture));
    expect(got.length).toBe(logits.length);
    got.forEach((v, i) => expect(Math.abs(v - logits[i])).toBeLessThan(0.05));
  });

  it("step by step it is heard at the same place", async () => {
    const stream = await WakeStream.start(model);
    // The first full window ends after 2 s; before it the stream has its quiet start.
    const got: number[] = [];
    for (let at = 0; at + STEP <= fixture.length; at += STEP) got.push(...scoresOf(await stream.push(fixture.slice(at, at + STEP))));
    const heard = (l: number[]) => heardAt(l.map(sigmoid), head.threshold);
    const [streamed] = heard(got);
    const [whole] = heard(logits);
    expect(whole).toBeDefined();
    expect(heard(got)).toHaveLength(1);
    // Window i of the whole recording ends with step i + 24.
    expect(Math.abs(streamed - (whole + 24))).toBeLessThanOrEqual(1);
  });

  it("a quiet room is not heard, a recording shorter than a window has no score", async () => {
    const z = await model.analyse(noise(16_000 * 6, 60, 7));
    expect(heardAt(scoresOf(z).map(sigmoid), head.threshold)).toEqual([]);
    expect(await model.analyse(new Float32Array(8000))).toHaveLength(0);
  });

  it("a long recording is analysed in pieces without a seam", async () => {
    const pcm = noise(16_000 * 12, 300, 3);
    pcm.set(fixture, 16_000 * 9 - 20_000); // over the seam at 10 s
    const long = scoresOf(await model.analyse(pcm));
    const short = scoresOf(await model.analyse(pcm.slice(16_000 * 6)));
    const shift = (16_000 * 6) / STEP;
    expect(long.length - short.length).toBe(shift);
    short.forEach((v, i) => expect(Math.abs(v - long[i + shift])).toBeLessThan(0.3));
  });

  it("a personal head counts only for its own model", () => {
    const personal = { ...head, threshold: 0.7, version: model.info.version, sha256: model.info.sha256, trainedAt: "", recordings: 1 };
    expect(headInUse(model.info, personal)).toBe(personal);
    expect(headInUse(model.info, { ...personal, version: "x" })).toEqual(head);
    expect(headInUse(model.info, { ...personal, sha256: "x" })).toEqual(head);
    expect(headInUse(model.info, { ...personal, weights: [1] })).toEqual(head);
    expect(headInUse(model.info, null)).toEqual(head);
  });
});
