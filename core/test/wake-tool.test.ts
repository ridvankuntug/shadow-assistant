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
  WAKE_CONNECT_WAIT_MS,
  WAKE_NOTIFICATION,
  WAKE_TOOL_TEXT,
  WAKE_TURN_CHECK_MS,
  WAKE_USER_TEXT,
  WAKE_WAIT_MARGIN_MS,
  wakeService,
  wakeServiceDef,
  wakeToolAvailability,
  wakeToolDescription,
  wakeToolText,
  type WakeNotice,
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

// T68.3 (second half): after a `sent` the handler waits for the agent channel. Short limits only.
function waitSetup(
  o: { waitMs?: number; connectAfterWake?: boolean; answer?: WakeResult; notify?: (n: WakeNotice) => Promise<unknown>; log?: (m: string) => void } = {},
) {
  const tracker = new PcStateTracker();
  let listeners = 0;
  const wake: WakeRequester & { calls: string[] } = {
    calls: [],
    async wake(caller) {
      this.calls.push(caller);
      if (o.connectAfterWake) setTimeout(() => tracker.report(NO_SESSION), 5);
      return o.answer ?? { result: "sent", waitS: 240 };
    },
  };
  const svc = wakeService({
    wake,
    state: () => tracker.state,
    subscribe: (l) => {
      listeners++;
      const off = tracker.subscribe(l);
      return () => (listeners--, off());
    },
    ...(o.waitMs !== undefined ? { connectWaitMs: o.waitMs } : {}),
    ...(o.notify ? { notify: o.notify } : {}),
    ...(o.log ? { log: o.log } : {}),
  });
  const tool = svc.source.kind === "local" ? svc.source.tools.find((t) => t.name === WAKE_TOOL) : undefined;
  assert.ok(tool);
  // A frozen gateway clock: what is left of a limit is exactly what the test gave (no real-time slack).
  const gw = new McpGateway({ availability: wakeToolAvailability(tracker), sources: [svc.source], now: () => 1_000_000 });
  const gate: GatewayGate = async (_n, input) => ({ behavior: "allow", updatedInput: input });
  return { tracker, wake, tool, gw, gate, listeners: () => listeners };
}

const sent: WakeResult = { result: "sent", waitS: 240 };

test("T68.3: the wait limit is ~2 min, in one place", () => {
  assert.equal(WAKE_CONNECT_WAIT_MS, 120_000);
});

test("T68.3: the agent connects during the wait: 'açıldı' at once (not after the limit), no listener left", async () => {
  const s = waitSetup({ waitMs: 60_000, connectAfterWake: true });
  const started = Date.now();
  const r = await s.tool.handler({}, { origin: {}, toolUseID: "t", signal: new AbortController().signal });
  assert.ok(Date.now() - started < 5_000);
  assert.equal(r.isError, false);
  assert.match(r.text, /bilgisayar açıldı/);
  assert.match(r.text, /do not call the tool again/);
  assert.deepEqual(r.user, { text: WAKE_USER_TEXT.connected, status: "done" });
  assert.equal(s.listeners(), 0);
});

test("T68.3: no agent within the limit: 'henüz bağlanmadı' (not an error), no listener left", async () => {
  const s = waitSetup({ waitMs: 20 });
  const r = await s.tool.handler({}, { origin: {}, toolUseID: "t" });
  assert.equal(r.isError, false);
  assert.ok(r.text.startsWith(WAKE_USER_TEXT.notYet(240)));
  assert.deepEqual(r.user, { text: WAKE_USER_TEXT.notYet(240), status: "done" });
  assert.match(WAKE_USER_TEXT.notYet(240), /henüz bağlanmadı/);
  assert.equal(s.listeners(), 0);
});

test("T68.3: a cancel or an ended turn stops the wait with the plain 'gönderildi' text", async () => {
  const s = waitSetup({ waitMs: 60_000 });
  const ac = new AbortController();
  const p = s.tool.handler({}, { origin: {}, toolUseID: "t", signal: ac.signal });
  setTimeout(() => ac.abort(), 5);
  assert.deepEqual(await p, wakeToolText(sent));
  assert.equal(s.listeners(), 0);
  // The turn ended (no abort): noticed at the next state change.
  let current = true;
  const q = s.tool.handler({}, { origin: {}, toolUseID: "t", isCurrent: () => current });
  setTimeout(() => ((current = false), s.tracker.enterDev()), 5);
  assert.deepEqual(await q, wakeToolText(sent));
  assert.equal(s.listeners(), 0);
  // Already cancelled when the wake returns: no wait at all.
  const done = new AbortController();
  done.abort();
  assert.deepEqual(await s.tool.handler({}, { origin: {}, toolUseID: "t", signal: done.signal }), wakeToolText(sent));
  assert.equal(s.listeners(), 0);
});

test("T68.3: other results answer at once (no wait)", async () => {
  for (const answer of [{ result: "rate_limited", retryAfterS: 5 }, { result: "unreachable" }] as WakeResult[]) {
    const s = waitSetup({ waitMs: 60_000, answer });
    assert.deepEqual(await s.tool.handler({}, { origin: {}, toolUseID: "t" }), wakeToolText(answer));
    assert.equal(s.listeners(), 0);
  }
});

