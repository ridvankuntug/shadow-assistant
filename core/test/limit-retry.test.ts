/**
 * Waiting for the usage limit (T73.2, docs/04 §Waiting for the usage limit): the queue with fake
 * timers, the session side (what waits, what the user is told, cancel) and the later read-only run.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import type { AgentRunner, TurnCallbacks, TurnRequest, TurnResult } from "../src/agent.js";
import { ConversationLog } from "../src/conversation-log.js";
import {
  LIMIT_RETRY_LATE_MS,
  LIMIT_RETRY_NOTICE,
  LIMIT_RETRY_RUN_MS,
  LIMIT_RETRY_SLACK_MS,
  LIMIT_WAIT_CANCELLED,
  LIMIT_WAIT_MAX_ITEMS,
  LIMIT_WAIT_MAX_MS,
  LimitRetryQueue,
  limitWaitText,
  parseLimitWaitCancel,
  type LimitRetryRequest,
} from "../src/limit-retry.js";
import { DELAYED_REQUEST_NOTE, runDelayedRequest } from "../src/limit-retry-run.js";
import type { AttemptOutcome, AttemptRequest, ProviderSession } from "../src/model-provider.js";
import type { RaiseInput } from "../src/notifications.js";
import { wakeServiceDef } from "../src/pc/wake-tool.js";
import { PermissionPolicy } from "../src/permissions.js";
import type { ServerFrame } from "../src/protocol.js";
import { parseServices } from "../src/services.js";
import { Session, type SessionDeps, type SessionRegistry } from "../src/session.js";

const base = mkdtempSync(join(tmpdir(), "shadow-limit-retry-test-"));
after(() => rmSync(base, { recursive: true, force: true }));

const HA = "mcp__home-assistant__";
const services = parseServices(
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
).services;

const T0 = 1_800_000_000_000;
const HOUR = 3_600_000;
const settle = async () => {
  for (let i = 0; i < 25; i++) await new Promise((r) => setImmediate(r));
};

function queue(t: TestContext, run: (req: LimitRetryRequest, signal: AbortSignal) => Promise<string | undefined> = async () => "r1") {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: T0 });
  const raised: RaiseInput[] = [];
  const runs: string[] = [];
  const answered: string[][] = [];
  const q = new LimitRetryQueue({
    answered: (...a) => void answered.push(a),
    run: (req, signal) => {
      runs.push(req.text);
      return run(req, signal);
    },
    raise: async (input) => {
      raised.push(input);
      return { ok: true };
    },
  });
  return {
    q,
    raised,
    runs,
    answered,
    tick: async (ms: number) => {
      t.mock.timers.tick(ms);
      await settle();
    },
  };
}

// ---------------------------------------------------------------- the queue

test("runs once, only after the reset time, and the inbox item only points to the history", async (t) => {
  const h = queue(t);
  assert.equal(h.q.wait({ device: "phone", text: "yarın hava nasıl", retryAt: T0 + 2 * HOUR }), true);
  await h.tick(2 * HOUR);
  assert.deepEqual(h.runs, []);
  await h.tick(LIMIT_RETRY_SLACK_MS);
  assert.deepEqual(h.runs, ["yarın hava nasıl"]);
  assert.deepEqual(h.raised, [
    { source: "turn", urgency: "normal", title: "Yanıt hazır, geçmişe bak", turnId: "r1" },
  ]);
  assert.deepEqual(h.answered, [["phone", "r1"]]);
  assert.equal(h.q.waiting("phone"), false);
  await h.tick(24 * HOUR);
  assert.equal(h.runs.length, 1);
});

test("a failed run is reported and not tried again", async (t) => {
  const h = queue(t, async () => {
    throw new Error("limit again");
  });
  h.q.wait({ device: "phone", text: "a", retryAt: T0 + HOUR });
  await h.tick(HOUR + LIMIT_RETRY_SLACK_MS);
  await h.tick(24 * HOUR);
  assert.equal(h.runs.length, 1);
  assert.deepEqual(h.raised.map((r) => [r.title, r.body]), [[LIMIT_RETRY_NOTICE.failedTitle, LIMIT_RETRY_NOTICE.failed]]);
  assert.deepEqual(h.answered, []);
});

test("no wait without a usable reset time, beyond the longest wait, or when the queue is full", (t) => {
  const { q } = queue(t);
  for (const retryAt of [Number.NaN, T0, T0 - 1, T0 + LIMIT_WAIT_MAX_MS + 1]) assert.equal(q.wait({ device: "d", text: "x", retryAt }), false);
  assert.equal(q.waiting("d"), false);
  for (let i = 0; i < LIMIT_WAIT_MAX_ITEMS; i++) assert.equal(q.wait({ device: "d", text: `x${i}`, retryAt: T0 + LIMIT_WAIT_MAX_MS }), true);
  assert.equal(q.wait({ device: "d", text: "one more", retryAt: T0 + HOUR }), false);
  assert.equal(q.wait({ device: "d", text: "x0", retryAt: T0 + HOUR }), true, "already waiting");
});

test("the same request asked again waits once", async (t) => {
  const h = queue(t);
  h.q.wait({ device: "d", text: "x", retryAt: T0 + HOUR });
  h.q.wait({ device: "d", text: "x", retryAt: T0 + HOUR });
  await h.tick(HOUR + LIMIT_RETRY_SLACK_MS);
  assert.equal(h.runs.length, 1);
});

test("asked again with a later reset time: the later one counts, also while the first is running", async (t) => {
  const h = queue(t, (req) => (req.retryAt === T0 + 2 * HOUR ? new Promise(() => {}) : Promise.resolve("r1")));
  h.q.wait({ device: "d", text: "x", retryAt: T0 + HOUR });
  h.q.wait({ device: "d", text: "x", retryAt: T0 + 2 * HOUR });
  await h.tick(HOUR + LIMIT_RETRY_SLACK_MS);
  assert.equal(h.runs.length, 0);
  await h.tick(HOUR);
  assert.equal(h.runs.length, 1);
  assert.equal(h.q.wait({ device: "d", text: "x", retryAt: T0 + 4 * HOUR }), true);
  h.q.cancel("d");
  assert.equal(h.q.waiting("d"), false);
});

test("cancel: only the device's own requests, silently; also one that runs", async (t) => {
  const signals: AbortSignal[] = [];
  const h = queue(t, (_req, signal) => {
    signals.push(signal);
    return new Promise((resolve) => signal.addEventListener("abort", () => resolve("r1")));
  });
  h.q.wait({ device: "phone", text: "a", retryAt: T0 + HOUR });
  h.q.wait({ device: "pc", text: "b", retryAt: T0 + HOUR });
  h.q.cancel("phone");
  await h.tick(HOUR + LIMIT_RETRY_SLACK_MS);
  assert.deepEqual(h.runs, ["b"]);
  h.q.cancel("pc");
  await settle();
  assert.equal(signals[0]?.aborted, true);
  assert.deepEqual(h.raised, []);
});

test("runs go one after another; one that hangs is stopped and reported", async (t) => {
  const h = queue(t, (req, signal) =>
    req.text === "hangs" ? new Promise((resolve) => signal.addEventListener("abort", () => resolve(undefined))) : Promise.resolve("r1"),
  );
  h.q.wait({ device: "d", text: "hangs", retryAt: T0 + HOUR });
  h.q.wait({ device: "d", text: "next", retryAt: T0 + HOUR });
  await h.tick(HOUR + LIMIT_RETRY_SLACK_MS);
  assert.deepEqual(h.runs, ["hangs"]);
  await h.tick(LIMIT_RETRY_RUN_MS);
  assert.deepEqual(h.runs, ["hangs", "next"]);
  assert.deepEqual(h.raised.map((r) => r.title), [LIMIT_RETRY_NOTICE.failedTitle, LIMIT_RETRY_NOTICE.answerTitle]);
});

test("a timer that fires much too late (the machine slept) runs nothing", async (t) => {
  const h = queue(t);
  h.q.wait({ device: "d", text: "x", retryAt: T0 + HOUR });
  t.mock.timers.setTime(T0 + HOUR + LIMIT_RETRY_SLACK_MS + LIMIT_RETRY_LATE_MS + 1);
  await h.tick(1);
  assert.deepEqual(h.runs, []);
  assert.match(h.raised[0]?.body ?? "", new RegExp(LIMIT_RETRY_NOTICE.late.slice(0, 20)));
});

test("a clock set back: the run waits for the real reset time and is not spent early", async (t) => {
  const h = queue(t);
  h.q.wait({ device: "d", text: "x", retryAt: T0 + HOUR });
  t.mock.timers.setTime(T0 - HOUR);
  await h.tick(HOUR + LIMIT_RETRY_SLACK_MS);
  assert.deepEqual(h.runs, []);
  assert.equal(h.q.waiting("d"), true);
  await h.tick(HOUR);
  assert.deepEqual(h.runs, ["x"]);
  assert.equal(h.raised.length, 1);
});

test("a clock set back while a request waits behind another run: it still waits for the reset", async (t) => {
  let end: (turnId: string) => void = () => {};
  const h = queue(t, (req) => (req.text === "first" ? new Promise((r) => (end = r)) : Promise.resolve("r1")));
  h.q.wait({ device: "d", text: "first", retryAt: T0 + HOUR });
  h.q.wait({ device: "d", text: "second", retryAt: T0 + HOUR });
  await h.tick(HOUR + LIMIT_RETRY_SLACK_MS);
  t.mock.timers.setTime(T0);
  end("r1");
  await settle();
  assert.deepEqual(h.runs, ["first"]);
  await h.tick(HOUR + LIMIT_RETRY_SLACK_MS);
  assert.deepEqual(h.runs, ["first", "second"]);
});

test("shutdown: waiting and running requests are each reported once, nothing runs or waits afterwards", async (t) => {
  const h = queue(t, (_req, signal) => new Promise((resolve) => signal.addEventListener("abort", () => resolve("r1"))));
  h.q.wait({ device: "d", text: "runs", retryAt: T0 + HOUR });
  h.q.wait({ device: "d", text: "waits", retryAt: T0 + 2 * HOUR });
  await h.tick(HOUR + LIMIT_RETRY_SLACK_MS);
  await h.q.close();
  await h.tick(5 * HOUR);
  assert.deepEqual(h.runs, ["runs"]);
  assert.deepEqual(h.raised.map((r) => r.body), [LIMIT_RETRY_NOTICE.shutdown, LIMIT_RETRY_NOTICE.shutdown]);
  assert.equal(h.q.wait({ device: "d", text: "y", retryAt: T0 + 9 * HOUR }), false);
});

test("cancel phrases: the whole utterance, any spelling", () => {
  for (const s of ["Bekleyen isteği iptal et.", "bekleyen istegi iptal et", "BEKLEYENİ İPTAL ET"]) assert.equal(parseLimitWaitCancel(s), true, s);
  for (const s of ["iptal et", "bekleyen isteği iptal et ve ışığı kapat", "", "bekle"]) assert.equal(parseLimitWaitCancel(s), false, s);
});

// ---------------------------------------------------------------- the session

const RETRY_AT = () => Date.now() + HOUR;

/** A persistent session whose attempts all end at the usage limit after `use` ran. */
function limitedRegistry(o: { retryAt?: number; use?: (req: AttemptRequest) => Promise<unknown>; deltas?: string[] }): SessionRegistry & { busy: Set<string> } {
  const busy = new Set<string>();
  const live = {
    provider: "fake",
    sessionId: "s",
    model: "m",
    busy: false,
    isClosed: false,
    ready: async () => {},
    runAttempt: (req: AttemptRequest) => {
      const done = (async (): Promise<AttemptOutcome> => {
        await o.use?.(req);
        for (const d of o.deltas ?? []) req.callbacks.onDelta(d);
        const status = req.signal?.aborted ? "cancelled" : "usage_limit";
        return { text: "", inputTokens: 0, outputTokens: 0, durationMs: 1, status, model: "m", warm: true, queryAgeMs: 0, doneMs: 1, ...(o.retryAt !== undefined ? { retryAt: o.retryAt } : {}) };
      })();
      return { done, settled: done, sent: Promise.resolve(true) };
    },
    appendNote: async () => true,
    setModel: async () => {},
    interrupt: async () => {},
    close: () => {},
  } satisfies ProviderSession;
  return {
    busy,
    capabilities: { setModel: true, compact: false, notes: true, resume: true },
    acquire: async () => live,
    live: () => live,
    prewarm: () => {},
    beginTurn: (d) => !busy.has(d) && !!busy.add(d),
    endTurn: (d) => void busy.delete(d),
    fallbackResume: async () => undefined,
    turnEnded: async () => {},
  };
}

