/**
 * The device's own conversation (T88, docs/02 §Conversation restore): what a reloaded page gets back
 * (`conversation_request`) and one turn by its id (`turn_request`), from the log files up to the frames.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { ConversationLog, MAX_CONVERSATION_ITEMS, type LogEntry } from "../src/conversation-log.js";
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
    { sessionId: `sess${++counter}`, device },
    (f) => void frames.push(f),
  );
  const ask = async <T extends "conversation" | "turn">(frame: Parameters<Session["handle"]>[0], type: T) => {
    await s.handle(frame);
    return frames.filter((f): f is Extract<ServerFrame, { type: T }> => f.type === type).at(-1)!;
  };
  return {
    s,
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
