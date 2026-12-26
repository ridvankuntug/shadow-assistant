import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { WebSocket } from "ws";
import { loadDeviceTokens } from "../src/auth.js";
import { AUTH_HOLD_START_MS, AuthGate } from "../src/auth-gate.js";
import {
  buildHealthTargets,
  type FetchFn,
  followPcState,
  HealthMonitor,
  httpHealthCheck,
  mcpHealthCheck,
  publicServiceHealth,
  safeDetail,
  type CheckResult,
  type HealthTarget,
} from "../src/health.js";
import { PcStateTracker, type PcStateName } from "../src/pc-state.js";
import type { ServerFrame, ServiceHealth } from "../src/protocol.js";
import { createCoreServer, isLoopbackAddress } from "../src/server.js";
import { parseServices } from "../src/services.js";
import type { Session } from "../src/session.js";

const quiet = { info: () => {}, warn: () => {} };
const TOKEN = "browser-token-0123456789abcdef";
const HA_TOKEN = "ha-token-for-tests-only";

// ------------------------------------------------------------------ local fake services

type Handler = (req: IncomingMessage, res: ServerResponse) => void;
let fake: Server;
let base: string;
const routes = new Map<string, Handler>();
const seenAuth: string[] = [];
/** Responses held open (SSE streams, slow handlers); ended in after(). */
const open = new Set<ServerResponse>();

