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
import { cleanTurkish, fold } from "./turkish.js";

export const YOUTUBE_KEY_CREDENTIAL = "youtube-key";
/** The unit's stand-in for a missing credential file (deploy/linux/shadow-core.service). */
export const NO_YOUTUBE_KEY = "none";
export const YOUTUBE_SEARCH_URL = "https://www.googleapis.com/youtube/v3/search";
export const YOUTUBE_TIMEOUT_MS = 6_000;
/** Searches per day: 10,000 free units / 100 per search. */
export const YOUTUBE_DAILY = 100;
const MAX_CACHE = 200;
const FOUND_TTL_MS = 7 * 24 * 60 * 60_000;
/** A miss is kept briefly: a new song may be there tomorrow. */
const MISS_TTL_MS = 10 * 60_000;
const MAX_TITLE_CHARS = 100;
const MAX_CHANNEL_CHARS = 60;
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

/** Versions nobody means unless they say so, on folded text ("canlı" → "canli"). */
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

/**
 * The song to play. The words of the request count most (a fraction of them in title + channel), then
 * the publisher ("‹artist› - Topic" is the label's own upload, then VEVO / "official"), then the API's
 * order. A live, cover, karaoke … version loses unless the request names that kind; then it wins.
 * The weights keep that order: with a word of three missing (-20) neither publisher (+6) nor kind (+15)
 * makes up for it, so the asked song in a wrong version still beats another song of the artist.
 */
export function pickSong(query: string, candidates: readonly Candidate[]): Song | undefined {
  const asked = fold(cleanTurkish(query));
  const words = VARIANTS.reduce((t, re) => t.replace(new RegExp(re, "g"), " "), asked).split(" ").filter((w) => w !== "");
  let best: { c: Candidate; score: number } | undefined;
  candidates.forEach((c, index) => {
    const title = fold(cleanTurkish(c.title));
    const channel = fold(cleanTurkish(c.channel));
    const have = new Set(`${title} ${channel}`.split(" "));
    let score = -index;
    score += words.length === 0 ? 0 : (60 * words.filter((w) => have.has(w)).length) / words.length;
    if (TOPIC_RE.test(c.channel)) score += 6;
    else if (/vevo$/.test(channel) || OFFICIAL_RE.test(channel) || OFFICIAL_RE.test(title)) score += 3;
    VARIANTS.forEach((re, i) => {
      const wanted = re.test(asked);
      const is = re.test(title) || (i === 0 && c.live);
      if (is) score += wanted ? 15 : -13;
    });
    if (!best || score > best.score) best = { c, score };
  });
  if (!best) return undefined;
  const { id, title, channel } = best.c;
  return { id, title, channel: channel.replace(TOPIC_RE, "") };
}

// ------------------------------------------------------------------ the search

export type SongResult = { status: "ok"; song: Song } | { status: "none" | "quota" | "key" | "failed" | "cancelled" };

export type SongFetch = (url: string, init: RequestInit) => Promise<Pick<Response, "ok" | "status" | "json">>;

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
  async find(query: string, signal?: AbortSignal): Promise<SongResult> {
    if (signal?.aborted) return { status: "cancelled" };
    const cacheKey = cleanTurkish(query);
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
    // Counted before it is sent and never given back: a search that timed out may have been charged.
    this.used += 1;
    const body = await this.request(query, today, daily, signal);
    if ("status" in body) return body;
    const song = pickSong(query, body.candidates);
    this.cache.set(cacheKey, { song, until: this.now().getTime() + (song ? FOUND_TTL_MS : MISS_TTL_MS) });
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
      // 429 and rateLimitExceeded are about the moment, not the day.
      return { status: [400, 401, 403].includes(res.status) && !/rateLimit/i.test(reason) ? "key" : "failed" };
    } catch {
      // Never the error's own text.
      this.log("warn", timeout.aborted ? "timeout" : outer?.aborted ? "cancelled" : "network error");
      return { status: outer?.aborted ? "cancelled" : "failed" };
    }
  }
}