let counter = 0;
function session(t: TestContext, extra: Partial<SessionDeps>) {
  const frames: ServerFrame[] = [];
  const taken: LimitRetryRequest[] = [];
  const cancelled: string[] = [];
  const limitRetry = {
    wait: (r: LimitRetryRequest) => !!taken.push(r),
    waiting: (d: string) => taken.some((r) => r.device === d),
    cancel: (d: string) => void cancelled.push(d),
  };
  const s = new Session(
    {
      agent: { runTurn: async () => ({ text: "", inputTokens: 0, outputTokens: 0, durationMs: 0 }) },
      policy: new PermissionPolicy(services),
      router: { route: () => ({ model: "m", tier: 2 }) },
      stt: { transcribe: async () => ({ text: "bekleyen isteği iptal et" }) },
      tts: { synthesize: async (x) => ({ mime: "audio/wav", data: Buffer.from(x) }), voices: async () => ({ default: "v", voices: ["v"] }) },
      log: new ConversationLog(join(base, `s${++counter}`)),
      logger: { info: () => {}, warn: () => {} },
      limitRetry,
      ...extra,
    },
    { sessionId: `s${counter}`, device: "phone" },
    (f) => void frames.push(f),
  );
  t.after(() => s.close("test_end"));
  const of = <T extends ServerFrame["type"]>(type: T) => frames.filter((f): f is Extract<ServerFrame, { type: T }> => f.type === type);
  return { s, frames, of, taken, cancelled, say: (text: string, id = "t1") => s.handle({ type: "user_text", id, text }) };
}

