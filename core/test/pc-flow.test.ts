/**
 * T30: the shared PC flow (docs/11 D4, adapted to v0.2), the desktop-state rules
 * (D8) and the action log (D9). The gate and the agent channel are fakes;
 * window-opening actions are exercised with a test spec in place of the shipped
 * `pc_open_site` (T32), so no DNS lookup is involved.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { z } from "zod";
import type { PcRequest, PcResponse } from "../src/agent-channel.js";
import { McpGateway, type GatewayGate } from "../src/mcp-gateway.js";
import type { GateCallOptions, PermissionDecision, ToolCallOrigin } from "../src/model-provider.js";
import { PcStateTracker, type AgentStateReport } from "../src/pc-state.js";
import { PC_ACTION_RETENTION_DAYS, PC_ACTIONS_DIR, PcActionLog, type PcActionRecord } from "../src/pc/action-log.js";
import { PcPermissionStore, pcPermissionView } from "../src/pc/permissions.js";
import { PC_SERVICE, PC_TOOL_MESSAGES, pcToolAvailability } from "../src/pc/tool-availability.js";
import { PC_OPEN_WHILE_LOCKED, PC_TOOL_SPECS, PC_TOOLS_TEXT, PC_USER_TEXT, pcAnswerDecision, pcTools, type PcCommandChannel, type PcToolSpec } from "../src/pc/tools.js";

const base = mkdtempSync(join(tmpdir(), "shadow-pc-flow-test-"));
after(() => rmSync(base, { recursive: true, force: true }));
let dirs = 0;

const MANAGER = "browser";
const ORIGIN: ToolCallOrigin = { device: "phone", sessionId: "s-1", turnId: "t7", tier: 1 };
const report = (pc: { locked?: boolean; fullscreen?: boolean } = {}): AgentStateReport => ({
  session: "active",
  tray: true,
  pc: { locked: pc.locked ?? false, fullscreen: pc.fullscreen ?? false, gameMode: false },
});

/** A window-opening test action with a resolver, the shape T32's site tool will have. */
const OPEN_SPEC: PcToolSpec = {
  name: "pc_open_site",
  action: "open_site",
  label: "(unused)",
  level: "write",
  description: "test",
  done: "Açtım.",
  annotations: {},
  shape: { site: z.string() },
  opensWindow: true,
  resolve: (args) =>
    args.site === "example.org"
      ? { ok: true, ref: { action: "open_site", kind: "site", id: "example.org", label: "example.org" }, target: "example.org", summary: "example.org açılsın mı?" }
      : { ok: false, decision: "not_found", text: "Bulamadım." },
};
// Replaces the shipped `pc_open_site` (T32), so these flow tests need no DNS (its own tests: pc-sites.test.ts).
const SPECS: readonly PcToolSpec[] = [...PC_TOOL_SPECS.filter((s) => s.name !== OPEN_SPEC.name), OPEN_SPEC];

class FakeChannel implements PcCommandChannel {
  sent: PcRequest[] = [];
  answer: Omit<PcResponse, "requestId"> = { ok: true, code: "done" };
  /** Runs while the request is "in flight" (e.g. lock the PC). */
  during?: () => void;
  async request(req: PcRequest): Promise<PcResponse> {
    this.sent.push(req);
    this.during?.();
    return { requestId: `r-${this.sent.length}`, ...this.answer };
  }
}

class MemorySink {
  records: PcActionRecord[] = [];
  /** Runs while a line is being written (e.g. end the turn meanwhile). */
  onAppend?: (r: PcActionRecord) => void;
  async append(r: PcActionRecord): Promise<void> {
    this.records.push(r);
    this.onAppend?.(r);
  }
}

interface GateCall {
  name: string;
  opts: GateCallOptions;
}

