import { describe, expect, it } from "vitest";
import {
  BACKOFF_MAX_MS,
  CLOSE_PROTOCOL,
  CLOSE_UNAUTHORIZED,
  CoreClient,
  PING_INTERVAL_MS,
  PONG_TIMEOUT_MS,
  WELCOME_TIMEOUT_MS,
  backoffDelay,
  normalizeCoreUrl,
  type CoreClientOptions,
  type CoreProof,
  type SocketLike,
  type StatusEvent,
  type Timers,
} from "./client.ts";
import { parseServerMessage, type ClientMessage, type ServerMessage } from "./types.ts";

// ---------------------------------------------------------------------------
// parseServerMessage

const NOTE = {
  id: "n-fedcba9876543210",
  source: "test",
  urgency: "normal" as const,
  title: "Bilgi",
  body: "",
  createdAt: "2026-11-07T18:00:00.000Z",
  updatedAt: "2026-11-07T18:00:00.000Z",
  readAt: null,
  raised: 1,
};

const VALID: ServerMessage[] = [
  { type: "welcome", protocol: 1, sessionId: "s1", device: "browser" },
  { type: "state", state: "idle" },
  { type: "state", state: "thinking" },
  { type: "state", state: "awaiting_confirm" },
  { type: "transcript", id: "t2", text: "merhaba" },
  { type: "assistant_delta", id: "t1", text: "Mer" },
  { type: "assistant_done", id: "t1", text: "Merhaba" },
  { type: "tool", id: "t1", name: "light.turn_on", status: "started" },
  { type: "tool", id: "t1", name: "light.turn_on", status: "done" },
  { type: "tool", id: "t1", name: "lock.unlock", status: "denied" },
  { type: "tool", id: "t1", name: "x", status: "error" },
  { type: "confirm_request", requestId: "c1", id: "t1", tool: "lock.unlock", summary: "Kapı açılsın mı?", expiresAt: 1 },
  { type: "confirm_resolved", requestId: "c1", approved: true, by: "button" },
  { type: "confirm_resolved", requestId: "c1", approved: false, by: "voice" },
  { type: "confirm_resolved", requestId: "c1", approved: false, by: "timeout" },
  { type: "speech", id: "t1", mime: "audio/wav", data: "UklGRg==" },
  { type: "history", items: [{ id: "h1", role: "user", text: "a", ts: 1 }] },
  { type: "error", code: "unauthorized", message: "" },
  { type: "error", id: "t1", code: "stt_unavailable", message: "down" },
  {
    type: "services",
    items: [
      { name: "whisper-svc", status: "down", checkedAt: 1, detail: "timeout" },
      { name: "tts-svc", status: "ok", checkedAt: 1 },
    ],
  },
  {
    type: "voices",
    id: "v1",
    default: "tr_TR-dfki-medium",
    voices: [
      { id: "tr_TR-dfki-medium", label: "DFKI", quality: "medium" },
      { id: "tr_TR-other", label: "Diğer" },
    ],
  },
  { type: "voices", id: "v2", default: "x", voices: [] },
  { type: "pong" },
  { type: "welcome", protocol: 1, sessionId: "s1", device: "browser", features: ["speech_stream", "memory", "usage_limit"] },
  { type: "welcome", protocol: 1, sessionId: "s1", device: "browser", features: [] },
  { type: "speech_chunk", id: "t1", seq: 0, final: false, mime: "audio/wav", data: "UklGRg==" },
  { type: "speech_chunk", id: "t1", seq: 1, final: false, text: "Salon ışığı açıldı." },
  { type: "speech_chunk", id: "t1", seq: 2, final: true },
  { type: "speech_chunk", id: "t1", seq: 3, final: true, text: "Son cümle." },
  { type: "error", id: "t1", code: "usage_limit", message: "limit", retryAt: 1767340800000 },
  { type: "error", id: "t1", code: "usage_limit", message: "limit" },
  {
    type: "memory",
    id: "m1",
    brief: { chars: 412, budget: 800, entries: [{ id: "m-a1b2c3", text: "Kullanıcının adı Rıdvan." }] },
    topics: [
      {
        topic: "ev",
        title: "Ev ve cihaz adları",
        chars: 96,
        entries: [{ id: "m-7f3a9c", text: "Otomodos = oturma odası", updatedAt: 1767340800000 }],
      },
    ],
    warnings: [{ code: "note_over_budget", topic: "tercihler" }, { code: "memory_full" }],
  },
  { type: "memory", id: "m2", brief: { chars: 0, budget: 800, entries: [] }, topics: [], warnings: [] },
  { type: "welcome", protocol: 1, sessionId: "s1", device: "browser", features: ["memory", "dev"] },
  {
    type: "dev",
    id: "d1",
    items: [
      {
        itemId: "r-lr-3f9a1c2e",
        type: "rule",
        kind: "learned_rule",
        status: "candidate",
        message: "kural önerisi",
        count: 3,
        firstSeen: "2026-11-07T18:00:00.000Z",
        lastSeen: "2026-11-08T07:30:00.000Z",
        rule: {
          tokens: ["<ad>", "yüzde", "<sayi>", "yap"],
          tool: "light__HassLightSet",
          domains: ["light"],
          numberRange: { min: 20, max: 80 },
          observations: 3,
        },
      },
      {
        itemId: "n-turns-1",
        type: "note",
        kind: "wandering",
        status: "open",
        message: "tur dağıldı: çok fazla araç çağrısı",
        count: 2,
        firstSeen: "2026-11-07T18:00:00.000Z",
        lastSeen: "2026-11-07T19:00:00.000Z",
      },
    ],
    open: 2,
    canManage: false,
  },
  { type: "dev", id: "d2", items: [], open: 0, canManage: true },
  {
    type: "dev",
    id: "d3",
    items: [
      {
        itemId: "r-lr-00000001",
        type: "rule",
        kind: "learned_rule",
        status: "active",
        message: "",
        count: 3,
        firstSeen: "2026-11-07T18:00:00.000Z",
        lastSeen: "2026-11-08T07:30:00.000Z",
        rule: {
          tokens: ["<ad>", "aç"],
          tool: "intent__HassTurnOn",
          domains: ["light"],
          observations: 3,
          results: { worked: 1, mixed: 1, failed: 3, unknown: 2 },
          hitRate: 20,
          lowHitRate: true,
        },
      },
    ],
    open: 0,
    canManage: true,
  },
  { type: "dev_count", open: 0 },
  { type: "dev_count", open: 7 },
  { type: "pc", state: "off", since: 1 },
  { type: "pc", state: "no_session", since: 2 },
  { type: "pc", state: "full", since: 3 },
  { type: "pc", state: "dev", since: 4 },
  { type: "dev_link", connected: false },
  { type: "dev_link", connected: true },
  { type: "welcome", protocol: 1, sessionId: "s2", device: "phone", features: ["dev", "notifications"] },
  {
    type: "notifications",
    id: "q1",
    items: [
      {
        id: "n-0123456789abcdef",
        source: "test",
        urgency: "urgent",
        title: "Örnek başlık",
        body: "Örnek gövde",
        createdAt: "2026-11-07T18:00:00.000Z",
        updatedAt: "2026-11-07T18:05:00.000Z",
        readAt: null,
        raised: 2,
      },
      { ...NOTE, readAt: "2026-11-07T19:00:00.000Z" },
    ],
    unread: 1,
  },
  { type: "notifications", id: "q2", items: [], unread: 0 },
  { type: "notification", item: NOTE },
  { type: "notification", item: { ...NOTE, urgency: "urgent" }, speak: true },
  { type: "notification", item: { ...NOTE, urgency: "urgent", spoken: "Örnek cümle." }, speak: true },
  { type: "notification", item: { ...NOTE, source: "ha", urgencyFeedback: false } },
  { type: "notification_removed", notificationId: "n-0123456789abcdef" },
];

