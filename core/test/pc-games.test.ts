/**
 * T33 (old T17.7): games on the PC (pc/games.ts; docs/11 D5 "Games", D2 `pc_play_game`, D8).
 * The inventory answer, the Battle.net catalogue and the matcher, the cache, `pc_play_game` on the
 * shared flow, and games first for `pc_open_app`. The gate and the agent channel are fakes; nothing
 * here touches a real PC, launcher or game. Ids and names are made up or public catalogue data.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { PcRequest, PcResponse } from "../src/agent-channel.js";
import { McpGateway, type GatewayGate } from "../src/mcp-gateway.js";
import type { GateCallOptions, PermissionDecision, ToolCallOrigin } from "../src/model-provider.js";
import { PcStateTracker, type AgentStateReport } from "../src/pc-state.js";
import type { PcActionRecord } from "../src/pc/action-log.js";
import { APP_INVENTORY_MIN_REFRESH_MS, APPS_TEXT, type AppInventorySource } from "../src/pc/apps.js";
import {
  BATTLENET_GAMES,
  gameForAppName,
  GAMES_TEXT,
  GAMES_USER_TEXT,
  isSteamTool,
  matchGame,
  parseGameInventory,
  PcGameInventory,
  resolveGame,
  spokenGameForms,
  type GameInventorySource,
  type PcGame,
} from "../src/pc/games.js";
import { PcPermissionStore, pcPermissionView } from "../src/pc/permissions.js";
import { PC_SERVICE, pcToolAvailability } from "../src/pc/tool-availability.js";
import { PC_TOOLS_TEXT, PC_USER_TEXT, pcTools } from "../src/pc/tools.js";

const base = mkdtempSync(join(tmpdir(), "shadow-pc-games-test-"));
after(() => rmSync(base, { recursive: true, force: true }));
let dirs = 0;

const RETAIL: PcGame = { launcher: "battlenet", id: "WoW", name: "World of Warcraft Retail" };
const FOREVER: PcGame = { launcher: "battlenet", id: "WoWF", name: "World of Warcraft Forever" };
const OVERWATCH: PcGame = { launcher: "battlenet", id: "Pro", name: "Overwatch" };
const VALHEIM: PcGame = { launcher: "steam", id: "892970", name: "Valheim" };
const FOREST: PcGame = { launcher: "steam", id: "242760", name: "The Forest" };
const SONS: PcGame = { launcher: "steam", id: "1326470", name: "Sons Of The Forest" };
const BG3: PcGame = { launcher: "steam", id: "1086940", name: "Baldur's Gate 3" };
/** Classic is not installed on this fake PC. */
const GAMES: PcGame[] = [RETAIL, FOREVER, OVERWATCH, VALHEIM, FOREST, SONS, BG3];

// ------------------------------------------------------------------ the inventory answer (docs/11 D1 `op:"games"`)

test("parseGameInventory: Steam ids digits only, Battle.net codes of the catalogue only (its own name), tools and bad entries skipped", () => {
  const games = parseGameInventory({
    games: [
      { launcher: "steam", id: "892970", name: "  Valheim\u0000 " },
      { launcher: "steam", id: "892970", name: "Valheim again" },
      { launcher: "steam", id: "228980", name: "Steamworks Common Redistributables" },
      { launcher: "steam", id: "1", name: "Proton Experimental" },
      { launcher: "steam", id: "12a", name: "Injected" },
      { launcher: "steam", id: "1&calc", name: "Injected" },
      { launcher: "steam", id: "0123", name: "Leading zero" },
      { launcher: "steam", id: "12345678901", name: "Too long" },
      { launcher: "steam", id: "5", name: "" },
      { launcher: "steam", id: "6", name: "x".repeat(129) },
      { launcher: "battlenet", id: "WoW", name: "anything the tray says" },
      { launcher: "battlenet", id: "wow", name: "case matters" },
      { launcher: "battlenet", id: "D3", name: "not in the catalogue" },
      { launcher: "battlenet", id: "WoW\" & calc", name: "x" },
      { launcher: "epic", id: "Fortnite", name: "Fortnite" },
      { launcher: "steam", id: 7, name: "number id" },
      null,
      "x",
    ],
  });
  assert.deepEqual(games, [
    { launcher: "steam", id: "892970", name: "Valheim" },
    { launcher: "battlenet", id: "WoW", name: "World of Warcraft Retail" },
  ]);
  assert.equal(parseGameInventory([]), undefined);
  assert.equal(parseGameInventory({ games: {} }), undefined);
  assert.deepEqual(parseGameInventory({ games: [] }), []);
});

