// Dev-only mock of the Shadow Core WebSocket protocol v1 (docs/02-core-protocol.md).
// Not used in production.
//
// Usage (from ui/):
//   node scripts/mock-core.mjs
//   MOCK_PORT=8700 MOCK_HOST=127.0.0.1 MOCK_TOKEN=dev-token node scripts/mock-core.mjs
// Optional env: MOCK_TRANSCRIPT (fixed STT text), MOCK_CONFIRM_MS (default 60000),
//               MOCK_TTS_FAIL=1 (speak and voices always fail with tts_unavailable),
//               MOCK_SERVICES_DOWN=whisper-svc,home-assistant (reported `down`, detail `unreachable`),
//               MOCK_SERVICES_LOADING=whisper-svc (reported `loading`),
//               MOCK_SERVICES_FLAP_MS=10000 (the DOWN list toggles down <-> ok every N ms and is broadcast),
//               MOCK_STT_IDLE=1 (whisper-svc reported `ok` with detail `idle`),
//               MOCK_SPEECH_STREAM=0 (behave like an older Core: no `features`, no speech_chunk),
//               MOCK_MEMORY=0 (no `memory` feature; memory_list/memory_delete get bad_request),
//               MOCK_MEMORY_SILENT=1 (memory frames are never answered, to see the UI timeout),
//               MOCK_DEV=0 (no `dev` feature; dev_list/dev_action get bad_request),
//               MOCK_DEV_MANAGE=0 (canManage false: "Kuralı ekle" hidden, add_rule gets not_allowed),
//               MOCK_NOTIFICATIONS=0 (no `notifications` feature; notifications_list/notification_action get bad_request),
//               MOCK_NAMES=0 (no `names` feature; names_list/names_delete get bad_request),
//               MOCK_WAKEWORD=0 (no `wakeword` feature; wakeword_* get bad_request),
//               MOCK_WAKEWORD_MODEL=<folder> (the "Hey Shadow" model files; without it none is installed),
//               MOCK_JOBS=0 (no `jobs` feature; jobs_list/job_set get bad_request),
//               MOCK_JOBS_OFFICE=0 (behave like a Core before T84.1: no office days),
//               MOCK_JOBS_MANAGE=0 (canManage false: switches disabled, job_set gets not_allowed),
//               MOCK_HEALTH=0 (no `health` feature), MOCK_HEALTH_MANAGE=0 (as MOCK_JOBS_MANAGE),
//               MOCK_HEALTH_FAIL=1 (health_set / health_delete get internal),
//               MOCK_PC=off|no_session|full|dev (feature `pc_status` and that `pc` frame after welcome; T22.2),
//               MOCK_GAME_MODE=1|fail (with MOCK_PC=full: game mode on; "Oyun modunu kapat" works or fails; T91).
// Permission buttons (T93): a message with "steam" is refused and offers "Bir kez / Her zaman izin ver"
// (MOCK_OFFER=0: an older Core without them; MOCK_OFFER_MS: how long they can be used, default 5 min).
// Confirm cards: a message with "kilit"/"kilid" asks for the lock (Evet / Hayır only); one with
// "pompa" asks with a "Evet, hep bu" offer (`confirm_request.remember`). Answering that card with
// `confirm_response {approved: true, remember: true}` stores the name (shown by names_list).
// Test producer for the inbox (with notifications on): a message starting with "bildirim:" raises
// a normal item, "acil:" an urgent one (title = the rest), broadcast to every socket; the urgent
// one carries `speak: true` to the sender only, when it sent speech_prefs enabled (the real Core
// picks the device with the latest turn). The message then runs as a normal turn.
// With speech_stream (default) a client that sent speech_prefs gets one speech_chunk per
// sentence while the answer streams (a sine tone in audio mode, the sentence in text mode).
// A message containing "limit" is answered with `error usage_limit` (retryAt in 2 hours).
import { WebSocketServer } from "ws";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const PORT = Number(process.env.MOCK_PORT ?? 8700);
const HOST = process.env.MOCK_HOST ?? "127.0.0.1";
const TOKEN = process.env.MOCK_TOKEN ?? "dev-token";
const CONFIRM_MS = Number(process.env.MOCK_CONFIRM_MS ?? 60000);
const AUTH_TIMEOUT_MS = 5000;
const SPEECH_STREAM = process.env.MOCK_SPEECH_STREAM !== "0";
const MEMORY = process.env.MOCK_MEMORY !== "0";
const DEV = process.env.MOCK_DEV !== "0";
const DEV_MANAGE = process.env.MOCK_DEV_MANAGE !== "0";
const NOTIFICATIONS = process.env.MOCK_NOTIFICATIONS !== "0";
const NAMES = process.env.MOCK_NAMES !== "0";
const JOBS = process.env.MOCK_JOBS !== "0";
const WAKEWORD = process.env.MOCK_WAKEWORD !== "0";
const HEALTH = process.env.MOCK_HEALTH !== "0";
const HEALTH_MANAGE = process.env.MOCK_HEALTH_MANAGE !== "0";
const JOBS_MANAGE = process.env.MOCK_JOBS_MANAGE !== "0";
// Game mode on the PC (T91): "1" = on, the button turns it off after 1.5 s; "fail" = the button fails.
let gameMode = ["1", "fail"].includes(process.env.MOCK_GAME_MODE ?? "");
const PC = ["off", "no_session", "full", "dev"].includes(process.env.MOCK_PC ?? "") ? process.env.MOCK_PC : null;
// Like the real Core: service tool names without the Agent SDK's mcp__<service>__ prefix.
const LOCK_TOOL = "intent__HassTurnOff";
const PUMP_TOOL = "intent__HassTurnOn";

const OFFER = process.env.MOCK_OFFER !== "0";
const OFFER_MS = Number(process.env.MOCK_OFFER_MS ?? 5 * 60_000);
/** "Her zaman izin ver" was pressed: the mock's one permission row is on until it restarts. */
let steamAllowed = false;

// Shared across connections.
const history = [];
/** Senders of authenticated sockets, for `services` broadcasts. */
const authedSockets = new Set();

