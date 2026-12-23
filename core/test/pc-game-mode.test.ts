/**
 * T91: game mode from Shadow. The two tools through the real gateway, session, router.yaml and
 * permission store; the PC, tts-svc and the inbox are fakes, so nothing here reaches docker.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as nodeFs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, mock, test } from "node:test";
import { PC_RESPONSE_CODES, type PcRequest, type PcResponse } from "../src/agent-channel.js";
import type { AgentRunner, TurnResult } from "../src/agent.js";
import type { AtomicFs } from "../src/atomic-file.js";
import { ConversationLog } from "../src/conversation-log.js";
import { McpGateway } from "../src/mcp-gateway.js";
import type { PermissionCallback } from "../src/model-provider.js";
import { PcStateTracker, type PcDesktopState } from "../src/pc-state.js";
import type { PcActionRecord } from "../src/pc/action-log.js";
import {
  GAME_MODE_NOTIFICATION,
  GAME_MODE_REFS,
  GAME_MODE_REQUEST_TIMEOUT_MS,
  GAME_MODE_TEXT,
  gameModeFailureText,
  PC_GAME_MODE_OFF_TOOL,
  PC_GAME_MODE_ON_TOOL,
  type GameModeNotice,
} from "../src/pc/game-mode.js";
import {
  PC_PERMISSION_DEFAULTS_FILE,
  PC_PERMISSIONS_FILE,
  PcPermissionStore,
  pcPermissionView,
  pcRowId,
  type PcTargetRef,
} from "../src/pc/permissions.js";
import { PC_SERVICE, pcToolAvailability } from "../src/pc/tool-availability.js";
import { pcServiceDef, pcTools, type PcCommandChannel } from "../src/pc/tools.js";
import { PermissionPolicy } from "../src/permissions.js";
import { parseClientFrame, type ServerFrame } from "../src/protocol.js";
import { loadRouterFile } from "../src/router-config.js";
import { TieredRouter } from "../src/router.js";
import { REPLY_NEXT_INPUT_GRACE_MS, REPLY_SPEAK_GRACE_MS, REPLY_SPEECH_LIMIT_MS, Session, type SessionDeps } from "../src/session.js";
import { SpeechServiceError } from "../src/speech.js";

const base = mkdtempSync(join(tmpdir(), "shadow-pc-game-mode-test-"));
const open: Session[] = [];
after(async () => {
  await Promise.all(open.map((s) => s.close("test_end")));
  rmSync(base, { recursive: true, force: true });
});

const MANAGER = "phone";
const cfg = loadRouterFile(fileURLToPath(new URL("../../router.yaml", import.meta.url)));
const router = new TieredRouter({ config: cfg, models: { 1: "m1", 2: "m2", 3: "m3" }, pc: { claim: () => undefined } });
const ON_ROW = pcRowId("game_mode_on", "system", "game_mode_on");
const OFF_ROW = pcRowId("game_mode_off", "system", "game_mode_off");

const tick = (ms = 5) => new Promise<void>((r) => setTimeout(r, ms));
async function until(what: string, ok: () => boolean): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (ok()) return;
    await tick();
  }
  assert.fail(`timed out: ${what}`);
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (v: T) => void;
  reject: (e: unknown) => void;
}
function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((a, b) => ((resolve = a), (reject = b)));
  return { promise, resolve, reject };
}

/** What happened, in order: the thing these tests are about. */
type Event = string;

class FakePc implements PcCommandChannel {
  sent: Array<{ req: PcRequest; timeoutMs?: number }> = [];
  answer: Omit<PcResponse, "requestId"> | Promise<Omit<PcResponse, "requestId">> = { ok: true, code: "done", data: {} };
  constructor(private readonly events: Event[]) {}
  async request(req: PcRequest, opts?: { timeoutMs?: number }): Promise<PcResponse> {
    this.events.push(`pc ${req.action}`);
    this.sent.push({ req, ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}) });
    return { requestId: `r-${this.sent.length}`, ...(await this.answer) };
  }
}

/** tts-svc: speaks at once, unless a test holds it. */
class FakeTts {
  hold: Deferred<void> | undefined;
  fail = false;
  spoken: string[] = [];
  constructor(private readonly events: Event[]) {}
  async synthesize(text: string, signal?: AbortSignal) {
    if (this.fail) throw new SpeechServiceError("tts_unavailable", "down");
    const held = this.hold;
    if (held) {
      await Promise.race([held.promise, new Promise((_, no) => signal?.addEventListener("abort", () => no(new Error("aborted")), { once: true }))]);
    }
    this.spoken.push(text);
    this.events.push("spoken");
    return { mime: "audio/wav", data: Buffer.from("RIFF") };
  }
  voices = async () => ({ default: "v", voices: ["v"] });
}

/** whisper-svc: hears `text`, when a test holds it only after that. */
class FakeStt {
  hold: Deferred<void> | undefined;
  calls = 0;
  constructor(public text: string) {}
  async transcribe(_audio: Buffer, _mime: string, signal?: AbortSignal) {
    this.calls++;
    if (this.hold) await Promise.race([this.hold.promise, new Promise((_, no) => signal?.addEventListener("abort", () => no(new Error("aborted")), { once: true }))]);
    return { text: this.text };
  }
}

/** Lets everything that needs no timer happen (also while setTimeout is mocked). */
async function settle(): Promise<void> {
  for (let i = 0; i < 100; i++) await new Promise((r) => setImmediate(r));
}

class NoModel implements AgentRunner {
  calls = 0;
  async runTurn(): Promise<TurnResult> {
    this.calls++;
    return { text: "model", inputTokens: 1, outputTokens: 1, durationMs: 1, sessionId: "sdk", tools: [] };
  }
}

