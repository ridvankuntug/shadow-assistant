/**
 * Apps on the PC (docs/11 D5 "Apps", D2; vault plan T31, old T17.5).
 *
 * Four `shadow-pc` tools, each a `PcToolSpec` of the shared flow (`tools.ts`, T30):
 *
 * | Tool                 | Level   | Row (docs/11 D3)                  | Opens a window (D8) |
 * |----------------------|---------|-----------------------------------|---------------------|
 * | `pc_open_app`        | write   | `open_app · app:<id>`             | yes                 |
 * | `pc_focus_app` (T92) | write   | `focus_app · app:<id>`            | yes (brings one forward) |
 * | `pc_close_app`       | write   | `close_app · app:<id>`            | no                  |
 * | `pc_force_close_app` | confirm | `force_close_app · app:<id>`      | no                  |
 *
 * `<id>` is the AppsFolder parsing name (an AUMID, or the known-folder path of a Win32
 * exe), lower-cased by the permission list. Closing and force-closing are separate rows,
 * and force-closing asks every time (decision 5).
 *
 * **Inventory** (`PcAppInventory`): the tray enumerates the shell's AppsFolder
 * (`pc_request` `op:"apps"`, docs/11 D1) and answers `data: {apps: [{id, name, kind, exe?}]}`;
 * `exe` is the target's **file name only** (the full path stays on the PC, the tray
 * closes by it). Fetched on first use, kept 10 minutes per PC connection (a new agent
 * connection or a new `full` period of the PC state starts a new list), fetched once more when a name is not found
 * (an app installed minutes ago), at most every 30 s. Entries the tray should already
 * have dropped (shells, script hosts, installers, docs/11 D2 "Never targets") are
 * dropped here too (defence in depth).
 *
 * **Matching** (`matchApp`, docs/11 D5): the spoken name and every entry name are
 * normalized like router text (`cleanTurkish` + `fold`: Turkish lower case, apostrophe
 * suffix dropped, letters folded); the spoken last word is also tried without a case
 * suffix (`stemCandidates`: "steami", "discordu"), and a trailing "uygulaması" /
 * "programı" is dropped. Then:
 *   1. exact name (also with spaces removed: "battlenet" = "Battle.net") → that entry;
 *   2. the spoken words are the whole id of one entry whose name holds them (T86: "chrome" = Google
 *      Chrome's id `Chrome`) → that entry; otherwise the leading words of exactly one name ("epic" →
 *      "Epic Games Launcher"), when no other name holds them (T86: "chrome" also fits "Google
 *      Chrome", so "Chrome Uzaktan Masaüstü" is never picked silently) → that entry;
 *   3. otherwise every entry whose words contain every spoken word → **ambiguous** (at most
 *      five names back; the model asks), none → **not found** ("bulamadım", no row).
 * Ties are always ambiguous, a single rule-3 hit too (the model asks "X'i mi?"). No
 * edit-distance guessing: a near miss is "bulamadım", never a different program.
 *
 * Games first (T33, D5 "Game launchers and games … are matched first"): `pc_open_app` asks
 * `GameNameCheck` (games.ts) before the list; a game name is answered "use pc_play_game", so the
 * Start menu's "World of Warcraft" shortcut is never opened for WoW. Not done here: `pc_find`. Tier 0 (T36, `pc/direct.ts`) claims "‹hedef› aç" only
 * for a target that already has a row and calls `pc_open_app` with that row's label, or with the alias when the
 * alias matched. The row aliases are not matched here: an alias is only ever a spoken name that resolved to its
 * entry by rules 1–2, so matching it again finds nothing new (or, since T86, that it was the wrong entry).
 */
import { z } from "zod";
import { EXTERNAL_SOURCES, externalText } from "../external-text.js";
import { cleanTurkish, fold, stemCandidates } from "../turkish.js";
import type { PcAction } from "./permissions.js";
import { windowPlace, type PcWindowPlace } from "./window-place.js";
import type { PcCommandChannel, PcResolution, PcToolSpec } from "./tools.js";

// ------------------------------------------------------------------ inventory entries

