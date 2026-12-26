/**
 * T7.w.3b: turn dev-notes recorded by the session and the gateway's call path
 * (`dev-notes/turns.json`). Home Assistant and the model are mocked; nothing
 * real is switched. Generic names only.
 *
 * - `missing_capability`: a built-in tool (gate), a tool outside the tier's
 *   services (gate), a tool name the gateway does not list (`McpGateway.call`);
 * - `wandering`: ≥ wander_calls tool calls, or the tool-call cap;
 * - `tool_error`: an `isError` result of an allowed call (model or tier 0), an
 *   unreachable service at tier 0, classified from the error text (T7.w.10j);
 *   a user denial and a result of a cancelled turn are not errors (T7.w.10k),
 *   nor is a PC answer that only says "nothing to do / not there" (T98.5);
 * - `rule_suspended`: a learned rule suspended after fallbacks in a row;
 * - `unknown_name`: a tier-0 rule (static or learned) found no entity for the
 *   spoken name and fell back to the model (T7.w.10i);
 * - `lastTurnId` is the turn's id; no argument, result or error message
 *   reaches the file;
 * - `commands` (T69): a clipped copy of the turn's own command, the only user
 *   text in the file, and never in a log line.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { z } from "zod";
import type { AgentRunner, TurnCallbacks, TurnRequest, TurnResult } from "../src/agent.js";
import { ConversationLog } from "../src/conversation-log.js";
import { TurnNotes, type TurnNote } from "../src/dev-notes.js";
import { learnPolicy, learnTargetFilter, type Extracted } from "../src/learn/extract.js";
import { LearnedRuleStore } from "../src/learn/store.js";
import type { DirectToolClient, DirectToolResult, RemoteMcpClient, RemoteToolList } from "../src/mcp-direct.js";
import { GATEWAY_MESSAGES, McpGateway, qualifiedToolName, type GatewayGate } from "../src/mcp-gateway.js";
import type {
  AttemptHandle,
  AttemptOutcome,
  AttemptRequest,
  AttemptStatus,
  ProviderCapabilities,
  ProviderSession,
} from "../src/model-provider.js";
import type { PcResponse } from "../src/agent-channel.js";
import { PcStateTracker } from "../src/pc-state.js";
import { PC_SERVICE, pcToolAvailability } from "../src/pc/tool-availability.js";
import { PC_EXPECTED_CODES, PC_TOOL_SPECS, PC_TOOLS_TEXT, PC_USER_TEXT, pcService, pcServiceDef } from "../src/pc/tools.js";
import { wakeServiceDef } from "../src/pc/wake-tool.js";
import { PermissionPolicy } from "../src/permissions.js";
import type { ServerFrame } from "../src/protocol.js";
import { parseRouterConfig } from "../src/router-config.js";
import { TieredRouter } from "../src/router.js";
import { parseServices } from "../src/services.js";
import { Session, type SessionRegistry } from "../src/session.js";

const base = mkdtempSync(join(tmpdir(), "shadow-session-devnotes-test-"));
const open: Session[] = [];
after(async () => {
  await Promise.all(open.map((s) => s.close("test_end")));
  rmSync(base, { recursive: true, force: true });
});

const HA = "mcp__home-assistant__";
const MODELS = { 1: "m-haiku", 2: "m-sonnet", 3: "m-opus" } as const;

const LIVE = JSON.stringify({
  result: [
    "Live Context: An overview of the areas and the devices in this smart home:",
    "- names: Salon Lamba",
    "  domain: light",
    "  state: 'off'",
    "  areas: Salon",
    "- names: Mutfak Lamba",
    "  domain: light",
    "  state: 'off'",
  ].join("\n"),
});

const ROUTER_YAML = `
version: 1
rules:
  - id: light-on
    tier: 0
    patterns: ["<ad> ışığını aç"]
    service: home-assistant
    tool: intent__HassTurnOn
    domains: [light]
    keywords: [lamba]
    reply: "Tamam, {ad} ışığı açıldı."
learning:
  keywords:
    light: [ışık, lamba]
`;

const SERVICES = parseServices(
  [
    "services:",
    "  - name: home-assistant",
    "    kind: mcp",
    "    url: http://localhost:1/sse",
    "    permission: confirm",
    "    tools:",
    '      "homeassistant__GetLiveContext": read',
    '      "intent__HassTurnOn": write',
    '      "light__HassLightSet": write',
    '      "intent__HassTurnOff": confirm',
  ].join("\n"),
  {},
).services;

class MockHa implements DirectToolClient {
  calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
  writeResult: DirectToolResult = { text: "ok", isError: false };
  failWrites: Error | undefined;
  /** Live context returned to the fast path (default: `LIVE`). */
  liveText: string = LIVE;
  /** Runs before a write returns (e.g. the user cancels while it runs). */
  beforeWrite: (() => Promise<void>) | undefined;
  async callTool(_service: string, tool: string, args: Record<string, unknown>): Promise<DirectToolResult> {
    this.calls.push({ tool, args });
    if (tool === "homeassistant__GetLiveContext") return { text: this.liveText, isError: false };
    await this.beforeWrite?.();
    if (this.failWrites) throw this.failWrites;
    return this.writeResult;
  }
}

/** One model tool call: `tool` is an HA tool, `full` any name as the SDK reports it. */
interface ToolUse {
  tool?: string;
  full?: string;
  /** Refused before the gate, like a PC tool whose permission row is off: only its result is seen. */
  beforeGate?: boolean;
  args?: Record<string, unknown>;
  isError?: boolean;
  /** Error text of the result (as the SDK reports it); only with `isError`. */
  errorText?: string;
  /** Runs after the gate, before the result is reported (e.g. the user cancels meanwhile). */
  beforeResult?: () => Promise<void>;
}