before(async () => {
  fake = createServer((req, res) => {
    const h = routes.get((req.url ?? "/").split("?")[0] ?? "/");
    if (h) h(req, res);
    else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((r) => fake.listen(0, "127.0.0.1", () => r()));
  const addr = fake.address();
  base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;

  const json = (status: number, body: unknown): Handler => (_req, res) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  };
  routes.set("/ok/health", json(200, { status: "ok", model: "x" }));
  routes.set("/loading/health", json(503, { status: "loading" }));
  routes.set("/idle/health", json(200, { status: "idle", model: "x" }));
  routes.set("/weird/health", json(200, { status: "degraded" }));
  routes.set("/error/health", json(503, { status: "error" }));
  routes.set("/boom/health", json(500, { oops: true }));
  routes.set("/slow/health", (_req, res) => {
    open.add(res); // never answers
  });
  routes.set("/mcp_server/sse", (req, res) => {
    seenAuth.push(req.headers.authorization ?? "");
    if (req.headers.authorization !== `Bearer ${HA_TOKEN}`) {
      res.writeHead(401);
      res.end();
      return;
    }
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
    res.write("event: endpoint\ndata: /mcp_server/messages/abc\n\n");
    open.add(res);
    req.on("close", () => open.delete(res));
  });
  routes.set("/html", (_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end("<html></html>");
  });
});

after(async () => {
  for (const r of open) r.destroy();
  fake.closeAllConnections();
  await new Promise<void>((r) => fake.close(() => r()));
});

const sig = () => AbortSignal.timeout(2000);

// ------------------------------------------------------------------ checks

test("http check: ok / loading / error / other status", async () => {
  assert.deepEqual(await httpHealthCheck(`${base}/ok/health`)(sig()), { status: "ok" });
  assert.deepEqual(await httpHealthCheck(`${base}/loading/health`)(sig()), { status: "loading" });
  assert.deepEqual(await httpHealthCheck(`${base}/error/health`)(sig()), { status: "down", detail: "error" });
  assert.deepEqual(await httpHealthCheck(`${base}/boom/health`)(sig()), { status: "down", detail: "http_500" });
  assert.deepEqual(await httpHealthCheck(`${base}/missing/health`)(sig()), { status: "down", detail: "http_404" });
});

test("http check: 200 idle (model unloaded) is ok with detail idle; other 200 statuses stay down", async () => {
  assert.deepEqual(await httpHealthCheck(`${base}/idle/health`)(sig()), { status: "ok", detail: "idle" });
  assert.deepEqual(await httpHealthCheck(`${base}/weird/health`)(sig()), { status: "down", detail: "error" });
  assert.equal(safeDetail("idle"), "idle");
});

test("mcp sse check: handshake with token ok, wrong token unauthorized, wrong content-type down", async () => {
  assert.deepEqual(await mcpHealthCheck(`${base}/mcp_server/sse`, "sse", HA_TOKEN)(sig()), { status: "ok" });
  assert.ok(seenAuth.includes(`Bearer ${HA_TOKEN}`));
  assert.deepEqual(await mcpHealthCheck(`${base}/mcp_server/sse`, "sse", "wrong")(sig()), {
    status: "down",
    detail: "unauthorized",
  });
  assert.deepEqual(await mcpHealthCheck(`${base}/html`, "sse", HA_TOKEN)(sig()), { status: "down", detail: "bad_response" });
  assert.deepEqual(await mcpHealthCheck(`${base}/nope`, "sse", HA_TOKEN)(sig()), { status: "down", detail: "http_404" });
  // Streamable HTTP: a refused GET still proves the server is there.
  assert.deepEqual(await mcpHealthCheck(`${base}/html`, "http", HA_TOKEN)(sig()), { status: "ok" });
  assert.deepEqual(await mcpHealthCheck(`${base}/boom/health`, "http", HA_TOKEN)(sig()), { status: "down", detail: "http_500" });
});

test("mcp check with a gate (T20.1): a rejected token is not sent again until the hold ends; ok accepts it", async () => {
  const clock = { now: 0 };
  const gate = new AuthGate(() => clock.now);
  let calls = 0;
  let status = 401;
  const fetchFn: FetchFn = async () => {
    calls++;
    return status === 200 ? new Response("", { status, headers: { "Content-Type": "text/event-stream" } }) : new Response(null, { status });
  };
  const check = mcpHealthCheck("http://ha.invalid/mcp_server/sse", "sse", "wrong", fetchFn, gate);
  assert.deepEqual(await check(sig()), { status: "down", detail: "unauthorized" });
  assert.equal(calls, 1);
  assert.equal(gate.rejected, true);
  // Every round during the hold: the same answer, no request.
  for (let i = 0; i < 5; i++) {
    clock.now += 30_000;
    assert.deepEqual(await check(sig()), { status: "down", detail: "unauthorized" });
  }
  assert.equal(calls, 1, "no request while held off");
  // Hold over: one probe; 403 (e.g. HA's ip_ban) counts as a rejection too.
  clock.now = AUTH_HOLD_START_MS;
  status = 403;
  assert.deepEqual(await check(sig()), { status: "down", detail: "unauthorized" });
  assert.equal(calls, 2);
  assert.equal(gate.waitMs(), 2 * AUTH_HOLD_START_MS);
  // A 404 / 503 (before HA's auth check) neither accepts nor rejects.
  clock.now += 2 * AUTH_HOLD_START_MS;
  status = 503;
  assert.deepEqual(await check(sig()), { status: "down", detail: "http_503" });
  assert.equal(gate.rejected, true);
  assert.deepEqual(await check(sig()), { status: "down", detail: "unauthorized" }, "held off again after the probe");
  assert.equal(calls, 3);
  // Accepted elsewhere (the HA WebSocket client): the next round sends the token; ok keeps it accepted.
  gate.accepted();
  status = 200;
  assert.deepEqual(await check(sig()), { status: "ok" });
  assert.equal(calls, 4);
  assert.equal(gate.rejected, false);
});

test("mcp check: a good handshake ends a hold set by another user of the gate", async () => {
  const clock = { now: 0 };
  const g = new AuthGate(() => clock.now);
  g.rejectedNow(); // e.g. the WebSocket client got auth_invalid
  clock.now = AUTH_HOLD_START_MS; // the hold is over: this check gets the probe
  let accepted = 0;
  g.onAccepted(() => accepted++);
  assert.deepEqual(await mcpHealthCheck(`${base}/mcp_server/sse`, "sse", HA_TOKEN, fetch, g)(sig()), { status: "ok" });
  assert.equal(g.rejected, false);
  assert.equal(accepted, 1, "listeners (the WebSocket client) are told");
});

test("monitor + gate (T20.1): the HA entry stays down / unauthorized (never unknown) while held off, one request in all", async () => {
  const clock = { now: 0 };
  const gate = new AuthGate(() => clock.now);
  let calls = 0;
  const fetchFn: FetchFn = async () => {
    calls++;
    return new Response(null, { status: 401 });
  };
  const cfg = parseServices(
    `
services:
  - name: home-assistant
    kind: mcp
    transport: sse
    url: http://ha.invalid/mcp_server/sse
    token_env: HA_CORE_TOKEN
`,
    { HA_CORE_TOKEN: "wrong" },
  );
  const targets = buildHealthTargets(cfg.services, { HA_CORE_TOKEN: "wrong" }, { fetchFn, authGates: new Map([["HA_CORE_TOKEN", gate]]) });
  const m = new HealthMonitor(targets, { timeoutMs: 1000 });
  try {
    for (let i = 0; i < 10; i++) {
      await m.checkNow();
      clock.now += 30_000;
      assert.deepEqual(
        m.snapshot()?.map((s) => [s.name, s.status, s.detail]),
        [["home-assistant", "down", "unauthorized"]],
      );
    }
    assert.equal(calls, 1, "10 rounds, one rejected request");
    assert.deepEqual(publicServiceHealth(cfg.services, m.snapshot()), [
      { name: "home-assistant", enabled: true, status: "down", detail: "unauthorized" },
    ]);
  } finally {
    await m.close();
  }

  // Without a shared gate each MCP target still gets one of its own.
  let own = 0;
  const ownFetch: FetchFn = async () => {
    own++;
    return new Response(null, { status: 401 });
  };
  const m2 = new HealthMonitor(buildHealthTargets(cfg.services, { HA_CORE_TOKEN: "wrong" }, { fetchFn: ownFetch }), { timeoutMs: 1000 });
  try {
    await m2.checkNow();
    await m2.checkNow();
    await m2.checkNow();
    assert.equal(own, 1);
  } finally {
    await m2.close();
  }
});

test("buildHealthTargets: disabled services, http/mcp/vault checks, no URL or token in results", async () => {
  const vault = mkdtempSync(join(tmpdir(), "shadow-health-"));
  try {
    const yaml = `
services:
  - name: home-assistant
    kind: mcp
    transport: sse
    url: \${HA_URL}/mcp_server/sse
    token_env: HA_CORE_TOKEN
  - name: missing-svc
    kind: http
    url: \${MISSING_URL}
    health: /health
  - name: off-svc
    kind: http
    url: http://127.0.0.1:1
    health: /health
    enabled: false
  - name: whisper-svc
    kind: http
    url: ${base}/ok
    health: /health
  - name: shadow-vault
    kind: vault
`;
    const cfg = parseServices(yaml, { HA_URL: base, HA_CORE_TOKEN: HA_TOKEN });
    const targets = buildHealthTargets(cfg.services, { HA_CORE_TOKEN: HA_TOKEN }, { vaultDir: vault });
    const m = new HealthMonitor(targets, { timeoutMs: 1000 });
    await m.checkNow();
    const items = m.snapshot() ?? [];
    await m.close();
    assert.deepEqual(
      items.map((i) => [i.name, i.status, i.detail]),
      [
        ["home-assistant", "ok", undefined],
        ["missing-svc", "disabled", "not_configured"],
        ["off-svc", "disabled", "off"],
        ["whisper-svc", "ok", undefined],
        ["shadow-vault", "ok", undefined],
      ],
    );
    assert.ok(items.every((i) => typeof i.checkedAt === "number" && i.checkedAt > 0));
    const text = JSON.stringify(items);
    assert.ok(!text.includes(HA_TOKEN) && !text.includes("127.0.0.1"), "no token or address in the snapshot");

    // Vault folder disappears → down.
    rmSync(vault, { recursive: true, force: true });
    const m2 = new HealthMonitor(buildHealthTargets(cfg.services, {}, { vaultDir: vault }), { timeoutMs: 1000 });
    await m2.checkNow();
    assert.deepEqual(m2.snapshot()?.find((i) => i.name === "shadow-vault")?.detail, "not_found");
    // Without the token the HA handshake is refused.
    assert.deepEqual(m2.snapshot()?.find((i) => i.name === "home-assistant")?.detail, "unauthorized");
    await m2.close();
  } finally {
    rmSync(vault, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------ monitor

test("monitor: timeout and unreachable become down without leaking the error text", async () => {
  const targets: HealthTarget[] = [
    { name: "slow-svc", check: httpHealthCheck(`${base}/slow/health`) },
    { name: "dead-svc", check: httpHealthCheck("http://127.0.0.1:1/health") },
    { name: "deaf-svc", check: () => new Promise<CheckResult>(() => {}) }, // ignores its signal
    { name: "throws-svc", check: () => Promise.reject(new Error("secret http://host/?token=abc")) },
  ];
  const m = new HealthMonitor(targets, { timeoutMs: 100 });
  const t0 = Date.now();
  await m.checkNow();
  assert.ok(Date.now() - t0 < 1500, "round is bounded by the timeout");
  assert.deepEqual(
    m.snapshot()?.map((i) => [i.name, i.status, i.detail]),
    [
      ["slow-svc", "down", "timeout"],
      ["dead-svc", "down", "unreachable"],
      ["deaf-svc", "down", "timeout"],
      ["throws-svc", "down", "unreachable"],
    ],
  );
  await m.close();
});

test("safeDetail: vocabulary and http_<status> pass, anything else becomes error", () => {
  for (const d of ["timeout", "unreachable", "unauthorized", "error", "bad_response", "not_found", "not_configured", "off", "pc_off", "pc_dev", "pc_game_mode", "http_404", "http_503"]) {
    assert.equal(safeDetail(d), d);
  }
  assert.equal(safeDetail(undefined), undefined);
  assert.equal(safeDetail(""), undefined);
  for (const d of ["http://host/?token=abc", "ECONNREFUSED 10.0.0.5:8123", "http_", "http_99", "http_5000", "Timeout", "timeout "]) {
    assert.equal(safeDetail(d), "error", d);
  }
});

test("monitor: a free-text detail from a check is replaced by the fixed code", async () => {
  const m = new HealthMonitor([
    { name: "leaky-svc", check: async () => ({ status: "down", detail: "fetch http://10.0.0.5/?token=abc" }) },
    { name: "odd-disabled", disabledDetail: "missing HA_TOKEN=abc" },
  ]);
  await m.checkNow();
  assert.deepEqual(
    m.snapshot()?.map((i) => [i.name, i.status, i.detail]),
    [
      ["leaky-svc", "down", "error"],
      ["odd-disabled", "disabled", "error"],
    ],
  );
  await m.close();
});

test("publicServiceHealth: name/enabled/status plus detail only when present; unknown before the first round", () => {
  const services = [
    { name: "whisper-svc", enabled: true, url: "http://10.0.0.5:8701", tokenEnv: "SECRET_ENV" },
    { name: "home-assistant", enabled: true },
    { name: "piper-svc", enabled: false },
    { name: "vault", enabled: true },
  ];
  assert.deepEqual(publicServiceHealth(services, undefined), [
    { name: "whisper-svc", enabled: true, status: "unknown" },
    { name: "home-assistant", enabled: true, status: "unknown" },
    { name: "piper-svc", enabled: false, status: "unknown" },
    { name: "vault", enabled: true, status: "unknown" },
  ]);
  const snap: ServiceHealth[] = [
    { name: "whisper-svc", status: "down", checkedAt: 1, detail: "timeout" },
    { name: "home-assistant", status: "ok", checkedAt: 1 },
    { name: "piper-svc", status: "disabled", checkedAt: 1, detail: "off" },
    { name: "vault", status: "down", checkedAt: 1, detail: "secret http://x/?token=y" },
  ];
  const out = publicServiceHealth(services, snap);
  assert.deepEqual(out, [
    { name: "whisper-svc", enabled: true, status: "down", detail: "timeout" },
    { name: "home-assistant", enabled: true, status: "ok" },
    { name: "piper-svc", enabled: false, status: "disabled", detail: "off" },
    { name: "vault", enabled: true, status: "down", detail: "error" },
  ]);
  const text = JSON.stringify(out);
  assert.ok(!text.includes("10.0.0.5") && !text.includes("SECRET_ENV") && !text.includes("token") && !text.includes("checkedAt"));
});

test("server: GET /health carries the per-service detail code", async () => {
  const monitor = new HealthMonitor([
    { name: "whisper-svc", check: async () => ({ status: "down", detail: "unreachable" }) },
    { name: "home-assistant", check: async () => ({ status: "ok" }) },
  ]);
  await monitor.checkNow();
  const defs = [
    { name: "whisper-svc", enabled: true },
    { name: "home-assistant", enabled: true },
  ];
  const server = createCoreServer({
    tokens: loadDeviceTokens({ DEVICE_TOKEN_BROWSER: TOKEN }),
    logger: quiet,
    health: () => ({ services: publicServiceHealth(defs, monitor.snapshot()) }),
    createSession: (info) => ({ info, handle: async () => {}, drop: async () => {}, close: async () => {} }) as unknown as Session,
  });
  const { port } = await server.listen(0, "127.0.0.1");
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.status, "ok");
    assert.equal(body.service, "core");
    assert.equal(typeof body.version, "string");
    assert.deepEqual(body.services, [
      { name: "whisper-svc", enabled: true, status: "down", detail: "unreachable" },
      { name: "home-assistant", enabled: true, status: "ok" },
    ]);
  } finally {
    await server.close();
    await monitor.close();
  }
});

test("monitor: broadcasts the first round and only changes afterwards", async () => {
  let result: CheckResult = { status: "loading" };
  const m = new HealthMonitor([{ name: "whisper-svc", check: async () => result }, { name: "x", disabledDetail: "off" }]);
  const seen: ServiceHealth[][] = [];
  m.subscribe((items) => seen.push(items));
  assert.equal(m.snapshot(), undefined, "nothing before the first round");
  await m.checkNow();
  await m.checkNow(); // same status → silent
  result = { status: "ok" };
  await m.checkNow();
  await m.checkNow();
  result = { status: "down", detail: "error" };
  await m.checkNow(); // first failure: held (hysteresis), silent
  await m.checkNow(); // second in a row: down
  result = { status: "down", detail: "timeout" }; // detail change counts
  await m.checkNow();
  assert.deepEqual(
    seen.map((items) => items.map((i) => `${i.status}${i.detail ? `:${i.detail}` : ""}`).join(",")),
    ["loading,disabled:off", "ok,disabled:off", "down:error,disabled:off", "down:timeout,disabled:off"],
  );
  await m.close();
});

test("monitor hysteresis: down only after 2 failed checks in a row, back on one good check (T7.w.13)", async () => {
  let result: CheckResult = { status: "ok" };
  let clock = 1_000;
  const lines: string[] = [];
  const m = new HealthMonitor([{ name: "a", check: async () => result }], {
    now: () => clock,
    logger: { info: (l) => lines.push(l), warn: (l) => lines.push(l) },
  });
  const seen: string[] = [];
  m.subscribe((items) => seen.push(items.map((i) => `${i.status}${i.detail ? `:${i.detail}` : ""}`).join(",")));
  const shown = () => {
    const s = m.snapshot()?.[0];
    return `${s?.status}${s?.detail ? `:${s.detail}` : ""}`;
  };
  await m.checkNow();
  assert.equal(shown(), "ok");

  // One failed check: still ok (checkedAt moves on), logged, no broadcast.
  result = { status: "down", detail: "timeout" };
  clock = 2_000;
  await m.checkNow();
  assert.equal(shown(), "ok");
  assert.equal(m.snapshot()?.[0]?.checkedAt, 2_000);
  assert.match(lines.at(-1) ?? "", /a check failed \(timeout\); shown as down after 2 in a row \(1\/2\)/);
  // A good check in between resets the count.
  result = { status: "ok" };
  await m.checkNow();
  result = { status: "down", detail: "timeout" };
  await m.checkNow();
  assert.equal(shown(), "ok", "the count restarted");
  // Second failure in a row: down.
  await m.checkNow();
  assert.equal(shown(), "down:timeout");
  // Already down: a detail change shows at once.
  result = { status: "down", detail: "unreachable" };
  await m.checkNow();
  assert.equal(shown(), "down:unreachable");
  // One good check: back to ok at once.
  result = { status: "ok" };
  await m.checkNow();
  assert.equal(shown(), "ok");
  // loading is not a failure: shown at once, and a single failure while loading holds loading.
  result = { status: "loading" };
  await m.checkNow();
  assert.equal(shown(), "loading");
  result = { status: "down", detail: "error" };
  await m.checkNow();
  assert.equal(shown(), "loading");
  await m.checkNow();
  assert.equal(shown(), "down:error");
  assert.deepEqual(seen, ["ok", "down:timeout", "down:unreachable", "ok", "loading", "down:error"]);
  await m.close();
});

test("monitor hysteresis: the first round shows a failure at once; downAfter 1 turns it off; a bad value falls back to 2", async () => {
  const down: CheckResult = { status: "down", detail: "timeout" };
  const first = new HealthMonitor([{ name: "a", check: async () => down }]);
  await first.checkNow();
  assert.equal(first.snapshot()?.[0]?.status, "down", "nothing to hold on the first round");
  await first.close();

  let result: CheckResult = { status: "ok" };
  const one = new HealthMonitor([{ name: "a", check: async () => result }], { downAfter: 1 });
  await one.checkNow();
  result = down;
  await one.checkNow();
  assert.equal(one.snapshot()?.[0]?.status, "down");
  await one.close();

  for (const downAfter of [0, -1, 1.5, Number.NaN]) {
    result = { status: "ok" };
    const bad = new HealthMonitor([{ name: "a", check: async () => result }], { downAfter });
    await bad.checkNow();
    result = down;
    await bad.checkNow();
    assert.equal(bad.snapshot()?.[0]?.status, "ok", String(downAfter));
    await bad.checkNow();
    assert.equal(bad.snapshot()?.[0]?.status, "down", String(downAfter));
    await bad.close();
  }
});

test("monitor: rounds never overlap", async () => {
  let calls = 0;
  let release: () => void = () => {};
  const m = new HealthMonitor([
    {
      name: "a",
      check: () => {
        calls++;
        if (calls > 1) return Promise.resolve<CheckResult>({ status: "ok" });
        return new Promise<CheckResult>((r) => (release = () => r({ status: "ok" })));
      },
    },
  ]);
  const p1 = m.checkNow();
  const p2 = m.checkNow();
  assert.equal(p1, p2, "second call joins the running round");
  assert.equal(calls, 1);
  release();
  await p1;
  await m.checkNow();
  assert.equal(calls, 2);
  await m.close();
});

test("monitor: polls on the interval after start() and stops on close()", async () => {
  let calls = 0;
  const m = new HealthMonitor([{ name: "a", check: async () => (calls++, { status: "ok" }) }], { intervalMs: 20 });
  m.start();
  m.start(); // idempotent
  await new Promise((r) => setTimeout(r, 130));
  assert.ok(calls >= 3, `expected several rounds, got ${calls}`);
  await m.close();
  const atClose = calls;
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(calls, atClose, "no round after close()");
  assert.equal(await m.checkNow(), undefined);
});

test("monitor: close() aborts an in-flight round and drops its result", async () => {
  let aborted = false;
  const m = new HealthMonitor(
    [
      {
        name: "a",
        check: (signal) =>
          new Promise<CheckResult>((_r, rej) =>
            signal.addEventListener("abort", () => {
              aborted = true;
              rej(new Error("aborted"));
            }),
          ),
      },
    ],
    { timeoutMs: 10_000, intervalMs: 10 },
  );
  const seen: unknown[] = [];
  m.subscribe((i) => seen.push(i));
  m.start();
  const t0 = Date.now();
  await m.close();
  assert.ok(Date.now() - t0 < 1000, "close() does not wait for the check timeout");
  assert.equal(aborted, true);
  assert.deepEqual(seen, []);
  assert.equal(m.snapshot(), undefined);
});

// ------------------------------------------------------------------ WebSocket integration

function wsClient(port: number): Promise<{ ws: WebSocket; frames: ServerFrame[]; wait(n: number, type: string): Promise<ServerFrame[]> }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const frames: ServerFrame[] = [];
    const waiters: Array<() => void> = [];
    ws.on("message", (d) => {
      frames.push(JSON.parse(d.toString()) as ServerFrame);
      waiters.splice(0).forEach((w) => w());
    });
    const wait = (n: number, type: string) =>
      new Promise<ServerFrame[]>((res, rej) => {
        const check = () => {
          const got = frames.filter((f) => f.type === type);
          if (got.length >= n) res(got);
          else waiters.push(check);
        };
        setTimeout(() => rej(new Error(`timeout waiting for ${n}× ${type}`)), 2000).unref();
        check();
      });
    ws.on("open", () => resolve({ ws, frames, wait }));
    ws.on("error", reject);
  });
}

