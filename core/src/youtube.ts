/**
 * Finding a song on YouTube for "X çal" (T35.3, docs/11 D6 "Playing a song"): one YouTube Data API
 * search gives up to ten music videos, `pickSong` takes one, and the PC opens its YouTube Music page.
 *
 * - Off without an API key (a secret: the systemd credential `youtube-key`, read once, kept in memory).
 *   The unit delivers the text `none` while the file is missing, so its absence never stops the start.
 * - The key goes in a header, never in the URL, so no address or error can hold it; error texts of
 *   `fetch` and of the API are not logged, only the status and the API's short reason code.
 * - A search costs 100 of the free 10,000 units of a day, so: a daily counter (Google's day, Pacific
 *   time), a bounded cache, one request per call and never a repeat. Both are in memory only (as the web
 *   search counter): after a restart Google's own "quota exceeded" answer closes the day again.
 * - Titles and channel names are written by strangers. They are cleaned and cut here and reach the model
 *   only as external text (`EXTERNAL_SOURCES.youtube`); an id is used only in its exact form.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CREDENTIAL_PREFIX } from "./credentials.js";

export const YOUTUBE_KEY_CREDENTIAL = "youtube-key";
/** The unit's stand-in for a missing credential file (deploy/linux/shadow-core.service). */
export const NO_YOUTUBE_KEY = "none";
export const YOUTUBE_SEARCH_URL = "https://www.googleapis.com/youtube/v3/search";
export const YOUTUBE_TIMEOUT_MS = 6_000;
/** Searches per day: 10,000 free units / 100 per search. */
export const YOUTUBE_DAILY = 100;
const MAX_CACHE = 200;
const FOUND_TTL_MS = 7 * 24 * 60 * 60_000;
/** A miss is kept briefly: a new song may be there tomorrow. An inexact pick is not kept at all. */
const MISS_TTL_MS = 10 * 60_000;
const MAX_TITLE_CHARS = 100;
const MAX_CHANNEL_CHARS = 60;
/** After "too many requests" (429, `rateLimitExceeded`) nothing is asked for this long. */
export const YOUTUBE_PAUSE_MS = 5 * 60_000;
/** Music, in the API's category list. */
const MUSIC_CATEGORY = "10";

// ------------------------------------------------------------------ the key

export interface LoadedYoutubeKey {
  key?: string;
  /** Why there is none (never the value). */
  off?: string;
  /** A credential is there but cannot be used (logged as a warning). */
  broken: boolean;
  /** Credential IDs read here, so the start does not list them as unknown. */
  consumedCredentials: string[];
}

export function loadYoutubeKey(credentialsDir: string | undefined, readFile: (path: string) => Buffer = (p) => readFileSync(p)): LoadedYoutubeKey {
  const consumedCredentials: string[] = [];
  let value: string | undefined;
  for (const id of credentialsDir ? [YOUTUBE_KEY_CREDENTIAL, CREDENTIAL_PREFIX + YOUTUBE_KEY_CREDENTIAL] : []) {
    try {
      const raw = readFile(join(credentialsDir as string, id)).toString("utf8").trim();
      consumedCredentials.push(id);
      if (raw !== NO_YOUTUBE_KEY) value ??= raw;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      return { off: `credential ${YOUTUBE_KEY_CREDENTIAL} could not be read`, broken: true, consumedCredentials: [...consumedCredentials, id] };
    }
  }
  if (value === undefined) return { off: "not configured", broken: false, consumedCredentials };
  if (!/^[A-Za-z0-9._-]{20,200}$/.test(value)) return { off: `credential ${YOUTUBE_KEY_CREDENTIAL} is not an API key`, broken: true, consumedCredentials };
  return { key: value, broken: false, consumedCredentials };
}

// ------------------------------------------------------------------ choosing

export interface Song {
  id: string;
  /** Untrusted text, cleaned and cut. */
  title: string;
  channel: string;
}

interface Candidate extends Song {
  live: boolean;
}

/** The exact form of a video id; anything else never gets near an address. */
export function validVideoId(id: unknown): id is string {
  return typeof id === "string" && /^[A-Za-z0-9_-]{11}$/.test(id);
}

const ENTITIES: Record<string, string> = { amp: "&", quot: '"', apos: "'", lt: "<", gt: ">", "#39": "'" };