const use = (req: Pick<AttemptRequest, "canUseTool">, name: string) =>
  req.canUseTool(HA + name, {}, { signal: new AbortController().signal, toolUseID: `u-${name}` });

test("a turn at the limit ends at once: the user is told (as an answer, so it is spoken) and nothing stays busy", async (t) => {
  const retryAt = RETRY_AT();
  const registry = limitedRegistry({ retryAt });
  const h = session(t, { registry });
  await h.s.handle({ type: "speech_prefs", enabled: true, mode: "text" });
  await h.say("yarın hava nasıl");
  assert.deepEqual(h.taken, [{ device: "phone", text: "yarın hava nasıl", retryAt }]);
  assert.equal(h.of("assistant_done")[0]?.text, limitWaitText(retryAt));
  assert.equal(h.of("error").length, 0);
  assert.ok(h.of("speech_chunk").length > 0);
  assert.deepEqual([h.s.busy, h.s.pending, registry.busy.size], [false, false, 0]);
});

test("partial text stays in front of the notice", async (t) => {
  const retryAt = RETRY_AT();
  const h = session(t, { registry: limitedRegistry({ retryAt, deltas: ["Yarım"] }) });
  await h.say("anlat");
  assert.equal(h.of("assistant_done")[0]?.text, `Yarım\n\n${limitWaitText(retryAt)}`);
});

