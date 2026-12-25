/**
 * Turn handover, the server's side (T79.3, docs/02 §Turn handover) over real
 * sockets: which session a `hello` gets, the probe of an older socket, the
 * delivery pong, and the shutdown. A dead socket is a client that answers no
 * WebSocket ping (`autoPong: false`) and sends nothing.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { WebSocket } from "ws";
import type { TurnCallbacks, TurnRequest } from "../src/agent.js";
import { loadDeviceTokens } from "../src/auth.js";
import { ConversationLog } from "../src/conversation-log.js";
import type { RaiseInput } from "../src/notifications.js";
import { PermissionPolicy } from "../src/permissions.js";
import { CLOSE_UNAUTHORIZED, type ClientFrame, type ServerFrame } from "../src/protocol.js";
import { createCoreServer } from "../src/server.js";
import { HANDOVER_NOTICE, Session } from "../src/session.js";
import { probe, TAKEOVER_PROBE_MS } from "../src/ws-liveness.js";

const base = mkdtempSync(join(tmpdir(), "shadow-server-handover-test-"));
after(() => rmSync(base, { recursive: true, force: true }));

const PHONE = "phone-token-0123456789abcdef";
const TABLET = "tablet-token-0123456789abcdef";
const PROBE_MS = 250;

const until = async (cond: () => boolean, what = "condition", ms = 30_000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`${what}: not met in time`);
    await new Promise((r) => setTimeout(r, 5));
  }
};
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Turn {
  req: TurnRequest;
  /** Ends the turn with this answer. */
  answer(text: string): void;
}

let counter = 0;
async function start(t: TestContext, o: { graceMs?: number; maxMs?: number; probeMs?: number } = {}) {
  const raised: RaiseInput[] = [];
  const turns: Turn[] = [];
  const sessions: Session[] = [];
  const closed: string[] = [];
  /** The `aliveAt` of every `Session.drop` call, in order. */
  const drops: number[] = [];
  const agent = {
    runTurn: (req: TurnRequest, cb: TurnCallbacks) =>
      new Promise<{ text: string; inputTokens: number; outputTokens: number; durationMs: number }>((resolve) => {
        const end = () => resolve({ text: "", inputTokens: 1, outputTokens: 1, durationMs: 1 });
        req.signal.addEventListener("abort", end);
        turns.push({
          req,
          answer: (text) => {
            cb.onDelta(text);
            end();
          },
        });
      }),
  };
  const log = new ConversationLog(join(base, `d${++counter}`));
  const server = createCoreServer({
    tokens: loadDeviceTokens({ DEVICE_TOKEN_PHONE: PHONE, DEVICE_TOKEN_TABLET: TABLET }),
    logger: { info: () => {}, warn: () => {} },
    takeoverProbeMs: o.probeMs ?? PROBE_MS,
    createSession: (info, send, checkpoint) => {
      const s = new Session(
        {
          agent,
          policy: new PermissionPolicy([]),
          router: { route: () => ({ model: "m" }) },
          stt: { transcribe: async () => ({ text: "" }) },
          tts: { synthesize: async () => ({ mime: "audio/wav", data: Buffer.from("x") }), voices: async () => ({ default: "v", voices: ["v"] }) },
          log,
          logger: { info: () => {}, warn: () => {} },
          notifications: {
            attach: () => () => {},
            turnStarted: () => {},
            speechOn: async () => {},
            list: async () => ({ items: [], unread: 0 }),
            act: async () => ({ ok: true }),
            quietNow: () => false,
            raise: async (input) => {
              raised.push(input);
              return { ok: false, reason: "full" };
            },
          },
          handover: { graceMs: o.graceMs ?? 10_000, maxMs: o.maxMs ?? 20_000 },
        },
        info,
        send,
        checkpoint,
      );
      const close = s.close.bind(s);
      s.close = (reason, wakeTells) => {
        closed.push(info.sessionId);
        return close(reason, wakeTells);
      };
      const drop = s.drop.bind(s);
      s.drop = (aliveAt) => {
        drops.push(aliveAt!);
        return drop(aliveAt);
      };
      sessions.push(s);
      return s;
    },
  });
  const { port } = await server.listen(0, "127.0.0.1");
  let down = false;
  const shutdown = async () => {
    if (!down) await server.close();
    down = true;
  };
  t.after(shutdown);

  /** Opens a socket and says hello; `dead`: it answers no ping. Does not wait for `welcome`. */
  const dial = async (c: { token?: string; dead?: boolean; client?: string } = {}) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { autoPong: !c.dead });
    t.after(() => ws.terminate());
    const frames: ServerFrame[] = [];
    ws.on("message", (d: Buffer) => frames.push(JSON.parse(d.toString()) as ServerFrame));
    ws.on("error", () => {});
    const code = new Promise<number>((r) => ws.on("close", (n) => r(n)));
    await new Promise((r) => ws.once("open", r));
    const send = (f: ClientFrame) => ws.send(JSON.stringify(f));
    send({ type: "hello", protocol: 1, token: c.token ?? PHONE, client: c.client ?? "android" });
    const of = <T extends ServerFrame["type"]>(type: T) => frames.filter((f): f is Extract<ServerFrame, { type: T }> => f.type === type);
    return { ws, frames, code, send, of, text: (id: string) => send({ type: "user_text", id, text: "merhaba" }), id: () => of("welcome")[0]?.sessionId };
  };
  const connect = async (c: Parameters<typeof dial>[0] = {}) => {
    const s = await dial(c);
    await until(() => s.of("state").length > 0, "welcome");
    return s;
  };
  /** A connected client with a running turn `t1`. */
  const running = async (c: Parameters<typeof dial>[0] = {}) => {
    const s = await connect(c);
    const n = turns.length;
    s.text("t1");
    await until(() => turns.length > n, "turn");
    return s;
  };
  return { server, raised, turns, sessions, closed, drops, dial, connect, running, shutdown };
}

