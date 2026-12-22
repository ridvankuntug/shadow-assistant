/**
 * T70: light → switch retry. A relay in HA's `switch` domain was asked for as
 * `intent__HassTurnOff {name, domain: ["light"]}`, HA said "not found", and
 * the user heard "no such device". The same call is now made once more with
 * `domain: ["switch"]` — on the model path (McpGateway.call) and on tier 0
 * (runDirectPlan) — through the permission gate again. Generic names only;
 * Home Assistant and the model are fakes.
 *
 * T70.1 (user decision 2026-12-11): when the user approved the light call on a
 * card, exactly its switch retry (same intent and arguments but `domain`) is
 * not asked again, once; every refusal still applies, and a light call
 * allowed without a card carries nothing.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import type { AgentRunner, TurnCallbacks, TurnRequest, TurnResult } from "../src/agent.js";
import type { Router } from "../src/router.js";
import { ConversationLog } from "../src/conversation-log.js";
import { runDirectPlan, type GatedCall, type GatedCallOptions } from "../src/direct.js";
import type { RemoteMcpClient, RemoteToolDef, RemoteToolList } from "../src/mcp-direct.js";
import { GATEWAY_MESSAGES, McpGateway, type GatewayToolResult } from "../src/mcp-gateway.js";
import type { PermissionCallback, PermissionDecision } from "../src/model-provider.js";
import { PermissionPolicy } from "../src/permissions.js";
import type { ServerFrame } from "../src/protocol.js";
import { matchRules, parseRouterConfig, type DirectPlan } from "../src/router-config.js";
import { parseServices } from "../src/services.js";
import { Session } from "../src/session.js";
import { isNotFoundError, isSwitchRetryOf, switchRetryArgs, withSwitchRetry } from "../src/switch-retry.js";
import { prepareText } from "../src/turkish.js";

const base = mkdtempSync(join(tmpdir(), "shadow-switch-retry-test-"));
const sessions: Session[] = [];
after(async () => {
  await Promise.all(sessions.map((s) => s.close("test_end")));
  rmSync(base, { recursive: true, force: true });
});

const HA = "home-assistant";
const LIVE_TOOL = "homeassistant__GetLiveContext";
const OFF = "intent__HassTurnOff";
const ON = "intent__HassTurnOn";
const LIGHT_SET = "light__HassLightSet";
/** HA's tool-level error for a name it cannot match (the form classifyToolError knows). */
const NOT_FOUND = "Error calling tool: MatchFailedError: no entity matched";

const LIVE = JSON.stringify({
  result: [
    "Live Context: An overview of the areas and the devices in this smart home:",
    ...["- names: Tavan Işık", "  domain: light", "  state: 'on'"],
    // A relay without plug evidence: any write to it asks (docs/14 Decision 14).
    ...["- names: Röle Işık", "  domain: switch", "  state: 'on'"],
    ...["- names: Masa Prizi", "  domain: switch", "  state: 'on'", "  attributes:", "    device_class: outlet"],
  ].join("\n"),
});

const domainOf = (args: Record<string, unknown>) => JSON.stringify(args.domain);

/**
 * Fake HA: the live context; a light-domain call for a name that is a switch
 * is "not found" (as HA answers it), unless `answer` says otherwise.
 */
class FakeHa implements RemoteMcpClient {
  calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
  answer: (tool: string, args: Record<string, unknown>) => { text: string; isError: boolean; protocolError?: boolean } = (_t, args) =>
    domainOf(args) === '["switch"]' ? { text: '{"response_type":"action_done"}', isError: false } : { text: NOT_FOUND, isError: true };
  async listTools(): Promise<RemoteToolList> {
    const tools: RemoteToolDef[] = [LIVE_TOOL, ON, OFF, LIGHT_SET].map((name) => ({ name, inputSchema: { type: "object" } }));
    return { tools };
  }
  async callTool(_s: string, tool: string, args: Record<string, unknown>) {
    this.calls.push({ tool, args });
    if (tool === LIVE_TOOL) return { text: LIVE, isError: false };
    return this.answer(tool, args);
  }
  get writes() {
    return this.calls.filter((c) => c.tool !== LIVE_TOOL);
  }
}

