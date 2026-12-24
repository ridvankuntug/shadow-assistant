/**
 * The user's series list (T35.2, docs/11 D6): `<SHADOW_DATA_DIR>/series/list.json`.
 *
 * An entry is a name, the service the user watches it on and, if a page link was given, the
 * service's title id. Never a URL: `parseSeriesLink` takes only the id out of a link of a known
 * form, so nothing else of it (an account number, tracking) is kept, and the tray builds the
 * address from its own template.
 *
 * - One key (the folded name) = one entry; saving again updates it. Only the whole name
 *   matches; a suffix is dropped only after an apostrophe ("Karadayı" is not "Kara").
 * - Cap MAX_SERIES; at the cap a new entry is refused, nothing is evicted.
 * - Writes are atomic, serialized and all or nothing; an invalid file is quarantined as a whole
 *   (confirmed-names.ts has the same rules). Names are never logged.
 * - `seriesGate`: whether a save / remove may run without a card, from the user's current sentence.
 */
import { join } from "node:path";
import { readJsonOrQuarantine, writeFileAtomic, type AtomicFs } from "./atomic-file.js";
import { normalizeQuery, WATCH_SERVICES, type WatchServiceId } from "./pc/sites.js";
import { cleanTurkish, fold } from "./turkish.js";

export const SERIES_SERVICE = "shadow-series";
export const SERIES_SAVE = "series_save";
export const SERIES_LIST = "series_list";
export const SERIES_REMOVE = "series_remove";

export const SERIES_DIR = "series";
export const SERIES_FILE = "list.json";
export const MAX_SERIES = 200;
export const MAX_SERIES_NAME = 120;

// ---------------------------------------------------------------- links

/** The title ids a service may have; the tray checks the same (`PcSites.TitleUrl`). HBO Max has no stable page address. */
const TITLE_ID: Partial<Record<WatchServiceId, RegExp>> = {
  anizium: /^[A-Za-z0-9_-]{1,64}$/,
  prime_video: /^[A-Z0-9]{10,40}$/,
};

/**
 * The accepted links, matched on the raw text (no URL parser that would first normalize it) with only
 * scheme and host lower-cased: https, the exact host (so no user info, port or look-alike), a fixed
 * path. Prime may have one title segment before the id: letters, digits, `.` `_` `~` `-` and
 * percent-encoded non-ASCII bytes, so no `..`, encoded slash or `\`.
 */
