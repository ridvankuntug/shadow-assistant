/**
 * T68.2 / T68.4: the LAN check of `pc_status` (pc/reach-probe.ts) and how the
 * tool words its result. The TCP primitive is injected; the real
 * `tcpProbe` is tried against local sockets only.
 */
import assert from "node:assert/strict";
import { createServer, type AddressInfo } from "node:net";
import { test } from "node:test";
import { McpGateway, type GatewayGate } from "../src/mcp-gateway.js";
import { PcStateTracker, type AgentStateReport } from "../src/pc-state.js";
import {
  loadPcProbeConfig,
  PC_PROBE_TIMEOUT_MS,
  PcReachProbe,
  tcpProbe,
  type PcProbeConfig,
  type PcProbeResult,
  type TcpOutcome,
} from "../src/pc/reach-probe.js";
import { PC_STATUS_TEXT, PC_STATUS_TOOL, pcStatusText, trackPcLastSeen, type PcAgentView } from "../src/pc/status-tool.js";
import { WAKE_SERVICE, wakeService } from "../src/pc/wake-tool.js";

const FULL: AgentStateReport = { session: "active", tray: true, pc: { locked: false, fullscreen: false, gameMode: false } };
const ADDR = "10.255.0.1"; // synthetic placeholder, not a real host
const ctx = () => ({ signal: new AbortController().signal, toolUseID: "t" });

// ---------------------------------------------------------------- config

test("config: unset = off without warning", () => {
  assert.deepEqual(loadPcProbeConfig({}), { warnings: [] });
  assert.deepEqual(loadPcProbeConfig({ CORE_PC_PROBE_ADDR: "  " }), { warnings: [] });
});

test("config: a private IPv4 literal plus a port, fixed short timeout", () => {
  assert.deepEqual(loadPcProbeConfig({ CORE_PC_PROBE_ADDR: ` ${ADDR} `, CORE_PC_PROBE_PORT: " 22 " }).config, { host: ADDR, port: 22, timeoutMs: PC_PROBE_TIMEOUT_MS });
  assert.deepEqual(loadPcProbeConfig({ CORE_PC_PROBE_ADDR: "10.1.2.3", CORE_PC_PROBE_PORT: "3389" }).config, {
    host: "10.1.2.3",
    port: 3389,
    timeoutMs: PC_PROBE_TIMEOUT_MS,
  });
  assert.ok(loadPcProbeConfig({ CORE_PC_PROBE_ADDR: "172.16.0.1", CORE_PC_PROBE_PORT: "22" }).config);
  assert.ok(PC_PROBE_TIMEOUT_MS <= 1_500);
});

test("config: invalid address is off with a warning naming the variable, never the value", () => {
  const bad = [
    "-c 1000",
    "192.168.0.50; rm -rf /",
    "$(reboot)",
    "pc.local",
    "8.8.8.8", // public
    "127.0.0.1", // loopback
    "172.32.0.1", // outside 172.16/12
    "192.168.0.256",
    "192.168.0",
    "::1",
    "fe80::1",
    "192.168.0.50:3389",
  ];
  for (const v of bad) {
    const r = loadPcProbeConfig({ CORE_PC_PROBE_ADDR: v, CORE_PC_PROBE_PORT: "22" });
    assert.equal(r.config, undefined, v);
    assert.equal(r.warnings.length, 1, v);
    assert.match(r.warnings[0]!, /CORE_PC_PROBE_ADDR must be a private IPv4 address literal/);
    assert.ok(!r.warnings[0]!.includes(v), `warning leaks the value ${v}`);
  }
});

test("config: address without a port (no ping fallback), invalid port, or port without address is off with a warning", () => {
  const noPort = loadPcProbeConfig({ CORE_PC_PROBE_ADDR: ADDR });
  assert.equal(noPort.config, undefined);
  assert.equal(noPort.warnings.length, 1);
  assert.match(noPort.warnings[0]!, /CORE_PC_PROBE_ADDR is set but CORE_PC_PROBE_PORT is not/);
  assert.ok(!noPort.warnings[0]!.includes(ADDR));
  for (const p of ["0", "65536", "-1", "80a", "1e3", "99999"]) {
    const r = loadPcProbeConfig({ CORE_PC_PROBE_ADDR: ADDR, CORE_PC_PROBE_PORT: p });
    assert.equal(r.config, undefined, p);
    assert.match(r.warnings[0]!, /CORE_PC_PROBE_PORT must be a TCP port number/);
  }
  const r = loadPcProbeConfig({ CORE_PC_PROBE_PORT: "3389" });
  assert.equal(r.config, undefined);
  assert.match(r.warnings[0]!, /CORE_PC_PROBE_PORT is set but CORE_PC_PROBE_ADDR is not/);
});

