/**
 * T13.2: PC tools follow the PC state (docs/13 §1.5, §2.2). Visibility per
 * state, re-announced lists, refusal at call time and interruption of a
 * running call when the PC leaves the channel.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { createGatewaySdkServers } from "../src/gateway-sdk.js";
import type { RemoteMcpClient } from "../src/mcp-direct.js";
import { GATEWAY_MESSAGES, McpGateway, type GatewayGate, type LocalTool, type ToolAvailability } from "../src/mcp-gateway.js";
import type { PermissionCallback } from "../src/model-provider.js";
import { PcStateTracker, type AgentStateReport } from "../src/pc-state.js";
import { PC_SERVICE, PC_TOOL_MESSAGES, pcToolAvailability, pcToolVisible } from "../src/pc/tool-availability.js";

const FULL: AgentStateReport = { session: "active", tray: true, pc: { locked: false, fullscreen: false, gameMode: false } };
const NO_SESSION: AgentStateReport = { session: "none", tray: false, pc: null };

const allow: PermissionCallback = async (_n, i) => ({ behavior: "allow", updatedInput: i });
const ctx = () => ({ signal: new AbortController().signal, toolUseID: "t" });

/** A local tool whose handler waits until `release` is called (or returns at once when not held). */
function pcTool(name: string, held?: { wait: Promise<void>; calls: string[] }): LocalTool {
  return {
    name,
    description: name,
    shape: { target: z.string().optional() },
    handler: async () => {
      held?.calls.push(name);
      if (held) await held.wait;
      return { text: `ok:${name}`, isError: false };
    },
  };
}

function setup(o: { held?: { wait: Promise<void>; calls: string[] } } = {}) {
  const tracker = new PcStateTracker();
  const gw = new McpGateway({
    availability: pcToolAvailability(tracker),
    sources: [
      { kind: "local", service: PC_SERVICE, tools: ["pc_sleep", "pc_shutdown", "pc_restart", "pc_lock", "pc_open_app", "pc_status"].map((n) => pcTool(n, o.held)) },
      { kind: "local", service: "shadow-vault", tools: [pcTool("vault_read")] },
    ],
  });
  return { tracker, gw };
}

const names = async (gw: McpGateway, service: string) => (await gw.listTools(service)).map((t) => t.name);

function hold() {
  let release!: () => void;
  const wait = new Promise<void>((r) => (release = r));
  return { wait, release, calls: [] as string[] };
}

test("visibility table of docs/13 §2.2", () => {
  for (const t of ["pc_sleep", "pc_shutdown", "pc_restart", "pc_lock", "pc_open_app", "pc_find", "pc_status"]) {
    assert.equal(pcToolVisible(t, "off"), false, `${t} off`);
    assert.equal(pcToolVisible(t, "dev"), false, `${t} dev`);
    assert.equal(pcToolVisible(t, "full"), true, `${t} full`);
  }
  for (const t of ["pc_sleep", "pc_shutdown", "pc_restart", "pc_lock"]) assert.equal(pcToolVisible(t, "no_session"), true, t);
  for (const t of ["pc_open_app", "pc_find", "pc_status"]) assert.equal(pcToolVisible(t, "no_session"), false, t);
});

test("the offered list follows the state; other services are untouched", async () => {
  const { tracker, gw } = setup();
  assert.deepEqual(await names(gw, PC_SERVICE), [], "off: no PC tool");
  assert.deepEqual(await names(gw, "shadow-vault"), ["vault_read"]);
  tracker.report(NO_SESSION);
  assert.deepEqual(await names(gw, PC_SERVICE), ["pc_sleep", "pc_shutdown", "pc_restart", "pc_lock"]);
  tracker.report(FULL);
  assert.deepEqual(await names(gw, PC_SERVICE), ["pc_sleep", "pc_shutdown", "pc_restart", "pc_lock", "pc_open_app", "pc_status"]);
  tracker.enterDev();
  assert.deepEqual(await names(gw, PC_SERVICE), [], "dev: no PC tool");
  assert.deepEqual(await names(gw, "shadow-vault"), ["vault_read"]);
  tracker.disconnected();
  assert.deepEqual(await names(gw, PC_SERVICE), [], "dev is held after the drop");
  gw.close();
});