test("isSteamTool: the redistributables id and tool names", () => {
  assert.equal(isSteamTool("228980", "Anything"), true);
  assert.equal(isSteamTool("1", "Steam Linux Runtime 3.0 (sniper)"), true);
  assert.equal(isSteamTool("1", "Proton 9.0"), true);
  assert.equal(isSteamTool("892970", "Valheim"), false);
  assert.equal(isSteamTool("2", "Protonaut Arena"), false, "a game that only starts like 'proton' stays");
});

test("the Battle.net catalogue: the user's codes and aliases (vault plan T33)", () => {
  const by = Object.fromEntries(BATTLENET_GAMES.map((g) => [g.code, g]));
  assert.deepEqual(Object.keys(by).sort(), ["Pro", "WoW", "WoWC", "WoWF"]);
  assert.deepEqual(by.WoW?.aliases, ["wow", "world of warcraft", "wow retail", "world of warcraft retail"]);
  assert.deepEqual(by.WoWF?.aliases, ["wow forever", "world of warcraft forever"]);
  assert.deepEqual(by.Pro?.aliases, ["overwatch", "overwatch 2"]);
  assert.ok(by.WoWC?.aliases.includes("wow classic"));
});

// ------------------------------------------------------------------ matching

test("matchGame: Battle.net names and aliases in any case and punctuation, with case suffixes", () => {
  const found = (g: PcGame) => ({ kind: "found", game: g });
  for (const s of ["wow", "WoW'u", "wowu", "World of Warcraft", "World of Warcraft'ı", "wow retail", "World of Warcraft Retail", "WORLD OF WARCRAFT RETAIL"]) {
    assert.deepEqual(matchGame(s, GAMES), found(RETAIL), s);
  }
  for (const s of ["wow forever", "World of Warcraft: Forever", "world of warcraft forever'ı", "World Of Warcraft Forever"]) {
    assert.deepEqual(matchGame(s, GAMES), found(FOREVER), s);
  }
  for (const s of ["overwatch", "Overwatch 2", "Overwatch'u", "overwatch 2'yi"]) assert.deepEqual(matchGame(s, GAMES), found(OVERWATCH), s);
  assert.deepEqual(matchGame("WoW oyununu", GAMES), found(RETAIL), "a trailing 'oyunu' is dropped");
});

test("matchGame: a catalogue game that is not listed is 'not installed', never another game", () => {
  assert.deepEqual(matchGame("wow classic", GAMES), { kind: "not_installed", label: "World of Warcraft Classic" });
  assert.deepEqual(matchGame("World of Warcraft: Classic", GAMES), { kind: "not_installed", label: "World of Warcraft Classic" });
  assert.deepEqual(matchGame("wow", []), { kind: "not_installed", label: "World of Warcraft Retail" });
  // The catalogue comes first: a Steam game called "WoW" never takes "wow".
  assert.deepEqual(matchGame("wow", [...GAMES, { launcher: "steam", id: "9", name: "WoW" }]), { kind: "found", game: RETAIL });
});

test("matchGame: a catalogue game not on Battle.net is tried on Steam by exact or leading words (review: Overwatch 2 on Steam)", () => {
  const OW_STEAM: PcGame = { launcher: "steam", id: "2357570", name: "Overwatch® 2" };
  const steamOnly = [VALHEIM, OW_STEAM];
  for (const s of ["overwatch", "Overwatch 2", "Overwatch® 2'yi"]) assert.deepEqual(matchGame(s, steamOnly), { kind: "found", game: OW_STEAM }, s);
  // Battle.net's wins when both are there.
  assert.deepEqual(matchGame("overwatch", [...steamOnly, OVERWATCH]), { kind: "found", game: OVERWATCH });
  // A mere mention (rule 3) or a tie is not taken: still "not installed".
  assert.deepEqual(matchGame("wow classic", [{ launcher: "steam", id: "3", name: "My WoW Classic Tools" }]), { kind: "not_installed", label: "World of Warcraft Classic" });
  assert.deepEqual(
    matchGame("overwatch", [{ launcher: "steam", id: "4", name: "Overwatch Alpha" }, { launcher: "steam", id: "5", name: "Overwatch Beta" }]),
    { kind: "not_installed", label: "Overwatch" },
  );
});