let useSeq = 0;
/** Like the gateway: every call is gated; a denial comes back as an `isError` result. */
async function useTools(
  gate: TurnRequest["canUseTool"],
  onResult: ((id: string, name: string | undefined, isError: boolean, errorText?: string) => void) | undefined,
  signal: AbortSignal | undefined,
  uses: ToolUse[],
): Promise<void> {
  for (const u of uses) {
    const id = `tu-${++useSeq}`;
    const name = u.full ?? `${HA}${u.tool ?? "homeassistant__GetLiveContext"}`;
    if (u.beforeGate) {
      onResult?.(id, name, true, u.errorText);
      continue;
    }
    const d = await gate(name, u.args ?? {}, { signal: signal ?? new AbortController().signal, toolUseID: id });
    await u.beforeResult?.();
    const isError = d.behavior !== "allow" || u.isError === true;
    onResult?.(id, name, isError, d.behavior !== "allow" ? d.message : u.errorText);
  }
}

type OnResult = NonNullable<TurnCallbacks["onToolResult"]>;
type Plan = {
  uses?: ToolUse[];
  /** Makes its own calls instead of `uses` (e.g. through a real gateway, T98.5). */
  run?: (gate: TurnRequest["canUseTool"], onResult: OnResult) => Promise<void>;
  text?: string;
  status?: AttemptStatus;
};

class MockAgent implements AgentRunner {
  calls: TurnRequest[] = [];
  queue: Plan[] = [];
  async runTurn(req: TurnRequest, cb: TurnCallbacks): Promise<TurnResult> {
    this.calls.push(req);
    const plan = this.queue.shift() ?? {};
    await useTools(req.canUseTool, cb.onToolResult?.bind(cb), req.signal, plan.uses ?? []);
    await plan.run?.(req.canUseTool, (...r) => cb.onToolResult?.(...r));
    cb.onDelta(plan.text ?? "Tamam.");
    return { text: "", inputTokens: 1, outputTokens: 1, durationMs: 5, sessionId: `sdk-${this.calls.length}`, tools: [] };
  }
}

class FakeLive implements ProviderSession {
  readonly provider = "fake";
  sessionId: string | undefined = "sess-1";
  model: string = MODELS[1];
  busy = false;
  isClosed = false;
  queue: Plan[] = [];
  requests: AttemptRequest[] = [];
  ready(): Promise<void> {
    return Promise.resolve();
  }
  runAttempt(req: AttemptRequest): AttemptHandle {
    this.requests.push(req);
    const plan = this.queue.shift() ?? {};
    const done = (async (): Promise<AttemptOutcome> => {
      await useTools(req.canUseTool, req.callbacks.onToolResult?.bind(req.callbacks), req.signal, plan.uses ?? []);
      await plan.run?.(req.canUseTool, (...r) => req.callbacks.onToolResult?.(...r));
      req.callbacks.onDelta(plan.text ?? "Tamam.");
      const status: AttemptStatus = plan.status ?? (req.signal?.aborted ? "cancelled" : "ok");
      return { text: "", inputTokens: 1, outputTokens: 1, durationMs: 5, status, model: req.model, warm: true, queryAgeMs: 0, doneMs: 1 };
    })();
    return { done, settled: done, sent: Promise.resolve(true) };
  }
  async appendNote(): Promise<boolean> {
    return true;
  }
  async setModel(m: string): Promise<void> {
    this.model = m;
  }
  async interrupt(): Promise<void> {}
  close(): void {
    this.isClosed = true;
  }
}

class FakeRegistry implements SessionRegistry {
  capabilities: ProviderCapabilities = { setModel: true, compact: false, notes: true, resume: true };
  private locked = false;
  constructor(private readonly live_: FakeLive) {}
  async acquire(): Promise<ProviderSession | undefined> {
    return this.live_;
  }
  live(): ProviderSession | undefined {
    return this.live_;
  }
  prewarm(): void {}
  beginTurn(): boolean {
    if (this.locked) return false;
    this.locked = true;
    return true;
  }
  endTurn(): void {
    this.locked = false;
  }
  async fallbackResume(): Promise<string | undefined> {
    return undefined;
  }
  async turnEnded(): Promise<void> {}
}

