/**
 * Web adapter rule: a recording keeps running when the tab is hidden and its
 * audio is sent normally (docs/03-platform-adapter.md §4.5). Browser APIs are
 * replaced by small fakes (the test environment is node, no DOM).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AssistantController, MAX_UTTERANCE_MS, type CoreClientLike } from "../assistant/controller.ts";
import type { CoreClientOptions } from "../protocol/client.ts";
import type { ClientMessage } from "../protocol/types.ts";
import { PlatformError } from "./types.ts";
import { createWebAdapter, type MicrophoneState } from "./web.ts";

class FakeTrack {
  stopped = false;
  onended: (() => void) | null = null;
  stop() {
    this.stopped = true;
  }
}

class FakeStream {
  readonly tracks = [new FakeTrack()];
  getTracks() {
    return this.tracks;
  }
}

class FakeRecorder {
  static instances: FakeRecorder[] = [];
  state: "inactive" | "recording" = "inactive";
  mimeType = "audio/webm";
  ondataavailable: ((ev: { data: Blob }) => void) | null = null;
  onstop: ((ev: Event) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly stream: FakeStream) {
    FakeRecorder.instances.push(this);
  }
  timeslice: number | undefined;
  start(timeslice?: number) {
    this.state = "recording";
    this.timeslice = timeslice;
  }
  chunk(sound = "some-sound") {
    this.ondataavailable?.({ data: new Blob([sound]) });
  }
  stop() {
    this.state = "inactive";
    // Like the browser: the last data and `stop` arrive asynchronously.
    queueMicrotask(() => {
      this.ondataavailable?.({ data: new Blob(["some-sound"]) });
      this.onstop?.(new Event("stop"));
    });
  }
}

type Env = {
  streams: FakeStream[];
  getUserMedia: ReturnType<typeof vi.fn>;
  hide(): void;
  show(): void;
};

function installBrowser(): Env {
  const doc = Object.assign(new EventTarget(), { visibilityState: "visible" as DocumentVisibilityState });
  const streams: FakeStream[] = [];
  const getUserMedia = vi.fn(async () => {
    const s = new FakeStream();
    streams.push(s);
    return s;
  });
  FakeRecorder.instances = [];
  vi.stubGlobal("document", doc);
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
  vi.stubGlobal("MediaRecorder", FakeRecorder);
  vi.stubGlobal("AudioContext", undefined); // metering is optional
  const set = (v: DocumentVisibilityState) => {
    doc.visibilityState = v;
    doc.dispatchEvent(new Event("visibilitychange"));
  };
  return { streams, getUserMedia, hide: () => set("hidden"), show: () => set("visible") };
}

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return "resolved";
  } catch (err) {
    return err instanceof PlatformError ? err.code : "other";
  }
}

let env: Env;
beforeEach(() => {
  env = installBrowser();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("web adapter microphone", () => {
  it("offers no Gemini hand-off and no installed-app info (browser)", () => {
    const adapter = createWebAdapter();
    expect(adapter.gemini).toBeUndefined();
    expect(adapter.app).toBeUndefined();
  });

  it("is unavailable where the page is no secure context (also an https page in an http frame)", async () => {
    expect(createWebAdapter().mic.available).toBe(true);
    vi.stubGlobal("navigator", {}); // no mediaDevices in an insecure context
    const a = createWebAdapter();
    expect(a.mic.available).toBe(false);
    expect(await codeOf(a.mic.start())).toBe("not_supported");
  });

  it("a normal stop returns the recorded utterance and releases the mic", async () => {
    const a = createWebAdapter();
    await a.mic.start();
    const u = await a.mic.stop();
    expect(u.mime).toBe("audio/webm");
    expect(u.data.length).toBeGreaterThan(0);
    expect(env.streams[0].tracks[0].stopped).toBe(true);
  });

  it("tab hidden while recording: the recording keeps running and stop() returns its audio", async () => {
    const a = createWebAdapter();
    await a.mic.start();
    const rec = FakeRecorder.instances[0];
    env.hide();
    expect(rec.state).toBe("recording");
    expect(env.streams[0].tracks[0].stopped).toBe(false);
    const u = await a.mic.stop();
    expect(u.data.length).toBeGreaterThan(0);
    expect(env.streams[0].tracks[0].stopped).toBe(true);
    expect(await codeOf(a.mic.stop())).toBe("not_recording");
  });

  it("hiding the tab while idle does nothing; stop() stays not_recording", async () => {
    const a = createWebAdapter();
    env.hide();
    expect(await codeOf(a.mic.stop())).toBe("not_recording");
  });

  it("a getUserMedia that completes while the tab is hidden records normally", async () => {
    const a = createWebAdapter();
    let open!: (s: FakeStream) => void;
    env.getUserMedia.mockImplementationOnce(
      () =>
        new Promise<FakeStream>((r) => {
          open = (s) => {
            env.streams.push(s);
            r(s);
          };
        }),
    );
    const starting = a.mic.start();
    env.hide();
    open(new FakeStream());
    await starting;
    expect(FakeRecorder.instances[0].state).toBe("recording");
    expect(env.streams[0].tracks[0].stopped).toBe(false);
    const u = await a.mic.stop();
    expect(u.data.length).toBeGreaterThan(0);
  });

  it("a start while the tab is hidden records normally", async () => {
    const a = createWebAdapter();
    env.hide();
    await a.mic.start();
    const u = await a.mic.stop();
    expect(u.data.length).toBeGreaterThan(0);
  });

  it("cancel() while hidden drops the recording and releases the mic", async () => {
    const a = createWebAdapter();
    await a.mic.start();
    env.hide();
    a.mic.cancel();
    expect(FakeRecorder.instances[0].state).toBe("inactive");
    expect(env.streams[0].tracks[0].stopped).toBe(true);
    expect(await codeOf(a.mic.stop())).toBe("not_recording");
  });
});

describe("following the microphone (T97.4)", () => {
  function followed() {
    const states: MicrophoneState[] = [];
    return { mic: createWebAdapter((s) => states.push(s)).mic, states };
  }

  it("records in one piece when nobody follows it", async () => {
    await createWebAdapter().mic.start();
    expect(FakeRecorder.instances[0].timeslice).toBeUndefined();
  });

  it("waits until there is audio, and again when it stops coming", async () => {
    vi.useFakeTimers();
    const { mic, states } = followed();
    const starting = mic.start();
    expect(states).toEqual(["waiting"]); // also while the browser opens it
    await starting;
    const rec = FakeRecorder.instances[0];
    expect(rec.timeslice).toBe(1_000);
    rec.chunk("");
    vi.advanceTimersByTime(20_000);
    expect(states).toEqual(["waiting"]);
    for (let i = 0; i < 10; i++) {
      rec.chunk();
      vi.advanceTimersByTime(1_000);
    }
    expect(states).toEqual(["waiting", "audio"]);
    vi.advanceTimersByTime(3_000);
    expect(states).toEqual(["waiting", "audio", "waiting"]);
    const u = await mic.stop();
    expect(atob(u.data)).toBe("some-sound".repeat(11)); // every piece, and the last one
    vi.advanceTimersByTime(20_000);
    expect(states).toEqual(["waiting", "audio", "waiting", "off"]);
  });

  it("a recording shorter than a chunk had audio too, but says nothing about the next one", async () => {
    const { mic, states } = followed();
    await mic.start();
    await mic.stop();
    expect(states).toEqual(["waiting", "off", "audio", "off"]);
    states.length = 0;
    await mic.start();
    const stopping = mic.stop();
    const next = mic.start();
    await Promise.all([stopping, next]);
    expect(states).toEqual(["waiting", "off", "waiting"]);
  });

  it("does not wait after a refusal, a cancel or the loss of the microphone", async () => {
    vi.useFakeTimers();
    const refused = followed();
    env.getUserMedia.mockRejectedValueOnce(new DOMException("no", "NotAllowedError"));
    expect(await codeOf(refused.mic.start())).toBe("permission_denied");
    expect(refused.states).toEqual(["waiting", "off"]);

    // Cancelled while the browser still opens it; what it gives later changes nothing.
    const cancelled = followed();
    const starting = cancelled.mic.start();
    cancelled.mic.cancel();
    expect(cancelled.states).toEqual(["waiting", "off"]);
    await starting;
    FakeRecorder.instances.at(-1)?.chunk();
    cancelled.mic.cancel();
    expect(cancelled.states).toEqual(["waiting", "off"]);

    const lost = followed();
    await lost.mic.start();
    const rec = FakeRecorder.instances.at(-1);
    rec?.chunk();
    rec?.stream.tracks[0].onended?.();
    rec?.chunk();
    vi.advanceTimersByTime(20_000);
    expect(lost.states).toEqual(["waiting", "audio", "off"]);
  });
});

// --- controller + real web adapter: the audio reaches the Core ----------------

function setupController() {
  const adapter = createWebAdapter();
  const sent: ClientMessage[] = [];
  let opts!: CoreClientOptions;
  const client: CoreClientLike = {
    start: () => {},
    stop: () => {},
    reconnectNow: () => {},
    send: (msg) => {
      sent.push(msg);
      return true;
    },
  };
  const controller = new AssistantController({
    adapter,
    clientVersion: "test",
    createClient: (o) => {
      opts = o;
      return client;
    },
    newId: () => "t1",
  });
  controller.connect("ws://localhost:8700/ws", "tok");
  opts.onStatus({ status: "connected", attempt: 0 });
  opts.onMessage({ type: "welcome", protocol: 1, sessionId: "s", device: "browser" });
  sent.length = 0; // history_request
  return { controller, sent, state: () => controller.getState() };
}

describe("tab hidden during push-to-talk (web)", () => {
  // Fake timers also fake performance.now(), so the utterance is long enough
  // (MIN_UTTERANCE_MS) to be sent.
  beforeEach(() => {
    vi.useFakeTimers();
  });

  it("hold mode: releasing while the tab is hidden sends the audio", async () => {
    const t = setupController();
    await t.controller.startTalk();
    expect(t.state().capture).toBe("recording");
    env.hide();
    await vi.advanceTimersByTimeAsync(1500);
    expect(t.state().capture).toBe("recording");
    await t.controller.stopTalk(); // finger released
    await vi.advanceTimersByTimeAsync(0);
    expect(t.sent.map((m) => m.type)).toEqual(["audio"]);
    expect(t.state().capture).toBe("off");
    expect(t.state().notice).toBeNull();
  });

  it("hold mode: hidden and back again, releasing sends the audio", async () => {
    const t = setupController();
    await t.controller.startTalk();
    env.hide();
    await vi.advanceTimersByTimeAsync(1500);
    env.show();
    await t.controller.stopTalk();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.sent.map((m) => m.type)).toEqual(["audio"]);
    expect(t.state().notice).toBeNull();
  });

  it("latched mode: the 60 s auto-stop while the tab is hidden sends the audio", async () => {
    const t = setupController();
    await t.controller.startTalk(); // tap: recording stays on until the next tap
    env.hide();
    expect(FakeRecorder.instances[0].state).toBe("recording");
    await vi.advanceTimersByTimeAsync(MAX_UTTERANCE_MS);
    expect(t.sent.map((m) => m.type)).toEqual(["audio"]);
    expect(t.state().capture).toBe("off");
    expect(t.state().notice).toBeNull();
    expect(env.streams[0].tracks[0].stopped).toBe(true);
  });

  it("latched mode: coming back leaves the recording running; the second tap sends the audio", async () => {
    const t = setupController();
    await t.controller.startTalk();
    env.hide();
    await vi.advanceTimersByTimeAsync(1500);
    env.show();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.state().capture).toBe("recording");
    expect(t.sent).toEqual([]);
    await t.controller.stopTalk(); // second tap
    await vi.advanceTimersByTimeAsync(0);
    expect(t.sent.map((m) => m.type)).toEqual(["audio"]);
    expect(t.state().notice).toBeNull();
  });
});
