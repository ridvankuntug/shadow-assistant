/**
 * Claude Agent SDK bridge.
 *
 * Security posture (T2.1):
 *   - `tools: []` removes every built-in tool (Bash, Read, Write, Edit,
 *     WebFetch, …) from the model's context; `disallowedTools` repeats the
 *     common ones as defence in depth, and the SDK `canUseTool` guard denies
 *     any tool that is not a gateway tool (`gatewayToolGuard`).
 *   - MCP (T7.y): the SDK only gets the Core MCP gateway's in-process servers
 *     (`gateway-sdk.ts`); no service URL or token reaches the CLI. The
 *     permission decision (levels, confirm, cancel) is taken by the Core gate
 *     inside each tool call, not by the SDK.
 *   - `settingSources: []` + `strictMcpConfig: true`: nothing from the user's
 *     ~/.claude (settings, CLAUDE.md, MCP servers, plugins) is loaded.
 *   - Auth: the SDK uses the machine's Claude Code login; ANTHROPIC_API_KEY is
 *     only used if the operator sets it.
 */
import { mkdirSync } from "node:fs";
import {
  query,
  type McpServerConfig,
  type Options,
  type SDKMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { withoutExternalTags } from "./external-text.js";
import { isLoginError } from "./claude-login.js";
import { gatewayToolGuard } from "./gateway-sdk.js";
import type { PermissionCallback } from "./model-provider.js";
import { assertDataWrite } from "./dev-writes.js";
import { withTier1Marker } from "./turn-envelope.js";

export interface TurnRequest {
  prompt: string;
  model: string;
  /** SDK session id of the previous turn, to keep conversation context. */
  resume?: string;
  signal: AbortSignal;
  /** The Core's provider-neutral gate (session.ts never sees an SDK type). */
  canUseTool: PermissionCallback;
  /**
   * Tier 1: append the escalation instructions (prompts/tier1.md) to the
   * system prompt so the model can hand the turn to the stronger tier.
   */
  escalatable?: boolean;
  /** With `resume`: continue in a forked copy, leaving the resumed session untouched (tier 1 attempts). */
  forkSession?: boolean;
  /** Only these MCP servers are loaded for the turn (undefined = all enabled). */
  mcpServerNames?: readonly string[];
}

export interface TurnCallbacks {
  onDelta(text: string): void;
  onToolUse?(toolUseId: string, name: string): void;
  /**
   * `errorText`: only for an error result, the text of its content (joined text
   * blocks; may be empty). Callers classify it (dev-notes `classifyToolError`)
   * and must not store or log it.
   */
  onToolResult?(toolUseId: string, name: string | undefined, isError: boolean, errorText?: string): void;
}

export interface TurnResult {
  /** Full assistant text as streamed to the client. */
  text: string;
  sessionId?: string;
  /** Total input tokens, cache reads and writes included: the sum over all model calls of the turn. */
  inputTokens: number;
  /**
   * Input tokens (cache reads and writes included) of the turn's last model
   * call: the size of the conversation. A turn with tools makes several calls
   * that each re-read the whole context, so `inputTokens` is a multiple of it.
   * Absent when the provider did not report it.
   */
  contextTokens?: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  /** Full SDK names of the tools the model called, in call order. */
  tools?: string[];
  durationMs: number;
  costUsd?: number;
  /** Set when the turn ended on an error (model/auth/API); text may be partial. */
  error?: string;
  /**
   * With `error` only: `login` = the provider rejected its login (not logged
   * in, expired or revoked token, invalid credentials; T20). Absent = any other
   * error (rate limit, overload, network, API, …).
   */
  errorKind?: "login";
}

/**
 * The session talks to this interface only, so unit tests can mock the model.
 * Implementations must deliver all answer text through `onDelta`: the session
 * builds the final text from it (`TurnResult.text` is informational).
 */
export interface AgentRunner {
  runTurn(req: TurnRequest, cb: TurnCallbacks): Promise<TurnResult>;
}

/** Built-in tool names denied explicitly (in addition to `tools: []`). */
export const DENIED_BUILTIN_TOOLS = [
  "Bash",
  "BashOutput",
  "KillShell",
  "Read",
  "Write",
  "Edit",
  "MultiEdit",
  "NotebookEdit",
  "Glob",
  "Grep",
  "LS",
  "WebFetch",
  "WebSearch",
  "Task",
  "Agent",
  "TodoWrite",
  "Skill",
  "SlashCommand",
  "ExitPlanMode",
  "ListMcpResourcesTool",
  "ReadMcpResourceTool",
];

export interface SdkAgentOptions {
  systemPrompt: string;
  /**
   * prompts/tier1.md. Legacy mode: appended to the system prompt for
   * escalatable (tier 1) turns. Persistent mode: always part of the one static
   * system prompt (the rule is conditional on `TIER1_MARKER`, turn-envelope.ts).
   */
  escalationPrompt?: string;
  /**
   * The gateway's servers for one query, bound to that query's Core gate
   * (`gateway-sdk.ts` `createGatewaySdkServers`). Built per query:
   * in-process MCP server instances cannot be shared between queries.
   */
  mcpServers: (gate: PermissionCallback) => Record<string, McpServerConfig>;
  /** Working directory of the SDK subprocess (keeps its session files apart). */
  cwd: string;
  maxTurns?: number;
  /** Environment for the subprocess; secrets the model process must not see are removed. */
  env?: NodeJS.ProcessEnv;
  stderr?: (line: string) => void;
}

/** Fixed per persistent query: no per-turn tier, resume or fork (docs/07 §Query options). */
export interface PersistentOptionsRequest {
  /** Initial model (tier 1); other tiers switch with `Query.setModel()`. */
  model: string;
  /** Session id to continue (A4 continuity), if any. */
  resume?: string;
  /** The DeviceAgent's gate dispatcher (to the current attempt's Core gate); fixed for the life of the query. */
  gate: PermissionCallback;
  /** Owned by the DeviceAgent; aborted only on close. */
  abortController: AbortController;
  /** Memory brief (docs/06), appended to the static system prompt when present. */
  memoryBrief?: string;
}

/**
 * Environment for the SDK subprocess: drop device tokens, HA token, agent token,
 * the development Core's Pi link token (SHADOW_DEV_PI_TOKEN, T21.4),
 * the systemd credentials path (T11.2: the CLI and its MCP children must not be
 * pointed at the credstore copy) and empty API keys. Credential secrets never
 * reach process.env (credentials.ts); these names are dropped in case a `.env`
 * or the environment sets them.
 *
 * `CORE_AGENT_SKIP_TURN_SUMMARY=1` (opt-in) sets `CLAUDE_CODE_CLASSIFIER_SUMMARY=0`:
 * the CLI then skips the end-of-turn LLM summary classifier that delays `result`
 * by ~2 to 2.5 s on warm turns (docs/07 §Spike results Q12). The variable is
 * undocumented in the CLI and may change or disappear with an SDK update; the
 * bench is the regression check. Off by default.
 */
export function subprocessEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (k.startsWith("DEVICE_TOKEN_") || k === "HA_CORE_TOKEN" || k === "CORE_AGENT_TOKEN" || k === "SHADOW_DEV_PI_TOKEN" || k === "CREDENTIALS_DIRECTORY") continue;
    if (k === "ANTHROPIC_API_KEY" && !v) continue;
    out[k] = v;
  }
  if (env.CORE_AGENT_SKIP_TURN_SUMMARY === "1") out.CLAUDE_CODE_CLASSIFIER_SUMMARY = "0";
  out.CLAUDE_AGENT_SDK_CLIENT_APP = "shadow-assistant-core/0.1";
  return out;
}

