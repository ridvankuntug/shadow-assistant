import { describe, expect, it, vi } from "vitest";
import { defaultQuality, resolveQuality } from "../scene/quality.ts";
import { BRIDGE_CALL_TIMEOUT_MS, createAndroidAdapter, type AndroidWindow, type ShadowAndroidBridge } from "./android.ts";
import { base64ToBytes, baseMime, bytesToBase64 } from "./base64.ts";
import { selectAdapter } from "./select.ts";
import type { PlatformAdapter } from "./types.ts";
import { classifyDevice } from "./web.ts";

const webStub = { kind: "web" } as PlatformAdapter;

function fakeBridge(overrides: Partial<ShadowAndroidBridge> = {}): ShadowAndroidBridge {
  return {
    getInfo: () => JSON.stringify({ bridgeVersion: 1, appVersion: "1.0", deviceClass: "phone" }),
    startCapture: vi.fn(),
    stopCapture: vi.fn(),
    cancelCapture: vi.fn(),
    getInputLevel: () => 0.5,
    playAudio: vi.fn(),
    stopAudio: vi.fn(),
    getOutputLevel: () => 2, // out of range: must be clamped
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

describe("selectAdapter", () => {
  it("uses the web adapter when there is no bridge", () => {
    const choice = selectAdapter({}, { web: () => webStub });
    expect(choice.reason).toBe("no-bridge");
    expect(choice.adapter).toBe(webStub);
  });

  it("uses the Android adapter when window.ShadowAndroid is complete", () => {
    const choice = selectAdapter({ ShadowAndroid: fakeBridge() }, { web: () => webStub });
    expect(choice.reason).toBe("android-bridge");
    expect(choice.adapter.kind).toBe("android");
    expect(choice.adapter.clientKind).toBe("android");
    expect(choice.adapter.tts.mode).toBe("core");
    expect(choice.adapter.tts.fallback).toBeDefined();
  });

  it("falls back to web for an incomplete bridge", () => {
    const choice = selectAdapter({ ShadowAndroid: { getInfo: () => "{}" } }, { web: () => webStub });
    expect(choice.reason).toBe("bridge-invalid");
  });

  it("falls back to web for an incompatible bridge version", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const bridge = fakeBridge({ getInfo: () => JSON.stringify({ bridgeVersion: 99 }) });
    const choice = selectAdapter({ ShadowAndroid: bridge }, { web: () => webStub });
    expect(choice.reason).toBe("bridge-invalid");
    warn.mockRestore();
  });
});

describe("Android adapter", () => {
  it("resolves async calls through window.__shadowAndroidCallback", async () => {
    const win: AndroidWindow = { ShadowAndroid: fakeBridge() };
    const adapter = createAndroidAdapter(win);
    const bridge = win.ShadowAndroid as ShadowAndroidBridge;

    const started = adapter.mic.start();
    const startId = vi.mocked(bridge.startCapture).mock.calls[0][0];
    win.__shadowAndroidCallback!(startId, '{"ok":true}');
    await expect(started).resolves.toBeUndefined();

    const stopped = adapter.mic.stop();
    const stopId = vi.mocked(bridge.stopCapture).mock.calls[0][0];
    expect(stopId).not.toBe(startId);
    // the payload may also arrive as an object
    win.__shadowAndroidCallback!(stopId, { ok: true, mime: "audio/mp4", data: "AAAA", durationMs: 900 });
    await expect(stopped).resolves.toEqual({ mime: "audio/mp4", data: "AAAA", durationMs: 900 });
  });

  it("maps bridge errors to PlatformError codes", async () => {
    const win: AndroidWindow = { ShadowAndroid: fakeBridge() };
    const adapter = createAndroidAdapter(win);
    const started = adapter.mic.start();
    const id = vi.mocked((win.ShadowAndroid as ShadowAndroidBridge).startCapture).mock.calls[0][0];
    win.__shadowAndroidCallback!(id, JSON.stringify({ ok: false, error: { code: "permission_denied", message: "no" } }));
    await expect(started).rejects.toMatchObject({ name: "PlatformError", code: "permission_denied" });
  });

  it("passes the shell's capture_aborted answer to stopCapture through", async () => {
    const win: AndroidWindow = { ShadowAndroid: fakeBridge() };
    const adapter = createAndroidAdapter(win);
    const stopped = adapter.mic.stop();
    const id = vi.mocked((win.ShadowAndroid as ShadowAndroidBridge).stopCapture).mock.calls[0][0];
    win.__shadowAndroidCallback!(id, '{"ok":false,"error":{"code":"capture_aborted"}}');
    await expect(stopped).rejects.toMatchObject({ name: "PlatformError", code: "capture_aborted" });
  });

  it("passes the shell's cancelled answer through as code cancelled", async () => {
    const win: AndroidWindow = { ShadowAndroid: fakeBridge() };
    const adapter = createAndroidAdapter(win);
    const bridge = win.ShadowAndroid as ShadowAndroidBridge;
    const started = adapter.mic.start();
    adapter.mic.cancel();
    const id = vi.mocked(bridge.startCapture).mock.calls[0][0];
    win.__shadowAndroidCallback!(id, '{"ok":false,"error":{"code":"cancelled"}}');
    await expect(started).rejects.toMatchObject({ name: "PlatformError", code: "cancelled" });
    // only the explicit cancel; a cancelled (not timed-out) start does not cancel again
    expect(bridge.cancelCapture).toHaveBeenCalledTimes(1);
  });

  it("times out capture calls the shell never answers", async () => {
    vi.useFakeTimers();
    try {
      const bridge = fakeBridge();
      const adapter = createAndroidAdapter({ ShadowAndroid: bridge });
      const started = adapter.mic.start();
      const assertion = expect(started).rejects.toMatchObject({ code: "timeout" });
      await vi.advanceTimersByTimeAsync(BRIDGE_CALL_TIMEOUT_MS);
      await assertion;
      // the shell must not keep a late-starting recording open
      expect(bridge.cancelCapture).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("proveCore (T104): the shell's word; no answer, an error or anything else is unreachable; absent on an older shell", async () => {
    expect(createAndroidAdapter({ ShadowAndroid: fakeBridge() }).proveCore).toBeUndefined();
    const url = "ws://10.0.0.2:8700/ws";
    const proveCore = vi.fn();
    const win: AndroidWindow = { ShadowAndroid: fakeBridge({ proveCore }) };
    const adapter = createAndroidAdapter(win);
    const ask = async (payload: object) => {
      const proof = adapter.proveCore!(url);
      const [id, asked] = proveCore.mock.lastCall as [string, string];
      expect(asked).toBe(url);
      win.__shadowAndroidCallback!(id, payload);
      return proof;
    };
    expect(await ask({ ok: true, state: "proven" })).toBe("proven");
    expect(await ask({ ok: true, state: "unauthorized" })).toBe("unauthorized");
    for (const p of [{ ok: true, state: "unreachable" }, { ok: true }, { ok: true, state: "PROVEN" }, { ok: false, state: "proven" }]) {
      expect(await ask(p)).toBe("unreachable");
    }
    proveCore.mockImplementationOnce(() => {
      throw new Error("bridge");
    });
    expect(await adapter.proveCore!(url)).toBe("unreachable");
    vi.useFakeTimers();
    try {
      const silent = createAndroidAdapter(win).proveCore!(url);
      await vi.advanceTimersByTimeAsync(BRIDGE_CALL_TIMEOUT_MS);
      expect(await silent).toBe("unreachable");
    } finally {
      vi.useRealTimers();
    }
  });

  it("an answer to a request of the page before a reload fits none of this page's", async () => {
    const proveCore = vi.fn();
    const win: AndroidWindow = { ShadowAndroid: fakeBridge({ proveCore }) };
    void createAndroidAdapter(win).proveCore!("ws://10.0.0.2:8700/ws");
    const proof = createAndroidAdapter(win).proveCore!("ws://10.0.0.3:8700/ws");
    const [[before], [now]] = proveCore.mock.calls as [string, string][];
    win.__shadowAndroidCallback!(before, { ok: true, state: "proven" });
    win.__shadowAndroidCallback!(now, { ok: true, state: "unreachable" });
    expect(await proof).toBe("unreachable");
  });

  it("passes playback and TTS through and resolves when the shell reports the end", async () => {
    const win: AndroidWindow = { ShadowAndroid: fakeBridge() };
    const adapter = createAndroidAdapter(win);
    const bridge = win.ShadowAndroid as ShadowAndroidBridge;
    const played = adapter.playback.play({ mime: "audio/wav", data: "UklGRg==" });
    const [playId, mime, data] = vi.mocked(bridge.playAudio).mock.calls[0];
    expect([mime, data]).toEqual(["audio/wav", "UklGRg=="]);
    win.__shadowAndroidCallback!(playId, '{"ok":true}');
    await expect(played).resolves.toBeUndefined();

    const fallback = adapter.tts.fallback;
    if (!fallback) throw new Error("expected a native TTS fallback");
    const spoken = fallback.speak("Merhaba");
    const [speakId, text] = vi.mocked(bridge.speak).mock.calls[0];
    expect(text).toBe("Merhaba");
    win.__shadowAndroidCallback!(speakId, '{"ok":true}');
    await expect(spoken).resolves.toBeUndefined();
    fallback.stop();
    expect(bridge.stopSpeaking).toHaveBeenCalled();
  });

  it("clamps levels, serialises vibration patterns, reads device class from getInfo", () => {
    const win: AndroidWindow = { ShadowAndroid: fakeBridge() };
    const adapter = createAndroidAdapter(win);
    expect(adapter.mic.level()).toBe(0.5);
    expect(adapter.playback.level()).toBe(1);
    adapter.vibrate([10, 20]);
    expect((win.ShadowAndroid as ShadowAndroidBridge).vibrate).toHaveBeenCalledWith("[10,20]");
    expect(adapter.deviceClass()).toBe("phone");
  });

  it("notify: a confirmation goes to notify; an inbox item to notifyItem, or to notify on an older shell", () => {
    const bridge = { ...fakeBridge(), notifyItem: vi.fn() };
    const adapter = createAndroidAdapter({ ShadowAndroid: bridge });
    adapter.notify("Onay", "Kapı kilidi");
    adapter.notify("Başlık", "Metin", { id: "n-1", urgent: true });
    expect(bridge.notify).toHaveBeenCalledTimes(1);
    expect(bridge.notify).toHaveBeenCalledWith("Onay", "Kapı kilidi");
    expect(bridge.notifyItem).toHaveBeenCalledWith("n-1", "Başlık", "Metin", true);
    const old = fakeBridge();
    createAndroidAdapter({ ShadowAndroid: old }).notify("Başlık", "Metin", { id: "n-1", urgent: false });
    expect(old.notify).toHaveBeenCalledWith("Başlık", "Metin");
  });

  it("claimItem: the shell's answer; an older shell or a failing call counts as not had yet (T60)", () => {
    const claimItem = vi.fn(() => false);
    const claim = (bridge: ShadowAndroidBridge) => createAndroidAdapter({ ShadowAndroid: bridge }).claimItem?.("n-1", 2);
    expect(claim({ ...fakeBridge(), claimItem })).toBe(false);
    expect(claimItem).toHaveBeenCalledWith("n-1", 2);
    expect(claim(fakeBridge())).toBe(true);
    const broken = () => {
      throw new Error("boom");
    };
    expect(claim({ ...fakeBridge(), claimItem: broken })).toBe(true);
  });

  it("shownItems / dismissItem: the shell's; an older shell or an unusable answer has none (T97.2)", () => {
    const dismissItem = vi.fn();
    const adapter = createAndroidAdapter({ ShadowAndroid: { ...fakeBridge(), shownItems: () => '["n-1","turn:t1",7]', dismissItem } });
    expect(adapter.shownItems?.()).toEqual(["n-1", "turn:t1"]);
    adapter.dismissItem?.("n-1");
    expect(dismissItem).toHaveBeenCalledWith("n-1");
    const old = createAndroidAdapter({ ShadowAndroid: fakeBridge() });
    expect(old.shownItems?.()).toEqual([]);
    expect(() => old.dismissItem?.("n-1")).not.toThrow();
    for (const bad of ["{", '{"a":1}']) {
      expect(createAndroidAdapter({ ShadowAndroid: { ...fakeBridge(), shownItems: () => bad } }).shownItems?.()).toEqual([]);
    }
  });

  it("gemini: only with a shell that has both methods; availability is asked each time", () => {
    // Older shell without the methods (or half a pair): no Gemini hand-off at all.
    expect(createAndroidAdapter({ ShadowAndroid: fakeBridge() }).gemini).toBeUndefined();
    expect(createAndroidAdapter({ ShadowAndroid: fakeBridge({ canOpenGemini: () => true }) }).gemini).toBeUndefined();

    let can = false;
    const canOpenGemini = vi.fn(() => can);
    const g = createAndroidAdapter({ ShadowAndroid: fakeBridge({ canOpenGemini, openGemini: vi.fn() }) }).gemini;
    expect(g?.available()).toBe(false);
    can = true; // e.g. Gemini installed while the app was in the background
    expect(g?.available()).toBe(true);
    expect(canOpenGemini).toHaveBeenCalledTimes(2);

    const broken = fakeBridge({
      canOpenGemini: () => {
        throw new Error("boom");
      },
      openGemini: vi.fn(),
    });
    expect(createAndroidAdapter({ ShadowAndroid: broken }).gemini?.available()).toBe(false);
  });

  it("gemini.open calls the bridge without arguments and never throws", () => {
    const open = vi.fn(() => {
      throw new Error("ignored");
    });
    const adapter = createAndroidAdapter({ ShadowAndroid: fakeBridge({ canOpenGemini: () => true, openGemini: open }) });
    expect(() => adapter.gemini?.open()).not.toThrow();
    expect(open).toHaveBeenCalledWith();
  });

  it("gemini.onFailed follows the shell's geminiFailed event until unsubscribed", () => {
    const win: AndroidWindow = { ShadowAndroid: fakeBridge({ canOpenGemini: () => true, openGemini: vi.fn() }) };
    const adapter = createAndroidAdapter(win);
    const failed = vi.fn();
    const off = adapter.gemini!.onFailed(failed);
    win.__shadowAndroidEvent?.("geminiFailed", "{}");
    win.__shadowAndroidEvent?.("visibility", { visible: true }); // other events: not a failure
    expect(failed).toHaveBeenCalledTimes(1);
    off();
    win.__shadowAndroidEvent?.("geminiFailed", "{}");
    expect(failed).toHaveBeenCalledTimes(1);
  });

  it("app.openedNotification (T88.4) only with a shell that has both methods; read from the shell, nothing throws", () => {
    let id = "n-1";
    const clear = vi.fn(() => void (id = ""));
    const win: AndroidWindow = { ShadowAndroid: fakeBridge({ getOpenedNotification: () => id, clearOpenedNotification: clear }) };
    const opened = createAndroidAdapter(win).app?.openedNotification;
    expect(opened?.current()).toBe("n-1"); // a cold start: tapped before the page was there
    const onOpen = vi.fn();
    const off = opened?.onOpen(onOpen);
    win.__shadowAndroidEvent?.("notificationOpened", "{}");
    expect(onOpen).toHaveBeenCalledTimes(1);
    opened?.clear("n-1");
    expect(clear).toHaveBeenCalledWith("n-1");
    expect(opened?.current()).toBeNull();
    off?.();
    win.__shadowAndroidEvent?.("notificationOpened", "{}");
    expect(onOpen).toHaveBeenCalledTimes(1);
    const broken = () => {
      throw new Error("x");
    };
    const bad = createAndroidAdapter({ ShadowAndroid: fakeBridge({ getOpenedNotification: broken, clearOpenedNotification: broken }) }).app?.openedNotification;
    expect(bad?.current()).toBeNull();
    expect(() => bad?.clear("n-1")).not.toThrow();
    expect(createAndroidAdapter({ ShadowAndroid: fakeBridge() }).app?.openedNotification).toBeUndefined();
  });

  it("app.pageStart (T88.2): only a known reason", () => {
    const start = (v: unknown) => createAndroidAdapter({ ShadowAndroid: fakeBridge({ getPageStart: () => v as string }) }).app?.pageStart;
    expect(start("address_away")).toBe("address_away");
    expect(start("http://10.0.0.1")).toBeUndefined();
    expect(start(5)).toBeUndefined();
    expect(createAndroidAdapter({ ShadowAndroid: fakeBridge() }).app?.pageStart).toBeUndefined();
  });

  it("health only with a shell that offers all four methods; a broken answer is null, the event is passed on (T101)", () => {
    const answer = { raw: "" };
    const methods = { healthStatus: () => answer.raw, healthRequest: vi.fn(), healthOpenSettings: vi.fn(), healthSync: vi.fn() };
    const win: AndroidWindow = { ShadowAndroid: fakeBridge(methods) };
    const health = createAndroidAdapter(win).health;
    const status = (v: unknown) => {
      answer.raw = JSON.stringify(v);
      return health?.status();
    };
    const full = { supported: true, known: ["steps", "sleep"], granted: ["steps"], background: true, history: false, syncing: false, lastOk: 1760000000000, error: "hc" };
    expect(status(full)).toEqual(full);
    expect(status({ ...full, lastOk: null, error: null })).toMatchObject({ lastOk: null, error: null });
    expect(status({ ...full, error: "new_one" })).toMatchObject({ error: "unknown" });
    expect(status({ supported: false })).toEqual({ supported: false });
    expect(status({ known: [] })).toBeNull();
    answer.raw = "junk";
    expect(health?.status()).toBeNull();

    const changed = vi.fn();
    const off = health?.onChange(changed);
    win.__shadowAndroidEvent?.("healthChanged", "{}");
    off?.();
    win.__shadowAndroidEvent?.("healthChanged", "{}");
    expect(changed).toHaveBeenCalledTimes(1);
    health?.request();
    expect(methods.healthRequest).toHaveBeenCalledTimes(1);

    expect(createAndroidAdapter({ ShadowAndroid: fakeBridge({ ...methods, healthSync: undefined }) }).health).toBeUndefined();
  });

  it("app.homeAddress only with a shell that offers all three methods; answers mapped, nothing throws (T65.2)", () => {
    const stored = { url: "ws://192.168.1.20:8700/ws" };
    const getHomeCoreUrl = vi.fn(() => stored.url);
    const checkHomeCoreUrl = vi.fn((url: string) => (url.startsWith("ws://example") ? "cleartext" : url === "x" ? "invalid" : ""));
    const setHomeCoreUrl = vi.fn((url: string) => {
      stored.url = url;
      return "";
    });
    const home = createAndroidAdapter({ ShadowAndroid: fakeBridge({ getHomeCoreUrl, checkHomeCoreUrl, setHomeCoreUrl }) }).app?.homeAddress;
    expect(home?.current()).toBe("ws://192.168.1.20:8700/ws");
    expect(home?.check("ws://example.org/ws")).toBe("cleartext");
    expect(home?.check("x")).toBe("invalid");
    expect(home?.check("")).toBeNull();
    expect(home?.set("")).toBeNull();
    expect(setHomeCoreUrl).toHaveBeenCalledWith("");
    expect(home?.current()).toBe("");

    // A throwing or odd bridge: never "stored", never a throw.
    const broken = createAndroidAdapter({
      ShadowAndroid: fakeBridge({
        getHomeCoreUrl: () => {
          throw new Error("x");
        },
        checkHomeCoreUrl: () => "something new",
        setHomeCoreUrl: () => {
          throw new Error("x");
        },
      }),
    }).app?.homeAddress;
    expect(broken?.current()).toBe("");
    expect(broken?.check("ws://10.0.0.2:8700/ws")).toBe("invalid");
    expect(broken?.set("ws://10.0.0.2:8700/ws")).toBe("invalid");

    // T64.1: the stored away address only with a shell that offers it; a throwing one answers "".
    expect(home?.away).toBeUndefined();
    const withAway = createAndroidAdapter({
      ShadowAndroid: fakeBridge({ getHomeCoreUrl, checkHomeCoreUrl, setHomeCoreUrl, getAwayCoreUrl: () => "wss://box.example.ts.net/ws" }),
    }).app?.homeAddress;
    expect(withAway?.away?.()).toBe("wss://box.example.ts.net/ws");
    const awayThrows = createAndroidAdapter({
      ShadowAndroid: fakeBridge({
        getHomeCoreUrl,
        checkHomeCoreUrl,
        setHomeCoreUrl,
        getAwayCoreUrl: () => {
          throw new Error("x");
        },
      }),
    }).app?.homeAddress;
    expect(awayThrows?.away?.()).toBe("");

    // An older shell, or one with only part of it: no field.
    expect(createAndroidAdapter({ ShadowAndroid: fakeBridge() }).app?.homeAddress).toBeUndefined();
    expect(createAndroidAdapter({ ShadowAndroid: fakeBridge({ getHomeCoreUrl, setHomeCoreUrl }) }).app?.homeAddress).toBeUndefined();
  });

  it("app: version from getInfo; the update screen only with a shell that offers openUpdates", () => {
    const info = () => JSON.stringify({ bridgeVersion: 1, appVersion: "0.1.57", appVersionCode: 57 });
    const openUpdates = vi.fn(() => {
      throw new Error("ignored");
    });
    const app = createAndroidAdapter({ ShadowAndroid: fakeBridge({ getInfo: info, openUpdates }) }).app;
    expect(app?.versionName).toBe("0.1.57");
    expect(app?.versionCode).toBe(57);
    expect(() => app?.openUpdates?.()).not.toThrow();
    expect(openUpdates).toHaveBeenCalledWith();

    expect(app?.homeAddress).toBeUndefined();

    // A shell before T16.2: version name only, no versionCode, no update button.
    const old = createAndroidAdapter({ ShadowAndroid: fakeBridge() }).app;
    expect(old).toEqual({ versionName: "1.0" });
    // Bad values are dropped.
    const bad = () => JSON.stringify({ bridgeVersion: 1, appVersion: "", appVersionCode: 1.5 });
    expect(createAndroidAdapter({ ShadowAndroid: fakeBridge({ getInfo: bad }) }).app).toEqual({});
    const negative = () => JSON.stringify({ bridgeVersion: 1, appVersionCode: -3 });
    expect(createAndroidAdapter({ ShadowAndroid: fakeBridge({ getInfo: negative }) }).app?.versionCode).toBeUndefined();
  });

  it("follows visibility events pushed by the shell", () => {
    const win: AndroidWindow = { ShadowAndroid: fakeBridge() };
    const adapter = createAndroidAdapter(win);
    const seen: boolean[] = [];
    const off = adapter.onVisibilityChange((v) => seen.push(v));
    win.__shadowAndroidEvent!("visibility", '{"visible":false}');
    expect(adapter.isVisible()).toBe(false);
    win.__shadowAndroidEvent!("visibility", { visible: true });
    expect(seen).toEqual([false, true]);
    off();
    win.__shadowAndroidEvent!("visibility", '{"visible":false}');
    expect(seen).toHaveLength(2);
    win.__shadowAndroidEvent!("visibility", "not json"); // ignored, no throw
  });

  it("ignores callbacks for unknown request ids", () => {
    const win: AndroidWindow = { ShadowAndroid: fakeBridge() };
    createAndroidAdapter(win);
    expect(() => win.__shadowAndroidCallback!("nope", '{"ok":true}')).not.toThrow();
  });
});

describe("device class and 3D quality defaults", () => {
  it("classifies devices", () => {
    expect(classifyDevice({ coarsePointer: true, shortSidePx: 390 })).toBe("phone");
    expect(classifyDevice({ coarsePointer: true, shortSidePx: 800 })).toBe("tablet");
    expect(classifyDevice({ coarsePointer: false, shortSidePx: 390 })).toBe("desktop");
  });

  it("defaults to low on phones, medium on tablets, high on desktops", () => {
    expect(defaultQuality("phone")).toBe("low");
    expect(defaultQuality("tablet")).toBe("medium");
    expect(defaultQuality("desktop")).toBe("high");
  });

  it("a stored valid choice wins; garbage falls back to the default", () => {
    expect(resolveQuality("high", "phone")).toBe("high");
    expect(resolveQuality(null, "phone")).toBe("low");
    expect(resolveQuality("ultra", "desktop")).toBe("high");
  });
});

describe("base64 helpers", () => {
  it("round-trips bytes larger than one chunk", () => {
    const bytes = new Uint8Array(100_000).map((_, i) => i % 256);
    expect(base64ToBytes(bytesToBase64(bytes))).toEqual(bytes);
  });

  it("strips MIME parameters", () => {
    expect(baseMime("audio/webm;codecs=opus")).toBe("audio/webm");
  });
});

describe("on-device speech (T97.1)", () => {
  const shell = (overrides: Partial<ShadowAndroidBridge> = {}) => {
    const bridge = fakeBridge({ canListenOnDevice: () => true, startListening: vi.fn(), ...overrides });
    const win: AndroidWindow = { ShadowAndroid: bridge };
    return { win, bridge, speech: createAndroidAdapter(win).deviceSpeech };
  };
  const id = (fn: unknown, call = 0) => vi.mocked(fn as (id: string) => void).mock.calls[call][0];

  it("is offered only by a shell that has it and a phone that can", () => {
    expect(shell().speech).toBeDefined();
    expect(createAndroidAdapter({ ShadowAndroid: fakeBridge() }).deviceSpeech).toBeUndefined(); // an older app
    expect(shell({ canListenOnDevice: () => false }).speech).toBeUndefined();
    expect(shell({ canListenOnDevice: undefined }).speech).toBeUndefined();
    expect(shell({ startListening: undefined }).speech).toBeUndefined();
    const broken = () => {
      throw new Error("x");
    };
    expect(shell({ canListenOnDevice: broken }).speech).toBeUndefined();
  });

  it("starts, stops with the text, and never opens the recorder", async () => {
    const { win, bridge, speech } = shell();
    const started = speech!.start();
    win.__shadowAndroidCallback!(id(bridge.startListening), '{"ok":true}');
    await started;
    const stopped = speech!.stop();
    win.__shadowAndroidCallback!(id(bridge.stopCapture), '{"ok":true,"text":" ışığı kapat "}');
    await expect(stopped).resolves.toBe("ışığı kapat");
    expect(bridge.startCapture).not.toHaveBeenCalled();
  });

  it("passes its errors on, and takes an empty text for none", async () => {
    const { win, bridge, speech } = shell();
    const started = speech!.start();
    win.__shadowAndroidCallback!(id(bridge.startListening), '{"ok":false,"error":{"code":"language_unavailable"}}');
    await expect(started).rejects.toMatchObject({ code: "language_unavailable" });
    const stopped = speech!.stop();
    win.__shadowAndroidCallback!(id(bridge.stopCapture), '{"ok":true,"text":" "}');
    await expect(stopped).rejects.toMatchObject({ code: "no_speech" });
  });

  it("tells the end of the running capture only", () => {
    const { win, bridge, speech } = shell();
    const ended = vi.fn();
    const off = speech!.onEnded(ended);
    void speech!.start();
    const first = id(bridge.startListening);
    speech!.cancel();
    win.__shadowAndroidEvent!("speechEnded", JSON.stringify({ id: first }));
    void speech!.start();
    win.__shadowAndroidEvent!("speechEnded", JSON.stringify({ id: first }));
    win.__shadowAndroidEvent!("speechEnded", "{}");
    expect(ended).not.toHaveBeenCalled();
    win.__shadowAndroidEvent!("speechEnded", JSON.stringify({ id: id(bridge.startListening, 1) }));
    expect(ended).toHaveBeenCalledTimes(1);
    off();
    win.__shadowAndroidEvent!("speechEnded", JSON.stringify({ id: id(bridge.startListening, 1) }));
    expect(ended).toHaveBeenCalledTimes(1);
  });
});
