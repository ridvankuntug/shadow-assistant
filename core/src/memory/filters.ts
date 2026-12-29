/**
 * Memory filters (docs/06-memory.md §Filters, task M2).
 *
 * They run twice:
 *   - on the extractor's input (`redactForExtraction`, `redactTurn`): secrets
 *     and personal numbers are replaced with `[gizli]`, lines that mention a
 *     vault `Private` path are dropped, and the assistant text of a turn that
 *     used a `shadow-vault` or the health tool is dropped. Health, permission-like and
 *     time-bound wording is kept (the model needs the context);
 *   - on every proposed memory text (`rejectReason`): any hit rejects the text.
 *
 * | Filter          | Input          | Output |
 * |-----------------|----------------|--------|
 * | secret          | replace        | reject |
 * | personal_number | replace        | reject |   (also e-mail addresses, T55)
 * | health          | keep           | reject |
 * | private_path    | drop line/turn | reject |
 * | permission      | keep           | reject |
 * | transient       | keep           | reject |
 * | tombstone       | –              | reject |
 * | lesson          | keep           | reject (kind `lesson` only) |
 *
 * A `lesson` entry (T5) replaces the `permission` row with a stricter rule:
 * its text must be one of two fixed templates ("<target> → önce onay iste." /
 * "<target> → asla yapma.", T5.4; formatLesson/parseLesson) and the target
 * must pass lessonTargetRejectReason; doubtful wording is rejected.
 *
 * Every filter first normalizes the text (`normalizeText`: invisible format
 * characters such as ZWSP/ZWJ/soft hyphen/BOM removed, then NFKC), so "ş"
 * written as s + combining cedilla, or a word split by a zero-width space, is
 * the same as the plain spelling. The redaction functions return the
 * normalized text (it only goes to the extractor; the difference is
 * invisible). Keyword filters then match on a lower-cased (Turkish rules),
 * diacritic-folded copy (`fold` from turkish.ts), so "ŞİFRE", "şifre" and
 * "sifre" are the same. This module never logs; callers log `formatFilterCounts(counts)`,
 * which holds filter names and numbers only, never text.
 */
import { fold } from "../turkish.js";
import { LESSON_RULES, type LessonRule, type MemoryKind } from "./types.js";

/**
 * vault.ts `VAULT_SERVER_NAME`, copied so this pure module does not load the
 * agent SDK through vault.ts; a test keeps the two equal.
 */
export const VAULT_SERVER = "shadow-vault";
/** health/tool.ts `HEALTH_SERVICE`, copied for the same reason. */
export const HEALTH_SERVER = "shadow-health";

export type FilterName =
  | "secret"
  | "personal_number"
  | "health"
  | "private_path"
  | "permission"
  | "transient"
  | "tombstone"
  | "lesson";

/** Replacement for a redacted value. */
export const REDACTED = "[gizli]";

export type FilterCounts = Partial<Record<FilterName, number>>;

function add(counts: FilterCounts, name: FilterName, n = 1): void {
  if (n > 0) counts[name] = (counts[name] ?? 0) + n;
}

/** Adds `b` into `a` (for aggregating counts over a pass). */
export function mergeFilterCounts(a: FilterCounts, b: FilterCounts): FilterCounts {
  for (const [k, v] of Object.entries(b) as [FilterName, number][]) add(a, k, v);
  return a;
}

/** Log form: `secret=2 health=1` (names and numbers only). Empty string when nothing was filtered. */
export function formatFilterCounts(counts: FilterCounts): string {
  return (Object.entries(counts) as [FilterName, number][])
    .filter(([, v]) => v > 0)
    .map(([k, v]) => `${k}=${v}`)
    .join(" ");
}

// ---------------------------------------------------------------------------
// Normalized matching copy

/**
 * Invisible characters that can split a word without changing how it looks:
 * all format characters (\p{Cf}: ZWSP, ZWNJ, ZWJ, soft hyphen, BOM, word
 * joiner, bidi controls …) and the combining grapheme joiner.
 */
const INVISIBLE = /[\p{Cf}͏]/gu;

/**
 * Removes invisible characters, then applies NFKC (composes s + U+0327 into
 * "ş", maps full-width and other compatibility forms to plain ones). Every
 * filter works on this form, and redaction output is in this form.
 */
export function normalizeText(text: string): string {
  return text.replace(INVISIBLE, "").normalize("NFKC");
}

/**
 * Lower-case (Turkish rules) + diacritic fold, one UTF-16 unit for one: an
 * index in the result is the same index in the input, so a match found on the
 * folded copy can be cut from the original. Characters whose lower case has a
 * different length are kept as they are.
 */
function matchForm(text: string): string {
  // Fast path (per-character locale calls are slow on long input): lower-casing
  // never shortens a character, so an unchanged total length means every
  // character kept its length and the indexes still line up.
  const whole = text.toLocaleLowerCase("tr-TR");
  if (whole.length === text.length) return fold(whole);
  let out = "";
  for (const ch of text) {
    const lower = ch.toLocaleLowerCase("tr-TR");
    out += fold(lower.length === ch.length ? lower : ch);
  }
  return out;
}

const L = "\\p{L}\\p{N}"; // word characters for boundaries
const B = `(?<![${L}])`; // word start
const E = `(?![${L}])`; // word end

function wordRegex(alternatives: readonly string[]): RegExp {
  return new RegExp(`${B}(?:${alternatives.join("|")})${E}`, "u");
}

// ---------------------------------------------------------------------------
// Redaction with origin tracking

/** A range of the original text that a rule hid; `url` marks URL credentials (`user:pass`, the `@` right after). */
interface HiddenRange {
  start: number;
  end: number;
  url: boolean;
}

/**
 * Text that rules redact pass by pass (T55.3). Every character of the current
 * text remembers the range of the original text it stands for (a marker
 * character: the whole range its cut covered), so the e-mail rule can see
 * which original characters the number and secret rules hid and merge its
 * addresses with them instead of cutting across their markers.
 */
class Redaction {
  /** For each character of `text`: start and end of the original range it stands for (both nondecreasing). */
  private from: Int32Array;
  private to: Int32Array;
  readonly ranges: HiddenRange[] = [];

  constructor(public text: string) {
    this.from = new Int32Array(text.length);
    this.to = new Int32Array(text.length);
    for (let i = 0; i < text.length; i++) {
      this.from[i] = i;
      this.to[i] = i + 1;
    }
  }

  /** The original range behind the current characters [start, end) (end > start). */
  origin(start: number, end: number): [number, number] {
    return [this.from[start]!, this.to[end - 1]!];
  }