const pcFlags = (o: Partial<PcDesktopState> = {}): PcDesktopState => ({ locked: false, fullscreen: false, gameMode: false, gameModeControl: true, ...o });

let n = 0;
async function setup(o: { agent?: (call: (gate: PermissionCallback) => Promise<unknown>) => AgentRunner; pc?: PcDesktopState | null; state?: "off"; readOnly?: boolean; heard?: string; offAnswerWaitMs?: number } = {}) {
  const events: Event[] = [];
  const pc = new FakePc(events);
  const tts = new FakeTts(events);
  const stt = new FakeStt(o.heard ?? "oyun modunu aç");
  const model = new NoModel();
  const records: PcActionRecord[] = [];
  const notices: GameModeNotice[] = [];
  let resolvedNotices = 0;
  const store = new PcPermissionStore({ dir: join(base, `s${++n}`, "pc"), managers: [MANAGER], defaultOn: GAME_MODE_REFS });
  await store.load();
  const tracker = new PcStateTracker();
  const report = (flags: PcDesktopState | null) => tracker.report({ session: "active", tray: true, pc: flags });
  if (o.state !== "off") report(o.pc === undefined ? pcFlags() : o.pc);
  const tools = pcTools({
    channel: () => pc,
    permissions: pcPermissionView(store),
    state: () => tracker.snapshot(),
    actions: { append: async (r) => void records.push(r) },
    gameMode: {
      notify: async (x) => {
        events.push("notice");
        notices.push(x);
      },
      resolved: async () => void resolvedNotices++,
      ...(o.offAnswerWaitMs !== undefined ? { offAnswerWaitMs: o.offAnswerWaitMs } : {}),
    },
  });
  const gateway = new McpGateway({ availability: pcToolAvailability(tracker), sources: [{ kind: "local", service: PC_SERVICE, tools }] });
  const deps: SessionDeps = {
    agent: o.agent?.((gate) => gateway.call(PC_SERVICE, PC_GAME_MODE_ON_TOOL, {}, gate, { signal: new AbortController().signal })) ?? model,
    policy: new PermissionPolicy([pcServiceDef()], { readOnly: o.readOnly === true }),
    router,
    stt,
    tts,
    log: new ConversationLog(join(base, `log${n}`)),
    logger: { info: () => {}, warn: () => {} },
    pcDirect: {
      call: (tool, args, gate, signal, expectRowId) => gateway.call(PC_SERVICE, tool, args, gate, { signal, ...(expectRowId !== undefined ? { expectRowId } : {}) }),
      state: () => tracker.state,
    },
    pcGameMode: { off: (gate, signal) => gateway.call(PC_SERVICE, PC_GAME_MODE_OFF_TOOL, {}, gate, { signal }), state: () => tracker.state },
  };
  const frames: ServerFrame[] = [];
  const session = new Session(deps, { sessionId: `s${n}`, device: "phone" }, (f) => {
    frames.push(f);
    if (f.type === "assistant_done") events.push("answered");
  });
  open.push(session);
  const say = (id: string, text: string) => session.handle({ type: "user_text", id, text });
  const answer = (id: string) => {
    const f = frames.find((x) => x.type === "assistant_done" && x.id === id);
    return f?.type === "assistant_done" ? f.text : undefined;
  };
  const speech = (enabled = true) => session.handle({ type: "speech_prefs", enabled, mode: "audio" });
  const voice = (id: string) => session.handle({ type: "audio", id, mime: "audio/wav", data: Buffer.from("RIFF").toString("base64") });
  return { events, pc, tts, stt, model, records, notices, resolved: () => resolvedNotices, store, tracker, report, session, frames, say, voice, answer, speech };
}

// ------------------------------------------------------------------ order: the answer, its speech, then the stop

test("on: the answer is spoken before the PC is asked to stop the services, and does not claim it is open", async () => {
  const s = await setup();
  await s.speech();
  s.tts.hold = deferred<void>();
  const turn = s.say("t1", "oyun modunu aç");
  await until("answered", () => s.answer("t1") !== undefined);
  await turn;
  await tick(30);
  assert.deepEqual(s.pc.sent, [], "nothing is stopped while the answer is still being synthesized");
  s.tts.hold.resolve();
  await until("asked", () => s.pc.sent.length === 1);
  assert.equal(s.answer("t1"), GAME_MODE_TEXT.opening);
  assert.match(s.answer("t1") ?? "", /^Oyun modunu açıyorum\. .*sesli komut çalışmaz.*yaz ya da .*düğmesine bas/);
  assert.equal(s.events.at(-1), "pc pc_game_mode_on");
  assert.ok(s.events.filter((e) => e === "spoken").length >= 1);
  assert.ok(s.events.lastIndexOf("spoken") < s.events.indexOf("pc pc_game_mode_on"));
  assert.deepEqual(s.pc.sent[0], { req: { op: "run", action: PC_GAME_MODE_ON_TOOL }, timeoutMs: GAME_MODE_REQUEST_TIMEOUT_MS });
  await until("logged", () => s.records.length === 1);
  assert.deepEqual([s.records[0]?.tool, s.records[0]?.action, s.records[0]?.decision, s.records[0]?.tier], [PC_GAME_MODE_ON_TOOL, "game_mode_on", "done", 0]);
  assert.equal(s.model.calls, 0, "no model");
  assert.deepEqual(s.notices, []);
});