/** One AppsFolder entry as the tray reports it (docs/11 D1 `op:"apps"`). */
export interface PcApp {
  /** The AppsFolder parsing name (`shell:AppsFolder\<id>` opens it); what the Core sends back as `target`. */
  id: string;
  /** Display name (the Start menu's). */
  name: string;
  kind: "win32" | "store";
  /** Win32 only: the target exe's file name (no folder); needed to close it. */
  exe?: string;
}

/** The tray's `pc_request.target` limit (PcRequestRules.MaxTargetChars): a longer id could never be sent. */
export const MAX_APP_ID_CHARS = 256;
export const MAX_APP_NAME_CHARS = 128;
const MAX_EXE_CHARS = 260;
/** More entries are dropped (a real Start menu has a few hundred). */
export const MAX_APPS = 2000;

/** Control, zero-width, bidi and other format characters (escapes, so the source stays plain ASCII). */
const CONTROL_CHARS = "\\u0000-\\u001f\\u007f-\\u009f\\u200b-\\u200f\\u2028-\\u202e\\u2060-\\u206f\\ufeff";
const CONTROL_ALL = new RegExp(`[${CONTROL_CHARS}]`, "gu");
const CONTROL_ANY = new RegExp(`[${CONTROL_CHARS}]`, "u");

/**
 * The `data` of an `apps` answer: `{apps: [...]}`. Undefined when the shape is wrong
 * (the whole answer is unusable); single bad entries are skipped. Ids are compared
 * case-insensitively (AppsFolder parsing names), the first of a duplicate is kept.
 */
export function parseAppInventory(data: unknown): PcApp[] | undefined {
  if (typeof data !== "object" || data === null || Array.isArray(data)) return undefined;
  const list = (data as { apps?: unknown }).apps;
  if (!Array.isArray(list)) return undefined;
  const out: PcApp[] = [];
  const seen = new Set<string>();
  for (const raw of list) {
    if (out.length >= MAX_APPS) break;
    if (typeof raw !== "object" || raw === null) continue;
    const v = raw as Record<string, unknown>;
    if (typeof v.id !== "string" || typeof v.name !== "string") continue;
    const id = v.id.trim();
    const name = v.name.replace(CONTROL_ALL, " ").replace(/\s+/g, " ").trim();
    if (id === "" || id.length > MAX_APP_ID_CHARS || CONTROL_ANY.test(id)) continue;
    if (name === "" || name.length > MAX_APP_NAME_CHARS) continue;
    if (v.kind !== "win32" && v.kind !== "store") continue;
    let exe: string | undefined;
    if (v.exe !== undefined && v.exe !== null) {
      if (typeof v.exe !== "string" || v.exe === "" || v.exe.length > MAX_EXE_CHARS || /[\\/:]/.test(v.exe)) continue;
      exe = v.exe;
    }
    const key = id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ id, name, kind: v.kind, ...(exe !== undefined ? { exe } : {}) });
  }
  return out;
}

// ------------------------------------------------------------------ deny list (docs/11 D2 "Never targets")

/** Exe base names (lower case, without `.exe`) that are never opened or closed. */
const DENIED_EXES: ReadonlySet<string> = new Set([
  "cmd",
  "powershell",
  "powershell_ise",
  "pwsh",
  "wt",
  "windowsterminal",
  "wsl",
  "wslhost",
  "bash",
  "wscript",
  "cscript",
  "mshta",
  "regedit",
  "regedt32",
  "mmc",
  "control",
  "rundll32",
  // Shadow's own processes.
  "node",
  "shadowtray",
  "shadowagent",
]);
/** Closing these would take the desktop (or Shadow) down; opening them is fine. */
const DENIED_CLOSE_EXES: ReadonlySet<string> = new Set(["explorer"]);
/** Script and console targets (docs/11 D2: dropped from the inventory). */
const DENIED_EXTENSIONS = [".bat", ".cmd", ".ps1", ".psm1", ".vbs", ".vbe", ".js", ".jse", ".wsf", ".wsh", ".msc", ".hta"];
/** Folded substrings of a name, id or exe: installers, uninstallers and shells. */
const DENIED_SUBSTRINGS = [
  "uninstall",
  "kaldir",
  "setup",
  "install",
  "powershell",
  "windowsterminal",
  "windows terminal",
  "komut istemi",
  "command prompt",
  "windowssubsystemforlinux",
  "kayit defteri",
  "registry editor",
  "denetim masasi",
  "control panel",
  "controlpanel",
  "rundialog",
];
/** Folded whole words of a name: shells and Linux consoles ("Git Bash", "Ubuntu", "WSL"). */
const DENIED_WORDS: ReadonlySet<string> = new Set(["cmd", "bash", "wsl", "terminal", "ubuntu", "debian", "kali", "opensuse"]);

