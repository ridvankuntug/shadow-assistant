/**
 * Time and date questions without a model (T89): the text behind the tier-0
 * `clock-*` rules of router.yaml and the spoken form of a clock time.
 *
 * - `shadow-clock` / `clock` is no gateway tool: nothing is called (no Home
 *   Assistant, no model, no permission gate), the session answers from the
 *   Core's own clock. The model is not offered it.
 * - The zone is fixed to Europe/Istanbul: a Core on a host set to another zone
 *   still tells the home's time. The minute is said as it is, never rounded.
 */
import { numberWords } from "./numbers.js";

/** The reserved name in `clock-*` rules (services.ts RESERVED_SERVICE_NAMES); always available. */
export const CLOCK_SERVICE = "shadow-clock";
export const CLOCK_TOOL = "clock";
export const CLOCK_ASKS = ["time", "weekday", "date"] as const;
export type ClockAsk = (typeof CLOCK_ASKS)[number];

const ZONE = { timeZone: "Europe/Istanbul" } as const;
const TIME = new Intl.DateTimeFormat("tr-TR", { ...ZONE, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const WEEKDAY = new Intl.DateTimeFormat("tr-TR", { ...ZONE, weekday: "long" });
/** "23 Aralık 2026 Çarşamba". */
const DATE = new Intl.DateTimeFormat("tr-TR", { ...ZONE, day: "numeric", month: "long", year: "numeric", weekday: "long" });

/** The answer as shown, with digits; `speakClockTimes` makes the spoken form. */
export function clockAnswer(ask: ClockAsk, now: Date): string {
  switch (ask) {
    case "time":
      return `Saat ${TIME.format(now)}.`;
    case "weekday":
      return `Bugün günlerden ${WEEKDAY.format(now).toLocaleLowerCase("tr-TR")}.`;
    case "date":
      return `Bugün ${DATE.format(now)}.`;
  }
}

/**
 * A two-digit 24-hour time standing alone, with an optional "gece" before it
 * and an optional suffix after an apostrophe. Not a part of a longer number:
 * seconds, a range ("09:00-17:30"), an offset ("+03:00").
 */
const CLOCK_TIME =
  /(?<![\p{L}\p{N}_:.,/+\-–−])(gece\s+)?([01]\d|2[0-3]):([0-5]\d)(?:['’](\p{L}+))?(?![\p{L}\p{N}_]|[:.,/\-–−]\p{N})/giu;

/**
 * Rewrites clock times to words for speech: "14:46" → "on dört kırk altı",
 * "13:05" → "on üç sıfır beş". The voices read these two right by themselves,
 * but "09:00" as "dokuz sıfır sıfır" and "00:05" as "sıfır sıfır beş"; here
 * they are "dokuz" and "gece on iki sıfır beş". Never used on displayed text.
 */
export function speakClockTimes(text: string): string {
  return text.replace(CLOCK_TIME, (whole: string, night: string | undefined, hh: string, mm: string, suffix: string | undefined) => {
    const hour = Number(hh);
    const minute = Number(mm);
    // "00:00'da" is written for "sıfır"; it would not fit "on iki" ("on ikida").
    if (hour === 0 && minute === 0 && suffix !== undefined) return whole;
    const words = [hour === 0 ? `${night ?? "gece "}on iki` : `${night ?? ""}${numberWords(hour)}`];
    if (minute > 0) words.push(minute < 10 ? `sıfır ${numberWords(minute)}` : numberWords(minute));
    const spoken = words.join(" ");
    if (suffix === undefined) return spoken;
    // The suffix joins the last word; "dört" softens before a vowel ("dörde").
    return (/^[aeıioöuü]/iu.test(suffix) ? spoken.replace(/dört$/u, "dörd") : spoken) + suffix;
  });
}
