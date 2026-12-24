/**
 * The device's own conversation (T88, docs/02 §Conversation restore): what a reloaded page gets back
 * (`conversation_request`) and one turn by its id (`turn_request`), from the log files up to the frames.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { ConversationLog, MAX_CONVERSATION_ITEMS, type LogEntry } from "../src/conversation-log.js";
import { DeviceRegistry, type ContinuityPort } from "../src/device-registry.js";
import type { AttemptOutcome, AttemptRequest, ModelProvider, ProviderSession } from "../src/model-provider.js";
import { PermissionPolicy } from "../src/permissions.js";
import type { ServerFrame } from "../src/protocol.js";
import { Session, type SessionDeps, type SessionRegistry } from "../src/session.js";

const base = mkdtempSync(join(tmpdir(), "shadow-restore-test-"));
after(() => rmSync(base, { recursive: true, force: true }));

const MIN = 60_000;
const WINDOW = 30 * MIN;
const NOW = Date.now();
let counter = 0;

/** A log whose clock is set per line (minutes before NOW). */
function store(dir = join(base, `d${++counter}`)) {
  let at = NOW;
  const log = new ConversationLog(dir, () => new Date(at));
  return {
    dir,
    log,
    async write(sessionId: string, device: string, lines: Array<[number, LogEntry]>, end = true) {
      at = NOW - (lines[0]?.[0] ?? 0) * MIN;
      const s = log.session(sessionId);
      void s.append({ kind: "session_start", device });
      for (const [ago, e] of lines) {
        at = NOW - ago * MIN;
        void s.append(e);
      }
      if (end) void s.append({ kind: "session_end", reason: "socket_closed" });
      await s.flush();
      at = NOW;
      return s;
    },
  };
}

const user = (id: string, text = `soru ${id}`): LogEntry => ({ kind: "user", id, text, source: "text" });
const answer = (id: string, text = `cevap ${id}`, cancelled = false): LogEntry => ({ kind: "assistant", id, text, ...(cancelled ? { cancelled } : {}) });
const route = (id: string): LogEntry => ({ kind: "route", id, tier: 1 });
const brief = (items: Array<{ id: string; role: string; state?: string }>) => items.map((i) => `${i.id}:${i.role}${i.state ? `:${i.state}` : ""}`);

test("the last conversation of exactly this device, across its sessions, oldest first", async () => {
  const s = store();
  await s.write("a", "phone", [[40, user("t1")], [39, answer("t1")]]);
  await s.write("b", "phone", [[20, user("t2")], [19, answer("t2")]]);
  await s.write("c", "browser", [[5, user("x1")], [4, answer("x1")]]);
  await s.write("d", "phone#delayed", [[3, user("x2")], [2, answer("x2")]]);
  await s.write("e", "phone-2", [[3, user("x3")], [2, answer("x3")]]);
  assert.deepEqual(brief(await s.log.conversation("phone", WINDOW)), ["t1:user", "t1:assistant", "t2:user", "t2:assistant"]);
  assert.deepEqual(await s.log.conversation("tablet", WINDOW), []);
});

test("a pause longer than the window ends it; an old conversation does not come back", async () => {
  const s = store();
  await s.write("a", "phone", [[80, user("t1")], [79, answer("t1")], [20, user("t2")], [19, answer("t2")]]);
  assert.deepEqual(brief(await s.log.conversation("phone", WINDOW)), ["t2:user", "t2:assistant"]);
  assert.deepEqual(await s.log.conversation("phone", 10 * MIN), []);
});

test("an old folder counts by when its file was written; a file not written for a day is not read", async () => {
  const s = store();
  const slog = await s.write("a", "phone", [[3 * 24 * 60, user("t1")], [3 * 24 * 60, answer("t1")], [2, user("t2")], [1, answer("t2")]]);
  assert.deepEqual(brief(await s.log.conversation("phone", WINDOW)), ["t2:user", "t2:assistant"]);
  const old = new Date(NOW - 25 * 60 * MIN);
  utimesSync(slog.file, old, old);
  assert.deepEqual(await s.log.conversation("phone", WINDOW), []);
});

