/**
 * T56: the direct MCP client shares the hold-off for a rejected token (T20.1,
 * auth-gate.ts) with the HA health check and WebSocket client.
 */
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { AUTH_HOLD_START_MS, AuthGate } from "../src/auth-gate.js";
import { classifyToolError } from "../src/dev-notes.js";
import { buildHealthTargets, type FetchFn } from "../src/health.js";
import { authRejected, DirectUnavailableError, McpDirectClient } from "../src/mcp-direct.js";
import { parseServices } from "../src/services.js";

const TOKEN = "test-token-not-real";

/**
 * A local HTTP endpoint: `status` answers every request with that status;
 * otherwise a minimal stateless streamable-HTTP MCP server (JSON answers,
 * `initialize` and `tools/call` only; no GET stream).
 */
async function endpoint(o: { status?: number; getStatus?: number } = {}) {
  const seen: Array<string | undefined> = [];
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    seen.push(req.headers.authorization);
    if (o.status !== undefined) {
      req.resume();
      res.writeHead(o.status).end();
      return;
    }
    if (req.method !== "POST") {
      req.resume();
      res.writeHead(o.getStatus ?? 405).end();
      return;
    }
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (c: string) => (body += c));
    req.on("end", () => {
      const msg = JSON.parse(body) as { id?: number; method: string; params?: { protocolVersion?: string } };
      if (msg.id === undefined) {
        res.writeHead(202).end();
        return;
      }
      const result =
        msg.method === "initialize"
          ? { protocolVersion: msg.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } }
          : { content: [{ type: "text", text: "pong" }] };
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  const close = () =>
    new Promise<void>((r) => {
      server.close(() => r());
      server.closeAllConnections();
    });
  return { url, seen, close };
}

function client(url: string, gate: AuthGate | undefined, token = TOKEN, transport: "sse" | "http" = "http") {
  const env = { HA_CORE_TOKEN: token };
  const cfg = parseServices(
    `
services:
  - name: home-assistant
    kind: mcp
    transport: ${transport}
    url: ${url}
    token_env: HA_CORE_TOKEN
    timeout_ms: 3000
`,
    env,
  );
  return { cfg, mcp: new McpDirectClient(cfg.services, env, gate ? { authGates: new Map([["HA_CORE_TOKEN", gate]]) } : {}) };
}

const sig = () => new AbortController().signal;

for (const [transport, status] of [
  ["http", 401],
  ["http", 403],
  ["sse", 401],
] as const) {
  test(`a ${status} over ${transport} closes the gate; held-off calls send no request until one probe after the hold`, async () => {
    const ep = await endpoint({ status });
    const clock = { now: 0 };
    const gate = new AuthGate(() => clock.now);
    const { mcp } = client(ep.url, gate, TOKEN, transport);
    try {
      await assert.rejects(mcp.callTool("home-assistant", "ping", {}, sig()), DirectUnavailableError);
      assert.equal(gate.rejected, true);
      const hits = ep.seen.length;
      assert.ok(hits >= 1);
      for (let i = 0; i < 3; i++) {
        const err = await mcp.callTool("home-assistant", "ping", {}, sig()).then(
          () => assert.fail("must not succeed"),
          (e: unknown) => e as Error,
        );
        assert.ok(err instanceof DirectUnavailableError);
        assert.equal(classifyToolError(err.message, "unreachable"), "forbidden", err.message);
        await assert.rejects(mcp.listTools("home-assistant", sig()), DirectUnavailableError);
      }
      assert.equal(ep.seen.length, hits, "held off: no request, no token");
      clock.now += AUTH_HOLD_START_MS;
      await assert.rejects(mcp.callTool("home-assistant", "ping", {}, sig()), DirectUnavailableError);
      assert.ok(ep.seen.length > hits, "one probe after the hold");
      const afterProbe = ep.seen.length;
      await assert.rejects(mcp.callTool("home-assistant", "ping", {}, sig()), DirectUnavailableError);
      assert.equal(ep.seen.length, afterProbe, "the probe was rejected: held off again");
      assert.equal(gate.waitMs(), 2 * AUTH_HOLD_START_MS, "the hold doubled");
    } finally {
      await mcp.close();
      await ep.close();
    }
  });
}

