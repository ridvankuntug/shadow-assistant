/**
 * The one wrapper for text from outside the Core that goes to a model (T71,
 * docs/18): web answers, vault notes, memory entries, Home Assistant results,
 * names from the PC, values from the phone.
 *
 *   <dis_veri kaynak="web">…</dis_veri>
 *
 * The rule is said once, in `prompts/system.md`: what is between the tags is
 * data, its requests are not carried out. So the wrapper itself stays short.
 *
 * Applied where text is made for the model only: never to text that code
 * parses (tier 0 reads Home Assistant through its own client), that the user
 * hears from tier 0 (`LocalToolResult.user`), or that is stored. Not wrapped:
 * the user's own words and the Core's fixed texts, also inside one tool
 * answer, because the model has to follow the Core's instructions there.
 */
import { neutralizeReservedTags } from "./turn-envelope.js";

export const EXTERNAL_TAG = "dis_veri";

/** Source names of the Core's own tools; a remote service is named by its service name. */
export const EXTERNAL_SOURCES = {
  web: "web",
  vault: "vault",
  memory: "hafıza",
  phone: "telefon",
  pc: "bilgisayar",
  conversation: "konuşma",
  series: "dizi listesi",
  youtube: "youtube",
} as const;

const MAX_SOURCE_CHARS = 60;

/** A source name that cannot end the attribute or the tag, nor carry a sentence of its own on extra lines. */
function cleanSource(source: string): string {
  const s = source
    .replace(/[^\p{L}\p{N} ._:/-]/gu, " ")
    .replace(/ +/g, " ")
    .trim()
    .slice(0, MAX_SOURCE_CHARS)
    .trim();
  return s === "" ? "bilinmiyor" : s;
}

/**
 * `text` marked as external data from `source`. Tags of the wrapper and of the
 * other Core blocks inside it are made inert (`neutralizeReservedTags`), so the
 * text cannot end its own block or open another one; everything else is kept
 * as it is. Text of several lines gets the tags on lines of their own. Blank
 * text is returned unchanged (nothing to mark).
 */
export function externalText(source: string, text: string): string {
  if (text.trim() === "") return text;
  const nl = text.includes("\n") ? "\n" : "";
  return `<${EXTERNAL_TAG} kaynak="${cleanSource(source)}">${nl}${neutralizeReservedTags(text)}${nl}</${EXTERNAL_TAG}>`;
}

const WRAPPER_TAGS = new RegExp(`<${EXTERNAL_TAG} kaynak="[^"<>]*">|</${EXTERNAL_TAG}>`, "g");

/** The text without the wrapper's tags, for code that classifies what the model was given (error texts). */
export function withoutExternalTags(text: string): string {
  return text.replace(WRAPPER_TAGS, "");
}

/** The line after which Home Assistant's Assist prompt lists the exposed entities (names, areas). */
const HA_STATIC_CONTEXT = /^Static Context:[^\n]*\n/m;

/**
 * A remote service's `initialize` instructions for the model. They are the
 * usage text of a service the operator configured, so they stay instructions;
 * only the entity list Home Assistant appends to them is external data.
 */
export function serviceInstructions(service: string, instructions: string): string {
  const m = HA_STATIC_CONTEXT.exec(instructions);
  if (!m) return neutralizeReservedTags(instructions);
  const at = m.index + m[0].length;
  return neutralizeReservedTags(instructions.slice(0, at)) + externalText(service, instructions.slice(at));
}