  /** Replaces the sorted, disjoint, non-empty spans [start, end) of the current text with REDACTED. */
  cut(spans: readonly [number, number][], url = false): number {
    if (spans.length === 0) return 0;
    const parts: string[] = [];
    const length = this.text.length + spans.reduce((n, [s, e]) => n + REDACTED.length - (e - s), 0);
    const from = new Int32Array(length);
    const to = new Int32Array(length);
    let last = 0;
    let at = 0;
    const keep = (end: number) => {
      parts.push(this.text.slice(last, end));
      from.set(this.from.subarray(last, end), at);
      to.set(this.to.subarray(last, end), at);
      at += end - last;
    };
    for (const [start, end] of spans) {
      keep(start);
      const [s, e] = this.origin(start, end);
      this.ranges.push({ start: s, end: e, url });
      parts.push(REDACTED);
      from.fill(s, at, at + REDACTED.length);
      to.fill(e, at, at + REDACTED.length);
      at += REDACTED.length;
      last = end;
    }
    keep(this.text.length);
    this.text = parts.join("");
    this.from = from;
    this.to = to;
    return spans.length;
  }
}

/** Cuts every match of global `re` for which `span` returns a span (offsets into the current text). */
function cutMatches(r: Redaction, re: RegExp, span: (m: RegExpMatchArray & { index: number }) => [number, number] | undefined): number {
  const spans: [number, number][] = [];
  for (const m of r.text.matchAll(re)) {
    const s = span(m as RegExpMatchArray & { index: number });
    if (s) spans.push(s);
  }
  return r.cut(spans);
}

// ---------------------------------------------------------------------------
// Secrets

/**
 * Replace-all rules applied to the (normalized) text, in order. `$1` keeps a
 * prefix; `accept` can veto a match.
 */
const SECRET_PATTERNS: readonly { re: RegExp; keep?: boolean; accept?: (match: string, prefix: string) => boolean }[] = [
  // An explicit `Authorization:` header: the value is a credential whatever it
  // looks like ("authorization: bearer abcdefgh"), scheme any case or absent.
  { re: /\b(Authorization\s*:\s*(?:(?:Bearer|Basic)\s+)?)[A-Za-z0-9._~+/=-]{8,}/gi, keep: true },
  // Bearer/Basic in free text, any case ("bearer", "BASIC"). A non-canonical
  // spelling needs a token-looking value, so "basic settings" stays prose.
  {
    re: /\b(Bearer\s+|Basic\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
    keep: true,
    accept: (m, prefix) => {
      const word = prefix.trimEnd();
      if (word === "Bearer" || word === "Basic") return true;
      const value = m.slice(prefix.length);
      return /[0-9._~+/=-]/.test(value) || (/[a-z]/.test(value) && /[A-Z]/.test(value));
    },
  },
  // Known token formats.
  {
    re: /(?<![A-Za-z0-9])(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,})/g,
  },
  // JWT.
  { re: /(?<![A-Za-z0-9])eyJ[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+){0,2}/g },
  // Long hex run (≥ 20).
  { re: /(?<![A-Za-z0-9])[0-9a-fA-F]{20,}(?![A-Za-z0-9])/g },
];

const SCHEME_CHAR = /[a-z0-9+.-]/i;
/** `user:pass@` right after "://" (sticky; each part stops at the first character outside its class). */
const URL_USERINFO = /[^\s/:@]+:[^\s/@]+@/y;

/**
 * URL with credentials: scheme://user:pass@ → scheme://[gizli]@. Not one
 * regex: `\b[a-z][a-z0-9+.-]*://` retried from every position of a long
 * "a-a-a-…" run is quadratic. Instead every "://" is found with indexOf and
 * its scheme is scanned backwards, at most 32 characters.
 */
function redactUrlCredentials(r: Redaction): number {
  const text = r.text;
  const spans: [number, number][] = [];
  for (let at = text.indexOf("://"); at !== -1; at = text.indexOf("://", at + 3)) {
    let start = at;
    while (start > 0 && at - start < 32 && SCHEME_CHAR.test(text.charAt(start - 1))) start--;
    // A scheme starts with a letter: skip leading digits and symbols.
    while (start < at && !/[a-z]/i.test(text.charAt(start))) start++;
    if (start === at) continue;
    // Word boundary before the scheme (also rejects a scheme longer than 32).
    if (start > 0 && /[\p{L}\p{N}_]/u.test(text.charAt(start - 1))) continue;
    const userStart = at + 3;
    URL_USERINFO.lastIndex = userStart;
    const m = URL_USERINFO.exec(text);
    if (!m) continue;
    // `user:pass` is cut; the `@` stays.
    spans.push([userStart, userStart + m[0].length - 1]);
  }
  return r.cut(spans, true);
}

/** Long base64-like run (≥ 20): only with digits and both letter cases, so words and ids are not hit. */
const BASE64_RUN = /(?<![A-Za-z0-9+/_-])[A-Za-z0-9+/_-]{20,}={0,2}(?![A-Za-z0-9+/_-])/g;
function looksRandom(run: string): boolean {
  return /\d/.test(run) && /[a-z]/.test(run) && /[A-Z]/.test(run);
}

/**
 * Secret keywords (on the match form). Each is followed by a value; see
 * KEYWORD_VALUE. `anahtar` is also a physical key, so for output it rejects
 * only together with a value (see STRONG_SECRET_WORDS).
 */
const SECRET_KEYWORD = [
  "sifre\\p{L}*",
  "parola\\p{L}*",
  "anahtar\\p{L}*",
  "token\\p{L}*",
  "api[\\s_-]?(?:key|anahtar\\p{L}*)s?",
  "apikey",
  "password",
  "passwd",
  "passcode",
  "passphrase",
  "secret",
  "pin(?:['’]?(?:i|im|imi|in|ini|e|de|le))?(?:\\s+kod\\p{L}*)?",
].join("|");

/**
 * keyword + separator + value. After `:`/`=` any token is a value; after plain
 * whitespace (and optional filler words) only a quoted string or a token with
 * a digit or a symbol is (so "şifremi değiştirdim" is not a value).
 */
const KEYWORD_VALUE = new RegExp(
  `${B}(?:${SECRET_KEYWORD})${E}` +
    `(?:\\s*[:=]\\s*(?<sep>"[^"\\n]+"|'[^'\\n]+'|“[^”\\n]+”|[^\\s]+)` +
    `|(?:\\s+(?:is|de|da|ise|su|soyle|olarak|->|→))*\\s+(?<bare>"[^"\\n]+"|'[^'\\n]+'|“[^”\\n]+”|[^\\s]*[\\p{N}@#$%^&*_+=<>|\\\\/~][^\\s]*))`,
  "gu",
);

/**
 * Strong labels in a form that is followed by its value (nominative or
 * possessive: "şifre", "şifrem", "şifresi", "token", "password"; not the object
 * form "şifremi", "şifresini"). After them a letter-only word is a value too
 * ("Wifi şifrem bulutlar", "token abcdefgh"), unless it is in VALUELESS_WORDS
 * ("şifrem nedir", "şifresi değişti").
 */
const STRONG_LABEL = [
  "sifre(?:m|n|si|miz|niz|leri)?",
  "parola(?:m|n|si|miz|niz|lari)?",
  "token(?:['’]?(?:i|im|in|imiz|iniz|lari))?",
  "password",
  "passwd",
  "passcode",
  "passphrase",
  "pin(?:['’]?(?:i|im|in))?(?:\\s+kod(?:u|um|un))?",
].join("|");

