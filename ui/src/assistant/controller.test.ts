import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CoreClientOptions, StatusEvent } from "../protocol/client.ts";
import type { ClientMessage, DevItem, NotificationInfo, PcPermissionRow, ServerMessage } from "../protocol/types.ts";
import { PlatformError, type PlatformAdapter, type TtsCapability, type Utterance } from "../platform/types.ts";
import {
  AssistantController,
  CANCEL_SETTLE_MS,
  CATCH_UP_SUMMARY_ID,
  DEV_TIMEOUT_MS,
  MAX_UTTERANCE_MS,
  WAKE_ANSWER_MS,
  MEMORY_TIMEOUT_MS,
  HEALTH_TIMEOUT_MS,
  NAMES_TIMEOUT_MS,
  NOTIFICATIONS_RETRY_MS,
  NOTIFICATIONS_TIMEOUT_MS,
  PC_PERMISSIONS_TIMEOUT_MS,
  GAME_MODE_OFF_TIMEOUT_MS,
  PC_WAKE_TIMEOUT_MS,
  SPEECH_FINAL_TIMEOUT_MS,
  VOICES_TIMEOUT_MS,
  VOICE_SAMPLE_TEXT,
  clipForSpeech,
  type CoreClientLike,
} from "./controller.ts";
import {
  canStop,
  derivePhase,
  devBadgeCount,
  devItemActions,
  devMisunderstoodAvailable,
  gameModeBand,
  listensWhileSpeaking,
  notificationsBadgeCount,
  notificationsSuppressAvailable,
  notificationsUnavailable,
  notificationsUrgencyFeedbackAvailable,
  pcPermissionsBadgeCount,
} from "./state.ts";
import { gameModeOffText, noticeMessage } from "../ui/strings.ts";

type Deferred<T> = { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void };
function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function fakeAdapter(tts: TtsCapability = { mode: "core" }) {
  const calls: string[] = [];
  let utterance: Utterance = { mime: "audio/webm", data: "AAAA", durationMs: 1200 };
  let playing: Deferred<void> | null = null;
  const adapter: PlatformAdapter = {
    kind: "web",
    clientKind: "web",
    mic: {
      start: vi.fn(async () => {
        calls.push("mic.start");
      }),
      stop: vi.fn(async () => {
        calls.push("mic.stop");
        return utterance;
      }),
      cancel: vi.fn(() => calls.push("mic.cancel")),
      level: () => 0,
    },
    playback: {
      play: vi.fn((clip) => {
        calls.push(`play:${clip.mime}`);
        playing = deferred<void>();
        return playing.promise;
      }),
      stop: vi.fn(() => {
        calls.push("playback.stop");
        playing?.resolve();
        playing = null;
      }),
      level: () => 0,
      unlock: () => {},
    },
    tts,
    storage: { get: () => null, set: () => {}, remove: () => {} },
    vibrate: vi.fn(),
    notify: vi.fn(),
    deviceClass: () => "phone",
    prefersReducedMotion: () => false,
    isVisible: () => true,
    onVisibilityChange: () => () => {},
  };
  return {
    adapter,
    calls,
    setUtterance: (u: Utterance) => (utterance = u),
    finishPlayback: () => {
      playing?.resolve();
      playing = null;
    },
  };
}

function fakeClient() {
  const sent: ClientMessage[] = [];
  const reconnects: boolean[] = [];
  let opts!: CoreClientOptions;
  let connected = false;
  const client: CoreClientLike = {
    start: () => {},
    stop: () => {},
    reconnectNow: (restartOpening = false) => void reconnects.push(restartOpening),
    send: (msg) => {
      if (!connected) return false;
      sent.push(msg);
      return true;
    },
  };
  return {
    client,
    sent,
    reconnects,
    create: (o: CoreClientOptions) => {
      opts = o;
      return client;
    },
    options: () => opts,
    /** `features`: the Core's `welcome.features` (absent = an older Core). */
    connect(features?: string[]) {
      connected = true;
      opts.onStatus({ status: "connected", attempt: 0 } satisfies StatusEvent);
      opts.onMessage(
        features
          ? { type: "welcome", protocol: 1, sessionId: "s", device: "browser", features }
          : { type: "welcome", protocol: 1, sessionId: "s", device: "browser" },
      );
    },
    drop() {
      connected = false;
      opts.onStatus({ status: "reconnecting", attempt: 1, retryInMs: 1000 });
    },
    receive: (m: ServerMessage) => opts.onMessage(m),
    sentTypes: () => sent.map((m) => m.type),
  };
}

/** An Android-like host: Core speech plus a native fallback; `speak` answers through `pending`. */
function fallbackTts() {
  const pending: Array<() => void> = [];
  const speak = vi.fn((text: string) => {
    void text;
    return new Promise<void>((res) => pending.push(res));
  });
  const stop = vi.fn(() => {
    for (const res of pending.splice(0)) res();
  });
  const tts: TtsCapability = { mode: "core", fallback: { speak, stop } };
  return { tts, speak, stop, pending, spoken: () => speak.mock.calls.map(([x]) => x) };
}