test("server: new client gets services after welcome + state; changes are broadcast; close() unsubscribes", async () => {
  let whisper: CheckResult = { status: "ok" };
  const monitor = new HealthMonitor([
    { name: "whisper-svc", check: async () => whisper },
    { name: "home-assistant", check: async () => ({ status: "ok" }) },
  ]);
  await monitor.checkNow();
  const server = createCoreServer({
    tokens: loadDeviceTokens({ DEVICE_TOKEN_BROWSER: TOKEN }),
    logger: quiet,
    serviceHealth: monitor,
    createSession: (info) => ({ info, handle: async () => {}, drop: async () => {}, close: async () => {} }) as unknown as Session,
  });
  const { port } = await server.listen(0, "127.0.0.1");
  try {
    // Unauthenticated sockets get no broadcast.
    const anon = await wsClient(port);
    const c = await wsClient(port);
    c.ws.send(JSON.stringify({ type: "hello", protocol: 1, token: TOKEN, client: "web" }));
    const [first] = await c.wait(1, "services");
    assert.deepEqual(
      c.frames.slice(0, 3).map((f) => f.type),
      ["welcome", "state", "services"],
    );
    assert.deepEqual(
      first?.type === "services" && first.items.map((i) => [i.name, i.status]),
      [
        ["whisper-svc", "ok"],
        ["home-assistant", "ok"],
      ],
    );

    whisper = { status: "down", detail: "timeout" };
    await monitor.checkNow();
    await monitor.checkNow(); // second failed check in a row (hysteresis)
    const all = await c.wait(2, "services");
    const second = all[1];
    assert.deepEqual(second?.type === "services" && second.items[0], {
      name: "whisper-svc",
      status: "down",
      checkedAt: (second as { items: ServiceHealth[] }).items[0]?.checkedAt,
      detail: "timeout",
    });
    assert.equal(anon.frames.length, 0);
    anon.ws.close();
    c.ws.close();
  } finally {
    await server.close();
  }
  // After close() the server no longer listens to the monitor.
  whisper = { status: "ok" };
  await monitor.checkNow();
  await monitor.close();
});