test("a dropped socket's turn goes on; the same device's next hello gets the same session, state and answer", async (t) => {
  const h = await start(t);
  const a = await h.running();
  a.ws.terminate();
  await until(() => h.sessions[0]!.detached);
  const b = await h.connect({ client: "web" });
  assert.equal(b.id(), a.id());
  assert.equal(h.sessions.length, 1);
  assert.deepEqual(b.frames.map((f) => f.type), ["welcome", "state", "assistant_delta"]);
  h.turns[0]!.answer("Cevap.");
  await until(() => !h.sessions[0]!.pending, "the pong");
  assert.equal(b.of("assistant_done")[0]?.text, "Cevap.");
  b.ws.close();
  await until(() => h.closed.length === 1);
  assert.deepEqual(h.raised, []);
});

test("another device, a wrong token and a foreign `client` get nothing of a detached session", async (t) => {
  const h = await start(t);
  const a = await h.running();
  a.ws.terminate();
  await until(() => h.sessions[0]!.detached);
  const wrong = await h.dial({ token: "phone-token-wrong-0123456789" });
  assert.equal(await wrong.code, CLOSE_UNAUTHORIZED);
  const other = await h.connect({ token: TABLET, client: "android" });
  assert.notEqual(other.id(), a.id());
  h.turns[0]!.answer("Gizli cevap.");
  await pause(50);
  assert.deepEqual(other.frames.map((f) => f.type), ["welcome", "state"]);
  assert.deepEqual(wrong.frames.map((f) => f.type), ["error"]);
  assert.equal(h.sessions[0]!.detached, true, "still waits for its own device");
  const b = await h.connect();
  assert.equal(b.id(), a.id());
  assert.equal(b.of("assistant_done")[0]?.text, "Gizli cevap.");
});

test("a dead socket that still looks open: taken over after the probe; frames sent meanwhile are handled in order", async (t) => {
  const h = await start(t);
  const a = await h.running({ dead: true });
  const b = await h.dial();
  b.send({ type: "ping" });
  b.send({ type: "cancel", id: "t1" });
  await until(() => b.of("pong").length > 0, "early frames");
  assert.equal(b.id(), a.id());
  assert.deepEqual(b.frames.slice(0, 4).map((f) => f.type), ["welcome", "state", "assistant_delta", "pong"]);
  await until(() => h.turns[0]!.req.signal.aborted, "Durdur after the takeover");
  assert.equal(await a.code, 1006);
  await pause(50);
  assert.equal(h.sessions[0]!.detached, false, "the old socket's late close event does not touch the session");
  assert.deepEqual(h.closed, []);
  b.text("t2");
  await until(() => h.turns.length === 2);
});

test("an answer written to a dead socket is sent again to the next one, a confirmed answer is not", async (t) => {
  const h = await start(t);
  const a = await h.running({ dead: true });
  h.turns[0]!.answer("Cevap.");
  await until(() => a.of("assistant_done").length > 0);
  const b = await h.connect();
  assert.equal(b.id(), a.id());
  assert.equal(b.of("assistant_done")[0]?.text, "Cevap.");
  await until(() => !h.sessions[0]!.pending, "the pong");
  const c = await h.connect();
  assert.notEqual(c.id(), a.id());
  assert.equal(c.of("assistant_done").length, 0);
  assert.equal(b.ws.readyState, WebSocket.OPEN);
});