test("a state change announces the PC list once; desktop flag changes do not; close() unsubscribes", () => {
  const { tracker, gw } = setup();
  const changed: string[] = [];
  gw.onToolsChanged((s) => changed.push(s));
  tracker.report(FULL);
  tracker.report({ ...FULL, pc: { locked: true, fullscreen: false, gameMode: false } });
  tracker.report(NO_SESSION);
  tracker.disconnected();
  assert.deepEqual(changed, [PC_SERVICE, PC_SERVICE, PC_SERVICE]);
  gw.close();
  tracker.report(FULL);
  assert.equal(changed.length, 3, "nothing after close");
});

test("a hidden tool is refused before the gate, with the state's text", async () => {
  const { tracker, gw } = setup();
  let asked = 0;
  const gate: GatewayGate = async (n, i) => {
    asked++;
    return allow(n, i, { signal: new AbortController().signal, toolUseID: "t" });
  };
  let r = await gw.call(PC_SERVICE, "pc_sleep", {}, gate, ctx());
  assert.deepEqual(r, { content: [{ type: "text", text: PC_TOOL_MESSAGES.unavailable("pc_sleep", "off") }], isError: true });
  assert.match(r.content[0]?.text ?? "", /Bilgisayar kapalı\./);
  tracker.report(NO_SESSION);
  r = await gw.call(PC_SERVICE, "pc_open_app", {}, gate, ctx());
  assert.equal(r.isError, true);
  assert.match(r.content[0]?.text ?? "", /Bilgisayarda oturum açık değil\./);
  r = await gw.call(PC_SERVICE, "pc_shutdown", {}, gate, ctx());
  assert.deepEqual(r, { content: [{ type: "text", text: "ok:pc_shutdown" }], isError: false }, "power runs without a session");
  tracker.enterDev();
  r = await gw.call(PC_SERVICE, "pc_lock", {}, gate, ctx());
  assert.match(r.content[0]?.text ?? "", /Bilgisayar geliştirme kipinde\./);
  assert.equal(asked, 1, "only the visible call reached the gate");
  assert.deepEqual(await gw.call("shadow-vault", "vault_read", {}, gate, ctx()), { content: [{ type: "text", text: "ok:vault_read" }], isError: false });
  gw.close();
});

test("the PC goes away during the confirmation: the approved call is not run", async () => {
  const h = hold();
  const { tracker, gw } = setup({ held: h });
  tracker.report(FULL);
  const gate: GatewayGate = async (n, i, c) => {
    tracker.disconnected();
    return allow(n, i, c);
  };
  const r = await gw.call(PC_SERVICE, "pc_open_app", {}, gate, ctx());
  assert.equal(r.isError, true);
  assert.match(r.content[0]?.text ?? "", /Bilgisayar kapalı\./);
  assert.deepEqual(h.calls, []);
  gw.close();
});

for (const leave of ["off", "dev"] as const) {
  test(`a running PC call ends with "interrupted" when the state goes ${leave}`, async () => {
    const h = hold();
    const { tracker, gw } = setup({ held: h });
    tracker.report(FULL);
    const p = gw.call(PC_SERVICE, "pc_open_app", {}, allow, ctx());
    for (let i = 0; i < 200 && h.calls.length === 0; i++) await new Promise((r) => setTimeout(r, 1));
    assert.deepEqual(h.calls, ["pc_open_app"], "the call is running");
    if (leave === "off") tracker.disconnected();
    else tracker.enterDev();
    const r = await p;
    assert.deepEqual(r, { content: [{ type: "text", text: PC_TOOL_MESSAGES.interrupted }], isError: true });
    assert.match(PC_TOOL_MESSAGES.interrupted, /yapılıp yapılmadığı bilinmiyor/);
    h.release();
    gw.close();
  });
}

test("full -> no_session while a call runs does not interrupt it; non-PC calls are never interrupted", async () => {
  const h = hold();
  const { tracker, gw } = setup({ held: h });
  tracker.report(FULL);
  const pc = gw.call(PC_SERVICE, "pc_open_app", {}, allow, ctx());
  const vault = gw.call("shadow-vault", "vault_read", {}, allow, ctx());
  for (let i = 0; i < 200 && h.calls.length < 1; i++) await new Promise((r) => setTimeout(r, 1));
  assert.deepEqual(h.calls, ["pc_open_app"], "the call is running");
  tracker.report(NO_SESSION);
  h.release();
  assert.deepEqual(await pc, { content: [{ type: "text", text: "ok:pc_open_app" }], isError: false });
  assert.equal((await vault).isError, false);
  gw.close();
});

