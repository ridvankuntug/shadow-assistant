/**
 * Options of the one-shot background model calls (memory extraction and
 * lifecycle summaries; docs/06): no tools, no MCP, nothing from ~/.claude, no
 * persisted session, one turn. Kept out of index.ts (which starts the Core on
 * import) so the lock-down can be tested (docs/08 §T7.w.6).
 *
 * `buildWebSearchOptions` is the one exception to "no tools": the quarantined
 * sub-query of the `web_search` tool (T43.3, docs/16 D8) gets the built-in
 * `WebSearch` and nothing else. The live session keeps `WebSearch` and
 * `WebFetch` denied (agent.ts `DENIED_BUILTIN_TOOLS`).
 */
import type { CanUseTool, Options } from "@anthropic-ai/claude-agent-sdk";
import { DENIED_BUILTIN_TOOLS } from "./agent.js";

export function buildOneShotOptions(
  cwd: string,
  env: NodeJS.ProcessEnv,
): (p: { model: string; system?: string; abortController: AbortController }) => Omit<Options, "prompt"> {
  return (p) => ({
    model: p.model,
    ...(p.system !== undefined ? { systemPrompt: { type: "custom", prompt: p.system, snapshot: false } } : {}),
    tools: [],
    disallowedTools: DENIED_BUILTIN_TOOLS,
    settingSources: [],
    strictMcpConfig: true,
    mcpServers: {},
    permissionMode: "default",
    canUseTool: async () => ({ behavior: "deny", message: "No tools in background calls." }),
    abortController: p.abortController,
    persistSession: false,
    cwd,
    maxTurns: 1,
    env,
  });
}

/** The only built-in tool of the web search sub-query. */
export const WEB_SEARCH_BUILTIN = "WebSearch";

/** Turns of the web search sub-query: search (at most twice), then answer. */
export const WEB_SEARCH_MAX_TURNS = 3;

/**
 * `canUseTool` of the web search sub-query: `WebSearch` passes at most `maxSearches` times (a model
 * can ask for several searches in one message, and `maxTurns` limits turns, not searches),
 * everything else is denied.
 */
export function webSearchOnlyGuard(maxSearches: number): CanUseTool {
  let allowed = 0;
  return async (toolName, input) => {
    if (toolName !== WEB_SEARCH_BUILTIN) return { behavior: "deny", message: "Only web search is allowed here." };
    if (allowed >= maxSearches) return { behavior: "deny", message: "No more searches: answer from the results you have." };
    allowed += 1;
    return { behavior: "allow", updatedInput: input };
  };
}

/**
 * Options of the quarantined web search sub-query (docs/16 D8): `tools` is only
 * `WebSearch` (so `WebFetch` and every other built-in stay out of the model's
 * context), the deny list is the usual one minus `WebSearch`, no MCP servers
 * (the sub-query never sees a Core tool), nothing from ~/.claude, no persisted
 * session, `WEB_SEARCH_MAX_TURNS` turns, at most `maxSearches` searches (the guard).
 */
export function buildWebSearchOptions(
  cwd: string,
  env: NodeJS.ProcessEnv,
): (p: { model: string; system: string; maxSearches: number; abortController: AbortController }) => Omit<Options, "prompt"> {
  return (p) => ({
    model: p.model,
    systemPrompt: { type: "custom", prompt: p.system, snapshot: false },
    tools: [WEB_SEARCH_BUILTIN],
    disallowedTools: DENIED_BUILTIN_TOOLS.filter((t) => t !== WEB_SEARCH_BUILTIN),
    settingSources: [],
    strictMcpConfig: true,
    mcpServers: {},
    permissionMode: "default",
    canUseTool: webSearchOnlyGuard(p.maxSearches),
    abortController: p.abortController,
    persistSession: false,
    cwd,
    maxTurns: WEB_SEARCH_MAX_TURNS,
    env,
  });
}
