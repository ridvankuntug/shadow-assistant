import { describe, expect, it, vi } from "vitest";
import { createAndroidAdapter, type AndroidWindow, type ShadowAndroidBridge } from "../platform/android.ts";
import { createWebAdapter } from "../platform/web.ts";
import { startBackHandling } from "./backLayer.ts";
import { BackLevel, backOnEscape, connectHostBack, createBackStack, type HostBack } from "./backStack.ts";

describe("back stack", () => {
  it("has nothing to close when empty", () => {
    const stack = createBackStack();
    expect(stack.has()).toBe(false);
    expect(stack.back()).toBe(false);
  });

  it("closes the latest opened layer first (LIFO)", () => {
    const stack = createBackStack();
    const closed: string[] = [];
    const offA = stack.push(() => closed.push("a"));
    const offB = stack.push(() => closed.push("b"));
    expect(stack.back()).toBe(true);
    expect(closed).toEqual(["b"]);
    offB();
    expect(stack.back()).toBe(true);
    expect(closed).toEqual(["b", "a"]);
    offA();
    expect(stack.back()).toBe(false);
  });

  it("asks the top layer to close but keeps it until its owner removes it", () => {
    const stack = createBackStack();
    const close = vi.fn();
    stack.push(close);
    stack.back();
    stack.back();
    expect(close).toHaveBeenCalledTimes(2);
    expect(stack.has()).toBe(true);
  });

  it("removes a layer from the middle and ignores a second removal", () => {
    const stack = createBackStack();
    const closed: string[] = [];
    stack.push(() => closed.push("a"));
    const offB = stack.push(() => closed.push("b"));
    stack.push(() => closed.push("c"));
    offB();
    offB();
    stack.back();
    expect(closed).toEqual(["c"]);
  });

  it("puts a higher level on top whatever opened last", () => {
    const stack = createBackStack();
    const closed: string[] = [];
    const offUpdate = stack.push(() => closed.push("update"), BackLevel.updateScreen);
    const offCore = stack.push(() => closed.push("core"), BackLevel.coreScreen);
    stack.push(() => closed.push("panel"), BackLevel.page);
    stack.back();
    offUpdate();
    stack.back();
    offCore();
    stack.back();
    expect(closed).toEqual(["update", "core", "panel"]);
  });

  it("reports only changes of whether anything is open", () => {
    const stack = createBackStack();
    const seen: boolean[] = [];
    stack.subscribe((has) => seen.push(has));
    const offA = stack.push(() => {});
    const offB = stack.push(() => {});
    offA();
    offB();
    expect(seen).toEqual([true, false]);
  });
});

function fakeHost() {
  const reports: boolean[] = [];
  let listener: (() => void) | null = null;
  const host: HostBack = {
    report: (has) => reports.push(has),
    onBack(l) {
      listener = l;
      return () => {
        listener = null;
      };
    },
  };
  return { host, reports, press: () => listener?.() };
}

describe("host Back", () => {
  it("reports the current state at once and each change", () => {
    const stack = createBackStack();
    const { host, reports } = fakeHost();
    const off = stack.push(() => {});
    connectHostBack(stack, host);
    off();
    expect(reports).toEqual([true, false]);
  });

  it("closes the top layer on the host's Back (handled)", () => {
    const stack = createBackStack();
    const { host, press } = fakeHost();
    const close = vi.fn();
    stack.push(close);
    connectHostBack(stack, host);
    press();
    expect(close).toHaveBeenCalledOnce();
  });

  it("does nothing on a Back that finds no layer (not handled)", () => {
    const stack = createBackStack();
    const { host, press } = fakeHost();
    connectHostBack(stack, host);
    expect(() => press()).not.toThrow();
  });

  it("stops after disconnecting", () => {
    const stack = createBackStack();
    const { host, reports, press } = fakeHost();
    const close = vi.fn();
    const disconnect = connectHostBack(stack, host);
    disconnect();
    stack.push(close);
    press();
    expect(close).not.toHaveBeenCalled();
    expect(reports).toEqual([false, false]);
  });

  it("reports no layers on disconnect, so the host does not keep a stale true", () => {
    const stack = createBackStack();
    const { host, reports } = fakeHost();
    stack.push(() => {});
    const disconnect = connectHostBack(stack, host);
    disconnect();
    expect(reports).toEqual([true, false]);
  });
});