test("on, typed without speech: the PC is asked right after the answer, without a wait", async () => {
  const s = await setup();
  const started = Date.now();
  await s.say("t1", "oyun moduna geç");
  await until("asked", () => s.pc.sent.length === 1);
  assert.ok(Date.now() - started < REPLY_SPEAK_GRACE_MS, "no grace for a typed turn");
  assert.deepEqual(s.events, ["answered", "pc pc_game_mode_on"]);
});

test("on: speech that fails, is cancelled or never ends does not hold game mode back for good", async () => {
  // tts-svc down.
  const failed = await setup();
  await failed.speech();
  failed.tts.fail = true;
  await failed.say("t1", "oyun modunu aç");
  await until("asked after a tts error", () => failed.pc.sent.length === 1);

  // tts-svc hangs: the upper limit.
  const hung = await setup();
  await hung.speech();
  hung.tts.hold = deferred<void>();
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const turn = hung.say("t1", "oyun modunu aç");
    for (let i = 0; i < 200 && hung.answer("t1") === undefined; i++) await new Promise((r) => setImmediate(r));
    await turn;
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    mock.timers.tick(REPLY_SPEECH_LIMIT_MS - 1);
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    assert.equal(hung.pc.sent.length, 0);
    mock.timers.tick(1);
    for (let i = 0; i < 50 && hung.pc.sent.length === 0; i++) await new Promise((r) => setImmediate(r));
    assert.equal(hung.pc.sent.length, 1);
  } finally {
    mock.timers.reset();
  }
});

// ------------------------------------------------------------------ the answer's speech interrupted (the UI's barge-in)

/** "Oyun modunu aç" answered, its speech still being made. */
async function opening() {
  const s = await setup();
  await s.speech();
  s.tts.hold = deferred<void>();
  await s.say("t1", "oyun modunu aç");
  assert.equal(s.answer("t1"), GAME_MODE_TEXT.opening);
  return s;
}
const cancel = (s: Awaited<ReturnType<typeof setup>>, id: string) => s.session.handle({ type: "cancel", id });

test("cancel, then a typed 'kapat': the 'aç' is withdrawn, nothing reaches the PC", async () => {
  const s = await opening();
  await cancel(s, "t1");
  await settle();
  assert.deepEqual(s.pc.sent, [], "the cancel alone does not release it");
  s.tts.hold = undefined;
  await s.say("t2", "oyun modunu kapat");
  assert.equal(s.answer("t2"), GAME_MODE_TEXT.withdrawn);
  await tick(50);
  assert.deepEqual(s.pc.sent, []);
  assert.deepEqual(s.notices, []);

  // Both frames back to back, as the UI sends them for a typed message.
  const b = await opening();
  await Promise.all([cancel(b, "t1"), b.say("t2", "oyun modunu kapat")]);
  assert.equal(b.answer("t2"), GAME_MODE_TEXT.withdrawn);
  b.tts.hold?.resolve();
  await tick(50);
  assert.deepEqual(b.pc.sent, []);
  // And it can be opened again.
  b.tts.hold = undefined;
  await b.say("t3", "oyun modunu aç");
  await until("asked", () => b.pc.sent.length === 1);
});

test("cancel at push-to-talk, then a spoken 'kapat': whisper is not stopped under it, the 'aç' is withdrawn", async () => {
  const s = await opening();
  await cancel(s, "t1"); // pressed
  await tick(100); // speaking
  s.stt.text = "oyun modunu kapat";
  s.stt.hold = deferred<void>();
  s.tts.hold = undefined;
  const said = s.voice("v2"); // released
  await tick(50);
  assert.equal(s.stt.calls, 1);
  assert.deepEqual(s.pc.sent, [], "still transcribing");
  s.stt.hold.resolve();
  await said;
  assert.equal(s.answer("v2"), GAME_MODE_TEXT.withdrawn);
  await tick(50);
  assert.deepEqual(s.pc.sent, []);
});

test("a spoken 'kapat' without a cancel (no audio had arrived yet) is waited for too", async () => {
  const s = await opening();
  s.stt.text = "oyun modunu kapat";
  s.stt.hold = deferred<void>();
  const said = s.voice("v2");
  s.tts.hold?.resolve(); // the first answer's speech ends while whisper works
  await tick(50);
  assert.deepEqual(s.pc.sent, []);
  s.stt.hold.resolve();
  await said;
  assert.equal(s.answer("v2"), GAME_MODE_TEXT.withdrawn);
  await tick(50);
  assert.deepEqual(s.pc.sent, []);
});

test("cancel, then something else: the 'aç' goes after that turn and its speech", async () => {
  const s = await opening();
  await cancel(s, "t1");
  s.tts.hold = deferred<void>();
  await s.say("t2", "saat kaç");
  assert.match(s.answer("t2") ?? "", /Saat/);
  await tick(30);
  assert.deepEqual(s.pc.sent, [], "tts-svc still speaks the second answer");
  s.tts.hold.resolve();
  await until("asked", () => s.pc.sent.length === 1);
  assert.equal(s.events.at(-1), "pc pc_game_mode_on");

  // Pressed again while the first try was transcribed: the second one counts.
  const again = await opening();
  await cancel(again, "t1");
  again.tts.hold = undefined;
  again.stt.hold = deferred<void>();
  const lost = again.voice("v2");
  await cancel(again, "v2");
  await lost;
  await tick(30);
  assert.deepEqual(again.pc.sent, []);
  again.stt.hold = undefined;
  again.stt.text = "oyun modunu kapat";
  await again.voice("v3");
  assert.equal(again.answer("v3"), GAME_MODE_TEXT.withdrawn);
  await tick(30);
  assert.deepEqual(again.pc.sent, []);
});

