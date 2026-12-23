/**
 * T77.2c-d (docs/11 T77): `pc_media` / `pc_volume` through the shared PC flow (levels, the
 * relative-volume ask, texts per op and answer, `no_media`, locked / fullscreen) and their
 * tier-0 rules (router.yaml, the fixed `op`, `<sayi>` as `percent`, the declined ask, PC off).
 * The gate and the agent channel are fakes: nothing here reaches a PC.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import type { PcRequest, PcResponse } from "../src/agent-channel.js";
import { PC_RESPONSE_CODES } from "../src/agent-channel.js";
import { McpGateway, type GatewayGate, type GatewayToolResult } from "../src/mcp-gateway.js";
import type { GateCallOptions, PermissionDecision, ToolCallOrigin } from "../src/model-provider.js";
import { PcStateTracker, type AgentStateReport } from "../src/pc-state.js";
import type { PcActionRecord } from "../src/pc/action-log.js";
import { PC_DIRECT_TEXT, pcPlanCall, runPcDirectPlan } from "../src/pc/direct.js";
import { PC_MEDIA_SPEC, PC_MEDIA_TEXT, PC_VOLUME_SPEC } from "../src/pc/media.js";
import { PcPermissionStore, pcPermissionView } from "../src/pc/permissions.js";
import { PC_SERVICE, pcToolAvailability, pcToolVisible } from "../src/pc/tool-availability.js";
import { PC_TOOL_SPECS, PC_USER_TEXT, pcAnswerDecision, pcResponseText, pcServiceDef, pcTools, type PcCommandChannel } from "../src/pc/tools.js";
import { loadRouterFile, parseRouterConfig, RouterConfigError, type DirectPlan } from "../src/router-config.js";
import { TieredRouter } from "../src/router.js";

const base = mkdtempSync(join(tmpdir(), "shadow-pc-media-test-"));
after(() => rmSync(base, { recursive: true, force: true }));
let dirs = 0;

const MANAGER = "browser";
const ORIGIN: ToolCallOrigin = { device: "phone", sessionId: "s-1", turnId: "t1", tier: 1 };
const report = (pc: { locked?: boolean; fullscreen?: boolean } = {}): AgentStateReport => ({
  session: "active",
  tray: true,
  pc: { locked: pc.locked ?? false, fullscreen: pc.fullscreen ?? false, gameMode: false },
});

class FakeChannel implements PcCommandChannel {
  sent: PcRequest[] = [];
  answer: Omit<PcResponse, "requestId"> = { ok: true, code: "done" };
  async request(req: PcRequest): Promise<PcResponse> {
    this.sent.push(req);
    return { requestId: `r-${this.sent.length}`, ...this.answer };
  }
}

interface GateCall {
  name: string;
  opts: GateCallOptions;
}

async function setup(o: { state?: AgentStateReport; answer?: () => PermissionDecision } = {}) {
  const dir = join(base, `d${++dirs}`);
  mkdirSync(dir, { recursive: true });
  const store = new PcPermissionStore({ dir, managers: [MANAGER] });
  await store.load();
  const tracker = new PcStateTracker();
  tracker.report(o.state ?? report());
  const channel = new FakeChannel();
  const records: PcActionRecord[] = [];
  const tools = pcTools(
    { channel: () => channel, permissions: pcPermissionView(store), state: () => tracker.snapshot(), actions: { append: async (r) => void records.push(r) } },
    [PC_MEDIA_SPEC, PC_VOLUME_SPEC],
  );
  const gw = new McpGateway({ availability: pcToolAvailability(tracker), sources: [{ kind: "local", service: PC_SERVICE, tools }] });
  const asked: GateCall[] = [];
  const gate: GatewayGate = Object.assign(
    async (name: string, input: Record<string, unknown>, opts: GateCallOptions): Promise<PermissionDecision> => {
      asked.push({ name, opts });
      return o.answer?.() ?? { behavior: "allow", updatedInput: input };
    },
    { origin: ORIGIN },
  );
  const call = (tool: string, args: Record<string, unknown>) => gw.call(PC_SERVICE, tool, args, gate, { signal: new AbortController().signal, toolUseID: "tu" });
  /** Switches both rows on (each created off by a first refusal). */
  for (const [tool, args] of [["pc_media", { op: "pause" }], ["pc_volume", { op: "mute" }]] as const) {
    const r = await call(tool, args);
    assert.equal(r.isError, true, "first call refused");
  }
  for (const row of (await store.list()).rows) assert.deepEqual(await store.setEnabled(MANAGER, row.rowId, true), { ok: true, changed: true });
  asked.length = 0;
  channel.sent = [];
  records.length = 0;
  return { store, tracker, channel, records, asked, call };
}

