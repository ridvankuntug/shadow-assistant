/**
 * T43.3 (docs/16 D8): the quarantined web search. The SDK is faked: no real
 * model call or search runs. Covers the sub-query's options (only WebSearch,
 * no MCP, guard), the live session keeping WebSearch / WebFetch denied, the
 * settings (on by default), the system prompt line, the limits, the runner's
 * status mapping (API-key text without any secret), the tool through the
 * gateway (level read, no confirmation) and its usage record.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { Options, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { DENIED_BUILTIN_TOOLS, SdkAgentRunner } from "../src/agent.js";
import type { QueryFactory } from "../src/device-agent.js";
import { McpGateway, type GatewayGate } from "../src/mcp-gateway.js";
import { buildWebSearchOptions, webSearchOnlyGuard, WEB_SEARCH_MAX_TURNS } from "../src/one-shot.js";
import { PermissionPolicy } from "../src/permissions.js";
import type { UsageRecord } from "../src/router.js";
import {
  needsApiKey,
  WEB_SEARCH_DEFAULT_DAILY,
  WEB_SEARCH_PROMPT_OFF,
  WEB_SEARCH_PROMPT_ON,
  WEB_SEARCH_SYSTEM,
  WEB_SEARCH_TEXT,
  WEB_SEARCH_TOOL,
  WEB_SERVICE,
  WebSearchLimiter,
  webSearchRunner,
  webSearchService,
  webSearchServiceDef,
  webSearchSettings,
  webSearchSystemPrompt,
  type WebSearchRun,
  type WebSearchRunner,
} from "../src/web-search.js";

const base = mkdtempSync(join(tmpdir(), "shadow-web-search-test-"));
after(() => rmSync(base, { recursive: true, force: true }));

const guardCtx = { signal: new AbortController().signal, toolUseID: "t" } as Parameters<ReturnType<typeof webSearchOnlyGuard>>[2];

// ---- Options: the sub-query and the live session ----

test("sub-query options: only WebSearch, no MCP, no settings, 3 turns, not persisted, guard allows only WebSearch", async () => {
  const env = { PATH: "x" };
  const abortController = new AbortController();
  const opts = buildWebSearchOptions(join(base, "cwd"), env)({ model: "haiku", system: "sys", maxSearches: 2, abortController });
  assert.deepEqual(opts.tools, ["WebSearch"]);
  assert.deepEqual(opts.mcpServers, {});
  assert.deepEqual(opts.settingSources, []);
  assert.equal(opts.strictMcpConfig, true);
  assert.equal(opts.maxTurns, WEB_SEARCH_MAX_TURNS);
  assert.equal(WEB_SEARCH_MAX_TURNS, 3);
  assert.equal(opts.persistSession, false);
  assert.equal(opts.permissionMode, "default");
  assert.equal(opts.allowedTools, undefined, "nothing may bypass canUseTool");
  assert.ok(opts.disallowedTools?.includes("WebFetch"), "WebFetch stays denied");
  assert.ok(!opts.disallowedTools?.includes("WebSearch"));
  for (const t of DENIED_BUILTIN_TOOLS) if (t !== "WebSearch") assert.ok(opts.disallowedTools?.includes(t), t);
  assert.deepEqual(opts.systemPrompt, { type: "custom", prompt: "sys", snapshot: false });
  assert.equal(opts.abortController, abortController);
  assert.equal(opts.env, env);
  const guard = opts.canUseTool;
  assert.ok(guard);
  assert.equal((await guard("WebSearch", { query: "q" }, guardCtx))?.behavior, "allow");
  assert.equal((await guard("WebSearch", { query: "q" }, guardCtx))?.behavior, "allow");
  assert.equal((await guard("WebSearch", { query: "q" }, guardCtx))?.behavior, "deny", "a third search in one call");
  const one = webSearchOnlyGuard(1);
  assert.equal((await one("WebSearch", {}, guardCtx)).behavior, "allow");
  assert.equal((await one("WebSearch", {}, guardCtx)).behavior, "deny");
  for (const name of ["WebFetch", "Bash", "Read", "FutureTool", `mcp__${WEB_SERVICE}__${WEB_SEARCH_TOOL}`, "mcp__home-assistant__intent__HassTurnOn", "websearch", ""]) {
    assert.equal((await webSearchOnlyGuard(2)(name, {}, guardCtx)).behavior, "deny", name);
  }
});

test("the live session still denies WebSearch and WebFetch (legacy and persistent options)", () => {
  const runner = new SdkAgentRunner({ systemPrompt: "sys", mcpServers: () => ({}), cwd: join(base, "live") });
  const deny = async () => ({ behavior: "deny" as const, message: "" });
  const legacy = runner.buildOptions({ prompt: "x", model: "haiku", signal: new AbortController().signal, canUseTool: deny }, new AbortController());
  const persistent = runner.buildPersistentOptions({ model: "haiku", gate: deny, abortController: new AbortController() });
  for (const o of [legacy, persistent]) {
    assert.deepEqual(o.tools, []);
    assert.ok(o.disallowedTools?.includes("WebSearch"));
    assert.ok(o.disallowedTools?.includes("WebFetch"));
  }
});

// ---- Settings and the system prompt ----

test("settings: on by default with 30 a day; off / 0 / false / no turn it off; a bad daily value warns", () => {
  assert.deepEqual(webSearchSettings({}), { on: true, daily: WEB_SEARCH_DEFAULT_DAILY });
  assert.equal(WEB_SEARCH_DEFAULT_DAILY, 30);
  assert.deepEqual(webSearchSettings({ CORE_WEB_SEARCH: "" }), { on: true, daily: 30 });
  assert.deepEqual(webSearchSettings({ CORE_WEB_SEARCH: "on" }), { on: true, daily: 30 });
  for (const v of ["off", "OFF", " off ", "0", "false", "no", "No"]) assert.deepEqual(webSearchSettings({ CORE_WEB_SEARCH: v }), { on: false }, v);
  assert.deepEqual(webSearchSettings({ CORE_WEB_SEARCH_DAILY: "5" }), { on: true, daily: 5 });
  for (const v of ["0", "-1", "abc", "2.5", "99999999999999999999"]) {
    const s = webSearchSettings({ CORE_WEB_SEARCH_DAILY: v });
    assert.ok(s.on && s.daily === 30 && s.warning?.includes("CORE_WEB_SEARCH_DAILY"), v);
  }
});

test("system prompt: system.md carries the web search line; off puts the old 'no internet' line back", () => {
  const system = readFileSync(join(import.meta.dirname, "..", "prompts", "system.md"), "utf8");
  assert.ok(system.includes(WEB_SEARCH_PROMPT_ON));
  assert.ok(!system.includes("internet erişimin yok"));
  const on = webSearchSystemPrompt(system, true);
  assert.deepEqual(on, { prompt: system, missing: false });
  const off = webSearchSystemPrompt(system, false);
  assert.equal(off.missing, false);
  assert.ok(off.prompt.includes(WEB_SEARCH_PROMPT_OFF));
  assert.ok(off.prompt.includes("internet erişimin yok"));
  assert.ok(!off.prompt.includes("web arama"));
  assert.deepEqual(webSearchSystemPrompt("edited prompt", false), { prompt: "edited prompt", missing: true });
});

// ---- Limits ----

test("limiter: per-turn cap, a call reserves up to two searches within the day, unused ones come back", () => {
  let now = new Date(2026, 11, 12, 10, 0, 0);
  const l = new WebSearchLimiter(5, 2, () => now);
  const a1 = l.reserve("a");
  assert.deepEqual(a1, { granted: 2, day: "2026-12-12" });
  const a2 = l.reserve("a");
  assert.ok(!("refusal" in a2) && a2.granted === 2);
  assert.deepEqual(l.reserve("a"), { refusal: "turn" }, "a third call in one turn");
  assert.equal(l.usedToday, 4, "parallel calls hold their reservations; a refused call takes nothing");
  const b = l.reserve("b");
  assert.ok(!("refusal" in b) && b.granted === 1, "never more than the day has left");
  assert.deepEqual(l.reserve("c"), { refusal: "daily" });
  l.settle(a1, 1);
  l.settle(a2, 0);
  assert.equal(l.usedToday, 2, "unused searches are given back");
  l.settle(b, 3);
  assert.equal(l.usedToday, 4, "more than reserved is charged");
  const late = l.reserve(undefined);
  assert.ok(!("refusal" in late) && late.granted === 1, "no turn id: only the daily cap");
  now = new Date(2026, 11, 13, 0, 0, 1);
  assert.equal(l.usedToday, 0);
  l.settle(late, 0);
  assert.equal(l.usedToday, 0, "a refund of yesterday's reservation does not touch today");
  l.settle(late, Number.NaN);
  assert.equal(l.usedToday, 0);
});

// ---- The runner (fake SDK) ----

interface FakeCall {
  options: Options;
  prompt: string;
}

/** A fake `query`: yields the messages (a function gets the options), then waits for close or abort if `hang`. */
function fakeQuery(script: SDKMessage[] | ((o: Options) => SDKMessage[]), o: { hang?: boolean; throws?: string } = {}) {
  const calls: FakeCall[] = [];
  let closed = 0;
  const fn = ((args: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => {
    const call: FakeCall = { options: args.options, prompt: "" };
    calls.push(call);
    async function* gen(): AsyncGenerator<SDKMessage> {
      for await (const m of args.prompt) {
        call.prompt = String(m.message.content);
        break;
      }
      if (o.throws) throw new Error(o.throws);
      for (const m of typeof script === "function" ? script(args.options) : script) yield m;
      if (o.hang) {
        await new Promise<void>((_r, reject) => {
          const ac = args.options.abortController;
          if (ac?.signal.aborted) return reject(new Error("aborted"));
          ac?.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      }
    }
    const g = gen();
    return Object.assign(g, { close: () => void closed++ });
  }) as unknown as QueryFactory;
  return { fn, calls, closed: () => closed };
}

const asMsg = (m: unknown) => m as SDKMessage;
const assistant = (content: unknown[], model = "claude-haiku-test") =>
  asMsg({ type: "assistant", parent_tool_use_id: null, session_id: "s", message: { model, content } });
const searchUse = (id: string) => ({ type: "tool_use", id, name: "WebSearch", input: { query: "q" } });
const toolResult = (id: string, isError = false, text = "results") =>
  asMsg({ type: "user", parent_tool_use_id: null, session_id: "s", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, is_error: isError, content: text }] } });
