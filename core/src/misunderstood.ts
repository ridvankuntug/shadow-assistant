/**
 * The correction phrase (T28.3, docs/08 §T28.3 "Creation: the correction
 * phrase"): a short fixed utterance like "yanlış anladın" right after a turn
 * marks that turn as misunderstood. Recognized without a model, like
 * `parseVoiceConfirm`; the session checks it after the voice-confirmation
 * intercept and before the router.
 *
 * Only the whole utterance counts ("yanlış anladın, salonu kapat" is a normal
 * turn). Both sides go through `normalizeTurkish` (Turkish lower case,
 * diacritics stripped, punctuation dropped), so the Turkish and the ASCII
 * spelling ("yanlis anladin") and any case or punctuation match alike. The
 * wording never sets the cause (Kullanıcı kararı A): it is only a flag.
 */
import { normalizeTurkish } from "./permissions.js";

/**
 * The phrases (Kullanıcı kararı C: a constant, not a config key in v1; extend
 * it with a common mis-transcription after the live check, T28.3g).
 */
export const MISUNDERSTOOD_PHRASES: readonly string[] = [
  "yanlış anladın",
  "beni yanlış anladın",
  "yanlış anlaşıldı",
  "yanlış duydun",
  "beni yanlış duydun",
  "öyle demedim",
  "ben öyle demedim",
];

const NORMALIZED = new Set(MISUNDERSTOOD_PHRASES.map(normalizeTurkish));

/** Whether `text` is exactly one of the correction phrases (after normalization). */
export function parseMisunderstood(text: string): boolean {
  if (typeof text !== "string") return false;
  const n = normalizeTurkish(text);
  return n !== "" && NORMALIZED.has(n);
}