const nameKey = (s: string) => fold(cleanTurkish(s));

function exeBase(exe: string): string {
  const lower = exe.toLowerCase();
  return lower.endsWith(".exe") ? lower.slice(0, -4) : lower;
}

/**
 * Whether `app` may never be a target (docs/11 D2): shells, script hosts, consoles,
 * installers, Shadow itself; for `close` also explorer. The tray applies the same list.
 */
export function isDeniedApp(app: PcApp, purpose: "open" | "close" = "open"): boolean {
  const id = app.id.toLowerCase();
  const name = nameKey(app.name);
  const exe = app.exe?.toLowerCase();
  const pathish = [id, ...(exe ? [exe] : [])];
  if (pathish.some((p) => DENIED_EXTENSIONS.some((ext) => p.endsWith(ext)))) return true;
  if (exe && (DENIED_EXES.has(exeBase(exe)) || (purpose === "close" && DENIED_CLOSE_EXES.has(exeBase(exe))))) return true;
  // A Win32 id is a path; its last part is the exe.
  const idExe = id.split(/[\\/]/).pop() ?? "";
  if (idExe.endsWith(".exe") && (DENIED_EXES.has(exeBase(idExe)) || (purpose === "close" && DENIED_CLOSE_EXES.has(exeBase(idExe))))) return true;
  const texts = [name, fold(id), ...(exe ? [fold(exe)] : [])];
  if (texts.some((t) => DENIED_SUBSTRINGS.some((s) => t.includes(s)))) return true;
  return name.split(" ").some((w) => DENIED_WORDS.has(w));
}

// ------------------------------------------------------------------ matching

export type AppMatch = { kind: "found"; app: PcApp } | { kind: "ambiguous"; names: string[] } | { kind: "none" };

/** At most this many names go back to the model for an ambiguous name (docs/11 D5). */
export const MAX_AMBIGUOUS_NAMES = 5;

/** A trailing word that only says "app" ("Spotify uygulamasını", "Paint programı"). */
const APP_WORD_RE = /^(uygulama|program)/;

/** The spoken name as word lists to try, the given form first (empty when nothing is left). */
export function spokenAppForms(spoken: string): string[][] {
  let words = nameKey(spoken).split(" ").filter(Boolean);
  if (words.length > 1 && APP_WORD_RE.test(words[words.length - 1] as string)) words = words.slice(0, -1);
  if (words.length === 0) return [];
  // stemCandidates works on display text; folding after it keeps "mutfağı" → "mutfak" working,
  // and every candidate is only ever compared against real names.
  const display = cleanTurkish(spoken).split(" ").filter(Boolean).slice(0, words.length).join(" ");
  const forms = [words.join(" "), ...stemCandidates(display).map(fold)];
  return [...new Set(forms)].map((f) => f.split(" ").filter(Boolean)).filter((w) => w.length > 0);
}

/** Anything with a display name the matcher compares (apps; Steam games, T33). */
export interface Named {
  name: string;
}

/** The match of `matchNamed`: one item, several names to ask back, or nothing. */
export type NamedMatch<T> = { kind: "found"; item: T } | { kind: "ambiguous"; names: string[] } | { kind: "none" };

interface Keyed<T> {
  item: T;
  words: string[];
  compact: string;
}

function distinctNames(items: readonly Named[]): string[] {
  return [...new Set(items.map((a) => a.name))];
}