describe("parseServerMessage", () => {
  it.each(VALID.map((m) => [m.type, m] as const))("accepts %s", (_type, msg) => {
    expect(parseServerMessage(JSON.stringify(msg))).toEqual(msg);
  });

  it.each([
    ["not json", "{"],
    ["array", "[]"],
    ["no type", "{}"],
    ["unknown type", '{"type":"future_thing"}'],
    ["bad state", '{"type":"state","state":"speaking"}'],
    ["delta without id", '{"type":"assistant_delta","text":"x"}'],
    ["bad tool status", '{"type":"tool","id":"t","name":"n","status":"maybe"}'],
    ["confirm without expiresAt", '{"type":"confirm_request","requestId":"c","id":"t","tool":"x","summary":"s"}'],
    ["resolved bad by", '{"type":"confirm_resolved","requestId":"c","approved":true,"by":"magic"}'],
    ["history not array", '{"type":"history","items":{}}'],
    ["error id not string", '{"type":"error","id":5,"code":"x"}'],
    ["services not array", '{"type":"services","items":{}}'],
    ["voices without id", '{"type":"voices","default":"a","voices":[]}'],
    ["voices without default", '{"type":"voices","id":"v","voices":[]}'],
    ["voices not array", '{"type":"voices","id":"v","default":"a","voices":{}}'],
    ["chunk without id", '{"type":"speech_chunk","seq":0,"final":false,"text":"a"}'],
    ["chunk without seq", '{"type":"speech_chunk","id":"t","final":false,"text":"a"}'],
    ["chunk negative seq", '{"type":"speech_chunk","id":"t","seq":-1,"final":false,"text":"a"}'],
    ["chunk fractional seq", '{"type":"speech_chunk","id":"t","seq":1.5,"final":false,"text":"a"}'],
    ["chunk without final", '{"type":"speech_chunk","id":"t","seq":0,"text":"a"}'],
    ["chunk final not boolean", '{"type":"speech_chunk","id":"t","seq":0,"final":"yes","text":"a"}'],
    ["chunk data without mime", '{"type":"speech_chunk","id":"t","seq":0,"final":false,"data":"AAAA"}'],
    ["chunk data not string", '{"type":"speech_chunk","id":"t","seq":0,"final":false,"mime":"audio/wav","data":5}'],
    ["chunk text not string", '{"type":"speech_chunk","id":"t","seq":0,"final":false,"text":{}}'],
    ["memory without id", '{"type":"memory","brief":{"chars":0,"budget":1,"entries":[]},"topics":[],"warnings":[]}'],
    ["memory without brief", '{"type":"memory","id":"m","topics":[],"warnings":[]}'],
    ["memory brief without budget", '{"type":"memory","id":"m","brief":{"chars":0,"entries":[]}}'],
    ["memory brief entries not array", '{"type":"memory","id":"m","brief":{"chars":0,"budget":1,"entries":{}}}'],
    ["dev without id", '{"type":"dev","items":[],"open":0,"canManage":false}'],
    ["dev without items", '{"type":"dev","id":"d","open":0,"canManage":false}'],
    ["dev items not array", '{"type":"dev","id":"d","items":{},"open":0,"canManage":false}'],
    ["dev without open", '{"type":"dev","id":"d","items":[],"canManage":false}'],
    ["dev negative open", '{"type":"dev","id":"d","items":[],"open":-1,"canManage":false}'],
    ["dev fractional open", '{"type":"dev","id":"d","items":[],"open":1.5,"canManage":false}'],
    ["dev canManage not boolean", '{"type":"dev","id":"d","items":[],"open":0,"canManage":"yes"}'],
    ["dev without canManage", '{"type":"dev","id":"d","items":[],"open":0}'],
    ["dev_count without open", '{"type":"dev_count"}'],
    ["pc without state", '{"type":"pc","since":1}'],
    ["pc state not a string", '{"type":"pc","state":1,"since":1}'],
    ["pc without since", '{"type":"pc","state":"full"}'],
    ["pc since not a number", '{"type":"pc","state":"full","since":"1"}'],
    ["dev_link without connected", '{"type":"dev_link"}'],
    ["dev_link connected not a boolean", '{"type":"dev_link","connected":"false"}'],
    ["dev_count open not a count", '{"type":"dev_count","open":"3"}'],
    ["dev_count negative", '{"type":"dev_count","open":-2}'],
    ["notifications without id", '{"type":"notifications","items":[],"unread":0}'],
    ["notifications without items", '{"type":"notifications","id":"q","unread":0}'],
    ["notifications items not array", '{"type":"notifications","id":"q","items":{},"unread":0}'],
    ["notifications without unread", '{"type":"notifications","id":"q","items":[]}'],
    ["notifications negative unread", '{"type":"notifications","id":"q","items":[],"unread":-1}'],
    ["notifications fractional unread", '{"type":"notifications","id":"q","items":[],"unread":0.5}'],
    ["notification without item", '{"type":"notification"}'],
    ["notification item not object", '{"type":"notification","item":"n-1"}'],
    ["notification item without id", '{"type":"notification","item":{"source":"test","urgency":"normal","title":"t","body":"","createdAt":"a","updatedAt":"a","readAt":null,"raised":1}}'],
    ["notification item readAt number", '{"type":"notification","item":{"id":"n","source":"test","urgency":"normal","title":"t","body":"","createdAt":"a","updatedAt":"a","readAt":5,"raised":1}}'],
    ["notification_removed without id", '{"type":"notification_removed"}'],
    ["notification_removed empty id", '{"type":"notification_removed","notificationId":""}'],
    ["notification_removed id not string", '{"type":"notification_removed","notificationId":7}'],
  ])("rejects %s", (_name, raw) => {
    expect(parseServerMessage(raw)).toBeNull();
  });

  it("drops malformed history items but keeps valid ones", () => {
    const msg = parseServerMessage(
      JSON.stringify({ type: "history", items: [{ id: "a", role: "user", text: "x", ts: 1 }, { id: "b", role: "bot" }] }),
    );
    expect(msg).toEqual({ type: "history", items: [{ id: "a", role: "user", text: "x", ts: 1 }] });
  });

  it("services: drops malformed items, maps unknown status to down, cuts long text", () => {
    const msg = parseServerMessage(
      JSON.stringify({
        type: "services",
        items: [
          { name: "a", status: "ok", checkedAt: 1, extra: "dropped" },
          { name: "b", status: "rebooting", checkedAt: 2 },
          { name: "c", status: "ok" },
          { name: "d", status: "down", checkedAt: 3, detail: 5 },
          { name: "e", status: "down", checkedAt: 4, detail: "x".repeat(200) },
        ],
      }),
    );
    expect(msg).toEqual({
      type: "services",
      items: [
        { name: "a", status: "ok", checkedAt: 1 },
        { name: "b", status: "down", checkedAt: 2 },
        { name: "e", status: "down", checkedAt: 4, detail: "x".repeat(64) },
      ],
    });
  });
});

