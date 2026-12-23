/** T88: the conversation after a reload, cut messages after a reconnect, the answer an inbox item points to. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CoreClientOptions } from "../protocol/client.ts";
import type { ClientMessage, ConversationItem, NotificationInfo, ServerMessage } from "../protocol/types.ts";
import type { PlatformAdapter } from "../platform/types.ts";
import { AssistantController, TURN_TIMEOUT_MS } from "./controller.ts";
import { canStartConversation, type ChatMessage } from "./state.ts";

const FEATURES = ["conversation", "conversation_new", "notifications"];
const TS = 1_800_000_000_000;
const u = (id: string, text = `soru ${id}`, state?: ConversationItem["state"]): ConversationItem => ({ id, role: "user", text, ts: TS, ...(state ? { state } : {}) });
const a = (id: string, text = `cevap ${id}`, state?: ConversationItem["state"]): ConversationItem => ({ id, role: "assistant", text, ts: TS, ...(state ? { state } : {}) });
const note = (turnId?: string): NotificationInfo => ({
  id: "n-1",
  source: "turn",
  urgency: "normal",
  title: "Yanıt hazır, geçmişe bak",
  body: "",
  createdAt: "2030-01-02T03:04:05.000Z",
  updatedAt: "2030-01-02T03:04:05.000Z",
  readAt: null,
  raised: 1,
  ...(turnId ? { turnId } : {}),
});

function setup() {
  const play = vi.fn(async () => {});
  const adapter = {
    kind: "web",
    clientKind: "web",
    mic: { start: async () => {}, stop: async () => ({ mime: "audio/webm", data: "AAAA", durationMs: 1000 }), cancel: () => {}, level: () => 0 },
    playback: { play, stop: () => {}, level: () => 0, unlock: () => {} },
    tts: { mode: "core" },
    storage: { get: () => null, set: () => {}, remove: () => {} },
    vibrate: () => {},
    notify: () => {},
    deviceClass: () => "phone",
    prefersReducedMotion: () => false,
    isVisible: () => true,
    onVisibilityChange: () => () => {},
  } as unknown as PlatformAdapter;
  let opts!: CoreClientOptions;
  let up = false;
  let n = 0;
  const sent: ClientMessage[] = [];
  const controller = new AssistantController({
    adapter,
    clientVersion: "test",
    newId: () => `q${++n}`,
    createClient: (o) => {
      opts = o;
      return {
        start: () => {},
        stop: () => {},
        reconnectNow: () => {},
        send: (m) => {
          if (up) sent.push(m);
          return up;
        },
      };
    },
  });
  controller.connect("ws://localhost:8700/ws", "tok");
  const asked = <T extends ClientMessage["type"]>(type: T) => sent.filter((m): m is Extract<ClientMessage, { type: T }> => m.type === type);
  return {
    controller,
    sent,
    asked,
    play,
    receive: (m: ServerMessage) => opts.onMessage(m),
    connect(features = FEATURES) {
      up = true;
      sent.length = 0;
      opts.onStatus({ status: "connected", attempt: 0 });
      opts.onMessage({ type: "welcome", protocol: 1, sessionId: "s", device: "phone", features });
    },
    drop() {
      up = false;
      opts.onStatus({ status: "reconnecting", attempt: 1, retryInMs: 1000 });
    },
    conversation(items: ConversationItem[], forgotten = 0) {
      opts.onMessage({ type: "conversation", id: asked("conversation_request").at(-1)!.id, items, forgotten });
    },
    turn(items: ConversationItem[], running = false) {
      const { id, turnId } = asked("turn_request").at(-1)!;
      opts.onMessage({ type: "turn", id, turnId, items, ...(running ? { running: true as const } : {}) });
    },
    messages: () => controller.getState().messages,
  };
}

const brief = (messages: ChatMessage[]) =>
  messages.map((m) => `${m.key}=${m.text}${m.unfinished ? `!${m.unfinished}` : ""}${m.cancelled ? "!cancelled" : ""}${m.forgotten ? "!forgotten" : ""}`);

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe("a reloaded page (T88.1)", () => {
  it("shows the conversation the Core gives back, silently, and asks only once", () => {
    const t = setup();
    t.connect();
    expect(t.asked("conversation_request")).toHaveLength(1);
    t.conversation([u("t1"), a("t1"), u("t2"), a("t2", "yar", "cancelled"), u("t3", "son", "unanswered")]);
    expect(brief(t.messages())).toEqual(["t1:user=soru t1", "t1:assistant=cevap t1", "t2:user=soru t2", "t2:assistant=yar!cancelled", "t3:user=son!lost"]);
    expect(t.play).not.toHaveBeenCalled();
    expect(t.asked("speak")).toEqual([]);
    expect(t.asked("user_text")).toEqual([]);
    t.drop();
    t.connect();
    expect(t.asked("conversation_request")).toEqual([]);
  });

  it("an older Core is not asked; a page that shows messages neither", () => {
    const old = setup();
    old.connect([]);
    expect(old.sent.map((m) => m.type)).toEqual(["history_request"]);
    const t = setup();
    t.connect([]);
    t.controller.sendText("merhaba");
    t.drop();
    t.connect();
    expect(t.asked("conversation_request")).toEqual([]);
  });

  it("asked again when the connection went before the answer; a late answer of the lost connection is ignored", () => {
    const t = setup();
    t.connect();
    const first = t.asked("conversation_request")[0].id;
    t.drop();
    t.connect();
    expect(t.asked("conversation_request")).toHaveLength(1);
    t.receive({ type: "conversation", id: first, items: [u("x")], forgotten: 0 });
    expect(t.messages()).toEqual([]);
  });

  it("what already arrived live appears once and stays after the older ones", () => {
    const t = setup();
    t.connect();
    // The turn that went on over the reload, and a new message typed before the answer came.
    t.receive({ type: "state", state: "thinking" });
    t.receive({ type: "assistant_delta", id: "t2", text: "" });
    t.receive({ type: "assistant_done", id: "t2", text: "canlı cevap" });
    t.controller.sendText("yeni");
    t.conversation([u("t1"), a("t1"), u("t2"), a("t2", "canlı cevap")]);
    expect(brief(t.messages())).toEqual(["t1:user=soru t1", "t1:assistant=cevap t1", "t2:user=soru t2", "t2:assistant=canlı cevap", expect.stringMatching(/^q\d+:user=yeni$/)]);
  });

  it("marks what the model does not remember", () => {
    const t = setup();
    t.connect();
    t.conversation([u("t1"), a("t1"), u("t2")], 2);
    expect(brief(t.messages())).toEqual(["t1:user=soru t1!forgotten", "t1:assistant=cevap t1!forgotten", "t2:user=soru t2"]);
  });

  it("a new conversation stays empty: no answer on its way and no later connection brings the old one back", () => {
    const t = setup();
    t.connect();
    t.controller.sendText("merhaba");
    expect(t.controller.newConversation()).toBe(true);
    t.conversation([u("t1"), a("t1")]);
    expect(t.messages()).toEqual([]);
    t.drop();
    t.connect();
    expect(t.asked("conversation_request")).toEqual([]);
  });
});

describe('"Yeni sohbet" (T88.6)', () => {
  const answered = () => {
    const t = setup();
    t.connect();
    t.conversation([u("t1"), a("t1")]);
    t.sent.length = 0;
    return t;
  };
  const types = (t: ReturnType<typeof setup>) => t.sent.map((m) => m.type);
  const offered = (t: ReturnType<typeof setup>) => canStartConversation(t.controller.getState());

  it("is offered only with something to clear, a connection and a Core that knows it", () => {
    const t = setup();
    t.connect();
    expect(offered(t)).toBe(false);
    expect(t.controller.newConversation()).toBe(false);
    t.conversation([u("t1"), a("t1")]);
    expect(offered(t)).toBe(true);
    t.drop();
    expect(offered(t)).toBe(false);
    t.connect(["conversation"]);
    expect(offered(t)).toBe(false);
    t.sent.length = 0;
    expect(t.controller.newConversation()).toBe(false);
    expect(t.sent).toEqual([]);
    expect(t.messages()).toHaveLength(2);
  });

  it("empties the chat and tells the Core; the next message goes out at once", () => {
    const t = answered();
    t.controller.newConversation();
    expect(t.messages()).toEqual([]);
    expect(offered(t)).toBe(false);
    expect(types(t)).toEqual(["conversation_new"]);
    t.controller.sendText("yeni");
    expect(types(t)).toEqual(["conversation_new", "user_text"]);
    t.receive({ type: "conversation", id: t.asked("conversation_new")[0].id, items: [], forgotten: 0 });
    expect(brief(t.messages())).toEqual([expect.stringMatching(/:user=yeni$/)]);
  });

  it("stops a running turn like Durdur; nothing late of it comes back, and the next message waits for its end", () => {
    const t = answered();
    t.controller.sendText("uzun soru");
    const { id } = t.asked("user_text")[0];
    t.receive({ type: "state", state: "thinking" });
    t.receive({ type: "assistant_delta", id, text: "Uzun" });
    t.controller.newConversation();
    expect(t.sent.slice(1)).toEqual([{ type: "cancel", id, stop: true }, { type: "conversation_new", id: expect.any(String) }]);
    t.controller.sendText("yeni");
    expect(t.asked("user_text")).toHaveLength(1);
    t.receive({ type: "transcript", id, text: "uzun soru" });
    t.receive({ type: "assistant_delta", id, text: " cevap" });
    t.receive({ type: "assistant_done", id, text: "Uzun cevap" });
    expect(brief(t.messages())).toEqual([expect.stringMatching(/:user=yeni$/)]);
    t.receive({ type: "state", state: "idle" });
    expect(t.asked("user_text")).toHaveLength(2);
  });

  it("an open card goes with its turn, which the Core stops", () => {
    const t = answered();
    t.controller.sendText("kapıyı aç");
    const { id } = t.asked("user_text")[0];
    t.receive({ type: "state", state: "awaiting_confirm" });
    const card = { type: "confirm_request", requestId: "c1", id, tool: "x", summary: "Açılsın mı?", expiresAt: TS } as const;
    t.receive(card);
    t.controller.newConversation();
    expect(types(t)).toEqual(["user_text", "conversation_new"]);
    t.receive({ ...card, requestId: "c2" });
    t.receive({ type: "confirm_resolved", requestId: "c1", approved: false, by: "button" });
    t.receive({ type: "assistant_done", id, text: "" });
    const s = t.controller.getState();
    expect([s.messages, s.confirms, s.lastResolved, s.activeTurn]).toEqual([[], [], null, null]);
    t.controller.sendText("yeni");
    expect(t.asked("user_text")).toHaveLength(1);
    t.receive({ type: "state", state: "idle" });
    expect(t.asked("user_text")).toHaveLength(2);
  });

  it("not answered before the connection went: sent again with the same id, until it is answered or a later message was", () => {
    const t = answered();
    t.controller.newConversation();
    const { id } = t.asked("conversation_new")[0];
    t.controller.sendText("yeni");
    t.drop();
    t.connect();
    expect(t.asked("conversation_new")).toEqual([{ type: "conversation_new", id }]);
    expect(t.asked("conversation_request")).toEqual([]);
    t.receive({ type: "conversation", id, items: [], forgotten: 0 });
    t.drop();
    t.connect();
    expect(t.asked("conversation_new")).toEqual([]);

    const later = answered();
    later.controller.newConversation();
    later.controller.sendText("yeni");
    later.receive({ type: "assistant_done", id: later.asked("user_text")[0].id, text: "cevap" });
    later.drop();
    later.connect();
    expect(later.asked("conversation_new")).toEqual([]);
  });

  it("a failure of the Core is shown and not sent again", () => {
    const t = answered();
    t.controller.newConversation();
    t.receive({ type: "error", id: t.asked("conversation_new")[0].id, code: "internal", message: "x" });
    expect(t.controller.getState().notice?.code).toBe("internal");
    t.drop();
    t.connect();
    expect(t.asked("conversation_new")).toEqual([]);
  });
});

describe("a message cut off by a lost connection (T88.5)", () => {
  const cut = () => {
    const t = setup();
    t.connect();
    t.conversation([]);
    t.controller.sendText("soru");
    const turnId = t.asked("user_text")[0].id;
    t.receive({ type: "state", state: "thinking" });
    t.receive({ type: "assistant_delta", id: turnId, text: "yarım " });
    t.drop();
    return { ...t, turnId };
  };

  it("becomes the whole answer after the reconnect, silently", () => {
    const t = cut();
    t.connect();
    expect(t.asked("turn_request").map((m) => m.turnId)).toEqual([t.turnId]);
    t.turn([u(t.turnId, "soru"), a(t.turnId, "yarım kalmayan cevap")]);
    expect(brief(t.messages())).toEqual([`${t.turnId}:user=soru`, `${t.turnId}:assistant=yarım kalmayan cevap`]);
    expect(t.asked("speak")).toEqual([]);
    vi.advanceTimersByTime(TURN_TIMEOUT_MS);
    expect(t.messages().some((m) => m.unfinished)).toBe(false);
  });

  it("is marked when the Core has no answer or does not say", () => {
    for (const how of ["not found", "unanswered", "silent"]) {
      const t = cut();
      t.connect();
      if (how === "silent") vi.advanceTimersByTime(TURN_TIMEOUT_MS);
      else t.turn(how === "unanswered" ? [u(t.turnId, "soru", "unanswered")] : []);
      expect(brief(t.messages()).at(-1)).toBe(`${t.turnId}:assistant=yarım !lost`);
    }
  });

  it("a question without any answer text: the answer goes right under it", () => {
    const t = setup();
    t.connect();
    t.conversation([]);
    t.controller.sendText("soru");
    const turnId = t.asked("user_text")[0].id;
    t.drop();
    expect(brief(t.messages())).toEqual([`${turnId}:user=soru!asking`]);
    t.connect();
    t.turn([u(turnId, "soru"), a(turnId, "cevap")]);
    expect(brief(t.messages())).toEqual([`${turnId}:user=soru`, `${turnId}:assistant=cevap`]);
  });

  it("speech whose words were not known yet gets both", async () => {
    const t = setup();
    t.connect();
    t.conversation([]);
    await t.controller.startTalk();
    vi.advanceTimersByTime(1000);
    await t.controller.stopTalk();
    const turnId = t.asked("audio")[0].id;
    t.drop();
    t.connect();
    t.turn([u(turnId, "ne dedim"), a(turnId, "bunu")]);
    expect(brief(t.messages())).toEqual([`${turnId}:user=ne dedim`, `${turnId}:assistant=bunu`]);
    expect(t.messages()[0].failed).toBeUndefined();
  });

  it("a turn that still runs is left to its own frames, and to the inbox item that announces its answer", () => {
    const t = cut();
    t.connect();
    t.turn([u(t.turnId, "soru")], true);
    expect(t.messages().at(-1)?.unfinished).toBe("asking");
    t.receive({ type: "notification", item: note(t.turnId) });
    expect(t.asked("turn_request")).toHaveLength(2);
    t.turn([u(t.turnId, "soru"), a(t.turnId, "sonunda")]);
    expect(t.messages().at(-1)?.text).toBe("sonunda");
    t.receive({ type: "notification", item: { ...note(t.turnId), raised: 2 } });
    expect(t.asked("turn_request")).toHaveLength(2);
  });

  it("the resumed turn's own answer clears the mark", () => {
    const t = cut();
    t.connect();
    t.receive({ type: "assistant_done", id: t.turnId, text: "tam" });
    t.turn([]);
    expect(brief(t.messages()).at(-1)).toBe(`${t.turnId}:assistant=tam`);
  });

  it("an older Core: nothing is asked and nothing is marked on screen", () => {
    const t = cut();
    t.connect([]);
    expect(t.asked("turn_request")).toEqual([]);
    vi.advanceTimersByTime(TURN_TIMEOUT_MS);
    expect(t.messages().some((m) => m.unfinished === "lost")).toBe(false);
  });
});

describe("the answer of an inbox item (T88.4)", () => {
  it("found: ready with the whole text; closed again: gone", () => {
    const t = setup();
    t.connect();
    t.controller.openAnswer("t9");
    expect(t.controller.getState().answer?.status).toBe("loading");
    t.turn([u("t9"), a("t9", "uzun cevap")]);
    expect(t.controller.getState().answer).toMatchObject({ status: "ready", items: [u("t9"), a("t9", "uzun cevap")] });
    expect(t.messages()).toEqual([]);
    t.controller.closeAnswer();
    expect(t.controller.getState().answer).toBeNull();
  });

  it("not found, no reply, unknown id or an older Core: missing, and the history is asked for anew", () => {
    for (const how of ["not found", "silent", "no id", "older"]) {
      const t = setup();
      t.connect(how === "older" ? ["notifications"] : FEATURES);
      t.sent.length = 0;
      t.controller.openAnswer(how === "no id" ? "" : "t9");
      if (how === "not found") t.turn([]);
      if (how === "silent") vi.advanceTimersByTime(TURN_TIMEOUT_MS);
      expect(t.controller.getState().answer?.status).toBe("missing");
      expect(t.asked("history_request")).toHaveLength(1);
    }
  });

  it("the connection goes meanwhile: asked again after the next welcome", () => {
    const t = setup();
    t.connect();
    t.controller.openAnswer("t9");
    t.drop();
    t.connect();
    t.turn([u("t9"), a("t9")]);
    expect(t.controller.getState().answer?.status).toBe("ready");
  });
});
