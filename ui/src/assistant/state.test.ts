import { describe, expect, it } from "vitest";
import { noticeText, timeLocativeSuffix, usageLimitText } from "../ui/strings.ts";
import type { DevItem, ServerMessage, ServiceHealth } from "../protocol/types.ts";
import {
  bargeInTarget,
  canStop,
  currentConfirm,
  derivePhase,
  devAvailable,
  devBadgeCount,
  devItemActions,
  hasFeature,
  initialState,
  memoryAvailable,
  namesAvailable,
  pcBand,
  pcBandOffersWake,
  pcWakeOffered,
  reducer,
  rehearsalBand,
  devCoreBand,
  devLinkDownBand,
  shouldPlaySpeech,
  versionBaseBand,
  type Action,
  type AssistantState,
} from "./state.ts";

const connected: AssistantState = reducer(initialState, { type: "status", ev: { status: "connected", attempt: 0 } });

const run = (actions: Action[], from: AssistantState = connected) => actions.reduce(reducer, from);
const srv = (msg: ServerMessage): Action => ({ type: "server", msg });

describe("turn handover: a turn this side does not know", () => {
  const delta = (id: string): Action => srv({ type: "assistant_delta", id, text: "" });

  it("becomes the active turn while the Core is not idle, and ends with idle", () => {
    const s = run([srv({ type: "state", state: "thinking" }), delta("old")]);
    expect(s.activeTurn).toEqual({ id: "old", seen: true });
    expect(canStop(s)).toBe(true);
    expect(run([srv({ type: "assistant_done", id: "old", text: "x" }), srv({ type: "state", state: "idle" })], s).activeTurn).toBeNull();
  });

  it("is not adopted while the Core is idle (a held answer), when cancelled here, or over another active turn", () => {
    expect(run([srv({ type: "assistant_done", id: "old", text: "x" })]).activeTurn).toBeNull();
    const cancelled = run([{ type: "barge_in", turnId: "old" }, srv({ type: "state", state: "thinking" })]);
    expect(run([delta("old"), srv({ type: "transcript", id: "old", text: "x" })], cancelled).activeTurn).toBeNull();
    const own = run([{ type: "user_text_sent", id: "t1", text: "x" }, srv({ type: "state", state: "thinking" }), delta("old")]);
    expect(own.activeTurn?.id).toBe("t1");
  });

  it("a waiting message named again behind an idle can be stopped", () => {
    const idle = srv({ type: "state", state: "idle" });
    const named = (...ids: string[]) => [srv({ type: "state", state: "thinking" }), ...ids.map(delta)];
    // The stopped turn ends while the message that replaced it still waits.
    expect(bargeInTarget(run([...named("t2"), idle, ...named("t2")]))).toBe("t2");
    // The first of two utterances ends without a turn.
    const failed = srv({ type: "error", id: "a1", code: "bad_request", message: "no speech recognized" });
    const s = run([...named("a1", "a2"), failed, idle, ...named("a2")]);
    expect(bargeInTarget(s)).toBe("a2");
    expect(canStop(s)).toBe(true);
    expect(canStop(run([idle], s))).toBe(false);
  });
});

describe("derivePhase — five visible states", () => {
  it("idle by default", () => {
    expect(derivePhase(connected)).toBe("idle");
  });

  it("listening while the mic is starting or recording", () => {
    expect(derivePhase(run([{ type: "capture", state: "starting" }]))).toBe("listening");
    expect(derivePhase(run([{ type: "capture", state: "recording" }]))).toBe("listening");
  });

  it("thinking from the Core state, an unanswered turn, a pending clip or an encoding utterance", () => {
    expect(derivePhase(run([srv({ type: "state", state: "thinking" })]))).toBe("thinking");
    expect(derivePhase(run([{ type: "user_text_sent", id: "t1", text: "x" }]))).toBe("thinking");
    expect(derivePhase(run([{ type: "speech_requested", id: "t1" }]))).toBe("thinking");
    expect(derivePhase(run([{ type: "capture", state: "sending" }]))).toBe("thinking");
  });

  it("speaking while a reply plays", () => {
    expect(derivePhase(run([{ type: "playback_started", id: "t1" }]))).toBe("speaking");
  });

  it("awaiting_confirm from the Core state or a pending confirm card", () => {
    expect(derivePhase(run([srv({ type: "state", state: "awaiting_confirm" })]))).toBe("awaiting_confirm");
    expect(
      derivePhase(
        run([srv({ type: "confirm_request", requestId: "c1", id: "t1", tool: "lock", summary: "s", expiresAt: 1 })]),
      ),
    ).toBe("awaiting_confirm");
  });

  it("listening wins over awaiting_confirm (answering by voice)", () => {
    const s = run([
      srv({ type: "confirm_request", requestId: "c1", id: "t1", tool: "lock", summary: "s", expiresAt: 1 }),
      { type: "capture", state: "recording" },
    ]);
    expect(derivePhase(s)).toBe("listening");
  });

  it("all five phases are distinct outcomes", () => {
    const phases = new Set([
      derivePhase(connected),
      derivePhase(run([{ type: "capture", state: "recording" }])),
      derivePhase(run([srv({ type: "state", state: "thinking" })])),
      derivePhase(run([{ type: "playback_started", id: "t" }])),
      derivePhase(run([srv({ type: "state", state: "awaiting_confirm" })])),
    ]);
    expect(phases.size).toBe(5);
  });
});