function setup(tts?: TtsCapability, features?: string[]) {
  const a = fakeAdapter(tts);
  const c = fakeClient();
  let n = 0;
  const controller = new AssistantController({
    adapter: a.adapter,
    clientVersion: "test",
    createClient: c.create,
    newId: () => `t${++n}`,
  });
  controller.connect("ws://localhost:8700/ws", "tok");
  c.connect(features);
  c.sent.length = 0; // drop the history_request (and speech_prefs) sent on welcome
  return { ...a, ...c, controller, phase: () => derivePhase(controller.getState()) };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("AssistantController", () => {
  it("the client asks the platform for the Core's proof (T104), where it has one", () => {
    const proveCore = vi.fn(async () => "proven" as const);
    for (const extra of [{ proveCore }, {}]) {
      const c = fakeClient();
      const adapter = { ...fakeAdapter().adapter, ...extra };
      new AssistantController({ adapter, clientVersion: "x", createClient: c.create }).connect("ws://10.0.0.2:8700/ws", "tok");
      expect(c.options().prove).toBe(adapter.proveCore);
    }
  });

  it("requests recent history right after welcome", () => {
    const a = fakeAdapter();
    const c = fakeClient();
    const controller = new AssistantController({ adapter: a.adapter, clientVersion: "x", createClient: c.create });
    controller.connect("ws://localhost:8700/ws", "tok");
    c.connect();
    expect(c.sent).toEqual([{ type: "history_request", limit: 20 }]);
  });

  describe("Hey Shadow (T42)", () => {
    const source = () => ({ finish: vi.fn(), cancel: vi.fn() });

    it("the listener's recording runs like a pressed one, without the microphone, and is sent as a wake turn", () => {
      const t = setup(undefined, ["wakeword"]);
      const s = source();
      expect(t.controller.beginWake(s)).toBe(true);
      expect(t.phase()).toBe("listening");
      expect(t.controller.beginWake(source())).toBe(false);
      void t.controller.stopTalk();
      expect(s.finish).toHaveBeenCalledTimes(1);
      t.controller.sendWake(s, "UklG");
      expect(t.sent).toEqual([{ type: "audio", id: "t1", mime: "audio/wav", data: "UklG", wake: true }]);
      expect(t.phase()).toBe("thinking");
      expect(t.calls.filter((c) => c.startsWith("mic."))).toEqual([]);
    });

    it("only the phrase: no message, no error, nothing runs", () => {
      const t = setup(undefined, ["wakeword"]);
      const s = source();
      t.controller.beginWake(s);
      t.controller.sendWake(s, "UklG");
      expect(t.controller.getState().messages).toHaveLength(1);
      t.receive({ type: "wake_empty", id: "t1" });
      expect(t.controller.getState()).toMatchObject({ messages: [], activeTurn: null, notice: null });
      expect(t.phase()).toBe("idle");
    });

    it("nothing said, cancelled, or too late: nothing is sent", () => {
      const t = setup(undefined, ["wakeword"]);
      const s = source();
      t.controller.beginWake(s);
      t.controller.sendWake(s, null);
      expect(t.phase()).toBe("idle");
      t.controller.beginWake(s);
      t.controller.cancelTalk();
      expect(s.cancel).toHaveBeenCalledTimes(1);
      t.controller.sendWake(s, "UklG");
      expect(t.sent).toEqual([]);
      expect(t.phase()).toBe("idle");
    });

    it("a running turn goes on until the Core has found words for Shadow in the recording", async () => {
      const t = setup(undefined, ["wakeword", "speech_stream"]);
      t.controller.sendText("uzun soru");
      const s = source();
      t.controller.beginWake(s);
      expect(t.sentTypes()).toEqual(["user_text"]); // no cancel
      t.receive({ type: "assistant_delta", id: "t1", text: "Bir" });
      t.receive({ type: "speech_chunk", id: "t1", seq: 0, mime: "audio/wav", data: "AAAA", text: "Bir" } as ServerMessage);
      t.controller.sendWake(s, "UklG");
      expect(t.sentTypes()).toEqual(["user_text", "audio"]);
      expect(t.calls.filter((c) => c.startsWith("play:"))).toEqual([]); // held back
      expect(t.controller.getState()).toMatchObject({ activeTurn: { id: "t1" }, wakeTurn: { id: "t2", over: "t1" } });

      // A false alarm: as if nothing had happened, and it is spoken now.
      t.receive({ type: "wake_empty", id: "t2" });
      await flush();
      expect(t.controller.getState()).toMatchObject({ activeTurn: { id: "t1" }, wakeTurn: null, playing: "t1", cancelled: [] });
      expect(t.controller.getState().messages.map((m) => m.turnId)).toEqual(["t1", "t1"]);

      // A command: it takes the turn's place.
      t.controller.beginWake(s);
      t.controller.sendWake(s, "UklG");
      t.receive({ type: "transcript", id: "t3", text: "saat kaç" });
      expect(t.controller.getState()).toMatchObject({ activeTurn: { id: "t3" }, wakeTurn: null, playing: null, cancelled: ["t1"] });
      // What the old one still says while the Core ends it.
      t.receive({ type: "assistant_delta", id: "t1", text: " geç" });
      t.receive({ type: "assistant_done", id: "t1", text: "" });
      t.receive({ type: "state", state: "idle" });
      expect(t.phase()).toBe("thinking");
      t.receive({ type: "state", state: "thinking" });
      t.receive({ type: "assistant_done", id: "t3", text: "Dokuz." });
      expect(t.controller.getState().messages.filter((m) => m.role === "assistant").map((m) => m.text)).toEqual(["Bir", "Dokuz."]);
    });

    /** A turn whose whole answer arrives while a (false) wake is recorded: nothing of it was spoken yet. */
    const answeredMeanwhile = () => {
      const t = setup(undefined, ["wakeword", "speech_stream"]);
      t.controller.sendText("soru");
      const s = source();
      t.controller.beginWake(s);
      t.receive({ type: "speech_chunk", id: "t1", seq: 0, mime: "audio/wav", data: "AAAA", text: "Bir" } as ServerMessage);
      t.receive({ type: "speech_chunk", id: "t1", seq: 1, mime: "audio/wav", data: "", text: "", final: true } as ServerMessage);
      t.receive({ type: "assistant_done", id: "t1", text: "Bir" });
      t.receive({ type: "state", state: "idle" });
      t.controller.sendWake(s, "UklG");
      expect(t.calls).not.toContain("play:audio/wav");
      return t;
    };

    it("an answer that was complete before the recording was sent is spoken after a false alarm", async () => {
      const t = answeredMeanwhile();
      t.receive({ type: "wake_empty", id: "t2" });
      await flush();
      expect(t.controller.getState().playing).toBe("t1");
      expect(t.calls).toContain("play:audio/wav");
    });

    it("and never spoken when it was a command", async () => {
      const t = answeredMeanwhile();
      t.receive({ type: "transcript", id: "t2", text: "saat kaç" });
      await flush();
      expect(t.calls).not.toContain("play:audio/wav");
      expect(t.controller.getState()).toMatchObject({ playing: null, activeTurn: { id: "t2" } });
    });

    /** An answer of three clips, the second one is playing. */
    const speaking = async () => {
      const t = setup(undefined, ["wakeword", "speech_stream"]);
      t.controller.sendText("soru");
      for (const [seq, mime] of ["audio/a", "audio/b", "audio/c"].entries()) t.receive({ type: "speech_chunk", id: "t1", seq, mime, data: "AAAA", text: "x", ...(seq === 2 ? { final: true } : {}) } as ServerMessage);
      t.receive({ type: "assistant_done", id: "t1", text: "x" });
      t.receive({ type: "state", state: "idle" });
      t.finishPlayback();
      await flush();
      const played = () => t.calls.filter((c) => c.startsWith("play:audio/")).map((c) => c.slice(-1)).join("");
      expect(played()).toBe("ab");
      return { t, played, s: source() };
    };

    it("while Shadow speaks: silent at once; after a false alarm it goes on with the clip that was cut", async () => {
      const { t, played, s } = await speaking();
      expect(t.controller.beginWake(s)).toBe(true);
      expect(t.calls.at(-1)).toBe("playback.stop");
      await flush();
      expect(played()).toBe("ab");
      expect(t.controller.getState().playing).toBe("t1");
      expect(t.phase()).toBe("listening");
      t.controller.sendWake(s, null); // nothing said
      await flush();
      expect(played()).toBe("abb");
      // Said something, but not a word was understood.
      t.controller.beginWake(s);
      t.controller.sendWake(s, "UklG");
      await flush();
      expect(played()).toBe("abb");
      t.receive({ type: "wake_empty", id: "t2" });
      await flush();
      expect(played()).toBe("abbb");
      t.finishPlayback();
      await flush();
      t.finishPlayback();
      await flush();
      expect(played()).toBe("abbbc");
      expect(t.controller.getState()).toMatchObject({ playing: null, cancelled: [] });
      expect(t.sentTypes()).toEqual(["user_text", "audio"]); // nothing was cancelled
    });

    it("while Shadow speaks: the clip that is said again is not listened over, the next one is", async () => {
      const { t, played, s } = await speaking();
      t.receive({ type: "wakeword_profile", head: null, model: null, whileSpeaking: true });
      const listens = () => listensWhileSpeaking(t.controller.getState());
      expect(listens()).toBe(true);
      // At no moment in between either: whoever listens looks at every state.
      const seen: boolean[] = [];
      t.controller.subscribe(() => seen.push(listens()));
      t.controller.beginWake(s);
      await flush();
      t.controller.sendWake(s, null);
      await flush();
      expect(played()).toBe("abb");
      expect([listens(), seen.slice(1).includes(true)]).toEqual([false, false]);
      t.finishPlayback();
      await flush();
      expect(played()).toBe("abbc");
      expect(listens()).toBe(true);
      // The next clip may be cut in its turn.
      t.controller.beginWake(source());
      expect(listens()).toBe(false);
    });

    it("an answer known only in part after a lost connection is not listened over until its whole text is there", () => {
      const t = setup(undefined, ["wakeword", "speech_stream"]);
      t.receive({ type: "wakeword_profile", head: null, model: null, whileSpeaking: true });
      t.controller.sendText("soru");
      t.receive({ type: "assistant_delta", id: "t1", text: "Merhaba." });
      t.drop();
      t.connect(["wakeword", "speech_stream"]);
      t.receive({ type: "wakeword_profile", head: null, model: null, whileSpeaking: true });
      // As the Core resumes a turn: named with an empty delta, the rest only at the end, spoken meanwhile.
      t.receive({ type: "assistant_delta", id: "t1", text: "" });
      t.receive({ type: "speech_chunk", id: "t1", seq: 0, mime: "audio/a", data: "AAAA", text: "x" } as ServerMessage);
      expect(t.controller.getState().playing).toBe("t1");
      expect(listensWhileSpeaking(t.controller.getState())).toBe(false);
      t.receive({ type: "assistant_done", id: "t1", text: "Merhaba. İyiyim." });
      expect(listensWhileSpeaking(t.controller.getState())).toBe(true);
    });

    it("typing, a new conversation or another app over the recording: nothing of the cut answer is heard", async () => {
      const takeOver = [(c: AssistantController) => void c.sendText("yeni"), (c: AssistantController) => void c.newConversation(), (c: AssistantController) => c.leaveForOtherApp()];
      for (const act of takeOver) {
        const { t, played, s } = await speaking();
        t.receive({ type: "welcome", sessionId: "s", protocol: 1, features: ["wakeword", "speech_stream", "conversation_new"] } as unknown as ServerMessage);
        t.controller.beginWake(s);
        await flush();
        act(t.controller);
        await flush();
        expect(played()).toBe("ab");
        expect(t.controller.getState()).toMatchObject({ playing: null, capture: "off" });
      }
      // The user's own recording after it, whose microphone fails: the answer is over, not stuck.
      const { t, played, s } = await speaking();
      t.controller.beginWake(s);
      await flush();
      t.controller.cancelTalk(false);
      vi.mocked(t.adapter.mic.start).mockRejectedValueOnce(new Error("busy"));
      await t.controller.startTalk();
      await flush();
      expect(played()).toBe("ab");
      expect(t.controller.getState()).toMatchObject({ playing: null, capture: "off" });
      // Cancelled by Esc: it goes on.
      const esc = await speaking();
      esc.t.controller.beginWake(esc.s);
      await flush();
      esc.t.controller.cancelTalk();
      await flush();
      expect(esc.played()).toBe("abb");
    });

    it("the talk key over the recording while a card is open: the cut speech is not stuck", async () => {
      const t = setup(undefined, ["wakeword", "speech_stream"]);
      t.controller.sendText("soru");
      t.receive({ type: "speech_chunk", id: "t1", seq: 0, mime: "audio/a", data: "AAAA", text: "x", final: true } as ServerMessage);
      t.controller.beginWake(source());
      await flush();
      t.receive({ type: "confirm_request", id: "t1", requestId: "r1", tool: "x", summary: "x", expiresAt: Date.now() + 60_000 } as ServerMessage);
      t.controller.cancelTalk(false);
      await t.controller.startTalk();
      await flush();
      expect(t.controller.getState()).toMatchObject({ playing: null, capture: "recording" });
    });

    it("while Shadow speaks: a command ends the answer for good", async () => {
      const { t, played, s } = await speaking();
      t.controller.beginWake(s);
      t.controller.sendWake(s, "UklG");
      t.receive({ type: "transcript", id: "t2", text: "saat kaç" });
      await flush();
      expect(played()).toBe("ab");
      expect(t.controller.getState()).toMatchObject({ playing: null, activeTurn: { id: "t2" }, cancelled: ["t1"] });
    });

    it("the switch for listening while speaking comes with the profile and is set with a request", () => {
      const t = setup(undefined, ["wakeword"]);
      t.receive({ type: "wakeword_profile", head: null, model: null, whileSpeaking: undefined });
      expect(t.controller.getState().wakewordWhileSpeaking).toBeUndefined(); // an older Core
      t.receive({ type: "wakeword_profile", head: null, model: null, whileSpeaking: true });
      expect(t.controller.getState().wakewordWhileSpeaking).toBe(true);
      void t.controller.wakeword.setWhileSpeaking(false);
      expect(t.sent).toEqual([{ type: "wakeword_set_while_speaking", on: false, id: "wakeword-t1" }]);
    });

    it("no second recording while the Core has not answered the first; a lost answer ends after a while", async () => {
      vi.useFakeTimers();
      try {
        for (const running of [false, true]) {
          const t = setup(undefined, ["wakeword"]);
          if (running) t.controller.sendText("uzun soru");
          const s = source();
          t.controller.beginWake(s);
          t.controller.sendWake(s, "UklG");
          const { id } = t.sent.at(-1) as { id: string };
          expect(t.controller.beginWake(source())).toBe(false);
          await vi.advanceTimersByTimeAsync(WAKE_ANSWER_MS - 1);
          expect(t.controller.beginWake(source())).toBe(false);
          await vi.advanceTimersByTimeAsync(1);
          expect(t.sent.at(-1)).toEqual({ type: "cancel", id });
          expect(t.controller.getState().messages.some((m) => m.turnId === id)).toBe(false);
          // Too late: it does not come back.
          t.receive({ type: "transcript", id, text: "saat kaç" });
          expect(t.controller.getState()).toMatchObject({ wakeTurn: null, activeTurn: running ? { id: "t1" } : null });
          expect(t.controller.beginWake(source())).toBe(true);
          t.controller.cancelTalk();
        }
      } finally {
        vi.useRealTimers();
      }
    });

    it("an answered recording has no time limit any more", async () => {
      vi.useFakeTimers();
      try {
        const t = setup(undefined, ["wakeword"]);
        const s = source();
        t.controller.beginWake(s);
        t.controller.sendWake(s, "UklG");
        t.receive({ type: "transcript", id: "t1", text: "saat kaç" });
        await vi.advanceTimersByTimeAsync(WAKE_ANSWER_MS * 2);
        expect(t.controller.getState()).toMatchObject({ activeTurn: { id: "t1" }, cancelled: [] });
        expect(t.sentTypes()).toEqual(["audio"]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("“Durdur” also stops a recording the Core still listens to", () => {
      const t = setup(undefined, ["wakeword"]);
      t.controller.sendText("uzun soru");
      const s = source();
      t.controller.beginWake(s);
      t.controller.sendWake(s, "UklG");
      t.controller.stop();
      expect(t.sent.slice(2)).toEqual([{ type: "cancel", id: "t2" }, { type: "cancel", id: "t1", stop: true }]);
      expect(t.controller.getState()).toMatchObject({ activeTurn: null, wakeTurn: null });
    });

    it("a false alarm while the Core works on the recording: only that ends, the cut answer goes on", async () => {
      const { t, played, s } = await speaking();
      t.controller.beginWake(s);
      expect(t.controller.sendWake(s, "UklG")).toBe("t2");
      t.controller.dropWakeTurn("t2");
      await flush();
      expect(t.sent.slice(2)).toEqual([{ type: "cancel", id: "t2" }]);
      expect(played()).toBe("abb");
      expect(t.controller.getState()).toMatchObject({ playing: "t1", wakeTurn: null, cancelled: ["t2"] });
      expect(t.controller.getState().messages.some((m) => m.turnId === "t2")).toBe(false);
      // The Core had found words at the same moment.
      t.receive({ type: "transcript", id: "t2", text: "altyazı" });
      t.receive({ type: "speech_chunk", id: "t2", seq: 0, mime: "audio/x", data: "AAAA", text: "x" } as ServerMessage);
      expect(t.controller.getState()).toMatchObject({ playing: "t1", activeTurn: null });
      expect(played()).toBe("abb");
    });

    it("a false alarm that was answered: its turn and speech stop, also speech still to come; other turns are not touched", async () => {
      const wakeTurn = () => {
        const t = setup(undefined, ["wakeword", "speech_stream"]);
        const s = source();
        t.controller.beginWake(s);
        t.controller.sendWake(s, "UklG");
        t.receive({ type: "transcript", id: "t1", text: "altyazı" });
        t.sent.length = 0;
        return t;
      };
      const chunk = { type: "speech_chunk", id: "t1", seq: 0, mime: "audio/x", data: "AAAA", text: "x" } as ServerMessage;
      const thinking = wakeTurn();
      thinking.controller.dropWakeTurn("t1");
      expect(thinking.sent).toEqual([{ type: "cancel", id: "t1", stop: true }]);
      expect(thinking.controller.getState()).toMatchObject({ activeTurn: null, cancelled: ["t1"] });

      const speaks = wakeTurn();
      speaks.receive(chunk);
      expect(speaks.controller.getState().playing).toBe("t1");
      speaks.controller.dropWakeTurn("t1");
      expect(speaks.calls.at(-1)).toBe("playback.stop");
      expect(speaks.controller.getState().playing).toBeNull();

      const done = wakeTurn();
      done.receive({ type: "assistant_done", id: "t1", text: "x" });
      done.receive({ type: "state", state: "idle" });
      done.controller.dropWakeTurn("t1");
      done.receive(chunk);
      expect(done.calls).not.toContain("play:audio/x");

      const other = wakeTurn();
      other.controller.dropWakeTurn("t0");
      expect(other.controller.getState().activeTurn?.id).toBe("t1");
      other.receive({ type: "state", state: "awaiting_confirm" });
      other.controller.dropWakeTurn("t1"); // the card is answered with its own buttons
      expect(other.sent).toEqual([]);
    });

    it("never while a card is open, nor for one that opens during the recording", () => {
      const t = setup(undefined, ["wakeword"]);
      t.controller.sendText("kapıyı aç");
      const s = source();
      expect(t.controller.beginWake(s)).toBe(true);
      t.receive({ type: "state", state: "awaiting_confirm" });
      t.controller.sendWake(s, "UklG");
      expect(t.sentTypes()).toEqual(["user_text"]);
      expect(t.controller.beginWake(source())).toBe(false);
    });

    it("an older Core gets an ordinary recording and no wakeword frames", async () => {
      const t = setup(undefined, []);
      const s = source();
      t.controller.beginWake(s);
      t.controller.sendWake(s, "UklG");
      expect(t.sent).toEqual([{ type: "audio", id: "t1", mime: "audio/wav", data: "UklG" }]);
      await expect(t.controller.wakeword.list()).rejects.toMatchObject({ code: "not_connected" });
    });

    it("requests are answered by id; errors and late answers stay with them", async () => {
      const t = setup(undefined, ["wakeword"]);
      const list = t.controller.wakeword.list();
      const add = t.controller.wakeword.add("phrase", "UklG");
      expect(t.sent).toEqual([
        { type: "wakeword_list", id: "wakeword-t1" },
        { type: "wakeword_add", kind: "phrase", data: "UklG", id: "wakeword-t2" },
      ]);
      t.receive({ type: "error", id: "wakeword-t2", code: "bad_request", message: "no room" });
      t.receive({ type: "wakeword", id: "wakeword-t1", recordings: [], head: null });
      await expect(list).resolves.toMatchObject({ recordings: [] });
      await expect(add).rejects.toMatchObject({ code: "bad_request", message: "no room" });
      t.receive({ type: "error", id: "wakeword-t2", code: "bad_request", message: "again" });
      expect(t.controller.getState().notice).toBeNull();
      const lost = t.controller.wakeword.clear();
      t.controller.disconnect();
      await expect(lost).rejects.toMatchObject({ code: "not_connected" });
    });

    it("the personal head is known after connecting and when it changes", () => {
      const t = setup(undefined, ["wakeword"]);
      expect(t.controller.getState().wakewordHead).toBeUndefined();
      t.receive({ type: "wakeword_profile", head: null, model: null, whileSpeaking: undefined });
      expect(t.controller.getState().wakewordHead).toBeNull();
      expect(t.controller.getState().wakewordModel).toBeNull();
      const model = { version: "1", sha256: "a", dim: 1, frames: 16, weights: [1], bias: 0, threshold: 0.5, negatives: 1, negativesSha256: "b" };
      t.receive({ type: "wakeword_profile", head: null, model, whileSpeaking: undefined });
      t.receive({ type: "wakeword_profile", head: null, model: { ...model }, whileSpeaking: undefined });
      expect(t.controller.getState().wakewordModel).toBe(model); // the same model: nothing restarts
    });
  });

  it("coming back to the foreground skips the wait; a reached Core also restarts a hanging attempt", () => {
    const t = setup();
    t.controller.resume();
    t.controller.coreReached();
    expect(t.reconnects).toEqual([false, true]);
  });

  it("sends typed text as user_text", () => {
    const t = setup();
    expect(t.controller.sendText("  ışığı aç ")).toBe(true);
    expect(t.sent).toEqual([{ type: "user_text", id: "t1", text: "ışığı aç" }]);
    expect(t.phase()).toBe("thinking");
    expect(t.controller.sendText("   ")).toBe(false);
  });

  it("push-to-talk: start -> listening, stop -> one audio message", async () => {
    const t = setup();
    await t.controller.startTalk();
    expect(t.phase()).toBe("listening");
    await t.controller.stopTalk();
    expect(t.sent).toEqual([{ type: "audio", id: "t1", mime: "audio/webm", data: "AAAA" }]);
    expect(t.phase()).toBe("thinking");
  });

  it("discards a too-short utterance", async () => {
    const t = setup();
    t.setUtterance({ mime: "audio/webm", data: "AA", durationMs: 120 });
    await t.controller.startTalk();
    await t.controller.stopTalk();
    expect(t.sent).toEqual([]);
    expect(t.controller.getState().notice?.code).toBe("too_short");
    expect(t.phase()).toBe("idle");
  });

  it("a release during mic start stops as soon as the mic is up", async () => {
    const t = setup();
    const started = t.controller.startTalk();
    await t.controller.stopTalk(); // released while 'starting'
    await started;
    await flush();
    expect(t.calls).toContain("mic.stop");
    expect(t.sentTypes()).toEqual(["audio"]);
  });

  it("reports microphone permission errors", async () => {
    const t = setup();
    vi.mocked(t.adapter.mic.start).mockRejectedValueOnce(new PlatformError("permission_denied"));
    await t.controller.startTalk();
    expect(t.controller.getState().notice?.code).toBe("mic_permission_denied");
    expect(t.phase()).toBe("idle");
  });

  it("a start the host cancelled ends the capture without a notice", async () => {
    const t = setup();
    vi.mocked(t.adapter.mic.start).mockRejectedValueOnce(new PlatformError("cancelled"));
    await t.controller.startTalk();
    expect(t.controller.getState().capture).toBe("off");
    expect(t.controller.getState().notice).toBeNull();
    expect(t.phase()).toBe("idle");
  });

  it("a stop the host cancelled ends the capture without a notice and sends nothing", async () => {
    const t = setup();
    vi.mocked(t.adapter.mic.stop).mockRejectedValueOnce(new PlatformError("cancelled"));
    await t.controller.startTalk();
    await t.controller.stopTalk();
    expect(t.controller.getState().capture).toBe("off");
    expect(t.controller.getState().notice).toBeNull();
    expect(t.sent).toEqual([]);
  });

  it("a stop after the host cut the recording (capture_aborted) ends the capture with a short note and sends nothing", async () => {
    const t = setup();
    vi.mocked(t.adapter.mic.stop).mockRejectedValueOnce(new PlatformError("capture_aborted"));
    await t.controller.startTalk();
    await t.controller.stopTalk();
    expect(t.controller.getState().capture).toBe("off");
    expect(t.controller.getState().notice?.code).toBe("mic_capture_aborted");
    expect(t.sent).toEqual([]);
  });

  it("a new push-to-talk waits for a cancelled mic.start to settle, so its late cleanup cannot kill the new recording", async () => {
    const t = setup();
    const first = deferred<void>();
    vi.mocked(t.adapter.mic.start).mockImplementationOnce(() => first.promise);
    const starting = t.controller.startTalk();
    t.controller.cancelTalk();
    // Pressed again before the first mic.start answered: ignored.
    await t.controller.startTalk();
    expect(t.adapter.mic.start).toHaveBeenCalledTimes(1);
    expect(t.controller.getState().capture).toBe("off");

    first.resolve(); // late answer of the cancelled start: released at once
    await starting;
    const cancelsAfterSettle = t.calls.filter((c) => c === "mic.cancel").length;

    await t.controller.startTalk();
    expect(t.adapter.mic.start).toHaveBeenCalledTimes(2);
    expect(t.controller.getState().capture).toBe("recording");
    await flush();
    expect(t.calls.filter((c) => c === "mic.cancel").length).toBe(cancelsAfterSettle);
    await t.controller.stopTalk();
    expect(t.sentTypes()).toEqual(["audio"]);
  });

  it("a new push-to-talk is accepted again after a cancelled mic.start was rejected", async () => {
    const t = setup();
    const first = deferred<void>();
    vi.mocked(t.adapter.mic.start).mockImplementationOnce(() => first.promise);
    const starting = t.controller.startTalk();
    t.controller.cancelTalk();
    first.reject(new PlatformError("cancelled"));
    await starting;
    expect(t.controller.getState().notice).toBeNull();
    await t.controller.startTalk();
    expect(t.controller.getState().capture).toBe("recording");
  });

  describe("with fake timers", () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it("sends a held turn after CANCEL_SETTLE_MS if the Core never reports idle", async () => {
      const t = setup();
      t.controller.sendText("ilk");
      t.receive({ type: "state", state: "thinking" });
      t.controller.sendText("ikinci");
      expect(t.sentTypes()).toEqual(["user_text", "cancel"]);
      await vi.advanceTimersByTimeAsync(CANCEL_SETTLE_MS);
      expect(t.sentTypes()).toEqual(["user_text", "cancel", "user_text"]);
    });

    it("auto-stops a recording after the maximum length", async () => {
      const t = setup();
      await t.controller.startTalk();
      await vi.advanceTimersByTimeAsync(MAX_UTTERANCE_MS);
      expect(t.sentTypes()).toEqual(["audio"]);
    });
  });

  it("typed barge-in waits for the cancelled turn's idle before sending the new turn", () => {
    const t = setup();
    t.controller.sendText("ilk");
    t.receive({ type: "state", state: "thinking" });
    t.receive({ type: "assistant_delta", id: "t1", text: "Bir" });
    expect(t.controller.sendText("ikinci")).toBe(true);
    expect(t.sent).toEqual([
      { type: "user_text", id: "t1", text: "ilk" },
      { type: "cancel", id: "t1" },
    ]);
    expect(t.phase()).toBe("thinking");
    t.receive({ type: "assistant_done", id: "t1", text: "Bir" }); // Core reports the partial text
    t.receive({ type: "state", state: "idle" });
    expect(t.sent[t.sent.length - 1]).toEqual({ type: "user_text", id: "t2", text: "ikinci" });
    expect(t.phase()).toBe("thinking"); // the idle belonged to t1, not to t2
    expect(t.sentTypes().filter((x) => x === "speak")).toHaveLength(0);
  });

  it("a turn the Core goes on with after a reconnect can be stopped (turn handover)", () => {
    const t = setup();
    t.controller.sendText("uzun iş");
    t.receive({ type: "state", state: "thinking" });
    t.drop();
    expect(canStop(t.controller.getState())).toBe(false);
    t.connect();
    t.receive({ type: "state", state: "thinking" });
    t.receive({ type: "assistant_delta", id: "t1", text: "" });
    expect(canStop(t.controller.getState())).toBe(true);
    t.controller.stop();
    expect(t.sent.filter((m) => m.type === "cancel")).toEqual([{ type: "cancel", id: "t1", stop: true }]);
    t.receive({ type: "state", state: "idle" });
    expect(t.phase()).toBe("idle");
  });

  it("a cancel lost with the socket is sent again when the Core names the turn, and new turns wait for its end", () => {
    const t = setup();
    t.controller.sendText("uzun iş");
    t.receive({ type: "state", state: "thinking" });
    t.controller.stop();
    t.drop();
    t.connect();
    t.sent.length = 0;
    t.receive({ type: "state", state: "thinking" });
    t.receive({ type: "assistant_delta", id: "t1", text: "" });
    expect(t.sent).toEqual([{ type: "cancel", id: "t1" }]);
    expect(canStop(t.controller.getState())).toBe(false);
    t.controller.sendText("yeni");
    expect(t.sentTypes()).toEqual(["cancel"]);
    t.receive({ type: "assistant_done", id: "t1", text: "" });
    t.receive({ type: "state", state: "idle" });
    expect(t.sentTypes()).toEqual(["cancel", "user_text"]);
  });

  it("does not hold new turns when only local playback was interrupted", () => {
    const t = setup();
    t.controller.sendText("x");
    t.receive({ type: "assistant_done", id: "t1", text: "y" });
    t.receive({ type: "state", state: "idle" });
    t.receive({ type: "speech", id: "t1", mime: "audio/wav", data: "UklGRg==" });
    t.controller.sendText("z");
    expect(t.sent[t.sent.length - 1]).toEqual({ type: "user_text", id: "t2", text: "z" });
  });

  it("web: assistant_done -> speak -> speech -> play -> speaking -> idle", async () => {
    const t = setup();
    t.controller.sendText("selam");
    t.receive({ type: "state", state: "thinking" });
    t.receive({ type: "assistant_done", id: "t1", text: "Merhaba!" });
    expect(t.sent[t.sent.length - 1]).toEqual({ type: "speak", id: "t1", text: "Merhaba!" });
    t.receive({ type: "state", state: "idle" });
    expect(t.phase()).toBe("thinking"); // waiting for the clip
    t.receive({ type: "speech", id: "t1", mime: "audio/wav", data: "UklGRg==" });
    expect(t.calls).toContain("play:audio/wav");
    expect(t.phase()).toBe("speaking");
    t.finishPlayback();
    await flush();
    expect(t.phase()).toBe("idle");
  });

  it("does not speak when voice replies are off", () => {
    const t = setup();
    t.controller.setVoiceReplies(false);
    t.controller.sendText("selam");
    t.receive({ type: "assistant_done", id: "t1", text: "Merhaba" });
    expect(t.sentTypes()).toEqual(["user_text"]);
  });

  it("barge-in while speaking stops playback, sends cancel and starts listening", async () => {
    const t = setup();
    t.controller.sendText("anlat");
    t.receive({ type: "assistant_done", id: "t1", text: "Uzun bir cevap" });
    t.receive({ type: "state", state: "idle" });
    t.receive({ type: "speech", id: "t1", mime: "audio/wav", data: "UklGRg==" });
    expect(t.phase()).toBe("speaking");

    await t.controller.startTalk();
    expect(t.calls).toContain("playback.stop");
    expect(t.sent).toContainEqual({ type: "cancel", id: "t1" });
    expect(t.phase()).toBe("listening");
    expect(t.calls.indexOf("playback.stop")).toBeLessThan(t.calls.indexOf("mic.start"));
  });

  it("barge-in while thinking cancels the turn and ignores its late speech", async () => {
    const t = setup();
    t.controller.sendText("anlat");
    t.receive({ type: "state", state: "thinking" });
    t.receive({ type: "assistant_delta", id: "t1", text: "Bir" });
    await t.controller.startTalk();
    expect(t.sent).toContainEqual({ type: "cancel", id: "t1" });
    t.receive({ type: "assistant_done", id: "t1", text: "Bir iki" });
    t.receive({ type: "speech", id: "t1", mime: "audio/wav", data: "UklGRg==" });
    expect(t.sentTypes().filter((x) => x === "speak")).toHaveLength(0);
    expect(t.calls.some((c) => c.startsWith("play:"))).toBe(false);
  });

  it("talking while a confirm is pending does not cancel the paused turn", async () => {
    const t = setup();
    t.controller.sendText("kilidi aç");
    t.receive({ type: "state", state: "awaiting_confirm" });
    t.receive({ type: "confirm_request", requestId: "c1", id: "t1", tool: "lock", summary: "Açılsın mı?", expiresAt: 1 });
    await t.controller.startTalk();
    await t.controller.stopTalk();
    expect(t.sentTypes()).toEqual(["user_text", "audio"]);
  });

  it("confirm button sends confirm_response once and the card closes on confirm_resolved", () => {
    const t = setup();
    t.receive({ type: "confirm_request", requestId: "c1", id: "t1", tool: "lock", summary: "Açılsın mı?", expiresAt: 1 });
    expect(t.adapter.vibrate).toHaveBeenCalled();
    t.controller.respondConfirm(true);
    t.controller.respondConfirm(true); // double tap
    expect(t.sent).toEqual([{ type: "confirm_response", requestId: "c1", approved: true }]);
    expect(t.phase()).toBe("awaiting_confirm");
    t.receive({ type: "confirm_resolved", requestId: "c1", approved: true, by: "button" });
    expect(t.controller.getState().confirms).toEqual([]);
  });

  it("typed text while a confirm is pending is refused with a hint", () => {
    const t = setup();
    t.controller.sendText("kilidi aç");
    t.receive({ type: "confirm_request", requestId: "c1", id: "t1", tool: "lock", summary: "Açılsın mı?", expiresAt: 1 });
    expect(t.controller.sendText("evet")).toBe(false);
    expect(t.sentTypes()).toEqual(["user_text"]);
    expect(t.controller.getState().notice?.code).toBe("confirm_pending");
  });

  it("voice answer: the paused turn stays active and the card closes on confirm_resolved by voice", async () => {
    const t = setup();
    t.controller.sendText("kilidi aç");
    t.receive({ type: "state", state: "awaiting_confirm" });
    t.receive({ type: "confirm_request", requestId: "c1", id: "t1", tool: "lock", summary: "Açılsın mı?", expiresAt: 1 });
    await t.controller.startTalk();
    await t.controller.stopTalk();
    t.receive({ type: "transcript", id: "t2", text: "evet" });
    t.receive({ type: "confirm_resolved", requestId: "c1", approved: true, by: "voice" });
    t.receive({ type: "state", state: "thinking" });
    expect(t.controller.getState().confirms).toEqual([]);
    expect(t.controller.getState().activeTurn?.id).toBe("t1");
    expect(t.phase()).toBe("thinking");
    t.receive({ type: "assistant_done", id: "t1", text: "Açtım." });
    t.receive({ type: "state", state: "idle" });
    expect(t.controller.getState().activeTurn).toBeNull();
  });

  it("a second barge-in drops the still-queued turn locally and sends only the latest", () => {
    const t = setup();
    t.controller.sendText("ilk");
    t.receive({ type: "state", state: "thinking" });
    t.controller.sendText("ikinci"); // queued behind cancel(t1)
    t.controller.sendText("üçüncü"); // replaces the queued one
    expect(t.sent.filter((m) => m.type === "cancel")).toEqual([{ type: "cancel", id: "t1" }]);
    t.receive({ type: "state", state: "idle" });
    expect(t.sent[t.sent.length - 1]).toEqual({ type: "user_text", id: "t3", text: "üçüncü" });
    expect(t.sent.some((m) => m.type === "user_text" && m.id === "t2")).toBe(false);
    expect(t.controller.getState().activeTurn?.id).toBe("t3");
  });

  it("a queued turn lost with the connection is marked failed and never sent", () => {
    const t = setup();
    t.controller.sendText("ilk");
    t.receive({ type: "state", state: "thinking" });
    t.controller.sendText("ikinci");
    t.drop();
    expect(t.sent.some((m) => m.type === "user_text" && m.id === "t2")).toBe(false);
    expect(t.controller.getState().messages.find((m) => m.key === "t2:user")?.failed).toBe(true);
  });

  it("cancelling while the utterance is being encoded sends nothing", async () => {
    const t = setup();
    await t.controller.startTalk();
    const stopping = t.controller.stopTalk();
    t.controller.cancelTalk();
    await stopping;
    expect(t.sent).toEqual([]);
    expect(t.controller.getState().capture).toBe("off");
  });

  it("cancelling while the mic starts keeps capture off and releases the mic", async () => {
    const t = setup();
    const starting = t.controller.startTalk();
    t.controller.cancelTalk();
    await starting;
    expect(t.controller.getState().capture).toBe("off");
    expect(t.calls.filter((c) => c === "mic.cancel").length).toBeGreaterThanOrEqual(1);
    expect(t.calls[t.calls.length - 1]).toBe("mic.cancel");
  });

  it("sending text abandons a recording in progress", async () => {
    const t = setup();
    await t.controller.startTalk();
    t.controller.sendText("yazarak");
    expect(t.controller.getState().capture).toBe("off");
    expect(t.calls).toContain("mic.cancel");
    await t.controller.stopTalk();
    expect(t.sentTypes()).toEqual(["user_text"]);
  });

  it("stopSpeaking() stops the reply audio without cancelling the turn", () => {
    const t = setup();
    t.controller.sendText("x");
    t.receive({ type: "assistant_done", id: "t1", text: "y" });
    t.controller.stopSpeaking();
    t.receive({ type: "speech", id: "t1", mime: "audio/wav", data: "UklGRg==" });
    expect(t.sentTypes()).not.toContain("cancel");
    expect(t.calls.some((c) => c.startsWith("play:"))).toBe(false);
    expect(t.controller.getState().activeTurn?.id).toBe("t1");
  });

  it("no haptics/notification for a confirm_request of a cancelled turn", async () => {
    const t = setup();
    t.controller.sendText("kilidi aç");
    t.receive({ type: "state", state: "thinking" });
    await t.controller.startTalk(); // barge-in cancels t1
    t.controller.cancelTalk();
    vi.mocked(t.adapter.vibrate).mockClear();
    t.receive({ type: "confirm_request", requestId: "c1", id: "t1", tool: "lock", summary: "s", expiresAt: 1 });
    expect(t.adapter.vibrate).not.toHaveBeenCalled();
    expect(t.controller.getState().confirms).toEqual([]);
  });

  it("explicit stop() cancels speech without listening", () => {
    const t = setup();
    t.controller.sendText("x");
    t.receive({ type: "assistant_done", id: "t1", text: "y" });
    t.receive({ type: "speech", id: "t1", mime: "audio/wav", data: "UklGRg==" });
    t.controller.stop();
    expect(t.sent).toContainEqual({ type: "cancel", id: "t1", stop: true });
    expect(t.phase()).toBe("idle");
  });

  it("stop() while a confirm is pending sends nothing and keeps the card (the stop button is hidden then)", () => {
    const t = setup();
    t.controller.sendText("kilidi aç");
    t.receive({ type: "state", state: "awaiting_confirm" });
    t.receive({ type: "confirm_request", requestId: "c1", id: "t1", tool: "lock", summary: "s", expiresAt: 1 });
    t.sent.length = 0;
    t.controller.stop();
    expect(t.sent).toEqual([]);
    expect(t.controller.getState().confirms).toHaveLength(1);
  });

  it("a usage_limit error shows its reset time in the notice card text", () => {
    const t = setup();
    t.controller.sendText("selam");
    const now = new Date(2026, 9, 28, 12, 0).getTime();
    const retryAt = new Date(2026, 9, 28, 14, 30).getTime();
    t.receive({ type: "error", id: "t1", code: "usage_limit", message: "limit", retryAt });
    const notice = t.controller.getState().notice!;
    expect(noticeMessage(notice, now)).toBe("Kullanım limitine ulaşıldı; 14:30'da sıfırlanır.");
  });

  it("refuses to send while disconnected", () => {
    const t = setup();
    t.drop();
    expect(t.controller.sendText("x")).toBe(false);
    expect(t.controller.getState().notice?.code).toBe("not_connected");
  });

  it("Android (fallback host): the reply is a Core speak played through playback; native TTS stays silent", async () => {
    const f = fallbackTts();
    const t = setup(f.tts);
    t.controller.setVoice("tr_TR-b");
    t.controller.sendText("selam");
    t.receive({ type: "assistant_done", id: "t1", text: "Merhaba" });
    expect(t.sent[t.sent.length - 1]).toEqual({ type: "speak", id: "t1", text: "Merhaba", voice: "tr_TR-b" });
    t.receive({ type: "state", state: "idle" });
    t.receive({ type: "speech", id: "t1", mime: "audio/wav", data: "UklGRg==" });
    expect(t.calls).toContain("play:audio/wav");
    t.finishPlayback();
    await flush();
    expect(t.phase()).toBe("idle");
    expect(f.speak).not.toHaveBeenCalled();
  });

  it("a failed speak is spoken natively once, without the notice; barge-in stops it", async () => {
    const f = fallbackTts();
    const t = setup(f.tts);
    t.controller.sendText("selam");
    t.receive({ type: "assistant_done", id: "t1", text: "Merhaba" });
    t.receive({ type: "state", state: "idle" });
    t.receive({ type: "error", id: "t1", code: "tts_unavailable", message: "down" });
    expect(f.spoken()).toEqual(["Merhaba"]);
    expect(t.controller.getState().notice).toBeNull();
    expect(t.phase()).toBe("speaking");
    // A repeated error does not speak it again.
    t.receive({ type: "error", id: "t1", code: "tts_unavailable", message: "down" });
    expect(f.spoken()).toEqual(["Merhaba"]);
    await t.controller.startTalk(); // barge-in
    expect(f.stop).toHaveBeenCalled();
    await flush();
    expect(t.phase()).toBe("listening");
  });

  it("a speak error after a stop, and an error for the Dene sample, are not spoken natively", () => {
    const f = fallbackTts();
    const t = setup(f.tts);
    t.controller.sendText("selam");
    t.receive({ type: "assistant_done", id: "t1", text: "Merhaba" });
    t.receive({ type: "state", state: "idle" });
    t.controller.stopSpeaking();
    t.receive({ type: "error", id: "t1", code: "tts_unavailable", message: "down" });
    t.controller.previewVoice(null);
    t.receive({ type: "error", id: "t2", code: "tts_unavailable", message: "down" });
    expect(f.speak).not.toHaveBeenCalled();
    expect(t.controller.getState().voicePreview).toEqual({ id: "t2", failed: true });
  });

  it("a host without a fallback (web) keeps the notice and stays silent when speak fails", () => {
    const t = setup();
    t.controller.sendText("selam");
    t.receive({ type: "assistant_done", id: "t1", text: "Merhaba" });
    t.receive({ type: "error", id: "t1", code: "tts_unavailable", message: "down" });
    expect(t.controller.getState().notice?.code).toBe("tts_unavailable");
    expect(t.phase()).not.toBe("speaking");
  });

  it("a failing fallback shows tts_failed and ends the speaking phase", async () => {
    const speak = vi.fn(async () => {
      throw new PlatformError("unknown", "no engine");
    });
    const t = setup({ mode: "core", fallback: { speak, stop: vi.fn() } });
    t.controller.sendText("selam");
    t.receive({ type: "assistant_done", id: "t1", text: "Merhaba" });
    t.receive({ type: "state", state: "idle" });
    t.receive({ type: "error", id: "t1", code: "tts_unavailable", message: "down" });
    await flush();
    expect(t.controller.getState().notice?.code).toBe("tts_failed");
    expect(t.phase()).toBe("idle");
  });
});

describe("streamed speech (speech_stream)", () => {
  const STREAM = ["speech_stream", "memory", "usage_limit"];
  const chunk = (id: string, seq: number, data?: string, final = false): ServerMessage =>
    data ? { type: "speech_chunk", id, seq, final, mime: "audio/wav", data } : { type: "speech_chunk", id, seq, final };
  const playedData = (t: ReturnType<typeof setup>) => vi.mocked(t.adapter.playback.play).mock.calls.map(([clip]) => clip.data);

  it("opts in after a welcome with speech_stream: audio mode for core TTS, with the chosen voice", () => {
    const a = fakeAdapter();
    const c = fakeClient();
    const controller = new AssistantController({ adapter: a.adapter, clientVersion: "x", createClient: c.create });
    controller.setVoice("tr_TR-b");
    controller.connect("ws://localhost:8700/ws", "tok");
    c.connect(STREAM);
    expect(c.sent).toEqual([
      { type: "speech_prefs", enabled: true, mode: "audio", voice: "tr_TR-b" },
      { type: "history_request", limit: 20 },
    ]);
  });

  it("a host with a native fallback (Android) also opts in with audio mode and the chosen voice", () => {
    const t = setup(fallbackTts().tts);
    t.controller.setVoice("tr_TR-b");
    t.drop();
    t.connect(STREAM);
    expect(t.sent).toContainEqual({ type: "speech_prefs", enabled: true, mode: "audio", voice: "tr_TR-b" });
  });

  it("sends speech_prefs again only when voice replies or the voice change", () => {
    const t = setup(undefined, STREAM);
    t.controller.setVoiceReplies(true); // unchanged
    t.controller.setVoice(null); // unchanged
    expect(t.sent).toEqual([]);
    t.controller.setVoiceReplies(false);
    t.controller.setVoice("tr_TR-b");
    t.controller.setVoiceReplies(true);
    expect(t.sent).toEqual([
      { type: "speech_prefs", enabled: false, mode: "audio" },
      { type: "speech_prefs", enabled: false, mode: "audio", voice: "tr_TR-b" },
      { type: "speech_prefs", enabled: true, mode: "audio", voice: "tr_TR-b" },
    ]);
  });

  it("speech_tuning: speed and quality go with speech_prefs, speak and the sample; changes are sent once (T59.2)", () => {
    const t = setup(undefined, ["speech_stream", "speech_tuning"]);
    t.controller.setVoice("tr_TR-f2-supertonic");
    t.controller.setSpeechTuning({ speed: 1.2, steps: 10 });
    t.controller.setSpeechTuning({ speed: 1.2, steps: 10 }); // unchanged
    t.controller.setSpeechTuning({ steps: 10 });
    const prefs = { type: "speech_prefs", enabled: true, mode: "audio", voice: "tr_TR-f2-supertonic" };
    expect(t.sent).toEqual([prefs, { ...prefs, speed: 1.2, steps: 10 }, { ...prefs, steps: 10 }]);
    t.controller.previewVoice(null);
    expect(t.sent[t.sent.length - 1]).toMatchObject({ type: "speak", steps: 10 });
    expect(t.sent[t.sent.length - 1]).not.toHaveProperty("voice");
  });

  it("speech_tuning: a reply spoken with `speak` carries both; a Core without the feature gets neither (T59.2)", () => {
    for (const [features, extra] of [[["speech_tuning"], { speed: 0.8, steps: 6 }], [["memory"], {}]] as const) {
      const t = setup(undefined, [...features]);
      t.controller.setSpeechTuning({ speed: 0.8, steps: 6 });
      t.controller.sendText("selam");
      t.receive({ type: "assistant_done", id: "t1", text: "Merhaba" });
      expect(t.sent[t.sent.length - 1]).toEqual({ type: "speak", id: "t1", text: "Merhaba", ...extra });
    }
    const old = setup(undefined, STREAM);
    old.controller.setSpeechTuning({ speed: 0.8, steps: 6 });
    expect(old.sent).toEqual([]);
  });

  describe("quiet: the user is in a call (T105)", () => {
    const prefs = (mode: string) => ({ type: "speech_prefs", enabled: true, mode });

    it("asks for no audio and plays none; the answer ends as one without speech, also after a reconnect", async () => {
      const t = setup(undefined, STREAM);
      t.controller.setQuiet(true);
      t.controller.setQuiet(true);
      expect(t.sent).toEqual([prefs("text")]);
      t.drop();
      t.connect(STREAM);
      expect(t.sent).toContainEqual(prefs("text"));
      t.controller.sendText("anlat");
      t.receive({ type: "state", state: "thinking" });
      t.receive({ type: "speech_chunk", id: "t1", seq: 0, final: false, text: "Bir." });
      t.receive({ type: "assistant_done", id: "t1", text: "Bir. İki." });
      t.receive({ type: "speech_chunk", id: "t1", seq: 1, final: true, text: "İki." });
      t.receive({ type: "state", state: "idle" });
      await flush();
      expect(playedData(t)).toEqual([]);
      expect(t.phase()).toBe("idle");
      expect(t.controller.getState().silentAnswer).toBe("t1");
      t.controller.setQuiet(false);
      expect(t.sent[t.sent.length - 1]).toEqual(prefs("audio"));
    });

    it("an answer asked for as text counts as silent also when the call ends before its first chunk", () => {
      const t = setup(undefined, STREAM);
      t.controller.setQuiet(true);
      t.controller.sendText("anlat");
      t.controller.setQuiet(false);
      expect(t.controller.getState().silentAnswer).toBeNull();
      t.receive({ type: "speech_chunk", id: "t1", seq: 0, final: true, text: "Bir." });
      expect(playedData(t)).toEqual([]);
      expect(t.controller.getState().silentAnswer).toBe("t1");
    });

    it("a turn that already ran is silent to its end, also when the call ends before; the next one is spoken", () => {
      const t = setup(undefined, STREAM);
      t.controller.sendText("anlat");
      t.controller.setQuiet(true);
      t.receive(chunk("t1", 0, "A"));
      t.controller.setQuiet(false);
      t.receive(chunk("t1", 1, "B", true));
      expect(playedData(t)).toEqual([]);
      t.receive({ type: "assistant_done", id: "t1", text: "…" });
      t.receive({ type: "state", state: "idle" });
      t.controller.sendText("sonra");
      t.receive(chunk("t2", 0, "C", true));
      expect(playedData(t)).toEqual(["C"]);
    });

    it("an answer that is being spoken when the call starts goes on", async () => {
      const t = setup(undefined, STREAM);
      t.controller.sendText("anlat");
      t.receive(chunk("t1", 0, "A"));
      t.controller.setQuiet(true);
      t.receive(chunk("t1", 1, "B", true));
      t.finishPlayback();
      await flush();
      expect(playedData(t)).toEqual(["A", "B"]);
      expect(t.controller.getState().silentAnswer).toBeNull();
    });

    it("an older Core is not asked to speak the answer, and a clip still on its way is not played", () => {
      const t = setup(undefined, ["memory"]);
      t.controller.sendText("selam");
      t.receive({ type: "assistant_done", id: "t1", text: "Merhaba" });
      expect(t.sentTypes()).toEqual(["user_text", "speak"]);
      t.controller.setQuiet(true);
      t.receive({ type: "speech", id: "t1", mime: "audio/wav", data: "AAAA" });
      expect(playedData(t)).toEqual([]);
      expect(t.controller.getState()).toMatchObject({ awaitingSpeech: null, silentAnswer: "t1" });
      t.receive({ type: "state", state: "idle" });
      t.controller.sendText("yine");
      t.receive({ type: "assistant_done", id: "t2", text: "Merhaba" });
      expect(t.controller.getState().silentAnswer).toBe("t2");
      expect(t.sentTypes()).toEqual(["user_text", "speak", "user_text"]);
    });
  });

  it("an older Core: leaving for another app before assistant_done sends no speak for that turn", () => {
    const t = setup(undefined, ["memory"]);
    t.controller.sendText("selam");
    t.controller.leaveForOtherApp();
    t.receive({ type: "assistant_done", id: "t1", text: "Merhaba" });
    expect(t.sentTypes()).toEqual(["user_text"]);
  });

  it("an older Core (no speech_stream) gets no speech_prefs and speak still follows assistant_done", () => {
    const t = setup(undefined, ["memory"]);
    t.controller.setVoiceReplies(false);
    t.controller.setVoiceReplies(true);
    t.controller.sendText("selam");
    t.receive({ type: "assistant_done", id: "t1", text: "Merhaba" });
    expect(t.sentTypes()).toEqual(["user_text", "speak"]);
  });

  it("plays chunks in order, one after another; speaking from the first chunk until the queue drains after final", async () => {
    const t = setup(undefined, STREAM);
    t.controller.sendText("anlat");
    t.receive({ type: "state", state: "thinking" });
    t.receive(chunk("t1", 0, "A"));
    expect(t.phase()).toBe("speaking");
    t.receive(chunk("t1", 1, "B"));
    t.receive({ type: "assistant_delta", id: "t1", text: "…" });
    expect(playedData(t)).toEqual(["A"]); // B waits for A
    t.finishPlayback();
    await flush();
    expect(playedData(t)).toEqual(["A", "B"]);
    t.receive({ type: "assistant_done", id: "t1", text: "Bir. İki." });
    t.receive({ type: "state", state: "idle" });
    expect(t.phase()).toBe("speaking"); // more may come until final
    t.finishPlayback();
    await flush();
    expect(t.phase()).toBe("speaking");
    t.receive(chunk("t1", 2, "C", true));
    expect(playedData(t)).toEqual(["A", "B", "C"]);
    t.finishPlayback();
    await flush();
    expect(t.phase()).toBe("idle");
  });

  it("leaving for another app (Gemini) silences the turn in flight, before its first chunk too; its text still arrives", async () => {
    const t = setup(undefined, STREAM);
    t.controller.sendText("anlat");
    t.receive({ type: "state", state: "thinking" });
    t.controller.leaveForOtherApp();
    t.receive(chunk("t1", 0, "A"));
    t.receive({ type: "assistant_done", id: "t1", text: "Bir." });
    t.receive(chunk("t1", 1, "B", true));
    await flush();
    expect(playedData(t)).toEqual([]);
    expect(t.sentTypes()).toEqual(["user_text"]); // no cancel: the answer is not thrown away
    expect(t.controller.getState().messages.at(-1)?.text).toBe("Bir.");
    // The next turn speaks normally.
    t.controller.sendText("devam");
    t.receive(chunk("t2", 0, "C", true));
    expect(playedData(t)).toEqual(["C"]);
  });

  it("leaving for another app stops a playing chunk and cuts a recording", async () => {
    const t = setup(undefined, STREAM);
    t.controller.sendText("anlat");
    t.receive(chunk("t1", 0, "A"));
    expect(playedData(t)).toEqual(["A"]);
    t.controller.leaveForOtherApp();
    expect(t.adapter.playback.stop).toHaveBeenCalled();
    t.receive(chunk("t1", 1, "B", true));
    await flush();
    expect(playedData(t)).toEqual(["A"]);
    await t.controller.startTalk();
    t.controller.leaveForOtherApp();
    expect(t.adapter.mic.cancel).toHaveBeenCalled();
    expect(t.controller.getState().capture).toBe("off");
  });

  it("a failed Gemini open shows its hint as a notice that can be dismissed", () => {
    const t = setup(undefined, STREAM);
    t.controller.geminiFailed();
    const notice = t.controller.getState().notice;
    expect(notice).toEqual({ code: "gemini_failed" });
    expect(noticeMessage(notice!)).toMatch(/^Gemini açılamadı/);
    t.controller.dismissNotice();
    expect(t.controller.getState().notice).toBeNull();
  });

  it("does not speak twice: no speak after assistant_done while streaming", () => {
    const t = setup(undefined, STREAM);
    t.controller.sendText("selam");
    t.receive(chunk("t1", 0, "A"));
    t.receive({ type: "assistant_done", id: "t1", text: "Merhaba" });
    t.receive(chunk("t1", 1, undefined, true));
    expect(t.sentTypes()).toEqual(["user_text"]);
  });

  it("a payload-less final ends the speaking phase once the last clip finished", async () => {
    const t = setup(undefined, STREAM);
    t.controller.sendText("selam");
    t.receive(chunk("t1", 0, "A"));
    t.receive(chunk("t1", 1, undefined, true));
    expect(t.phase()).toBe("speaking");
    t.finishPlayback();
    await flush();
    expect(t.controller.getState().playing).toBeNull();
    expect(t.phase()).toBe("thinking"); // the turn itself has not ended yet
    expect(playedData(t)).toEqual(["A"]);
  });

  it("barge-in clears the queue: playback stops, cancel is sent, queued and late chunks are dropped", async () => {
    const t = setup(undefined, STREAM);
    t.controller.sendText("anlat");
    t.receive({ type: "state", state: "thinking" });
    t.receive(chunk("t1", 0, "A"));
    t.receive(chunk("t1", 1, "B"));
    await t.controller.startTalk();
    expect(t.calls).toContain("playback.stop");
    expect(t.sent).toContainEqual({ type: "cancel", id: "t1" });
    expect(t.phase()).toBe("listening");
    t.receive(chunk("t1", 2, "C"));
    await flush();
    expect(playedData(t)).toEqual(["A"]);
  });

  it("what the Core gets after an answer that is still spoken: a cancel for typing and talking, marked for Durdur only (T91.5)", async () => {
    const answered = (heard: boolean) => {
      const t = setup(undefined, STREAM);
      t.controller.sendText("oyun modunu aç");
      t.receive({ type: "state", state: "thinking" });
      if (heard) t.receive(chunk("t1", 0, "A"));
      t.receive({ type: "assistant_done", id: "t1", text: "Oyun modunu açıyorum." });
      t.receive({ type: "state", state: "idle" });
      t.sent.length = 0;
      return t;
    };
    const typed = answered(true);
    typed.controller.sendText("oyun modunu kapat");
    expect(typed.sent).toEqual([{ type: "cancel", id: "t1" }, { type: "user_text", id: "t2", text: "oyun modunu kapat" }]);

    const spoken = answered(true);
    await spoken.controller.startTalk();
    expect(spoken.sent).toEqual([{ type: "cancel", id: "t1" }]); // at the press, long before the audio
    await spoken.controller.stopTalk();
    expect(spoken.sentTypes()).toEqual(["cancel", "audio"]);

    const stopped = answered(true);
    stopped.controller.stop();
    expect(stopped.sent).toEqual([{ type: "cancel", id: "t1", stop: true }]);
    // What the Core says about it is an ordinary, silent message.
    stopped.receive({ type: "assistant_done", id: "tell-1", text: "Oyun modunu açmaktan vazgeçtim; açılmadı." });
    stopped.receive({ type: "speech_chunk", id: "tell-1", seq: 0, final: true });
    expect(stopped.controller.getState().messages.at(-1)).toMatchObject({ role: "assistant", text: "Oyun modunu açmaktan vazgeçtim; açılmadı.", pending: false });
    expect(stopped.sentTypes()).toEqual(["cancel"]);
    expect(derivePhase(stopped.controller.getState())).toBe("idle");

    // The answer ended by itself, or the connection went: no stop.
    const ended = answered(true);
    ended.receive({ type: "speech_chunk", id: "t1", seq: 1, final: true });
    await flush();
    ended.drop();
    expect(ended.sent).toEqual([]);

    // No clip had arrived yet: no cancel at all.
    const early = answered(false);
    await early.controller.startTalk();
    await early.controller.stopTalk();
    expect(early.sentTypes()).toEqual(["audio"]);
  });

  it("talking over the spoken confirm summary: it stops, nothing is cancelled, the answer after the confirm is spoken (docs/14 Decision 11)", async () => {
    const t = setup(undefined, STREAM);
    t.controller.sendText("kapıyı aç");
    t.receive({ type: "state", state: "awaiting_confirm" });
    t.receive({ type: "confirm_request", requestId: "c1", id: "t1", tool: "lock", summary: "Açılsın mı?", expiresAt: 1 });
    t.receive(chunk("t1", 0, "S1"));
    t.receive(chunk("t1", 1, "S2"));
    await t.controller.startTalk(); // the voice answer
    expect(t.calls).toContain("playback.stop");
    expect(t.sent).not.toContainEqual({ type: "cancel", id: "t1" });
    t.receive(chunk("t1", 2, "S3")); // late summary while the confirm still waits: silent
    await flush();
    expect(playedData(t)).toEqual(["S1"]);
    t.receive({ type: "confirm_resolved", requestId: "c1", approved: true, by: "voice" });
    t.receive({ type: "state", state: "thinking" });
    t.receive(chunk("t1", 3, "A", true));
    await flush();
    expect(playedData(t)).toEqual(["S1", "A"]);
  });

  it("stop() and stopSpeaking() clear the queue; later chunks of that turn stay silent", async () => {
    const t = setup(undefined, STREAM);
    t.controller.sendText("anlat");
    t.receive(chunk("t1", 0, "A"));
    t.receive(chunk("t1", 1, "B"));
    t.controller.stopSpeaking();
    expect(t.phase()).not.toBe("speaking");
    t.receive(chunk("t1", 2, "C"));
    await flush();
    expect(playedData(t)).toEqual(["A"]);

    const u = setup(undefined, STREAM);
    u.controller.sendText("anlat");
    u.receive(chunk("t1", 0, "A"));
    u.receive(chunk("t1", 1, "B"));
    u.controller.stop();
    expect(u.sent).toContainEqual({ type: "cancel", id: "t1", stop: true });
    u.receive(chunk("t1", 2, "C", true));
    await flush();
    expect(playedData(u)).toEqual(["A"]);
    expect(u.phase()).toBe("idle");
  });

  it("chunks that arrive after voice replies were switched off are ignored", () => {
    const t = setup(undefined, STREAM);
    t.controller.sendText("anlat");
    t.controller.setVoiceReplies(false);
    t.receive(chunk("t1", 0, "A"));
    expect(playedData(t)).toEqual([]);
    expect(t.sent).toContainEqual({ type: "speech_prefs", enabled: false, mode: "audio" });
  });

  it("Android plays the Core chunks through playback; the fallback stays silent", async () => {
    const f = fallbackTts();
    const t = setup(f.tts, STREAM);
    t.controller.sendText("anlat");
    t.receive(chunk("t1", 0, "A"));
    t.receive(chunk("t1", 1, "B", true));
    t.finishPlayback();
    await flush();
    expect(playedData(t)).toEqual(["A", "B"]);
    expect(f.speak).not.toHaveBeenCalled();
  });

  it("tts_unavailable before any clip and before assistant_done: the whole answer is spoken natively at assistant_done", async () => {
    const f = fallbackTts();
    const t = setup(f.tts, STREAM);
    t.controller.sendText("anlat");
    t.receive({ type: "state", state: "thinking" });
    t.receive({ type: "assistant_delta", id: "t1", text: "Bir." });
    t.receive({ type: "error", id: "t1", code: "tts_unavailable", message: "down" });
    t.receive(chunk("t1", 0, undefined, true)); // the Core's final marker after the failure
    expect(t.controller.getState().notice).toBeNull();
    expect(f.speak).not.toHaveBeenCalled();
    t.receive({ type: "assistant_delta", id: "t1", text: " İki." });
    t.receive({ type: "assistant_done", id: "t1", text: "Bir. İki." });
    t.receive({ type: "state", state: "idle" });
    expect(f.spoken()).toEqual(["Bir. İki."]);
    expect(t.phase()).toBe("speaking");
    expect(t.sentTypes()).toEqual(["user_text"]); // no speak: it is not said twice
    f.pending.shift()!();
    await flush();
    expect(t.phase()).toBe("idle");
    expect(vi.mocked(t.adapter.playback.play)).not.toHaveBeenCalled();
  });

  it("tts_unavailable after assistant_done (before any clip): spoken natively at once", async () => {
    const f = fallbackTts();
    const t = setup(f.tts, STREAM);
    t.controller.sendText("anlat");
    t.receive({ type: "assistant_done", id: "t1", text: "Merhaba" });
    t.receive({ type: "state", state: "idle" });
    t.receive({ type: "error", id: "t1", code: "tts_unavailable", message: "down" });
    expect(f.spoken()).toEqual(["Merhaba"]);
    t.receive(chunk("t1", 0, undefined, true));
    expect(t.phase()).toBe("speaking");
    f.pending.shift()!();
    await flush();
    expect(t.phase()).toBe("idle");
  });

  it("tts_unavailable after a clip: the clips that arrived play, nothing is spoken natively, the notice stays", async () => {
    const f = fallbackTts();
    const t = setup(f.tts, STREAM);
    t.controller.sendText("anlat");
    t.receive(chunk("t1", 0, "A"));
    t.receive({ type: "error", id: "t1", code: "tts_unavailable", message: "down" });
    t.receive(chunk("t1", 1, undefined, true));
    t.receive({ type: "assistant_done", id: "t1", text: "Bir. İki." });
    t.finishPlayback();
    await flush();
    expect(playedData(t)).toEqual(["A"]);
    expect(f.speak).not.toHaveBeenCalled();
    expect(t.controller.getState().notice?.code).toBe("tts_unavailable");
  });

  it("barge-in while the fallback waits for or speaks the answer stops it", async () => {
    const f = fallbackTts();
    const t = setup(f.tts, STREAM);
    t.controller.sendText("anlat");
    t.receive({ type: "state", state: "thinking" });
    t.receive({ type: "error", id: "t1", code: "tts_unavailable", message: "down" });
    await t.controller.startTalk(); // barge-in before assistant_done
    t.receive({ type: "assistant_done", id: "t1", text: "Merhaba" });
    expect(f.speak).not.toHaveBeenCalled();

    const u = setup(fallbackTts().tts, STREAM);
    const g = u.adapter.tts.fallback!;
    u.controller.sendText("anlat");
    u.receive({ type: "assistant_done", id: "t1", text: "Merhaba" });
    u.receive({ type: "state", state: "idle" });
    u.receive({ type: "error", id: "t1", code: "tts_unavailable", message: "down" });
    expect(g.speak).toHaveBeenCalledTimes(1);
    await u.controller.startTalk();
    expect(g.stop).toHaveBeenCalled();
    await flush();
    expect(u.phase()).toBe("listening");
  });

  it("a voices error while the fallback waits for the answer does not disturb it", async () => {
    const f = fallbackTts();
    const t = setup(f.tts, STREAM);
    t.controller.sendText("anlat");
    t.receive({ type: "state", state: "thinking" });
    t.receive({ type: "error", id: "t1", code: "tts_unavailable", message: "down" });
    t.receive(chunk("t1", 0, undefined, true));
    t.controller.requestVoices();
    t.receive({ type: "error", id: "t2", code: "tts_unavailable", message: "down" });
    expect(t.controller.getState().voices.status).toBe("unavailable");
    t.receive({ type: "assistant_done", id: "t1", text: "Merhaba" });
    expect(f.spoken()).toEqual(["Merhaba"]);
  });

  it("a turn error after a fallback was chosen ends the queue silently", async () => {
    const f = fallbackTts();
    const t = setup(f.tts, STREAM);
    t.controller.sendText("anlat");
    t.receive({ type: "state", state: "thinking" });
    t.receive({ type: "error", id: "t1", code: "tts_unavailable", message: "down" });
    t.receive(chunk("t1", 0, undefined, true));
    t.receive({ type: "error", id: "t1", code: "model_error", message: "boom" });
    t.receive({ type: "state", state: "idle" });
    await flush();
    expect(f.speak).not.toHaveBeenCalled();
    expect(t.phase()).toBe("idle");
  });

  it("ignores repeated chunks and chunks without a payload for this client's mode", () => {
    const t = setup(undefined, STREAM);
    t.controller.sendText("anlat");
    t.receive(chunk("t1", 0, "A"));
    t.receive(chunk("t1", 0, "A"));
    t.receive({ type: "speech_chunk", id: "t1", seq: 1, final: false, text: "metin" });
    t.finishPlayback();
    return flush().then(() => expect(playedData(t)).toEqual(["A"]));
  });

  it("a failed clip shows a notice and skips the rest of the answer", async () => {
    const t = setup(undefined, STREAM);
    vi.mocked(t.adapter.playback.play).mockRejectedValueOnce(new PlatformError("playback_failed", "blocked"));
    t.controller.sendText("anlat");
    t.receive(chunk("t1", 0, "A"));
    t.receive(chunk("t1", 1, "B"));
    await flush();
    expect(t.controller.getState().notice?.code).toBe("playback_failed");
    expect(playedData(t)).toEqual(["A"]);
    expect(t.phase()).toBe("thinking"); // the turn itself still runs
  });

  it("tts_unavailable during a streamed turn keeps the turn and its text running", () => {
    const t = setup(undefined, STREAM);
    t.controller.sendText("anlat");
    t.receive({ type: "state", state: "thinking" });
    t.receive({ type: "assistant_delta", id: "t1", text: "Bir" });
    t.receive({ type: "error", id: "t1", code: "tts_unavailable", message: "down" });
    t.receive(chunk("t1", 0, undefined, true));
    expect(t.controller.getState().notice?.code).toBe("tts_unavailable");
    expect(t.controller.getState().activeTurn?.id).toBe("t1");
    t.receive({ type: "assistant_delta", id: "t1", text: " iki" });
    t.receive({ type: "assistant_done", id: "t1", text: "Bir iki" });
    const reply = t.controller.getState().messages.find((m) => m.key === "t1:assistant");
    expect(reply).toMatchObject({ text: "Bir iki", pending: false });
    expect(reply?.failed).toBeUndefined();
    expect(t.sentTypes()).toEqual(["user_text"]);
  });

  it("a chunk of a newer turn replaces what is left of the previous one", async () => {
    const t = setup(undefined, STREAM);
    t.controller.sendText("bir");
    t.receive(chunk("t1", 0, "A"));
    t.receive(chunk("t1", 1, "B"));
    t.receive(chunk("t9", 0, "X"));
    await flush();
    expect(playedData(t)).toEqual(["A", "X"]);
    expect(t.controller.getState().playing).toBe("t9");
  });

  it("a dropped socket plays what arrived and then ends the speaking phase", async () => {
    const t = setup(undefined, STREAM);
    t.controller.sendText("anlat");
    t.receive(chunk("t1", 0, "A"));
    t.receive(chunk("t1", 1, "B"));
    t.drop();
    t.finishPlayback();
    await flush();
    expect(playedData(t)).toEqual(["A", "B"]);
    t.finishPlayback();
    await flush();
    expect(t.phase()).toBe("idle");
  });

  it("disconnect() plays what arrived and then ends the speaking phase", async () => {
    const t = setup(undefined, STREAM);
    t.controller.sendText("anlat");
    t.receive(chunk("t1", 0, "A"));
    t.receive(chunk("t1", 1, "B"));
    t.controller.disconnect();
    t.finishPlayback();
    await flush();
    expect(playedData(t)).toEqual(["A", "B"]);
    t.finishPlayback();
    await flush();
    expect(t.controller.getState().playing).toBeNull();
  });

  it("a turn that ended before its first chunk still speaks when nothing else happened", async () => {
    const t = setup(undefined, STREAM);
    t.controller.sendText("bir");
    t.receive({ type: "state", state: "thinking" });
    t.receive({ type: "assistant_done", id: "t1", text: "A" });
    t.receive({ type: "state", state: "idle" });
    t.receive(chunk("t1", 0, "A", true));
    expect(playedData(t)).toEqual(["A"]);
  });

  it("late chunks of a turn that ended before its first chunk stay silent after a new turn, stop or push-to-talk", async () => {
    const run = async (act: (t: ReturnType<typeof setup>) => Promise<void> | void) => {
      const t = setup(undefined, STREAM);
      t.controller.sendText("bir");
      t.receive({ type: "state", state: "thinking" });
      t.receive({ type: "assistant_done", id: "t1", text: "A" });
      t.receive({ type: "state", state: "idle" });
      await act(t);
      t.receive(chunk("t1", 0, "A"));
      t.receive(chunk("t1", 1, "B", true));
      await flush();
      expect(playedData(t)).toEqual([]);
      expect(t.controller.getState().playing).toBeNull();
      return t;
    };
    const typed = await run((t) => void t.controller.sendText("iki"));
    // The new turn's own speech still plays.
    typed.receive(chunk("t2", 0, "X", true));
    expect(playedData(typed)).toEqual(["X"]);
    await run((t) => t.controller.stop());
    const talk = await run((t) => t.controller.startTalk());
    expect(talk.phase()).toBe("listening");
  });

  it("a new welcome opts in again", () => {
    const t = setup(undefined, STREAM);
    t.drop();
    t.connect(STREAM);
    expect(t.sent).toContainEqual({ type: "speech_prefs", enabled: true, mode: "audio" });
  });

  describe("with fake timers", () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it("after assistant_done a missing final ends the queue after SPEECH_FINAL_TIMEOUT_MS", async () => {
      const t = setup(undefined, STREAM);
      t.controller.sendText("anlat");
      t.receive(chunk("t1", 0, "A"));
      t.receive({ type: "assistant_done", id: "t1", text: "A" });
      t.receive({ type: "state", state: "idle" });
      t.finishPlayback();
      await vi.advanceTimersByTimeAsync(SPEECH_FINAL_TIMEOUT_MS - 1);
      expect(t.phase()).toBe("speaking");
      await vi.advanceTimersByTimeAsync(1);
      expect(t.phase()).toBe("idle");
    });

    it("a turn error without a final chunk also ends the queue after the timeout", async () => {
      const t = setup(undefined, STREAM);
      t.controller.sendText("anlat");
      t.receive(chunk("t1", 0, "A"));
      t.receive({ type: "error", id: "t1", code: "model_error", message: "x" });
      t.finishPlayback();
      await vi.advanceTimersByTimeAsync(SPEECH_FINAL_TIMEOUT_MS);
      expect(t.controller.getState().playing).toBeNull();
      expect(t.phase()).toBe("idle");
    });

    it("no timeout before assistant_done (a confirm may pause the turn for long)", async () => {
      const t = setup(undefined, STREAM);
      t.controller.sendText("anlat");
      t.receive({ type: "state", state: "thinking" });
      t.receive(chunk("t1", 0, "A"));
      t.finishPlayback();
      await vi.advanceTimersByTimeAsync(SPEECH_FINAL_TIMEOUT_MS * 3);
      expect(t.controller.getState().playing).toBe("t1");
      t.receive(chunk("t1", 1, "B", true));
      expect(playedData(t)).toEqual(["A", "B"]);
    });
  });
});

describe("voice picker (T5.3)", () => {
  const VOICES = [
    { id: "tr_TR-dfki-medium", label: "DFKI", quality: "medium" },
    { id: "tr_TR-b", label: "B" },
  ];

  it("requests the voice list and stores the answer", () => {
    const t = setup();
    t.controller.requestVoices();
    expect(t.sent).toEqual([{ type: "voices", id: "t1" }]);
    expect(t.controller.getState().voices.status).toBe("loading");
    t.controller.requestVoices(); // already in flight: no second frame
    expect(t.sent).toHaveLength(1);
    t.receive({ type: "voices", id: "t1", default: "tr_TR-dfki-medium", voices: VOICES });
    expect(t.controller.getState().voices).toEqual({
      status: "ready",
      requestId: "t1",
      defaultVoice: "tr_TR-dfki-medium",
      voices: VOICES,
    });
  });

  it("ignores a voices frame for another request", () => {
    const t = setup();
    t.controller.requestVoices();
    t.receive({ type: "voices", id: "other", default: "x", voices: [] });
    expect(t.controller.getState().voices.status).toBe("loading");
  });

  it("tts_unavailable for the list marks it unavailable without a chat notice", () => {
    const t = setup();
    t.controller.requestVoices();
    t.receive({ type: "error", id: "t1", code: "tts_unavailable", message: "down" });
    expect(t.controller.getState().voices.status).toBe("unavailable");
    expect(t.controller.getState().notice).toBeNull();
    // Asking again (panel reopened / "Yeniden dene") works.
    t.controller.requestVoices();
    expect(t.sent[t.sent.length - 1]).toEqual({ type: "voices", id: "t2" });
  });

  it("asks on a host with a native fallback (Android) too, but not while disconnected", () => {
    const android = setup(fallbackTts().tts);
    android.controller.requestVoices();
    expect(android.sent).toEqual([{ type: "voices", id: "t1" }]);
    const t = setup();
    t.drop();
    t.controller.requestVoices();
    expect(t.sent).toEqual([]);
    expect(t.controller.getState().voices.status).toBe("idle");
  });

  it("a dropped socket or a new welcome resets the list", () => {
    const t = setup();
    t.controller.requestVoices();
    t.drop();
    expect(t.controller.getState().voices.status).toBe("idle");
    t.connect();
    t.controller.requestVoices();
    const id = (t.sent[t.sent.length - 1] as { id: string }).id;
    t.receive({ type: "voices", id, default: "a", voices: [] });
    expect(t.controller.getState().voices.status).toBe("ready");
    t.receive({ type: "welcome", protocol: 1, sessionId: "s2", device: "browser" });
    expect(t.controller.getState().voices.status).toBe("idle");
  });

  describe("with fake timers", () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it("no answer (e.g. an older Core) -> unavailable; a late answer still fills the list", () => {
      const t = setup();
      t.controller.requestVoices();
      vi.advanceTimersByTime(VOICES_TIMEOUT_MS - 1);
      expect(t.controller.getState().voices.status).toBe("loading");
      vi.advanceTimersByTime(1);
      expect(t.controller.getState().voices.status).toBe("unavailable");
      t.receive({ type: "voices", id: "t1", default: "a", voices: VOICES });
      expect(t.controller.getState().voices.status).toBe("ready");
    });

    it("an answer in time cancels the timeout", () => {
      const t = setup();
      t.controller.requestVoices();
      t.receive({ type: "voices", id: "t1", default: "a", voices: VOICES });
      vi.advanceTimersByTime(VOICES_TIMEOUT_MS * 2);
      expect(t.controller.getState().voices.status).toBe("ready");
    });
  });

  it("every speak carries the chosen voice; none -> no voice field", () => {
    const t = setup();
    t.controller.setVoice("tr_TR-b");
    t.controller.sendText("selam");
    t.receive({ type: "assistant_done", id: "t1", text: "Merhaba" });
    expect(t.sent[t.sent.length - 1]).toEqual({ type: "speak", id: "t1", text: "Merhaba", voice: "tr_TR-b" });
    t.receive({ type: "state", state: "idle" });
    t.receive({ type: "speech", id: "t1", mime: "audio/wav", data: "UklGRg==" });
    t.finishPlayback();

    t.controller.setVoice(null);
    t.controller.sendText("tekrar");
    t.receive({ type: "assistant_done", id: "t2", text: "Tamam" });
    expect(t.sent[t.sent.length - 1]).toEqual({ type: "speak", id: "t2", text: "Tamam" });
  });

  it("Dene: speaks the sample with the selected voice and plays it", async () => {
    const t = setup();
    expect(t.controller.previewVoice("tr_TR-b")).toBe(true);
    expect(t.sent).toEqual([{ type: "speak", id: "t1", text: VOICE_SAMPLE_TEXT, voice: "tr_TR-b" }]);
    expect(t.controller.getState().voicePreview).toEqual({ id: "t1", failed: false });
    t.receive({ type: "speech", id: "t1", mime: "audio/wav", data: "UklGRg==" });
    expect(t.calls).toContain("play:audio/wav");
    expect(t.phase()).toBe("speaking");
    t.finishPlayback();
    await flush();
    expect(t.phase()).toBe("idle");
    // Default voice: no voice field.
    t.controller.previewVoice(null);
    expect(t.sent[t.sent.length - 1]).toEqual({ type: "speak", id: "t2", text: VOICE_SAMPLE_TEXT });
  });

  it("Dene is refused while a turn is in flight or a confirm is pending; allowed on Android", () => {
    const t = setup();
    t.controller.sendText("selam");
    expect(t.controller.previewVoice(null)).toBe(false);
    t.receive({ type: "state", state: "thinking" });
    t.receive({ type: "confirm_request", requestId: "c1", id: "t1", tool: "x", summary: "s", expiresAt: Date.now() + 60_000 });
    expect(t.controller.previewVoice(null)).toBe(false);
    expect(t.sentTypes()).toEqual(["user_text"]);

    const android = setup(fallbackTts().tts);
    expect(android.controller.previewVoice(null)).toBe(true);
    expect(android.sentTypes()).toEqual(["speak"]);
  });

  it("Dene stops a reply that is being spoken first", () => {
    const t = setup();
    t.controller.sendText("selam");
    t.receive({ type: "assistant_done", id: "t1", text: "Merhaba" });
    t.receive({ type: "state", state: "idle" });
    t.receive({ type: "speech", id: "t1", mime: "audio/wav", data: "UklGRg==" });
    expect(t.phase()).toBe("speaking");
    expect(t.controller.previewVoice(null)).toBe(true);
    expect(t.calls).toContain("playback.stop");
    expect(t.controller.getState().awaitingSpeech).toBe("t2");
  });

  it("a failed sample is reported in the picker, not as a chat notice", () => {
    const t = setup();
    t.controller.previewVoice("tr_TR-b");
    t.receive({ type: "error", id: "t1", code: "tts_unavailable", message: "down" });
    const s = t.controller.getState();
    expect(s.voicePreview).toEqual({ id: "t1", failed: true });
    expect(s.notice).toBeNull();
    expect(s.awaitingSpeech).toBeNull();
    expect(t.phase()).toBe("idle");
  });
});

describe("memory panel (M8)", () => {
  const frame = (id: string, entries = [{ id: "m-1", text: "Rıdvan" }]): ServerMessage => ({
    type: "memory",
    id,
    brief: { chars: 5, budget: 800, entries },
    topics: [],
    warnings: [],
  });

  it("does nothing without the memory feature (older Core) or while not connected", () => {
    const t = setup(undefined, ["speech_stream"]);
    expect(t.controller.requestMemory()).toBe(false);
    expect(t.controller.deleteMemoryEntry("m-1")).toBe(false);
    expect(t.sent).toEqual([]);
    const d = setup(undefined, ["memory"]);
    d.drop();
    expect(d.controller.requestMemory()).toBe(false);
    expect(d.sent).toEqual([]);
  });

  it("list: sends memory_list and shows the answer", () => {
    const t = setup(undefined, ["memory"]);
    expect(t.controller.requestMemory()).toBe(true);
    expect(t.sent).toEqual([{ type: "memory_list", id: "t1" }]);
    expect(t.controller.requestMemory()).toBe(false); // one request at a time
    t.receive(frame("t1"));
    expect(t.controller.getState().memory.status).toBe("ready");
    expect(t.controller.getState().memory.contents?.brief.entries[0].id).toBe("m-1");
  });

  it("delete: sends memory_delete with the entry id; the fresh list replaces the old one", () => {
    const t = setup(undefined, ["memory"]);
    t.controller.requestMemory();
    t.receive(frame("t1"));
    expect(t.controller.deleteMemoryEntry("m-1")).toBe(true);
    expect(t.sent[1]).toEqual({ type: "memory_delete", id: "t2", entryId: "m-1" });
    expect(t.controller.getState().memory.deleting).toBe("m-1");
    t.receive(frame("t2", []));
    expect(t.controller.getState().memory).toMatchObject({ status: "ready", deleting: null });
    expect(t.controller.getState().memory.contents?.brief.entries).toEqual([]);
  });

  it("an error for a memory request is shown in the panel, not as a chat notice", () => {
    const t = setup(undefined, ["memory"]);
    t.controller.requestMemory();
    t.receive({ type: "error", id: "t1", code: "bad_request", message: "memory is disabled" });
    expect(t.controller.getState().notice).toBeNull();
    expect(t.controller.getState().memory).toMatchObject({ status: "error", errorCode: "bad_request" });
    expect(t.controller.requestMemory()).toBe(true); // can retry
  });

  it("closing the panel abandons the request: its late answer and error change nothing", () => {
    const t = setup(undefined, ["memory"]);
    t.controller.requestMemory();
    t.controller.closeMemory();
    expect(t.controller.getState().memory).toMatchObject({ status: "idle", requestId: null, contents: null });
    t.receive(frame("t1"));
    t.receive({ type: "error", id: "t1", code: "internal", message: "late" });
    expect(t.controller.getState().memory).toMatchObject({ status: "idle", requestId: null, contents: null, errorCode: null });
    expect(t.controller.getState().notice).toBeNull();
    // Opened again: a new request, whose answer counts.
    expect(t.controller.requestMemory()).toBe(true);
    t.receive(frame("t2"));
    expect(t.controller.getState().memory.status).toBe("ready");
  });

  it("closing during a delete keeps the shown contents and drops the delete's answer", () => {
    const t = setup(undefined, ["memory"]);
    t.controller.requestMemory();
    t.receive(frame("t1"));
    t.controller.deleteMemoryEntry("m-1");
    t.controller.closeMemory();
    expect(t.controller.getState().memory).toMatchObject({ status: "ready", deleting: null, requestId: null });
    t.receive(frame("t2", []));
    expect(t.controller.getState().memory.contents?.brief.entries.map((e) => e.id)).toEqual(["m-1"]);
    // Nothing in flight: closing again is a no-op.
    const before = t.controller.getState();
    t.controller.closeMemory();
    expect(t.controller.getState()).toBe(before);
  });

  describe("with fake timers", () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it("no answer -> timeout error; a late answer still fills the panel", () => {
      const t = setup(undefined, ["memory"]);
      t.controller.requestMemory();
      vi.advanceTimersByTime(MEMORY_TIMEOUT_MS - 1);
      expect(t.controller.getState().memory.status).toBe("loading");
      vi.advanceTimersByTime(1);
      expect(t.controller.getState().memory).toMatchObject({ status: "error", errorCode: "timeout" });
      t.receive(frame("t1"));
      expect(t.controller.getState().memory.status).toBe("ready");
    });

    it("a newer request after a timeout: the old request's late answer and error are ignored", () => {
      const t = setup(undefined, ["memory"]);
      t.controller.requestMemory();
      vi.advanceTimersByTime(MEMORY_TIMEOUT_MS);
      expect(t.controller.requestMemory()).toBe(true); // "Yenile"
      t.receive({ type: "error", id: "t1", code: "internal", message: "late" });
      t.receive(frame("t1"));
      expect(t.controller.getState().notice).toBeNull();
      expect(t.controller.getState().memory).toMatchObject({ status: "loading", requestId: "t2" });
      t.receive(frame("t2", []));
      expect(t.controller.getState().memory).toMatchObject({ status: "ready", requestId: "t2" });
    });

    it("closing the panel stops the timeout of the abandoned request", () => {
      const t = setup(undefined, ["memory"]);
      t.controller.requestMemory();
      t.controller.closeMemory();
      vi.advanceTimersByTime(MEMORY_TIMEOUT_MS * 2);
      expect(t.controller.getState().memory).toMatchObject({ status: "idle", errorCode: null });
    });

    it("an answer in time cancels the timeout", () => {
      const t = setup(undefined, ["memory"]);
      t.controller.requestMemory();
      t.receive(frame("t1"));
      vi.advanceTimersByTime(MEMORY_TIMEOUT_MS * 2);
      expect(t.controller.getState().memory.status).toBe("ready");
    });

    it("a late error of a closed panel's request does not touch the streamed speech of the last turn", async () => {
      const t = setup(undefined, ["speech_stream", "memory"]);
      t.controller.sendText("anlat"); // t1
      t.receive({ type: "assistant_done", id: "t1", text: "A" }); // no chunk yet: t1 pending
      t.receive({ type: "state", state: "idle" });
      t.controller.requestMemory(); // t2
      t.controller.closeMemory();
      t.receive({ type: "error", id: "t2", code: "internal", message: "late" });
      expect(t.controller.getState().notice).toBeNull();
      // t1's first chunk (no final) still belongs to the finished turn: the queue ends by timeout.
      t.receive({ type: "speech_chunk", id: "t1", seq: 0, final: false, mime: "audio/wav", data: "A" });
      t.finishPlayback();
      await vi.advanceTimersByTimeAsync(SPEECH_FINAL_TIMEOUT_MS);
      expect(t.controller.getState().playing).toBeNull();
      expect(t.phase()).toBe("idle");
    });
  });
});

describe("development panel (T7.w.4c)", () => {
  const rule = (status = "candidate"): DevItem => ({
    itemId: "r-1",
    type: "rule",
    kind: "learned_rule",
    status,
    message: "Kural önerisi",
    count: 3,
    firstSeen: "2026-11-07T18:00:00.000Z",
    lastSeen: "2026-11-08T07:30:00.000Z",
    rule: { tokens: ["<ad>", "yüzde", "<sayi>", "yap"], tool: "light__HassLightSet", domains: ["light"], observations: 3 },
  });
  const note = (status = "open"): DevItem => ({
    itemId: "n-1",
    type: "note",
    kind: "wandering",
    status,
    message: "Uzun tur",
    count: 2,
    firstSeen: "2026-11-07T18:00:00.000Z",
    lastSeen: "2026-11-08T07:30:00.000Z",
  });
  const frame = (id: string, canManage = false, items: DevItem[] = [rule(), note()], open = items.length): ServerMessage => ({
    type: "dev",
    id,
    items,
    open,
    canManage,
  });
  /** Connected to a Core with `dev`; the dev_list sent on welcome ("t1") answered with `answer`. */
  const ready = (answer = frame("t1")) => {
    const t = setup(undefined, ["dev"]);
    t.receive(answer);
    return t;
  };

  it("T28.3: cause actions only on a voice misunderstood note and only with dev_misunderstood", () => {
    const mis = (itemId: string, input: "voice" | "text"): DevItem => ({ ...note(), itemId, kind: "misunderstood", input });
    const items = [mis("v-1", "voice"), mis("x-1", "text")];
    const old = ready(frame("t1", false, items));
    expect(old.controller.devAction("v-1", "cause_stt")).toBe(false);
    const t = setup(undefined, ["dev", "dev_misunderstood"]);
    t.receive(frame("t1", false, items));
    expect(devMisunderstoodAvailable(t.controller.getState())).toBe(true);
    expect(t.controller.devAction("x-1", "cause_stt")).toBe(false);
    expect(t.controller.devAction("v-1", "cause_understanding")).toBe(true);
    expect(t.sent).toEqual([{ type: "dev_action", id: "t2", itemId: "v-1", action: "cause_understanding" }]);
  });

  it("without the dev feature: no dev_list on welcome, no requests, no badge", () => {
    const t = setup(undefined, ["memory"]);
    expect(t.controller.getState().dev.status).toBe("idle");
    expect(t.controller.requestDev()).toBe(false);
    expect(t.controller.devAction("r-1", "ignore")).toBe(false);
    expect(t.sent).toEqual([]);
    t.receive({ type: "dev_count", open: 4 }); // an odd Core: still no badge
    expect(devBadgeCount(t.controller.getState())).toBe(0);
  });

  it("list: dev_list right after welcome (for the badge); the answer fills the panel", () => {
    const a = fakeAdapter();
    const c = fakeClient();
    const controller = new AssistantController({ adapter: a.adapter, clientVersion: "x", createClient: c.create, newId: () => "d1" });
    controller.connect("ws://localhost:8700/ws", "tok");
    c.connect(["dev"]);
    expect(c.sent).toContainEqual({ type: "dev_list", id: "d1" });
    expect(controller.requestDev()).toBe(false); // one request at a time
    c.receive(frame("d1", true));
    const dev = controller.getState().dev;
    expect(dev).toMatchObject({ status: "ready", open: 2, canManage: true });
    expect(dev.items?.map((i) => i.itemId)).toEqual(["r-1", "n-1"]);
    expect(devBadgeCount(controller.getState())).toBe(2);
    expect(controller.requestDev()).toBe(true); // "Yenile"
  });

  it("badge: dev_count changes it; it is gone while disconnected", () => {
    const t = ready();
    t.receive({ type: "dev_count", open: 5 });
    expect(devBadgeCount(t.controller.getState())).toBe(5);
    t.receive({ type: "dev_count", open: 0 });
    expect(devBadgeCount(t.controller.getState())).toBe(0);
    t.receive({ type: "dev_count", open: 1 });
    t.drop();
    expect(devBadgeCount(t.controller.getState())).toBe(0);
  });

  it("development frames never notify, vibrate or play a sound (also in the background)", () => {
    const t = setup(undefined, ["dev"]);
    t.adapter.isVisible = () => false;
    t.receive(frame("t1", true));
    t.receive({ type: "dev_count", open: 7 });
    t.controller.devAction("n-1", "fixed");
    t.receive(frame("t2", true, [rule()], 1));
    expect(t.adapter.notify).not.toHaveBeenCalled();
    expect(t.adapter.vibrate).not.toHaveBeenCalled();
    expect(t.adapter.playback.play).not.toHaveBeenCalled();
    expect(t.calls).toEqual([]);
    expect(t.controller.getState().notice).toBeNull();
  });

  it("ignore / fixed: dev_action with the item id; the fresh list replaces the old one", () => {
    const t = ready();
    expect(t.controller.devAction("n-1", "fixed")).toBe(true);
    expect(t.sent).toEqual([{ type: "dev_action", id: "t2", itemId: "n-1", action: "fixed" }]);
    expect(t.controller.getState().dev).toMatchObject({ status: "loading", acting: { itemId: "n-1", action: "fixed" } });
    expect(t.controller.devAction("r-1", "ignore")).toBe(false); // one request at a time
    t.receive(frame("t2", false, [rule()], 1));
    expect(t.controller.getState().dev).toMatchObject({ status: "ready", acting: null, open: 1 });
    expect(t.controller.devAction("r-1", "ignore")).toBe(true);
    expect(t.sent[1]).toEqual({ type: "dev_action", id: "t3", itemId: "r-1", action: "ignore" });
  });

  it("canManage: add_rule is only sent when the Core says this device may", () => {
    const t = ready(frame("t1", false));
    expect(t.controller.devAction("r-1", "add_rule")).toBe(false);
    expect(t.sent).toEqual([]);
    const m = ready(frame("t1", true));
    expect(m.controller.devAction("r-1", "add_rule")).toBe(true);
    expect(m.sent).toEqual([{ type: "dev_action", id: "t2", itemId: "r-1", action: "add_rule" }]);
  });

  it("T7.w.11.10: an HA urgency suggestion offers Kabul (accept) and Yok say (ignore) on any device", () => {
    const sug: DevItem = { ...note(), itemId: "h-1", kind: "ha_urgency", message: "HA uyarı türü “pn:x” acil sayılsın mı?" };
    const t = ready(frame("t1", false, [sug]));
    expect(devItemActions(sug, false)).toEqual(["accept", "ignore"]);
    expect(devItemActions({ ...sug, status: "ignored" }, true)).toEqual([]);
    expect(t.controller.devAction("h-1", "fixed")).toBe(false);
    expect(t.controller.devAction("h-1", "add_rule")).toBe(false);
    expect(t.controller.devAction("n-1", "accept")).toBe(false); // accept is only for suggestions
    expect(t.sent).toEqual([]);
    expect(t.controller.devAction("h-1", "accept")).toBe(true);
    expect(t.sent).toEqual([{ type: "dev_action", id: "t2", itemId: "h-1", action: "accept" }]);
    t.receive(frame("t2", false, [], 0));
    expect(t.controller.getState().dev).toMatchObject({ status: "ready", open: 0 });
    const u = ready(frame("t1", false, [sug]));
    expect(u.controller.devAction("h-1", "ignore")).toBe(true);
    expect(u.sent).toEqual([{ type: "dev_action", id: "t2", itemId: "h-1", action: "ignore" }]);
  });

  it("only actions valid for the listed item are sent", () => {
    const t = ready(frame("t1", true, [rule("active"), note("fixed"), { ...rule("suspended"), itemId: "r-2" }]));
    expect(t.controller.devAction("r-1", "add_rule")).toBe(false); // already active
    expect(t.controller.devAction("r-1", "ignore")).toBe(false);
    expect(t.controller.devAction("n-1", "ignore")).toBe(false); // already fixed
    expect(t.controller.devAction("n-1", "remove_rule")).toBe(false); // rules only
    expect(t.controller.devAction("r-2", "fixed")).toBe(false); // fixed is for notes
    expect(t.controller.devAction("r-2", "remove_rule")).toBe(false); // suspended: "Yok say", not "Kaldır"
    expect(t.controller.devAction("nope", "ignore")).toBe(false);
    expect(t.controller.devAction("", "ignore")).toBe(false);
    expect(t.sent).toEqual([]);
    expect(t.controller.devAction("r-2", "ignore")).toBe(true);
  });

  it("T7.w.8: remove_rule on an active rule and add_rule on a suspended one are sent only with canManage", () => {
    const items = [rule("active"), { ...rule("suspended"), itemId: "r-2" }];
    const t = ready(frame("t1", false, items));
    expect(t.controller.devAction("r-1", "remove_rule")).toBe(false);
    expect(t.controller.devAction("r-2", "add_rule")).toBe(false);
    expect(t.sent).toEqual([]);
    const m = ready(frame("t1", true, items));
    expect(m.controller.devAction("r-1", "remove_rule")).toBe(true);
    expect(m.sent).toEqual([{ type: "dev_action", id: "t2", itemId: "r-1", action: "remove_rule" }]);
    expect(m.controller.getState().dev).toMatchObject({ status: "loading", acting: { itemId: "r-1", action: "remove_rule" } });
    m.receive(frame("t2", true, [{ ...rule("suspended"), itemId: "r-2" }], 1));
    expect(m.controller.getState().dev).toMatchObject({ status: "ready", acting: null });
    expect(m.controller.devAction("r-2", "add_rule")).toBe(true);
    expect(m.sent[1]).toEqual({ type: "dev_action", id: "t3", itemId: "r-2", action: "add_rule" });
  });

  it("not_allowed / unknown_item stay in the panel (no chat notice) and keep the list", () => {
    const t = ready(frame("t1", true));
    t.controller.sendText("ışığı aç"); // a turn running meanwhile is not touched
    t.controller.devAction("r-1", "add_rule");
    t.receive({ type: "error", id: "t3", code: "not_allowed", message: "device may not add rules" });
    const s = t.controller.getState();
    expect(s.notice).toBeNull();
    expect(s.dev).toMatchObject({ status: "error", acting: null, errorCode: "not_allowed" });
    expect(s.dev.items).toHaveLength(2);
    expect(s.activeTurn?.id).toBe("t2");
    expect(t.controller.devAction("n-1", "ignore")).toBe(true); // can go on
    t.receive({ type: "error", id: "t4", code: "unknown_item", message: "gone" });
    expect(t.controller.getState().dev).toMatchObject({ status: "error", errorCode: "unknown_item" });
    expect(t.controller.getState().notice).toBeNull();
  });

  describe("with fake timers", () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it("no answer -> timeout error; a late answer still fills the panel", () => {
      const t = setup(undefined, ["dev"]);
      vi.advanceTimersByTime(DEV_TIMEOUT_MS - 1);
      expect(t.controller.getState().dev.status).toBe("loading");
      vi.advanceTimersByTime(1);
      expect(t.controller.getState().dev).toMatchObject({ status: "error", errorCode: "timeout" });
      t.receive(frame("t1"));
      expect(t.controller.getState().dev.status).toBe("ready");
    });

    it("a late error for a replaced request is dropped (no chat notice, panel unchanged)", () => {
      const t = setup(undefined, ["dev"]);
      vi.advanceTimersByTime(DEV_TIMEOUT_MS);
      expect(t.controller.requestDev()).toBe(true); // "Yenile" after the timeout: t2
      t.receive({ type: "error", id: "t1", code: "not_allowed", message: "late" });
      expect(t.controller.getState().notice).toBeNull();
      expect(t.controller.getState().dev).toMatchObject({ status: "loading", requestId: "t2" });
      t.receive(frame("t2"));
      t.receive({ type: "error", id: "t1", code: "unknown_item", message: "later" });
      expect(t.controller.getState().notice).toBeNull();
      expect(t.controller.getState().dev.status).toBe("ready");
    });

    it("an answer in time cancels the timeout; a dropped connection fails the request", () => {
      const t = ready();
      vi.advanceTimersByTime(DEV_TIMEOUT_MS * 2);
      expect(t.controller.getState().dev.status).toBe("ready");
      t.controller.requestDev();
      t.drop();
      expect(t.controller.getState().dev).toMatchObject({ status: "error", errorCode: "connection" });
    });
  });
});