const textOf = (r: GatewayToolResult) => r.content[0]?.text ?? "";

// ------------------------------------------------------------------ catalogue

test("T77: pc_media and pc_volume are shadow-pc tools, level write, no window (no D8 rule), rows media / volume", async () => {
  const names = PC_TOOL_SPECS.map((s) => s.name);
  assert.ok(names.includes("pc_media") && names.includes("pc_volume"));
  const def = pcServiceDef();
  assert.equal(def.tools.find((t) => t.pattern === "pc_media")?.level, "write");
  assert.equal(def.tools.find((t) => t.pattern === "pc_volume")?.level, "write");
  assert.equal(PC_MEDIA_SPEC.opensWindow, undefined);
  assert.equal(PC_VOLUME_SPEC.opensWindow, undefined);
  // Desktop tools: shown in `full` only (the tray runs them).
  assert.equal(pcToolVisible("pc_media", "full"), true);
  assert.equal(pcToolVisible("pc_volume", "no_session"), false);
  assert.equal(pcToolVisible("pc_volume", "off"), false);
  assert.ok((PC_RESPONSE_CODES as readonly string[]).includes("no_media"));
  const s = await setup();
  const rows = (await s.store.list()).rows.map((r) => [r.action, r.kind, r.group, r.label]);
  assert.deepEqual(rows.sort(), [["media", "system", "audio", "Medya kontrolü"], ["volume", "system", "audio", "Bilgisayarın sesi"]]);
});

// ------------------------------------------------------------------ levels: only up / down ask

test("pc_media never asks; the request carries the op and no target", async () => {
  const s = await setup();
  for (const op of ["pause", "play", "next", "previous"]) {
    const r = await s.call("pc_media", { op });
    assert.equal(r.isError, false, op);
    assert.equal(s.asked.at(-1)?.opts.confirm, undefined, `${op}: no forced confirmation`);
    assert.equal(s.asked.at(-1)?.opts.summary, undefined, op);
    assert.deepEqual(s.channel.sent.at(-1), { op: "run", action: "pc_media", params: { op } });
  }
  assert.deepEqual(
    s.records.map((r) => [r.tool, r.action, r.decision, r.confirm]),
    Array.from({ length: 4 }, () => ["pc_media", "media", "done", null]),
  );
});

test("pc_volume up / down ask with the step text (T38 level rule), logged confirm: level; set / mute / unmute do not", async () => {
  const s = await setup();
  await s.call("pc_volume", { op: "down" });
  assert.equal(s.asked[0]?.opts.confirm, true);
  assert.equal(s.asked[0]?.opts.summary, "Bilgisayarın sesi 10 puan kısılsın mı?");
  await s.call("pc_volume", { op: "up" });
  assert.equal(s.asked[1]?.opts.confirm, true);
  assert.equal(s.asked[1]?.opts.summary, "Bilgisayarın sesi 10 puan açılsın mı?");
  for (const args of [{ op: "set", percent: 30 }, { op: "mute" }, { op: "unmute" }]) {
    await s.call("pc_volume", args);
    assert.equal(s.asked.at(-1)?.opts.confirm, undefined, args.op);
    assert.equal(s.asked.at(-1)?.opts.summary, undefined, args.op);
  }
  assert.deepEqual(
    s.channel.sent.map((r) => r.params),
    [{ op: "down" }, { op: "up" }, { op: "set", percent: 30 }, { op: "mute" }, { op: "unmute" }],
  );
  assert.deepEqual(
    s.records.map((r) => r.confirm),
    ["level", "level", null, null, null],
  );
});

