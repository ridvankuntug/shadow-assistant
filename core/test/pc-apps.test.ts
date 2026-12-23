/**
 * T31 (old T17.5): apps on the PC (pc/apps.ts; docs/11 D5 "Apps", D2 deny list, D8).
 * The inventory answer, the matcher, the cache and the three tools on the shared flow.
 * The gate and the agent channel are fakes; nothing here touches a real PC.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { PcRequest, PcResponse } from "../src/agent-channel.js";
import { McpGateway, userTextOf, type GatewayGate } from "../src/mcp-gateway.js";
import type { GateCallOptions, PermissionDecision, ToolCallOrigin } from "../src/model-provider.js";
import { PcStateTracker, type AgentStateReport } from "../src/pc-state.js";
import type { PcActionRecord } from "../src/pc/action-log.js";
import {
  FOCUS_UPDATE_TEXT,
  APP_INVENTORY_MIN_REFRESH_MS,
  APP_INVENTORY_TTL_MS,
  APPS_TEXT,
  isDeniedApp,
  MAX_AMBIGUOUS_NAMES,
  MAX_APPS,
  matchApp,
  parseAppInventory,
  PcAppInventory,
  spokenAppForms,
  type PcApp,
} from "../src/pc/apps.js";
import { PC_PERMISSION_MORE_FILE, PcPermissionStore, pcPermissionView } from "../src/pc/permissions.js";
import { externalText } from "../src/external-text.js";
import { PC_SERVICE, pcToolAvailability } from "../src/pc/tool-availability.js";
import { NOT_IN_FRONT_NOTE } from "../src/pc/window-place.js";
import { PC_TOOLS_TEXT, PC_USER_TEXT, pcTools, type PcCommandChannel } from "../src/pc/tools.js";

const base = mkdtempSync(join(tmpdir(), "shadow-pc-apps-test-"));
after(() => rmSync(base, { recursive: true, force: true }));
let dirs = 0;

const MANAGER = "browser";
const report = (pc: { locked?: boolean; fullscreen?: boolean } = {}): AgentStateReport => ({
  session: "active",
  tray: true,
  pc: { locked: pc.locked ?? false, fullscreen: pc.fullscreen ?? false, gameMode: false },
});

const STEAM: PcApp = { id: "{7C5A40EF-A0FB-4BFC-874A-C0F2E0B9FA8E}\\Steam\\steam.exe", name: "Steam", kind: "win32", exe: "steam.exe" };
const DISCORD: PcApp = { id: "com.squirrel.Discord.Discord", name: "Discord", kind: "win32", exe: "Update.exe" };
const EPIC: PcApp = { id: "{7C5A40EF-A0FB-4BFC-874A-C0F2E0B9FA8E}\\Epic Games\\Launcher\\EpicGamesLauncher.exe", name: "Epic Games Launcher", kind: "win32", exe: "EpicGamesLauncher.exe" };
const CALC: PcApp = { id: "Microsoft.WindowsCalculator_8wekyb3d8bbwe!App", name: "Hesap Makinesi", kind: "store" };
const BNET: PcApp = { id: "{7C5A40EF-A0FB-4BFC-874A-C0F2E0B9FA8E}\\Battle.net\\Battle.net Launcher.exe", name: "Battle.net", kind: "win32", exe: "Battle.net Launcher.exe" };
const VS: PcApp = { id: "VisualStudio.17.0", name: "Visual Studio 2022", kind: "win32", exe: "devenv.exe" };
const VS_INSTALLER: PcApp = { id: "{7C5A40EF-A0FB-4BFC-874A-C0F2E0B9FA8E}\\Microsoft Visual Studio\\Installer\\setup.exe", name: "Visual Studio Installer", kind: "win32", exe: "setup.exe" };
const OFFICE_W: PcApp = { id: "Microsoft.Office.WINWORD.EXE.15", name: "Word", kind: "win32", exe: "WINWORD.EXE" };
const CMD: PcApp = { id: "{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\cmd.exe", name: "Komut İstemi", kind: "win32", exe: "cmd.exe" };
const EXPLORER: PcApp = { id: "Microsoft.Windows.Explorer", name: "Dosya Gezgini", kind: "win32", exe: "explorer.exe" };
const APPS: PcApp[] = [STEAM, DISCORD, EPIC, CALC, BNET, VS, VS_INSTALLER, OFFICE_W, CMD, EXPLORER];

// ------------------------------------------------------------------ the inventory answer (docs/11 D1 `op:"apps"`)

test("parseAppInventory takes {apps:[…]}, skips bad entries, keeps the first of a duplicate id (case-insensitive)", () => {
  const apps = parseAppInventory({
    apps: [
      { id: "A!App", name: "  Alpha \u200b App ", kind: "store" },
      { id: "a!app", name: "Duplicate", kind: "store" },
      { id: "x", name: "No kind" },
      { id: "y", name: "Bad kind", kind: "msi" },
      { id: "", name: "Empty id", kind: "store" },
      { id: "z".repeat(257), name: "Long id", kind: "store" },
      { id: "ctl\u0007", name: "Control in id", kind: "store" },
      { id: "n", name: "n".repeat(129), kind: "store" },
      { id: "e1", name: "Exe with folder", kind: "win32", exe: "C:\\Program Files\\x.exe" },
      { id: "e2", name: "Good exe", kind: "win32", exe: "x.exe" },
      { id: "e3", name: "Null exe", kind: "win32", exe: null },
      "not an object",
      null,
    ],
  });
  assert.deepEqual(apps, [
    { id: "A!App", name: "Alpha App", kind: "store" },
    { id: "e2", name: "Good exe", kind: "win32", exe: "x.exe" },
    { id: "e3", name: "Null exe", kind: "win32" },
  ]);
  for (const bad of [undefined, null, [], "x", { apps: "x" }, { list: [] }]) assert.equal(parseAppInventory(bad), undefined, JSON.stringify(bad));
  const many = parseAppInventory({ apps: Array.from({ length: MAX_APPS + 5 }, (_, i) => ({ id: `i${i}`, name: `N${i}`, kind: "store" })) });
  assert.equal(many?.length, MAX_APPS);
});

// ------------------------------------------------------------------ deny list (docs/11 D2 "Never targets")

test("isDeniedApp: shells, script hosts, consoles, installers and Shadow itself; explorer only for close", () => {
  const denied: PcApp[] = [
    CMD,
    VS_INSTALLER,
    { id: "{X}\\WindowsPowerShell\\v1.0\\powershell.exe", name: "Windows PowerShell", kind: "win32", exe: "powershell.exe" },
    { id: "Microsoft.WindowsTerminal_8wekyb3d8bbwe!App", name: "Terminal", kind: "store" },
    { id: "CanonicalGroupLimited.Ubuntu_79rhkp1fndgsc!ubuntu", name: "Ubuntu", kind: "store" },
    { id: "{X}\\Git\\git-bash.exe", name: "Git Bash", kind: "win32", exe: "git-bash.exe" },
    { id: "{X}\\regedit.exe", name: "Kayıt Defteri Düzenleyicisi", kind: "win32", exe: "regedit.exe" },
    { id: "{X}\\tools\\run.bat", name: "Run tools", kind: "win32" },
    { id: "{X}\\compmgmt.msc", name: "Bilgisayar Yönetimi", kind: "win32" },
    { id: "Microsoft.Windows.ControlPanel", name: "Denetim Masası", kind: "win32" },
    { id: "{X}\\App\\Uninstall App.exe", name: "Uninstall App", kind: "win32", exe: "Uninstall App.exe" },
    { id: "{X}\\App\\unins000.exe", name: "App'i kaldır", kind: "win32", exe: "unins000.exe" },
    { id: "{X}\\Shadow\\ShadowTray.exe", name: "Shadow", kind: "win32", exe: "ShadowTray.exe" },
    { id: "{X}\\nodejs\\node.exe", name: "Node.js", kind: "win32", exe: "node.exe" },
  ];
  for (const a of denied) assert.equal(isDeniedApp(a), true, a.name);
  for (const a of [STEAM, DISCORD, EPIC, CALC, BNET, VS, OFFICE_W, EXPLORER]) assert.equal(isDeniedApp(a), false, a.name);
  assert.equal(isDeniedApp(EXPLORER, "close"), true, "closing explorer takes the desktop down");
  assert.equal(isDeniedApp(STEAM, "close"), false);
});

// ------------------------------------------------------------------ matching (docs/11 D5)

test("spokenAppForms: Turkish lower case, apostrophe suffix dropped, folded, stems of the last word, 'uygulaması' dropped", () => {
  assert.deepEqual(spokenAppForms("Steam'i")[0], ["steam"]);
  assert.ok(spokenAppForms("steami").some((f) => f.join(" ") === "steam"));
  assert.ok(spokenAppForms("discordu").some((f) => f.join(" ") === "discord"));
  assert.deepEqual(spokenAppForms("Spotify uygulamasını")[0], ["spotify"]);
  assert.deepEqual(spokenAppForms("Paint programı")[0], ["paint"]);
  assert.deepEqual(spokenAppForms("HESAP MAKİNESİ")[0], ["hesap", "makinesi"]);
  assert.deepEqual(spokenAppForms("  ' ! "), []);
});

test("matchApp rule 1: exact name, also without spaces and with a case suffix", () => {
  assert.deepEqual(matchApp("Steam", APPS), { kind: "found", app: STEAM });
  assert.deepEqual(matchApp("steam'i", APPS), { kind: "found", app: STEAM });
  assert.deepEqual(matchApp("steami", APPS), { kind: "found", app: STEAM });
  assert.deepEqual(matchApp("Discord'u", APPS), { kind: "found", app: DISCORD });
  assert.deepEqual(matchApp("discordu", APPS), { kind: "found", app: DISCORD });
  assert.deepEqual(matchApp("hesap makinesi", APPS), { kind: "found", app: CALC });
  assert.deepEqual(matchApp("Hesap makinesini", APPS), { kind: "found", app: CALC });
  assert.deepEqual(matchApp("battlenet", APPS), { kind: "found", app: BNET });
  assert.deepEqual(matchApp("battle.net", APPS), { kind: "found", app: BNET });
});

test("matchApp rule 2: the leading words of exactly one name; several are ambiguous", () => {
  assert.deepEqual(matchApp("epic", APPS), { kind: "found", app: EPIC });
  assert.deepEqual(matchApp("Epic Games", APPS), { kind: "found", app: EPIC });
  assert.deepEqual(matchApp("visual studio", APPS), { kind: "ambiguous", names: ["Visual Studio 2022", "Visual Studio Installer"] });
});

// T86: the live list; Chrome's installed web apps have ids of their own.
const CHROME: PcApp = { id: "Chrome", name: "Google Chrome", kind: "win32", exe: "chrome.exe" };
const REMOTE: PcApp = { id: "Chrome._crx_abcdefgh", name: "Chrome Uzaktan Masaüstü (1)", kind: "win32", exe: "chrome_proxy.exe" };

test("T86.1: 'Chrome' is Google Chrome by its id, never the web app whose name starts with it", () => {
  for (const spoken of ["Chrome", "chrome'u", "Chrome uygulamasını", "Google Chrome"]) {
    assert.deepEqual(matchApp(spoken, [REMOTE, CHROME, ...APPS]), { kind: "found", app: CHROME }, spoken);
  }
  assert.deepEqual(matchApp("Chrome Uzaktan Masaüstü", [REMOTE, CHROME]), { kind: "found", app: REMOTE });
  assert.deepEqual(matchApp("chrome", [REMOTE]), { kind: "found", app: REMOTE }, "the only name with the word");
  // Without the id nothing is picked silently; the leading-word name comes first.
  const other: PcApp = { ...CHROME, id: "Other.Id" };
  assert.deepEqual(matchApp("chrome", [other, REMOTE]), { kind: "ambiguous", names: [REMOTE.name, CHROME.name] });
  // The id counts only for an app whose name has the word too, and an exact name still wins.
  assert.deepEqual(matchApp("chrome", [REMOTE, { ...CHROME, name: "Tarayıcı" }]), { kind: "found", app: REMOTE });
  const exact: PcApp = { id: "x", name: "Chrome", kind: "store" };
  assert.deepEqual(matchApp("chrome", [CHROME, exact]), { kind: "found", app: exact });
});

test("matchApp rule 3: names containing every spoken word are always asked back, at most five; nothing else is guessed", () => {
  assert.deepEqual(matchApp("launcher", APPS), { kind: "ambiguous", names: ["Epic Games Launcher"] });
  assert.deepEqual(matchApp("makinesi", APPS), { kind: "ambiguous", names: ["Hesap Makinesi"] });
  const many: PcApp[] = Array.from({ length: 8 }, (_, i) => ({ id: `m${i}`, name: `Tool ${i} Pro`, kind: "store" }));
  const r = matchApp("pro", many);
  assert.equal(r.kind, "ambiguous");
  assert.equal(r.kind === "ambiguous" && r.names.length, MAX_AMBIGUOUS_NAMES);
  // No edit distance: a near miss is not found.
  assert.deepEqual(matchApp("stem", APPS), { kind: "none" });
  assert.deepEqual(matchApp("discrod", APPS), { kind: "none" });
  assert.deepEqual(matchApp("", APPS), { kind: "none" });
  // Two entries with one exact name: ambiguous, never the first one.
  assert.deepEqual(matchApp("steam", [STEAM, { ...STEAM, id: "other" }]), { kind: "ambiguous", names: ["Steam"] });
});

// ------------------------------------------------------------------ the cache

class InventoryChannel implements PcCommandChannel {
  sent: PcRequest[] = [];
  apps: PcApp[] = [...APPS];
  /** The `apps` answer (default: done with the list). */
  appsAnswer?: () => Omit<PcResponse, "requestId">;
  run: Omit<PcResponse, "requestId"> = { ok: true, code: "done" };
  gate?: Promise<void>;
  connectedAt = 1;
  agent(): { connectedAt: number } {
    return { connectedAt: this.connectedAt };
  }
  async request(req: PcRequest): Promise<PcResponse> {
    this.sent.push(req);
    const requestId = `r-${this.sent.length}`;
    if (req.op === "apps") {
      if (this.gate) await this.gate;
      return { requestId, ...(this.appsAnswer?.() ?? { ok: true, code: "done", data: { apps: this.apps } }) };
    }
    return { requestId, ...this.run };
  }
  get listCalls(): number {
    return this.sent.filter((r) => r.op === "apps").length;
  }
}