describe("notification inbox (T7.w.5c)", () => {
  const item = (id: string, over: Partial<NotificationInfo> = {}): NotificationInfo => ({
    id,
    source: "test",
    urgency: "normal",
    title: `Başlık ${id}`,
    body: `Metin ${id}`,
    createdAt: "2026-11-07T18:00:00.000Z",
    updatedAt: "2026-11-07T18:00:00.000Z",
    readAt: null,
    raised: 1,
    ...over,
  });
  const list = (id: string, items: NotificationInfo[]): ServerMessage => ({
    type: "notifications",
    id,
    items,
    unread: items.filter((i) => i.readAt === null).length,
  });
  const READ = "2026-11-07T19:00:00.000Z";

  /**
   * Connected to a Core with `notifications` (+ `extra`), an in-memory storage
   * shared by every connection of this controller; the notifications_list sent
   * on welcome ("t1") is answered with `answer` (unless null).
   */
  function inbox(answer: NotificationInfo[] | null = [], extra: string[] = [], store = new Map<string, string>()) {
    const t = setup(undefined, undefined);
    t.adapter.storage.get = (k) => store.get(k) ?? null;
    t.adapter.storage.set = (k, v) => void store.set(k, v);
    t.adapter.storage.remove = (k) => void store.delete(k);
    let visible = true;
    t.adapter.isVisible = () => visible;
    // Reconnect with the feature now that the storage is in place.
    t.drop();
    t.connect(["notifications", ...extra]);
    const listId = () => {
      const last = [...t.sent].reverse().find((m) => m.type === "notifications_list");
      return last && "id" in last ? (last.id as string) : "";
    };
    if (answer) t.receive(list(listId(), answer));
    return {
      ...t,
      store,
      listId,
      setVisible: (v: boolean) => (visible = v),
      notified: () => (t.adapter.notify as ReturnType<typeof vi.fn>).mock.calls,
      badge: () => notificationsBadgeCount(t.controller.getState()),
      /** Drops and reconnects; answers the new list with `items`. */
      reconnect(items: NotificationInfo[]) {
        t.drop();
        t.sent.length = 0;
        t.connect(["notifications", ...extra]);
        t.receive(list(listId(), items));
      },
    };
  }

  it("without the feature: no notifications_list on welcome, no requests, no badge", () => {
    const t = setup(undefined, ["dev"]);
    expect(t.sentTypes()).not.toContain("notifications_list");
    expect(t.controller.requestNotifications()).toBe(false);
    t.receive({ type: "notification", item: item("n-1") });
    expect(notificationsBadgeCount(t.controller.getState())).toBe(0);
    expect(t.adapter.notify).not.toHaveBeenCalled();
  });

  it("list after welcome fills the inbox and the badge; broadcasts keep both current", () => {
    const t = inbox([item("n-1"), item("n-2", { readAt: READ })]);
    expect(t.controller.getState().notifications).toMatchObject({ status: "ready", unread: 1 });
    expect(t.badge()).toBe(1);
    t.receive({ type: "notification", item: item("n-3", { updatedAt: "2026-11-08T08:00:00.000Z" }) });
    expect(t.badge()).toBe(2);
    expect(t.controller.getState().notifications.items?.map((i) => i.id)).toEqual(["n-3", "n-1", "n-2"]);
    t.receive({ type: "notification", item: item("n-1", { readAt: READ }) }); // read on another device
    expect(t.badge()).toBe(1);
    t.receive({ type: "notification", item: item("n-1", { readAt: READ }) }); // repeated: no change
    expect(t.badge()).toBe(1);
    t.receive({ type: "notification_removed", notificationId: "n-3" });
    expect(t.badge()).toBe(0);
    t.receive({ type: "notification_removed", notificationId: "n-2" }); // a read one
    expect(t.badge()).toBe(0);
    expect(t.controller.getState().notifications.items?.map((i) => i.id)).toEqual(["n-1"]);
    t.receive({ type: "notification", item: item("n-4") });
    t.drop();
    expect(t.badge()).toBe(0); // gone while disconnected
  });

  it("read / unread / delete: one frame per user action, only when valid for the listed item", () => {
    const t = inbox([item("n-1"), item("n-2", { readAt: READ })]);
    t.sent.length = 0;
    expect(t.controller.notificationAction("n-1", "unread")).toBe(false); // already unread
    expect(t.controller.notificationAction("n-2", "read")).toBe(false); // already read
    expect(t.controller.notificationAction("nope", "delete")).toBe(false);
    expect(t.sent).toEqual([]);
    expect(t.controller.notificationAction("n-1", "read")).toBe(true);
    const id = "t2";
    expect(t.sent).toEqual([{ type: "notification_action", id, notificationId: "n-1", action: "read" }]);
    expect(t.controller.getState().notifications).toMatchObject({ status: "loading", acting: { notificationId: "n-1", action: "read" } });
    expect(t.controller.notificationAction("n-2", "delete")).toBe(false); // one request at a time
    t.receive({ type: "notification", item: item("n-1", { readAt: READ }) });
    t.receive(list(id, [item("n-1", { readAt: READ }), item("n-2", { readAt: READ })]));
    expect(t.controller.getState().notifications).toMatchObject({ status: "ready", acting: null, unread: 0 });
    expect(t.controller.notificationAction("n-2", "unread")).toBe(true);
    expect(t.sent[1]).toMatchObject({ type: "notification_action", notificationId: "n-2", action: "unread" });
    t.receive(list("t3", [item("n-1", { readAt: READ }), item("n-2")]));
    expect(t.controller.notificationAction("n-2", "delete")).toBe(true);
    expect(t.sent[2]).toMatchObject({ type: "notification_action", notificationId: "n-2", action: "delete" });
  });

  it("delete raced by another device: unknown_item after notification_removed is swallowed", () => {
    const t = inbox([item("n-1"), item("n-2")]);
    t.controller.notificationAction("n-1", "delete");
    t.receive({ type: "notification_removed", notificationId: "n-1" }); // the other device was first
    t.receive({ type: "error", id: "t2", code: "unknown_item", message: "gone" });
    const s = t.controller.getState();
    expect(s.notice).toBeNull();
    expect(s.notifications).toMatchObject({ status: "ready", acting: null, errorCode: null });
    expect(s.notifications.items?.map((i) => i.id)).toEqual(["n-2"]);
  });

  it("suppress (T7.w.11.8): not sent and not offered without notifications_suppress", () => {
    const t = inbox([item("n-1")]);
    expect(notificationsSuppressAvailable(t.controller.getState())).toBe(false);
    t.sent.length = 0;
    expect(t.controller.notificationAction("n-1", "suppress")).toBe(false);
    expect(t.sent).toEqual([]);
    // "Gördüm" (delete) stays available on an older Core.
    expect(t.controller.notificationAction("n-1", "delete")).toBe(true);
    expect(t.sent).toEqual([{ type: "notification_action", id: "t2", notificationId: "n-1", action: "delete" }]);
  });

  it("suppress with notifications_suppress: one frame; the item goes on notification_removed", () => {
    const t = inbox([item("n-1"), item("n-2", { readAt: READ })], ["notifications_suppress"]);
    expect(notificationsSuppressAvailable(t.controller.getState())).toBe(true);
    t.sent.length = 0;
    expect(t.controller.notificationAction("nope", "suppress")).toBe(false);
    expect(t.controller.notificationAction("n-2", "suppress")).toBe(true); // read or unread alike
    expect(t.sent).toEqual([{ type: "notification_action", id: "t2", notificationId: "n-2", action: "suppress" }]);
    expect(t.controller.getState().notifications).toMatchObject({ status: "loading", acting: { notificationId: "n-2", action: "suppress" } });
    t.receive({ type: "notification_removed", notificationId: "n-2" });
    t.receive(list("t2", [item("n-1")]));
    expect(t.controller.getState().notifications).toMatchObject({ status: "ready", acting: null, unread: 1 });
    expect(t.controller.getState().notifications.items?.map((i) => i.id)).toEqual(["n-1"]);
    // "Gördüm" next to it removes the same way.
    expect(t.controller.notificationAction("n-1", "delete")).toBe(true);
    expect(t.sent[1]).toMatchObject({ type: "notification_action", notificationId: "n-1", action: "delete" });
    t.receive({ type: "notification_removed", notificationId: "n-1" });
    expect(t.controller.getState().notifications.items).toEqual([]);
    expect(t.badge()).toBe(0);
  });

  it("suppress raced by another device: unknown_item after notification_removed is swallowed", () => {
    const t = inbox([item("n-1"), item("n-2")], ["notifications_suppress"]);
    t.controller.notificationAction("n-1", "suppress");
    t.receive({ type: "notification_removed", notificationId: "n-1" });
    t.receive({ type: "error", id: "t2", code: "unknown_item", message: "gone" });
    expect(t.controller.getState().notifications).toMatchObject({ status: "ready", acting: null, errorCode: null });
    expect(t.controller.getState().notifications.items?.map((i) => i.id)).toEqual(["n-2"]);
  });

  it("T7.w.11.10: urgent_yes / urgent_no only on ha items and only with ha_urgency_feedback", () => {
    const old = inbox([item("n-1", { source: "ha" })]);
    expect(notificationsUrgencyFeedbackAvailable(old.controller.getState())).toBe(false);
    old.sent.length = 0;
    expect(old.controller.notificationAction("n-1", "urgent_yes")).toBe(false);
    expect(old.controller.notificationAction("n-1", "urgent_no")).toBe(false);
    expect(old.sent).toEqual([]);

    const t = inbox([item("n-1", { source: "ha" }), item("n-2", { source: "service" })], ["ha_urgency_feedback"]);
    expect(notificationsUrgencyFeedbackAvailable(t.controller.getState())).toBe(true);
    t.sent.length = 0;
    expect(t.controller.notificationAction("n-2", "urgent_yes")).toBe(false); // not a Home Assistant item
    expect(t.controller.notificationAction("nope", "urgent_yes")).toBe(false);
    expect(t.sent).toEqual([]);
    expect(t.controller.notificationAction("n-1", "urgent_yes")).toBe(true);
    expect(t.sent).toEqual([{ type: "notification_action", id: "t2", notificationId: "n-1", action: "urgent_yes" }]);
    expect(t.controller.getState().notifications).toMatchObject({ status: "loading", acting: { notificationId: "n-1", action: "urgent_yes" } });
    expect(t.controller.getState().notifications.feedback ?? null).toBeNull(); // not before the Core's reply
    t.receive(list("t2", [item("n-1", { source: "ha" }), item("n-2", { source: "service" })]));
    expect(t.controller.getState().notifications).toMatchObject({
      status: "ready",
      acting: null,
      feedback: { notificationId: "n-1", action: "urgent_yes" },
    });
    expect(t.controller.getState().notifications.items).toHaveLength(2); // nothing removed
    expect(t.controller.notificationAction("n-1", "urgent_no")).toBe(true);
    expect(t.sent[1]).toEqual({ type: "notification_action", id: "t3", notificationId: "n-1", action: "urgent_no" });
    // A refusal (e.g. type not known yet) stays in the panel.
    t.receive({ type: "error", id: "t3", code: "not_allowed", message: "not yet" });
    expect(t.controller.getState().notifications).toMatchObject({
      status: "error",
      errorCode: "not_allowed",
      feedback: { notificationId: "n-1", action: "urgent_yes" }, // the refused urgent_no is never shown as saved
    });
    expect(t.controller.getState().notice).toBeNull();
  });

  it("other inbox errors stay in the panel (no chat notice) and keep the list", () => {
    const t = inbox([item("n-1")]);
    t.controller.notificationAction("n-1", "delete");
    t.receive({ type: "error", id: "t2", code: "unknown_item", message: "gone" }); // still listed: a real error
    expect(t.controller.getState().notice).toBeNull();
    expect(t.controller.getState().notifications).toMatchObject({ status: "error", errorCode: "unknown_item" });
    expect(t.controller.getState().notifications.items).toHaveLength(1);
    expect(t.controller.requestNotifications()).toBe(true);
    t.receive({ type: "error", id: "t3", code: "internal", message: "boom" });
    expect(t.controller.getState().notifications).toMatchObject({ status: "error", errorCode: "internal" });
    expect(t.controller.getState().notice).toBeNull();
  });

  it("urgent with speak: title + body spoken once through `speak`; never read, never again", async () => {
    const t = inbox([]);
    t.sent.length = 0;
    const urgent = item("n-9", { urgency: "urgent", title: "Kapı açık", body: "Bahçe kapısı açık kaldı" });
    t.receive({ type: "notification", item: urgent, speak: true });
    await flush();
    expect(t.sent).toEqual([{ type: "speak", id: "t2", text: "Kapı açık. Bahçe kapısı açık kaldı" }]);
    expect(t.controller.getState().announcement).toEqual({ id: "t2", text: "Kapı açık. Bahçe kapısı açık kaldı" }); // shown by the mini window
    t.receive({ type: "speech", id: "t2", mime: "audio/wav", data: "AAAA" });
    expect(t.adapter.playback.play).toHaveBeenCalledTimes(1);
    expect(t.phase()).toBe("speaking");
    // Changed later without `speak` (e.g. read elsewhere), and after a reconnect: silent.
    t.receive({ type: "notification", item: { ...urgent, readAt: READ } });
    t.reconnect([urgent]);
    await flush();
    expect(t.sentTypes().filter((x) => x === "speak")).toEqual([]);
    expect(t.sentTypes()).not.toContain("notification_action");
    expect(t.controller.getState().notifications.items?.[0].readAt).toBeNull();
  });

  it("an urgent item with `spoken` is said with that sentence; the phone notification keeps the text", async () => {
    const t = inbox([]);
    t.sent.length = 0;
    t.setVisible(false);
    const urgent = (id: string, spoken: string) => item(id, { urgency: "urgent", title: "Yedek alınmadı", body: "Uzun açıklama", spoken });
    t.receive({ type: "notification", item: urgent("n-8", "3 gündür yedek yok."), speak: true });
    await flush();
    expect(t.sent).toEqual([{ type: "speak", id: "t2", text: "3 gündür yedek yok." }]);
    expect(t.adapter.notify).toHaveBeenCalledWith("Yedek alınmadı", "Uzun açıklama", { id: "n-8", urgent: true });
    t.receive({ type: "notification", item: urgent("n-7", "Söylenmez.") }); // no `speak`: the field alone says nothing
    t.receive({ type: "speech", id: "t2", mime: "audio/wav", data: "AAAA" });
    await flush();
    expect(t.sentTypes()).toEqual(["speak"]);
  });

  it("a blank `spoken` reads title + body", async () => {
    const t = inbox([]);
    t.sent.length = 0;
    t.receive({ type: "notification", item: item("n-9", { urgency: "urgent", title: "Başlık", body: "Metin", spoken: "  " }), speak: true });
    await flush();
    expect(t.sent).toEqual([{ type: "speak", id: "t2", text: "Başlık. Metin" }]);
  });

  it("urgent items are spoken in a call too, after an answer that is not (T105)", async () => {
    const t = inbox([], ["speech_stream"]);
    t.controller.setQuiet(true);
    t.controller.sendText("merhaba");
    t.receive({ type: "notification", item: item("n-9", { urgency: "urgent", body: "" }), speak: true });
    t.receive({ type: "state", state: "thinking" });
    const turn = t.controller.getState().activeTurn?.id ?? "";
    t.receive({ type: "assistant_done", id: turn, text: "Merhaba" });
    t.receive({ type: "state", state: "idle" });
    await flush();
    expect(t.sentTypes()).not.toContain("speak"); // the answer's end is still to come
    t.receive({ type: "speech_chunk", id: turn, seq: 0, final: true, text: "Merhaba" });
    await flush();
    const speak = t.sent[t.sent.length - 1];
    expect(speak).toMatchObject({ type: "speak", text: "Başlık n-9" });
    t.receive({ type: "speech", id: (speak as { id: string }).id, mime: "audio/wav", data: "AAAA" });
    expect(t.adapter.playback.play).toHaveBeenCalledTimes(1);
  });

  it("urgent speech waits for a running turn and follows once it is idle", async () => {
    const t = inbox([]);
    t.controller.sendText("merhaba");
    t.sent.length = 0;
    t.receive({ type: "notification", item: item("n-9", { urgency: "urgent", body: "" }), speak: true });
    await flush();
    expect(t.sentTypes()).toEqual([]);
    t.receive({ type: "state", state: "thinking" });
    t.receive({ type: "state", state: "idle" });
    await flush();
    expect(t.sent).toEqual([{ type: "speak", id: "t3", text: "Başlık n-9" }]);
  });

  it("urgent speech is skipped with voice replies off; a normal item is never spoken", async () => {
    const t = inbox([]);
    t.sent.length = 0;
    t.receive({ type: "notification", item: item("n-1") });
    t.controller.setVoiceReplies(false);
    t.receive({ type: "notification", item: item("n-2", { urgency: "urgent" }), speak: true });
    await flush();
    expect(t.sentTypes()).not.toContain("speak");
  });

  it("queued urgent items: voice replies off or Durdur drops them; push-to-talk keeps the mic clear", async () => {
    const urgent = (id: string): ServerMessage => ({ type: "notification", item: item(id, { urgency: "urgent" }), speak: true });
    const t = inbox([]);
    t.controller.sendText("merhaba"); // t2: the queue waits behind it
    t.receive(urgent("n-1"));
    t.controller.setVoiceReplies(false);
    t.controller.setVoiceReplies(true);
    t.receive({ type: "state", state: "thinking" });
    t.receive({ type: "state", state: "idle" });
    await flush();
    expect(t.sentTypes()).not.toContain("speak");

    // Two queued while one plays: Durdur stops it and drops the rest.
    t.sent.length = 0;
    t.receive(urgent("n-2"));
    t.receive(urgent("n-3"));
    await flush();
    expect(t.sentTypes()).toEqual(["speak"]);
    t.receive({ type: "speech", id: t.sent[0] && "id" in t.sent[0] ? (t.sent[0].id as string) : "", mime: "audio/wav", data: "AAAA" });
    t.controller.stop();
    await flush();
    expect(t.sentTypes().filter((x) => x === "speak")).toHaveLength(1);

    // Push-to-talk while one plays: the next one does not start under the open mic.
    t.sent.length = 0;
    t.receive(urgent("n-4"));
    t.receive(urgent("n-5"));
    await flush();
    const first = t.sent.find((m) => m.type === "speak");
    t.receive({ type: "speech", id: first && "id" in first ? (first.id as string) : "", mime: "audio/wav", data: "AAAA" });
    const talk = t.controller.startTalk();
    await flush();
    expect(t.sentTypes().filter((x) => x === "speak")).toHaveLength(1);
    await talk;
    expect(t.controller.getState().capture).toBe("recording");
  });

  it("more than 5 queued urgent items: the rest are not spoken and the chat says so (T48)", async () => {
    const urgent = (id: string): ServerMessage => ({ type: "notification", item: item(id, { urgency: "urgent" }), speak: true });
    const t = inbox([]);
    t.controller.sendText("merhaba"); // the queue waits behind this turn
    t.sent.length = 0;
    for (let i = 1; i <= 5; i++) t.receive(urgent(`n-${i}`));
    await flush();
    expect(t.controller.getState().notice).toBeNull();
    t.receive(urgent("n-6"));
    t.receive(urgent("n-7"));
    await flush();
    expect(t.controller.getState().notice).toEqual({ code: "announcements_dropped" });
    // The dropped items stay in the inbox.
    expect(t.controller.getState().notifications.items?.map((i) => i.id)).toEqual(expect.arrayContaining(["n-6", "n-7"]));
    expect(t.sentTypes()).not.toContain("speak");
  });

  /** Answers every `speak` with a synthesis error (the next item may start) and returns the spoken texts. */
  async function speakAll(t: ReturnType<typeof inbox>): Promise<string[]> {
    const texts: string[] = [];
    for (let i = 0; i < 20; i++) {
      await flush();
      const next = t.sent.find((m) => m.type === "speak");
      if (!next || next.type !== "speak") break;
      t.sent.splice(t.sent.indexOf(next), 1);
      texts.push(next.text);
      t.receive({ type: "error", id: next.id, code: "tts_unavailable", message: "x" });
    }
    return texts;
  }

  it("over 5 urgent items: the 5 queued are spoken, then one summary with the count (T48.3)", async () => {
    const urgent = (id: string): ServerMessage => ({ type: "notification", item: item(id, { urgency: "urgent", body: "" }), speak: true });
    const t = inbox([]);
    t.controller.sendText("merhaba"); // the queue waits behind this turn
    t.sent.length = 0;
    for (let i = 1; i <= 6; i++) t.receive(urgent(`n-${i}`));
    t.receive({ type: "state", state: "thinking" });
    t.receive({ type: "state", state: "idle" });
    expect(await speakAll(t)).toEqual(["Başlık n-1", "Başlık n-2", "Başlık n-3", "Başlık n-4", "Başlık n-5", "1 acil uyarı daha var"]);
    // The count is reset: a later item is spoken on its own, without a summary.
    t.receive(urgent("n-7"));
    expect(await speakAll(t)).toEqual(["Başlık n-7"]);
  });

  it("several dropped urgent items are counted into one summary (T48.3)", async () => {
    const urgent = (id: string): ServerMessage => ({ type: "notification", item: item(id, { urgency: "urgent", body: "" }), speak: true });
    const t = inbox([]);
    t.controller.sendText("merhaba");
    t.sent.length = 0;
    for (let i = 1; i <= 8; i++) t.receive(urgent(`n-${i}`));
    // The chat notice stays as before (T48).
    expect(t.controller.getState().notice).toEqual({ code: "announcements_dropped" });
    t.receive({ type: "state", state: "thinking" });
    t.receive({ type: "state", state: "idle" });
    const spoken = await speakAll(t);
    expect(spoken).toHaveLength(6);
    expect(spoken[5]).toBe("3 acil uyarı daha var");
  });

  it("no overflow summary with voice replies off, nor after Durdur (T48.3)", async () => {
    const urgent = (id: string): ServerMessage => ({ type: "notification", item: item(id, { urgency: "urgent", body: "" }), speak: true });
    const t = inbox([]);
    t.controller.sendText("merhaba");
    t.sent.length = 0;
    for (let i = 1; i <= 7; i++) t.receive(urgent(`n-${i}`));
    t.controller.setVoiceReplies(false);
    t.controller.setVoiceReplies(true);
    t.receive({ type: "state", state: "thinking" });
    t.receive({ type: "state", state: "idle" });
    expect(await speakAll(t)).toEqual([]);

    // Voice replies off: nothing is queued or counted.
    t.controller.setVoiceReplies(false);
    for (let i = 8; i <= 14; i++) t.receive(urgent(`n-${i}`));
    t.controller.setVoiceReplies(true);
    expect(await speakAll(t)).toEqual([]);

    // Durdur drops the queue and the count.
    t.controller.sendText("tekrar");
    t.sent.length = 0;
    for (let i = 15; i <= 21; i++) t.receive(urgent(`n-${i}`));
    t.controller.stop();
    t.receive({ type: "state", state: "idle" });
    expect(await speakAll(t)).toEqual([]);
  });

  it("overflow: an item arriving while the queue drains is spoken before the summary; stopSpeaking and a drop reset the count (T48.3)", async () => {
    const urgent = (id: string): ServerMessage => ({ type: "notification", item: item(id, { urgency: "urgent", body: "" }), speak: true });
    const t = inbox([]);
    t.controller.sendText("merhaba");
    t.sent.length = 0;
    for (let i = 1; i <= 6; i++) t.receive(urgent(`n-${i}`));
    t.receive({ type: "state", state: "thinking" });
    t.receive({ type: "state", state: "idle" });
    await flush();
    t.receive(urgent("n-7")); // n-1 is being spoken: there is room again
    expect(await speakAll(t)).toEqual(["Başlık n-1", "Başlık n-2", "Başlık n-3", "Başlık n-4", "Başlık n-5", "Başlık n-7", "1 acil uyarı daha var"]);

    t.controller.sendText("tekrar");
    t.sent.length = 0;
    for (let i = 8; i <= 14; i++) t.receive(urgent(`n-${i}`));
    t.controller.stopSpeaking();
    t.receive({ type: "state", state: "idle" });
    expect(await speakAll(t)).toEqual([]);

    t.controller.sendText("bir daha");
    t.sent.length = 0;
    for (let i = 15; i <= 21; i++) t.receive(urgent(`n-${i}`));
    t.reconnect([]);
    t.sent.length = 0;
    expect(await speakAll(t)).toEqual([]);
  });

  it("a full urgent queue does not replace a notice already shown (T48)", async () => {
    const urgent = (id: string): ServerMessage => ({ type: "notification", item: item(id, { urgency: "urgent" }), speak: true });
    const t = inbox([]);
    t.controller.sendText("merhaba");
    for (let i = 1; i <= 5; i++) t.receive(urgent(`n-${i}`));
    t.controller.dismissNotice();
    t.receive({ type: "error", id: "x", code: "internal", message: "boom" });
    const before = t.controller.getState().notice;
    expect(before).not.toBeNull();
    t.receive(urgent("n-6"));
    await flush();
    expect(t.controller.getState().notice).toEqual(before);
  });

  it("streamed speech: an empty answer does not hold the queue; a silent final wakes it", async () => {
    const t = inbox([], ["speech_stream"]);
    // An empty streamed answer: no chunk will come for it.
    t.controller.sendText("merhaba"); // t2
    t.receive({ type: "assistant_done", id: "t2", text: "" });
    t.receive({ type: "state", state: "idle" });
    t.sent.length = 0;
    t.receive({ type: "notification", item: item("n-1", { urgency: "urgent" }), speak: true });
    await flush();
    expect(t.sentTypes()).toEqual(["speak"]);
    t.receive({ type: "error", id: t.sent[0] && "id" in t.sent[0] ? (t.sent[0].id as string) : "", code: "tts_unavailable", message: "x" });

    // An answer with text waits for its chunks; a final without audio releases the queue.
    t.controller.sendText("ikinci"); // a new turn
    const turn = [...t.sent].reverse().find((m) => m.type === "user_text");
    const turnId = turn && "id" in turn ? (turn.id as string) : "";
    t.receive({ type: "assistant_done", id: turnId, text: "Yanıt." });
    t.receive({ type: "state", state: "idle" });
    t.sent.length = 0;
    t.receive({ type: "notification", item: item("n-2", { urgency: "urgent" }), speak: true });
    await flush();
    expect(t.sentTypes()).toEqual([]);
    t.receive({ type: "speech_chunk", id: turnId, seq: 0, final: true });
    await flush();
    expect(t.sentTypes()).toEqual(["speak"]);
  });

  it("phone: a new item while hidden goes to notify (own id, urgency); in front it only counts as shown", () => {
    const t = inbox([]);
    t.setVisible(false);
    t.receive({ type: "notification", item: item("n-1") });
    t.receive({ type: "notification", item: item("n-2", { urgency: "urgent" }) });
    expect(t.notified()).toEqual([
      ["Başlık n-1", "Metin n-1", { id: "n-1", urgent: false }],
      ["Başlık n-2", "Metin n-2", { id: "n-2", urgent: true }],
    ]);
    t.receive({ type: "notification", item: item("n-1", { readAt: READ }) }); // read elsewhere
    t.receive({ type: "notification", item: item("n-1") }); // marked unread again: not a new raise
    expect(t.notified()).toHaveLength(2);
    t.receive({ type: "notification", item: item("n-1", { body: "Yeni metin" }) }); // a text update: not a new raise
    expect(t.notified()).toHaveLength(2);
    t.receive({ type: "notification", item: item("n-1", { raised: 2 }) }); // raised again (renotify)
    expect(t.notified()).toHaveLength(3);
    t.setVisible(true);
    t.receive({ type: "notification", item: item("n-3") });
    expect(t.notified()).toHaveLength(3);
    t.reconnect([item("n-3"), item("n-2", { urgency: "urgent" }), item("n-1", { raised: 2 })]);
    expect(t.notified()).toHaveLength(3); // all of them were shown here already
  });

  it("the notification of a finished answer has its turn's id, as the push of the same answer (T60)", () => {
    const t = inbox([]);
    t.setVisible(false);
    t.receive({ type: "notification", item: item("n-1", { source: "turn", turnId: "t9" }) });
    expect(t.notified()[0]?.[2]).toEqual({ id: "turn:t9", urgent: false });
  });

  it("an item the phone had as a push is not notified again; one in front is claimed so its push is not shown (T60)", () => {
    const had = new Map([["n-1", 1]]);
    const claims: Array<[string, number]> = [];
    const t = inbox([]);
    t.adapter.claimItem = (id, raise) => {
      claims.push([id, raise]);
      if ((had.get(id) ?? 0) >= raise) return false;
      had.set(id, raise);
      return true;
    };
    t.setVisible(false);
    t.receive({ type: "notification", item: item("n-1", { urgency: "urgent" }) });
    expect(t.notified()).toHaveLength(0);
    t.receive({ type: "notification", item: item("n-1", { urgency: "urgent", raised: 2 }) });
    expect(t.notified()).toHaveLength(1);
    t.setVisible(true);
    t.receive({ type: "notification", item: item("n-2") });
    expect(t.notified()).toHaveLength(1);
    expect(claims).toEqual([["n-1", 1], ["n-1", 2], ["n-2", 1]]);
    had.set("n-3", 1);
    had.set("turn:t9", 1);
    t.reconnect([item("n-3"), item("n-4", { source: "turn", turnId: "t9" }), item("n-5")]);
    expect(t.notified().slice(1).map((c) => c[2]?.id)).toEqual(["n-5"]);
  });

  it("a text changed while the app was closed does not alert when it opens; a new raise does (T97.2)", () => {
    const t = inbox([]);
    t.setVisible(false);
    // The phone had raise 1 as a push.
    t.adapter.claimItem = (id, raise) => !(id === "n-1" && raise <= 1);
    t.reconnect([item("n-1", { body: "Yeni metin" })]);
    expect(t.notified()).toHaveLength(0);
    expect(t.controller.getState().notifications.items?.[0]?.body).toBe("Yeni metin");
    t.reconnect([item("n-1", { body: "Yeni metin", raised: 2 })]);
    expect(t.notified()).toHaveLength(1);
  });

  it("a removed item takes its system notification with it, also its answer's (T97.2)", () => {
    const t = inbox([item("n-1"), item("n-2", { source: "turn", turnId: "t9" })]);
    const dismissItem = vi.fn();
    t.adapter.dismissItem = dismissItem;
    t.receive({ type: "notification_removed", notificationId: "n-1" });
    t.receive({ type: "notification_removed", notificationId: "n-2" });
    t.receive({ type: "notification_removed", notificationId: "n-9" }); // not known here, maybe a push
    expect(dismissItem.mock.calls.map((c) => c[0])).toEqual(["n-1", "n-2", "turn:t9", "n-9"]);
  });

  it("on connect the notifications of items removed meanwhile go; a push newer than the list and answers stay, and the summary while an item is unread (T97.2)", () => {
    const t = inbox([]);
    const dismissItem = vi.fn();
    let there = ["n-1", "n-2", "turn:t1", CATCH_UP_SUMMARY_ID];
    t.adapter.shownItems = () => there;
    t.adapter.dismissItem = dismissItem;
    t.drop();
    t.connect(["notifications"]);
    there = [...there, "n-3"]; // came as a push after the list was asked for
    expect(t.controller.requestNotifications()).toBe(false); // the panel opens while the list is on its way
    t.receive(list(t.listId(), [item("n-2")]));
    expect(dismissItem.mock.calls.map((c) => c[0])).toEqual(["n-1"]);
    t.controller.requestNotifications(); // the panel's own request is no catch-up
    t.receive(list(t.listId(), []));
    expect(dismissItem.mock.calls.slice(1)).toEqual([[CATCH_UP_SUMMARY_ID]]); // T98.3: nothing is unread any more
  });

  describe("the catch-up summary goes with the items it counted (T98.3)", () => {
    const four = [item("n-4"), item("n-3"), item("n-2"), item("n-1")];
    const read = (i: NotificationInfo) => ({ ...i, readAt: READ });

    /** A phone: `notify` puts an id on the screen, `dismissItem` takes it away. */
    function phone(items: NotificationInfo[], onScreen: string[] = [], store?: Map<string, string>) {
      const t = inbox([], [], store);
      const screen = new Set(onScreen);
      t.adapter.notify = vi.fn((_title: string, _body?: string, i?: { id: string }) => void (i && screen.add(i.id)));
      t.adapter.shownItems = () => [...screen];
      const dismissItem = vi.fn((id: string) => void screen.delete(id));
      t.adapter.dismissItem = dismissItem;
      t.reconnect(items);
      return { ...t, screen, dismissItem, there: () => screen.has(CATCH_UP_SUMMARY_ID) };
    }

    it("when the last of them is read or removed, not before; another item does not matter", () => {
      const t = phone(four);
      expect(t.there()).toBe(true);
      t.receive({ type: "notification", item: item("n-9") }); // not counted, stays unread
      t.receive({ type: "notification", item: read(four[0]!) }); // read on another device
      t.receive({ type: "notification_removed", notificationId: "n-3" }); // resolved or deleted
      t.controller.requestNotifications(); // the panel opens: that reads nothing
      t.receive(list(t.listId(), [item("n-9"), read(four[0]!), four[2]!, four[3]!]));
      t.receive({ type: "notification", item: read(four[2]!) });
      expect(t.there()).toBe(true);
      // The last one is read in the panel: the Core answers with the fresh inbox.
      t.controller.notificationAction("n-1", "read");
      expect(t.there()).toBe(true);
      const action = t.sent.at(-1) as Extract<ClientMessage, { type: "notification_action" }>;
      expect(action.type).toBe("notification_action");
      t.receive(list(action.id, [item("n-9"), read(four[0]!), read(four[2]!), read(four[3]!)]));
      expect(t.there()).toBe(false);
      t.receive({ type: "notification_removed", notificationId: "n-1" });
      expect(t.dismissItem.mock.calls.filter((c) => c[0] === CATCH_UP_SUMMARY_ID)).toHaveLength(1);
    });

    it("read while the app was away: it goes with the next list, not with a change that comes before that list", () => {
      const t = phone(four);
      t.drop();
      t.connect(["notifications"]);
      for (const i of four) t.receive({ type: "notification", item: read(i) });
      expect(t.there()).toBe(true);
      t.receive(list(t.listId(), four.map(read)));
      expect(t.there()).toBe(false);
    });

    it("a second summary stands for what is still unread of the first one too", () => {
      const t = phone(four);
      const more = [item("n-8"), item("n-7"), item("n-6"), item("n-5")];
      t.reconnect([...more, ...four]);
      for (const i of more) t.receive({ type: "notification", item: read(i) });
      expect(t.there()).toBe(true);
      for (const i of four) t.receive({ type: "notification", item: read(i) });
      expect(t.there()).toBe(false);
    });

    it("the first one was swiped away: a second one stands only for its own items", () => {
      const t = phone(four);
      t.screen.delete(CATCH_UP_SUMMARY_ID);
      const more = [item("n-8"), item("n-7"), item("n-6"), item("n-5")];
      t.reconnect([...more, ...four]);
      expect(t.there()).toBe(true);
      for (const i of more) t.receive({ type: "notification", item: read(i) });
      expect(t.there()).toBe(false);
    });

    it("after a page restart it stands for all that is unread then", () => {
      const shown = new Map([["shadow.notificationsShown", JSON.stringify({ "n-1": 1, "n-2": 1, "n-3": 1 })]]);
      const t = phone([item("n-3"), item("n-2"), read(item("n-1"))], [CATCH_UP_SUMMARY_ID], shown);
      expect(t.there()).toBe(true);
      t.receive({ type: "notification", item: item("n-9") }); // came later
      t.receive({ type: "notification", item: read(item("n-3")) });
      expect(t.there()).toBe(true);
      t.receive({ type: "notification", item: read(item("n-2")) });
      expect(t.there()).toBe(false);
      // Nothing unread at the restart: at once.
      expect(phone([read(item("n-1"))], [CATCH_UP_SUMMARY_ID]).there()).toBe(false);
    });

    it("an adapter that cannot remove notifications: nothing happens", () => {
      const t = inbox(four);
      expect(() => t.receive({ type: "notification_removed", notificationId: "n-4" })).not.toThrow();
      expect(() => t.reconnect(four.map(read))).not.toThrow();
      expect(t.notified()).toHaveLength(1);
    });
  });

  it("an answer is claimed when the page is in front with it, not while it is hidden (T60)", () => {
    const t = inbox([]);
    const claimItem = vi.fn(() => true);
    t.adapter.claimItem = claimItem;
    t.receive({ type: "assistant_done", id: "t1", text: "Tamam." });
    expect(claimItem.mock.calls).toEqual([["turn:t1", 1]]);
    t.setVisible(false);
    t.receive({ type: "assistant_done", id: "t2", text: "Tamam." });
    expect(claimItem).toHaveBeenCalledTimes(1);
  });

  it("visibility: only the Android app, only to a Core with push; after welcome and on each change (T60)", () => {
    const a = fakeAdapter();
    let visible = true;
    let changed = () => {};
    const unsubscribe = vi.fn();
    const adapter = {
      ...a.adapter,
      kind: "android" as const,
      isVisible: () => visible,
      claimItem: vi.fn(() => true),
      onVisibilityChange: (l: (v: boolean) => void) => {
        changed = () => l(visible);
        return unsubscribe;
      },
    };
    const c = fakeClient();
    const controller = new AssistantController({ adapter, clientVersion: "x", createClient: c.create });
    const sent = () => c.sent.filter((m) => m.type === "visibility").map((m) => m.visible);
    const set = (v: boolean) => {
      visible = v;
      changed();
    };
    controller.connect("ws://localhost:8700/ws", "tok");
    c.connect([]);
    set(false);
    expect(sent()).toEqual([]); // a Core without push
    c.drop();
    c.connect(["push"]);
    changed(); // the shell's event and the document's: one change
    set(true);
    changed();
    c.drop();
    set(false); // nothing to send it on
    c.connect(["push"]);
    expect(sent()).toEqual([false, true, false]);
    c.receive({ type: "assistant_done", id: "t1", text: "Tamam." });
    expect(adapter.claimItem).not.toHaveBeenCalled();
    set(true); // the user is back and sees the answer
    changed();
    expect(adapter.claimItem.mock.calls).toEqual([["turn:t1", 1]]);
    controller.dispose();
    expect(unsubscribe).toHaveBeenCalledTimes(1);

    const web = setup(undefined, ["push"]);
    web.drop();
    web.connect(["push"]);
    expect(web.sentTypes()).not.toContain("visibility");
  });

  it("catch-up on connect: each unread item not yet shown here, once, oldest first", () => {
    const store = new Map<string, string>();
    const items = [item("n-3"), item("n-2", { readAt: READ }), item("n-1", { urgency: "urgent" })];
    const t = inbox(items, [], store);
    expect(t.notified()).toEqual([
      ["Başlık n-1", "Metin n-1", { id: "n-1", urgent: true }],
      ["Başlık n-3", "Metin n-3", { id: "n-3", urgent: false }],
    ]);
    t.reconnect(items);
    expect(t.notified()).toHaveLength(2);
    // A new controller on the same device (app restarted): the record is kept.
    const again = inbox(items, [], store);
    expect(again.notified()).toEqual([]);
    // Raised again while away -> once more; the record keeps only listed items.
    t.reconnect([item("n-3", { raised: 2 })]);
    expect(t.notified()).toHaveLength(3);
    expect(JSON.parse(store.get("shadow.notificationsShown") ?? "{}")).toEqual({ "n-3": 2 });
    // Only the first list of a connection is a catch-up ("Yenile" is not).
    t.controller.requestNotifications();
    t.receive(list(t.listId(), [item("n-5")]));
    expect(t.notified()).toHaveLength(3);
  });

  it("catch-up: more than 3 normal items -> one summary; urgent ones on their own, on top, never spoken", () => {
    const store = new Map<string, string>();
    const items = [
      item("n-6", { urgency: "urgent" }),
      item("n-5"),
      item("n-4"),
      item("n-3", { readAt: READ }),
      item("n-2"),
      item("n-1"),
      item("n-0", { urgency: "urgent" }),
    ];
    const t = inbox(items, ["speech_stream"], store);
    expect(t.notified()).toEqual([
      ["4 yeni bildirim", "Ayrıntılar Bildirimler panelinde.", { id: CATCH_UP_SUMMARY_ID, urgent: false }],
      ["Başlık n-0", "Metin n-0", { id: "n-0", urgent: true }],
      ["Başlık n-6", "Metin n-6", { id: "n-6", urgent: true }],
    ]);
    expect(t.sentTypes()).not.toContain("speak");
    // The summarized items count as shown.
    expect(JSON.parse(store.get("shadow.notificationsShown") ?? "{}")).toEqual({
      "n-0": 1,
      "n-1": 1,
      "n-2": 1,
      "n-3": 1,
      "n-4": 1,
      "n-5": 1,
      "n-6": 1,
    });
    t.reconnect(items);
    expect(t.notified()).toHaveLength(3);
  });

  it("catch-up: 3 normal items (urgent ones not counted) are shown one by one", () => {
    const items = [item("n-4", { urgency: "urgent" }), item("n-3"), item("n-2"), item("n-1")];
    const t = inbox(items);
    expect(t.notified().map((c) => c[2])).toEqual([
      { id: "n-1", urgent: false },
      { id: "n-2", urgent: false },
      { id: "n-3", urgent: false },
      { id: "n-4", urgent: true },
    ]);
    // Only items not shown yet count: one new normal item later is shown on its own.
    t.reconnect([item("n-9"), ...items]);
    expect(t.notified().slice(4).map((c) => c[2])).toEqual([{ id: "n-9", urgent: false }]);
  });

  it("a damaged shown record reads as empty", () => {
    const store = new Map([["shadow.notificationsShown", "{not json"]]);
    const t = inbox([item("n-1")], [], store);
    expect(t.notified()).toHaveLength(1);
  });

  describe("with fake timers", () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it("notifications_unavailable: the inbox is unknown (\"!\" badge, not empty); a later list clears it; a timeout does not set it", () => {
      // The first list after welcome fails: nothing listed, no count, "!".
      const t = inbox(null);
      t.receive({ type: "error", id: t.listId(), code: "notifications_unavailable", message: "notifications could not be read" });
      let s = t.controller.getState();
      expect(s.notice).toBeNull();
      expect(s.notifications).toMatchObject({ status: "error", unavailable: true, items: null, unread: null });
      expect(notificationsUnavailable(s)).toBe(true);
      expect(t.badge()).toBe(0);
      // Still unknown while the next request runs, and after it times out.
      expect(t.controller.requestNotifications()).toBe(true);
      expect(notificationsUnavailable(t.controller.getState())).toBe(true);
      vi.advanceTimersByTime(NOTIFICATIONS_TIMEOUT_MS);
      expect(t.controller.getState().notifications).toMatchObject({ errorCode: "timeout", unavailable: true });
      // The Core can read it again: the list clears the flag and runs the catch-up.
      expect(t.controller.requestNotifications()).toBe(true);
      t.receive(list(t.listId(), [item("n-1")]));
      s = t.controller.getState();
      expect(s.notifications).toMatchObject({ status: "ready", unavailable: false, unread: 1 });
      expect(notificationsUnavailable(s)).toBe(false);
      expect(t.badge()).toBe(1);
      // An action answered the same way sets it again and keeps the shown items.
      t.controller.notificationAction("n-1", "read");
      t.receive({ type: "error", id: t.controller.getState().notifications.requestId ?? "", code: "notifications_unavailable", message: "" });
      s = t.controller.getState();
      expect(s.notifications).toMatchObject({ status: "error", unavailable: true, acting: null });
      expect(s.notifications.items?.map((i) => i.id)).toEqual(["n-1"]);
      // A reconnect starts from scratch (the list after welcome decides again).
      t.drop();
      expect(notificationsUnavailable(t.controller.getState())).toBe(false);
    });

    it("while unavailable the inbox is asked for again every minute until it answers; a drop stops it (T7.w.13)", () => {
      const t = inbox(null);
      const lists = () => t.sent.filter((m) => m.type === "notifications_list").length;
      t.receive({ type: "error", id: t.listId(), code: "notifications_unavailable", message: "" });
      expect(lists()).toBe(1);
      vi.advanceTimersByTime(NOTIFICATIONS_RETRY_MS - 1);
      expect(lists()).toBe(1);
      vi.advanceTimersByTime(1);
      expect(lists()).toBe(2);
      // Still unreadable: the next minute asks again.
      t.receive({ type: "error", id: t.listId(), code: "notifications_unavailable", message: "" });
      vi.advanceTimersByTime(NOTIFICATIONS_RETRY_MS);
      expect(lists()).toBe(3);
      // Readable again: "!" clears, the badge shows the count, no more retries.
      t.receive(list(t.listId(), [item("n-1")]));
      expect(notificationsUnavailable(t.controller.getState())).toBe(false);
      expect(t.badge()).toBe(1);
      vi.advanceTimersByTime(NOTIFICATIONS_RETRY_MS * 3);
      expect(lists()).toBe(3);
      // Unavailable again, then the socket drops: no request after the drop.
      t.controller.requestNotifications();
      t.receive({ type: "error", id: t.listId(), code: "notifications_unavailable", message: "" });
      expect(lists()).toBe(4);
      t.drop();
      vi.advanceTimersByTime(NOTIFICATIONS_RETRY_MS * 3);
      expect(lists()).toBe(4);
    });

    it("a timeout or another error never marks the inbox unavailable", () => {
      const t = inbox(null);
      vi.advanceTimersByTime(NOTIFICATIONS_TIMEOUT_MS);
      expect(t.controller.getState().notifications).toMatchObject({ errorCode: "timeout", unavailable: false });
      expect(t.controller.requestNotifications()).toBe(true);
      t.receive({ type: "error", id: t.listId(), code: "internal", message: "" });
      expect(t.controller.getState().notifications).toMatchObject({ errorCode: "internal", unavailable: false });
    });

    it("no answer -> timeout error; a late answer still fills the inbox and runs the catch-up", () => {
      const t = inbox(null);
      vi.advanceTimersByTime(NOTIFICATIONS_TIMEOUT_MS);
      expect(t.controller.getState().notifications).toMatchObject({ status: "error", errorCode: "timeout" });
      t.receive(list(t.listId(), [item("n-1")]));
      expect(t.controller.getState().notifications.status).toBe("ready");
      expect(t.notified()).toHaveLength(1);
    });

    it("a dropped connection fails the request and drops pending urgent speech", () => {
      const t = inbox([]);
      t.controller.sendText("merhaba");
      t.receive({ type: "notification", item: item("n-9", { urgency: "urgent" }), speak: true });
      t.controller.requestNotifications();
      t.drop();
      expect(t.controller.getState().notifications).toMatchObject({ status: "error", errorCode: "connection" });
      t.sent.length = 0;
      t.connect(["notifications"]);
      t.receive(list(t.listId(), []));
      expect(t.sentTypes()).not.toContain("speak");
    });
  });
});

