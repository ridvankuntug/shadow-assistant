/**
 * The user's series list (T35.2, docs/11 D6): `<SHADOW_DATA_DIR>/series/list.json`.
 *
 * An entry is a name, the service the user watches it on and, if a page link was given, the
 * service's title id. Never a URL: `parseSeriesLink` takes only the id out of a link of a known
 * form, so nothing else of it (an account number, tracking) is kept, and the tray builds the
 * address from its own template.
 *
 * - One key (the folded name) = one entry; saving again updates it. Suffixes are handled when a
 *   name is looked up, not stored as extra keys: stems of one name may be another series' name.
 * - Cap MAX_SERIES; at the cap a new entry is refused, nothing is evicted.
 * - Writes are atomic, serialized and all or nothing; an invalid file is quarantined as a whole
 *   (confirmed-names.ts has the same rules). Names are never logged.
 * - `seriesGate`: whether a save / remove may run without a card, from the user's current sentence.
 */
import { join } from "node:path";
import { readJsonOrQuarantine, writeFileAtomic, type AtomicFs } from "./atomic-file.js";
import { normalizeQuery, WATCH_SERVICES, type WatchServiceId } from "./pc/sites.js";
import { cleanTurkish, fold } from "./turkish.js";
import { REFUSALS, verb, wishes } from "./vacuum.js";
import { gateWordForms, prepareUtterance, runStarts } from "./write-gate.js";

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
 * The accepted links, matched on the raw text (no URL parser that would first normalize it): https,
 * the exact host (so no user info, port or look-alike), a fixed path, no `%`, `\` or `..` before the id's end.
 */
const LINKS: ReadonlyArray<{ service: WatchServiceId; re: RegExp }> = [
  { service: "anizium", re: /^https:\/\/(?:www\.)?anizium\.co\/(?:anime|watch)\/([A-Za-z0-9_-]{1,64})\/?(?:[?#]\S*)?$/ },
  {
    service: "prime_video",
    re: /^https:\/\/(?:www\.)?primevideo\.com\/(?:region\/[a-z]{2,4}\/)?(?:-\/[a-z]{2}(?:[_-][A-Za-z]{2})?\/)?detail\/([A-Z0-9]{10,40})(?:\/ref=[A-Za-z0-9_.-]*)?\/?(?:[?#]\S*)?$/,
  },
];
const MAX_LINK_CHARS = 2_048;

export interface SeriesLink {
  service: WatchServiceId;
  titleId: string;
}

/** Service and title id of a pasted page link; undefined for every other text. */
export function parseSeriesLink(raw: string): SeriesLink | undefined {
  const text = raw.trim();
  if (text.length > MAX_LINK_CHARS) return undefined;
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

export type SeriesLookup = { status: "ok"; entry: Readonly<SeriesEntry> } | { status: "none" } | { status: "ambiguous"; names: string[] };
export type SeriesFailure = "invalid" | "cap" | "unknown" | "unavailable" | "write_failed";
export type SeriesResult = { ok: true; entry: SeriesEntry; updated: boolean } | { ok: false; reason: SeriesFailure };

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

  /**
   * The entry the spoken text names as a whole: the exact name first, else the name with a case
   * suffix on its last word. No partial or similar name; several entries are never narrowed down.
   */
  lookup(spoken: string): SeriesLookup {
    const all = this.data?.series ?? [];
    const exact = all.find((e) => e.key === seriesKey(spoken));
    if (exact) return { status: "ok", entry: { ...exact } };
    const words = cleanTurkish(spoken).split(" ");
    const last = words.pop() ?? "";
    const keys = new Set([...gateWordForms(last)].map((w) => [...words.map(fold), w].join(" ")));
    const hits = all.filter((e) => keys.has(e.key));
    if (hits.length > 1) return { status: "ambiguous", names: hits.map((e) => e.name) };
    return hits[0] ? { status: "ok", entry: { ...hits[0] } } : { status: "none" };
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
      return { ok: true, entry: { ...entry }, updated: old !== undefined };
    });
  }

  remove(key: string): Promise<SeriesResult> {
    return this.change((data) => {
      const entry = data.series.find((e) => e.key === key);
      if (!entry) return { ok: false, reason: "unknown" };
      data.series = data.series.filter((e) => e !== entry);
      return { ok: true, entry, updated: true };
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

// Folded words, as in vacuum.ts.
const ADD_STEMS = "ekle|kayde[td]|koy|yaz|al";
const REMOVE_STEMS = "cikart|cikar|sil|kaldir";
const ADD = verb(ADD_STEMS);
const REMOVE = verb(REMOVE_STEMS);
/** "ekleme", "eklemeyelim", "silmesin", "ekleyemezsin"; "eklemeni istiyorum" is a wish and checked first. */
const NEGATED = new RegExp(`^(?:${ADD_STEMS}|${REMOVE_STEMS})y?[ae]?m[aeiu]`);
/** Somebody else's words: "ekle dedi", "ekle demedim", "ekle diyor", "ekle yazıyor". */
const QUOTED = /^(?:de(?:me|di|mis|r|se)|diy|yaz(?:an|iyor))/;

const URL_IN_TEXT = /https?:\/\/[^\s'"’‘“”<>()]+/gi;

/**
 * Whether a save / remove may run without a card: only when the user's **current** sentence names
 * the series, wishes for exactly this change, is not negated or a quote, and, for a save with a
 * link, holds that link (compared by service and id). What a tool, a note or a web page asks for
 * therefore always gets the card. The question lock runs before this. Only ever raises.
 */
export function seriesGate(tool: string, input: { name?: unknown; link?: unknown }, utterance: string): "not_own_words" | undefined {
  const ask = "not_own_words";
  if (typeof input.name !== "string" || (tool !== SERIES_SAVE && tool !== SERIES_REMOVE)) return ask;
  if (input.link !== undefined) {
    const link = typeof input.link === "string" ? parseSeriesLink(input.link) : undefined;
    const said = (utterance.match(URL_IN_TEXT) ?? []).map((u) => parseSeriesLink(u.replace(/[.,;:!?]+$/, "")));
    if (!link || !said.some((s) => s?.service === link.service && s.titleId === link.titleId)) return ask;
  }
  const u = prepareUtterance(utterance.replace(URL_IN_TEXT, " "));
  const name = seriesKey(input.name).split(" ").filter(Boolean);
  const starts = runStarts(u, name);
  if (starts.length === 0) return ask;
  // The name's own words say nothing about the wish ("Asla Silme" is a title).
  const words = u.words.filter((_, i) => !starts.some((s) => i >= s && i < s + name.length)).map(fold);
  const [want, other] = tool === SERIES_SAVE ? [ADD, REMOVE] : [REMOVE, ADD];
  const wished = (v: typeof ADD, i: number) => wishes(words, i, v);
  if (words.some((w, i) => wished(other, i) || REFUSALS.has(w) || QUOTED.test(w) || (NEGATED.test(w) && !wished(want, i)))) return ask;
  return words.some((_, i) => wished(want, i)) ? undefined : ask;
}