test("PcAppInventory: one list per 10 minutes and connection, a refresh only after 30 s, parallel calls share one request", async () => {
  const ch = new InventoryChannel();
  let now = 1_000_000;
  let gen: string | undefined = "1";
  const inv = new PcAppInventory({ channel: () => ch, generation: () => gen, now: () => now });
  let release!: () => void;
  ch.gate = new Promise((r) => (release = r));
  const [a, b] = [inv.list(), inv.list()];
  release();
  assert.deepEqual(await a, { ok: true, apps: APPS });
  assert.deepEqual(await b, { ok: true, apps: APPS });
  assert.equal(ch.listCalls, 1, "parallel calls share the request");
  ch.gate = undefined;
  now += APP_INVENTORY_MIN_REFRESH_MS - 1;
  await inv.list({ refresh: true });
  assert.equal(ch.listCalls, 1, "a refresh right after a list is not sent");
  now += 1;
  await inv.list({ refresh: true });
  assert.equal(ch.listCalls, 2, "a refresh after 30 s is");
  now += APP_INVENTORY_TTL_MS - 1;
  await inv.list();
  assert.equal(ch.listCalls, 2, "still fresh");
  now += 1;
  await inv.list();
  assert.equal(ch.listCalls, 3, "10 minutes old: fetched again");
  gen = "2";
  await inv.list();
  assert.equal(ch.listCalls, 4, "a new PC connection drops the list");
});