test("server: before the first round no services frame is sent on connect", async () => {
  const monitor = new HealthMonitor([{ name: "a", check: async () => ({ status: "ok" }) }]);
  const server = createCoreServer({
    tokens: loadDeviceTokens({ DEVICE_TOKEN_BROWSER: TOKEN }),
    logger: quiet,
    serviceHealth: monitor,
    createSession: (info) => ({ info, handle: async () => {}, drop: async () => {}, close: async () => {} }) as unknown as Session,
  });
  const { port } = await server.listen(0, "127.0.0.1");
  try {
    const c = await wsClient(port);
    c.ws.send(JSON.stringify({ type: "hello", protocol: 1, token: TOKEN }));
    await c.wait(1, "state");
    assert.equal(c.frames.some((f) => f.type === "services"), false);
    await monitor.checkNow(); // first round → broadcast
    await c.wait(1, "services");
    c.ws.close();
  } finally {
    await server.close();
    await monitor.close();
  }
});

// ------------------------------------------------------------------ T7.w.4b: inbox and dev_count

test("isLoopbackAddress: 127.0.0.1, ::1 and the IPv4-mapped form only", () => {
  for (const a of ["127.0.0.1", "::1", "::ffff:127.0.0.1"]) assert.equal(isLoopbackAddress(a), true, a);
  for (const a of [undefined, "", "127.0.0.2", "192.0.2.10", "::ffff:192.0.2.10", "fe80::1", "localhost", "0.0.0.0"]) {
    assert.equal(isLoopbackAddress(a), false, String(a));
  }
});

