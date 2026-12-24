import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AssistantState } from "../assistant/state.ts";
import { SERVICES_WAIT_MS, TrayTalk, WISH_MS, type TalkWindow } from "./trayTalk.ts";

type Key = { key: string; repeat: boolean; altKey?: boolean; preventDefault: () => void };
type State = Pick<AssistantState, "capture" | "connection" | "services">;

const UP: State["services"] = [{ name: "whisper-svc", status: "ok", checkedAt: 0 }];
const DOWN: State["services"] = [{ name: "whisper-svc", status: "down", detail: "timeout", checkedAt: 0 }];

function setup(opts: { hash?: string; status?: State["connection"]["status"]; services?: State["services"] } = {}) {
  let state = {
    capture: "off",
    connection: { status: opts.status ?? "connected" },
    services: opts.services ?? UP,
  } as State;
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
  };
  const on = { hashchange: new Set<() => void>(), keydown: new Set<(e: Key) => void>() };
  const location = { hash: opts.hash ?? "", pathname: "/", search: "" };
  const replaced: string[] = [];
  const win = {
    location,
    history: {
      replaceState: (_d: unknown, _u: string, url: string) => {
        replaced.push(url);
        location.hash = "";
      },
    },
    addEventListener: (type: "hashchange" | "keydown", l: never) => void on[type].add(l),
    removeEventListener: (type: "hashchange" | "keydown", l: never) => void on[type].delete(l),
  } as unknown as TalkWindow;
  const latched: boolean[] = [];
  const talk = new TrayTalk(controller, () => Date.now());
  const detach = talk.attach(win, (v) => latched.push(v));
  return {
    controller,
    set,
    latched,
    replaced,
    location,
    on,
    detach,
    attach: () => talk.attach(win, (v) => latched.push(v)),
    connect: (services: State["services"] = UP) =>
      set({ connection: { status: "connected" } as State["connection"], services }),
    navigate: (hash: string) => {
      location.hash = hash;
      for (const l of [...on.hashchange]) l();
    },
    press: (key = "F24", repeat = false) => {
      const e = { key, repeat, altKey: true, preventDefault: vi.fn() };
      for (const l of [...on.keydown]) l(e);
      return e;
    },
  };
}

const flush = () => vi.advanceTimersByTimeAsync(0);

describe("tray talk (#ptt, F24)", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("#ptt at load: the hash is dropped at once, recording starts latched once connected", async () => {
    const t = setup({ hash: "#ptt", status: "connecting", services: [] });
    expect(t.replaced).toEqual(["/"]);
    expect(t.controller.startTalk).not.toHaveBeenCalled();
    t.connect();
    expect(t.controller.startTalk).not.toHaveBeenCalled(); // never inside the dispatch
    await flush();
    expect(t.controller.startTalk).toHaveBeenCalledTimes(1);
    expect(t.latched).toEqual([true]);
    t.set({ capture: "off" });
    await flush();
    expect(t.controller.startTalk).toHaveBeenCalledTimes(1); // one wish, one recording
  });

  it("#ptt in an open page starts at once; while recording it changes nothing", () => {
    const t = setup();
    t.navigate("#ptt");
    expect(t.controller.startTalk).toHaveBeenCalledTimes(1);
    t.navigate("#ptt");
    expect(t.location.hash).toBe("");
    expect(t.controller.startTalk).toHaveBeenCalledTimes(1);
    expect(t.controller.stopTalk).not.toHaveBeenCalled();
  });

  it("the wish is dropped when the connection takes too long", async () => {
    const t = setup({ hash: "#ptt", status: "connecting" });
    await vi.advanceTimersByTimeAsync(WISH_MS);
    t.connect();
    await flush();
    expect(t.controller.startTalk).not.toHaveBeenCalled();
  });

  it("speech-to-text down: no recording, also not when it comes back", async () => {
    const t = setup({ hash: "#ptt", status: "connecting", services: [] });
    t.connect([]);
    await flush();
    expect(t.controller.startTalk).not.toHaveBeenCalled(); // the services frame is still to come
    t.set({ services: DOWN });
    await flush();
    t.set({ services: UP });
    await flush();
    expect(t.controller.startTalk).not.toHaveBeenCalled();
    t.set({ services: DOWN });
    t.press();
    expect(t.controller.startTalk).not.toHaveBeenCalled();
  });

  it("a Core that sends no services list is waited for only shortly", async () => {
    const t = setup({ hash: "#ptt", services: [] });
    await vi.advanceTimersByTimeAsync(SERVICES_WAIT_MS);
    expect(t.controller.startTalk).toHaveBeenCalledTimes(1);
  });

  it("F24 toggles: start, send, nothing while sending", () => {
    const t = setup();
    const e = t.press();
    expect(e.preventDefault).toHaveBeenCalled();
    expect(t.controller.startTalk).toHaveBeenCalledTimes(1);
    t.press("F24", true); // auto-repeat
    expect(t.controller.stopTalk).not.toHaveBeenCalled();
    t.press();
    expect(t.controller.stopTalk).toHaveBeenCalledTimes(1);
    expect(t.latched).toEqual([true, false]);
    t.press();
    expect(t.controller.startTalk).toHaveBeenCalledTimes(1);
    expect(t.controller.stopTalk).toHaveBeenCalledTimes(1);
  });

  it("a second press while still waiting takes the wish back; a third one wishes again", async () => {
    const t = setup({ hash: "#ptt", status: "connecting" });
    t.press();
    t.connect();
    await flush();
    expect(t.controller.startTalk).not.toHaveBeenCalled();
    t.set({ connection: { status: "connecting" } as State["connection"] });
    t.press();
    t.connect();
    await flush();
    expect(t.controller.startTalk).toHaveBeenCalledTimes(1);
  });

  it("a press after an expired wish is a new wish", async () => {
    const t = setup({ hash: "#ptt", status: "connecting" });
    await vi.advanceTimersByTimeAsync(WISH_MS);
    t.press();
    t.connect();
    await flush();
    expect(t.controller.startTalk).toHaveBeenCalledTimes(1);
  });

  it("other keys and hashes are ignored; detached it listens to nothing", () => {
    const t = setup();
    expect(t.press("F23").preventDefault).not.toHaveBeenCalled();
    t.navigate("#dev");
    expect(t.location.hash).toBe("#dev");
    expect(t.controller.startTalk).not.toHaveBeenCalled();
    t.detach();
    expect(t.on.hashchange.size + t.on.keydown.size).toBe(0);
  });

  it("a wish survives a re-attach (StrictMode mounts twice)", async () => {
    const t = setup({ hash: "#ptt", status: "connecting" });
    t.detach();
    t.attach();
    t.connect();
    await flush();
    expect(t.controller.startTalk).toHaveBeenCalledTimes(1);
  });
});
