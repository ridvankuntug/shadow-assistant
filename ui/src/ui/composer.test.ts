import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Composer } from "./Composer.tsx";
import { ConfirmCard } from "./ConfirmCard.tsx";
import { Conversation } from "./Conversation.tsx";

const noop = () => {};

function composer(canTalk: boolean, props: { onDevice?: boolean; confirming?: boolean; stt?: "off" | "loading" | "ready" } = {}): string {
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
      ...props,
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

describe("speech to text on the phone (T97.1)", () => {
  const talkButton = (html: string) => /<button[^>]*class="talk"[^>]*>/.exec(html)![0];

  it("keeps the talk button usable while whisper is off, and says where the audio stays", () => {
    const html = composer(true, { onDevice: true });
    expect(talkButton(html)).not.toContain("disabled");
    expect(html).toContain("ses telefondan çıkmaz");
    expect(composer(true, { onDevice: true, confirming: true })).toContain("onayı karttaki düğmelerle ver");
  });

  it("without it the button is off with the note, as before", () => {
    const html = composer(true);
    expect(talkButton(html)).toContain("disabled");
    expect(html).toContain("Sesli komut kullanılamıyor");
    expect(html).not.toContain("telefondan");
  });

  it("a card does not offer a spoken answer then", () => {
    const confirm = { requestId: "c1", turnId: "t1", tool: "lock", summary: "Açılsın mı?", expiresAt: 1, responding: false };
    const card = (byVoice?: boolean) => renderToStaticMarkup(createElement(ConfirmCard, { confirm, byVoice, onAnswer: noop }));
    expect(card()).toContain("Sesle de cevap");
    expect(card(false)).not.toContain("Sesle de cevap");
  });
});