const LINKS: ReadonlyArray<{ service: WatchServiceId; re: RegExp }> = [
  { service: "anizium", re: /^https:\/\/(?:www\.)?anizium\.co\/(?:anime|watch)\/([A-Za-z0-9_-]{1,64})\/?(?:[?#]\S*)?$/ },
  {
    service: "prime_video",
    re: /^https:\/\/(?:www\.)?primevideo\.com\/(?:region\/[a-z]{2,4}\/)?(?:-\/[a-z]{2}(?:[_-][A-Za-z]{2})?\/)?detail\/(?:(?!\.{1,2}\/)(?:[\p{L}\p{N}._~-]|%[89A-Fa-f][0-9A-Fa-f]){1,200}\/)?([A-Z0-9]{10,40})(?:\/ref=[A-Za-z0-9_.-]*)?\/?(?:[?#]\S*)?$/u,
  },
];
const MAX_LINK_CHARS = 2_048;

export interface SeriesLink {
  service: WatchServiceId;
  titleId: string;
}

/** Service and title id of a pasted page link; undefined for every other text. */
export function parseSeriesLink(raw: string): SeriesLink | undefined {
  if (raw.length > MAX_LINK_CHARS) return undefined;
  const text = raw.trim().replace(/^https:\/\/[^/?#]*/i, (origin) => origin.toLowerCase());
  for (const { service, re } of LINKS) {
    const id = re.exec(text)?.[1];
    if (id !== undefined) return { service, titleId: id };
  }
  return undefined;
}

// ---------------------------------------------------------------- store

export interface SeriesEntry {
  name: string;
  /** The folded name; unique in the file. */
  key: string;
  service: WatchServiceId;
  /** Absent: only the service is known (its search page is opened). */
  titleId?: string;
  /** ISO 8601. */
  createdAt: string;
}

interface SeriesFile {
  version: 1;
  series: SeriesEntry[];
}

export type SeriesLookup = { status: "ok"; entry: Readonly<SeriesEntry> } | { status: "none" };
export type SeriesFailure = "invalid" | "cap" | "unknown" | "unavailable" | "write_failed";
export type SeriesResult = { ok: true; entry: SeriesEntry; /** What a save replaced. */ previous?: SeriesEntry } | { ok: false; reason: SeriesFailure };

export interface SeriesStoreOptions {
  /** `<SHADOW_DATA_DIR>/series`. */
  dir: string;
  now?: () => number;
  log?: (msg: string) => void;
  max?: number;
  fs?: AtomicFs;
  retryDelaysMs?: readonly number[];
}

export const seriesKey = (name: string) => fold(cleanTurkish(name));

/** The name as stored, or undefined when it is empty, too long or has no letter or digit. */
export function seriesName(raw: string): string | undefined {
  const name = normalizeQuery(raw);
  return name !== undefined && name.length <= MAX_SERIES_NAME && seriesKey(name) !== "" ? name : undefined;
}

export class SeriesStore {
  readonly file: string;
  private data: SeriesFile | undefined;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly o: SeriesStoreOptions) {
    this.file = join(o.dir, SERIES_FILE);
  }

  /** Loads the file now (startup). Never rejects. */
  async load(): Promise<void> {
    await this.change(() => ({ ok: false, reason: "unknown" }));
  }

  /** All entries (copies), or undefined while the file cannot be read. In memory. */
  list(): SeriesEntry[] | undefined {
    return this.data && structuredClone(this.data.series);
  }

  /** The entry with exactly this name (folded; a suffix after an apostrophe dropped). Never a part, a stem or a similar name. */
  lookup(spoken: string): SeriesLookup {
    const key = seriesKey(spoken);
    const entry = this.data?.series.find((e) => e.key === key);
    return entry ? { status: "ok", entry: { ...entry } } : { status: "none" };
  }

  /** Adds or updates the entry of this name. Without a title id, one already known for the same service stays. */
  save(input: { name: string; service: WatchServiceId; titleId?: string }): Promise<SeriesResult> {
    return this.change((data) => {
      const name = seriesName(input.name);
      if (name === undefined || (input.titleId !== undefined && !TITLE_ID[input.service]?.test(input.titleId))) return { ok: false, reason: "invalid" };
      const key = seriesKey(name);
      const old = data.series.find((e) => e.key === key);
      const max = this.o.max ?? MAX_SERIES;
      if (!old && data.series.length >= max) {
        this.o.log?.(`[shadow-core] series list: cap of ${max} reached, new entry refused`);
        return { ok: false, reason: "cap" };
      }
      const titleId = input.titleId ?? (old?.service === input.service ? old.titleId : undefined);
      const entry: SeriesEntry = {
        name,
        key,
        service: input.service,
        ...(titleId !== undefined ? { titleId } : {}),
        createdAt: old?.createdAt ?? new Date((this.o.now ?? Date.now)()).toISOString(),
      };
      data.series = [...data.series.filter((e) => e !== old), entry];
      return { ok: true, entry: { ...entry }, ...(old ? { previous: old } : {}) };
    });
  }

  remove(key: string): Promise<SeriesResult> {
    return this.change((data) => {
      const entry = data.series.find((e) => e.key === key);
      if (!entry) return { ok: false, reason: "unknown" };
      data.series = data.series.filter((e) => e !== entry);
      return { ok: true, entry };
    });
  }

  /** `fn` works on a copy that replaces the state only once it is on disk. */
  private change(fn: (data: SeriesFile) => SeriesResult): Promise<SeriesResult> {
    const run = this.chain.then(async (): Promise<SeriesResult> => {
      let next: SeriesFile;
      try {
        next = structuredClone(await this.loaded());
      } catch (err) {
        this.o.log?.(`[shadow-core] series list could not be read: ${errCode(err)}`);
        return { ok: false, reason: "unavailable" };
      }
      const result = fn(next);
      if (!result.ok) return result;
      try {
        await writeFileAtomic(this.file, `${JSON.stringify(next, null, 2)}\n`, { fs: this.o.fs, retryDelaysMs: this.o.retryDelaysMs });
      } catch (err) {
        this.o.log?.(`[shadow-core] series list write failed, change not applied: ${errCode(err)}`);
        return { ok: false, reason: "write_failed" };
      }
      this.data = next;
      return result;
    });
    this.chain = run.catch(() => {});
    return run;
  }

  private async loaded(): Promise<SeriesFile> {
    if (this.data) return this.data;
    let leftInPlace = false;
    const read = await readJsonOrQuarantine(this.file, validateSeriesFile, {
      fs: this.o.fs,
      retryDelaysMs: this.o.retryDelaysMs,
      now: this.o.now ?? Date.now,
      onQuarantine: (info) => {
        if (info.movedTo) this.o.log?.("[shadow-core] series list was invalid and was moved aside; starting with an empty list");
        else leftInPlace = true;
      },
    });
    // Never overwrite an invalid file that could not be moved aside.
    if (leftInPlace) throw Object.assign(new Error("invalid file could not be moved aside"), { code: "QUARANTINE_FAILED" });
    return (this.data = read ?? { version: 1, series: [] });
  }
}

/** The whole file or nothing: one malformed entry or a key used twice makes it invalid. */
function validateSeriesFile(v: unknown): SeriesFile | undefined {
  const o = v as { version?: unknown; series?: unknown } | null;
  if (typeof o !== "object" || o === null || o.version !== 1 || !Array.isArray(o.series)) return undefined;
  const series: SeriesEntry[] = [];
  const keys = new Set<string>();
  for (const e of o.series as Array<Partial<Record<keyof SeriesEntry, unknown>> | null>) {
    if (typeof e !== "object" || e === null || typeof e.name !== "string" || typeof e.createdAt !== "string" || Number.isNaN(Date.parse(e.createdAt))) return undefined;
    const service = WATCH_SERVICES.find((s) => s === e.service);
    const name = seriesName(e.name);
    if (!service || name === undefined) return undefined;
    if (e.titleId !== undefined && (typeof e.titleId !== "string" || !TITLE_ID[service]?.test(e.titleId))) return undefined;
    // The key is computed again, so a hand edit of the name alone works.
    const key = seriesKey(name);
    if (keys.has(key)) return undefined;
    keys.add(key);
    series.push({ name, key, service, ...(e.titleId !== undefined ? { titleId: e.titleId as string } : {}), createdAt: e.createdAt });
  }
  return { version: 1, series };
}

function errCode(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : err instanceof Error ? err.name : "error";
}

// ---------------------------------------------------------------- the write gate

/**
 * A letter that stands for the apostrophe of a suffix ("Frieren'i" -> "frierenʼi"): `cleanTurkish`
 * drops a suffix after an apostrophe, but here it tells where a name ends.
 */
const MARK = "ʼ";
const APOSTROPHE = /(?<=[\p{L}\p{N}])['’‘`´](?=\p{L})/gu;
/** A quoted text, or an apostrophe that starts no suffix (single quotes): somebody else's words. */
const QUOTE = /["“”„«»]|(?<![\p{L}\p{N}])['’‘`´]|['’‘`´](?!\p{L})/u;
const markedWords = (text: string) => fold(cleanTurkish(text.replace(APOSTROPHE, MARK))).split(" ").filter(Boolean);

const URL_IN_TEXT = /https?:\/\/[^\s'"’‘“”<>()]+/gi;

// The whole vocabulary, folded; everything outside it asks.
const YOU = "mis[iu]n(?:[iu]z)?";
const ADD_VERB =
  `ekle(?:yin|sene|yelim|nsin)?|ekle(?:r|yebilir) ${YOU}|ekleme(?:k|ni|nizi) istiyorum|` +
  `kaydet(?:sene)?|kayded(?:in|elim|ilsin)|kayded(?:er|ebilir) ${YOU}|kaydetme(?:k|ni|nizi) istiyorum|` +
  `koy(?:sana)?|koya(?:r|bilir) ${YOU}|al(?:sana)?|al(?:ir|abilir) ${YOU}|yaz(?:sana)?|yaz(?:ar|abilir) ${YOU}|at(?:sana)?|at(?:ar|abilir) ${YOU}`;
const REMOVE_VERB =
  `cikart?(?:in|sana|alim|ilsin)?|cikart?(?:ir|abilir) ${YOU}|cikart?ma(?:k|ni|nizi) istiyorum|` +
  `sil(?:in|sene|elim|insin)?|sil(?:er|ebilir) ${YOU}|silme(?:k|ni|nizi) istiyorum|` +
  `kaldir(?:in|sana|alim|ilsin)?|kaldir(?:ir|abilir) ${YOU}|kaldirma(?:k|ni|nizi) istiyorum|at(?:sana|ilsin)?|at(?:ar|abilir) ${YOU}`;
const KIND = "(?:(?:dizi|film|dizi film|dizi ve film) )?";
const ADD_LIST = `${KIND}liste(?:me|mize|ye|sine)`;
const REMOVE_LIST = `${KIND}liste(?:mden|mizden|den|sinden)`;
const SERVICE_WORDS: Record<WatchServiceId, string> = { prime_video: "(?:amazon )?prime(?: video)?", hbo_max: "hbo(?: max)?", anizium: "aniz[iy]um" };
const LOCATIVE = `${MARK}?[dt][ae]n?`;

/** The name's own token; "Frieren dizisini" belongs to it. */
const NAME = "\u0001";
type Token = "name" | "list" | "verb" | "link" | "small" | WatchServiceId;
const rule = (kind: Token, re: string): [Token, RegExp] => [kind, new RegExp(`(?:${re})(?= |$)`, "y")];
const COMMON: ReadonlyArray<[Token, RegExp]> = [rule("name", `${NAME}(?: (?:dizisini|filmini))?`), rule("small", "lutfen")];
const GRAMMAR: Readonly<Record<string, ReadonlyArray<[Token, RegExp]>>> = {
  [SERIES_SAVE]: [
    ...COMMON,
    rule("list", ADD_LIST),
    rule("verb", ADD_VERB),
    rule("link", "link|linki|baglanti|baglantisi"),
    ...WATCH_SERVICES.map((s) => rule(s, `${SERVICE_WORDS[s]}${LOCATIVE}`)),
    // Without "-da" only at the end: "Prime X'i ekle" may be the title "Prime X".
    ...WATCH_SERVICES.map((s): [Token, RegExp] => [s, new RegExp(`${SERVICE_WORDS[s]}$`, "y")]),
  ],
  [SERIES_REMOVE]: [...COMMON, rule("list", REMOVE_LIST), rule("verb", REMOVE_VERB)],
};
/** A name that starts or ends with a word of the command itself cannot be told from the command. */
const COMMAND_WORD = new RegExp(`^(?:dizi.*|film.*|liste.*|lutfen|link.*|baglanti.*|istiyorum|${YOU}|${ADD_VERB}|${REMOVE_VERB})$`);

/** `words` as one string with the name as one token, or undefined unless the whole name occurs exactly once. */
function withName(words: readonly string[], name: readonly string[]): string | undefined {
  const last = name.length - 1;
  const starts = words.flatMap((_, i) => (name.every((n, j) => words[i + j] === n || (j === last && isObject(words[i + j], n))) ? [i] : []));
  const at = starts[0];
  if (at === undefined || starts.length > 1) return undefined;
  const next = words[at + name.length];
  // "Kara Film listeme ekle": the title may be "Kara Film".
  if (words[at + last] === name[last] && (next === "dizi" || next === "film")) return undefined;
  return [...words.slice(0, at), NAME, ...words.slice(at + name.length)].join(" ");
}

/** "frierenʼi": the name's last word with an accusative after an apostrophe. Without one, "Karayı" may be another title. */
const isObject = (word: string | undefined, name: string) => word !== undefined && word.startsWith(name + MARK) && /^[yn]?[iu]$/.test(word.slice(name.length + 1));

/**
 * Whether a save / remove may run without a card. An allow list over the user's **current**
 * sentence: besides the whole name, the list, one verb of exactly this change, the service and the
 * link, no other word may be left. So another name, a longer title, a number, a condition, another
 * list, a negation or a quote asks, and what a tool, a note or a web page wants always does. A save
 * also needs its service said (or given by the link), and the link must be the user's (compared by
 * service and id). The question lock runs before this. Only ever raises.
 */
export function seriesGate(tool: string, input: { name?: unknown; service?: unknown; link?: unknown }, utterance: string): "not_own_words" | undefined {
  const ask = "not_own_words";
  const grammar = Object.hasOwn(GRAMMAR, tool) ? GRAMMAR[tool] : undefined;
  if (!grammar || typeof input.name !== "string") return ask;

  const urls = utterance.match(URL_IN_TEXT) ?? [];
  const link = typeof input.link === "string" ? parseSeriesLink(input.link) : undefined;
  if (urls.length !== (input.link === undefined ? 0 : 1)) return ask;
  if (input.link !== undefined) {
    const said = parseSeriesLink((urls[0] as string).replace(/[.,;:!?]+$/, ""));
    if (!link || said?.service !== link.service || said.titleId !== link.titleId) return ask;
  }

  const text = utterance.replace(URL_IN_TEXT, " ");
  const name = markedWords(input.name);
  if (QUOTE.test(text) || name.length === 0 || [name[0], name.at(-1)].some((w) => COMMAND_WORD.test(w as string))) return ask;
  const line = withName(markedWords(text), name);
  if (line === undefined) return ask;

  const found: Token[] = [];
  for (let at = 0; at < line.length; ) {
    const hit = grammar.find(([, re]) => ((re.lastIndex = at), re.test(line)));
    if (!hit) return ask;
    found.push(hit[0]);
    at = hit[1].lastIndex + 1; // and the space
  }
  const count = (t: Token) => found.filter((f) => f === t).length;
  if (count("name") !== 1 || count("list") !== 1 || count("verb") !== 1 || (count("link") > 0 && !link)) return ask;
  if (tool === SERIES_REMOVE) return undefined;
  const services = WATCH_SERVICES.filter((s) => count(s) > 0);
  if (services.length > 1 || (services[0] ?? link?.service) !== input.service || (link && link.service !== input.service)) return ask;
  return undefined;
}
