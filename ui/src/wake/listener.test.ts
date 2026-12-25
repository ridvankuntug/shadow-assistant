import { describe, expect, it, vi } from "vitest";
import type { AssistantController, WakeSource } from "../assistant/controller.ts";
import { initialState, type AssistantState } from "../assistant/state.ts";
import type { WakewordHead, WakewordModel } from "../protocol/types.ts";
import { RETRY_MS, WakeListener, type Tools } from "./listener.ts";
import type { WakeEvent } from "./pipeline.ts";
import { encodeWav } from "./wav.ts";

const HEAD = { version: "1" } as WakewordHead;
const MODEL = { version: "1" } as WakewordModel;
const tick = () => new Promise((r) => setTimeout(r, 0));

function setup(o: { micError?: () => unknown; ready?: () => Promise<void> } = {}) {
  let state: AssistantState = { ...initialState, connection: { ...initialState.connection, status: "connected" }, features: ["wakeword"], wakewordModel: MODEL };
  const subs = new Set<() => void>();
  const set = (patch: Partial<AssistantState>) => {
    state = { ...state, ...patch };
    for (const l of [...subs]) l();
  };
  const sent: (string | null)[] = [];
  let wake: WakeSource | null = null;
  const controller = {
    getState: () => state,
    subscribe: (l: () => void) => {
      subs.add(l);
      return () => subs.delete(l);
    },
    beginWake: vi.fn((s: WakeSource) => {
      wake = s;
      set({ capture: "recording" });
      return true;
    }),
    sendWake: vi.fn((s: WakeSource, data: string | null) => {
      if (s !== wake) return;
      wake = null;
      sent.push(data);
      set({ capture: "off" });
    }),
  } as unknown as Pick<AssistantController, "getState" | "subscribe" | "beginWake" | "sendWake">;
  let emit: (e: WakeEvent) => void = () => {};
  const mic = { open: 0, opened: 0 };
  let ended: () => void = () => {};
  let failed: (m: string, unusable: boolean) => void = () => {};
  const session = { ready: Promise.resolve(), port: {} as MessagePort, setHead: vi.fn(), setSpeaking: vi.fn(), finish: vi.fn(), stop: vi.fn() };
  const models: string[] = [];
  const tools: Tools = {
    engine: async (model) => ({
      listen: (l) => {
        models.push(model.version);
        emit = l.onEvent;
        failed = l.onFailed;
        return o.ready ? { ...session, ready: o.ready() } : session;
      },
    }),
    openCapture: async (_to, onEnded) => {
      ended = onEnded;
      const err = o.micError?.();
      if (err) throw err;
      mic.open++;
      mic.opened++;
      return { stop: () => mic.open-- };
    },
    encodeWav,
  };
  const load = vi.fn(async () => tools);
  const listener = new WakeListener(controller, load);
  const detach = listener.attach();
  const on = { enabled: true, visible: true, held: false };
  return { ended: () => ended(), failed: () => failed("x", false), unusable: () => failed("x", true), listener, set, sent, mic, models, session, load, detach, on, emit: (e: WakeEvent) => emit(e), cancel: () => (wake?.cancel(), (wake = null), set({ capture: "off" })), controller };
}

