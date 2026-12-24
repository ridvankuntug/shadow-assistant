/**
 * Turn handover, the session's side (T79.3, docs/02 §Turn handover): a session
 * that lost its socket finishes its turn within a limited time and hands the
 * answer to the same device's next socket or to the inbox. Fake timers; the
 * sockets are frame lists. The server's side is in server-handover.test.ts.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import type { AgentRunner, TurnCallbacks, TurnRequest, TurnResult } from "../src/agent.js";
import { ConversationLog } from "../src/conversation-log.js";
import type { RaiseInput } from "../src/notifications.js";
import { wakeServiceDef, wakeTool } from "../src/pc/wake-tool.js";
import { PermissionPolicy } from "../src/permissions.js";
import type { ClientFrame, ServerFrame } from "../src/protocol.js";
import { parseServices } from "../src/services.js";
import { DETACHED_TURN_MAX_MS, HANDOVER_NOTICE, RECONNECT_GRACE_MS, Session, type SessionDeps } from "../src/session.js";

const base = mkdtempSync(join(tmpdir(), "shadow-handover-test-"));
after(() => rmSync(base, { recursive: true, force: true }));

const HA = "mcp__home-assistant__";
const WAKE = "mcp__shadow-wake__pc_wake";
const services = [
  ...parseServices(
    [
      "services:",
      "  - name: home-assistant",
      "    kind: mcp",
      "    url: http://localhost:1/sse",
      "    permission: confirm",
      "    tools:",
      '      "homeassistant__GetLiveContext": read',
      '      "intent__HassTurnOn": write',
      '      "lock__*": confirm',
    ].join("\n"),
    {},
  ).services,
  wakeServiceDef(),
];

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

/** Lets promise chains and the (real) log writes go on; the fake timers stand still. */
const settle = async () => {
  for (let i = 0; i < 25; i++) await new Promise((r) => setImmediate(r));
};

type Script = (req: TurnRequest, cb: TurnCallbacks) => Promise<Partial<TurnResult> | void>;

/** One client socket: what it got, and the checkpoints it has not answered. */
class Socket {
  frames: ServerFrame[] = [];
  pings: number[] = [];
  send = (f: ServerFrame) => void this.frames.push(f);
  checkpoint = (seq: number) => void this.pings.push(seq);
  of<T extends ServerFrame["type"]>(type: T): Extract<ServerFrame, { type: T }>[] {
    return this.frames.filter((f): f is Extract<ServerFrame, { type: T }> => f.type === type);
  }
  /** `type`, or `type:detail` for the frames whose content matters here. */
  shape(): string[] {
    return this.frames.map((f) =>
      f.type === "state" ? `state:${f.state}` : f.type === "assistant_delta" || f.type === "assistant_done" ? `${f.type}:${f.text}` : f.type,
    );
  }
}

/** The harness sessions still to close before the fake timers may be reset. */
const open: Session[] = [];

/**
 * New fake timers for the next round of a test. The sessions before it are closed first: a session clears its
 * last timer only after its (real) log writes, and a timer from before a reset takes whichever new timer now
 * stands in its place out of the queue, e.g. the grace time of the next round.
 */
async function freshTimers(t: TestContext): Promise<void> {
  assert.ok(await isDone(Promise.all(open.splice(0).map((s) => s.close("test_end")))), "the sessions of the round before closed");
  t.mock.timers.reset();
}

let counter = 0;
function harness(t: TestContext, script: Script, extra: Partial<SessionDeps> = {}) {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1_800_000_000_000 });
  const raised: RaiseInput[] = [];
  const attached = new Set<unknown>();
  const maintenance = { started: 0, ended: 0 };
  const calls: TurnRequest[] = [];
  const agent: AgentRunner = {
    async runTurn(req, cb) {
      calls.push(req);
      const r = (await script(req, cb)) ?? {};
      return { text: "", inputTokens: 3, outputTokens: 2, durationMs: 7, sessionId: "sdk-1", ...r };
    },
  };
  const dir = join(base, `d${++counter}`);
  const first = new Socket();
  const session = new Session(
    {
      agent,
      policy: new PermissionPolicy(services),
      router: { route: () => ({ model: "m" }) },
      stt: { transcribe: async () => ({ text: "" }) },
      tts: {
        synthesize: async (text) => ({ mime: "audio/wav", data: Buffer.from(text) }),
        voices: async () => ({ default: "v", voices: ["v"] }),
      },
      log: new ConversationLog(dir),
      logger: { info: () => {}, warn: () => {} },
      confirmTimeoutMs: 60_000,
      maintenance: {
        turnStarted: () => void maintenance.started++,
        turnEnded: () => void maintenance.ended++,
        modelTurnEnded: () => {},
      },
      notifications: {
        attach: (l) => {
          attached.add(l);
          return () => attached.delete(l);
        },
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
      ...extra,
    },
    { sessionId: `s${counter}`, device: "phone", client: "android" },
    first.send,
    first.checkpoint,
  );
  open.push(session);
  t.after(() => session.close("test_end"));
  return {
    session,
    first,
    raised,
    attached,
    maintenance,
    calls,
    /** Not awaited by default: a turn runs until its script ends. */
    send: (f: ClientFrame) => void session.handle(f),
    text: (id: string, text = "merhaba") => void session.handle({ type: "user_text", id, text }),
    resume: (client = "android") => {
      const s = new Socket();
      session.resume({ client }, s.send, s.checkpoint);
      return s;
    },
    tick: async (ms: number) => {
      t.mock.timers.tick(ms);
      await settle();
    },
    log: () =>
      readdirSync(dir, { recursive: true, encoding: "utf8" })
        .filter((f) => f.endsWith(".jsonl"))
        .flatMap((f) => readFileSync(join(dir, f), "utf8").trim().split("\n"))
        .map((l) => JSON.parse(l) as { kind: string; by?: string; decision?: string; text?: string }),
  };
}