test("two live tabs: the first keeps its session and turn, the second gets its own at once", async (t) => {
  const h = await start(t, { probeMs: 4_000 });
  const a = await h.running();
  const t0 = Date.now();
  const b = await h.connect();
  assert.ok(Date.now() - t0 < 2_000, "a live tab answers long before the limit");
  assert.notEqual(b.id(), a.id());
  h.turns[0]!.answer("Birinciye.");
  await until(() => a.of("assistant_done").length > 0);
  assert.equal(b.of("assistant_done").length, 0);
  assert.equal(a.ws.readyState, WebSocket.OPEN);
});

test("the old socket closes while it is probed: resumed without waiting for the limit", async (t) => {
  const h = await start(t, { probeMs: 4_000 });
  const a = await h.running({ dead: true });
  const b = await h.dial();
  await pause(50);
  const t0 = Date.now();
  a.ws.terminate();
  await until(() => b.id() !== undefined);
  assert.ok(Date.now() - t0 < 2_000);
  assert.equal(b.id(), a.id());
  assert.deepEqual(h.closed, []);
});

test("two hellos while one dead socket is probed: one session, held by one of them, the other gets a new one", async (t) => {
  const h = await start(t);
  const a = await h.running({ dead: true });
  const [b, c] = await Promise.all([h.connect(), h.connect()]);
  const ids = [b.id(), c.id()];
  assert.equal(ids.filter((id) => id === a.id()).length, 1);
  assert.equal(new Set(ids).size, 2);
  h.turns[0]!.answer("Bir kez.");
  await until(() => b.of("assistant_done").length + c.of("assistant_done").length > 0);
  await pause(30);
  assert.equal(b.of("assistant_done").length + c.of("assistant_done").length, 1);
});

test("a hello whose own socket dies during the probe binds nothing; the next one gets the turn", async (t) => {
  const h = await start(t);
  const a = await h.running({ dead: true });
  const b = await h.dial();
  await pause(20);
  b.ws.terminate();
  await a.code;
  await until(() => h.sessions[0]!.detached);
  await pause(50);
  assert.equal(h.sessions[0]!.detached, true);
  const c = await h.connect();
  assert.equal(c.id(), a.id());
  assert.equal(h.sessions.length, 1);
});

test("of two detached sessions the one with the newest turn is resumed", async (t) => {
  const h = await start(t, { graceMs: 400 });
  const a = await h.running();
  const b = await h.running();
  assert.notEqual(a.id(), b.id());
  b.ws.terminate();
  await until(() => h.sessions[1]!.detached);
  a.ws.terminate();
  await until(() => h.sessions[0]!.detached);
  const c = await h.connect();
  assert.equal(c.id(), b.id());
  h.turns[0]!.answer("Eski.");
  await until(() => h.raised.length > 0);
  assert.deepEqual(h.raised.map((r) => [r.title, r.body]), [[HANDOVER_NOTICE.answerTitle, undefined]]);
});

test("many drops and reconnects in a row: one session, one turn, one answer", async (t) => {
  const h = await start(t);
  let s = await h.running();
  const id = s.id();
  for (let i = 0; i < 8; i++) {
    s.ws.terminate();
    // Every other time the new hello comes before the Core noticed the close.
    if (i % 2 === 0) await until(() => h.sessions[0]!.detached);
    s = await h.connect();
    assert.equal(s.id(), id);
  }
  h.turns[0]!.answer("Cevap.");
  await until(() => s.of("assistant_done").length === 1);
  assert.equal(h.turns.length, 1);
  assert.equal(h.sessions.length, 1);
  assert.deepEqual(h.raised, []);
});

test("no reconnect: the answer goes to the inbox once and the session is gone", async (t) => {
  const h = await start(t, { graceMs: 60 });
  const a = await h.running();
  a.ws.terminate();
  await until(() => h.sessions[0]!.detached);
  h.turns[0]!.answer("Cevap.");
  await until(() => h.raised.length > 0);
  const b = await h.connect();
  assert.notEqual(b.id(), a.id());
  assert.equal(b.of("assistant_done").length, 0);
  await pause(100);
  assert.deepEqual(h.raised.map((r) => [r.title, r.body]), [[HANDOVER_NOTICE.answerTitle, undefined]]);
});

test("shutdown: a held answer and a running turn are raised before close() resolves; a hello in the probe is refused", async (t) => {
  const h = await start(t);
  const a = await h.running();
  a.ws.terminate();
  await until(() => h.sessions[0]!.detached);
  h.turns[0]!.answer("Cevap.");
  const other = await h.running({ token: TABLET });
  other.ws.terminate();
  await until(() => h.sessions[1]!.detached);
  await h.shutdown();
  assert.deepEqual(h.raised.map((r) => r.title).sort(), [HANDOVER_NOTICE.answerTitle, HANDOVER_NOTICE.failedTitle].sort());

  const g = await start(t);
  await g.running({ dead: true });
  const b = await g.dial();
  await pause(30);
  await g.shutdown();
  await b.code;
  assert.equal(b.of("welcome").length, 0);
  assert.equal(g.sessions.length, 1);
  await pause(PROBE_MS);
  assert.equal(g.sessions.length, 1);
});

