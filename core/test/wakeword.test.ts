/** "Hey Shadow" (T42, docs/20): the store, the phrase in front of a transcript, the frames. No microphone, invented audio. */
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { WebSocket } from "ws";
import { loadDeviceTokens } from "../src/auth.js";
import { ConversationLog } from "../src/conversation-log.js";
import { PermissionPolicy } from "../src/permissions.js";
import { parseClientFrame, type ServerFrame, type WakewordHead } from "../src/protocol.js";
import { createCoreServer } from "../src/server.js";
import { Session, type SessionInfo } from "../src/session.js";
import { MAX_WAKEWORD_RECORDINGS, stripWakePhrase, WakewordError, WakewordStore, wavPcm } from "../src/wakeword.js";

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
    ["Hey Shadow. Hey Shadow, saat kaç?", "saat kaç?"],
    ["Shadow, saat kaç?", "saat kaç?"],
    ["... Hay Şado ... saat kaç", "saat kaç"],
    ["Hey Shadow", ""],
    ["Hey Shadow.", ""],
    ["Heyşadov!", ""],
    ["Hey Şadoğlu.", ""],
    ["Hey.", ""],
    ["", ""],
  ] as const) {
    assert.equal(stripWakePhrase(said), rest, said);
  }
});

test("other words stay as they were said", () => {
  for (const said of ["Hey şarj oluyor mu", "Hey sadece ışığı aç", "Şadoya selam söyle", "Shadow'un sesini kıs", "Hey Siri", "Işığı kapat Shadow", "Heyecan"]) {
    assert.equal(stripWakePhrase(said), said);
  }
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
  s.subscribe((h) => heard.push(h));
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

function session(o: { transcript?: string; wakeword?: WakewordStore; frames: ServerFrame[]; asked?: string[]; logs?: string[] }, info?: SessionInfo) {
  const s = new Session(
    {
      agent: {
        runTurn: async (req, cb) => {
          o.asked?.push(req.prompt);
          cb.onDelta("Tamam.");
          return { text: "", inputTokens: 1, outputTokens: 1, durationMs: 1, sessionId: "sdk", tools: [] };
        },
      },
      policy: new PermissionPolicy([]),
      router: { route: () => ({ model: "test-model" }), onUsage: () => {} },
      stt: { transcribe: async () => ({ text: o.transcript ?? "" }) },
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
  for (const transcript of ["Hey Şado.", ""]) {
    const frames: ServerFrame[] = [];
    const asked: string[] = [];
    await session({ transcript, frames, asked }).handle({ type: "audio", id: "a1", mime: "audio/wav", data: "AAAA", wake: true });
    assert.deepEqual(frames, [{ type: "wake_empty", id: "a1" }]);
    assert.deepEqual(asked, []);
  }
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

test("every connected client gets the head after welcome and when it changes", async () => {
  const { s: wakeword } = await store();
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
    return { ws, profiles: () => got.filter((f) => f.type === "wakeword_profile").map((f) => f.head) };
  };
  const until = async (ok: () => boolean) => {
    for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 10));
    assert.ok(ok());
  };
  const a = await connect();
  const b = await connect();
  await until(() => a.profiles().length === 1 && b.profiles().length === 1);
  a.ws.send(JSON.stringify({ type: "wakeword_set_head", id: "w", head: HEAD }));
  await until(() => b.profiles().length === 2 && a.profiles().length === 2);
  assert.deepEqual(b.profiles(), [null, HEAD]);
  a.ws.close();
  b.ws.close();
});
