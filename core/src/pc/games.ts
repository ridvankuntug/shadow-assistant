/**
 * Games on the PC (docs/11 D5 "Games", D2 `pc_play_game`; vault plan T33, old T17.7).
 *
 * One `shadow-pc` tool, a `PcToolSpec` of the shared flow (`tools.ts`, T30):
 *
 * | Tool           | Level | Row (docs/11 D3)                                  | Opens a window (D8) |
 * |----------------|-------|---------------------------------------------------|---------------------|
 * | `pc_play_game` | write | `play_game · steam:<appid>` / `battlenet:<code>`  | yes; tried while locked (D8) |
 *
 * **Inventory** (`PcGameInventory`): the tray answers `pc_request` `op:"games"` (docs/11 D1) with
 * `data: {games: [{launcher, id, name}]}`: the **installed** games it found on the PC at that moment
 * (Steam: the libraries of `libraryfolders.vdf` and their `appmanifest_<appid>.acf`; Battle.net: its
 * own product list, for the codes of `BATTLENET_GAMES` only). Nothing about the PC (paths, drives,
 * libraries) is in the list or in this repository; the tray discovers it each time. Cached like the
 * app list (`PcListCache`: 10 minutes per PC connection, one refresh at most every 30 s when a name is
 * not found). Entries that cannot be a launch target are dropped here too (defence in depth): a Steam
 * id that is not a plain number, a Battle.net code that is not in `BATTLENET_GAMES`, Steam tools such
 * as the Steamworks Common Redistributables.
 *
 * **Battle.net catalogue** (`BATTLENET_GAMES`, user notes 2026-12-10/11): Battle.net has no public
 * manifest, so the games it may start are a fixed list of product codes with their names. Codes and
 * aliases are general knowledge, not machine data. WoW is three rows (Retail, Classic, Forever).
 * A catalogue game that the tray did not list is **not installed** ("… bilgisayarda kurulu değil"),
 * never "bulamadım" and never another program.
 *
 * **Matching** (`matchGame`): the spoken name in the forms of the app matcher (`spokenAppForms`:
 * Turkish-folded, case suffix dropped; a trailing "oyunu" is dropped too, "WoW oyununu"), then
 *   1. a Battle.net catalogue name or alias, whole (also without spaces): that game when Battle.net
 *      has it; otherwise the Steam games by the app rules 1–2 (Overwatch 2 is also on Steam, as
 *      "Overwatch® 2"), and only then "not installed";
 *   2. the Steam games by display name, the app rules 1–3 (`matchNamed`: exact, leading words,
 *      contains → ambiguous; no edit-distance guessing).
 * The catalogue wins, so "wow" is always World of Warcraft Retail while Battle.net has it.
 *
 * **Games first for `pc_open_app`** (docs/11 D5 "Game launchers and games … are matched first"): a name
 * that is a catalogue game or exactly a listed Steam game is never opened as an app. In particular the
 * Start menu's "World of Warcraft" shortcut (an old launcher stub that Battle.net refuses, vault plan
 * T33 live finding 2026-12-11) is never used for WoW: `gameForAppName` sends the model to
 * `pc_play_game` instead, and tier 0 prefers a game row over an app row of the same name (`direct.ts`).
 *
 * **Launch** (tray, docs/11 D5): Steam `steam://rungameid/<appid>`; Battle.net
 * `Battle.net.exe --exec="launch <code>"`. The Core sends only `steam:<appid>` / `battlenet:<code>`;
 * the tray re-checks it against its own list and code table and builds the command itself.
 */
import { z } from "zod";
import { EXTERNAL_SOURCES, externalText } from "../external-text.js";
import { cleanTurkish, fold } from "../turkish.js";
import { MAX_AMBIGUOUS_NAMES, matchNamed, PcListCache, spokenAppForms, type PcAppInventoryOptions, type PcListResult } from "./apps.js";
import type { PcTargetRef } from "./permissions.js";
import type { PcResolution, PcToolSpec } from "./tools.js";

// ------------------------------------------------------------------ catalogue and inventory entries

export type GameLauncher = "steam" | "battlenet";

/** One installed game as the tray reports it (docs/11 D1 `op:"games"`). */
export interface PcGame {
  launcher: GameLauncher;
  /** Steam: the app id (digits); Battle.net: the launch code of `BATTLENET_GAMES`. */
  id: string;
  /** Display name (Steam: the manifest's; Battle.net: the catalogue's). */
  name: string;
}

/** One game Battle.net may start (header "Battle.net catalogue"). */
export interface BattlenetGame {
  /** The `--exec="launch <code>"` code; also the row id (case kept, docs/11 D3). */
  code: string;
  /** The row label and the name said back. */
  label: string;
  /** Spoken names (any case or punctuation; matched Turkish-folded, whole). */
  aliases: readonly string[];
}