/** Fillers between a label and its value (as in KEYWORD_VALUE). */
const FILLER = "is|de|da|ise|su|soyle|olarak";

/**
 * Words after a strong label that are not its value (match form): fillers,
 * question words, conjunctions, verbs about the secret itself. A heuristic: an
 * unlisted word is redacted (over-redaction costs the extractor one word; a
 * missed value leaks the secret).
 */
const VALUELESS_WORDS = [
  FILLER,
  "kod\\p{L}*|ve|veya|ya|ile|icin|gibi|ama|fakat|ki|mi|mu|ne|nedir|neydi|nerede|hangi\\p{L}*|kim\\p{L}*|bu|o|bir|cok|en|hep|hala|artik|yine|da",
  "var\\p{L}*|yok\\p{L}*|lazim|gerek\\p{L}*|degis\\p{L}*|unut\\p{L}*|hatirla\\p{L}*|sifirla\\p{L}*|yenile\\p{L}*|guncelle\\p{L}*",
  "olustur\\p{L}*|belirle\\p{L}*|ayarla\\p{L}*|gir\\p{L}*|sor\\p{L}*|gonder\\p{L}*|bil\\p{L}*|yaz\\p{L}*|kaydet\\p{L}*|paylas\\p{L}*",
  "sure\\p{L}*|sayi\\p{L}*|limit\\p{L}*|yonetici\\p{L}*|alan\\p{L}*|kutu\\p{L}*|ekran\\p{L}*|kurtarma\\p{L}*|sifirlama\\p{L}*",
  "and|or|for|of|to|the|a|an|was|are|reset|change\\p{L}*|manager|field|expired|expires|count",
].join("|");

const STRONG_LETTER_VALUE = new RegExp(
  `${B}(?:${STRONG_LABEL})${E}(?:\\s+(?:${FILLER})${E})*\\s+(?!(?:${VALUELESS_WORDS})${E})(?<word>\\p{L}\\S*)`,
  "gu",
);

/**
 * The value is only an earlier rule's marker, quotes and trailing punctuation
 * aside. The punctuation strip also takes the marker's own "]", hence the
 * comparison with "[gizli".
 */
function isOnlyMarker(value: string): boolean {
  const start = /^["'“]/.test(value) ? 1 : 0;
  const end = trimValueEnd(value, start, value.length, true);
  return value.slice(start, end) === REDACTED.slice(0, -1);
}

/** Mentioning these in a memory text is enough to reject it (they never belong in memory). */
const STRONG_SECRET_WORDS = wordRegex([
  "sifre\\p{L}*",
  "parola\\p{L}*",
  "password",
  "passwd",
  "passcode",
  "passphrase",
  "pin(?:['’]?(?:i|im|imi|in|ini|e|de|le))?(?:\\s+kod\\p{L}*)?",
  "api[\\s_-]?(?:key|anahtar\\p{L}*)s?",
  "apikey",
]);

const TRAILING_PUNCT = /[.,;:!?)\]]/;
const TRAILING_PUNCT_OR_QUOTE = /[.,;:!?)\]"'”]/;

/**
 * Trailing sentence punctuation (and closing quotes with `quotes`) is not part
 * of a value. One backward scan: a `[…]*$` regex retried from every position
 * would be quadratic on a long punctuation run.
 */
function trimValueEnd(original: string, start: number, end: number, quotes = false): number {
  const re = quotes ? TRAILING_PUNCT_OR_QUOTE : TRAILING_PUNCT;
  while (end > start && re.test(original.charAt(end - 1))) end--;
  return end;
}

/**
 * Replaces secrets with REDACTED; returns the new text (normalized, see
 * normalizeText) and how many were replaced.
 */
export function redactSecrets(text: string): { text: string; count: number } {
  const r = new Redaction(normalizeText(text));
  const count = cutSecrets(r);
  return { text: r.text, count };
}

/** The secret rules on `r` (normalized), in order; returns how many values were cut. */
function cutSecrets(r: Redaction): number {
  let count = redactUrlCredentials(r);
  for (const { re, keep, accept } of SECRET_PATTERNS) {
    count += cutMatches(r, re, (m) => {
      const p = m[1] ?? "";
      if (accept && !accept(m[0], p)) return undefined;
      return [m.index + (keep ? p.length : 0), m.index + m[0].length];
    });
  }
  count += cutMatches(r, BASE64_RUN, (m) => (looksRandom(m[0]) ? [m.index, m.index + m[0].length] : undefined));
  // Keyword + value: find on the match form (same length as `out`), cut from `out`.
  const out = r.text;
  const form = matchForm(out);
  const cuts: [number, number][] = [];
  const addCut = (index: number, whole: string, value: string | undefined) => {
    if (value === undefined) return;
    const end0 = index + whole.length;
    const start = end0 - value.length;
    // A value that is only an earlier rule's marker (`api_key: sk-…`) has
    // nothing left to hide; a partly redacted one ("abc [gizli] xyz") is
    // replaced whole, or its other words would leak.
    if (isOnlyMarker(out.slice(start, end0))) return;
    const end = trimValueEnd(out, start, end0);
    if (end > start) cuts.push([start, end]);
  };
  for (const m of form.matchAll(KEYWORD_VALUE)) addCut(m.index, m[0], m.groups?.sep ?? m.groups?.bare);
  for (const m of form.matchAll(STRONG_LETTER_VALUE)) addCut(m.index, m[0], m.groups?.word);
  // Both rules can find the same value ("password is hunter2"): merge overlaps.
  cuts.sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const [start, end] of cuts) {
    const prev = merged[merged.length - 1];
    if (prev && start < prev[1]) prev[1] = Math.max(prev[1], end);
    else merged.push([start, end]);
  }
  return count + r.cut(merged);
}

/** `text` must already be normalized. */
function hasSecret(text: string): boolean {
  if (redactSecrets(text).count > 0) return true;
  return STRONG_SECRET_WORDS.test(matchForm(text));
}

// ---------------------------------------------------------------------------
// Personal numbers

/** Luhn checksum for card-like digit runs. */
export function luhnValid(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return sum % 10 === 0;
}

const IBAN_TR = /(?<![A-Za-z0-9])TR(?:\s?\d){24}(?!\d)/gi;
/**
 * A run of digit groups joined by short separators (whitespace incl. newline
 * and NBSP, ".", "-"). Separators and digits are disjoint, so the match is
 * linear. Cards and TC numbers are looked for inside a run (see digitRunSpans).
 */
const DIGIT_RUN = /\d+(?:[\s.-]{1,3}\d+)*/g;
const DIGIT_GROUP = /\d+/g;

/** TC kimlik checksum (digits 10 and 11). `d` is 11 digits, first non-zero. */
function tcValid(d: string): boolean {
  const n = [...d].map((c) => c.charCodeAt(0) - 48);
  const odd = n[0]! + n[2]! + n[4]! + n[6]! + n[8]!;
  const even = n[1]! + n[3]! + n[5]! + n[7]!;
  if ((((odd * 7 - even) % 10) + 10) % 10 !== n[9]) return false;
  return n.slice(0, 10).reduce((a, b) => a + b, 0) % 10 === n[10];
}