/**
 * Legacy mode (`CORE_AGENT_PERSISTENT=off`, and the one-turn fallback when a
 * DeviceAgent cannot start): a fresh `query()` per turn. `buildPersistentOptions`
 * provides the options of the persistent per-device query (docs/07 §A1).
 */
export class SdkAgentRunner implements AgentRunner {
  constructor(private readonly opts: SdkAgentOptions) {
    // Role dev: `<mirror>/dev/agent` (docs/13 §7.7); the guard refuses a folder elsewhere in the data folder.
    assertDataWrite(opts.cwd);
    mkdirSync(opts.cwd, { recursive: true });
  }

  buildOptions(req: TurnRequest, abortController: AbortController): Options {
    const prompt =
      req.escalatable && this.opts.escalationPrompt
        ? `${this.opts.systemPrompt}\n\n${this.opts.escalationPrompt}`
        : this.opts.systemPrompt;
    let mcpServers = this.opts.mcpServers(req.canUseTool);
    if (req.mcpServerNames) {
      const keep = new Set(req.mcpServerNames);
      mcpServers = Object.fromEntries(Object.entries(mcpServers).filter(([name]) => keep.has(name)));
    }
    return {
      model: req.model,
      // Static per tier (byte-identical every turn) so the API prompt cache hits.
      // `snapshot: false`: a resumed session must get this turn's prompt, not the
      // one recorded when the session started on another tier.
      systemPrompt: { type: "custom", prompt, snapshot: false },
      tools: [],
      disallowedTools: DENIED_BUILTIN_TOOLS,
      settingSources: [],
      strictMcpConfig: true,
      mcpServers,
      canUseTool: gatewayToolGuard(Object.keys(mcpServers)),
      permissionMode: "default",
      includePartialMessages: true,
      abortController,
      resume: req.resume,
      ...(req.resume && req.forkSession ? { forkSession: true } : {}),
      cwd: this.opts.cwd,
      maxTurns: this.opts.maxTurns ?? 12,
      env: this.opts.env ?? subprocessEnv(process.env),
      stderr: this.opts.stderr,
    };
  }