test("states: stopped, failed, cut off; a running turn and a spoken yes to a card are not marked", async () => {
  const s = store();
  await s.write("a", "phone", [
    [9, user("stopped")], [9, route("stopped")], [9, answer("stopped", "yarım", true)],
    [8, user("failed")], [8, { kind: "error", id: "failed", code: "model_error", message: "x" }],
    [7, user("yes", "evet")],
    [6, user("cut")], [6, route("cut")],
  ]);
  await s.write("b", "phone", [[1, user("runs")], [1, route("runs")]], false);
  const want = ["stopped:user", "stopped:assistant:cancelled", "failed:user:unanswered", "yes:user", "cut:user:unanswered"];
  assert.deepEqual(brief(await s.log.conversation("phone", WINDOW)), [...want, "runs:user"]);
  // Another process: the open session was cut off with the Core.
  assert.deepEqual(brief(await new ConversationLog(s.dir).conversation("phone", WINDOW)), [...want, "runs:user:unanswered"]);
});

test("an answer written once more is one message; at most MAX_CONVERSATION_ITEMS, the newest", async () => {
  const s = store();
  await s.write("a", "phone", [[5, user("t1")], [5, answer("t1", "eski")], [4, answer("t1", "yeni")]]);
  assert.deepEqual((await s.log.conversation("phone", WINDOW)).map((i) => i.text), ["soru t1", "yeni"]);
  const many = store();
  await many.write("a", "phone", Array.from({ length: 80 }, (_, i): [number, LogEntry] => [10 - i / 10, user(`m${i}`)]));
  const got = await many.log.conversation("phone", WINDOW);
  assert.equal(got.length, MAX_CONVERSATION_ITEMS);
  assert.equal(got.at(-1)?.id, "m79");
});

test("one turn by id: only of the given devices, of any age in the history", async () => {
  const s = store();
  await s.write("a", "phone", [[3 * 24 * 60, user("t1")], [3 * 24 * 60, answer("t1", "uzun cevap")]]);
  await s.write("b", "browser", [[5, user("x1")], [5, answer("x1")]]);
  assert.deepEqual((await s.log.turn(["phone"], "t1"))?.items.map((i) => i.text), ["soru t1", "uzun cevap"]);
  assert.equal(await s.log.turn(["phone"], "x1"), undefined);
  assert.equal(await s.log.turn(["phone"], "t"), undefined);
});

// ---------------------------------------------------------------- the frames

function session(log: ConversationLog, device: string, extra: Partial<SessionDeps> = {}) {
  const frames: ServerFrame[] = [];
  let runs = 0;
  const sessionId = `sess${++counter}`;
  const s = new Session(
    {
      agent: {
        runTurn: async (_req, cb) => {
          runs++;
          cb.onDelta("Cevap.");
          return { text: "Cevap.", inputTokens: 1, outputTokens: 1, durationMs: 1 };
        },
      },
      policy: new PermissionPolicy([]),
      router: { route: () => ({ model: "m" }) },
      stt: { transcribe: async () => ({ text: "" }) },
      tts: { synthesize: async () => ({ mime: "audio/wav", data: Buffer.from("x") }), voices: async () => ({ default: "v", voices: ["v"] }) },
      log,
      logger: { info: () => {}, warn: () => {} },
      confirmTimeoutMs: 1000,
      ...extra,
    },
    { sessionId, device },
    (f) => void frames.push(f),
  );
  const ask = async <T extends "conversation" | "turn">(frame: Parameters<Session["handle"]>[0], type: T) => {
    await s.handle(frame);
    return frames.filter((f): f is Extract<ServerFrame, { type: T }> => f.type === type).at(-1)!;
  };
  return {
    s,
    sessionId,
    frames,
    runs: () => runs,
    conversation: () => ask({ type: "conversation_request", id: "k1" }, "conversation"),
    turn: (turnId: string) => ask({ type: "turn_request", id: "k2", turnId }, "turn"),
  };
}