/** Whether `p` settles; the end of a session waits for real file writes, so up to `ms` of real time. */
async function isDone(p: Promise<unknown>, ms = 5_000): Promise<boolean> {
  let done = false;
  void p.finally(() => (done = true));
  const end = performance.now() + ms;
  while (!done && performance.now() < end) await settle();
  return done;
}

const useTool = (req: TurnRequest, name: string, input: Record<string, unknown> = {}) =>
  req.canUseTool(name, input, { signal: req.signal, toolUseID: `tu-${name}` } as Parameters<TurnRequest["canUseTool"]>[2]) as Promise<{ behavior: string }>;

const item = (title: string) => ({ source: "turn", urgency: "normal", title });
/** The whole item, compared with deepEqual: no body, no `spoken`, so no text of the answer (T82.1); only the turn's id (T88.4). */
const answerItem = (turnId = "t1") => ({ ...item("Yanıt hazır, geçmişe bak"), turnId });
const failedItem = (wrote = false) => ({
  source: "turn",
  urgency: "normal",
  title: HANDOVER_NOTICE.failedTitle,
  body: HANDOVER_NOTICE.failedBody + (wrote ? HANDOVER_NOTICE.wrote : ""),
});

// ---------------------------------------------------------------- limited life, right target

test("the documented times", () => {
  assert.deepEqual([DETACHED_TURN_MAX_MS, RECONNECT_GRACE_MS], [120_000, 15_000]);
});

test("nothing pending: a lost socket closes the session at once, as before", async (t) => {
  const h = harness(t, async () => {});
  assert.equal(h.session.pending, false);
  assert.ok(await isDone(h.session.drop()));
  assert.equal(h.session.detached, false);
  assert.deepEqual(h.raised, []);
  assert.equal(h.attached.size, 0);
});

test("drop mid-turn, resume: the answer goes to the new socket only, no inbox item", async (t) => {
  const go = deferred();
  const h = harness(t, async (_r, cb) => {
    await go.promise;
    cb.onDelta("Merhaba.");
  });
  h.text("t1");
  await settle();
  const ended = h.session.drop();
  assert.equal(h.session.detached, true);
  assert.equal(h.attached.size, 0, "a detached session is no notification listener");
  const before = h.first.frames.length;
  await h.tick(5_000);
  const b = h.resume();
  assert.deepEqual(b.shape(), ["state:thinking", "assistant_delta:"]);
  assert.equal(h.attached.size, 1);
  go.resolve();
  await settle();
  assert.deepEqual(b.shape().slice(2), ["assistant_delta:Merhaba.", "assistant_done:Merhaba.", "state:idle"]);
  assert.equal(h.first.frames.length, before, "nothing more to the old socket");
  h.session.delivered(b.pings.at(-1)!);
  await h.tick(DETACHED_TURN_MAX_MS * 2);
  assert.equal(await isDone(ended, 50), false, "the timers of the detach are gone");
  assert.ok(await isDone(h.session.drop()));
  assert.ok(await isDone(ended));
  assert.deepEqual(h.raised, []);
});

test("no resume: one inbox item with the answer, not before 15 s after the detach", async (t) => {
  const go = deferred();
  const h = harness(t, async (_r, cb) => {
    await go.promise;
    cb.onDelta("Hava güneşli.");
  });
  h.text("t1");
  await settle();
  const ended = h.session.drop();
  go.resolve();
  await h.tick(RECONNECT_GRACE_MS - 1);
  assert.deepEqual(h.raised, []);
  assert.equal(h.session.detached, true);
  await h.tick(1);
  assert.deepEqual(h.raised, [answerItem()]);
  assert.equal(h.session.detached, false);
  assert.ok(await isDone(ended));
  await h.tick(DETACHED_TURN_MAX_MS);
  assert.equal(h.raised.length, 1);
});

test("a turn that ends after the 15 s goes to the inbox at once", async (t) => {
  const go = deferred();
  const h = harness(t, async (_r, cb) => {
    await go.promise;
    cb.onDelta("Bitti.");
  });
  h.text("t1");
  await settle();
  void h.session.drop();
  await h.tick(60_000);
  assert.deepEqual(h.raised, []);
  go.resolve();
  await settle();
  assert.deepEqual(h.raised, [answerItem()]);
});

test("120 s without a socket: the turn is aborted, one failure item; a tool that ignores the abort delays nothing", async (t) => {
  const never = deferred();
  const h = harness(t, async (req) => {
    await useTool(req, `${HA}intent__HassTurnOn`, { name: "x" });
    await never.promise;
  });
  h.text("t1");
  await settle();
  const ended = h.session.drop();
  await h.tick(DETACHED_TURN_MAX_MS - 1);
  assert.deepEqual(h.raised, []);
  assert.equal(h.calls[0]!.signal.aborted, false);
  await h.tick(1);
  assert.equal(h.calls[0]!.signal.aborted, true);
  assert.equal(h.session.detached, false, "can no longer be resumed");
  assert.deepEqual(h.raised, [failedItem(true)], "a write was allowed: the item says so");
  never.resolve();
  assert.ok(await isDone(ended));
  assert.equal(h.raised.length, 1);
});

test("the limit counts from each detach", async (t) => {
  const never = deferred();
  const h = harness(t, async () => never.promise);
  h.text("t1");
  await settle();
  void h.session.drop();
  await h.tick(100_000);
  h.resume();
  void h.session.drop();
  await h.tick(100_000);
  assert.equal(h.session.detached, true);
  await h.tick(20_000);
  assert.deepEqual(h.raised, [failedItem()]);
  never.resolve();
});