async function setup(o: { state?: AgentStateReport | null; answer?: (c: GateCall) => PermissionDecision; openWhileLocked?: boolean } = {}) {
  const dir = join(base, `d${++dirs}`);
  mkdirSync(dir, { recursive: true });
  const store = new PcPermissionStore({ dir, managers: [MANAGER] });
  await store.load();
  const tracker = new PcStateTracker();
  if (o.state !== null) tracker.report(o.state ?? report());
  const channel = new FakeChannel();
  const sink = new MemorySink();
  const tools = pcTools(
    {
      channel: () => channel,
      permissions: pcPermissionView(store),
      state: () => tracker.snapshot(),
      actions: sink,
      ...(o.openWhileLocked !== undefined ? { openWhileLocked: o.openWhileLocked } : {}),
    },
    SPECS,
  );
  const gw = new McpGateway({ availability: pcToolAvailability(tracker), sources: [{ kind: "local", service: PC_SERVICE, tools }] });
  const asked: GateCall[] = [];
  const gate: GatewayGate = Object.assign(
    async (name: string, input: Record<string, unknown>, opts: GateCallOptions): Promise<PermissionDecision> => {
      asked.push({ name, opts });
      return o.answer?.({ name, opts }) ?? { behavior: "allow", updatedInput: input };
    },
    { origin: ORIGIN },
  );
  const call = (tool: string, args: Record<string, unknown> = {}) => gw.call(PC_SERVICE, tool, args, gate, { signal: new AbortController().signal, toolUseID: "tu" });
  /** Switches a row on (created off by a refusal first). */
  const allow = async (tool: string, args: Record<string, unknown> = {}) => {
    const r = await call(tool, args);
    assert.equal(r.isError, true, "first call refused");
    const row = (await store.list()).rows.find((x) => x.enabled === false && x.requests >= 1);
    assert.ok(row);
    assert.deepEqual(await store.setEnabled(MANAGER, row.rowId, true), { ok: true, changed: true });
    asked.length = 0;
    channel.sent = [];
    sink.records = [];
  };
  return { store, tracker, channel, sink, gw, asked, call, allow };
}

const textOf = (r: { content: Array<{ text: string }> }) => r.content[0]?.text ?? "";

// ------------------------------------------------------------------ D4: refusal is terminal, logged

test("row missing: terminal refusal, no gate, one not_allowed line with the caller's origin", async () => {
  const s = await setup();
  const r = await s.call("pc_sleep");
  assert.equal(textOf(r), PC_TOOLS_TEXT.notAllowed(true));
  assert.deepEqual(s.asked, []);
  assert.deepEqual(s.channel.sent, []);
  const row = (await s.store.list()).rows[0];
  assert.equal(s.sink.records.length, 1);
  assert.deepEqual(s.sink.records[0], {
    device: "phone",
    sessionId: "s-1",
    turnId: "t7",
    tier: 1,
    tool: "pc_sleep",
    action: "sleep",
    row: row?.rowId,
    label: "Bilgisayarı uyut",
    decision: "not_allowed",
    confirm: null,
    state: { locked: false, fullscreen: false },
  });
});

test("PC without a session: a desktop tool is refused before prepare, no row, one unavailable line", async () => {
  const s = await setup({ state: { session: "none", tray: false, pc: null } });
  const r = await s.call("pc_open_site", { site: "example.org" });
  assert.equal(textOf(r), PC_TOOL_MESSAGES.unavailable("pc_open_site", "no_session"));
  assert.equal((await s.store.list()).rows.length, 0, "no row for a PC that could not have run it");
  assert.deepEqual(s.asked, []);
  assert.deepEqual(
    s.sink.records.map((x) => [x.tool, x.decision, x.row, x.state]),
    [["pc_open_site", "unavailable", null, null]],
    "a resolver tool has no row before resolution",
  );
});

test("PC off: the fixed-target tool's unavailable line names its row without creating it", async () => {
  const s = await setup({ state: null });
  await s.call("pc_lock");
  assert.equal((await s.store.list()).rows.length, 0);
  assert.equal(s.sink.records[0]?.decision, "unavailable");
  assert.match(s.sink.records[0]?.row ?? "", /^p-[0-9a-f]{16}$/);
});