// ---------------------------------------------------------------- probe

const cfg = (o: Partial<PcProbeConfig> = {}): PcProbeConfig => ({ host: ADDR, port: 3389, timeoutMs: 100, ...o });

test("probe: TCP open or refused -> reachable; no answer -> no_answer; host and port go to the TCP check as given", async () => {
  const seen: Array<[string, number, number]> = [];
  for (const kind of ["open", "refused"] as const) {
    const tcp = async (h: string, p: number, t: number): Promise<TcpOutcome> => (seen.push([h, p, t]), { kind });
    assert.equal(await new PcReachProbe(cfg(), { tcp }).probe(), "reachable", kind);
  }
  assert.deepEqual(seen, [[ADDR, 3389, 100], [ADDR, 3389, 100]]);
  assert.equal(await new PcReachProbe(cfg(), { tcp: async () => ({ kind: "no_answer" }) }).probe(), "no_answer");
});

test("probe: a TCP error -> unavailable, one warning per distinct reason, never the address", async () => {
  const logs: string[] = [];
  const p = new PcReachProbe(cfg(), { tcp: async () => ({ kind: "error", reason: "EPERM" }), log: (m) => logs.push(m) });
  for (let i = 0; i < 3; i++) assert.equal(await p.probe(), "unavailable");
  assert.equal(logs.length, 1);
  assert.match(logs[0]!, /pc_status network check: TCP check error \(EPERM\)/);
  assert.ok(!logs[0]!.includes(ADDR));
});

test("probe: a rejecting primitive is unavailable, never a rejection", async () => {
  const p = new PcReachProbe(cfg(), { tcp: () => Promise.reject(new Error("boom")) });
  assert.equal(await p.probe(), "unavailable");
});

test("probe: no ping is run (only the TCP check is called)", async () => {
  let calls = 0;
  await new PcReachProbe(cfg(), { tcp: async () => (calls++, { kind: "open" }) }).probe();
  assert.equal(calls, 1);
});

test("probe: timeout — a primitive that never settles is bounded by the guard (no_answer)", async () => {
  const never = () => new Promise<TcpOutcome>(() => undefined);
  const t0 = Date.now();
  assert.equal(await new PcReachProbe(cfg({ timeoutMs: 50 }), { tcp: never }).probe(), "no_answer");
  const took = Date.now() - t0;
  assert.ok(took >= 50 && took < 1_000, `took ${took} ms`);
});

test("tcpProbe: accepted -> open, refused -> refused (local sockets; the silent path is the timer, covered by the guard test)", async () => {
  const srv = createServer((s) => s.destroy());
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  const port = (srv.address() as AddressInfo).port;
  try {
    assert.deepEqual(await tcpProbe("127.0.0.1", port, 1_000), { kind: "open" });
  } finally {
    await new Promise((r) => srv.close(r));
  }
  // The port was just freed: nothing listens there now.
  assert.deepEqual(await tcpProbe("127.0.0.1", port, 1_000), { kind: "refused" });
});

// ---------------------------------------------------------------- the tool with the check

function setup(result: () => Promise<PcProbeResult>) {
  const tracker = new PcStateTracker();
  const seen = trackPcLastSeen(tracker);
  let agent: PcAgentView | null = null;
  let probes = 0;
  const svc = wakeService({
    wake: { wake: async () => ({ result: "sent" }) },
    state: () => tracker.state,
    status: { snapshot: () => tracker.snapshot(), agent: () => agent, lastSeen: seen.get, probe: () => (probes++, result()) },
  });
  const gate: GatewayGate = async (_n, input) => ({ behavior: "allow", updatedInput: input });
  const gw = new McpGateway({ sources: [svc.source] });
  return {
    tracker,
    gw,
    probes: () => probes,
    setAgent: (a: PcAgentView | null) => (agent = a),
    call: async () => {
      const r = await gw.call(WAKE_SERVICE, PC_STATUS_TOOL, {}, gate, ctx());
      assert.equal(r.isError, false);
      return r.content[0]!.text;
    },
  };
}