test("pc_volume up declined: nothing sent, one declined line with confirm: level", async () => {
  const s = await setup({ answer: () => ({ behavior: "deny", message: "no", reason: "declined" }) });
  const r = await s.call("pc_volume", { op: "up" });
  assert.equal(r.isError, true);
  assert.deepEqual(s.channel.sent, []);
  assert.deepEqual(s.records.map((x) => [x.decision, x.confirm]), [["declined", "level"]]);
});

test("pc_volume set needs percent (refused before the gate, no user text: tier 0 never sends it so); percent with another op is dropped", async () => {
  const s = await setup();
  const r = await s.call("pc_volume", { op: "set" });
  assert.equal(r.isError, true);
  assert.match(textOf(r), /needs percent/);
  assert.equal((r as { user?: unknown }).user, undefined);
  assert.deepEqual(s.asked, []);
  assert.deepEqual(s.channel.sent, []);
  assert.deepEqual(s.records.map((x) => x.decision), ["failed"]);
  await s.call("pc_volume", { op: "mute", percent: 40 });
  assert.deepEqual(s.channel.sent.at(-1)?.params, { op: "mute" });
  // Out of range: the schema refuses it before anything else.
  const bad = await s.call("pc_volume", { op: "set", percent: 101 });
  assert.equal(bad.isError, true);
  assert.equal(s.channel.sent.length, 1);
});

// ------------------------------------------------------------------ locked and fullscreen

test("locked and fullscreen: both tools run, no D8 ask, nothing added to the text", async () => {
  for (const state of [report({ locked: true }), report({ fullscreen: true }), report({ locked: true, fullscreen: true })]) {
    const s = await setup({ state });
    s.channel.answer = { ok: true, code: "done", data: {} };
    const r = await s.call("pc_media", { op: "pause" });
    assert.equal(textOf(r), "Duraklattım.");
    assert.equal(s.asked[0]?.opts.confirm, undefined);
    s.channel.answer = { ok: true, code: "done", data: { percent: 30, muted: false } };
    assert.equal(textOf(await s.call("pc_volume", { op: "set", percent: 30 })), "Bilgisayarın sesi yüzde 30.");
    assert.equal(s.asked[1]?.opts.confirm, undefined);
  }
});

// ------------------------------------------------------------------ texts

const done = (data?: unknown): PcResponse => ({ requestId: "r", ok: true, code: "done", ...(data !== undefined ? { data } : {}) });

test("done texts per op and answer data", () => {
  const media = (op: string, data?: unknown) => pcResponseText(PC_MEDIA_SPEC, done(data), { op }).text;
  assert.equal(media("pause", {}), "Duraklattım.");
  assert.equal(media("pause", { already: true }), "Zaten duraklatılmış.");
  assert.equal(media("play", {}), "Devam ettiriyorum.");
  assert.equal(media("play", { already: true }), "Zaten çalıyor.");
  assert.equal(media("next"), "Sonraki parçaya geçtim.");
  assert.equal(media("previous"), "Önceki parçaya döndüm.");
  const volume = (params: Record<string, unknown>, data?: unknown) => pcResponseText(PC_VOLUME_SPEC, done(data), params);
  assert.equal(volume({ op: "set", percent: 30 }, { percent: 30, muted: false }).text, "Bilgisayarın sesi yüzde 30.");
  assert.equal(volume({ op: "set", percent: 30 }).text, "Bilgisayarın sesi yüzde 30.", "no data: the asked level");
  assert.equal(volume({ op: "down" }, { percent: 40, muted: false }).text, "Bilgisayarın sesi yüzde 40.");
  assert.equal(volume({ op: "up" }, { percent: 100, muted: false }).text, "Bilgisayarın sesi yüzde 100.");
  assert.equal(volume({ op: "up" }, { percent: "x" }).text, "Tamam.", "a level that is not 0-100 is not spoken");
  assert.equal(volume({ op: "mute" }, { percent: 50, muted: true }).text, "Bilgisayarın sesini kapattım.");
  assert.equal(volume({ op: "mute" }, { percent: 50, muted: true, already: true }).text, "Ses zaten kapalı.");
  assert.equal(volume({ op: "unmute" }, { percent: 50, muted: false }).text, "Bilgisayarın sesini açtım.");
  // The user text is the same Turkish (tier 0 says it).
  const u = volume({ op: "mute" }, { muted: true });
  assert.deepEqual(u.user, { text: "Bilgisayarın sesini kapattım.", status: "done" });
});

