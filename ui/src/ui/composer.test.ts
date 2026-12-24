import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Composer } from "./Composer.tsx";
import { Conversation } from "./Conversation.tsx";

const noop = () => {};

function composer(canTalk: boolean): string {
  return renderToStaticMarkup(
    createElement(Composer, {
      phase: "idle",
      capture: "off",
      connected: true,
      canStop: true,
      stt: "off",
      canTalk,
      onSendText: () => true,
      onTalkStart: noop,
      onTalkStop: noop,
      onStop: noop,
      onNewConversation: noop,
    }),
  );
}

const empty = (canTalk: boolean) => renderToStaticMarkup(createElement(Conversation, { messages: [], canGrant: false, onGrant: noop, canTalk }));

describe("a host without a microphone (T81.2)", () => {
  it("shows writing only: no talk button, label or speech note; the other buttons stay", () => {
    const html = composer(false);
    expect(html).toContain("composer-input");
    expect(html).toContain("btn-stop");
    expect(html).toContain("btn-new-conversation");
    expect(html).not.toContain("talk");
    expect(html).not.toContain("stt-note");
    expect(empty(false)).not.toContain("mikrofon");
  });

  it("keeps the talk button elsewhere", () => {
    const html = composer(true);
    expect(html).toContain('class="talk"');
    expect(html).toContain("stt-note");
    expect(empty(true)).toContain("mikrofona basılı tut");
  });
});