/** Runs the server's HTTP handler for a GET from `remoteAddress` (no socket needed). */
function getFrom(server: ReturnType<typeof createCoreServer>, path: string, remoteAddress: string): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve) => {
    let status = 0;
    const req = { method: "GET", url: path, headers: {}, socket: { remoteAddress } } as unknown as IncomingMessage;
    const res = {
      headersSent: false,
      writeHead(s: number) {
        status = s;
        return this;
      },
      end(chunk?: string) {
        resolve({ status, body: JSON.parse(chunk ?? "{}") as Record<string, unknown> });
      },
    } as unknown as ServerResponse;
    server.http.emit("request", req, res);
  });
}

test("server: GET /health has `inbox` only for loopback requests", async () => {
  let open = 3;
  const server = createCoreServer({
    tokens: loadDeviceTokens({ DEVICE_TOKEN_BROWSER: TOKEN }),
    logger: quiet,
    health: () => ({ services: [] }),
    inbox: () => ({ dev: open }),
    createSession: (info) => ({ info, handle: async () => {}, drop: async () => {}, close: async () => {} }) as unknown as Session,
  });
  const { port } = await server.listen(0, "127.0.0.1");
  try {
    // A real loopback request.
    const res = await fetch(`http://127.0.0.1:${port}/health`);
    const body = (await res.json()) as Record<string, unknown>;
    assert.deepEqual(body.inbox, { dev: 3 });
    assert.deepEqual(body.services, []);
    open = 0;
    assert.deepEqual((await getFrom(server, "/health", "::1")).body.inbox, { dev: 0 });
    assert.deepEqual((await getFrom(server, "/health", "::ffff:127.0.0.1")).body.inbox, { dev: 0 });
    // Remote callers: the same body without `inbox`.
    for (const remote of ["192.0.2.10", "::ffff:192.0.2.10", "fe80::1"]) {
      const r = await getFrom(server, "/health", remote);
      assert.equal(r.status, 200);
      assert.equal("inbox" in r.body, false, remote);
      assert.equal(r.body.status, "ok");
      assert.deepEqual(r.body.services, []);
    }
  } finally {
    await server.close();
  }
  // T7.w.12: the notifications flag is passed through as a JSON boolean, next to the counts.
  const flagged = createCoreServer({
    tokens: loadDeviceTokens({ DEVICE_TOKEN_BROWSER: TOKEN }),
    logger: quiet,
    inbox: () => ({ dev: 1, notifications: 0, notificationsUnavailable: true }),
    createSession: (info) => ({ info, handle: async () => {}, drop: async () => {}, close: async () => {} }) as unknown as Session,
  });
  assert.deepEqual((await getFrom(flagged, "/health", "127.0.0.1")).body.inbox, { dev: 1, notifications: 0, notificationsUnavailable: true });
  assert.equal("inbox" in (await getFrom(flagged, "/health", "192.0.2.10")).body, false);
  // Without an inbox source nobody gets the field.
  const plain = createCoreServer({
    tokens: loadDeviceTokens({ DEVICE_TOKEN_BROWSER: TOKEN }),
    logger: quiet,
    createSession: (info) => ({ info, handle: async () => {}, drop: async () => {}, close: async () => {} }) as unknown as Session,
  });
  assert.equal("inbox" in (await getFrom(plain, "/health", "127.0.0.1")).body, false);
});