test("no_media and the other codes: Turkish for the user, decision not_found for no_media", () => {
  const r = pcResponseText(PC_MEDIA_SPEC, { requestId: "r", ok: false, code: "no_media" });
  assert.equal(r.isError, true);
  assert.equal(r.user?.text, "Bilgisayarda çalan bir şey yok.");
  assert.match(r.text, /^Bilgisayarda çalan bir şey yok\. Tell the user/);
  assert.equal(PC_USER_TEXT.codes.no_media, PC_MEDIA_TEXT.noMedia);
  assert.equal(pcAnswerDecision({ requestId: "r", ok: false, code: "no_media" }), "not_found");
  assert.equal(pcResponseText(PC_VOLUME_SPEC, { requestId: "r", ok: false, code: "locked" }).user?.text, "Bilgisayar kilitli; komut çalıştırılmadı.");
  assert.equal(pcResponseText(PC_MEDIA_SPEC, { requestId: "r", ok: false, code: "unsupported" }).user?.text, PC_USER_TEXT.codes.unsupported);
  // An inconsistent `done` (ok:false) is not a success.
  assert.equal(pcResponseText(PC_MEDIA_SPEC, { requestId: "r", ok: false, code: "done" }).isError, true);
});

// ------------------------------------------------------------------ tier 0

const cfg = loadRouterFile(fileURLToPath(new URL("../../router.yaml", import.meta.url)));
const route = (text: string) =>
  new TieredRouter({ config: cfg, models: { 1: "m1", 2: "m2", 3: "m3" }, pc: { claim: () => undefined } }).route({ text, source: "text", device: "d" });

