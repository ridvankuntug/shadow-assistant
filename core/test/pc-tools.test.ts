/**
 * T62.1: the `shadow-pc` model tools on the agent channel (pc/tools.ts).
 * Code-fixed levels, the permission row before the gate (docs/11 D4), the
 * re-check after the confirmation, the PC state (T13.2) and the tool text of
 * every answer code. The channel is a fake: nothing here reaches a PC.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { PcRequest, PcResponse, PcResponseCode } from "../src/agent-channel.js";
import { McpGateway, type GatewayGate } from "../src/mcp-gateway.js";
import { PcStateTracker, type AgentStateReport } from "../src/pc-state.js";
import { PC_PERMISSIONS_FILE, PcPermissionStore, pcPermissionView } from "../src/pc/permissions.js";
import { PC_LOCK_TOOL, PC_POWER_TOOLS, PC_SERVICE, PC_TOOL_MESSAGES, pcToolAvailability } from "../src/pc/tool-availability.js";
import { PC_TOOL_SPECS, PC_TOOLS_TEXT, PC_USER_TEXT, pcResponseText, pcService, pcServiceDef, type PcCommandChannel } from "../src/pc/tools.js";
import { PermissionPolicy } from "../src/permissions.js";
import { parseServices, ServicesConfigError } from "../src/services.js";

const base = mkdtempSync(join(tmpdir(), "shadow-pc-tools-test-"));
after(() => rmSync(base, { recursive: true, force: true }));
let dirs = 0;

const FULL: AgentStateReport = { session: "active", tray: true, pc: { locked: false, fullscreen: false, gameMode: false } };
const NO_SESSION: AgentStateReport = { session: "none", tray: false, pc: null };
const MANAGER = "browser";

/** A fake agent channel: records requests; answers with `answer` (or holds until `release`). */
class FakeChannel implements PcCommandChannel {
  sent: PcRequest[] = [];
  answer: Omit<PcResponse, "requestId"> = { ok: true, code: "done" };
  hold?: Promise<void>;
  async request(req: PcRequest): Promise<PcResponse> {
    this.sent.push(req);
    if (this.hold) await this.hold;
    return { requestId: `r-${this.sent.length}`, ...this.answer };
  }
}

interface Setup {
  gw: McpGateway;
  store: PcPermissionStore;
  tracker: PcStateTracker;
  channel: FakeChannel;
  logs: string[];
  /** Tool names the gate was asked about. */
  asked: string[];
  gate: GatewayGate;
}

async function setup(o: { channel?: boolean; corrupt?: boolean; state?: AgentStateReport | null; gateAnswer?: () => boolean } = {}): Promise<Setup> {
  const dir = join(base, `d${++dirs}`);
  mkdirSync(dir, { recursive: true });
  if (o.corrupt) writeFileSync(join(dir, PC_PERMISSIONS_FILE), "{ not json");
  const store = new PcPermissionStore({ dir, managers: [MANAGER] });
  await store.load();
  const tracker = new PcStateTracker();
  if (o.state !== null) tracker.report(o.state ?? FULL);
  const channel = new FakeChannel();
  const logs: string[] = [];
  const svc = pcService({
    channel: () => (o.channel === false ? undefined : channel),
    permissions: pcPermissionView(store),
    log: (level, m) => logs.push(`${level} ${m}`),
  });
  const gw = new McpGateway({ availability: pcToolAvailability(tracker), sources: [svc.source] });
  const asked: string[] = [];
  const gate: GatewayGate = async (name, input) => {
    asked.push(name);
    return (o.gateAnswer?.() ?? true) ? { behavior: "allow", updatedInput: input } : { behavior: "deny", message: "denied by the user" };
  };
  return { gw, store, tracker, channel, logs, asked, gate };
}

const ctx = () => ({ signal: new AbortController().signal, toolUseID: "t" });
const textOf = (r: { content: Array<{ text: string }> }) => r.content[0]?.text ?? "";
const rowOf = (action: string) => ({ action, kind: "system", id: action }) as const;