test("a turn that reached any tool never waits: error usage_limit as before", async (t) => {
  for (const name of ["homeassistant__GetLiveContext", "intent__HassTurnOn"]) {
    const h = session(t, { registry: limitedRegistry({ retryAt: RETRY_AT(), use: (req) => use(req, name) }) });
    await h.say("ışığı aç");
    assert.deepEqual(h.taken, [], name);
    assert.equal(h.of("error")[0]?.code, "usage_limit");
    assert.equal(h.of("assistant_done").length, 0);
  }
});

test("no reset time, a full queue or CORE_LIMIT_RETRY=off: error usage_limit as before", async (t) => {
  const cases: Array<Partial<SessionDeps>> = [
    { registry: limitedRegistry({}) },
    { registry: limitedRegistry({ retryAt: RETRY_AT() }), limitRetry: { wait: () => false, waiting: () => false, cancel: () => {} } },
    { registry: limitedRegistry({ retryAt: RETRY_AT() }), limitRetry: undefined },
  ];
  for (const extra of cases) {
    const h = session(t, extra);
    await h.say("selam");
    assert.deepEqual(h.taken, []);
    assert.equal(h.of("error")[0]?.code, "usage_limit");
  }
});

test("a turn the user stopped does not wait", async (t) => {
  let stop: () => void = () => {};
  const h = session(t, { registry: limitedRegistry({ retryAt: RETRY_AT(), use: async () => stop() }) });
  stop = () => void h.s.handle({ type: "cancel", id: "t1" });
  await h.say("selam");
  assert.deepEqual(h.taken, []);
});