test("only cancel ('Durdur'): the speech stops, the 'aç' still goes, after a short wait; a hanging next turn is bounded", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const s = await opening();
    const hung = await opening();
    await cancel(s, "t1");
    await settle();
    mock.timers.tick(REPLY_NEXT_INPUT_GRACE_MS - 1);
    await settle();
    assert.equal(s.pc.sent.length, 0);
    mock.timers.tick(1);
    await settle();
    assert.equal(s.pc.sent.length, 1);

    await cancel(hung, "t1");
    hung.stt.hold = deferred<void>(); // whisper never answers
    void hung.voice("v2");
    await settle();
    mock.timers.tick(REPLY_SPEECH_LIMIT_MS - 1);
    await settle();
    assert.equal(hung.pc.sent.length, 0);
    mock.timers.tick(1);
    await settle();
    assert.equal(hung.pc.sent.length, 1);
  } finally {
    mock.timers.reset();
  }
});

const stop = (s: Awaited<ReturnType<typeof setup>>, id: string) => s.session.handle({ type: "cancel", id, stop: true });
/** What the chat shows besides the answers of the turns themselves. */
const told = (s: Awaited<ReturnType<typeof setup>>) => s.frames.flatMap((f) => (f.type === "assistant_done" && f.id.startsWith("tell-") ? [f.text] : []));

test("'Durdur' while the answer is spoken withdraws the 'aç' at once, says so once and leaves nothing behind (T91.5)", async () => {
  const s = await opening();
  await stop(s, "t1");
  await settle();
  assert.deepEqual(told(s), [GAME_MODE_TEXT.withdrawn]);
  // Not spoken, and the client is told that no speech follows.
  const id = s.frames.flatMap((f) => (f.type === "assistant_done" && f.id !== "t1" ? [f.id] : []))[0];
  assert.deepEqual(s.frames.filter((f) => f.type === "speech_chunk" && f.id === id), [{ type: "speech_chunk", id, seq: 0, final: true }]);
  await stop(s, "t1");
  s.tts.hold?.resolve();
  await tick(50);
  assert.deepEqual([s.pc.sent, s.notices, told(s).length], [[], [], 1]);
  // It is in the history, and it can be opened again.
  s.tts.hold = undefined;
  await s.session.handle({ type: "history_request" });
  const history = s.frames.findLast((f) => f.type === "history");
  assert.equal(history?.type === "history" && history.items.at(-1)?.text, GAME_MODE_TEXT.withdrawn);
  await s.say("t2", "oyun modunu aç");
  assert.equal(s.answer("t2"), GAME_MODE_TEXT.opening);
  await until("asked", () => s.pc.sent.length === 1);
});

test("'Durdur' after an ordinary cancel of the same answer still withdraws it; for another answer it does not (T91.5)", async () => {
  const s = await opening();
  await cancel(s, "t1");
  await stop(s, "t1");
  await settle();
  assert.deepEqual([s.pc.sent, told(s)], [[], [GAME_MODE_TEXT.withdrawn]]);

  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const other = await opening();
    await cancel(other, "t1");
    await other.say("t2", "oyun modunu aç"); // "zaten açılıyor", spoken
    assert.equal(other.answer("t2"), GAME_MODE_TEXT.alreadyOpening);
    await stop(other, "t2");
    await settle();
    mock.timers.tick(REPLY_NEXT_INPUT_GRACE_MS);
    await settle();
    assert.deepEqual([other.pc.sent.length, told(other)], [1, []]);
  } finally {
    mock.timers.reset();
  }
});

test("'Durdur' after 'kapat' withdrew it, or once the request was sent, changes nothing (T91.5)", async () => {
  const s = await opening();
  s.tts.hold = undefined;
  await Promise.all([cancel(s, "t1"), s.say("t2", "oyun modunu kapat")]);
  await stop(s, "t1");
  await tick(30);
  assert.deepEqual([s.pc.sent, told(s)], [[], []]);

  const sent = await setup();
  await sent.speech();
  await sent.say("t1", "oyun modunu aç");
  await until("asked", () => sent.pc.sent.length === 1);
  await stop(sent, "t1");
  await tick(30);
  assert.deepEqual([sent.pc.sent.length, told(sent)], [1, []]);
});

test("'Durdur' while the model still writes the answer: withdrawn and said so after the turn's end; an ordinary cancel stays silent (T91.5)", async () => {
  for (const pressed of [true, false]) {
    const writing = deferred<void>();
    let answered: unknown;
    const s = await setup({
      agent: (call) => ({
        async runTurn(req, cb) {
          answered = await call(req.canUseTool);
          cb.onDelta("Oyun modunu");
          await writing.promise;
          return { text: "Oyun modunu", inputTokens: 1, outputTokens: 1, durationMs: 1 };
        },
      }),
    });
    const turn = s.say("t1", "birazdan oynayacağım, bilgisayarda yer açar mısın");
    await until("the tool's answer", () => answered !== undefined);
    assert.match(JSON.stringify(answered), /Oyun modunu açıyorum/);
    await (pressed ? stop(s, "t1") : cancel(s, "t1"));
    writing.resolve();
    await turn;
    await tick(30);
    assert.deepEqual([s.pc.sent, told(s)], [[], pressed ? [GAME_MODE_TEXT.withdrawn] : []]);
    if (pressed) assert.ok(s.frames.findIndex((f) => f.type === "state" && f.state === "idle") < s.frames.findIndex((f) => f.type === "assistant_done" && f.id !== "t1"));
  }
});