describe("turn lifecycle", () => {
  it("streams deltas into one assistant message and finalises on done", () => {
    const s = run([
      { type: "user_text_sent", id: "t1", text: "selam" },
      srv({ type: "state", state: "thinking" }),
      srv({ type: "assistant_delta", id: "t1", text: "Mer" }),
      srv({ type: "assistant_delta", id: "t1", text: "haba" }),
    ]);
    const a = s.messages.find((m) => m.key === "t1:assistant");
    expect(a).toMatchObject({ text: "Merhaba", pending: true });
    const done = run([srv({ type: "assistant_done", id: "t1", text: "Merhaba!" }), srv({ type: "state", state: "idle" })], s);
    expect(done.messages.find((m) => m.key === "t1:assistant")).toMatchObject({ text: "Merhaba!", pending: false });
    expect(done.messages.find((m) => m.key === "t1:user")?.text).toBe("selam");
    expect(done.activeTurn).toBeNull();
    expect(derivePhase(done)).toBe("idle");
  });

  it("fills the user bubble from the transcript of an audio turn", () => {
    const s = run([{ type: "audio_sent", id: "t2" }]);
    expect(s.messages[0]).toMatchObject({ key: "t2:user", text: "", pending: true });
    expect(s.capture).toBe("off");
    const t = run([srv({ type: "transcript", id: "t2", text: "ışığı aç" })], s);
    expect(t.messages[0]).toMatchObject({ text: "ışığı aç", pending: false });
  });

  it("a state:idle that arrives before any activity for the new turn does not end it", () => {
    // barge-in: cancel(t1) then audio(t2); the Core's idle for t1 arrives after t2 was sent
    const s = run([{ type: "audio_sent", id: "t2" }, srv({ type: "state", state: "idle" })]);
    expect(s.activeTurn?.id).toBe("t2");
    expect(derivePhase(s)).toBe("thinking");
    const after = run([srv({ type: "transcript", id: "t2", text: "x" }), srv({ type: "state", state: "idle" })], s);
    expect(after.activeTurn).toBeNull();
  });

  it("records tool status on the assistant message, replacing older status of the same tool", () => {
    const s = run([
      srv({ type: "tool", id: "t1", name: "light.on", status: "started" }),
      srv({ type: "tool", id: "t1", name: "light.on", status: "done" }),
    ]);
    expect(s.messages[0].tools).toEqual([{ name: "light.on", status: "done" }]);
  });

  it("an error with a turn id ends that turn and marks its pending messages", () => {
    const s = run([
      { type: "audio_sent", id: "t3" },
      srv({ type: "error", id: "t3", code: "stt_unavailable", message: "down" }),
    ]);
    expect(s.activeTurn).toBeNull();
    expect(s.notice).toEqual({ code: "stt_unavailable", message: "down", turnId: "t3" });
    expect(s.messages[0]).toMatchObject({ pending: false, failed: true });
    expect(derivePhase(s)).toBe("idle");
  });

  it("tts_unavailable clears the pending speech request", () => {
    const s = run([{ type: "speech_requested", id: "t1" }, srv({ type: "error", id: "t1", code: "tts_unavailable", message: "" })]);
    expect(s.awaitingSpeech).toBeNull();
    expect(derivePhase(s)).toBe("idle");
  });

  it("history replaces the list", () => {
    const s = run([srv({ type: "history", items: [{ id: "h", role: "assistant", text: "x", ts: 5 }] })]);
    expect(s.historyLoaded).toBe(true);
    expect(s.history).toHaveLength(1);
  });

  it("losing the connection clears server-side work in flight", () => {
    const s = run([
      { type: "user_text_sent", id: "t1", text: "x" },
      srv({ type: "confirm_request", requestId: "c1", id: "t1", tool: "lock", summary: "s", expiresAt: 1 }),
      { type: "speech_requested", id: "t0" },
      { type: "status", ev: { status: "reconnecting", attempt: 1, retryInMs: 1000 } },
    ]);
    expect(s.confirms).toEqual([]);
    expect(s.activeTurn).toBeNull();
    expect(s.awaitingSpeech).toBeNull();
    expect(derivePhase(s)).toBe("idle");
  });
});

describe("connectedOnce (T44)", () => {
  const st = (status: "connecting" | "connected" | "reconnecting" | "closed"): Action => ({ type: "status", ev: { status, attempt: 1 } });

  it("stays false while no attempt has reached a welcome", () => {
    const s = run([st("connecting"), st("reconnecting"), st("connecting"), st("reconnecting")], initialState);
    expect(s.connectedOnce).toBe(false);
  });

  it("is set by the first welcome and survives later drops", () => {
    const s = run([st("connecting"), st("connected"), st("reconnecting"), st("connecting")], initialState);
    expect(s.connectedOnce).toBe(true);
  });

  it("is reset when the client stops (another address or token)", () => {
    const s = run([st("connected"), st("reconnecting"), st("closed"), st("connecting"), st("reconnecting")], initialState);
    expect(s.connectedOnce).toBe(false);
  });
});

describe("confirm flow", () => {
  const request = srv({
    type: "confirm_request",
    requestId: "c1",
    id: "t1",
    tool: "lock.unlock",
    summary: "Ön kapı açılsın mı?",
    expiresAt: 123,
  });

  it("stores the request, marks a button answer as responding, closes on confirm_resolved", () => {
    let s = run([request]);
    expect(s.confirms[0]).toMatchObject({ requestId: "c1", tool: "lock.unlock", responding: false });
    s = run([{ type: "confirm_sent", requestId: "c1" }], s);
    expect(s.confirms[0]?.responding).toBe(true);
    s = run([srv({ type: "confirm_resolved", requestId: "c1", approved: true, by: "button" })], s);
    expect(s.confirms).toEqual([]);
    expect(s.lastResolved).toEqual({ requestId: "c1", approved: true, by: "button" });
  });

  it("closes the card when answered by voice", () => {
    const s = run([request, srv({ type: "confirm_resolved", requestId: "c1", approved: false, by: "voice" })]);
    expect(s.confirms).toEqual([]);
    expect(s.lastResolved?.by).toBe("voice");
  });

  it("closes the card on timeout", () => {
    const s = run([request, srv({ type: "confirm_resolved", requestId: "c1", approved: false, by: "timeout" })]);
    expect(s.confirms).toEqual([]);
  });

  it("ignores a confirm_resolved for another request", () => {
    const s = run([request, srv({ type: "confirm_resolved", requestId: "other", approved: true, by: "button" })]);
    expect(s.confirms[0]?.requestId).toBe("c1");
  });

  it("drops a confirm_request for a turn the user already cancelled", () => {
    const s = run([
      { type: "user_text_sent", id: "t1", text: "kilidi aç" },
      { type: "barge_in", turnId: "t1" },
      request,
      srv({ type: "confirm_resolved", requestId: "c1", approved: false, by: "button" }),
    ]);
    expect(s.confirms).toEqual([]);
    expect(s.lastResolved).toBeNull();
    expect(derivePhase(s)).toBe("idle");
  });

  it("is not a barge-in target (the user may be answering by voice)", () => {
    const s = run([{ type: "user_text_sent", id: "t1", text: "kilidi aç" }, request]);
    expect(bargeInTarget(s)).toBeNull();
  });

  it("hides the stop button while a confirm is pending (also before its confirm_request arrives)", () => {
    const thinking = run([{ type: "user_text_sent", id: "t1", text: "kilidi aç" }, srv({ type: "state", state: "thinking" })]);
    expect(canStop(thinking)).toBe(true);
    expect(canStop(run([srv({ type: "state", state: "awaiting_confirm" })], thinking))).toBe(false);
    expect(canStop(run([request], thinking))).toBe(false);
    expect(canStop(run([request, { type: "confirm_sent", requestId: "c1" }], thinking))).toBe(false);
  });
});

describe("stop button (canStop)", () => {
  it("shown while speaking or while a turn is running; hidden when idle, recording, or encoding with nothing to stop", () => {
    expect(canStop(connected)).toBe(false);
    expect(canStop(run([{ type: "user_text_sent", id: "t1", text: "x" }]))).toBe(true);
    expect(canStop(run([{ type: "playback_started", id: "t1" }]))).toBe(true);
    expect(canStop(run([{ type: "user_text_sent", id: "t1", text: "x" }, { type: "capture", state: "recording" }]))).toBe(false);
    expect(canStop(run([{ type: "capture", state: "sending" }]))).toBe(false);
  });
});