const result = (text: string, over: Record<string, unknown> = {}) =>
  asMsg({
    type: "result",
    subtype: "success",
    is_error: false,
    result: text,
    session_id: "s",
    total_cost_usd: 0.002,
    usage: { input_tokens: 100, output_tokens: 40, cache_read_input_tokens: 10, cache_creation_input_tokens: 5, server_tool_use: { web_search_requests: 1, web_fetch_requests: 0 } },
    ...over,
  });
const errorResult = (errors: string[]) => asMsg({ type: "result", subtype: "error_during_execution", is_error: true, errors, session_id: "s", usage: { input_tokens: 5, output_tokens: 0 } });

const build = buildWebSearchOptions(join(base, "sub"), { PATH: "x" });
const runner = (q: QueryFactory) => webSearchRunner({ queryFn: q, buildOptions: build, model: "haiku" });

test("runner: a search and a summary -> ok, with the query in the prompt and the sub-query options", async () => {
  const summary = "Müze bugün 09:00-17:00 arası açık. Kaynak: ornek.com";
  const q = fakeQuery([assistant([searchUse("w1")]), toolResult("w1"), assistant([{ type: "text", text: summary }]), result(summary)]);
  const r = await runner(q.fn)("müze açılış saatleri", undefined, 5_000, 2);
  assert.equal(r.status, "ok");
  assert.equal(r.text, summary);
  assert.equal(r.model, "claude-haiku-test");
  assert.equal(r.inputTokens, 115);
  assert.equal(r.outputTokens, 40);
  assert.equal(r.costUsd, 0.002);
  assert.equal(r.searches, 1);
  assert.equal(r.started, true);
  assert.equal(q.calls.length, 1);
  assert.equal(q.calls[0]?.prompt, "Sorgu: müze açılış saatleri");
  const o = q.calls[0]?.options;
  assert.deepEqual(o?.tools, ["WebSearch"]);
  assert.deepEqual(o?.mcpServers, {});
  assert.deepEqual(o?.systemPrompt, { type: "custom", prompt: WEB_SEARCH_SYSTEM, snapshot: false });
  assert.equal(o?.model, "haiku");
  assert.equal(q.closed(), 1);
  // The guard of this sub-query allows the searches it was given.
  const g = o?.canUseTool;
  assert.ok(g);
  assert.equal((await g("WebSearch", {}, guardCtx))?.behavior, "allow");
  assert.equal((await g("WebSearch", {}, guardCtx))?.behavior, "allow");
  assert.equal((await g("WebSearch", {}, guardCtx))?.behavior, "deny");
});

