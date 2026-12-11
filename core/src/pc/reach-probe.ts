/**
 * A short "does the PC answer on the LAN?" check for `pc_status` (T68.2).
 *
 * Used only while the agent channel is down (PC state `off`): if the PC still
 * answers, it is on but Shadow's agent is not connected; if it does not, it is
 * off or asleep (the two cannot be told apart from here).
 *
 * How (the Core runs on the Pi under systemd as a normal user, with
 * NoNewPrivileges=yes and an empty capability set — no raw sockets):
 * - Always: the system `ping` (one echo, `-W 1`), started with `execFile` and
 *   an argument array, never a shell; a minimal environment, killed after the
 *   time limit. It needs no capability where the kernel allows unprivileged
 *   ICMP datagram sockets for the service's group (net.ipv4.ping_group_range);
 *   otherwise it fails ("unavailable", one warning) — it cannot gain
 *   cap_net_raw under NoNewPrivileges. Unverified on the Pi and likely to fail
 *   there as the unit stands: iputils `ping` calls capset() at start, which
 *   SystemCallFilter=~@privileged denies (EPERM). Hence the TCP check below.
 * - Optionally (CORE_PC_PROBE_PORT, the recommended setup): a TCP connection
 *   attempt to that port in parallel. An accepted connection or a refusal
 *   (RST) both mean the PC answered. Needs no privilege and no extra system
 *   call; plain Node sockets (AF_INET). Also works when Windows' firewall drops
 *   ICMP echo, as long as the port is allowed through.
 * "No answer" is never proof of off: a firewall that drops both checks gives
 * the same result, so the tool's wording stays hedged (status-tool.ts).
 * The ARP table (/proc/net/arp) is not used: an entry stays "complete" for a
 * while after the PC went to sleep, and a sleeping NIC with ARP offload still
 * answers ARP — it would say "on" for a sleeping PC.
 *
 * Configuration (env, `.env` or the Pi's core.env; addresses never in the repo):
 * - CORE_PC_PROBE_ADDR: the PC's LAN IPv4 address, a private (RFC 1918)
 *   literal. Unset: no check, `pc_status` answers as before.
 * - CORE_PC_PROBE_PORT: optional TCP port (1-65535) for the extra check.
 * Invalid values: off plus one startup warning naming the variable (never the value).
 *
 * The whole check ends within PC_PROBE_TIMEOUT_MS (+ a small guard): the first
 * positive answer ends it early.
 */
import { execFile } from "node:child_process";
import { connect, isIP } from "node:net";

/** The time limit of one check (the tool's answer waits for it). */
export const PC_PROBE_TIMEOUT_MS = 1_500;
/** Extra time before the outer guard gives up on a primitive that did not settle. */
const GUARD_MS = 250;

export interface PcProbeConfig {
  /** The PC's LAN IPv4 address (validated private literal). */
  host: string;
  /** Optional TCP port for the connection attempt. */
  port?: number;
  timeoutMs: number;
}

export interface PcProbeConfigResult {
  config?: PcProbeConfig;
  warnings: string[];
}

/**
 * - `reachable`: the PC answered (echo reply, or TCP accepted/refused).
 * - `no_answer`: at least one check ran and nothing answered in time.
 * - `unavailable`: no check could run (ping missing / not permitted, ...): say nothing about the network.
 */
export type PcProbeResult = "reachable" | "no_answer" | "unavailable";

/** One primitive's outcome; `error` carries a short reason for the log (never an address). */
export type PingOutcome = { kind: "reply" } | { kind: "no_reply" } | { kind: "error"; reason: string };
export type TcpOutcome = { kind: "open" } | { kind: "refused" } | { kind: "no_answer" } | { kind: "error"; reason: string };

export interface PcProbeDeps {
  ping?: (host: string, timeoutMs: number) => Promise<PingOutcome>;
  tcp?: (host: string, port: number, timeoutMs: number) => Promise<TcpOutcome>;
  log?: (message: string) => void;
}