describe("incompatible protocol (close 4400)", () => {
  it("drops the id-less bad_request notice that precedes it; only the banner remains", () => {
    const s = run(
      [
        srv({ type: "error", code: "bad_request", message: "Desteklenmeyen protokol sürümü" }),
        { type: "status", ev: { status: "incompatible", attempt: 0 } },
      ],
      initialState,
    );
    expect(s.connection.status).toBe("incompatible");
    expect(s.notice).toBeNull();
  });

  it("keeps a turn-scoped notice (not about the handshake)", () => {
    const s = run([
      srv({ type: "error", id: "t1", code: "model_error", message: "x" }),
      { type: "status", ev: { status: "incompatible", attempt: 0 } },
    ]);
    expect(s.notice?.code).toBe("model_error");
  });
});

describe("barge-in", () => {
  it("targets the playing turn, then a pending clip, then the active turn", () => {
    expect(bargeInTarget(run([{ type: "playback_started", id: "p" }]))).toBe("p");
    expect(bargeInTarget(run([{ type: "speech_requested", id: "s" }]))).toBe("s");
    expect(bargeInTarget(run([{ type: "user_text_sent", id: "a", text: "x" }]))).toBe("a");
    expect(bargeInTarget(connected)).toBeNull();
  });

  it("stops speaking, drops late deltas/done and refuses late speech for the cancelled turn", () => {
    let s = run([
      { type: "user_text_sent", id: "t1", text: "uzun anlat" },
      srv({ type: "assistant_delta", id: "t1", text: "Bir " }),
      { type: "barge_in", turnId: "t1" },
    ]);
    expect(s.activeTurn).toBeNull();
    expect(s.messages.find((m) => m.key === "t1:assistant")).toMatchObject({ cancelled: true, pending: false });
    s = run([srv({ type: "assistant_delta", id: "t1", text: "iki" }), srv({ type: "assistant_done", id: "t1", text: "Bir iki" })], s);
    expect(s.messages.find((m) => m.key === "t1:assistant")?.text).toBe("Bir ");
    expect(shouldPlaySpeech(s, "t1")).toBe(false);
  });

  it("clears speaking immediately", () => {
    const s = run([{ type: "playback_started", id: "t1" }, { type: "barge_in", turnId: "t1" }]);
    expect(s.playing).toBeNull();
    expect(derivePhase(s)).toBe("idle");
  });

  it("only plays speech that was requested", () => {
    const s = run([{ type: "speech_requested", id: "t1" }]);
    expect(shouldPlaySpeech(s, "t1")).toBe(true);
    expect(shouldPlaySpeech(s, "t9")).toBe(false);
  });
});

describe("several confirms, voice answers", () => {
  const req = (requestId: string, id = "t1") =>
    srv({ type: "confirm_request", requestId, id, tool: "lock", summary: requestId, expiresAt: 1 });

  it("shows the oldest pending confirm; the next one appears when it resolves", () => {
    let s = run([req("c1"), req("c2")]);
    expect(currentConfirm(s)?.requestId).toBe("c1");
    s = run([srv({ type: "confirm_resolved", requestId: "c1", approved: true, by: "voice" })], s);
    expect(currentConfirm(s)?.requestId).toBe("c2");
    expect(derivePhase(s)).toBe("awaiting_confirm");
  });

  it("an utterance during a confirm is a voice answer, not a new active turn", () => {
    let s = run([{ type: "user_text_sent", id: "t1", text: "kilidi aç" }, req("c1"), { type: "audio_sent", id: "t2" }]);
    expect(s.voiceAnswer).toBe("t2");
    expect(s.activeTurn?.id).toBe("t1");
    s = run([srv({ type: "transcript", id: "t2", text: "evet" })], s);
    expect(s.activeTurn?.id).toBe("t1");
    expect(s.voiceAnswer).toBe("t2");
    s = run([srv({ type: "confirm_resolved", requestId: "c1", approved: true, by: "voice" })], s);
    expect(s.voiceAnswer).toBeNull();
    expect(s.confirms).toEqual([]);
    expect(s.activeTurn?.id).toBe("t1");
  });

  it("busy for a voice answer keeps the confirm and asks for yes/no", () => {
    const s = run([
      { type: "user_text_sent", id: "t1", text: "kilidi aç" },
      req("c1"),
      { type: "audio_sent", id: "t2" },
      srv({ type: "transcript", id: "t2", text: "bilmem" }),
      srv({ type: "error", id: "t2", code: "busy", message: "" }),
    ]);
    expect(s.notice?.code).toBe("not_an_answer");
    expect(s.voiceAnswer).toBeNull();
    expect(s.activeTurn?.id).toBe("t1");
    expect(currentConfirm(s)?.requestId).toBe("c1");
  });

  it("a voice answer that the Core turned into a new turn becomes the active turn", () => {
    const s = run([
      req("c1"),
      { type: "audio_sent", id: "t2" },
      srv({ type: "confirm_resolved", requestId: "c1", approved: false, by: "timeout" }),
      srv({ type: "state", state: "idle" }),
      srv({ type: "assistant_delta", id: "t2", text: "Tamam" }),
    ]);
    expect(s.voiceAnswer).toBeNull();
    expect(s.activeTurn).toEqual({ id: "t2", seen: true });
  });
});

describe("voice answer turned into a new turn", () => {
  it("is owned as soon as the Core reports thinking for it", () => {
    const s = run([
      { type: "user_text_sent", id: "t1", text: "kilidi aç" },
      srv({ type: "state", state: "thinking" }),
      srv({ type: "confirm_request", requestId: "c1", id: "t1", tool: "lock", summary: "s", expiresAt: 1 }),
      { type: "audio_sent", id: "t2" },
      srv({ type: "confirm_resolved", requestId: "c1", approved: false, by: "timeout" }),
      srv({ type: "assistant_done", id: "t1", text: "Yapmadım." }),
      srv({ type: "state", state: "idle" }),
      srv({ type: "transcript", id: "t2", text: "evet" }),
      srv({ type: "state", state: "thinking" }),
    ]);
    expect(s.activeTurn).toEqual({ id: "t2", seen: true });
    expect(s.voiceAnswer).toBeNull();
    expect(bargeInTarget(s)).toBe("t2");
  });
});