test("handOver() alone (the close step never ran): the answers are raised before it returns", async (t) => {
  const h = await start(t);
  const a = await h.running();
  a.ws.terminate();
  await until(() => h.sessions[0]!.detached);
  h.turns[0]!.answer("Cevap.");
  await until(() => !h.sessions[0]!.busy);
  h.server.handOver();
  assert.deepEqual(h.raised.map((r) => [r.title, r.body]), [[HANDOVER_NOTICE.answerTitle, undefined]]);
  await h.shutdown();
  assert.equal(h.raised.length, 1);
});

test("the Core's shutdown calls handOver() as its first flush, before the inbox flush (the wiring in index.ts)", () => {
  const index = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
  const flush = index.slice(index.indexOf("flush: ["));
  const first = /^flush: \[\s*(?:\/\/.*\s*)*\{ name: "[^"]+", run: \(\) => server\.handOver\(\) \},/;
  assert.match(flush, first);
  assert.ok(flush.indexOf("server.handOver()") < flush.indexOf("run: () => notificationCenter.flush()"));
});

test("too many frames during the probe close the new socket, the session stays for the next one", async (t) => {
  const h = await start(t);
  const a = await h.running({ dead: true });
  const b = await h.dial();
  for (let i = 0; i < 300; i++) b.send({ type: "ping" });
  assert.equal(await b.code, 1009);
  assert.equal(b.frames.length, 0);
  const c = await h.connect();
  assert.equal(c.id(), a.id());
});

test("drop(aliveAt): the last frame or pong for a socket lost without a close frame, the close itself otherwise (T75)", async (t) => {
  const h = await start(t);
  const QUIET = 300;
  const within = (at: number, from: number, to: number, what: string) =>
    assert.ok(at >= from && at <= to, `${what}: ${at - from} ms after the lower bound, allowed ${to - from}`);

  // 1006, last sign of life a frame.
  const a = await h.connect();
  await pause(50);
  const sent = Date.now();
  a.send({ type: "ping" });
  await until(() => a.of("pong").length > 0);
  const seen = Date.now();
  await pause(QUIET);
  a.ws.terminate();
  await until(() => h.drops.length === 1);
  within(h.drops[0]!, sent, seen, "1006 after a frame");

  // 1006, last sign of life a WebSocket pong.
  const b = await h.connect();
  await pause(50);
  const ponged = Date.now();
  b.ws.pong();
  await pause(QUIET);
  const lost = Date.now();
  b.ws.terminate();
  await until(() => h.drops.length === 2);
  within(h.drops[1]!, ponged, lost - QUIET / 2, "1006 after a pong");

  // A close frame: the peer was there until it closed.
  const c = await h.connect();
  await pause(QUIET);
  const closing = Date.now();
  c.ws.close(1000);
  await until(() => h.drops.length === 3);
  within(h.drops[2]!, closing, Date.now(), "close(1000)");

  // An unanswered old socket given up for a new one (`dead: true`): its last frame.
  const started = Date.now();
  const d = await h.running({ dead: true });
  const running = Date.now();
  await pause(QUIET);
  const e = await h.connect();
  assert.equal(e.id(), d.id());
  assert.equal(h.drops.length, 4);
  within(h.drops[3]!, started, running, "taken over");
});

test("probe(): true at the first byte, false on silence and as soon as the socket is closing", async () => {
  const peer = (o: { bytesAfter?: number; closeAfter?: number }) => {
    const t0 = Date.now();
    const passed = (ms?: number) => ms !== undefined && Date.now() - t0 >= ms;
    let pings = 0;
    return { ping: () => void pings++, bytesRead: () => (passed(o.bytesAfter) ? 6 : 0), isOpen: () => !passed(o.closeAfter), pings: () => pings };
  };
  const live = peer({ bytesAfter: 30 });
  assert.equal(await probe(live, 2_000), true);
  assert.equal(live.pings(), 1);
  assert.equal(await probe(peer({}), 80), false);
  // A close frame is a byte too.
  assert.equal(await probe(peer({ bytesAfter: 30, closeAfter: 30 }), 2_000), false);
  assert.equal(await probe(peer({ closeAfter: 0 }), 2_000), false);
  assert.equal(TAKEOVER_PROBE_MS, 3_000);
});
