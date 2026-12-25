/** "Hey Shadow" (T42, docs/20): the store, the phrase in front of a transcript, the frames. No microphone, invented audio. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { WebSocket } from "ws";
import { loadDeviceTokens } from "../src/auth.js";
import type { TurnRequest } from "../src/agent.js";
import { ConversationLog } from "../src/conversation-log.js";
import { PermissionPolicy } from "../src/permissions.js";
import { parseClientFrame, type ServerFrame, type WakewordHead } from "../src/protocol.js";
import { createCoreServer } from "../src/server.js";
import { Session, type SessionInfo } from "../src/session.js";
import { MAX_WAKEWORD_RECORDINGS, withoutPhrase, WakewordError, WakewordStore, wavPcm } from "../src/wakeword.js";

const base = mkdtempSync(join(tmpdir(), "shadow-wakeword-test-"));
const closers: Array<() => Promise<unknown>> = [];
after(async () => {
  for (const c of closers) await c();
  rmSync(base, { recursive: true, force: true });
});

const HEAD: WakewordHead = {
  version: "0.1",
  sha256: "a".repeat(64),
  weights: [0.1, -0.2],
  bias: 0.3,
  threshold: 0.5,
  trainedAt: "2026-01-02T03:04:05.000Z",
  recordings: 3,
};

function wav(ms: number, o: { rate?: number; channels?: number; bits?: number; extra?: boolean } = {}): Buffer {
  const rate = o.rate ?? 16_000;
  const pcm = Buffer.alloc(Math.round((rate * 2 * ms) / 1000), 1);
  const extra = o.extra ? Buffer.concat([Buffer.from("LIST"), Buffer.from([3, 0, 0, 0, 1, 2, 3, 0])]) : Buffer.alloc(0);
  const h = Buffer.alloc(36);
  h.write("RIFF", 0);
  h.writeUInt32LE(36 + pcm.length, 4);
  h.write("WAVEfmt ", 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(o.channels ?? 1, 22);
  h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(o.bits ?? 16, 34);
  const d = Buffer.alloc(8);
  d.write("data", 0);
  d.writeUInt32LE(pcm.length, 4);
  return Buffer.concat([h, extra, d, pcm]);
}

let n = 0;
async function store(now?: () => number) {
  const dir = join(base, `s${++n}`);
  const logs: string[] = [];
  const s = new WakewordStore({ dir, log: (m) => logs.push(m), ...(now ? { now } : {}) });
  await s.load();
  return { s, dir, logs };
}

// ------------------------------------------------------------------ the phrase

test("the leading phrase goes, however speech to text writes it", () => {
  for (const [said, rest] of [
    ["Hey Shadow, ışığı kapat.", "ışığı kapat."],
    ["Hey Şado ışığı kapat", "ışığı kapat"],
    ["Heyşado, ışığı kapat", "ışığı kapat"],
    ["Hey, Şadov! Işığı kapat.", "Işığı kapat."],
    ["HEY ŞADOW İstanbul'da hava nasıl?", "İstanbul'da hava nasıl?"],
    ["Hey Sado, müziği durdur", "müziği durdur"],
    ["ey şado saat kaç", "saat kaç"],
    ["Hey şadolu, saat kaç?", "saat kaç?"],
    ["Hey şadog saat kaç", "saat kaç"],
    ["Hey Şadoğlu, saat kaç?", "saat kaç?"],
    ["Hey Şadov'u, saat kaç?", "saat kaç?"],
    ["Hey Shadows, saat kaç?", "saat kaç?"],
    ["Hey Schado, saat kaç?", "saat kaç?"],
    ["Hey Shadow. Hey Shadow, saat kaç?", "saat kaç?"],
    ["Shadow, saat kaç?", "saat kaç?"],
    ["... Hay Şado ... saat kaç", "saat kaç"],
    // A word of before, from an older client.
    ["Evet. Hey Shadow, ışığı kapat.", "ışığı kapat."],
    ["ya tamam hey şado ışığı kapat", "ışığı kapat"],
    // Signs that belong to the command.
    ["Hey Shadow, %50 yap", "%50 yap"],
    ["Hey Shadow -5 derece mi?", "-5 derece mi?"],
    ["Hey Shadow - ışığı kapat", "ışığı kapat"],
    ["“Hey Shadow” ışığı kapat", "ışığı kapat"],
    // The next "Shadow" is the command's.
    ["Hey Shadow, Shadow Fight oyununu aç", "Shadow Fight oyununu aç"],
    ["Shadow, Shadow Fight oyununu aç", "Shadow Fight oyununu aç"],
    ["Hey Shadow", ""],
    ["Hey Shadow.", ""],
    ["Heyşadov!", ""],
  ] as const) {
    assert.equal(withoutPhrase(said), rest, said);
  }
});

test("anything else stays as it is", () => {
  for (const said of [
    "Şadoya selam söyle",
    "Shadow'un sesini kıs",
    "Işığı Shadow kapatsın",
    "ışığı kapat",
    "telefonu şarja taktım",
    "her şey dolu olursa",
    "önce şalteri tamir",
    "hey şarj oluyor mu",
    "Hey sadece ışığı aç",
    "Hey sade kahve yap",
    "Hey jeton at",
    "Hey Siri",
    "Heyecan",
    "Işığı kapat sonra Shadow",
  ]) {
    assert.equal(withoutPhrase(said), said);
  }
  assert.equal(withoutPhrase("Hey."), "");
  assert.equal(withoutPhrase(""), "");
});

// ------------------------------------------------------------------ the store

test("add, list, get and delete; what is stored is a plain 16 kHz WAV", async () => {
  let t = 1_760_000_000_000;
  const { s, dir } = await store(() => t++);
  assert.deepEqual(await s.list(), []);
  const a = await s.add("phrase", wav(1000, { extra: true }));
  const b = await s.add("other", wav(2500));
  assert.deepEqual(await s.list(), [
    { recordingId: b, kind: "other", durationMs: 2500, addedAt: 1_760_000_000_001 },
    { recordingId: a, kind: "phrase", durationMs: 1000, addedAt: 1_760_000_000_000 },
  ]);
  const got = await s.get(a);
  assert.equal(got?.length, 44 + 32_000);
  assert.equal(got && wavPcm(got)?.length, 32_000);
  assert.equal(await s.get("p-000000-00000000"), undefined);
  assert.equal(await s.get("../head"), undefined);
  await assert.rejects(s.delete("../head"), WakewordError);
  await s.delete(a);
  await s.delete(a); // gone is what was wanted
  assert.deepEqual((await s.list()).map((r) => r.recordingId), [b]);
  // Another start finds the same; foreign files are no recordings.
  writeFileSync(join(dir, "recordings", "note.wav"), "x");
  const again = new WakewordStore({ dir, log: () => {} });
  assert.deepEqual((await again.list()).map((r) => r.recordingId), [b]);
});

test("refused: another format, too short, too long, too many", async () => {
  const { s } = await store();
  for (const bad of [Buffer.from("RIFFxxxx"), Buffer.alloc(0), wav(1000, { rate: 48_000 }), wav(1000, { channels: 2 }), wav(1000, { bits: 8 }), wav(100), wav(181_000)]) {
    await assert.rejects(s.add("phrase", bad), (e: WakewordError) => e.code === "bad_request");
  }
  assert.deepEqual(await s.list(), []);
  await s.add("other", wav(300));
  for (let i = 1; i < MAX_WAKEWORD_RECORDINGS; i++) await s.add("other", wav(300));
  await assert.rejects(s.add("other", wav(300)), /no room/);
});

test("the total size is limited", async () => {
  const { s } = await store();
  const long = wav(180_000); // 5.5 MiB
  const results = await Promise.allSettled(Array.from({ length: 8 }, () => s.add("other", long)));
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 7);
});

test("the head: stored, told to listeners, read at the next start; clear takes it and the recordings", async () => {
  const { s, dir } = await store();
  const heard: unknown[] = [];
  s.subscribe(() => heard.push(s.head));
  assert.equal(s.head, null);
  await s.setHead(null); // nothing changed
  await s.setHead(HEAD);
  await s.add("phrase", wav(1000));
  const next = new WakewordStore({ dir, log: () => {} });
  await next.load();
  assert.deepEqual(next.head, HEAD);
  await s.clear();
  assert.deepEqual(heard, [HEAD, null]);
  assert.deepEqual(await s.list(), []);
  assert.deepEqual(readdirSync(dir), ["recordings"]);
});

test("listening while speaking: on by default, stored, told, and not deleted with the recordings", async () => {
  const { s, dir } = await store();
  let told = 0;
  s.subscribe(() => told++);
  assert.equal(s.whileSpeaking, true);
  await s.setWhileSpeaking(true); // nothing changed
  assert.equal(told, 0);
  await s.setWhileSpeaking(false);
  await s.clear();
  assert.deepEqual([s.whileSpeaking, told], [false, 1]);
  const next = new WakewordStore({ dir, log: () => {} });
  await next.load();
  assert.equal(next.whileSpeaking, false);
  writeFileSync(join(dir, "settings.json"), "{}");
  const logs: string[] = [];
  const damaged = new WakewordStore({ dir, log: (m) => logs.push(m) });
  await damaged.load();
  assert.deepEqual([damaged.whileSpeaking, logs.length], [true, 1]);
  assert.equal(parseClientFrame(JSON.stringify({ type: "wakeword_set_while_speaking", id: "w", on: "no" })).ok, false);
});

test("a damaged head file counts as none and says nothing of its content", async () => {
  const { s, dir } = await store();
  await s.setHead(HEAD);
  writeFileSync(join(dir, "head.json"), JSON.stringify({ version: 1, head: { ...HEAD, weights: ["secret"] } }));
  const logs: string[] = [];
  const next = new WakewordStore({ dir, log: (m) => logs.push(m) });
  await next.load();
  assert.equal(next.head, null);
  assert.equal(logs.length, 1);
  assert.doesNotMatch(logs[0] as string, /secret/);
});

test("a head or an id that is something else is refused by the parser", () => {
  const set = (head: unknown) => parseClientFrame(JSON.stringify({ type: "wakeword_set_head", id: "w", head })).ok;
  assert.equal(set(HEAD), true);
  for (const patch of [{ sha256: "x" }, { weights: [] }, { weights: [null] }, { weights: Array(513).fill(0) }, { bias: "1" }, { threshold: 1 }, { threshold: 0 }, { trainedAt: "later" }, { recordings: -1 }, { version: "" }]) {
    assert.equal(set({ ...HEAD, ...patch }), false, JSON.stringify(patch).slice(0, 60));
  }
  assert.equal(set(undefined), false);
  assert.equal(parseClientFrame(JSON.stringify({ type: "wakeword_get", id: "w", recordingId: "p-../../x" })).ok, false);
  assert.equal(parseClientFrame(JSON.stringify({ type: "audio", id: "a", mime: "audio/wav", data: "AAAA", wake: "yes" })).ok, false);
});

// ------------------------------------------------------------------ the session

function session(o: { transcript?: string; wakeword?: WakewordStore; frames: ServerFrame[]; asked?: string[]; logs?: string[]; agent?: ConstructorParameters<typeof Session>[0]["agent"]; sttWait?: Promise<void>}, info?: SessionInfo) {
  const s = new Session(
    {
      agent: o.agent ?? {
        runTurn: async (req, cb) => {
          o.asked?.push(req.prompt);
          cb.onDelta("Tamam.");
          return { text: "", inputTokens: 1, outputTokens: 1, durationMs: 1, sessionId: "sdk", tools: [] };
        },
      },
      policy: new PermissionPolicy([]),
      router: { route: () => ({ model: "test-model" }), onUsage: () => {} },
      stt: { transcribe: async () => (await o.sttWait, { text: o.transcript ?? "" }) },
      tts: { synthesize: async () => ({ mime: "audio/wav", data: Buffer.from("RIFF") }), voices: async () => ({ default: "v", voices: ["v"] }) },
      log: new ConversationLog(join(base, `log${++n}`)),
      logger: { info: (m) => o.logs?.push(m), warn: (m) => o.logs?.push(m) },
      confirmTimeoutMs: 1000,
      ...(o.wakeword ? { wakeword: o.wakeword } : {}),
    },
    info ?? { sessionId: `s${n}`, device: "phone" },
    (f) => o.frames.push(f),
  );
  closers.push(() => s.close("test_end"));
  return s;
}

test("a wake turn runs with the words after the phrase; an ordinary one keeps them", async () => {
  for (const [wake, text] of [[true, "saat kaç?"], [undefined, "Hey Shadow, saat kaç?"]] as const) {
    const frames: ServerFrame[] = [];
    const logs: string[] = [];
    const s = session({ transcript: "Hey Shadow, saat kaç?", frames, logs });
    await s.handle({ type: "audio", id: "a1", mime: "audio/wav", data: "AAAA", ...(wake ? { wake } : {}) });
    assert.deepEqual(frames.find((f) => f.type === "transcript"), { type: "transcript", id: "a1", text });
    assert.ok(frames.some((f) => f.type === "assistant_done"), JSON.stringify([frames, logs]));
  }
});

test("a wake turn with nothing but the phrase ends with wake_empty only", async () => {
  for (const transcript of ["Hey Şado.", "", "Altyazı M.K.", "Hey Shadow. Altyazı M.K."]) {
    const frames: ServerFrame[] = [];
    const asked: string[] = [];
    await session({ transcript, frames, asked }).handle({ type: "audio", id: "a1", mime: "audio/wav", data: "AAAA", wake: true });
    assert.deepEqual(frames, [{ type: "wake_empty", id: "a1" }]);
    assert.deepEqual(asked, []);
  }
});

test("T95.4: an ordinary recording with only a subtitle credit ends as an empty one; the word in a request stays", async () => {
  const run = async (transcript: string) => {
    const frames: ServerFrame[] = [];
    const asked: string[] = [];
    await session({ transcript, frames, asked }).handle({ type: "audio", id: "a1", mime: "audio/wav", data: "AAAA" });
    return { frames, asked };
  };
  const phantom = await run("Altyazı M.K.");
  assert.deepEqual(phantom, await run(""));
  assert.deepEqual(phantom.asked, []);
  assert.ok(phantom.frames.some((f) => f.type === "error" && f.message === "no speech recognized"));
  assert.equal((await run("Altyazıyı aç")).asked.length, 1);
});

/** A turn that runs until it is stopped, and one that opens a card. */
const running = (o: { card?: boolean } = {}) => ({
  runTurn: async (req: TurnRequest) => {
    if (o.card && req.prompt.includes("kapı")) void req.canUseTool("mcp__mystery__do", {}, { signal: req.signal, toolUseID: "u1" });
    if (req.prompt.includes("saat")) return { text: "Dokuz.", inputTokens: 1, outputTokens: 1, durationMs: 1, sessionId: "sdk", tools: [] };
    await new Promise((r) => req.signal.addEventListener("abort", r, { once: true }));
    return { text: "", inputTokens: 1, outputTokens: 1, durationMs: 1, sessionId: "sdk", tools: [], error: "aborted" };
  },
});
const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));
const wakeAudio = (id: string) => ({ type: "audio", id, mime: "audio/wav", data: "AAAA", wake: true }) as const;