/** Switches the row of `action` on (the only way: setEnabled by a listed device; created by a refusal first). */
async function allow(s: Setup, tool: string, action: string): Promise<void> {
  const r = await s.gw.call(PC_SERVICE, tool, {}, s.gate, ctx());
  assert.equal(r.isError, true, "first call is refused and creates the row");
  const row = s.store.lookup(rowOf(action as "sleep"));
  assert.equal(row.state, "off");
  assert.ok(row.state === "off");
  assert.deepEqual(await s.store.setEnabled(MANAGER, row.rowId, true), { ok: true, changed: true });
  s.asked.length = 0;
}

// ------------------------------------------------------------------ catalogue and levels

test("the tools are the actions the PC runs today (T62.1 lock + power, T31 apps, T32 sites + searches, T35 series + films, T33 games, T77 media + volume), in step with tool-availability.ts", () => {
  assert.deepEqual(
    PC_TOOL_SPECS.map((s) => s.name),
    [
      "pc_lock",
      "pc_sleep",
      "pc_shutdown",
      "pc_restart",
      "pc_open_app",
      "pc_focus_app",
      "pc_close_app",
      "pc_force_close_app",
      "pc_open_site",
      "pc_web_search",
      "pc_youtube",
      "pc_watch",
      "pc_play_game",
      "pc_media",
      "pc_volume",
      "pc_game_mode_on",
      "pc_game_mode_off",
    ],
  );
  assert.deepEqual(
    PC_TOOL_SPECS.filter((s) => s.level === "confirm").map((s) => s.name).sort(),
    [...PC_POWER_TOOLS, "pc_force_close_app"].sort(),
  );
  assert.deepEqual(
    PC_TOOL_SPECS.filter((s) => s.level === "write").map((s) => s.name),
    [PC_LOCK_TOOL, "pc_open_app", "pc_focus_app", "pc_close_app", "pc_open_site", "pc_web_search", "pc_youtube", "pc_watch", "pc_play_game", "pc_media", "pc_volume", "pc_game_mode_on", "pc_game_mode_off"],
  );
  const actions: Record<string, string> = { pc_web_search: "web_search", pc_youtube: "media_search", pc_watch: "media_search" };
  for (const s of PC_TOOL_SPECS) {
    assert.match(s.description, /Home Assistant'taki 'Bilgisayar'/, `${s.name} tells the model not to use the HA device`);
    assert.equal(s.action, actions[s.name] ?? s.name.slice(3), "the row action (docs/11 D2)");
    // docs/11 D8: exactly the window-opening tools have a lock rule (tried while locked, T31.1; games too since T33 2026-12-12).
    assert.equal(s.opensWindow === true, ["pc_open_app", "pc_focus_app", "pc_open_site", "pc_web_search", "pc_youtube", "pc_watch", "pc_play_game"].includes(s.name), s.name);
  }
});

test("levels are fixed in code: lock, media and volume write (volume up / down ask per call, pc-media.test.ts), power and force-close confirm, an unknown shadow-pc tool confirm", () => {
  const policy = new PermissionPolicy([pcServiceDef()]);
  const level = (t: string) => policy.levelFor(`mcp__${PC_SERVICE}__${t}`).level;
  assert.equal(level("pc_lock"), "write");
  for (const t of ["pc_open_app", "pc_close_app", "pc_open_site", "pc_web_search", "pc_youtube", "pc_watch", "pc_play_game"]) assert.equal(level(t), "write", t);
  for (const t of ["pc_sleep", "pc_shutdown", "pc_restart", "pc_force_close_app"]) assert.equal(level(t), "confirm", t);
  assert.equal(level("pc_volume"), "write");
  assert.equal(level("pc_media"), "write");
  assert.equal(level("pc_unknown"), "confirm");
});

test("read-only mode: no shadow-pc tool is level read, so Session's `readOnly && level !== read` gate denies; nothing is sent", async () => {
  const policy = new PermissionPolicy([pcServiceDef()], { readOnly: true });
  for (const t of ["pc_lock", "pc_sleep", "pc_shutdown", "pc_restart", "pc_unknown"]) {
    assert.notEqual(policy.levelFor(`mcp__${PC_SERVICE}__${t}`).level, "read", t);
  }
  // The gate as Session builds it for read-only (session.ts: deny when readOnly and level is not read).
  const s = await setup();
  await allow(s, "pc_lock", "lock");
  const denyGate: GatewayGate = async (name) => {
    s.asked.push(name);
    const level = policy.levelFor(`mcp__${PC_SERVICE}__${name}`).level;
    return policy.options.readOnly && level !== "read" ? { behavior: "deny", message: "read_only" } : { behavior: "allow", updatedInput: {} };
  };
  const r = await s.gw.call(PC_SERVICE, "pc_lock", {}, denyGate, ctx());
  assert.equal(r.isError, true);
  assert.equal(s.channel.sent.length, 0);
});

test("services.yaml cannot declare shadow-pc (a file entry must not lower the levels)", () => {
  const yaml = "services:\n  - name: shadow-pc\n    kind: mcp\n    url: http://127.0.0.1:1/sse\n    permission: read\n";
  assert.throws(
    () => parseServices(yaml, {}),
    (err: unknown) => err instanceof ServicesConfigError && err.problems.some((p) => p === "service 'shadow-pc': the name is reserved for the Core's built-in PC tools"),
  );
});

// ------------------------------------------------------------------ permission row before the gate

test("row missing: refused before the gate, an off row is added, nothing is sent", async () => {
  const s = await setup();
  const r = await s.gw.call(PC_SERVICE, "pc_sleep", {}, s.gate, ctx());
  assert.deepEqual(r, { content: [{ type: "text", text: PC_TOOLS_TEXT.notAllowed(true) }], isError: true });
  assert.match(textOf(r), /bu komut izinli değil/);
  assert.deepEqual(s.asked, [], "no confirmation for a refused row");
  assert.deepEqual(s.channel.sent, []);
  assert.equal(s.store.lookup(rowOf("sleep")).state, "off");
  const listing = await s.store.list();
  assert.equal(listing.rows.length, 1);
  assert.deepEqual([listing.rows[0]?.action, listing.rows[0]?.kind, listing.rows[0]?.label, listing.rows[0]?.enabled, listing.rows[0]?.seen], ["sleep", "system", "Bilgisayarı uyut", false, false]);
  // Again: the same row, its counter bumped; still no gate.
  await s.gw.call(PC_SERVICE, "pc_sleep", {}, s.gate, ctx());
  assert.equal((await s.store.list()).rows[0]?.requests, 2);
  assert.deepEqual(s.asked, []);
  assert.ok(s.logs.some((l) => /^info \[shadow-core\] pc tool pc_sleep: not allowed \(row p-[0-9a-f]{16} missing\)$/.test(l)), s.logs.join("\n"));
});

test("row on: lock runs without a confirmation of its own (write); power goes through the gate; one pc_request each", async () => {
  const s = await setup();
  await allow(s, "pc_lock", "lock");
  let r = await s.gw.call(PC_SERVICE, "pc_lock", {}, s.gate, ctx());
  assert.deepEqual(r, { content: [{ type: "text", text: "Bilgisayar kilitlendi." }], isError: false });
  assert.deepEqual(s.asked, [`mcp__${PC_SERVICE}__pc_lock`], "the gate is asked (it lets write through)");
  assert.deepEqual(s.channel.sent, [{ op: "run", action: "pc_lock" }]);

  for (const [tool, action] of [["pc_sleep", "sleep"], ["pc_shutdown", "shutdown"], ["pc_restart", "restart"]] as const) {
    await allow(s, tool, action);
    s.channel.sent = [];
    r = await s.gw.call(PC_SERVICE, tool, {}, s.gate, ctx());
    assert.equal(r.isError, false, tool);
    assert.equal(textOf(r), PC_TOOL_SPECS.find((x) => x.name === tool)?.done);
    assert.deepEqual(s.asked, [`mcp__${PC_SERVICE}__${tool}`]);
    assert.deepEqual(s.channel.sent, [{ op: "run", action: tool }], "no target, no params");
  }
  assert.ok(s.logs.some((l) => /^info \[shadow-core\] pc tool pc_restart: r-1 -> ok done$/.test(l)), s.logs.join("\n"));
});

test("a confirmation the user declines runs nothing", async () => {
  const s = await setup({ gateAnswer: () => false });
  await allow(s, "pc_shutdown", "shutdown");
  const r = await s.gw.call(PC_SERVICE, "pc_shutdown", {}, s.gate, ctx());
  assert.deepEqual(r, { content: [{ type: "text", text: "denied by the user" }], isError: true });
  assert.deepEqual(s.channel.sent, []);
});

test("the row switched off while the confirmation was open: not run, no second row count", async () => {
  const s = await setup();
  await allow(s, "pc_restart", "restart");
  const row = s.store.lookup(rowOf("restart"));
  assert.ok(row.state === "on");
  const gate: GatewayGate = async (name, input) => {
    await s.store.setEnabled(MANAGER, row.rowId, false);
    return { behavior: "allow", updatedInput: input };
  };
  const r = await s.gw.call(PC_SERVICE, "pc_restart", {}, gate, ctx());
  assert.deepEqual(r, { content: [{ type: "text", text: PC_TOOLS_TEXT.notAllowed(false) }], isError: true });
  assert.deepEqual(s.channel.sent, []);
  assert.equal((await s.store.list()).rows[0]?.requests, 1, "the re-check records nothing");
});

test("permission list unavailable (corrupt file): every PC tool refused, nothing written, no gate", async () => {
  const s = await setup({ corrupt: true });
  assert.equal(s.store.available, false);
  for (const t of ["pc_lock", "pc_sleep"]) {
    const r = await s.gw.call(PC_SERVICE, t, {}, s.gate, ctx());
    assert.deepEqual(r, { content: [{ type: "text", text: PC_TOOLS_TEXT.listUnavailable }], isError: true });
  }
  assert.deepEqual(s.asked, []);
  assert.deepEqual(s.channel.sent, []);
  assert.ok(s.logs.some((l) => l.startsWith("warn [shadow-core] pc tool pc_lock: refused, permission list unavailable")));
});

// ------------------------------------------------------------------ PC state (T13.2)

test("PC off or in dev: hidden and refused before the row check (no row added); no_session: lock and power still run", async () => {
  const s = await setup({ state: null });
  assert.deepEqual((await s.gw.listTools(PC_SERVICE)).map((t) => t.name), []);
  let r = await s.gw.call(PC_SERVICE, "pc_sleep", {}, s.gate, ctx());
  assert.equal(textOf(r), PC_TOOL_MESSAGES.unavailable("pc_sleep", "off"));
  assert.equal((await s.store.list()).rows.length, 0, "no row for a PC that could not have run it");
  s.tracker.report(NO_SESSION);
  assert.deepEqual((await s.gw.listTools(PC_SERVICE)).map((t) => t.name), ["pc_lock", "pc_sleep", "pc_shutdown", "pc_restart"]);
  await allow(s, "pc_sleep", "sleep");
  r = await s.gw.call(PC_SERVICE, "pc_sleep", {}, s.gate, ctx());
  assert.equal(r.isError, false);
  s.tracker.enterDev();
  r = await s.gw.call(PC_SERVICE, "pc_sleep", {}, s.gate, ctx());
  assert.equal(textOf(r), PC_TOOL_MESSAGES.unavailable("pc_sleep", "dev"));
});

test("the PC leaves the channel while the command runs: the interrupted text, not a failure claim", async () => {
  const s = await setup();
  await allow(s, "pc_sleep", "sleep");
  let release!: () => void;
  s.channel.hold = new Promise<void>((res) => (release = res));
  const pending = s.gw.call(PC_SERVICE, "pc_sleep", {}, s.gate, ctx());
  while (s.channel.sent.length === 0) await new Promise((res) => setImmediate(res));
  s.tracker.disconnected();
  assert.deepEqual(await pending, { content: [{ type: "text", text: PC_TOOL_MESSAGES.interrupted }], isError: true });
  release();
});

test("no agent channel object: the off text", async () => {
  const s = await setup({ channel: false });
  await allow(s, "pc_lock", "lock");
  const r = await s.gw.call(PC_SERVICE, "pc_lock", {}, s.gate, ctx());
  assert.deepEqual(r, { content: [{ type: "text", text: PC_TOOLS_TEXT.noChannel }], isError: true });
});

// ------------------------------------------------------------------ answer codes

test("every answer code has its text; only done (and already_locked for lock) is a success", () => {
  const spec = (n: string) => PC_TOOL_SPECS.find((s) => s.name === n)!;
  const res = (ok: boolean, code: PcResponseCode): PcResponse => ({ requestId: "r-1", ok, code });
  assert.deepEqual(pcResponseText(spec("pc_lock"), res(true, "already_locked")), {
    text: PC_TOOLS_TEXT.alreadyLocked,
    isError: false,
    user: { text: PC_TOOLS_TEXT.alreadyLocked, status: "done" },
  });
  assert.equal(pcResponseText(spec("pc_sleep"), res(true, "already_locked")).isError, true, "already_locked is no success for power");
  assert.equal(pcResponseText(spec("pc_sleep"), res(false, "done")).isError, true, "ok:false with done is no success");
  const errors: PcResponseCode[] = ["no_session", "locked", "unsupported", "rejected", "not_found", "failed", "interrupted", "timeout"];
  for (const code of errors) {
    const r = pcResponseText(spec("pc_shutdown"), res(false, code));
    assert.equal(r.isError, true, code);
    assert.equal(r.text, PC_TOOLS_TEXT.codes[code as keyof typeof PC_TOOLS_TEXT.codes], code);
    if (code !== "interrupted") assert.match(r.text, /do not use a Home Assistant device/, code);
    // T36: tier 0's text is the Turkish part alone, never an instruction for the model.
    const user = PC_USER_TEXT.codes[code as keyof typeof PC_USER_TEXT.codes];
    assert.deepEqual(r.user, { text: user, status: "error" }, code);
    assert.ok(r.text.startsWith(user), code);
    assert.doesNotMatch(user, /Tell the user|do not|Ask the user/, code);
  }
  assert.match(PC_TOOLS_TEXT.codes.timeout, /yapılıp yapılmadığı bilinmiyor/);
  assert.match(PC_TOOLS_TEXT.codes.no_session, /oturum açık değil/);
});

test("the gateway hands the PC's answer through: no_session from the service, timeout from the channel", async () => {
  const s = await setup();
  await allow(s, "pc_lock", "lock");
  s.channel.answer = { ok: false, code: "no_session" };
  let r = await s.gw.call(PC_SERVICE, "pc_lock", {}, s.gate, ctx());
  assert.deepEqual(r, { content: [{ type: "text", text: PC_TOOLS_TEXT.codes.no_session }], isError: true });
  s.channel.answer = { ok: false, code: "timeout" };
  r = await s.gw.call(PC_SERVICE, "pc_lock", {}, s.gate, ctx());
  assert.deepEqual(r, { content: [{ type: "text", text: PC_TOOLS_TEXT.codes.timeout }], isError: true });
  assert.ok(s.logs.some((l) => l === "warn [shadow-core] pc tool pc_lock: r-2 -> not ok timeout"), s.logs.join("\n"));
});

test("a prepare step that throws ends the call with the failed text, before the gate", async () => {
  const gw = new McpGateway({
    sources: [
      {
        kind: "local",
        service: "x",
        tools: [{ name: "t", description: "t", shape: {}, prepare: async () => { throw new Error("boom"); }, handler: async () => ({ text: "ran", isError: false }) }],
      },
    ],
  });
  let asked = 0;
  const gate: GatewayGate = async (_n, i) => {
    asked++;
    return { behavior: "allow", updatedInput: i };
  };
  const r = await gw.call("x", "t", {}, gate, ctx());
  assert.deepEqual(r, { content: [{ type: "text", text: "The tool 't' failed." }], isError: true });
  assert.equal(asked, 0);
});