// ------------------------------------------------------------ service health
// Same names as services.yaml; statuses from env (see the header).
const envList = (v) => (v ?? "").split(",").map((x) => x.trim()).filter(Boolean);
const SERVICES_DOWN = new Set(envList(process.env.MOCK_SERVICES_DOWN));
const SERVICES_LOADING = new Set(envList(process.env.MOCK_SERVICES_LOADING));
const SERVICE_NAMES = ["home-assistant", "shadow-vault", "whisper-svc", "tts-svc"];
for (const n of [...SERVICES_DOWN, ...SERVICES_LOADING]) if (!SERVICE_NAMES.includes(n)) SERVICE_NAMES.push(n);
let servicesDownNow = true;

function serviceItems() {
  const checkedAt = Date.now();
  return SERVICE_NAMES.map((name) => {
    if (SERVICES_DOWN.has(name) && servicesDownNow) return { name, status: "down", checkedAt, detail: "unreachable" };
    if (SERVICES_LOADING.has(name)) return { name, status: "loading", checkedAt };
    if (name === "whisper-svc" && process.env.MOCK_STT_IDLE === "1") return { name, status: "ok", checkedAt, detail: "idle" };
    return { name, status: "ok", checkedAt };
  });
}

const FLAP_MS = Number(process.env.MOCK_SERVICES_FLAP_MS ?? 0);
if (FLAP_MS > 0 && SERVICES_DOWN.size > 0) {
  setInterval(() => {
    servicesDownNow = !servicesDownNow;
    const frame = { type: "services", items: serviceItems() };
    console.log(`[mock-core] services: ${[...SERVICES_DOWN].join(",")} ${servicesDownNow ? "down" : "ok"}`);
    for (const ws of authedSockets) send(ws, frame);
  }, FLAP_MS).unref();
}
let confirmCounter = 0;

function addHistory(role, text) {
  history.push({ id: randomUUID(), role, text, ts: Date.now() });
}
const seedTs = Date.now() - 600000;
[
  ["user", "Salon ışığını aç"],
  ["assistant", "Salon ışığı açıldı."],
  ["user", "Hava nasıl olacak?"],
  ["assistant", "Bugün parçalı bulutlu, sıcaklık 18 derece civarında."],
].forEach(([role, text], i) => {
  history.push({ id: `seed-${i}`, role, text, ts: seedTs + i * 30000 });
});

function send(ws, obj) {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj));
}

function sendError(ws, code, message, id) {
  send(ws, id === undefined ? { type: "error", code, message } : { type: "error", id, code, message });
}

// Lowercase, strip Turkish diacritics and punctuation, collapse whitespace.
function normalise(text) {
  return String(text)
    .replace(/İ/g, "i")
    .replace(/I/g, "i")
    .toLowerCase()
    .replace(/̇/g, "")
    .replace(/ç/g, "c")
    .replace(/ğ/g, "g")
    .replace(/ı/g, "i")
    .replace(/ö/g, "o")
    .replace(/ş/g, "s")
    .replace(/ü/g, "u")
    .replace(/[^\p{L}\p{N}\s]/gu, "")
    .replace(/\s+/g, " ")
    .trim();
}

// 16-bit PCM mono 16 kHz WAV with a quiet sine tone and 20 ms fades.
function makeWav(textLength) {
  const rate = 16000;
  const seconds = Math.max(0.8, Math.min(6, 0.06 * textLength));
  const n = Math.floor(rate * seconds);
  const fade = Math.floor(rate * 0.02);
  const buf = Buffer.alloc(44 + n * 2);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + n * 2, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) {
    const env = Math.min(1, i / fade, (n - 1 - i) / fade);
    const v = Math.sin((2 * Math.PI * 440 * i) / rate) * 0.2 * env;
    buf.writeInt16LE(Math.round(v * 32767), 44 + i * 2);
  }
  return buf;
}

// Split into chunks of 2-3 words; concatenation equals the original text exactly.
function chunkText(text) {
  const words = text.match(/\S+\s*/g) ?? [];
  const chunks = [];
  for (let i = 0, k = 0; i < words.length; k++) {
    const size = k % 2 === 0 ? 2 : 3;
    chunks.push(words.slice(i, i + size).join(""));
    i += size;
  }
  return chunks;
}

function createContext(ws) {
  return { ws, authed: false, timers: new Set(), turn: null, speechPrefs: null };
}

// Sentences with their end offsets in the full text (simplified splitter, mock only).
function sentences(text) {
  const parts = text.match(/[^.!?…]+[.!?…]*\s*/g) ?? [];
  let end = 0;
  return parts.map((p) => ({ text: p.trim(), end: (end += p.length) })).filter((p) => p.text);
}

/** Per-turn speech stream: emits a chunk for every sentence the streamed text has completed. */
function createSpeech(ctx, turn, text) {
  const prefs = ctx.speechPrefs;
  if (!SPEECH_STREAM || !prefs?.enabled) return null;
  return { prefs, list: sentences(text), next: 0, seq: 0, failed: false };
}

function feedSpeech(ctx, turn, speech, streamedLength, done) {
  if (!speech || speech.failed) return;
  while (speech.next < speech.list.length && speech.list[speech.next].end <= streamedLength) {
    const sentence = speech.list[speech.next++].text;
    if (process.env.MOCK_TTS_FAIL === "1") {
      speech.failed = true;
      sendError(ctx.ws, "tts_unavailable", "Sahte TTS hatası", turn.id);
      send(ctx.ws, { type: "speech_chunk", id: turn.id, seq: speech.seq++, final: true });
      return;
    }
    const frame = { type: "speech_chunk", id: turn.id, seq: speech.seq++, final: false };
    if (speech.prefs.mode === "text") frame.text = sentence;
    else Object.assign(frame, { mime: "audio/wav", data: makeWav(sentence.length).toString("base64") });
    send(ctx.ws, frame);
  }
  if (done && speech.seq > 0) send(ctx.ws, { type: "speech_chunk", id: turn.id, seq: speech.seq++, final: true });
}

function later(ctx, ms, fn) {
  const t = setTimeout(() => {
    ctx.timers.delete(t);
    fn();
  }, ms);
  ctx.timers.add(t);
  return t;
}