test("target not found: no row, no gate, a not_found line", async () => {
  const s = await setup();
  const r = await s.call("pc_open_site", { site: "nowhere.invalid" });
  assert.deepEqual(r, { content: [{ type: "text", text: "Bulamadım." }], isError: true });
  assert.equal((await s.store.list()).rows.length, 0);
  assert.deepEqual(s.asked, []);
  assert.deepEqual(s.sink.records.map((x) => [x.decision, x.row, x.label]), [["not_found", null, null]]);
});

test("resolved target: the gate gets the target's summary; the handler sends the same target", async () => {
  const s = await setup();
  await s.allow("pc_open_site", { site: "example.org" });
  const r = await s.call("pc_open_site", { site: "example.org" });
  assert.deepEqual(r, { content: [{ type: "text", text: "Açtım." }], isError: false });
  assert.equal(s.asked[0]?.opts.summary, "example.org açılsın mı?");
  assert.equal(s.asked[0]?.opts.confirm, undefined, "not fullscreen: no forced confirmation");
  assert.deepEqual(s.channel.sent, [{ op: "run", action: "pc_open_site", target: "example.org" }]);
  assert.deepEqual(s.sink.records.map((x) => [x.decision, x.label, x.confirm]), [["done", "example.org", null]]);
});

// ------------------------------------------------------------------ D8: locked and fullscreen

test("T31.1 (user decision 2026-12-11): opening while locked is the default", () => {
  assert.equal(PC_OPEN_WHILE_LOCKED, true);
});

test("locked (default): a window-opening action is tried; done says the PC is locked; the D8 log line keeps the state", async () => {
  const s = await setup();
  await s.allow("pc_open_site", { site: "example.org" });
  s.tracker.report(report({ locked: true }));
  const r = await s.call("pc_open_site", { site: "example.org" });
  const text = `Açtım. ${PC_USER_TEXT.openedWhileLocked}`;
  assert.deepEqual(r, { content: [{ type: "text", text }], isError: false });
  assert.equal(text, "Açtım. Bilgisayar kilitli; kilidi açınca görürsün.");
  assert.deepEqual(s.channel.sent, [{ op: "run", action: "pc_open_site", target: "example.org" }]);
  assert.deepEqual(s.sink.records.map((x) => [x.decision, x.state]), [["done", { locked: true, fullscreen: false }]]);
});

test("locked (default): the permission row still decides first (missing -> refused, row added off, nothing sent)", async () => {
  const s = await setup({ state: report({ locked: true }) });
  const r = await s.call("pc_open_site", { site: "example.org" });
  assert.equal(textOf(r), PC_TOOLS_TEXT.notAllowed(true));
  assert.equal((await s.store.list()).rows.length, 1);
  assert.deepEqual(s.channel.sent, []);
});

test("locked (default): the PC's own answer is passed on (locked / failed), never a success", async () => {
  const s = await setup();
  await s.allow("pc_open_site", { site: "example.org" });
  s.tracker.report(report({ locked: true }));
  s.channel.answer = { ok: false, code: "locked" };
  const r = await s.call("pc_open_site", { site: "example.org" });
  assert.equal(r.isError, true);
  assert.equal(textOf(r), PC_TOOLS_TEXT.codes.locked);
  s.channel.answer = { ok: false, code: "failed" };
  assert.equal(textOf(await s.call("pc_open_site", { site: "example.org" })), PC_TOOLS_TEXT.codes.failed);
});

test("unlocked after the request: done gives the plain text (no lock note)", async () => {
  const s = await setup();
  await s.allow("pc_open_site", { site: "example.org" });
  s.tracker.report(report({ locked: true }));
  s.channel.during = () => s.tracker.report(report());
  assert.equal(textOf(await s.call("pc_open_site", { site: "example.org" })), "Açtım.");
});

