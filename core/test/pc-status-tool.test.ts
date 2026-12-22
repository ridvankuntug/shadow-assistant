/**
 * T68.1: the read-only `pc_status` model tool (pc/status-tool.ts) on the
 * `shadow-wake` service. Connected / not connected / never seen, the modes,
 * the last-seen tracking, the code-fixed `read` level and that the tool is
 * shown in every PC state (unlike `pc_wake` and the `shadow-pc` tools).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { McpGateway, type GatewayGate } from "../src/mcp-gateway.js";
import { PcStateTracker, type AgentStateReport } from "../src/pc-state.js";
import { combineAvailability, pcToolAvailability } from "../src/pc/tool-availability.js";
import {
  formatSeen,
  PC_STATUS_TEXT,
  PC_STATUS_TOOL,
  pcStatusText,
  trackPcLastSeen,
  type PcAgentView,
} from "../src/pc/status-tool.js";
import { WAKE_SERVICE, WAKE_TOOL, wakeService, wakeServiceDef, wakeToolAvailability } from "../src/pc/wake-tool.js";
import { PermissionPolicy } from "../src/permissions.js";

const FULL: AgentStateReport = { session: "active", tray: true, pc: { locked: false, fullscreen: false, gameMode: false } };
const NO_SESSION: AgentStateReport = { session: "none", tray: false, pc: null };
const ctx = () => ({ signal: new AbortController().signal, toolUseID: "t" });
const MIN = 60_000;

function setup(o: { readOnly?: boolean } = {}) {
  let t = 1_000_000_000_000;
  const now = () => t;
  const tracker = new PcStateTracker(now);
  const seen = trackPcLastSeen(tracker, now);
  let agent: PcAgentView | null = null;
  const svc = wakeService({
    wake: { wake: async () => ({ result: "sent", waitS: 1 }) },
    state: () => tracker.state,
    status: { snapshot: () => tracker.snapshot(), agent: () => agent, lastSeen: seen.get, now },
  });
  const policy = new PermissionPolicy([svc.def], { readOnly: o.readOnly ?? false });
  const asked: string[] = [];
  const gate: GatewayGate = async (name, input) => {
    asked.push(name);
    const { level } = policy.levelFor(name);
    if (o.readOnly && level !== "read") return { behavior: "deny", message: "read-only" };
    if (level === "confirm") return { behavior: "deny", message: "confirmation needed" };
    return { behavior: "allow", updatedInput: input };
  };
  const gw = new McpGateway({
    availability: combineAvailability(pcToolAvailability(tracker), wakeToolAvailability(tracker)),
    sources: [svc.source],
  });
  const call = async () => {
    const r = await gw.call(WAKE_SERVICE, PC_STATUS_TOOL, {}, gate, ctx());
    assert.equal(r.isError, false);
    return r.content[0]!.text;
  };
  return {
    tracker,
    gw,
    asked,
    call,
    advance: (ms: number) => (t += ms),
    setAgent: (a: PcAgentView | null) => (agent = a),
    now,
  };
}

test("pc_status is listed in every PC state (pc_wake only while off / dev)", async () => {
  const s = setup();
  const names = async () => (await s.gw.listTools(WAKE_SERVICE)).map((t) => t.name);
  assert.deepEqual(await names(), [WAKE_TOOL, PC_STATUS_TOOL], "off");
  s.tracker.report(NO_SESSION);
  assert.deepEqual(await names(), [PC_STATUS_TOOL], "no_session");
  s.tracker.report(FULL);
  assert.deepEqual(await names(), [PC_STATUS_TOOL], "full");
  s.tracker.enterDev();
  assert.deepEqual(await names(), [WAKE_TOOL, PC_STATUS_TOOL], "dev");
});

test("never seen since start: short off-or-asleep summary", async () => {
  const s = setup();
  const text = await s.call();
  assert.match(text, /^Bilgisayar: büyük olasılıkla kapalı veya uykuda \(Shadow ajanı bağlı değil\)\./);
  assert.doesNotMatch(text, /ayırt edilemez/);
  assert.match(text, /hiç bağlanmadı/);
  assert.match(text, /Geliştirme kipi: hayır\./);
  assert.doesNotMatch(text, /Ajan sürümü/);
  assert.ok(text.endsWith(PC_STATUS_TEXT.tailOff));
});

test("connected (full): on, agent version, connection time and the desktop flags incl. game mode", async () => {
  const s = setup();
  s.setAgent({ version: "0.2.61", connectedAt: s.now() });
  s.tracker.report({ ...FULL, pc: { locked: true, fullscreen: false, gameMode: true } });
  s.advance(5 * MIN);
  const text = await s.call();
  assert.match(text, /^Bilgisayar: açık \(Shadow ajanı bağlı\)\./);
  assert.match(text, /Ajan kanalı: bağlı \(bağlantı: .*5 dakika önce\)\)\./);
  assert.match(text, /Ajan sürümü: <dis_veri kaynak="bilgisayar">0\.2\.61<\/dis_veri>\./);
  assert.match(text, /Kilitli: evet\. Tam ekran: hayır\. Oyun kipi: evet\./);
  assert.match(text, /Geliştirme kipi: hayır\./);
});

test("connected without a session: on, no desktop flags, no version when the agent sent none", async () => {
  const s = setup();
  s.setAgent({ connectedAt: s.now() });
  s.tracker.report(NO_SESSION);
  const text = await s.call();
  assert.match(text, /^Bilgisayar: açık \(Shadow ajanı bağlı\)\./);
  assert.match(text, /Oturum: açık değil/);
  assert.doesNotMatch(text, /Oyun kipi|Ajan sürümü/);
});

test("disconnected after being seen: last-seen time; the agent view is not used while off", async () => {
  const s = setup();
  s.setAgent({ version: "0.2.61", connectedAt: s.now() });
  s.tracker.report(FULL);
  s.advance(10 * MIN);
  s.tracker.disconnected();
  s.advance(2 * 60 * MIN);
  const text = await s.call();
  assert.match(text, /^Bilgisayar: büyük olasılıkla kapalı veya uykuda \(Shadow ajanı bağlı değil\)\./);
  assert.match(text, /Ajan kanalı: bağlı değil\. Son görülme: \d{4}-\d{2}-\d{2} \d{2}:\d{2} \(2 saat önce\)\./);
  assert.doesNotMatch(text, /Ajan sürümü/);
});

test("development mode: says so, likely on; last seen is the switch", async () => {
  const s = setup();
  s.tracker.report(FULL);
  s.advance(3 * MIN);
  s.tracker.enterDev();
  s.advance(MIN);
  const text = await s.call();
  assert.match(text, /^Bilgisayar: geliştirme kipinde \(büyük olasılıkla açık/);
  assert.match(text, /Son görülme: .*\(1 dakika önce\)/);
  assert.match(text, /Geliştirme kipi: evet\./);
});

test("development switch while the agent is still connected: says so, with its version", async () => {
  const s = setup();
  s.setAgent({ version: "0.2.61", connectedAt: s.now() });
  s.tracker.report(FULL);
  s.tracker.enterDev(); // the channel closes only after the service's ack
  const text = await s.call();
  assert.match(text, /^Bilgisayar: geliştirme kipinde/);
  assert.match(text, /Ajan kanalı: bağlı, geliştirme kipine geçerken kapanmak üzere\. Ajan sürümü: <dis_veri kaynak="bilgisayar">0\.2\.61<\/dis_veri>\./);
  assert.doesNotMatch(text, /bağlı değil/);
});

test("level read, code-fixed: runs without confirmation, also in read-only mode", async () => {
  assert.equal(new PermissionPolicy([wakeServiceDef()]).levelFor(`mcp__${WAKE_SERVICE}__${PC_STATUS_TOOL}`).level, "read");
  const s = setup({ readOnly: true });
  await s.call();
  assert.deepEqual(s.asked, [`mcp__${WAKE_SERVICE}__${PC_STATUS_TOOL}`]);
});

test("without status options the service lists only pc_wake (unchanged)", async () => {
  const tracker = new PcStateTracker();
  const svc = wakeService({ wake: { wake: async () => ({ result: "sent" }) }, state: () => tracker.state });
  assert.deepEqual(svc.source.kind === "local" ? svc.source.tools.map((t) => t.name) : [], [WAKE_TOOL]);
});

test("trackPcLastSeen: only a move out of a connected state counts; dispose stops it", () => {
  let t = 100;
  const tracker = new PcStateTracker(() => t);
  const seen = trackPcLastSeen(tracker, () => t);
  tracker.disconnected(); // off -> off: nothing
  assert.equal(seen.get(), null);
  tracker.report(NO_SESSION);
  t = 200;
  tracker.report(FULL); // still connected
  assert.equal(seen.get(), null);
  t = 300;
  tracker.disconnected();
  assert.equal(seen.get(), 300);
  seen.dispose();
  tracker.report(FULL);
  t = 400;
  tracker.disconnected();
  assert.equal(seen.get(), 300);
});

test("formatSeen: relative part per range", () => {
  const n = 10_000_000_000;
  assert.match(formatSeen(n - 30_000, n), /\(az önce\)$/);
  assert.match(formatSeen(n - 59 * MIN, n), /\(59 dakika önce\)$/);
  assert.match(formatSeen(n - 25 * 60 * MIN, n), /\(1 gün önce\)$/);
  assert.match(pcStatusText({ snapshot: () => ({ state: "off", since: 0, pc: null }), agent: () => null, lastSeen: () => null }), /hiç bağlanmadı/);
});
