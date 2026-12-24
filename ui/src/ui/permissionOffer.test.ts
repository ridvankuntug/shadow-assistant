import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { PermissionOffer as Offer } from "../assistant/state.ts";
import { Conversation } from "./Conversation.tsx";
import { PermissionOffer } from "./PermissionOffer.tsx";

const offer = (state: Offer["state"]): Offer => ({ offerId: "o1", label: "Steam", action: "close_app", state });
const draw = (state: Offer["state"], enabled = true) => renderToStaticMarkup(createElement(PermissionOffer, { offer: offer(state), enabled, onGrant: vi.fn() }));

describe("PermissionOffer (T93)", () => {
  it("open: names the command and has two real buttons", () => {
    const html = draw("open");
    expect(html).toContain("Steam · kapat");
    expect(html).toContain('role="group"');
    expect(html).toContain('aria-label="İzin: Steam · kapat"');
    expect(html.match(/<button type="button"/g)).toHaveLength(2);
    expect(html).toContain("Bir kez izin ver");
    expect(html).toContain("Her zaman izin ver");
    expect(html).not.toContain("disabled");
  });

  it("while a turn runs both are disabled", () => {
    expect(draw("open", false).match(/disabled=""/g)).toHaveLength(2);
  });

  it.each([
    ["sent", "Gönderiliyor…"],
    ["once", "Bir kez izin verildi"],
    ["always", "Her zaman izin verildi"],
    ["expired", "İzin düğmelerinin süresi doldu"],
  ] as const)("%s: a line of text, no button", (state, text) => {
    const html = draw(state);
    expect(html).toContain(`Steam · kapat · ${text}`);
    expect(html).not.toContain("<button");
  });

  it("is shown in the bubble of its own answer only", () => {
    const m = (key: string, permission?: Offer) => ({ key, turnId: key, role: "assistant" as const, text: key, pending: false, tools: [], ...(permission ? { permission } : {}) });
    const html = renderToStaticMarkup(createElement(Conversation, { messages: [m("a"), m("b", offer("open"))], canGrant: true, onGrant: () => {} }));
    expect(html.match(/permission-offer"/g)).toHaveLength(1);
    expect(html.indexOf('permission-offer"')).toBeGreaterThan(html.indexOf(">b<"));
  });
});
