import type { AnswerView } from "../assistant/state.ts";
import { Drawer } from "./Panels.tsx";
import { formatTime } from "./strings.ts";

/** "Yanıt" (T88.4): the question and the whole answer an inbox item points to, as the history shows them. */
export function AnswerPanel({ answer, connected, onClose }: { answer: AnswerView | null; connected: boolean; onClose: () => void }) {
  return (
    <Drawer title="Yanıt" onClose={onClose}>
      {answer?.status === "ready" ? (
        <ol className="history">
          {answer.items.map((item) => (
            <li key={item.role} className={`history-item history-${item.role}`}>
              <span className="history-meta">
                {item.role === "user" ? "Sen" : "Shadow"} · {formatTime(item.ts)}
              </span>
              <p>{item.text}</p>
              {item.state === "cancelled" && <p className="msg-note">Yarıda kesildi</p>}
            </li>
          ))}
        </ol>
      ) : (
        <p className="hint" role="status">
          {connected ? "Yükleniyor…" : "Bağlantı yok."}
        </p>
      )}
    </Drawer>
  );
}
