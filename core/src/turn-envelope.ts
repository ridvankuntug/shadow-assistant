/**
 * The user message of one model turn ("turn envelope", docs/07 §Tier switching)
 * and the fixed texts that go into it. Provider-neutral and dependency-free:
 * imported by session.ts (which must never load a provider SDK) and agent.ts.
 */

/**
 * First line of an escalatable tier-1 user message. `prompts/tier1.md` is
 * written conditionally on it, so one static system prompt serves every tier
 * (persistent mode) and the escalation rule applies only to marked messages.
 */
export const TIER1_MARKER = "[mod:hizli]";

/** Prompt for the stronger model when the cheap one escalated after running tools. */
export const ESCALATION_CONTINUE =
  "(Önceki adım bu isteği tamamlayamadı. Yukarıdaki araç sonuçlarını kullan, başarılı olmuş işlemleri tekrarlama ve kullanıcının son isteğini tamamla.)";

/**
 * Delimiters of the tier-0 exchange records the model did not see
 * (`system.md`: never answer what is between them; answer the request after
 * them). They keep the records apart from a question in the same message.
 */
export const DIRECT_NOTES_START = "<bilgi>";
export const DIRECT_NOTES_END = "</bilgi>";

/**
 * Names of the tags only Core writes: `<bilgi>` (above), `<hafiza>`
 * (memory/match.ts `renderMemoryBlock`), `<dizi_film>` (pc/sites.ts
 * `WATCH_BLOCK_START`) and `<dis_veri>` (external-text.ts). `system.md` gives
 * them a meaning, so the same tags typed by the user, or inside external text,
 * must not reach the model as tags.
 */
export const RESERVED_TAG_NAMES = ["bilgi", "hafiza", "dizi_film", "dis_veri"] as const;

/** What may hide between the characters of a tag: white space, control and invisible format characters, combining marks. */
const TAG_FILLER_CHARS = "\\s\\p{Cc}\\p{Cf}\\p{M}";
/** Turkish case variants of a letter (`</DİZİ_FİLM>`, `</dış_veri>`). */
const TAG_LETTERS: Record<string, string> = { i: "[iıİI]", s: "[sşSŞ]", g: "[gğGĞ]" };
const FILLER = `[${TAG_FILLER_CHARS}]*`;
/** Between the words of a name: any run of connectors ("_"), dashes, dots and filler, also none (`</dis__veri>`, `</dis-veri>`). */
const WORD_GAP = `[${TAG_FILLER_CHARS}\\p{Pc}\\p{Pd}\u2212.]*`;
/**
 * A tag name with filler between its characters. One class per gap: two runs
 * side by side would backtrack quadratically on a long run of spaces.
 */
const tagPattern = (name: string) =>
  name
    .split("_")
    .map((word) => [...word].map((c) => TAG_LETTERS[c] ?? c).join(FILLER))
    .join(WORD_GAP);

/**
 * Opening / closing / self-closing forms of a reserved tag, with spacing,
 * invisible characters, attributes and any case; also one without its `>`
 * (the text after it could supply one). The lookahead after the name keeps
 * longer names (`<bilgiler>`) untouched.
 */
const RESERVED_TAG = new RegExp(
  `<[/${TAG_FILLER_CHARS}]*(?:${RESERVED_TAG_NAMES.map(tagPattern).join("|")})(?!\\p{M}*[_-]*[\\p{L}\\p{N}])(?:[^<>]*>)?`,
  "giu",
);

/**
 * Text from the user (or a record holding it) or from outside with the reserved tags made
 * inert: only their angle brackets are replaced by `‹`/`›`, the way
 * `renderMemoryBlock` does it, so a typed `</dizi_film>` cannot close or fake a
 * Core block. Other `<`/`>` (e.g. "3 < 5", `<div>`) are left as they are.
 */
export function neutralizeReservedTags(text: string): string {
  return text.replace(RESERVED_TAG, (tag) => tag.replace(/</g, "‹").replace(/>/g, "›"));
}

/** Prefixes the tier-1 marker line to an already built turn envelope (agent.ts). */
export function withTier1Marker(prompt: string): string {
  return `${TIER1_MARKER}\n${prompt}`;
}

/**
 * Wraps tier-0 exchange records (`Kullanıcı: … / Shadow: …`) in the
 * delimiters; "" when there are none. Records hold user text, so reserved tags
 * in them are neutralized.
 */
export function wrapDirectNotes(notes: readonly string[]): string {
  const body = notes.map((n) => neutralizeReservedTags(n.trim())).filter((n) => n !== "");
  if (body.length === 0) return "";
  return [DIRECT_NOTES_START, ...body, DIRECT_NOTES_END].join("\n");
}

/**
 * The user message of one model turn: the tier-1 marker line (escalatable
 * turns only), delimited tier-0 records, an optional memory block (docs/06),
 * an optional PC block (T35.1: the open series / film services, `pc/sites.ts`
 * `watchServicesBlock`), an optional Core note about this request (T73.2:
 * it runs late), then the user's text. Per-turn facts go here, not in
 * the system prompt, so the cached prompt prefix stays the same. The user's
 * text has its reserved tags neutralized, so the Core blocks above stay the
 * only real ones (T35.1 review). The text must be the raw user text: to mark
 * an already built envelope use `withTier1Marker`.
 */
export function buildTurnEnvelope(e: {
  text: string;
  escalatable?: boolean;
  notes?: readonly string[];
  memoryBlock?: string;
  pcBlock?: string;
  coreNote?: string;
}): string {
  const parts: string[] = [];
  if (e.escalatable) parts.push(TIER1_MARKER);
  const notes = wrapDirectNotes(e.notes ?? []);
  if (notes) parts.push(notes);
  if (e.memoryBlock?.trim()) parts.push(e.memoryBlock.trim());
  if (e.pcBlock?.trim()) parts.push(e.pcBlock.trim());
  if (e.coreNote) parts.push(e.coreNote);
  parts.push(neutralizeReservedTags(e.text));
  return parts.join("\n");
}