/** One line of plain text: the API's HTML entities decoded, no links, control or invisible characters. */
function cleanText(v: unknown, max: number): string {
  if (typeof v !== "string") return "";
  const text = v
    .slice(0, 1_000)
    .replace(/&(amp|quot|apos|lt|gt|#39);/g, (_, e: string) => ENTITIES[e] as string)
    .replace(/\b(?:https?:\/\/|www\.)\S+/gi, "")
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}<>]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  return [...text].slice(0, max).join("").trim();
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The usable results in the API's order; undefined when the body is not a search answer. */
export function parseSearch(body: unknown): Candidate[] | undefined {
  if (!isObj(body) || !Array.isArray(body.items)) return undefined;
  const out: Candidate[] = [];
  for (const item of body.items as unknown[]) {
    if (!isObj(item) || !isObj(item.id) || !isObj(item.snippet)) continue;
    const id = item.id.videoId;
    const title = cleanText(item.snippet.title, MAX_TITLE_CHARS);
    if (!validVideoId(id) || title === "") continue;
    const live = item.snippet.liveBroadcastContent;
    out.push({ id, title, channel: cleanText(item.snippet.channelTitle, MAX_CHANNEL_CHARS), live: live === "live" || live === "upcoming" });
  }
  return out;
}

/** Versions nobody means unless they say so, on normalized text ("canlı" → "canli"). */
const VARIANTS: readonly RegExp[] = [
  /\b(?:canli\w*|live|konser\w*|concert)\b/,
  /\b(?:cover\w*|yorumu|yorumlari)\b/,
  /\b(?:karaoke|altyapi\w*|instrumental|enstrumantal)\b/,
  /\b(?:akustik|acoustic|unplugged)\b/,
  /\b(?:remix\w*|sped up|speed up|slowed|nightcore|8d|mashup)\b/,
  /\b(?:tepki\w*|reaction|tutorial|dersi|nasil calinir|parodi|parody)\b/,
  /\b(?:\d+ (?:saat|hours?)|loop|full album|album full)\b/,
];
const OFFICIAL_RE = /\b(?:official|resmi|orijinal)\b/;
const TOPIC_RE = / - Topic$/;
/** Words of a request that mostly say nothing about which song it is, but may be its title ("Pentagram - Bir"). */
const SMALL_WORDS = new Set("ve ile bir biraz bana the a an and of".split(" "));
/** Of these, the ones that are part of an artist's name, so they count in the channel too ("Bir Kanal" is no title). */
const NAME_WORDS = new Set("ve the a an and of".split(" "));
/** What one asks for: seldom a title, but common in the titles of fan uploads, so it never decides. */
const KIND_WORDS = new Set("sarki sarkisi sarkisini parca parcasi muzik muzigi".split(" "));
const FILLERS = new Set([...SMALL_WORDS, ...KIND_WORDS, "feat", "ft"]);

/**
 * Words for comparing: lower case, no accents, punctuation as spaces. Unlike `cleanTurkish` an apostrophe
 * drops nothing ("L'Amérique" → "l amerique").
 */
function normalize(text: string): string {
  return text
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/ı/g, "i")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/**
 * `required`: the words a result must have, without fillers, words of a version and a case suffix ("Manço'nun";
 * "L'Amérique" keeps both parts). `fillers`: the ones left out that could still be the title.
 */
function requestWords(query: string): { required: string[]; fillers: string[] } {
  const all = normalize(query);
  const bare = normalize(query.replace(/(\p{L}{3,})['’‘`´]\p{L}+/gu, "$1"));
  const words = VARIANTS.reduce((t, re) => t.replace(new RegExp(re, "g"), " "), bare).split(" ").filter((w) => w !== "");
  const required = words.filter((w) => !FILLERS.has(w));
  if (required.length === 0) return { required: all.split(" ").filter((w) => w !== ""), fillers: [] };
  return { required, fillers: [...new Set(words)].filter((w) => SMALL_WORDS.has(w) || KIND_WORDS.has(w)) };
}

/** Which of `fillers` a result has. */
function fillersIn(fillers: readonly string[], c: Candidate): Set<string> {
  const words = (text: string) => new Set(normalize(text.replace(/&/g, " and ")).split(" "));
  const title = words(c.title);
  const channel = words(c.channel);
  const has = (w: string) => title.has(w) || (NAME_WORDS.has(w) && channel.has(w));
  return new Set(fillers.filter((w) => (w === "ve" || w === "and" ? has("ve") || has("and") : has(w))));
}

/** Whether `a` and `b` differ by at most `max` letters. */
function within(a: string, b: string, max: number): boolean {
  if (Math.abs(a.length - b.length) > max) return false;
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      next.push(Math.min((row[j] as number) + 1, (next[j - 1] as number) + 1, (row[j - 1] as number) + (a[i - 1] === b[j - 1] ? 0 : 1)));
    }
    row = next;
  }
  return (row[b.length] as number) <= max;
}

/** How far a result is from the asked words: `missing` ones, and `inexact` ones (a letter or two heard differently). */
function distance(words: readonly string[], text: string): { missing: number; inexact: number } {
  const have = text.split(" ");
  const known = new Set(have);
  // "other side" / "otherside", "gül pembe" / "gülpembe"
  have.forEach((w, i) => known.add(w + (have[i + 1] ?? "")));
  let missing = 0;
  let inexact = 0;
  words.forEach((w, i) => {
    if (known.has(w) || known.has(w + (words[i + 1] ?? "")) || known.has((words[i - 1] ?? "") + w)) return;
    const slack = /\d/.test(w) || w.length < 5 ? 0 : w.length < 8 ? 1 : 2;
    if (slack > 0 && have.some((h) => within(w, h, slack))) inexact += 1;
    else missing += 1;
  });
  return { missing, inexact };
}

export interface SongPick {
  song: Song;
  /** All asked words are in title + channel, letter by letter, and no other result has a filler of the request that this one lacks. */
  exact: boolean;
}

/**
 * The song to play, or undefined when no result is the asked one. The words of the request decide first:
 * a result without one of them is another song and is not taken (`genre`: a kind of music, not a song or an
 * artist, was asked for; then it is only the later choice). Among equals: the small words of the request
 * that could be the title ("Pentagram Bir"), then the version (a live, cover,
 * karaoke … one loses unless the request names that kind, then it wins), then the publisher
 * ("‹artist› - Topic" is the label's own upload, then VEVO / "official") and the API's order.
 */
export function pickSong(query: string, candidates: readonly Candidate[], genre = false): SongPick | undefined {
  const asked = normalize(query);
  const { required: words, fillers } = requestWords(query);
  if (words.length === 0) return undefined;
  const ranked = candidates.map((c, index) => {
    const title = normalize(c.title);
    const channel = normalize(c.channel);
    const { missing, inexact } = distance(words, `${title} ${channel}`);
    let score = -index;
    if (TOPIC_RE.test(c.channel)) score += 6;
    else if (/vevo$/.test(channel) || OFFICIAL_RE.test(channel) || OFFICIAL_RE.test(title)) score += 3;
    // More than publisher and order together (6 + 9).
    VARIANTS.forEach((re, i) => {
      if (re.test(title) || (i === 0 && c.live)) score += re.test(asked) ? 20 : -20;
    });
    const has = fillersIn(genre ? [] : fillers, c);
    const small = [...has].filter((w) => SMALL_WORDS.has(w)).length;
    return { c, missing, inexact, has, small, score };
  });
  const usable = ranked
    .filter((r) => genre || r.missing === 0)
    .sort((a, b) => a.missing - b.missing || a.inexact - b.inexact || b.small - a.small || b.score - a.score);
  const best = usable[0];
  if (!best) return undefined;
  const { id, title, channel } = best.c;
  const sure = usable.every((r) => [...r.has].every((w) => best.has.has(w)));
  return { song: { id, title, channel: channel.replace(TOPIC_RE, "") }, exact: best.missing === 0 && best.inexact === 0 && sure };
}

// ------------------------------------------------------------------ the search

export type SongResult = { status: "ok"; song: Song } | { status: "none" | "quota" | "key" | "failed" | "cancelled" };

export type SongFetch = (url: string, init: RequestInit) => Promise<Pick<Response, "ok" | "status" | "json">>;

export interface SongRequest {
  /** A kind of music or a mood was asked for, not a song or an artist (`pickSong`). */
  genre?: boolean;
  signal?: AbortSignal | undefined;
}

export interface YoutubeSearchOptions {
  key: string;
  fetch?: SongFetch;
  now?: () => Date;
  daily?: number;
  timeoutMs?: number;
  /** Status and counts only; never the query, a title or the key. */
  log?: (level: "info" | "warn", message: string) => void;
}

const pacificDay = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit" });

/** The API's reason code of an error answer ("quotaExceeded"), safe to log; "" when there is none. */
function errorReason(body: unknown): string {
  const error = isObj(body) && isObj(body.error) ? body.error : undefined;
  const reasons = [error?.errors, error?.details].flatMap((l) => (Array.isArray(l) ? (l as unknown[]) : [])).map((e) => (isObj(e) ? e.reason : undefined));
  return reasons.filter((r): r is string => typeof r === "string" && /^[A-Za-z_]{1,60}$/.test(r)).join(",");
}

export class YoutubeSearch {
  private day = "";
  private used = 0;
  private pausedUntil = 0;
  /** Oldest first; a hit moves to the end. */
  private readonly cache = new Map<string, { song: Song | undefined; until: number }>();

  constructor(private readonly o: YoutubeSearchOptions) {}

  private now(): Date {
    return this.o.now?.() ?? new Date();
  }

  private log(level: "info" | "warn", m: string): void {
    this.o.log?.(level, `[shadow-core] song search: ${m}`);
  }

  /** The song for `query`. One request at most, never repeated; never rejects. */
  async find(query: string, { genre = false, signal }: SongRequest = {}): Promise<SongResult> {
    if (signal?.aborted) return { status: "cancelled" };
    const cacheKey = `${genre ? "genre" : "song"}|${normalize(query) || query}`;
    const hit = this.cache.get(cacheKey);
    this.cache.delete(cacheKey);
    if (hit && hit.until > this.now().getTime()) {
      this.cache.set(cacheKey, hit);
      return hit.song ? { status: "ok", song: hit.song } : { status: "none" };
    }
    const daily = this.o.daily ?? YOUTUBE_DAILY;
    const today = pacificDay.format(this.now());
    if (today !== this.day) {
      this.day = today;
      this.used = 0;
    }
    if (this.used >= daily) return { status: "quota" };
    if (this.now().getTime() < this.pausedUntil) return { status: "failed" };
    // Counted before it is sent and never given back: a search that timed out may have been charged.
    this.used += 1;
    const body = await this.request(query, today, daily, signal);
    if ("status" in body) return body;
    const pick = pickSong(query, body.candidates, genre);
    const song = pick?.song;
    if (!pick || pick.exact) this.cache.set(cacheKey, { song, until: this.now().getTime() + (pick ? FOUND_TTL_MS : MISS_TTL_MS) });
    if (this.cache.size > MAX_CACHE) this.cache.delete(this.cache.keys().next().value as string);
    this.log("info", `${song ? "found" : "no result"} (${this.used}/${daily} today)`);
    return song ? { status: "ok", song } : { status: "none" };
  }

  private async request(query: string, day: string, daily: number, outer: AbortSignal | undefined): Promise<{ candidates: Candidate[] } | Exclude<SongResult, { status: "ok" }>> {
    const params = new URLSearchParams({
      part: "snippet",
      type: "video",
      videoCategoryId: MUSIC_CATEGORY,
      maxResults: "10",
      regionCode: "TR",
      fields: "items(id/videoId,snippet(title,channelTitle,liveBroadcastContent))",
      q: query,
    });
    const timeout = AbortSignal.timeout(this.o.timeoutMs ?? YOUTUBE_TIMEOUT_MS);
    const fetchFn: SongFetch = this.o.fetch ?? ((url, init) => fetch(url, init));
    try {
      const res = await fetchFn(`${YOUTUBE_SEARCH_URL}?${params}`, {
        headers: { "X-Goog-Api-Key": this.o.key },
        redirect: "error",
        signal: outer ? AbortSignal.any([timeout, outer]) : timeout,
      });
      const body: unknown = await res.json().catch(() => undefined);
      if (res.ok) {
        const candidates = parseSearch(body);
        if (candidates) return { candidates };
        this.log("warn", "unexpected answer");
        return { status: "failed" };
      }
      const reason = errorReason(body);
      this.log("warn", `HTTP ${res.status}${reason ? ` ${reason}` : ""}`);
      if (/quotaExceeded|dailyLimitExceeded/.test(reason)) {
        // Used up elsewhere (before a restart, another program with this key): closed until Google's next day.
        if (this.day === day) this.used = Math.max(this.used, daily);
        return { status: "quota" };
      }
      if (res.status === 429 || /rate_?limit/i.test(reason)) {
        // About the moment, not the day.
        this.pausedUntil = this.now().getTime() + YOUTUBE_PAUSE_MS;
        return { status: "failed" };
      }
      return { status: [400, 401, 403].includes(res.status) ? "key" : "failed" };
    } catch {
      // Never the error's own text.
      this.log("warn", timeout.aborted ? "timeout" : outer?.aborted ? "cancelled" : "network error");
      return { status: outer?.aborted ? "cancelled" : "failed" };
    }
  }
}