test("'Yeni sohbet' while the answer is spoken withdraws the 'aç' like 'Durdur'; the model hears nothing of the old conversation (T88.6)", async () => {
  const prompts: string[] = [];
  const s = await setup({
    agent: () => ({
      async runTurn(req) {
        prompts.push(req.prompt);
        return { text: "Tamam.", inputTokens: 1, outputTokens: 1, durationMs: 1 };
      },
    }),
  });
  await s.speech();
  await s.say("t0", "oyun modunu kapat");
  s.tts.hold = deferred<void>();
  await s.say("t1", "oyun modunu aç");
  const sent = s.pc.sent.length;
  await s.session.handle({ type: "conversation_new", id: "n1" });
  await settle();
  assert.equal(s.pc.sent.length, sent);
  assert.deepEqual(told(s), [GAME_MODE_TEXT.withdrawn]);
  s.tts.hold = undefined;
  await s.say("t2", "bana kısa bir fıkra anlatır mısın");
  assert.equal(prompts.length, 1);
  assert.match(prompts[0] ?? "", /fıkra/);
  // Only what the new chat shows too.
  assert.match(prompts[0] ?? "", /vazgeçtim; açılmadı/);
  assert.doesNotMatch(prompts[0] ?? "", /Oyun modunu açıyorum|Oyun modunu kapattım/);
});

test("a lost connection or a closed page is no 'Durdur': the 'aç' goes on as before (T91.5)", async () => {
  const s = await opening();
  s.tts.hold?.resolve();
  void s.session.drop();
  await until("asked", () => s.pc.sent.length === 1);
  assert.deepEqual(told(s), []);
});

test("on, by voice from an older client: its `speak` of the answer is waited for", async () => {
  const s = await setup();
  s.tts.hold = deferred<void>();
  await s.voice("v1");
  await until("answered", () => s.answer("v1") !== undefined);
  const speaking = s.session.handle({ type: "speak", id: "v1", text: s.answer("v1") ?? "" });
  await tick(30);
  assert.equal(s.pc.sent.length, 0);
  s.tts.hold.resolve();
  await speaking;
  await until("asked", () => s.pc.sent.length === 1);
  assert.deepEqual(s.events, ["answered", "spoken", "pc pc_game_mode_on"]);

  // A client that turned speech off never sends `speak`: no grace.
  const silent = await setup();
  await silent.speech(false);
  const started = Date.now();
  await silent.voice("v1");
  await until("asked", () => silent.pc.sent.length === 1);
  assert.ok(Date.now() - started < REPLY_SPEAK_GRACE_MS);
});

// ------------------------------------------------------------------ outcomes after the answer

test("on: a docker failure after the answer reaches the user as one notice; the next success resolves it", async () => {
  const s = await setup();
  s.pc.answer = { ok: false, code: "failed", data: { reason: "docker_failed", exitCode: 17 } };
  await s.say("t1", "oyun modunu aç");
  await until("notice", () => s.notices.length === 1);
  assert.deepEqual({ ...s.notices[0], body: "" }, { ...GAME_MODE_NOTIFICATION, body: "", renotify: true });
  assert.match(s.notices[0]?.body ?? "", /açılamadı: konuşma servisleri durdurulamadı \(Docker hata kodu 17\)\. Biri durmuş olabilir/);
  assert.equal(s.records.at(-1)?.decision, "failed");
  s.pc.answer = { ok: true, code: "done", data: {} };
  await s.say("t2", "oyun modunu aç");
  await until("resolved", () => s.resolved() === 1);
  assert.equal(s.notices.length, 1);
});

test("the permission switched off while the answer is spoken: nothing is sent, the user is told", async () => {
  const s = await setup();
  await s.speech();
  s.tts.hold = deferred<void>();
  await s.say("t1", "oyun modunu aç");
  assert.deepEqual(await s.store.setEnabled(MANAGER, ON_ROW, false), { ok: true, changed: true });
  s.tts.hold.resolve();
  await until("notice", () => s.notices.length === 1);
  assert.equal(s.notices[0]?.body, GAME_MODE_TEXT.notAllowed);
  assert.deepEqual(s.pc.sent, []);
});

test("the PC gone, signed out or older by the time the answer is spoken: nothing is sent, 'açılmadı' with the reason", async () => {
  const cases: Array<[(s: Awaited<ReturnType<typeof setup>>) => void, string]> = [
    [(s) => s.tracker.disconnected(), GAME_MODE_TEXT.notConnected],
    [(s) => s.tracker.report({ session: "none", tray: false, pc: null }), GAME_MODE_TEXT.noSession],
    [(s) => s.report(null), GAME_MODE_TEXT.noState],
    [(s) => s.report({ locked: false, fullscreen: false, gameMode: false }), GAME_MODE_TEXT.update],
  ];
  for (const [change, text] of cases) {
    const s = await opening();
    change(s);
    s.tts.hold?.resolve();
    await until(text, () => s.notices.length === 1);
    assert.equal(s.notices[0]?.body, text);
    assert.deepEqual(s.pc.sent, []);
    assert.equal(s.records.at(-1)?.decision, "unavailable");
  }
});

test("off while on still waits for its speech withdraws it; on twice is said once", async () => {
  const s = await setup();
  await s.speech();
  s.tts.hold = deferred<void>();
  await s.say("t1", "oyun modunu aç");
  await s.say("t2", "oyun modunu aç");
  assert.equal(s.answer("t2"), GAME_MODE_TEXT.alreadyOpening);
  await s.say("t3", "oyun modunu kapat");
  assert.equal(s.answer("t3"), GAME_MODE_TEXT.withdrawn);
  s.tts.hold.resolve();
  await tick(50);
  assert.deepEqual(s.pc.sent, []);
  assert.deepEqual(s.notices, []);
});

