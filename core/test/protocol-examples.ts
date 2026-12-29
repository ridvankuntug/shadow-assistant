/**
 * Example frames of the `/ws` protocol: the source of protocol/examples.json, which the UI's
 * contract test reads (docs/02 "Protocol examples"). Every message type, optional field (with
 * and without it) and union value must appear; protocol-contract.test.ts says what is missing.
 * Write the file with `npm run protocol:examples` (in core/).
 *
 * All values are invented: no real person, home, device, address or token.
 */
import {
  DEV_ACTIONS,
  DEV_WRITE_KINDS,
  NOTIFICATION_ACTIONS,
  type ClientFrame,
  type DevClientFrame,
  type DevItem,
  type ErrorCode,
  PAGE_STARTS,
  type JobRunOutcome,
  type NotificationInfo,
  type PcFrame,
  type PcPermissionInfo,
  type PcWakeResultFrame,
  type ServerFrame,
  type ServerState,
  type ToolStatus,
  type WakewordHead,
  type WakewordModel,
} from "../src/protocol.js";

/** The committed file, at the repository root because both packages read it. */
export const EXAMPLES_FILE = new URL("../../protocol/examples.json", import.meta.url);

const WAKEWORD_HEAD: WakewordHead = {
  version: "1.0",
  sha256: "0".repeat(64),
  weights: [0.5, -0.25],
  bias: 0.1,
  threshold: 0.6,
  trainedAt: "2026-01-02T03:04:05.000Z",
  recordings: 12,
};
const WAKEWORD_MODEL: WakewordModel = {
  version: "1.0",
  sha256: "0".repeat(64),
  dim: 2,
  frames: 16,
  weights: [0.5, -0.25],
  bias: 0.1,
  threshold: 0.5,
  negatives: 1,
  negativesSha256: "1".repeat(64),
};

const TIME = "2030-01-02T03:04:05.000Z";
const LATER = "2030-01-02T04:05:06.000Z";
const MS = Date.parse(TIME);
const ROW = "p-0123456789abcdef";
const NOTE = "n-0123456789abcdef";

/** One example per value, named `<type>: <value>`. */
function each<V extends string, F extends { type: string }>(values: readonly V[], frame: (value: V) => F): Record<string, F> {
  return Object.fromEntries(values.map((v) => [`${frame(v).type}: ${v}`, frame(v)]));
}