let counter = 0;
function harness(o: { live?: FakeLive; tierServices?: Record<number, string[]>; readOnly?: boolean } = {}) {
  const dir = join(base, `d${++counter}`);
  const config = parseRouterConfig(ROUTER_YAML);
  const store = new LearnedRuleStore({ dir: join(dir, "fast-path"), config, log: () => {} });
  const policy = learnPolicy(config, SERVICES);
  const router = new TieredRouter({ config, models: MODELS, learned: { rules: () => store.snapshot(), targetFilter: learnTargetFilter(policy) } });
  const notes = new TurnNotes({ dir: join(dir, "dev-notes"), coalesceMs: 60_000 });
  const frames: ServerFrame[] = [];
  const waiters: Array<() => void> = [];
  const logs: string[] = [];
  const ha = new MockHa();
  const agent = new MockAgent();
  const session = new Session(
    {
      agent,
      ...(o.live ? { registry: new FakeRegistry(o.live) } : {}),
      policy: new PermissionPolicy([...SERVICES, pcServiceDef(), wakeServiceDef()], { readOnly: o.readOnly }),
      router,
      stt: { transcribe: async () => ({ text: "" }) },
      tts: { synthesize: async () => ({ mime: "audio/wav", data: Buffer.from("RIFF") }), voices: async () => ({ default: "v", voices: ["v"] }) },
      log: new ConversationLog(dir),
      logger: { info: (m) => logs.push(m), warn: (m) => logs.push(m) },
      confirmTimeoutMs: 5_000,
      direct: ha,
      learning: { store, policy, minObservations: config.learning.minObservations },
      turnNotes: notes,
      ...(o.tierServices ? { tierServices: o.tierServices } : {}),
    },
    { sessionId: `s${counter}`, device: "browser" },
    (f) => {
      frames.push(f);
      waiters.splice(0).forEach((w) => w());
    },
  );
  open.push(session);
  let turn = 0;
  return {
    session,
    store,
    notes,
    ha,
    agent,
    frames,
    logs,
    say: (text: string) => session.handle({ type: "user_text", id: `t${++turn}`, text }),
    waitFor: (pred: (f: ServerFrame) => boolean, ms = 2000) =>
      new Promise<ServerFrame>((res, rej) => {
        const check = () => {
          const f = frames.find(pred);
          if (f) res(f);
          else waiters.push(check);
        };
        setTimeout(() => rej(new Error("timeout waiting for frame")), ms).unref();
        check();
      }),
    /** All notes once turn tails are done (close() waits for them). */
    settledNotes: async (): Promise<TurnNote[]> => {
      await session.close("drain");
      return (await notes.read()).notes;
    },
  };
}

async function until(pred: () => boolean | Promise<boolean>, ms = 30_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await pred())) {
    if (Date.now() > end) throw new Error("condition not reached");
    await new Promise((r) => setTimeout(r, 5));
  }
}

const readCtx: ToolUse = { tool: "homeassistant__GetLiveContext" };

// ------------------------------------------------------------------ missing_capability

test("missing_capability: a built-in tool denied by the gate is noted with its name only and the turn id", async () => {
  const h = harness();
  h.agent.queue.push({ uses: [{ full: "Bash", args: { command: "cat geheim-datei-1234" } }] });
  await h.say("dosyayı oku");
  const notes = await h.settledNotes();
  assert.equal(notes.length, 1);
  const n = notes[0];
  assert.equal(n?.kind, "missing_capability");
  assert.equal(n?.reason, "builtin");
  assert.equal(n?.tool, "Bash");
  assert.equal(n?.service, undefined);
  assert.equal(n?.lastTurnId, "t1");
  assert.equal(n?.count, 1);
});

test("missing_capability: a tool outside the tier's services (persistent gate)", async () => {
  const live = new FakeLive();
  const h = harness({ live, tierServices: { 1: ["shadow-vault"] } });
  live.queue.push({ uses: [{ tool: "intent__HassTurnOn", args: { name: "Salon Lamba" } }] });
  await h.say("bir şey yap");
  const notes = await h.settledNotes();
  assert.equal(notes.length, 1);
  assert.deepEqual(
    { kind: notes[0]?.kind, reason: notes[0]?.reason, service: notes[0]?.service, tool: notes[0]?.tool, turn: notes[0]?.lastTurnId },
    { kind: "missing_capability", reason: "tier_service", service: "home-assistant", tool: "intent__HassTurnOn", turn: "t1" },
  );
  assert.equal(notes.some((x) => x.kind === "tool_error"), false, "a gate denial is not a tool error");
});

class ListOnlyHa implements RemoteMcpClient {
  async listTools(): Promise<RemoteToolList> {
    return { tools: [{ name: "homeassistant__GetLiveContext", inputSchema: { type: "object" } }] };
  }
  async callTool(): Promise<{ text: string; isError: boolean }> {
    return { text: "ok", isError: false };
  }
}

test("missing_capability: McpGateway.call() notes a tool name it does not list, before the gate (remote and local)", async () => {
  const notes = new TurnNotes({ dir: join(base, "gw"), coalesceMs: 0 });
  const gateway = new McpGateway({
    sources: [
      { kind: "remote", service: "home-assistant", client: new ListOnlyHa() },
      { kind: "local", service: "shadow-memory", tools: [{ name: "echo", description: "e", shape: { v: z.string().optional() }, handler: async () => ({ text: "", isError: false }) }] },
    ],
    turnNotes: notes,
  });
  let asked = 0;
  const gate: GatewayGate = async () => {
    asked++;
    return { behavior: "allow" };
  };
  const signal = new AbortController().signal;
  const r1 = await gateway.call("home-assistant", "intent__HassMadeUp", { name: "Gizli Oda" }, gate, { signal });
  const r2 = await gateway.call("shadow-memory", "forget_everything", {}, gate, { signal });
  const r3 = await gateway.call("shadow-memory", "bad name with spaces", {}, gate, { signal });
  assert.equal(r1.isError && r2.isError && r3.isError, true);
  assert.equal(asked, 0, "the gate is never asked for an unknown tool");
  const got = (await notes.read()).notes.map((n) => [n.kind, n.reason, n.service, n.tool, n.lastTurnId]);
  assert.deepEqual(got, [
    ["missing_capability", "unknown_tool", "home-assistant", "intent__HassMadeUp", undefined],
    ["missing_capability", "unknown_tool", "shadow-memory", "forget_everything", undefined],
    // A name that is not an identifier is not stored.
    ["missing_capability", "unknown_tool", "shadow-memory", "?", undefined],
  ]);
  // A known tool is not a note.
  await gateway.call("home-assistant", "homeassistant__GetLiveContext", {}, gate, { signal });
  assert.equal((await notes.read()).notes.length, 3);
  // T69: a gate bound to a turn (persistent dispatcher) hands over the turn's command too.
  const at = Date.parse("2026-12-10T20:00:00Z");
  const bindGate: GatewayGate = Object.assign(gate, {
    bindTurn: () => ({ gate, isCurrent: () => true, turnId: "t7", turnCommand: { text: "gizli  odayı\naç", at } }),
  });
  await gateway.call("home-assistant", "intent__HassMadeUp", {}, bindGate, { signal });
  const made = (await notes.read()).notes.find((n) => n.tool === "intent__HassMadeUp");
  assert.equal(made?.lastTurnId, "t7");
  assert.deepEqual(made?.commands, [{ text: "gizli odayı aç", at: new Date(at).toISOString() }]);
  gateway.close();
});