test("locked, refusal switched back on (PC_OPEN_WHILE_LOCKED false): refused before the row and the gate; nothing queued, no row", async () => {
  const s = await setup({ state: report({ locked: true }), openWhileLocked: false });
  const r = await s.call("pc_open_site", { site: "example.org" });
  assert.equal(textOf(r), PC_TOOLS_TEXT.desktopLocked);
  assert.match(textOf(r), /^Bilgisayar kilitli; açınca tekrar söyle\./);
  assert.equal((await s.store.list()).rows.length, 0);
  assert.deepEqual(s.asked, []);
  assert.deepEqual(s.channel.sent, []);
  assert.deepEqual(s.sink.records.map((x) => [x.decision, x.state]), [["locked", { locked: true, fullscreen: false }]]);
});

test("locked: lock and power still run (they open no window)", async () => {
  const s = await setup();
  await s.allow("pc_lock");
  await s.allow("pc_sleep");
  s.tracker.report(report({ locked: true }));
  assert.equal((await s.call("pc_lock")).isError, false);
  assert.equal((await s.call("pc_sleep")).isError, false);
  assert.deepEqual(s.channel.sent.map((x) => x.action), ["pc_lock", "pc_sleep"]);
});

test("locked while the confirmation was open (default): sent anyway, done notes the lock", async () => {
  const s = await setup();
  await s.allow("pc_open_site", { site: "example.org" });
  const gateLocks: GatewayGate = Object.assign(
    async (_n: string, input: Record<string, unknown>): Promise<PermissionDecision> => {
      s.tracker.report(report({ locked: true }));
      return { behavior: "allow", updatedInput: input };
    },
    { origin: ORIGIN },
  );
  const r = await s.gw.call(PC_SERVICE, "pc_open_site", { site: "example.org" }, gateLocks, { signal: new AbortController().signal });
  assert.equal(textOf(r), `Açtım. ${PC_USER_TEXT.openedWhileLocked}`);
  assert.equal(s.channel.sent.length, 1);
});

test("locked while the confirmation was open, refusal switched on: refused after the gate, nothing sent", async () => {
  const s = await setup({ openWhileLocked: false });
  await s.allow("pc_open_site", { site: "example.org" });
  const s2 = s;
  const gateLocks: GatewayGate = Object.assign(
    async (_n: string, input: Record<string, unknown>): Promise<PermissionDecision> => {
      s2.tracker.report(report({ locked: true }));
      return { behavior: "allow", updatedInput: input };
    },
    { origin: ORIGIN },
  );
  const r = await s.gw.call(PC_SERVICE, "pc_open_site", { site: "example.org" }, gateLocks, { signal: new AbortController().signal });
  assert.equal(textOf(r), PC_TOOLS_TEXT.desktopLocked);
  assert.deepEqual(s.channel.sent, []);
  assert.deepEqual(s.sink.records.map((x) => x.decision), ["locked"]);
});

test("fullscreen: a window-opening action asks first with the D8 text; approved -> runs", async () => {
  const s = await setup({ state: report({ fullscreen: true }) });
  await s.allow("pc_open_site", { site: "example.org" });
  const r = await s.call("pc_open_site", { site: "example.org" });
  assert.equal(r.isError, false);
  assert.deepEqual(s.asked[0]?.opts.confirm, true);
  assert.equal(s.asked[0]?.opts.summary, "Oyun tam ekranda; example.org açarsam öne gelir. Açayım mı?", "D8 text naming the target (D4)");
  assert.deepEqual(s.sink.records.map((x) => [x.decision, x.confirm, x.state]), [["done", "fullscreen", { locked: false, fullscreen: true }]]);
});

test("fullscreen: declined and timed-out confirmations are logged; nothing is sent", async () => {
  let reason = "declined";
  const s = await setup({ state: report({ fullscreen: true }), answer: () => ({ behavior: "deny", message: "no", reason }) });
  await s.allow("pc_open_site", { site: "example.org" });
  await s.call("pc_open_site", { site: "example.org" });
  reason = "timeout";
  await s.call("pc_open_site", { site: "example.org" });
  reason = "cancelled";
  await s.call("pc_open_site", { site: "example.org" });
  assert.deepEqual(s.channel.sent, []);
  assert.deepEqual(
    s.sink.records.map((x) => [x.decision, x.confirm, x.label]),
    [
      ["declined", "fullscreen", "example.org"],
      ["timeout", "fullscreen", "example.org"],
    ],
    "a cancelled turn decided nothing about the PC: no line",
  );
});

