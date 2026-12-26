/**
 * Direct MCP client for tier 0: calls a service's MCP tools without a model.
 *
 * Uses the official MCP TypeScript SDK against the same endpoint the Agent SDK
 * uses (services.yaml `url`, e.g. `${HA_URL}/mcp_server/sse`, bearer token from
 * `token_env`). HA's `/api/mcp` streamable-HTTP endpoint is not used. One
 * connection per service is opened lazily and reused; any transport failure
 * drops it so the next call reconnects. Tokens are only placed in request
 * headers, never logged.
 *
 * When HA restarts, the SDK's EventSource reopens the SSE stream by itself, but
 * the new session never gets `initialize`, and HA refuses every request on it
 * (`sessionLost`) while its health check is fine. Such a connection is dropped
 * and the request sent once more on a new one: it was refused before any tool
 * ran, so nothing can run twice.
 *
 * With `authGates` (T20.1, keyed by `token_env`) a rejected token is held off
 * here too: HA counts every rejected credential as a failed login (`ip_ban`),
 * so while the gate holds the token no connection is opened; a 401/403 tells
 * the gate, a finished handshake tells it the token was accepted.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport, SseError } from "@modelcontextprotocol/sdk/client/sse.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ErrorCode, McpError, ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import type { AuthGate } from "./auth-gate.js";
import type { ServiceDef } from "./services.js";

export const DEFAULT_DIRECT_TIMEOUT_MS = 15_000;
const MAX_LIST_PAGES = 20;

/**
 * The MCP Python SDK's answer (HA) to a request on a session without `initialize`. It sends the same for a
 * request that does not fit the protocol, which this SDK does not build; a tool's own complaint about its
 * arguments has another text.
 */
function sessionLost(err: unknown): boolean {
  return err instanceof McpError && err.code === ErrorCode.InvalidParams && /\bInvalid request parameters$/.test(err.message);
}

export interface DirectToolResult {
  /** Text content of the tool result (text parts joined by newlines). */
  text: string;
  isError: boolean;
  /**
   * The service answered with a JSON-RPC error (unknown tool, invalid params…)
   * instead of a tool result; `text` is then the protocol error message, which
   * the gateway logs but does not pass to the model.
   */
  protocolError?: boolean;
}

/** What the session needs for tier 0; mocked in tests. */
export interface DirectToolClient {
  /** Throws DirectUnavailableError when the service cannot be reached. */
  callTool(service: string, tool: string, args: Record<string, unknown>, signal: AbortSignal): Promise<DirectToolResult>;
  close?(): Promise<void>;
}

/** One tool as the service lists it (MCP `tools/list`); the gateway mirrors it unchanged. */
export interface RemoteToolDef {
  name: string;
  description?: string;
  /** JSON Schema of the arguments, as the service sent it. */
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, unknown>;
}

export interface RemoteToolList {
  tools: RemoteToolDef[];
  /** The server's `initialize` instructions (HA sends its Assist prompt here). */
  instructions?: string;
}

/** What the MCP gateway needs from a remote service: list + call over one shared connection. */
export interface RemoteMcpClient extends DirectToolClient {
  /** Throws DirectUnavailableError when the service cannot be reached or refuses the listing. */
  listTools(service: string, signal: AbortSignal): Promise<RemoteToolList>;
  /** Called with the service name when it sends `notifications/tools/list_changed`. Returns the unsubscribe function. */
  onToolListChanged?(listener: (service: string) => void): () => void;
}

export class DirectUnavailableError extends Error {
  constructor(
    readonly service: string,
    message: string,
  ) {
    super(message);
    this.name = "DirectUnavailableError";
  }
}

interface Endpoint {
  url: string;
  transport: "sse" | "http";
  token?: string;
  timeoutMs: number;
  gate?: AuthGate;
}

export class McpDirectClient implements RemoteMcpClient {
  private readonly endpoints = new Map<string, Endpoint>();
  private readonly clients = new Map<string, Promise<Client>>();
  /** Connections whose handshake finished (an in-flight one is not in here). */
  private readonly established = new WeakSet<Promise<Client>>();
  private readonly listChangedListeners = new Set<(service: string) => void>();

