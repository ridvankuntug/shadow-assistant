/**
 * T37.4 / T37.5 (docs/11 "T37 / T17.11"): learning of PC phrasings end to end, through a real Session, router,
 * gateway, PC flow, permission list and rule stores; the PC and the model are fakes. First of all: without the
 * switch nothing is observed, stored, matched or shown.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { AgentRunner, TurnCallbacks, TurnRequest, TurnResult } from "../src/agent.js";
import type { PcRequest, PcResponse } from "../src/agent-channel.js";
import { ConversationLog } from "../src/conversation-log.js";
import { learnPolicy, learnTargetFilter } from "../src/learn/extract.js";
import type { RuleResult } from "../src/learn/outcome.js";
import { PC_LEARNED_RULES, PC_LEARNED_RULES_FILE } from "../src/learn/pc-rules.js";
import { LearnedRuleStore, type RuleOutcome } from "../src/learn/store.js";
import { McpGateway, qualifiedToolName } from "../src/mcp-gateway.js";
import { PcStateTracker } from "../src/pc-state.js";
import { claimPcTarget } from "../src/pc/direct.js";
import { PcPermissionStore, pcPermissionView, type PcTargetRef } from "../src/pc/permissions.js";
import { PC_SERVICE, pcToolAvailability } from "../src/pc/tool-availability.js";
import { pcService, PC_USER_TEXT, type PcCommandChannel } from "../src/pc/tools.js";
import { PermissionPolicy } from "../src/permissions.js";
import type { ServerFrame } from "../src/protocol.js";
import { loadRouterFile, type PcTargetClaim } from "../src/router-config.js";
import { TieredRouter } from "../src/router.js";
import { parseServices } from "../src/services.js";
import { DevelopmentTab, Session } from "../src/session.js";

const cfg = loadRouterFile(fileURLToPath(new URL("../../router.yaml", import.meta.url)));
const base = mkdtempSync(join(tmpdir(), "shadow-session-pc-learn-"));
const open: Session[] = [];
after(async () => {
  await Promise.all(open.map((s) => s.close("test_end")));
  rmSync(base, { recursive: true, force: true });
});

const MANAGER = "browser";
const HA = parseServices(["services:", "  - name: home-assistant", "    kind: mcp", "    url: http://localhost:1/sse", "    permission: confirm"].join("\n"), {}).services;
const app = (id: string, name: string): PcTargetRef => ({ action: "open_app", kind: "app", id, label: name });
const STEAM = app("Valve.Steam", "Steam");
const DISCORD = app("Discord.App", "Discord");
const SPOTIFY = app("Spotify.App", "Spotify");
const WOW: PcTargetRef = { action: "play_game", kind: "battlenet", id: "WoW", label: "World of Warcraft Retail", alias: "wow" };

type Use = [tool: string, args: Record<string, unknown>];

/** Each turn makes the next batch of PC calls (default: none), each through the gateway and with its result reported. */
class Model implements AgentRunner {
  calls = 0;
  queue: Use[][] = [];
  gateway: McpGateway | undefined;
  private seq = 0;
  async runTurn(req: TurnRequest, cb: TurnCallbacks): Promise<TurnResult> {
    this.calls++;
    for (const [tool, args] of this.queue.shift() ?? []) {
      const toolUseID = `tu-${++this.seq}`;
      const r = await this.gateway?.call(PC_SERVICE, tool, args, req.canUseTool, { signal: new AbortController().signal, toolUseID });
      cb.onToolResult?.(toolUseID, qualifiedToolName(PC_SERVICE, tool), r?.isError === true);
    }
    cb.onDelta("model");
    return { text: "model", inputTokens: 1, outputTokens: 1, durationMs: 1, sessionId: `sdk-${this.calls}`, tools: [] };
  }
}