test("off: answered with the outcome: done, already off, docker missing, failed", async () => {
  const s = await setup({ pc: pcFlags({ gameMode: true }) });
  await s.say("t1", "oyun modundan çık");
  assert.equal(s.answer("t1"), GAME_MODE_TEXT.closed);
  assert.deepEqual(s.pc.sent[0]?.req, { op: "run", action: PC_GAME_MODE_OFF_TOOL });
  const cases: Array<[Omit<PcResponse, "requestId">, string | RegExp]> = [
    [{ ok: true, code: "done", data: { already: true } }, GAME_MODE_TEXT.alreadyClosed],
    [{ ok: true, code: "done", data: { servicesNotStarted: true } }, GAME_MODE_TEXT.closedWithoutServices],
    [{ ok: true, code: "done", data: { notSaved: true } }, GAME_MODE_TEXT.closed + GAME_MODE_TEXT.notSaved],
    [{ ok: false, code: "failed", data: { reason: "docker_failed", exitCode: 1 } }, /kapatılamadı: konuşma servisleri başlatılamadı.*hâlâ açık/],
    [{ ok: false, code: "failed", data: { reason: "busy" } }, /başka bir Docker işlemi sürüyor/],
    [{ ok: false, code: "interrupted" }, /bağlantı koptu; .*bilinmiyor/],
  ];
  let i = 1;
  for (const [answer, expected] of cases) {
    s.pc.answer = answer;
    const id = `t${++i}`;
    await s.say(id, "oyun modunu kapat");
    if (typeof expected === "string") assert.equal(s.answer(id), expected);
    else assert.match(s.answer(id) ?? "", expected);
  }
  assert.deepEqual(s.notices, [], "told in the answer, not twice");
});

test("off that takes long: 'kapatıyorum' first, a later failure as a notice; on meanwhile is refused", async () => {
  const s = await setup({ pc: pcFlags({ gameMode: true }), offAnswerWaitMs: 20 });
  const docker = deferred<Omit<PcResponse, "requestId">>();
  s.pc.answer = docker.promise;
  await s.say("t1", "oyun modunu kapat");
  assert.equal(s.answer("t1"), GAME_MODE_TEXT.closing);
  await s.say("t2", "oyun modunu aç");
  assert.equal(s.answer("t2"), GAME_MODE_TEXT.busyClosing);
  docker.resolve({ ok: false, code: "failed", data: { reason: "timeout" } });
  await until("notice", () => s.notices.length === 1);
  assert.match(s.notices[0]?.body ?? "", /zamanında bitmedi; .*henüz bilinmiyor/);
  assert.equal(s.pc.sent.length, 1);
  // The services may be running although game mode is still reported on: "aç" is not "zaten açık".
  s.pc.answer = { ok: true, code: "done", data: {} };
  await s.say("t3", "oyun modunu aç");
  assert.equal(s.answer("t3"), GAME_MODE_TEXT.opening);
  await until("asked", () => s.pc.sent.length === 2);
  await until("settled", () => s.resolved() === 1);
  await s.say("t4", "oyun modunu aç");
  assert.equal(s.answer("t4"), GAME_MODE_TEXT.alreadyOn);
});

test("on while game mode is on: said so, the PC is not asked", async () => {
  const s = await setup({ pc: pcFlags({ gameMode: true }) });
  await s.say("t1", "oyun modunu aç");
  assert.equal(s.answer("t1"), GAME_MODE_TEXT.alreadyOn);
  await tick(20);
  assert.deepEqual(s.pc.sent, []);
});

test("a failed answer without a reason (pipe broken, service gave up) does not claim that nothing happened", () => {
  const text = (on: boolean, data?: unknown) => gameModeFailureText(on, { requestId: "r", ok: false, code: "failed", ...(data ? { data } : {}) });
  assert.match(text(true), /açılıp açılmadığı henüz bilinmiyor/);
  assert.match(text(false), /kapanıp kapanmadığı henüz bilinmiyor/);
  assert.doesNotMatch(text(true) + text(false), /açılamadı|kapatılamadı/);
  assert.match(text(true, { reason: "docker_missing" }), /açılamadı/);
});

test("every PC answer code gives a Turkish failure text", () => {
  for (const on of [true, false]) {
    for (const code of [...PC_RESPONSE_CODES, "interrupted", "timeout"] as const) {
      const text = gameModeFailureText(on, { requestId: "r", ok: false, code });
      assert.ok(text.length > 10 && !/undefined|null/.test(text), `${code}: ${text}`);
    }
  }
});

// ------------------------------------------------------------------ older tray or service, PC off, read-only

test("an older tray or service (no gameModeControl): a clear update text, nothing sent", async () => {
  const s = await setup({ pc: { locked: false, fullscreen: false, gameMode: true } });
  await s.say("t1", "oyun modunu kapat");
  assert.equal(s.answer("t1"), GAME_MODE_TEXT.update);
  s.report({ locked: false, fullscreen: false, gameMode: false });
  await s.say("t2", "oyun modunu aç");
  assert.equal(s.answer("t2"), GAME_MODE_TEXT.update);
  await tick(20);
  assert.deepEqual(s.pc.sent, []);
  // A PC that says no although it announced the actions: the same text.
  s.report(pcFlags({ gameMode: true }));
  s.pc.answer = { ok: false, code: "rejected" };
  await s.say("t3", "oyun modunu kapat");
  assert.equal(s.answer("t3"), GAME_MODE_TEXT.update);
  // The tray is there but has not reported yet.
  s.report(null);
  await s.say("t4", "oyun modunu kapat");
  assert.equal(s.answer("t4"), GAME_MODE_TEXT.stateUnknown);
});