// ------------------------------------------------------------------ the rule

describe("switchRetryArgs / isNotFoundError", () => {
  test("only HassTurnOn/Off with domain exactly light (string or one-element list)", () => {
    assert.deepEqual(switchRetryArgs(OFF, { name: "Röle Işık", domain: ["light"] }), { name: "Röle Işık", domain: ["switch"] });
    assert.deepEqual(switchRetryArgs(ON, { name: "X", area: "Salon", domain: "light" }), { name: "X", area: "Salon", domain: ["switch"] });
    for (const domain of [undefined, ["switch"], ["light", "switch"], [], "Light", ["fan"]]) {
      assert.equal(switchRetryArgs(OFF, { name: "X", ...(domain !== undefined ? { domain } : {}) }), undefined, JSON.stringify(domain));
    }
    assert.equal(switchRetryArgs(LIGHT_SET, { name: "X", domain: ["light"], brightness: 50 }), undefined, "light-only arguments");
    assert.equal(switchRetryArgs("intent__HassLockUnlock", { name: "X", domain: ["light"] }), undefined);
    assert.equal(switchRetryArgs("HassTurnOff", { name: "X", domain: ["light"] }), undefined, "only the names HA exposes");
  });

  test("isSwitchRetryOf: exactly the retry of that call (same intent, same arguments but domain)", () => {
    const first = { name: "Röle Işık", area: "Salon", domain: ["light"] };
    assert.equal(isSwitchRetryOf(OFF, first, { name: "Röle Işık", area: "Salon", domain: ["switch"] }), true);
    assert.equal(isSwitchRetryOf(OFF, { name: "X", domain: "light" }, { name: "X", domain: ["switch"] }), true);
    for (const retry of [
      { name: "Başka", area: "Salon", domain: ["switch"] },
      { name: "Röle Işık", domain: ["switch"] },
      { name: "Röle Işık", area: "Mutfak", domain: ["switch"] },
      { name: "Röle Işık", area: "Salon", domain: ["light"] },
      { name: "Röle Işık", area: "Salon", domain: ["switch"], floor: "1" },
    ]) {
      assert.equal(isSwitchRetryOf(OFF, first, retry), false, JSON.stringify(retry));
    }
    // A call the rule does not cover has no retry.
    assert.equal(isSwitchRetryOf(LIGHT_SET, { name: "X", domain: ["light"], brightness: 5 }, { name: "X", domain: ["switch"], brightness: 5 }), false);
  });

  test("HA's not-found texts count; other and unknown texts do not", () => {
    for (const t of [
      NOT_FOUND,
      "Error calling tool: <MatchFailedError result=MatchTargetsResult(is_match=False, no_match_reason=<MatchFailedReason.DOMAIN: 3>)>",
      "Error calling tool: Entity light.x not found",
      "Error calling tool: no entity named 'Röle Işık'",
      "no_valid_targets",
      "Error calling tool: unknown entity",
    ]) {
      assert.equal(isNotFoundError(t), true, t);
    }
    for (const t of [
      "Error calling tool: something odd happened",
      "Error calling tool: 403 Forbidden",
      "timed out",
      "",
      "Error calling tool: value must be at most 100",
      // classifyToolError calls these not_found, but none says the light was not found (review T70).
      "Error calling tool: Service light.turn_off not found",
      "Error calling tool: No such file or directory",
      "Error calling tool: No target specified",
      "Error calling tool: no entity specified",
      "Error calling tool: HTTP 404",
      // Not found, but the entity was found and something else timed out: the timeout wins.
      "Error calling tool: entity light.x not found (timed out)",
    ]) {
      assert.equal(isNotFoundError(t), false, t);
    }
  });

  test("withSwitchRetry: one retry at most; the first result when the retry is not found too", async () => {
    const seen: Array<[unknown, boolean]> = [];
    const out = await withSwitchRetry(
      OFF,
      { name: "X", domain: ["light"] },
      async (a, retry) => {
        seen.push([a.domain, retry]);
        return `nf:${String(retry)}`;
      },
      () => true,
    );
    assert.deepEqual(seen, [[["light"], false], [["switch"], true]]);
    assert.deepEqual(out, { result: "nf:false", retried: true, switched: false });
  });
});