test("tier 0: the T77 phrasings run pc_media / pc_volume with the fixed op (and percent from <sayi>)", () => {
  const cases: Array<[string, string, string, Record<string, unknown>]> = [
    ["duraklat", "pc-media-pause", "pc_media", { op: "pause" }],
    ["müziği durdur", "pc-media-pause", "pc_media", { op: "pause" }],
    ["şarkıyı duraklat", "pc-media-pause", "pc_media", { op: "pause" }],
    ["videoyu durdur", "pc-media-pause", "pc_media", { op: "pause" }],
    ["müziğe devam et", "pc-media-play", "pc_media", { op: "play" }],
    ["şarkıya devam et", "pc-media-play", "pc_media", { op: "play" }],
    ["müziği devam ettir", "pc-media-play", "pc_media", { op: "play" }],
    ["müziği oynat", "pc-media-play", "pc_media", { op: "play" }],
    // T77.5: "aç / başlat / çalıştır" with the bare music word resume the PC too.
    ["müziği aç", "pc-media-play", "pc_media", { op: "play" }],
    ["Müziği açar mısın?", "pc-media-play", "pc_media", { op: "play" }],
    ["müzik aç", "pc-media-play", "pc_media", { op: "play" }],
    ["müziği başlat", "pc-media-play", "pc_media", { op: "play" }],
    ["müzik başlat", "pc-media-play", "pc_media", { op: "play" }],
    ["müziği çalıştır", "pc-media-play", "pc_media", { op: "play" }],
    ["bilgisayarda müziği aç", "pc-media-play", "pc_media", { op: "play" }],
    ["bilgisayardan müzik aç", "pc-media-play", "pc_media", { op: "play" }],
    // T82.4: "kapat" pauses; "tekrar", "bana" and "şarkıyı" resume like "müziği aç".
    ["müziği kapat", "pc-media-pause", "pc_media", { op: "pause" }],
    ["Müziği kapatır mısın?", "pc-media-pause", "pc_media", { op: "pause" }],
    ["müzik kapat", "pc-media-pause", "pc_media", { op: "pause" }],
    ["müzik durdur", "pc-media-pause", "pc_media", { op: "pause" }],
    ["bilgisayarda müziği kapat", "pc-media-pause", "pc_media", { op: "pause" }],
    ["müziği tekrar aç", "pc-media-play", "pc_media", { op: "play" }],
    ["bana müzik aç", "pc-media-play", "pc_media", { op: "play" }],
    ["bana müziği tekrar açar mısın", "pc-media-play", "pc_media", { op: "play" }],
    ["şarkıyı aç", "pc-media-play", "pc_media", { op: "play" }],
    ["bilgisayarda şarkıyı aç", "pc-media-play", "pc_media", { op: "play" }],
    ["sonraki şarkı", "pc-media-next", "pc_media", { op: "next" }],
    ["sonraki parça", "pc-media-next", "pc_media", { op: "next" }],
    ["şarkıyı geç", "pc-media-next", "pc_media", { op: "next" }],
    ["önceki şarkı", "pc-media-previous", "pc_media", { op: "previous" }],
    ["önceki şarkıya dön", "pc-media-previous", "pc_media", { op: "previous" }],
    ["sesi yüzde 30 yap", "pc-volume-set", "pc_volume", { op: "set", percent: 30 }],
    ["ses düzeyini %50'ye ayarla", "pc-volume-set", "pc_volume", { op: "set", percent: 50 }],
    ["sesi yüzde 0 yap", "pc-volume-set", "pc_volume", { op: "set", percent: 0 }],
    ["sesi kıs", "pc-volume-down", "pc_volume", { op: "down" }],
    ["sesi azalt", "pc-volume-down", "pc_volume", { op: "down" }],
    ["sesi aç", "pc-volume-up", "pc_volume", { op: "up" }],
    ["sesi artır", "pc-volume-up", "pc_volume", { op: "up" }],
    ["sesi yükselt", "pc-volume-up", "pc_volume", { op: "up" }],
    ["sesi kapat", "pc-mute", "pc_volume", { op: "mute" }],
    ["sessize al", "pc-mute", "pc_volume", { op: "mute" }],
    ["sesi geri aç", "pc-unmute", "pc_volume", { op: "unmute" }],
    ["sessizden çıkar", "pc-unmute", "pc_volume", { op: "unmute" }],
  ];
  for (const [text, rule, tool, args] of cases) {
    const d = route(text);
    assert.equal(d.tier, 0, text);
    assert.equal(d.rule, rule, text);
    assert.equal(d.direct?.service, PC_SERVICE, text);
    assert.equal(d.direct?.tool, tool, text);
    assert.deepEqual(d.direct && pcPlanCall(d.direct), { tool, args }, text);
  }
});

test("tier 0: bare 'devam et', <sayi> over 100 and a named HA speaker are not claimed; 'sesi aç' is never pc-open / device-on", () => {
  assert.notEqual(route("devam et").tier, 0);
  assert.notEqual(route("sesi 101 yap").tier, 0);
  assert.notEqual(route("sesi yüzde 150 yap").tier, 0);
  assert.notEqual(route("televizyonun sesini kıs").tier, 0);
  assert.ok(!["pc-open", "device-on"].includes(route("sesi aç").rule ?? ""));
  assert.equal(route("müziği durdur").rule, "pc-media-pause", "not device-off for something called 'müzik'");
  // The neighbours stay where they were.
  assert.equal(route("bilgisayarı kapat").rule, "pc-shutdown");
  assert.equal(route("bilgisayarı aç").rule, "pc-wake");
  assert.equal(route("salonu kapat").rule, "device-off");
});