describe("queued turns", () => {
  it("a queued turn is not active until it is actually sent", () => {
    let s = run([{ type: "user_text_sent", id: "t2", text: "x", queued: true }]);
    expect(s.queuedTurn).toBe("t2");
    expect(s.activeTurn).toBeNull();
    expect(derivePhase(s)).toBe("thinking");
    s = run([{ type: "queued_turn_sent", id: "t2" }], s);
    expect(s.queuedTurn).toBeNull();
    expect(s.activeTurn).toEqual({ id: "t2", seen: false });
  });

  it("a dropped or disconnected queued turn is marked failed", () => {
    const dropped = run([{ type: "user_text_sent", id: "t2", text: "x", queued: true }, { type: "queued_turn_dropped", id: "t2" }]);
    expect(dropped.messages[0]).toMatchObject({ failed: true, pending: false });
    const lost = run([
      { type: "user_text_sent", id: "t3", text: "y", queued: true },
      { type: "status", ev: { status: "reconnecting", attempt: 1, retryInMs: 500 } },
    ]);
    expect(lost.queuedTurn).toBeNull();
    expect(lost.messages[0]).toMatchObject({ failed: true });
  });

  it("barge-in on a queued turn drops it and marks it cancelled", () => {
    const s = run([{ type: "user_text_sent", id: "t2", text: "x", queued: true }]);
    expect(bargeInTarget(s)).toBe("t2");
    const after = run([{ type: "barge_in", turnId: "t2" }], s);
    expect(after.queuedTurn).toBeNull();
    expect(after.messages[0]).toMatchObject({ cancelled: true });
    expect(derivePhase(after)).toBe("idle");
  });
});

describe("service health", () => {
  const items: ServiceHealth[] = [
    { name: "whisper-svc", status: "down", checkedAt: 1, detail: "timeout" },
    { name: "tts-svc", status: "ok", checkedAt: 1 },
  ];

  it("starts empty and stores the latest services frame", () => {
    expect(connected.services).toEqual([]);
    const s = run([srv({ type: "services", items: [...items] })]);
    expect(s.services).toEqual(items);
    const s2 = run([srv({ type: "services", items: [{ name: "whisper-svc", status: "ok", checkedAt: 2 }] })], s);
    expect(s2.services).toEqual([{ name: "whisper-svc", status: "ok", checkedAt: 2 }]);
  });

  it("is cleared by a new welcome (the Core resends its list)", () => {
    const s = run([
      srv({ type: "services", items: [...items] }),
      srv({ type: "welcome", protocol: 1, sessionId: "s2", device: "d" }),
    ]);
    expect(s.services).toEqual([]);
  });

  it("does not touch the turn or the phase", () => {
    const s = run([{ type: "user_text_sent", id: "t1", text: "selam" }, srv({ type: "services", items: [...items] })]);
    expect(derivePhase(s)).toBe("thinking");
  });
});

describe("protocol additions (features, speech_chunk, memory, usage_limit)", () => {
  const welcome = (features?: string[]): ServerMessage =>
    features
      ? { type: "welcome", protocol: 1, sessionId: "s", device: "d", features }
      : { type: "welcome", protocol: 1, sessionId: "s", device: "d" };

  it("welcome stores the Core's features; an older Core has none", () => {
    const s = run([srv(welcome(["speech_stream", "x"]))]);
    expect(hasFeature(s, "speech_stream")).toBe(true);
    expect(hasFeature(s, "memory")).toBe(false);
    const older = run([srv(welcome())], s);
    expect(older.features).toEqual([]);
    expect(hasFeature(older, "speech_stream")).toBe(false);
  });

  it("speech_chunk frames and unrequested memory frames do not change the state", () => {
    const s = run([{ type: "user_text_sent", id: "t1", text: "x" }]);
    expect(run([srv({ type: "speech_chunk", id: "t1", seq: 0, final: false, mime: "audio/wav", data: "A" })], s)).toBe(s);
    expect(
      run([srv({ type: "memory", id: "m1", brief: { chars: 0, budget: 800, entries: [] }, topics: [], warnings: [] })], s),
    ).toBe(s);
  });

  it("usage_limit: notice with retryAt; the turn ends like other turn errors", () => {
    const s = run([
      { type: "user_text_sent", id: "t1", text: "x" },
      srv({ type: "error", id: "t1", code: "usage_limit", message: "limit", retryAt: 1767340800000 }),
    ]);
    expect(s.notice).toEqual({ code: "usage_limit", message: "limit", turnId: "t1", retryAt: 1767340800000 });
    expect(s.activeTurn).toBeNull();
    expect(derivePhase(s)).toBe("idle");
    const noTime = run([srv({ type: "error", id: "t2", code: "usage_limit", message: "limit" })]);
    expect(noTime.notice).toEqual({ code: "usage_limit", message: "limit", turnId: "t2" });
  });

  it("tts_unavailable for a running turn only shows a notice (streamed speech failed, the text goes on)", () => {
    const s = run([
      { type: "user_text_sent", id: "t1", text: "x" },
      srv({ type: "state", state: "thinking" }),
      srv({ type: "assistant_delta", id: "t1", text: "Bir" }),
      srv({ type: "error", id: "t1", code: "tts_unavailable", message: "down" }),
    ]);
    expect(s.notice).toEqual({ code: "tts_unavailable", message: "down", turnId: "t1" });
    expect(s.activeTurn?.id).toBe("t1");
    expect(s.messages.find((m) => m.key === "t1:assistant")).toMatchObject({ pending: true });
  });
});

describe("usage_limit text", () => {
  const at = (h: number, m: number, dayOffset = 0) => new Date(2026, 9, 28 + dayOffset, h, m).getTime();
  const now = at(10, 0);

  it("shows the reset time with the right suffix", () => {
    expect(usageLimitText(at(14, 30), now)).toBe("Kullanım limitine ulaşıldı; 14:30'da sıfırlanır.");
    expect(usageLimitText(at(14, 0), now)).toBe("Kullanım limitine ulaşıldı; 14:00'te sıfırlanır.");
    expect(noticeText("usage_limit", "limit", at(12, 5), now)).toBe("Kullanım limitine ulaşıldı; 12:05'te sıfırlanır.");
  });

  it("adds the date when the reset is not today", () => {
    expect(usageLimitText(at(9, 0, 2), now)).toBe("Kullanım limitine ulaşıldı; 30 Ekim 09:00'da sıfırlanır.");
  });

  it("without a usable future time only the fixed text", () => {
    const base = "Kullanım limitine ulaşıldı.";
    expect(usageLimitText(undefined, now)).toBe(base);
    expect(usageLimitText(at(9, 0), now)).toBe(base);
    expect(usageLimitText(Number.NaN, now)).toBe(base);
    expect(noticeText("usage_limit", "raw sdk text")).toBe(base);
  });

  it.each([
    [0, 0, "'da"],
    [1, 0, "'de"],
    [3, 0, "'te"],
    [6, 0, "'da"],
    [9, 0, "'da"],
    [10, 0, "'da"],
    [12, 0, "'de"],
    [13, 0, "'te"],
    [20, 0, "'de"],
    [8, 10, "'da"],
    [8, 20, "'de"],
    [8, 30, "'da"],
    [8, 40, "'ta"],
    [8, 50, "'de"],
    [8, 45, "'te"],
    [8, 59, "'da"],
  ])("%i:%i -> %s", (h, m, suffix) => {
    expect(timeLocativeSuffix(h, m)).toBe(suffix);
  });
});