function decide<T extends Named>(hits: readonly T[]): NamedMatch<T> {
  return hits.length === 1 ? { kind: "found", item: hits[0] as T } : { kind: "ambiguous", names: distinctNames(hits).slice(0, MAX_AMBIGUOUS_NAMES) };
}

/**
 * docs/11 D5 "Matching" (rules 1–3 of the header) of the spoken `forms` (`spokenAppForms`, or the game
 * forms of games.ts) against `items` by display name. Shared by apps (T31) and Steam games (T33).
 * `idOf` (apps, T86): rule 2 also knows the entries' ids and gives way to other names with the same words;
 * without it (games) rule 2 looks at the leading words alone.
 */
export function matchNamed<T extends Named>(forms: readonly (readonly string[])[], items: readonly T[], idOf?: (item: T) => string): NamedMatch<T> {
  if (forms.length === 0) return { kind: "none" };
  const keyed: Keyed<T>[] = [];
  for (const item of items) {
    const words = nameKey(item.name).split(" ").filter(Boolean);
    if (words.length > 0) keyed.push({ item, words, compact: words.join("") });
  }
  // 1. Exact name (or the same letters without spaces), the first form that matches anything.
  for (const f of forms) {
    const text = f.join(" ");
    const compact = f.join("");
    const hits = keyed.filter((k) => k.words.join(" ") === text || k.compact === compact).map((k) => k.item);
    if (hits.length > 0) return decide(hits);
  }
  // 2. The spoken words are an entry's whole id (`idOf`), then the leading words of a name.
  const holds = (k: Keyed<T>, f: readonly string[]) => f.every((w) => k.words.includes(w));
  if (idOf) {
    for (const f of forms) {
      const hits = keyed.filter((k) => holds(k, f) && nameKey(idOf(k.item)) === f.join(" ")).map((k) => k.item);
      if (hits.length > 0) return decide(hits);
    }
  }
  for (const f of forms) {
    const leading = keyed.filter((k) => k.words.length > f.length && f.every((w, i) => k.words[i] === w));
    if (leading.length === 0) continue;
    const others = idOf ? keyed.filter((k) => !leading.includes(k) && holds(k, f)) : [];
    return decide([...leading, ...others].map((k) => k.item));
  }
  // 3. Names containing every spoken word: always asked back.
  const hits: T[] = [];
  for (const k of keyed) {
    if (forms.some((f) => holds(k, f))) hits.push(k.item);
  }
  if (hits.length === 0) return { kind: "none" };
  return { kind: "ambiguous", names: distinctNames(hits).slice(0, MAX_AMBIGUOUS_NAMES) };
}

/** docs/11 D5 "Matching" (rules 1–3 above) against `apps` (already without denied entries). */
export function matchApp(spoken: string, apps: readonly PcApp[]): AppMatch {
  const m = matchNamed(spokenAppForms(spoken), apps, (a) => a.id);
  return m.kind === "found" ? { kind: "found", app: m.item } : m;
}

// ------------------------------------------------------------------ inventory cache

export type AppInventoryResult = { ok: true; apps: readonly PcApp[] } | { ok: false; reason: "unsupported" | "failed" };

/** Where app resolution gets the list from (the real one: `PcAppInventory`; tests pass a fake). */
export interface AppInventorySource {
  /** `refresh`: fetch again unless the list is very fresh (a name was not found). */
  list(opts?: { refresh?: boolean }): Promise<AppInventoryResult>;
}

/** docs/11 D1: the list is asked at most every 10 minutes … */
export const APP_INVENTORY_TTL_MS = 10 * 60_000;
/** … or once more when a name is not found, but not more often than this. */
export const APP_INVENTORY_MIN_REFRESH_MS = 30_000;

export interface PcAppInventoryOptions {
  channel: () => PcCommandChannel | undefined;
  /**
   * Which PC connection the list belongs to (the agent's connect time and the PC state's `since` while
   * `full`); a change drops the list (docs/11 D1 "fetched when it connects and dropped when it
   * disconnects"). Absent: one generation.
   */
  generation?: () => string | undefined;
  now?: () => number;
  log?: (level: "info" | "warn", msg: string) => void;
}