test("unknown_tool through the legacy per-turn gate (Session.gate) carries the turn id (T7.w.10j)", async () => {
  const h = harness();
  h.agent.queue.push({ text: "Tamam." });
  await h.say("salonu kontrol et");
  const gate = h.agent.calls[0]?.canUseTool as GatewayGate;
  assert.equal((gate as { turnId?: string }).turnId, "t1");
  const notes = new TurnNotes({ dir: join(base, "gw-session-gate"), coalesceMs: 0 });
  const gateway = new McpGateway({ sources: [{ kind: "remote", service: "home-assistant", client: new ListOnlyHa() }], turnNotes: notes });
  const r = await gateway.call("home-assistant", "intent__HassMadeUp", {}, gate, { signal: new AbortController().signal });
  assert.equal(r.isError, true);
  assert.deepEqual((await notes.read()).notes.map((n) => [n.reason, n.tool, n.lastTurnId]), [["unknown_tool", "intent__HassMadeUp", "t1"]]);
  // T69: and the turn's command.
  assert.deepEqual((await notes.read()).notes[0]?.commands?.map((c) => c.text), ["salonu kontrol et"]);
  gateway.close();
});

// ------------------------------------------------------------------ commands (T69)

test("commands: every note keeps its turn's command (clipped, turn start), newest first, at most 3, once per turn", async () => {
  const h = harness();
  const long = `dosyayı oku ${"ve sonra bunu da yap ".repeat(10)}`;
  const texts = ["dosyayı oku", "şu dosyayı\n  oku", "yine oku", long];
  const before = Date.now();
  for (const t of texts) {
    // Two denied built-in calls in one turn: counted twice, the command kept once.
    h.agent.queue.push({ uses: [{ full: "Bash", args: { command: "ls" } }, { full: "Bash", args: { command: "pwd" } }] });
    await h.say(t);
  }
  const notes = await h.settledNotes();
  const n = notes.find((x) => x.kind === "missing_capability");
  assert.equal(n?.count, 8);
  const cmds = n?.commands ?? [];
  assert.equal(cmds.length, 3);
  assert.equal(cmds[0]?.text, `${[...long.replace(/\s+/gu, " ").trim()].slice(0, 119).join("").trimEnd()}…`);
  assert.ok([...(cmds[0]?.text ?? "")].length <= 120);
  assert.deepEqual(cmds.slice(1).map((c) => c.text), ["yine oku", "şu dosyayı oku"]);
  for (const c of cmds) {
    const at = Date.parse(c.at);
    assert.ok(at >= before && at <= Date.now(), "the turn start");
  }
  assert.ok(Date.parse(cmds[0]?.at ?? "") >= Date.parse(cmds[1]?.at ?? ""));
  // Not in any log line.
  for (const t of ["dosyayı", "yine oku", "ve sonra"]) assert.ok(h.logs.every((m) => !m.includes(t)), `no log line holds "${t}"`);
});

// ------------------------------------------------------------------ wandering

test("wandering: five tool calls in one turn (legacy); four are not", async () => {
  const h = harness();
  h.agent.queue.push({ uses: [readCtx, readCtx, readCtx, readCtx] });
  await h.say("salonu kontrol et");
  h.agent.queue.push({ uses: [readCtx, readCtx, readCtx, { tool: "light__HassLightSet", args: { name: "Salon Lamba", brightness: 10 } }, readCtx] });
  await h.say("salonu ayarla");
  const notes = await h.settledNotes();
  const w = notes.filter((n) => n.kind === "wandering");
  assert.equal(w.length, 1);
  assert.deepEqual(
    { tier: w[0]?.tier, source: w[0]?.routeSource, rule: w[0]?.routeRule, tools: w[0]?.tools, trigger: w[0]?.trigger, turn: w[0]?.lastTurnId },
    { tier: 1, source: "default", rule: "default", tools: ["homeassistant__GetLiveContext", "light__HassLightSet"], trigger: "calls", turn: "t2" },
  );
});

test("wandering: an attempt stopped by the tool-call cap (persistent), even with few calls", async () => {
  const live = new FakeLive();
  const h = harness({ live });
  live.queue.push({ uses: [readCtx], status: "tool_cap" });
  await h.say("salonu kontrol et");
  const notes = await h.settledNotes();
  const w = notes.filter((n) => n.kind === "wandering");
  assert.equal(w.length, 1);
  assert.equal(w[0]?.trigger, "tool_cap");
  assert.equal(w[0]?.lastTurnId, "t1");
});

// ------------------------------------------------------------------ tool_error