describe("parseServerMessage voices", () => {
  it("drops malformed voices, falls back to the id as label, drops duplicates and cuts long text", () => {
    const msg = parseServerMessage(
      JSON.stringify({
        type: "voices",
        id: "v1",
        default: "a",
        voices: [
          { id: "a", label: "  A ses  ", quality: "medium", extra: 1 },
          { id: "b" },
          { id: "c", label: "", quality: 3 },
          { label: "no id" },
          { id: "" },
          "x",
          { id: "a", label: "duplicate" },
          { id: "d", label: "L".repeat(200) },
          { id: "e", label: "E", engine: "supertonic" },
          { id: "f", label: "F", engine: "other" },
        ],
      }),
    );
    expect(msg).toEqual({
      type: "voices",
      id: "v1",
      default: "a",
      voices: [
        { id: "a", label: "A ses", quality: "medium" },
        { id: "b", label: "b" },
        { id: "c", label: "c" },
        { id: "d", label: "L".repeat(80) },
        { id: "e", label: "E", engine: "supertonic" },
        { id: "f", label: "F" },
      ],
    });
  });
});

describe("parseServerMessage protocol additions (speech_stream, memory, usage_limit)", () => {
  it("dev: keeps known fields only, drops malformed items; a rule item needs a valid rule", () => {
    const base = {
      kind: "tool_error",
      status: "open",
      message: "araç hata döndürdü",
      count: 1,
      firstSeen: "2026-11-07T18:00:00.000Z",
      lastSeen: "2026-11-07T18:00:00.000Z",
    };
    const rule = { tokens: ["<ad>", "aç"], tool: "light__HassTurnOn", domains: ["light"], observations: 3 };
    const msg = parseServerMessage(
      JSON.stringify({
        type: "dev",
        id: "d1",
        open: 1,
        canManage: true,
        extra: "dropped",
        items: [
          { ...base, itemId: "n-1", type: "note", extra: 1, rule: "ignored on notes" },
          { ...base, itemId: "r-1", type: "rule", status: "candidate", rule: { ...rule, extra: true } },
          { ...base, itemId: "r-2", type: "rule" },
          { ...base, itemId: "r-3", type: "rule", rule: { ...rule, tokens: [] } },
          { ...base, itemId: "r-4", type: "rule", rule: { ...rule, domains: [1] } },
          { ...base, itemId: "r-5", type: "rule", rule: { ...rule, numberRange: { min: 1 } } },
          { ...base, itemId: "r-6", type: "rule", rule: { ...rule, observations: -1 } },
          { ...base, itemId: "r-7", type: "rule", rule: { ...rule, results: { worked: 1 }, hitRate: 20, lowHitRate: true } },
          { ...base, itemId: "", type: "note" },
          { ...base, itemId: "n-2", type: "other" },
          { ...base, itemId: "n-3", type: "note", count: "1" },
          { ...base, itemId: "n-4", type: "note", message: 5 },
          { ...base, itemId: "n-5", type: "note", lastSeen: undefined },
          "junk",
        ],
      }),
    );
    expect(msg).toEqual({
      type: "dev",
      id: "d1",
      open: 1,
      canManage: true,
      items: [
        { ...base, itemId: "n-1", type: "note" },
        { ...base, itemId: "r-1", type: "rule", status: "candidate", rule },
        // Malformed results (T75) are dropped with the rate; the rule stays.
        { ...base, itemId: "r-7", type: "rule", rule },
      ],
    });
    // Unknown statuses and kinds pass through (shown as-is).
    expect(
      parseServerMessage(
        JSON.stringify({ type: "dev", id: "d", open: 0, canManage: false, items: [{ ...base, itemId: "n", type: "note", kind: "future", status: "later" }] }),
      ),
    ).toEqual({ type: "dev", id: "d", open: 0, canManage: false, items: [{ ...base, itemId: "n", type: "note", kind: "future", status: "later" }] });
    expect(parseServerMessage(JSON.stringify({ type: "dev_count", open: 3, extra: 1 }))).toEqual({ type: "dev_count", open: 3 });
  });

  it("dev: a note's commands (T69) are optional; malformed entries are dropped, the item kept; at most 3", () => {
    const base = { kind: "wandering", status: "open", message: "m", count: 1, firstSeen: "2026-12-10T20:00:00.000Z", lastSeen: "2026-12-10T20:00:00.000Z" };
    const c = (text: string) => ({ text, at: "2026-12-10T20:00:00.000Z" });
    const msg = parseServerMessage(
      JSON.stringify({
        type: "dev",
        id: "d",
        open: 0,
        canManage: false,
        items: [
          { ...base, itemId: "n-1", type: "note", commands: [c("salonu aç"), { text: 5, at: "x" }, { text: "zamansız" }, { text: "boş tarih", at: "" }, { text: "kötü tarih", at: "dün" }, null, { ...c(""), extra: 1 }, c("iki"), c("üç"), c("dört")] },
          { ...base, itemId: "n-2", type: "note", commands: "salonu aç" },
          { ...base, itemId: "n-3", type: "note", commands: [{ text: 1 }] },
          { ...base, itemId: "n-4", type: "note" },
          { ...base, itemId: "r-1", type: "rule", rule: { tokens: ["<ad>"], tool: "t", domains: [], observations: 1 }, commands: [c("kurala değil")] },
        ],
      }),
    );
    expect(msg).toEqual({
      type: "dev",
      id: "d",
      open: 0,
      canManage: false,
      items: [
        { ...base, itemId: "n-1", type: "note", commands: [c("salonu aç"), c("iki"), c("üç")] },
        { ...base, itemId: "n-2", type: "note" },
        { ...base, itemId: "n-3", type: "note" },
        { ...base, itemId: "n-4", type: "note" },
        { ...base, itemId: "r-1", type: "rule", rule: { tokens: ["<ad>"], tool: "t", domains: [], observations: 1 } },
      ],
    });
  });

  it("dev: misunderstood fields (T28.3) are parsed; unknown or malformed values dropped, the item kept; ignored on other items", () => {
    const base = { type: "note", kind: "misunderstood", status: "open", message: "m", count: 1, firstSeen: "2026-12-10T20:00:00.000Z", lastSeen: "2026-12-10T20:00:00.000Z" };
    const msg = parseServerMessage(
      JSON.stringify({
        type: "dev",
        id: "d",
        open: 0,
        canManage: false,
        items: [
          { ...base, itemId: "m-1", input: "voice", cause: "stt", tier: 0, route: "lights_on" },
          { ...base, itemId: "m-2", input: "text", cause: "understanding", tier: 3 },
          { ...base, itemId: "m-3", input: "gesture", cause: "mishear", tier: 4, route: "" },
          { ...base, itemId: "m-4", input: 1, cause: null, tier: 1.5, route: "x".repeat(129) },
          { ...base, itemId: "m-5", cause: "unknown", tier: -1, route: 5 },
          { ...base, itemId: "w-1", kind: "wandering", input: "voice", cause: "stt", tier: 1, route: "r" },
        ],
      }),
    );
    expect(msg).toEqual({
      type: "dev",
      id: "d",
      open: 0,
      canManage: false,
      items: [
        { ...base, itemId: "m-1", input: "voice", cause: "stt", tier: 0, route: "lights_on" },
        { ...base, itemId: "m-2", input: "text", cause: "understanding", tier: 3 },
        { ...base, itemId: "m-3" },
        { ...base, itemId: "m-4" },
        { ...base, itemId: "m-5", cause: "unknown" },
        { ...base, itemId: "w-1", kind: "wandering" },
      ],
    });
  });

  it("dev_action takes the T28.3 cause actions", () => {
    const a: ClientMessage = { type: "dev_action", id: "x", itemId: "m-1", action: "cause_stt" };
    const b: ClientMessage = { type: "dev_action", id: "y", itemId: "m-1", action: "cause_understanding" };
    expect([a.type, b.type]).toEqual(["dev_action", "dev_action"]);
  });

  it("dev: a note's tool changes (T27) are optional; non-string names dropped; an empty or malformed list dropped, the item kept", () => {
    const base = { kind: "tool_changes", status: "open", message: "m", count: 1, firstSeen: "2026-12-10T20:00:00.000Z", lastSeen: "2026-12-10T20:00:00.000Z" };
    const msg = parseServerMessage(
      JSON.stringify({
        type: "dev",
        id: "d",
        open: 0,
        canManage: false,
        items: [
          { ...base, itemId: "t-1", type: "note", changes: { added: ["a", 5, "", null, "b"], removed: ["c"], extra: 1 } },
          { ...base, itemId: "t-2", type: "note", changes: { added: "a" } },
          { ...base, itemId: "t-3", type: "note", changes: { added: [], removed: [] } },
          { ...base, itemId: "t-4", type: "note", changes: ["a"] },
          { ...base, itemId: "r-1", type: "rule", rule: { tokens: ["<ad>"], tool: "t", domains: [], observations: 1 }, changes: { added: ["a"] } },
        ],
      }),
    );
    expect(msg).toEqual({
      type: "dev",
      id: "d",
      open: 0,
      canManage: false,
      items: [
        { ...base, itemId: "t-1", type: "note", changes: { added: ["a", "b"], removed: ["c"] } },
        { ...base, itemId: "t-2", type: "note" },
        { ...base, itemId: "t-3", type: "note" },
        { ...base, itemId: "t-4", type: "note" },
        { ...base, itemId: "r-1", type: "rule", rule: { tokens: ["<ad>"], tool: "t", domains: [], observations: 1 } },
      ],
    });
  });

  it("notifications: keeps known fields only (no key), drops malformed items; unknown urgency reads as normal; speak only when true", () => {
    const msg = parseServerMessage(
      JSON.stringify({
        type: "notifications",
        id: "q1",
        unread: 2,
        extra: "dropped",
        items: [
          { ...NOTE, key: "k-1", extra: 1 },
          { ...NOTE, id: "n-2", urgency: "critical" },
          { ...NOTE, id: "n-3", urgency: 5 },
          { ...NOTE, id: "" },
          { ...NOTE, id: "n-4", title: 7 },
          { ...NOTE, id: "n-5", body: undefined },
          { ...NOTE, id: "n-6", raised: -1 },
          { ...NOTE, id: "n-7", readAt: undefined },
          { ...NOTE, id: "n-8", createdAt: null },
          "junk",
        ],
      }),
    );
    expect(msg).toEqual({ type: "notifications", id: "q1", unread: 2, items: [NOTE, { ...NOTE, id: "n-2" }] });
    for (const speak of [false, "true", 1, null]) {
      const m = parseServerMessage(JSON.stringify({ type: "notification", item: NOTE, speak }));
      expect(m).toEqual({ type: "notification", item: NOTE });
      expect(m && "speak" in m).toBe(false);
    }
    expect(parseServerMessage(JSON.stringify({ type: "notification", item: { ...NOTE, urgency: "urgent", key: "k" }, speak: true }))).toEqual({
      type: "notification",
      item: { ...NOTE, urgency: "urgent" },
      speak: true,
    });
    expect(parseServerMessage(JSON.stringify({ type: "notification", item: { ...NOTE, title: 1 } }))).toBeNull();
    expect(parseServerMessage(JSON.stringify({ type: "notification_removed", notificationId: "n-1", extra: 1 }))).toEqual({
      type: "notification_removed",
      notificationId: "n-1",
    });
  });

  it("welcome (T12.3): keeps a string version and the string warnings, drops malformed ones", () => {
    expect(
      parseServerMessage(
        JSON.stringify({ type: "welcome", protocol: 1, sessionId: "s", device: "d", version: "0.2.61", warnings: ["version_base", 3, "x"] }),
      ),
    ).toEqual({ type: "welcome", protocol: 1, sessionId: "s", device: "d", version: "0.2.61", warnings: ["version_base", "x"] });
    const bad = parseServerMessage(
      JSON.stringify({ type: "welcome", protocol: 1, sessionId: "s", device: "d", version: 2, warnings: "version_base" }),
    );
    expect(bad).toEqual({ type: "welcome", protocol: 1, sessionId: "s", device: "d" });
  });

  it("welcome: keeps only string features, ignores a malformed features field and unknown fields", () => {
    expect(
      parseServerMessage(
        JSON.stringify({ type: "welcome", protocol: 1, sessionId: "s", device: "d", features: ["speech_stream", 5, null, "x"] }),
      ),
    ).toEqual({ type: "welcome", protocol: 1, sessionId: "s", device: "d", features: ["speech_stream", "x"] });
    const noFeatures = parseServerMessage(
      JSON.stringify({ type: "welcome", protocol: 1, sessionId: "s", device: "d", features: "speech_stream" }),
    );
    expect(noFeatures).toEqual({ type: "welcome", protocol: 1, sessionId: "s", device: "d" });
    expect(noFeatures && "features" in noFeatures).toBe(false);
    // An old Core's welcome is unchanged.
    expect(parseServerMessage(JSON.stringify({ type: "welcome", protocol: 1, sessionId: "s", device: "d" }))).toEqual({
      type: "welcome",
      protocol: 1,
      sessionId: "s",
      device: "d",
    });
  });

  it("pc (T13.4): an unknown state reads as off; unknown fields are dropped", () => {
    expect(parseServerMessage('{"type":"pc","state":"sleeping","since":5,"x":1}')).toEqual({ type: "pc", state: "off", since: 5 });
  });

  it("error: a malformed retryAt is dropped, the error still counts", () => {
    for (const retryAt of ["soon", null, Number.NaN]) {
      const msg = parseServerMessage(JSON.stringify({ type: "error", id: "t1", code: "usage_limit", retryAt }));
      expect(msg).toEqual({ type: "error", id: "t1", code: "usage_limit", message: "" });
      expect(msg && "retryAt" in msg).toBe(false);
    }
  });

  it("speech_chunk: keeps only known fields; empty payload strings count as absent", () => {
    expect(
      parseServerMessage(
        JSON.stringify({ type: "speech_chunk", id: "t1", seq: 0, final: false, mime: "audio/wav", data: "AAAA", extra: 1 }),
      ),
    ).toEqual({ type: "speech_chunk", id: "t1", seq: 0, final: false, mime: "audio/wav", data: "AAAA" });
    expect(
      parseServerMessage(JSON.stringify({ type: "speech_chunk", id: "t1", seq: 4, final: true, data: "", text: "" })),
    ).toEqual({ type: "speech_chunk", id: "t1", seq: 4, final: true });
    // A mime without data is ignored (nothing to play).
    expect(
      parseServerMessage(JSON.stringify({ type: "speech_chunk", id: "t1", seq: 1, final: false, mime: "audio/wav" })),
    ).toEqual({ type: "speech_chunk", id: "t1", seq: 1, final: false });
  });

  it("memory: drops malformed entries, topics and warnings; missing lists are empty; title falls back to the topic", () => {
    const msg = parseServerMessage(
      JSON.stringify({
        type: "memory",
        id: "m1",
        extra: true,
        brief: {
          chars: 10,
          budget: 800,
          entries: [{ id: "a", text: "x", updatedAt: "yesterday", extra: 1 }, { id: "", text: "y" }, { text: "z" }, "w"],
        },
        topics: [
          { topic: "ev", chars: 3, entries: [{ id: "b", text: "t", updatedAt: 5 }] },
          { topic: "bad", chars: 1, entries: "no" },
          { title: "no topic", chars: 1, entries: [] },
          { topic: "nochars", entries: [] },
        ],
        warnings: [{ code: "note_full", topic: "ev" }, { code: "memory_full", topic: 3 }, { topic: "x" }],
      }),
    );
    expect(msg).toEqual({
      type: "memory",
      id: "m1",
      brief: { chars: 10, budget: 800, entries: [{ id: "a", text: "x" }] },
      topics: [{ topic: "ev", title: "ev", chars: 3, entries: [{ id: "b", text: "t", updatedAt: 5 }] }],
      warnings: [{ code: "note_full", topic: "ev" }, { code: "memory_full" }],
    });
    expect(
      parseServerMessage(JSON.stringify({ type: "memory", id: "m2", brief: { chars: 0, budget: 800, entries: [] } })),
    ).toEqual({ type: "memory", id: "m2", brief: { chars: 0, budget: 800, entries: [] }, topics: [], warnings: [] });
  });
});

