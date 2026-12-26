/**
 * T28.3 (docs/08 §T28.3): the correction phrase ("yanlış anladın") flags the
 * socket's last completed turn as a `misunderstood` dev-note; the
 * Development tab sets the cause of a voice note. The model, whisper-svc and
 * tts-svc are mocked; the notes go to a real TurnNotes in a temp folder.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { AgentRunner, TurnCallbacks, TurnRequest, TurnResult } from "../src/agent.js";
import { ConversationLog } from "../src/conversation-log.js";
import { TurnNotes, type DevNoteOp, type TurnNote } from "../src/dev-notes.js";
import { PermissionPolicy } from "../src/permissions.js";
import type { ClientFrame, DevItem, ServerFrame } from "../src/protocol.js";
import { ESCALATION_MARKER, type RouteDecision } from "../src/router.js";
import { parseServices } from "../src/services.js";
import { DevelopmentTab, MISUNDERSTOOD_REPLIES, Session } from "../src/session.js";
import type { SttClient } from "../src/speech.js";

const base = mkdtempSync(join(tmpdir(), "shadow-session-misunderstood-test-"));
const open: Session[] = [];
after(async () => {
  await Promise.all(open.map((s) => s.close("test_end")));
  rmSync(base, { recursive: true, force: true });
});

const services = parseServices(["services:", "  - name: home-assistant", "    kind: mcp", "    url: http://localhost:1/sse", "    permission: confirm"].join("\n"), {}).services;

type Script = (req: TurnRequest, cb: TurnCallbacks) => Promise<Partial<TurnResult> | void>;

class MockAgent implements AgentRunner {
  calls: TurnRequest[] = [];
  constructor(public script: Script) {}
  async runTurn(req: TurnRequest, cb: TurnCallbacks): Promise<TurnResult> {
    this.calls.push(req);
    const r = (await this.script(req, cb)) ?? {};
    return { text: "", inputTokens: 3, outputTokens: 2, durationMs: 7, sessionId: "sdk-1", ...r };
  }
}

/** A controllable fake whisper: each transcribe() waits for release(text). */
function heldStt() {
  const queue: Array<(text: string) => void> = [];
  const stt: SttClient = {
    transcribe: (_a, _m, s) =>
      new Promise((res, rej) => {
        s?.addEventListener("abort", () => rej(new Error("aborted")), { once: true });
        queue.push((text) => res({ text }));
      }),
  };
  return { stt, release: (text: string) => queue.shift()?.(text), waiting: () => queue.length };
}

const tick = () => new Promise((r) => setTimeout(r, 5));