test("server: dev_count reaches every authenticated socket, not an unauthenticated one; close() unsubscribes", async () => {
  const listeners = new Set<(open: number) => void>();
  const devCount = {
    subscribe(l: (open: number) => void) {
      listeners.add(l);
      return () => listeners.delete(l);
    },
  };
  const server = createCoreServer({
    tokens: loadDeviceTokens({ DEVICE_TOKEN_BROWSER: TOKEN, DEVICE_TOKEN_ANDROID: `${TOKEN}-2` }),
    logger: quiet,
    devCount,
    features: ["dev"],
    createSession: (info) => ({ info, handle: async () => {}, drop: async () => {}, close: async () => {} }) as unknown as Session,
  });
  const { port } = await server.listen(0, "127.0.0.1");
  try {
    const anon = await wsClient(port);
    const a = await wsClient(port);
    const b = await wsClient(port);
    a.ws.send(JSON.stringify({ type: "hello", protocol: 1, token: TOKEN, client: "web" }));
    b.ws.send(JSON.stringify({ type: "hello", protocol: 1, token: `${TOKEN}-2`, client: "android" }));
    await a.wait(1, "state");
    await b.wait(1, "state");
    for (const l of listeners) l(4);
    const [fa] = await a.wait(1, "dev_count");
    const [fb] = await b.wait(1, "dev_count");
    assert.deepEqual(fa, { type: "dev_count", open: 4 });
    assert.deepEqual(fb, { type: "dev_count", open: 4 });
    assert.equal(anon.frames.length, 0);
    anon.ws.close();
    a.ws.close();
    b.ws.close();
  } finally {
    await server.close();
  }
  assert.equal(listeners.size, 0);
});