test("matchGame: Steam games by the app rules (exact, leading words, otherwise asked back); no guessing", () => {
  assert.deepEqual(matchGame("Valheim'ı", GAMES), { kind: "found", game: VALHEIM });
  assert.deepEqual(matchGame("baldur's gate 3", GAMES), { kind: "found", game: BG3 });
  assert.deepEqual(matchGame("baldurs gate", GAMES), { kind: "none" }, "a different word is no match");
  assert.deepEqual(matchGame("baldur gate", GAMES), { kind: "found", game: BG3 }, "leading words");
  assert.deepEqual(matchGame("the forest", GAMES), { kind: "found", game: FOREST });
  assert.deepEqual(matchGame("forest", GAMES), { kind: "ambiguous", names: ["The Forest", "Sons Of The Forest"] });
  assert.deepEqual(matchGame("valhem", GAMES), { kind: "none" });
  assert.deepEqual(matchGame("", GAMES), { kind: "none" });
  assert.deepEqual(spokenGameForms("oyunu")[0], ["oyunu"], "a lone 'oyunu' stays (nothing else to match)");
});

// ------------------------------------------------------------------ cache and resolution

class GamesChannel {
  sent: PcRequest[] = [];
  games: unknown[] = GAMES;
  gamesAnswer?: () => Omit<PcResponse, "requestId">;
  appsAnswer?: () => Omit<PcResponse, "requestId">;
  run: Omit<PcResponse, "requestId"> = { ok: true, code: "done" };
  async request(req: PcRequest): Promise<PcResponse> {
    this.sent.push(req);
    const requestId = `r-${this.sent.length}`;
    if (req.op === "games") return { requestId, ...(this.gamesAnswer?.() ?? { ok: true, code: "done", data: { games: this.games } }) };
    if (req.op === "apps") return { requestId, ...(this.appsAnswer?.() ?? { ok: true, code: "done", data: { apps: [] } }) };
    return { requestId, ...this.run };
  }
  count(op: string): number {
    return this.sent.filter((r) => r.op === op).length;
  }
}

test("PcGameInventory: op 'games', cached like the app list; unsupported and failures not cached", async () => {
  const ch = new GamesChannel();
  let now = 0;
  const inv = new PcGameInventory({ channel: () => ch, now: () => now });
  assert.deepEqual(await inv.list(), { ok: true, items: GAMES });
  await inv.list();
  assert.equal(ch.count("games"), 1);
  now += APP_INVENTORY_MIN_REFRESH_MS;
  await inv.list({ refresh: true });
  assert.equal(ch.count("games"), 2);
  const old = new PcGameInventory({ channel: () => ch, now: () => 0 });
  ch.gamesAnswer = () => ({ ok: false, code: "unsupported" });
  assert.deepEqual(await old.list(), { ok: false, reason: "unsupported" });
  ch.gamesAnswer = () => ({ ok: true, code: "done", data: { nope: 1 } });
  assert.deepEqual(await old.list(), { ok: false, reason: "failed" });
});

const source = (games: PcGame[] | (() => PcGame[]), fail?: "unsupported" | "failed"): GameInventorySource & { calls: Array<{ refresh?: boolean }> } => {
  const calls: Array<{ refresh?: boolean }> = [];
  return {
    calls,
    list: async (o = {}) => {
      calls.push(o);
      if (fail) return { ok: false, reason: fail };
      return { ok: true, items: typeof games === "function" ? games() : games };
    },
  };
};