test("fullscreen: lock and power are not window actions; no forced confirmation, own level only", async () => {
  const s = await setup({ state: report({ fullscreen: true }) });
  await s.allow("pc_lock");
  await s.call("pc_lock");
  assert.equal(s.asked[0]?.opts.confirm, undefined);
  assert.equal(s.asked[0]?.opts.summary, undefined, "lock is write: no confirmation text of its own");
});

test("fullscreen: a power tool keeps its own confirmation text, no forced confirmation", async () => {
  const s = await setup({ state: report({ fullscreen: true }) });
  await s.allow("pc_shutdown");
  await s.call("pc_shutdown");
  assert.equal(s.asked.length, 1);
  assert.equal(s.asked[0]?.opts.confirm, undefined);
  assert.equal(s.asked[0]?.opts.summary, "Bilgisayar kapatılsın mı? Açık programlar kapanır; kaydedilmemiş işler kaybolabilir.");
});

test("fullscreen and the row off: the refusal stays terminal (no card)", async () => {
  const s = await setup({ state: report({ fullscreen: true }) });
  const r = await s.call("pc_open_site", { site: "example.org" });
  assert.equal(textOf(r), PC_TOOLS_TEXT.notAllowed(true));
  assert.deepEqual(s.asked, []);
});

// ------------------------------------------------------------------ D9: answers and power

test("answers map to log decisions; power is logged submitted before it is sent", async () => {
  const s = await setup();
  await s.allow("pc_shutdown");
  let atSend = -1;
  s.channel.during = () => (atSend = s.sink.records.length);
  await s.call("pc_shutdown");
  assert.equal(atSend, 1, "the submitted line exists before the request");
  assert.deepEqual(s.sink.records.map((x) => [x.decision, x.confirm]), [["submitted", "level"]]);
  // The PC dropped the channel while going down: already logged.
  s.sink.records = [];
  s.channel.answer = { ok: false, code: "interrupted" };
  await s.call("pc_shutdown");
  assert.deepEqual(s.sink.records.map((x) => x.decision), ["submitted"]);
  // A real failure adds its own line.
  s.sink.records = [];
  s.channel.answer = { ok: false, code: "failed" };
  await s.call("pc_shutdown");
  assert.deepEqual(s.sink.records.map((x) => x.decision), ["submitted", "failed"]);
});

test("power: a turn cancelled or ended while the submitted line is written is not sent (D4 turn still current)", async () => {
  const s = await setup();
  await s.allow("pc_shutdown");
  // Cancelled while the line is written.
  const ac = new AbortController();
  s.sink.onAppend = (r) => r.decision === "submitted" && ac.abort();
  const r = await s.gw.call(PC_SERVICE, "pc_shutdown", {}, Object.assign(async (_n: string, input: Record<string, unknown>) => ({ behavior: "allow" as const, updatedInput: input }), { origin: ORIGIN }), { signal: ac.signal, toolUseID: "tu" });
  assert.equal(r.isError, true);
  assert.equal(textOf(r), PC_TOOLS_TEXT.turnGone);
  assert.deepEqual(s.channel.sent, [], "never sent");
  assert.deepEqual(s.sink.records.map((x) => [x.decision, x.confirm]), [["submitted", "level"], ["failed", "level"]], "the submitted line is closed by a failed line");
  // Ended (another turn took over) while the line is written: same.
  s.sink.records = [];
  let current = true;
  s.sink.onAppend = (x) => x.decision === "submitted" && (current = false);
  const allowGate = async (_n: string, input: Record<string, unknown>): Promise<PermissionDecision> => ({ behavior: "allow", updatedInput: input });
  const turnGate: GatewayGate = Object.assign(allowGate, { bindTurn: () => ({ gate: allowGate, isCurrent: () => current, origin: ORIGIN }) });
  const r2 = await s.gw.call(PC_SERVICE, "pc_shutdown", {}, turnGate, { signal: new AbortController().signal, toolUseID: "tu" });
  assert.equal(textOf(r2), PC_TOOLS_TEXT.turnGone);
  assert.deepEqual(s.channel.sent, []);
  assert.deepEqual(s.sink.records.map((x) => x.decision), ["submitted", "failed"]);
  // Still current: sent as before.
  s.sink.onAppend = undefined;
  s.sink.records = [];
  current = true;
  await s.gw.call(PC_SERVICE, "pc_shutdown", {}, turnGate, { signal: new AbortController().signal, toolUseID: "tu" });
  assert.equal(s.channel.sent.length, 1);
  assert.deepEqual(s.sink.records.map((x) => x.decision), ["submitted"]);
});