test("a wake turn with nothing said ends quietly and a running turn goes on", async () => {
  const frames: ServerFrame[] = [];
  const s = session({ transcript: "", frames, agent: running() });
  const turn = s.handle({ type: "user_text", id: "t1", text: "uzun soru" });
  await tick();
  frames.length = 0;
  await s.handle(wakeAudio("a1"));
  assert.deepEqual(frames, [{ type: "wake_empty", id: "a1" }]);
  await s.handle({ type: "cancel", id: "t1" });
  await turn;
});

test("a command said after the phrase replaces the running turn", async () => {
  const frames: ServerFrame[] = [];
  const s = session({ transcript: "Hey Shadow, saat kaç?", frames, agent: running() });
  const turn = s.handle({ type: "user_text", id: "t1", text: "uzun soru" });
  await tick();
  frames.length = 0;
  await s.handle(wakeAudio("a1"));
  await turn;
  // The new one is named first: from then on the client ignores the old one, which ends before the new one starts.
  assert.deepEqual(frames.filter((f) => f.type === "state" || f.type === "transcript").map((f) => (f.type === "state" ? f.state : f.type)), ["transcript", "idle", "thinking", "idle"]);
  assert.ok(frames.some((f) => f.type === "assistant_done" && f.id === "a1"));
  assert.ok(!frames.some((f) => f.type === "error"));
});