describe("WakeListener", () => {
  it("without a model nothing is loaded and the microphone stays closed", async () => {
    const t = setup();
    for (const wakewordModel of [null, undefined]) {
      t.set({ wakewordModel });
      t.listener.set(t.on);
      await tick();
      expect([t.load.mock.calls.length, t.mic.opened, t.listener.status()]).toEqual([0, 0, "off"]);
    }
  });

  it("another model: starts again with it; none any more: closes", async () => {
    const t = setup();
    t.listener.set(t.on);
    await tick();
    t.set({ wakewordModel: { ...MODEL, version: "2" } });
    await tick();
    expect(t.models).toEqual(["1", "2"]);
    expect([t.mic.open, t.session.stop.mock.calls.length, t.listener.status()]).toEqual([1, 1, "listening"]);
    t.set({ wakewordModel: null });
    expect([t.mic.open, t.listener.status()]).toEqual([0, "off"]);
  });

  it("loads nothing while it is off or in the background", async () => {
    const t = setup();
    t.listener.set({ ...t.on, enabled: false });
    t.listener.set({ ...t.on, visible: false });
    await tick();
    expect(t.load).not.toHaveBeenCalled();
    t.listener.set(t.on);
    await tick();
    expect(t.listener.status()).toBe("listening");
  });

  it("closes the microphone at once for the background, a recording, speech, a card and a lost connection", async () => {
    const busy: Partial<AssistantState>[] = [
      { capture: "starting" },
      { playing: "t1" },
      { awaitingSpeech: "t1" },
      { serverState: "awaiting_confirm" },
      { connection: { ...initialState.connection, status: "reconnecting" } },
      { services: [{ name: "whisper-svc", status: "down", checkedAt: 1 }] },
    ] as Partial<AssistantState>[];
    const free = { capture: "off", playing: null, awaitingSpeech: null, serverState: "idle", services: [], connection: { ...initialState.connection, status: "connected" } } as Partial<AssistantState>;
    const t = setup();
    t.listener.set(t.on);
    for (const patch of busy) {
      await tick();
      expect(t.mic.open).toBe(1);
      t.set(patch);
      expect(t.mic.open, JSON.stringify(patch)).toBe(0);
      expect(t.listener.status()).toBe("off");
      t.set(free);
    }
    await tick();
    t.listener.set({ ...t.on, visible: false });
    expect(t.mic.open).toBe(0);
    t.listener.set({ ...t.on, held: true });
    await tick();
    expect(t.mic.open).toBe(0);
    t.listener.set(t.on);
    await tick();
    expect(t.mic.open).toBe(1);
    t.detach();
    expect(t.mic.open).toBe(0);
  });

  it("goes on listening while Shadow speaks when that is switched on, but not over its own “Hey Shadow” or a card", async () => {
    const t = setup();
    t.set({ wakewordWhileSpeaking: true, messages: [{ turnId: "t1", role: "assistant", text: "Her şey yolunda." }] as unknown as AssistantState["messages"] });
    t.listener.set(t.on);
    await tick();
    expect(t.session.setSpeaking).not.toHaveBeenCalled();
    t.set({ playing: "t1" });
    expect(t.mic).toEqual({ open: 1, opened: 1 }); // the same microphone
    expect(t.session.setSpeaking.mock.calls).toEqual([[true]]);
    t.set({ playing: null });
    t.set({ playing: "t1" });
    expect(t.session.setSpeaking.mock.calls).toEqual([[true], [false], [true]]);
    t.emit({ type: "heard" });
    t.emit({ type: "command", pcm: null });
    expect(t.sent).toEqual([null]);
    t.set({ serverState: "awaiting_confirm" });
    expect(t.mic.open).toBe(0);
    t.set({ serverState: "idle" });
    await tick();
    expect(t.mic.open).toBe(1);
    t.set({ messages: [{ turnId: "t1", role: "assistant", text: "Hey Shadow demen yeterli." }] as unknown as AssistantState["messages"] });
    expect(t.mic.open).toBe(0);
    t.set({ playing: null });
    await tick();
    expect(t.mic.open).toBe(1);
    t.set({ wakewordWhileSpeaking: false, messages: [], playing: "t2" });
    expect(t.mic.open).toBe(0);
  });

  it("a microphone that opens too late is closed again", async () => {
    const t = setup();
    t.listener.set(t.on);
    t.listener.set({ ...t.on, visible: false });
    await tick();
    expect(t.mic.open).toBe(0);
  });

  it("sends the command and goes on listening with the same microphone", async () => {
    const t = setup();
    t.listener.set(t.on);
    await tick();
    t.emit({ type: "heard" });
    expect(t.mic.open).toBe(1);
    t.emit({ type: "command", pcm: Float32Array.from([1, 2]) });
    t.emit({ type: "heard" });
    t.emit({ type: "command", pcm: null });
    expect(t.sent).toEqual([btoa(String.fromCharCode(...encodeWav(Float32Array.from([1, 2])))), null]);
    expect(t.mic).toEqual({ open: 1, opened: 1 });
  });

  it("a cancelled command is not sent and it starts anew; the background drops one too", async () => {
    const t = setup();
    t.listener.set(t.on);
    await tick();
    t.emit({ type: "heard" });
    t.cancel();
    await tick();
    expect(t.sent).toEqual([]);
    expect(t.mic).toEqual({ open: 1, opened: 2 });
    t.emit({ type: "heard" });
    t.listener.set({ ...t.on, visible: false });
    expect(t.sent).toEqual([null]);
    expect(t.mic.open).toBe(0);
  });

  it("without the permission it stays quiet until a recording was made or the app returns", async () => {
    let error: unknown = new DOMException("no", "NotAllowedError");
    const t = setup({ micError: () => error });
    t.listener.set(t.on);
    await tick();
    expect(t.listener.status()).toBe("blocked");
    t.set({ serverState: "thinking" });
    await tick();
    expect(t.load).toHaveBeenCalledTimes(1);
    t.listener.set({ ...t.on, visible: false });
    t.listener.set(t.on);
    await tick();
    expect(t.load).toHaveBeenCalledTimes(2);
    expect(t.listener.status()).toBe("blocked");
    error = null;
    t.set({ capture: "recording" });
    t.set({ capture: "off" });
    await tick();
    expect(t.listener.status()).toBe("listening");
  });

  it("another failure is said, and tried again on the next return", async () => {
    let error: unknown = new Error("busy");
    const t = setup({ micError: () => error });
    t.listener.set(t.on);
    await tick();
    expect(t.listener.status()).toBe("failed");
    error = null;
    t.listener.set({ ...t.on, visible: false });
    t.listener.set(t.on);
    await tick();
    expect(t.listener.status()).toBe("listening");
  });

  it("a microphone taken away, or a dead thread, is shown and tried again after a while", async () => {
    vi.useFakeTimers();
    try {
      const t = setup();
      t.listener.set(t.on);
      await vi.advanceTimersByTimeAsync(0);
      for (const lose of [t.ended, t.failed]) {
        lose();
        expect(t.listener.status()).toBe("failed");
        await vi.advanceTimersByTimeAsync(RETRY_MS - 1);
        expect(t.listener.status()).toBe("failed");
        await vi.advanceTimersByTimeAsync(1);
        expect(t.listener.status()).toBe("listening");
      }
      t.failed();
      t.detach();
      const { opened } = t.mic;
      await vi.advanceTimersByTimeAsync(RETRY_MS * 2);
      expect(t.mic.opened).toBe(opened);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a model that does not run is not tried again, also after a reconnect; another one is", async () => {
    vi.useFakeTimers();
    try {
      const t = setup({ ready: () => new Promise(() => {}) });
      t.listener.set(t.on);
      await vi.advanceTimersByTimeAsync(0);
      t.unusable();
      expect(t.listener.status()).toBe("unusable");
      t.listener.set({ ...t.on, visible: false });
      t.listener.set(t.on);
      t.set({ wakewordModel: undefined });
      t.set({ wakewordModel: { ...MODEL } });
      await vi.advanceTimersByTimeAsync(RETRY_MS * 3);
      expect([t.listener.status(), t.models.length, t.mic.opened]).toEqual(["unusable", 1, 0]);
      t.set({ wakewordModel: { ...MODEL, version: "2" } });
      await vi.advanceTimersByTimeAsync(0);
      expect(t.models).toEqual(["1", "2"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("opens the microphone only when the models are ready", async () => {
    let ready: () => void = () => {};
    const t = setup({ ready: () => new Promise((r) => (ready = r)) });
    t.listener.set(t.on);
    await tick();
    expect(t.mic.opened).toBe(0);
    ready();
    await tick();
    expect(t.mic.open).toBe(1);
    const dead = setup({ ready: () => Promise.reject(new Error("no models")) });
    dead.listener.set(dead.on);
    await tick();
    expect(dead.mic.opened).toBe(0);
    expect(dead.listener.status()).toBe("failed");
  });

  it("not while the Core still works on the recording before", async () => {
    const t = setup();
    t.listener.set(t.on);
    await tick();
    t.set({ wakeTurn: { id: "t1", over: null } });
    expect(t.mic.open).toBe(0);
    t.set({ wakeTurn: null });
    await tick();
    expect(t.mic.open).toBe(1);
  });

  it("a new personal head is used at once", async () => {
    const t = setup();
    t.listener.set(t.on);
    await tick();
    t.set({ wakewordHead: HEAD });
    expect(t.session.setHead).toHaveBeenCalledWith(HEAD);
    expect(t.mic.opened).toBe(1);
  });

  it("not with a Core that does not know it", async () => {
    const t = setup();
    t.set({ features: [] });
    t.listener.set(t.on);
    await tick();
    expect(t.load).not.toHaveBeenCalled();
  });
});
