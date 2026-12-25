import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WakeSource } from "../assistant/controller.ts";
import type { AssistantState } from "../assistant/state.ts";
import { MiniTalk, SERVICES_WAIT_MS, WISH_MS } from "./miniTalk.ts";

type State = Pick<AssistantState, "capture" | "connection" | "services">;

const UP: State["services"] = [{ name: "whisper-svc", status: "ok", checkedAt: 0 }];
const DOWN: State["services"] = [{ name: "whisper-svc", status: "down", detail: "timeout", checkedAt: 0 }];

function setup(status: State["connection"]["status"] = "connected", services = UP) {
  let state = { capture: "off", connection: { status }, services } as State;
  const listeners = new Set<() => void>();
  const set = (patch: Partial<State>) => {
    state = { ...state, ...patch };
    for (const l of [...listeners]) l();
  };
  const controller = {
    getState: () => state,
    subscribe: (l: () => void) => {
      listeners.add(l);
      return () => void listeners.delete(l);
    },
    startTalk: vi.fn(async () => set({ capture: "recording" })),
    stopTalk: vi.fn(async () => set({ capture: "sending" })),
    cancelTalk: vi.fn((speakOn?: boolean) => (void speakOn, set({ capture: "off" }))),
    beginWake: vi.fn((source: WakeSource) => {
      void source;
      if (state.capture !== "off") return false;
      set({ capture: "recording" });
      return true;
    }),
    sendWake: vi.fn((source: WakeSource, data: string | null) => {
      void source;
      set({ capture: data === null ? "off" : "sending" });
      return data === null ? null : "w1";
    }),
    dropWakeTurn: vi.fn((id: string) => void id),
  };
  const talk = new MiniTalk(controller);
  const seen: string[] = [];
  talk.subscribe(() => seen.push(`${talk.status()}/${state.capture}`));
  const detach = talk.attach();
  return { controller, talk, set, seen, detach, connect: (s = UP) => set({ connection: { status: "connected" } as State["connection"], services: s }) };
}

const flush = () => vi.advanceTimersByTimeAsync(0);