  constructor(services: readonly ServiceDef[], env: NodeJS.ProcessEnv, opts: { authGates?: ReadonlyMap<string, AuthGate> } = {}) {
    for (const s of services) {
      if (s.kind !== "mcp" || !s.enabled || !s.url) continue;
      const gate = s.tokenEnv ? opts.authGates?.get(s.tokenEnv) : undefined;
      this.endpoints.set(s.name, {
        url: s.url,
        transport: s.transport ?? "sse",
        token: s.tokenEnv ? env[s.tokenEnv]?.trim() || undefined : undefined,
        timeoutMs: s.timeoutMs ?? DEFAULT_DIRECT_TIMEOUT_MS,
        ...(gate ? { gate } : {}),
      });
    }
  }

  /**
   * Shared connection per service (not tied to one turn). The whole handshake —
   * SSE GET, `endpoint` event and `initialize` — is bounded by the service
   * timeout; on failure the transport is closed so no EventSource keeps
   * reconnecting in the background.
   *
   * A connection that was up before its token was rejected (by any user of the
   * gate) sends the token with every request: it is dropped, and the new one
   * goes through the gate. An in-flight handshake is still shared.
   */
  private connect(service: string, ep: Endpoint): Promise<Client> {
    const existing = this.clients.get(service);
    if (existing && !(ep.gate?.rejected && this.established.has(existing))) return existing;
    if (existing) this.drop(service, existing);
    const p: Promise<Client> = (async () => {
      // A held-off token is not sent at all (no connection); once the hold is over one caller probes.
      if (ep.gate && !ep.gate.tryAttempt()) throw new Error("token rejected earlier (HTTP 401/403); held off");
      // The SDK sends requestInit headers on the SSE GET and on every POST.
      const requestInit: RequestInit = { headers: ep.token ?{ Authorization: `Bearer ${ep.token}` } : {} };
      const url = new URL(ep.url);
      const transport =
        ep.transport === "http" ? new StreamableHTTPClientTransport(url, { requestInit }) : new SSEClientTransport(url, { requestInit });
      const client = new Client({ name: "shadow-assistant-core", version: "0.1" });
      client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
        for (const l of [...this.listChangedListeners]) {
          try {
            l(service);
          } catch {
            // a listener must not break the connection
          }
        }
      });
      client.onclose = () => {
        if (this.clients.get(service) === p) this.clients.delete(service);
      };
      // Rejections outside a call (the SDK reopening its SSE / GET stream in the background): the gate
      // closes and the connection is dropped, which also stops the SDK's own reconnecting with the token.
      client.onerror = (err) => {
        if (!authRejected(err)) return;
        ep.gate?.rejectedNow();
        this.drop(service, p);
      };
      try {
        await untilAborted(client.connect(transport, { timeout: ep.timeoutMs }), AbortSignal.timeout(ep.timeoutMs));
      } catch (err) {
        if (authRejected(err)) ep.gate?.rejectedNow();
        await transport.close().catch(() => {});
        throw err;
      }
      // The SSE GET and `initialize` went through with the token.
      ep.gate?.accepted();
      return client;
    })();
    this.clients.set(service, p);
    p.then(
      () => this.established.add(p),
      () => this.drop(service, p),
    );
    return p;
  }

  /** Forgets (and closes) a connection, but only if it is still the current one. */
  private drop(service: string, p: Promise<Client>): void {
    if (this.clients.get(service) !== p) return;
    this.clients.delete(service);
    void p.then((c) => c.close()).catch(() => {});
  }

  callTool(service: string, tool: string, args: Record<string, unknown>, signal: AbortSignal): Promise<DirectToolResult> {
    return this.callOn(service, tool, args, signal, true);
  }

  private async callOn(service: string, tool: string, args: Record<string, unknown>, signal: AbortSignal, retry: boolean): Promise<DirectToolResult> {
    const ep = this.endpoints.get(service);
    if (!ep) throw new DirectUnavailableError(service, `service '${service}' is not an enabled MCP service`);
    const p = this.connect(service, ep);
    let client: Client;
    try {
      // The caller may give up waiting (cancel) without tearing down the shared handshake.
      client = await untilAborted(p, signal);
    } catch (err) {
      if (signal.aborted) throw err;
      throw new DirectUnavailableError(service, `connect failed: ${(err as Error).message}`);
    }
    try {
      const res = await client.callTool({ name: tool, arguments: args }, undefined, { signal, timeout: ep.timeoutMs });
      const content = Array.isArray(res.content) ? (res.content as Array<{ type?: string; text?: unknown }>) : [];
      const text = content
        .filter((c) => c.type === "text" && typeof c.text === "string")
        .map((c) => c.text as string)
        .join("\n");
      return { text, isError: res.isError === true };
    } catch (err) {
      // A cancelled call is not a connection problem: the SDK already told the server; keep the connection.
      if (signal.aborted) throw err;
      if (sessionLost(err) && retry) {
        this.drop(service, p);
        return this.callOn(service, tool, args, signal, false);
      }
      // A JSON-RPC error from a reachable server (unknown tool, bad arguments) is a tool error.
      if (err instanceof McpError && err.code !== ErrorCode.RequestTimeout && err.code !== ErrorCode.ConnectionClosed) {
        return { text: err.message, isError: true, protocolError: true };
      }
      // Transport/timeout problems: drop this connection so the next call reconnects.
      if (authRejected(err)) ep.gate?.rejectedNow();
      this.drop(service, p);
      throw new DirectUnavailableError(service, `call failed: ${(err as Error).message}`);
    }
  }

  /**
   * The service's tool list (all pages) over the same shared connection tier 0
   * uses, so the gateway opens no second SSE stream. Every failure is reported
   * as DirectUnavailableError; a transport failure also drops the connection.
   */
  listTools(service: string, signal: AbortSignal): Promise<RemoteToolList> {
    return this.listOn(service, signal, true);
  }

  private async listOn(service: string, signal: AbortSignal, retry: boolean): Promise<RemoteToolList> {
    const ep = this.endpoints.get(service);
    if (!ep) throw new DirectUnavailableError(service, `service '${service}' is not an enabled MCP service`);
    const p = this.connect(service, ep);
    let client: Client;
    try {
      client = await untilAborted(p, signal);
    } catch (err) {
      if (signal.aborted) throw err;
      throw new DirectUnavailableError(service, `connect failed: ${(err as Error).message}`);
    }
    try {
      const tools: RemoteToolDef[] = [];
      let cursor: string | undefined;
      // Bounded paging: a server that keeps returning cursors cannot loop forever.
      for (let page = 0; page < MAX_LIST_PAGES; page++) {
        const res = await client.listTools(cursor ? { cursor } : undefined, { signal, timeout: ep.timeoutMs });
        for (const t of res.tools) {
          tools.push({
            name: t.name,
            ...(t.description !== undefined ? { description: t.description } : {}),
            inputSchema: t.inputSchema as Record<string, unknown>,
            ...(t.annotations ? { annotations: t.annotations as Record<string, unknown> } : {}),
          });
        }
        cursor = res.nextCursor;
        if (!cursor) break;
      }
      const instructions = client.getInstructions();
      return { tools, ...(instructions ? { instructions } : {}) };
    } catch (err) {
      if (signal.aborted) throw err;
      if (sessionLost(err) && retry) {
        this.drop(service, p);
        return this.listOn(service, signal, false);
      }
      const serverError = err instanceof McpError && err.code !== ErrorCode.RequestTimeout && err.code !== ErrorCode.ConnectionClosed;
      if (!serverError) {
        if (authRejected(err)) ep.gate?.rejectedNow();
        this.drop(service, p);
      }
      throw new DirectUnavailableError(service, `list failed: ${(err as Error).message}`);
    }
  }

  onToolListChanged(listener: (service: string) => void): () => void {
    this.listChangedListeners.add(listener);
    return () => this.listChangedListeners.delete(listener);
  }

  async close(): Promise<void> {
    const all = [...this.clients.values()];
    this.clients.clear();
    await Promise.all(all.map((p) => p.then((c) => c.close()).catch(() => {})));
  }
}

/**
 * Did the server refuse the credential? The SDK reports it as SseError /
 * StreamableHTTPError with the HTTP status as `code`, and a refused SSE POST
 * only in the message ("Error POSTing to endpoint (HTTP 401): …").
 */
export function authRejected(err: unknown): boolean {
  if (err instanceof SseError || err instanceof StreamableHTTPError) return err.code === 401 || err.code === 403;
  // Only the SDK's own prefix: a response body quoting "(HTTP 401)" in a 500 must not close the gate.
  return err instanceof Error && /^Error POSTing to endpoint \(HTTP 40[13]\):/.test(err.message);
}

/** Rejects with the signal's reason as soon as it aborts; otherwise settles like `promise`. */
export function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}