test("power confirmations name the PC, never say Shadow goes down, and warn about unsaved work where apps are closed (T34)", async () => {
  const s = await setup();
  const want: Record<string, string> = {
    pc_sleep: "Bilgisayar uyku moduna alınsın mı?",
    pc_shutdown: "Bilgisayar kapatılsın mı? Açık programlar kapanır; kaydedilmemiş işler kaybolabilir.",
    pc_restart: "Bilgisayar yeniden başlatılsın mı? Açık programlar kapanır; kaydedilmemiş işler kaybolabilir.",
  };
  for (const [tool, text] of Object.entries(want)) {
    await s.allow(tool);
    await s.call(tool);
    assert.equal(s.asked.length, 1, tool);
    assert.equal(s.asked[0]?.opts.summary, text, tool);
    assert.equal(s.asked[0]?.opts.confirm, undefined, `${tool}: the level asks, no forced confirmation`);
    assert.doesNotMatch(text, /Shadow/, "the Core runs on the Pi: only the PC goes down");
  }
});

test("power: the PC leaving the channel while the submitted line is written stops the send (T30 finding)", async () => {
  const s = await setup();
  await s.allow("pc_shutdown");
  // The gateway's interruption must reach the handler, not only end the call for the model.
  s.sink.onAppend = (r) => r.decision === "submitted" && s.tracker.disconnected();
  const r = await s.call("pc_shutdown");
  assert.equal(textOf(r), PC_TOOL_MESSAGES.interrupted);
  // The handler goes on after the gateway answered: let it finish.
  for (let i = 0; i < 5; i++) await new Promise((res) => setImmediate(res));
  assert.deepEqual(s.channel.sent, [], "never sent");
  assert.deepEqual(s.sink.records.map((x) => [x.decision, x.confirm]), [["submitted", "level"], ["failed", "level"]], "the submitted line is closed by a failed line");
});

test("pcAnswerDecision", () => {
  const d = (ok: boolean, code: PcResponse["code"]) => pcAnswerDecision({ requestId: "r", ok, code });
  assert.equal(d(true, "done"), "done");
  assert.equal(d(true, "already_locked"), "done");
  assert.equal(d(false, "done"), "failed");
  assert.equal(d(false, "timeout"), "timeout");
  assert.equal(d(false, "locked"), "locked");
  assert.equal(d(false, "no_session"), "unavailable");
  assert.equal(d(false, "not_found"), "not_found");
  for (const c of ["unsupported", "rejected", "failed", "interrupted"] as const) assert.equal(d(false, c), "failed", c);
});

test("the row switched off during the confirmation: not_allowed after the gate, with its confirm kind", async () => {
  const s = await setup();
  await s.allow("pc_restart");
  const row = (await s.store.list()).rows[0];
  assert.ok(row);
  const gate: GatewayGate = Object.assign(
    async (_n: string, input: Record<string, unknown>): Promise<PermissionDecision> => {
      await s.store.setEnabled(MANAGER, row.rowId, false);
      return { behavior: "allow", updatedInput: input };
    },
    { origin: ORIGIN },
  );
  await s.gw.call(PC_SERVICE, "pc_restart", {}, gate, { signal: new AbortController().signal });
  assert.deepEqual(s.sink.records.map((x) => [x.decision, x.confirm, x.row]), [["not_allowed", "level", row.rowId]]);
  assert.deepEqual(s.channel.sent, []);
});