test("a local PC handler sees the interruption in ctx.signal; the call's own cancel still reaches it; other services get their own signal (T30 finding)", async () => {
  const tracker = new PcStateTracker();
  const seen: Record<string, AbortSignal | undefined> = {};
  let release!: () => void;
  const wait = new Promise<void>((r) => (release = r));
  const watching = (name: string): LocalTool => ({
    name,
    description: name,
    shape: {},
    handler: async (_a, c) => {
      seen[name] = c.signal;
      await wait;
      return { text: `ok:${name}`, isError: false };
    },
  });
  const gw = new McpGateway({
    availability: pcToolAvailability(tracker),
    sources: [
      { kind: "local", service: PC_SERVICE, tools: [watching("pc_sleep"), watching("pc_lock")] },
      { kind: "local", service: "shadow-vault", tools: [watching("vault_read")] },
    ],
  });
  tracker.report(FULL);
  const own = new AbortController();
  const vaultSignal = new AbortController().signal;
  const pc = gw.call(PC_SERVICE, "pc_sleep", {}, allow, ctx());
  const cancelled = gw.call(PC_SERVICE, "pc_lock", {}, allow, { signal: own.signal, toolUseID: "t2" });
  const vault = gw.call("shadow-vault", "vault_read", {}, allow, { signal: vaultSignal, toolUseID: "t3" });
  for (let i = 0; i < 200 && Object.keys(seen).length < 3; i++) await new Promise((r) => setTimeout(r, 1));
  assert.equal(seen.vault_read, vaultSignal, "a service without interruptions gets the call's own signal");
  own.abort();
  assert.equal(seen.pc_lock?.aborted, true, "the call's own cancel reaches the handler");
  assert.equal(seen.pc_sleep?.aborted, false);
  tracker.disconnected();
  assert.equal(seen.pc_sleep?.aborted, true, "the PC leaving the channel reaches the handler");
  assert.deepEqual(await pc, { content: [{ type: "text", text: PC_TOOL_MESSAGES.interrupted }], isError: true });
  assert.deepEqual(await cancelled, { content: [{ type: "text", text: GATEWAY_MESSAGES.cancelled }], isError: true });
  release();
  assert.equal((await vault).isError, false);
  gw.close();
});

/** Remote `shadow-pc` that holds every call until released; counts open interruption watches. */
function remoteSetup() {
  const tracker = new PcStateTracker();
  const inner = pcToolAvailability(tracker);
  let open = 0;
  const availability: ToolAvailability = {
    unavailable: (s, t) => inner.unavailable(s, t),
    subscribe: (l) => inner.subscribe(l),
    interruptions(s) {
      const w = inner.interruptions(s);
      if (!w) return w;
      open++;
      return { ...w, dispose: () => (open--, w.dispose()) };
    },
  };
  const calls: string[] = [];
  let release: (() => void) | undefined;
  const remote: RemoteMcpClient = {
    listTools: async () => ({ tools: ["pc_sleep", "pc_open_app"].map((name) => ({ name, inputSchema: { type: "object" } })) }),
    // Ignores its signal: the result only comes on release (a service that answers late).
    callTool: async (_s, tool) => {
      calls.push(tool);
      await new Promise<void>((r) => (release = r));
      return { text: `ok:${tool}`, isError: false };
    },
  };
  const gw = new McpGateway({ availability, sources: [{ kind: "remote", service: PC_SERVICE, client: remote }] });
  return { tracker, gw, calls, open: () => open, release: () => release?.() };
}