/** Private IPv4 ranges (RFC 1918). */
function privateIpv4(host: string): boolean {
  const [a = -1, b = -1] = host.split(".").map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/** Reads CORE_PC_PROBE_ADDR / CORE_PC_PROBE_PORT (see the module comment). Never throws. */
export function loadPcProbeConfig(env: NodeJS.ProcessEnv): PcProbeConfigResult {
  const addr = env.CORE_PC_PROBE_ADDR?.trim() ?? "";
  const rawPort = env.CORE_PC_PROBE_PORT?.trim() ?? "";
  const off = (why: string): PcProbeConfigResult => ({ warnings: [`${why}; pc_status makes no network check`] });
  if (addr === "") return rawPort === "" ? { warnings: [] } : off("CORE_PC_PROBE_PORT is set but CORE_PC_PROBE_ADDR is not");
  // isIP() === 4 accepts only a dotted-quad literal: no host name, no leading "-", nothing a command line could read as an option.
  if (isIP(addr) !== 4 || !privateIpv4(addr)) return off("CORE_PC_PROBE_ADDR must be a private IPv4 address literal");
  let port: number | undefined;
  if (rawPort !== "") {
    port = /^\d{1,5}$/.test(rawPort) ? Number(rawPort) : NaN;
    if (!(port >= 1 && port <= 65535)) return off("CORE_PC_PROBE_PORT must be a TCP port number (1-65535)");
  }
  return { config: { host: addr, ...(port !== undefined ? { port } : {}), timeoutMs: PC_PROBE_TIMEOUT_MS }, warnings: [] };
}

/** First line of a child's stderr, short and printable (for the log). */
function firstLine(s: string): string {
  return (s.split("\n")[0] ?? "").replace(/[^\x20-\x7e]/g, "?").slice(0, 120);
}

/**
 * The system `ping` (iputils, Linux): one echo, `-W` whole seconds (`-n` is not
 * passed: the address is already numeric, and busybox would refuse it).
 * A child still running at the guard's end counts as no answer (a timeout).
 * Exit 0 = reply, 1 = no reply, killed by the time limit = no reply; anything
 * else (2, ENOENT, EACCES, ...) = could not ping.
 */
export function systemPing(host: string, timeoutMs: number): Promise<PingOutcome> {
  if (process.platform === "win32") return Promise.resolve({ kind: "error", reason: "ping check is for Linux only" });
  const waitS = String(Math.max(1, Math.floor(timeoutMs / 1000)));
  return new Promise((resolve) => {
    execFile(
      "ping",
      ["-q", "-c", "1", "-W", waitS, host],
      {
        timeout: timeoutMs,
        killSignal: "SIGKILL",
        windowsHide: true,
        maxBuffer: 16 * 1024,
        // Only what ping needs: no secrets or other settings of the Core reach the child.
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin:/usr/sbin:/sbin", LC_ALL: "C" },
      },
      (err, _stdout, stderr) => {
        if (!err) return resolve({ kind: "reply" });
        // ExecFileException: `code` is the exit status (number) or a spawn error code (string, e.g. ENOENT).
        const e = err as { code?: unknown; killed?: boolean };
        if (e.killed) return resolve({ kind: "no_reply" });
        if (e.code === 1) return resolve({ kind: "no_reply" });
        const why = typeof e.code === "string" ? e.code : `exit ${String(e.code ?? "?")}`;
        const line = firstLine(String(stderr ?? ""));
        resolve({ kind: "error", reason: line ? `${why}: ${line}` : why });
      },
    );
  });
}

/** A TCP connection attempt: accepted or refused (RST) both mean the host answered. */
export function tcpProbe(host: string, port: number, timeoutMs: number): Promise<TcpOutcome> {
  return new Promise((resolve) => {
    let done = false;
    const sock = connect({ host, port });
    const finish = (o: TcpOutcome) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sock.destroy();
      resolve(o);
    };
    const timer = setTimeout(() => finish({ kind: "no_answer" }), timeoutMs);
    sock.once("connect", () => finish({ kind: "open" }));
    sock.once("error", (err: NodeJS.ErrnoException) => {
      const code = err.code ?? "error";
      if (code === "ECONNREFUSED") finish({ kind: "refused" });
      // No route / no ARP answer for the address: nothing answered.
      else if (code === "EHOSTUNREACH" || code === "EHOSTDOWN" || code === "ETIMEDOUT") finish({ kind: "no_answer" });
      else finish({ kind: "error", reason: code });
    });
  });
}

/** Runs the configured checks (see the module comment). `probe()` never rejects. */
export class PcReachProbe {
  private readonly ping: NonNullable<PcProbeDeps["ping"]>;
  private readonly tcp: NonNullable<PcProbeDeps["tcp"]>;
  /** Reasons already logged (a handful at most: error codes and ping's first stderr line). */
  private readonly warned = new Set<string>();

  constructor(
    private readonly config: PcProbeConfig,
    private readonly deps: PcProbeDeps = {},
  ) {
    this.ping = deps.ping ?? systemPing;
    this.tcp = deps.tcp ?? tcpProbe;
  }

  probe(): Promise<PcProbeResult> {
    const { host, port, timeoutMs } = this.config;
    return new Promise((resolve) => {
      let settled = false;
      let pending = port !== undefined ? 2 : 1;
      let anyNoAnswer = false;
      const finish = (r: PcProbeResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(guard);
        resolve(r);
      };
      // Belt and braces: each primitive ends at its own limit; this bounds the whole check anyway.
      const guard = setTimeout(() => finish(anyNoAnswer || pending > 0 ? "no_answer" : "unavailable"), timeoutMs + GUARD_MS);
      const one = (positive: boolean, noAnswer: boolean, error?: string) => {
        pending--;
        if (error !== undefined) this.warn(error);
        if (noAnswer) anyNoAnswer = true;
        if (positive) return finish("reachable");
        if (pending === 0) finish(anyNoAnswer ? "no_answer" : "unavailable");
      };
      const failed = (what: string) => (e: unknown) => one(false, false, `${what} failed (${e instanceof Error ? e.message : String(e)})`);
      this.ping(host, timeoutMs).then((o) => {
        one(o.kind === "reply", o.kind === "no_reply", o.kind === "error" ? `ping cannot run (${o.reason})` : undefined);
      }, failed("ping"));
      if (port !== undefined) {
        this.tcp(host, port, timeoutMs).then((o) => {
          one(o.kind === "open" || o.kind === "refused", o.kind === "no_answer", o.kind === "error" ? `TCP check error (${o.reason})` : undefined);
        }, failed("TCP check"));
      }
    });
  }

  /** One warning per distinct reason (a broken ping would otherwise log on every question). */
  private warn(reason: string): void {
    if (this.warned.has(reason) || this.warned.size >= 32) return;
    this.warned.add(reason);
    this.deps.log?.(`[shadow-core] pc_status network check: ${reason}`);
  }
}
