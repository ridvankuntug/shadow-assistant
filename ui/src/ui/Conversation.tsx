import { Fragment, useEffect, useRef } from "react";
import type { ChatMessage } from "../assistant/state.ts";
import type { PcGrantScope } from "../protocol/types.ts";
import { PermissionOffer } from "./PermissionOffer.tsx";
import { FORGOTTEN_TEXT, toolStatusText, UNFINISHED_TEXT } from "./strings.ts";

function messageText(m: ChatMessage): string {
  if (m.role === "user" && !m.text) {
    return m.pending ? "Ses çözümleniyor…" : m.failed ? "(ses anlaşılamadı)" : "";
  }
  if (m.role === "assistant" && !m.text && m.pending) return "…";
  return m.text;
}

type Props = {
  messages: ChatMessage[];
  /** The permission buttons of a refused PC command can be pressed now (T93). */
  canGrant: boolean;
  onGrant: (offerId: string, scope: PcGrantScope) => void;
  /** As the Composer's (default true): false = the empty text does not mention the microphone. */
  canTalk?: boolean;
};

export function Conversation({ messages, canGrant, onGrant, canTalk = true }: Props) {
  const end = useRef<HTMLDivElement>(null);
  const last = messages[messages.length - 1];

  useEffect(() => {
    end.current?.scrollIntoView({ block: "end" });
  }, [messages.length, last?.text, last?.permission?.offerId]);

  if (messages.length === 0) {
    return (
      <div className="conversation conversation-empty">
        <p>{canTalk ? "Konuşmak için mikrofona basılı tut ya da aşağıya yaz." : "Başlamak için aşağıya yaz."}</p>
      </div>
    );
  }

  return (
    <div className="conversation" role="log" aria-live="polite" aria-relevant="additions text">
      {messages.map((m, i) => (
        <Fragment key={m.key}>
          {/* Focusable by code only: the permission buttons leave the focus here when they are dropped. */}
          <article
            tabIndex={-1}
            className={`msg msg-${m.role}${m.pending ? " msg-pending" : ""}${m.failed ? " msg-failed" : ""}`}
          >
            {m.tools.length > 0 && (
              <ul className="tools" aria-label="Araçlar">
                {m.tools.map((t) => (
                  <li key={t.name} className={`tool tool-${t.status}`}>
                    {t.name} · {toolStatusText(t.status)}
                  </li>
                ))}
              </ul>
            )}
            <p>{messageText(m)}</p>
            {m.cancelled && <p className="msg-note">Yarıda kesildi</p>}
            {m.failed && m.role === "assistant" && <p className="msg-note">Tamamlanamadı</p>}
            {m.unfinished === "lost" && !m.failed && <p className="msg-note">{UNFINISHED_TEXT}</p>}
            {m.permission && <PermissionOffer offer={m.permission} enabled={canGrant} onGrant={onGrant} />}
          </article>
          {/* Restored after a reload, but the model starts anew (T88.1): the user must not count on it. */}
          {m.forgotten && !messages[i + 1]?.forgotten && <p className="conversation-forgotten">{FORGOTTEN_TEXT}</p>}
        </Fragment>
      ))}
      <div ref={end} />
    </div>
  );
}