/** One cached PC list (`apps`, T31; `games`, T33): what a fetch gives. */
export type PcListResult<T> = { ok: true; items: readonly T[] } | { ok: false; reason: "unsupported" | "failed" };

/**
 * A list the tray answers to a `pc_request` without an action (`op:"apps"`, `op:"games"`), cached per PC
 * connection (header "Inventory"): at most every 10 minutes, once more on request (`refresh`, a name not
 * found) but not within 30 s of the last fetch, one request at a time. A failure or a wrong shape is not kept.
 */
export class PcListCache<T> {
  private cache: { gen: string | undefined; at: number; items: readonly T[] } | undefined;
  private inflight: { gen: string | undefined; promise: Promise<PcListResult<T>> } | undefined;

  constructor(
    private readonly o: PcAppInventoryOptions,
    private readonly what: { op: "apps" | "games"; parse: (data: unknown) => T[] | undefined },
  ) {}

  async list(opts: { refresh?: boolean } = {}): Promise<PcListResult<T>> {
    const now = (this.o.now ?? Date.now)();
    const gen = this.o.generation?.();
    const c = this.cache;
    if (c && c.gen === gen) {
      const age = now - c.at;
      if (age < APP_INVENTORY_TTL_MS && !(opts.refresh && age >= APP_INVENTORY_MIN_REFRESH_MS)) return { ok: true, items: c.items };
    }
    // One request at a time per connection: parallel calls share it.
    if (this.inflight && this.inflight.gen === gen) return this.inflight.promise;
    const promise = this.fetch(gen, now).finally(() => {
      if (this.inflight?.promise === promise) this.inflight = undefined;
    });
    this.inflight = { gen, promise };
    return promise;
  }

  private async fetch(gen: string | undefined, startedAt: number): Promise<PcListResult<T>> {
    const op = this.what.op;
    const channel = this.o.channel();
    if (!channel) return { ok: false, reason: "failed" };
    const r = await channel.request({ op });
    if (r.code === "unsupported") {
      this.o.log?.("info", `[shadow-core] pc ${op}: the tray does not list ${op} (unsupported)`);
      return { ok: false, reason: "unsupported" };
    }
    if (!r.ok || r.code !== "done") {
      this.o.log?.("warn", `[shadow-core] pc ${op}: list not received (${r.code})`);
      return { ok: false, reason: "failed" };
    }
    const items = this.what.parse(r.data);
    if (!items) {
      this.o.log?.("warn", `[shadow-core] pc ${op}: the list has the wrong shape`);
      return { ok: false, reason: "failed" };
    }
    // Only kept while the same connection is still the current one.
    if (this.o.generation?.() === gen) this.cache = { gen, at: startedAt, items };
    return { ok: true, items };
  }
}

/** The AppsFolder list of the connected PC, cached (header). */
export class PcAppInventory implements AppInventorySource {
  private readonly cache: PcListCache<PcApp>;

  constructor(o: PcAppInventoryOptions) {
    this.cache = new PcListCache(o, { op: "apps", parse: parseAppInventory });
  }

  async list(opts: { refresh?: boolean } = {}): Promise<AppInventoryResult> {
    const r = await this.cache.list(opts);
    return r.ok ? { ok: true, apps: r.items } : r;
  }
}

/** A source for the static catalogue (`PC_TOOL_SPECS`: names and levels only); never lists anything. */
export const NO_APP_INVENTORY: AppInventorySource = { list: async () => ({ ok: false, reason: "failed" }) };

// ------------------------------------------------------------------ resolution

const NO_OTHER = "do not use another tool or a Home Assistant device instead.";

/** The Turkish part alone of the refusals below: what tier 0 says without a model (T36). */
export const APPS_USER_TEXT = {
  notFound: "Bu uygulamayı bilgisayarda bulamadım.",
  denied: "Bu program Shadow'dan açılamaz ya da kapatılamaz (komut satırı, betik, kurulum ya da sistem aracı).",
  unsupported: "Bilgisayardaki Shadow sürümü uygulama açıp kapatmayı henüz desteklemiyor.",
  listFailed: "Bilgisayardaki uygulama listesi şu an alınamadı; uygulama açılamıyor.",
  notClosable: "Bu uygulamayı kapatamıyorum: yalnız masaüstü uygulamaları kapatılabiliyor.",
} as const;

