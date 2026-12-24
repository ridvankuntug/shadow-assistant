import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { initialState, type AssistantState, type ChatMessage } from "../assistant/state.ts";
import type { NotificationInfo } from "../protocol/types.ts";
import { AnswerPanel } from "./AnswerPanel.tsx";
import { Conversation } from "./Conversation.tsx";
import { NotificationsPanel } from "./NotificationsPanel.tsx";
import { notificationTarget } from "./openedNotification.ts";

const at = "2030-01-02T03:04:05.000Z";
const item = (o: Partial<NotificationInfo>): NotificationInfo => ({ id: "n-1", source: "turn", urgency: "normal", title: "Yanıt hazır, geçmişe bak", body: "", createdAt: at, updatedAt: at, readAt: null, raised: 1, ...o });
const items = [
  item({ turnId: "t1" }),
  item({ id: "n-2" }),
  item({ id: "n-3", source: "ha", title: "Kapı açık", body: "Örnek" }),
  item({ id: "n-4", title: "İsteğin tamamlanamadı", body: "Bağlantı koptu." }),
];
const state = (o: Partial<AssistantState> = {}, view: Partial<AssistantState["notifications"]> = {}): AssistantState => ({
  ...initialState,
  connection: { status: "connected", attempt: 0 },
  features: ["notifications", "conversation"],
  notifications: { ...initialState.notifications, status: "ready", items, unread: 4, ...view },
  ...o,
});

describe("notificationTarget (T88.4)", () => {
  it("an answer opens itself, any other item the inbox", () => {
    expect(notificationTarget(state(), "n-1")).toEqual({ panel: "answer", turnId: "t1" });
    expect(notificationTarget(state(), "n-3")).toEqual({ panel: "notifications" });
    expect(notificationTarget(state(), "n-4")).toEqual({ panel: "notifications" });
    expect(notificationTarget(state(), "summary")).toEqual({ panel: "notifications" });
  });

  it("the notification of an answer names its turn, also without an inbox item (T60)", () => {
    expect(notificationTarget(state({}, { status: "loading", items: null }), "turn:t7")).toEqual({ panel: "answer", turnId: "t7" });
    expect(notificationTarget(state({ connection: { status: "connecting", attempt: 0 } }), "turn:t7")).toBeNull();
  });

  it("an answer without an id (older Core) or an item that is gone: the history", () => {
    expect(notificationTarget(state(), "n-2")).toEqual({ panel: "answer", turnId: "" });
    expect(notificationTarget(state(), "n-9")).toEqual({ panel: "answer", turnId: "" });
    expect(notificationTarget(state({ features: [] }), "n-1")).toEqual({ panel: "answer", turnId: "" });
  });

  it("waits for the connection and the list (cold start); an inbox that cannot be read is shown", () => {
    expect(notificationTarget(state({ connection: { status: "connecting", attempt: 0 } }), "n-1")).toBeNull();
    expect(notificationTarget(state({}, { status: "loading", items: null }), "n-1")).toBeNull();
    expect(notificationTarget(state({}, { status: "error", items: null }), "n-1")).toEqual({ panel: "notifications" });
  });
});

describe("what is drawn", () => {
  it("only the title of an item that announces an answer is a button", () => {
    const html = renderToStaticMarkup(
      createElement(NotificationsPanel, { notifications: state().notifications, connected: true, canSuppress: false, onRefresh: () => {}, onAction: () => {}, onOpenAnswer: () => {}, onClose: () => {} }),
    );
    expect(html.match(/class="notification-open"/g)).toHaveLength(2);
    expect(html).toContain("<strong>Kapı açık</strong>");
  });

  it("the answer panel shows the question and the whole answer, else that it waits", () => {
    const draw = (connected: boolean, answer: AssistantState["answer"]) => renderToStaticMarkup(createElement(AnswerPanel, { answer, connected, onClose: () => {} }));
    const html = draw(true, {
      turnId: "t1",
      requestId: "q",
      status: "ready",
      items: [
        { id: "t1", role: "user", text: "soru", ts: 1 },
        { id: "t1", role: "assistant", text: "uzun cevap", ts: 2 },
      ],
    });
    expect(html).toContain("soru");
    expect(html).toContain("uzun cevap");
    expect(draw(true, null)).toContain("Yükleniyor…");
    expect(draw(false, null)).toContain("Bağlantı yok.");
  });

  it("the chat: \"Yarım kaldı\" only once the Core has no answer; one line after the forgotten part", () => {
    const m = (key: string, o: Partial<ChatMessage>): ChatMessage => ({ key, turnId: key, role: "assistant", text: key, pending: false, tools: [], ...o });
    const html = renderToStaticMarkup(
      createElement(Conversation, { messages: [m("a", { forgotten: true }), m("b", { forgotten: true }), m("c", { unfinished: "asking" }), m("d", { unfinished: "lost" })], canGrant: false, onGrant: () => {} }),
    );
    expect(html.match(/Yarım kaldı/g)).toHaveLength(1);
    expect(html.match(/Shadow buradan öncesini hatırlamıyor\./g)).toHaveLength(1);
    expect(html.indexOf("hatırlamıyor")).toBeGreaterThan(html.indexOf(">b<"));
    expect(html.indexOf("hatırlamıyor")).toBeLessThan(html.indexOf(">c<"));
  });
});