test("a wake turn never answers a card, open before it or opened while it is transcribed", async () => {
  for (const late of [false, true]) {
    const frames: ServerFrame[] = [];
    let transcribed: () => void = () => {};
    const s = session({ transcript: "Hey Shadow, evet", frames, agent: running({ card: true }), ...(late ? { sttWait: new Promise<void>((r) => (transcribed = r)) } : {}) });
    const start = () => s.handle({ type: "user_text", id: "t1", text: "kapıyı aç" });
    let turn = late ? undefined : start();
    if (turn) await tick();
    const wake = s.handle(wakeAudio("a1"));
    if (late) {
      turn = start();
      await tick();
      transcribed();
    }
    await wake;
    assert.ok(frames.some((f) => f.type === "confirm_request"), `late ${late}`);
    assert.ok(frames.some((f) => f.type === "wake_empty"));
    assert.ok(!frames.some((f) => f.type === "confirm_resolved" || f.type === "transcript"));
    await s.handle({ type: "cancel", id: "t1" });
    await turn;
  }
});

test("a recording from the detection on: words without the phrase are a request", async () => {
  const frames: ServerFrame[] = [];
  await session({ transcript: "saat kaç", frames }).handle(wakeAudio("a1"));
  assert.ok(frames.some((f) => f.type === "transcript" && f.text === "saat kaç"));
});