describe("clipForSpeech", () => {
  it("keeps short text and cuts long text at a sentence boundary", () => {
    expect(clipForSpeech(" kısa ")).toBe("kısa");
    const long = "Bir cümle. ".repeat(300);
    const clipped = clipForSpeech(long, 2000);
    expect(clipped.length).toBeLessThanOrEqual(2000);
    expect(clipped.endsWith(".")).toBe(true);
  });
});

describe("İzinler page (T17.2, feature pc_permissions)", () => {
  const row = (o: Partial<PcPermissionRow> = {}): PcPermissionRow => ({
    rowId: "p-0123456789abcdef",
    action: "open_app",
    kind: "app",
    group: "",
    label: "Steam",
    enabled: false,
    seen: false,
    requests: 2,
    createdAt: "2026-11-14T18:00:00.000Z",
    lastRequestedAt: "2026-11-14T18:05:00.000Z",
    ...o,
  });
  const frame = (id: string, o: { rows?: PcPermissionRow[]; canManage?: boolean; available?: boolean } = {}): ServerMessage => {
    const rows = o.rows ?? [row()];
    return { type: "pc_permissions", id, rows, unseen: rows.filter((r) => !r.seen).length, canManage: o.canManage ?? true, available: o.available ?? true };
  };
  /** Connected to a Core with `pc_permissions`; the list sent on welcome ("t1") answered with `answer`. */
  const ready = (answer = frame("t1")) => {
    const t = setup(undefined, ["pc_permissions"]);
    t.receive(answer);
    t.sent.length = 0;
    return t;
  };

  it("without the feature: no list on welcome, nothing sent, no count", () => {
    const t = setup(undefined, ["dev"]);
    expect(t.sentTypes()).not.toContain("pc_permissions_list");
    expect(t.controller.requestPcPermissions()).toBe(false);
    t.controller.openPcPermissions();
    expect(t.controller.setPcPermission("p-0123456789abcdef", true)).toBe(false);
    expect(t.sentTypes().filter((x) => x.startsWith("pc_"))).toEqual([]);
    t.receive({ type: "pc_permissions_count", unseen: 3 });
    expect(pcPermissionsBadgeCount(t.controller.getState())).toBe(0);
  });

  it("list after welcome for the count (without marking anything seen); pc_permissions_count changes it; gone while disconnected", () => {
    const t = setup(undefined, ["pc_permissions"]);
    expect(t.controller.getState().pcPermissions.requestId).toBe("t1");
    t.receive(frame("t1"));
    expect(pcPermissionsBadgeCount(t.controller.getState())).toBe(1);
    expect(t.sentTypes()).not.toContain("pc_permissions_seen"); // the page is not open
    t.receive({ type: "pc_permissions_count", unseen: 4 });
    expect(pcPermissionsBadgeCount(t.controller.getState())).toBe(4);
    t.drop();
    expect(pcPermissionsBadgeCount(t.controller.getState())).toBe(0);
  });

  it("opening the page lists the rows, then sends pc_permissions_seen once the list with new rows arrived", () => {
    const t = ready();
    t.controller.openPcPermissions();
    expect(t.sent).toEqual([{ type: "pc_permissions_list", id: "t2" }]);
    t.receive(frame("t2"));
    expect(t.sent.at(-1)).toEqual({ type: "pc_permissions_seen", id: "t3" });
    expect(t.controller.getState().pcPermissions.acting).toBe("seen");
    t.receive(frame("t3", { rows: [row({ seen: true })] }));
    expect(pcPermissionsBadgeCount(t.controller.getState())).toBe(0);
    // A refresh with nothing new sends no second seen.
    t.controller.requestPcPermissions();
    t.receive(frame("t4", { rows: [row({ seen: true })] }));
    expect(t.sentTypes().filter((x) => x === "pc_permissions_seen")).toHaveLength(1);
  });

  it("the list sent on welcome marks the rows seen when the page is already open (reconnect with the page open)", () => {
    const t = setup(undefined, ["pc_permissions"]);
    t.controller.openPcPermissions(); // refused: the welcome list is in flight
    t.receive(frame("t1"));
    expect(t.sent.at(-1)).toMatchObject({ type: "pc_permissions_seen" });
  });

  it("after the page closed, a new list marks nothing seen; an unavailable list never does", () => {
    const t = ready();
    t.controller.openPcPermissions();
    t.controller.closePcPermissions();
    t.receive(frame("t2"));
    expect(t.sentTypes()).not.toContain("pc_permissions_seen");
    t.controller.openPcPermissions();
    t.receive(frame("t3", { rows: [], available: false }));
    expect(t.sentTypes()).not.toContain("pc_permissions_seen");
  });

  it("switch: pc_permission_set with an explicit value; only for a listed row, a changed value, canManage and an available list", () => {
    const t = ready();
    expect(t.controller.setPcPermission("p-0123456789abcdef", false)).toBe(false); // already off
    expect(t.controller.setPcPermission("p-ffffffffffffffff", true)).toBe(false); // not listed
    expect(t.controller.setPcPermission("p-0123456789abcdef", true)).toBe(true);
    expect(t.sent).toEqual([{ type: "pc_permission_set", id: "t2", rowId: "p-0123456789abcdef", enabled: true }]);
    expect(t.controller.getState().pcPermissions.acting).toEqual({ rowId: "p-0123456789abcdef", enabled: true });
    expect(t.controller.setPcPermission("p-0123456789abcdef", true)).toBe(false); // one request at a time
    t.receive(frame("t2", { rows: [row({ enabled: true, seen: true })] }));
    expect(t.controller.getState().pcPermissions.rows?.[0]?.enabled).toBe(true);
    expect(t.sentTypes()).not.toContain("pc_permissions_seen"); // a switch answer is not a list

    const viewer = ready(frame("t1", { canManage: false }));
    expect(viewer.controller.setPcPermission("p-0123456789abcdef", true)).toBe(false);
    const broken = ready(frame("t1", { rows: [], available: false }));
    expect(broken.controller.setPcPermission("p-0123456789abcdef", true)).toBe(false);
    expect([...viewer.sent, ...broken.sent]).toEqual([]);
  });

  it("delete (T39): pc_permission_delete only with pc_permissions_delete, for a listed row, canManage and an available list", () => {
    // An older Core (no pc_permissions_delete): nothing is sent.
    const old = ready();
    expect(old.controller.deletePcPermission("p-0123456789abcdef")).toBe(false);
    expect(old.sent).toEqual([]);

    const withDelete = (answer?: ServerMessage) => {
      const t = setup(undefined, ["pc_permissions", "pc_permissions_delete"]);
      t.receive(answer ?? frame("t1"));
      t.sent.length = 0;
      return t;
    };
    const t = withDelete();
    expect(t.controller.deletePcPermission("p-ffffffffffffffff")).toBe(false); // not listed
    expect(t.controller.deletePcPermission("p-0123456789abcdef")).toBe(true);
    expect(t.sent).toEqual([{ type: "pc_permission_delete", id: "t2", rowId: "p-0123456789abcdef" }]);
    expect(t.controller.getState().pcPermissions.acting).toEqual({ rowId: "p-0123456789abcdef", remove: true });
    expect(t.controller.deletePcPermission("p-0123456789abcdef")).toBe(false); // one request at a time
    t.receive(frame("t2", { rows: [] }));
    expect(t.controller.getState().pcPermissions).toMatchObject({ status: "ready", acting: null, rows: [] });
    expect(t.sentTypes()).not.toContain("pc_permissions_seen"); // a delete answer is not a list

    const viewer = withDelete(frame("t1", { canManage: false }));
    expect(viewer.controller.deletePcPermission("p-0123456789abcdef")).toBe(false);
    const broken = withDelete(frame("t1", { rows: [], available: false }));
    expect(broken.controller.deletePcPermission("p-0123456789abcdef")).toBe(false);
    expect([...viewer.sent, ...broken.sent]).toEqual([]);

    // An error stays on the page and keeps the row.
    const e = withDelete();
    e.controller.deletePcPermission("p-0123456789abcdef");
    e.receive({ type: "error", id: "t2", code: "unknown_item", message: "x" });
    expect(e.controller.getState().pcPermissions).toMatchObject({ status: "error", errorCode: "unknown_item", acting: null });
    expect(e.controller.getState().pcPermissions.rows).toHaveLength(1);
    expect(e.controller.getState().notice).toBeNull();
  });

  it("errors stay on the page (not_allowed, pc_permissions_unavailable), never a chat notice; a timeout fails the request", () => {
    const t = ready();
    t.controller.setPcPermission("p-0123456789abcdef", true);
    t.receive({ type: "error", id: "t2", code: "not_allowed", message: "x" });
    expect(t.controller.getState().pcPermissions).toMatchObject({ status: "error", errorCode: "not_allowed", acting: null });
    expect(t.controller.getState().notice).toBeNull();
    expect(t.controller.getState().pcPermissions.rows?.[0]?.enabled).toBe(false);
    vi.useFakeTimers();
    try {
      t.controller.requestPcPermissions();
      vi.advanceTimersByTime(PC_PERMISSIONS_TIMEOUT_MS);
      expect(t.controller.getState().pcPermissions.errorCode).toBe("timeout");
    } finally {
      vi.useRealTimers();
    }
  });

  it("PC permission frames never notify, vibrate or play a sound (also in the background)", () => {
    const t = setup(undefined, ["pc_permissions"]);
    t.adapter.isVisible = () => false;
    t.controller.openPcPermissions();
    t.receive(frame("t1"));
    t.receive({ type: "pc_permissions_count", unseen: 9 });
    t.receive(frame("t2", { rows: [row({ seen: true })] }));
    expect(t.adapter.notify).not.toHaveBeenCalled();
    expect(t.adapter.vibrate).not.toHaveBeenCalled();
    expect(t.adapter.playback.play).not.toHaveBeenCalled();
    expect(t.calls).toEqual([]);
  });

  it("typed text and voice never send a switch: 'Steam iznini aç' is a turn, not pc_permission_set", async () => {
    const t = ready();
    t.controller.sendText("Steam iznini aç");
    await t.controller.startTalk();
    await t.controller.stopTalk();
    await flush();
    expect(t.sentTypes()).toContain("user_text");
    expect(t.sentTypes().filter((x) => x.startsWith("pc_"))).toEqual([]);
  });
});

