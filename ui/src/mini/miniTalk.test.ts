import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
    cancelTalk: vi.fn(() => set({ capture: "off" })),
  };
  const talk = new MiniTalk(controller);
  const seen: string[] = [];
  talk.subscribe(() => seen.push(`${talk.status()}/${state.capture}`));
  const detach = talk.attach();
  return { controller, talk, set, seen, detach, connect: (s = UP) => set({ connection: { status: "connected" } as State["connection"], services: s }) };
}

const flush = () => vi.advanceTimersByTimeAsync(0);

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