let counter = 0;
function harness(opts: { script?: Script; stt?: SttClient; devCore?: boolean; decision?: RouteDecision; noStore?: boolean } = {}) {
  const frames: ServerFrame[] = [];
  const agent = new MockAgent(opts.script ?? (async (_req, cb) => (cb.onDelta("Tamam."), { text: "Tamam." })));
  const dir = join(base, `d${++counter}`);
  const log = new ConversationLog(join(dir, "data"));
  const ops: DevNoteOp[] = [];
  const notes = new TurnNotes({ dir: join(dir, "dev-notes"), coalesceMs: 0, ...(opts.devCore ? { forward: (op: DevNoteOp) => void ops.push(op) } : {}) });
  let routed = 0;
  const sessionId = `s${counter}`;
  const session = new Session(
    {
      agent,
      policy: new PermissionPolicy(services),
      router: {
        route: () => {
          routed++;
          return opts.decision ?? { model: "test-model" };
        },
        onUsage: () => {},
      },
      stt: opts.stt ?? { transcribe: async () => ({ text: "" }) },
      tts: {
        synthesize: async () => ({ mime: "audio/wav", data: Buffer.from("RIFF") }),
        voices: async () => ({ default: "v", voices: ["v"] }),
      },
      log,
      logger: { info: () => {}, warn: () => {} },
      ...(opts.noStore ? {} : { misunderstood: notes }),
    },
    { sessionId, device: "browser" },
    (f) => frames.push(f),
  );
  open.push(session);
  const lines = async () => {
    await session.close("test_end");
    const root = join(log.dataDir, "conversations");
    const day = readdirSync(root)[0] as string;
    const file = readdirSync(join(root, day))[0] as string;
    return readFileSync(join(root, day, file), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
  };
  return {
    session,
    frames,
    agent,
    notes,
    ops,
    sessionId,
    routed: () => routed,
    send: (f: ClientFrame) => session.handle(f),
    doneText: (id: string) => frames.filter((f): f is Extract<ServerFrame, { type: "assistant_done" }> => f.type === "assistant_done" && f.id === id).map((f) => f.text),
    misunderstood: async (): Promise<TurnNote[]> => (await notes.read()).notes.filter((n) => n.kind === "misunderstood"),
    lines,
  };
}

const audio = (id: string): ClientFrame => ({ type: "audio", id, mime: "audio/webm", data: "ZmFrZQ==" });

test("text turn then the phrase: one note, input text / cause understanding, the turn's text and original start; no model call", async () => {
  const h = harness({ decision: { model: "m", tier: 1, source: "static", rule: "lights" } });
  const before = Date.now();
  await h.send({ type: "user_text", id: "t1", text: "salonun ışığını aç" });
  const after1 = Date.now();
  await h.send({ type: "user_text", id: "t2", text: "Yanlış anladın." });
  assert.equal(h.agent.calls.length, 1, "the flag never reaches the model");
  assert.equal(h.routed(), 1, "the router is never asked for the flag");
  assert.deepEqual(h.doneText("t2"), [MISUNDERSTOOD_REPLIES.flagged]);
  const t2 = h.frames.filter((f) => "id" in f && f.id === "t2").map((f) => f.type);
  assert.deepEqual(t2, ["assistant_delta", "assistant_done"]);
  const [note, ...rest] = await h.misunderstood();
  assert.equal(rest.length, 0);
  assert.equal(note?.input, "text");
  assert.equal(note?.cause, "understanding");
  assert.equal(note?.tier, 1);
  assert.equal(note?.routeSource, "static");
  assert.equal(note?.routeRule, "lights");
  assert.equal(note?.lastTurnId, "t1");
  assert.equal(note?.commands?.length, 1);
  assert.equal(note?.commands?.[0]?.text, "salonun ışığını aç");
  const at = Date.parse(note?.commands?.[0]?.at ?? "");
  assert.ok(at >= before && at <= after1, "the turn's own start, not the flag's");
});

test("a text the phone recognized itself (onDevice): the note is a voice one like whisper's; the turn stays a text one (T98.1)", async () => {
  const h = harness();
  await h.send({ type: "user_text", id: "t1", text: "ışığı kapat", onDevice: true });
  await h.send({ type: "user_text", id: "t2", text: "yanlış anladın", onDevice: true });
  const [note, ...rest] = await h.misunderstood();
  assert.equal(rest.length, 0);
  assert.equal(note?.input, "voice");
  assert.equal(note?.cause, "unknown");
  assert.equal(note?.message, "yanlış anlaşılan komut (sesli)");
  // A typed turn right after it is a text one again.
  await h.send({ type: "user_text", id: "t3", text: "ışığı aç" });
  await h.send({ type: "user_text", id: "t4", text: "yanlış anladın", onDevice: true });
  assert.deepEqual((await h.misunderstood()).map((n) => [n.lastTurnId, n.input]).sort(), [["t1", "voice"], ["t3", "text"]]);
  // Everything else sees a text turn: no transcript frame, and the log says text.
  assert.equal(h.frames.some((f) => f.type === "transcript"), false);
  const users = (await h.lines()).filter((l) => l.kind === "user");
  assert.deepEqual(users.map((l) => l.source), ["text", "text", "text", "text"]);
});

test("escalated turn (legacy runner, tier 1 -> 2): the note's tier is the final tier, not the routed one", async () => {
  const h = harness({
    decision: { model: "m1", tier: 1, escalateTo: { tier: 2, model: "m2" }, source: "default" },
    script: async (req, cb) => {
      if (req.model === "m1") {
        cb.onDelta(ESCALATION_MARKER);
        return { text: ESCALATION_MARKER };
      }
      cb.onDelta("Ayrıntılı cevap.");
      return { text: "Ayrıntılı cevap." };
    },
  });
  await h.send({ type: "user_text", id: "t1", text: "salonun ışığını aç" });
  assert.deepEqual(
    h.agent.calls.map((c) => c.model),
    ["m1", "m2"],
    "the turn really escalated",
  );
  await h.send({ type: "user_text", id: "t2", text: "yanlış anladın" });
  assert.deepEqual(h.doneText("t2"), [MISUNDERSTOOD_REPLIES.flagged]);
  const [note, ...rest] = await h.misunderstood();
  assert.equal(rest.length, 0);
  assert.equal(note?.tier, 2);
  assert.equal(note?.routeSource, "default");
});

test("flag twice: one note, count 1, the second reply; the snapshot stays", async () => {
  const h = harness();
  await h.send({ type: "user_text", id: "t1", text: "ışığı kapat" });
  await h.send({ type: "user_text", id: "t2", text: "yanlis anladin" });
  await h.send({ type: "user_text", id: "t3", text: "ben öyle demedim" });
  assert.deepEqual(h.doneText("t2"), [MISUNDERSTOOD_REPLIES.flagged]);
  assert.deepEqual(h.doneText("t3"), [MISUNDERSTOOD_REPLIES.again]);
  const notes = await h.misunderstood();
  assert.equal(notes.length, 1);
  assert.equal(notes[0]?.count, 1);
});

test("the flag writes user + assistant log entries and no route / usage / timing", async () => {
  const h = harness();
  await h.send({ type: "user_text", id: "t1", text: "ışığı kapat" });
  await h.send({ type: "user_text", id: "t2", text: "yanlış anladın" });
  const t2 = (await h.lines()).filter((l) => l.id === "t2");
  assert.deepEqual(
    t2.map((l) => [l.kind, l.text, l.source]),
    [
      ["user", "yanlış anladın", "text"],
      ["assistant", MISUNDERSTOOD_REPLIES.flagged, undefined],
    ],
  );
});

test("fresh socket, after a cancelled turn and after an error turn: no note, the 'no previous' reply", async () => {
  const fresh = harness();
  await fresh.send({ type: "user_text", id: "t1", text: "yanlış anladın" });
  assert.deepEqual(fresh.doneText("t1"), [MISUNDERSTOOD_REPLIES.none]);
  assert.equal(fresh.agent.calls.length, 0);

  const cancelled = harness({ script: async () => ({ text: "ok" }) });
  // A completed turn first: the cancelled one must not fall back to it.
  await cancelled.send({ type: "user_text", id: "t0", text: "saat kaç" });
  cancelled.agent.script = (req) => new Promise((res) => req.signal.addEventListener("abort", () => res({ text: "" }), { once: true }));
  const running = cancelled.send({ type: "user_text", id: "t1", text: "ışığı aç" });
  await tick();
  await cancelled.send({ type: "cancel", id: "t1" });
  await running;
  await cancelled.send({ type: "user_text", id: "t2", text: "yanlış anladın" });
  assert.deepEqual(cancelled.doneText("t2"), [MISUNDERSTOOD_REPLIES.none]);

  const failed = harness({ script: async () => ({ error: "boom" }) });
  await failed.send({ type: "user_text", id: "t1", text: "ışığı aç" });
  await failed.send({ type: "user_text", id: "t2", text: "yanlış anladın" });
  assert.deepEqual(failed.doneText("t2"), [MISUNDERSTOOD_REPLIES.none]);

  for (const h of [fresh, cancelled, failed]) assert.deepEqual(await h.misunderstood(), []);
});

test("voice turn (fake STT) then a spoken flag: input voice, cause unknown, the STT text", async () => {
  const held = heldStt();
  const h = harness({ stt: held.stt });
  const first = h.send(audio("t1"));
  await tick();
  held.release("salonun ışığını kapat");
  await first;
  const flag = h.send(audio("t2"));
  await tick();
  held.release("yanlış duydun");
  await flag;
  assert.deepEqual(h.doneText("t2"), [MISUNDERSTOOD_REPLIES.flagged]);
  const [note] = await h.misunderstood();
  assert.equal(note?.input, "voice");
  assert.equal(note?.cause, "unknown");
  assert.equal(note?.commands?.[0]?.text, "salonun ışığını kapat");
  assert.equal(h.agent.calls.length, 1);
});

test("a turn that starts and ends while the flag's transcript is made: the flag is not applied to it", async () => {
  const held = heldStt();
  const h = harness({ stt: held.stt });
  await h.send({ type: "user_text", id: "t1", text: "ışığı aç" });
  const flag = h.send(audio("t2"));
  await tick();
  // Another device's way in on this socket: a typed turn runs and completes meanwhile.
  await h.send({ type: "user_text", id: "t3", text: "saat kaç" });
  held.release("yanlış anladın");
  await flag;
  assert.deepEqual(h.doneText("t2"), [MISUNDERSTOOD_REPLIES.none]);
  assert.deepEqual(await h.misunderstood(), []);
});

test("a turn running when the phrase comes: the existing busy error; nothing recorded", async () => {
  let release: () => void = () => {};
  const h = harness({ script: () => new Promise((res) => (release = () => res({ text: "ok" }))) });
  const running = h.send({ type: "user_text", id: "t1", text: "ışığı aç" });
  await tick();
  await h.send({ type: "user_text", id: "t2", text: "yanlış anladın" });
  const err = h.frames.find((f) => f.type === "error" && f.id === "t2");
  assert.equal(err?.type === "error" ? err.code : undefined, "busy");
  release();
  await running;
  assert.deepEqual(await h.misunderstood(), []);
});

test("a pending confirmation + spoken 'evet' still resolves the confirmation; the phrase there is no answer", async () => {
  const held = heldStt();
  const results: string[] = [];
  const h = harness({
    stt: held.stt,
    script: async (req) => {
      const r = (await req.canUseTool("mcp__home-assistant__lock__HassUnlock", {}, { signal: req.signal, toolUseID: "tu-1" } as never)) as { behavior: string };
      results.push(r.behavior);
      return { text: "ok" };
    },
  });
  const turn = h.send({ type: "user_text", id: "t1", text: "kapıyı aç" });
  await tick();
  assert.ok(h.frames.some((f) => f.type === "confirm_request"));
  const v1 = h.send(audio("t2"));
  await tick();
  held.release("yanlış anladın");
  await v1;
  // Not an answer, and a turn is running: busy, the card stays open.
  assert.ok(h.frames.some((f) => f.type === "error" && f.id === "t2" && f.code === "busy"));
  const v2 = h.send(audio("t3"));
  await tick();
  held.release("evet");
  await v2;
  await turn;
  assert.deepEqual(results, ["allow"]);
  assert.deepEqual(await h.misunderstood(), []);
});

test("streamed speech: the fixed reply is spoken under the flag's id when speech_prefs is on", async () => {
  const h = harness();
  await h.send({ type: "speech_prefs", enabled: true, mode: "text" });
  await h.send({ type: "user_text", id: "t1", text: "ışığı aç" });
  await h.send({ type: "user_text", id: "t2", text: "yanlış anladın" });
  await tick();
  const chunks = h.frames.filter((f): f is Extract<ServerFrame, { type: "speech_chunk" }> => f.type === "speech_chunk" && f.id === "t2");
  assert.ok(chunks.length > 0);
  assert.equal(chunks.at(-1)?.final, true);
  assert.match(chunks.map((c) => c.text ?? "").join(""), /not ettim/);
});

test("role dev: the fixed sentence, no note, nothing forwarded", async () => {
  const h = harness({ devCore: true });
  await h.send({ type: "user_text", id: "t1", text: "ışığı aç" });
  await h.send({ type: "user_text", id: "t2", text: "yanlış anladın" });
  assert.deepEqual(h.doneText("t2"), [MISUNDERSTOOD_REPLIES.devCore]);
  assert.deepEqual(await h.misunderstood(), []);
  assert.deepEqual(h.ops, []);
});

test("without the misunderstood dependency the phrase is an ordinary turn", async () => {
  const h = harness({ noStore: true });
  await h.send({ type: "user_text", id: "t1", text: "yanlış anladın" });
  assert.equal(h.agent.calls.length, 1);
});

test("a longer utterance containing the phrase is an ordinary turn", async () => {
  const h = harness();
  await h.send({ type: "user_text", id: "t1", text: "ışığı aç" });
  await h.send({ type: "user_text", id: "t2", text: "yanlış anladın, salonu kapat" });
  assert.equal(h.agent.calls.length, 2);
  assert.deepEqual(await h.misunderstood(), []);
});

test("a failed, empty or cancelled utterance after a completed turn clears the snapshot", async () => {
  for (const outcome of ["stt_error", "empty", "cancel"] as const) {
    const held = heldStt();
    const h = harness({ stt: held.stt });
    await h.send({ type: "user_text", id: "t1", text: "ışığı aç" });
    if (outcome === "stt_error") {
      h.session["deps"].stt = { transcribe: async () => Promise.reject(new Error("down")) };
      await h.send(audio("t2"));
      h.session["deps"].stt = held.stt;
    } else {
      const v = h.send(audio("t2"));
      await tick();
      if (outcome === "cancel") await h.send({ type: "cancel", id: "t2" });
      else held.release("");
      await v;
    }
    await h.send({ type: "user_text", id: "t3", text: "yanlış anladın" });
    assert.deepEqual(h.doneText("t3"), [MISUNDERSTOOD_REPLIES.none], outcome);
    assert.deepEqual(await h.misunderstood(), [], outcome);
  }
});

test("an utterance that fails after a typed turn completed meanwhile does not clear that turn's snapshot", async () => {
  const held = heldStt();
  const h = harness({ stt: held.stt });
  const v = h.send(audio("t1"));
  await tick();
  await h.send({ type: "user_text", id: "t2", text: "ışığı aç" });
  held.release("");
  await v;
  await h.send({ type: "user_text", id: "t3", text: "yanlış anladın" });
  assert.deepEqual(h.doneText("t3"), [MISUNDERSTOOD_REPLIES.flagged]);
  assert.equal((await h.misunderstood())[0]?.lastTurnId, "t2");
});

test("cutting off the speech of a completed answer keeps the snapshot", async () => {
  const h = harness();
  await h.send({ type: "speech_prefs", enabled: true, mode: "text" });
  await h.send({ type: "user_text", id: "t1", text: "ışığı aç" });
  await h.send({ type: "cancel", id: "t1" });
  await h.send({ type: "user_text", id: "t2", text: "yanlış anladın" });
  assert.deepEqual(h.doneText("t2"), [MISUNDERSTOOD_REPLIES.flagged]);
});

test("a cancel right behind an ordinary user_text still finds the turn (no await added before it starts)", async () => {
  const h = harness({ script: (req) => new Promise((res) => req.signal.addEventListener("abort", () => res({ text: "" }), { once: true })) });
  const turn = h.send({ type: "user_text", id: "t1", text: "ışığı aç" });
  await h.send({ type: "cancel", id: "t1" });
  await turn;
  // Ended as cancelled (with an await before startTurn, the cancel would find no turn and this would hang).
  assert.deepEqual(h.doneText("t1"), [""]);
  assert.ok(h.agent.calls.every((c) => c.signal.aborted));
});

test("two flags at once: the first notes it, the second hears it was noted", async () => {
  const h = harness();
  await h.send({ type: "user_text", id: "t1", text: "ışığı aç" });
  await Promise.all([h.send({ type: "user_text", id: "t2", text: "yanlış anladın" }), h.send({ type: "user_text", id: "t3", text: "yanlış anladın" })]);
  assert.deepEqual([...h.doneText("t2"), ...h.doneText("t3")].sort(), [MISUNDERSTOOD_REPLIES.again, MISUNDERSTOOD_REPLIES.flagged].sort());
  assert.equal((await h.misunderstood()).length, 1);
});

test("a turn that starts while the flag is stored gets no state frames from the flag's reply", async () => {
  let release: () => void = () => {};
  const h = harness({ script: () => new Promise((res) => (release = () => res({ text: "ok" }))) });
  h.agent.script = async () => ({ text: "ok" });
  await h.send({ type: "user_text", id: "t1", text: "ışığı aç" });
  h.agent.script = () => new Promise((res) => (release = () => res({ text: "ok" })));
  const flag = h.send({ type: "user_text", id: "t2", text: "yanlış anladın" });
  // The flag is waiting for the store; a new turn starts on the same socket.
  const turn = h.send({ type: "user_text", id: "t3", text: "saat kaç" });
  await flag;
  const afterFlag = h.frames.length;
  assert.deepEqual(h.doneText("t2"), [MISUNDERSTOOD_REPLIES.flagged]);
  const states = h.frames.filter((f) => f.type === "state").map((f) => (f as { state: string }).state);
  assert.equal(states.at(-1), "thinking", "the running turn t3 is not told idle by the flag's reply");
  release();
  await turn;
  assert.ok(h.frames.slice(afterFlag).some((f) => f.type === "state" && f.state === "idle"));
});

// ---------------------------------------------------------------------------
// Development tab

async function devTabWith(devCore = false) {
  const dir = join(base, `tab${++counter}`);
  const notes = new TurnNotes({ dir, coalesceMs: 0, ...(devCore ? { forward: () => {} } : {}) });
  const tab = new DevelopmentTab({ turnNotes: notes, managers: [], logger: { info: () => {}, warn: () => {} } });
  return { notes, tab };
}

const item = (items: DevItem[], input: string) => items.find((i) => i.kind === "misunderstood" && i.input === input);

test("dev tab: misunderstood items carry input / cause / tier / route; cause actions only on voice notes; status and count stay", async () => {
  const { notes, tab } = await devTabWith();
  await notes.recordMisunderstood({ sessionId: "s", turnId: "t1", input: "voice", tier: 0, routeSource: "static", routeRule: "lights", command: { text: "ışığı aç", at: 1_700_000_000_000 } });
  await notes.recordMisunderstood({ sessionId: "s", turnId: "t2", input: "text", tier: 2, routeSource: "default", command: { text: "saat kaç", at: 1_700_000_000_000 } });
  let v = await tab.view();
  const voice = item(v.items, "voice")!;
  const text = item(v.items, "text")!;
  assert.equal(v.open, 2);
  assert.deepEqual([voice.cause, voice.tier, voice.route, voice.message], ["unknown", 0, "lights", "yanlış anlaşılan komut (sesli)"]);
  // No rule: no `route` (a route source is not a rule).
  assert.deepEqual([text.cause, text.tier, text.route], ["understanding", 2, undefined]);
  assert.deepEqual(voice.commands, [{ text: "ışığı aç", at: new Date(1_700_000_000_000).toISOString() }]);

  assert.deepEqual(await tab.act("phone", voice.itemId, "cause_stt"), { ok: true });
  v = await tab.view();
  const after = item(v.items, "voice")!;
  assert.equal(after.cause, "stt");
  assert.equal(after.status, "open", "the cause action is not `fixed`");
  assert.equal(after.count, 1);
  assert.equal(after.lastSeen, voice.lastSeen);
  // Idempotent, and changeable again.
  assert.deepEqual(await tab.act("phone", voice.itemId, "cause_stt"), { ok: true });
  assert.deepEqual(await tab.act("phone", voice.itemId, "cause_understanding"), { ok: true });
  assert.equal(item((await tab.view()).items, "voice")?.cause, "understanding");

  assert.equal((await tab.act("phone", text.itemId, "cause_stt")).ok, false);
  assert.deepEqual(await tab.act("phone", text.itemId, "cause_stt"), { ok: false, code: "not_allowed", message: "this action is not valid for the item" });
  // The ordinary status actions still work on these notes.
  assert.deepEqual(await tab.act("phone", text.itemId, "fixed"), { ok: true });
  assert.equal(item((await tab.view()).items, "text")?.status, "fixed");
  assert.equal((await tab.view()).open, 1);
});

test("dev tab: cause actions on another note kind are not allowed; unknown ids are unknown_item", async () => {
  const { notes, tab } = await devTabWith();
  await notes.record({ kind: "rule_suspended", ruleId: "r1", reason: "is_error" });
  const v = await tab.view();
  const other = v.items[0]!;
  assert.equal((await tab.act("phone", other.itemId, "cause_stt")).ok, false);
  assert.equal(((await tab.act("phone", other.itemId, "cause_understanding")) as { code: string }).code, "not_allowed");
  assert.equal(((await tab.act("phone", "n-0000000000000000", "cause_stt")) as { code: string }).code, "unknown_item");
  assert.equal(other.status, "open");
});

test("dev tab on the development Core: a mirrored voice note's cause action answers not_allowed", async () => {
  const dir = join(base, `tab${++counter}`);
  // The Pi's file (written by a prod store), then read by a role-dev store through the mirror.
  const pi = new TurnNotes({ dir, coalesceMs: 0 });
  await pi.recordMisunderstood({ sessionId: "s", turnId: "t1", input: "voice", tier: 0, routeSource: "static", command: { text: "ışığı aç", at: 1 } });
  await pi.flush();
  const mirror = new TurnNotes({ dir, coalesceMs: 0, forward: () => {} });
  const tab = new DevelopmentTab({ turnNotes: mirror, managers: [], logger: { info: () => {}, warn: () => {} } });
  const voice = item((await tab.view()).items, "voice")!;
  assert.equal(((await tab.act("phone", voice.itemId, "cause_stt")) as { code: string }).code, "not_allowed");
});

test("privacy (docs/13 §5.3): neither the conversation log nor the dev-notes store audio, whatever becomes of the utterance", async () => {
  const heard = [async () => ({ text: "salonun ışığını aç" }), async () => ({ text: "yanlış anladın" }), () => Promise.reject(new Error("whisper-svc: service unreachable"))];
  const h = harness({ stt: { transcribe: () => (heard.shift() as (typeof heard)[number])() } });
  const spoken = Buffer.from("KAYIT-ICERIGI-0123456789".repeat(8));
  const say = (id: string) => h.send({ type: "audio", id, mime: "audio/webm", data: spoken.toString("base64") });
  await say("v1");
  await say("v2");
  await say("v3");
  assert.ok(h.frames.some((f) => f.type === "error" && f.id === "v3" && f.code === "stt_unavailable"));
  assert.equal((await h.misunderstood()).length, 1);
  await h.session.close("test_end");
  const root = join(base, `d${counter}`);
  const files = readdirSync(root, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name));
  const text = files.map((f) => readFileSync(f, "latin1"));
  assert.ok(files.some((f) => f.includes("conversations")) && files.some((f) => f.includes("dev-notes")), "both stores were written");
  assert.ok(files.filter((f) => readFileSync(f, "utf8").includes("salonun ışığını aç")).length >= 2, "both hold the transcript");
  // Any part of the recording, raw or in base64 (whose three alignments all repeat in it).
  for (const part of ["KAYIT-ICERIGI", spoken.toString("base64").slice(0, 24), spoken.toString("hex").slice(0, 24)]) {
    assert.ok(!text.some((t) => t.includes(part)), part);
  }
});