describe("memory panel (M8)", () => {
  const welcome = (features?: string[]): ServerMessage =>
    features
      ? { type: "welcome", protocol: 1, sessionId: "s", device: "d", features }
      : { type: "welcome", protocol: 1, sessionId: "s", device: "d" };
  const frame = (id: string, entries = [{ id: "m-1", text: "Adı Rıdvan." }]): ServerMessage => ({
    type: "memory",
    id,
    brief: { chars: 11, budget: 800, entries },
    topics: [{ topic: "ev", title: "Ev", chars: 5, entries: [{ id: "m-2", text: "Salon" }] }],
    warnings: [{ code: "memory_full" }],
  });

  it("is available only while connected to a Core with the memory feature", () => {
    expect(memoryAvailable(run([srv(welcome(["memory"]))]))).toBe(true);
    expect(memoryAvailable(run([srv(welcome(["speech_stream"]))]))).toBe(false);
    expect(memoryAvailable(run([srv(welcome())]))).toBe(false);
    const dropped = run([srv(welcome(["memory"])), { type: "status", ev: { status: "reconnecting", attempt: 1 } }]);
    expect(memoryAvailable(dropped)).toBe(false);
  });

  it("list: loading, then the answer to that request", () => {
    const s = run([{ type: "memory_requested", id: "m1" }]);
    expect(s.memory).toMatchObject({ status: "loading", requestId: "m1", deleting: null });
    expect(run([srv(frame("other"))], s).memory.status).toBe("loading");
    const ready = run([srv(frame("m1"))], s);
    expect(ready.memory.status).toBe("ready");
    expect(ready.memory.contents?.brief.entries).toEqual([{ id: "m-1", text: "Adı Rıdvan." }]);
    expect(ready.memory.contents?.topics[0].title).toBe("Ev");
    expect(ready.memory.contents?.warnings).toEqual([{ code: "memory_full" }]);
  });

  it("delete: remembers the entry being deleted; the answer replaces the list", () => {
    const s = run([{ type: "memory_requested", id: "m1" }, srv(frame("m1")), { type: "memory_requested", id: "m2", entryId: "m-1" }]);
    expect(s.memory).toMatchObject({ status: "loading", deleting: "m-1" });
    expect(s.memory.contents?.brief.entries).toHaveLength(1); // kept while deleting
    const done = run([srv(frame("m2", []))], s);
    expect(done.memory).toMatchObject({ status: "ready", deleting: null });
    expect(done.memory.contents?.brief.entries).toEqual([]);
  });

  it("an error for the request stays in the panel (no chat notice) and keeps the contents", () => {
    const s = run([
      { type: "memory_requested", id: "m1" },
      srv(frame("m1")),
      { type: "memory_requested", id: "m2", entryId: "nope" },
      srv({ type: "error", id: "m2", code: "bad_request", message: "unknown entryId" }),
    ]);
    expect(s.notice).toBeNull();
    expect(s.memory).toMatchObject({ status: "error", deleting: null, errorCode: "bad_request", errorMessage: "unknown entryId" });
    expect(s.memory.contents?.brief.entries).toHaveLength(1);
  });

  it("memory_closed: the request becomes stale; its answer and error are dropped; ready contents stay", () => {
    const idle = run([{ type: "memory_closed" }]);
    expect(idle).toBe(run([])); // nothing asked yet: no change
    const s = run([{ type: "memory_requested", id: "m1" }, srv(frame("m1")), { type: "memory_requested", id: "m2", entryId: "m-1" }, { type: "memory_closed" }]);
    expect(s.memory).toMatchObject({ status: "ready", requestId: null, deleting: null, staleIds: ["m1", "m2"] });
    const late = run([srv(frame("m2", [])), srv({ type: "error", id: "m2", code: "internal", message: "x" })], s);
    expect(late.notice).toBeNull();
    expect(late.memory).toEqual(s.memory);
    const empty = run([{ type: "memory_requested", id: "m1" }, { type: "memory_closed" }]);
    expect(empty.memory).toMatchObject({ status: "idle", requestId: null, contents: null });
  });

  it("timeout only for the request still loading; a late answer still fills the panel", () => {
    const s = run([{ type: "memory_requested", id: "m1" }]);
    expect(run([{ type: "memory_timeout", id: "old" }], s)).toBe(s);
    const timedOut = run([{ type: "memory_timeout", id: "m1" }], s);
    expect(timedOut.memory).toMatchObject({ status: "error", errorCode: "timeout" });
    expect(run([srv(frame("m1"))], timedOut).memory.status).toBe("ready");
  });

  it("a dropped connection fails a request in flight; a welcome resets the view", () => {
    const s = run([{ type: "memory_requested", id: "m1" }, { type: "status", ev: { status: "reconnecting", attempt: 1 } }]);
    expect(s.memory).toMatchObject({ status: "error", errorCode: "connection" });
    const ready = run([{ type: "memory_requested", id: "m2" }, srv(frame("m2"))]);
    expect(run([srv(welcome(["memory"]))], ready).memory).toEqual(initialState.memory);
  });
});