  /** One static system prompt for all tiers (same bytes every turn, so each model keeps its cache prefix). */
  persistentSystemPrompt(memoryBrief?: string): string {
    const parts = [this.opts.systemPrompt];
    if (this.opts.escalationPrompt) parts.push(this.opts.escalationPrompt);
    if (memoryBrief?.trim()) parts.push(memoryBrief.trim());
    return parts.join("\n\n");
  }

  /** Options of a persistent streaming-input query; independent of the tier by design. */
  buildPersistentOptions(p: PersistentOptionsRequest): Omit<Options, "prompt"> {
    const mcpServers = this.opts.mcpServers(p.gate);
    return {
      model: p.model,
      systemPrompt: { type: "custom", prompt: this.persistentSystemPrompt(p.memoryBrief), snapshot: false },
      tools: [],
      disallowedTools: DENIED_BUILTIN_TOOLS,
      settingSources: [],
      strictMcpConfig: true,
      // All enabled services: the tool list stays stable for the whole session;
      // per-tier service limits are enforced by the gate (docs/07 §Tier switching).
      mcpServers,
      canUseTool: gatewayToolGuard(Object.keys(mcpServers)),
      permissionMode: "default",
      includePartialMessages: true,
      abortController: p.abortController,
      ...(p.resume ? { resume: p.resume } : {}),
      cwd: this.opts.cwd,
      // Counts per user message in streaming-input mode (spike Q4).
      maxTurns: this.opts.maxTurns ?? 12,
      env: this.opts.env ?? subprocessEnv(process.env),
      stderr: this.opts.stderr,
    };
  }

  async runTurn(req: TurnRequest, cb: TurnCallbacks): Promise<TurnResult> {
    const abortController = new AbortController();
    const onAbort = () => abortController.abort();
    if (req.signal.aborted) abortController.abort();
    req.signal.addEventListener("abort", onAbort, { once: true });
    const started = Date.now();
    const stream = new TurnStream(cb);
    try {
      // tier1.md is conditional on the marker line, so escalatable turns carry it. req.prompt is
      // already the built envelope (its Core blocks real), so it is only marked, not rebuilt.
      const prompt = req.escalatable && this.opts.escalationPrompt ? withTier1Marker(req.prompt) : req.prompt;
      const q = query({ prompt, options: this.buildOptions(req, abortController) });
      for await (const msg of q) stream.consume(msg);
    } catch (err) {
      if (!req.signal.aborted) stream.fail((err as Error).message || "agent error");
    } finally {
      req.signal.removeEventListener("abort", onAbort);
    }
    // A resumed query's `total_cost_usd` starts from the saved total of the session (docs/07
    // §Spike results), so it is no cost of this turn: left out, as in DeviceAgent (T55).
    return stream.result(Date.now() - started, { resumed: req.resume !== undefined });
  }
}

/** The text of a tool_result block's content: a string, or its text blocks joined (anything else is skipped). */
export function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter(
      (c): c is { type: "text"; text: string } =>
        typeof c === "object" && c !== null && (c as { type?: unknown }).type === "text" && typeof (c as { text?: unknown }).text === "string",
    )
    .map((c) => c.text)
    .join("\n");
}

