/**
 * Learning of PC phrasings, pure part (T37, docs/11 "T37 / T17.11 learning for PC phrasings"):
 * turns one model turn that opened exactly one app, game or site on the PC into a pattern with the
 * spoken name as `<hedef>`, or into a reject reason. The PC counterpart of extract.ts; no I/O.
 *
 * The same idea, with the permission rows in place of the live context: a span of the utterance only
 * becomes `<hedef>` when the claim tier 0 uses (`claimPcTarget`) finds exactly one existing row for
 * it, and that is the row the model's call opened, with the same tool. Everything else is default deny:
 * - the turn: routed by default, ended `done`, not started by the wake word (a false wake must not
 *   teach anything), not a question, one single tool call in the whole turn (any refused or read call
 *   counts), run at level `write` (a fullscreen question, even answered with yes, is `confirm`);
 * - the tool: PC_LEARNABLE_TOOLS, narrowed by router.yaml `learning.pc_tools`;
 * - the words left over: plain words without digits, no app, game or site name, no negation, no word
 *   of a second clause (`direct.name_stop_words`), nothing about playing or watching something (the
 *   call only opened a window, so the words asked for more than the rule would do).
 *
 * Only the phrasing words and the tool leave this module, never a target name or a row id.
 */
import {
  compileLearnedRule,
  isPcLearnableTool,
  LEARNED_WORD,
  matchLearnedRules,
  TARGET_SLOT,
  TIER0_MAX_CHARS,
  type CompiledRouterConfig,
  type MatchText,
  type PcLearnableTool,
  type PcTargetClaim,
} from "../router-config.js";
import type { PcRowTarget } from "../pc/direct.js";
import { PC_SERVICE } from "../pc/tool-availability.js";
import { cleanTurkish, fold } from "../turkish.js";
import { isHomeNameWord, type ObservedCall } from "./extract.js";

/** A PC call that ended `done`, with the permission row it ran for (`ToolCallOrigin.pcRan`). */
export interface PcRan {
  tool: string;
  rowId: string;
}

export interface ObservedPcTurn {
  /** As `ObservedTurn`: `source: "default"`. */
  routedByDefault: boolean;
  completed: boolean;
  /** CORE_READ_ONLY. */
  readOnly: boolean;
  /** Started by "Hey Shadow" (T42). */
  wake: boolean;
  /** The raw text is a question (`isQuestionTurn`). */
  question: boolean;
  text: MatchText;
  /** The calls the gate saw. */
  calls: readonly ObservedCall[];
  /** Distinct tool calls of the turn, whether they reached the gate or not. */
  toolUses: number;
  /** What the turn's PC calls opened. */
  ran: readonly PcRan[];
}

export type PcRejectReason =
  | "not_default"
  | "not_done"
  | "read_only"
  | "wake"
  | "question"
  | "empty_text"
  | "too_long"
  | "extra_calls"
  | "denied"
  | "not_write"
  | "tool_error"
  | "tool_not_learnable"
  | "no_row"
  | "music_target"
  | "target_not_in_text"
  | "target_ambiguous"
  | "stray_number"
  | "bad_word"
  | "stop_word"
  | "negation"
  | "music_word"
  | "name_word_in_pattern"
  | "bare_name"
  | "round_trip";

export type PcResult<T> = { ok: true; value: T } | { ok: false; reason: PcRejectReason };
const reject = (reason: PcRejectReason): { ok: false; reason: PcRejectReason } => ({ ok: false, reason });

/** How a learned PC rule fills the call: the claimed row's own arguments. */
export interface PcBinding {
  target: "hedef";
}
export const PC_BINDING: PcBinding = { target: "hedef" };

/** The outcome signature of a PC phrasing: service + tool + binding. */
export const pcSignatureOf = (tool: string): string => [PC_SERVICE, tool, `target=${PC_BINDING.target}`].join("|");

/** A pattern learned from one PC turn; the store counts these (store.ts `ObservedPattern`). */
export interface PcExtracted {
  tokens: string[];
  service: typeof PC_SERVICE;
  tool: PcLearnableTool;
  domains: string[];
  keywords: string[];
  binding: PcBinding;
  signature: string;
}

/** Whether the whole turn may teach a phrasing; returns the opened row. */
export function checkPcTurn(turn: ObservedPcTurn, cfg: CompiledRouterConfig): PcResult<PcRan & { tool: PcLearnableTool }> {
  if (!turn.routedByDefault) return reject("not_default");
  if (!turn.completed) return reject("not_done");
  if (turn.readOnly) return reject("read_only");
  if (turn.wake) return reject("wake");
  if (turn.question) return reject("question");
  if (turn.text.folded === "") return reject("empty_text");
  if (turn.text.folded.length > TIER0_MAX_CHARS) return reject("too_long");
  const call = turn.calls[0];
  if (!call || turn.calls.length !== 1 || turn.toolUses !== 1) return reject("extra_calls");
  if (!call.allowed) return reject("denied");
  if (call.level !== "write") return reject("not_write");
  if (call.isError !== false) return reject("tool_error");
  if (call.service !== PC_SERVICE || !isPcLearnableTool(call.tool) || !cfg.learning.pcTools.has(call.tool)) return reject("tool_not_learnable");
  const ran = turn.ran[0];
  if (!ran || turn.ran.length !== 1 || ran.tool !== call.tool) return reject("no_row");
  return { ok: true, value: { tool: call.tool, rowId: ran.rowId } };
}