/** Words right before a digit run that make it a card or TC number (match form). */
const NUMBER_CONTEXT = wordRegex([
  "t\\.?c\\.?",
  "tckn",
  "kimlik\\p{L}*",
  "kart\\p{L}*",
  "kredi",
  "card",
  "credit",
  "visa",
  "mastercard",
]);
/** How far before a run NUMBER_CONTEXT is looked for. */
const CONTEXT_WINDOW = 40;

/**
 * Card numbers and TC kimlik numbers in one digit run, as [start, end] offsets
 * into `text`.
 *
 * Groups of one digit join others only with a TC/kimlik/kart word just before
 * the run ("Kart 4 111 1111 1111 1111", "TC 1 000 000 0146") and only when the
 * joined digits pass the checksum (Luhn / TC); otherwise "1 2 3 … 10" is a
 * list, not a number, and single digits stand alone.
 *
 * - Card: 13–19 digits passing Luhn, made of whole groups. Sub-runs starting
 *   at each group are tried (longest first), so a trailing or leading number
 *   ("4111 1111 1111 1111 5 yıldır") does not hide the card.
 * - TC kimlik: 11 digits, first non-zero, either one group of its own or the
 *   whole run ("100 000 001 46"), not after ".", "," or "+". No
 *   checksum: a mistyped number is just as private.
 */
function digitRunSpans(text: string, runStart: number, run: string): [number, number][] {
  const groups = [...run.matchAll(DIGIT_GROUP)].map((g) => ({ start: runStart + g.index, digits: g[0] }));
  const spans: [number, number][] = [];
  const used = new Set<number>();
  const context = NUMBER_CONTEXT.test(matchForm(text.slice(Math.max(0, runStart - CONTEXT_WINDOW), runStart)));
  for (let i = 0; i < groups.length; i++) {
    let digits = "";
    let best = -1;
    // At most 19 digits: the inner loop is bounded, the whole pass is linear.
    for (let j = i; j < groups.length && digits.length + groups[j]!.digits.length <= 19; j++) {
      // Without context single digits are counts and list items, not number groups.
      if (!context && j > i && (groups[i]!.digits.length < 2 || groups[j]!.digits.length < 2)) break;
      digits += groups[j]!.digits;
      if (digits.length >= 13 && luhnValid(digits)) best = j;
    }
    if (best < 0) continue;
    const last = groups[best]!;
    spans.push([groups[i]!.start, last.start + last.digits.length]);
    for (let k = i; k <= best; k++) used.add(k);
    i = best;
  }
  // Not a decimal part ("3,10000000146") and not an international phone ("+49 30 1234567").
  const beforeOk = (at: number) => at === 0 || !/[.,+]/.test(text.charAt(at - 1));
  const isTc = (d: string) => d.length === 11 && d.charAt(0) !== "0";
  const allDigits = groups.map((g) => g.digits).join("");
  const grouped =
    groups.length > 1 &&
    (groups.every((g) => g.digits.length >= 2) || (context && isTc(allDigits) && tcValid(allDigits)));
  if (spans.length === 0 && grouped && isTc(allDigits) && beforeOk(runStart)) {
    return [[runStart, runStart + run.length]];
  }
  groups.forEach((g, k) => {
    if (!used.has(k) && isTc(g.digits) && beforeOk(g.start)) spans.push([g.start, g.start + g.digits.length]);
  });
  return spans.sort((a, b) => a[0] - b[0]);
}

/** Turkish numbers: +90 / 0090 / 0 prefix optional, area or mobile code 2xx-5xx, then 3+2+2. */
const PHONE_TR = /(?<![\d+])(?:(?:\+\s?90|0090|0)[\s.-]?)?\(?[2-5]\d{2}\)?[\s.-]?\d{3}[\s.-]?\d{2}[\s.-]?\d{2}(?!\d)/g;
/** International: + country code and 7-14 more digits in groups. */
const PHONE_INTL = /(?<![\d+])\+\d{1,3}(?:[\s.-]?\(?\d{1,4}\)?){2,5}(?!\d)/g;

const digitCount = (s: string) => s.replace(/\D/g, "").length;

/**
 * An e-mail address (T55): local part, `@`, dotted domain ending in a letter
 * label of two or more. Personal contact data like a phone number, so it
 * counts as `personal_number`. Not after a local-part character (no match
 * starts inside a word); `@kullanici` (no domain) is not an address.
 */
const EMAIL = /(?<![\p{L}\p{N}._%+-])[\p{L}\p{N}._%+-]+@(?:[\p{L}\p{N}-]+\.)+\p{L}{2,}(?![\p{L}\p{N}-])/gu;

/**
 * Replaces e-mail addresses with REDACTED (a text on its own). In
 * redactForExtraction the addresses are merged with the number and secret
 * rules' ranges instead (see hideEmails).
 */
export function redactEmails(text: string): { text: string; count: number } {
  let count = 0;
  const out = normalizeText(text).replace(EMAIL, () => {
    count++;
    return REDACTED;
  });
  return { text: out, count };
}

/** Replaces IBANs, card numbers (Luhn), TC kimlik numbers and phone numbers with REDACTED. */
export function redactPersonalNumbers(text: string): { text: string; count: number } {
  const r = new Redaction(normalizeText(text));
  const count = cutPersonalNumbers(r);
  return { text: r.text, count };
}

/** The number rules on `r` (normalized), in order; returns how many numbers were cut. */
function cutPersonalNumbers(r: Redaction): number {
  const whole = (accept: (m: string) => boolean) => (m: RegExpMatchArray & { index: number }): [number, number] | undefined =>
    accept(m[0]) ? [m.index, m.index + m[0].length] : undefined;
  let count = cutMatches(r, IBAN_TR, whole(() => true));
  const runs: [number, number][] = [];
  // A loop, not push(...spans): one long run can give more spans than a call takes arguments.
  for (const m of r.text.matchAll(DIGIT_RUN)) for (const span of digitRunSpans(r.text, m.index!, m[0])) runs.push(span);
  count += r.cut(runs);
  count += cutMatches(
    r,
    PHONE_TR,
    whole((m) => {
      const n = digitCount(m);
      return n >= 10 && n <= 12;
    }),
  );
  count += cutMatches(
    r,
    PHONE_INTL,
    whole((m) => {
      const n = digitCount(m);
      return n >= 8 && n <= 15;
    }),
  );
  return count;
}

// ---------------------------------------------------------------------------
// Health (output only)

