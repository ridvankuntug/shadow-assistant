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
 * and an optional suffix after an apostrophe. Not a part of a longer value:
 * seconds, a range ("09:00-17:30"), an offset ("+03:00"), a hardware address.
 */
const CLOCK_TIME =
  /(?<![\p{L}\p{N}_:.,/+\-–−])(gece\s+)?([01]\d|2[0-3]):([0-5]\d)(?:['’](\p{L}+))?(?![\p{L}\p{N}_]|[.,/\-–−]\p{N}|:[\p{L}\p{N}:])/giu;

/** What stands right before a time that is said to be a clock time: "saat", "saati", "saat tam", "saat şu an". */
const AFTER_SAAT = /(?<!\p{L})saat(?:i|ler|leri)?:?\s+(?:(?:tam|şu\s+an|şu\s+anda)\s+)?$/iu;
/** "gece" said earlier in the same sentence ("Bu gece saat …"). */
const GECE_IN_SENTENCE = /(?<!\p{L})gece(?:nin|ye|den|ki|leri|leyin)?(?!\p{L})[^.!?\n]*$/iu;

/** The suffixes that are rewritten for the word they end up on, whatever harmony they are written with. */
const SUFFIXES: readonly [kind: "locative" | "ablative" | "dative" | "accusative" | "genitive", written: RegExp][] = [
  ["locative", /^[dt][ae](ki\p{L}*)?$/u], // "'da", also "'daki", "'dakiler"
  ["ablative", /^[dt][ae]n$/u],
  ["dative", /^y?[ae]$/u],
  ["accusative", /^y?[ıiuü]$/u],
  ["genitive", /^n?[ıiuü]n$/u],
];

/**
 * Puts a written suffix on the last spoken word: the one in "14:00'da" is
 * written for "sıfır", but the word said is "dört" → "dörtte". Undefined for a
 * suffix not in SUFFIXES.
 */
function withSuffix(words: string, written: string): string | undefined {
  const suffix = written.toLocaleLowerCase("tr-TR");
  for (const [kind, pattern] of SUFFIXES) {
    const match = pattern.exec(suffix);
    if (!match) continue;
    const vowel = words.match(/[aeıioöuü]/gu)?.at(-1) ?? "";
    const open = /[eiöü]/u.test(vowel) ? "e" : "a";
    const close = /[aı]/u.test(vowel) ? "ı" : /[ei]/u.test(vowel) ? "i" : /[ou]/u.test(vowel) ? "u" : "ü";
    const endsInVowel = /[aeıioöuü]$/u.test(words);
    const d = /[çfhkpsşt]$/u.test(words) ? "t" : "d";
    if (kind === "locative") return `${words}${d}${open}${match[1] ?? ""}`;
    if (kind === "ablative") return `${words}${d}${open}n`;
    // The rest begin with a vowel: "dört" softens ("dörde"), a final vowel takes a buffer letter ("ikiye").
    const stem = words.replace(/dört$/u, "dörd");
    if (kind === "genitive") return `${stem}${endsInVowel ? "n" : ""}${close}n`;
    return `${stem}${endsInVowel ? "y" : ""}${kind === "dative" ? open : close}`;
  }
  return undefined;
}

/**
 * Rewrites clock times to words for speech: "14:46" → "on dört kırk altı",
 * "13:05" → "on üç sıfır beş". The voices read these two right by themselves,
 * but "09:00" as "dokuz sıfır sıfır" and "00:05" as "sıfır sıfır beş"; here
 * they are "dokuz" and "gece on iki sıfır beş". Never used on displayed text.
 *
 * 00:xx is as likely a duration ("Videonun 00:45 anında"), so it is rewritten
 * only after "saat" or "gece". A time with an unknown suffix is left as it is.
 */
export function speakClockTimes(text: string): string {
  return text.replace(
    CLOCK_TIME,
    (whole: string, night: string | undefined, hh: string, mm: string, suffix: string | undefined, offset: number) => {
      const hour = Number(hh);
      const minute = Number(mm);
      let prefix = night ?? "";
      if (hour === 0 && night === undefined) {
        const before = text.slice(0, offset);
        if (!AFTER_SAAT.test(before)) return whole;
        if (!GECE_IN_SENTENCE.test(before)) prefix = "gece ";
      }
      let words = numberWords(hour === 0 ? 12 : hour);
      if (minute > 0) words += ` ${minute < 10 ? "sıfır " : ""}${numberWords(minute)}`;
      const spoken = suffix === undefined ? words : withSuffix(words, suffix);
      return spoken === undefined ? whole : prefix + spoken;
    },
  );
}