describe("Escape", () => {
  const key = (k: string, defaultPrevented = false) => ({ key: k, defaultPrevented, preventDefault: vi.fn() });

  it("closes the top layer and consumes the key", () => {
    const stack = createBackStack();
    const close = vi.fn();
    stack.push(close);
    const e = key("Escape");
    backOnEscape(stack, e);
    expect(close).toHaveBeenCalledOnce();
    expect(e.preventDefault).toHaveBeenCalled();
  });

  it("leaves other keys, a handled Escape and an empty stack alone", () => {
    const stack = createBackStack();
    const empty = key("Escape");
    backOnEscape(stack, empty);
    expect(empty.preventDefault).not.toHaveBeenCalled();
    const close = vi.fn();
    stack.push(close);
    backOnEscape(stack, key("Enter"));
    backOnEscape(stack, key("Escape", true));
    expect(close).not.toHaveBeenCalled();
  });
});

describe("startBackHandling", () => {
  function fakeTarget() {
    const listeners = new Set<(e: KeyboardEvent) => void>();
    return {
      listeners,
      addEventListener: vi.fn((_: string, l: (e: KeyboardEvent) => void) => listeners.add(l)),
      removeEventListener: vi.fn((_: string, l: (e: KeyboardEvent) => void) => listeners.delete(l)),
    };
  }

  it("works without a host (a browser): Escape only, no report", () => {
    const target = fakeTarget();
    const stop = startBackHandling(target as unknown as Window, undefined);
    expect(target.listeners.size).toBe(1);
    stop();
    expect(target.listeners.size).toBe(0);
  });

  it("the web adapter offers no host Back", () => {
    const web = createWebAdapter();
    expect(web.app?.back).toBeUndefined();
  });
});

describe("Android adapter Back", () => {
  function bridge(overrides: Partial<ShadowAndroidBridge> = {}): ShadowAndroidBridge {
    return {
      getInfo: () => JSON.stringify({ bridgeVersion: 1 }),
      startCapture: vi.fn(),
      stopCapture: vi.fn(),
      cancelCapture: vi.fn(),
      getInputLevel: () => 0,
      playAudio: vi.fn(),
      stopAudio: vi.fn(),
      getOutputLevel: () => 0,
      speak: vi.fn(),
      stopSpeaking: vi.fn(),
      vibrate: vi.fn(),
      notify: vi.fn(),
      getItem: vi.fn(() => null),
      setItem: vi.fn(),
      removeItem: vi.fn(),
      ...overrides,
    };
  }

  it("is absent with a shell without setBackLayers", () => {
    const adapter = createAndroidAdapter({ ShadowAndroid: bridge() });
    expect(adapter.app?.back).toBeUndefined();
  });

  it("reports layers and delivers the shell's back event", () => {
    const setBackLayers = vi.fn();
    const win: AndroidWindow = { ShadowAndroid: bridge({ setBackLayers }) };
    const back = createAndroidAdapter(win).app?.back;
    expect(back).toBeDefined();
    const stack = createBackStack();
    const close = vi.fn();
    connectHostBack(stack, back!);
    const off = stack.push(close);
    expect(setBackLayers.mock.calls).toEqual([[false], [true]]);
    win.__shadowAndroidEvent?.("back", "{}");
    expect(close).toHaveBeenCalledOnce();
    off();
    expect(setBackLayers).toHaveBeenLastCalledWith(false);
  });

  it("survives a throwing setBackLayers", () => {
    const back = createAndroidAdapter({
      ShadowAndroid: bridge({
        setBackLayers: () => {
          throw new Error("gone");
        },
      }),
    }).app?.back;
    expect(() => back?.report(true)).not.toThrow();
  });
});