test("tool_error: an isError result of an allowed model call (legacy and persistent)", async () => {
  const h = harness();
  h.agent.queue.push({ uses: [{ tool: "intent__HassTurnOn", args: { name: "Salon Lamba" }, isError: true }] });
  await h.say("salonu aç lütfen");
  const notes = await h.settledNotes();
  assert.deepEqual(
    notes.map((n) => [n.kind, n.service, n.tool, n.errorClass, n.lastTurnId]),
    [["tool_error", "home-assistant", "intent__HassTurnOn", "error", "t1"]],
  );

  const live = new FakeLive();
  const p = harness({ live });
  live.queue.push({ uses: [{ tool: "light__HassLightSet", args: { name: "Salon Lamba", brightness: 5 }, isError: true }] });
  await p.say("salonu kıs lütfen");
  const pn = await p.settledNotes();
  assert.deepEqual(pn.map((n) => [n.kind, n.tool, n.errorClass]), [["tool_error", "light__HassLightSet", "error"]]);
});

test("a user denial and a read-only denial are not tool errors", async () => {
  const h = harness();
  h.agent.queue.push({ uses: [{ tool: "intent__HassTurnOff", args: { name: "Salon Lamba" } }] });
  const turn = h.say("salonu kapat");
  const req = (await h.waitFor((f) => f.type === "confirm_request")) as Extract<ServerFrame, { type: "confirm_request" }>;
  await h.session.handle({ type: "confirm_response", requestId: req.requestId, approved: false });
  await turn;
  assert.deepEqual(await h.settledNotes(), []);

  const ro = harness({ readOnly: true });
  ro.agent.queue.push({ uses: [{ tool: "intent__HassTurnOn", args: { name: "Salon Lamba" } }] });
  await ro.say("salonu aç lütfen");
  assert.deepEqual(await ro.settledNotes(), []);
});

test("tool_error at tier 0: an isError result is classified from its text (not_found); a thrown call is unreachable", async () => {
  const h = harness();
  h.ha.writeResult = { text: "Error calling tool: entity light.gizli_oda not found at http://10.0.0.9", isError: true };
  await h.say("salon ışığını aç");
  h.ha.failWrites = new Error("connect ECONNREFUSED 10.0.0.9:8123");
  await h.say("mutfak ışığını aç");
  const notes = await h.settledNotes();
  assert.deepEqual(
    notes.filter((n) => n.kind === "tool_error").map((n) => [n.service, n.tool, n.errorClass, n.lastTurnId]),
    [
      ["home-assistant", "intent__HassTurnOn", "not_found", "t1"],
      ["home-assistant", "intent__HassTurnOn", "unreachable", "t2"],
    ],
  );
});

test("tool_error classes (T7.w.10j): the model path classifies the error text; cancel and late-approval texts are not errors", async () => {
  const h = harness();
  const on = (errorText: string | undefined): ToolUse => ({ tool: "intent__HassTurnOn", args: { name: "Salon Lamba" }, isError: true, ...(errorText !== undefined ? { errorText } : {}) });
  h.agent.queue.push({
    uses: [
      on("Error calling tool: MatchFailedError: no entity matched the name"),
      on("MCP error -32001: Request timed out"),
      on(GATEWAY_MESSAGES.unavailable("home-assistant")),
      on("Error calling tool: 403 Forbidden"),
      on("Error calling tool: expected int for dictionary value @ data['brightness']"),
      on("Error calling tool: something odd happened"),
      on(undefined),
      // Only says the turn is cancelled / over: never a tool error (T7.w.10k).
      on(GATEWAY_MESSAGES.cancelled),
      on(GATEWAY_MESSAGES.noTurn),
      // An approval that came too late: the tool was never called (T50).
      on(GATEWAY_MESSAGES.tooLate),
    ],
  });
  await h.say("salonu aç lütfen");
  const notes = (await h.settledNotes()).filter((n) => n.kind === "tool_error");
  assert.deepEqual(
    notes.map((n) => [n.errorClass, n.count, n.lastTurnId]),
    [
      ["not_found", 1, "t1"],
      ["timeout", 1, "t1"],
      ["unreachable", 1, "t1"],
      ["forbidden", 1, "t1"],
      ["invalid_value", 1, "t1"],
      ["error", 2, "t1"],
    ],
  );
  assert.equal(notes.find((n) => n.errorClass === "not_found")?.message, "araç hedefi bulamadı");
});

test("tool_error classes on the persistent path; the attempt carries the turn id (T7.w.10j)", async () => {
  const live = new FakeLive();
  const h = harness({ live });
  live.queue.push({ uses: [{ tool: "light__HassLightSet", args: { name: "Salon Lamba", brightness: 500 }, isError: true, errorText: "Error calling tool: value must be at most 100" }] });
  await h.say("salonu kıs lütfen");
  const notes = await h.settledNotes();
  assert.deepEqual(notes.map((n) => [n.kind, n.tool, n.errorClass, n.lastTurnId]), [["tool_error", "light__HassLightSet", "invalid_value", "t1"]]);
  assert.equal(live.requests[0]?.turnId, "t1");
});

test("a result that arrives after the user cancelled the turn is not a tool error (model path and tier 0; T7.w.10k)", async () => {
  const h = harness();
  h.agent.queue.push({
    uses: [
      {
        tool: "intent__HassTurnOn",
        args: { name: "Salon Lamba" },
        isError: true,
        errorText: "Error calling tool: something odd happened",
        beforeResult: () => h.session.handle({ type: "cancel", id: "t1" }),
      },
    ],
  });
  await h.say("salonu aç lütfen");

  h.ha.writeResult = { text: "Error calling tool: something odd happened", isError: true };
  h.ha.beforeWrite = () => h.session.handle({ type: "cancel", id: "t2" });
  await h.say("salon ışığını aç");
  const notes = await h.settledNotes();
  assert.equal(h.ha.calls.filter((c) => c.tool === "intent__HassTurnOn").length, 1, "the tier-0 write ran");
  assert.deepEqual(notes.filter((n) => n.kind === "tool_error"), []);
});