let counter = 0;
async function harness(o: { learn?: boolean; on?: PcTargetRef[]; off?: PcTargetRef[]; readOnly?: boolean; approve?: boolean; dir?: string } = {}) {
  const dir = o.dir ?? join(base, `d${++counter}`);
  mkdirSync(dir, { recursive: true });
  const permissions = new PcPermissionStore({ dir: join(dir, "pc"), managers: [MANAGER] });
  await permissions.load();
  for (const ref of [...(o.on ?? []), ...(o.off ?? [])]) {
    const r = await permissions.recordRefusal(ref);
    assert.ok(r.ok);
    if (o.on?.includes(ref)) assert.ok((await permissions.setEnabled(MANAGER, r.rowId, true)).ok);
  }
  const tracker = new PcStateTracker();
  const desktop = (pc: { locked?: boolean; fullscreen?: boolean } = {}) =>
    tracker.report({ session: "active", tray: true, pc: { locked: pc.locked === true, fullscreen: pc.fullscreen === true, gameMode: false } });
  desktop();
  const sent: PcRequest[] = [];
  const answer: { code: PcResponse["code"] } = { code: "done" };
  const channel: PcCommandChannel = {
    request: async (req) => {
      sent.push(req);
      return { requestId: `r-${sent.length}`, ok: answer.code === "done", code: answer.code };
    },
  };
  const games = [{ launcher: "battlenet" as const, id: "WoW", name: WOW.label }];
  /** Runs while the app list is read: after the rule matched, before the row is looked up. */
  const hooks: { listing?: () => Promise<unknown> } = {};
  const apps = [STEAM, DISCORD, SPOTIFY].map((a) => ({ id: a.id, name: a.label, kind: "win32" as const, exe: `${a.label.toLowerCase()}.exe` }));
  const pc = pcService({
    channel: () => channel,
    permissions: pcPermissionView(permissions),
    state: () => tracker.snapshot(),
    apps: {
      list: async () => {
        await hooks.listing?.();
        return { ok: true, apps };
      },
    },
    games: { list: async () => ({ ok: true, items: games }) },
  });
  const gateway = new McpGateway({ availability: pcToolAvailability(tracker), sources: [pc.source] });
  const claim: PcTargetClaim = (s, p) => claimPcTarget(s, permissions.targets(), p);
  const policy = learnPolicy(cfg, HA);
  const rulesDir = join(dir, "fast-path");
  const home = new LearnedRuleStore({ dir: rulesDir, config: cfg, retryDelaysMs: [] });
  const rules = new LearnedRuleStore({ dir: rulesDir, config: cfg, kind: PC_LEARNED_RULES, retryDelaysMs: [] });
  const outcomes: Array<[RuleOutcome, string | undefined]> = [];
  const results: RuleResult[] = [];
  const router = new TieredRouter({
    config: cfg,
    models: { 1: "m1", 2: "m2", 3: "m3" },
    pc: { claim },
    learned: { rules: () => home.snapshot(), targetFilter: learnTargetFilter(policy), ...(o.learn ? { pcRules: () => rules.snapshot() } : {}) },
  });
  const agent = new Model();
  agent.gateway = gateway;
  const frames: ServerFrame[] = [];
  const logs: string[] = [];
  const heard: string[] = [];
  const session: Session = new Session(
    {
      agent,
      policy: new PermissionPolicy([...HA, pc.def], { readOnly: o.readOnly === true }),
      router,
      stt: { transcribe: async () => ({ text: heard.shift() ?? "" }) },
      tts: { synthesize: async () => ({ mime: "audio/wav", data: Buffer.from("RIFF") }), voices: async () => ({ default: "v", voices: ["v"] }) },
      log: new ConversationLog(dir),
      logger: { info: (m) => void logs.push(m), warn: (m) => void logs.push(m) },
      confirmTimeoutMs: 200,
      pcDirect: {
        call: (tool, args, gate, signal, expectRowId) => gateway.call(PC_SERVICE, tool, args, gate, { signal, ...(expectRowId ? { expectRowId } : {}) }),
        state: () => tracker.state,
      },
      pcPermissions: permissions,
      misunderstood: { keepsMisunderstood: true, recordMisunderstood: async () => "created" as const },
      learning: {
        store: home,
        policy,
        minObservations: cfg.learning.minObservations,
        ...(o.learn
          ? {
              pc: {
                store: {
                  observe: (x) => rules.observe(x),
                  recordOutcome: (id, outcome, reason) => {
                    outcomes.push([outcome, reason]);
                    return rules.recordOutcome(id, outcome, reason);
                  },
                  recordResult: (id, result, at) => {
                    results.push(result);
                    return rules.recordResult(id, result, at);
                  },
                },
                claim,
                rows: () => permissions.targets(),
              },
            }
          : {}),
      },
    },
    { sessionId: `s${counter}`, device: MANAGER },
    (f) => {
      frames.push(f);
      if (f.type === "confirm_request" && o.approve !== undefined) {
        setImmediate(() => void session.handle({ type: "confirm_response", requestId: f.requestId, approved: o.approve as boolean }));
      }
    },
  );
  open.push(session);
  let turn = 0;
  const answered = (id: string) => frames.find((f): f is Extract<ServerFrame, { type: "assistant_done" }> => f.type === "assistant_done" && f.id === id)?.text;
  const say = async (text: string, ...uses: Use[]) => {
    const id = `t${++turn}`;
    if (uses.length > 0) agent.queue.push(uses);
    await session.handle({ type: "user_text", id, text });
    await settle();
    return answered(id);
  };
  const wake = async (text: string, ...uses: Use[]) => {
    const id = `w${++turn}`;
    if (uses.length > 0) agent.queue.push(uses);
    heard.push(text);
    await session.handle({ type: "audio", id, mime: "audio/wav", data: Buffer.from("RIFF").toString("base64"), wake: true });
    await settle();
    return answered(id);
  };
  /** Observations and counts run after the turn. */
  const settle = async () => {
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
    await rules.list();
  };
  const list = async () => (await rules.list()).map((r) => `${r.tokens.join(" ")} ${r.status} ${r.observations}`);
  const pcFile = join(rulesDir, PC_LEARNED_RULES_FILE);
  return { say, wake, list, rules, home, permissions, agent, sent, answer, frames, logs, outcomes, results, desktop, tracker, session, apps, games, hooks, pcFile, dir, settle };
}
type H = Awaited<ReturnType<typeof harness>>;