test("runner: searches are the larger of server_tool_use and the successful WebSearch calls; a long summary is cut", async () => {
  const long = "a".repeat(2_000);
  const q = fakeQuery([
    assistant([searchUse("w1"), searchUse("w2")]),
    toolResult("w1"),
    toolResult("w2"),
    result(long, { usage: { input_tokens: 1, output_tokens: 1 } }),
  ]);
  const r = await runner(q.fn)("x y", undefined, 5_000, 2);
  assert.equal(r.status, "ok");
  assert.equal(r.searches, 2);
  assert.ok(r.text.length <= 800);
  const q2 = fakeQuery([result("cevap. Kaynak: a.com", { usage: { input_tokens: 1, output_tokens: 1, server_tool_use: { web_search_requests: 2 } } })]);
  assert.equal((await runner(q2.fn)("x y", undefined, 5_000, 2)).searches, 2);
});

test("runner: an answer without any search is not passed on (no_result); an empty summary is no_result", async () => {
  const noSearch = fakeQuery([assistant([{ type: "text", text: "Bence açıktır." }]), result("Bence açıktır.", { usage: { input_tokens: 1, output_tokens: 1 } })]);
  const r = await runner(noSearch.fn)("x y", undefined, 5_000, 2);
  assert.equal(r.status, "no_result");
  assert.equal(r.text, "");
  const empty = fakeQuery([assistant([searchUse("w1")]), toolResult("w1"), result("  ")]);
  assert.equal((await runner(empty.fn)("x y", undefined, 5_000, 2)).status, "no_result");
});