test("T68.3: the wait ends before the caller's time limit (the SDK's per-call limit through the gateway)", async () => {
  // Limit just above the margin: the wait gets the 30 ms left over and ends as 'henüz bağlanmadı', before the caller gives up.
  const s = waitSetup({ waitMs: 60_000 });
  const started = Date.now();
  const r = await s.gw.call(WAKE_SERVICE, WAKE_TOOL, {}, s.gate, { ...ctx(), timeoutMs: WAKE_WAIT_MARGIN_MS + 30 });
  assert.ok(Date.now() - started < WAKE_WAIT_MARGIN_MS);
  assert.equal(r.isError, false);
  assert.ok(r.content[0]!.text.startsWith(WAKE_USER_TEXT.notYet(240)));
  // Not even the margin left: no wait, the plain 'gönderildi' text.
  const t = waitSetup({ waitMs: 60_000 });
  const r2 = await t.gw.call(WAKE_SERVICE, WAKE_TOOL, {}, t.gate, { ...ctx(), timeoutMs: WAKE_WAIT_MARGIN_MS });
  assert.equal(r2.content[0]!.text, wakeToolText(sent).text);
  assert.equal(t.listeners(), 0);
  // Through the gateway the agent connecting still ends it early.
  const u = waitSetup({ waitMs: 60_000, connectAfterWake: true });
  const r3 = await u.gw.call(WAKE_SERVICE, WAKE_TOOL, {}, u.gate, { ...ctx(), timeoutMs: 100_000 });
  assert.match(r3.content[0]!.text, /bilgisayar açıldı/);
});

test("T68.3: connected by the time the wake returns: 'açıldı' without waiting", async () => {
  const s = waitSetup({ waitMs: 60_000 });
  const wake = s.wake.wake.bind(s.wake);
  s.wake.wake = async (caller) => {
    const r = await wake(caller);
    s.tracker.report(FULL);
    return r;
  };
  const r = await s.tool.handler({}, { origin: {}, toolUseID: "t" });
  assert.deepEqual(r.user, { text: WAKE_USER_TEXT.connected, status: "done" });
  assert.equal(s.listeners(), 0);
});

test("T68.3: the wait ends before the model turn's own limit (BoundGate.timeLeftMs), whichever limit is nearer", async () => {
  const s = waitSetup({ waitMs: 60_000 });
  const bound = (left: number): GatewayGate =>
    Object.assign(s.gate, { bindTurn: () => ({ gate: s.gate, isCurrent: () => true, timeLeftMs: () => left }) });
  // The turn has 30 ms beyond the margin, the SDK call much more: the turn's limit counts.
  const started = Date.now();
  const r = await s.gw.call(WAKE_SERVICE, WAKE_TOOL, {}, bound(WAKE_WAIT_MARGIN_MS + 30), { ...ctx(), timeoutMs: 100_000 });
  assert.ok(Date.now() - started < WAKE_WAIT_MARGIN_MS);
  assert.ok(r.content[0]!.text.startsWith(WAKE_USER_TEXT.notYet(240)));
  // The turn has no time left for a wait: the plain 'gönderildi' text, without an SDK limit too.
  const t = waitSetup({ waitMs: 60_000 });
  const r2 = await t.gw.call(WAKE_SERVICE, WAKE_TOOL, {}, Object.assign(t.gate, { bindTurn: () => ({ gate: t.gate, isCurrent: () => true, timeLeftMs: () => WAKE_WAIT_MARGIN_MS }) }), ctx());
  assert.equal(r2.content[0]!.text, wakeToolText(sent).text);
  assert.equal(t.listeners(), 0);
});

test("T68.3: a turn that ends without a cancel or a state change is noticed by the periodic check", async () => {
  const s = waitSetup({ waitMs: 60_000 });
  let current = true;
  const started = Date.now();
  const p = s.tool.handler({}, { origin: {}, toolUseID: "t", isCurrent: () => current });
  setTimeout(() => (current = false), 5);
  assert.deepEqual(await p, wakeToolText(sent));
  assert.ok(Date.now() - started < 3 * WAKE_TURN_CHECK_MS, "within a check or two, not at the limit");
  assert.equal(s.listeners(), 0);
});

test("T68.3: the agent connecting after the turn ended does not answer 'açıldı' to that turn", async () => {
  const s = waitSetup({ waitMs: 60_000 });
  let current = true;
  const p = s.tool.handler({}, { origin: {}, toolUseID: "t", isCurrent: () => current });
  setTimeout(() => ((current = false), s.tracker.report(NO_SESSION)), 5);
  assert.deepEqual(await p, wakeToolText(sent));
  assert.equal(s.listeners(), 0);
});

// T78.1: a wait cut off (the phone's socket closed -> session closed -> turn cancelled) tells its outcome via the inbox.
// The detached wait's timer is unref'd (never holds the Core open): a ref'd keep-alive holds the test's loop while it waits.
async function keepAlive<T>(p: Promise<T>): Promise<T> {
  const hold = setInterval(() => {}, 1_000);
  try {
    return await p;
  } finally {
    clearInterval(hold);
  }
}