/** Rows that name an app, a game or a site; the others ("Bilgisayarı yeniden başlat", "Web araması") are fixed Core words. */
const NAMED_KINDS: ReadonlySet<string> = new Set(["app", "site", "steam", "epic", "battlenet"]);

/**
 * Folded words that turn the phrasing around: a negated verb ("açma", "açmayın", "açmasana", "açmaz",
 * "istemiyorum") or a word that says no. Also takes harmless words ("açmayı dener misin"): refusing is safe.
 */
const NEGATION = /m[ae](?:$|[yzsd])|m[iu]yor|^(?:degil|sakin|hayir|yok|asla|iptal|vazgec|istemem|olmaz)/;
/** Folded words about playing, listening or watching ("çal", but not "çalıştır"); "oyna" is for games. */
const MUSIC = /^(?:cal(?!is)|muzi[kg]|sarki|parca|dinle|izle|seyret|oynat|video|klip|album|playlist|radyo|podcast|film|dizi|bolum)/;

const nameKey = (s: string) => fold(cleanTurkish(s));

/** Music and YouTube turns are not learned (T37 with T35.3): neither from the site nor from an app of that name. */
const isMusicTarget = (row: PcRowTarget): boolean => /youtube/.test(nameKey(row.label)) || /(?:^|\.)youtube\.com$/.test(row.id);

/** The pattern of an eligible turn (`checkPcTurn`), or why there is none. `rows`: every permission row, on or off. */
export function extractPcPattern(
  text: MatchText,
  opened: PcRan & { tool: PcLearnableTool },
  rows: readonly PcRowTarget[],
  claim: PcTargetClaim,
  cfg: CompiledRouterConfig,
): PcResult<PcExtracted> {
  const row = rows.find((r) => r.rowId === opened.rowId);
  if (!row) return reject("no_row");
  if (isMusicTarget(row)) return reject("music_target");

  // The slot: every span the claim gives to the opened row.
  const words = text.display.split(" ");
  const offsets: number[] = [];
  let at = 0;
  for (const w of words) {
    offsets.push(at);
    at += w.length + 1;
  }
  const spans: Array<{ start: number; end: number }> = [];
  for (let i = 0; i < words.length; i++) {
    for (let j = i + 1; j <= Math.min(words.length, i + cfg.direct.maxNameWords); j++) {
      const s = offsets[i] as number;
      const e = (offsets[j - 1] as number) + (words[j - 1] as string).length;
      const name = text.original ? text.original(s, e) : text.display.slice(s, e);
      const target = claim(name, "open");
      if (target && target.rowId === opened.rowId && target.tool === opened.tool) spans.push({ start: i, end: j });
    }
  }
  if (spans.length === 0) return reject("target_not_in_text");
  // Nested spans ("steam" in "steam uygulamasını") are one name, the longest; two side by side are not.
  const widest = spans.reduce((a, b) => (b.end - b.start > a.end - a.start ? b : a));
  if (spans.some((x) => x.start < widest.start || x.end > widest.end)) return reject("target_ambiguous");

  const names = new Set(
    rows.filter((r) => NAMED_KINDS.has(r.kind)).flatMap((r) => [r.label, ...r.aliases].flatMap((n) => nameKey(n).split(" ")).filter((w) => w !== "" && !/^\d+$/.test(w))),
  );
  const tokens: string[] = [];
  for (let k = 0; k < words.length; k++) {
    if (k === widest.start) tokens.push(TARGET_SLOT);
    if (k >= widest.start && k < widest.end) continue;
    const w = words[k] as string;
    const folded = fold(w);
    if (/\d/.test(w)) return reject("stray_number");
    if (!LEARNED_WORD.test(w)) return reject("bad_word");
    if (isHomeNameWord(w, names)) return reject("name_word_in_pattern");
    if (cfg.direct.nameStopWords.has(folded)) return reject("stop_word");
    if (NEGATION.test(folded)) return reject("negation");
    if (MUSIC.test(folded)) return reject("music_word");
    tokens.push(w);
  }
  if (tokens.length < 2) return reject("bare_name");

  // Round trip: the stored rule, matched on this very text, claims the row that was opened.
  const def = { id: "lp-roundtrip", tokens, service: PC_SERVICE, tool: opened.tool, domains: [], keywords: [] };
  let hit;
  try {
    hit = matchLearnedRules(cfg, [compileLearnedRule(def, cfg.direct.maxNameWords)], text, undefined, claim);
  } catch {
    return reject("round_trip");
  }
  if (hit?.plan.pcTarget?.rowId !== opened.rowId) return reject("round_trip");
  return {
    ok: true,
    value: { tokens, service: PC_SERVICE, tool: opened.tool, domains: [], keywords: [], binding: { ...PC_BINDING }, signature: pcSignatureOf(opened.tool) },
  };
}