test("a tier-0 call that throws after the user cancelled the turn is not a tool error (T7.w.10k)", async () => {
  const h = harness();
  h.ha.failWrites = new Error("connect ECONNREFUSED 10.0.0.9:8123");
  h.ha.beforeWrite = () => h.session.handle({ type: "cancel", id: "t1" });
  await h.say("salon ışığını aç");
  const notes = await h.settledNotes();
  assert.equal(h.ha.calls.filter((c) => c.tool === "intent__HassTurnOn").length, 1, "the tier-0 write ran");
  assert.deepEqual(notes.filter((n) => n.kind === "tool_error"), []);
});

// ------------------------------------------------------------------ expected PC answers (T98.5)

type PcAnswer = Pick<PcResponse, "code"> & { data?: unknown };
/** The real gateway and PC flow over a fake PC; `reply` decides each answer (and when it comes). */
function pcGateway(reply: (action: string, params: Record<string, unknown> | undefined) => PcAnswer | Promise<PcAnswer>) {
  const tracker = new PcStateTracker();
  tracker.report({ session: "active", tray: true, pc: { locked: false, fullscreen: false, gameMode: false } });
  const pc = pcService({
    channel: () => ({
      request: async (req) => {
        const a = await reply(req.action ?? "", req.params);
        return { requestId: "r", ok: a.code === "done", ...a };
      },
    }),
    permissions: { lookup: () => ({ state: "on", rowId: "p-1" }), recordRefusal: async () => ({ ok: false, reason: "unavailable" }) } as never,
    state: () => tracker.snapshot(),
    apps: { list: async () => ({ ok: true, apps: [{ id: "Example.App", name: "Örnek", kind: "win32", exe: "example.exe" }] }) },
    games: { list: async () => ({ ok: true, items: [{ launcher: "steam", id: "1", name: "Deneme Oyunu" }] }) },
  });
  const gateway = new McpGateway({ availability: pcToolAvailability(tracker), sources: [pc.source] });
  let seq = 0;
  const results: Array<{ tool: string; text: string; isError: boolean }> = [];
  /** One model call, reported back like the SDK does: id, name, isError and the text only. */
  const call = async (gate: TurnRequest["canUseTool"], onResult: OnResult, tool: string, args: Record<string, unknown>): Promise<void> => {
    const toolUseID = `pc-${++seq}`;
    const r = await gateway.call(PC_SERVICE, tool, args, gate, { signal: new AbortController().signal, toolUseID });
    const text = r.content[0]?.text ?? "";
    results.push({ tool, text, isError: r.isError });
    onResult(toolUseID, qualifiedToolName(PC_SERVICE, tool), r.isError, r.isError ? text : undefined);
  };
  return { gateway, tracker, call, results };
}
const toolErrors = (notes: TurnNote[]) => notes.filter((n) => n.kind === "tool_error").map((n) => [n.tool, n.count, n.lastTurnId]);
const MEDIA = { op: "pause" };
const APP = { app: "Örnek" };

test("expected PC answers are no tool_error; the model still gets isError and the same text (legacy and persistent, T98.5)", async () => {
  for (const live of [undefined, new FakeLive()]) {
    const h = harness(live ? { live } : {});
    const pc = pcGateway((action) => ({ code: action === "pc_media" ? "no_media" : "not_found" }));
    (live ?? h.agent).queue.push({
      run: async (gate, onResult) => {
        await pc.call(gate, onResult, "pc_media", MEDIA);
        await pc.call(gate, onResult, "pc_close_app", APP);
        await pc.call(gate, onResult, "pc_focus_app", APP);
      },
    });
    await h.say("bir şeyler yap");
    assert.deepEqual(pc.results.map((r) => r.isError), [true, true, true]);
    assert.equal(pc.results[0]?.text, PC_TOOLS_TEXT.codes.no_media);
    assert.match(pc.results[1]?.text ?? "", /şu an açık değil; bir şey yapılmadı\./);
    assert.deepEqual(toolErrors(await h.settledNotes()), []);
  }
});

test("an expected answer of a call the user confirmed is no tool_error either (pc_force_close_app)", async () => {
  const h = harness();
  const pc = pcGateway(() => ({ code: "not_found" }));
  h.agent.queue.push({ run: (gate, onResult) => pc.call(gate, onResult, "pc_force_close_app", APP) });
  const turn = h.say("zorla kapat");
  const req = (await h.waitFor((f) => f.type === "confirm_request")) as Extract<ServerFrame, { type: "confirm_request" }>;
  await h.session.handle({ type: "confirm_response", requestId: req.requestId, approved: true });
  await turn;
  assert.equal(pc.results[0]?.isError, true);
  assert.deepEqual(toolErrors(await h.settledNotes()), []);
});

test("every other PC code is still a tool_error, also not_found where the target should exist", async () => {
  for (const code of ["failed", "timeout", "interrupted", "rejected", "unsupported", "locked", "no_session"] as const) {
    const h = harness();
    const pc = pcGateway(() => ({ code }));
    h.agent.queue.push({
      run: async (gate, onResult) => {
        await pc.call(gate, onResult, "pc_media", MEDIA);
        await pc.call(gate, onResult, "pc_close_app", APP);
      },
    });
    await h.say("bir şeyler yap");
    assert.deepEqual(toolErrors(await h.settledNotes()), [["pc_media", 1, "t1"], ["pc_close_app", 1, "t1"]], code);
  }
  const h = harness();
  const pc = pcGateway((action) => ({ code: action === "pc_volume" ? "no_media" : "not_found" }));
  h.agent.queue.push({
    run: async (gate, onResult) => {
      await pc.call(gate, onResult, "pc_open_app", APP);
      await pc.call(gate, onResult, "pc_play_game", { game: "Deneme Oyunu" });
      await pc.call(gate, onResult, "pc_volume", { op: "mute" });
    },
  });
  await h.say("bir şeyler yap");
  assert.deepEqual(toolErrors(await h.settledNotes()), [["pc_open_app", 1, "t1"], ["pc_play_game", 1, "t1"], ["pc_volume", 1, "t1"]]);
});