function clearTimers(ctx) {
  for (const t of ctx.timers) clearTimeout(t);
  ctx.timers.clear();
}

function closeOffer(ctx, by) {
  if (!ctx.offer) return;
  clearTimeout(ctx.offer.timer);
  send(ctx.ws, { type: "pc_permission_offer_closed", offerId: ctx.offer.offerId, by });
  ctx.offer = null;
}

/** "pc_permission_grant": once, for the offer this socket has open; anything else runs nothing. */
function handleGrant(ctx, msg) {
  if (ctx.turn) return sendError(ctx.ws, "busy", "Bir istek zaten işleniyor", msg.id);
  if (msg.scope !== "once" && msg.scope !== "always") return sendError(ctx.ws, "bad_request", "scope geçersiz", msg.id);
  const turn = { id: msg.id, confirm: null, streamed: "" };
  ctx.turn = turn;
  if (ctx.offer?.offerId !== msg.offerId) {
    send(ctx.ws, { type: "pc_permission_offer_closed", offerId: msg.offerId, by: "dropped" });
    return streamAnswer(ctx, turn, "Bu izin düğmesi artık geçerli değil; bir şey çalıştırmadım. Komutu yeniden söyle.");
  }
  send(ctx.ws, { type: "state", state: "thinking" });
  closeOffer(ctx, msg.scope);
  if (msg.scope === "always") steamAllowed = true;
  streamAnswer(ctx, turn, "Steam bilgisayarda açıldı.");
}

/** `offer`: the answer is a refusal the user may allow with its buttons. */
function streamAnswer(ctx, turn, text, offer = false) {
  const chunks = chunkText(text);
  const speech = createSpeech(ctx, turn, text);
  const step = (i) => {
    if (ctx.turn !== turn) return;
    if (i < chunks.length) {
      turn.streamed += chunks[i];
      send(ctx.ws, { type: "assistant_delta", id: turn.id, text: chunks[i] });
      feedSpeech(ctx, turn, speech, turn.streamed.length, false);
      later(ctx, 120, () => step(i + 1));
      return;
    }
    feedSpeech(ctx, turn, speech, text.length, true);
    send(ctx.ws, { type: "assistant_done", id: turn.id, text });
    addHistory("assistant", text);
    if (offer && OFFER) {
      const offerId = randomUUID();
      ctx.offer = { offerId, timer: setTimeout(() => closeOffer(ctx, "expired"), OFFER_MS) };
      send(ctx.ws, { type: "pc_permission_offer", id: turn.id, offerId, label: "Steam", action: "open_app" });
    }
    send(ctx.ws, { type: "state", state: "idle" });
    ctx.turn = null;
  };
  later(ctx, 120, () => step(0));
}

/** `remember`: the client chose "Evet, hep bu" (used only with `approved` and a card that offered it). */
function resolveConfirm(ctx, approved, by, remember = false) {
  const turn = ctx.turn;
  const pending = turn?.confirm;
  if (!pending) return false;
  clearTimeout(pending.timer);
  ctx.timers.delete(pending.timer);
  turn.confirm = null;
  send(ctx.ws, { type: "confirm_resolved", requestId: pending.requestId, approved, by });
  send(ctx.ws, { type: "state", state: "thinking" });
  send(ctx.ws, { type: "tool", id: turn.id, name: pending.tool, status: approved ? "done" : "denied" });
  if (approved && remember && pending.remember) rememberName(pending.remember);
  streamAnswer(ctx, turn, approved ? pending.yes : pending.no);
  return true;
}

/** Opens a confirm card for `tool`; `remember` = the "Evet, hep bu" offer, or undefined. */
function openConfirm(ctx, turn, { tool, summary, yes, no, remember }) {
  send(ctx.ws, { type: "tool", id: turn.id, name: tool, status: "started" });
  send(ctx.ws, { type: "state", state: "awaiting_confirm" });
  const requestId = `c${++confirmCounter}`;
  const timer = setTimeout(() => resolveConfirm(ctx, false, "timeout"), CONFIRM_MS);
  ctx.timers.add(timer);
  turn.confirm = { requestId, timer, tool, yes, no, remember };
  send(ctx.ws, {
    type: "confirm_request",
    requestId,
    id: turn.id,
    tool,
    summary,
    expiresAt: Date.now() + CONFIRM_MS,
    ...(remember ? { remember: { spoken: remember.spoken, target: remember.target.name } } : {}),
  });
}

function runTurn(ctx, id, text) {
  const turn = { id, confirm: null, streamed: "" };
  ctx.turn = turn;
  closeOffer(ctx, "dropped");
  addHistory("user", text);
  send(ctx.ws, { type: "state", state: "thinking" });

  if (normalise(text).includes("steam")) {
    if (steamAllowed) return streamAnswer(ctx, turn, "Steam bilgisayarda açıldı.");
    return streamAnswer(ctx, turn, "Steam için bu komut izinli değil. İzni İzinler sayfasından açabilirsin.", true);
  }

  if (/kili[td]/.test(normalise(text))) {
    later(ctx, 500, () =>
      openConfirm(ctx, turn, {
        tool: LOCK_TOOL,
        summary: "Ön kapı kilidi açılacak. Onaylıyor musun?",
        yes: "Tamam, kilidi açtım.",
        no: "Peki, kilit açılmadı.",
      }),
    );
    return;
  }

  if (normalise(text).includes("pompa")) {
    later(ctx, 500, () =>
      openConfirm(ctx, turn, {
        tool: PUMP_TOOL,
        summary: `${PUMP_TOOL} çalıştırılsın mı? (name: pompa) Bu cihazın adını söylemedin.`,
        yes: "Tamam, pompayı açtım.",
        no: "Peki, pompa açılmadı.",
        remember: { spoken: "pompa", target: { name: "Bahçe Pompası", domain: "switch", areas: ["Bahçe"] } },
      }),
    );
    return;
  }

  if (normalise(text).includes("limit")) {
    later(ctx, 300, () => {
      send(ctx.ws, { type: "error", id, code: "usage_limit", message: "Sahte kullanım limiti", retryAt: Date.now() + 2 * 3600_000 });
      send(ctx.ws, { type: "state", state: "idle" });
      ctx.turn = null;
    });
    return;
  }

  if (normalise(text).includes("hata")) {
    later(ctx, 300, () => {
      sendError(ctx.ws, "model_error", "Sahte model hatası", id);
      send(ctx.ws, { type: "state", state: "idle" });
      ctx.turn = null;
    });
    return;
  }

  streamAnswer(
    ctx,
    turn,
    `Bu bir deneme cevabı: "${text}". Shadow şu an sahte çekirdeğe bağlı. Cevap cümle cümle seslendirilir.`,
  );
}