test("conversation_request: the device's own messages, nothing runs or is spoken; the window is the Core's", async () => {
  const s = store();
  await s.write("a", "phone", [[5, user("t1")], [4, answer("t1")]]);
  await s.write("b", "browser", [[3, user("x1")], [2, answer("x1")]]);
  const phone = session(s.log, "phone");
  const got = await phone.conversation();
  assert.equal(got.id, "k1");
  assert.deepEqual(brief(got.items), ["t1:user", "t1:assistant"]);
  assert.equal(phone.runs(), 0);
  assert.deepEqual(phone.frames.map((f) => f.type), ["conversation"]);
  const short = session(s.log, "phone", { conversationWindowMs: MIN });
  assert.deepEqual((await short.conversation()).items, []);
  await phone.s.close("end");
  await short.s.close("end");
});

test("conversation_request: `forgotten` counts what the model's next turn does not know", async () => {
  const s = store();
  await s.write("a", "phone", [[5, user("t1")], [4, answer("t1")], [3, user("t2")], [2, answer("t2")]]);
  const from = (at: number) => ({ registry: { prewarm: () => {}, contextFrom: async () => at } as unknown as SessionRegistry });
  for (const [extra, want] of [
    [from(0), 0],
    [from(NOW - 3.5 * MIN), 2],
    [from(Infinity), 4],
    [{}, 4], // no registry: a new socket knows only its own turns
  ] as const) {
    const h = session(s.log, "phone", extra);
    assert.equal((await h.conversation()).forgotten, want);
    await h.s.close("end");
  }
});

test("turn_request: the whole answer, also of the delayed run; not another device's; running until it is answered", async () => {
  const s = store();
  await s.write("a", "phone#delayed", [[5, user("r1")], [4, answer("r1")]]);
  await s.write("b", "browser", [[3, user("x1")], [2, answer("x1")]]);
  let end!: () => void;
  const gate = new Promise<void>((r) => (end = r));
  const h = session(s.log, "phone", {
    agent: {
      runTurn: async (_req, cb) => {
        await gate;
        cb.onDelta("Tam cevap.");
        return { text: "Tam cevap.", inputTokens: 1, outputTokens: 1, durationMs: 1 };
      },
    },
  });
  assert.deepEqual(brief((await h.turn("r1")).items), ["r1:user", "r1:assistant"]);
  assert.deepEqual((await h.turn("x1")).items, []);
  assert.deepEqual(await h.turn("yok"), { type: "turn", id: "k2", turnId: "yok", items: [] });
  const running = h.s.handle({ type: "user_text", id: "t1", text: "merhaba" });
  const mid = await h.turn("t1");
  assert.equal(mid.running, true);
  end();
  await running;
  const done = await h.turn("t1");
  assert.equal(done.running, undefined);
  assert.equal(done.items.at(-1)?.text, "Tam cevap.");
  await h.s.close("end");
});

// ---------------------------------------------------------------- with the real registry

/** A registry whose device "phone" last ran a model turn 35 min ago (past its 30 min window). */
function realRegistry(o: { start?: "ok" | "fails"; settle?: Promise<void>; outcome?: (req: AttemptRequest) => Partial<AttemptOutcome> } = {}) {
  const resumed: Array<string | undefined> = [];
  const provider: ModelProvider = {
    id: "fake",
    capabilities: { setModel: true, compact: false, notes: true, resume: true },
    oneShot: async () => {
      throw new Error("not used");
    },
    openSession: (opts) => {
      resumed.push(opts.resume);
      const s = {
        provider: "fake",
        model: opts.model,
        busy: false,
        isClosed: false,
        sessionId: opts.resume ?? `conv${resumed.length}`,
        ready: () => (o.start === "fails" ? Promise.reject(new Error("no start")) : delay(5)),
        runAttempt: (req: AttemptRequest) => {
          const extra = o.outcome?.(req) ?? {};
          if (!extra.error && extra.text !== "") req.callbacks.onDelta("Cevap.");
          const done = Promise.resolve<AttemptOutcome>({
            text: "Cevap.", inputTokens: 1, outputTokens: 1, durationMs: 1, status: "ok", model: req.model, warm: true, queryAgeMs: 1, doneMs: 1, ...extra,
          });
          return { done, settled: o.settle ? o.settle.then(() => done) : done, sent: Promise.resolve(true) };
        },
        appendNote: async () => true,
        setModel: async () => {},
        interrupt: async () => {},
        close() {
          s.isClosed = true;
        },
      };
      return s as unknown as ProviderSession;
    },
  };
  const continuity: ContinuityPort = {
    lookup: async () => ({ provider: "fake", sessionId: "old", lastTurnAt: NOW - 35 * MIN }),
    record: async () => {},
    forget: async () => {},
    flush: async () => {},
  };
  return { registry: new DeviceRegistry({ provider, model: "m", continuity, continuityMin: 30, prewarm: false }), resumed };
}