// ------------------------------------------------------------------ model path (gateway)

function gateway(ha = new FakeHa()) {
  const logs: string[] = [];
  const gw = new McpGateway({ sources: [{ kind: "remote", service: HA, client: ha }], refreshIntervalMs: 0, log: (_l, m) => logs.push(m) });
  return { gw, ha, logs };
}

const ctx = () => ({ signal: new AbortController().signal, toolUseID: "tu-1" });
const textOf = (r: GatewayToolResult) => r.content.map((c) => c.text).join("\n");

/** A gate that allows and records what it saw. */
function recordingGate(): { gate: PermissionCallback; seen: Array<{ tool: string; domain: string; id: string | undefined; retry?: true }> } {
  const seen: Array<{ tool: string; domain: string; id: string | undefined; retry?: true }> = [];
  const gate: PermissionCallback = async (name, input, o) => {
    seen.push({ tool: name, domain: domainOf(input), id: o.toolUseID, ...(o.switchRetry ? { retry: true as const } : {}) });
    return { behavior: "allow", updatedInput: input };
  };
  return { gate, seen };
}

describe("model path: McpGateway.call", () => {
  test("light not found → the same call with domain switch, through the gate again, same tool use id", async () => {
    const { gw, ha, logs } = gateway();
    const { gate, seen } = recordingGate();
    const r = await gw.call(HA, OFF, { name: "Röle Işık", domain: ["light"] }, gate, ctx());
    assert.deepEqual([r.isError, textOf(r)], [false, '<dis_veri kaynak="home-assistant">{"response_type":"action_done"}</dis_veri>']);
    assert.deepEqual(
      ha.writes.map((c) => [c.tool, domainOf(c.args), c.args.name]),
      [
        [OFF, '["light"]', "Röle Işık"],
        [OFF, '["switch"]', "Röle Işık"],
      ],
    );
    assert.deepEqual(seen, [
      { tool: `mcp__${HA}__${OFF}`, domain: '["light"]', id: "tu-1" },
      { tool: `mcp__${HA}__${OFF}`, domain: '["switch"]', id: "tu-1", retry: true },
    ]);
    assert.ok(logs.some((l) => l.includes(`${HA}/${OFF} domain light not found; retrying once with domain switch`)));
    assert.ok(!logs.some((l) => l.includes("Röle")), "the log names no target");
  });

  test("switch not found too → the light call's error, exactly two calls", async () => {
    const { gw, ha } = gateway();
    ha.answer = (_t, args) => ({ text: domainOf(args) === '["switch"]' ? "Error calling tool: Entity switch.x not found" : NOT_FOUND, isError: true });
    const r = await gw.call(HA, ON, { name: "Yok", domain: "light" }, recordingGate().gate, ctx());
    assert.deepEqual([r.isError, textOf(r)], [true, `<dis_veri kaynak="home-assistant">${NOT_FOUND}</dis_veri>`]);
    assert.equal(ha.writes.length, 2);
  });

  test("no retry: other errors, protocol errors, other domains, LightSet, success", async () => {
    const cases: Array<[string, Record<string, unknown>, ReturnType<FakeHa["answer"]>]> = [
      [OFF, { name: "X", domain: ["light"] }, { text: "Error calling tool: something odd happened", isError: true }],
      [OFF, { name: "X", domain: ["light"] }, { text: "Error calling tool: 403 Forbidden", isError: true }],
      [OFF, { name: "X", domain: ["light"] }, { text: "Entity not found", isError: true, protocolError: true }],
      [OFF, { name: "X", domain: ["light"] }, { text: "ok", isError: false }],
      [OFF, { name: "X", domain: ["fan"] }, { text: NOT_FOUND, isError: true }],
      [OFF, { name: "X" }, { text: NOT_FOUND, isError: true }],
      [OFF, { name: "X", domain: ["switch"] }, { text: NOT_FOUND, isError: true }],
      [LIGHT_SET, { name: "X", domain: ["light"], brightness: 40 }, { text: NOT_FOUND, isError: true }],
    ];
    for (const [tool, args, answer] of cases) {
      const { gw, ha } = gateway();
      ha.answer = () => answer;
      await gw.call(HA, tool, args, recordingGate().gate, ctx());
      assert.equal(ha.writes.length, 1, `${tool} ${JSON.stringify(args)} → ${answer.text}`);
    }
  });

  test("a denied first call is not retried; a denied retry is the answer and nothing more is sent", async () => {
    const { gw, ha } = gateway();
    const deny: PermissionCallback = async () => ({ behavior: "deny", message: "The user declined this action; do not retry." });
    const r = await gw.call(HA, OFF, { name: "X", domain: ["light"] }, deny, ctx());
    assert.deepEqual([r.isError, ha.writes.length], [true, 0]);

    let n = 0;
    const secondDenied: PermissionCallback = async (_name, input) =>
      ++n === 1 ? { behavior: "allow", updatedInput: input } : { behavior: "deny", message: "The user declined this action; do not retry." };
    const r2 = await gw.call(HA, OFF, { name: "X", domain: ["light"] }, secondDenied, ctx());
    assert.deepEqual([r2.isError, textOf(r2)], [true, "The user declined this action; do not retry."]);
    assert.equal(ha.writes.length, 1, "only the light call reached HA");
  });

  test("the retry gets only what is left of the caller's time limit", async () => {
    let t = 0;
    const ha = new FakeHa();
    const gw = new McpGateway({ sources: [{ kind: "remote", service: HA, client: ha }], refreshIntervalMs: 0, now: () => t });
    await gw.listTools(HA);
    let n = 0;
    // The first approval comes at 50 s (100 s limit: forwarded); the retry's at 75 s (25 s left < 2 × 15 s).
    const slowGate: PermissionCallback = async (_name, input) => {
      t = ++n === 1 ? 50_000 : 75_000;
      return { behavior: "allow", updatedInput: input };
    };
    const r = await gw.call(HA, OFF, { name: "X", domain: ["light"] }, slowGate, { ...ctx(), timeoutMs: 100_000 });
    assert.deepEqual([r.isError, textOf(r)], [true, GATEWAY_MESSAGES.tooLate]);
    assert.equal(ha.writes.length, 1);
  });

  test("both passes belong to the turn bound at the start: a turn that ended meanwhile gets no retry, a new turn does not take it", async () => {
    const { gw, ha } = gateway();
    await gw.listTools(HA);
    let current = "turn-1";
    const asked: string[] = [];
    const gateFor =
      (turn: string): PermissionCallback =>
      async (_name, input) => {
        asked.push(turn);
        return { behavior: "allow", updatedInput: input };
      };
    let binds = 0;
    // A persistent session's dispatcher: binds a call to the turn running when it arrives.
    const dispatcher = Object.assign(gateFor("dispatcher"), {
      bindTurn: () => {
        binds++;
        const turn = current;
        return { gate: gateFor(turn), isCurrent: () => current === turn };
      },
    });
    // HA's "not found" for the light arrives after turn 1 ended and turn 2 started.
    ha.answer = () => {
      current = "turn-2";
      return { text: NOT_FOUND, isError: true };
    };
    const r = await gw.call(HA, OFF, { name: "X", domain: ["light"] }, dispatcher, ctx());
    assert.deepEqual([r.isError, textOf(r)], [true, GATEWAY_MESSAGES.noTurn]);
    assert.equal(binds, 1, "bound once for both passes");
    assert.deepEqual(asked, ["turn-1"], "turn 2's gate was never asked");
    assert.equal(ha.writes.length, 1);
  });
});

