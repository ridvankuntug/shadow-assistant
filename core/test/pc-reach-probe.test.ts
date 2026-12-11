/**
 * T68.2 / T68.4: the LAN check of `pc_status` (pc/reach-probe.ts) and how the
 * tool words its result. The ping and TCP primitives are injected; the real
 * `tcpProbe` is tried against local sockets only. No real ping is run.
 */
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { McpGateway, type GatewayGate } from "../src/mcp-gateway.js";
import { PcStateTracker, type AgentStateReport } from "../src/pc-state.js";
import {
  loadPcProbeConfig,
  PC_PROBE_TIMEOUT_MS,
  PcReachProbe,
  systemPing,
  tcpProbe,
  type PcProbeConfig,
  type PcProbeResult,
  type PingOutcome,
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

test("config: a private IPv4 literal, optional port, fixed short timeout", () => {
  assert.deepEqual(loadPcProbeConfig({ CORE_PC_PROBE_ADDR: ` ${ADDR} ` }).config, { host: ADDR, timeoutMs: PC_PROBE_TIMEOUT_MS });
  assert.deepEqual(loadPcProbeConfig({ CORE_PC_PROBE_ADDR: "10.1.2.3", CORE_PC_PROBE_PORT: "3389" }).config, {
    host: "10.1.2.3",
    port: 3389,
    timeoutMs: PC_PROBE_TIMEOUT_MS,
  });
  assert.ok(loadPcProbeConfig({ CORE_PC_PROBE_ADDR: "172.16.0.1" }).config);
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
    const r = loadPcProbeConfig({ CORE_PC_PROBE_ADDR: v });
    assert.equal(r.config, undefined, v);
    assert.equal(r.warnings.length, 1, v);
    assert.match(r.warnings[0]!, /CORE_PC_PROBE_ADDR must be a private IPv4 address literal/);
    assert.ok(!r.warnings[0]!.includes(v), `warning leaks the value ${v}`);
  }
});