test("a failed turn while detached: the error is handed over, or one failure item", async (t) => {
  for (const resumed of [true, false]) {
    await freshTimers(t);
    const go = deferred();
    const h = harness(t, async () => {
      await go.promise;
      return { error: "boom" };
    });
    h.text("t1");
    await settle();
    void h.session.drop();
    go.resolve();
    await settle();
    if (resumed) {
      const b = h.resume();
      assert.deepEqual(b.shape(), ["error", "state:idle"]);
      h.session.delivered(b.pings.at(-1)!);
      void h.session.drop();
    }
    await h.tick(RECONNECT_GRACE_MS);
    assert.deepEqual(h.raised, resumed ? [] : [failedItem()]);
  }
});

test("no item holds text of the question or the answer; the answer is in the history", async (t) => {
  for (const [what, script, want] of [
    ["answer", async (_r, cb) => cb.onDelta("Gizli cevap."), answerItem()],
    ["empty", async () => {}, item(HANDOVER_NOTICE.noTextTitle)],
    ["partial", async (_r, cb) => (cb.onDelta("Gizli yarım"), { error: "boom" }), failedItem()],
  ] as Array<[string, Script, RaiseInput]>) {
    await freshTimers(t);
    const h = harness(t, script);
    h.text("t1", "gizli soru");
    const ended = h.session.drop();
    await settle();
    await h.tick(RECONNECT_GRACE_MS);
    assert.deepEqual(h.raised, [want], what);
    assert.doesNotMatch(JSON.stringify(h.raised), /gizli/i);
    assert.ok(await isDone(ended));
    if (what === "answer") assert.ok(h.log().some((e) => e.kind === "assistant" && e.text === "Gizli cevap."));
  }
});

test("an answer the log could not take is written again; the item never points to a missing answer", async (t) => {
  for (const failures of [1, 2]) {
    await freshTimers(t);
    const log = new ConversationLog(join(base, `unlogged${failures}`), undefined, () => {});
    const open = log.session.bind(log);
    const saved: string[] = [];
    log.session = (id) => {
      const slog = open(id);
      let left = failures;
      slog.append = async (e) => {
        if (e.kind !== "assistant") return true;
        if (left-- > 0) return false;
        saved.push(e.text);
        return true;
      };
      return slog;
    };
    const h = harness(t, async (_r, cb) => cb.onDelta("Cevap."), { log });
    h.text("t1");
    void h.session.drop();
    await settle();
    await h.tick(RECONNECT_GRACE_MS);
    assert.deepEqual(saved, failures === 1 ? ["Cevap."] : []);
    assert.deepEqual(h.raised, [failures === 1 ? answerItem() : { ...item(HANDOVER_NOTICE.failedTitle), body: HANDOVER_NOTICE.lostBody }]);
  }
});

// ---------------------------------------------------------------- delivery check

test("an answer without a pong is sent again on resume, a confirmed one is not", async (t) => {
  for (const pong of [false, true]) {
    await freshTimers(t);
    const h = harness(t, async (_r, cb) => cb.onDelta("Cevap."));
    h.text("t1");
    await settle();
    assert.equal(h.session.pending, true);
    if (pong) h.session.delivered(h.first.pings.at(-1)!);
    assert.equal(h.session.pending, !pong);
    const ended = h.session.drop();
    if (pong) {
      assert.ok(await isDone(ended));
      continue;
    }
    const b = h.resume();
    assert.deepEqual(b.shape(), ["assistant_done:Cevap.", "state:idle"]);
    assert.equal(h.session.pending, true, "the new socket has to confirm it too");
    void h.session.drop();
    await h.tick(RECONNECT_GRACE_MS);
    assert.deepEqual(h.raised, [answerItem()]);
  }
});

test("the socket dies while the turn is winding down: the held answer is not mistaken for a running turn", async (t) => {
  const h = harness(t, async (_r, cb) => cb.onDelta("Cevap."));
  // The drop comes with the final frame itself, before the turn's last steps.
  let dropped: Promise<void> | undefined;
  const send = h.first.send;
  h.first.checkpoint = () => {};
  (h.session as unknown as { send: (f: ServerFrame) => void }).send = (f) => {
    send(f);
    if (f.type === "assistant_done") queueMicrotask(() => (dropped = h.session.drop()));
  };
  h.text("t1");
  await settle();
  assert.ok(dropped);
  const b = h.resume();
  assert.deepEqual(b.shape(), ["assistant_done:Cevap.", "state:idle"]);
  void h.session.drop();
  await h.session.close("server_shutdown");
  assert.deepEqual(h.raised, [answerItem()], "one item, no failure next to it");
});

// ---------------------------------------------------------------- confirmations

test("a card open at the drop: the same card on resume, approval runs the tool once", async (t) => {
  let ran = 0;
  const h = harness(t, async (req, cb) => {
    if ((await useTool(req, `${HA}lock__unlock`)).behavior === "allow") ran++;
    cb.onDelta("Tamam.");
  });
  h.text("t1");
  await settle();
  const card = h.first.of("confirm_request")[0]!;
  void h.session.drop();
  await h.tick(20_000);
  // An answer that was still on its way from the old socket approves nothing.
  h.send({ type: "confirm_response", requestId: card.requestId, approved: true });
  await settle();
  assert.equal(ran, 0);
  const b = h.resume();
  assert.deepEqual(b.shape(), ["state:awaiting_confirm", "assistant_delta:", "confirm_request"]);
  assert.deepEqual(b.of("confirm_request")[0], card, "same requestId and expiresAt");
  h.send({ type: "confirm_response", requestId: card.requestId, approved: true });
  h.send({ type: "confirm_response", requestId: card.requestId, approved: true });
  await settle();
  assert.equal(ran, 1);
  assert.equal(b.of("assistant_done")[0]?.text, "Tamam.");
});

