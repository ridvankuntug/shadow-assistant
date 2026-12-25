/**
 * Sites and searches on the PC (docs/11 D5 "Sites", D6; vault plan T32, old T17.6).
 *
 * Four `shadow-pc` tools, each a `PcToolSpec` of the shared flow (`tools.ts`, T30):
 *
 * | Tool            | Arguments                      | Row (docs/11 D3)                                   |
 * |-----------------|--------------------------------|----------------------------------------------------|
 * | `pc_open_site`  | `site` (name or host)          | `open_site · site:<host without www.>`             |
 * | `pc_web_search` | `query`                        | `web_search · search:web`                          |
 * | `pc_youtube`    | `query`, `service`             | `media_search · search:youtube` / `youtube-music`  |
 * | `pc_watch`      | `query`, `service?`, `season?`, `episode?`, `resume?` | `media_search · search:prime-video` / `hbo-max` / `anizium` |
 *
 * All four open a window (docs/11 D8: tried while locked (T31.1), ask while a game is
 * fullscreen; the flow does that). The model never passes a URL: the Core sends
 * a host (`target`) or a service id + the query text (`target` + `params.service`),
 * and the tray builds `https://<host>/` or the URL of its own fixed search template
 * (docs/13 §1.7, §8.5; tray `PcSites.cs`).
 *
 * **Sites** (`resolveSite`): (1) the alias catalogue below (`youtube`, `gmail`, …);
 * (2) otherwise the text must be a plain host name. Refused outright: IP literals
 * (also the numeric forms URL parsers turn into one), `localhost`, single-label
 * names, private-use suffixes (`.local`, `.lan`, `.internal`, `.home.arpa`, …),
 * ports, user info, paths, queries, schemes other than https. Then one DNS lookup
 * (2 s): no answer → "bulamadım", no row (model-invented domains stay out of the
 * list); any private / loopback / link-local / reserved address in the answer →
 * refused. Catalogue hosts skip the lookup (committed, public). The lookup is
 * injected (`SiteLookup`) so tests never touch the network.
 *
 * **Searches** (`SEARCH_SERVICES`): one entry per service the tools may name, with an
 * `enabled` flag that mirrors the tray's template table. A disabled service is
 * refused here ("henüz doğrulanmadı"), so nothing reaches the tray and no row is
 * added. A service the tray has no URL template for (`hasTemplate: false`: its
 * search address is not known yet) is refused the same way even if `enabled` were
 * set by mistake. YouTube Music, Prime Video, HBO Max and Anizium were switched on
 * after the D6 verification evening of 2026-12-10 (T35; docs/11 D6 "Verification
 * checklist"); the off path stays for any service added later.
 *
 * **Series and films** (`pc_watch`, T35): the service's search page with the
 * user's text ("‹dizi› ‹sezon› ‹bölüm›"), or, for a title in the user's series list
 * with a page id (T35.2, series.ts), that page (`resolveWatch`): the Core sends the id, the
 * tray builds the address. No address is ever built from a name, and there is no "not on this service" check: the model uses the
 * service the user named, otherwise one of the services that are open (T35.1:
 * `watchServicesBlock`, read-only, in the user message of each model turn) and
 * never a closed one. One row per service (a Prime grant does not cover HBO Max).
 *
 * **Songs** (`pc_youtube` with `play`, T35.3): after the row and the D8 question, one search of the YouTube
 * Data API (youtube.ts) gives a video id; the tray builds the YouTube Music address from it. No key, no
 * result or no quota left: the search page as without `play`, and the reason is said.
 *
 * The query text goes only into `pc_request.target`; the action log keeps the row
 * label, never the query (docs/11 D9), and the Core log line has no arguments.
 */