test("PcAppInventory: unsupported (older tray), a failure and a wrong shape are not cached", async () => {
  const ch = new InventoryChannel();
  const inv = new PcAppInventory({ channel: () => ch, now: () => 0 });
  ch.appsAnswer = () => ({ ok: false, code: "unsupported" });
  assert.deepEqual(await inv.list(), { ok: false, reason: "unsupported" });
  ch.appsAnswer = () => ({ ok: false, code: "timeout" });
  assert.deepEqual(await inv.list(), { ok: false, reason: "failed" });
  ch.appsAnswer = () => ({ ok: true, code: "done", data: [1, 2] });
  assert.deepEqual(await inv.list(), { ok: false, reason: "failed" });
  ch.appsAnswer = undefined;
  assert.deepEqual(await inv.list(), { ok: true, apps: APPS });
  assert.equal(ch.listCalls, 4);
  assert.deepEqual(await new PcAppInventory({ channel: () => undefined }).list(), { ok: false, reason: "failed" });
});

// ------------------------------------------------------------------ the tools on the shared flow

class MemorySink {
  records: PcActionRecord[] = [];
  async append(r: PcActionRecord): Promise<void> {
    this.records.push(r);
  }
}

async function setup(o: { state?: AgentStateReport; openWhileLocked?: boolean; focusFile?: string } = {}) {
  const dir = join(base, `d${++dirs}`);
  mkdirSync(dir, { recursive: true });
  if (o.focusFile !== undefined) writeFileSync(join(dir, PC_PERMISSION_MORE_FILE), o.focusFile);
  const store = new PcPermissionStore({ dir, managers: [MANAGER] });
  await store.load();
  const tracker = new PcStateTracker();
  tracker.report(o.state ?? report());
  const channel = new InventoryChannel();
  const sink = new MemorySink();
  const tools = pcTools({
    channel: () => channel,
    permissions: pcPermissionView(store),
    state: () => tracker.snapshot(),
    actions: sink,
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
  /** Switches the one unswitched row on (created off by a refusal first). */
  const allow = async (tool: string, args: Record<string, unknown>) => {
    const r = await call(tool, args);
    const row = (await store.list()).rows.find((x) => !x.enabled);
    assert.ok(row);
    assert.equal(textOf(r), PC_TOOLS_TEXT.notAllowed(true, row.label), "first call refused, row added");
    assert.deepEqual(await store.setEnabled(MANAGER, row.rowId, true), { ok: true, changed: true });
    channel.sent = [];
    sink.records = [];
    asked.length = 0;
    return row;
  };
  return { store, tracker, channel, sink, call, runs, allow, asked };
}

/** A PC name in a text for the model. */
const named = (name: string) => externalText("bilgisayar", name);
const textOf = (r: { content: Array<{ text: string }> }) => r.content[0]?.text ?? "";

test("pc_open_app (scenario 7): refused first with an off row under 'Uygulamalar', then opens the AppsFolder id once switched on", async () => {
  const s = await setup();
  const r1 = await s.call("pc_open_app", { app: "Steam'i" });
  assert.equal(textOf(r1), PC_TOOLS_TEXT.notAllowed(true, "Steam"));
  assert.deepEqual(s.runs(), [], "nothing runs while the row is off");
  assert.deepEqual(s.asked, [], "a refusal never opens a confirmation");
  const listing = await s.store.list();
  assert.equal(listing.rows.length, 1);
  assert.deepEqual(
    { action: listing.rows[0]?.action, kind: listing.rows[0]?.kind, group: listing.rows[0]?.group, label: listing.rows[0]?.label, enabled: listing.rows[0]?.enabled },
    { action: "open_app", kind: "app", group: "apps", label: "Steam", enabled: false },
  );
  assert.equal(s.sink.records[0]?.decision, "not_allowed");
  assert.deepEqual(await s.store.setEnabled(MANAGER, listing.rows[0]!.rowId, true), { ok: true, changed: true });
  // Synonyms land on the same row: "steami", "Steam".
  const r2 = await s.call("pc_open_app", { app: "steami" });
  assert.equal(textOf(r2), `${named("Steam")} bilgisayarda açıldı.`);
  assert.deepEqual(s.runs(), [{ op: "run", action: "pc_open_app", target: STEAM.id }]);
  assert.equal(s.asked[0]?.opts.summary, "Steam açılsın mı?");
  assert.equal(s.asked[0]?.opts.confirm, undefined, "write level, no fullscreen: no extra confirmation");
  assert.equal((await s.store.list()).rows.length, 1);
  assert.deepEqual(s.sink.records.at(-1)?.decision, "done");
  assert.equal(s.sink.records.at(-1)?.label, "Steam");
});

test("unknown app: 'bulamadım' after one more list, no row, nothing run; an app installed meanwhile is found", async () => {
  const s = await setup();
  const r = await s.call("pc_open_app", { app: "Photoshop" });
  assert.equal(textOf(r), APPS_TEXT.notFound);
  assert.equal(r.isError, true);
  assert.equal((await s.store.list()).rows.length, 0, "no row for a target that does not exist");
  assert.deepEqual(s.runs(), []);
  assert.equal(s.channel.listCalls, 1, "the list was fetched just now: no second request within 30 s");
  assert.equal(s.sink.records[0]?.decision, "not_found");
  assert.equal(s.sink.records[0]?.row, null);
});

test("not found in a list older than 30 s: listed again and found", async () => {
  const dir = join(base, `d${++dirs}`);
  mkdirSync(dir, { recursive: true });
  const store = new PcPermissionStore({ dir, managers: [MANAGER] });
  await store.load();
  const channel = new InventoryChannel();
  let now = 0;
  const apps = new PcAppInventory({ channel: () => channel, now: () => now });
  const tools = pcTools({ channel: () => channel, permissions: pcPermissionView(store), apps });
  const open = tools.find((t) => t.name === "pc_open_app")!;
  await apps.list();
  now += APP_INVENTORY_MIN_REFRESH_MS;
  channel.apps = [...APPS, { id: "Adobe.Photoshop", name: "Photoshop", kind: "win32", exe: "Photoshop.exe" }];
  const plan = await open.prepare!({ app: "photoshop" }, { origin: {} } as never);
  assert.equal(channel.listCalls, 2);
  assert.equal((plan as { text?: string }).text, PC_TOOLS_TEXT.notAllowed(true, "Photoshop"), "found, then refused by the (missing) row");
  assert.equal((await store.list()).rows[0]?.label, "Photoshop");
});

test("ambiguous name: the names go back to the model, no row, nothing run, logged ambiguous", async () => {
  const s = await setup();
  s.channel.apps = [...APPS, { id: "VisualStudio.Code", name: "Visual Studio Code", kind: "win32", exe: "Code.exe" }];
  const r = await s.call("pc_open_app", { app: "visual studio" });
  // The installer is denied (D2) and never offered; the two others are asked back.
  assert.equal(textOf(r), APPS_TEXT.ambiguous(["Visual Studio 2022", "Visual Studio Code"]));
  assert.equal(r.isError, true);
  assert.equal((await s.store.list()).rows.length, 0);
  assert.deepEqual(s.runs(), []);
  assert.equal(s.sink.records[0]?.decision, "ambiguous");
  assert.equal(s.sink.records[0]?.row, null);
});

test("a denied entry does not make a name ambiguous: the one allowed match is the target", async () => {
  const s = await setup();
  const r = await s.call("pc_open_app", { app: "visual studio" });
  assert.equal(textOf(r), PC_TOOLS_TEXT.notAllowed(true, "Visual Studio 2022"));
  assert.equal((await s.store.list()).rows[0]?.label, "Visual Studio 2022");
});

test("a denied program (D2) is refused with its own text, no row; it is never offered among candidates", async () => {
  const s = await setup();
  const r = await s.call("pc_open_app", { app: "komut istemi" });
  assert.equal(textOf(r), APPS_TEXT.denied);
  assert.equal((await s.store.list()).rows.length, 0);
  assert.deepEqual(s.runs(), []);
  assert.equal(s.sink.records[0]?.decision, "not_allowed");
  const c = await s.call("pc_close_app", { app: "dosya gezgini" });
  assert.equal(textOf(c), APPS_TEXT.denied, "explorer may be opened, never closed");
});

test("the list cannot be had: an older tray says so, a failure says the list is unavailable; no row", async () => {
  const s = await setup();
  s.channel.appsAnswer = () => ({ ok: false, code: "unsupported" });
  assert.equal(textOf(await s.call("pc_open_app", { app: "steam" })), APPS_TEXT.unsupported);
  s.channel.appsAnswer = () => ({ ok: false, code: "failed" });
  assert.equal(textOf(await s.call("pc_open_app", { app: "steam" })), APPS_TEXT.listFailed);
  assert.equal((await s.store.list()).rows.length, 0);
  assert.deepEqual(s.runs(), []);
  assert.deepEqual(s.sink.records.map((x) => x.decision), ["unavailable", "unavailable"]);
});

test("D8 (T31.1): opening is tried while locked (done notes the lock); with the refusal switched on it is refused; fullscreen asks", async () => {
  const s = await setup({ state: report({ locked: true }) });
  await s.allow("pc_open_app", { app: "steam" });
  const r = await s.call("pc_open_app", { app: "steam" });
  assert.equal(textOf(r), `${named("Steam")} bilgisayarda açıldı. ${PC_USER_TEXT.openedWhileLocked}`);
  assert.deepEqual(s.runs(), [{ op: "run", action: "pc_open_app", target: STEAM.id }]);
  const old = await setup({ state: report({ locked: true }), openWhileLocked: false });
  assert.equal(textOf(await old.call("pc_open_app", { app: "steam" })), PC_TOOLS_TEXT.desktopLocked);
  assert.equal((await old.store.list()).rows.length, 0);
  assert.deepEqual(old.runs(), []);
  const f = await setup({ state: report({ fullscreen: true }) });
  await f.allow("pc_open_app", { app: "steam" });
  const r2 = await f.call("pc_open_app", { app: "steam" });
  assert.equal(textOf(r2), `${named("Steam")} bilgisayarda açıldı.`);
  assert.equal(f.asked[0]?.opts.confirm, true);
  assert.equal(f.asked[0]?.opts.summary, PC_TOOLS_TEXT.fullscreenAsk("Steam"));
});

test("closing is not a window-opening action: it runs while locked and does not ask while fullscreen (KULLANICI KARARI default)", async () => {
  const s = await setup({ state: report({ locked: true, fullscreen: true }) });
  await s.allow("pc_close_app", { app: "steam" });
  const r = await s.call("pc_close_app", { app: "steam" });
  assert.equal(textOf(r), `${named("Steam")} için kapat komutu gönderildi.`);
  assert.deepEqual(s.runs(), [{ op: "run", action: "pc_close_app", target: STEAM.id }]);
  assert.equal(s.asked[0]?.opts.confirm, undefined);
});

test("close and force-close are separate rows; a close row does not allow force-close; force-close names the app in its question", async () => {
  const s = await setup();
  await s.allow("pc_close_app", { app: "discord" });
  const f = await s.call("pc_force_close_app", { app: "discord" });
  assert.equal(textOf(f), PC_TOOLS_TEXT.notAllowed(true, "Discord"));
  const rows = (await s.store.list()).rows;
  assert.deepEqual(rows.map((r) => r.action).sort(), ["close_app", "force_close_app"]);
  const fc = rows.find((r) => r.action === "force_close_app")!;
  assert.deepEqual(await s.store.setEnabled(MANAGER, fc.rowId, true), { ok: true, changed: true });
  s.asked.length = 0;
  const r = await s.call("pc_force_close_app", { app: "discord" });
  assert.equal(textOf(r), `${named("Discord")} zorla kapatıldı.`);
  assert.equal(s.asked[0]?.opts.summary, "Discord zorla kapatılsın mı? Kaydedilmemiş değişiklikler kaybolabilir.");
});

test("T86.1: open, close and force-close of 'Chrome' all reach Google Chrome; two that fit are asked back, no row", async () => {
  const s = await setup();
  s.channel.appsAnswer = () => ({ ok: true, code: "done", data: { apps: [REMOTE, CHROME] } });
  for (const tool of ["pc_open_app", "pc_close_app", "pc_force_close_app"]) {
    await s.allow(tool, { app: "Chrome" });
    await s.call(tool, { app: "Chrome" });
    assert.deepEqual(s.runs(), [{ op: "run", action: tool, target: CHROME.id }]);
  }
  const two = await setup();
  two.channel.appsAnswer = () => ({ ok: true, code: "done", data: { apps: [REMOTE, { ...CHROME, id: "Other.Id" }] } });
  for (const tool of ["pc_open_app", "pc_close_app", "pc_force_close_app"]) {
    assert.equal(textOf(await two.call(tool, { app: "Chrome" })), APPS_TEXT.ambiguous([REMOTE.name, CHROME.name]), tool);
  }
  assert.deepEqual(two.runs(), []);
  assert.equal((await two.store.list()).rows.length, 0);
});

test("closing a Store app is not possible (no exe): said, no row; the tray's not_found / failed get the close texts", async () => {
  const s = await setup();
  const r = await s.call("pc_close_app", { app: "hesap makinesi" });
  assert.equal(textOf(r), APPS_TEXT.notClosable);
  assert.equal((await s.store.list()).rows.length, 0);
  await s.allow("pc_close_app", { app: "steam" });
  s.channel.run = { ok: false, code: "not_found" };
  assert.match(textOf(await s.call("pc_close_app", { app: "steam" })), /^<dis_veri kaynak="bilgisayar">Steam<\/dis_veri> şu an açık değil/);
  s.channel.run = { ok: false, code: "failed" };
  assert.match(textOf(await s.call("pc_close_app", { app: "steam" })), /^<dis_veri kaynak="bilgisayar">Steam<\/dis_veri> uygulamasının kapatılabilecek bir penceresi yok.*Tell the user/);
  s.channel.run = { ok: false, code: "locked" };
  assert.equal(textOf(await s.call("pc_close_app", { app: "steam" })), PC_TOOLS_TEXT.codes.locked, "other codes keep the shared text");
});

test("a new agent connection that replaces the old one while the PC stays `full` gets a fresh list", async () => {
  const s = await setup();
  await s.call("pc_open_app", { app: "steam" });
  await s.call("pc_open_app", { app: "steam" });
  assert.equal(s.channel.listCalls, 1, "same connection: the list is reused");
  s.channel.connectedAt = 2;
  await s.call("pc_open_app", { app: "steam" });
  assert.equal(s.channel.listCalls, 2, "replaced connection: listed again");
});

// ------------------------------------------------------------------ T92: windows to the front

test("T92: opening says where the window is; an older tray (no data) and a strange value keep the old text", async () => {
  const s = await setup();
  await s.allow("pc_open_app", { app: "steam" });
  const said = async (data?: unknown) => {
    s.channel.run = { ok: true, code: "done", ...(data !== undefined ? { data } : {}) };
    const r = await s.call("pc_open_app", { app: "steam" });
    assert.notEqual(r.isError, true);
    return { user: userTextOf(r)?.text ?? "", model: textOf(r) };
  };
  for (const data of [undefined, { window: "front" }, { window: "sideways" }, [], null]) {
    const r = await said(data);
    assert.equal(r.user, "Steam bilgisayarda açıldı.");
    assert.equal(r.model, `${named("Steam")} bilgisayarda açıldı.`);
  }
  const behind = await said({ window: "behind" });
  assert.equal(behind.user, "Steam bilgisayarda açıldı ama penceresi arkada kaldı; görev çubuğundaki düğmesi yanıp sönüyor.");
  assert.ok(behind.model.endsWith(NOT_IN_FRONT_NOTE));
  const unknown = await said({ window: "unknown" });
  assert.equal(unknown.user, "Steam için aç komutu gönderildi; penceresini henüz önde görmedim.");
  assert.ok(unknown.model.endsWith(NOT_IN_FRONT_NOTE));
});

test("T92: a search page that stayed behind is said so too", async () => {
  const s = await setup();
  await s.call("pc_web_search", { query: "hava" }); // refused; the row is added off
  await s.store.setEnabled(MANAGER, (await s.store.list()).rows[0]!.rowId, true);
  s.channel.run = { ok: true, code: "done", data: { window: "behind" } };
  assert.equal(
    userTextOf(await s.call("pc_web_search", { query: "hava" }))?.text,
    "Arama sayfasını bilgisayarda açtım ama tarayıcı arkada kaldı; görev çubuğundaki düğmesi yanıp sönüyor.",
  );
  s.channel.run = { ok: true, code: "done" };
  assert.equal(userTextOf(await s.call("pc_web_search", { query: "hava" }))?.text, "Arama sayfasını bilgisayarda açtım.");
});

test("T92 pc_focus_app: its own row, off first (an open_app grant does not carry over), then one request; each answer has its text", async () => {
  const s = await setup();
  await s.allow("pc_open_app", { app: "steam" });
  const row = await s.allow("pc_focus_app", { app: "Steam'i" });
  assert.deepEqual([row.action, row.group, row.enabled], ["focus_app", "apps", false]);
  const say = async (run: Omit<PcResponse, "requestId">) => {
    s.channel.run = run;
    return userTextOf(await s.call("pc_focus_app", { app: "steam" }))?.text;
  };
  assert.equal(await say({ ok: true, code: "done", data: { window: "front" } }), "Steam öne getirildi.");
  assert.deepEqual(s.runs(), [{ op: "run", action: "pc_focus_app", target: STEAM.id }]);
  assert.equal(await say({ ok: false, code: "failed", data: { window: "behind" } }), "Steam açık ama öne getirilemedi; pencere arkada, görev çubuğundaki düğmesi yanıp sönüyor.");
  assert.equal(await say({ ok: false, code: "failed", data: { window: "none" } }), "Steam çalışıyor ama açık bir penceresi yok.");
  assert.equal(await say({ ok: false, code: "failed" }), "Steam öne getirilemedi.");
  assert.equal(await say({ ok: false, code: "not_found" }), "Steam şu an açık değil; bir şey yapılmadı.");
  assert.equal(await say({ ok: false, code: "locked" }), PC_USER_TEXT.codes.locked);
  // An older service refuses the unknown action, an older tray behind a new service too.
  assert.equal(await say({ ok: false, code: "rejected" }), FOCUS_UPDATE_TEXT);
  assert.equal(await say({ ok: false, code: "unsupported" }), FOCUS_UPDATE_TEXT);
  assert.deepEqual(s.sink.records.map((r) => r.decision), ["done", "failed", "failed", "failed", "not_found", "locked", "failed", "failed"]);
});

test("T92 pc_focus_app: D8 asks before it covers a fullscreen game, with its own words; a Store app and the explorer are fine", async () => {
  const s = await setup({ state: report({ fullscreen: true }) });
  await s.allow("pc_focus_app", { app: "steam" });
  s.channel.run = { ok: true, code: "done", data: { window: "front" } };
  await s.call("pc_focus_app", { app: "steam" });
  assert.equal(s.asked[0]?.opts.confirm, true);
  assert.equal(s.asked[0]?.opts.summary, "Oyun tam ekranda; Steam penceresini öne getirirsem oyunun önüne geçer. Getireyim mi?");
  const plain = await setup();
  for (const app of ["hesap makinesi", "dosya gezgini"]) await plain.allow("pc_focus_app", { app });
  assert.equal(textOf(await plain.call("pc_focus_app", { app: "komut istemi" })), APPS_TEXT.denied);
});

test("T92: with only the focus rows unreadable, 'öne getir' says so and the other commands work", async () => {
  const s = await setup({ focusFile: "{" });
  assert.equal(userTextOf(await s.call("pc_focus_app", { app: "steam" }))?.text, PC_USER_TEXT.rowsUnavailable);
  await s.allow("pc_open_app", { app: "steam" });
  assert.notEqual((await s.call("pc_open_app", { app: "steam" })).isError, true);
});