describe("mini window, \"Hey Shadow\" heard by the tray (T42)", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());
  const sent = (t: ReturnType<typeof setup>) => t.controller.sendWake.mock.calls.map(([, data]) => data);

  it("a press over the recording: the cut answer goes on only when the press cannot start at once", async () => {
    for (const [services, status, speakOn] of [[UP, "connected", false], [DOWN, "connected", true], [[], "connected", true], [UP, "reconnecting", true]] as const) {
      const t = setup(status, services as State["services"]);
      t.talk.wakeListening();
      t.talk.press();
      expect(t.controller.cancelTalk.mock.calls, `${status} ${services.length}`).toEqual([[speakOn]]);
      expect(t.controller.startTalk).toHaveBeenCalledTimes(speakOn ? 0 : 1);
      await flush();
    }
  });

  it("listening, then the tray's recording is sent; the page's microphone stays closed", () => {
    const t = setup();
    t.talk.wakeListening();
    expect(t.talk.wakeRuns()).toBe(true);
    t.talk.wakeAudio("UklG");
    expect(sent(t)).toEqual(["UklG"]);
    expect(t.talk.wakeRuns()).toBe(false);
    expect(t.talk.status()).toBe("none");
    expect(t.controller.startTalk).not.toHaveBeenCalled();
  });

  it("nothing said, or a sound without a start: nothing is sent", () => {
    const t = setup();
    t.talk.wakeAudio("UklG");
    t.talk.wakeCancel();
    expect(sent(t)).toEqual([]);
    t.talk.wakeListening();
    t.talk.wakeCancel();
    expect(sent(t)).toEqual([null]);
  });

  it("Esc drops it; what the tray still sends is ignored", () => {
    const t = setup();
    t.talk.wakeListening();
    t.talk.cancel();
    t.talk.wakeAudio("UklG");
    expect(t.controller.cancelTalk).toHaveBeenCalledTimes(1);
    expect(sent(t)).toEqual([]);
  });

  it("the talk key wins over it", () => {
    const t = setup();
    t.talk.wakeListening();
    t.talk.press();
    expect(t.controller.startTalk).toHaveBeenCalledTimes(1);
    t.talk.wakeAudio("UklG");
    expect(sent(t)).toEqual([]);
  });

  it("not while the page records already", () => {
    const t = setup();
    t.talk.press();
    t.talk.wakeListening();
    expect(t.talk.wakeRuns()).toBe(false);
  });

  it("the recording waits for the connection, but not for ever", async () => {
    const t = setup("connecting", []);
    t.talk.wakeListening();
    t.talk.wakeAudio("UklG");
    expect(sent(t)).toEqual([]);
    t.connect();
    await flush();
    expect(sent(t)).toEqual(["UklG"]);

    const late = setup("connecting", []);
    late.talk.wakeListening();
    late.talk.wakeAudio("UklG");
    await vi.advanceTimersByTimeAsync(WISH_MS);
    expect(sent(late)).toEqual([null]);
    expect(late.talk.status()).toBe("offline");
  });

  it("a second one does not take the place of a recording that waits for the connection", async () => {
    const t = setup("connecting", []);
    t.talk.wakeListening();
    t.talk.wakeAudio("QQ==");
    expect(t.talk.wakeRuns()).toBe(false); // the tray is told to wait
    t.talk.wakeListening();
    t.talk.wakeAudio("Qg==");
    t.talk.wakeCancel();
    t.connect();
    await flush();
    expect(sent(t)).toEqual(["QQ=="]);
  });

  describe("“Yanlış uyandı”", () => {
    it("is for a wake the tray offers it for, from the detection until something else takes over", () => {
      const t = setup();
      t.talk.wakeListening();
      expect(t.talk.wakeReport()).toBeNull(); // an older tray
      t.talk.wakeCancel();
      const told = vi.fn();
      t.talk.subscribe(told);
      t.talk.wakeListening(true);
      expect(t.talk.wakeReport()).toEqual({ turn: null });
      expect(told).toHaveBeenCalled();
      t.talk.wakeAudio("UklG");
      expect(t.talk.wakeReport()).toEqual({ turn: "w1" });
      const over: ((x: ReturnType<typeof setup>) => void)[] = [(x) => x.talk.wakeCancel(), (x) => x.talk.cancel(), (x) => x.talk.press(), (x) => x.talk.wakeListening(), (x) => x.controller.beginWake.mock.calls[0]?.[0].cancel()];
      for (const end of over) {
        const x = setup();
        x.talk.wakeListening(true);
        end(x);
        expect(x.talk.wakeReport()).toBeNull();
      }
    });

    it("not for a wake the page has no use for", () => {
      const t = setup();
      t.talk.press();
      t.talk.wakeListening(true);
      expect(t.talk.wakeReport()).toBeNull();
    });

    it("while it is recorded: the recording is dropped and what it cut off goes on; a second click is nothing", () => {
      const t = setup();
      t.talk.wakeListening(true);
      expect(t.talk.dropFalseWake()).toBe(true);
      expect(t.controller.cancelTalk.mock.calls).toEqual([[true]]);
      expect(t.talk.dropFalseWake()).toBe(false);
      t.talk.wakeAudio("UklG"); // crossed with the click
      expect(sent(t)).toEqual([]);
      expect(t.controller.cancelTalk).toHaveBeenCalledTimes(1);
    });

    it("once it was sent: its turn is dropped", () => {
      const t = setup();
      t.talk.wakeListening(true);
      t.talk.wakeAudio("UklG");
      expect(t.talk.dropFalseWake()).toBe(true);
      expect(t.talk.dropFalseWake()).toBe(false);
      expect(t.controller.dropWakeTurn.mock.calls).toEqual([["w1"]]);
      expect(t.controller.cancelTalk).not.toHaveBeenCalled();
    });

    it("also for one that could not be sent, whose reason is on screen; it goes with it", () => {
      const t = setup("connected", DOWN);
      t.talk.wakeListening(true);
      t.talk.wakeAudio("UklG");
      expect(t.talk.status()).toBe("stt");
      expect(t.talk.wakeReport()).toEqual({ turn: null });
      t.talk.dropFalseWake();
      expect(t.talk.status()).toBe("none");
    });

    it("waiting for the connection: it is not sent later", async () => {
      const t = setup("connecting", []);
      t.talk.wakeListening(true);
      t.talk.wakeAudio("UklG");
      t.talk.dropFalseWake();
      t.connect();
      await flush();
      expect(sent(t)).toEqual([]);
    });
  });

  it("without speech to text it says so", () => {
    const t = setup("connected", DOWN);
    t.talk.wakeListening();
    t.talk.wakeAudio("UklG");
    expect(sent(t)).toEqual([null]);
    expect(t.talk.status()).toBe("stt");
  });
});