// ---------------------------------------------------------------------------
// normalizeCoreUrl / backoff

describe("normalizeCoreUrl", () => {
  it.each([
    ["localhost:8700", "ws://localhost:8700/ws"],
    ["ws://localhost:8700/ws", "ws://localhost:8700/ws"],
    ["  ws://localhost:8700  ", "ws://localhost:8700/ws"],
    ["http://localhost:8700", "ws://localhost:8700/ws"],
    ["https://core.example/ws", "wss://core.example/ws"],
    ["wss://core.example/custom", "wss://core.example/custom"],
  ])("%s -> %s", (input, out) => {
    expect(normalizeCoreUrl(input)).toBe(out);
  });

  it.each(["", "   ", "ftp://x", "ws://user:pw@host/ws", "ws://"])("rejects %j", (input) => {
    expect(normalizeCoreUrl(input)).toBeNull();
  });
});

describe("backoffDelay", () => {
  it("grows exponentially, is capped and jittered", () => {
    expect(backoffDelay(1, () => 1)).toBe(1000);
    expect(backoffDelay(2, () => 1)).toBe(2000);
    expect(backoffDelay(3, () => 0)).toBe(2000);
    expect(backoffDelay(50, () => 1)).toBe(BACKOFF_MAX_MS);
  });
});