test("a card nobody answers: denied by its own timeout, the tool does not run", async (t) => {
  let ran = 0;
  const h = harness(t, async (req, cb) => {
    if ((await useTool(req, `${HA}lock__unlock`)).behavior === "allow") ran++;
    cb.onDelta("Onay gelmedi.");
  });
  h.text("t1");
  await settle();
  const ended = h.session.drop();
  await h.tick(60_000);
  assert.ok(await isDone(ended));
  assert.equal(ran, 0);
  assert.deepEqual(h.raised, [answerItem()]);
  assert.ok(h.log().some((l) => l.kind === "permission" && l.decision === "deny" && l.by === "timeout"));
});

test("a card opened while detached is shown on resume with its own time", async (t) => {
  const go = deferred();
  const h = harness(t, async (req) => {
    await go.promise;
    await useTool(req, `${HA}lock__unlock`);
  });
  h.text("t1");
  await settle();
  void h.session.drop();
  go.resolve();
  await settle();
  const opened = Date.now();
  await h.tick(10_000);
  const b = h.resume();
  assert.equal(b.of("confirm_request")[0]?.expiresAt, opened + 60_000);
  await h.tick(50_000);
  assert.deepEqual(b.of("confirm_resolved").map((f) => [f.approved, f.by]), [[false, "timeout"]]);
});

test("a spoken answer whose socket was lost: evet approves nothing, hayır still denies", async (t) => {
  for (const [said, resumedFirst] of [["evet", false], ["evet", true], ["hayır", false]] as const) {
    await freshTimers(t);
    const stt = deferred<{ text: string }>();
    let result: string | undefined;
    const h = harness(
      t,
      async (req) => {
        result = (await useTool(req, `${HA}lock__unlock`)).behavior;
      },
      { stt: { transcribe: () => stt.promise } },
    );
    h.text("t1");
    await settle();
    h.send({ type: "audio", id: "a1", mime: "audio/webm", data: "AAAA" });
    void h.session.drop();
    let b = resumedFirst ? h.resume() : undefined;
    stt.resolve({ text: said });
    await settle();
    if (said === "hayır") {
      assert.equal(result, "deny");
      continue;
    }
    assert.equal(result, undefined, "the card is still open");
    b ??= h.resume();
    const card = b.of("confirm_request")[0]!;
    h.send({ type: "confirm_response", requestId: card.requestId, approved: true });
    await settle();
    assert.equal(result, "allow");
    assert.equal(h.calls.length, 1, "the utterance starts no turn");
  }
});

// ---------------------------------------------------------------- writes run once

test("a write running at the drop finishes once and its answer is handed over", async (t) => {
  const tool = deferred();
  let writes = 0;
  const h = harness(t, async (req, cb) => {
    assert.equal((await useTool(req, `${HA}intent__HassTurnOn`, { name: "x" })).behavior, "allow");
    writes++;
    await tool.promise;
    cb.onDelta("Açtım.");
  });
  h.text("t1");
  await settle();
  void h.session.drop();
  tool.resolve();
  await settle();
  const b = h.resume();
  assert.deepEqual(b.shape(), ["assistant_done:Açtım.", "state:idle"]);
  assert.equal(writes, 1);
  assert.equal(h.calls.length, 1);
});

test("a message id from before the detach starts nothing: busy while its turn runs, else bad_request", async (t) => {
  const go = deferred();
  const h = harness(t, async () => go.promise);
  h.text("t1");
  await settle();
  void h.session.drop();
  const b = h.resume();
  h.text("t1");
  h.send({ type: "audio", id: "t1", mime: "audio/webm", data: "AAAA" });
  await settle();
  assert.equal(h.calls[0]!.signal.aborted, false, "a resend is no barge-in");
  go.resolve();
  await settle();
  h.text("t1");
  await settle();
  assert.deepEqual(b.of("error").map((e) => [e.id, e.code]), [["t1", "busy"], ["t1", "busy"], ["t1", "bad_request"]]);
  assert.equal(h.calls.length, 1);
});

test("a waiting barge-in whose socket is lost runs once: its id is refused on the next socket, text and audio", async (t) => {
  for (const type of ["user_text", "audio"] as const) {
    for (const finished of [true, false]) {
      await freshTimers(t);
      const winding = deferred();
      const second = deferred();
      const h = harness(t, () => (h.calls.length > 1 ? second.promise : winding.promise), { stt: { transcribe: async () => ({ text: "ışığı aç" }) } });
      const say = () => (type === "audio" ? h.send({ type, id: "t2", mime: "audio/webm", data: "AAAA" }) : h.text("t2"));
      h.text("t1");
      await settle();
      void h.session.drop();
      h.resume();
      say();
      await settle();
      void h.session.drop();
      winding.resolve();
      await settle();
      assert.equal(h.calls.length, 2, "the accepted message still runs");
      if (finished) second.resolve();
      await settle();
      const b = h.resume();
      say();
      await settle();
      assert.deepEqual(b.of("error").map((e) => [e.id, e.code]), [["t2", finished ? "bad_request" : "busy"]]);
      assert.equal(h.calls.length, 2);
      assert.equal(h.calls[1]!.signal.aborted, false);
      second.resolve();
    }
  }
});

// ---------------------------------------------------------------- stop and new messages