/** Input tokens of an SDK usage object, cache reads and writes included. */
function inputTotal(usage: unknown): number {
  const u = (usage ?? {}) as Record<string, number | null | undefined>;
  return (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
}

/**
 * Folds the SDK message stream of one turn into client callbacks + a result.
 * Exported for unit tests (fed with synthetic SDK messages).
 */
export class TurnStream {
  private text = "";
  private blockHasText = false;
  private readonly toolNames = new Map<string, string>();
  private sessionId: string | undefined;
  private inputTokens = 0;
  private contextTokens: number | undefined;
  private outputTokens = 0;
  private cacheReadTokens = 0;
  private cacheWriteTokens = 0;
  private readonly tools: string[] = [];
  private costUsd: number | undefined;
  private durationMs: number | undefined;
  private error: string | undefined;
  private errorKind: "login" | undefined;
  private finalText: string | undefined;

  constructor(private readonly cb: TurnCallbacks) {}

  private emit(chunk: string): void {
    if (!chunk) return;
    this.text += chunk;
    this.cb.onDelta(chunk);
  }

  /** Input side of one model call's usage; a message without a model call (synthetic, all zero) is ignored. */
  private noteCallUsage(usage: unknown): void {
    const total = inputTotal(usage);
    if (total > 0) this.contextTokens = total;
  }

  consume(msg: SDKMessage): void {
    if ("session_id" in msg && typeof msg.session_id === "string") this.sessionId = msg.session_id;
    switch (msg.type) {
      case "stream_event": {
        if (msg.parent_tool_use_id) return;
        const ev = msg.event;
        if (ev.type === "message_start") {
          this.noteCallUsage(ev.message.usage);
        } else if (ev.type === "content_block_start") {
          this.blockHasText = false;
        } else if (ev.type === "content_block_delta" && ev.delta.type === "text_delta") {
          // Separate text blocks of consecutive assistant messages (before/after a tool call).
          if (!this.blockHasText && this.text !== "" && !/\s$/.test(this.text)) this.emit("\n");
          this.blockHasText = true;
          this.emit(ev.delta.text);
        }
        return;
      }
      case "assistant": {
        if (msg.parent_tool_use_id) return;
        if (msg.error) {
          this.error = `assistant error: ${msg.error}`;
          // The structured SDK error, never the message text (T20, claude-login.ts).
          if (isLoginError(msg.error)) this.errorKind = "login";
        }
        // Same call as its `message_start`; also covers a stream without partial messages.
        this.noteCallUsage(msg.message.usage);
        for (const block of msg.message.content) {
          if (block.type === "tool_use") {
            this.toolNames.set(block.id, block.name);
            this.tools.push(block.name);
            this.cb.onToolUse?.(block.id, block.name);
          }
        }
        return;
      }
      case "user": {
        if (msg.parent_tool_use_id) return;
        const content = msg.message.content;
        if (!Array.isArray(content)) return;
        for (const block of content) {
          if (typeof block === "object" && block !== null && block.type === "tool_result") {
            const isError = block.is_error === true;
            // The Core classifies and compares the error itself, not the wrapper it was given to the model in (T71).
            const errorText = isError ? withoutExternalTags(toolResultText(block.content)) : undefined;
            this.cb.onToolResult?.(block.tool_use_id, this.toolNames.get(block.tool_use_id), isError, errorText);
          }
        }
        return;
      }
      case "result": {
        const u = msg.usage as unknown as Record<string, number | undefined>;
        this.cacheReadTokens = u.cache_read_input_tokens ?? 0;
        this.cacheWriteTokens = u.cache_creation_input_tokens ?? 0;
        this.inputTokens = inputTotal(u);
        this.outputTokens = u.output_tokens ?? 0;
        this.costUsd = msg.total_cost_usd;
        this.durationMs = msg.duration_ms;
        if (msg.subtype === "success" && !msg.is_error) {
          this.finalText = msg.result;
          // A successful result decides the turn, as in device-agent.ts (settleFromResult: status
          // "ok") and its oneShot: an earlier assistant-message error, also authentication_failed,
          // does not make it a failed or login-rejected turn (T20).
          this.error = undefined;
          this.errorKind = undefined;
        } else {
          const detail = msg.subtype === "success" ? msg.result : (msg.errors ?? []).join("; ");
          this.error = `${msg.subtype}${detail ? `: ${detail}` : ""}`;
        }
        return;
      }
      default:
        return;
    }
  }

  fail(message: string): void {
    this.error ??= message;
  }

  /** Text streamed so far (the DeviceAgent reads it at the visible turn end). */
  get streamedText(): string {
    return this.text;
  }

  /**
   * `fallbackText: false` skips emitting the final `result` text when nothing
   * was streamed (used when the turn already ended visibly, or for a usage-limit
   * message that is reported as an error frame instead). `resumed`: the query
   * continued a saved session, whose cumulative `total_cost_usd` includes its
   * earlier turns, so `costUsd` is left out (the token fields stay exact).
   */
  result(elapsedMs: number, o: { fallbackText?: boolean; resumed?: boolean } = {}): TurnResult {
    // Without partial messages (or if streaming produced nothing) fall back to the final text.
    if (o.fallbackText !== false && this.text === "" && this.finalText) this.emit(this.finalText);
    return {
      text: this.text,
      sessionId: this.sessionId,
      inputTokens: this.inputTokens,
      ...(this.contextTokens !== undefined ? { contextTokens: this.contextTokens } : {}),
      outputTokens: this.outputTokens,
      cacheReadTokens: this.cacheReadTokens,
      cacheWriteTokens: this.cacheWriteTokens,
      tools: [...this.tools],
      durationMs: this.durationMs ?? elapsedMs,
      costUsd: o.resumed ? undefined : this.costUsd,
      error: this.error,
      ...(this.error !== undefined && this.errorKind ? { errorKind: this.errorKind } : {}),
    };
  }
}