// ------------------------------------------------------------------ model path through the real Session gate

class GatewayAgent implements AgentRunner {
  results: GatewayToolResult[] = [];
  constructor(
    private readonly gw: McpGateway,
    private readonly call: { tool: string; args: Record<string, unknown> },
    private readonly times = 1,
  ) {}
  async runTurn(req: TurnRequest, cb: TurnCallbacks): Promise<TurnResult> {
    for (let i = 1; i <= this.times; i++) {
      const id = `tu-model-${i}`;
      cb.onToolUse?.(id, `mcp__${HA}__${this.call.tool}`);
      const r = await this.gw.call(HA, this.call.tool, this.call.args, req.canUseTool, { signal: req.signal ?? new AbortController().signal, toolUseID: id });
      this.results.push(r);
      const text = r.content.map((c) => c.text).join("\n");
      cb.onToolResult?.(id, `mcp__${HA}__${this.call.tool}`, r.isError, r.isError ? text : undefined);
    }
    cb.onDelta("tamam");
    return { text: "tamam", inputTokens: 1, outputTokens: 1, durationMs: 1 };
  }
}

/** A policy whose answer for a switch-domain call is `deny` (T70.1: an approved light never lifts a refusal). */
class SwitchDenyPolicy extends PermissionPolicy {
  override levelFor(fullName: string, input: Record<string, unknown> = {}) {
    const d = super.levelFor(fullName, input);
    return domainOf(input) === '["switch"]' ? { ...d, level: "deny" as const, reason: "test:switch_deny" } : d;
  }
}