test("an utterance still transcribed at the resume is named, so Durdur stops it; without a turn idle follows", async (t) => {
  for (const how of ["cancel", "empty", "turn"] as const) {
    await freshTimers(t);
    const stt = deferred<{ text: string }>();
    const h = harness(t, async (_r, cb) => cb.onDelta("Açtım."), { stt: { transcribe: () => stt.promise } });
    h.send({ type: "audio", id: "a1", mime: "audio/webm", data: "AAAA" });
    await settle();
    void h.session.drop();
    const b = h.resume();
    assert.deepEqual(b.shape(), ["state:thinking", "assistant_delta:"]);
    assert.equal(b.of("assistant_delta")[0]?.id, "a1");
    if (how === "cancel") h.send({ type: "cancel", id: "a1" });
    stt.resolve({ text: how === "empty" ? "" : "ışığı aç" });
    await settle();
    assert.equal(h.calls.length, how === "turn" ? 1 : 0);
    assert.equal(b.shape().at(-1), "state:idle");
    assert.equal(b.shape().filter((s) => s === "state:idle").length, 1);
  }
});

/** What a client that only knows this socket can stop: the messages named since the last `state idle` (none while idle). */
function stoppable(s: Socket): string[] {
  const from = s.frames.map((f) => f.type === "state" && f.state === "idle").lastIndexOf(true) + 1;
  const active = s.frames.slice(from).some((f) => f.type === "state");
  return active ? [...new Set(s.frames.slice(from).flatMap((f) => (f.type === "assistant_delta" ? [f.id] : [])))] : [];
}

test("the socket is lost again while a barge-in waits: the old turn's idle does not hide the waiting message", async (t) => {
  for (const how of ["turn", "cancel", "phrase"] as const) {
    await freshTimers(t);
    const winding = deferred();
    const second = deferred();
    const h = harness(t, () => (h.calls.length > 1 ? second.promise : winding.promise), {
      ...(how === "phrase" ? { misunderstood: { keepsMisunderstood: true, recordMisunderstood: async () => "created" as const } } : {}),
    });
    h.text("t1");
    await settle();
    void h.session.drop();
    h.resume();
    h.text("t2", how === "phrase" ? "yanlış anladın" : "dur, başka bir şey");
    await settle();
    void h.session.drop();
    const b = h.resume();
    assert.deepEqual(stoppable(b), ["t2"]);
    if (how === "cancel") h.send({ type: "cancel", id: "t2" });
    // Looked at right behind the old turn's idle, before the new turn has sent any text.
    winding.resolve();
    await settle();
    assert.equal(h.calls.length, how === "turn" ? 2 : 1);
    assert.deepEqual(stoppable(b), how === "turn" ? ["t2"] : []);
    second.resolve();
    await settle();
    assert.equal(b.shape().at(-1), "state:idle");
    assert.equal(h.session.pending, how !== "cancel", "the answer only waits for its pong");
    // Nothing is left named: a later turn ends with a plain idle.
    h.text("t3");
    await settle();
    assert.equal(b.shape().at(-1), "state:idle");
  }
});

test("two utterances still transcribed at the resume: one that ends without a turn does not hide the other", async (t) => {
  for (const [ends, how] of [["a1", "empty"], ["a2", "empty"], ["a1", "error"], ["a1", "cancel"]] as const) {
    await freshTimers(t);
    const stt = [deferred<{ text: string }>(), deferred<{ text: string }>()];
    let n = 0;
    const h = harness(t, async (_r, cb) => cb.onDelta("Açtım."), { stt: { transcribe: () => stt[n++]!.promise } });
    for (const id of ["a1", "a2"]) h.send({ type: "audio", id, mime: "audio/webm", data: "AAAA" });
    await settle();
    void h.session.drop();
    const b = h.resume();
    assert.deepEqual(stoppable(b), ["a1", "a2"]);
    const [gone, left] = ends === "a1" ? [stt[0]!, stt[1]!] : [stt[1]!, stt[0]!];
    if (how === "cancel") h.send({ type: "cancel", id: ends });
    gone.resolve(how === "error" ? (Promise.reject(new Error("stt down")) as never) : { text: "" });
    await settle();
    const other = ends === "a1" ? "a2" : "a1";
    assert.deepEqual(stoppable(b), [other]);
    assert.ok(b.shape().includes("state:idle"), "a client that waits for the idle of what it stopped still gets one");
    left.resolve({ text: "ışığı aç" });
    await settle();
    assert.equal(h.calls.length, 1);
    assert.equal(b.of("assistant_done").at(-1)?.id, other);
    assert.equal(b.shape().at(-1), "state:idle");
  }
});

test("cancel after a resume aborts the turn; no item afterwards", async (t) => {
  const h = harness(t, (req) => new Promise((r) => req.signal.addEventListener("abort", () => r())));
  h.text("t1");
  await settle();
  void h.session.drop();
  const b = h.resume();
  h.send({ type: "cancel", id: "t1" });
  await settle();
  assert.equal(h.calls[0]!.signal.aborted, true);
  assert.equal(b.shape().at(-1), "state:idle");
  assert.ok(await isDone(h.session.drop()));
  assert.deepEqual(h.raised, []);
});

test("Durdur just before the drop: the session closes, no item", async (t) => {
  const end = deferred();
  const h = harness(t, async () => end.promise);
  h.text("t1");
  await settle();
  h.send({ type: "cancel", id: "t1" });
  const ended = h.session.drop();
  assert.equal(h.session.detached, false);
  end.resolve();
  assert.ok(await isDone(ended));
  assert.deepEqual(h.raised, []);
});

test("a new message in a resumed turn stops it, waits for its end, then runs; a second one meanwhile is busy", async (t) => {
  const winding = deferred();
  const h = harness(t, async (req, cb) => {
    if (h.calls.length > 1) return cb.onDelta("İkinci.");
    await new Promise<void>((r) => req.signal.addEventListener("abort", () => r()));
    await winding.promise;
  });
  h.text("t1");
  await settle();
  void h.session.drop();
  const b = h.resume();
  h.text("t2", "dur, başka bir şey");
  h.text("t3");
  await settle();
  assert.equal(h.calls[0]!.signal.aborted, true);
  assert.equal(h.calls.length, 1, "waits for the old turn");
  assert.deepEqual(b.of("error").map((e) => [e.id, e.code]), [["t3", "busy"]]);
  winding.resolve();
  await settle();
  assert.equal(h.calls.length, 2);
  assert.equal(b.of("assistant_done").at(-1)?.text, "İkinci.");
});