describe("mini window talk key", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("the first press starts, the second sends, a third while sending does nothing", () => {
    const t = setup();
    t.talk.press();
    expect(t.controller.startTalk).toHaveBeenCalledTimes(1);
    t.talk.press();
    expect(t.controller.stopTalk).toHaveBeenCalledTimes(1);
    t.talk.press();
    expect(t.controller.startTalk).toHaveBeenCalledTimes(1);
    expect(t.controller.stopTalk).toHaveBeenCalledTimes(1);
  });

  it("a press before the connection waits for it, then starts once", async () => {
    const t = setup("connecting", []);
    t.talk.press();
    expect(t.talk.status()).toBe("waiting");
    t.connect();
    expect(t.controller.startTalk).not.toHaveBeenCalled(); // never inside the dispatch
    await flush();
    expect(t.controller.startTalk).toHaveBeenCalledTimes(1);
    expect(t.seen).toEqual(["waiting/off", "none/recording"]); // no moment with neither
    t.set({ capture: "off" });
    await vi.advanceTimersByTimeAsync(WISH_MS);
    expect(t.controller.startTalk).toHaveBeenCalledTimes(1);
    expect(t.talk.status()).toBe("none");
  });

  it("no connection in time: offline, and it never starts later", async () => {
    const t = setup("reconnecting");
    t.talk.press();
    await vi.advanceTimersByTimeAsync(WISH_MS);
    expect(t.talk.status()).toBe("offline");
    t.connect();
    await flush();
    expect(t.controller.startTalk).not.toHaveBeenCalled();
    t.talk.press(); // a new wish
    expect(t.controller.startTalk).toHaveBeenCalledTimes(1);
  });

  it("speech-to-text down: says so, also when it comes back", async () => {
    const t = setup("connecting", []);
    t.talk.press();
    t.connect([]);
    await flush();
    expect(t.talk.status()).toBe("waiting"); // the services frame is still to come
    t.set({ services: DOWN });
    await flush();
    expect(t.talk.status()).toBe("stt");
    t.set({ services: UP });
    await flush();
    expect(t.controller.startTalk).not.toHaveBeenCalled();
  });

  it("a Core that sends no services list is waited for only shortly", async () => {
    const t = setup("connected", []);
    t.talk.press();
    await vi.advanceTimersByTimeAsync(SERVICES_WAIT_MS);
    expect(t.controller.startTalk).toHaveBeenCalledTimes(1);
  });

  it("a second press while waiting takes the wish back; a third one wishes again", async () => {
    const t = setup("connecting");
    t.talk.press();
    t.talk.press();
    expect(t.talk.status()).toBe("none");
    t.connect();
    await flush();
    expect(t.controller.startTalk).not.toHaveBeenCalled();
    t.talk.press();
    expect(t.controller.startTalk).toHaveBeenCalledTimes(1);
  });

  it("cancel drops a wish or a recording without sending", async () => {
    const t = setup("connecting");
    t.talk.press();
    t.talk.cancel();
    t.connect();
    await flush();
    expect(t.controller.startTalk).not.toHaveBeenCalled();
    t.talk.press();
    t.talk.cancel();
    expect(t.controller.cancelTalk).toHaveBeenCalledTimes(2);
    expect(t.controller.stopTalk).not.toHaveBeenCalled();
  });

  it("detached it starts nothing", async () => {
    const t = setup("connecting");
    t.talk.press();
    t.detach();
    t.connect();
    await vi.advanceTimersByTimeAsync(WISH_MS);
    expect(t.controller.startTalk).not.toHaveBeenCalled();
    expect(t.talk.status()).toBe("none");
  });
});
