/**
 * T65.1: the `pc_wake` model tool (pc/wake-tool.ts). Visibility and wording per
 * PC state (offered while `off`, not offered but callable in `dev`, hidden while
 * the PC is on), the code-fixed level, the result texts and the reserved name.
 * The wake client is a fake: nothing here reaches wake-svc.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { McpGateway, type GatewayGate } from "../src/mcp-gateway.js";
import { PcStateTracker, type AgentStateReport } from "../src/pc-state.js";
import { combineAvailability, PC_SERVICE, pcToolAvailability } from "../src/pc/tool-availability.js";
import {
  WAKE_SERVICE,
  WAKE_TOOL,
  WAKE_TOOL_TEXT,
  WAKE_USER_TEXT,
  wakeService,
  wakeServiceDef,
  wakeToolAvailability,
  wakeToolDescription,
  wakeToolText,
  type WakeRequester,
} from "../src/pc/wake-tool.js";
import { PermissionPolicy } from "../src/permissions.js";
import { parseServices, ServicesConfigError } from "../src/services.js";
import { wakeMessage, WAKE_RESULT_CODES, type WakeResult } from "../src/wake.js";

const FULL: AgentStateReport = { session: "active", tray: true, pc: { locked: false, fullscreen: false, gameMode: false } };
const NO_SESSION: AgentStateReport = { session: "none", tray: false, pc: null };
const ctx = () => ({ signal: new AbortController().signal, toolUseID: "t" });

class FakeWake implements WakeRequester {
  calls: string[] = [];
  answer: WakeResult = { result: "sent", waitS: 240 };
  async wake(caller: string): Promise<WakeResult> {
    this.calls.push(caller);
    return this.answer;
  }
}

function setup(o: { readOnly?: boolean } = {}) {
  const tracker = new PcStateTracker();
  const wake = new FakeWake();
  const svc = wakeService({ wake, state: () => tracker.state });
  const policy = new PermissionPolicy([svc.def], { readOnly: o.readOnly ?? false });
  const asked: string[] = [];
  // The gate as Session builds it: read-only denies every level but read; `write` runs; `confirm` would ask.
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
  return { tracker, wake, gw, gate, asked };
}

const listed = async (gw: McpGateway) => gw.listTools(WAKE_SERVICE);

test("visibility: offered while off and dev, hidden while the PC is on (no_session / full)", async () => {
  const s = setup();
  assert.deepEqual((await listed(s.gw)).map((t) => t.name), [WAKE_TOOL], "off");
  s.tracker.report(NO_SESSION);
  assert.deepEqual(await listed(s.gw), [], "no_session");
  s.tracker.report(FULL);
  assert.deepEqual(await listed(s.gw), [], "full");
  s.tracker.enterDev();
  assert.deepEqual((await listed(s.gw)).map((t) => t.name), [WAKE_TOOL], "dev");
  s.tracker.disconnected(); // dev is held after a drop
  assert.deepEqual((await listed(s.gw)).map((t) => t.name), [WAKE_TOOL], "dev held");
});

test("wording: off suggests waking; dev says not to offer it, only on an explicit request", async () => {
  const s = setup();
  const off = (await listed(s.gw))[0]!.description!;
  assert.equal(off, wakeToolDescription("off"));
  assert.match(off, /Bilgisayar şu an kapalı/);
  assert.match(off, /uyandırmayı öner/);
  s.tracker.enterDev();
  const dev = (await listed(s.gw))[0]!.description!;
  assert.equal(dev, wakeToolDescription("dev"));
  assert.match(dev, /geliştirme kipinde/);
  assert.match(dev, /kendiliğinden önerme/);
  assert.match(dev, /açıkça/);
  for (const d of [off, dev]) assert.match(d, /Home Assistant/);
});

test("a change of the PC state name announces shadow-wake again; desktop flags do not", () => {
  const s = setup();
  const changed: string[] = [];
  s.gw.onToolsChanged((svc) => changed.push(svc));
  s.tracker.report(FULL);
  s.tracker.report({ ...FULL, pc: { locked: true, fullscreen: false, gameMode: false } }); // flags only: nothing
  s.tracker.enterDev();
  assert.deepEqual(changed, [WAKE_SERVICE, WAKE_SERVICE]);
});

test("combined with the PC tools: each service keeps its own rule (PC tools hidden while off, the wake tool while on)", async () => {
  const tracker = new PcStateTracker();
  const svc = wakeService({ wake: new FakeWake(), state: () => tracker.state });
  const pcTool = { name: "pc_sleep", description: "x", shape: {}, handler: async () => ({ text: "ok", isError: false }) };
  const gw = new McpGateway({
    availability: combineAvailability(pcToolAvailability(tracker), wakeToolAvailability(tracker)),
    sources: [svc.source, { kind: "local", service: PC_SERVICE, tools: [pcTool] }],
  });
  const changed: string[] = [];
  gw.onToolsChanged((x) => changed.push(x));
  const names = async (service: string) => (await gw.listTools(service)).map((t) => t.name);
  assert.deepEqual([await names(PC_SERVICE), await names(WAKE_SERVICE)], [[], [WAKE_TOOL]]);
  tracker.report(NO_SESSION);
  assert.deepEqual([await names(PC_SERVICE), await names(WAKE_SERVICE)], [["pc_sleep"], []]);
  assert.deepEqual(changed.sort(), [PC_SERVICE, WAKE_SERVICE]);
});

test("off: the call runs without a confirmation (level write) and reports the result to the model", async () => {
  const s = setup();
  const r = await s.gw.call(WAKE_SERVICE, WAKE_TOOL, {}, s.gate, ctx());
  assert.equal(r.isError, false);
  assert.match(r.content[0]!.text, /^Uyandırma isteği gönderildi\./);
  assert.match(r.content[0]!.text, /do not call the tool again/);
  assert.deepEqual(s.wake.calls, ["tool"]);
  assert.deepEqual(s.asked, [`mcp__${WAKE_SERVICE}__${WAKE_TOOL}`]);
});

test("dev: not offered, but an explicit request still runs (P2)", async () => {
  const s = setup();
  s.tracker.enterDev();
  const r = await s.gw.call(WAKE_SERVICE, WAKE_TOOL, {}, s.gate, ctx());
  assert.equal(r.isError, false);
  assert.deepEqual(s.wake.calls, ["tool"]);
});

test("PC on: a call (racing the change) is refused before the gate; wake-svc is not asked", async () => {
  const s = setup();
  s.tracker.report(FULL);
  const r = await s.gw.call(WAKE_SERVICE, WAKE_TOOL, {}, s.gate, ctx());
  assert.deepEqual(r, { content: [{ type: "text", text: WAKE_TOOL_TEXT.alreadyOn }], isError: true });
  assert.deepEqual(s.wake.calls, []);
  assert.deepEqual(s.asked, []);
});

test("read-only mode denies the wake (write level); nothing is sent", async () => {
  const s = setup({ readOnly: true });
  const r = await s.gw.call(WAKE_SERVICE, WAKE_TOOL, {}, s.gate, ctx());
  assert.equal(r.isError, true);
  assert.deepEqual(s.wake.calls, []);
});

test("every result has its text; only sent / rate_limited are not errors", async () => {
  const s = setup();
  for (const result of WAKE_RESULT_CODES) {
    s.wake.answer = { result, ...(result === "locked" || result === "rate_limited" ? { retryAfterS: 30 } : {}) };
    const r = await s.gw.call(WAKE_SERVICE, WAKE_TOOL, {}, s.gate, ctx());
    assert.equal(r.content[0]!.text, wakeToolText(s.wake.answer).text, result);
    assert.ok(r.content[0]!.text.startsWith(wakeMessage(s.wake.answer)), result);
    assert.equal(r.isError, result !== "sent" && result !== "rate_limited", result);
  }
});

test("level is code-fixed: pc_wake write, an unknown tool confirm; services.yaml cannot use the name", () => {
  const policy = new PermissionPolicy([wakeServiceDef()]);
  assert.equal(policy.levelFor(`mcp__${WAKE_SERVICE}__${WAKE_TOOL}`).level, "write");
  assert.equal(policy.levelFor(`mcp__${WAKE_SERVICE}__other`).level, "confirm");
  assert.throws(
    () => parseServices(["services:", "  - name: shadow-wake", "    kind: mcp", "    url: http://localhost:1/sse"].join("\n"), {}),
    (err: unknown) => err instanceof ServicesConfigError && err.problems.some((p) => p.includes("'shadow-wake'") && p.includes("reserved")),
  );
});

// T68.3: the handler itself checks the agent channel before asking wake-svc.
function handlerSetup(agent: { connectedAt: number } | null) {
  const tracker = new PcStateTracker();
  const wake = new FakeWake();
  const svc = wakeService({
    wake,
    state: () => tracker.state,
    status: { snapshot: () => tracker.snapshot(), agent: () => agent, lastSeen: () => null },
  });
  const tool = svc.source.kind === "local" ? svc.source.tools.find((t) => t.name === WAKE_TOOL) : undefined;
  assert.ok(tool);
  return { tracker, wake, run: () => tool.handler({}) };
}

test("T68.3: agent connected (a call racing the change past the gate): 'zaten açık', wake-svc is not asked", async () => {
  for (const report of [NO_SESSION, FULL]) {
    const s = handlerSetup({ connectedAt: 1 });
    s.tracker.report(report);
    assert.deepEqual(await s.run(), { text: WAKE_TOOL_TEXT.agentConnected, isError: false, user: { text: WAKE_USER_TEXT.alreadyOn, status: "done" } });
    assert.match(WAKE_TOOL_TEXT.agentConnected, /zaten açık \(Shadow ajanı bağlı\)/);
    assert.deepEqual(s.wake.calls, []);
  }
});

test("T68.3: dev with the agent still there (channel closing): 'zaten açık', nothing sent", async () => {
  const s = handlerSetup({ connectedAt: 1 });
  s.tracker.enterDev();
  assert.deepEqual(await s.run(), { text: WAKE_TOOL_TEXT.agentConnected, isError: false, user: { text: WAKE_USER_TEXT.alreadyOn, status: "done" } });
  assert.deepEqual(s.wake.calls, []);
});

test("T68.3: not connected (off, dev without the agent): sends as before", async () => {
  const off = handlerSetup(null);
  assert.deepEqual(await off.run(), wakeToolText({ result: "sent", waitS: 240 }));
  assert.deepEqual(off.wake.calls, ["tool"]);
  const dev = handlerSetup(null);
  dev.tracker.enterDev();
  assert.deepEqual(await dev.run(), wakeToolText({ result: "sent", waitS: 240 }));
  assert.deepEqual(dev.wake.calls, ["tool"]);
});

test("T36.1: every result carries the user text tier 0 says (the wake message, without the model tail)", () => {
  for (const result of WAKE_RESULT_CODES) {
    const r: WakeResult = { result };
    const ok = result === "sent" || result === "rate_limited";
    assert.deepEqual(wakeToolText(r).user, { text: wakeMessage(r), status: ok ? "done" : "error" }, result);
    assert.doesNotMatch(wakeToolText(r).user?.text ?? "", /Tell the user/, result);
  }
});