const openApp = (name: string): Use => ["pc_open_app", { app: name }];

/** "<hedef> açıver" learned from three turns and approved. */
async function withRule(o: Parameters<typeof harness>[0] = {}): Promise<{ h: H; id: string }> {
  const h = await harness({ learn: true, on: [STEAM, DISCORD], ...o });
  await h.say("Steam'i açıver", openApp("Steam"));
  await h.say("Discord'u açıver", openApp("Discord"));
  await h.say("steami açıver", openApp("Steam"));
  assert.deepEqual(await h.list(), ["<hedef> açıver candidate 3"]);
  const id = (await h.rules.list())[0]?.id ?? "";
  assert.equal((await h.rules.activate(id, MANAGER)).ok, true);
  h.sent.length = 0;
  h.agent.calls = 0;
  return { h, id };
}

// ------------------------------------------------------------------ off

test("off (the default): nothing is observed, stored or matched, even with an approved rule in the file", async () => {
  // A file with an active rule from a time when it was on.
  const { h: was } = await withRule({ dir: join(base, "was-on") });
  await was.session.close("test");
  const before = readFileSync(was.pcFile, "utf8");
  const h = await harness({ on: [], dir: was.dir });
  for (let i = 0; i < 4; i++) assert.equal(await h.say("Steam'i açıver", openApp("Steam")), "model");
  assert.equal(h.agent.calls, 4, "the model handles every one");
  assert.equal(readFileSync(was.pcFile, "utf8"), before, "the file is not touched");
  assert.deepEqual([h.outcomes, h.results, await h.home.list()], [[], [], []]);

  const fresh = await harness({ on: [STEAM] });
  for (let i = 0; i < 4; i++) await fresh.say("Steam'i açıver", openApp("Steam"));
  assert.equal(existsSync(fresh.pcFile), false);
  assert.equal(fresh.logs.some((l) => /learned rule|candidate/.test(l)), false);
});