// ---------------------------------------------------------------------------
// CoreClient with a fake socket and manual timers

class FakeSocket implements SocketLike {
  readyState = 0;
  sent: unknown[] = [];
  closed: { code?: number } | null = null;
  onopen: SocketLike["onopen"] = null;
  onmessage: SocketLike["onmessage"] = null;
  onclose: SocketLike["onclose"] = null;
  onerror: SocketLike["onerror"] = null;
  constructor(readonly url: string) {}
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close(code?: number) {
    this.closed = { code };
    this.readyState = 3;
  }
  // test helpers
  open() {
    this.readyState = 1;
    this.onopen?.({});
  }
  receive(msg: unknown) {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }
  serverClose(code: number) {
    this.readyState = 3;
    this.onclose?.({ code });
  }
}

class ManualTimers implements Timers {
  now = 0;
  private seq = 0;
  private tasks = new Map<number, { at: number; fn: () => void; every?: number }>();
  setTimeout = (fn: () => void, ms: number) => {
    const id = ++this.seq;
    this.tasks.set(id, { at: this.now + ms, fn });
    return id;
  };
  setInterval = (fn: () => void, ms: number) => {
    const id = ++this.seq;
    this.tasks.set(id, { at: this.now + ms, fn, every: ms });
    return id;
  };
  clearTimeout = (h: unknown) => void this.tasks.delete(h as number);
  clearInterval = (h: unknown) => void this.tasks.delete(h as number);
  advance(ms: number) {
    const end = this.now + ms;
    for (;;) {
      const due = [...this.tasks.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      const [id, task] = due;
      this.now = task.at;
      if (task.every) task.at += task.every;
      else this.tasks.delete(id);
      task.fn();
    }
    this.now = end;
  }
  get pending() {
    return this.tasks.size;
  }
}

function setup(extra: Partial<CoreClientOptions> = {}) {
  const sockets: FakeSocket[] = [];
  const statuses: StatusEvent[] = [];
  const messages: ServerMessage[] = [];
  const timers = new ManualTimers();
  const client = new CoreClient({
    url: "ws://localhost:8700/ws",
    token: "secret",
    client: "web",
    clientVersion: "0.0.0",
    onMessage: (m) => messages.push(m),
    onStatus: (s) => statuses.push(s),
    createSocket: (url) => {
      const s = new FakeSocket(url);
      sockets.push(s);
      return s;
    },
    timers,
    random: () => 1,
    ...extra,
  });
  const last = () => sockets[sockets.length - 1];
  const status = () => statuses[statuses.length - 1]?.status;
  return { client, sockets, statuses, messages, timers, last, status };
}

describe("CoreClient", () => {
  it("sends hello with the token as the first frame and becomes connected on welcome", () => {
    const t = setup();
    t.client.start();
    expect(t.status()).toBe("connecting");
    expect(t.last().url).toBe("ws://localhost:8700/ws");
    t.last().open();
    expect(t.last().sent[0]).toEqual({ type: "hello", protocol: 1, token: "secret", client: "web", clientVersion: "0.0.0" });
    expect(t.status()).toBe("authenticating");
    t.last().receive({ type: "welcome", protocol: 1, sessionId: "s", device: "browser" });
    expect(t.status()).toBe("connected");
    expect(t.messages[0].type).toBe("welcome");
  });

  it("pageStart (T88.2): with every hello until the first welcome, not on a reconnect of the same page", () => {
    const t = setup({ pageStart: "cold" });
    const hello = () => t.last().sent[0] as { pageStart?: string };
    t.client.start();
    t.last().open();
    expect(hello().pageStart).toBe("cold");
    t.last().serverClose(1006);
    t.timers.advance(BACKOFF_MAX_MS);
    t.last().open();
    expect(hello().pageStart).toBe("cold");
    t.last().receive({ type: "welcome", protocol: 1, sessionId: "s", device: "browser" });
    t.last().serverClose(1006);
    t.timers.advance(BACKOFF_MAX_MS);
    t.last().open();
    expect(hello().pageStart).toBeUndefined();
  });

  it("does not put the token in the URL", () => {
    const t = setup();
    t.client.start();
    expect(t.last().url).not.toContain("secret");
  });

  it("refuses to send before welcome", () => {
    const t = setup();
    t.client.start();
    t.last().open();
    expect(t.client.send({ type: "ping" })).toBe(false);
    expect(t.last().sent).toHaveLength(1); // only hello
  });

  it("stops on 4401 / unauthorized without reconnecting", () => {
    const t = setup();
    t.client.start();
    t.last().open();
    t.last().receive({ type: "error", code: "unauthorized" });
    t.last().serverClose(CLOSE_UNAUTHORIZED);
    expect(t.status()).toBe("unauthorized");
    t.timers.advance(60_000);
    expect(t.sockets).toHaveLength(1);
  });

  it("stops on 4400 (unsupported protocol) without reconnecting", () => {
    const t = setup();
    t.client.start();
    t.last().open();
    t.last().receive({ type: "error", code: "bad_request", message: "unsupported protocol" });
    t.last().serverClose(CLOSE_PROTOCOL);
    expect(t.status()).toBe("incompatible");
    t.timers.advance(60_000);
    expect(t.sockets).toHaveLength(1);
  });

  it("treats a bare 4401 close as unauthorized", () => {
    const t = setup();
    t.client.start();
    t.last().open();
    t.last().serverClose(CLOSE_UNAUTHORIZED);
    expect(t.status()).toBe("unauthorized");
  });

  it("reconnects with backoff after an unexpected close", () => {
    const t = setup();
    t.client.start();
    t.last().open();
    t.last().receive({ type: "welcome", protocol: 1, sessionId: "s", device: "browser" });
    t.last().serverClose(1006);
    expect(t.status()).toBe("reconnecting");
    expect(t.statuses[t.statuses.length - 1].retryInMs).toBe(1000);
    t.timers.advance(999);
    expect(t.sockets).toHaveLength(1);
    t.timers.advance(1);
    expect(t.sockets).toHaveLength(2);
    // second failure doubles the delay
    t.last().serverClose(1006);
    expect(t.statuses[t.statuses.length - 1].retryInMs).toBe(2000);
  });

  it("reconnectNow skips the remaining delay", () => {
    const t = setup();
    t.client.start();
    t.last().serverClose(1006);
    t.client.reconnectNow();
    expect(t.sockets).toHaveLength(2);
  });

  it("reconnectNow(true) (the Core was just reached): one new socket instead of a waiting or hanging attempt", () => {
    const t = setup();
    t.client.start();
    for (let i = 0; i < 6; i++) {
      t.last().serverClose(1006);
      if (i < 5) t.timers.advance(BACKOFF_MAX_MS);
    }
    const waiting = t.sockets.length;
    expect(t.statuses[t.statuses.length - 1].retryInMs).toBe(30_000);
    t.client.reconnectNow(true);
    expect(t.sockets).toHaveLength(waiting + 1);
    // The old timer is gone: no second attempt beside it.
    t.timers.advance(BACKOFF_MAX_MS);
    expect(t.sockets).toHaveLength(waiting + 1);
    // Still opening: dropped for a new one; its late events change nothing.
    const hanging = t.last();
    t.client.reconnectNow();
    expect(t.last()).toBe(hanging);
    t.client.reconnectNow(true);
    expect(t.sockets).toHaveLength(waiting + 2);
    expect(hanging.closed).not.toBeNull();
    t.last().open();
    // Open (hello sent) or connected: left alone.
    t.client.reconnectNow(true);
    t.last().receive({ type: "welcome", protocol: 1, sessionId: "s", device: "browser" });
    t.client.reconnectNow(true);
    expect(t.sockets).toHaveLength(waiting + 2);
    expect(t.last().closed).toBeNull();
    expect(t.status()).toBe("connected");
    t.client.stop();
    t.client.reconnectNow(true);
    expect(t.sockets).toHaveLength(waiting + 2);
  });

  it("closes a socket that never sends welcome", () => {
    const t = setup();
    t.client.start();
    t.last().open();
    t.timers.advance(WELCOME_TIMEOUT_MS);
    expect(t.last().closed).not.toBeNull();
  });

  it("pings while connected and drops a connection that stops answering", () => {
    const t = setup();
    t.client.start();
    t.last().open();
    t.last().receive({ type: "welcome", protocol: 1, sessionId: "s", device: "browser" });
    t.timers.advance(PING_INTERVAL_MS);
    expect(t.last().sent[t.last().sent.length - 1]).toEqual({ type: "ping" });
    t.last().receive({ type: "pong" });
    expect(t.messages.some((m) => m.type === "pong")).toBe(false);
    t.timers.advance(PONG_TIMEOUT_MS);
    expect(t.last().closed).toBeNull();
    t.timers.advance(PING_INTERVAL_MS - PONG_TIMEOUT_MS + PONG_TIMEOUT_MS);
    expect(t.last().closed?.code).toBe(4000);
  });

  it("stop() closes the socket and clears every timer", () => {
    const t = setup();
    t.client.start();
    t.last().open();
    t.last().receive({ type: "welcome", protocol: 1, sessionId: "s", device: "browser" });
    t.client.stop();
    expect(t.status()).toBe("closed");
    expect(t.last().closed?.code).toBe(1000);
    expect(t.timers.pending).toBe(0);
  });

  it("ignores frames from a replaced socket", () => {
    const t = setup();
    t.client.start();
    const first = t.last();
    first.serverClose(1006);
    t.client.reconnectNow();
    first.receive({ type: "state", state: "thinking" });
    expect(t.messages).toHaveLength(0);
  });
});

describe("CoreClient: the Core's proof before a plain address (T104, docs/22)", () => {
  const LAN = "ws://10.0.0.2:8700/ws";
  function proving(url = LAN) {
    const asked: string[] = [];
    const answers: { resolve: (p: CoreProof) => void; reject: (e: Error) => void }[] = [];
    const prove = (u: string) => {
      asked.push(u);
      return new Promise<CoreProof>((resolve, reject) => answers.push({ resolve, reject }));
    };
    const t = setup({ url, prove });
    const settled = () => new Promise<void>((r) => setTimeout(r, 0));
    return {
      ...t,
      asked,
      answer: async (proof: CoreProof, n = answers.length - 1) => {
        answers[n].resolve(proof);
        await settled();
      },
      fail: async () => {
        answers[answers.length - 1].reject(new Error("bridge"));
        await settled();
      },
    };
  }

  it("opens the socket only once proven, and asks again before every reconnect", async () => {
    const t = proving();
    t.client.start();
    expect([t.status(), t.asked, t.sockets.length]).toEqual(["connecting", [LAN], 0]);
    await t.answer("proven");
    expect(t.sockets).toHaveLength(1);
    t.last().open();
    t.last().receive({ type: "welcome", protocol: 1, sessionId: "s", device: "phone" });
    expect(t.status()).toBe("connected");
    t.last().serverClose(1006);
    t.timers.advance(BACKOFF_MAX_MS);
    expect([t.asked.length, t.sockets.length]).toEqual([2, 1]);
    await t.answer("proven");
    expect(t.sockets).toHaveLength(2);
  });

  it("unauthorized stops like a refused hello; no socket", async () => {
    const t = proving();
    t.client.start();
    await t.answer("unauthorized");
    expect(t.status()).toBe("unauthorized");
    t.timers.advance(BACKOFF_MAX_MS);
    t.client.reconnectNow(true);
    expect([t.asked.length, t.sockets.length, t.timers.pending]).toEqual([1, 0, 0]);
  });

  it("unreachable and a failed check wait like a failed connect; no socket", async () => {
    const t = proving();
    t.client.start();
    await t.answer("unreachable");
    expect(t.statuses[t.statuses.length - 1]).toMatchObject({ status: "reconnecting", attempt: 1 });
    t.timers.advance(BACKOFF_MAX_MS);
    await t.fail();
    expect(t.statuses[t.statuses.length - 1]).toMatchObject({ status: "reconnecting", attempt: 2 });
    expect([t.asked.length, t.sockets.length]).toEqual([2, 0]);
  });

  it("stop() during the check: a late answer opens nothing, also after a new start()", async () => {
    const t = proving();
    t.client.start();
    t.client.stop();
    await t.answer("proven");
    expect([t.status(), t.sockets.length]).toEqual(["closed", 0]);
    t.client.start();
    t.client.stop();
    t.client.start();
    await t.answer("proven", 1);
    expect(t.sockets).toHaveLength(0);
    await t.answer("proven", 2);
    expect(t.sockets).toHaveLength(1);
  });

  it("reconnectNow during the check: only restartOpening asks anew, and there is one socket", async () => {
    const t = proving();
    t.client.start();
    t.client.reconnectNow();
    expect(t.asked).toHaveLength(1);
    t.client.reconnectNow(true);
    expect(t.asked).toHaveLength(2);
    await t.answer("unreachable", 0);
    expect(t.status()).toBe("connecting");
    await t.answer("proven", 1);
    expect(t.sockets).toHaveLength(1);
  });

  it("TLS is not asked", () => {
    const t = proving("wss://box.example.ts.net/ws");
    t.client.start();
    expect([t.asked.length, t.sockets.length]).toEqual([0, 1]);
  });
});

describe("game mode (T91, feature pc_game_mode)", () => {
  const parse = (o: unknown) => parseServerMessage(JSON.stringify(o));
  it("pc.gameMode counts only when true; an older Core sends none", () => {
    expect(parse({ type: "pc", state: "full", since: 1, gameMode: true })).toEqual({ type: "pc", state: "full", since: 1, gameMode: true });
    for (const gameMode of [false, "true", 1, undefined]) {
      expect(parse({ type: "pc", state: "full", since: 1, gameMode })).toEqual({ type: "pc", state: "full", since: 1 });
    }
  });
  it("pc_game_mode_result needs id and ok; a malformed message is empty", () => {
    expect(parse({ type: "pc_game_mode_result", id: "g1", ok: true, message: "Tamam.", extra: 1 })).toEqual({
      type: "pc_game_mode_result",
      id: "g1",
      ok: true,
      message: "Tamam.",
    });
    expect(parse({ type: "pc_game_mode_result", id: "g1", ok: false })).toEqual({ type: "pc_game_mode_result", id: "g1", ok: false, message: "" });
    expect(parse({ type: "pc_game_mode_result", ok: true, message: "x" })).toBeNull();
    expect(parse({ type: "pc_game_mode_result", id: "g1", message: "x" })).toBeNull();
  });
});

describe("parseServerMessage: pc_wake_result (T65.1/T65.2, feature pc_wake)", () => {
  const parse = (o: object) => parseServerMessage(JSON.stringify(o));

  it("keeps id, result, message and the waits", () => {
    expect(parse({ type: "pc_wake_result", id: "w1", result: "rate_limited", message: "Bekle.", retryAfterS: 42 })).toEqual({
      type: "pc_wake_result",
      id: "w1",
      result: "rate_limited",
      message: "Bekle.",
      retryAfterS: 42,
    });
    expect(parse({ type: "pc_wake_result", id: "w1", result: "sent", message: "Tamam.", waitS: 240, extra: 1 })).toEqual({
      type: "pc_wake_result",
      id: "w1",
      result: "sent",
      message: "Tamam.",
      waitS: 240,
    });
  });

  it("an unknown result counts as failed, a missing message as empty, a bad wait is dropped; no id drops the frame", () => {
    expect(parse({ type: "pc_wake_result", id: "w1", result: "exploded", retryAfterS: -1, waitS: "240" })).toEqual({
      type: "pc_wake_result",
      id: "w1",
      result: "failed",
      message: "",
    });
    // A fraction is rounded up to whole seconds; more than a day is not a wait.
    expect(parse({ type: "pc_wake_result", id: "w1", result: "locked", message: "x", retryAfterS: 1.2 })).toMatchObject({ retryAfterS: 2 });
    expect(parse({ type: "pc_wake_result", id: "w1", result: "locked", message: "x", retryAfterS: 90_000 })).not.toHaveProperty("retryAfterS");
    expect(parse({ type: "pc_wake_result", result: "sent", message: "x" })).toBeNull();
  });

  it("welcome keeps the pc_wake feature", () => {
    const msg = parse({ type: "welcome", protocol: 1, sessionId: "s", device: "browser", features: ["pc_wake"] });
    expect(msg?.type === "welcome" && msg.features).toEqual(["pc_wake"]);
  });
});

describe("parseServerMessage: confirmed device names (docs/14, feature names)", () => {
  const base = {
    type: "confirm_request",
    requestId: "c1",
    id: "t1",
    tool: "intent__HassTurnOff",
    summary: "Bahçe Pompası kapatılsın mı?",
    expiresAt: 5,
  };
  const item = {
    id: "n-3f9a1c",
    spoken: "bahçe pompasnı",
    target: { name: "Bahçe Pompası", domain: "switch", areas: ["Bahçe"] },
    status: "active",
    missingSince: null,
    lastUsedAt: "2026-11-21T18:40:00.000Z",
    uses: 4,
  };
  const passive = {
    ...item,
    id: "n-000002",
    status: "passive",
    missingSince: "2026-10-01T00:00:00.000Z",
    lastUsedAt: null,
    uses: 0,
    target: { name: "Bahçe Pompası", domain: "switch", areas: [] },
  };

  it("confirm_request keeps a valid remember offer (trimmed) and drops unknown fields", () => {
    const msg = parseServerMessage(
      JSON.stringify({ ...base, extra: 1, remember: { spoken: " bahçe pompasnı ", target: "Bahçe Pompası", x: 2 } }),
    );
    expect(msg).toEqual({ ...base, remember: { spoken: "bahçe pompasnı", target: "Bahçe Pompası" } });
  });

  it("confirm_request without remember stays a plain card", () => {
    expect(parseServerMessage(JSON.stringify(base))).toEqual(base);
  });

  it.each([
    ["not an object", "evet"],
    ["missing target", { spoken: "bahçe pompasnı" }],
    ["blank spoken", { spoken: "  ", target: "Bahçe Pompası" }],
    ["non-string target", { spoken: "bahçe pompasnı", target: 3 }],
    ["null", null],
  ])("confirm_request with a malformed remember (%s) keeps the card without the offer", (_, remember) => {
    expect(parseServerMessage(JSON.stringify({ ...base, remember }))).toEqual(base);
  });

  it("names: keeps valid items with known fields only; drops malformed items", () => {
    const raw = {
      type: "names",
      id: "n1",
      items: [
        { ...item, keys: ["bahce pompasni"] },
        passive,
        { ...item, id: "" },
        { ...item, id: "n-x1", uses: -1 },
        { ...item, id: "n-x2", target: { name: "A", domain: "switch", areas: [1] } },
        { ...item, id: "n-x3", missingSince: 5 },
        { ...item, id: "n-x4", target: null },
        "junk",
      ],
    };
    expect(parseServerMessage(JSON.stringify(raw))).toEqual({ type: "names", id: "n1", items: [item, passive] });
  });

  it("names: an unknown status is kept as-is; the frame needs an id and an items array", () => {
    const msg = parseServerMessage(JSON.stringify({ type: "names", id: "n1", items: [{ ...item, status: "archived" }] }));
    expect(msg?.type === "names" && msg.items[0].status).toBe("archived");
    expect(parseServerMessage(JSON.stringify({ type: "names", items: [] }))).toBeNull();
    expect(parseServerMessage(JSON.stringify({ type: "names", id: "n1" }))).toBeNull();
    expect(parseServerMessage(JSON.stringify({ type: "names", id: "n1", items: [] }))).toEqual({ type: "names", id: "n1", items: [] });
  });

  it("welcome keeps the names feature", () => {
    const msg = parseServerMessage(
      JSON.stringify({ type: "welcome", protocol: 1, sessionId: "s", device: "browser", features: ["names"] }),
    );
    expect(msg?.type === "welcome" && msg.features).toEqual(["names"]);
  });
});