describe("confirm card “Evet, hep bu” (docs/14 Decision 7)", () => {
  const offer = { spoken: "bahçe pompasnı", target: "Bahçe Pompası" };
  const request = (remember?: { spoken: string; target: string }): ServerMessage => ({
    type: "confirm_request",
    requestId: "c1",
    id: "t1",
    tool: "intent__HassTurnOff",
    summary: "Bahçe Pompası kapatılsın mı?",
    expiresAt: 1,
    ...(remember ? { remember } : {}),
  });

  it("Evet, hep bu: sends remember: true with approved, once", () => {
    const t = setup();
    t.receive(request(offer));
    t.controller.respondConfirm(true, true);
    t.controller.respondConfirm(true, true); // double tap
    expect(t.sent).toEqual([{ type: "confirm_response", requestId: "c1", approved: true, remember: true }]);
  });

  it("plain Evet on an offering card: no remember", () => {
    const t = setup();
    t.receive(request(offer));
    t.controller.respondConfirm(true);
    expect(t.sent).toEqual([{ type: "confirm_response", requestId: "c1", approved: true }]);
  });

  it("remember is never sent with a no, nor for a card that did not offer it", () => {
    const no = setup();
    no.receive(request(offer));
    no.controller.respondConfirm(false, true);
    expect(no.sent).toEqual([{ type: "confirm_response", requestId: "c1", approved: false }]);
    const plain = setup();
    plain.receive(request());
    plain.controller.respondConfirm(true, true);
    expect(plain.sent).toEqual([{ type: "confirm_response", requestId: "c1", approved: true }]);
  });
});