test("parallel and repeated calls of one tool are judged one by one, and nothing carries over to the next turn (T98.5)", async () => {
  const h = harness();
  let release = (): void => {};
  const held = new Promise<void>((r) => (release = r));
  const pc = pcGateway(async (_action, params) => {
    if (params?.op === "pause") {
      await held; // asked first, answered last
      return { code: "no_media" };
    }
    release();
    return { code: params?.op === "next" ? "failed" : "no_media" };
  });
  h.agent.queue.push(
    {
      run: async (gate, onResult) => {
        await Promise.all(["pause", "next", "play"].map((op) => pc.call(gate, onResult, "pc_media", { op })));
      },
    },
    { run: (gate, onResult) => pc.call(gate, onResult, "pc_media", { op: "next" }) },
  );
  await h.say("bir şeyler yap");
  assert.equal(pc.results.length, 3);
  await h.say("yine yap");
  assert.deepEqual(toolErrors(await h.settledNotes()), [["pc_media", 2, "t2"]], "one failure per turn, both noted");
});

test("the PC leaving the channel wins over a late expected answer: the interruption is a tool_error (T98.5)", async () => {
  const h = harness();
  const pc = pcGateway(async () => {
    pc.tracker.disconnected();
    return { code: "no_media" };
  });
  h.agent.queue.push({ run: (gate, onResult) => pc.call(gate, onResult, "pc_media", MEDIA) });
  await h.say("bir şeyler yap");
  assert.equal(pc.results[0]?.text, PC_TOOLS_TEXT.codes.interrupted);
  assert.deepEqual(toolErrors(await h.settledNotes()), [["pc_media", 1, "t1"]]);
});

test("PC_EXPECTED_CODES names real tools, each with its own \"not there\" text", () => {
  for (const [name, codes] of PC_EXPECTED_CODES) {
    const spec = PC_TOOL_SPECS.find((s) => s.name === name);
    assert.ok(spec, name);
    for (const code of codes) {
      assert.ok(code !== "done" && code !== "already_locked");
      const own = spec.named?.("Örnek").codes[code] ?? spec.userCodes?.[code];
      assert.ok(own === PC_USER_TEXT.codes.no_media || own?.endsWith("şu an açık değil; bir şey yapılmadı."), `${name} ${code}`);
    }
  }
});

// ------------------------------------------------------------------ unknown_name

test("unknown_name (T7.w.10i): a static tier-0 rule that finds no entity for the name falls back and notes the name once, counted", async () => {
  const h = harness();
  h.agent.queue.push({ text: "Model cevabı." }, { text: "Model cevabı." });
  await h.say("bahçe ışığını aç");
  await h.say("Bahçe  ışığını aç");
  // A name that resolves runs at tier 0 and notes nothing.
  await h.say("salon ışığını aç");
  const notes = await h.settledNotes();
  assert.equal(h.agent.calls.length, 2, "the two unknown names went to the model");
  const un = notes.filter((n) => n.kind === "unknown_name");
  assert.deepEqual(un.map((n) => [n.name, n.count, n.lastTurnId]), [["bahçe", 2, "t2"]]);
  assert.doesNotMatch(un[0]?.message ?? "", /HA|takma ad/, "no tool was used: nothing says a home device was meant (T85)");
  assert.equal(notes.length, 1);
});

test("T85: no unknown_name note when the model took the command to the PC, refused or not, on both runners", async () => {
  const uses: Array<{ why: string; use: ToolUse }> = [
    { why: "opened", use: { full: "mcp__shadow-pc__pc_open_app", args: { app: "WoW" } } },
    { why: "refused before the gate (permission row off)", use: { full: "mcp__shadow-pc__pc_open_app", beforeGate: true, errorText: "izinli değil" } },
    { why: "woken", use: { full: "mcp__shadow-wake__pc_wake" } },
  ];
  for (const persistent of [false, true]) {
    for (const { why, use } of uses) {
      const live = persistent ? new FakeLive() : undefined;
      const h = harness({ ...(live ? { live } : {}) });
      // A home read first (the model looked around) does not make it a home command.
      (live ?? h.agent).queue.push({ uses: [readCtx, use] });
      await h.say("bahçe ışığını aç");
      assert.deepEqual((await h.settledNotes()).filter((n) => n.kind === "unknown_name"), [], `${why}, persistent ${persistent}`);
    }
  }
});

test("T85: the alias hint is given when the model asked the home, and a later turn without it does not take it back", async () => {
  const h = harness();
  h.agent.queue.push({}, { uses: [readCtx] }, {});
  for (let i = 0; i < 3; i++) await h.say("bahçe ışığını aç");
  const un = (await h.settledNotes()).filter((n) => n.kind === "unknown_name");
  assert.deepEqual(un.map((n) => [n.name, n.count]), [["bahçe", 3]]);
  assert.equal(un[0]?.message, "bilinmeyen ad: hızlı yol bu adı bulamadı; HA'da bu ada takma ad eklenebilir");
});