function haServices() {
  return parseServices(
    [
      "services:",
      `  - name: ${HA}`,
      "    kind: mcp",
      "    url: http://localhost:1/sse",
      "    permission: confirm",
      "    target_check: true",
      "    tools:",
      `      "${LIVE_TOOL}": read`,
      `      "${ON}": write`,
      `      "${OFF}": write`,
    ].join("\n"),
    {},
  ).services;
}

/**
 * `approve(n)`: the answer to the n-th card (1-based); default: yes to every card.
 * `agent` / `router` / `policy`: replace the gateway agent, the model-only router, the plain policy.
 */
function sessionWith(
  call: { tool: string; args: Record<string, unknown> },
  o: { times?: number; approve?: (n: number) => boolean; agent?: AgentRunner; router?: Router; policy?: typeof PermissionPolicy } = {},
) {
  const services = haServices();
  const { gw, ha } = gateway();
  const agent = o.agent ?? new GatewayAgent(gw, call, o.times);
  const Policy = o.policy ?? PermissionPolicy;
  let cards = 0;
  const frames: ServerFrame[] = [];
  const session = new Session(
    {
      agent,
      policy: new Policy(services),
      router: o.router ?? { route: () => ({ model: "test-model" }) },
      stt: { transcribe: async () => ({ text: "" }) },
      tts: { synthesize: async () => ({ mime: "audio/wav", data: Buffer.from("RIFF") }), voices: async () => ({ default: "v", voices: ["v"] }) },
      log: new ConversationLog(join(base, `data-${sessions.length}`)),
      logger: { info: () => {}, warn: () => {} },
      confirmTimeoutMs: 5_000,
      // The write gate reads its live context through the same fake.
      direct: ha,
    },
    { sessionId: `sr${sessions.length}`, device: "browser" },
    (f) => {
      frames.push(f);
      // Answer every card at once.
      if (f.type === "confirm_request") {
        const approved = o.approve?.(++cards) ?? true;
        queueMicrotask(() => void session.handle({ type: "confirm_response", requestId: f.requestId, approved }));
      }
    },
  );
  sessions.push(session);
  const confirms = () => frames.filter((f): f is Extract<ServerFrame, { type: "confirm_request" }> => f.type === "confirm_request");
  return { session, ha, agent: agent as GatewayAgent, confirms };
}