const clientToCore: Record<string, ClientFrame> = {
  "hello: browser": { type: "hello", protocol: 1, token: "example-token", client: "web", clientVersion: "1.2" },
  "hello: Android app": { type: "hello", protocol: 1, token: "example-token", client: "android", clientVersion: "1.2.3" },
  "hello: required fields only": { type: "hello", protocol: 1, token: "example-token" },
  "hello: development Core": { type: "hello", protocol: 1, token: "example-token", client: "core", clientVersion: "1.2.3", role: "dev" },
  ...Object.fromEntries(
    PAGE_STARTS.map((pageStart) => [`hello: page ${pageStart}`, { type: "hello", protocol: 1, token: "example-token", client: "android", pageStart }]),
  ),
  user_text: { type: "user_text", id: "t1", text: "Örnek lambayı aç" },
  "user_text: recognized on the phone": { type: "user_text", id: "t1", text: "Örnek lambayı aç", onDevice: true },
  audio: { type: "audio", id: "t2", mime: "audio/webm;codecs=opus", data: "AAAA" },
  "audio: after Hey Shadow": { type: "audio", id: "t2", mime: "audio/wav", data: "AAAA", wake: true },
  "confirm_response: yes": { type: "confirm_response", requestId: "c1", approved: true },
  "confirm_response: no": { type: "confirm_response", requestId: "c1", approved: false },
  "confirm_response: yes, always this one": { type: "confirm_response", requestId: "c1", approved: true, remember: true },
  "speak: default voice": { type: "speak", id: "t1", text: "Merhaba" },
  "speak: chosen voice": { type: "speak", id: "t1", text: "Merhaba", voice: "example-voice" },
  "speak: speed and quality": { type: "speak", id: "t1", text: "Merhaba", voice: "example-voice", speed: 1.2, steps: 10 },
  voices: { type: "voices", id: "v1" },
  cancel: { type: "cancel", id: "t1" },
  "cancel: the user pressed stop": { type: "cancel", id: "t1", stop: true },
  "history_request: default limit": { type: "history_request" },
  "history_request: with limit": { type: "history_request", limit: 20 },
  conversation_request: { type: "conversation_request", id: "k1" },
  conversation_new: { type: "conversation_new", id: "k3" },
  turn_request: { type: "turn_request", id: "k2", turnId: "t1" },
  ping: { type: "ping" },
  "visibility: in front": { type: "visibility", visible: true },
  "visibility: in the background": { type: "visibility", visible: false },
  "speech_prefs: audio with voice": { type: "speech_prefs", enabled: true, mode: "audio", voice: "example-voice" },
  "speech_prefs: speed and quality": { type: "speech_prefs", enabled: true, mode: "audio", voice: "example-voice", speed: 0.9, steps: 5 },
  "speech_prefs: text, off": { type: "speech_prefs", enabled: false, mode: "text" },
  memory_list: { type: "memory_list", id: "m1" },
  memory_delete: { type: "memory_delete", id: "m2", entryId: "m-0a1b2c" },
  dev_list: { type: "dev_list", id: "d1" },
  ...each(DEV_ACTIONS, (action) => ({ type: "dev_action", id: "d2", itemId: "example-item", action })),
  notifications_list: { type: "notifications_list", id: "q1" },
  ...each(NOTIFICATION_ACTIONS, (action) => ({ type: "notification_action", id: "q2", notificationId: NOTE, action })),
  pc_permissions_list: { type: "pc_permissions_list", id: "p1" },
  "pc_permission_set: on": { type: "pc_permission_set", id: "p2", rowId: ROW, enabled: true },
  "pc_permission_set: off": { type: "pc_permission_set", id: "p2", rowId: ROW, enabled: false },
  pc_permission_delete: { type: "pc_permission_delete", id: "p3", rowId: ROW },
  pc_permissions_seen: { type: "pc_permissions_seen", id: "p4" },
  ...each(["once", "always"], (scope) => ({ type: "pc_permission_grant", id: "t2", offerId: "example-offer", scope })),
  jobs_list: { type: "jobs_list", id: "j1" },
  "job_set: on": { type: "job_set", id: "j2", jobId: "example-job", enabled: true, time: "23:00" },
  "job_set: off": { type: "job_set", id: "j2", jobId: "example-job", enabled: false, time: "23:00" },
  "job_set: office days": { type: "job_set", id: "j2", jobId: "example-job", enabled: true, time: "09:00", office: { time: "07:45", days: [1, 3, 5] } },
  health_list: { type: "health_list", id: "h1" },
  "health_set: on": { type: "health_set", id: "h2", typeId: "sleep", enabled: true },
  "health_set: off": { type: "health_set", id: "h2", typeId: "sleep", enabled: false },
  health_delete: { type: "health_delete", id: "h3", typeId: "sleep" },
  names_list: { type: "names_list", id: "n1" },
  wakeword_list: { type: "wakeword_list", id: "w1" },
  "wakeword_add: with the phrase": { type: "wakeword_add", id: "w2", kind: "phrase", data: "AAAA" },
  "wakeword_add: without it": { type: "wakeword_add", id: "w3", kind: "other", data: "AAAA" },
  wakeword_get: { type: "wakeword_get", id: "w4", recordingId: "p-mhx1abcd-0a1b2c3d" },
  wakeword_delete: { type: "wakeword_delete", id: "w5", recordingId: "n-mhx1abcd-0a1b2c3d" },
  wakeword_clear: { type: "wakeword_clear", id: "w6" },
  "wakeword_set_head: trained": { type: "wakeword_set_head", id: "w7", head: WAKEWORD_HEAD },
  wakeword_model_get: { type: "wakeword_model_get", id: "w9" },
  "wakeword_set_while_speaking: on": { type: "wakeword_set_while_speaking", id: "w10", on: true },
  "wakeword_set_while_speaking: off": { type: "wakeword_set_while_speaking", id: "w11", on: false },
  "wakeword_set_head: none": { type: "wakeword_set_head", id: "w8", head: null },
  names_delete: { type: "names_delete", id: "n2", ids: ["n-0a1b2c", "n-3d4e5f"] },
  pc_wake: { type: "pc_wake", id: "w1" },
  pc_game_mode_off: { type: "pc_game_mode_off", id: "g1" },
};

