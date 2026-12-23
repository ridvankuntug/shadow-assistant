/**
 * `agent://<service>` base URLs (docs/13 §5.2, T15.2): a fetch function that sends
 * requests to the PC's speech services through the agent channel's forwarder. The
 * speech clients (speech.ts) and the health checks (health.ts) take it as their
 * `fetchFn` and stay unaware of the way; every other URL goes to the normal fetch.
 *
 * Only what the forwarder carries is passed on: method, path with query,
 * Content-Type and body. Bodies are never logged.
 */
import type { AgentHttpRequest, AgentHttpResult } from "./agent-channel.js";

export const AGENT_URL_PREFIX = "agent://";
/** The services an `agent://` URL may name; the PC service has its own allow-list. */
export const AGENT_HTTP_SERVICES: readonly string[] = ["whisper-svc", "tts-svc"];
/** Forwarded `timeoutMs` for a service without `timeout_ms`. */
const DEFAULT_TIMEOUT_MS = 60_000;

/** The part of AgentChannel used here. */
export interface AgentHttpSender {
  http(req: AgentHttpRequest, signal?: AbortSignal): Promise<AgentHttpResult>;
}

/**
 * Whether the Core can speak now (T80.1): tts-svc's voice list answers. `voices` caches it, so
 * with an `agent://` URL the cached list does not count once the PC is gone.
 */
export async function coreSpeechReady(
  viaAgent: boolean,
  channel: { httpAvailable(): boolean } | undefined,
  voices: () => Promise<unknown>,
): Promise<boolean> {
  if (viaAgent && channel?.httpAvailable() !== true) return false;
  return voices().then(() => true, () => false);
}

/**
 * `channel` is read per request (the channel is built after the clients); without
 * one, or while the PC is off or in development mode, the request fails at once
 * like an unreachable host. `timeoutMs`: the service's `timeout_ms` in
 * services.yaml, the bound of the local request on the PC; the caller's signal
 * may end it earlier.
 */
export function agentAwareFetch(
  channel: () => AgentHttpSender | undefined,
  opts: { timeoutMs?: (service: string) => number | undefined; fetchFn?: typeof fetch } = {},
): typeof fetch {
  const fetchFn = opts.fetchFn ?? fetch;
  return async (input, init) => {
    if (typeof input !== "string" || !input.startsWith(AGENT_URL_PREFIX)) return fetchFn(input, init);
    const { hostname: service, pathname, search } = new URL(input);
    const contentType = new Headers(init?.headers).get("content-type");
    const body = init?.body;
    if (body !== undefined && body !== null && typeof body !== "string" && !(body instanceof Uint8Array)) {
      throw new TypeError("agent fetch: only string and byte bodies are supported");
    }
    const signal = init?.signal ?? undefined;
    const result: AgentHttpResult = (await channel()?.http(
      {
        service,
        method: init?.method ?? "GET",
        path: `${pathname}${search}`,
        ...(contentType !== null ? { contentType } : {}),
        ...(body !== undefined && body !== null ? { body: typeof body === "string" ? Buffer.from(body, "utf8") : body } : {}),
        timeoutMs: opts.timeoutMs?.(service) ?? DEFAULT_TIMEOUT_MS,
      },
      signal,
    )) ?? { ok: false, error: "unavailable" };
    if (!result.ok) {
      if (result.error === "aborted") throw signal?.reason ?? new DOMException("aborted", "AbortError");
      if (result.error === "timeout") throw new DOMException("the local request on the PC timed out", "TimeoutError");
      throw new TypeError(`agent fetch failed: ${result.error}`);
    }
    // A Response with one of these statuses must not have a body.
    const empty = result.status === 204 || result.status === 205 || result.status === 304;
    return new Response(empty ? null : new Uint8Array(result.body), {
      status: result.status,
      ...(result.contentType !== undefined ? { headers: { "Content-Type": result.contentType } } : {}),
    });
  };
}