describe("development panel (T7.w.4c)", () => {
  const welcome = (features?: string[]): ServerMessage =>
    features
      ? { type: "welcome", protocol: 1, sessionId: "s", device: "d", features }
      : { type: "welcome", protocol: 1, sessionId: "s", device: "d" };
  const item = (type: "rule" | "note", status: string): DevItem => ({
    itemId: `${type}-${status}`,
    type,
    kind: type === "rule" ? "learned_rule" : "tool_error",
    status,
    message: "m",
    count: 1,
    firstSeen: "2026-11-07T18:00:00.000Z",
    lastSeen: "2026-11-07T18:00:00.000Z",
    ...(type === "rule" ? { rule: { tokens: ["<ad>", "aç"], tool: "intent__HassTurnOn", domains: ["light"], observations: 3 } } : {}),
  });
  const frame = (id: string, open = 1, canManage = false): ServerMessage => ({
    type: "dev",
    id,
    items: [item("rule", "candidate")],
    open,
    canManage,
  });

  it("is available (and has a badge) only while connected to a Core with the dev feature", () => {
    const on = run([srv(welcome(["dev"])), srv({ type: "dev_count", open: 3 })]);
    expect(devAvailable(on)).toBe(true);
    expect(devBadgeCount(on)).toBe(3);
    expect(devAvailable(run([srv(welcome(["memory"]))]))).toBe(false);
    const older = run([srv(welcome())], on);
    expect(devAvailable(older)).toBe(false);
    expect(devBadgeCount(older)).toBe(0);
    const dropped = run([{ type: "status", ev: { status: "reconnecting", attempt: 1 } }], on);
    expect(devBadgeCount(dropped)).toBe(0);
  });

  it("actions per item follow the docs/08 table; add_rule needs canManage", () => {
    expect(devItemActions(item("rule", "candidate"), true)).toEqual(["add_rule", "ignore"]);
    expect(devItemActions(item("rule", "candidate"), false)).toEqual(["ignore"]);
    // T7.w.8: a suspended rule can be re-opened, an active one removed — both only with canManage.
    expect(devItemActions(item("rule", "suspended"), true)).toEqual(["add_rule", "ignore"]);
    expect(devItemActions(item("rule", "suspended"), false)).toEqual(["ignore"]);
    expect(devItemActions(item("rule", "active"), true)).toEqual(["remove_rule"]);
    expect(devItemActions(item("rule", "active"), false)).toEqual([]);
    expect(devItemActions(item("rule", "rejected"), true)).toEqual([]);
    expect(devItemActions(item("note", "open"), true)).toEqual(["fixed", "ignore"]);
    expect(devItemActions(item("note", "ignored"), true)).toEqual([]);
    expect(devItemActions(item("note", "fixed"), true)).toEqual([]);
    expect(devItemActions(item("note", "weird"), true)).toEqual([]);
    // T28.3: the cause actions only on a voice `misunderstood` note, with the feature.
    const mis = (input: "voice" | "text", status = "open") => ({ ...item("note", status), kind: "misunderstood", input });
    expect(devItemActions(mis("voice"), false)).toEqual(["fixed", "ignore"]);
    expect(devItemActions(mis("voice"), false, true)).toEqual(["fixed", "ignore", "cause_stt", "cause_understanding"]);
    expect(devItemActions(mis("voice", "fixed"), false, true)).toEqual(["cause_stt", "cause_understanding"]);
    expect(devItemActions(mis("text"), false, true)).toEqual(["fixed", "ignore"]);
    expect(devItemActions(item("note", "open"), true, true)).toEqual(["fixed", "ignore"]);
  });

  it("list and action: loading, then the answer to that request only", () => {
    const s = run([srv(welcome(["dev"])), { type: "dev_requested", id: "d1" }]);
    expect(s.dev).toMatchObject({ status: "loading", requestId: "d1", acting: null });
    expect(run([srv(frame("other"))], s)).toBe(s);
    const ready = run([srv(frame("d1", 1, true))], s);
    expect(ready.dev).toMatchObject({ status: "ready", open: 1, canManage: true, acting: null });
    const acting = run([{ type: "dev_requested", id: "d2", acting: { itemId: "rule-candidate", action: "add_rule" } }], ready);
    expect(acting.dev).toMatchObject({ status: "loading", acting: { itemId: "rule-candidate", action: "add_rule" } });
    expect(acting.dev.items).toHaveLength(1); // kept while acting
  });

  it("dev_count only changes the badge; a dev answer sets it too", () => {
    const s = run([srv(welcome(["dev"])), srv({ type: "dev_count", open: 2 })]);
    expect(s.dev).toMatchObject({ open: 2, status: "idle", items: null });
    expect(run([srv({ type: "dev_count", open: 2 })], s)).toBe(s);
    const answered = run([{ type: "dev_requested", id: "d1" }, srv(frame("d1", 4))], s);
    expect(answered.dev.open).toBe(4);
  });

  it("an error for the request stays in the panel (no chat notice) and keeps the items", () => {
    const s = run([
      srv(welcome(["dev"])),
      { type: "dev_requested", id: "d1" },
      srv(frame("d1")),
      { type: "dev_requested", id: "d2", acting: { itemId: "rule-candidate", action: "ignore" } },
      srv({ type: "error", id: "d2", code: "unknown_item", message: "gone" }),
    ]);
    expect(s.notice).toBeNull();
    expect(s.dev).toMatchObject({ status: "error", acting: null, errorCode: "unknown_item", errorMessage: "gone" });
    expect(s.dev.items).toHaveLength(1);
  });

  it("timeout only for the request still loading; a dropped connection fails it; welcome resets", () => {
    const s = run([srv(welcome(["dev"])), { type: "dev_requested", id: "d1" }]);
    expect(run([{ type: "dev_timeout", id: "old" }], s)).toBe(s);
    expect(run([{ type: "dev_timeout", id: "d1" }], s).dev).toMatchObject({ status: "error", errorCode: "timeout" });
    const dropped = run([{ type: "status", ev: { status: "reconnecting", attempt: 1 } }], s);
    expect(dropped.dev).toMatchObject({ status: "error", errorCode: "connection" });
    const ready = run([srv(frame("d1"))], s);
    expect(run([srv(welcome(["dev"]))], ready).dev).toEqual(initialState.dev);
  });
});

describe("confirm card remember offer (docs/14 Decision 7)", () => {
  it("a confirm_request with remember carries it to the pending card; without it there is none", () => {
    const remember = { spoken: "bahçe pompasnı", target: "Bahçe Pompası" };
    const base = {
      type: "confirm_request" as const,
      requestId: "c1",
      id: "t1",
      tool: "intent__HassTurnOff",
      summary: "Kapatılsın mı?",
      expiresAt: 1,
    };
    expect(currentConfirm(run([srv({ ...base, remember })]))?.remember).toEqual(remember);
    expect(currentConfirm(run([srv(base)]))).not.toHaveProperty("remember");
  });
});