test("T85: a cancelled or failed turn notes the name only when the home was asked", async () => {
  const cancelled = harness();
  cancelled.agent.queue.push({ uses: [{ full: "mcp__shadow-weather__weather", beforeResult: () => cancelled.session.handle({ type: "cancel", id: "t1" }) }] });
  await cancelled.say("bahçe ışığını aç");
  assert.deepEqual((await cancelled.settledNotes()).filter((n) => n.kind === "unknown_name"), []);

  for (const [uses, count] of [[[], 0], [[readCtx], 1]] as Array<[ToolUse[], number]>) {
    const live = new FakeLive();
    live.queue.push({ uses, status: "error" });
    const failed = harness({ live });
    await failed.say("bahçe ışığını aç");
    assert.equal((await failed.settledNotes()).filter((n) => n.kind === "unknown_name").length, count);
  }
});

test("unknown_name (T7.w.10i): an ambiguous name falls back to the model without an unknown_name note", async () => {
  const h = harness();
  h.ha.liveText = JSON.stringify({
    result: [
      "Live Context: An overview of the areas and the devices in this smart home:",
      "- names: Salon Işık 1",
      "  domain: light",
      "  state: 'off'",
      "  areas: Salon",
      "- names: Salon Işık 2",
      "  domain: light",
      "  state: 'off'",
      "  areas: Salon",
    ].join("\n"),
  });
  h.agent.queue.push({ text: "Model cevabı." });
  await h.say("salon ışığını aç");
  assert.equal(h.agent.calls.length, 1, "the ambiguous name went to the model");
  assert.equal(h.ha.calls.some((c) => c.tool === "intent__HassTurnOn"), false, "nothing was switched");
  assert.deepEqual((await h.settledNotes()).filter((n) => n.kind === "unknown_name"), []);
});

// ------------------------------------------------------------------ rule_suspended

test("rule_suspended: a learned rule suspended after fallbacks in a row is noted with its id and reason", async () => {
  const h = harness();
  const x: Extracted = {
    tokens: ["<ad>", "lambası", "parlaklığı", "yüzde", "<sayi>", "olsun"],
    service: "home-assistant",
    tool: "light__HassLightSet",
    domains: ["light"],
    keywords: ["lamba"],
    binding: { name: "ad", brightness: "sayi" },
    signature: "home-assistant|light__HassLightSet|light|name=ad|brightness=sayi",
  };
  for (let i = 0; i < 3; i++) await h.store.observe(x);
  const id = (await h.store.list())[0]?.id as string;
  assert.ok((await h.store.activate(id, "browser")).ok);
  for (let i = 0; i < 3; i++) {
    h.agent.queue.push({ text: "Model cevabı." });
    await h.say("bilinmeyen lambası parlaklığı yüzde 30 olsun");
  }
  await until(async () => (await h.store.list())[0]?.status === "suspended");
  const all = await h.settledNotes();
  const notes = all.filter((n) => n.kind === "rule_suspended");
  assert.deepEqual(
    notes.map((n) => [n.ruleId, n.reason, n.count, n.lastTurnId]),
    [[id, "name_not_found", 1, "t3"]],
  );
  // Each name_not_found fallback of the learned rule is also an unknown name (T7.w.10i).
  assert.deepEqual(
    all.filter((n) => n.kind === "unknown_name").map((n) => [n.name, n.count, n.lastTurnId]),
    [["bilinmeyen", 3, "t3"]],
  );
});

// ------------------------------------------------------------------ privacy

test("privacy: no user text, argument, result, entity name or error message reaches turns.json", async () => {
  const h = harness();
  const SECRET = "GIZLI-DEGER-0000";
  h.agent.queue.push({
    uses: [
      { full: "Bash", args: { command: `echo ${SECRET}` } },
      { tool: "intent__HassTurnOn", args: { name: "Gizlioda Lamba", note: SECRET }, isError: true },
      readCtx,
      readCtx,
      readCtx,
    ],
  });
  await h.say(`gizlioda lambasını aç ${SECRET}`);
  h.ha.writeResult = { text: `Error calling tool: ${SECRET} gizlioda`, isError: true };
  await h.say("salon ışığını aç");
  const notes = await h.settledNotes();
  assert.deepEqual([...new Set(notes.map((n) => n.kind))].sort(), ["missing_capability", "tool_error", "wandering"]);
  await h.notes.flush();
  // T69: the turn's own command is the one user text kept (`commands`); nothing else anywhere in the file.
  const parsed = JSON.parse(readFileSync(h.notes.file, "utf8")) as { notes: TurnNote[] };
  const said = new Set([`gizlioda lambasını aç ${SECRET}`, "salon ışığını aç"]);
  for (const n of parsed.notes) for (const c of n.commands ?? []) assert.ok(said.has(c.text), `a command is the user's own text: ${c.text}`);
  assert.ok(parsed.notes.some((n) => n.commands?.some((c) => c.text.includes(SECRET))), "the command copy is kept");
  const file = JSON.stringify(parsed.notes.map((n) => ({ ...n, commands: undefined })));
  for (const leaked of [SECRET, "Gizlioda", "gizlioda", "echo", "Salon", "salon", "Error calling", "10.0.0"]) {
    assert.equal(file.includes(leaked), false, `turns.json must not contain ${leaked} outside \`commands\``);
  }
  // No log line holds the command (nor the argument / error that carried the same text).
  for (const leaked of [SECRET, "gizlioda lambasını", "salon ışığını aç"]) {
    assert.ok(h.logs.every((m) => !m.includes(leaked)), `no log line holds ${leaked}`);
  }
});