test("resolveGame: the row and target of an installed game; 'kurulu değil' and 'bulamadım' after one refresh, no row", async () => {
  const r = await resolveGame("WoW'u", source(GAMES));
  assert.deepEqual(r, {
    ok: true,
    ref: { action: "play_game", kind: "battlenet", id: "WoW", label: "World of Warcraft Retail", alias: "wow" },
    target: "battlenet:WoW",
    summary: "World of Warcraft Retail başlatılsın mı?",
  });
  const v = await resolveGame("Valheim", source(GAMES));
  assert.ok(v.ok && v.target === "steam:892970" && v.ref.kind === "steam" && v.ref.id === "892970");

  const classic = source(GAMES);
  assert.deepEqual(await resolveGame("wow classic", classic), {
    ok: false,
    decision: "not_found",
    text: GAMES_TEXT.notInstalled("World of Warcraft Classic"),
    user: "World of Warcraft Classic bilgisayarda kurulu değil.",
  });
  assert.deepEqual(classic.calls, [{}, { refresh: true }], "listed once more before 'kurulu değil'");

  const unknown = source(GAMES);
  assert.deepEqual(await resolveGame("Elden Ring", unknown), { ok: false, decision: "not_found", text: GAMES_TEXT.notFound, user: GAMES_USER_TEXT.notFound });
  assert.equal(unknown.calls.length, 2);

  // Installed meanwhile: found on the refresh.
  let n = 0;
  const later = source(() => (++n === 1 ? [] : [RETAIL]));
  assert.ok((await resolveGame("wow", later)).ok);

  assert.deepEqual(await resolveGame("forest", source(GAMES)), { ok: false, decision: "ambiguous", text: GAMES_TEXT.ambiguous(["The Forest", "Sons Of The Forest"]) });
  assert.deepEqual(await resolveGame("  ", source(GAMES)), { ok: false, decision: "not_found", text: GAMES_TEXT.noName });
  assert.deepEqual(await resolveGame("wow", source([], "unsupported")), {
    ok: false,
    decision: "unavailable",
    text: GAMES_TEXT.unsupported,
    user: GAMES_USER_TEXT.unsupported,
  });
  assert.deepEqual(await resolveGame("wow", source([], "failed")), { ok: false, decision: "unavailable", text: GAMES_TEXT.listFailed, user: GAMES_USER_TEXT.listFailed });
});

test("gameForAppName: catalogue names always (no list needed), Steam games only by their exact name", async () => {
  const none = source([], "failed");
  assert.equal(await gameForAppName("World of Warcraft", none), "World of Warcraft Retail");
  assert.equal(await gameForAppName("wow classic", none), "World of Warcraft Classic");
  assert.equal(await gameForAppName("Valheim", none), undefined, "no list: only the catalogue");
  assert.equal(await gameForAppName("Valheim'ı", source(GAMES)), "Valheim");
  assert.equal(await gameForAppName("baldurs gate 3", source(GAMES)), undefined);
  assert.equal(await gameForAppName("Baldur's Gate 3", source(GAMES)), "Baldur's Gate 3");
  assert.equal(await gameForAppName("forest", source(GAMES)), undefined, "no prefix or part match takes an app name");
  assert.equal(await gameForAppName("Steam", source(GAMES)), undefined);
});

// ------------------------------------------------------------------ pc_play_game on the shared flow

const MANAGER = "browser";
const report = (pc: { locked?: boolean; fullscreen?: boolean } = {}): AgentStateReport => ({
  session: "active",
  tray: true,
  pc: { locked: pc.locked ?? false, fullscreen: pc.fullscreen ?? false, gameMode: false },
});

async function setup(o: { state?: AgentStateReport; openWhileLocked?: boolean; apps?: AppInventorySource } = {}) {
  const dir = join(base, `d${++dirs}`);
  mkdirSync(dir, { recursive: true });
  const store = new PcPermissionStore({ dir, managers: [MANAGER] });
  await store.load();
  const tracker = new PcStateTracker();
  tracker.report(o.state ?? report());
  const channel = new GamesChannel();
  const records: PcActionRecord[] = [];
  const tools = pcTools({
    channel: () => channel,
    permissions: pcPermissionView(store),
    state: () => tracker.snapshot(),
    actions: { append: async (r) => void records.push(r) },
    ...(o.apps ? { apps: o.apps } : {}),
    ...(o.openWhileLocked !== undefined ? { openWhileLocked: o.openWhileLocked } : {}),
  });
  const gw = new McpGateway({ availability: pcToolAvailability(tracker), sources: [{ kind: "local", service: PC_SERVICE, tools }] });
  const asked: Array<{ name: string; opts: GateCallOptions }> = [];
  const origin: ToolCallOrigin = { device: "phone", sessionId: "s-1", turnId: "t1", tier: 1 };
  const gate: GatewayGate = Object.assign(
    async (name: string, input: Record<string, unknown>, opts: GateCallOptions): Promise<PermissionDecision> => {
      asked.push({ name, opts });
      return { behavior: "allow", updatedInput: input };
    },
    { origin },
  );
  const call = (tool: string, args: Record<string, unknown>) => gw.call(PC_SERVICE, tool, args, gate, { signal: new AbortController().signal, toolUseID: "tu" });
  const runs = () => channel.sent.filter((r) => r.op === "run");
  return { store, tracker, channel, records, call, runs, asked };
}