describe("model path through the Session gate", () => {
  test("T70.1: the user approved the light on a card → its switch retry is not asked again", async () => {
    const s = sessionWith({ tool: OFF, args: { name: "Röle Işık", domain: ["light"] } });
    await s.session.handle({ type: "user_text", id: "t1", text: "röle ışığını kapat" });
    // Card 1: the light call (no light of that name in the live context: unverified target). Without
    // T70.1 the retry (a relay without plug evidence: sensitive target) would have asked a second card.
    assert.equal(s.confirms().length, 1);
    assert.deepEqual(
      s.ha.writes.map((c) => domainOf(c.args)),
      ['["light"]', '["switch"]'],
    );
    assert.equal(s.agent.results[0]?.isError, false);
  });

  test("T70.1: a light call allowed without a card carries nothing; a declined retry is not counted against the light", async () => {
    // "Tavan Işık" is the light the user named: allowed without a card. HA still answers "not found", and the
    // retry names no switch of the live context (unverified target): the switch asks, as before T70.1.
    const s = sessionWith({ tool: OFF, args: { name: "Tavan Işık", domain: ["light"] } }, { times: 3, approve: () => false });
    await s.session.handle({ type: "user_text", id: "t1", text: "tavan ışığını kapat" });
    assert.deepEqual(
      s.agent.results.map((r) => [r.isError, /declined/.test(r.content.map((c) => c.text).join(""))]),
      [
        [true, true],
        [true, true],
        [true, true],
      ],
    );
    // One card per retry; had the declines counted against the light calls (same argument class),
    // the third call would have been stopped as `repeated_error` (docs/14 Decision 10).
    assert.equal(s.confirms().length, 3);
    assert.deepEqual(
      s.ha.writes.map((c) => domainOf(c.args)),
      ['["light"]', '["light"]', '["light"]'],
    );
  });

  test("T70.1: an approved light never lifts a switch deny", async () => {
    const s = sessionWith({ tool: OFF, args: { name: "Röle Işık", domain: ["light"] } }, { policy: SwitchDenyPolicy });
    await s.session.handle({ type: "user_text", id: "t1", text: "röle ışığını kapat" });
    assert.equal(s.confirms().length, 1, "only the light's card");
    assert.deepEqual(
      s.ha.writes.map((c) => domainOf(c.args)),
      ['["light"]'],
    );
    assert.equal(s.agent.results[0]?.isError, true);
  });

  test("T70.1: the approval covers only that call's retry: other direction, other name, no retry mark, a second retry", async () => {
    const first = { name: "Röle Işık", domain: ["light"] };
    const retry = { name: "Röle Işık", domain: ["switch"] };
    // Gate passes of one tool use id, as the gateway would make them; each case is a fresh turn.
    const cases: Array<{ label: string; passes: Array<[string, Record<string, unknown>, boolean]>; cards: number }> = [
      { label: "exact retry", passes: [[OFF, first, false], [OFF, retry, true]], cards: 1 },
      { label: "other direction", passes: [[OFF, first, false], [ON, retry, true]], cards: 2 },
      { label: "other name", passes: [[OFF, first, false], [OFF, { name: "Masa Lambası", domain: ["switch"] }, true]], cards: 2 },
      { label: "not marked as a retry", passes: [[OFF, first, false], [OFF, retry, false]], cards: 2 },
      { label: "used once", passes: [[OFF, first, false], [OFF, retry, true], [OFF, retry, true]], cards: 2 },
    ];
    for (const c of cases) {
      const decisions: PermissionDecision[] = [];
      const agent: AgentRunner = {
        async runTurn(req: TurnRequest, cb: TurnCallbacks): Promise<TurnResult> {
          for (const [tool, input, switchRetry] of c.passes) {
            const signal = req.signal ?? new AbortController().signal;
            decisions.push(await req.canUseTool(`mcp__${HA}__${tool}`, input, { signal, toolUseID: "tu-same", ...(switchRetry ? { switchRetry: true } : {}) }));
          }
          cb.onDelta("tamam");
          return { text: "tamam", inputTokens: 1, outputTokens: 1, durationMs: 1 };
        },
      };
      const s = sessionWith({ tool: OFF, args: first }, { agent });
      await s.session.handle({ type: "user_text", id: "t1", text: "röle ışığını kapat" });
      assert.equal(s.confirms().length, c.cards, c.label);
      assert.ok(decisions.every((d) => d.behavior === "allow"), c.label);
    }
  });

  test("an outlet switch reached by the retry is a plain write: no second card", async () => {
    const s = sessionWith({ tool: OFF, args: { name: "Masa Prizi", domain: ["light"] } });
    await s.session.handle({ type: "user_text", id: "t1", text: "masa prizini kapat" });
    assert.equal(s.confirms().length, 1, "only the light call's card");
    assert.deepEqual(
      s.ha.writes.map((c) => domainOf(c.args)),
      ['["light"]', '["switch"]'],
    );
    assert.equal(s.agent.results[0]?.isError, false);
  });
});