test("a turn that lost its socket also waits; the notice goes to the inbox and the session closes", async (t) => {
  const raised: RaiseInput[] = [];
  const retryAt = RETRY_AT();
  let drop: () => void = () => {};
  const notifications = {
    attach: () => () => {},
    turnStarted: () => {},
    raise: async (i: RaiseInput) => {
      raised.push(i);
      return { ok: false, reason: "full" } as const;
    },
  } as unknown as SessionDeps["notifications"];
  const h = session(t, { registry: limitedRegistry({ retryAt, use: async () => void drop() }), notifications, handover: { graceMs: 1 } });
  let ended: Promise<void> | undefined;
  drop = () => (ended = h.s.drop());
  await h.say("selam");
  await ended;
  assert.equal(h.taken.length, 1);
  assert.deepEqual(raised, [{ source: "turn", urgency: "normal", title: "Yanıt hazır, geçmişe bak", turnId: "t1" }]);
});

test("the cancel phrase works without a model, by text and by voice; with nothing waiting it is an ordinary turn", async (t) => {
  const h = session(t, { registry: limitedRegistry({ retryAt: RETRY_AT() }) });
  await h.say("selam");
  await h.say("bekleyen isteği iptal et", "t2");
  await h.s.handle({ type: "audio", id: "t3", mime: "audio/webm", data: Buffer.from("x").toString("base64") });
  assert.deepEqual(h.cancelled, ["phone", "phone"]);
  assert.deepEqual(h.of("assistant_done").slice(1).map((f) => [f.id, f.text]), [["t2", LIMIT_WAIT_CANCELLED], ["t3", LIMIT_WAIT_CANCELLED]]);
  assert.equal(h.taken.length, 1, "no further turn ran");

  const none = session(t, { registry: limitedRegistry({ retryAt: RETRY_AT() }) });
  await none.say("bekleyen isteği iptal et");
  assert.deepEqual(none.cancelled, []);
  assert.equal(none.taken.length, 1);
});

// ---------------------------------------------------------------- the later run