/** Texts for the model (Turkish part for the user). */
export const APPS_TEXT = {
  noName: "Hangi uygulama? Ask the user which app they mean.",
  notFound: `${APPS_USER_TEXT.notFound} Tell the user exactly this; do not guess another app and ${NO_OTHER}`,
  ambiguous: (names: readonly string[]) =>
    `Birden çok uygulama uyuyor: ${externalText(EXTERNAL_SOURCES.pc, names.join(", "))}. Ask the user which one they mean (do not pick one yourself); ` +
    "then call the tool again with that app's full name.",
  denied: `${APPS_USER_TEXT.denied} Tell the user exactly this; ${NO_OTHER}`,
  unsupported: `${APPS_USER_TEXT.unsupported} Tell the user exactly this; ${NO_OTHER}`,
  listFailed: `${APPS_USER_TEXT.listFailed} Tell the user exactly this; ${NO_OTHER}`,
  notClosable: `${APPS_USER_TEXT.notClosable} Tell the user exactly this; ${NO_OTHER}`,
  /** `pc_open_app` for a name that is a game (T33, docs/11 D5 "games are matched first"); no row, nothing run. */
  isGame: (label: string) =>
    `${externalText(EXTERNAL_SOURCES.pc, label)} is a game: do not open it as an app. Call pc_play_game with that game name instead ` +
    "(it checks its own permission row and starts it through its launcher).",
} as const;

/**
 * Whether a spoken name is a game (T33, games.ts `gameForAppName`): its label, or undefined. Games are
 * matched first (docs/11 D5), so `pc_open_app` never opens a game's Start menu shortcut instead.
 */
export type GameNameCheck = (spoken: string) => Promise<string | undefined>;

type AppAction = Extract<PcAction, "open_app" | "focus_app" | "close_app" | "force_close_app">;

const SUMMARY: Record<AppAction, (name: string) => string> = {
  open_app: (n) => `${n} açılsın mı?`,
  focus_app: (n) => `${n} öne getirilsin mi?`,
  close_app: (n) => `${n} kapatılsın mı?`,
  force_close_app: (n) => `${n} zorla kapatılsın mı? Kaydedilmemiş değişiklikler kaybolabilir.`,
};