describe("game mode band and its button (T91, feature pc_game_mode)", () => {
  const on: ServerMessage = { type: "pc", state: "full", since: 1, gameMode: true };
  const off: ServerMessage = { type: "pc", state: "full", since: 1 };

  it("the band follows pc.gameMode (also turned on from the tray), only with the feature and while connected", () => {
    const t = setup(undefined, ["pc_status", "pc_game_mode"]);
    expect(gameModeBand(t.controller.getState())).toBe(false);
    t.receive(on);
    expect(gameModeBand(t.controller.getState())).toBe(true);
    t.receive(off);
    expect(gameModeBand(t.controller.getState())).toBe(false);
    t.receive(on);
    t.drop();
    expect(gameModeBand(t.controller.getState())).toBe(false);
    // An older Core (no feature): no band and no frame it would refuse.
    const older = setup(undefined, ["pc_status"]);
    older.receive(on);
    expect(gameModeBand(older.controller.getState())).toBe(false);
    expect(older.controller.gameModeOff()).toBe(false);
    expect(older.sent).toEqual([]);
  });

  it("one press sends one request, shows progress, then the Core's answer", () => {
    const t = setup(undefined, ["pc_game_mode"]);
    t.receive(on);
    expect(t.controller.gameModeOff()).toBe(true);
    expect(t.controller.gameModeOff()).toBe(false);
    expect(t.sent).toEqual([{ type: "pc_game_mode_off", id: "t1" }]);
    expect(t.controller.getState().gameModeOff).toEqual({ pending: true, requestId: "t1", shown: null });
    t.receive({ type: "pc_game_mode_result", id: "other", ok: true, message: "x" });
    expect(t.controller.getState().gameModeOff.pending).toBe(true);
    t.receive({ type: "pc_game_mode_result", id: "t1", ok: false, message: "Oyun modu kapatılamadı." });
    expect(t.controller.getState().gameModeOff).toEqual({ pending: false, requestId: null, shown: { kind: "failed", message: "Oyun modu kapatılamadı." } });
    expect(gameModeBand(t.controller.getState())).toBe(true);
    t.controller.dismissGameModeOff();
    expect(t.controller.getState().gameModeOff.shown).toBeNull();
    expect(t.controller.gameModeOff()).toBe(true);
  });

  it("not connected, or the connection lost while waiting: the message says so", () => {
    const t = setup(undefined, ["pc_game_mode"]);
    t.controller.gameModeOff();
    t.drop();
    expect(t.controller.getState().gameModeOff).toEqual({ pending: false, requestId: null, shown: { kind: "connection_lost", message: "" } });
    expect(t.controller.gameModeOff()).toBe(false);
    expect(t.controller.getState().gameModeOff.shown).toEqual({ kind: "offline", message: "" });
    for (const kind of ["done", "failed", "offline", "no_answer", "connection_lost"]) expect(gameModeOffText({ kind, message: "" })).not.toBe("");
  });

  it("no answer in time: not known; a late answer still shows", () => {
    vi.useFakeTimers();
    try {
      const t = setup(undefined, ["pc_game_mode"]);
      t.controller.gameModeOff();
      vi.advanceTimersByTime(GAME_MODE_OFF_TIMEOUT_MS);
      expect(t.controller.getState().gameModeOff).toMatchObject({ pending: false, shown: { kind: "no_answer" } });
      t.receive({ type: "pc_game_mode_result", id: "t1", ok: true, message: "Kapandı." });
      expect(t.controller.getState().gameModeOff.shown).toEqual({ kind: "done", message: "Kapandı." });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("waking the PC through the Core (T65.2, feature pc_wake)", () => {
  it("does nothing without the feature; nothing is sent on welcome", () => {
    const t = setup(undefined, ["names"]);
    expect(t.controller.wakePc()).toBe(false);
    expect(t.sent).toEqual([]);
    expect(t.controller.getState().pcWake.shown).toBeNull();
    const w = setup(undefined, ["pc_wake"]);
    expect(w.sent).toEqual([]);
  });

  it("sends pc_wake once at a time and shows the Core's answer", () => {
    const t = setup(undefined, ["pc_wake"]);
    expect(t.controller.wakePc()).toBe(true);
    expect(t.sent).toEqual([{ type: "pc_wake", id: "t1" }]);
    expect(t.controller.getState().pcWake).toMatchObject({ pending: true, shown: { kind: "sending" } });
    // A second press while the first is in flight sends nothing.
    expect(t.controller.wakePc()).toBe(false);
    expect(t.sent).toHaveLength(1);
    t.receive({ type: "pc_wake_result", id: "t1", result: "locked", message: "Kilitli.", retryAfterS: 600 });
    expect(t.controller.getState().pcWake).toEqual({
      pending: false,
      requestId: null,
      shown: { kind: "locked", message: "Kilitli.", retryAfterS: 600 },
    });
    // Not a chat notice.
    expect(t.controller.getState().notice).toBeNull();
    t.controller.dismissPcWake();
    expect(t.controller.getState().pcWake.shown).toBeNull();
    expect(t.controller.wakePc()).toBe(true);
    expect(t.sent[1]).toEqual({ type: "pc_wake", id: "t2" });
  });

  it("not connected: nothing is sent, the message says why", () => {
    const t = setup(undefined, ["pc_wake"]);
    t.drop();
    expect(t.controller.wakePc()).toBe(false);
    expect(t.sent).toEqual([]);
    expect(t.controller.getState().pcWake.shown).toEqual({ kind: "offline", message: "" });
  });

  it("a dropped connection while waiting: not known", () => {
    const t = setup(undefined, ["pc_wake"]);
    t.controller.wakePc();
    t.drop();
    expect(t.controller.getState().pcWake).toEqual({
      pending: false,
      requestId: null,
      shown: { kind: "connection_lost", message: "" },
    });
  });

  describe("with fake timers", () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it("no answer in time: not known; a press is possible again, a late answer still shows", () => {
      const t = setup(undefined, ["pc_wake"]);
      t.controller.wakePc();
      vi.advanceTimersByTime(PC_WAKE_TIMEOUT_MS - 1);
      expect(t.controller.getState().pcWake.pending).toBe(true);
      vi.advanceTimersByTime(1);
      expect(t.controller.getState().pcWake).toMatchObject({ pending: false, shown: { kind: "no_answer" } });
      t.receive({ type: "pc_wake_result", id: "t1", result: "sent", message: "Gönderildi.", waitS: 240 });
      expect(t.controller.getState().pcWake.shown).toEqual({ kind: "sent", message: "Gönderildi.", waitS: 240 });
    });

    it("an answer stops the timer", () => {
      const t = setup(undefined, ["pc_wake"]);
      t.controller.wakePc();
      t.receive({ type: "pc_wake_result", id: "t1", result: "sent", message: "Gönderildi." });
      vi.advanceTimersByTime(PC_WAKE_TIMEOUT_MS);
      expect(t.controller.getState().pcWake.shown).toMatchObject({ kind: "sent" });
    });
  });
});

describe("device names panel (docs/14 Decision 8, feature names)", () => {
  const item = {
    id: "n-3f9a1c",
    spoken: "bahçe pompasnı",
    target: { name: "Bahçe Pompası", domain: "switch", areas: ["Bahçe"] },
    status: "active",
    missingSince: null,
    lastUsedAt: null,
    uses: 0,
  };
  const frame = (id: string, items = [item]): ServerMessage => ({ type: "names", id, items });

  it("does nothing without the names feature or while not connected; never asked on welcome", () => {
    const t = setup(undefined, ["memory"]);
    expect(t.controller.requestNames()).toBe(false);
    expect(t.sent).toEqual([]);
    const a = fakeAdapter();
    const c = fakeClient();
    const controller = new AssistantController({ adapter: a.adapter, clientVersion: "test", createClient: c.create, newId: () => "x" });
    controller.connect("ws://localhost:8700/ws", "tok");
    c.connect(["names"]);
    expect(c.sentTypes()).not.toContain("names_list");
    c.drop();
    expect(controller.requestNames()).toBe(false);
  });

  it("list: sends names_list, one request at a time, and shows the answer", () => {
    const t = setup(undefined, ["names"]);
    expect(t.controller.requestNames()).toBe(true);
    expect(t.sent).toEqual([{ type: "names_list", id: "t1" }]);
    expect(t.controller.requestNames()).toBe(false);
    t.receive(frame("t1"));
    expect(t.controller.getState().names).toMatchObject({ status: "ready", items: [item] });
  });

  it("delete: only a listed id, sent as names_delete with one id; the fresh list replaces the old one", () => {
    const t = setup(undefined, ["names"]);
    expect(t.controller.deleteName("n-3f9a1c")).toBe(false); // nothing listed yet
    t.controller.requestNames();
    t.receive(frame("t1"));
    expect(t.controller.deleteName("n-unknown")).toBe(false);
    expect(t.controller.deleteName("")).toBe(false);
    expect(t.controller.deleteName("n-3f9a1c")).toBe(true);
    expect(t.sent[1]).toEqual({ type: "names_delete", id: "t2", ids: ["n-3f9a1c"] });
    expect(t.controller.getState().names.deleting).toBe("n-3f9a1c");
    t.receive(frame("t2", []));
    expect(t.controller.getState().names).toMatchObject({ status: "ready", deleting: null, items: [] });
  });

  it("an error is shown in the panel, not as a chat notice; a retry is possible", () => {
    const t = setup(undefined, ["names"]);
    t.controller.requestNames();
    t.receive({ type: "error", id: "t1", code: "bad_request", message: "device names are disabled" });
    expect(t.controller.getState().notice).toBeNull();
    expect(t.controller.getState().names).toMatchObject({ status: "error", errorCode: "bad_request" });
    expect(t.controller.requestNames()).toBe(true);
  });

  it("closing the panel abandons the request: its late answer and error change nothing", () => {
    const t = setup(undefined, ["names"]);
    t.controller.requestNames();
    t.controller.closeNames();
    t.receive(frame("t1"));
    t.receive({ type: "error", id: "t1", code: "internal", message: "late" });
    expect(t.controller.getState().names).toMatchObject({ status: "idle", requestId: null, items: null, errorCode: null });
    expect(t.controller.getState().notice).toBeNull();
  });

  describe("with fake timers", () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it("no answer -> timeout error; a late answer still fills the panel", () => {
      const t = setup(undefined, ["names"]);
      t.controller.requestNames();
      vi.advanceTimersByTime(NAMES_TIMEOUT_MS - 1);
      expect(t.controller.getState().names.status).toBe("loading");
      vi.advanceTimersByTime(1);
      expect(t.controller.getState().names).toMatchObject({ status: "error", errorCode: "timeout" });
      t.receive(frame("t1"));
      expect(t.controller.getState().names.status).toBe("ready");
    });

    it("an answer in time or closing the panel cancels the timeout", () => {
      const t = setup(undefined, ["names"]);
      t.controller.requestNames();
      t.receive(frame("t1"));
      vi.advanceTimersByTime(NAMES_TIMEOUT_MS * 2);
      expect(t.controller.getState().names.status).toBe("ready");
      const c = setup(undefined, ["names"]);
      c.controller.requestNames();
      c.controller.closeNames();
      vi.advanceTimersByTime(NAMES_TIMEOUT_MS * 2);
      expect(c.controller.getState().names).toMatchObject({ status: "idle", errorCode: null });
    });
  });
});

describe("scheduled jobs in the settings (docs/19 D11, feature jobs)", () => {
  const item = { jobId: "evening-check", title: "Akşam kontrolü", hint: "h", enabled: false, time: "23:00" };
  const frame = (id: string, canManage = true): ServerMessage => ({ type: "jobs", id, canManage, items: [item] });

  it("nothing is sent without the feature; never asked on welcome", () => {
    const t = setup(undefined, ["names"]);
    expect(t.controller.requestJobs()).toBe(false);
    expect(setup(undefined, ["jobs"]).sentTypes()).not.toContain("jobs_list");
  });

  it("list, then a change with both values; only a real change of a listed job by a device that may", () => {
    const t = setup(undefined, ["jobs"]);
    expect(t.controller.requestJobs()).toBe(true);
    expect(t.controller.requestJobs()).toBe(false);
    t.receive(frame("t1"));
    expect(t.controller.setJob("evening-check", false, "23:00")).toBe(false);
    expect(t.controller.setJob("other", true, "23:00")).toBe(false);
    expect(t.controller.setJob("evening-check", true, "22:30")).toBe(true);
    expect(t.sent).toEqual([
      { type: "jobs_list", id: "t1" },
      { type: "job_set", id: "t2", jobId: "evening-check", enabled: true, time: "22:30" },
    ]);
    t.receive(frame("t2", false));
    expect(t.controller.setJob("evening-check", true, "22:30")).toBe(false);
    t.controller.closeJobs();
    expect(t.controller.getState().jobs).toMatchObject({ status: "ready", requestId: null });
  });

  it("office days are sent only when they changed, and never to a Core that did not list them (T84.1)", () => {
    const office = { time: "07:45", days: [1, 3] };
    const answer = (id: string, o?: typeof office): ServerMessage => ({ type: "jobs", id, canManage: true, items: [{ ...item, ...(o ? { office: o } : {}) }] });
    const t = setup(undefined, ["jobs"]);
    t.controller.requestJobs();
    t.receive(answer("t1", office));
    expect(t.controller.setJob("evening-check", false, "23:00", { time: "07:45", days: [3, 1] })).toBe(false);
    expect(t.controller.setJob("evening-check", true, "23:00", office)).toBe(true);
    t.receive(answer("t2", office));
    expect(t.controller.setJob("evening-check", false, "23:00", { time: "07:45", days: [1, 4] })).toBe(true);
    t.receive(answer("t3"));
    expect(t.controller.setJob("evening-check", false, "23:00", office)).toBe(false);
    expect(t.sent.slice(1)).toEqual([
      { type: "job_set", id: "t2", jobId: "evening-check", enabled: true, time: "23:00" },
      { type: "job_set", id: "t3", jobId: "evening-check", enabled: false, time: "23:00", office: { time: "07:45", days: [1, 4] } },
    ]);
  });
});

describe("health data in the settings (docs/21 D6, feature health)", () => {
  const item = { typeId: "sleep", label: "Uyku", group: "Uyku ve zihin", enabled: true };
  const frame = (id: string, canManage = true): ServerMessage => ({ type: "health", id, canManage, items: [item] });

  it("nothing is sent without the feature; never asked on welcome", () => {
    expect(setup(undefined, ["jobs"]).controller.requestHealth()).toBe(false);
    expect(setup(undefined, ["health"]).sentTypes()).not.toContain("health_list");
  });

  it("one request at a time; only a change of a listed type by a device that may", () => {
    const t = setup(undefined, ["health"]);
    expect(t.controller.requestHealth()).toBe(true);
    expect(t.controller.requestHealth()).toBe(false);
    t.receive(frame("t1"));
    expect(t.controller.setHealth("sleep", true)).toBe(false);
    expect(t.controller.setHealth("other", false)).toBe(false);
    expect(t.controller.deleteHealth("other")).toBe(false);
    expect(t.controller.setHealth("sleep", false)).toBe(true);
    expect(t.controller.deleteHealth("sleep")).toBe(false); // the switch is still on its way
    t.receive(frame("t2"));
    expect(t.controller.deleteHealth("sleep")).toBe(true);
    t.receive(frame("t3", false));
    expect(t.controller.deleteHealth("sleep")).toBe(false);
    expect(t.controller.setHealth("sleep", false)).toBe(false);
    expect(t.sent).toEqual([
      { type: "health_list", id: "t1" },
      { type: "health_set", id: "t2", typeId: "sleep", enabled: false },
      { type: "health_delete", id: "t3", typeId: "sleep" },
    ]);
  });

  it("an unanswered delete is said for its row; a late answer of a closed page changes nothing", () => {
    vi.useFakeTimers();
    try {
      const t = setup(undefined, ["health"]);
      t.controller.requestHealth();
      t.receive(frame("t1"));
      t.controller.deleteHealth("sleep");
      vi.advanceTimersByTime(HEALTH_TIMEOUT_MS);
      expect(t.controller.getState().health).toMatchObject({ status: "error", errorCode: "timeout", errorTypeId: "sleep", acting: null });
      t.controller.requestHealth();
      t.controller.closeHealth();
      t.receive({ type: "error", id: "t3", code: "internal", message: "x" });
      vi.advanceTimersByTime(HEALTH_TIMEOUT_MS * 2);
      expect(t.controller.getState().health).toMatchObject({ status: "ready", errorCode: null });
      expect(t.controller.getState().notice).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("permission buttons on a refused PC command (T93)", () => {
  const refused = (features = ["pc_permission_offer"]) => {
    const t = setup(undefined, features);
    t.controller.setVoiceReplies(false);
    t.controller.sendText("steam'i aç");
    t.receive({ type: "state", state: "thinking" });
    t.receive({ type: "assistant_done", id: "t1", text: "Steam için bu komut izinli değil." });
    t.receive({ type: "pc_permission_offer", id: "t1", offerId: "o1", label: "Steam", action: "open_app" });
    const beforeIdle = t.controller.grantPermission("o1", "once");
    t.receive({ type: "state", state: "idle" });
    t.sent.length = 0;
    const offer = () => t.controller.getState().messages.find((m) => m.key === "t1:assistant")?.permission;
    return { ...t, offer, beforeIdle };
  };

  it("one press sends the offer id and the button, nothing else; a second press sends nothing", () => {
    const t = refused();
    expect(t.beforeIdle).toBe(false); // the refused turn is not over yet
    expect(t.offer()).toEqual({ offerId: "o1", label: "Steam", action: "open_app", state: "open" });
    expect(t.controller.grantPermission("other", "once")).toBe(false);
    expect(t.controller.grantPermission("o1", "always")).toBe(true);
    expect(t.controller.grantPermission("o1", "always")).toBe(false);
    expect(t.controller.grantPermission("o1", "once")).toBe(false);
    expect(t.sent).toEqual([{ type: "pc_permission_grant", id: "t2", offerId: "o1", scope: "always" }]);
    expect(t.offer()).toMatchObject({ state: "sent", grantId: "t2" });
    expect(t.phase()).toBe("thinking");
    t.receive({ type: "state", state: "thinking" });
    t.receive({ type: "pc_permission_offer_closed", offerId: "o1", by: "always" });
    t.receive({ type: "assistant_done", id: "t2", text: "Steam bilgisayarda açıldı." });
    t.receive({ type: "state", state: "idle" });
    expect(t.offer()?.state).toBe("always");
    expect(t.controller.getState().messages.map((m) => m.key)).toEqual(["t1:user", "t1:assistant", "t2:assistant"]);
    expect(t.controller.getState().activeTurn).toBeNull();
    expect(t.controller.grantPermission("o1", "once")).toBe(false);
  });

  it("typed words never press a button, and nothing is sent while another turn runs", () => {
    const t = refused();
    t.controller.sendText("evet");
    expect(t.sentTypes()).toEqual(["user_text"]);
    expect(t.controller.grantPermission("o1", "once")).toBe(false);
    t.receive({ type: "pc_permission_offer_closed", offerId: "o1", by: "dropped" });
    expect(t.offer()).toBeUndefined();
    expect(t.sentTypes()).toEqual(["user_text"]);
  });

  it("not while the user is speaking", async () => {
    const t = refused();
    await t.controller.startTalk();
    expect(t.controller.grantPermission("o1", "once")).toBe(false);
    await t.controller.stopTalk();
    expect(t.controller.grantPermission("o1", "once")).toBe(false);
    expect(t.sentTypes()).toEqual(["audio"]);
  });

  it("stops the refusal that is still being spoken", () => {
    const t = setup(undefined, ["pc_permission_offer"]);
    t.controller.sendText("steam'i aç");
    t.receive({ type: "state", state: "thinking" });
    t.receive({ type: "assistant_done", id: "t1", text: "İzinli değil." });
    t.receive({ type: "pc_permission_offer", id: "t1", offerId: "o1", label: "Steam", action: "open_app" });
    t.receive({ type: "state", state: "idle" });
    t.sent.length = 0;
    expect(t.controller.grantPermission("o1", "once")).toBe(true);
    expect(t.sent).toEqual([
      { type: "cancel", id: "t1" },
      { type: "pc_permission_grant", id: "t2", offerId: "o1", scope: "once" },
    ]);
  });

  it("expired leaves a quiet line; a refusal by the Core or a lost connection takes the buttons away", () => {
    const late = refused();
    late.receive({ type: "pc_permission_offer_closed", offerId: "o1", by: "expired" });
    expect(late.offer()?.state).toBe("expired");
    expect(late.controller.grantPermission("o1", "once")).toBe(false);

    const busy = refused();
    busy.controller.grantPermission("o1", "once");
    busy.receive({ type: "error", id: "t2", code: "busy", message: "" });
    expect(busy.offer()).toBeUndefined();
    expect(busy.controller.getState().activeTurn).toBeNull();

    const cut = refused();
    cut.drop();
    expect(cut.offer()).toBeUndefined();
    // A Core that kept the session offers them again.
    cut.connect(["pc_permission_offer"]);
    cut.receive({ type: "pc_permission_offer", id: "t1", offerId: "o1", label: "Steam", action: "open_app" });
    expect(cut.offer()?.state).toBe("open");
  });

  it("a connection lost before the first frame of the pressed button: the next session is asked for its answer", () => {
    const key = "t2:assistant";
    const cut = () => {
      const t = refused();
      t.controller.grantPermission("o1", "once");
      const answer = () => t.controller.getState().messages.find((m) => m.key === key);
      expect(answer()).toMatchObject({ text: "", pending: true });
      t.drop();
      expect(t.offer()).toBeUndefined();
      t.sent.length = 0;
      t.connect(["pc_permission_offer", "conversation"]);
      const ask = t.sent.find((m) => m.type === "turn_request");
      expect(ask).toMatchObject({ turnId: "t2" });
      return { ...t, answer, askId: ask?.type === "turn_request" ? ask.id : "" };
    };
    const known = cut();
    known.receive({ type: "turn", id: known.askId, turnId: "t2", items: [{ id: "t2", role: "assistant", text: "Steam bilgisayarda açıldı.", ts: 1 }] });
    expect(known.answer()).toMatchObject({ text: "Steam bilgisayarda açıldı.", pending: false });
    expect(known.answer()?.unfinished).toBeUndefined();

    // Not known: the usual mark. An inbox item that names the turn later still brings the answer.
    const lost = cut();
    lost.receive({ type: "turn", id: lost.askId, turnId: "t2", items: [] });
    expect(lost.answer()).toMatchObject({ text: "", unfinished: "lost" });
    lost.sent.length = 0;
    const item: NotificationInfo = { id: "n-1", source: "turn", urgency: "normal", title: "x", body: "", createdAt: "", updatedAt: "", readAt: null, raised: 1, turnId: "t2" };
    lost.receive({ type: "notification", item });
    expect(lost.sent).toMatchObject([{ type: "turn_request", turnId: "t2" }]);
  });

  it("an older Core never offers; an offer for an answer that is not on screen changes nothing", () => {
    expect(refused([]).controller.grantPermission("o1", "once")).toBe(false);
    const t = refused();
    const before = t.controller.getState().messages;
    t.receive({ type: "pc_permission_offer", id: "gone", offerId: "o2", label: "Steam", action: "open_app" });
    expect(t.controller.getState().messages).toEqual(before);
  });
});

describe("speech to text on the phone (T97.1)", () => {
  const card = { type: "confirm_request", requestId: "c1", id: "t1", tool: "lock", summary: "Açılsın mı?", expiresAt: 1 } as const;
  const whisper = (status: "ok" | "down" | "loading" | "disabled", detail?: string): ServerMessage =>
    ({ type: "services", items: [{ name: "whisper-svc", status, ...(detail ? { detail } : {}) }] }) as ServerMessage;

  function phone(status: Parameters<typeof whisper>[0] = "down", detail = "pc_off") {
    const t = setup();
    let result = deferred<string>();
    let started: Deferred<void> | null = null;
    const ended = new Set<() => void>();
    const speech = {
      start: vi.fn(() => started?.promise ?? Promise.resolve()),
      stop: vi.fn(() => result.promise),
      cancel: vi.fn(),
      onEnded: (l: () => void) => {
        ended.add(l);
        return () => ended.delete(l);
      },
    };
    (t.adapter as { deviceSpeech?: unknown }).deviceSpeech = speech;
    t.receive(whisper(status, detail));
    return {
      ...t,
      speech,
      ended,
      notice: () => t.controller.getState().notice?.code,
      capture: () => t.controller.getState().capture,
      says: (text: string) => result.resolve(text),
      fails: (code: ConstructorParameters<typeof PlatformError>[0]) => result.reject(new PlatformError(code)),
      again: () => (result = deferred<string>()),
      holdStart: () => (started = deferred<void>()),
      micUsed: () => t.calls.some((c) => c.startsWith("mic.")),
    };
  }

  it("the recognized text is shown and sent as a normal turn; no audio is recorded", async () => {
    const t = phone();
    await t.controller.startTalk();
    expect(t.capture()).toBe("recording");
    const stopping = t.controller.stopTalk();
    expect(t.capture()).toBe("sending");
    t.says("ışığı kapat");
    await stopping;
    expect(t.sent).toEqual([{ type: "user_text", id: "t1", text: "ışığı kapat", onDevice: true }]);
    expect(t.controller.getState().messages).toMatchObject([{ role: "user", text: "ışığı kapat" }]);
    expect(t.capture()).toBe("off");
    expect(t.micUsed()).toBe(false);
    expect(t.ended.size).toBe(0);
  });

  it("is used only while whisper is not available", async () => {
    for (const [status, detail, onDevice] of [
      ["ok", undefined, false],
      ["ok", "idle", false],
      ["down", "error", false], // pressing retries the model load, as before
      ["disabled", undefined, true], // game mode
      ["loading", undefined, true],
      ["down", "pc_off", true],
    ] as const) {
      const t = phone(status, detail);
      await t.controller.startTalk();
      expect(t.speech.start.mock.calls.length, `${status} ${detail}`).toBe(onDevice ? 1 : 0);
      expect(t.micUsed(), `${status} ${detail}`).toBe(!onDevice);
    }
  });

  it("the end the recognizer decided on sends the text, also when it comes before the start has settled", async () => {
    const t = phone();
    t.says("müziği aç");
    await t.controller.startTalk();
    for (const l of [...t.ended]) l();
    await flush();
    expect(t.sentTypes()).toEqual(["user_text"]);

    const u = phone();
    const start = u.holdStart();
    u.says("müziği aç");
    const talking = u.controller.startTalk();
    for (const l of [...u.ended]) l();
    start.resolve();
    await talking;
    expect(u.sentTypes()).toEqual(["user_text"]);
  });

  it("tells for a moment that an utterance was sent without the user, and only then", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    try {
      const t = phone();
      expect(t.controller.justSentItself()).toBe(false);
      t.says("müziği aç");
      await t.controller.startTalk();
      for (const l of [...t.ended]) l();
      expect(t.controller.justSentItself()).toBe(false); // not sent yet
      await flush();
      expect(t.controller.justSentItself()).toBe(true);
      clock.mockReturnValue(1_001_500);
      expect(t.controller.justSentItself()).toBe(false);
      clock.mockReturnValue(1_000_100);
      expect(t.controller.justSentItself()).toBe(true);
      await t.controller.startTalk();
      expect(t.controller.justSentItself()).toBe(false); // a new utterance: its own failure may be retried at once

      const byUser = phone();
      byUser.says("müziği aç");
      await byUser.controller.startTalk();
      await byUser.controller.stopTalk();
      expect(byUser.sentTypes()).toEqual(["user_text"]);
      expect(byUser.controller.justSentItself()).toBe(false);

      const nothing = phone();
      nothing.fails("no_speech");
      await nothing.controller.startTalk();
      for (const l of [...nothing.ended]) l();
      await flush();
      expect(nothing.controller.justSentItself()).toBe(false); // the user may try again at once
    } finally {
      clock.mockRestore();
    }
  });

  it("with a card open it does not listen: only the buttons answer", async () => {
    const t = phone();
    t.controller.sendText("kilidi aç");
    t.receive(card);
    await t.controller.startTalk();
    expect(t.speech.start).not.toHaveBeenCalled();
    expect(t.notice()).toBe("confirm_buttons");
    expect(t.sentTypes()).toEqual(["user_text"]);
    expect(t.controller.getState().confirms).toHaveLength(1);
  });

  it("an 'evet' said while a card opened is dropped, before and after the release, and not sent once it is gone", async () => {
    const before = phone();
    await before.controller.startTalk();
    before.receive(card);
    await before.controller.stopTalk();
    expect(before.speech.stop).not.toHaveBeenCalled();
    expect(before.speech.cancel).toHaveBeenCalled();
    expect(before.notice()).toBe("confirm_buttons");
    before.receive({ type: "confirm_resolved", requestId: "c1", approved: false, by: "timeout" });
    before.says("evet");
    await flush();
    expect(before.sent).toEqual([]);

    const starting = phone();
    const start = starting.holdStart();
    const talking = starting.controller.startTalk();
    starting.receive(card);
    await starting.controller.stopTalk(); // released while it still starts
    starting.receive({ type: "confirm_resolved", requestId: "c1", approved: false, by: "timeout" });
    start.resolve();
    starting.says("evet");
    await talking;
    expect(starting.sent).toEqual([]);
    expect(starting.notice()).toBe("confirm_buttons");

    const after = phone();
    await after.controller.startTalk();
    const stopping = after.controller.stopTalk();
    after.receive(card);
    after.says("evet");
    await stopping;
    expect(after.sent).toEqual([]);
    expect(after.notice()).toBe("confirm_buttons");
  });

  it("a card that opened and closed again during the capture drops the words too; the next capture is sent", async () => {
    const closed = { type: "confirm_resolved", requestId: "c1", approved: false, by: "timeout" } as const;
    const t = phone();
    await t.controller.startTalk();
    t.receive(card);
    t.receive(closed);
    t.says("evet");
    await t.controller.stopTalk();
    await flush();
    expect(t.sent).toEqual([]);
    expect(t.notice()).toBe("confirm_buttons");
    expect(t.capture()).toBe("off");
    expect(t.ended.size).toBe(0);

    t.again();
    await t.controller.startTalk();
    t.says("ışığı kapat");
    await t.controller.stopTalk();
    expect(t.sent).toMatchObject([{ type: "user_text", text: "ışığı kapat" }]);
  });

  it("a card that opened and closed again during the wait for the result drops the words too", async () => {
    const t = phone();
    await t.controller.startTalk();
    const stopping = t.controller.stopTalk();
    expect(t.capture()).toBe("sending");
    t.receive(card);
    t.receive({ type: "confirm_resolved", requestId: "c1", approved: false, by: "timeout" });
    t.says("evet");
    await stopping;
    expect(t.sent).toEqual([]);
    expect(t.notice()).toBe("confirm_buttons");
    expect(t.capture()).toBe("off");
    expect(t.ended.size).toBe(0);
  });

  it("whisper coming back meanwhile does not change the running capture; the next one uses it", async () => {
    const t = phone();
    await t.controller.startTalk();
    t.receive(whisper("ok"));
    const stopping = t.controller.stopTalk();
    t.says("ışığı kapat");
    await stopping;
    expect(t.sentTypes()).toEqual(["user_text"]);
    expect(t.micUsed()).toBe(false);
    await t.controller.startTalk();
    expect(t.calls).toContain("mic.start");
    expect(t.speech.start).toHaveBeenCalledTimes(1);
  });

  it("a cancelled capture sends nothing, whatever comes later", async () => {
    const t = phone();
    await t.controller.startTalk();
    const stopping = t.controller.stopTalk();
    t.controller.cancelTalk();
    t.says("ışığı kapat");
    await stopping;
    expect(t.speech.cancel).toHaveBeenCalledTimes(1);
    expect(t.sent).toEqual([]);
    expect(t.capture()).toBe("off");

    const u = phone();
    const start = u.holdStart();
    const talking = u.controller.startTalk();
    u.controller.cancelTalk();
    start.resolve();
    await talking;
    expect(u.speech.cancel).toHaveBeenCalled();
    expect(u.micUsed()).toBe(false);
    expect(u.ended.size).toBe(0);
  });

  it("every failure is a clear message, and nothing else is tried", async () => {
    for (const [code, notice] of [
      ["permission_denied", "speech_permission_denied"],
      ["not_supported", "speech_not_supported"],
      ["language_unavailable", "speech_language_unavailable"],
      ["busy", "speech_busy"],
      ["no_speech", "speech_no_speech"],
      ["capture_aborted", "speech_capture_aborted"],
      ["recognizer_failed", "speech_failed"],
      ["timeout", "speech_failed"],
      ["unknown", "speech_failed"],
    ] as const) {
      const start = phone();
      start.speech.start.mockRejectedValueOnce(new PlatformError(code));
      await start.controller.startTalk();
      const stop = phone();
      await stop.controller.startTalk();
      stop.fails(code);
      await stop.controller.stopTalk();
      for (const t of [start, stop]) {
        expect(t.notice()).toBe(notice);
        expect(noticeMessage({ code: notice })).not.toContain("Beklenmeyen");
        expect(t.capture()).toBe("off");
        expect(t.sent).toEqual([]);
        expect(t.micUsed()).toBe(false);
        expect(t.ended.size).toBe(0);
      }
    }
  });
});