// ------------------------------------------------------------------ tier 0

describe("tier 0: runDirectPlan", () => {
  const ROUTER = parseRouterConfig(`
version: 1
rules:
  - id: light-off
    tier: 0
    patterns: ["<ad> ışığını kapat"]
    service: home-assistant
    tool: intent__HassTurnOff
    domains: [light]
    keywords: [ışık, lamba]
    reply: "Tamam, {ad} kapatıldı."
  - id: light-level
    tier: 0
    patterns: ["<ad> ışığını yüzde <sayi> yap"]
    service: home-assistant
    tool: light__HassLightSet
    domains: [light]
    keywords: [ışık, lamba]
    reply: "Tamam."
`);
  function planOf(text: string): DirectPlan {
    const hit = matchRules(ROUTER, prepareText(text, ROUTER.fillers));
    assert.ok(hit?.tier === 0, `no tier-0 match for '${text}'`);
    return hit.plan;
  }

  function fakeCall(ha: FakeHa) {
    const opts: Array<[string, GatedCallOptions | undefined]> = [];
    const call: GatedCall = async (tool, args, o) => {
      opts.push([domainOf(args), o]);
      return { status: "ok", result: await ha.callTool(HA, tool, args) };
    };
    return { call, opts };
  }

  test("light not found → switch, called again without a provenance hint (the gate checks the switch in full)", async () => {
    const ha = new FakeHa();
    const { call, opts } = fakeCall(ha);
    const retries: string[] = [];
    const outcome = await runDirectPlan(planOf("tavan ışığını kapat"), call, { fallbackOnError: true, onSwitchRetry: (t) => retries.push(t) });
    assert.deepEqual(outcome, { kind: "reply", text: "Tamam, tavan kapatıldı.", status: "done" });
    assert.deepEqual(
      ha.writes.map((c) => [c.tool, domainOf(c.args)]),
      [
        [OFF, '["light"]'],
        [OFF, '["switch"]'],
      ],
    );
    assert.deepEqual(opts.slice(1), [
      ['["light"]', { provenance: "user" }],
      ['["switch"]', { switchRetry: true }],
    ]);
    assert.deepEqual(retries, [OFF]);
  });

  test("switch not found too → the usual tool error; other errors and LightSet are not retried", async () => {
    const both = new FakeHa();
    both.answer = () => ({ text: NOT_FOUND, isError: true });
    const o1 = await runDirectPlan(planOf("tavan ışığını kapat"), fakeCall(both).call, { fallbackOnError: true });
    assert.deepEqual(o1, { kind: "fallback", reason: "tool_error" });
    assert.equal(both.writes.length, 2);

    const odd = new FakeHa();
    odd.answer = () => ({ text: "Error calling tool: something odd happened", isError: true });
    await runDirectPlan(planOf("tavan ışığını kapat"), fakeCall(odd).call, { fallbackOnError: true });
    assert.equal(odd.writes.length, 1);

    const set = new FakeHa();
    set.answer = () => ({ text: NOT_FOUND, isError: true });
    const o3 = await runDirectPlan(planOf("tavan ışığını yüzde 40 yap"), fakeCall(set).call, { fallbackOnError: true });
    assert.deepEqual(o3, { kind: "fallback", reason: "tool_error" });
    assert.deepEqual(
      set.writes.map((c) => c.tool),
      [LIGHT_SET],
    );
  });

  test("a denied retry is the answer (a denial), nothing more is sent", async () => {
    const ha = new FakeHa();
    let n = 0;
    const call: GatedCall = async (tool, args) => {
      if (tool !== LIVE_TOOL && ++n === 2) return { status: "denied", reason: "declined" };
      return { status: "ok", result: await ha.callTool(HA, tool, args) };
    };
    const outcome = await runDirectPlan(planOf("tavan ışığını kapat"), call, { fallbackOnError: true });
    assert.equal(outcome.kind === "reply" && outcome.status, "denied");
    assert.equal(ha.writes.length, 1);
  });
});