function startTurnOrBusy(ctx, id, text) {
  if (ctx.turn) return sendError(ctx.ws, "busy", "Bir istek zaten işleniyor", id);
  runTurn(ctx, id, text);
}

// Whole short utterance (max 3 words) of only yes-words or only no-words; fillers allowed.
// "evet hep bu" = yes + "Evet, hep bu" (simplified from the Core's parseVoiceConfirm).
const YES = new Set(["evet", "onayla", "onayliyorum", "tamam", "olur"]);
const NO = new Set(["hayir", "iptal", "vazgec", "vazgectim"]);
const FILLERS = new Set(["lutfen", "et"]);
const REMEMBER = new Set(["hep", "bu"]);
/** {approved, remember} or null (not an answer). */
function voiceAnswer(text) {
  const words = normalise(text).split(" ").filter(Boolean);
  if (words.length === 0 || words.length > 3) return null;
  const core = words.filter((w) => !FILLERS.has(w));
  if (core.length === 0) return null;
  const remember = core.includes("hep");
  const rest = core.filter((w) => !REMEMBER.has(w));
  if (rest.length > 0 && rest.every((w) => YES.has(w)) && (remember || rest.length === core.length)) return { approved: true, remember };
  if (core.every((w) => NO.has(w))) return { approved: false, remember: false };
  return null;
}

function handleAudio(ctx, msg) {
  const { ws } = ctx;
  const bytes = typeof msg.data === "string" ? Buffer.from(msg.data, "base64").length : 0;
  if (bytes === 0) return sendError(ws, "stt_unavailable", "Ses verisi boş", msg.id);
  later(ctx, 400, () => {
    const text = process.env.MOCK_TRANSCRIPT || `Ses alındı (${bytes} bayt)`;
    send(ws, { type: "transcript", id: msg.id, text });
    if (ctx.turn?.confirm) {
      const answer = voiceAnswer(text);
      if (answer !== null) return void resolveConfirm(ctx, answer.approved, "voice", answer.remember);
    }
    startTurnOrBusy(ctx, msg.id, text);
  });
}

// ------------------------------------------------------------------- memory
// Shared across connections; deletes last until the mock restarts.
const memoryDay = Date.now() - 86400000;
const memoryStore = {
  brief: [
    { id: "m-a1b2c3", text: "Kullanıcının adı Rıdvan." },
    { id: "m-b2c3d4", text: "Kısa ve net cevapları tercih ediyor." },
  ],
  topics: [
    {
      topic: "ev",
      title: "Ev ve cihaz adları",
      entries: [
        { id: "m-7f3a9c", text: "Otomodos = oturma odası", updatedAt: memoryDay },
        { id: "m-8e4b1d", text: "Salon ışığı akşam 19:00'da açılıyor.", updatedAt: memoryDay + 3600000 },
      ],
    },
    {
      topic: "tercihler",
      title: "Tercihler",
      entries: [{ id: "m-9c5d2e", text: "Sıcaklığı 21 derecede tutmayı seviyor." }],
    },
  ],
};

function memoryFrame(id) {
  const chars = (entries) => entries.reduce((n, e) => n + e.text.length, 0);
  const briefChars = chars(memoryStore.brief);
  const topics = memoryStore.topics.map((t) => ({ ...t, chars: chars(t.entries) }));
  const warnings = [{ code: "note_over_budget", topic: "tercihler" }];
  if (briefChars > 800) warnings.unshift({ code: "brief_over_budget" });
  return { type: "memory", id, brief: { chars: briefChars, budget: 800, entries: memoryStore.brief }, topics, warnings };
}

function handleMemory(ctx, msg) {
  if (!MEMORY) return sendError(ctx.ws, "bad_request", "memory is disabled", msg.id);
  if (process.env.MOCK_MEMORY_SILENT === "1") return;
  later(ctx, 300, () => {
    if (msg.type === "memory_delete") {
      const lists = [memoryStore.brief, ...memoryStore.topics.map((t) => t.entries)];
      const list = lists.find((l) => l.some((e) => e.id === msg.entryId));
      if (!list) return sendError(ctx.ws, "bad_request", "unknown entryId", msg.id);
      list.splice(list.findIndex((e) => e.id === msg.entryId), 1);
      console.log(`[mock-core] memory_delete: ${msg.entryId}`);
    }
    send(ctx.ws, memoryFrame(msg.id));
  });
}

// ------------------------------------------------------------- device names
// Confirmed device names (docs/02 *Device names*, feature `names`); shared across
// connections, last until the mock restarts. "Evet, hep bu" on the pompa card adds one.
const namesDay = new Date(Date.now() - 86400000).toISOString();
const namesStore = [
  {
    id: "n-3f9a1c",
    spoken: "salon lambası",
    target: { name: "Salon Lamba", domain: "light", areas: ["Salon"] },
    status: "active",
    missingSince: null,
    lastUsedAt: namesDay,
    uses: 4,
  },
  {
    id: "n-77b0d4",
    spoken: "eski priz",
    target: { name: "Eski Priz", domain: "switch", areas: [] },
    status: "passive",
    missingSince: namesDay,
    lastUsedAt: null,
    uses: 0,
  },
];
let namesCounter = 0;

function rememberName(offer) {
  // Like the Core: a fresh "Evet, hep bu" for the same words replaces the entry.
  const at = namesStore.findIndex((e) => e.spoken === offer.spoken);
  if (at >= 0) namesStore.splice(at, 1);
  const id = `n-${(0xa00000 + ++namesCounter).toString(16)}`;
  namesStore.push({ id, spoken: offer.spoken, target: offer.target, status: "active", missingSince: null, lastUsedAt: null, uses: 0 });
  console.log(`[mock-core] name stored: ${id}`);
}