test("tier 0 (T77.5): only the bare music word is the PC; Home Assistant names holding it, other targets and free wishes are not", () => {
  // A device whose name holds the word (or any other device) keeps its rule and its whole name.
  const ha: Array<[string, string, string]> = [
    ["salon ışığını aç", "light-on", "salon"],
    ["müzik odasının ışığını aç", "light-on", "müzik odasının"],
    ["müzik ışığını aç", "light-on", "müzik"],
    ["müzik setini aç", "device-on", "müzik setini"],
    ["müzik sistemini çalıştır", "device-on", "müzik sistemini"],
    ["medya oynatıcıyı aç", "device-on", "medya oynatıcıyı"],
    ["salondaki müziği aç", "device-on", "salondaki müziği"],
    ["salonu aç", "device-on", "salonu"],
    // T82.4: the same for turning off.
    ["salondaki hoparlörde müziği kapat", "device-off", "salondaki hoparlörde müziği"],
    ["salondaki müziği kapat", "device-off", "salondaki müziği"],
    ["salonda müzik durdur", "device-off", "salonda müzik"],
    ["müzik setini kapat", "device-off", "müzik setini"],
    ["müzik ışığını kapat", "light-off", "müzik"],
    ["salonda şarkıyı aç", "device-on", "salonda şarkıyı"],
    ["salonda müziği tekrar aç", "device-on", "salonda müziği tekrar"],
  ];
  for (const [text, rule, name] of ha) {
    const d = route(text);
    assert.equal(d.rule, rule, text);
    assert.equal(d.direct?.service, "home-assistant", text);
    assert.equal(d.direct?.name, name, text);
  }
  for (const text of ["müzik çal", "müzik açık mı", "müziği açma", "tarkan müziği çal", "müziği aç ve sesi kıs"]) {
    assert.notEqual(route(text).rule, "pc-media-play", text);
  }
  for (const text of ["müziği kapatma", "müzik kapalı mı", "müziği kapat ve ışığı aç", "bana tarkan müziği aç", "bana şarkı aç"]) {
    assert.ok(!["pc-media-pause", "pc-media-play"].includes(route(text).rule ?? ""), text);
  }
  // The other PC rules keep theirs, also when "müzik" is a target with a row of its own name.
  const claimed = new TieredRouter({
    config: cfg,
    models: { 1: "m1", 2: "m2", 3: "m3" },
    pc: { claim: (name) => ({ tool: "pc_open_site", args: { site: name }, rowId: "r", label: name }) },
  });
  assert.equal(claimed.route({ text: "youtube müziği aç", source: "text", device: "d" }).rule, "pc-open");
  assert.equal(claimed.route({ text: "müziği aç", source: "text", device: "d" }).rule, "pc-media-play");
  assert.equal(route("sesi aç").rule, "pc-volume-up");
});

test("tier 0 (T77.5): 'müziği aç' end to end: resumes, already playing, no session, PC off (no call, no model), row off", async () => {
  const d = route("müziği aç").direct;
  assert.ok(d);
  const s = await setup();
  const run = () =>
    runPcDirectPlan(d, {
      state: () => s.tracker.snapshot().state,
      call: async (tool, args) => ({ result: await s.call(tool, args), gate: { behavior: "allow", updatedInput: args }, aborted: false }),
    });
  assert.deepEqual(await run(), { kind: "reply", text: "Devam ettiriyorum.", status: "done" });
  assert.deepEqual(s.channel.sent, [{ op: "run", action: "pc_media", params: { op: "play" } }]);
  assert.equal(s.asked[0]?.opts.confirm, undefined, "write: no ask");
  s.channel.answer = { ok: true, code: "done", data: { already: true } };
  assert.deepEqual(await run(), { kind: "reply", text: "Zaten çalıyor.", status: "done" });
  // No media session: a short answer; no fallback to the model and nothing opened.
  s.channel.answer = { ok: false, code: "no_media" };
  s.channel.sent = [];
  assert.deepEqual(await run(), { kind: "reply", text: "Bilgisayarda çalan bir şey yok.", status: "error" });
  assert.deepEqual(s.channel.sent.map((r) => r.action), ["pc_media"]);
  // Switched-off row: refused before the gate, nothing sent.
  s.channel.sent = [];
  s.asked.length = 0;
  for (const row of (await s.store.list()).rows) await s.store.setEnabled(MANAGER, row.rowId, false);
  const refused = await run();
  assert.equal(refused.kind, "reply");
  assert.deepEqual([s.channel.sent, s.asked], [[], []]);
  const off = await runPcDirectPlan(d, { state: () => "off", call: async () => assert.fail("no call while the PC is off") });
  assert.deepEqual(off, { kind: "reply", text: "Bilgisayar kapalı. Bu komut şu an çalışmıyor.", status: "error" });
});