test("remote PC service: a hidden tool is refused before and after the confirmation", async () => {
  const { tracker, gw, calls } = remoteSetup();
  await gw.warm();
  let asked = 0;
  const counting: GatewayGate = async (n, i, c) => (asked++, allow(n, i, c));
  let r = await gw.call(PC_SERVICE, "pc_sleep", {}, counting, ctx());
  assert.match(r.content[0]?.text ?? "", /Bilgisayar kapalı\./);
  assert.equal(asked, 0, "refused before the gate");
  tracker.report(FULL);
  const dropping: GatewayGate = async (n, i, c) => (tracker.report(NO_SESSION), allow(n, i, c));
  r = await gw.call(PC_SERVICE, "pc_open_app", {}, dropping, ctx());
  assert.match(r.content[0]?.text ?? "", /Bilgisayarda oturum açık değil\./);
  assert.deepEqual(calls, [], "nothing reached the service");
  gw.close();
});

test("the interruption watch is disposed when a call ends, normally or interrupted", async () => {
  const { tracker, gw, calls, open, release } = remoteSetup();
  await gw.warm();
  tracker.report(FULL);
  const ok = gw.call(PC_SERVICE, "pc_open_app", {}, allow, ctx());
  for (let i = 0; i < 200 && calls.length < 1; i++) await new Promise((r) => setTimeout(r, 1));
  assert.equal(open(), 1);
  release();
  assert.equal((await ok).isError, false);
  assert.equal(open(), 0, "disposed after a normal end");
  const cut = gw.call(PC_SERVICE, "pc_open_app", {}, allow, ctx());
  for (let i = 0; i < 200 && calls.length < 2; i++) await new Promise((r) => setTimeout(r, 1));
  tracker.disconnected();
  assert.equal((await cut).content[0]?.text, PC_TOOL_MESSAGES.interrupted);
  assert.equal(open(), 0, "disposed after an interruption");
  release();
  gw.close();
});

test("a cancelled call stays cancelled when the PC drops before the service answers", async () => {
  const { tracker, gw, calls, release } = remoteSetup();
  await gw.warm();
  tracker.report(FULL);
  const ac = new AbortController();
  const p = gw.call(PC_SERVICE, "pc_open_app", {}, allow, { signal: ac.signal, toolUseID: "t" });
  for (let i = 0; i < 200 && calls.length < 1; i++) await new Promise((r) => setTimeout(r, 1));
  assert.deepEqual(calls, ["pc_open_app"]);
  ac.abort();
  tracker.disconnected();
  assert.deepEqual(await p, { content: [{ type: "text", text: GATEWAY_MESSAGES.cancelled }], isError: true });
  release();
  gw.close();
});

test("a remote PC call: the interruption aborts the forwarded call's signal", async () => {
  const tracker = new PcStateTracker();
  let seen: AbortSignal | undefined;
  const remote: RemoteMcpClient = {
    listTools: async () => ({ tools: [{ name: "pc_open_app", inputSchema: { type: "object" } }] }),
    callTool: (_s, _t, _a, signal) =>
      new Promise((_resolve, reject) => {
        seen = signal;
        signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      }),
  };
  const gw = new McpGateway({ availability: pcToolAvailability(tracker), sources: [{ kind: "remote", service: PC_SERVICE, client: remote }] });
  await gw.warm();
  tracker.report(FULL);
  const p = gw.call(PC_SERVICE, "pc_open_app", {}, allow, ctx());
  for (let i = 0; i < 200 && !seen; i++) await new Promise((r) => setTimeout(r, 1));
  assert.ok(seen);
  tracker.disconnected();
  const r = await p;
  assert.equal(r.content[0]?.text, PC_TOOL_MESSAGES.interrupted);
  assert.equal(seen.aborted, true, "the remote call stops waiting");
  gw.close();
});

test("a live SDK session gets tools/list_changed on a state change and lists the new set", async () => {
  const { tracker, gw } = setup();
  const server = createGatewaySdkServers(gw, allow)[PC_SERVICE];
  assert.ok(server);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.instance.connect(a);
  const client = new Client({ name: "test", version: "1" });
  await client.connect(b);
  let notified = 0;
  client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
    notified++;
  });
  assert.deepEqual((await client.listTools()).tools, []);
  tracker.report(NO_SESSION);
  for (let i = 0; i < 200 && notified === 0; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(notified, 1);
  assert.deepEqual(
    (await client.listTools()).tools.map((t) => t.name),
    ["pc_sleep", "pc_shutdown", "pc_restart", "pc_lock"],
  );
  await client.close();
  gw.close();
});
