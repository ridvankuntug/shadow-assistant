import { describe, expect, it, vi } from "vitest";
import { WakewordRequestError, type AssistantController } from "../assistant/controller.ts";
import { base64ToBytes, bytesToBase64 } from "../platform/base64.ts";
import type { WakewordHead, WakewordKind, WakewordModel, WakewordRecording } from "../protocol/types.ts";
import type { WakeEvent } from "./pipeline.ts";
import { TRIAL_MS, WakeStudio, type StudioTools } from "./studio.ts";
import { decodeWav, encodeWav, RATE } from "./wav.ts";
import { wakeHeadText, wakeMessageLines } from "../ui/strings.ts";

const MODEL: WakewordModel = { version: "2", sha256: "b".repeat(64), dim: 2, frames: 16, weights: [1, 2], bias: 0, negatives: 0, negativesSha256: "", threshold: 0.6 };
const RESULT = { phrases: 3, heard: 1, otherSeconds: 79, falseAlarms: 5 };

function setup(o: { micErrors?: unknown[]; askPermission?: () => Promise<void> } = {}) {
  const stored = new Map<string, { info: WakewordRecording; data: string }>();
  let head: WakewordHead | null = null;
  const installed = { model: MODEL as WakewordModel | null };
  let n = 0;
  const list = () => ({ type: "wakeword" as const, id: "", recordings: [...stored.values()].map((r) => r.info), head });
  const api = {
    list: vi.fn(async () => list()),
    add: vi.fn(async (kind: WakewordKind, data: string) => {
      if (stored.size >= 6) throw new WakewordRequestError("bad_request", "there is no room for more recordings");
      const recordingId = `r${++n}`;
      stored.set(recordingId, { info: { recordingId, kind, durationMs: decodeWav(base64ToBytes(data)).length / 16, addedAt: n }, data });
      return list();
    }),
    get: vi.fn(async (recordingId: string) => {
      const r = stored.get(recordingId);
      if (!r) throw new WakewordRequestError("unknown_item");
      return { type: "wakeword_recording" as const, id: "", recordingId, mime: "audio/wav" as const, data: r.data };
    }),
    remove: vi.fn(async (id: string) => (stored.delete(id), list())),
    clear: vi.fn(async () => (stored.clear(), (head = null), list())),
    setHead: vi.fn(async (h: WakewordHead | null) => ((head = h), list())),
    setWhileSpeaking: vi.fn(async () => list()),
    model: vi.fn(async () => Promise.reject(new WakewordRequestError("unknown_item"))),
  } satisfies AssistantController["wakeword"];
  const known = new Set<string>();
  let emit: (e: WakeEvent) => void = () => {};
  const mic = { open: 0, port: null as MessagePort | null, ended: () => {} };
  const page = { visible: true };
  const engine = {
    listen: vi.fn((l: { onEvent(e: WakeEvent): void }) => {
      emit = l.onEvent;
      return { ready: Promise.resolve(), port: {} as MessagePort, setHead: vi.fn(), setSpeaking: vi.fn(), finish: vi.fn(), stop: vi.fn() };
    }),
    known: vi.fn(async (ids: string[]) => ids.filter((id) => known.has(id))),
    analyse: vi.fn(async (r: { id: string }) => (known.add(r.id), null)),
    train: vi.fn(async () => ({ weights: [3, 4], bias: 1, before: RESULT, after: { ...RESULT, heard: 3, falseAlarms: 0 } })),
  };
  const tools: StudioTools = {
    engine: async () => engine as unknown as Awaited<ReturnType<StudioTools["engine"]>>,
    openCapture: async (port, onEnded) => {
      mic.ended = onEnded;
      const err = o.micErrors?.shift();
      if (err) throw err;
      mic.open++;
      mic.port = port;
      return { stop: () => mic.open-- };
    },
    decodeFile: async (file) => {
      const s = Number(await file.text());
      if (Number.isNaN(s)) throw new Error("no sound");
      return new Float32Array(s * RATE);
    },
  };
  const played: string[] = [];
  const studio = new WakeStudio({
    api,
    head: () => head,
    model: () => installed.model,
    load: async () => tools,
    visible: () => page.visible,
    play: async (c) => void played.push(c.data),
    stopPlaying: vi.fn(),
    ...(o.askPermission ? { askPermission: o.askPermission } : {}),
  });
  const file = (name: string, seconds: number | string) => new File([String(seconds)], name);
  return { installed, page, studio, api, engine, mic, stored, played, file, setHead: (h: WakewordHead | null) => (head = h), head: () => head, emit: (e: WakeEvent) => emit(e) };
}