/** The development Core's link (docs/02 "Development Core link"); `payload` / `item` are open objects in the types. */
const devLinkToCore: Record<string, DevClientFrame> = {
  ...each(DEV_WRITE_KINDS, (kind) => ({ type: "dev_write", id: "w-1", kind, payload: { example: true } })),
  dev_notify: { type: "dev_notify", id: "w-2", item: { title: "Örnek bildirim" } },
};

const devNote: DevItem = {
  itemId: "example-note",
  type: "note",
  kind: "new_tool",
  status: "open",
  message: "Örnek not",
  count: 1,
  firstSeen: TIME,
  lastSeen: LATER,
};
const misunderstood: DevItem = { ...devNote, itemId: "example-misunderstood", kind: "misunderstood" };
const devRule: DevItem = { ...devNote, itemId: "example-rule", type: "rule", kind: "learned_rule", status: "candidate" };

const notification: NotificationInfo = {
  id: NOTE,
  source: "test",
  urgency: "normal",
  title: "Örnek bildirim",
  body: "",
  createdAt: TIME,
  updatedAt: TIME,
  readAt: null,
  raised: 1,
};

const permission: PcPermissionInfo = {
  rowId: ROW,
  action: "open",
  kind: "app",
  group: "apps",
  label: "Örnek Uygulama",
  enabled: false,
  seen: false,
  requests: 1,
  createdAt: TIME,
  lastRequestedAt: LATER,
};

const STATES: ServerState[] = ["idle", "thinking", "awaiting_confirm"];
const TOOL_STATUSES: ToolStatus[] = ["started", "done", "denied", "error"];
const PC_STATES: PcFrame["state"][] = ["off", "no_session", "full", "dev"];
const WAKE_RESULTS: PcWakeResultFrame["result"][] = ["unreachable", "not_configured", "rejected", "failed", "read_only"];
const JOB_OUTCOMES: JobRunOutcome[] = ["started", "done", "clear", "failed", "timeout", "cancelled", "suppressed", "skipped", "interrupted"];
const ERROR_CODES: ErrorCode[] = [
  "unauthorized",
  "bad_request",
  "stt_unavailable",
  "tts_unavailable",
  "model_error",
  "model_login",
  "busy",
  "unknown_item",
  "not_allowed",
  "notifications_unavailable",
  "pc_permissions_unavailable",
  "internal",
];