/**
 * The Battle.net games (vault plan T33). Codes from community sources: `WoWF` checked live
 * (2026-12-11), `WoW`, `WoWC` and `Pro` still to be checked (docs/11 "Not verified"). The tray has
 * the same codes and decides which are installed.
 */
export const BATTLENET_GAMES: readonly BattlenetGame[] = [
  { code: "WoW", label: "World of Warcraft Retail", aliases: ["wow", "world of warcraft", "wow retail", "world of warcraft retail"] },
  { code: "WoWC", label: "World of Warcraft Classic", aliases: ["wow classic", "world of warcraft classic"] },
  { code: "WoWF", label: "World of Warcraft Forever", aliases: ["wow forever", "world of warcraft forever"] },
  { code: "Pro", label: "Overwatch", aliases: ["overwatch", "overwatch 2"] },
];

/** A Steam app id: a plain positive number (it goes into a `steam://` URL on the PC). */
export const STEAM_APP_ID_RE = /^[1-9][0-9]{0,9}$/;
export const MAX_GAME_NAME_CHARS = 128;
/** More entries are dropped. */
export const MAX_GAMES = 1000;

/** Steam entries that are tools, not games (the tray drops them first; header). */
const STEAM_TOOL_IDS: ReadonlySet<string> = new Set(["228980"]);
const STEAM_TOOL_SUBSTRINGS = ["redistributable", "steamworks common"];
/** Folded name starts of Steam's Linux tools (never real Windows games; a game that only contains "proton" stays). */
const STEAM_TOOL_PREFIXES = ["steam linux runtime", "proton "];

/** Control, zero-width, bidi and other format characters (as apps.ts). */
const CONTROL_CHARS = "\\u0000-\\u001f\\u007f-\\u009f\\u200b-\\u200f\\u2028-\\u202e\\u2060-\\u206f\\ufeff";
const CONTROL_ALL = new RegExp(`[${CONTROL_CHARS}]`, "gu");

const nameKey = (s: string) => fold(cleanTurkish(s));

/** Whether a Steam entry is a tool (redistributables, runtimes, Proton), not a game. */
export function isSteamTool(id: string, name: string): boolean {
  if (STEAM_TOOL_IDS.has(id)) return true;
  const k = nameKey(name);
  return STEAM_TOOL_SUBSTRINGS.some((s) => k.includes(s)) || STEAM_TOOL_PREFIXES.some((p) => k.startsWith(p) || k === p.trim());
}

const battlenetByCode = (code: string) => BATTLENET_GAMES.find((g) => g.code === code);

/**
 * The `data` of a `games` answer: `{games: [...]}`. Undefined when the shape is wrong; single bad
 * entries are skipped (header). A Battle.net entry gets the catalogue's name. Duplicates: the first.
 */