/** Routing takes a while: the request is logged clearly before the model session starts. */
const slowRouter = { route: async () => (await delay(15), { model: "m" }) };
/** The page still shows the older messages (its window is longer than the model's). */
const wide = { conversationWindowMs: 60 * MIN, router: slowRouter };
const say = (h: ReturnType<typeof session>, id: string) => h.s.handle({ type: "user_text", id, text: `soru ${id}` });
const forgottenOf = (c: { items: Array<{ id: string; role: string }>; forgotten: number }) => brief(c.items.slice(0, c.forgotten));
const errorsOf = (h: ReturnType<typeof session>, id: string) => h.frames.filter((f) => f.type === "error" && f.id === id);

async function withOldTurn() {
  const s = store();
  await s.write("a", "phone", [[36, user("old")], [35, answer("old")]]);
  return new ConversationLog(s.dir);
}

for (const start of ["ok", "fails"] as const) {
  test(`forgotten: a new conversation starts with its first request, not between it and the answer (session start ${start})`, async () => {
    const { registry, resumed } = realRegistry({ start });
    const log = await withOldTurn();
    let during: { items: Array<{ id: string; role: string }>; forgotten: number } | undefined;
    const h = session(log, "phone", {
      ...wide,
      registry,
      agent: {
        runTurn: async (req, cb) => {
          assert.equal(req.resume, undefined);
          during = await h.conversation(); // reloaded while the legacy turn runs
          cb.onDelta("Cevap.");
          return { text: "Cevap.", sessionId: "legacy1", inputTokens: 1, outputTokens: 1, durationMs: 1 };
        },
      },
    });
    assert.deepEqual(forgottenOf(await h.conversation()), ["old:user", "old:assistant"]);
    await say(h, "t1");
    assert.deepEqual(resumed, [undefined]);
    const after = await h.conversation();
    assert.deepEqual(brief(after.items), ["old:user", "old:assistant", "t1:user", "t1:assistant"]);
    assert.deepEqual(forgottenOf(after), ["old:user", "old:assistant"]);
    if (start === "fails") {
      assert.deepEqual(brief(during!.items), ["old:user", "old:assistant", "t1:user"]);
      assert.deepEqual(forgottenOf(during!), ["old:user", "old:assistant"]);
    }
    await h.s.close("end");
    await registry.close();
  });
}

test("forgotten: a session still prewarming when the first request arrives counts from that request too", async () => {
  const { registry } = realRegistry();
  const h = session(await withOldTurn(), "phone", { ...wide, registry });
  const turn = say(h, "t1");
  await delay(5); // logged, still being routed
  await registry.acquire("phone");
  await turn;
  assert.deepEqual(forgottenOf(await h.conversation()), ["old:user", "old:assistant"]);
  await h.s.close("end");
  await registry.close();
});

test("forgotten after a dropped conversation: everything, then all but the turns of the new one", async () => {
  let fail = true;
  const { registry } = realRegistry({ outcome: () => (fail ? { status: "error", error: "api_error", text: "" } : {}) });
  const h = session(await withOldTurn(), "phone", { ...wide, registry });
  await say(h, "t1");
  const dropped = await h.conversation();
  assert.deepEqual(brief(dropped.items), ["old:user", "old:assistant", "t1:user:unanswered"]);
  assert.equal(dropped.forgotten, 3);
  fail = false;
  await delay(5);
  await say(h, "t2");
  const next = await h.conversation();
  assert.deepEqual(brief(next.items).slice(3), ["t2:user", "t2:assistant"]);
  assert.equal(next.forgotten, 3);
  await h.s.close("end");
  await registry.close();
});