type Script = (req: TurnRequest, cb: TurnCallbacks) => Promise<Partial<TurnResult> | void>;
function later(script: Script, extra: { router?: SessionDeps["router"]; direct?: SessionDeps["direct"] } = {}) {
  const calls: TurnRequest[] = [];
  const agent: AgentRunner = {
    async runTurn(req, cb) {
      calls.push(req);
      return { text: "", inputTokens: 1, outputTokens: 1, durationMs: 1, ...((await script(req, cb)) ?? {}) };
    },
  };
  const abort = new AbortController();
  const dir = join(base, `r${++counter}`);
  const run = (text = "ışığı aç") =>
    runDelayedRequest(
      {
        agent,
        services: [...services, wakeServiceDef()],
        isLimitText: (x) => x.startsWith("You've hit your limit"),
        router: extra.router ?? { route: () => ({ model: "m", tier: 2 }) },
        stt: { transcribe: async () => ({ text: "" }) },
        tts: { synthesize: async (x) => ({ mime: "audio/wav", data: Buffer.from(x) }), voices: async () => ({ default: "v", voices: ["v"] }) },
        log: new ConversationLog(dir),
        logger: { info: () => {}, warn: () => {} },
        ...(extra.direct ? { direct: extra.direct } : {}),
      },
      { device: "phone", text, retryAt: 0 },
      abort.signal,
    );
  const device = () => {
    const file = readdirSync(dir, { recursive: true, encoding: "utf8" }).find((f) => f.endsWith(".jsonl")) as string;
    return (JSON.parse(readFileSync(join(dir, file), "utf8").split("\n")[0] as string) as { device: string }).device;
  };
  return { run, calls, abort, device, history: () => new ConversationLog(dir).history(10) };
}

test("the later run can only read: write and confirm tools are denied without a card", async () => {
  const seen: Record<string, string> = {};
  const h = later(async (req, cb) => {
    for (const name of ["homeassistant__GetLiveContext", "intent__HassTurnOn", "lock__open", "unknown_tool"]) seen[name] = (await use(req, name)).behavior;
    cb.onDelta("Bunu yapmadım, yeniden iste.");
  });
  const turnId = await h.run();
  const history = await h.history();
  assert.deepEqual(history.map((i) => i.id), [turnId, turnId], "the inbox item names the turn (T88.4)");
  assert.deepEqual(history.map((i) => [i.role, i.text]), [["user", "ışığı aç"], ["assistant", "Bunu yapmadım, yeniden iste."]], "where the inbox item points");
  assert.deepEqual(seen, { homeassistant__GetLiveContext: "allow", intent__HassTurnOn: "deny", lock__open: "deny", unknown_tool: "deny" });
  assert.equal(h.calls[0]?.resume, undefined, "a conversation of its own");
  assert.deepEqual(h.calls[0]?.mcpServerNames, ["home-assistant"], "no PC or wake tools");
  assert.equal(h.device(), "phone#delayed", "not in the device's own records");
  assert.equal(h.calls[0]?.prompt, `${DELAYED_REQUEST_NOTE}\nışığı aç`);
});

test("a model-free write rule changes nothing in the later run", async () => {
  const sent: string[] = [];
  const plan = {
    kind: "action",
    rule: "on",
    service: "home-assistant",
    tool: "intent__HassTurnOn",
    args: { name: "Lamba" },
    reply: "Açıldı.",
  } as never;
  const h = later(async (_req, cb) => cb.onDelta("Yapmadım."), {
    router: { route: () => ({ model: "m", tier: 0, direct: plan, fallbackOnError: true }) },
    direct: {
      callTool: async (_s, tool) => {
        sent.push(tool);
        return { text: "", isError: false };
      },
    },
  });
  await h.run();
  assert.ok(!sent.includes("intent__HassTurnOn"));
});

test("an error or a stop gives no answer", async () => {
  const failed = later(async (_req, cb) => {
    cb.onDelta("yarım");
    return { error: "usage limit" };
  });
  assert.equal(await failed.run(), undefined);
  const limited = later(async (_req, cb) => cb.onDelta("You've hit your limit · resets 5pm"));
  assert.equal(await limited.run(), undefined, "the provider's limit message is no answer");
  const stopped = later(async (req) => {
    stopped.abort.abort();
    assert.equal(req.signal.aborted, true);
  });
  assert.equal(await stopped.run(), undefined);
  assert.equal(await stopped.run(), undefined);
  assert.equal(stopped.calls.length, 1, "nothing starts once stopped");
});