export function parseGameInventory(data: unknown): PcGame[] | undefined {
  if (typeof data !== "object" || data === null || Array.isArray(data)) return undefined;
  const list = (data as { games?: unknown }).games;
  if (!Array.isArray(list)) return undefined;
  const out: PcGame[] = [];
  const seen = new Set<string>();
  for (const raw of list) {
    if (out.length >= MAX_GAMES) break;
    if (typeof raw !== "object" || raw === null) continue;
    const v = raw as Record<string, unknown>;
    if (typeof v.id !== "string" || typeof v.name !== "string") continue;
    let game: PcGame;
    if (v.launcher === "steam") {
      const name = v.name.replace(CONTROL_ALL, " ").replace(/\s+/g, " ").trim();
      if (!STEAM_APP_ID_RE.test(v.id) || name === "" || name.length > MAX_GAME_NAME_CHARS || isSteamTool(v.id, name)) continue;
      game = { launcher: "steam", id: v.id, name };
    } else if (v.launcher === "battlenet") {
      const known = battlenetByCode(v.id);
      if (!known) continue;
      game = { launcher: "battlenet", id: known.code, name: known.label };
    } else {
      continue;
    }
    const key = `${game.launcher}:${game.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(game);
  }
  return out;
}

// ------------------------------------------------------------------ matching

/** A trailing word that only says "game" ("WoW oyununu", "Valheim oyunu"). */
const GAME_WORD_RE = /^oyun/;

/** The spoken name as word lists to try (the app forms, a trailing "oyunu" dropped); empty when nothing is left. */
export function spokenGameForms(spoken: string): string[][] {
  const forms = spokenAppForms(spoken).map((f) => (f.length > 1 && GAME_WORD_RE.test(f[f.length - 1] as string) ? f.slice(0, -1) : f));
  const seen = new Set<string>();
  return forms.filter((f) => {
    const k = f.join(" ");
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

export type GameMatch =
  | { kind: "found"; game: PcGame }
  | { kind: "not_installed"; label: string }
  | { kind: "ambiguous"; names: string[] }
  | { kind: "none" };

/** The catalogue game whose label or alias is one of `forms` (whole, also without spaces). */
function catalogueGame(forms: readonly (readonly string[])[]): BattlenetGame | undefined {
  for (const f of forms) {
    const text = f.join(" ");
    const compact = f.join("");
    for (const g of BATTLENET_GAMES) {
      for (const n of [g.label, ...g.aliases]) {
        const k = nameKey(n);
        if (k === text || k.replace(/ /g, "") === compact) return g;
      }
    }
  }
  return undefined;
}

/** Header "Matching" against `games` (the installed list). */
export function matchGame(spoken: string, games: readonly PcGame[]): GameMatch {
  const forms = spokenGameForms(spoken);
  if (forms.length === 0) return { kind: "none" };
  const bn = catalogueGame(forms);
  const steam = games.filter((g) => g.launcher === "steam");
  if (bn) {
    const game = games.find((g) => g.launcher === "battlenet" && g.id === bn.code);
    if (game) return { kind: "found", game };
    // Not on Battle.net: the same game may be a Steam install. Only a single exact or leading-words hit counts
    // ("found" of rules 1–2; a rule-3 mention or a tie is never taken), else "not installed".
    const alt = matchNamed(forms, steam);
    return alt.kind === "found" ? { kind: "found", game: alt.item } : { kind: "not_installed", label: bn.label };
  }
  const m = matchNamed(forms, steam);
  if (m.kind === "found") return { kind: "found", game: m.item };
  if (m.kind === "ambiguous") return { kind: "ambiguous", names: m.names.slice(0, MAX_AMBIGUOUS_NAMES) };
  return m;
}

// ------------------------------------------------------------------ inventory cache

export type GameInventoryResult = PcListResult<PcGame>;

/** Where game resolution gets the list from (the real one: `PcGameInventory`; tests pass a fake). */
export interface GameInventorySource {
  /** `refresh`: fetch again unless the list is very fresh (a name was not found). */
  list(opts?: { refresh?: boolean }): Promise<GameInventoryResult>;
}

/** The installed games of the connected PC, cached like the app list (header). */
export class PcGameInventory extends PcListCache<PcGame> implements GameInventorySource {
  constructor(o: PcAppInventoryOptions) {
    super(o, { op: "games", parse: parseGameInventory });
  }
}

/** A source for the static catalogue (`PC_TOOL_SPECS`: names and levels only); never lists anything. */
export const NO_GAME_INVENTORY: GameInventorySource = { list: async () => ({ ok: false, reason: "failed" }) };

// ------------------------------------------------------------------ resolution

const NO_OTHER = "do not use another tool (not pc_open_app either) or a Home Assistant device instead.";

/** The Turkish part alone of the refusals below: what tier 0 says without a model (T36). */
export const GAMES_USER_TEXT = {
  notFound: "Bu oyunu bilgisayarda bulamadım.",
  notInstalled: (label: string) => `${label} bilgisayarda kurulu değil.`,
  unsupported: "Bilgisayardaki Shadow sürümü oyun başlatmayı henüz desteklemiyor.",
  listFailed: "Bilgisayardaki oyun listesi şu an alınamadı; oyun başlatılamıyor.",
} as const;

/** Texts for the model (Turkish part for the user). */
export const GAMES_TEXT = {
  noName: "Hangi oyun? Ask the user which game they mean.",
  notFound: `${GAMES_USER_TEXT.notFound} Tell the user exactly this; do not guess another game and ${NO_OTHER}`,
  notInstalled: (label: string) => `${GAMES_USER_TEXT.notInstalled(label)} Tell the user exactly this; ${NO_OTHER}`,
  ambiguous: (names: readonly string[]) =>
    `Birden çok oyun uyuyor: ${externalText(EXTERNAL_SOURCES.pc, names.join(", "))}. Ask the user which one they mean (do not pick one yourself); ` +
    "then call the tool again with that game's full name.",
  unsupported: `${GAMES_USER_TEXT.unsupported} Tell the user exactly this; ${NO_OTHER}`,
  listFailed: `${GAMES_USER_TEXT.listFailed} Tell the user exactly this; ${NO_OTHER}`,
} as const;

/** The row and the `pc_request.target` of an installed game. */
export function gameRef(game: PcGame): { ref: PcTargetRef; target: string } {
  return { ref: { action: "play_game", kind: game.launcher, id: game.id, label: game.name }, target: `${game.launcher}:${game.id}` };
}

/** The target of `pc_play_game` (docs/11 D4 "resolve target", D5 "Games"). */
export async function resolveGame(spoken: string, source: GameInventorySource): Promise<PcResolution> {
  if (spokenGameForms(spoken).length === 0) return { ok: false, decision: "not_found", text: GAMES_TEXT.noName };
  const unavailable = (reason: "unsupported" | "failed"): PcResolution => ({
    ok: false,
    decision: "unavailable",
    text: reason === "unsupported" ? GAMES_TEXT.unsupported : GAMES_TEXT.listFailed,
    user: reason === "unsupported" ? GAMES_USER_TEXT.unsupported : GAMES_USER_TEXT.listFailed,
  });
  let inv = await source.list();
  if (!inv.ok) return unavailable(inv.reason);
  let m = matchGame(spoken, inv.items);
  if (m.kind === "none" || m.kind === "not_installed") {
    // A game installed minutes ago: one more (rate-limited) list before answering.
    inv = await source.list({ refresh: true });
    if (!inv.ok) return unavailable(inv.reason);
    m = matchGame(spoken, inv.items);
  }
  switch (m.kind) {
    case "none":
      return { ok: false, decision: "not_found", text: GAMES_TEXT.notFound, user: GAMES_USER_TEXT.notFound };
    case "not_installed":
      return { ok: false, decision: "not_found", text: GAMES_TEXT.notInstalled(m.label), user: GAMES_USER_TEXT.notInstalled(m.label) };
    case "ambiguous":
      return { ok: false, decision: "ambiguous", text: GAMES_TEXT.ambiguous(m.names) };
  }
  const { ref, target } = gameRef(m.game);
  const alias = spokenGameForms(spoken)[0]?.join(" ");
  return { ok: true, ref: { ...ref, ...(alias ? { alias } : {}) }, target, summary: `${m.game.name} başlatılsın mı?` };
}

/**
 * Header "Games first for `pc_open_app`": the game label when `spoken` is a catalogue game (installed or
 * not) or exactly the name of a listed Steam game; undefined otherwise (the app matcher goes on). The
 * Steam check needs the list; without one only the catalogue counts.
 */
export async function gameForAppName(spoken: string, source: GameInventorySource): Promise<string | undefined> {
  const forms = spokenGameForms(spoken);
  if (forms.length === 0) return undefined;
  const bn = catalogueGame(forms);
  if (bn) return bn.label;
  const inv = await source.list();
  if (!inv.ok) return undefined;
  const exact = new Set(forms.flatMap((f) => [f.join(" "), f.join("")]));
  const hit = inv.items.find((g) => {
    if (g.launcher !== "steam") return false;
    const k = nameKey(g.name);
    return exact.has(k) || exact.has(k.replace(/ /g, ""));
  });
  return hit?.name;
}

// ------------------------------------------------------------------ tool spec

const NOT_HA_GAMES = "Bilgisayardaki oyunlar için yalnız bu aracı kullan; Home Assistant'taki 'Bilgisayar' adlı cihazı bunun için asla kullanma.";
const GAME_ARG = z
  .string()
  .min(1)
  .max(MAX_GAME_NAME_CHARS)
  .describe("Oyunun adı, kullanıcının söylediği gibi (ör. 'WoW', 'World of Warcraft Classic', 'Overwatch', 'Valheim').");

/** `pc_play_game` (table at the top). */
export function gameToolSpecs(source: GameInventorySource): PcToolSpec[] {
  return [
    {
      name: "pc_play_game",
      action: "play_game",
      label: "Oyun",
      level: "write",
      description:
        "Kullanıcının Windows bilgisayarında kurulu bir oyunu başlatır (Steam ya da Battle.net üzerinden). 'WoW'u aç', " +
        "'World of Warcraft Classic'i başlat', 'Overwatch aç', 'Valheim'ı başlat' için. Oyunlar için pc_open_app kullanma. " +
        "Birden çok oyun uyarsa sistem adlarını verir: kullanıcıya hangisi olduğunu sor, kendin seçme. Kurulu değilse ya da " +
        `bulunamazsa sistemin cümlesini söyle, başka bir oyun ya da uygulama deneme. Başladıysa 'başlattım' de. ${NOT_HA_GAMES}`,
      done: "Oyunu başlattım.",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      shape: { game: GAME_ARG },
      opensWindow: true,
      codes: { not_found: "Oyun bilgisayarda artık bulunamadı; başlatılmadı. Tell the user exactly this; do not use another tool instead." },
      userCodes: { not_found: "Oyun bilgisayarda artık bulunamadı; başlatılmadı." },
      resolve: (args) => resolveGame(String(args.game ?? ""), source),
    },
  ];
}