import { lookup as dnsLookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { domainToUnicode } from "node:url";
import { z } from "zod";
import { canonicalHost, type PcAction, type PcPermissionView } from "./permissions.js";
import { EXTERNAL_SOURCES } from "../external-text.js";
import type { SeriesLookup } from "../series.js";
import type { SongRequest, SongResult } from "../youtube.js";
import type { PcCompletion, PcResolution, PcToolSpec } from "./tools.js";
import { windowPlace } from "./window-place.js";

// ------------------------------------------------------------------ DNS

/** Every address a host resolves to (one lookup). Rejects (or resolves empty) when there is no answer. */
export type SiteLookup = (host: string) => Promise<readonly string[]>;

/** docs/11 D5: one lookup, 2 s. */
export const SITE_LOOKUP_TIMEOUT_MS = 2_000;

/** The system resolver: one `getaddrinfo` call for A and AAAA (`all: true`). */
export const systemSiteLookup: SiteLookup = async (host) => (await dnsLookup(host, { all: true, verbatim: true })).map((a) => a.address);

/** `lookup(host)` within `timeoutMs`; undefined on no answer, an error or the timeout. Never rejects. */
async function lookupWithin(lookup: SiteLookup, host: string, timeoutMs: number): Promise<readonly string[] | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), timeoutMs);
    timer.unref?.();
  });
  try {
    const answer = Promise.resolve()
      .then(() => lookup(host))
      .then((a) => a, () => undefined);
    const r = await Promise.race([answer, timeout]);
    return r && r.length > 0 ? r : undefined;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Addresses a site must never resolve to (docs/11 D5 "private, loopback or link-local", plus the
 * other non-public ranges: CGNAT / Tailscale, multicast, documentation, reserved). Every
 * IPv4-mapped IPv6 address is refused too: public DNS has no reason to return one.
 *
 * Two lists: `BlockList` also matches an IPv4 address against IPv6 rules through its mapped
 * form, so `::/8` in one shared list would block every IPv4 address.
 */
const BLOCKED_V4 = (() => {
  const b = new BlockList();
  for (const [net, prefix] of [
    ["0.0.0.0", 8],
    ["10.0.0.0", 8],
    ["100.64.0.0", 10],
    ["127.0.0.0", 8],
    ["169.254.0.0", 16],
    ["172.16.0.0", 12],
    ["192.0.0.0", 24],
    ["192.0.2.0", 24],
    ["192.168.0.0", 16],
    ["198.18.0.0", 15],
    ["198.51.100.0", 24],
    ["203.0.113.0", 24],
    ["224.0.0.0", 4],
    ["240.0.0.0", 4],
  ] as const) {
    b.addSubnet(net, prefix, "ipv4");
  }
  return b;
})();
const BLOCKED_V6 = (() => {
  const b = new BlockList();
  for (const [net, prefix] of [
    ["::", 8], // unspecified, loopback, IPv4-compatible, IPv4-mapped (::ffff:0:0/96)
    ["64:ff9b:1::", 48],
    ["100::", 64],
    ["2001:db8::", 32],
    ["fc00::", 7],
    ["fe80::", 10],
    ["fec0::", 10],
    ["ff00::", 8],
  ] as const) {
    b.addSubnet(net, prefix, "ipv6");
  }
  return b;
})();

/** Whether `address` is one a site may resolve to: a parsable, public address. */
export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !BLOCKED_V4.check(address, "ipv4");
  if (family === 6) return !BLOCKED_V6.check(address, "ipv6");
  return false;
}

// ------------------------------------------------------------------ host syntax

/** Private-use or special names (docs/11 D5, plus the other non-public ones of the same kind). */
const PRIVATE_SUFFIXES = ["local", "lan", "internal", "home.arpa", "localhost", "localdomain", "arpa", "home", "corp"] as const;

const LABEL_RE = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;

export type HostCheck =
  | {
      ok: true;
      /** What the tray opens (ASCII, lower case; `www.` kept as given). */
      host: string;
      /** The row id: `host` without `www.` (permissions.ts `canonicalHost`). */
      rowHost: string;
    }
  | { ok: false };

/**
 * Whether `raw` is a plain public host name (docs/11 D5 "Rejected outright"). Accepted forms:
 * `example.org`, `www.example.org`, `example.org/`, `https://example.org`, `https://example.org/`,
 * a trailing dot, IDN text (`bücher.de`). Everything is parsed the way a browser would (WHATWG
 * URL), so a numeric host the browser reads as an IPv4 address (`2130706433`, `0x7f.1`) is an IP
 * literal here too.
 */