describe("device names panel (docs/14 Decision 8)", () => {
  const welcome = (features?: string[]): ServerMessage =>
    features
      ? { type: "welcome", protocol: 1, sessionId: "s", device: "d", features }
      : { type: "welcome", protocol: 1, sessionId: "s", device: "d" };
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

  it("is available only while connected to a Core with the names feature (memory not needed)", () => {
    expect(namesAvailable(run([srv(welcome(["names"]))]))).toBe(true);
    expect(namesAvailable(run([srv(welcome(["memory"]))]))).toBe(false);
    expect(namesAvailable(run([srv(welcome())]))).toBe(false);
    const dropped = run([srv(welcome(["names"])), { type: "status", ev: { status: "reconnecting", attempt: 1 } }]);
    expect(namesAvailable(dropped)).toBe(false);
  });

  it("list: loading, then only the answer to that request", () => {
    const s = run([{ type: "names_requested", id: "n1" }]);
    expect(s.names).toMatchObject({ status: "loading", requestId: "n1", deleting: null });
    expect(run([srv(frame("other"))], s).names.status).toBe("loading");
    expect(run([srv(frame("n1"))], s).names).toMatchObject({ status: "ready", deleting: null, items: [item] });
  });

  it("an unasked names frame changes nothing", () => {
    expect(run([srv(frame("n1"))]).names).toEqual(initialState.names);
  });

  it("delete: remembers the row being deleted; the answer replaces the list", () => {
    const s = run([
      { type: "names_requested", id: "n1" },
      srv(frame("n1")),
      { type: "names_requested", id: "n2", deleting: "n-3f9a1c" },
    ]);
    expect(s.names).toMatchObject({ status: "loading", deleting: "n-3f9a1c", staleIds: ["n1"] });
    expect(s.names.items).toHaveLength(1);
    expect(run([srv(frame("n2", []))], s).names).toMatchObject({ status: "ready", deleting: null, items: [] });
  });

  it("an error for the request stays in the panel (no chat notice) and keeps the items", () => {
    const s = run([
      { type: "names_requested", id: "n1" },
      srv(frame("n1")),
      { type: "names_requested", id: "n2", deleting: "n-3f9a1c" },
      srv({ type: "error", id: "n2", code: "internal", message: "device names could not be written" }),
    ]);
    expect(s.notice).toBeNull();
    expect(s.names).toMatchObject({ status: "error", deleting: null, errorCode: "internal" });
    expect(s.names.items).toHaveLength(1);
  });

  it("names_closed: the request becomes stale; its late answer and error are dropped", () => {
    expect(run([{ type: "names_closed" }])).toBe(run([]));
    const s = run([
      { type: "names_requested", id: "n1" },
      srv(frame("n1")),
      { type: "names_requested", id: "n2", deleting: "n-3f9a1c" },
      { type: "names_closed" },
    ]);
    expect(s.names).toMatchObject({ status: "ready", requestId: null, deleting: null, staleIds: ["n1", "n2"] });
    const late = run([srv(frame("n2", [])), srv({ type: "error", id: "n2", code: "internal", message: "" })], s);
    expect(late.notice).toBeNull();
    expect(late.names).toEqual(s.names);
    expect(run([{ type: "names_requested", id: "n1" }, { type: "names_closed" }]).names).toMatchObject({ status: "idle", items: null });
  });

  it("timeout only for the request still loading; a late answer still fills the panel", () => {
    const s = run([{ type: "names_requested", id: "n1" }]);
    expect(run([{ type: "names_timeout", id: "old" }], s)).toBe(s);
    const timedOut = run([{ type: "names_timeout", id: "n1" }], s);
    expect(timedOut.names).toMatchObject({ status: "error", errorCode: "timeout" });
    expect(run([srv(frame("n1"))], timedOut).names.status).toBe("ready");
  });

  it("a dropped connection fails a request in flight; a welcome resets the view", () => {
    const s = run([{ type: "names_requested", id: "n1" }, { type: "status", ev: { status: "reconnecting", attempt: 1 } }]);
    expect(s.names).toMatchObject({ status: "error", errorCode: "connection" });
    const ready = run([{ type: "names_requested", id: "n2" }, srv(frame("n2"))]);
    expect(run([srv(welcome(["names"]))], ready).names).toEqual(initialState.names);
  });
});

describe("development Core band (T21.1)", () => {
  const welcome = (features?: string[]): ServerMessage =>
    features
      ? { type: "welcome", protocol: 1, sessionId: "s", device: "d", features }
      : { type: "welcome", protocol: 1, sessionId: "s", device: "d" };

  it("shows only while connected to a Core that announces dev_core", () => {
    expect(devCoreBand(run([srv(welcome(["names", "dev_core"]))]))).toBe(true);
    expect(devCoreBand(run([srv(welcome(["names", "dev"]))]))).toBe(false); // `dev` is the Development tab, not the role
    expect(devCoreBand(run([srv(welcome())]))).toBe(false);
    expect(devCoreBand(initialState)).toBe(false);
  });

  it("goes with a dropped connection and a welcome without the feature (reconnect to the Pi Core)", () => {
    const dev = run([srv(welcome(["dev_core"]))]);
    const dropped = run([{ type: "status", ev: { status: "reconnecting", attempt: 1 } }], dev);
    expect(devCoreBand(dropped)).toBe(false);
    const pi = run([{ type: "status", ev: { status: "connected", attempt: 0 } }, srv(welcome(["names"]))], dropped);
    expect(devCoreBand(pi)).toBe(false);
  });
});

describe("development Core link band (T21.4)", () => {
  const welcome = (features: string[]): ServerMessage => ({ type: "welcome", protocol: 1, sessionId: "s", device: "d", features });
  const link = (connected: boolean): ServerMessage => ({ type: "dev_link", connected });

  it("shows while the development Core says its Pi link is down, goes when it is up", () => {
    const dev = run([srv(welcome(["dev_core"]))]);
    expect(devLinkDownBand(dev)).toBe(false); // nothing before the first dev_link
    const down = run([srv(link(false))], dev);
    expect(devLinkDownBand(down)).toBe(true);
    const up = run([srv(link(true))], down);
    expect(devLinkDownBand(up)).toBe(false);
    expect(run([srv(link(true))], up)).toBe(up); // unchanged state object
  });

  it("needs dev_core and the connection; a new welcome forgets the last dev_link", () => {
    expect(devLinkDownBand(run([srv(welcome(["names"])), srv(link(false))]))).toBe(false);
    const down = run([srv(welcome(["dev_core"])), srv(link(false))]);
    expect(devLinkDownBand(run([{ type: "status", ev: { status: "reconnecting", attempt: 1 } }], down))).toBe(false);
    const again = run([{ type: "status", ev: { status: "connected", attempt: 0 } }, srv(welcome(["dev_core"]))], down);
    expect(again.devLinkConnected).toBeNull();
    expect(devLinkDownBand(again)).toBe(false);
  });
});

describe("rehearsal band (T11.5)", () => {
  const welcome = (features?: string[]): ServerMessage =>
    features
      ? { type: "welcome", protocol: 1, sessionId: "s", device: "d", features }
      : { type: "welcome", protocol: 1, sessionId: "s", device: "d" };

  it("shows only while connected to a Core that announces rehearsal", () => {
    expect(rehearsalBand(run([srv(welcome(["names", "rehearsal"]))]))).toBe(true);
    expect(rehearsalBand(run([srv(welcome(["names"]))]))).toBe(false);
    expect(rehearsalBand(run([srv(welcome())]))).toBe(false);
    expect(rehearsalBand(initialState)).toBe(false);
  });

  it("goes with a welcome without the feature (reconnect to a non-rehearsal Core)", () => {
    const rehearsal = run([srv(welcome(["rehearsal"]))]);
    expect(rehearsalBand(rehearsal)).toBe(true);
    const dropped = run([{ type: "status", ev: { status: "reconnecting", attempt: 1 } }], rehearsal);
    expect(rehearsalBand(dropped)).toBe(false);
    const live = run([{ type: "status", ev: { status: "connected", attempt: 0 } }, srv(welcome(["names"]))], dropped);
    expect(rehearsalBand(live)).toBe(false);
  });
});