test("runner: authorization / unsupported-tool errors -> needs_key; other errors -> error", async () => {
  const denied = fakeQuery([
    assistant([searchUse("w1")]),
    toolResult("w1", true, "Web search is not enabled for this organization"),
    result("Arama yapamadım.", { usage: { input_tokens: 1, output_tokens: 1 } }),
  ]);
  assert.equal((await runner(denied.fn)("x y", undefined, 5_000, 2)).status, "needs_key");
  assert.equal((await runner(fakeQuery([errorResult(["API Error: permission_error"])]).fn)("x y", undefined, 5_000, 2)).status, "needs_key");
  assert.equal((await runner(fakeQuery([], { throws: "web_search tool is not supported for this login" }).fn)("x y", undefined, 5_000, 2)).status, "needs_key");
  assert.equal((await runner(fakeQuery([errorResult(["API Error: 403 forbidden"])]).fn)("x y", undefined, 5_000, 2)).status, "error", "a bare 403 is not about search");
  assert.equal((await runner(fakeQuery([errorResult(["model x is not available"])]).fn)("x y", undefined, 5_000, 2)).status, "error");
  assert.equal((await runner(fakeQuery([errorResult(["overloaded"])]).fn)("x y", undefined, 5_000, 2)).status, "error");
  assert.equal((await runner(fakeQuery([], { throws: "spawn failed" }).fn)("x y", undefined, 5_000, 2)).status, "error");
  assert.equal((await runner(fakeQuery([]).fn)("x y", undefined, 5_000, 2)).status, "error", "no result at all");
  const toolErr = fakeQuery([assistant([searchUse("w1")]), toolResult("w1", true, "network error"), result("yok", { usage: {} })]);
  assert.equal((await runner(toolErr.fn)("x y", undefined, 5_000, 2)).status, "error");
  // A WebSearch call's own error: authorization / unsupported wording is enough.
  for (const t of ["403", "Unauthorized", "tool not supported", "not enabled for this organization", "permission_error"]) assert.ok(needsApiKey(t, true), t);
  // A query-level error must name web search (or be permission_error).
  for (const t of ["Web search is not enabled for this account", "web_search: unsupported", "permission_error: x"]) assert.ok(needsApiKey(t), t);
  for (const t of ["model claude-x is not available", "API Error: 403 Forbidden from proxy", "Unauthorized", "invalid x-api-key", "overloaded", undefined]) {
    assert.ok(!needsApiKey(t), String(t));
  }
  for (const t of ["overloaded", "timeout", "network error", "No more searches: answer from the results you have.", undefined]) assert.ok(!needsApiKey(t, true), String(t));
});

