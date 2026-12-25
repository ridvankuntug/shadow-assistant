/**
 * Text Whisper writes when nobody spoke (T95.4): credits it learned from subtitles. whisper-svc's
 * voice filter keeps most of it away (services/whisper-svc/README.md), not all.
 *
 * Only credits nobody says to an assistant belong here. Whisper is also known for "İzlediğiniz için
 * teşekkür ederim", "Teşekkürler" and "Abone olmayı unutmayın"; those can be real speech (dictated, or
 * an answer), so they stay out: a phantom turn costs less than an ignored sentence.
 */
import { cleanTurkish, fold } from "./turkish.js";

/** Folded, without spaces and punctuation; Whisper may write the same credit several times. */
const PHANTOM_RE = /^(?:altyazimk|subtitlesbytheamaraorgcommunity)+$/;

/** Whether `text` is nothing but such a credit. One inside other words does not count. */
export function isPhantomText(text: string): boolean {
  // cleanTurkish drops a suffix after an apostrophe: "Altyazı MK'dan" is an answer, not the credit.
  if (/['’]\p{L}/u.test(text)) return false;
  return PHANTOM_RE.test(fold(cleanTurkish(text)).replaceAll(" ", ""));
}
