/** The evening check (docs/19 D9): what is still open at night. A snapshot; it does not follow the lights afterwards. */
import { countNote, LIVE_CONTEXT_READ, HOME_UNREAD, nameList, readOpenThings } from "./open-things.js";
import { clockText } from "./schedule.js";
import { JobFailure, type ReadJobDef } from "./types.js";

export function eveningCheck(o: { lightWords: readonly string[] }): ReadJobDef {
  return {
    kind: "read",
    id: "evening-check",
    title: "Akşam kontrolü",
    hint: "Açık kalan ışık, kapı ve pencereleri bildirimlere yazar. Hepsi kapalıysa bildirim gelmez.",
    defaultTime: "23:00",
    timeoutMs: 60_000,
    reads: { home: LIVE_CONTEXT_READ },
    async run(read, { now }) {
      const text = await read("home").catch(() => {
        throw new JobFailure(HOME_UNREAD);
      });
      const t = readOpenThings(text, o.lightWords);
      const note = countNote(t);
      const open = t.lights.length + t.doors.length;
      if (open + t.unread.length === 0) return { kind: "clear", note };
      const title = [open > 0 ? `${open} şey açık` : "", t.unread.length > 0 ? `${t.unread.length} şey okunamadı` : ""].filter(Boolean).join(", ");
      const lines = [
        t.lights.length > 0 ? `Açık ışıklar: ${nameList(t.lights)}.` : "",
        t.doors.length > 0 ? `Açık kapı ve pencereler: ${nameList(t.doors)}.` : "",
        t.unread.length > 0 ? `Okunamadı: ${nameList(t.unread)}.` : "",
      ].filter(Boolean);
      return { kind: "card", title: `Akşam kontrolü: ${title}`, body: `Saat ${clockText(now)} itibarıyla:\n${lines.join("\n")}`, note };
    },
  };
}