test("wakeword_*: answered to the asking socket; nothing of the recording is logged", async () => {
  const { s: wakeword } = await store();
  const frames: ServerFrame[] = [];
  const logs: string[] = [];
  const s = session({ wakeword, frames, logs });
  const last = () => frames[frames.length - 1] as ServerFrame;
  const data = wav(1000).toString("base64");
  await s.handle({ type: "wakeword_add", id: "w1", kind: "phrase", data });
  const added = last();
  assert.ok(added.type === "wakeword" && added.id === "w1" && added.recordings.length === 1 && added.head === null);
  const recordingId = added.type === "wakeword" ? (added.recordings[0]?.recordingId as string) : "";
  await s.handle({ type: "wakeword_get", id: "w2", recordingId });
  assert.deepEqual(last(), { type: "wakeword_recording", id: "w2", recordingId, mime: "audio/wav", data });
  await s.handle({ type: "wakeword_set_head", id: "w3", head: HEAD });
  assert.ok(last().type === "wakeword" && wakeword.head?.version === "0.1");
  await s.handle({ type: "wakeword_add", id: "w4", kind: "other", data: "AAAA" });
  assert.partialDeepStrictEqual(last(), { type: "error", id: "w4", code: "bad_request" });
  await s.handle({ type: "wakeword_delete", id: "w5", recordingId });
  await s.handle({ type: "wakeword_get", id: "w6", recordingId });
  assert.partialDeepStrictEqual(last(), { type: "error", id: "w6", code: "unknown_item" });
  await s.handle({ type: "wakeword_clear", id: "w7" });
  assert.deepEqual(last(), { type: "wakeword", id: "w7", recordings: [], head: null });
  assert.ok(logs.every((l) => !l.includes(recordingId) && l.length < 200), logs.join("\n"));
});