test("PC off: the usual text, nothing sent; read-only mode refuses", async () => {
  const off = await setup({ state: "off" });
  await off.say("t1", "oyun modunu aç");
  assert.equal(off.answer("t1"), "Bilgisayar kapalı. Bu komut şu an çalışmıyor.");
  assert.deepEqual(off.pc.sent, []);
  const ro = await setup({ readOnly: true });
  await ro.say("t1", "oyun modunu aç");
  assert.equal(ro.answer("t1"), cfg.direct.messages.read_only);
  await tick(20);
  assert.deepEqual(ro.pc.sent, []);
});

// ------------------------------------------------------------------ the button

test("the button: pc_game_mode_off waits for the real outcome and answers its own frame", async () => {
  const s = await setup({ pc: pcFlags({ gameMode: true }), offAnswerWaitMs: 10 });
  const docker = deferred<Omit<PcResponse, "requestId">>();
  s.pc.answer = docker.promise;
  const parsed = parseClientFrame(JSON.stringify({ type: "pc_game_mode_off", id: "g1" }));
  assert.ok(parsed.ok);
  const pressed = s.session.handle(parsed.frame);
  await tick(40);
  const results = () => s.frames.filter((f) => f.type === "pc_game_mode_result");
  assert.deepEqual(results(), [], "no early 'kapatıyorum'");
  docker.resolve({ ok: true, code: "done", data: {} });
  await pressed;
  assert.deepEqual(results(), [{ type: "pc_game_mode_result", id: "g1", ok: true, message: GAME_MODE_TEXT.closed }]);
  assert.deepEqual([s.records[0]?.device, s.records[0]?.decision], ["phone", "done"]);
  assert.equal(parseClientFrame('{"type":"pc_game_mode_off"}').ok, false);
});

test("the button goes through the same permission row, PC state and read-only mode", async () => {
  const press = async (s: Awaited<ReturnType<typeof setup>>) => {
    await s.session.handle({ type: "pc_game_mode_off", id: "g1" });
    const f = s.frames.find((x) => x.type === "pc_game_mode_result");
    assert.ok(f?.type === "pc_game_mode_result");
    assert.deepEqual(s.pc.sent, []);
    return [f.ok, f.message];
  };
  const denied = await setup({ pc: pcFlags({ gameMode: true }) });
  await denied.store.setEnabled(MANAGER, OFF_ROW, false);
  assert.deepEqual(await press(denied), [false, "Bu komut izinli değil."]);
  assert.deepEqual(await press(await setup({ state: "off" })), [false, "Bilgisayar kapalı. Bu komut şu an çalışmıyor."]);
  assert.deepEqual(await press(await setup({ readOnly: true, pc: pcFlags({ gameMode: true }) })), [false, "Çekirdek salt okunur kipte; oyun modu kapatılmadı."]);
  assert.deepEqual(await press(await setup({ pc: { locked: false, fullscreen: false, gameMode: true } })), [false, GAME_MODE_TEXT.update]);
});

// ------------------------------------------------------------------ router.yaml

test("tier 0: whole sentences only, before the device rules", () => {
  const rule = (text: string) => router.route({ text, source: "text", device: "d" }).rule;
  for (const t of ["oyun modunu aç", "Oyun modunu aç.", "oyun modunu açar mısın", "oyun modunu başlat", "oyun modunu çalıştır", "lütfen oyun modunu aç", "oyun modu aç", "oyun moduna geç", "oyun moduna geçer misin", "oyun moduna al", "bilgisayarda oyun modunu aç", "bilgisayarı oyun moduna al"]) {
    assert.equal(rule(t), "pc-game-mode-on", t);
  }
  for (const t of ["oyun modunu kapat", "oyun modunu kapatır mısın", "oyun modundan çık", "oyun modundan çıkar mısın", "oyun modunu durdur", "bilgisayarda oyun modunu kapat", "bilgisayarın oyun modunu kapat"]) {
    assert.equal(rule(t), "pc-game-mode-off", t);
  }
  for (const t of ["oyun modu açık mı", "oyun modunu açma", "oyun modunu kapatma", "oyun modu nedir", "oyun modunu aç ve ışığı kapat", "oyun aç", "oyunu kapat", "gece modunu aç", "oyun modunu açınca ne olur", "oyun modunu yarın aç"]) {
    assert.ok(!["pc-game-mode-on", "pc-game-mode-off"].includes(rule(t) ?? ""), `${t} -> ${rule(t)}`);
  }
});

// ------------------------------------------------------------------ default-on rows

const VOLUME: PcTargetRef = { action: "volume", kind: "system", id: "volume", label: "Bilgisayarın sesi" };

function store(dir: string, logs: string[] = []) {
  return new PcPermissionStore({ dir, managers: [MANAGER], defaultOn: GAME_MODE_REFS, retryDelaysMs: [], log: (m) => logs.push(m) });
}
const reopen = async (dir: string, logs?: string[]) => {
  const s = store(dir, logs);
  await s.load();
  return s;
};
const states = (s: PcPermissionStore) => GAME_MODE_REFS.map((r) => s.lookup(r).state);
const freshDir = () => {
  const dir = join(base, `p${++n}`, "pc");
  mkdirSync(dir, { recursive: true });
  return dir;
};