test("a good handshake tells the gate the token was accepted (listeners hear it); the token is sent trimmed", async () => {
  const ep = await endpoint();
  const clock = { now: 0 };
  const gate = new AuthGate(() => clock.now);
  let accepted = 0;
  gate.onAccepted(() => accepted++);
  gate.rejectedNow();
  const { mcp } = client(ep.url, gate, `  ${TOKEN}\n`);
  try {
    await assert.rejects(mcp.callTool("home-assistant", "ping", {}, sig()), DirectUnavailableError);
    assert.equal(ep.seen.length, 0, "held off before the hold is over");
    clock.now += AUTH_HOLD_START_MS;
    const res = await mcp.callTool("home-assistant", "ping", {}, sig());
    assert.deepEqual(res, { text: "pong", isError: false });
    assert.equal(gate.rejected, false);
    assert.equal(accepted, 1);
    assert.ok(ep.seen.length > 0 && ep.seen.every((h) => h === `Bearer ${TOKEN}`), "trimmed token in every request");
  } finally {
    await mcp.close();
    await ep.close();
  }
});

test("a gate closed by another user of the token (the health check) holds the MCP client off too", async () => {
  const ep = await endpoint();
  const clock = { now: 0 };
  const gate = new AuthGate(() => clock.now);
  const { cfg, mcp } = client(ep.url, gate);
  const fetchFn: FetchFn = async () => new Response(null, { status: 401 });
  const [target] = buildHealthTargets(cfg.services, { HA_CORE_TOKEN: TOKEN }, { fetchFn, authGates: new Map([["HA_CORE_TOKEN", gate]]) });
  try {
    assert.deepEqual(await target!.check!(sig()), { status: "down", detail: "unauthorized" });
    await assert.rejects(mcp.callTool("home-assistant", "ping", {}, sig()), DirectUnavailableError);
    assert.equal(ep.seen.length, 0);
  } finally {
    await mcp.close();
    await ep.close();
  }
});

test("a connection that was up before the token was rejected elsewhere is dropped: no request until the hold is over", async () => {
  const ep = await endpoint();
  const clock = { now: 0 };
  const gate = new AuthGate(() => clock.now);
  const { mcp } = client(ep.url, gate);
  try {
    assert.deepEqual(await mcp.callTool("home-assistant", "ping", {}, sig()), { text: "pong", isError: false });
    const hits = ep.seen.length;
    gate.rejectedNow(); // e.g. the health check or the WebSocket client
    await assert.rejects(mcp.callTool("home-assistant", "ping", {}, sig()), DirectUnavailableError);
    await assert.rejects(mcp.listTools("home-assistant", sig()), DirectUnavailableError);
    assert.equal(ep.seen.length, hits, "the held token is not sent over the old connection");
    clock.now += AUTH_HOLD_START_MS;
    assert.deepEqual(await mcp.callTool("home-assistant", "ping", {}, sig()), { text: "pong", isError: false });
    assert.equal(gate.rejected, false, "the probe went through");
  } finally {
    await mcp.close();
    await ep.close();
  }
});

test("a 401 on the SDK's background GET stream closes the gate and drops the connection", async () => {
  const ep = await endpoint({ getStatus: 401 });
  const clock = { now: 0 };
  const gate = new AuthGate(() => clock.now);
  const { mcp } = client(ep.url, gate);
  try {
    await mcp.callTool("home-assistant", "ping", {}, sig()).catch(() => {});
    const until = Date.now() + 30_000;
    while (!gate.rejected && Date.now() < until) await new Promise((r) => setTimeout(r, 10));
    assert.equal(gate.rejected, true);
    // A call already on the wire when the GET was refused may still arrive (sent before the rejection was known).
    await new Promise((r) => setTimeout(r, 100));
    const hits = ep.seen.length;
    await assert.rejects(mcp.callTool("home-assistant", "ping", {}, sig()), DirectUnavailableError);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(ep.seen.length, hits, "no request, no SDK reconnect with the token");
  } finally {
    await mcp.close();
    await ep.close();
  }
});

test("without a gate for its token_env the client works as before", async () => {
  const ep = await endpoint();
  const { mcp } = client(ep.url, undefined);
  try {
    assert.deepEqual(await mcp.callTool("home-assistant", "ping", {}, sig()), { text: "pong", isError: false });
  } finally {
    await mcp.close();
    await ep.close();
  }
});