export function checkHost(raw: string): HostCheck {
  const text = raw.trim();
  if (text === "" || text.length > 256 || /[\s\\%]/.test(text)) return { ok: false };
  // The raw text itself must be only a host (and at most one trailing "/"), before any URL
  // normalization: the parser would silently drop a default port (":443") or fold a path
  // ("/a/..") into "/". So no ":" (scheme other than the one https prefix, port), "@" (user
  // info), "?", "#", or a second "/" can pass.
  const bare = text.replace(/^https:\/\//i, "");
  if (!/^[^/:?#@]+\/?$/.test(bare)) return { ok: false };
  let url: URL;
  try {
    url = new URL(`https://${bare}`);
  } catch {
    return { ok: false };
  }
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "" || url.port !== "") return { ok: false };
  if (url.pathname !== "/" || url.search !== "" || url.hash !== "") return { ok: false };
  const hostname = url.hostname.replace(/\.$/, "");
  if (hostname.startsWith("[") || isIP(hostname) !== 0) return { ok: false };
  const labels = hostname.split(".");
  if (labels.length < 2 || !labels.every((l) => LABEL_RE.test(l))) return { ok: false };
  const tld = labels[labels.length - 1] as string;
  if (/^\d+$/.test(tld) || /^0x/i.test(tld)) return { ok: false };
  if (hostname === "localhost" || PRIVATE_SUFFIXES.some((s) => hostname === s || hostname.endsWith(`.${s}`))) return { ok: false };
  const rowHost = canonicalHost(hostname);
  if (rowHost === undefined || !rowHost.includes(".")) return { ok: false };
  return { ok: true, host: hostname, rowHost };
}

/**
 * The row label of a host (docs/11 D5 "IDN"): the Unicode form **and** the ASCII form when
 * they differ, so a look-alike domain is visible before the user switches it on.
 */
export function siteLabel(rowHost: string): string {
  const unicode = domainToUnicode(rowHost);
  return unicode !== "" && unicode !== rowHost ? `${unicode} (${rowHost})` : rowHost;
}

// ------------------------------------------------------------------ alias catalogue

interface SiteEntry {
  /** The host the tray opens (ASCII); its row is the host without `www.`. */
  host: string;
  /** Spoken names (any case; normalized on lookup). */
  names: readonly string[];
}

/**
 * Generic site names (docs/11 D5 (1)). Committed, public hosts only; looked up after
 * normalization (Turkish lower case, apostrophe suffix dropped). A name here never needs DNS.
 */
export const SITE_CATALOGUE: readonly SiteEntry[] = [
  { host: "www.youtube.com", names: ["youtube", "yutup", "yt"] },
  { host: "music.youtube.com", names: ["youtube music", "yt music", "youtube müzik"] },
  { host: "www.google.com", names: ["google"] },
  { host: "mail.google.com", names: ["gmail", "google mail"] },
  { host: "drive.google.com", names: ["google drive"] },
  { host: "maps.google.com", names: ["google maps", "google haritalar", "haritalar"] },
  { host: "tr.wikipedia.org", names: ["vikipedi", "wikipedia", "viki"] },
  { host: "www.netflix.com", names: ["netflix"] },
  { host: "www.primevideo.com", names: ["prime video", "amazon prime video", "amazon prime", "prime"] },
  { host: "www.hbomax.com", names: ["hbo max", "hbo"] },
  { host: "open.spotify.com", names: ["spotify"] },
  { host: "www.twitch.tv", names: ["twitch"] },
  { host: "www.reddit.com", names: ["reddit"] },
  { host: "github.com", names: ["github"] },
  { host: "chatgpt.com", names: ["chatgpt", "chat gpt"] },
  { host: "web.whatsapp.com", names: ["whatsapp web", "whatsapp"] },
  { host: "www.instagram.com", names: ["instagram"] },
  { host: "x.com", names: ["twitter"] },
];

/** A spoken site name as a catalogue key: NFC, Turkish lower case, single spaces, apostrophe suffix dropped. */
export function normalizeSiteName(raw: string): string {
  return raw
    .normalize("NFC")
    .toLocaleLowerCase("tr")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/['’‘`][^\s]*$/u, "")
    .trim();
}

const CATALOGUE_BY_NAME: ReadonlyMap<string, SiteEntry> = new Map(SITE_CATALOGUE.flatMap((e) => e.names.map((n) => [normalizeSiteName(n), e] as const)));
/** Exactly the hosts the catalogue opens (not their row keys: `www.www.youtube.com` shares a row key, not a host). */
const CATALOGUE_HOSTS: ReadonlySet<string> = new Set(SITE_CATALOGUE.map((e) => e.host));

/**
 * The `site` argument that reaches the row of `rowHost` again (tier 0, T36): a catalogue name
 * when a catalogue host has that row (no DNS lookup, as for the spoken name), else the host itself.
 */
export function siteArgForRow(rowHost: string): string {
  const entry = SITE_CATALOGUE.find((e) => canonicalHost(e.host) === rowHost);
  return entry?.names[0] ?? rowHost;
}

// ------------------------------------------------------------------ resolution

/**
 * The permission list's label limit (permissions.ts MAX_LABEL_CHARS). A host whose label (with the
 * IDN forms) would be longer is refused here, so no "izinli değil" is answered for a row that
 * could never be created; the label is never shortened (the look-alike check needs it whole).
 */
const MAX_SITE_LABEL_CHARS = 200;

/** The Turkish part alone of the site refusals below: what tier 0 says without a model (T36). */
export const SITES_USER_TEXT = {
  notHost:
    "Bu bir web sitesi adı değil ya da açılamaz (yalnız açık internetteki bir site adı: IP adresi, yerel ağ adı, port, yol ya da tam bağlantı açılmaz).",
  notFound: "Bu siteyi bulamadım.",
  privateAddress: "Bu adres yerel ağa çıkıyor; açılamaz.",
} as const;

/** Texts for the model (Turkish part for the user). */
export const SITES_TEXT = {
  notHost: `${SITES_USER_TEXT.notHost} Tell the user exactly this; do not retry with a different address and do not use another tool instead.`,
  notFound: `${SITES_USER_TEXT.notFound} Tell the user exactly this; do not guess another address and do not use another tool instead.`,
  privateAddress: `${SITES_USER_TEXT.privateAddress} Tell the user exactly this; do not retry and do not use another tool instead.`,
  badQuery: "Aranacak metin boş. Ask the user what to search for.",
  serviceOff:
    "Bu hizmetin arama adresi henüz doğrulanmadı; arama yapılmadı. Tell the user exactly this; do not use another search tool or a site instead.",
  /** T35.2: nothing says which service. `open`: the open ones. */
  noService: (open: string) =>
    `Bu ad dizi listesinde yok ve hizmet söylenmedi; hiçbir şey açılmadı. ${open === "" ? "Açık dizi/film hizmeti yok; kullanıcıya bunu söyle." : `Açık hizmetler: ${open}. Tek hizmet varsa onunla yeniden çağır, birden çoksa kullanıcıya hangisi olduğunu sor.`}`,
} as const;

export interface SiteResolveOptions {
  lookup?: SiteLookup;
  timeoutMs?: number;
  /** The search service table (default `SEARCH_SERVICES`); tests pass one with other flags. */
  searchServices?: Readonly<Record<string, SearchService>>;
  /** The user's series list (T35.2); absent = nothing is listed. */
  series?: { lookup(spoken: string): SeriesLookup };
  /** Finds a song's video id (T35.3); absent = no API key: "X çal" opens the search page. */
  songs?: { find(query: string, o?: SongRequest): Promise<SongResult> };
  /** The permission list, to name the open services when none was given (`pcTools` passes its own). */
  permissions?: Pick<PcPermissionView, "lookup">;
}

/** The target of `pc_open_site` (docs/11 D5): catalogue, else a public host that resolves. */
export async function resolveSite(site: string, o: SiteResolveOptions = {}): Promise<PcResolution> {
  const spoken = normalizeSiteName(site);
  const entry = CATALOGUE_BY_NAME.get(spoken);
  if (entry) {
    const rowHost = canonicalHost(entry.host) as string;
    return siteResolution(entry.host, rowHost, spoken);
  }
  const checked = checkHost(site);
  if (!checked.ok) return { ok: false, decision: "not_found", text: SITES_TEXT.notHost, user: SITES_USER_TEXT.notHost };
  if (siteLabel(checked.rowHost).length > MAX_SITE_LABEL_CHARS) return { ok: false, decision: "not_found", text: SITES_TEXT.notHost, user: SITES_USER_TEXT.notHost };
  if (!CATALOGUE_HOSTS.has(checked.host)) {
    // docs/11 D5 "Existence check": before a row can be added; no answer = no row.
    const addresses = await lookupWithin(o.lookup ?? systemSiteLookup, checked.host, o.timeoutMs ?? SITE_LOOKUP_TIMEOUT_MS);
    if (!addresses) return { ok: false, decision: "not_found", text: SITES_TEXT.notFound, user: SITES_USER_TEXT.notFound };
    if (!addresses.every(isPublicAddress)) return { ok: false, decision: "not_found", text: SITES_TEXT.privateAddress, user: SITES_USER_TEXT.privateAddress };
  }
  return siteResolution(checked.host, checked.rowHost);
}

function siteResolution(host: string, rowHost: string, alias?: string): PcResolution {
  const label = siteLabel(rowHost);
  return {
    ok: true,
    ref: { action: "open_site", kind: "site", id: rowHost, label, ...(alias ? { alias } : {}) },
    target: host,
    summary: `${label} açılsın mı?`,
  };
}

// ------------------------------------------------------------------ searches

/** One search service: the row and whether its template is enabled (the tray has the same flag). */
export interface SearchService {
  /** The permission action (docs/11 D3). */
  action: Extract<PcAction, "web_search" | "media_search">;
  /** The row id (`search:<rowId>`); one row per service, a grant never carries over. */
  rowId: string;
  /** Row label and the name in the fullscreen question. */
  label: string;
  /** docs/11 D6: only templates verified on the PC are enabled. Must match the tray's table. */
  enabled: boolean;
  /**
   * Whether the tray's table has a URL template for the service (false: the search address is
   * not known yet, the tray's prefix is null). Without one the service is off whatever `enabled` says.
   */
  hasTemplate: boolean;
}

/** Whether a search service may be used: enabled **and** with a template (docs/11 D6). */
export function searchServiceOn(svc: SearchService): boolean {
  return svc.enabled && svc.hasTemplate;
}

/**
 * The search services, keyed by the id the Core sends (`pc_youtube` `params.service`; `web`
 * for `pc_web_search`). The tray keeps the URL templates and the same `enabled` flags
 * (`PcSites.cs`, `SearchTemplates`); a service enabled on one side only is refused by the
 * other. A service is switched on only after the docs/11 D6 verification checklist passed,
 * by setting `enabled` (and, if it had none, the tray's template + `hasTemplate`) on both sides.
 */
export const SEARCH_SERVICES = {
  web: { action: "web_search", rowId: "web", label: "Google araması", enabled: true, hasTemplate: true },
  youtube: { action: "media_search", rowId: "youtube", label: "YouTube araması", enabled: true, hasTemplate: true },
  // docs/11 D6 "Verification checklist" (T35): the four below were verified on the PC on 2026-12-10.
  youtube_music: { action: "media_search", rowId: "youtube-music", label: "YouTube Music araması", enabled: true, hasTemplate: true },
  prime_video: { action: "media_search", rowId: "prime-video", label: "Prime Video araması", enabled: true, hasTemplate: true },
  hbo_max: { action: "media_search", rowId: "hbo-max", label: "HBO Max araması", enabled: true, hasTemplate: true },
  anizium: { action: "media_search", rowId: "anizium", label: "Anizium araması", enabled: true, hasTemplate: true },
} as const satisfies Record<string, SearchService>;

export type SearchServiceId = keyof typeof SEARCH_SERVICES;

/** docs/11 D2: a query is at most 200 characters. */
export const MAX_QUERY_CHARS = 200;

/** The query as sent: control characters become spaces, single spaces, trimmed. Empty → undefined. */
export function normalizeQuery(raw: string): string | undefined {
  // eslint-disable-next-line no-control-regex
  const q = raw.normalize("NFC").replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim();
  return q === "" || q.length > MAX_QUERY_CHARS ? undefined : q;
}

/** The services `pc_watch` may name (series and films, T35). */
export const WATCH_SERVICES = ["prime_video", "hbo_max", "anizium"] as const satisfies readonly SearchServiceId[];
export type WatchServiceId = (typeof WATCH_SERVICES)[number];

/** The spoken names of the watch services, for the open-services block (T35.1) and the series list (T35.2). */
export const WATCH_SERVICE_NAMES: Record<WatchServiceId, string> = { prime_video: "Prime Video", hbo_max: "HBO Max", anizium: "Anizium" };

/** Delimiters of the open-services block (`core/prompts/system.md` explains them to the model). */
export const WATCH_BLOCK_START = "<dizi_film>";
export const WATCH_BLOCK_END = "</dizi_film>";

/**
 * The series / film services the model may use when the user names none (T35.1): a service is
 * open only when its search template is on (`searchServiceOn`) **and** its permission row exists
 * and is on. A missing, off or unreadable row counts as closed (fail closed). Read-only: the
 * permission list is only looked up, never written.
 */
export function openWatchServices(
  permissions: Pick<PcPermissionView, "lookup">,
  services: Readonly<Record<string, SearchService>> = SEARCH_SERVICES,
): WatchServiceId[] {
  return WATCH_SERVICES.filter((id) => {
    const svc = Object.hasOwn(services, id) ? services[id] : undefined;
    if (!svc || !searchServiceOn(svc)) return false;
    return permissions.lookup({ action: svc.action, kind: "search", id: svc.rowId }).state === "on";
  });
}

/**
 * The block for the user message of a model turn (T35.1, turn-envelope.ts `pcBlock`): which
 * series / film services are open, as "Name (service id)". With none open it says so; the model
 * then tells the user instead of offering a closed service (system.md, `pc_watch` text).
 */
export function watchServicesBlock(
  permissions: Pick<PcPermissionView, "lookup">,
  services: Readonly<Record<string, SearchService>> = SEARCH_SERVICES,
): string {
  const open = openWatchServices(permissions, services);
  const line =
    open.length === 0
      ? "Bilgisayarda açık dizi/film hizmeti yok."
      : `Bilgisayarda açık dizi/film hizmetleri: ${open.map((id) => `${WATCH_SERVICE_NAMES[id]} (${id})`).join(", ")}.`;
  return [WATCH_BLOCK_START, line, WATCH_BLOCK_END].join("\n");
}

/**
 * The target of a search tool: the service's row, the query as `target`, the service id as a param.
 * `services` is the table (tests pass their own); an id not in it is refused like a disabled one.
 */
export function resolveSearch(service: string, query: string, services: Readonly<Record<string, SearchService>> = SEARCH_SERVICES): PcResolution {
  const svc = Object.hasOwn(services, service) ? services[service] : undefined;
  if (!svc || !searchServiceOn(svc)) return { ok: false, decision: "unavailable", text: SITES_TEXT.serviceOff };
  const q = normalizeQuery(query);
  if (q === undefined) return { ok: false, decision: "not_found", text: SITES_TEXT.badQuery };
  return {
    ok: true,
    ref: { action: svc.action, kind: "search", id: svc.rowId, label: svc.label },
    target: q,
    ...(service === "web" ? {} : { params: { service } }),
    summary: `${svc.label} sayfası açılsın mı?`,
  };
}

/** Said before "arama sayfasını … açtım" when no song could be opened (T35.3). */
export const SONG_TEXT = {
  none: "Bu şarkıyı bulamadım.",
  quota: "Bugünkü şarkı arama hakkı doldu, yarın yenilenir.",
  key: "Şarkı araması çalışmadı; YouTube anahtarı kabul edilmedi.",
  failed: "Şarkı araması şu an çalışmadı.",
} as const;

/** One `pc_youtube` call. `play` is for YouTube Music only: its page starts by itself and goes on with a radio. */
export function resolveYoutube(args: Record<string, unknown>, o: SiteResolveOptions = {}): PcResolution {
  const service = args.service === "youtube_music" ? "youtube_music" : "youtube";
  const search = resolveSearch(service, String(args.query ?? ""), o.searchServices);
  const songs = o.songs;
  if (!search.ok || service !== "youtube_music" || args.play !== true || !songs) return search;
  const complete = async (signal: AbortSignal | undefined): Promise<PcCompletion> => {
    const r = await songs.find(search.target as string, { genre: args.genre === true, signal });
    if (r.status === "cancelled") return {};
    if (r.status !== "ok") return { note: SONG_TEXT[r.status] };
    const { id, title, channel } = r.song;
    // A tray or service from before T35.3 refuses the id (`rejected`, nothing opened): then the search page.
    return {
      params: { service, titleId: id },
      ...(search.params ? { fallbackParams: search.params } : {}),
      title: channel === "" ? title : `${title} (${channel})`,
      titleSource: EXTERNAL_SOURCES.youtube,
    };
  };
  return { ...search, complete };
}

/** What `pc_youtube` opened, by the params that were sent (T35.3). */
const youtubeDone = (data: unknown, params: Record<string, unknown> | undefined, title?: string): string =>
  pageDone(params?.titleId === undefined ? "Arama sayfasını" : `YouTube Music'te ${title === undefined ? "bulduğum şarkıyı" : `${title} şarkısını`}`)(data);

/** One `pc_watch` call: the listed page when the list has its id for this service, else the search page (T35.2). */
export function resolveWatch(args: Record<string, unknown>, o: SiteResolveOptions = {}): PcResolution {
  const query = normalizeQuery(String(args.query ?? ""));
  if (query === undefined) return { ok: false, decision: "not_found", text: SITES_TEXT.badQuery };
  const isWatch = (v: unknown): v is WatchServiceId => (WATCH_SERVICES as readonly unknown[]).includes(v);
  // Only a watch service, never `web` / `youtube` even if the schema check were bypassed.
  if (args.service !== undefined && !isWatch(args.service)) return { ok: false, decision: "unavailable", text: SITES_TEXT.serviceOff };
  const hit = o.series?.lookup(query) ?? { status: "none" as const };
  const entry = hit.status === "ok" ? hit.entry : undefined;
  const service = args.service ?? entry?.service;
  if (service === undefined) {
    const open = o.permissions ? openWatchServices(o.permissions, o.searchServices) : [];
    return { ok: false, decision: "ambiguous", text: SITES_TEXT.noService(open.map((id) => `${WATCH_SERVICE_NAMES[id]} (${id})`).join(", ")) };
  }
  const { season, episode } = args as { season?: number; episode?: number };
  const text = [entry?.name ?? query, ...(season !== undefined ? [`${season}. sezon`] : []), ...(episode !== undefined ? [`${episode}. bölüm`] : [])].join(" ");
  const search = resolveSearch(service, normalizeQuery(text) ?? query, o.searchServices);
  if (!search.ok || entry?.titleId === undefined || entry.service !== service) return search;
  const page: Record<string, unknown> = { service, titleId: entry.titleId };
  if (service === "anizium" && season !== undefined && episode !== undefined) Object.assign(page, { season, episode });
  // Prime opens the title where the user is; a named episode must not start another one.
  if (service === "prime_video" && args.resume === true && season === undefined && episode === undefined) page.resume = true;
  // A tray or service without title pages refuses the id (`rejected`, nothing opened): then the search page.
  return { ...search, params: page, fallbackParams: search.params, title: entry.name };
}

/** What `pc_watch` opened, by the params that were sent (T35.2). */
function watchDone(data: unknown, params: Record<string, unknown> | undefined, title = ""): string {
  if (params?.titleId === undefined) return pageDone("Arama sayfasını")(data);
  if (params.resume === true) return pageDone(`${title} dizisini kaldığın yerden`)(data);
  return pageDone(`${title} dizisinin ${params.episode !== undefined ? `${params.season}. sezon ${params.episode}. bölüm ` : ""}sayfasını`)(data);
}

// ------------------------------------------------------------------ tool specs

const NOT_HA_SITES = "Bilgisayarda açmak için yalnız bu aracı kullan; Home Assistant'taki 'Bilgisayar' adlı cihazı bunun için asla kullanma.";

/** The `done` of a page by where the browser is (T92); an older tray does not say. */
const pageDone = (what: string) => (data: unknown): string => {
  const place = windowPlace(data);
  if (place === "behind") return `${what} bilgisayarda açtım ama tarayıcı arkada kaldı; görev çubuğundaki düğmesi yanıp sönüyor.`;
  if (place === "unknown") return `${what} açma komutunu gönderdim; tarayıcıyı henüz önde görmedim.`;
  return `${what} bilgisayarda açtım.`;
};

/** The four site / search tools of `shadow-pc` (table at the top). */
export function siteToolSpecs(o: SiteResolveOptions = {}): PcToolSpec[] {
  return [
    {
      name: "pc_open_site",
      action: "open_site",
      label: "Site",
      level: "write",
      description:
        "Kullanıcının Windows bilgisayarında varsayılan tarayıcıda bir web sitesinin ana sayfasını açar. 'YouTube'u aç', " +
        "'bilgisayarda gmail'i aç', 'example.org'u aç' için. `site`: sitenin genel adı ('youtube', 'gmail', 'vikipedi') ya da " +
        "yalnız alan adı ('example.org'); tam bağlantı, yol, IP adresi ya da port verme, açılmaz. Açıldıysa kullanıcıya " +
        `'açtım' de. ${NOT_HA_SITES}`,
      done: "Siteyi bilgisayarda açtım.",
      doneText: pageDone("Siteyi"),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      shape: { site: z.string().min(1).max(256).describe("Sitenin adı ya da alan adı, ör. 'youtube' veya 'example.org'.") },
      opensWindow: true,
      resolve: (args) => resolveSite(String(args.site ?? ""), o),
    },
    {
      name: "pc_web_search",
      action: "web_search",
      label: SEARCH_SERVICES.web.label,
      level: "write",
      description:
        "Kullanıcının Windows bilgisayarında varsayılan tarayıcıda Google arama sonuçları sayfasını açar. 'Bilgisayarda X'i ara', " +
        "'PC'de internette X ara' için. Sonuçları okumaz; açıldıysa kullanıcıya 'arama sayfasını açtım' de. " +
        NOT_HA_SITES,
      done: "Arama sayfasını bilgisayarda açtım.",
      doneText: pageDone("Arama sayfasını"),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      shape: { query: z.string().min(1).max(MAX_QUERY_CHARS).describe("Aranacak metin.") },
      opensWindow: true,
      resolve: (args) => resolveSearch("web", String(args.query ?? ""), o.searchServices),
    },
    {
      name: "pc_youtube",
      action: "media_search",
      label: SEARCH_SERVICES.youtube.label,
      level: "write",
      description:
        "Kullanıcının Windows bilgisayarında YouTube ya da YouTube Music arama sonuçları sayfasını, `play` ile YouTube Music'te " +
        "doğrudan bir şarkıyı açar. 'Bilgisayarda YouTube'da X'i aç / ara' için `play` verme. Müzik çalma istekleri " +
        "('Barış Manço Gülpembe çal', 'biraz Pink Floyd aç': X açıkça şarkı, sanatçı ya da müzik türüyse) için " +
        "service 'youtube_music' ve play true. Şunlar için kullanma: alarm, zil ya da zamanlayıcı ('alarmı çal'); adıyla " +
        "söylenen bir hoparlör, TV ya da başka bir Home Assistant medya cihazı; ne çalınacağı söylenmeyen 'müzik çal' (ne " +
        "istediğini sor); çalanı durdurma ya da sürdürme (pc_media). Açıldıysa kullanıcıya yalnız sonuçta yazanı söyle " +
        `(hangi şarkı ya da arama sayfası), 'oynatıyorum' deme; aynı istek için yeniden çağırma. ${NOT_HA_SITES}`,
      done: "Arama sayfasını bilgisayarda açtım.",
      doneText: youtubeDone,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      shape: {
        query: z
          .string()
          .min(1)
          .max(MAX_QUERY_CHARS)
          .describe("Aranacak metin. play ile: sanatçı ve şarkı adı, ek almadan; 'canlı', 'cover', 'akustik' gibi sözleri yalnız kullanıcı söylediyse ekle."),
        service: z.enum(["youtube", "youtube_music"]).describe("'youtube' ya da 'youtube_music'."),
        play: z.boolean().optional().describe("Yalnız youtube_music: arama sayfası yerine bulunan şarkıyı aç."),
        genre: z
          .boolean()
          .optional()
          .describe("Yalnız play ile: kullanıcı şarkı ya da sanatçı adı değil, tür ya da ruh hali söylediyse true ('hafif caz', 'hareketli bir şeyler')."),
      },
      opensWindow: true,
      resolve: (args) => resolveYoutube(args, o),
    },
    {
      name: "pc_watch",
      action: "media_search",
      label: "Dizi / film araması",
      level: "write",
      description:
        "Kullanıcının Windows bilgisayarında Prime Video, HBO Max ya da Anizium'da bir dizi ya da film açar: kullanıcının dizi " +
        "listesinde sayfası kayıtlıysa o sayfayı, değilse hizmetin arama sonuçlarını. 'X'i aç', " +
        "'Bilgisayarda Prime'da X'i aç', 'HBO'da X'in 2. sezon 3. bölümünü aç', 'Anizium'da X'i aç' için. `service`: " +
        "kullanıcının söylediği hizmet (kapalı olsa da onu ver; sistem izinli olmadığını söyler). Söylemediyse önce hizmetsiz " +
        "çağır: dizi listedeyse hizmeti sistem bilir. Listede yok yanıtı gelirse yalnız " +
        "mesajdaki <dizi_film> satırında açık görünen hizmetleri kullan: tek açık hizmet varsa onu, birden çoksa yalnız " +
        "onlar arasından sor; orada olmayan (kapalı) bir hizmeti önerme ya da kullanma; açık hizmet yoksa kullanıcıya " +
        "'açık dizi/film hizmeti yok' de. " +
        "`query`: yalnız dizi ya da film adı, ek almadan; sezon ve bölümü `season` / `episode` ile ver, yalnız kullanıcı " +
        "sayı söylediyse; bölüm numarasını asla uydurma ('son bölüm' için numara verme, dizinin sayfası açılır). `resume`: yalnız " +
        "'kaldığım yerden devam et' gibi isteklerde. İçeriğin o hizmette olup olmadığını bilmez; açıldıysa kullanıcıya sonuçta " +
        `yazanı söyle (arama sayfası, dizinin ya da bölümün sayfası), asla 'oynatıyorum' deme. ${NOT_HA_SITES}`,
      done: "Arama sayfasını bilgisayarda açtım.",
      doneText: watchDone,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      shape: {
        query: z.string().min(1).max(MAX_QUERY_CHARS).describe("Dizi ya da film adı."),
        service: z.enum(WATCH_SERVICES).optional().describe("'prime_video', 'hbo_max' ya da 'anizium': kullanıcının söylediği hizmet."),
        season: z.number().int().min(1).max(999).optional().describe("Kullanıcının söylediği sezon."),
        episode: z.number().int().min(1).max(999).optional().describe("Kullanıcının söylediği bölüm."),
        resume: z.boolean().optional().describe("Kullanıcı kaldığı yerden devam etmek istedi."),
      },
      opensWindow: true,
      resolve: (args) => resolveWatch(args, o),
    },
  ];
}