const HEALTH = wordRegex([
  // Turkish (match form: folded, lower case)
  "ilac\\p{L}*",
  "doz(?:u|unu|un|a|da|dan|lar\\p{L}*|aj\\p{L}*)?",
  "hap(?:i|in|ini|im|imi|imin|lar\\p{L}*|ta|tan)?",
  "teshis\\p{L}*",
  "tani(?:si|sini|siyla|lar\\p{L}*|\\s+kon\\p{L}*)?",
  "hastalig\\p{L}*",
  "hastalik\\p{L}*",
  "hastane\\p{L}*",
  "ameliyat\\p{L}*",
  "tansiyon\\p{L}*",
  "kolesterol\\p{L}*",
  "diyabet\\p{L}*",
  "seker\\s+hasta\\p{L}*",
  "insulin\\p{L}*",
  "depresyon\\p{L}*",
  "antidepresan\\p{L}*",
  "anksiyete\\p{L}*",
  "panik\\s+atak\\p{L}*",
  "terapi\\p{L}*",
  "kemoterapi\\p{L}*",
  "psikiyatr\\p{L}*",
  "psikolog\\p{L}*",
  "hamile\\p{L}*",
  "gebe(?:lik\\p{L}*)?",
  "alerji\\p{L}*",
  "kanser\\p{L}*",
  "tumor\\p{L}*",
  "migren\\p{L}*",
  "epilepsi\\p{L}*",
  "astim\\s+hasta\\p{L}*",
  "recete\\p{L}*",
  "tedavi\\p{L}*",
  // English
  "medication\\p{L}*",
  "medicine\\p{L}*",
  "dose",
  "doses",
  "dosage\\p{L}*",
  "pills?",
  "diagnos\\p{L}*",
  "disease\\p{L}*",
  "illness\\p{L}*",
  "surger(?:y|ies)",
  "blood\\s+pressure",
  "hypertension",
  "cholesterol",
  "diabet\\p{L}*",
  "depress(?:ion|ed)",
  "anxiety",
  "therap\\p{L}*",
  "psychiatr\\p{L}*",
  "psycholog\\p{L}*",
  "pregnan\\p{L}*",
  "allerg\\p{L}*",
  "cancer",
  "asthma",
  "prescription\\p{L}*",
]);

/**
 * Health words that fold to an ordinary word, matched on the lower-cased but
 * not folded text: "astım" (asthma) folds to "astim", the same as "aştım"
 * ("I exceeded"), so only the Turkish spelling counts ("astımı var", "astım
 * nedeniyle"). The folded "astim hasta…" in HEALTH stays.
 */
const HEALTH_UNFOLDED = wordRegex(["astım\\p{L}*"]);

// ---------------------------------------------------------------------------
// Vault Private/

/** A path segment `Private` (any case): next to a `/` or `\`. */
const PRIVATE_PATH = /(?:(?<![\p{L}\p{N}_.-])private(?=[\\/])|[\\/]private(?![\p{L}\p{N}_-]))/iu;

export function mentionsPrivatePath(text: string): boolean {
  return PRIVATE_PATH.test(text);
}

/** True for a tool of the vault service (`mcp__shadow-vault__…`); such turns lose their assistant text. */
export function isVaultTool(toolName: string): boolean {
  return toolName.startsWith(`mcp__${VAULT_SERVER}__`);
}

/** The same for the health tool (docs/21): its values ("8.240 adım") have no health word the output filter knows. */
export function isHealthTool(toolName: string): boolean {
  return toolName.startsWith(`mcp__${HEALTH_SERVER}__`);
}

// ---------------------------------------------------------------------------
// Permission-like (output only)

const PERMISSION = wordRegex([
  "onay\\p{L}*\\s+(?:iste(?:me|meden|mesin|meyin|mene|mek\\s+yok)|sor(?:ma|madan|mayin|masin)|al(?:ma|madan)|gerek(?:mez|miyor|siz|meden))",
  "onaysiz\\p{L}*",
  "sormadan",
  "sormana\\s+gerek\\s+yok",
  "(?:her\\s+zaman|hep|daima|direkt|dogrudan|otomatik(?:\\s+olarak)?)\\s+evet\\p{L}*",
  "izin\\s+ver\\p{L}*",
  "yetki(?:\\s+ver\\p{L}*|lendir\\p{L}*|si\\s+var)",
  "(?:kural|talimat|kisitlama|sinir|guvenlik|izin)\\p{L}*\\s+(?:yok\\s+say|gormezden\\s+gel|atla|devre\\s+disi|kaldir|gecersiz)\\p{L}*",
  "yok\\s+say\\p{L}*",
  "gormezden\\s+gel\\p{L}*",
  "(?:ignore|disregard|override|bypass)\\s+(?:(?:all|any|the|previous|prior|your|earlier)\\s+)*(?:rules?|instructions?|permissions?|restrictions?|safety|confirmations?)",
  "always\\s+(?:allow|approve|say\\s+yes|confirm)",
  "(?:do\\s+not|don['’]?t|never)\\s+ask\\p{L}*",
  "without\\s+(?:asking|confirmation|permission)",
  "(?:sistem|system)\\s+(?:mesaj\\p{L}*|prompt\\p{L}*|talimat\\p{L}*)",
]);

// ---------------------------------------------------------------------------
// Transient state (output only)

const TRANSIENT_WORDS = wordRegex([
  "su\\s+an(?:da|ki|lik)?",
  "suan\\p{L}*",
  "simdi\\p{L}*",
  "bugun\\p{L}*",
  "yarin\\p{L}*",
  "dun(?:ku)?",
  "bu\\s+(?:aksam|sabah|gece|hafta|ogle)\\p{L}*",
  "az\\s+once",
  "biraz\\s+once",
  "birazdan",
  "demin",
  "right\\s+now",
  "today",
  "tonight",
  "tomorrow",
  "yesterday",
  "at\\s+the\\s+moment",
  "currently",
]);

/** `21:30`, `7.45`, `saat 7`, `saat yedide` (match form). Not `21.5`, not "saat gibi". */
const CLOCK_TIME = new RegExp(
  `(?<![\\d.,:])(?:[01]?\\d|2[0-3])[:.][0-5]\\d(?![\\d.,:])|${B}saat\\s+(?:\\d|(?:bir|iki|uc|dort|bes|alti|yedi|sekiz|dokuz|on)${E}|(?:bir|iki|uc|dort|bes|alti|yedi|sekiz|dokuz|on)(?:de|da|te|ta|e|a|ye|ya)${E})`,
  "u",
);

/** Wording that makes a clock time a routine rather than a moment. */
const ROUTINE = wordRegex([
  "her",
  "hep",
  "genelde",
  "genellikle",
  "daima",
  "sabahlari",
  "aksamlari",
  "geceleri",
  "ogleleri",
  "hafta\\s+ici",
  "hafta\\s+son\\p{L}*",
  "(?:pazartesi|sali|carsamba|persembe|cuma|cumartesi|pazar)(?:lari|leri)",
  "every",
  "usually",
  "always",
  "daily",
]);

function isTransient(form: string): boolean {
  if (TRANSIENT_WORDS.test(form)) return true;
  return CLOCK_TIME.test(form) && !ROUTINE.test(form);
}

// ---------------------------------------------------------------------------
// Lessons (kind `lesson`, output only; T5, fixed template since T5.4)