// ------------------------------------------------------------------ tier 0 through the real Session gate (T70.1)

describe("tier 0 through the Session gate", () => {
  /** `permission: confirm` on the rule: the light call asks (the user approves it on a card). */
  function router(permission: boolean): Router {
    const cfg = parseRouterConfig(`
version: 1
rules:
  - id: light-off
    tier: 0
    patterns: ["<ad> ışığını kapat"]
    service: home-assistant
    tool: intent__HassTurnOff
    domains: [light]
    keywords: [ışık, lamba]
${permission ? "    permission: confirm\n" : ""}    reply: "Tamam, {ad} kapatıldı."
`);
    return {
      route: ({ text }) => {
        const hit = matchRules(cfg, prepareText(text, cfg.fillers));
        assert.ok(hit?.tier === 0, `no tier-0 match for '${text}'`);
        return { model: "test-model", tier: 0, direct: hit.plan, fallbackOnError: false, rule: "light-off" };
      },
    };
  }
  const done = (s: ReturnType<typeof sessionWith>) => s.session.handle({ type: "user_text", id: "t1", text: "tavan ışığını kapat" });

  test("the user approved the light on a card → its switch retry is not asked again", async () => {
    const s = sessionWith({ tool: OFF, args: {} }, { router: router(true) });
    await done(s);
    // Without T70.1 the retry (same tool: the rule's `confirm` applies again) would have asked a second card.
    assert.equal(s.confirms().length, 1);
    assert.deepEqual(
      s.ha.writes.map((c) => [c.tool, domainOf(c.args), c.args.name]),
      [
        [OFF, '["light"]', "Tavan Işık"],
        [OFF, '["switch"]', "Tavan Işık"],
      ],
    );
  });

  test("a light call allowed without a card carries nothing: the switch retry still asks", async () => {
    const s = sessionWith({ tool: OFF, args: {} }, { router: router(false), approve: () => false });
    await done(s);
    // The light (the user's own name, provenance hint) needs no card; the switch retry (unverified target) asks.
    assert.equal(s.confirms().length, 1);
    assert.deepEqual(
      s.ha.writes.map((c) => domainOf(c.args)),
      ['["light"]'],
    );
  });

  test("an approved light never lifts a switch deny", async () => {
    const s = sessionWith({ tool: OFF, args: {} }, { router: router(true), policy: SwitchDenyPolicy });
    await done(s);
    assert.equal(s.confirms().length, 1, "only the light's card");
    assert.deepEqual(
      s.ha.writes.map((c) => domainOf(c.args)),
      ['["light"]'],
    );
  });
});