for (const [path, extra] of [
  ["one-shot", (): Partial<SessionDeps> => ({ agent: { runTurn: async () => ({ text: "", inputTokens: 1, outputTokens: 0, durationMs: 1 }) } })],
  ["device session", (): Partial<SessionDeps> => ({ registry: realRegistry({ outcome: () => ({ text: "" }) }).registry })],
] as const) {
  test(`turn_request: a model turn that ended without text is over, not running (${path})`, async () => {
    const s = store();
    const h = session(s.log, "phone", extra());
    await h.s.handle({ type: "user_text", id: "t1", text: "merhaba" });
    assert.equal(h.frames.filter((f) => f.type === "assistant_done").length, 1);
    const t = await h.turn("t1");
    assert.equal(t.running, undefined);
    assert.deepEqual(brief(t.items), ["t1:user"]);
    assert.deepEqual(brief((await h.conversation()).items), ["t1:user"]);
    await h.s.close("end");
  });
}

test("turn_request: a turn that crashed or was refused as busy is not running; one error line each", async () => {
  const s = store();
  const errorLines = async (h: ReturnType<typeof session>, id: string) => {
    await h.turn(id);
    const file = s.log.session(h.sessionId).file;
    return readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((l) => l.kind === "error" && l.id === id).map((l) => l.code);
  };
  // Crash before any result.
  const crash = session(s.log, "phone", { agent: { runTurn: async () => Promise.reject(new Error("boom")) } });
  await say(crash, "t1");
  const t1 = await crash.turn("t1");
  assert.equal(t1.running, undefined);
  assert.deepEqual(brief(t1.items), ["t1:user:unanswered"]);
  assert.deepEqual(await errorLines(crash, "t1"), ["model_error"]);
  // A failed turn that crashes afterwards: still one line.
  const failed = session(s.log, "phone", {
    agent: { runTurn: async () => ({ text: "", error: "api", inputTokens: 0, outputTokens: 0, durationMs: 1 }) },
    maintenance: {
      turnStarted: () => {},
      turnEnded: () => {},
      modelTurnEnded: () => {
        throw new Error("late");
      },
    },
  });
  await say(failed, "t2");
  assert.equal(errorsOf(failed, "t2").length, 2);
  assert.deepEqual(await errorLines(failed, "t2"), ["model_error"]);
  // Another socket of the device holds the turn lock.
  const { registry } = realRegistry();
  assert.equal(registry.beginTurn("phone"), true);
  const busy = session(s.log, "phone", { registry });
  await say(busy, "t3");
  assert.deepEqual(errorsOf(busy, "t3").map((f) => f.type === "error" && f.code), ["busy"]);
  const t3 = await busy.turn("t3");
  assert.equal(t3.running, undefined);
  assert.deepEqual(brief(t3.items), ["t3:user:unanswered"]);
  assert.deepEqual(await errorLines(busy, "t3"), ["busy"]);
  for (const h of [crash, failed, busy]) await h.s.close("end");
  await registry.close();
});

// ---------------------------------------------------------------- "Yeni sohbet" (T88.6)

const boundary: LogEntry = { kind: "conversation_new" };
const renew = async (h: ReturnType<typeof session>, id = "n1") => {
  await h.s.handle({ type: "conversation_new", id });
  return h.frames.filter((f) => f.type === "conversation" && f.id === id);
};

test("log: nothing from before the boundary, whichever session wrote it; the history and single turns keep everything", async () => {
  const s = store();
  await s.write("a", "phone", [[9, user("t1")], [8, answer("t1")], [6, user("stopped")], [4, answer("stopped", "yarım", true)]]);
  await s.write("b", "phone", [[5, boundary]]);
  await s.write("c", "phone", [[3, user("t2")], [2, answer("t2")]]);
  await s.write("d", "browser", [[7, user("x1")], [6, answer("x1")]]);
  assert.deepEqual(brief(await s.log.conversation("phone", WINDOW)), ["t2:user", "t2:assistant"]);
  assert.deepEqual(brief(await s.log.conversation("browser", WINDOW)), ["x1:user", "x1:assistant"]);
  assert.equal((await s.log.history(20)).length, 8);
  assert.equal((await s.log.turn(["phone"], "t1"))?.items.length, 2);
  // Another process (a restarted Core) reads the same.
  assert.deepEqual(brief(await new ConversationLog(s.dir).conversation("phone", WINDOW)), ["t2:user", "t2:assistant"]);
});