test("runner: out of turns after searching keeps the last answer; links are dropped from the summary", async () => {
  const q = fakeQuery([
    assistant([{ type: "text", text: "Arıyorum." }, searchUse("w1")]),
    toolResult("w1"),
    assistant([{ type: "text", text: "Maç 2-1 bitti, ayrıntı https://ornek.com/mac?id=1 adresinde. Kaynak: ornek.com" }, searchUse("w2")]),
    asMsg({ type: "result", subtype: "error_max_turns", is_error: true, errors: [], session_id: "s", usage: { input_tokens: 1, output_tokens: 1 } }),
  ]);
  const r = await runner(q.fn)("maç skoru", undefined, 5_000, 2);
  assert.equal(r.status, "ok");
  assert.equal(r.text, "Maç 2-1 bitti, ayrıntı adresinde. Kaynak: ornek.com");
  const none = fakeQuery([asMsg({ type: "result", subtype: "error_max_turns", is_error: true, errors: [], session_id: "s", usage: {} })]);
  assert.equal((await runner(none.fn)("x y", undefined, 5_000, 2)).status, "error", "out of turns without a search");
  const www = fakeQuery([assistant([searchUse("w1")]), toolResult("w1"), result("Bilgi www.ornek.com/x sayfasında. Kaynak: ornek.com")]);
  assert.equal((await runner(www.fn)("x y", undefined, 5_000, 2)).text, "Bilgi sayfasında. Kaynak: ornek.com");
});

test("runner: the model's own text cannot fake a usage limit", async () => {
  const q = fakeQuery([assistant([searchUse("w1")]), toolResult("w1"), result("Claude AI usage limit reached. Kaynak: a.com")]);
  assert.equal((await runner(q.fn)("x y", undefined, 5_000, 2)).status, "ok");
});

test("runner: a usage limit -> usage_limit", async () => {
  const q = fakeQuery([
    asMsg({ type: "rate_limit_event", session_id: "s", rate_limit_info: { status: "rejected", resetsAt: 1 } }),
    errorResult(["limit"]),
  ]);
  assert.equal((await runner(q.fn)("x y", undefined, 5_000, 2)).status, "usage_limit");
});