test("health check: the token is sent trimmed", async () => {
  let auth: string | null = null;
  const fetchFn: FetchFn = async (_url, init) => {
    auth = new Headers(init?.headers).get("authorization");
    return new Response(null, { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  const env = { HA_CORE_TOKEN: ` ${TOKEN}\r\n` };
  const cfg = parseServices(
    `
services:
  - name: home-assistant
    kind: mcp
    transport: sse
    url: http://ha.invalid/mcp_server/sse
    token_env: HA_CORE_TOKEN
`,
    env,
  );
  const [target] = buildHealthTargets(cfg.services, env, { fetchFn });
  assert.deepEqual(await target!.check!(sig()), { status: "ok" });
  assert.equal(auth, `Bearer ${TOKEN}`);
});

test("authRejected: 401/403 from either transport or a refused SSE POST; nothing else", () => {
  assert.equal(authRejected(new Error("Error POSTing to endpoint (HTTP 401): Unauthorized")), true);
  assert.equal(authRejected(new Error("Error POSTing to endpoint (HTTP 403): Forbidden")), true);
  assert.equal(authRejected(new Error("Error POSTing to endpoint (HTTP 500): oops")), false);
  assert.equal(authRejected(new Error("Error POSTing to endpoint (HTTP 500): upstream said (HTTP 401)")), false, "a body quoting a status");
  assert.equal(authRejected(new Error("ECONNREFUSED")), false);
  assert.equal(authRejected("401"), false);
});

/**
 * A local MCP server over SSE that behaves like HA's: every stream is a session of its own, and a request on
 * a session that never got `initialize` is refused with -32602. `restart()` cuts the streams (HA restarting).
 */
async function sseServer(o: { refuseAll?: boolean } = {}) {
  const sessions = new Map<string, { res: ServerResponse; ready: boolean }>();
  const ran: string[] = [];
  let next = 0;
  let initialized = 0;
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://x");
    if (req.method === "GET") {
      const id = String(++next);
      sessions.set(id, { res, ready: false });
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`retry: 5\nevent: endpoint\ndata: /messages?s=${id}\n\n`);
      return;
    }
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (c: string) => (body += c));
    req.on("end", () => {
      res.writeHead(202).end();
      const s = sessions.get(url.searchParams.get("s") ?? "");
      const msg = JSON.parse(body) as { id?: number; method: string; params?: { protocolVersion?: string; name?: string } };
      if (!s || msg.id === undefined) return;
      let answer: Record<string, unknown>;
      if (msg.method === "initialize") {
        s.ready = true;
        initialized++;
        answer = { result: { protocolVersion: msg.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } } };
      } else if (!s.ready || o.refuseAll) answer = { error: { code: -32602, message: "Invalid request parameters", data: "" } };
      else if (msg.method === "tools/list") answer = { result: { tools: [{ name: "ping", inputSchema: { type: "object" } }] } };
      else if (msg.params?.name === "bad") answer = { error: { code: -32602, message: "Unknown tool: bad" } };
      else {
        ran.push(String(msg.params?.name));
        answer = { result: { content: [{ type: "text", text: "pong" }] } };
      }
      s.res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, ...answer })}\n\n`);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/sse`,
    ran,
    streams: () => next,
    initialized: () => initialized,
    /** Cuts every stream and waits until the client's SDK opened one again by itself. */
    async restart() {
      const before = next;
      for (const s of sessions.values()) s.res.end();
      sessions.clear();
      for (let i = 0; next === before && i < 300; i++) await new Promise((r) => setTimeout(r, 10));
      assert.equal(next, before + 1, "the SDK reopened the stream");
      await new Promise((r) => setTimeout(r, 30)); // the endpoint event reaches the client
    },
    close: () =>
      new Promise<void>((r) => {
        server.close(() => r());
        server.closeAllConnections();
      }),
  };
}

test("after a restart of the service the stream comes back without `initialize`: call and list reconnect, the tool runs once", async () => {
  const srv = await sseServer();
  const { mcp } = client(srv.url, undefined, TOKEN, "sse");
  try {
    assert.equal((await mcp.callTool("home-assistant", "ping", {}, sig())).text, "pong");
    await srv.restart();
    assert.deepEqual(await mcp.callTool("home-assistant", "ping", {}, sig()), { text: "pong", isError: false });
    assert.deepEqual(srv.ran, ["ping", "ping"], "refused before it ran, then run once");
    assert.equal(srv.initialized(), 2);
    await srv.restart();
    assert.deepEqual((await mcp.listTools("home-assistant", sig())).tools.map((t) => t.name), ["ping"]);
    assert.equal(srv.initialized(), 3);
  } finally {
    await mcp.close();
    await srv.close();
  }
});

test("a service that keeps refusing is asked once more only; another -32602 stays a tool error on the same connection", async () => {
  const srv = await sseServer({ refuseAll: true });
  const { mcp } = client(srv.url, undefined, TOKEN, "sse");
  try {
    const r = await mcp.callTool("home-assistant", "ping", {}, sig());
    assert.equal(r.protocolError, true);
    assert.equal(srv.streams(), 2, "one new connection, no loop");
    await assert.rejects(mcp.listTools("home-assistant", sig()), DirectUnavailableError);
    assert.equal(srv.streams(), 3);
  } finally {
    await mcp.close();
    await srv.close();
  }
  const ok = await sseServer();
  const c = client(ok.url, undefined, TOKEN, "sse").mcp;
  try {
    const r = await c.callTool("home-assistant", "bad", {}, sig());
    assert.equal(r.protocolError, true);
    assert.equal(ok.streams(), 1);
  } finally {
    await c.close();
    await ok.close();
  }
});