/** The target of an app tool (docs/11 D4 "resolve target", D5 "Apps"). */
export async function resolveApp(action: AppAction, spoken: string, source: AppInventorySource, isGame?: GameNameCheck): Promise<PcResolution> {
  if (spokenAppForms(spoken).length === 0) return { ok: false, decision: "not_found", text: APPS_TEXT.noName };
  // Bringing a window forward (T92) takes what opening takes, the file explorer included.
  const purpose = action === "open_app" || action === "focus_app" ? "open" : "close";
  if (purpose === "open" && isGame) {
    // No user text: tier 0 hands this to the model, which calls pc_play_game.
    const game = await isGame(spoken);
    if (game !== undefined) return { ok: false, decision: "not_found", text: APPS_TEXT.isGame(game) };
  }
  const unavailable = (reason: "unsupported" | "failed"): PcResolution => ({
    ok: false,
    decision: "unavailable",
    text: reason === "unsupported" ? APPS_TEXT.unsupported : APPS_TEXT.listFailed,
    user: reason === "unsupported" ? APPS_USER_TEXT.unsupported : APPS_USER_TEXT.listFailed,
  });
  // Matched among the allowed entries only, so a denied one is never picked nor offered as a choice;
  // a name that only a denied entry matches gets the deny answer instead of "bulamadım".
  const attempt = (apps: readonly PcApp[]): AppMatch | "denied" => {
    const m = matchApp(spoken, apps.filter((a) => !isDeniedApp(a, purpose)));
    if (m.kind !== "none") return m;
    return matchApp(spoken, apps).kind === "none" ? m : "denied";
  };
  let inv = await source.list();
  if (!inv.ok) return unavailable(inv.reason);
  let m = attempt(inv.apps);
  if (m !== "denied" && m.kind === "none") {
    // docs/11 D5: an app installed minutes ago; one more (rate-limited) list before "bulamadım".
    inv = await source.list({ refresh: true });
    if (!inv.ok) return unavailable(inv.reason);
    m = attempt(inv.apps);
  }
  if (m === "denied") return { ok: false, decision: "not_allowed", text: APPS_TEXT.denied, user: APPS_USER_TEXT.denied };
  if (m.kind === "none") return { ok: false, decision: "not_found", text: APPS_TEXT.notFound, user: APPS_USER_TEXT.notFound };
  if (m.kind === "ambiguous") return { ok: false, decision: "ambiguous", text: APPS_TEXT.ambiguous(m.names) };
  const app = m.app;
  if (purpose === "open" && isGame) {
    // A part of a game's name ("World of") can still pick the game's Start menu shortcut by rule 2: the entry's
    // own name is checked as well, so a game is never opened through its app row (T33 review).
    const game = await isGame(app.name);
    if (game !== undefined) return { ok: false, decision: "not_found", text: APPS_TEXT.isGame(game) };
  }
  if (purpose === "close" && (app.kind !== "win32" || app.exe === undefined)) {
    return { ok: false, decision: "unavailable", text: APPS_TEXT.notClosable, user: APPS_USER_TEXT.notClosable };
  }
  const alias = spokenAppForms(spoken)[0]?.join(" ");
  return {
    ok: true,
    ref: { action, kind: "app", id: app.id, label: app.name, ...(alias ? { alias } : {}) },
    target: app.id,
    summary: SUMMARY[action](app.name),
  };
}

// ------------------------------------------------------------------ tool specs

const NOT_HA_APPS = "Bilgisayardaki uygulamalar için yalnız bu aracı kullan; Home Assistant'taki 'Bilgisayar' adlı cihazı bunun için asla kullanma.";
const APP_ARG = z.string().min(1).max(MAX_APP_NAME_CHARS).describe("Uygulamanın adı, kullanıcının söylediği gibi (ör. 'Steam', 'Discord', 'Hesap Makinesi').");
const NAME_IT = "Cevapta uygulamayı sistemin verdiği adıyla söyle.";
const ASK_BACK =
  "Birden çok uygulama uyarsa sistem adlarını verir: kullanıcıya hangisi olduğunu sor, kendin seçme. Bulunamazsa 'bulamadım' de, başka bir uygulama tahmin etme.";

/** `close` / `force_close` of an app that is not running; names the app that was picked (T86.2). */
const NOT_RUNNING = (app: string) => `${app} şu an açık değil; bir şey yapılmadı.`;

/** `pc_focus_app` on a PC whose service or tray is older than T92. */
export const FOCUS_UPDATE_TEXT = "Bilgisayardaki Shadow uygulaması güncellenmeli; pencereyi öne getirmeyi henüz bilmiyor.";

/** The `done` of `pc_open_app` by where the window is (T92); an older tray does not say. */
function openedText(app: string, place: PcWindowPlace | undefined): string {
  if (place === "behind") return `${app} bilgisayarda açıldı ama penceresi arkada kaldı; görev çubuğundaki düğmesi yanıp sönüyor.`;
  if (place === "unknown") return `${app} için aç komutu gönderildi; penceresini henüz önde görmedim.`;
  return `${app} bilgisayarda açıldı.`;
}