describe("PC band (T13.4)", () => {
  const welcome = (features: string[] = ["pc_status"]): ServerMessage => ({ type: "welcome", protocol: 1, sessionId: "s", device: "d", features });
  const pc = (state: "off" | "no_session" | "full" | "dev", since = 1): ServerMessage => ({ type: "pc", state, since });

  it("shows off / no_session / dev, nothing in full or before the first pc frame", () => {
    expect(pcBand(run([srv(welcome())]))).toBeNull();
    expect(pcBand(run([srv(welcome()), srv(pc("off"))]))).toBe("off");
    expect(pcBand(run([srv(welcome()), srv(pc("no_session"))]))).toBe("no_session");
    expect(pcBand(run([srv(welcome()), srv(pc("dev"))]))).toBe("dev");
    expect(pcBand(run([srv(welcome()), srv(pc("off")), srv(pc("full", 2))]))).toBeNull();
    expect(run([srv(welcome()), srv(pc("dev"))]).pcState).toBe("dev");
  });

  it("needs the feature and a live connection; a new welcome forgets the old state", () => {
    expect(pcBand(run([srv(welcome(["names"])), srv(pc("off"))]))).toBeNull();
    const off = run([srv(welcome()), srv(pc("off"))]);
    const dropped = run([{ type: "status", ev: { status: "reconnecting", attempt: 1 } }], off);
    expect(pcBand(dropped)).toBeNull();
    const back = run([{ type: "status", ev: { status: "connected", attempt: 0 } }, srv(welcome())], dropped);
    expect(back.pcState).toBeNull();
    expect(pcBand(back)).toBeNull();
  });

  it("the same state again keeps the state object", () => {
    const off = run([srv(welcome()), srv(pc("off"))]);
    expect(run([srv(pc("off", 9))], off)).toBe(off);
  });

  it("offers the wake button only for off, never in development mode (T22.2)", () => {
    expect(pcBandOffersWake("off")).toBe(true);
    expect(pcBandOffersWake("dev")).toBe(false);
    expect(pcBandOffersWake("no_session")).toBe(false);
    expect(pcBandOffersWake(null)).toBe(false);
  });

});

describe("waking the PC through the Core (T65.2)", () => {
  const welcome = (features: string[] = ["pc_wake"]): ServerMessage => ({ type: "welcome", protocol: 1, sessionId: "s", device: "d", features });
  const result = (id: string, extra: Partial<Extract<ServerMessage, { type: "pc_wake_result" }>> = {}): ServerMessage => ({
    type: "pc_wake_result",
    id,
    result: "sent",
    message: "Uyandırma isteği gönderildi.",
    ...extra,
  });
  const lost: Action = { type: "status", ev: { status: "reconnecting", attempt: 1 } };

  it("is offered only by a Core with the feature, also while the connection is down", () => {
    expect(pcWakeOffered(run([srv(welcome([]))]))).toBe(false);
    const on = run([srv(welcome())]);
    expect(pcWakeOffered(on)).toBe(true);
    expect(pcWakeOffered(run([lost], on))).toBe(true);
  });

  it("shows sending, then the Core's answer for the request in flight only", () => {
    const sent = run([srv(welcome()), { type: "pc_wake_requested", id: "w1" }]);
    expect(sent.pcWake).toEqual({ pending: true, requestId: "w1", shown: { kind: "sending", message: "" } });
    // Another id (an older socket's, a stale one): ignored.
    expect(run([srv(result("w0"))], sent).pcWake).toBe(sent.pcWake);
    const done = run([srv(result("w1", { result: "rate_limited", message: "  Biraz bekle.  ", retryAfterS: 30 }))], sent);
    expect(done.pcWake).toEqual({
      pending: false,
      requestId: null,
      shown: { kind: "rate_limited", message: "Biraz bekle.", retryAfterS: 30 },
    });
  });

  it("no answer in time: not known; a late answer still replaces it", () => {
    const sent = run([srv(welcome()), { type: "pc_wake_requested", id: "w1" }]);
    const late = run([{ type: "pc_wake_timeout", id: "w1" }], sent);
    expect(late.pcWake).toEqual({ pending: false, requestId: "w1", shown: { kind: "no_answer", message: "" } });
    // A timeout of an older request changes nothing.
    expect(run([{ type: "pc_wake_timeout", id: "w0" }], sent)).toBe(sent);
    expect(run([srv(result("w1", { waitS: 240 }))], late).pcWake.shown).toEqual({
      kind: "sent",
      message: "Uyandırma isteği gönderildi.",
      waitS: 240,
    });
  });

  it("a lost connection ends the request: the result is not known, and no later answer counts", () => {
    const sent = run([srv(welcome()), { type: "pc_wake_requested", id: "w1" }]);
    const down = run([lost], sent);
    expect(down.pcWake).toEqual({ pending: false, requestId: null, shown: { kind: "connection_lost", message: "" } });
    expect(run([srv(result("w1"))], down)).toBe(down);
    // Nothing in flight: what is shown stays.
    const answered = run([srv(result("w1"))], sent);
    expect(run([lost], answered).pcWake.shown).toEqual(answered.pcWake.shown);
  });

  it("offline and dismissed", () => {
    const offline = run([srv(welcome()), { type: "pc_wake_offline" }]);
    expect(offline.pcWake.shown).toEqual({ kind: "offline", message: "" });
    const closed = run([{ type: "pc_wake_dismissed" }], offline);
    expect(closed.pcWake.shown).toBeNull();
    expect(run([{ type: "pc_wake_dismissed" }], closed)).toBe(closed);
  });
});

describe("version band (T12.3)", () => {
  const welcome = (extra: { version?: string; warnings?: string[] } = {}): ServerMessage => ({
    type: "welcome",
    protocol: 1,
    sessionId: "s",
    device: "d",
    ...extra,
  });

  it("keeps the Core version and shows only while connected with a version_base warning", () => {
    const warned = run([srv(welcome({ version: "0.3.4", warnings: ["version_base"] }))]);
    expect(warned.coreVersion).toBe("0.3.4");
    expect(versionBaseBand(warned)).toBe(true);
    expect(versionBaseBand(run([srv(welcome({ version: "0.2.61" }))]))).toBe(false);
    expect(versionBaseBand(run([srv(welcome({ warnings: ["other"] }))]))).toBe(false);
    expect(versionBaseBand(initialState)).toBe(false);
    const dropped = run([{ type: "status", ev: { status: "reconnecting", attempt: 1 } }], warned);
    expect(versionBaseBand(dropped)).toBe(false);
  });

  it("an older Core's welcome clears the version and the warning", () => {
    const warned = run([srv(welcome({ version: "0.3.4", warnings: ["version_base"] }))]);
    const old = run([srv(welcome())], warned);
    expect(old.coreVersion).toBeNull();
    expect(old.warnings).toEqual([]);
    expect(versionBaseBand(old)).toBe(false);
  });
});