test("router.yaml validation: op is required and per tool on pc_media / pc_volume, <sayi> only with pc_volume set", () => {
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
  assert.deepEqual(problems(rule('    patterns: ["duraklat"]\n    service: shadow-pc\n    tool: pc_media\n    op: pause\n')), []);
  assert.deepEqual(problems(rule('    patterns: ["sesi <sayi> yap"]\n    service: shadow-pc\n    tool: pc_volume\n    op: set\n')), []);
  assert.match(problems(rule('    patterns: ["duraklat"]\n    service: shadow-pc\n    tool: pc_media\n')).join(), /pc_media rules need op/);
  assert.match(problems(rule('    patterns: ["duraklat"]\n    service: shadow-pc\n    tool: pc_media\n    op: stop\n')).join(), /pc_media rules need op/);
  assert.match(problems(rule('    patterns: ["duraklat"]\n    service: shadow-pc\n    tool: pc_media\n    op: mute\n')).join(), /pc_media rules need op/);
  assert.match(problems(rule('    patterns: ["sesi yap"]\n    service: shadow-pc\n    tool: pc_volume\n    op: set\n')).join(), /pc_volume set patterns need <sayi>/);
  assert.match(problems(rule('    patterns: ["sesi <sayi> kıs"]\n    service: shadow-pc\n    tool: pc_volume\n    op: down\n')).join(), /no <ad> or <sayi>/);
  assert.match(problems(rule('    patterns: ["ekranı kilitle"]\n    service: shadow-pc\n    tool: pc_lock\n    op: pause\n')).join(), /only allowed on pc_media \/ pc_volume rules/);
  assert.match(
    problems(rule('    patterns: ["<ad> aç"]\n    service: home-assistant\n    tool: intent__HassTurnOn\n    domains: [light]\n    reply: "x"\n    op: up\n')).join(),
    /only allowed on pc_media \/ pc_volume rules/,
  );
  assert.match(problems('version: 1\nrules:\n  - id: r\n    tier: 2\n    patterns: ["x"]\n    op: up\n').join(), /only allowed on tier 0 rules/);
});

const plan = (extra: Partial<DirectPlan>): DirectPlan => ({
  rule: "r",
  service: PC_SERVICE,
  tool: "pc_volume",
  areaAliases: [],
  domains: [],
  keywords: [],
  reply: "",
  maxItems: 4,
  messages: cfg.direct.messages,
  ...extra,
});

test("tier 0: a declined step ask uses direct.messages; PC off answers the state text without a call", async () => {
  const calls: Array<[string, Record<string, unknown>]> = [];
  const declined = await runPcDirectPlan(plan({ pcArgs: { op: "down" } }), {
    state: () => "full",
    call: async (tool, args) => {
      calls.push([tool, args]);
      return { result: { content: [{ type: "text", text: "no" }], isError: true }, gate: { behavior: "deny", message: "no", reason: "declined" }, aborted: false };
    },
  });
  assert.deepEqual(declined, { kind: "reply", text: cfg.direct.messages.declined, status: "denied" });
  assert.deepEqual(calls, [["pc_volume", { op: "down" }]]);
  const off = await runPcDirectPlan(plan({ tool: "pc_media", pcArgs: { op: "pause" } }), {
    state: () => "off",
    call: async () => assert.fail("no call while the PC is off"),
  });
  assert.deepEqual(off, { kind: "reply", text: PC_DIRECT_TEXT.state("off"), status: "error" });
  assert.equal(PC_DIRECT_TEXT.state("off"), "Bilgisayar kapalı. Bu komut şu an çalışmıyor.");
});