const textOf = (r: { content: Array<{ text: string }> }) => r.content[0]?.text ?? "";

test("pc_play_game: refused first with an off row under 'Oyunlar', then started by its launcher target once switched on", async () => {
  const s = await setup();
  const r1 = await s.call("pc_play_game", { game: "World of Warcraft: Forever" });
  assert.equal(textOf(r1), PC_TOOLS_TEXT.notAllowed(true));
  assert.deepEqual(s.runs(), []);
  assert.deepEqual(s.asked, [], "a refusal never opens a confirmation");
  const rows = (await s.store.list()).rows;
  assert.equal(rows.length, 1);
  assert.deepEqual(
    { action: rows[0]?.action, kind: rows[0]?.kind, group: rows[0]?.group, label: rows[0]?.label, enabled: rows[0]?.enabled },
    { action: "play_game", kind: "battlenet", group: "games", label: "World of Warcraft Forever", enabled: false },
  );
  assert.deepEqual(await s.store.setEnabled(MANAGER, rows[0]!.rowId, true), { ok: true, changed: true });
  const r2 = await s.call("pc_play_game", { game: "wow forever" });
  assert.equal(textOf(r2), "Oyunu başlattım.");
  assert.deepEqual(s.runs(), [{ op: "run", action: "pc_play_game", target: "battlenet:WoWF" }]);
  assert.equal(s.asked.at(-1)?.opts.confirm, undefined, "write level: no confirmation");
  assert.equal(s.records.at(-1)?.decision, "done");

  // Three WoW versions are three rows; a Steam game is a row of its own (kind steam).
  await s.call("pc_play_game", { game: "wow" });
  await s.call("pc_play_game", { game: "Valheim" });
  const kinds = (await s.store.list()).rows.map((r) => `${r.kind}:${r.label}:${r.group}`).sort();
  assert.deepEqual(kinds, ["battlenet:World of Warcraft Forever:games", "battlenet:World of Warcraft Retail:games", "steam:Valheim:games"]);
});

test("pc_play_game: a game not installed or not found adds no row and runs nothing", async () => {
  const s = await setup();
  const r = await s.call("pc_play_game", { game: "wow classic" });
  assert.equal(textOf(r), GAMES_TEXT.notInstalled("World of Warcraft Classic"));
  assert.equal((await s.store.list()).rows.length, 0);
  assert.deepEqual(s.runs(), []);
  assert.equal(s.records[0]?.decision, "not_found");
});

test("pc_play_game: started while the PC is locked like apps (docs/11 D8, T33 2026-12-12; done notes the lock); refused with the switch off; fullscreen asks", async () => {
  const s = await setup({ state: report({ locked: true }) });
  const rec = await s.store.recordRefusal({ action: "play_game", kind: "steam", id: "892970", label: "Valheim" });
  assert.ok(rec.ok);
  await s.store.setEnabled(MANAGER, rec.rowId, true);
  const r = await s.call("pc_play_game", { game: "Valheim" });
  assert.equal(textOf(r), `Oyunu başlattım. ${PC_USER_TEXT.openedWhileLocked}`);
  assert.equal(r.isError, false);
  assert.deepEqual(s.runs(), [{ op: "run", action: "pc_play_game", target: "steam:892970" }]);
  assert.equal(s.records.at(-1)?.decision, "done");

  // The tray could not start it while locked: its `locked` answer, no lock note.
  s.channel.run = { ok: false, code: "locked" };
  const failed = await s.call("pc_play_game", { game: "Valheim" });
  assert.equal(textOf(failed), PC_TOOLS_TEXT.codes.locked);
  assert.equal(failed.isError, true);
  s.channel.run = { ok: true, code: "done" };

  // PC_OPEN_WHILE_LOCKED off: the earlier refusal, nothing sent.
  const old = await setup({ state: report({ locked: true }), openWhileLocked: false });
  const rec2 = await old.store.recordRefusal({ action: "play_game", kind: "steam", id: "892970", label: "Valheim" });
  assert.ok(rec2.ok);
  await old.store.setEnabled(MANAGER, rec2.rowId, true);
  assert.equal(textOf(await old.call("pc_play_game", { game: "Valheim" })), PC_TOOLS_TEXT.desktopLocked);
  assert.deepEqual(old.runs(), []);
  assert.equal(old.records.at(-1)?.decision, "locked");

  s.tracker.report(report({ fullscreen: true }));
  await s.call("pc_play_game", { game: "Valheim" });
  assert.equal(s.asked.at(-1)?.opts.confirm, true, "fullscreen: asked first");
  assert.equal(s.asked.at(-1)?.opts.summary, PC_TOOLS_TEXT.fullscreenAsk("Valheim"));
  assert.deepEqual(s.runs().at(-1), { op: "run", action: "pc_play_game", target: "steam:892970" });
  assert.equal(s.runs().length, 3);
});