function noticeSink() {
  const got: WakeNotice[] = [];
  let wake: (() => void) | undefined;
  const next = () => new Promise<void>((resolve) => (wake = resolve));
  let pending = next();
  return {
    got,
    notify: async (n: WakeNotice) => {
      got.push(n);
      wake?.();
      return { ok: true };
    },
    nextNotice: async () => {
      await keepAlive(pending);
      pending = next();
    },
  };
}

test("T78.1: a cancelled wait answers at once, goes on detached and raises 'açıldı' when the agent connects", async () => {
  const sink = noticeSink();
  const s = waitSetup({ waitMs: 60_000, notify: sink.notify });
  const ac = new AbortController();
  const p = s.tool.handler({}, { origin: {}, toolUseID: "t", signal: ac.signal });
  setTimeout(() => ac.abort(), 5);
  assert.deepEqual(await p, wakeToolText(sent), "the call itself still ends at once");
  assert.equal(sink.got.length, 0);
  assert.equal(s.listeners(), 1, "the detached wait listens on");
  s.tracker.report(NO_SESSION);
  await sink.nextNotice();
  assert.deepEqual(sink.got, [{ ...WAKE_NOTIFICATION, body: WAKE_USER_TEXT.connected, renotify: true }]);
  assert.equal(s.listeners(), 0);
  assert.equal(s.wake.calls.length, 1, "no second wake");
});

test("T78.1: an ended turn's wait raises 'henüz bağlanmadı' when the rest of the limit passes without the agent", async () => {
  const sink = noticeSink();
  const s = waitSetup({ waitMs: 80, notify: sink.notify });
  let current = true;
  const started = Date.now();
  const p = s.tool.handler({}, { origin: {}, toolUseID: "t", isCurrent: () => current });
  setTimeout(() => ((current = false), s.tracker.enterDev()), 5);
  assert.deepEqual(await p, wakeToolText(sent));
  await sink.nextNotice();
  assert.ok(Date.now() - started < 5_000, "only the rest of the limit, counted from the send");
  assert.deepEqual(sink.got, [{ ...WAKE_NOTIFICATION, body: WAKE_USER_TEXT.notYet(240), renotify: true }]);
  assert.equal(s.listeners(), 0);
});

test("T78.1: already cancelled when the wake returns: the detached wait still reports", async () => {
  const sink = noticeSink();
  const s = waitSetup({ waitMs: 60_000, notify: sink.notify, connectAfterWake: true });
  const done = new AbortController();
  done.abort();
  assert.deepEqual(await s.tool.handler({}, { origin: {}, toolUseID: "t", signal: done.signal }), wakeToolText(sent));
  await sink.nextNotice();
  assert.equal(sink.got[0]?.body, WAKE_USER_TEXT.connected);
});

test("T78.1: no notice when the call itself told the outcome, or did not wait at all", async () => {
  const sink = noticeSink();
  // Connected during the call: the call answers 'açıldı'.
  const a = waitSetup({ waitMs: 60_000, connectAfterWake: true, notify: sink.notify });
  assert.deepEqual((await a.tool.handler({}, { origin: {}, toolUseID: "t" })).user?.text, WAKE_USER_TEXT.connected);
  // Timed out during the call: the call answers 'henüz bağlanmadı'.
  const b = waitSetup({ waitMs: 20, notify: sink.notify });
  assert.deepEqual((await b.tool.handler({}, { origin: {}, toolUseID: "t" })).user?.text, WAKE_USER_TEXT.notYet(240));
  // No time for a wait (the model answers 'gönderildi'), and results other than sent.
  const c = waitSetup({ waitMs: 60_000, notify: sink.notify });
  await c.gw.call(WAKE_SERVICE, WAKE_TOOL, {}, c.gate, { ...ctx(), timeoutMs: WAKE_WAIT_MARGIN_MS });
  const d = waitSetup({ waitMs: 60_000, notify: sink.notify, answer: { result: "unreachable" } });
  await d.tool.handler({}, { origin: {}, toolUseID: "t", signal: AbortSignal.abort() });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(sink.got.length, 0);
  assert.equal(a.listeners() + b.listeners() + c.listeners() + d.listeners(), 0);
});

test("T78.1: a failing notice is logged without the user's text and never throws", async () => {
  const logs: string[] = [];
  let logged: (() => void) | undefined;
  const seen = new Promise<void>((r) => (logged = r));
  const s = waitSetup({
    waitMs: 20,
    notify: async () => {
      throw new Error("store down");
    },
    log: (m) => (logs.push(m), logged?.()),
  });
  const ac = new AbortController();
  ac.abort();
  assert.deepEqual(await s.tool.handler({}, { origin: {}, toolUseID: "t", signal: ac.signal }), wakeToolText(sent));
  await keepAlive(seen);
  assert.deepEqual(logs, ["[shadow-core] wake (tool): outcome notice failed: Error"]);
});