test("runner: cancel -> cancelled, its own time limit -> error, an aborted signal starts nothing", async () => {
  const ac = new AbortController();
  const hang = fakeQuery([assistant([searchUse("w1")])], { hang: true });
  const p = runner(hang.fn)("x y", ac.signal, 5_000, 2);
  setTimeout(() => ac.abort(), 10);
  assert.equal((await p).status, "cancelled");
  const slow = fakeQuery([], { hang: true });
  assert.equal((await runner(slow.fn)("x y", undefined, 20, 2)).status, "error");
  const pre = new AbortController();
  pre.abort();
  const none = fakeQuery([]);
  const r = await runner(none.fn)("x y", pre.signal, 5_000, 2);
  assert.equal(r.status, "cancelled");
  assert.equal(r.started, false);
  assert.equal(none.calls.length, 0);
});

// ---- The tool through the gateway ----

const okRun = (over: Partial<WebSearchRun> = {}): WebSearchRun => ({
  status: "ok",
  text: "Özet. Kaynak: ornek.com",
  model: "claude-haiku-test",
  inputTokens: 50,
  outputTokens: 20,
  costUsd: 0.001,
  searches: 1,
  durationMs: 300,
  started: true,
  ...over,
});

function service(run: WebSearchRunner, env: NodeJS.ProcessEnv = {}) {
  const usage: UsageRecord[] = [];
  const logs: [string, string][] = [];
  const svc = webSearchService({
    settings: webSearchSettings(env),
    run,
    usage: { append: (r) => usage.push(r) },
    log: (l, m) => logs.push([l, m]),
    now: () => new Date(2026, 11, 12, 10, 0, 0),
  });
  return { svc, usage, logs };
}

const callCtx = { signal: new AbortController().signal, toolUseID: "t" };
const turnGate = (turnId: string, asked: string[] = []): GatewayGate =>
  Object.assign(
    async (name: string, input: Record<string, unknown>) => {
      asked.push(name);
      return { behavior: "allow" as const, updatedInput: input };
    },
    { turnId },
  );

test("service: off with CORE_WEB_SEARCH=off (one info line); on by default, level read, no confirmation", async () => {
  const off = service(async () => okRun(), { CORE_WEB_SEARCH: "off" });
  assert.equal(off.svc, undefined);
  assert.deepEqual(off.logs, [["info", `[shadow-core] ${WEB_SERVICE} off: CORE_WEB_SEARCH`]]);

  const { svc, logs } = service(async () => okRun());
  assert.ok(svc);
  assert.ok(logs.some(([l, m]) => l === "info" && m.includes(`${WEB_SERVICE}: on`)));
  assert.deepEqual(svc.def, webSearchServiceDef());
  const policy = new PermissionPolicy([svc.def]);
  assert.equal(policy.levelFor(`mcp__${WEB_SERVICE}__${WEB_SEARCH_TOOL}`).level, "read");
  const gw = new McpGateway({ sources: [svc.source] });
  const tools = await gw.listTools(WEB_SERVICE);
  assert.deepEqual(tools.map((t) => t.name), [WEB_SEARCH_TOOL]);
  assert.match(tools[0]?.description ?? "", /kişisel veri/);
  assert.match(tools[0]?.description ?? "", /cihaz adları/);
});