test("pc_play_game: the tray's not_found and an old tray's unsupported keep their texts", async () => {
  const s = await setup();
  const rec = await s.store.recordRefusal({ action: "play_game", kind: "battlenet", id: "Pro", label: "Overwatch" });
  assert.ok(rec.ok);
  await s.store.setEnabled(MANAGER, rec.rowId, true);
  s.channel.run = { ok: false, code: "not_found" };
  const r = await s.call("pc_play_game", { game: "overwatch 2" });
  assert.match(textOf(r), /^Oyun bilgisayarda artık bulunamadı; başlatılmadı\./);
  s.channel.gamesAnswer = () => ({ ok: false, code: "unsupported" });
  const old = await setup();
  old.channel.gamesAnswer = () => ({ ok: false, code: "unsupported" });
  assert.equal(textOf(await old.call("pc_play_game", { game: "overwatch" })), GAMES_TEXT.unsupported);
  assert.equal((await old.store.list()).rows.length, 0);
});

test("games first for pc_open_app: 'World of Warcraft' never opens the Start menu shortcut; other apps are unchanged", async () => {
  const apps: AppInventorySource = {
    list: async () => ({
      ok: true,
      apps: [
        { id: "{FAKE-FOLDER}\\World of Warcraft\\World of Warcraft Launcher.exe", name: "World of Warcraft", kind: "win32", exe: "World of Warcraft Launcher.exe" },
        { id: "{FAKE-FOLDER}\\Valheim\\valheim.exe", name: "Valheim", kind: "win32", exe: "valheim.exe" },
        { id: "{FAKE-FOLDER}\\Steam\\steam.exe", name: "Steam", kind: "win32", exe: "steam.exe" },
      ],
    }),
  };
  const s = await setup({ apps });
  for (const name of ["World of Warcraft'ı", "wow", "World of Warcraft Classic"]) {
    const r = await s.call("pc_open_app", { app: name });
    assert.match(textOf(r), /is a game: do not open it as an app\. Call pc_play_game/, name);
  }
  assert.equal(textOf(await s.call("pc_open_app", { app: "Valheim" })), APPS_TEXT.isGame("Valheim"), "an exactly named Steam game too");
  assert.equal((await s.store.list()).rows.length, 0, "no app row for a game");
  assert.deepEqual(s.runs(), []);
  // Steam (the launcher) is still an app.
  assert.equal(textOf(await s.call("pc_open_app", { app: "Steam" })), PC_TOOLS_TEXT.notAllowed(true, "Steam"));
  assert.equal((await s.store.list()).rows[0]?.kind, "app");
  // Part of a game's name that picks the game's shortcut by leading words: still the game (review MEDIUM-1).
  assert.equal(textOf(await s.call("pc_open_app", { app: "World of" })), APPS_TEXT.isGame("World of Warcraft Retail"));
  assert.equal((await s.store.list()).rows.length, 1, "still only the Steam app row");
  // Closing is never redirected (a game's process is closed as an app).
  assert.equal(textOf(await s.call("pc_close_app", { app: "World of Warcraft" })), PC_TOOLS_TEXT.notAllowed(true, "World of Warcraft"));
});