const coreToClient: Record<string, ServerFrame> = {
  "welcome: required fields only": { type: "welcome", protocol: 1, sessionId: "example-session", device: "browser" },
  "welcome: every feature": {
    type: "welcome",
    protocol: 1,
    sessionId: "example-session",
    device: "browser",
    features: [
      "speech_stream",
      "memory",
      "usage_limit",
      "dev",
      "notifications",
      "notifications_suppress",
      "ha_urgency_feedback",
      "pc_permissions",
      "pc_permissions_delete",
      "pc_permission_offer",
      "names",
      "rehearsal",
      "dev_core",
      "dev_role",
      "pc_status",
      "pc_wake",
      "pc_game_mode",
      "dev_misunderstood",
      "jobs",
      "health",
      "speech_tuning",
      "conversation",
      "conversation_new",
      "push",
      "wakeword",
    ],
    version: "1.2.3",
    warnings: ["version_base"],
  },
  ...each(STATES, (state) => ({ type: "state", state })),
  transcript: { type: "transcript", id: "t2", text: "Örnek lambayı aç" },
  assistant_delta: { type: "assistant_delta", id: "t1", text: "Mer" },
  "assistant_delta: names the running turn after a resume (turn handover)": { type: "assistant_delta", id: "t1", text: "" },
  assistant_done: { type: "assistant_done", id: "t1", text: "Merhaba" },
  ...each(TOOL_STATUSES, (status) => ({ type: "tool", id: "t1", name: "example__TurnOn", status })),
  confirm_request: { type: "confirm_request", requestId: "c1", id: "t1", tool: "example__Unlock", summary: "Örnek kilit açılsın mı?", expiresAt: MS },
  "confirm_request: offers to remember the name": {
    type: "confirm_request",
    requestId: "c2",
    id: "t1",
    tool: "example__TurnOn",
    summary: "Örnek Lamba açılsın mı?",
    expiresAt: MS,
    remember: { spoken: "örnek ışık", target: "Örnek Lamba" },
  },
  "confirm_resolved: button": { type: "confirm_resolved", requestId: "c1", approved: true, by: "button" },
  "confirm_resolved: voice": { type: "confirm_resolved", requestId: "c1", approved: true, by: "voice" },
  "confirm_resolved: timeout": { type: "confirm_resolved", requestId: "c1", approved: false, by: "timeout" },
  speech: { type: "speech", id: "t1", mime: "audio/wav", data: "AAAA" },
  "speech_chunk: audio": { type: "speech_chunk", id: "t1", seq: 0, final: false, mime: "audio/wav", data: "AAAA" },
  "speech_chunk: text": { type: "speech_chunk", id: "t1", seq: 1, final: false, text: "Merhaba." },
  "speech_chunk: end without payload": { type: "speech_chunk", id: "t1", seq: 2, final: true },
  history: {
    type: "history",
    items: [
      { id: "h1", role: "user", text: "Merhaba", ts: MS },
      { id: "h2", role: "assistant", text: "Merhaba!", ts: MS + 1000 },
    ],
  },
  conversation: {
    type: "conversation",
    id: "k1",
    items: [
      { id: "t1", role: "user", text: "Merhaba", ts: MS },
      { id: "t1", role: "assistant", text: "Mer", ts: MS + 1000, state: "cancelled" },
      { id: "t2", role: "user", text: "Örnek soru", ts: MS + 2000, state: "unanswered" },
    ],
    forgotten: 2,
  },
  "conversation: a new one was started": { type: "conversation", id: "k3", items: [], forgotten: 0 },
  "conversation: nothing recent": { type: "conversation", id: "k1", items: [], forgotten: 0 },
  turn: {
    type: "turn",
    id: "k2",
    turnId: "t1",
    items: [
      { id: "t1", role: "user", text: "Merhaba", ts: MS },
      { id: "t1", role: "assistant", text: "Merhaba!", ts: MS + 1000 },
    ],
  },
  "turn: stopped": {
    type: "turn",
    id: "k2",
    turnId: "t1",
    items: [
      { id: "t1", role: "user", text: "Merhaba", ts: MS },
      { id: "t1", role: "assistant", text: "Mer", ts: MS + 1000, state: "cancelled" },
    ],
  },
  "turn: ended without an answer": { type: "turn", id: "k2", turnId: "t2", items: [{ id: "t2", role: "user", text: "Örnek soru", ts: MS, state: "unanswered" }] },
  "turn: still running": { type: "turn", id: "k2", turnId: "t1", items: [{ id: "t1", role: "user", text: "Merhaba", ts: MS }], running: true },
  "turn: not found": { type: "turn", id: "k2", turnId: "t1", items: [] },
  memory: {
    type: "memory",
    id: "m1",
    brief: { chars: 18, budget: 1000, entries: [{ id: "m-0a1b2c", text: "Örnek not" }, { id: "m-1b2c3d", text: "Örnek not", updatedAt: MS }] },
    topics: [
      {
        topic: "example",
        title: "Örnek konu",
        chars: 20,
        entries: [{ id: "m-3d4e5f", text: "Örnek konu", updatedAt: MS }, { id: "m-4e5f6a", text: "Örnek konu" }],
      },
    ],
    warnings: [{ code: "memory_full" }, { code: "note_full", topic: "example" }],
  },
  "memory: empty": { type: "memory", id: "m1", brief: { chars: 0, budget: 1000, entries: [] }, topics: [], warnings: [] },
  dev: {
    type: "dev",
    id: "d1",
    items: [
      devNote,
      { ...devNote, itemId: "example-commands", kind: "unknown_name", commands: [{ text: "örnek ışığı aç", at: TIME }] },
      { ...devNote, itemId: "example-changes", kind: "tool_changes", changes: { added: ["ExampleNew"], removed: ["ExampleOld"] } },
      { ...misunderstood, input: "voice", cause: "unknown", tier: 1, route: "example-rule" },
      { ...misunderstood, input: "voice", cause: "stt", tier: 2 },
      { ...misunderstood, input: "text", cause: "understanding", tier: 0 },
      { ...devRule, rule: { tokens: ["<ad>", "aç"], tool: "ExampleTurnOn", domains: ["light"], observations: 3 } },
      {
        ...devRule,
        status: "active",
        rule: { tokens: ["<ad>", "<sayi>"], tool: "ExampleSet", domains: ["light"], numberRange: { min: 10, max: 80 }, observations: 5, results: { worked: 1, mixed: 0, failed: 0, unknown: 2 } },
      },
      {
        ...devRule,
        status: "active",
        rule: {
          tokens: ["<ad>", "kapat"],
          tool: "ExampleTurnOff",
          domains: ["light"],
          observations: 3,
          results: { worked: 2, mixed: 1, failed: 3, unknown: 1 },
          hitRate: 33,
          lowHitRate: true,
        },
      },
    ],
    open: 7,
    canManage: true,
  },
  "dev: empty, read only": { type: "dev", id: "d1", items: [], open: 0, canManage: false },
  dev_count: { type: "dev_count", open: 3 },
  notifications: {
    type: "notifications",
    id: "q1",
    items: [
      notification,
      { ...notification, id: "n-1123456789abcdef", urgency: "urgent", body: "Örnek metin", spoken: "Örnek cümle.", updatedAt: LATER, readAt: LATER, raised: 2 },
      { ...notification, id: "n-2123456789abcdef", source: "ha", urgencyFeedback: false },
      { ...notification, id: "n-3123456789abcdef", source: "turn", title: "Yanıt hazır, geçmişe bak", turnId: "t1" },
    ],
    unread: 3,
  },
  "notifications: with an item of the development Core": {
    type: "notifications",
    id: "q1",
    items: [{ ...notification, source: "dev", title: "[dev] Örnek bildirim", origin: "dev" }],
    unread: 1,
  },
  notification: { type: "notification", item: notification },
  "notification: read, takes no urgency feedback": {
    type: "notification",
    item: { ...notification, source: "ha", readAt: LATER, urgencyFeedback: false },
  },
  "notification: spoken on this device": { type: "notification", item: { ...notification, urgency: "urgent" }, speak: true },
  "notification: with its own sentence for speech": {
    type: "notification",
    item: { ...notification, urgency: "urgent", body: "Örnek metin", spoken: "Örnek cümle." },
    speak: true,
  },
  "notification: answer of a turn nobody came back for (turn handover)": {
    type: "notification",
    item: { ...notification, source: "turn", title: "Yanıt hazır, geçmişe bak", turnId: "t1" },
  },
  "notification: from the development Core": {
    type: "notification",
    item: { ...notification, source: "dev", title: "[dev] Örnek bildirim", origin: "dev" },
  },
  notification_removed: { type: "notification_removed", notificationId: NOTE },
  pc_permissions: {
    type: "pc_permissions",
    id: "p1",
    rows: [permission, { ...permission, rowId: "p-1123456789abcdef", enabled: true, seen: true, changedAt: LATER }],
    unseen: 1,
    canManage: true,
    available: true,
  },
  "pc_permissions: list not loaded": { type: "pc_permissions", id: "p1", rows: [], unseen: 0, canManage: false, available: false },
  pc_permissions_count: { type: "pc_permissions_count", unseen: 1 },
  pc_permission_offer: { type: "pc_permission_offer", id: "t1", offerId: "example-offer", label: "Örnek", action: "open_app" },
  ...each(["once", "always", "expired", "dropped"], (by) => ({ type: "pc_permission_offer_closed", offerId: "example-offer", by })),
  ...each(PC_STATES, (state) => ({ type: "pc", state, since: MS })),
  "pc: game mode on": { type: "pc", state: "full", since: MS, gameMode: true },
  "pc_game_mode_result: off": { type: "pc_game_mode_result", id: "g1", ok: true, message: "Örnek ileti" },
  "pc_game_mode_result: failed": { type: "pc_game_mode_result", id: "g1", ok: false, message: "Örnek ileti" },
  "pc_wake_result: sent": { type: "pc_wake_result", id: "w1", result: "sent", message: "Örnek ileti", waitS: 240 },
  "pc_wake_result: locked": { type: "pc_wake_result", id: "w1", result: "locked", message: "Örnek ileti", retryAfterS: 600 },
  "pc_wake_result: rate_limited": { type: "pc_wake_result", id: "w1", result: "rate_limited", message: "Örnek ileti", retryAfterS: 30 },
  ...each(WAKE_RESULTS, (result) => ({ type: "pc_wake_result", id: "w1", result, message: "Örnek ileti" })),
  "dev_link: up": { type: "dev_link", connected: true },
  "dev_link: down": { type: "dev_link", connected: false },
  jobs: {
    type: "jobs",
    id: "j1",
    canManage: true,
    items: [
      { jobId: "example-job", title: "Örnek iş", hint: "Örnek açıklama", enabled: true, time: "23:00", last: { day: "2026-01-02", outcome: "done", note: "2 ışık" } },
      { jobId: "example-off", title: "Örnek kapalı iş", hint: "Örnek açıklama", enabled: false, time: "09:00" },
      { jobId: "example-office", title: "Örnek iki saatli iş", hint: "Örnek açıklama", enabled: true, time: "09:00", office: { time: "07:45", days: [1, 3, 5] } },
    ],
  },
  ...each(JOB_OUTCOMES, (outcome) => ({
    type: "jobs",
    id: "j1",
    canManage: false,
    items: [{ jobId: "example-job", title: "Örnek iş", hint: "Örnek açıklama", enabled: true, time: "23:00", last: { day: "2026-01-02", outcome } }],
  })),
  "health: synced": {
    type: "health",
    id: "h1",
    canManage: true,
    items: [
      { typeId: "steps", label: "Adım", group: "Hareket", enabled: true, last: "2026-01-02" },
      { typeId: "sleep", label: "Uyku", group: "Uyku ve zihin", enabled: false },
    ],
    sync: { at: 1_760_000_000_000, device: "phone", backfill: true },
  },
  "health: history read": {
    type: "health",
    id: "h1",
    canManage: true,
    items: [{ typeId: "steps", label: "Adım", group: "Hareket", enabled: true }],
    sync: { at: 1_760_000_000_000, device: "phone", backfill: false },
  },
  "health: never synced": { type: "health", id: "h1", canManage: false, items: [{ typeId: "steps", label: "Adım", group: "Hareket", enabled: true }] },
  wakeword: {
    type: "wakeword",
    id: "w1",
    recordings: [
      { recordingId: "p-mhx1abcd-0a1b2c3d", kind: "phrase", durationMs: 1200, addedAt: 1_760_000_000_000 },
      { recordingId: "n-mhx1abcd-0a1b2c3d", kind: "other", durationMs: 79_000, addedAt: 1_760_000_000_000 },
    ],
    head: WAKEWORD_HEAD,
  },
  "wakeword: nothing stored": { type: "wakeword", id: "w1", recordings: [], head: null },
  wakeword_recording: { type: "wakeword_recording", id: "w4", recordingId: "p-mhx1abcd-0a1b2c3d", mime: "audio/wav", data: "AAAA" },
  wakeword_profile: { type: "wakeword_profile", head: WAKEWORD_HEAD, model: WAKEWORD_MODEL, whileSpeaking: true },
  "wakeword_profile: none": { type: "wakeword_profile", head: null, model: null, whileSpeaking: false },
  wakeword_model: { type: "wakeword_model", id: "w9", model: WAKEWORD_MODEL, onnx: "AAAA", negatives: "AAAA" },
  wake_empty: { type: "wake_empty", id: "t2" },
  names: {
    type: "names",
    id: "n1",
    items: [
      {
        id: "n-0a1b2c",
        spoken: "örnek ışık",
        target: { name: "Örnek Lamba", domain: "light", areas: ["Örnek Oda"] },
        status: "active",
        missingSince: null,
        lastUsedAt: LATER,
        uses: 2,
      },
      {
        id: "n-3d4e5f",
        spoken: "örnek priz",
        target: { name: "Örnek Priz", domain: "switch", areas: [] },
        status: "passive",
        missingSince: TIME,
        lastUsedAt: null,
        uses: 0,
      },
    ],
  },
  "dev_write_result: applied": { type: "dev_write_result", id: "w-1", ok: true },
  "dev_write_result: rejected, with reason": { type: "dev_write_result", id: "w-1", ok: false, code: "rejected", message: "Örnek ileti", reason: "duplicate" },
  ...each(["bad_request", "unknown_item", "unsupported", "unavailable", "internal"], (code) => ({
    type: "dev_write_result",
    id: "w-1",
    ok: false,
    code,
    message: "Örnek ileti",
  })),
  ...each(ERROR_CODES, (code) => ({ type: "error", id: "t1", code, message: "Örnek ileti" })),
  "error: without id": { type: "error", code: "internal", message: "Örnek ileti" },
  "error: usage_limit": { type: "error", id: "t1", code: "usage_limit", message: "Örnek ileti", retryAt: MS },
  services: {
    type: "services",
    items: [
      { name: "example-ok", status: "ok", checkedAt: MS },
      { name: "example-loading", status: "loading", checkedAt: MS },
      { name: "example-down", status: "down", checkedAt: MS, detail: "timeout" },
      { name: "example-disabled", status: "disabled", checkedAt: MS, detail: "off" },
    ],
  },
  voices: {
    type: "voices",
    id: "v1",
    default: "example-voice",
    voices: [
      { id: "example-voice", label: "Örnek ses", quality: "medium" },
      { id: "example-other", label: "Diğer örnek ses" },
      { id: "example-adjustable", label: "Ayarlanabilir örnek ses", engine: "supertonic" },
    ],
  },
  pong: { type: "pong" },
};

export const PROTOCOL_EXAMPLES = { clientToCore, devLinkToCore, coreToClient };

/** The exact content of protocol/examples.json (LF line ends). */
export const renderExamples = (): string => `${JSON.stringify(PROTOCOL_EXAMPLES, null, 2)}\n`;
