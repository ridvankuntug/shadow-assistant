import { beforeAll, describe, expect, it, vi } from "vitest";
import { baseHead, logit } from "./head.ts";
import { concat, noise, type WakeModel } from "./model.ts";
import { WakePipeline, type WakeEvent } from "./pipeline.ts";
import { bytes, loadTestModel } from "./testModel.ts";
import { analyse, evaluate, train } from "./train.ts";
import { decodeWav, RATE } from "./wav.ts";

// The two real feature models: slow on a busy machine.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const fixture = decodeWav(bytes("fixture.wav"));
let model: WakeModel;
beforeAll(async () => {
  model = await loadTestModel();
});

describe("listening", () => {
  async function listen(pcm: Float32Array, withCommand = true, chunk = 1000): Promise<WakeEvent[]> {
    const events: WakeEvent[] = [];
    const p = new WakePipeline(model, baseHead(model.info), withCommand, (e) => events.push(e));
    for (let at = 0; at < pcm.length; at += chunk) await p.push(pcm.slice(at, at + chunk));
    return events;
  }

  it("the phrase alone is heard and dropped; it listens again afterwards", async () => {
    const quiet = noise(RATE * 9, 12, 2);
    const events = (await listen(concat([fixture, quiet, fixture, quiet]))).filter((e) => e.type !== "score");
    expect(events).toEqual([{ type: "heard" }, { type: "command", pcm: null }, { type: "heard" }, { type: "command", pcm: null }]);
  });

  it("heard while Shadow speaks: the rest of its voice is dropped", async () => {
    const heard = async (speaking: boolean) => {
      const events: WakeEvent[] = [];
      const p = new WakePipeline(model, baseHead(model.info), true, (e) => events.push(e));
      p.speaking = speaking;
      await p.push(concat([fixture.subarray(0, RATE * 2.4), noise(RATE * 0.45, 5000, 8), noise(RATE * 9, 12, 2)]));
      const command = events.find((e) => e.type === "command");
      return command?.type === "command" && command.pcm !== null;
    };
    expect([await heard(true), await heard(false)]).toEqual([false, true]);
  });

  it("what is said right behind it is the command", async () => {
    const said = noise(RATE * 2, 5000, 8);
    const events = (await listen(concat([fixture, said, noise(RATE * 3, 12, 2)]))).filter((e) => e.type !== "score");
    expect(events.map((e) => e.type)).toEqual(["heard", "command"]);
    const pcm = events[1].type === "command" ? events[1].pcm : null;
    expect((pcm as Float32Array).length / RATE).toBeGreaterThan(2);
    expect((pcm as Float32Array).length / RATE).toBeLessThan(5);
  });
});

describe("training", () => {
  it("learns a phrase the model's own head misses, and what is not the phrase", { timeout: 60_000 }, async () => {
    // A head for which the fixture is far too little: as a voice the model does not know.
    const recordings = [];
    for (let i = 0; i < 6; i++) {
      recordings.push(await analyse(model, { id: `p${i}`, kind: "phrase", pcm: fixture.map((v, j) => v * (1 - i * 0.12) + (j % (i + 2)) * 8) }));
    }
    // Two alike: each is judged by a head that knows the other.
    for (const seed of [3, 13]) {
      recordings.push(await analyse(model, { id: `n${seed}`, kind: "other", pcm: concat([noise(RATE * 4, 900, seed), noise(RATE * 2, 5000, seed + 2)]) }));
    }
    const deaf = { ...baseHead(model.info), bias: -100 };
    const t = train(model, recordings, 0.5, deaf);
    expect(t.before).toMatchObject({ phrases: 6, heard: 0 });
    expect(t.after).toMatchObject({ phrases: 6, heard: 6, falseAlarms: 0 });
    expect(t.after.otherSeconds).toBeCloseTo(12);
    expect(t.weights).toHaveLength(model.info.dim);
    // On the training bank it is above the threshold no more often than the model's own head.
    const { dim, negatives } = model.info;
    const bank = Float32Array.from(model.negatives, (v) => v / 127);
    const wrong = (h: { weights: number[]; bias: number }) => Array.from({ length: negatives }, (_, r) => logit(bank, h, r * dim)).filter((l) => l > 0).length;
    expect(wrong(t)).toBeLessThanOrEqual(wrong(baseHead(model.info)));
    expect(evaluate(model, [], () => deaf)).toEqual({ phrases: 0, heard: 0, otherSeconds: 0, falseAlarms: 0 });
  });
});
