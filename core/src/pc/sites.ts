/**
 * Sites and searches on the PC (docs/11 D5 "Sites", D6; vault plan T32, old T17.6).
 *
 * Three `shadow-pc` tools, each a `PcToolSpec` of the shared flow (`tools.ts`, T30):
 *
 * | Tool            | Arguments                      | Row (docs/11 D3)                                   |
 * |-----------------|--------------------------------|----------------------------------------------------|
 * | `pc_open_site`  | `site` (name or host)          | `open_site · site:<host without www.>`             |
 * | `pc_web_search` | `query`                        | `web_search · search:web`                          |
 * | `pc_youtube`    | `query`, `service`             | `media_search · search:youtube` / `youtube-music`  |
 *
 * All three open a window (docs/11 D8: refused while locked, ask while a game is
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
 * added. YouTube Music is disabled until the D6 verification evening; T35 adds
 * Prime Video / HBO Max / Anizium the same way (disabled first).
 *
 * The query text goes only into `pc_request.target`; the action log keeps the row
 * label, never the query (docs/11 D9), and the Core log line has no arguments.
 */
import { lookup as dnsLookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { domainToUnicode } from "node:url";
import { z } from "zod";
import { canonicalHost, type PcAction } from "./permissions.js";
import type { PcResolution, PcToolSpec } from "./tools.js";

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

// ------------------------------------------------------------------ resolution

/**
 * The permission list's label limit (permissions.ts MAX_LABEL_CHARS). A host whose label (with the
 * IDN forms) would be longer is refused here, so no "izinli değil" is answered for a row that
 * could never be created; the label is never shortened (the look-alike check needs it whole).
 */
const MAX_SITE_LABEL_CHARS = 200;

/** Texts for the model (Turkish part for the user). */
export const SITES_TEXT = {
  notHost:
    "Bu bir web sitesi adı değil ya da açılamaz (yalnız açık internetteki bir site adı: IP adresi, yerel ağ adı, port, yol ya da tam bağlantı açılmaz). " +
    "Tell the user exactly this; do not retry with a different address and do not use another tool instead.",
  notFound: "Bu siteyi bulamadım. Tell the user exactly this; do not guess another address and do not use another tool instead.",
  privateAddress:
    "Bu adres yerel ağa çıkıyor; açılamaz. Tell the user exactly this; do not retry and do not use another tool instead.",
  badQuery: "Aranacak metin boş. Ask the user what to search for.",
  serviceOff:
    "Bu hizmetin arama adresi henüz doğrulanmadı; arama yapılmadı. Tell the user exactly this; do not use another search tool or a site instead.",
} as const;

export interface SiteResolveOptions {
  lookup?: SiteLookup;
  timeoutMs?: number;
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
  if (!checked.ok) return { ok: false, decision: "not_found", text: SITES_TEXT.notHost };
  if (siteLabel(checked.rowHost).length > MAX_SITE_LABEL_CHARS) return { ok: false, decision: "not_found", text: SITES_TEXT.notHost };
  if (!CATALOGUE_HOSTS.has(checked.host)) {
    // docs/11 D5 "Existence check": before a row can be added; no answer = no row.
    const addresses = await lookupWithin(o.lookup ?? systemSiteLookup, checked.host, o.timeoutMs ?? SITE_LOOKUP_TIMEOUT_MS);
    if (!addresses) return { ok: false, decision: "not_found", text: SITES_TEXT.notFound };
    if (!addresses.every(isPublicAddress)) return { ok: false, decision: "not_found", text: SITES_TEXT.privateAddress };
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
}

/**
 * The search services, keyed by the id the Core sends (`pc_youtube` `params.service`; `web`
 * for `pc_web_search`). The tray keeps the URL templates and the same `enabled` flags
 * (`PcSites.cs`, `SearchTemplates`); a service enabled on one side only is refused by the
 * other. T35 adds `prime_video`, `hbo_max`, `anizium` here **disabled** (with `pc_watch`).
 */
export const SEARCH_SERVICES = {
  web: { action: "web_search", rowId: "web", label: "Google araması", enabled: true },
  youtube: { action: "media_search", rowId: "youtube", label: "YouTube araması", enabled: true },
  // docs/11 D6 "Verify": enabled after the verification evening (T35 / old T17.9).
  youtube_music: { action: "media_search", rowId: "youtube-music", label: "YouTube Music araması", enabled: false },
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

/** The target of a search tool: the service's row, the query as `target`, the service id as a param. */
export function resolveSearch(service: SearchServiceId, query: string): PcResolution {
  const svc: SearchService | undefined = SEARCH_SERVICES[service];
  if (!svc) return { ok: false, decision: "unavailable", text: SITES_TEXT.serviceOff };
  if (!svc.enabled) return { ok: false, decision: "unavailable", text: SITES_TEXT.serviceOff };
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

// ------------------------------------------------------------------ tool specs

const NOT_HA_SITES = "Bilgisayarda açmak için yalnız bu aracı kullan; Home Assistant'taki 'Bilgisayar' adlı cihazı bunun için asla kullanma.";

/** The three site / search tools of `shadow-pc` (table at the top). */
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
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      shape: { query: z.string().min(1).max(MAX_QUERY_CHARS).describe("Aranacak metin.") },
      opensWindow: true,
      resolve: (args) => resolveSearch("web", String(args.query ?? "")),
    },
    {
      name: "pc_youtube",
      action: "media_search",
      label: SEARCH_SERVICES.youtube.label,
      level: "write",
      description:
        "Kullanıcının Windows bilgisayarında YouTube ya da YouTube Music arama sonuçları sayfasını açar. 'Bilgisayarda " +
        "YouTube'da X'i aç / ara' için. Videoyu kendisi oynatmaz; açıldıysa kullanıcıya 'arama sayfasını açtım' de, " +
        `'oynatıyorum' deme. ${NOT_HA_SITES}`,
      done: "Arama sayfasını bilgisayarda açtım.",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      shape: {
        query: z.string().min(1).max(MAX_QUERY_CHARS).describe("Aranacak metin."),
        service: z.enum(["youtube", "youtube_music"]).describe("'youtube' ya da 'youtube_music'."),
      },
      opensWindow: true,
      resolve: (args) => resolveSearch(args.service === "youtube_music" ? "youtube_music" : "youtube", String(args.query ?? "")),
    },
  ];
}