test("config: invalid port or port without address is off with a warning", () => {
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

const cfg = (o: Partial<PcProbeConfig> = {}): PcProbeConfig => ({ host: ADDR, timeoutMs: 100, ...o });
const after = <T>(ms: number, v: T) => new Promise<T>((r) => setTimeout(() => r(v), ms));

test("probe: ping reply -> reachable; no reply -> no_answer; the address goes to ping as given", async () => {
  const seen: Array<[string, number]> = [];
  const ping = async (h: string, t: number): Promise<PingOutcome> => (seen.push([h, t]), { kind: "reply" });
  assert.equal(await new PcReachProbe(cfg(), { ping }).probe(), "reachable");
  assert.deepEqual(seen, [[ADDR, 100]]);
  assert.equal(await new PcReachProbe(cfg(), { ping: async () => ({ kind: "no_reply" }) }).probe(), "no_answer");
});

test("probe: ping cannot run -> unavailable, one warning per distinct reason", async () => {
  const logs: string[] = [];
  const p = new PcReachProbe(cfg(), { ping: async () => ({ kind: "error", reason: "exit 2: ping: socket: Operation not permitted" }), log: (m) => logs.push(m) });
  assert.equal(await p.probe(), "unavailable");
  assert.equal(await p.probe(), "unavailable");
  assert.equal(logs.length, 1);
  assert.match(logs[0]!, /pc_status network check: ping cannot run \(exit 2: .*Operation not permitted\)/);
  assert.ok(!logs[0]!.includes(ADDR));
});

test("probe: two failing checks warn once each, not on every call", async () => {
  const logs: string[] = [];
  const p = new PcReachProbe(cfg({ port: 3389 }), {
    ping: async () => ({ kind: "error", reason: "exit 2: cap_set_proc: Operation not permitted" }),
    tcp: async () => ({ kind: "error", reason: "EPERM" }),
    log: (m) => logs.push(m),
  });
  for (let i = 0; i < 3; i++) assert.equal(await p.probe(), "unavailable");
  assert.equal(logs.length, 2);
});

test("probe: a rejecting primitive is unavailable, never a rejection", async () => {
  const p = new PcReachProbe(cfg(), { ping: () => Promise.reject(new Error("boom")) });
  assert.equal(await p.probe(), "unavailable");
});

test("probe: with a port, TCP open or refused counts as an answer even when ping gets none", async () => {
  const noPing = async (): Promise<PingOutcome> => ({ kind: "no_reply" });
  for (const kind of ["open", "refused"] as const) {
    const tcp = async (): Promise<TcpOutcome> => ({ kind });
    assert.equal(await new PcReachProbe(cfg({ port: 3389 }), { ping: noPing, tcp }).probe(), "reachable", kind);
  }
  const silent = async (): Promise<TcpOutcome> => ({ kind: "no_answer" });
  assert.equal(await new PcReachProbe(cfg({ port: 3389 }), { ping: noPing, tcp: silent }).probe(), "no_answer");
  // ping unusable, TCP silent: the TCP check ran, so "no answer".
  const err = async (): Promise<PingOutcome> => ({ kind: "error", reason: "ENOENT" });
  assert.equal(await new PcReachProbe(cfg({ port: 3389 }), { ping: err, tcp: silent }).probe(), "no_answer");
  // without a port TCP is never tried
  let tcpCalls = 0;
  await new PcReachProbe(cfg(), { ping: noPing, tcp: async () => (tcpCalls++, { kind: "open" }) }).probe();
  assert.equal(tcpCalls, 0);
});

test("probe: the first positive answer ends the check without waiting for the other", async () => {
  const slowPing = () => after<PingOutcome>(1_500, { kind: "no_reply" });
  const t0 = Date.now();
  const r = await new PcReachProbe(cfg({ port: 1, timeoutMs: 2_000 }), { ping: slowPing, tcp: async () => ({ kind: "refused" }) }).probe();
  assert.equal(r, "reachable");
  assert.ok(Date.now() - t0 < 1_000);
});

test("probe: timeout — a primitive that never settles is bounded by the guard (no_answer)", async () => {
  const never = () => new Promise<PingOutcome>(() => undefined);
  const t0 = Date.now();
  assert.equal(await new PcReachProbe(cfg({ timeoutMs: 50 }), { ping: never }).probe(), "no_answer");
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

test("systemPing: exit codes of a stand-in ping on PATH (Linux only)", { skip: process.platform === "win32" }, async () => {
  const root = mkdtempSync(join(tmpdir(), "pc-probe-"));
  const fake = (name: string, body: string) => {
    const dir = join(root, name);
    mkdirSync(dir);
    writeFileSync(join(dir, "ping"), `#!/bin/sh\n${body}\n`);
    chmodSync(join(dir, "ping"), 0o755);
    return dir;
  };
  const oldPath = process.env.PATH;
  const withPath = async (dir: string, ms = 1_000) => {
    process.env.PATH = dir;
    try {
      return await systemPing(ADDR, ms);
    } finally {
      process.env.PATH = oldPath;
    }
  };
  try {
    // The arguments arrive one by one, the address last, no shell in between.
    const args = join(root, "args");
    assert.deepEqual(await withPath(fake("ok", `printf '%s\\n' "$@" > '${args}'; exit 0`)), { kind: "reply" });
    assert.deepEqual(readFileSync(args, "utf8").trim().split("\n"), ["-q", "-c", "1", "-W", "1", ADDR]);
    assert.deepEqual(await withPath(fake("none", "exit 1")), { kind: "no_reply" });
    assert.deepEqual(await withPath(fake("perm", "echo 'ping: cap_set_proc: Operation not permitted' >&2; exit 2")), {
      kind: "error",
      reason: "exit 2: ping: cap_set_proc: Operation not permitted",
    });
    assert.deepEqual(await withPath(fake("slow", "exec /bin/sleep 5"), 200), { kind: "no_reply" });
    assert.deepEqual(await withPath(join(root, "missing")), { kind: "error", reason: "ENOENT" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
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