/** The four app tools of `shadow-pc` (table at the top). */
export function appToolSpecs(source: AppInventorySource, isGame?: GameNameCheck): PcToolSpec[] {
  return [
    {
      name: "pc_open_app",
      action: "open_app",
      label: "Uygulama",
      level: "write",
      description:
        "Kullanıcının Windows bilgisayarında yüklü bir uygulamayı açar (Başlat menüsündeki uygulamalar). 'Bilgisayarda Steam'i aç', " +
        `'Discord'u başlat', 'hesap makinesini aç' için. Web siteleri için değil. ${ASK_BACK} Açıldıysa 'açtım' de. ${NAME_IT} ${NOT_HA_APPS}`,
      done: "Uygulamayı bilgisayarda açtım.",
      named: (app, data) => ({ done: openedText(app, windowPlace(data)), codes: { not_found: `${app} bilgisayarda artık bulunamadı; açılmadı.` } }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      shape: { app: APP_ARG },
      opensWindow: true,
      resolve: (args) => resolveApp("open_app", String(args.app ?? ""), source, isGame),
    },
    {
      name: "pc_focus_app",
      action: "focus_app",
      label: "Uygulama",
      level: "write",
      description:
        "Kullanıcının Windows bilgisayarında zaten açık olan bir uygulamanın penceresini öne getirir. 'Chrome'u öne getir', " +
        "'Steam'i ön plana al' için. Yeni bir şey açmaz: uygulama açık değilse bunu söyle ve açmak isteyip istemediğini sor. " +
        `Bir sekmeyi ya da siteyi seçemez. ${ASK_BACK} Yalnız sistem 'öne getirildi' derse öne geldi de. ${NAME_IT} ${NOT_HA_APPS}`,
      done: "Uygulamanın penceresi öne getirildi.",
      named: (app, data) => ({
        done: `${app} öne getirildi.`,
        codes: {
          not_found: NOT_RUNNING(app),
          failed:
            windowPlace(data) === "behind"
              ? `${app} açık ama öne getirilemedi; pencere arkada, görev çubuğundaki düğmesi yanıp sönüyor.`
              : windowPlace(data) === "none"
                ? `${app} çalışıyor ama açık bir penceresi yok.`
                : `${app} öne getirilemedi.`,
          // An older service or tray does not know the command.
          rejected: FOCUS_UPDATE_TEXT,
          unsupported: FOCUS_UPDATE_TEXT,
        },
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
      shape: { app: APP_ARG },
      opensWindow: true,
      fullscreenAsk: (app) => `Oyun tam ekranda; ${app} penceresini öne getirirsem oyunun önüne geçer. Getireyim mi?`,
      resolve: (args) => resolveApp("focus_app", String(args.app ?? ""), source),
    },
    {
      name: "pc_close_app",
      action: "close_app",
      label: "Uygulama",
      level: "write",
      description:
        "Kullanıcının Windows bilgisayarında açık bir masaüstü uygulamasını kapatır (pencerelerine 'kapat' gönderir; uygulama " +
        `kaydetmeyi sorabilir). 'Bilgisayarda Steam'i kapat', 'Discord'u kapat' için. ${ASK_BACK} Kapanmazsa kendiliğinden ` +
        `zorla kapatmayı deneme; kullanıcı isterse o ayrı bir istektir. ${NAME_IT} ${NOT_HA_APPS}`,
      done: "Uygulamaya kapat komutu gönderildi.",
      named: (app) => ({
        done: `${app} için kapat komutu gönderildi.`,
        codes: { not_found: NOT_RUNNING(app), failed: `${app} uygulamasının kapatılabilecek bir penceresi yok ya da kapatılamadı.` },
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
      shape: { app: APP_ARG },
      resolve: (args) => resolveApp("close_app", String(args.app ?? ""), source),
    },
    {
      name: "pc_force_close_app",
      action: "force_close_app",
      label: "Uygulama",
      level: "confirm",
      description:
        "Kullanıcının Windows bilgisayarında bir masaüstü uygulamasını zorla kapatır (işlemlerini sonlandırır; kaydedilmemiş " +
        "işler kaybolur). Yalnız kullanıcı açıkça 'zorla kapat' / 'öldür' derse kullan. Sistem her seferinde kullanıcıdan onay alır. " +
        `${ASK_BACK} ${NAME_IT} ${NOT_HA_APPS}`,
      done: "Uygulama zorla kapatıldı.",
      named: (app) => ({ done: `${app} zorla kapatıldı.`, codes: { not_found: NOT_RUNNING(app) } }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
      shape: { app: APP_ARG },
      resolve: (args) => resolveApp("force_close_app", String(args.app ?? ""), source),
    },
  ];
}