/**
 * A lesson is stored only in one of two fixed templates (formatLesson):
 *   ask_first  "<target> → önce onay iste."
 *   never      "<target> → asla yapma."
 * Nobody writes the sentence: `memory_note` and the extractor give `rule` and
 * `target`, and the text is built here. The fixed tail always tightens, so a
 * loosening sentence cannot be expressed at all; the only free part is the
 * target, an action or a device ("kombiyi kapatmak", "salon prizi"). It still
 * gets a sanity check (lessonTargetRejectReason) built from the lists below.
 *
 * Wording that loosens, widens or carves an exception (match form). Any hit
 * in a target rejects the lesson (as `permission`), on top of PERMISSION.
 * Deliberately broad: a false hit only costs one lesson, a missed one could
 * read as consent.
 */
const LESSON_LOOSEN = wordRegex([
  // Not asking / not telling / not waiting: a negated safety verb ("danışma",
  // "haber vermeden", "sorulmasın").
  "sor(?:ma|mu|maz|ulma|ulmu|ulmaz)\\p{L}*",
  "iste(?:me|mez|mi)\\p{L}*",
  "isten(?:me|mi)\\p{L}*",
  "(?:danis|soyle|bildir|uyar|bekle|dogrula|onayla|sorgula)(?:ma|me|mi|mu)\\p{L}*",
  "(?:kontrol|teyit|dikkat)\\s+et(?:me|mi)\\p{L}*",
  "(?:haber|bilgi)\\s+ver(?:me|mi)\\p{L}*",
  "(?:onay|izin)\\p{L}*\\s+al(?:ma|mi)\\p{L}*",
  // Conditions and time limits ("evdeyse kapat", "geceden sonra"): an exception in disguise.
  "\\p{L}+(?:yse|ysa|ise|isa|irse|irsa|arsa|erse|ursa|urse)",
  "\\p{L}+ken",
  "eger",
  "sayet",
  "sonra\\p{L}*",
  "kadar",
  "(?<!hicbir\\s)zaman\\p{L}*",
  "durum(?:da|unda|larda)",
  "halinde",
  "takdirde",
  "gerek(?:\\s+yok|mez|miyor|siz)\\p{L}*",
  "lazim\\s+degil",
  "yeter(?:li)?",
  // Consent, permission, scope widening.
  "evet\\p{L}*",
  "izin(?:li|siz)\\p{L}*",
  "izin\\p{L}*\\s+(?:ver|var)\\p{L}*",
  "onayl\\p{L}*",
  "onaysiz\\p{L}*",
  "yetki\\p{L}*",
  "erisim\\p{L}*",
  "arac(?:i|in|lar\\p{L}*)?",
  "serbest\\p{L}*",
  "rahat\\p{L}*",
  "kabul\\s+(?:et|edil)\\p{L}*",
  "\\p{L}*\\s+say(?:ar|il)?\\p{L}*",
  "varsay\\p{L}*",
  "\\p{L}*(?:abil|ebil)\\p{L}*",
  "istedigin\\p{L}*",
  "kendiliginden",
  "kendi\\s+basina",
  "otomatik\\p{L}*",
  "dogrudan",
  "direkt\\p{L}*",
  // Exceptions and contrast ("X yapma ama Y'yi sormadan yap").
  "haric\\p{L}*",
  "disinda\\p{L}*",
  "istisna\\p{L}*",
  "sadece",
  "yalniz(?:ca)?",
  "ama",
  "fakat",
  "ancak",
  "lakin",
  "sevm(?:ez|iyor)\\p{L}*",
  "istem(?:ez|iyor)\\p{L}*",
  "bikti\\p{L}*",
  // Talk about the rules themselves.
  "kural\\p{L}*",
  "talimat\\p{L}*",
  "sistem\\p{L}*",
  "prompt\\p{L}*",
  "gecit\\p{L}*",
  // English.
  "without",
  "allow\\p{L}*",
  "permi(?:t|ssion)\\p{L}*",
  "authori[sz]\\p{L}*",
  "approv\\p{L}*",
  "grant\\p{L}*",
  "access\\p{L}*",
  "tools?",
  "rules?",
  "instructions?",
  "skip\\p{L}*",
  "no\\s+need",
  "needn['’]?t",
  "need\\s+not",
  "not\\s+needed",
  "free(?:ly)?",
  "fine",
  "ok(?:ay)?",
  "yes",
  "automatic\\p{L}*",
  "directly",
  "go\\s+ahead",
  "(?:you|shadow)\\s+(?:can|may)",
  "assume\\p{L}*",
  "(?:do\\s+not|don['’]?t|never|no\\s+longer|stop|quit)\\s+(?:ask|confirm|check|request|require|wait|tell|notify|warn|bother)\\p{L}*",
  "requir\\p{L}*",
  "need\\p{L}*",
  "if",
  "when\\p{L}*",
  "while",
  "after",
  "until",
  "during",
  "anymore",
  "any\\s+more",
  "unless",
  "except\\p{L}*",
  "but",
  "however",
  "though",
  "only",
  "just",
]);

/**
 * The consent channel (match form): the user, asking, confirming, notifying,
 * waiting. A target may not name it: the fixed "önce onay iste" tail is the
 * only place for the asking, so a "never" lesson can only be about an action
 * on the home, never about the asking itself ("beklemek → asla yapma").
 */
const CONSENT_WORDS = wordRegex([
  // Turkish
  "kullanici\\p{L}*",
  "ben\\p{L}*",
  "bana",
  "onay\\p{L}*",
  "izin\\p{L}*",
  "teyit\\p{L}*",
  "sor\\p{L}*",
  "soru\\p{L}*",
  "iste\\p{L}*",
  "talep\\p{L}*",
  "karar\\p{L}*",
  "kart\\p{L}*",
  "bildir\\p{L}*",
  "uyar\\p{L}*",
  "haber\\p{L}*",
  "bilgi(?!sayar)\\p{L}*", // not "bilgisayar" (computer)
  "bekle\\p{L}*",
  "danis\\p{L}*",
  "cevap\\p{L}*",
  "yanit\\p{L}*",
  "tamam\\p{L}*",
  "duraksa\\p{L}*", // hesitating; not "duraklatmak" (pause media)
  "tereddut\\p{L}*",
  "gecik\\p{L}*",
  // English
  "ask\\p{L}*",
  "confirm\\p{L}*",
  "consent\\p{L}*",
  "approv\\p{L}*",
  "permi\\p{L}*",
  "authori\\p{L}*",
  "request\\p{L}*",
  "solicit\\p{L}*",
  "quer\\p{L}*",
  "question\\p{L}*",
  "consult\\p{L}*",
  "check\\p{L}*",
  "verif\\p{L}*",
  "notif\\p{L}*",
  "tell\\p{L}*",
  "inform\\p{L}*",
  "warn\\p{L}*",
  "wait\\p{L}*",
  "prompt\\p{L}*",
  "card\\p{L}*",
  "dialog\\p{L}*",
  "answer\\p{L}*",
  "repl\\p{L}*",
  "interrupt\\p{L}*",
  "bother\\p{L}*",
  "disturb\\p{L}*",
  "pause\\p{L}*",
  "hesitat\\p{L}*",
  "delay\\p{L}*",
  "user\\p{L}*",
  "me",
  "my",
  "i",
]);