test("tool: the summary comes back marked as data; the usage record carries webSearchRequests", async () => {
  const queries: string[] = [];
  const { svc, usage } = service(async (q) => {
    queries.push(q);
    return okRun({ searches: 2 });
  });
  assert.ok(svc);
  const gw = new McpGateway({ sources: [svc.source] });
  const asked: string[] = [];
  const r = await gw.call(WEB_SERVICE, WEB_SEARCH_TOOL, { query: "  bugünkü maç skoru  " }, turnGate("turn-1", asked), callCtx);
  assert.equal(r.isError, false);
  const text = (r.content[0] as { text: string }).text;
  assert.ok(text.startsWith(WEB_SEARCH_TEXT.resultPrefix));
  assert.ok(text.includes("Kaynak: ornek.com"));
  assert.deepEqual(queries, ["bugünkü maç skoru"]);
  assert.deepEqual(asked, [`mcp__${WEB_SERVICE}__${WEB_SEARCH_TOOL}`]);
  assert.deepEqual(usage, [
    {
      turnId: "turn-1",
      model: "claude-haiku-test",
      inputTokens: 50,
      outputTokens: 20,
      durationMs: 300,
      costUsd: 0.001,
      services: [WEB_SERVICE],
      tools: [WEB_SEARCH_TOOL],
      outcome: "done",
      webSearchRequests: 2,
    },
  ]);
});

test("tool: at most two calls per turn; the daily cap counts extra searches; a refused call runs nothing", async () => {
  let runs = 0;
  const { svc } = service(
    async () => {
      runs++;
      return okRun({ searches: 2 });
    },
    { CORE_WEB_SEARCH_DAILY: "5" },
  );
  assert.ok(svc);
  const gw = new McpGateway({ sources: [svc.source] });
  const call = (turn: string) => gw.call(WEB_SERVICE, WEB_SEARCH_TOOL, { query: "soru bir" }, turnGate(turn), callCtx);
  assert.equal((await call("t1")).isError, false);
  assert.equal((await call("t1")).isError, false);
  const third = await call("t1");
  assert.equal(third.isError, true);
  assert.equal((third.content[0] as { text: string }).text, WEB_SEARCH_TEXT.turnCap);
  assert.equal(runs, 2);
  // 2 calls x 2 searches = 4 of 5: one more call is allowed, then the day is full.
  assert.equal((await call("t2")).isError, false);
  const full = await call("t3");
  assert.equal((full.content[0] as { text: string }).text, WEB_SEARCH_TEXT.dailyCap);
  assert.equal(runs, 3);
});

test("tool: a login that may not search answers with the API-key text, never a secret; failures log the status only", async () => {
  const secret = "sk-ant-should-never-appear";
  const { svc, usage, logs } = service(async () => okRun({ status: "needs_key", text: "", searches: 0 }));
  assert.ok(svc);
  const gw = new McpGateway({ sources: [svc.source] });
  const r = await gw.call(WEB_SERVICE, WEB_SEARCH_TOOL, { query: "haber başlıkları" }, turnGate("t"), callCtx);
  assert.equal(r.isError, true);
  const text = (r.content[0] as { text: string }).text;
  assert.equal(text, WEB_SEARCH_TEXT.needsKey);
  assert.match(text, /API anahtarı gerekiyor/);
  assert.ok(!text.includes(secret));
  assert.equal(usage[0]?.outcome, "error");
  assert.equal(usage[0]?.webSearchRequests, 0);
  assert.ok(logs.some(([l, m]) => l === "warn" && m === `[shadow-core] ${WEB_SERVICE}: search ended with needs_key`));
  assert.ok(!logs.some(([, m]) => m.includes("haber")), "the query is never logged");
});

test("tool: other statuses map to fixed texts; a run that never started writes no usage record", async () => {
  const cases: [WebSearchRun["status"], string, boolean][] = [
    ["no_result", WEB_SEARCH_TEXT.noResult, false],
    ["usage_limit", WEB_SEARCH_TEXT.usageLimit, true],
    ["error", WEB_SEARCH_TEXT.failed, true],
    ["cancelled", WEB_SEARCH_TEXT.cancelled, true],
  ];
  for (const [status, expected, isError] of cases) {
    const { svc, usage } = service(async () => okRun({ status, text: "", searches: 0, started: status !== "cancelled" }));
    assert.ok(svc);
    const gw = new McpGateway({ sources: [svc.source] });
    const r = await gw.call(WEB_SERVICE, WEB_SEARCH_TOOL, { query: "bir soru" }, turnGate("t"), callCtx);
    assert.equal((r.content[0] as { text: string }).text, expected, status);
    assert.equal(r.isError, isError, status);
    assert.equal(usage.length, status === "cancelled" ? 0 : 1, status);
  }
});