function handleNames(ctx, msg) {
  if (!NAMES) return sendError(ctx.ws, "bad_request", "device names are disabled", msg.id);
  if (typeof msg.id !== "string" || msg.id === "") return sendError(ctx.ws, "bad_request", "id must be a non-empty string");
  if (msg.type === "names_delete") {
    const ids = msg.ids;
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > 200 || ids.some((x) => typeof x !== "string" || x === "")) {
      return sendError(ctx.ws, "bad_request", "names_delete.ids must hold 1-200 non-empty strings", msg.id);
    }
    for (const id of new Set(ids)) {
      const at = namesStore.findIndex((e) => e.id === id);
      if (at >= 0) namesStore.splice(at, 1); // ids not stored are ignored
    }
    console.log(`[mock-core] names_delete: ${ids.length} id(s)`);
  }
  later(ctx, 200, () => send(ctx.ws, { type: "names", id: msg.id, items: namesStore }));
}

// ------------------------------------------------------------- "Hey Shadow"
// docs/20, feature `wakeword`; in memory, shared across connections.
const wakewordStore = { recordings: [], head: null, whileSpeaking: true };
const wakewordModel = readWakewordModel(process.env.MOCK_WAKEWORD_MODEL);

function readWakewordModel(dir) {
  if (!dir) return null;
  const [onnx, negatives] = ["hey_shadow.onnx", "negatives.i8"].map((name) => readFileSync(join(dir, name)));
  const { version, sha256, dim, frames, weights, bias, threshold = 0.5, negatives: rows } = JSON.parse(readFileSync(join(dir, "hey_shadow.json"), "utf8"));
  const negativesSha256 = createHash("sha256").update(negatives).digest("hex");
  return { info: { version, sha256, dim, frames, weights, bias, threshold, negatives: rows, negativesSha256 }, onnx, negatives };
}
const wakewordProfile = () => ({ type: "wakeword_profile", head: wakewordStore.head, model: wakewordModel?.info ?? null, whileSpeaking: wakewordStore.whileSpeaking });

function handleWakeword(ctx, msg) {
  if (!WAKEWORD) return sendError(ctx.ws, "bad_request", "wakeword is disabled", msg.id);
  if (typeof msg.id !== "string" || msg.id === "") return sendError(ctx.ws, "bad_request", "id must be a non-empty string");
  const { recordings } = wakewordStore;
  const setHead = (head) => {
    wakewordStore.head = head;
    for (const ws of authedSockets) send(ws, wakewordProfile());
  };
  if (msg.type === "wakeword_model_get") {
    if (!wakewordModel) return sendError(ctx.ws, "unknown_item", "no model is installed", msg.id);
    const { info, onnx, negatives } = wakewordModel;
    return send(ctx.ws, { type: "wakeword_model", id: msg.id, model: info, onnx: onnx.toString("base64"), negatives: negatives.toString("base64") });
  }
  if (msg.type === "wakeword_get") {
    const r = recordings.find((x) => x.recordingId === msg.recordingId);
    if (!r) return sendError(ctx.ws, "unknown_item", "no such recording", msg.id);
    return send(ctx.ws, { type: "wakeword_recording", id: msg.id, recordingId: r.recordingId, mime: "audio/wav", data: r.data });
  }
  if (msg.type === "wakeword_add") {
    const bytes = Buffer.from(String(msg.data), "base64").length;
    recordings.unshift({ recordingId: `${msg.kind === "phrase" ? "p" : "n"}-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`, kind: msg.kind, durationMs: Math.round((bytes - 44) / 32), addedAt: Date.now(), data: msg.data });
  } else if (msg.type === "wakeword_delete") {
    const at = recordings.findIndex((x) => x.recordingId === msg.recordingId);
    if (at >= 0) recordings.splice(at, 1);
  } else if (msg.type === "wakeword_clear") {
    recordings.length = 0;
    setHead(null);
  } else if (msg.type === "wakeword_set_head") setHead(msg.head);
  else if (msg.type === "wakeword_set_while_speaking") {
    wakewordStore.whileSpeaking = msg.on;
    for (const ws of authedSockets) send(ws, wakewordProfile());
  }
  send(ctx.ws, { type: "wakeword", id: msg.id, recordings: recordings.map(({ recordingId, kind, durationMs, addedAt }) => ({ recordingId, kind, durationMs, addedAt })), head: wakewordStore.head });
}

// ---------------------------------------------------------- scheduled jobs
// docs/02 *Scheduled jobs*, feature `jobs`; shared across connections, kept until the mock restarts.
const jobsStore = [
  { jobId: "morning-summary", title: "Sabah özeti", hint: "Günün hava durumunu ve evde açık kalanları bildirimlere yazar.", enabled: false, time: "09:00", ...(process.env.MOCK_JOBS_OFFICE === "0" ? {} : { office: { time: "07:45", days: [] } }) },
  {
    jobId: "evening-check",
    title: "Akşam kontrolü",
    hint: "Açık kalan ışık, kapı ve pencereleri bildirimlere yazar. Hepsi kapalıysa bildirim gelmez.",
    enabled: true,
    time: "23:00",
    last: { day: "2026-12-22", outcome: "done", note: "12 ışık, 3 kapı/pencere; 1 açık" },
  },
];

function handleJobs(ctx, msg) {
  if (!JOBS) return sendError(ctx.ws, "bad_request", "scheduled jobs are disabled", msg.id);
  if (typeof msg.id !== "string" || msg.id === "") return sendError(ctx.ws, "bad_request", "id must be a non-empty string");
  if (msg.type === "job_set") {
    if (typeof msg.enabled !== "boolean" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(String(msg.time))) return sendError(ctx.ws, "bad_request", "job_set is invalid", msg.id);
    if (!JOBS_MANAGE) return sendError(ctx.ws, "not_allowed", "this device may not change scheduled jobs", msg.id);
    const job = jobsStore.find((j) => j.jobId === msg.jobId);
    if (!job) return sendError(ctx.ws, "unknown_item", "unknown scheduled job", msg.id);
    Object.assign(job, { enabled: msg.enabled, time: msg.time, ...(msg.office && job.office ? { office: msg.office } : {}) });
  }
  later(ctx, 200, () => send(ctx.ws, { type: "jobs", id: msg.id, canManage: JOBS_MANAGE, items: jobsStore }));
}

