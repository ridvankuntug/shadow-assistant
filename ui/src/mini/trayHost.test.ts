import { describe, expect, it, vi } from "vitest";
import { trayHost, type MiniWindow } from "./trayHost.ts";

function fakeWindow(search: string) {
  const listeners = new Set<(e: { data: unknown }) => void>();
  const postMessage = vi.fn();
  const win: MiniWindow = {
    location: { search },
    chrome: {
      webview: {
        postMessage,
        addEventListener: (_t, l) => void listeners.add(l),
        removeEventListener: (_t, l) => void listeners.delete(l),
      },
    },
  };
  return { win, postMessage, listeners, receive: (data: unknown) => listeners.forEach((l) => l({ data })) };
}

describe("tray host (mini window)", () => {
  it("exists only in the tray's window at ?mini", () => {
    expect(trayHost({ location: { search: "?mini" } })).toBeNull();
    expect(trayHost({ location: { search: "?mini" }, chrome: {} })).toBeNull();
    expect(trayHost(fakeWindow("").win)).toBeNull();
    expect(trayHost(fakeWindow("?mini").win)).not.toBeNull();
    expect(trayHost(fakeWindow("?mini=").win)).not.toBeNull();
  });

  it("passes on only the messages it knows, until unsubscribed", () => {
    const f = fakeWindow("?mini");
    const got: unknown[] = [];
    const stop = trayHost(f.win)?.onMessage((m) => got.push(m));
    for (const data of [null, "talk", { type: "talk" }, { type: "talk", end: "later" }, { type: "other" }]) f.receive(data);
    expect(got).toEqual([]);
    f.receive({ type: "talk", end: "press" });
    f.receive({ type: "cancel" });
    expect(got).toEqual([{ type: "talk", end: "press" }, { type: "cancel" }]);
    stop?.();
    expect(f.listeners.size).toBe(0);
  });

  it("posts to the tray", () => {
    const f = fakeWindow("?mini");
    trayHost(f.win)?.post({ type: "open" });
    expect(f.postMessage).toHaveBeenCalledWith({ type: "open" });
  });
});