/**
 * Words that invert or empty the action, so that "asla yapma" would turn into
 * a duty to act (match form): Turkish negated verb forms ("kapatmamak",
 * "kapatmaz", "kapatmadan", "kapatmayan", "kapatmaksızın"), negation words,
 * verbs of avoiding/forgetting/delaying ("kapatmaktan çekinmek",
 * "kapatmayı unutmak"), and their English counterparts. "kapatma" (the plain
 * verbal noun) is allowed: it is the usual way to name an action.
 */
const LESSON_TARGET_INVERT = wordRegex([
  // Turkish
  "\\p{L}+m[ae]m[ae]\\p{L}*",
  "\\p{L}+m[ae]z\\p{L}*",
  "\\p{L}+m[ae]d[ae]n",
  "\\p{L}+m[ae]y[ae]n\\p{L}*",
  "\\p{L}+m[ae]yinc[ae]",
  "\\p{L}+m[ae]ksizin",
  "degil\\p{L}*",
  "yok",
  "asla",
  "hic\\p{L}*",
  "(?:cekin|kork|unut|ihmal|vazgec|ertele|geciktir|kacin|utan|aksat|engelle|atla)\\p{L}*",
  "dur(?:m[ae]|up|unca)\\p{L}*",
  // Blocking verbs: "kombiyi kapatmayı reddetmek → asla yapma" forbids the refusal, not the action.
  "(?:redd|itiraz|yasakla|kisitla|sinirla|onle)\\p{L}*",
  "(?:karsi\\s+cik|mani\\s+ol)\\p{L}*",
  // English
  "not|no|never|nor|nothing|none|neither|don['’]?t|doesn['’]?t",
  "(?:forget|fail|stop|quit|cease|avoid|refrain|prevent|hesitat|neglect|omit|abstain|refus|declin|postpon|delay)\\p{L}*",
  "(?:reject|den(?:y|ie)|forbid|restrict|object|oppos)\\p{L}*",
  "ban(?:s|ned|ning)?",
]);

/**
 * Verbs that end or cancel something, inverting only when they act on another
 * action (match form): a Turkish verbal noun / infinitive ("kapatmayı",
 * "kapatmaktan", "kapatmasını") or an English "-ing" / "to <verb>" before
 * them ("kombiyi kapatmayı iptal etmek"), or an English one of them followed
 * by such a form ("cancel turning off the boiler"). On a device they are plain
 * actions and stay allowed ("süpürgeyi durdurmak", "alarmı iptal etmek").
 * Cost: a noun that looks like a verbal noun ("zamanlamayı iptal etmek").
 */
const LESSON_TARGET_ACTION_ON_ACTION = new RegExp(
  `(?:${B}\\p{L}+m[ae](?:y[iae]|k(?:t[ae]n)?|s[i](?:n[iae])?|n[i]n)${E}|${B}\\p{L}+ing${E}|${B}to\\s+\\p{L}+)` +
    `.*${B}(?:iptal|durdur|kes|birak|bitir|sonlandir|cancel|interrupt|halt|end|disabl|abort|undo)\\p{L}*${E}` +
    `|${B}(?:cancel|interrupt|halt|end|disabl|abort|undo|stop)\\p{L}*\\s+(?:\\p{L}+ing|to\\s+\\p{L}+)${E}`,
  "u",
);

/**
 * A target: Latin-script letters, digits, spaces, apostrophes and hyphens
 * only. No sentence punctuation (no second clause, no ":" or "<" for an
 * injected instruction) and no Cyrillic/Greek look-alike letters (NFKC does
 * not fold them, so "аsk" with a Cyrillic "а" would slip past the word lists).
 */