// ------------------------------------------------------------- health data
// docs/21 D6, feature `health`; a few made-up types, kept until the mock restarts.
const healthStore = [
  { typeId: "steps", label: "Adım", group: "Hareket", enabled: true, last: "2026-01-02" },
  { typeId: "wheelchair_pushes", label: "Tekerlekli sandalye itişi", group: "Hareket", enabled: true },
  { typeId: "exercise_route", label: "Egzersiz rotası (konum)", group: "Egzersiz", enabled: false, last: "2025-06-01" },
  { typeId: "sleep", label: "Uyku", group: "Uyku ve zihin", enabled: true, last: "2026-01-02" },
  { typeId: "medical_labs", label: "Laboratuvar sonuçları", group: "Tıbbi kayıtlar", enabled: true },
];

function handleHealth(ctx, msg) {
  if (!HEALTH) return sendError(ctx.ws, "bad_request", "health data is disabled", msg.id);
  if (typeof msg.id !== "string" || msg.id === "") return sendError(ctx.ws, "bad_request", "id must be a non-empty string");
  if (msg.type !== "health_list") {
    if (!HEALTH_MANAGE) return sendError(ctx.ws, "not_allowed", "this device may not change the health data", msg.id);
    const item = healthStore.find((i) => i.typeId === msg.typeId);
    if (!item) return sendError(ctx.ws, "unknown_item", "unknown health data type", msg.id);
    if (process.env.MOCK_HEALTH_FAIL === "1") return sendError(ctx.ws, "internal", "the health data could not be read or stored", msg.id);
    if (msg.type === "health_delete") delete item.last;
    else item.enabled = msg.enabled === true;
  }
  later(ctx, 200, () => send(ctx.ws, { type: "health", id: msg.id, canManage: HEALTH_MANAGE, items: healthStore, sync: { at: Date.now() - 600_000, device: "phone", backfill: true } }));
}

// --------------------------------------------------------------- development
// Shared across connections; actions last until the mock restarts. Item
// statuses follow docs/02 *Development*; `add_rule` needs MOCK_DEV_MANAGE.
const devDay = new Date(Date.now() - 86400000).toISOString();
const devNow = new Date().toISOString();
const devStore = [
  {
    itemId: "r-lr-3f9a1c2e",
    type: "rule",
    kind: "learned_rule",
    status: "candidate",
    message: "Bu kalıp 3 kez aynı araca gitti.",
    count: 3,
    firstSeen: devDay,
    lastSeen: devNow,
    rule: { tokens: ["<ad>", "yüzde", "<sayi>", "yap"], tool: "light__HassLightSet", domains: ["light"], numberRange: { min: 20, max: 80 }, observations: 3 },
  },
  {
    itemId: "r-lr-77b0d4aa",
    type: "rule",
    kind: "learned_rule",
    status: "suspended",
    message: "Kural iki kez başarısız oldu; askıya alındı.",
    count: 4,
    firstSeen: devDay,
    lastSeen: devNow,
    rule: { tokens: ["<ad>", "kapat"], tool: "intent__HassTurnOff", domains: ["light", "switch"], observations: 4 },
  },
  { itemId: "n-wander-1", type: "note", kind: "wandering", status: "open", message: "Bir tur 6 araç çağrısı yaptı.", count: 2, firstSeen: devDay, lastSeen: devNow },
  { itemId: "n-tool-err-1", type: "note", kind: "tool_error", status: "open", message: "home-assistant aracı hata döndü.", count: 1, firstSeen: devDay, lastSeen: devNow },
  { itemId: "n-new-tool-1", type: "note", kind: "new_tool", status: "fixed", message: "Yeni araç görüldü.", count: 1, firstSeen: devDay, lastSeen: devDay },
];

const devOpen = () =>
  devStore.filter((i) => (i.type === "rule" ? i.status === "candidate" || i.status === "suspended" : i.status === "open")).length;

function devFrame(id) {
  return { type: "dev", id, items: devStore, open: devOpen(), canManage: DEV_MANAGE };
}

/** Next status for an action, or null when the action is not valid for the item (docs/08 action table). */
function devNextStatus(item, action) {
  if (item.type === "rule") {
    if (action === "add_rule") return item.status === "candidate" || item.status === "active" ? "active" : null;
    if (action === "ignore") return item.status === "candidate" || item.status === "suspended" || item.status === "rejected" ? "rejected" : null;
    return null;
  }
  if (action === "ignore") return "ignored";
  if (action === "fixed") return "fixed";
  return null;
}

function handleDev(ctx, msg) {
  if (!DEV) return sendError(ctx.ws, "bad_request", `Bilinmeyen tür: ${msg.type}`, msg.id);
  // Not `later()`: cancelling a turn clears ctx.timers, and the real Core answers dev frames regardless
  // (send() drops the answer if the socket closed meanwhile).
  setTimeout(() => {
    if (msg.type === "dev_action") {
      const item = devStore.find((i) => i.itemId === msg.itemId);
      if (!item) return sendError(ctx.ws, "unknown_item", "unknown itemId", msg.id);
      if (msg.action === "add_rule" && !DEV_MANAGE) return sendError(ctx.ws, "not_allowed", "device may not add rules", msg.id);
      const next = devNextStatus(item, msg.action);
      if (!next) return sendError(ctx.ws, "not_allowed", "action not valid for the item", msg.id);
      const before = devOpen();
      item.status = next;
      console.log(`[mock-core] dev_action: ${msg.action} ${msg.itemId} -> ${next}`);
      if (devOpen() !== before) for (const ws of authedSockets) send(ws, { type: "dev_count", open: devOpen() });
    }
    send(ctx.ws, devFrame(msg.id));
  }, 300);
}