/** Sends `ms` of sound through the opened port (real MessagePorts: they answer in later tasks). */
async function sound(port: MessagePort | null, ms: number) {
  for (let i = 0; i < Math.ceil(ms / 80); i++) port?.postMessage(new Float32Array(1280).fill(100));
  await new Promise((r) => setTimeout(r, 20));
}
const later = () => new Promise((r) => setTimeout(r, 5));

describe("WakeStudio", () => {
  it("records one phrase by itself and another sound until it is ended", async () => {
    const t = setup();
    await t.studio.open();
    const one = t.studio.record("phrase");
    await later();
    await sound(t.mic.port, 80);
    expect(t.studio.getState().work).toMatchObject({ type: "record", kind: "phrase" });
    await sound(t.mic.port, 2500);
    await one;
    expect(t.mic.open).toBe(0);
    const two = t.studio.record("other");
    await later();
    await sound(t.mic.port, 4000);
    t.studio.finishRecording();
    await two;
    expect(t.studio.getState().recordings).toMatchObject([
      { kind: "phrase", durationMs: 2560 },
      { kind: "other", durationMs: 4000 },
    ]);
    expect(t.studio.getState().work).toBeNull();
  });

  it("Android: asks for the permission once and goes on; without it, it says so", async () => {
    const no = () => new DOMException("no", "NotAllowedError");
    const ask = vi.fn(async () => {});
    const t = setup({ micErrors: [no(), null, no(), no()], askPermission: ask });
    void t.studio.record("phrase");
    await later();
    expect(ask).toHaveBeenCalledTimes(1);
    expect(t.mic.open).toBe(1);
    t.studio.close();
    await later();
    expect(t.mic.open).toBe(0);
    expect(t.api.add).not.toHaveBeenCalled();
    await t.studio.open();
    await t.studio.startTrial();
    expect(t.studio.getState()).toMatchObject({ work: null, message: { type: "error", code: "no_permission" } });
  });

  it("in the background the microphone closes at once: a trial ends, a half recording is thrown away", async () => {
    const t = setup();
    await t.studio.open();
    await t.studio.startTrial();
    expect(t.mic.open).toBe(1);
    t.studio.hide();
    expect(t.mic.open).toBe(0);
    const recording = t.studio.record("other");
    await later();
    await sound(t.mic.port, 2000);
    t.studio.hide();
    await recording;
    expect(t.mic.open).toBe(0);
    expect(t.api.add).not.toHaveBeenCalled();
    // Opened only after the page had gone.
    t.page.visible = false;
    await t.studio.startTrial();
    await t.studio.record("phrase");
    expect(t.mic.open).toBe(0);
    expect(t.studio.getState().work).toBeNull();
  });

  it("a trial ends by itself; a microphone taken away is said", async () => {
    vi.useFakeTimers();
    try {
      const t = setup();
      await t.studio.open();
      await t.studio.startTrial();
      await vi.advanceTimersByTimeAsync(TRIAL_MS - 1);
      expect(t.mic.open).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(t.mic.open).toBe(0);
      expect(t.studio.getState()).toMatchObject({ work: null, message: null });
      await t.studio.startTrial();
      t.mic.ended();
      expect(t.studio.getState()).toMatchObject({ work: null, message: { type: "error", code: "no_microphone" } });
      const recording = t.studio.record("phrase");
      await vi.advanceTimersByTimeAsync(0);
      t.mic.ended();
      await recording;
      expect(t.studio.getState()).toMatchObject({ work: null, message: { type: "error", code: "no_microphone" } });
    } finally {
      vi.useRealTimers();
    }
  });

  it("uploads several files: long ones count as not the phrase, very long ones in pieces", async () => {
    const t = setup();
    await t.studio.open();
    await t.studio.upload([t.file("a.m4a", 2), t.file("talk.m4a", 79), t.file("x.txt", "?"), t.file("click.m4a", 0.1)], "phrase");
    expect(t.studio.getState().recordings?.map((r) => [r.kind, r.durationMs])).toEqual([
      ["phrase", 2000],
      ["other", 79_000],
    ]);
    expect(t.studio.getState().message).toEqual({ type: "uploaded", added: 2, unreadable: ["x.txt", "click.m4a"], asOther: ["talk.m4a"] });
    await t.studio.upload([t.file("film.m4a", 200)], "other");
    expect(t.studio.getState().recordings?.slice(2).map((r) => r.durationMs)).toEqual([170_000, 30_000]);
    await t.studio.upload([t.file("a", 1), t.file("b", 1), t.file("c", 1)], "phrase");
    expect(t.studio.getState().message).toEqual({ type: "error", code: "full" });
  });

  it("trains with all recordings, analyses each only once, keeps the threshold and stores the head", async () => {
    const t = setup();
    await t.studio.open();
    await t.studio.upload([t.file("a", 1), t.file("b", 1), t.file("c", 1)], "phrase");
    await t.studio.setThreshold(0.8);
    expect(t.head()).toMatchObject({ version: "2", sha256: MODEL.sha256, weights: [1, 2], threshold: 0.8, recordings: 0 });
    await t.studio.train();
    expect(t.engine.train).toHaveBeenCalledWith(["r1", "r2", "r3"], 0.8, expect.objectContaining({ recordings: 0 }));
    expect(t.head()).toMatchObject({ weights: [3, 4], bias: 1, threshold: 0.8, recordings: 3 });
    expect(t.studio.getState().message).toMatchObject({ type: "trained", before: { heard: 1 }, after: { heard: 3 } });
    await t.studio.upload([t.file("d", 1)], "other");
    await t.studio.train();
    expect(t.engine.analyse).toHaveBeenCalledTimes(4);
    // Another threshold keeps the training; a head of an older model gives the new model's own.
    await t.studio.setThreshold(0.4);
    expect(t.head()).toMatchObject({ weights: [3, 4], threshold: 0.4, recordings: 4 });
    t.setHead({ ...(t.head() as WakewordHead), version: "1" });
    expect(t.studio.threshold()).toBe(0.6);
    await t.studio.forgetHead();
    expect(t.head()).toBeNull();
    expect(t.stored.size).toBe(4);
  });

  it("the trial shows the score and what was heard, and closes the microphone", async () => {
    const t = setup();
    await t.studio.open();
    await t.studio.startTrial();
    t.emit({ type: "score", score: 0.7 });
    t.emit({ type: "heard" });
    expect(t.studio.getState().work).toEqual({ type: "try", score: 0.7, heard: 1 });
    await t.studio.train(); // one thing at a time
    expect(t.engine.train).not.toHaveBeenCalled();
    t.studio.stopTrial();
    expect(t.mic.open).toBe(0);
    await t.studio.startTrial();
    t.studio.close();
    expect(t.mic.open).toBe(0);
    expect(t.studio.getState().work).toBeNull();
  });

  it("without a model there is no training, trial or sensitivity, and no error; the recordings can still go", async () => {
    const t = setup();
    await t.studio.open();
    await t.studio.upload([t.file("a", 1)], "phrase");
    t.installed.model = null;
    await t.studio.open();
    await t.studio.train();
    await t.studio.startTrial();
    await t.studio.setThreshold(0.3);
    expect([t.engine.train, t.engine.listen, t.api.setHead].map((f) => f.mock.calls.length)).toEqual([0, 0, 0]);
    expect(t.mic.port).toBeNull();
    expect(t.studio.getState()).toMatchObject({ work: null, message: { type: "uploaded" } }); // as before, no error
    await t.studio.clear();
    expect(t.studio.getState()).toMatchObject({ recordings: [], message: null });
  });

  it("plays, deletes and clears", async () => {
    const t = setup();
    await t.studio.open();
    await t.studio.upload([t.file("a", 1), t.file("b", 1)], "phrase");
    await t.studio.play("r1");
    expect(t.played).toEqual([bytesToBase64(encodeWav(new Float32Array(RATE)))]);
    await t.studio.remove("r1");
    expect(t.studio.getState().recordings).toHaveLength(1);
    await t.studio.play("r1");
    expect(t.studio.getState().message).toEqual({ type: "error", code: "unknown_item" });
    await t.studio.clear();
    expect(t.studio.getState().recordings).toEqual([]);
  });

  it("the words for it", () => {
    const head = { version: "1", trainedAt: "2026-12-25T00:00:00Z", recordings: 38 };
    expect(wakeHeadText(MODEL, null, false)).toContain("hazır model");
    expect(wakeHeadText(MODEL, head, false)).toContain("Yeniden eğit");
    expect(wakeHeadText(MODEL, head, true)).toContain("38 kayıtla");
    expect(wakeMessageLines({ type: "trained", before: RESULT, after: { ...RESULT, heard: 3, falseAlarms: 0 } })).toEqual([
      "Tanınan örnek: önce 1/3, şimdi 3/3.",
      "“Hey Shadow değil” kayıtlarında (79 sn) yanlış uyanma: önce 5, şimdi 0.",
    ]);
    expect(wakeMessageLines({ type: "error", code: "closed" })).toEqual([]);
  });
});