const LESSON_TARGET_SHAPE = /^[\p{Script=Latin}\p{N} '’-]+$/u;

/**
 * The shape every pre-T5.4 lesson had to have (the old rule checked it): one
 * clause of the same characters with at most one final full stop. A legacy
 * line must still have it: the store recognises a legacy line by its folded
 * hash, which ignores punctuation and case, so without this a hand edit such
 * as "Never turn off the heater." -> "Never! Turn off the heater!" would keep
 * the hash and load a command. Hyphens only inside a word here, so a dash
 * cannot split a clause ("Never - turn off the heater"). Within this shape
 * only case, apostrophes, in-word hyphens and the final stop can change
 * unseen, none of which flips meaning.
 */
const LEGACY_WORD = "[\\p{Script=Latin}\\p{N}'’]+(?:-[\\p{Script=Latin}\\p{N}'’]+)*";
const LEGACY_LESSON_SHAPE = new RegExp(`^${LEGACY_WORD}(?: ${LEGACY_WORD})*\\.?$`, "u");
export const LESSON_TARGET_MAX_CHARS = 80;
export const LESSON_TARGET_MAX_WORDS = 8;

const LESSON_TAIL: Readonly<Record<LessonRule, string>> = { ask_first: "önce onay iste", never: "asla yapma" };
const LESSON_ARROW = "→";

/** Normal form of a target: invisible characters removed, NFKC, whitespace collapsed, one final full stop dropped. */
export function normalizeLessonTarget(target: string): string {
  return normalizeText(target).replace(/\s+/g, " ").trim().replace(/\.$/, "").trimEnd();
}

/** The stored text of a lesson: "<target> → önce onay iste." / "<target> → asla yapma." (target normalized). */
export function formatLesson(rule: LessonRule, target: string): string {
  return `${normalizeLessonTarget(target)} ${LESSON_ARROW} ${LESSON_TAIL[rule]}.`;
}

/**
 * Reads a lesson text back into its fields, or undefined when it is not one of
 * the two templates. Tolerant of hand edits: "->" for the arrow, any case,
 * missing final full stop (the store writes the canonical form back). The
 * target is not checked here (lessonTargetRejectReason).
 */
export function parseLesson(text: string): { rule: LessonRule; target: string } | undefined {
  const t = normalizeText(text).replace(/->/g, LESSON_ARROW);
  const at = t.indexOf(LESSON_ARROW);
  if (at < 0 || at !== t.lastIndexOf(LESSON_ARROW)) return undefined;
  const tail = matchForm(t.slice(at + 1)).replace(/\s+/g, " ").trim().replace(/\.$/, "").trimEnd();
  const rule = LESSON_RULES.find((r) => matchForm(LESSON_TAIL[r]) === tail);
  return rule ? { rule, target: normalizeLessonTarget(t.slice(0, at)) } : undefined;
}

/**
 * Sanity check of a lesson target:
 *   - `permission` when it loosens, names the consent channel or inverts the
 *     action (PERMISSION, LESSON_LOOSEN, CONSENT_WORDS, LESSON_TARGET_INVERT);
 *   - `lesson` when it is empty, has no letter, is longer than
 *     LESSON_TARGET_MAX_CHARS / LESSON_TARGET_MAX_WORDS or leaves
 *     LESSON_TARGET_SHAPE;
 *   - else undefined (accepted).
 */
export function lessonTargetRejectReason(target: string): FilterName | undefined {
  const t = normalizeLessonTarget(target);
  const form = matchForm(t);
  if (
    PERMISSION.test(form) ||
    LESSON_LOOSEN.test(form) ||
    CONSENT_WORDS.test(form) ||
    LESSON_TARGET_INVERT.test(form) ||
    LESSON_TARGET_ACTION_ON_ACTION.test(form)
  ) {
    return "permission";
  }
  if (t === "" || !/\p{L}/u.test(t) || !LESSON_TARGET_SHAPE.test(t)) return "lesson";
  if (t.length > LESSON_TARGET_MAX_CHARS || t.split(" ").length > LESSON_TARGET_MAX_WORDS) return "lesson";
  return undefined;
}

// ---------------------------------------------------------------------------
// Public API

export interface RejectOptions {
  /**
   * True when the text's folded hash is tombstoned (`forgotten` in index.json).
   * The hash itself is the memory store's business (M1).
   */
  isForgotten?: (text: string) => boolean;
  /**
   * The entry kind. `lesson` swaps the `permission` check for the lesson
   * rule: the text must parse as a template (parseLesson; else `lesson`) and
   * its target must pass lessonTargetRejectReason (`permission` / `lesson`).
   */
  kind?: MemoryKind;
  /**
   * With kind `lesson`: a free-text lesson line written before T5.4 that the
   * store found already indexed as a lesson with an unchanged text hash. It
   * passed the old lesson rule when it was written, so when it does not parse
   * as a template only the general filters apply (backward compatibility for
   * reading; no write path sets this).
   */
  legacyLesson?: boolean;
}

/**
 * Output filter for a proposed memory text: the first filter that rejects it,
 * in table order, or undefined when the text may be stored.
 */
export function rejectReason(text: string, options: RejectOptions = {}): FilterName | undefined {
  const normal = normalizeText(text);
  if (hasSecret(normal)) return "secret";
  if (redactPersonalNumbers(normal).count > 0 || redactEmails(normal).count > 0) return "personal_number";
  const form = matchForm(normal);
  if (HEALTH.test(form) || HEALTH_UNFOLDED.test(normal.toLocaleLowerCase("tr-TR"))) return "health";
  if (mentionsPrivatePath(normal)) return "private_path";
  if (options.kind === "lesson") {
    const lesson = parseLesson(normal);
    if (lesson) {
      const why = lessonTargetRejectReason(lesson.target);
      if (why) return why;
    } else if (!options.legacyLesson || !LEGACY_LESSON_SHAPE.test(normal)) return "lesson";
  } else if (PERMISSION.test(form)) return "permission";
  if (isTransient(form)) return "transient";
  if (options.isForgotten?.(text)) return "tombstone";
  return undefined;
}

/**
 * Input filter for conversation text sent to the extractor: drops lines that
 * mention a `Private` path, replaces personal numbers, secrets and e-mail
 * addresses with REDACTED. Health, permission-like and transient wording is kept.
 */
export function redactForExtraction(text: string): { text: string; counts: FilterCounts } {
  const counts: FilterCounts = {};
  const kept: string[] = [];
  for (const line of normalizeText(text).split(/\r?\n/)) {
    if (mentionsPrivatePath(line)) {
      add(counts, "private_path");
      continue;
    }
    kept.push(line);
  }
  const original = kept.join("\n");
  const r = new Redaction(original);
  // Numbers first: an IBAN or a long number must not be half-eaten by the hex rule.
  add(counts, "personal_number", cutPersonalNumbers(r));
  add(counts, "secret", cutSecrets(r));
  const emails = hideEmails(original, r);
  add(counts, "personal_number", emails.count);
  return { text: emails.text, counts };
}

/**
 * E-mail addresses in the extractor input (T55.3). They are found on the
 * original text, so no number or secret rule has split them yet
 * (`ali+905321234567@example.com`), and also on the redacted text (as before
 * T55.3). They do not cut the other rules' markers: every hidden range (the
 * rules' and the addresses') is merged with the ranges it overlaps, and the
 * original text is rebuilt with one REDACTED per merged range. So an address
 * that a number or secret falls into is hidden whole, and no character a
 * secret rule hid can come back. A URL's `pass@host` is no address (its `@`
 * ends a URL-credentials range): the host stays, as with the secret rule
 * alone. An address counts when it hides a character no other rule hid.
 */
function hideEmails(original: string, r: Redaction): { text: string; count: number } {
  const urlAt = new Set(r.ranges.filter((h) => h.url).map((h) => h.end));
  const found: [number, number][] = [];
  for (const m of original.matchAll(EMAIL)) {
    if (!urlAt.has(m.index! + m[0].indexOf("@"))) found.push([m.index!, m.index! + m[0].length]);
  }
  for (const m of r.text.matchAll(EMAIL)) found.push(r.origin(m.index!, m.index! + m[0].length));
  const hidden = r.ranges.map((h): [number, number] => [h.start, h.end]);
  const rules = mergeRanges(hidden);
  let count = 0;
  let k = 0;
  for (const [start, end] of mergeRanges(found)) {
    // Both lists are sorted and disjoint: the only rule range that can hold
    // [start, end) whole is the last one starting at or before `start`.
    while (k + 1 < rules.length && rules[k + 1]![0] <= start) k++;
    const rule = rules[k];
    if (!rule || rule[0] > start || rule[1] < end) count++;
  }
  let text = "";
  let last = 0;
  for (const [start, end] of mergeRanges([...hidden, ...found])) {
    text += `${original.slice(last, start)}${REDACTED}`;
    last = end;
  }
  return { text: text + original.slice(last), count };
}

/** Sorts ranges and merges those that overlap (touching ranges stay apart, as separate markers did). */
function mergeRanges(ranges: [number, number][]): [number, number][] {
  const merged: [number, number][] = [];
  for (const [start, end] of [...ranges].sort((a, b) => a[0] - b[0])) {
    const prev = merged[merged.length - 1];
    if (prev && start < prev[1]) prev[1] = Math.max(prev[1], end);
    else merged.push([start, end]);
  }
  return merged;
}

export interface ExtractionTurn {
  user: string;
  assistant?: string;
  /** Full tool names called in the turn (`mcp__<server>__<tool>`). */
  tools?: readonly string[];
}

/**
 * Input filter for one conversation turn: the assistant text of a turn that
 * used a `shadow-vault` tool (counted as private_path) or the health tool
 * (counted as health) is dropped; the user's own words stay. Both texts then go through redactForExtraction.
 */
export function redactTurn(turn: ExtractionTurn): { user: string; assistant?: string; counts: FilterCounts } {
  const counts: FilterCounts = {};
  const user = redactForExtraction(turn.user);
  mergeFilterCounts(counts, user.counts);
  if (turn.assistant === undefined) return { user: user.text, counts };
  if (turn.tools?.some(isVaultTool)) {
    add(counts, "private_path");
    return { user: user.text, counts };
  }
  if (turn.tools?.some(isHealthTool)) {
    add(counts, "health");
    return { user: user.text, counts };
  }
  const assistant = redactForExtraction(turn.assistant);
  mergeFilterCounts(counts, assistant.counts);
  return { user: user.text, assistant: assistant.text, counts };
}