test("the rows are on for a new and for an existing installation; permissions.json stays readable for an older Core", async () => {
  const dir = freshDir();
  // An installation from before T91: a list without the rows.
  const old = new PcPermissionStore({ dir, managers: [MANAGER] });
  await old.load();
  await old.recordRefusal(VOLUME);
  const before = readFileSync(join(dir, PC_PERMISSIONS_FILE), "utf8");

  const s = await reopen(dir);
  assert.deepEqual(states(s), ["on", "on"]);
  assert.equal(s.lookup(VOLUME).state, "off", "the other rows keep their switch");
  assert.equal(readFileSync(join(dir, PC_PERMISSIONS_FILE), "utf8"), before);
  const listed = (await s.list()).rows.filter((r) => r.action.startsWith("game_mode"));
  assert.deepEqual(listed.map((r) => [r.label, r.group, r.enabled, r.seen, r.requests]), [
    ["Oyun modu", "games", true, true, 0],
    ["Oyun modu", "games", true, true, 0],
  ]);
  assert.equal(s.unseen, 1, "only the refused volume row");

  // Every kind of write keeps the new actions out of the old file (an older Core would quarantine it).
  await s.setEnabled(MANAGER, OFF_ROW, false);
  await s.recordRefusal(GAME_MODE_REFS[1] as PcTargetRef);
  await s.markAllSeen();
  await s.setEnabled(MANAGER, pcRowId("volume", "system", "volume"), true);
  assert.doesNotMatch(readFileSync(join(dir, PC_PERMISSIONS_FILE), "utf8"), /game_mode/);
  const older = new PcPermissionStore({ dir, managers: [MANAGER] });
  await older.load();
  assert.equal(older.available, true);
  assert.equal(older.lookup(VOLUME).state, "on");
});

test("a row the user switched off or removed is never switched on again", async () => {
  const dir = freshDir();
  const s = await reopen(dir);
  assert.deepEqual(await s.setEnabled(MANAGER, ON_ROW, false), { ok: true, changed: true });
  assert.deepEqual(await s.deleteRow(MANAGER, OFF_ROW), { ok: true });
  const again = await reopen(dir);
  assert.deepEqual(states(again), ["off", "missing"]);
  // The next request of the removed one adds it off, like any row.
  await again.recordRefusal(GAME_MODE_REFS[1] as PcTargetRef);
  assert.deepEqual(states(await reopen(dir)), ["off", "off"]);
});

test("defaults that cannot be read start off (the user's choice is unknown); a corrupt main list refuses everything", async () => {
  const dir = freshDir();
  writeFileSync(join(dir, PC_PERMISSION_DEFAULTS_FILE), "{ not json");
  const logs: string[] = [];
  assert.deepEqual(states(await reopen(dir, logs)), ["off", "off"]);
  assert.ok(logs.some((l) => l.includes(PC_PERMISSION_DEFAULTS_FILE)));
  // The next start finds only the quarantined copy: still off.
  assert.equal(existsSync(join(dir, PC_PERMISSION_DEFAULTS_FILE)), false);
  const s = await reopen(dir);
  assert.deepEqual(states(s), ["off", "off"]);
  assert.deepEqual(await s.setEnabled(MANAGER, ON_ROW, true), { ok: true, changed: true });
  assert.deepEqual(states(await reopen(dir)), ["on", "off"]);

  const broken = freshDir();
  writeFileSync(join(broken, PC_PERMISSIONS_FILE), "{ not json");
  assert.deepEqual(states(await reopen(broken)), ["unavailable", "unavailable"]);
});

test("defaults only locked at startup: a refusal does not overwrite the file, the user's change does", async () => {
  const dir = freshDir();
  const first = await reopen(dir);
  await first.setEnabled(MANAGER, OFF_ROW, false);
  const path = join(dir, PC_PERMISSION_DEFAULTS_FILE);
  const sound = readFileSync(path, "utf8");
  const reopenLocked = async () => {
    const fs: AtomicFs = {
      mkdir: nodeFs.mkdir,
      open: nodeFs.open,
      rename: nodeFs.rename,
      unlink: nodeFs.unlink,
      readdir: (d) => nodeFs.readdir(d),
      readFile: async (f, e) => {
        if (f === path) throw Object.assign(new Error("busy"), { code: "EBUSY" });
        return nodeFs.readFile(f, e);
      },
    };
    const s = new PcPermissionStore({ dir, managers: [MANAGER], defaultOn: GAME_MODE_REFS, retryDelaysMs: [], fs });
    await s.load();
    return s;
  };
  const locked = await reopenLocked();
  assert.deepEqual(states(locked), ["off", "off"]);
  const refused = await locked.recordRefusal(GAME_MODE_REFS[0] as PcTargetRef);
  assert.deepEqual(refused, { ok: true, rowId: ON_ROW, created: false });
  assert.equal((await locked.list()).rows.find((r) => r.rowId === ON_ROW)?.requests, 1);
  await locked.markAllSeen();
  await locked.recordRefusal(VOLUME); // the main list is written as ever
  assert.equal(locked.lookup(VOLUME).state, "off");
  assert.equal(readFileSync(path, "utf8"), sound);
  assert.deepEqual(states(await reopen(dir)), ["on", "off"], "the next start reads the user's choice again");

  // Switching or removing a row is the user's choice: written, and from then on refusals are too.
  assert.deepEqual(await locked.setEnabled(MANAGER, OFF_ROW, true), { ok: true, changed: true });
  assert.deepEqual(states(await reopen(dir)), ["off", "on"]);
  await locked.recordRefusal(GAME_MODE_REFS[0] as PcTargetRef);
  assert.equal((await (await reopen(dir)).list()).rows.find((r) => r.rowId === ON_ROW)?.requests, 2);
  const other = await reopenLocked();
  assert.deepEqual(await other.deleteRow(MANAGER, ON_ROW), { ok: true });
  assert.deepEqual(states(await reopen(dir)), ["missing", "off"]);
});