test("tool: a too-short query is refused before any run", async () => {
  let runs = 0;
  const { svc } = service(async () => {
    runs++;
    return okRun();
  });
  assert.ok(svc);
  const gw = new McpGateway({ sources: [svc.source] });
  const r = await gw.call(WEB_SERVICE, WEB_SEARCH_TOOL, { query: " a " }, turnGate("t"), callCtx);
  assert.equal(r.isError, true);
  assert.equal(runs, 0);
});

test("tool: the runner gets the reserved searches; a run without searches gives them back; too little time starts nothing", async () => {
  const granted: number[] = [];
  let searches = 0;
  const { svc } = service(
    async (_q, _s, _t, max) => {
      granted.push(max);
      return okRun({ status: searches === 0 ? "error" : "ok", searches });
    },
    { CORE_WEB_SEARCH_DAILY: "3" },
  );
  assert.ok(svc);
  const gw = new McpGateway({ sources: [svc.source] });
  const call = (turn: string) => gw.call(WEB_SERVICE, WEB_SEARCH_TOOL, { query: "soru bir" }, turnGate(turn), callCtx);
  // Failed runs (no search) do not use up the day.
  for (const t of ["a", "b", "c", "d"]) assert.equal((await call(t)).isError, true);
  assert.deepEqual(granted, [2, 2, 2, 2]);
  searches = 2;
  assert.equal((await call("e")).isError, false);
  assert.equal((await call("f")).isError, false, "one search left: granted 1");
  assert.deepEqual(granted.slice(4), [2, 1]);
  assert.equal(((await call("g")).content[0] as { text: string }).text, WEB_SEARCH_TEXT.dailyCap);

  let runs = 0;
  const tool = (service(async () => (runs++, okRun())).svc?.source as { tools: readonly import("../src/mcp-gateway.js").LocalTool[] }).tools[0];
  assert.ok(tool);
  const r = await tool.handler({ query: "soru bir" }, { origin: {}, toolUseID: "t", turnId: "x", timeLeftMs: () => 3_000 });
  assert.deepEqual(r, { text: WEB_SEARCH_TEXT.failed, isError: true });
  assert.equal(runs, 0);
});

test("runner: text written before the search is never the answer; a run cut off after asking for searches counts them", async () => {
  const preOnly = fakeQuery([
    assistant([{ type: "text", text: "Müze 18:00'de kapanıyor, doğruluyorum." }, searchUse("w1")]),
    toolResult("w1"),
    assistant([searchUse("w2")]),
    asMsg({ type: "result", subtype: "error_max_turns", is_error: true, errors: [], session_id: "s", usage: { input_tokens: 1, output_tokens: 1 } }),
  ]);
  const r = await runner(preOnly.fn)("müze saatleri", undefined, 5_000, 2);
  assert.equal(r.status, "error");
  assert.equal(r.text, "");
  const cut = fakeQuery([assistant([searchUse("w1"), searchUse("w2")])], { hang: true });
  const t = await runner(cut.fn)("x y", undefined, 20, 2);
  assert.equal(t.status, "error");
  assert.equal(t.searches, 2, "no result: the asked-for searches count");
  const ac = new AbortController();
  const cancelled = fakeQuery([assistant([searchUse("w1")])], { hang: true });
  const p = runner(cancelled.fn)("x y", ac.signal, 5_000, 2);
  setTimeout(() => ac.abort(), 10);
  const c = await p;
  assert.equal(c.status, "cancelled");
  assert.equal(c.searches, 1);
});