test("a barge-in that is cancelled or loses its socket while it waits", async (t) => {
  for (const how of ["cancel", "drop"] as const) {
    await freshTimers(t);
    const winding = deferred();
    const h = harness(t, async (_req, cb) => {
      if (h.calls.length > 1) return cb.onDelta("İkinci.");
      await winding.promise;
    });
    h.text("t1");
    await settle();
    void h.session.drop();
    h.resume();
    h.text("t2");
    await settle();
    if (how === "cancel") h.send({ type: "cancel", id: "t2" });
    else void h.session.drop();
    winding.resolve();
    await settle();
    assert.equal(h.calls.length, how === "cancel" ? 1 : 2);
    await h.tick(RECONNECT_GRACE_MS);
    assert.deepEqual(h.raised, how === "cancel" ? [] : [answerItem("t2")]);
  }
});

test("without a resume a message during a turn stays busy; with a card open too", async (t) => {
  const h = harness(t, async (req) => void (await useTool(req, `${HA}lock__unlock`)));
  h.text("t1");
  await settle();
  h.text("t2");
  void h.session.drop();
  const b = h.resume();
  h.text("t3");
  await settle();
  assert.deepEqual(h.first.of("error").map((e) => [e.id, e.code]), [["t2", "busy"]]);
  assert.deepEqual(b.of("error").map((e) => [e.id, e.code]), [["t3", "busy"]]);
  assert.equal(h.calls[0]!.signal.aborted, false);
});

// ---------------------------------------------------------------- pc_wake (T78.1)

/** A turn that runs the real wake tool; its notices go to the same list as the session's. */
function wakeHarness(t: TestContext, extra: Partial<SessionDeps> = {}) {
  const listeners = new Set<() => void>();
  // As in index.ts: the calls a failure notice already covers.
  const reported = new Set<string>();
  const h = harness(t, async (req, cb) => {
    const toolUseID = `tu-wake-${h.calls.length}`;
    const allowed = await req.canUseTool(WAKE, {}, { signal: req.signal, toolUseID } as Parameters<TurnRequest["canUseTool"]>[2]);
    assert.equal(allowed.behavior, "allow");
    const tool = wakeTool({
      wake: { wake: async () => ({ result: "sent", waitS: 240 }) },
      state: () => "off",
      subscribe: (l) => {
        const up = () => l({ state: "full" } as Parameters<typeof l>[0]);
        listeners.add(up);
        return () => listeners.delete(up);
      },
      notify: async (n) => h.raised.push(n),
      reported: (id) => reported.has(id),
    });
    const r = await tool.handler({}, { origin: {}, toolUseID, signal: req.signal });
    cb.onToolResult?.(toolUseID, WAKE, r.isError);
    cb.onDelta(r.user?.text ?? "");
  }, { wakeReported: (ids) => ids.forEach((id) => reported.add(id)), ...extra });
  return { ...h, up: () => [...listeners].forEach((up) => up()) };
}

test("pc_wake: a drop during the wait gives only the turn's answer", async (t) => {
  const h = wakeHarness(t);
  h.text("t1", "bilgisayarı aç");
  await settle();
  void h.session.drop();
  await h.tick(30_000);
  h.up();
  await settle();
  await h.tick(DETACHED_TURN_MAX_MS * 2);
  assert.deepEqual(h.raised, [answerItem()]);
});

test("pc_wake: Durdur during the wait, before or after a handover, gives exactly the tool's one item", async (t) => {
  for (const handover of [false, true]) {
    await freshTimers(t);
    const h = wakeHarness(t);
    h.text("t1", "bilgisayarı aç");
    await settle();
    if (handover) {
      void h.session.drop();
      h.resume();
    }
    h.send({ type: "cancel", id: "t1" });
    await settle();
    void h.session.drop();
    await h.tick(10_000);
    h.up();
    await settle();
    await h.tick(DETACHED_TURN_MAX_MS * 2);
    assert.deepEqual(h.raised.map((n) => [n.source, n.body]), [["pc-wake", "Bilgisayar açıldı."]]);
  }
});

test("pc_wake: a shutdown during a detached wait raises the failure item only; another wake, stopped earlier, still tells its outcome", async (t) => {
  for (const earlier of [false, true]) {
    await freshTimers(t);
    const h = wakeHarness(t);
    if (earlier) {
      h.text("t0", "bilgisayarı aç");
      await settle();
      h.send({ type: "cancel", id: "t0" });
      await settle();
    }
    h.text("t1", "bilgisayarı aç");
    await settle();
    void h.session.drop();
    await h.session.close("server_shutdown");
    // The PC comes up in the process's last seconds: every wait still open would raise now.
    h.up();
    await settle();
    assert.deepEqual(
      h.raised.map((n) => [n.source, n.body]),
      [["turn", failedItem(true).body], ...(earlier ? [["pc-wake", "Bilgisayar açıldı."]] : [])],
    );
  }
});

test("pc_wake: the 120 s limit during the wait gives the tool's item and no failure item", async (t) => {
  const h = wakeHarness(t);
  // Dropped right away, so the limit comes before the tool's own 120 s are over.
  h.text("t1", "bilgisayarı aç");
  void h.session.drop();
  await h.tick(5);
  const s = h.session as unknown as { onDetachLimit(): void };
  s.onDetachLimit();
  await settle();
  await h.tick(DETACHED_TURN_MAX_MS);
  assert.deepEqual(h.raised.map((n) => n.source), ["pc-wake"]);
});