// ------------------------------------------------------------- notifications
// Shared across connections; kept until deleted (as docs/02 *Notifications*), lost when the mock restarts.
let notificationSeq = 0;
const notificationId = () => `n-${String(++notificationSeq).padStart(16, "0")}`;
const notificationStore = [
  {
    id: notificationId(),
    source: "service",
    urgency: "normal",
    title: "Ses servisi yeniden başladı",
    body: "Kısa bir süre yanıt vermedi; şimdi çalışıyor.",
    createdAt: devDay,
    updatedAt: devDay,
    readAt: devNow,
    raised: 1,
  },
  {
    id: notificationId(),
    source: "test",
    urgency: "normal",
    title: "Deneme bildirimi",
    body: "Bu bir örnek bildirimdir.",
    createdAt: devNow,
    updatedAt: devNow,
    readAt: null,
    raised: 2,
  },
];

const byUpdated = (a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt) || (a.id < b.id ? -1 : 1);

function notificationsFrame(id) {
  const items = [...notificationStore].sort(byUpdated);
  return { type: "notifications", id, items, unread: items.filter((i) => i.readAt === null).length };
}

function broadcastNotification(item, speakTo) {
  for (const ws of authedSockets) send(ws, ws === speakTo ? { type: "notification", item, speak: true } : { type: "notification", item });
}

/** "bildirim: …" / "acil: …" in a user_text: the test producer (see the header). */
function maybeRaise(ctx, text) {
  const m = /^(bildirim|acil):\s*(.*)$/i.exec(text.trim());
  if (!NOTIFICATIONS || !m) return;
  const now = new Date().toISOString();
  const urgent = m[1].toLowerCase() === "acil";
  const item = {
    id: notificationId(),
    source: "test",
    urgency: urgent ? "urgent" : "normal",
    title: m[2] || (urgent ? "Acil deneme" : "Deneme"),
    body: "",
    createdAt: now,
    updatedAt: now,
    readAt: null,
    raised: 1,
  };
  notificationStore.push(item);
  console.log(`[mock-core] notification raised: ${item.id} ${item.urgency}`);
  broadcastNotification(item, urgent && ctx.speechPrefs?.enabled ? ctx.ws : null);
}

function handleNotifications(ctx, msg) {
  if (!NOTIFICATIONS) return sendError(ctx.ws, "bad_request", `Bilinmeyen tür: ${msg.type}`, msg.id);
  setTimeout(() => {
    if (msg.type === "notification_action") {
      const i = notificationStore.findIndex((n) => n.id === msg.notificationId);
      if (i < 0) return sendError(ctx.ws, "unknown_item", "unknown notificationId", msg.id);
      const item = notificationStore[i];
      console.log(`[mock-core] notification_action: ${msg.action} ${item.id}`);
      if (msg.action === "delete") {
        notificationStore.splice(i, 1);
        for (const ws of authedSockets) send(ws, { type: "notification_removed", notificationId: item.id });
      } else if (msg.action === "read" || msg.action === "unread") {
        const read = msg.action === "read";
        if (read === (item.readAt !== null)) return send(ctx.ws, notificationsFrame(msg.id)); // idempotent
        item.readAt = read ? new Date().toISOString() : null;
        broadcastNotification(item, null);
      } else {
        return sendError(ctx.ws, "bad_request", "unknown action", msg.id);
      }
    }
    send(ctx.ws, notificationsFrame(msg.id));
  }, 300);
}

const MOCK_VOICES = [
  { id: "tr_TR-dfki-medium", label: "DFKI (kadın)", quality: "medium" },
  { id: "tr_TR-fahrettin-medium", label: "Fahrettin (erkek)", quality: "medium" },
  { id: "tr_TR-f2-supertonic", label: "Supertonic F2 (kadın)", engine: "supertonic" },
];

function handleVoices(ctx, msg) {
  later(ctx, 200, () => {
    if (process.env.MOCK_TTS_FAIL === "1") {
      return sendError(ctx.ws, "tts_unavailable", "Sahte TTS hatası", msg.id);
    }
    send(ctx.ws, { type: "voices", id: msg.id, default: MOCK_VOICES[0].id, voices: MOCK_VOICES });
  });
}

function handleSpeak(ctx, msg) {
  const text = typeof msg.text === "string" ? msg.text : "";
  if (!text.trim()) return sendError(ctx.ws, "bad_request", "Metin boş", msg.id);
  console.log(`[mock-core] speak voice: ${typeof msg.voice === "string" ? msg.voice : "(default)"} speed: ${msg.speed ?? "-"} steps: ${msg.steps ?? "-"}`);
  later(ctx, 300, () => {
    if (process.env.MOCK_TTS_FAIL === "1") {
      return sendError(ctx.ws, "tts_unavailable", "Sahte TTS hatası", msg.id);
    }
    const data = makeWav(text.length).toString("base64");
    send(ctx.ws, { type: "speech", id: msg.id, mime: "audio/wav", data });
  });
}

// Like the real Core: a pending confirm is denied (by "button"), the partial
// text is sent as assistant_done, then idle.
function handleCancel(ctx, msg) {
  const turn = ctx.turn;
  if (!turn || turn.id !== msg.id) return;
  clearTimers(ctx);
  ctx.turn = null;
  if (turn.confirm) send(ctx.ws, { type: "confirm_resolved", requestId: turn.confirm.requestId, approved: false, by: "button" });
  send(ctx.ws, { type: "assistant_done", id: turn.id, text: turn.streamed });
  send(ctx.ws, { type: "state", state: "idle" });
}

