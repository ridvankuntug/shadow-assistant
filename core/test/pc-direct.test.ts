/**
 * T36 (docs/11 D7): tier-0 PC rules. The `‹hedef›` claim, the router.yaml rules,
 * the outcome mapping of pc/direct.ts and, end to end through a real Session,
 * router, gateway, PC flow and permission store, the acceptance: a typed PC
 * command with a row runs without a model call, and a switched-off row answers
 * "Bu komut izinli değil." without a model call.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import type { AgentRunner, TurnCallbacks, TurnRequest, TurnResult } from "../src/agent.js";
import type { PcRequest, PcResponse } from "../src/agent-channel.js";
import { ConversationLog } from "../src/conversation-log.js";
import { McpGateway, type GatewayToolResult } from "../src/mcp-gateway.js";
import { PcStateTracker } from "../src/pc-state.js";
import type { PcActionRecord } from "../src/pc/action-log.js";
import { APPS_USER_TEXT, type AppInventorySource } from "../src/pc/apps.js";
import { SITES_USER_TEXT } from "../src/pc/sites.js";
import { claimPcTarget, PC_DIRECT_TEXT, pcPlanCall, runPcDirectPlan, type PcCallReport, type PcRowTarget } from "../src/pc/direct.js";
import { PcPermissionStore, pcPermissionView, type PcTargetRef } from "../src/pc/permissions.js";
import { PC_SERVICE, pcToolAvailability } from "../src/pc/tool-availability.js";
import { pcService, PC_USER_TEXT, type PcCommandChannel } from "../src/pc/tools.js";
import { PermissionPolicy } from "../src/permissions.js";
import type { ServerFrame } from "../src/protocol.js";
import { compilePattern, loadRouterFile, matchRules, parseRouterConfig, RouterConfigError, type DirectPlan } from "../src/router-config.js";
import { TieredRouter } from "../src/router.js";
import { parseServices } from "../src/services.js";
import { Session } from "../src/session.js";
import { prepareText } from "../src/turkish.js";

const ROUTER_FILE = fileURLToPath(new URL("../../router.yaml", import.meta.url));
const cfg = loadRouterFile(ROUTER_FILE);

const base = mkdtempSync(join(tmpdir(), "shadow-pc-direct-test-"));
const open: Session[] = [];
after(async () => {
  await Promise.all(open.map((s) => s.close("test_end")));
  rmSync(base, { recursive: true, force: true });
});

// ------------------------------------------------------------------ the ‹hedef› claim

const ROWS: PcRowTarget[] = [
  { rowId: "p-0000000000000001", action: "open_app", kind: "app", id: "steam_app_id", label: "Steam", aliases: ["steam"] },
  { rowId: "p-0000000000000002", action: "open_app", kind: "app", id: "bnet", label: "Battle.net", aliases: [] },
  { rowId: "p-0000000000000003", action: "open_site", kind: "site", id: "youtube.com", label: "youtube.com", aliases: ["youtube"] },
  { rowId: "p-0000000000000004", action: "open_site", kind: "site", id: "example.org", label: "example.org", aliases: [] },
  // Rows tier 0 cannot open: closing, a game (no pc_play_game yet, T33), a fixed system row.
  { rowId: "p-0000000000000005", action: "close_app", kind: "app", id: "discord", label: "Discord", aliases: ["discord"] },
  { rowId: "p-0000000000000006", action: "play_game", kind: "steam", id: "570", label: "Dota 2", aliases: ["dota"] },
  { rowId: "p-0000000000000007", action: "lock", kind: "system", id: "lock", label: "Ekranı kilitle", aliases: [] },
];

test("claim: a row's label or alias, as said or without its case suffix, whole names only", () => {
  assert.deepEqual(claimPcTarget("Steam'i", ROWS), { tool: "pc_open_app", args: { app: "Steam" }, rowId: "p-0000000000000001", label: "Steam" });
  assert.deepEqual(claimPcTarget("steami", ROWS), { tool: "pc_open_app", args: { app: "Steam" }, rowId: "p-0000000000000001", label: "Steam" });
  assert.deepEqual(claimPcTarget("STEAM uygulamasını", ROWS), { tool: "pc_open_app", args: { app: "Steam" }, rowId: "p-0000000000000001", label: "Steam" });
  assert.deepEqual(claimPcTarget("battlenet", ROWS), { tool: "pc_open_app", args: { app: "Battle.net" }, rowId: "p-0000000000000002", label: "Battle.net" });
  // A catalogue site row is opened by its catalogue name (no DNS lookup); another host by itself.
  assert.deepEqual(claimPcTarget("YouTube'u", ROWS), { tool: "pc_open_site", args: { site: "youtube" }, rowId: "p-0000000000000003", label: "youtube.com" });
  assert.deepEqual(claimPcTarget("youtube.com'u", ROWS), { tool: "pc_open_site", args: { site: "youtube" }, rowId: "p-0000000000000003", label: "youtube.com" });
  assert.deepEqual(claimPcTarget("example.org'u", ROWS), { tool: "pc_open_site", args: { site: "example.org" }, rowId: "p-0000000000000004", label: "example.org" });
  // Never a prefix or a part of a name.
  assert.equal(claimPcTarget("ste", ROWS), undefined);
  assert.equal(claimPcTarget("steam oyunları", ROWS), undefined);
  assert.equal(claimPcTarget("battle", ROWS), undefined);
});

test("claim: no row, a row tier 0 cannot open, or several rows: not claimed", () => {
  assert.equal(claimPcTarget("Discord'u", ROWS), undefined, "only a close_app row");
  assert.equal(claimPcTarget("Dota", ROWS), undefined, "games have no tool yet (T33)");
  assert.equal(claimPcTarget("ekranı kilitle", ROWS), undefined);
  assert.equal(claimPcTarget("Spotify'ı", ROWS), undefined);
  assert.equal(claimPcTarget("", ROWS), undefined);
  assert.equal(claimPcTarget("Steam", []), undefined);
  // An app and a site both named "YouTube": the model asks which one.
  const both: PcRowTarget[] = [...ROWS, { rowId: "p-0000000000000099", action: "open_app", kind: "app", id: "yt_pwa", label: "YouTube", aliases: [] }];
  assert.equal(claimPcTarget("YouTube'u", both), undefined);
});

// ------------------------------------------------------------------ router.yaml rules

const claim = (s: string) => claimPcTarget(s, ROWS);
const route = (text: string, withClaim = true) =>
  new TieredRouter({ config: cfg, models: { 1: "m1", 2: "m2", 3: "m3" }, ...(withClaim ? { pc: { claim } } : {}) }).route({ text, source: "text", device: "d" });

test("shipped rules: lock, sleep, shut down, restart and open with a row, before HA device-on / device-off", () => {
  const cases: Array<[string, string, string]> = [
    ["bilgisayarı kilitle", "pc-lock", "pc_lock"],
    ["ekranı kilitler misin", "pc-lock", "pc_lock"],
    ["pc'yi kilitle", "pc-lock", "pc_lock"],
    ["bilgisayarı uyut", "pc-sleep", "pc_sleep"],
    ["bilgisayarı uyku moduna al", "pc-sleep", "pc_sleep"],
    ["bilgisayarı kapat", "pc-shutdown", "pc_shutdown"],
    ["lütfen bilgisayarı kapatır mısın", "pc-shutdown", "pc_shutdown"],
    ["bilgisayarı yeniden başlat", "pc-restart", "pc_restart"],
    ["Steam'i aç", "pc-open", "pc_open"],
    ["Steam'i başlat", "pc-open", "pc_open"],
    ["bilgisayarda Steam'i aç", "pc-open", "pc_open"],
    ["YouTube'u açar mısın", "pc-open", "pc_open"],
  ];
  for (const [text, rule, tool] of cases) {
    const d = route(text);
    assert.equal(d.tier, 0, text);
    assert.equal(d.rule, rule, text);
    assert.equal(d.direct?.service, PC_SERVICE, text);
    assert.equal(d.direct?.tool, tool, text);
  }
  assert.deepEqual(route("Steam'i aç").direct?.pcTarget, { tool: "pc_open_app", args: { app: "Steam" }, rowId: "p-0000000000000001", label: "Steam" });
});

test("‹hedef› without a row is not claimed: the router goes on (HA device-on, then the model)", () => {
  assert.equal(route("Spotify'ı aç").rule, "device-on");
  assert.equal(route("mutfağı aç").rule, "device-on");
  // No claim at all (no /agent): pc-open never matches.
  assert.equal(route("Steam'i aç", false).rule, "device-on");
  // "sesi aç" is volume, never "open something called ses" (direct.stop_names).
  assert.notEqual(route("sesi aç").rule, "pc-open");
  assert.notEqual(route("sesi aç").rule, "device-on");
  // Not a PC: doors, lights and other things stay where they were.
  assert.notEqual(route("kapıyı kilitle").rule, "pc-lock");
  assert.equal(route("salon ışığını aç").rule, "light-on");
  assert.equal(route("salonu kapat").rule, "device-off");
  // Phrasings that only talk about the permission page never open anything (docs/11 D3).
  assert.notEqual(route("Steam iznini aç").rule, "pc-open");
  assert.notEqual(route("izinler sayfasında Steam'i aç").rule, "pc-open");
});

test("router.yaml validation: PC rules take no reply / domains / permission, pc_open needs <hedef>, <hedef> nowhere else", () => {
  const problems = (yaml: string) => {
    try {
      parseRouterConfig(yaml);
      return [];
    } catch (err) {
      assert.ok(err instanceof RouterConfigError);
      return err.problems;
    }
  };
  const rule = (body: string) => `version: 1\nrules:\n  - id: r\n    tier: 0\n${body}`;
  assert.deepEqual(problems(rule('    patterns: ["<hedef> aç"]\n    service: shadow-pc\n    tool: pc_open\n')), []);
  assert.deepEqual(problems(rule('    patterns: ["ekranı kilitle"]\n    service: shadow-pc\n    tool: pc_lock\n')), []);
  assert.match(problems(rule('    patterns: ["ekranı kilitle"]\n    service: shadow-pc\n    tool: pc_lock\n    reply: "x"\n')).join(), /not allowed on PC rules/);
  assert.match(problems(rule('    patterns: ["ekranı kilitle"]\n    service: shadow-pc\n    tool: pc_lock\n    permission: write\n')).join(), /not allowed on PC rules/);
  assert.match(problems(rule('    patterns: ["steam aç"]\n    service: shadow-pc\n    tool: pc_open\n')).join(), /pc_open patterns need <hedef>/);
  assert.match(problems(rule('    patterns: ["<hedef> kilitle"]\n    service: shadow-pc\n    tool: pc_lock\n')).join(), /<hedef> is only allowed with pc_open/);
  assert.match(problems(rule('    patterns: ["<ad> aç"]\n    service: shadow-pc\n    tool: pc_open\n')).join(), /no <ad> or <sayi>/);
  assert.match(problems(rule('    patterns: ["ekranı kilitle"]\n    service: home-assistant\n    tool: pc_lock\n')).join(), /PC tools need service shadow-pc/);
  assert.match(problems(rule('    patterns: ["<ad> aç"]\n    service: shadow-pc\n    tool: intent__HassTurnOn\n')).join(), /service shadow-pc takes one of/);
  assert.match(
    problems(rule('    patterns: ["<hedef> aç"]\n    service: home-assistant\n    tool: intent__HassTurnOn\n    domains: [light]\n    reply: "x"\n')).join(),
    /<hedef> is only allowed with pc_open/,
  );
  assert.match(problems('version: 1\nrules:\n  - id: r\n    tier: 2\n    patterns: ["<hedef> aç"]\n').join(), /<hedef> is only allowed with pc_open/);
  assert.throws(() => compilePattern("<hedef> <ad> aç", 4), /only one <ad> or <hedef>/);
  assert.throws(() => compilePattern("<hedef> <hedef> aç", 4), /only one <ad> or <hedef>/);
  assert.equal(compilePattern("<hedef> aç", 4).hasTarget, true);
});

test("matchRules: a <hedef> pattern whose claim fails tries the rule's next pattern", () => {
  const c = parseRouterConfig('version: 1\nrules:\n  - id: r\n    tier: 0\n    patterns: ["<hedef> aç", "bilgisayarda <hedef> aç"]\n    service: shadow-pc\n    tool: pc_open\n');
  const hit = matchRules(c, prepareText("bilgisayarda Steam'i aç"), { pcClaim: claim });
  assert.ok(hit && hit.tier === 0);
  assert.equal(hit.plan.pcTarget?.label, "Steam");
  assert.equal(matchRules(c, prepareText("bilgisayarda Steam'i aç")), undefined, "no claim: no match");
});

// ------------------------------------------------------------------ outcome mapping

const plan = (tool: DirectPlan["tool"], extra: Partial<DirectPlan> = {}): DirectPlan => ({
  rule: "r",
  service: PC_SERVICE,
  tool,
  areaAliases: [],
  domains: [],
  keywords: [],
  reply: "",
  maxItems: 4,
  messages: cfg.direct.messages,
  ...extra,
});
const result = (text: string, isError: boolean): GatewayToolResult => ({ content: [{ type: "text", text }], isError });

test("pcPlanCall: fixed tools take no arguments; pc_open needs its claimed target", () => {
  assert.deepEqual(pcPlanCall(plan("pc_lock")), { tool: "pc_lock", args: {} });
  assert.equal(pcPlanCall(plan("pc_open")), undefined);
  assert.deepEqual(pcPlanCall(plan("pc_open", { pcTarget: { tool: "pc_open_site", args: { site: "youtube" }, rowId: "p-0000000000000003", label: "youtube.com" } })), {
    tool: "pc_open_site",
    args: { site: "youtube" },
    expectRowId: "p-0000000000000003",
  });
});

test("runPcDirectPlan: PC state, cancel, gate refusals and an unanswered allowed call", async () => {
  const calls: string[] = [];
  const deps = (report: PcCallReport | undefined, state: "off" | "no_session" | "full" | "dev" = "full") => ({
    state: () => state,
    call: async (tool: string) => {
      calls.push(tool);
      return report ?? { result: result("x", true), aborted: false };
    },
  });
  // The PC state refuses: the user hears the state, nothing is called.
  assert.deepEqual(await runPcDirectPlan(plan("pc_lock"), deps(undefined, "off")), { kind: "reply", text: PC_DIRECT_TEXT.state("off"), status: "error" });
  assert.deepEqual(await runPcDirectPlan(plan("pc_open", { pcTarget: { tool: "pc_open_app", args: { app: "Steam" }, rowId: "p-0000000000000001", label: "Steam" } }), deps(undefined, "no_session")), {
    kind: "reply",
    text: PC_DIRECT_TEXT.state("no_session"),
    status: "error",
  });
  assert.deepEqual(calls, []);
  // A pc_open plan without a target never calls anything.
  assert.deepEqual(await runPcDirectPlan(plan("pc_open"), deps(undefined)), { kind: "fallback", reason: "pc_no_target" });
  // Cancelled.
  assert.deepEqual(await runPcDirectPlan(plan("pc_lock"), deps({ result: result("x", true), aborted: true })), { kind: "cancelled" });
  // Ended before the gate without a user text (not found, ambiguous): the model takes over, nothing ran.
  assert.deepEqual(await runPcDirectPlan(plan("pc_lock"), deps({ result: result("Bulamadım. Tell the user.", true), aborted: false })), {
    kind: "fallback",
    reason: "pc_not_run",
  });
  // Gate refusals use the router.yaml texts.
  const m = cfg.direct.messages;
  const denied = (reason: string) => deps({ result: result("denied", true), gate: { behavior: "deny", message: "denied", reason }, aborted: false });
  assert.deepEqual(await runPcDirectPlan(plan("pc_sleep"), denied("declined")), { kind: "reply", text: m.declined, status: "denied" });
  assert.deepEqual(await runPcDirectPlan(plan("pc_sleep"), denied("timeout")), { kind: "reply", text: m.declined, status: "denied" });
  assert.deepEqual(await runPcDirectPlan(plan("pc_sleep"), denied("read_only")), { kind: "reply", text: m.read_only, status: "denied" });
  assert.deepEqual(await runPcDirectPlan(plan("pc_sleep"), denied("cancelled")), { kind: "cancelled" });
  assert.deepEqual(await runPcDirectPlan(plan("pc_sleep"), denied("repeated_error")), { kind: "reply", text: m.failed, status: "denied" });
  // Allowed, but no answer of the PC flow came back (the PC left the channel): may have run.
  assert.deepEqual(await runPcDirectPlan(plan("pc_lock"), deps({ result: result("interrupted", true), gate: { behavior: "allow" }, aborted: false })), {
    kind: "reply",
    text: PC_DIRECT_TEXT.unknown,
    status: "error",
  });
});

// ------------------------------------------------------------------ end to end (acceptance)

class FakeChannel implements PcCommandChannel {
  sent: PcRequest[] = [];
  async request(req: PcRequest): Promise<PcResponse> {
    this.sent.push(req);
    return { requestId: `r-${this.sent.length}`, ok: true, code: "done" };
  }
}

class CountingModel implements AgentRunner {
  calls = 0;
  async runTurn(_req: TurnRequest, cb: TurnCallbacks): Promise<TurnResult> {
    this.calls++;
    cb.onDelta("model");
    return { text: "model", inputTokens: 1, outputTokens: 1, durationMs: 1, sessionId: `sdk-${this.calls}`, tools: [] };
  }
}

const APPS: AppInventorySource = {
  list: async () => ({ ok: true, apps: [{ id: "Valve.Steam", name: "Steam", kind: "win32", exe: "steam.exe" }] }),
};
const STEAM: PcTargetRef = { action: "open_app", kind: "app", id: "Valve.Steam", label: "Steam", alias: "steam" };
const LOCK: PcTargetRef = { action: "lock", kind: "system", id: "lock", label: "Ekranı kilitle" };
const SHUTDOWN: PcTargetRef = { action: "shutdown", kind: "system", id: "shutdown", label: "Bilgisayarı kapat" };
const MANAGER = "browser";

const HA = parseServices(["services:", "  - name: home-assistant", "    kind: mcp", "    url: http://localhost:1/sse", "    permission: confirm"].join("\n"), {}).services;

let counter = 0;
async function harness(o: { on?: PcTargetRef[]; off?: PcTargetRef[]; state?: "full" | "off"; approve?: boolean; apps?: AppInventorySource } = {}) {
  const dir = join(base, `d${++counter}`);
  mkdirSync(dir, { recursive: true });
  const store = new PcPermissionStore({ dir: join(dir, "pc"), managers: [MANAGER] });
  await store.load();
  for (const ref of [...(o.on ?? []), ...(o.off ?? [])]) {
    const r = await store.recordRefusal(ref);
    assert.ok(r.ok);
    if ((o.on ?? []).includes(ref)) assert.ok((await store.setEnabled(MANAGER, r.rowId, true)).ok);
  }
  const tracker = new PcStateTracker();
  if ((o.state ?? "full") === "full") tracker.report({ session: "active", tray: true, pc: { locked: false, fullscreen: false, gameMode: false } });
  const channel = new FakeChannel();
  const actions: PcActionRecord[] = [];
  const pc = pcService({
    channel: () => channel,
    permissions: pcPermissionView(store),
    state: () => tracker.snapshot(),
    actions: { append: async (r) => void actions.push(r) },
    apps: o.apps ?? APPS,
  });
  const gateway = new McpGateway({ availability: pcToolAvailability(tracker), sources: [pc.source] });
  const router = new TieredRouter({ config: cfg, models: { 1: "m1", 2: "m2", 3: "m3" }, pc: { claim: (s) => claimPcTarget(s, store.targets()) } });
  const agent = new CountingModel();
  const frames: ServerFrame[] = [];
  // Read by the confirm answer below, after construction.
  const session: Session = new Session(
    {
      agent,
      policy: new PermissionPolicy([...HA, pc.def]),
      router,
      stt: { transcribe: async () => ({ text: "" }) },
      tts: { synthesize: async () => ({ mime: "audio/wav", data: Buffer.from("RIFF") }), voices: async () => ({ default: "v", voices: ["v"] }) },
      log: new ConversationLog(dir),
      logger: { info: () => {}, warn: () => {} },
      confirmTimeoutMs: 200,
      pcDirect: {
        call: (tool, args, gate, signal, expectRowId) => gateway.call(PC_SERVICE, tool, args, gate, { signal, ...(expectRowId ? { expectRowId } : {}) }),
        state: () => tracker.state,
      },
    },
    { sessionId: `s${counter}`, device: "phone" },
    (f) => {
      frames.push(f);
      if (f.type === "confirm_request" && o.approve !== undefined) {
        setImmediate(() => void session.handle({ type: "confirm_response", requestId: f.requestId, approved: o.approve as boolean }));
      }
    },
  );
  open.push(session);
  let turn = 0;
  const say = async (text: string) => {
    const id = `t${++turn}`;
    await session.handle({ type: "user_text", id, text });
    const done = frames.find((f): f is Extract<ServerFrame, { type: "assistant_done" }> => f.type === "assistant_done" && f.id === id);
    return done?.text;
  };
  return { store, channel, actions, agent, frames, say };
}

const rowOf = async (store: PcPermissionStore, label: string) => (await store.list()).rows.find((r) => r.label === label);

test("acceptance: a typed 'Steam'i aç' with its row on opens Steam without a model call (tier 0 in the action log)", async () => {
  const h = await harness({ on: [STEAM] });
  assert.equal(await h.say("Steam'i aç"), "Uygulamayı bilgisayarda açtım.");
  assert.equal(h.agent.calls, 0, "no model call");
  assert.deepEqual(h.channel.sent, [{ op: "run", action: "pc_open_app", target: "Valve.Steam" }]);
  assert.equal(h.actions.length, 1);
  assert.equal(h.actions[0]?.tier, 0);
  assert.equal(h.actions[0]?.decision, "done");
  assert.ok(h.frames.some((f) => f.type === "tool" && f.status === "done"), "the tool frame is closed");
});

test("acceptance: the row off answers 'Bu komut izinli değil.' without a model call and stays off", async () => {
  const h = await harness({ off: [STEAM] });
  assert.equal(await h.say("Steam'i aç"), PC_USER_TEXT.notAllowed);
  assert.equal(h.agent.calls, 0, "no model call, the refusal is never handed to a model");
  assert.deepEqual(h.channel.sent, []);
  assert.ok(!h.frames.some((f) => f.type === "confirm_request"), "never a confirmation");
  const row = await rowOf(h.store, "Steam");
  assert.equal(row?.enabled, false);
  assert.equal(row?.requests, 2, "the refusal is counted on the row");
  assert.equal(h.actions[0]?.decision, "not_allowed");
});

test("a fixed PC rule with no row yet: refused without a model, the row added off", async () => {
  const h = await harness();
  assert.equal(await h.say("bilgisayarı kilitle"), PC_USER_TEXT.notAllowed);
  assert.equal(h.agent.calls, 0);
  const row = await rowOf(h.store, "Ekranı kilitle");
  assert.equal(row?.enabled, false);
  assert.equal(row?.seen, false, "a new row, for the badge");
});

test("lock with its row on runs at tier 0", async () => {
  const h = await harness({ on: [LOCK] });
  assert.equal(await h.say("ekranı kilitle"), "Bilgisayar kilitlendi.");
  assert.equal(h.agent.calls, 0);
  assert.deepEqual(h.channel.sent, [{ op: "run", action: "pc_lock" }]);
});

test("power asks every time at tier 0: approved runs, declined does not", async () => {
  const yes = await harness({ on: [SHUTDOWN], approve: true });
  assert.equal(await yes.say("bilgisayarı kapat"), "Bilgisayar birkaç saniye içinde kapanıyor.");
  assert.equal(yes.agent.calls, 0);
  const asked = yes.frames.find((f): f is Extract<ServerFrame, { type: "confirm_request" }> => f.type === "confirm_request");
  assert.match(asked?.summary ?? "", /Bilgisayar kapatılsın mı\?/);
  assert.deepEqual(yes.channel.sent, [{ op: "run", action: "pc_shutdown" }]);
  assert.deepEqual(
    yes.actions.map((a) => a.decision),
    ["submitted"],
  );

  const no = await harness({ on: [SHUTDOWN], approve: false });
  assert.equal(await no.say("bilgisayarı kapat"), cfg.direct.messages.declined);
  assert.equal(no.agent.calls, 0);
  assert.deepEqual(no.channel.sent, []);
});

test("the PC off: tier 0 says so, nothing is sent and no row is added", async () => {
  const h = await harness({ on: [STEAM], state: "off" });
  assert.equal(await h.say("Steam'i aç"), PC_DIRECT_TEXT.state("off"));
  assert.equal(await h.say("bilgisayarı kilitle"), PC_DIRECT_TEXT.state("off"));
  assert.equal(h.agent.calls, 0);
  assert.deepEqual(h.channel.sent, []);
  assert.equal(await rowOf(h.store, "Ekranı kilitle"), undefined);
});

test("a target without a row goes to the model (which resolves it and adds the row)", async () => {
  const h = await harness();
  assert.equal(await h.say("Steam'i aç"), "model");
  assert.equal(h.agent.calls, 1);
  assert.deepEqual(h.channel.sent, []);
});

test("review fix: a claimed row whose app is gone is 'bulamadım' at tier 0, terminal, never the model", async () => {
  const h = await harness({ on: [STEAM], apps: { list: async () => ({ ok: true, apps: [] }) } });
  assert.equal(await h.say("Steam'i aç"), APPS_USER_TEXT.notFound);
  assert.equal(h.agent.calls, 0);
  assert.deepEqual(h.channel.sent, []);
});

test("review fix: a name that now resolves to another app than the claimed row runs nothing (no permission borrowed)", async () => {
  const EDGE: PcTargetRef = { action: "open_app", kind: "app", id: "Microsoft.Edge", label: "Microsoft Edge" };
  const BETA: PcTargetRef = { action: "open_app", kind: "app", id: "Microsoft.Edge.Beta", label: "Microsoft Edge Beta" };
  // Edge is off and no longer installed; Edge Beta is on. "Microsoft Edge" now prefix-matches Edge Beta.
  const h = await harness({ off: [EDGE], on: [BETA], apps: { list: async () => ({ ok: true, apps: [{ id: "Microsoft.Edge.Beta", name: "Microsoft Edge Beta", kind: "store" }] }) } });
  assert.equal(await h.say("Microsoft Edge'i aç"), PC_USER_TEXT.targetChanged);
  assert.equal(h.agent.calls, 0);
  assert.deepEqual(h.channel.sent, [], "Edge Beta is not opened on its own row");
  assert.ok(!h.frames.some((f) => f.type === "confirm_request"));
  // The model path (no claim, the spoken name) is unchanged: that is the T31 matcher's rule 2.
});

test("review fix: a deny-listed or private-address resolution carries its user text (terminal at tier 0)", async () => {
  const { resolveSite } = await import("../src/pc/sites.js");
  const priv = await resolveSite("intra.example.org", { lookup: async () => ["10.0.0.5"] });
  assert.equal(priv.ok, false);
  assert.equal(!priv.ok && priv.user, SITES_USER_TEXT.privateAddress);
  const none = await resolveSite("nowhere.example.org", { lookup: async () => [] });
  assert.equal(!none.ok && none.user, SITES_USER_TEXT.notFound);
});