test("tool: channel connected -> on, no network check", async () => {
  const s = setup(async () => "no_answer");
  s.setAgent({ connectedAt: Date.now() });
  s.tracker.report(FULL);
  const text = await s.call();
  assert.match(text, /^Bilgisayar: açık \(Shadow ajanı bağlı\)\./);
  assert.equal(s.probes(), 0);
  assert.ok(text.endsWith(PC_STATUS_TEXT.tail));
});

test("tool: no channel + LAN answer -> 'açık ama Shadow servisi bağlı değil'", async () => {
  const s = setup(async () => "reachable");
  const text = await s.call();
  assert.match(text, /^Bilgisayar: açık ama Shadow servisi bağlı değil/);
  assert.match(text, /Ajan kanalı: bağlı değil/);
  assert.equal(s.probes(), 1);
  assert.ok(text.endsWith(PC_STATUS_TEXT.tailChecked));
});

test("tool: no channel + no LAN answer -> off or asleep, says sleep and off cannot be told apart", async () => {
  const s = setup(async () => "no_answer");
  const text = await s.call();
  assert.match(text, /^Bilgisayar: büyük olasılıkla kapalı veya uykuda \(ajan bağlı değil ve yerel ağdaki kısa erişim denemesine de yanıt vermedi; açık olup güvenlik duvarı yanıtı engelliyor da olabilir\)\./);
  assert.match(text, /ayırt edilemez/);
  assert.ok(text.endsWith(PC_STATUS_TEXT.tailChecked));
});

test("tool: check unavailable or throwing -> the old answer", async () => {
  for (const r of [async () => "unavailable" as const, () => Promise.reject(new Error("x"))]) {
    const text = await setup(r).call();
    assert.match(text, /^Bilgisayar: kapalı veya uykuda olabilir \(ajan bağlı değil; açık ama ajan çalışmıyor da olabilir\)\./);
    assert.ok(text.endsWith(PC_STATUS_TEXT.tail));
  }
});

test("tool: development mode makes no network check", async () => {
  const s = setup(async () => "reachable");
  s.tracker.report(FULL);
  s.tracker.enterDev();
  const text = await s.call();
  assert.match(text, /^Bilgisayar: geliştirme kipinde/);
  assert.equal(s.probes(), 0);
});

test("tool: the agent connecting during the check wins over the check's result", async () => {
  const box: { s?: ReturnType<typeof setup> } = {};
  const s = setup(async () => {
    box.s!.setAgent({ connectedAt: Date.now() });
    box.s!.tracker.report(FULL);
    return "no_answer";
  });
  box.s = s;
  const text = await s.call();
  assert.match(text, /^Bilgisayar: açık \(Shadow ajanı bağlı\)\./);
});

test("tool: no address configured (no probe) -> old answer, old description; with it the description mentions the check", async () => {
  const tracker = new PcStateTracker();
  const base = { snapshot: () => tracker.snapshot(), agent: () => null, lastSeen: () => null };
  const plain = wakeService({ wake: { wake: async () => ({ result: "sent" }) }, state: () => tracker.state, status: base });
  const probed = wakeService({
    wake: { wake: async () => ({ result: "sent" }) },
    state: () => tracker.state,
    status: { ...base, probe: async () => "reachable" },
  });
  const desc = (svc: typeof plain) => (svc.source.kind === "local" ? svc.source.tools.find((t) => t.name === PC_STATUS_TOOL)!.description : "");
  assert.equal(desc(plain), PC_STATUS_TEXT.description);
  assert.equal(desc(probed), PC_STATUS_TEXT.descriptionProbe);
  assert.match(pcStatusText(base), /kapalı veya uykuda olabilir/);
  // A result passed for a non-off state is ignored.
  tracker.report(FULL);
  assert.match(pcStatusText(base, "reachable"), /^Bilgisayar: açık \(Shadow ajanı bağlı\)\./);
});