test("off and on: a session does the same things in the same order until a rule is approved", async () => {
  const run = async (learn: boolean) => {
    const h = await harness({ learn, on: [STEAM], off: [DISCORD] });
    await h.say("Steam'i aç"); // static tier 0
    await h.say("Steam'i açıver", openApp("Steam"));
    await h.say("Discord'u açıver", openApp("Discord"));
    await h.say("bilgisayarı kilitle");
    await h.say("ne haber");
    const frames = h.frames.map((f) => JSON.stringify(f).replace(/"(requestId|offerId|expiresAt|at)":("[^"]*"|\d+)/g, '"$1":0'));
    return { frames, sent: h.sent, logs: h.logs, calls: h.agent.calls, rows: (await h.permissions.list()).rows.map((r) => [r.label, r.enabled, r.requests]) };
  };
  assert.deepEqual(await run(true), await run(false));
});

// ------------------------------------------------------------------ observation

test("three openings of different apps make one candidate; approved, the fourth runs without a model", async () => {
  const { h, id } = await withRule();
  assert.ok(h.logs.some((l) => l.includes(`learned rule ${id} is a candidate`)));
  assert.equal(await h.say("Discord'u açıver"), "Discord bilgisayarda açıldı.");
  assert.equal(h.agent.calls, 0);
  assert.deepEqual(h.sent, [{ op: "run", action: "pc_open_app", target: "Discord.App" }]);
  assert.deepEqual(h.outcomes, [["success", undefined]]);
  // Neither the file nor the Core log names an app or a row.
  const file = readFileSync(h.pcFile, "utf8");
  assert.doesNotMatch(file, /steam|discord|"p-/i);
  for (const l of h.logs.filter((x) => /learn/.test(x))) assert.doesNotMatch(l, /steam|discord|açıver/i);
});

test("a candidate that nobody approved never runs", async () => {
  const h = await harness({ learn: true, on: [STEAM] });
  for (let i = 0; i < 5; i++) assert.equal(await h.say("Steam'i açıver", openApp("Steam")), "model");
  assert.equal(h.agent.calls, 5);
  assert.deepEqual(await h.list(), ["<hedef> açıver candidate 5"]);
});

test("turns that teach nothing", async () => {
  const h = await harness({ learn: true, on: [STEAM, SPOTIFY, WOW], off: [DISCORD], approve: true });
  await h.say("Discord'u açıver", openApp("Discord")); // refused: its row is off
  await h.say("Steam'i açıver", openApp("Discord"), openApp("Steam")); // a refused call first
  await h.say("Steam'i açıver", ["pc_open_app", {}], openApp("Steam")); // invalid arguments first
  await h.say("Steam'i açıver", openApp("Steam"), openApp("Steam"));
  await h.say("Steam'i kapatıver", ["pc_close_app", { app: "Steam" }]);
  await h.say("bilgisayarı kapatıver", ["pc_shutdown", {}]);
  await h.say("Spotify'dan müzik çal", openApp("Spotify"));
  await h.say("bir şeyler çal", ["pc_youtube", { query: "x", service: "youtube_music", play: true }]);
  await h.say("Steam'i açma", openApp("Steam"));
  await h.say("Steam'i açıver?", openApp("Steam"));
  await h.say("onu açıver", openApp("Steam"));
  await h.say("Steam'i aç"); // static
  h.answer.code = "failed";
  await h.say("Steam'i açıver", openApp("Steam"));
  h.answer.code = "done";
  // The fullscreen question, answered with yes.
  h.desktop({ fullscreen: true });
  await h.say("Steam'i açıver", openApp("Steam"));
  assert.ok(h.frames.some((f) => f.type === "confirm_request"));
  h.desktop();
  assert.deepEqual(await h.list(), []);
  await h.say("Steam'i açıver", openApp("Steam"));
  assert.deepEqual(await h.list(), ["<hedef> açıver observing 1"], "the same words in an ordinary turn do");
});

test("a turn started by the wake word is no evidence; an approved rule still runs for it", async () => {
  const h = await harness({ learn: true, on: [STEAM] });
  for (let i = 0; i < 4; i++) assert.equal(await h.wake("Hey Shadow, Steam'i açıver", openApp("Steam")), "model");
  assert.deepEqual(await h.list(), []);
  const { h: r } = await withRule();
  assert.equal(await r.wake("Hey Shadow, Steam'i açıver"), "Steam bilgisayarda açıldı.");
  assert.equal(r.agent.calls, 0);
});

test("read-only: nothing is learned, and an approved rule opens nothing", async () => {
  const { h } = await withRule({ dir: join(base, "read-only") });
  await h.session.close("test");
  const ro = await harness({ learn: true, readOnly: true, dir: h.dir });
  await ro.rules.load();
  assert.equal(await ro.say("Steam'i açıver"), cfg.direct.messages.read_only);
  assert.deepEqual([ro.sent, ro.agent.calls, ro.outcomes], [[], 0, []]);
});

// ------------------------------------------------------------------ the rule never goes around the PC flow

test("a row that is off: 'izinli değil' without a model, the row stays off, the rule is not blamed", async () => {
  const { h } = await withRule({ off: [SPOTIFY] });
  for (let i = 0; i < 4; i++) assert.equal(await h.say("Spotify'ı açıver"), PC_USER_TEXT.appNotAllowed("Spotify"));
  assert.deepEqual([h.sent, h.agent.calls, h.outcomes], [[], 0, []]);
  const row = (await h.permissions.list()).rows.find((r) => r.label === "Spotify");
  assert.equal(row?.enabled, false);
  assert.equal((await h.rules.list())[0]?.status, "active");
});

test("an app without a row is not claimed: the model takes it and no row is created by the rule", async () => {
  const { h } = await withRule();
  assert.equal(await h.say("Spotify'ı açıver"), "model");
  assert.equal(h.agent.calls, 1);
  assert.equal((await h.permissions.list()).rows.some((r) => r.label === "Spotify"), false);
});

test("a row deleted between the match and the call: nothing runs and it is not created again", async () => {
  const { h } = await withRule();
  const row = (await h.permissions.list()).rows.find((r) => r.label === "Steam");
  h.hooks.listing = () => h.permissions.deleteRow(MANAGER, row?.rowId ?? "");
  assert.equal(await h.say("Steam'i açıver"), PC_USER_TEXT.targetChanged);
  assert.deepEqual(h.sent, []);
  assert.equal((await h.permissions.list()).rows.some((r) => r.label === "Steam"), false);
});

test("a row whose deletion is still being written is not created again", async () => {
  const { h } = await withRule({ off: [SPOTIFY] });
  const row = (await h.permissions.list()).rows.find((r) => r.label === "Spotify");
  // Only started: the in-memory list still has the row when the call looks it up.
  let deleted: Promise<unknown> | undefined;
  h.hooks.listing = async () => void (deleted = h.permissions.deleteRow(MANAGER, row?.rowId ?? ""));
  assert.equal(await h.say("Spotify'ı açıver"), PC_USER_TEXT.targetChanged);
  await deleted;
  assert.equal((await h.permissions.list()).rows.some((r) => r.label === "Spotify"), false);
  assert.deepEqual(h.sent, []);
});

test("the PC no longer finds the app: the rule's own failure; another failure of the PC is neutral", async () => {
  const { h } = await withRule();
  h.answer.code = "not_found";
  await h.say("Steam'i açıver");
  assert.deepEqual(h.outcomes, [["failure", "pc_target_gone"]]);
  h.answer.code = "failed";
  await h.say("Steam'i açıver");
  assert.equal(h.outcomes.length, 1);
});

test("a game the PC no longer finds or that is not installed is the rule's own failure", async () => {
  const h = await harness({ learn: true, on: [WOW] });
  for (let i = 0; i < 3; i++) await h.say("WoW'u açıver", ["pc_play_game", { game: "wow" }]);
  assert.equal((await h.rules.activate((await h.rules.list())[0]?.id ?? "", MANAGER)).ok, true);
  h.answer.code = "not_found";
  await h.say("WoW'u açıver");
  h.answer.code = "done";
  h.games.length = 0; // known to the catalogue, not on the PC
  assert.match((await h.say("WoW'u açıver")) ?? "", /kurulu değil/);
  assert.deepEqual(h.outcomes, [["failure", "pc_target_gone"], ["failure", "pc_target_gone"]]);
});

test("an app phrasing never opens a game", async () => {
  const { h } = await withRule({ on: [STEAM, DISCORD, WOW] });
  assert.equal(await h.say("WoW'u açıver"), "model");
  assert.deepEqual(h.sent, []);
});

test("fullscreen asks first; a 'no' opens nothing and is neutral; locked opens with its note", async () => {
  const { h } = await withRule({ approve: false });
  h.desktop({ fullscreen: true });
  assert.equal(await h.say("Steam'i açıver"), cfg.direct.messages.declined);
  assert.ok(h.frames.some((f) => f.type === "confirm_request"));
  assert.deepEqual([h.sent, h.outcomes], [[], []]);
  h.desktop({ locked: true });
  assert.match((await h.say("Steam'i açıver")) ?? "", /Bilgisayar kilitli/);
  assert.equal(h.sent.length, 1);
});

test("the PC off: its text, no model, neutral", async () => {
  const { h } = await withRule();
  h.tracker.disconnected();
  assert.match((await h.say("Steam'i açıver")) ?? "", /çalışmıyor/);
  assert.deepEqual([h.sent, h.agent.calls, h.outcomes], [[], 0, []]);
});

test("a removed app: the user hears it; three in a row suspend the rule; a success in between starts over", async () => {
  const { h, id } = await withRule();
  const steam = h.apps.shift();
  assert.ok(steam);
  await h.say("Steam'i açıver");
  await h.say("Steam'i açıver");
  await h.say("Discord'u açıver");
  assert.deepEqual(h.outcomes, [["failure", "pc_target_gone"], ["failure", "pc_target_gone"], ["success", undefined]]);
  for (let i = 0; i < 3; i++) await h.say("Steam'i açıver");
  const rule = (await h.rules.list()).find((r) => r.id === id);
  assert.equal(rule?.status, "suspended");
  assert.equal(rule?.lastFailure, "pc_target_gone");
  assert.equal(await h.say("Discord'u açıver"), "model", "a suspended rule does not run");
});

// ------------------------------------------------------------------ how a use turned out (T75)

test("T75 for PC rules: the same app again or an objection = mixed, another command = worked, 'yanlış anladın' = failed and no suspension", async () => {
  const { h, id } = await withRule();
  await h.say("Steam'i açıver");
  await h.say("Steam'i aç"); // the same row, by the static rule
  assert.deepEqual(h.results, ["mixed"]);
  await h.say("Steam'i açıver");
  await h.say("Discord'u aç");
  assert.deepEqual(h.results, ["mixed", "worked"]);
  await h.say("Steam'i açıver");
  await h.say("hayır, onu demedim");
  assert.deepEqual(h.results, ["mixed", "worked", "mixed"]);
  for (let i = 0; i < 4; i++) {
    await h.say("Steam'i açıver");
    await h.say("yanlış anladın");
  }
  const rule = (await h.rules.list()).find((r) => r.id === id);
  assert.deepEqual(rule?.results, { worked: 1, mixed: 2, failed: 4, unknown: 0 });
  assert.equal(rule?.status, "active", "K3: a note does not suspend the rule");
  assert.deepEqual(await h.home.list(), []);
});

// ------------------------------------------------------------------ Development tab (T37.5)

const devTab = (h: H, withPc = true) =>
  new DevelopmentTab({ rules: h.home, ...(withPc ? { pcRules: h.rules } : {}), managers: [MANAGER], logger: { info: (m) => void h.logs.push(m), warn: () => {} } });

test("the Development tab lists, adds, ignores and removes PC rules under CORE_DEV_DEVICES", async () => {
  const h = await harness({ learn: true, on: [STEAM] });
  const tab = devTab(h);
  for (let i = 0; i < 3; i++) await h.say("Steam'i açıver", openApp("Steam"));
  for (let i = 0; i < 3; i++) await h.say("bana Steam'i açıver", openApp("Steam"));
  const v = await tab.view();
  assert.equal(v.open, 2);
  assert.deepEqual(v.items.map((i) => [i.kind, i.status, i.rule?.tokens.join(" "), i.rule?.tool, i.rule?.domains]), [
    ["learned_rule", "candidate", "<hedef> açıver", "pc_open_app", []],
    ["learned_rule", "candidate", "bana <hedef> açıver", "pc_open_app", []],
  ]);
  const [first, second] = v.items.map((i) => i.itemId) as [string, string];
  assert.match(first, /^r-lp-[0-9a-f]{8}$/);
  // Another device may not add or remove.
  for (const action of ["add_rule", "remove_rule"] as const) {
    const r = await tab.act("phone", first, action);
    assert.equal(r.ok ? "ok" : r.code, "not_allowed");
  }
  const rows = JSON.stringify((await h.permissions.list()).rows);
  assert.deepEqual(await tab.act(MANAGER, first, "add_rule"), { ok: true });
  assert.deepEqual(await tab.act("phone", second, "ignore"), { ok: true });
  assert.equal(JSON.stringify((await h.permissions.list()).rows), rows, "approving a phrasing changes no permission");
  h.agent.calls = 0;
  await h.say("Steam'i açıver");
  assert.equal(h.agent.calls, 0);
  assert.deepEqual((await tab.view()).items.map((i) => [i.status, i.rule?.results]), [["active", { worked: 0, mixed: 0, failed: 0, unknown: 0 }]]);
  // "Kaldır": from the next command on the model takes the phrasing again, and it is not suggested again.
  assert.deepEqual(await tab.act(MANAGER, first, "remove_rule"), { ok: true });
  for (let i = 0; i < 4; i++) await h.say("Steam'i açıver", openApp("Steam"));
  assert.equal(h.agent.calls, 4);
  assert.deepEqual((await tab.view()).items, []);
  tab.close();
});

test("off: a PC rule in the file is neither listed nor counted, and its id is unknown", async () => {
  const { h, id } = await withRule();
  const tab = devTab(h, false);
  assert.deepEqual(await tab.view().then((v) => [v.items, v.open]), [[], 0]);
  const r = await tab.act(MANAGER, `r-${id}`, "remove_rule");
  assert.equal(r.ok ? "ok" : r.code, "unknown_item");
  tab.close();
});

test("a suspended PC rule can be re-opened from the tab", async () => {
  const { h, id } = await withRule();
  const tab = devTab(h);
  const gone = h.apps.splice(0, 1);
  for (let i = 0; i < 3; i++) await h.say("Steam'i açıver");
  assert.deepEqual(await tab.view().then((v) => [v.items[0]?.status, v.open]), ["suspended", 1]);
  h.apps.unshift(...gone);
  assert.deepEqual(await tab.act(MANAGER, `r-${id}`, "add_rule"), { ok: true });
  assert.equal(await h.say("Steam'i açıver"), "Steam bilgisayarda açıldı.");
  tab.close();
});