test("a gate without an origin logs nulls; a throwing sink never changes the call", async () => {
  const dir = join(base, `d${++dirs}`);
  mkdirSync(dir, { recursive: true });
  const store = new PcPermissionStore({ dir, managers: [MANAGER] });
  await store.load();
  const tracker = new PcStateTracker();
  tracker.report(report());
  const sink = new MemorySink();
  const tools = pcTools({ channel: () => undefined, permissions: pcPermissionView(store), state: () => tracker.snapshot(), actions: sink });
  const gw = new McpGateway({ sources: [{ kind: "local", service: PC_SERVICE, tools }] });
  const plain: GatewayGate = async (_n, input) => ({ behavior: "allow", updatedInput: input });
  await gw.call(PC_SERVICE, "pc_lock", {}, plain, { signal: new AbortController().signal });
  assert.deepEqual([sink.records[0]?.device, sink.records[0]?.sessionId, sink.records[0]?.turnId, sink.records[0]?.tier], [null, null, null, null]);

  const throwing = pcTools({
    channel: () => undefined,
    permissions: pcPermissionView(store),
    actions: {
      append: () => {
        throw new Error("disk");
      },
    },
  });
  const gw2 = new McpGateway({ sources: [{ kind: "local", service: PC_SERVICE, tools: throwing }] });
  const r = await gw2.call(PC_SERVICE, "pc_sleep", {}, plain, { signal: new AbortController().signal });
  assert.equal(textOf(r), PC_TOOLS_TEXT.notAllowed(true), "the refusal still answers");
});

// ------------------------------------------------------------------ PcActionLog file

const record = (over: Partial<PcActionRecord> = {}): PcActionRecord => ({
  device: "phone",
  sessionId: "s-1",
  turnId: "t1",
  tier: 1,
  tool: "pc_lock",
  action: "lock",
  row: "p-0123456789abcdef",
  label: "Ekranı kilitle",
  decision: "done",
  confirm: null,
  state: { locked: false, fullscreen: false },
  ...over,
});

test("action log: one whitelisted line per record in today's file; the folder ignores itself", async () => {
  const dataDir = join(base, `d${++dirs}`);
  const now = new Date(2026, 11, 10, 12, 0, 0);
  const log = new PcActionLog(dataDir, () => now);
  await log.append({ ...record(), extra: "user text" } as unknown as PcActionRecord);
  await log.append(record({ decision: "not_allowed", state: null, device: null }));
  const dir = join(dataDir, PC_ACTIONS_DIR);
  assert.equal(readFileSync(join(dir, ".gitignore"), "utf8").split("\n").includes("*"), true);
  const lines = readFileSync(join(dir, "2026-12-10.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
  assert.equal(lines.length, 2);
  assert.deepEqual(Object.keys(lines[0] ?? {}), ["ts", "device", "sessionId", "turnId", "tier", "tool", "action", "row", "label", "decision", "confirm", "state"]);
  assert.equal(lines[0]?.ts, now.getTime());
  assert.equal("extra" in (lines[0] ?? {}), false, "fields outside the whitelist are never written");
  assert.deepEqual([lines[1]?.decision, lines[1]?.state, lines[1]?.device], ["not_allowed", null, null]);
});

test("action log: an existing .gitignore is kept; a write failure is warned, not thrown", async () => {
  const dataDir = join(base, `d${++dirs}`);
  const dir = join(dataDir, PC_ACTIONS_DIR);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, ".gitignore"), "custom\n");
  const warns: string[] = [];
  const log = new PcActionLog(dataDir, undefined, (m) => warns.push(m));
  await log.append(record());
  assert.equal(readFileSync(join(dir, ".gitignore"), "utf8"), "custom\n");
  // A folder where the day file should be: the append fails, the caller does not see it.
  const blocked = new PcActionLog(join(base, `d${++dirs}`), () => new Date(2026, 0, 2), (m) => warns.push(m));
  mkdirSync(join(blocked.dir, "2026-01-02.jsonl"), { recursive: true });
  await blocked.append(record());
  assert.ok(warns.some((w) => w.startsWith("[shadow-core] pc action log write failed")), warns.join("\n"));
});

