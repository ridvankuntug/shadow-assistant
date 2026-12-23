/**
 * The only way a scheduled job reaches the home (docs/19 D3): its named, constant reads, each
 * checked again in code. There is no confirm broker on this path, so no confirm card can open.
 */
import type { DirectToolResult } from "../mcp-direct.js";
import { userTextOf, type GatewayGate, type GatewayToolResult } from "../mcp-gateway.js";
import { PC_SERVICE } from "../pc/tool-availability.js";
import { WAKE_SERVICE } from "../pc/wake-tool.js";
import { PermissionPolicy } from "../permissions.js";
import type { ServiceDef } from "../services.js";
import type { JobRead } from "./types.js";

/** `not_configured`: the service is off or not set up. `refused`: not a read. `failed`: no usable answer. */
export type JobReadProblem = "not_configured" | "refused" | "failed";

export class JobReadError extends Error {
  constructor(readonly problem: JobReadProblem) {
    super(`job read ${problem}`);
    this.name = "JobReadError";
  }
}

/** Whether a job may use a tool: `read` for these arguments in the Core's own rules, never the PC or waking it. */
export function jobReadCheck(services: readonly ServiceDef[]): (read: JobRead) => JobReadProblem | undefined {
  const policy = new PermissionPolicy(services, { readOnly: true });
  return ({ service, tool, args }) => {
    if (service === PC_SERVICE || service === WAKE_SERVICE) return "refused";
    if (!policy.serviceNames.includes(service)) return "not_configured";
    const { identity, level } = policy.levelFor(`mcp__${service}__${tool}`, { ...args });
    return identity.service === service && identity.tool === tool && level === "read" ? undefined : "refused";
  };
}

export interface JobReaderDeps {
  /** Every service of the Core with its rules, the built-in ones included. */
  services: readonly ServiceDef[];
  /** Remote MCP services: the raw text, as tier 0 reads it. */
  remote: { callTool(service: string, tool: string, args: Record<string, unknown>, signal: AbortSignal): Promise<DirectToolResult> };
  /** Built-in services: the text made for the user (`LocalToolResult.user`). */
  gateway: { call(service: string, tool: string, args: Record<string, unknown>, gate: GatewayGate, ctx: { signal: AbortSignal }): Promise<GatewayToolResult> };
}

/** The `read` of one run. Rejects with JobReadError; nothing reaches a client for a name or tool that is not allowed. */
export function createJobReader(
  deps: JobReaderDeps,
  reads: Readonly<Record<string, JobRead>>,
  signal: AbortSignal,
): (name: string) => Promise<string> {
  const check = jobReadCheck(deps.services);
  return async (name) => {
    const r = Object.hasOwn(reads, name) ? reads[name] : undefined;
    if (!r) throw new JobReadError("refused");
    const problem = check(r);
    if (problem) throw new JobReadError(problem);
    const remote = deps.services.find((s) => s.name === r.service)?.kind === "mcp";
    try {
      if (remote) {
        const out = await deps.remote.callTool(r.service, r.tool, { ...r.args }, signal);
        if (!out.isError) return out.text;
      } else {
        // The gateway asks this gate for the call it is about to make: the same check, on what it was given.
        const gate: GatewayGate = async (full, input) =>
          full === `mcp__${r.service}__${r.tool}` && check({ ...r, args: input }) === undefined
            ? { behavior: "allow" }
            : { behavior: "deny", message: "not allowed for a scheduled job", reason: "read_only" };
        const out = await deps.gateway.call(r.service, r.tool, { ...r.args }, gate, { signal });
        const user = userTextOf(out);
        if (!out.isError && user) return user.text;
      }
    } catch {
      // The error's text can hold an address; the job only needs to know that there is no answer.
    }
    throw new JobReadError("failed");
  };
}
