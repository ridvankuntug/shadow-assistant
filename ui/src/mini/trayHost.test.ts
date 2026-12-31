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
    f.receive({ type: "wakeModel" });
    f.receive({ type: "wakeModel", state: "send", extra: 1 });
    expect(got).toEqual([{ type: "talk", end: "press" }, { type: "cancel" }, { type: "wakeModel", state: "send" }]);
    stop?.();
    expect(f.listeners.size).toBe(0);
  });

  it("passes on what the tray heard (T42), only as a WAV", () => {
    const f = fakeWindow("?mini");
    const got: unknown[] = [];
    trayHost(f.win)?.onMessage((m) => got.push(m));
    const audio = { type: "wake", state: "audio", mime: "audio/wav", data: "UklG" };
    for (const data of [{ type: "wake" }, { type: "wake", state: "x" }, { ...audio, mime: "audio/ogg" }, { ...audio, data: "" }, { ...audio, data: 1 }]) f.receive(data);
    expect(got).toEqual([]);
    for (const data of [{ type: "wake", state: "listening" }, audio, { type: "wake", state: "cancel" }]) f.receive(data);
    expect(got).toEqual([{ type: "wake", state: "listening", report: false }, { type: "wake", state: "audio", data: "UklG" }, { type: "wake", state: "cancel" }]);
    // "Yanlış uyandı" only when the tray says that it takes it.
    got.length = 0;
    for (const report of [true, 1, "true"]) f.receive({ type: "wake", state: "listening", report });
    expect(got.map((m) => (m as { report: boolean }).report)).toEqual([true, false, false]);
  });

  it("passes on whether the user is in a call (T105)", () => {
    const f = fakeWindow("?mini");
    const got: unknown[] = [];
    trayHost(f.win)?.onMessage((m) => got.push(m));
    for (const data of [{ type: "quiet" }, { type: "quiet", on: 1 }, { type: "quiet", on: true }, { type: "quiet", on: false }]) f.receive(data);
    expect(got).toEqual([{ type: "quiet", on: true }, { type: "quiet", on: false }]);
  });

  it("passes on where the pointer is", () => {
    const f = fakeWindow("?mini");
    const got: unknown[] = [];
    trayHost(f.win)?.onMessage((m) => got.push(m));
    for (const data of [{ type: "pointer" }, { type: "pointer", over: 1 }, { type: "pointer", over: true }, { type: "pointer", over: false }]) f.receive(data);
    expect(got).toEqual([{ type: "pointer", over: true }, { type: "pointer", over: false }]);
  });

  it("reports nothing to the tray before it listens, so the tray's answer is always heard", () => {
    const f = fakeWindow("?mini");
    const got: unknown[] = [];
    // The tray answers the first report at once with the talk that waits.
    f.postMessage.mockImplementationOnce(() => f.receive({ type: "talk", end: "press" }));
    const host = trayHost(f.win);
    host?.post({ type: "view", view: "hidden", height: 0, listening: false });
    host?.post({ type: "open" });
    expect(f.postMessage).not.toHaveBeenCalled();
    const stop = host?.onMessage((m) => got.push(m));
    expect(got).toEqual([{ type: "talk", end: "press" }]);
    expect(f.postMessage.mock.calls).toEqual([[{ type: "view", view: "hidden", height: 0, listening: false }], [{ type: "open" }]]);
    stop?.(); // the listener is replaced: nothing is sent twice or held back
    host?.onMessage(() => {});
    host?.post({ type: "open" });
    expect(f.postMessage).toHaveBeenCalledTimes(3);
  });
});