test("conversation_new: the model starts anew and a reload, a new session or a restarted Core shows only what came after", async () => {
  const s = store();
  await s.write("a", "phone", [[5, user("t1")], [4, answer("t1")]]);
  const log = new ConversationLog(s.dir);
  const { registry, resumed } = realRegistry();
  const h = session(log, "phone", { registry });
  await say(h, "t2");
  assert.deepEqual(await renew(h), [{ type: "conversation", id: "n1", items: [], forgotten: 0 }]);
  assert.deepEqual((await h.conversation()).items, []);
  await delay(3);
  await say(h, "t3");
  assert.deepEqual(resumed, [undefined, undefined]);
  // The same request once more (its reply was lost) does not cut the new conversation.
  assert.equal((await renew(h)).length, 2);
  const now = await h.conversation();
  assert.deepEqual([brief(now.items), now.forgotten], [["t3:user", "t3:assistant"], 0]);
  await h.s.close("end");
  await registry.close();
  const later = session(new ConversationLog(s.dir), "phone");
  assert.deepEqual(brief((await later.conversation()).items), ["t3:user", "t3:assistant"]);
  await later.s.close("end");
});

test("conversation_new stops the running turn, which ends in the old conversation; without a registry too", async () => {
  const resumes: Array<string | undefined> = [];
  const h = session(new ConversationLog(store().dir), "phone", {
    agent: {
      runTurn: async (req, cb) => {
        resumes.push(req.resume);
        cb.onDelta("Uzun ");
        if (resumes.length === 2) await new Promise((r) => req.signal.addEventListener("abort", r, { once: true }));
        return { text: "Uzun ", sessionId: `sdk${resumes.length}`, inputTokens: 1, outputTokens: 1, durationMs: 1 };
      },
    },
  });
  await say(h, "t1");
  const running = say(h, "t2");
  await delay(20);
  await renew(h);
  await running;
  assert.equal(h.frames.filter((f) => f.type === "state").at(-1)?.type === "state" && h.frames.findLast((f) => f.type === "state")?.state, "idle");
  await delay(3);
  await say(h, "t3");
  assert.deepEqual(resumes, [undefined, "sdk1", undefined]);
  assert.deepEqual(brief((await h.conversation()).items), ["t3:user", "t3:assistant"]);
  await h.s.close("end");
});

test("conversation_new between an answer and its late usage: the old conversation's size is not reported for the new one", async () => {
  for (const pressed of [true, false]) {
    let settle!: () => void;
    const { registry } = realRegistry({ settle: new Promise<void>((r) => (settle = r)), outcome: () => ({ contextTokens: 90_000 }) });
    const sizes: Array<number | undefined> = [];
    const maintenance = { turnStarted: () => {}, turnEnded: () => {}, modelTurnEnded: (_d: string, m?: { contextTokens?: number }) => void sizes.push(m?.contextTokens) };
    const h = session(new ConversationLog(store().dir), "phone", { registry, maintenance });
    await say(h, "t1");
    if (pressed) await renew(h);
    settle();
    await delay(5);
    assert.deepEqual(sizes, [pressed ? undefined : 90_000]);
    await h.s.close("end");
    await registry.close();
  }
});

test("conversation_new that cannot be stored is an error, and can be tried again", async () => {
  const s = store();
  const h = session(s.log, "phone");
  const slog = (h.s as unknown as { slog: { append: (e: LogEntry) => Promise<boolean> } }).slog;
  const append = slog.append.bind(slog);
  slog.append = async (e) => (e.kind === "conversation_new" ? false : append(e));
  assert.deepEqual(await renew(h), []);
  assert.deepEqual(errorsOf(h, "n1").map((f) => f.type === "error" && f.code), ["internal"]);
  slog.append = append;
  assert.equal((await renew(h)).length, 1);
  await h.s.close("end");
});