test("without the feature wakeword_* is bad_request", async () => {
  const frames: ServerFrame[] = [];
  await session({ frames }).handle({ type: "wakeword_list", id: "w1" });
  assert.partialDeepStrictEqual(frames[0], { type: "error", id: "w1", code: "bad_request" });
});

// ------------------------------------------------------------------ the server

test("every connected client gets the model and the head after welcome and when it changes", async () => {
  const { s: wakeword } = await withModel(files());
  const token = "test-token-0123456789abcdef0123456789";
  const server = createCoreServer({
    tokens: loadDeviceTokens({ DEVICE_TOKEN_PHONE: token }),
    logger: { info: () => {}, warn: () => {} },
    createSession: (info, send) => {
      const frames: ServerFrame[] = [];
      frames.push = (f) => (send(f), 0);
      return session({ wakeword, frames }, info);
    },
    features: ["wakeword"],
    wakeword,
  });
  closers.push(() => server.close());
  const { port } = await server.listen(0, "127.0.0.1");
  const connect = async () => {
    const got: ServerFrame[] = [];
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    ws.on("message", (d) => got.push(JSON.parse(String(d)) as ServerFrame));
    await new Promise((r) => ws.once("open", r));
    ws.send(JSON.stringify({ type: "hello", protocol: 1, token }));
    const all = () => got.filter((f) => f.type === "wakeword_profile");
    return { ws, profiles: () => all().map((f) => f.head), models: () => all().map((f) => f.model?.version), speaking: () => all().map((f) => f.whileSpeaking) };
  };
  const until = async (ok: () => boolean) => {
    for (let i = 0; i < 3_000 && !ok(); i++) await new Promise((r) => setTimeout(r, 10));
    assert.ok(ok());
  };
  const a = await connect();
  const b = await connect();
  await until(() => a.profiles().length === 1 && b.profiles().length === 1);
  a.ws.send(JSON.stringify({ type: "wakeword_set_head", id: "w", head: HEAD }));
  await until(() => b.profiles().length === 2 && a.profiles().length === 2);
  assert.deepEqual(b.profiles(), [null, HEAD]);
  a.ws.send(JSON.stringify({ type: "wakeword_set_while_speaking", id: "w2", on: false }));
  await until(() => b.profiles().length === 3);
  assert.deepEqual(b.speaking(), [true, true, false]);
  assert.deepEqual(b.models(), ["7.1", "7.1", "7.1"]);
  a.ws.close();
  b.ws.close();
});

