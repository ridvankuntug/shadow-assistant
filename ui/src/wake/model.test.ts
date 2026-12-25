/// <reference types="node" />
import { beforeAll, describe, expect, it, vi } from "vitest";
import { baseHead, headInUse, heardAt, logit, sigmoid, type Head } from "./head.ts";
import { noise, STEP, UnusableModel, WakeStream, type WakeModel } from "./model.ts";
import { logitsOf, rowsOf, sha256, standInClip, standInNetwork, streamed } from "./standIn.ts";
import { bytes, json, loadTestModel, loadWith } from "./testModel.ts";
import { decodeWav } from "./wav.ts";

// The two real feature models: slow on a busy machine.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

/** With the stand-in (standIn.ts). The Windows tray must give the same `stream` for the same clip (WakeModelTests). */
describe("wake word model", () => {
  let model: WakeModel;
  let head: Head;
  const fixture = decodeWav(bytes("fixture.wav"));
  const { logits, stream: steps } = json("fixture.json") as { logits: number[]; stream: number[] };
  beforeAll(async () => {
    model = await loadTestModel();
    head = baseHead(model.info);
  });

  const scoresOf = (z: Float32Array) => Array.from({ length: z.length / model.info.dim }, (_, i) => logit(z, head, i * model.info.dim));

  it("the files belong together", () => {
    expect(sha256(bytes("hey_shadow.onnx"))).toBe(model.info.sha256);
    expect(model.negatives.length).toBe(model.info.negatives * model.info.dim);
    expect(model.info.weights.length).toBe(model.info.dim);
  });

  it("a network that does not load or does not fit its description is refused before it is used", async () => {
    const { info, negatives } = model;
    const network = bytes("hey_shadow.onnx");
    for (const bad of [{ head: network.slice(100), info }, { head: network, info: { ...info, frames: 15 } }, { head: network, info: { ...info, dim: 40 } }]) {
      await expect(loadWith({ ...bad, negatives })).rejects.toBeInstanceOf(UnusableModel);
    }
  });

  it("they are the stand-in and nothing else (npm run wake:standin)", () => {
    expect(sha256(bytes("hey_shadow.onnx"))).toBe(sha256(standInNetwork()));
    expect(fixture).toEqual(standInClip());
  });

  it("the stream gives the fixture's logits", async () => {
    const got = logitsOf(await streamed(model, fixture), head);
    expect(got.length).toBe(steps.length);
    got.forEach((v, i) => expect(Math.abs(v - steps[i])).toBeLessThan(0.05));
    expect(logitsOf(rowsOf(await model.analyse(fixture)), head)).toHaveLength(logits.length);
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
