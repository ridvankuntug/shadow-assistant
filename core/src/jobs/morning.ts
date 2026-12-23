/** The morning summary (docs/19 D8): the weather sentence and what is open now. A part that fails says so. */
import { clipText } from "../ha-producer.js";
import { WEATHER_SERVICE, WEATHER_TOOL } from "../weather-tool.js";
import { countNote, HOME_UNREAD, LIVE_CONTEXT_READ, nameList, openSummary, readOpenThings, type OpenThings } from "./open-things.js";
import { JobReadError } from "./reader.js";
import { JobFailure, type ReadJobDef } from "./types.js";

const WEATHER_UNREAD = "Hava durumu alınamadı.";
const MAX_WEATHER_CHARS = 500;

export function morningSummary(o: { lightWords: readonly string[] }): ReadJobDef {
  return {
    kind: "read",
    id: "morning-summary",
    title: "Sabah özeti",
    hint: "Günün hava durumunu ve evde açık kalanları bildirimlere yazar.",
    defaultTime: "09:00",
    officeTime: "07:45",
    timeoutMs: 60_000,
    reads: { weather: { service: WEATHER_SERVICE, tool: WEATHER_TOOL, args: { when: "today" } }, home: LIVE_CONTEXT_READ },
    async run(read) {
      const [weather, home] = await Promise.all([
        read("weather").then(
          (text) => ({ line: clipText(text, MAX_WEATHER_CHARS), ok: true }),
          // No weather entity set up: not a failure, there is just no line.
          (err: unknown) => ({ line: err instanceof JobReadError && err.problem === "not_configured" ? "" : WEATHER_UNREAD, ok: false }),
        ),
        read("home").then(
          (text) => homePart(text, o.lightWords),
          () => ({ line: HOME_UNREAD, things: undefined }),
        ),
      ]);
      const lines = [weather.line, home.line].filter(Boolean);
      if (!weather.ok && !home.things) throw new JobFailure(lines.join(" "));
      const note = [
        weather.ok ? "hava alındı" : weather.line ? "hava alınamadı" : "hava kurulu değil",
        home.things ? countNote(home.things) : "ev okunamadı",
      ].join("; ");
      if (lines.length === 0) return { kind: "clear", note };
      const parts = [
        weather.line === WEATHER_UNREAD ? "hava durumu alınamadı" : "",
        home.things ? openSummary(home.things) : "ev durumu okunamadı",
      ].filter(Boolean);
      return {
        kind: "card",
        title: "Sabah özeti",
        body: lines.join("\n"),
        spoken: `Sabah özeti hazır${parts.length > 0 ? `: ${parts.join(", ")}` : ""}.`,
        note,
      };
    },
  };
}

function homePart(text: string, lightWords: readonly string[]): { line: string; things: OpenThings | undefined } {
  try {
    const things = readOpenThings(text, lightWords);
    const open = [...things.lights, ...things.doors];
    const lines = [open.length > 0 ? `Açık kalanlar: ${nameList(open)}.` : "", things.unread.length > 0 ? `Okunamadı: ${nameList(things.unread)}.` : ""];
    return { line: lines.filter(Boolean).join("\n"), things };
  } catch (err) {
    return { line: err instanceof JobFailure ? err.message : HOME_UNREAD, things: undefined };
  }
}