test("the 120 s limit after pc_wake has answered is an ordinary failure: one item", async (t) => {
  const never = deferred();
  const h = harness(t, async (req, cb) => {
    await useTool(req, WAKE);
    cb.onToolResult?.(`tu-${WAKE}`, WAKE, false);
    await never.promise;
  });
  h.text("t1", "bilgisayarı aç");
  await settle();
  void h.session.drop();
  await h.tick(DETACHED_TURN_MAX_MS);
  assert.deepEqual(h.raised, [failedItem(true)]);
  never.resolve();
});

// ---------------------------------------------------------------- text and speech

const speechOn: ClientFrame = { type: "speech_prefs", enabled: true, mode: "audio" };

test("cut after the first delta: no more deltas, the full text at the end, no speech", async (t) => {
  const go = deferred();
  const h = harness(t, async (_r, cb) => {
    cb.onDelta("Birinci cümle. ");
    await go.promise;
    cb.onDelta("İkinci cümle.");
  });
  h.send(speechOn);
  h.text("t1");
  await settle();
  void h.session.drop();
  const b = h.resume();
  h.send(speechOn);
  go.resolve();
  await settle();
  assert.deepEqual(b.shape(), ["state:thinking", "assistant_delta:", "assistant_done:Birinci cümle. İkinci cümle.", "state:idle"]);
});

test("cut before the first word: streamed and spoken normally, seq from 0; silent for another kind of client", async (t) => {
  for (const kind of ["android", "web"]) {
    await freshTimers(t);
    const go = deferred();
    const h = harness(t, async (_r, cb) => {
      await go.promise;
      cb.onDelta("Merhaba.");
    });
    h.send(speechOn);
    h.text("t1");
    await settle();
    void h.session.drop();
    const b = h.resume(kind);
    go.resolve();
    await settle();
    assert.equal(b.of("assistant_delta").at(-1)?.text, "Merhaba.");
    assert.deepEqual(b.of("speech_chunk").map((f) => f.seq), kind === "android" ? [0] : []);
    assert.equal(h.session.info.client, kind);
  }
});

test("speech is off after a detach until the client asks again", async (t) => {
  const h = harness(t, async (_r, cb) => {
    if (h.calls.length === 1) return;
    cb.onDelta("Selam.");
  });
  h.send(speechOn);
  h.text("t1");
  void h.session.drop();
  await settle();
  const b = h.resume();
  h.text("t2");
  await settle();
  assert.equal(b.of("speech_chunk").length, 0);
  h.send(speechOn);
  h.text("t3");
  await settle();
  assert.equal(b.of("speech_chunk").length, 1);
});

// ---------------------------------------------------------------- records, shutdown, voice, tier 0

test("drop, resume, drop, end: every record once, and the device stays busy until the turn ends", async (t) => {
  const go = deferred();
  const h = harness(t, async (_r, cb) => {
    await go.promise;
    cb.onDelta("Bitti.");
  });
  h.text("t1");
  await settle();
  const ended = h.session.drop();
  h.resume();
  assert.equal(h.session.drop(), ended);
  assert.equal(h.session.drop(), ended, "a second drop changes nothing");
  assert.deepEqual(h.maintenance, { started: 1, ended: 0 });
  go.resolve();
  await h.tick(RECONNECT_GRACE_MS);
  await ended;
  assert.deepEqual(h.maintenance, { started: 1, ended: 1 });
  const kinds = h.log().map((l) => l.kind);
  for (const kind of ["session_start", "user", "assistant", "usage", "session_end"]) {
    assert.equal(kinds.filter((k) => k === kind).length, 1, kind);
  }
  assert.equal(kinds.at(-1), "session_end");
  assert.equal(h.raised.length, 1);
});

test("shutdown: a held answer and a running turn each raise one item before close() resolves", async (t) => {
  for (const held of [true, false]) {
    await freshTimers(t);
    const h = harness(t, async (req, cb) => {
      if (held) return cb.onDelta("Cevap.");
      await new Promise<void>((r) => req.signal.addEventListener("abort", () => r()));
    });
    h.text("t1");
    void h.session.drop();
    await settle();
    await h.session.close("server_shutdown");
    assert.deepEqual(h.raised, [held ? answerItem() : failedItem()]);
    assert.throws(() => h.resume(), /not detached/);
  }
});

test("close() resolves only after the inbox took the item", async (t) => {
  const stored = deferred();
  const h = harness(t, async (_r, cb) => cb.onDelta("Cevap."));
  const center = (h.session as unknown as { deps: SessionDeps }).deps.notifications!;
  center.raise = async () => {
    await stored.promise;
    return { ok: false, reason: "full" };
  };
  h.text("t1");
  void h.session.drop();
  await settle();
  const closed = h.session.close("server_shutdown");
  assert.equal(await isDone(closed, 100), false);
  stored.resolve();
  assert.ok(await isDone(closed));
});

test("shutdown with a socket: an unconfirmed answer is raised, a running turn is not", async (t) => {
  for (const answered of [true, false]) {
    await freshTimers(t);
    const h = harness(t, async (req, cb) => {
      if (answered) return cb.onDelta("Cevap.");
      await new Promise<void>((r) => req.signal.addEventListener("abort", () => r()));
    });
    h.text("t1");
    await settle();
    await h.session.close("server_shutdown");
    assert.deepEqual(h.raised, answered ? [answerItem()] : []);
  }
});