test("action log prune: day files older than 90 days go, newer ones and other files stay", async () => {
  const dataDir = join(base, `d${++dirs}`);
  const now = new Date(2026, 11, 10, 9, 0, 0);
  const log = new PcActionLog(dataDir, () => now);
  const dir = log.dir;
  mkdirSync(dir, { recursive: true });
  const day = (n: number) => {
    const d = new Date(now.getTime() - n * 24 * 60 * 60 * 1000);
    const p = (x: number) => String(x).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}.jsonl`;
  };
  for (const f of [day(0), day(PC_ACTION_RETENTION_DAYS - 1), day(PC_ACTION_RETENTION_DAYS), day(PC_ACTION_RETENTION_DAYS + 1), day(400), ".gitignore", "notes.txt", "2020-01-01.jsonl.bak"]) {
    writeFileSync(join(dir, f), "x\n");
  }
  assert.equal(await log.prune(), 2);
  const left = readdirSync(dir).sort();
  assert.deepEqual(left, [day(0), day(PC_ACTION_RETENTION_DAYS - 1), day(PC_ACTION_RETENTION_DAYS), ".gitignore", "notes.txt", "2020-01-01.jsonl.bak"].sort());
  assert.equal(existsSync(join(dir, day(400))), false);
  // No folder yet: nothing to do.
  assert.equal(await new PcActionLog(join(base, `d${++dirs}`)).prune(), 0);
});

test("a card closed because the call was cancelled is no user answer: no declined line", async () => {
  const s = await setup({ state: report({ fullscreen: true }) });
  await s.allow("pc_open_site", { site: "example.org" });
  const ac = new AbortController();
  const gate: GatewayGate = Object.assign(
    async (): Promise<PermissionDecision> => {
      ac.abort();
      return { behavior: "deny", message: "no", reason: "declined" };
    },
    { origin: ORIGIN },
  );
  await s.gw.call(PC_SERVICE, "pc_open_site", { site: "example.org" }, gate, { signal: ac.signal });
  assert.deepEqual(s.sink.records, []);
  assert.deepEqual(s.channel.sent, []);
});

test("power: the submitted line is on disk before the request leaves", async () => {
  const dir = join(base, `d${++dirs}`);
  mkdirSync(dir, { recursive: true });
  const store = new PcPermissionStore({ dir, managers: [MANAGER] });
  await store.load();
  const tracker = new PcStateTracker();
  tracker.report(report());
  const actions = new PcActionLog(join(dir, "data"), () => new Date(2026, 11, 10, 12));
  let onDisk: string | undefined;
  const channel = new FakeChannel();
  channel.during = () => {
    const f = join(actions.dir, "2026-12-10.jsonl");
    onDisk = existsSync(f) ? readFileSync(f, "utf8") : "";
  };
  const tools = pcTools({ channel: () => channel, permissions: pcPermissionView(store), state: () => tracker.snapshot(), actions });
  const gw = new McpGateway({ sources: [{ kind: "local", service: PC_SERVICE, tools }] });
  const gate: GatewayGate = async (_n, input) => ({ behavior: "allow", updatedInput: input });
  await gw.call(PC_SERVICE, "pc_restart", {}, gate, { signal: new AbortController().signal });
  const row = (await store.list()).rows[0];
  assert.ok(row);
  await store.setEnabled(MANAGER, row.rowId, true);
  await gw.call(PC_SERVICE, "pc_restart", {}, gate, { signal: new AbortController().signal });
  assert.equal(channel.sent.length, 1);
  assert.match(onDisk ?? "", /"decision":"submitted"/);
});