function handleFrame(ctx, msg) {
  const { ws } = ctx;
  switch (msg.type) {
    case "ping":
      return send(ws, { type: "pong" });
    case "user_text":
      maybeRaise(ctx, String(msg.text ?? ""));
      return startTurnOrBusy(ctx, msg.id, String(msg.text ?? ""));
    case "audio":
      return handleAudio(ctx, msg);
    case "confirm_response":
      if (!ctx.turn?.confirm || ctx.turn.confirm.requestId !== msg.requestId) {
        return sendError(ws, "bad_request", "Bilinmeyen requestId");
      }
      return void resolveConfirm(ctx, msg.approved === true, "button", msg.remember === true);
    case "speak":
      return handleSpeak(ctx, msg);
    case "voices":
      return handleVoices(ctx, msg);
    case "cancel":
      return handleCancel(ctx, msg);
    case "conversation_new":
      if (ctx.turn) handleCancel(ctx, { id: ctx.turn.id });
      closeOffer(ctx, "dropped");
      return send(ws, { type: "conversation", id: msg.id, items: [], forgotten: 0 });
    case "memory_list":
    case "memory_delete":
      return handleMemory(ctx, msg);
    case "dev_list":
    case "dev_action":
      return handleDev(ctx, msg);
    case "wakeword_list":
    case "wakeword_add":
    case "wakeword_get":
    case "wakeword_delete":
    case "wakeword_clear":
    case "wakeword_set_head":
    case "wakeword_set_while_speaking":
    case "wakeword_model_get":
      return handleWakeword(ctx, msg);
    case "jobs_list":
    case "job_set":
      return handleJobs(ctx, msg);
    case "health_list":
    case "health_set":
    case "health_delete":
      return handleHealth(ctx, msg);
    case "pc_game_mode_off":
      setTimeout(() => {
        const ok = process.env.MOCK_GAME_MODE !== "fail";
        if (ok) gameMode = false;
        const message = ok
          ? "Oyun modunu kapattım. Konuşma servisleri başlatıldı; sesli komut birazdan hazır olur."
          : "Oyun modu kapatılamadı: konuşma servisleri başlatılamadı (Docker hata kodu 1). Biri başlamış olabilir; oyun modu hâlâ açık.";
        for (const s of authedSockets) send(s, pcFrame());
        send(ws, { type: "pc_game_mode_result", id: msg.id, ok, message });
      }, 1500);
      return;
    case "pc_permission_grant":
      if (!OFFER) return sendError(ws, "bad_request", `Bilinmeyen tür: ${msg.type}`, msg.id);
      return handleGrant(ctx, msg);
    case "names_list":
    case "names_delete":
      return handleNames(ctx, msg);
    case "notifications_list":
    case "notification_action":
      return handleNotifications(ctx, msg);
    case "speech_prefs":
      if (!SPEECH_STREAM) return sendError(ws, "bad_request", "Bilinmeyen tür: speech_prefs");
      if (typeof msg.enabled !== "boolean" || (msg.mode !== "audio" && msg.mode !== "text")) {
        return sendError(ws, "bad_request", "speech_prefs geçersiz");
      }
      ctx.speechPrefs = { enabled: msg.enabled, mode: msg.mode };
      console.log(`[mock-core] speech_prefs: ${msg.enabled ? msg.mode : "off"} voice: ${typeof msg.voice === "string" ? msg.voice : "(default)"} speed: ${msg.speed ?? "-"} steps: ${msg.steps ?? "-"}`);
      return;
    case "history_request": {
      const limit = Math.min(100, Math.max(1, Number(msg.limit) || 20));
      return send(ws, { type: "history", items: history.slice(-limit) });
    }
    default:
      return sendError(ws, "bad_request", `Bilinmeyen tür: ${String(msg.type)}`);
  }
}

function unauthorized(ctx) {
  sendError(ctx.ws, "unauthorized", "Geçersiz veya eksik token");
  ctx.ws.close(4401, "unauthorized");
}

function onMessage(ctx, raw) {
  let msg;
  try {
    msg = JSON.parse(raw.toString());
  } catch {
    if (!ctx.authed) return unauthorized(ctx);
    return sendError(ctx.ws, "bad_request", "Geçersiz JSON");
  }
  const type = msg && typeof msg === "object" ? msg.type : undefined;
  console.log(`[mock-core] frame: ${String(type)}`);

  if (!ctx.authed) {
    if (type !== "hello" || msg.token !== TOKEN) return unauthorized(ctx);
    if (msg.protocol !== 1) {
      sendError(ctx.ws, "bad_request", "Desteklenmeyen protokol sürümü");
      return void ctx.ws.close(4400, "unsupported protocol");
    }
    ctx.authed = true;
    clearTimeout(ctx.authTimer);
    const welcome = { type: "welcome", protocol: 1, sessionId: randomUUID(), device: "browser" };
    const features = ["conversation_new", ...(SPEECH_STREAM ? ["speech_stream", "speech_tuning", "usage_limit"] : []), ...(MEMORY ? ["memory"] : []), ...(DEV ? ["dev"] : []), ...(NOTIFICATIONS ? ["notifications"] : []), ...(NAMES ? ["names"] : []), ...(JOBS ? ["jobs"] : []), ...(HEALTH ? ["health"] : []), ...(WAKEWORD ? ["wakeword"] : []), ...(PC ? ["pc_status", "pc_game_mode"] : []), ...(OFFER ? ["pc_permission_offer"] : [])];
    if (features.length > 0) welcome.features = features;
    send(ctx.ws, welcome);
    send(ctx.ws, { type: "state", state: "idle" });
    send(ctx.ws, { type: "services", items: serviceItems() });
    if (PC) send(ctx.ws, pcFrame());
    if (WAKEWORD) send(ctx.ws, wakewordProfile());
    authedSockets.add(ctx.ws);
    return;
  }
  if (!msg || typeof msg !== "object") return sendError(ctx.ws, "bad_request", "Geçersiz çerçeve");
  handleFrame(ctx, msg);
}

function pcFrame() {
  return { type: "pc", state: PC, since: Date.now(), ...(PC === "full" && gameMode ? { gameMode: true } : {}) };
}

const wss = new WebSocketServer({ port: PORT, host: HOST, path: "/ws" });

wss.on("connection", (ws) => {
  const ctx = createContext(ws);
  ctx.authTimer = setTimeout(() => ws.close(4401, "hello timeout"), AUTH_TIMEOUT_MS);
  ws.on("message", (raw) => onMessage(ctx, raw));
  ws.on("close", () => {
    authedSockets.delete(ws);
    clearTimeout(ctx.authTimer);
    clearTimers(ctx);
    clearTimeout(ctx.offer?.timer);
    ctx.turn = null;
    console.log("[mock-core] connection closed");
  });
  ws.on("error", (err) => console.log(`[mock-core] socket error: ${err.message}`));
  console.log("[mock-core] connection opened");
});

wss.on("listening", () => console.log(`[mock-core] listening on ws://${HOST}:${PORT}/ws`));