test("a drop during transcription: the turn still runs; its transcript is sent again on resume", async (t) => {
  const stt = deferred<{ text: string }>();
  const h = harness(t, async (_r, cb) => cb.onDelta("Saat üç."), { stt: { transcribe: () => stt.promise } });
  h.send({ type: "audio", id: "a1", mime: "audio/webm", data: "AAAA" });
  await settle();
  void h.session.drop();
  assert.equal(h.session.detached, true);
  stt.resolve({ text: "saat kaç" });
  await settle();
  assert.equal(h.calls.length, 1);
  const b = h.resume();
  assert.equal(b.of("transcript")[0]?.text, "saat kaç");
  assert.deepEqual(b.shape(), ["transcript", "assistant_done:Saat üç.", "state:idle"]);
});

test("a transcription that fails while detached is a failure item", async (t) => {
  for (const text of [undefined, ""]) {
    await freshTimers(t);
    const h = harness(t, async () => {}, {
      stt: {
        transcribe: async () => {
          if (text === undefined) throw new Error("down");
          return { text };
        },
      },
    });
    h.send({ type: "audio", id: "a1", mime: "audio/webm", data: "AAAA" });
    void h.session.drop();
    await h.tick(RECONNECT_GRACE_MS);
    assert.deepEqual(h.raised, [failedItem()]);
  }
});

test("a tier-0 call running at the drop ends the same way", async (t) => {
  const call = deferred();
  const plan = { rule: "r", service: "home-assistant", tool: "intent__HassTurnOn", messages: { unavailable: "Ev yanıt vermiyor." } };
  const h = harness(t, async () => assert.fail("no model turn"), {
    router: { route: () => ({ tier: 0, model: "m", direct: plan }) } as unknown as SessionDeps["router"],
    direct: {
      callTool: async () => {
        await call.promise;
        throw new Error("down");
      },
    } as unknown as SessionDeps["direct"],
  });
  h.text("t1");
  await settle();
  void h.session.drop();
  call.resolve();
  await h.tick(RECONNECT_GRACE_MS);
  assert.deepEqual(h.raised, [answerItem()]);
});

// ---------------------------------------------------------------- push notifications (T60)

function pushHarness(t: TestContext, script: Script) {
  const pushed: string[][] = [];
  const h = harness(t, script, { push: { answer: (...a) => void pushed.push(a) } });
  return { ...h, pushed, visible: (visible: boolean) => h.send({ type: "visibility", visible }) };
}

test("push: an answer that ends while the app is not in front goes out at once, one in front does not", async (t) => {
  const go = deferred();
  const h = pushHarness(t, async (_r, cb) => {
    await go.promise;
    cb.onDelta("Hava güneşli.");
  });
  const [listener] = [...h.attached] as Array<{ visible(): boolean }>;
  h.text("t1");
  await settle();
  assert.equal(listener?.visible(), true, "a client that says nothing counts as in front");
  h.visible(false);
  assert.equal(listener?.visible(), false);
  go.resolve();
  await settle();
  assert.deepEqual(h.pushed, [["phone", "t1", "Hava güneşli."]]);
  h.visible(true);
  h.text("t2");
  await settle();
  assert.equal(h.pushed.length, 1);
});

test("push: without a socket the answer goes out with its inbox item, not when the device came back in time", async (t) => {
  const h = pushHarness(t, async (_r, cb) => {
    cb.onDelta("Tamam.");
  });
  h.text("t1");
  await settle();
  void h.session.drop();
  h.resume();
  await h.tick(RECONNECT_GRACE_MS);
  assert.deepEqual(h.pushed, []);
  void h.session.drop();
  await h.tick(RECONNECT_GRACE_MS);
  assert.deepEqual(h.raised, [answerItem()]);
  assert.deepEqual(h.pushed, [["phone", "t1", "Tamam."]]);
});

for (const visible of [false, true]) {
  test(`push: an app that comes back within the grace, ${visible ? "in front: none" : "in the background: once it says so"}`, async (t) => {
    const go = deferred();
    const h = pushHarness(t, async (r, cb) => {
      if (r.prompt.includes("bekle")) await go.promise;
      cb.onDelta("Tamam.");
    });
    h.visible(true);
    h.text("t1", "bekle");
    await settle();
    void h.session.drop();
    go.resolve(); // done while no socket is there
    await settle();
    h.resume();
    h.text("t2", "sonra"); // done before the app has said where it is
    await settle();
    assert.deepEqual(h.pushed, [], "not known yet");
    h.visible(visible);
    assert.deepEqual(h.pushed.map((p) => p[1]), visible ? [] : ["t1", "t2"]);
    h.visible(false);
    assert.equal(h.pushed.length, visible ? 0 : 2);
  });
}

test("push: an app that comes back and goes again without a word gets it when the session ends", async (t) => {
  const h = pushHarness(t, async (_r, cb) => {
    cb.onDelta("Tamam.");
  });
  h.text("t1");
  await settle();
  void h.session.drop();
  h.resume();
  h.session.delivered(99); // the page confirmed it, in the background
  await h.session.close("socket_closed");
  assert.deepEqual(h.pushed, [["phone", "t1", "Tamam."]]);
});

test("push: not what the user stopped, a failure or an answer without text", async (t) => {
  const go = deferred();
  const h = pushHarness(t, async (r, cb) => {
    await go.promise;
    if (r.prompt.includes("hata")) throw new Error("model down");
    if (!r.prompt.includes("boş")) cb.onDelta("Yarım");
  });
  h.visible(false);
  h.text("t1", "dur");
  await settle();
  h.send({ type: "cancel", id: "t1", stop: true });
  go.resolve();
  await settle();
  h.text("t2", "hata");
  await settle();
  h.text("t3", "boş");
  await settle();
  assert.deepEqual(h.pushed, []);
  h.text("t4", "dört");
  await settle();
  assert.deepEqual(h.pushed, [["phone", "t4", "Yarım"]]);
});