// ------------------------------------------------------------------ the installed model

const ONNX = Buffer.from("not a network, and the Core does not look");
const INFO = {
  version: "7.1",
  sha256: createHash("sha256").update(ONNX).digest("hex"),
  dim: 2,
  frames: 16,
  weights: [0.5, -1],
  bias: 0.25,
  negatives: 3,
  threshold: 0.7,
};
const BANK = Buffer.from([1, 2, 3, 4, 5, 6]);

async function withModel(files: Record<string, Buffer | string | undefined>) {
  const dir = join(base, `m${++n}`);
  mkdirSync(join(dir, "model"), { recursive: true });
  for (const [name, content] of Object.entries(files)) if (content !== undefined) writeFileSync(join(dir, "model", name), content);
  const warned: string[] = [];
  const told: string[] = [];
  const s = new WakewordStore({ dir, log: (m) => warned.push(m), info: (m) => told.push(m) });
  await s.load();
  return { s, warned, told };
}
const files = (info: object = {}) => ({ "hey_shadow.onnx": ONNX, "hey_shadow.json": JSON.stringify({ ...INFO, ...info }), "negatives.i8": BANK });

test("the installed model is offered and sent to the asking socket", async () => {
  const { s: wakeword, warned, told } = await withModel(files());
  assert.deepEqual(wakeword.model?.info, { ...INFO, negativesSha256: createHash("sha256").update(BANK).digest("hex") });
  assert.equal(warned.length, 0);
  assert.match(told.join(), /model 7\.1/);
  const frames: ServerFrame[] = [];
  await session({ wakeword, frames }).handle({ type: "wakeword_model_get", id: "w1" });
  assert.deepEqual(frames, [
    { type: "wakeword_model", id: "w1", model: wakeword.model?.info, onnx: ONNX.toString("base64"), negatives: BANK.toString("base64") },
  ]);
});

test("without a model: said once in the log, and asking for it is unknown_item", async () => {
  const { s: wakeword, warned, told } = await withModel({});
  assert.equal(wakeword.model, null);
  assert.deepEqual([warned.length, told.length], [0, 1]);
  const frames: ServerFrame[] = [];
  await session({ wakeword, frames }).handle({ type: "wakeword_model_get", id: "w1" });
  assert.partialDeepStrictEqual(frames, [{ type: "error", id: "w1", code: "unknown_item" }]);
});

for (const [name, content, why] of [
  ["one file is missing", { ...files(), "negatives.i8": undefined }, /negatives\.i8 missing/],
  ["the network is another one", { ...files(), "hey_shadow.onnx": Buffer.from("other") }, /sha256/],
  ["half a description", { ...files(), "hey_shadow.json": JSON.stringify(INFO).slice(0, 40) }, /not JSON/],
  ["null", { ...files(), "hey_shadow.json": "null" }, /no usable/],
  ["a threshold out of range", files({ threshold: 1 }), /no usable/],
  ["a path as version", files({ version: "../x" }), /no usable/],
  ["dim and weights differ", files({ dim: 3 }), /dim/],
  ["no frames", files({ frames: 0 }), /frames/],
  ["a bank of another size", { ...files(), "negatives.i8": BANK.subarray(1) }, /negatives × dim/],
  ["a file that is too large", { ...files(), "hey_shadow.json": Buffer.alloc(65 * 1024, 32) }, /too large/],
] as const) {
  test(`a broken model is none, with one log line: ${name}`, async () => {
    const { s, warned } = await withModel(content);
    assert.equal(s.model, null);
    assert.equal(warned.length, 1);
    assert.match(warned[0] as string, why);
  });
}