// ------------------------------------------------------------------ PC-hosted services (T13.3)

const PC_YAML = (url: string) => `
services:
  - name: whisper-svc
    kind: http
    url: ${url}
    health: /health
  - name: tts-svc
    kind: http
    url: ${url}
    health: /health
  - name: other-svc
    kind: http
    url: ${url}
    health: /health
`;

test("T13.3: whisper-svc / tts-svc send no request while the PC is off or dev (pc_off / pc_dev); checked in no_session / full", async () => {
  const urls: string[] = [];
  const fetchFn: FetchFn = async (input) => {
    urls.push(String(input));
    return new Response(JSON.stringify({ status: "ok" }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  const pc = { state: "off" as PcStateName };
  const cfg = parseServices(PC_YAML("http://pc.test"), {});
  const m = new HealthMonitor(buildHealthTargets(cfg.services, {}, { fetchFn, pcState: pc }), { downAfter: 1 });
  const row = () => m.snapshot()?.map((i) => `${i.name}:${i.status}${i.detail ? `:${i.detail}` : ""}`);
  await m.checkNow();
  assert.deepEqual(row(), ["whisper-svc:down:pc_off", "tts-svc:down:pc_off", "other-svc:ok"]);
  assert.equal(urls.length, 1, "only the service that is not PC-hosted was asked");
  pc.state = "dev";
  await m.checkNow();
  assert.deepEqual(row(), ["whisper-svc:down:pc_dev", "tts-svc:down:pc_dev", "other-svc:ok"]);
  assert.equal(urls.length, 2);
  for (const state of ["no_session", "full"] as const) {
    pc.state = state;
    urls.length = 0;
    await m.checkNow();
    assert.deepEqual(row(), ["whisper-svc:ok", "tts-svc:ok", "other-svc:ok"], state);
    assert.equal(urls.length, 3, state);
  }
  await m.close();

  // Without pcState (agent channel off) nothing is gated, as before.
  urls.length = 0;
  const plain = new HealthMonitor(buildHealthTargets(cfg.services, {}, { fetchFn }));
  await plain.checkNow();
  assert.deepEqual(plain.snapshot()?.map((i) => i.status), ["ok", "ok", "ok"]);
  assert.equal(urls.length, 3);
  await plain.close();
});

test("T13.3 monitor: an expected down shows at once (no hysteresis, info log); a real failure after it shows at once; the count restarts", async () => {
  const pc = { state: "full" as PcStateName };
  let result: CheckResult = { status: "ok" };
  const infos: string[] = [];
  const warns: string[] = [];
  const expectedDown = () => (pc.state === "off" ? "pc_off" : pc.state === "dev" ? "pc_dev" : undefined);
  const m = new HealthMonitor([{ name: "whisper-svc", check: async () => result, expectedDown }], { logger: { info: (l) => infos.push(l), warn: (l) => warns.push(l) } });
  const shown = () => {
    const s = m.snapshot()?.[0];
    return `${s?.status}${s?.detail ? `:${s.detail}` : ""}`;
  };
  await m.checkNow();
  assert.equal(shown(), "ok");
  pc.state = "off";
  await m.checkNow();
  assert.equal(shown(), "down:pc_off", "shown at once, not held as ok");
  assert.ok(infos.some((l) => /whisper-svc down \(pc_off\)/.test(l)));
  assert.deepEqual(warns, [], "an expected down is not warned");
  // PC back, service not up yet: down is already shown, so the real failure shows at once.
  pc.state = "full";
  result = { status: "down", detail: "unreachable" };
  await m.checkNow();
  assert.equal(shown(), "down:unreachable");
  assert.match(warns.at(-1) ?? "", /whisper-svc down \(unreachable\)/);
  // Up, then one lost check: held as ok again (the expected down did not count as a failure).
  result = { status: "ok" };
  await m.checkNow();
  pc.state = "off";
  await m.checkNow();
  pc.state = "full";
  result = { status: "down", detail: "timeout" };
  await m.checkNow();
  assert.equal(shown(), "down:timeout", "after an expected down, down is already shown");
  result = { status: "ok" };
  await m.checkNow();
  result = { status: "down", detail: "timeout" };
  await m.checkNow();
  assert.equal(shown(), "ok", "one failure after ok is still held");
  await m.close();
});

test("T13.3 followPcState: a state change runs a round at once; a desktop-flag change alone does not", async () => {
  let rounds = 0;
  const listeners = new Set<(s: { state: PcStateName }) => void>();
  const pc = {
    state: "off" as PcStateName,
    subscribe(l: (s: { state: PcStateName }) => void) {
      listeners.add(l);
      return () => listeners.delete(l);
    },
  };
  const emit = (state: PcStateName) => {
    pc.state = state;
    for (const l of listeners) l({ state });
  };
  let applied = 0;
  const stop = followPcState({ checkNow: async () => void rounds++, applyExpected: () => void applied++ }, pc);
  emit("full");
  assert.equal(rounds, 1);
  emit("full"); // locked / fullscreen flag change: same state
  assert.equal(rounds, 1);
  emit("off");
  emit("dev");
  assert.equal(rounds, 3);
  assert.equal(applied, 3, "the expected down is applied before each round");
  stop();
  emit("full");
  assert.equal(rounds, 3);
});

test("T13.3 monitor: going off during a running check shows pc_off at once, and the stale result does not undo it", async () => {
  let state: PcStateName = "full";
  let release: (r: CheckResult) => void = () => {};
  let calls = 0;
  const check = () => {
    calls++;
    return new Promise<CheckResult>((r) => (release = r));
  };
  const m = new HealthMonitor([{ name: "whisper-svc", check, expectedDown: () => (state === "off" ? "pc_off" : undefined) }], { downAfter: 1 });
  const seen: string[] = [];
  m.subscribe((items) => seen.push(items.map((i) => `${i.status}${i.detail ? `:${i.detail}` : ""}`).join(",")));
  const first = m.checkNow();
  release({ status: "down", detail: "timeout" });
  await first;
  assert.deepEqual(seen, ["down:timeout"]);
  const second = m.checkNow(); // a check in flight
  state = "off";
  m.applyExpected();
  assert.equal(m.snapshot()?.[0]?.detail, "pc_off", "applied synchronously, before the round ends");
  assert.deepEqual(seen, ["down:timeout", "down:pc_off"]);
  release({ status: "down", detail: "unreachable" }); // the stale result
  await second;
  assert.equal(m.snapshot()?.[0]?.detail, "pc_off");
  assert.deepEqual(seen, ["down:timeout", "down:pc_off"], "no flip back to a real down");
  // While off, a round sends no check.
  await m.checkNow();
  assert.equal(calls, 2);
  await m.close();
});

test("T13.3 monitor: applyExpected before the first round and for targets without expectedDown does nothing", async () => {
  const m = new HealthMonitor([{ name: "a", check: async () => ({ status: "ok" }) }]);
  let broadcasts = 0;
  m.subscribe(() => broadcasts++);
  m.applyExpected();
  assert.equal(m.snapshot(), undefined);
  await m.checkNow();
  m.applyExpected();
  assert.equal(broadcasts, 1);
  assert.equal(m.snapshot()?.[0]?.status, "ok");
  await m.close();
});

test("game mode: a stopped speech service shows disabled (pc_game_mode) at once, a running one stays ok; afterwards failures count from zero", async () => {
  const pc = new PcStateTracker(() => 0);
  const report = (gameMode: boolean) => pc.report({ session: "active", tray: true, pc: { locked: false, fullscreen: false, gameMode } });
  let up = true;
  let body = "ok";
  const fetchFn: FetchFn = async () => {
    if (!up) throw new Error("connect refused");
    return new Response(JSON.stringify({ status: body }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  const cfg = parseServices(PC_YAML("http://pc.test"), {});
  const targets = buildHealthTargets(cfg.services, {}, { fetchFn, pcState: pc });
  const warns: string[] = [];
  const m = new HealthMonitor(targets, { logger: { info: () => {}, warn: (l) => warns.push(l) } });
  const row = () => m.snapshot()?.slice(0, 2).map((i) => `${i.status}${i.detail ? `:${i.detail}` : ""}`);
  report(false);
  await m.checkNow();
  const stop = followPcState(m, pc);
  report(true); // the services still answer
  await m.checkNow(); // joins the round of the change
  assert.deepEqual(row(), ["ok", "ok"]);
  up = false;
  await m.checkNow();
  assert.deepEqual(row(), ["disabled:pc_game_mode", "disabled:pc_game_mode"], "at once, no hysteresis");
  assert.equal(m.snapshot()?.[2]?.status, "ok", "not PC-hosted: the usual two failures in a row");
  assert.deepEqual(warns.filter((l) => /whisper|tts/.test(l)), []);

  report(false); // off again, the services are still starting
  await m.checkNow();
  assert.deepEqual(row(), ["disabled:pc_game_mode", "disabled:pc_game_mode"], "the first failure is held back");
  await m.checkNow();
  assert.deepEqual(row(), ["down:unreachable", "down:unreachable"], "a real outage shows");
  report(true);
  await m.checkNow();
  assert.deepEqual(row(), ["disabled:pc_game_mode", "disabled:pc_game_mode"], "a shown down is replaced");
  up = true;
  body = "error";
  await m.checkNow();
  await m.checkNow();
  assert.deepEqual(row(), ["down:error", "down:error"], "an answering, broken service is a real down");
  stop();
  await m.close();
});
