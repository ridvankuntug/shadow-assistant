/**
 * Liveness of the client sockets (T79.5, ws-liveness.ts): the check logic on fake timers, and the
 * server wiring over real sockets (plain and TLS) with a short interval.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { WebSocket, type ClientOptions } from "ws";
import { loadDeviceTokens } from "../src/auth.js";
import { createCoreServer, describeSocketClose } from "../src/server.js";
import type { Session } from "../src/session.js";
import { LIVENESS_INTERVAL_MS, MAX_UNANSWERED_PINGS, watchLiveness } from "../src/ws-liveness.js";
import { makeTestCert } from "./test-cert.js";

const TOKEN = "browser-token-0123456789abcdef";

/** A peer on fake timers; `answers` = a ping is answered at once with a pong. */
function fakePeer(t: TestContext, answers: boolean) {
  t.mock.timers.reset();
  t.mock.timers.enable({ apis: ["setInterval"] });
  const p = { bytes: 100, pings: 0, dead: 0, answers };
  const stop = watchLiveness({
    bytesRead: () => p.bytes,
    ping: () => {
      p.pings += 1;
      if (p.answers) p.bytes += 6;
    },
    onDead: () => {
      p.dead += 1;
    },
  });
  /** Advances in 1 s steps, calling `each` with the elapsed seconds. */
  const run = (seconds: number, each: (s: number) => void = () => {}) => {
    for (let s = 1; s <= seconds; s++) {
      each(s);
      t.mock.timers.tick(1000);
    }
  };
  return { p, stop, run };
}

test("a quiet peer that answers pings stays open; about one ping a minute", (t) => {
  const { p, run } = fakePeer(t, true);
  run(3600);
  assert.equal(p.dead, 0);
  assert.equal(p.pings, 60);
});

test("the UI's own 20 s ping is enough traffic: no server ping at all", (t) => {
  const { p, run } = fakePeer(t, false);
  run(3600, (s) => {
    if (s % 20 === 0) p.bytes += 23;
  });
  assert.deepEqual([p.pings, p.dead], [0, 0]);
});

test("a large upload in progress counts, although it answers no ping", (t) => {
  const { p, run } = fakePeer(t, false);
  run(600, () => {
    p.bytes += 16_384;
  });
  assert.deepEqual([p.pings, p.dead], [0, 0]);
});

test("a silent peer: two pings, then dead once, and the checks stop", (t) => {
  const { p, run } = fakePeer(t, false);
  run(89);
  assert.deepEqual([p.pings, p.dead], [MAX_UNANSWERED_PINGS, 0]);
  run(1);
  assert.equal(p.dead, 1);
  run(600);
  assert.deepEqual([p.pings, p.dead], [MAX_UNANSWERED_PINGS, 1]);
});

test("dead 90-120 s after the last byte, wherever in the interval it came", (t) => {
  const { p, run } = fakePeer(t, false);
  p.bytes += 1; // right after the start: the longest case
  run(119);
  assert.equal(p.dead, 0);
  run(1);
  assert.equal(p.dead, 1);
});

for (const page of ["running", "quiet"] as const) {
  test(`a freeze under 60 s is survived whenever it starts (${page} page)`, (t) => {
    for (let start = 0; start < 120; start++) {
      const { p, stop, run } = fakePeer(t, true);
      const live = (s: number) => {
        if (page === "running" && s % 20 === 0) p.bytes += 23;
      };
      run(start, live);
      p.answers = false;
      run(59);
      p.bytes += 12; // thawed: the pongs of the waiting pings arrive
      p.answers = true;
      run(120, live);
      assert.equal(p.dead, 0, `freeze starting at ${start} s`);
      stop();
    }
  });
}

test("stop() ends the checks and may be called twice", (t) => {
  const { p, stop, run } = fakePeer(t, false);
  run(LIVENESS_INTERVAL_MS / 1000);
  assert.equal(p.pings, 1);
  stop();
  stop();
  run(600);
  assert.deepEqual([p.pings, p.dead], [1, 0]);
});

test("describeSocketClose names the server's cause", () => {
  assert.equal(
    describeSocketClose(1006, "", true, 95_000, "no answer to pings"),
    "code 1006, closed by server (no answer to pings), after 95 s",
  );
});

// --- over real sockets -------------------------------------------------------

const INTERVAL = 40;

async function start(t: TestContext, tls = false) {
  const infos: string[] = [];
  const closes: string[] = [];
  const s = createCoreServer({
    tokens: loadDeviceTokens({ DEVICE_TOKEN_BROWSER: TOKEN }),
    logger: { info: (m: string) => infos.push(m), warn: () => {} },
    livenessIntervalMs: INTERVAL,
    createSession: (info) =>
      ({
        info,
        handle: async () => {},
        drop: async () => {
          closes.push("drop");
        },
        close: async (why: string) => {
          closes.push(why);
        },
      }) as unknown as Session,
  });
  t.after(() => s.close());
  let url: string;
  if (tls) {
    const cert = makeTestCert();
    const uiDir = mkdtempSync(join(tmpdir(), "shadow-live-"));
    t.after(() => rmSync(uiDir, { recursive: true, force: true }));
    const { port } = await s.listenTls({ host: "127.0.0.1", port: 0, cert: Buffer.from(cert.certPem), key: Buffer.from(cert.keyPem), uiDir });
    url = `wss://127.0.0.1:${port}/ws`;
  } else {
    url = `ws://127.0.0.1:${(await s.listen(0, "127.0.0.1")).port}/ws`;
  }
  const connect = async (o: ClientOptions) => {
    const ws = new WebSocket(url, { ...o, rejectUnauthorized: false, origin: tls ? url.slice(0, -3).replace("wss", "https") : undefined });
    t.after(() => ws.terminate());
    const c = { ws, pings: 0, closed: new Promise<number>((r) => ws.on("close", (code) => r(code))) };
    ws.on("ping", () => (c.pings += 1));
    ws.on("open", () => ws.send(JSON.stringify({ type: "hello", protocol: 1, token: TOKEN, client: "web" })));
    await new Promise((resolve, reject) => {
      ws.once("message", resolve); // welcome
      ws.once("error", reject);
    });
    return c;
  };
  return { infos, closes, connect };
}

const until = async (cond: () => boolean) => {
  const end = Date.now() + 30_000;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 5));
  assert.ok(cond(), "condition not met in time");
};

for (const tls of [false, true]) {
  test(`${tls ? "TLS" : "plain"} listener: a client that answers no ping is dropped through the usual close path`, async (t) => {
    const h = await start(t, tls);
    const c = await h.connect({ autoPong: false });
    assert.equal(await c.closed, 1006);
    assert.equal(c.pings, MAX_UNANSWERED_PINGS);
    await until(() => h.closes.length > 0);
    assert.deepEqual(h.closes, ["drop"]);
    assert.match(
      h.infos.find((m) => m.includes("disconnected")) ?? "",
      /^\[shadow-core\] device 'browser' disconnected \(code 1006, closed by server \(no answer to pings\), after \d+ s\)$/,
    );
  });

  test(`${tls ? "TLS" : "plain"} listener: a silent client that answers pings stays connected`, async (t) => {
    const h = await start(t, tls);
    const c = await h.connect({});
    await until(() => c.pings >= 5);
    assert.equal(c.ws.readyState, WebSocket.OPEN);
    assert.deepEqual(h.closes, []);
  });
}
