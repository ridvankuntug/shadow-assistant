import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEV_ACTIONS,
  MAX_NAMES_DELETE_IDS,
  MAX_TEXT_CHARS,
  NOTIFICATION_ACTIONS,
  parseClientFrame,
  type HelloFrame,
  type ProtocolFeature,
  type ServerFrame,
} from "../src/protocol.js";

const ok = (raw: unknown) => {
  const r = parseClientFrame(JSON.stringify(raw));
  assert.ok(r.ok, `expected ok for ${JSON.stringify(raw)}: ${r.ok ? "" : r.message}`);
  return r.frame;
};
const bad = (raw: unknown) => {
  const r = parseClientFrame(typeof raw === "string" ? raw : JSON.stringify(raw));
  assert.equal(r.ok, false, `expected rejection for ${JSON.stringify(raw)}`);
  return r as { ok: false; message: string; id?: string };
};

test("valid frames parse", () => {
  assert.deepEqual(ok({ type: "hello", protocol: 1, token: "x", client: "web", clientVersion: "1" }), {
    type: "hello",
    protocol: 1,
    token: "x",
    client: "web",
    clientVersion: "1",
  });
  assert.equal(ok({ type: "user_text", id: "t1", text: "merhaba" }).type, "user_text");
  assert.equal(ok({ type: "audio", id: "t2", mime: "audio/webm;codecs=opus", data: "AAAA" }).type, "audio");
  assert.equal(ok({ type: "confirm_response", requestId: "c1", approved: false }).type, "confirm_response");
  assert.equal(ok({ type: "speak", id: "t1", text: "selam" }).type, "speak");
  assert.equal(ok({ type: "cancel", id: "t1" }).type, "cancel");
  // `stop` (T91.5) only when it is exactly true: anything else is an ordinary cancel.
  assert.deepEqual(ok({ type: "cancel", id: "t1", stop: true }), { type: "cancel", id: "t1", stop: true });
  for (const stop of [false, "true", 1, null]) assert.deepEqual(ok({ type: "cancel", id: "t1", stop }), { type: "cancel", id: "t1" });
  assert.equal(ok({ type: "history_request" }).type, "history_request");
  assert.equal(ok({ type: "history_request", limit: 5 }).type, "history_request");
  assert.equal(ok({ type: "ping" }).type, "ping");
});

test("hello.pageStart (T88.2): a known value is kept, any other is dropped and never refused", () => {
  const start = (pageStart: unknown) => (ok({ type: "hello", protocol: 1, token: "x", pageStart }) as HelloFrame).pageStart;
  assert.equal(start("address_away"), "address_away");
  for (const v of ["http://10.0.0.1", "", 5, null, {}]) assert.equal(start(v), undefined);
});

test("conversation_request / turn_request (feature conversation, T88): ids required", () => {
  assert.deepEqual(ok({ type: "conversation_request", id: "k1", device: "phone" }), { type: "conversation_request", id: "k1" });
  assert.deepEqual(ok({ type: "turn_request", id: "k1", turnId: "t1" }), { type: "turn_request", id: "k1", turnId: "t1" });
  bad({ type: "conversation_request" });
  bad({ type: "turn_request", id: "k1" });
  bad({ type: "turn_request", turnId: "t1" });
});

test("malformed frames are rejected", () => {
  bad("not json");
  bad([]);
  bad({ id: "x" });
  bad({ type: "nope" });
  bad({ type: "hello", protocol: "1", token: "x" });
  bad({ type: "hello", protocol: 1 });
  bad({ type: "user_text", id: "", text: "x" });
  bad({ type: "user_text", id: "t1", text: "   " });
  bad({ type: "user_text", id: "t1", text: "a".repeat(MAX_TEXT_CHARS + 1) });
  bad({ type: "audio", id: "t1", mime: "video/mp4", data: "AAAA" });
  bad({ type: "audio", id: "t1", mime: "audio/webm", data: "" });
  bad({ type: "confirm_response", requestId: "c1", approved: "yes" });
  bad({ type: "history_request", limit: 0 });
  bad({ type: "history_request", limit: 1.5 });
});

test("rejection carries the turn id when present", () => {
  assert.equal(bad({ type: "user_text", id: "t9" }).id, "t9");
});

test("rejection message never echoes the token", () => {
  const r = bad({ type: "hello", protocol: "x", token: "SECRET-TOKEN-VALUE" });
  assert.ok(!r.message.includes("SECRET"));
});

test("speak.voice is optional; voices request needs an id", () => {
  assert.deepEqual(ok({ type: "speak", id: "t1", text: "selam", voice: "tr_TR-fettah-medium" }), {
    type: "speak",
    id: "t1",
    text: "selam",
    voice: "tr_TR-fettah-medium",
  });
  // null / empty / over-long voice → absent (default voice), not an error.
  for (const voice of [null, "", "x".repeat(129)]) {
    assert.deepEqual(ok({ type: "speak", id: "t1", text: "selam", voice }), { type: "speak", id: "t1", text: "selam" });
  }
  assert.equal(bad({ type: "speak", id: "t1", text: "selam", voice: 5 }).id, "t1");
  bad({ type: "speak", id: "t1", text: "selam", voice: { id: "x" } });
  assert.deepEqual(ok({ type: "voices", id: "v1" }), { type: "voices", id: "v1" });
  bad({ type: "voices" });
  bad({ type: "voices", id: "" });
});

test("speak / speech_prefs: speed and steps are optional, clamped, and must be numbers (T59.2)", () => {
  const frames = [
    { type: "speak", id: "t1", text: "selam" },
    { type: "speech_prefs", enabled: true, mode: "audio" },
  ];
  for (const frame of frames) {
    assert.deepEqual(ok({ ...frame, speed: 1.2, steps: 10 }), { ...frame, speed: 1.2, steps: 10 });
    assert.deepEqual(ok({ ...frame, speed: 0.1, steps: 1 }), { ...frame, speed: 0.7, steps: 5 });
    assert.deepEqual(ok({ ...frame, speed: 99, steps: 11.6 }), { ...frame, speed: 1.5, steps: 12 });
    assert.deepEqual(ok({ ...frame, speed: null, steps: null }), frame);
    for (const wrong of ["1.2", true, {}, [1]]) {
      bad({ ...frame, speed: wrong });
      bad({ ...frame, steps: wrong });
    }
  }
  // Infinity on the wire.
  assert.equal(parseClientFrame('{"type":"speak","id":"t1","text":"selam","speed":1e999}').ok, false);
});

test("speech_prefs: enabled + mode required, voice follows speak.voice rules, unknown fields ignored", () => {
  assert.deepEqual(ok({ type: "speech_prefs", enabled: true, mode: "audio", voice: "tr_TR-dfki-medium", extra: 1 }), {
    type: "speech_prefs",
    enabled: true,
    mode: "audio",
    voice: "tr_TR-dfki-medium",
  });
  assert.deepEqual(ok({ type: "speech_prefs", enabled: false, mode: "text" }), {
    type: "speech_prefs",
    enabled: false,
    mode: "text",
  });
  // null / empty / over-long voice → absent (default voice), not an error.
  for (const voice of [null, "", "x".repeat(129)]) {
    assert.deepEqual(ok({ type: "speech_prefs", enabled: true, mode: "audio", voice }), {
      type: "speech_prefs",
      enabled: true,
      mode: "audio",
    });
  }
  bad({ type: "speech_prefs", mode: "audio" });
  bad({ type: "speech_prefs", enabled: "yes", mode: "audio" });
  bad({ type: "speech_prefs", enabled: true });
  bad({ type: "speech_prefs", enabled: true, mode: "video" });
  bad({ type: "speech_prefs", enabled: true, mode: "audio", voice: 5 });
});

test("memory_list / memory_delete need ids; unknown fields ignored", () => {
  assert.deepEqual(ok({ type: "memory_list", id: "m1", extra: true }), { type: "memory_list", id: "m1" });
  assert.deepEqual(ok({ type: "memory_delete", id: "m2", entryId: "m-7f3a9c", extra: 1 }), {
    type: "memory_delete",
    id: "m2",
    entryId: "m-7f3a9c",
  });
  bad({ type: "memory_list" });
  bad({ type: "memory_list", id: "" });
  assert.equal(bad({ type: "memory_delete", id: "m2" }).id, "m2");
  bad({ type: "memory_delete", id: "m2", entryId: "" });
  bad({ type: "memory_delete", id: "m2", entryId: 7 });
  bad({ type: "memory_delete", id: "m2", entryId: "x".repeat(129) });
  bad({ type: "memory_delete", entryId: "m-1" });
});

test("dev_list / dev_action (feature dev): ids and action required; unknown fields ignored", () => {
  assert.deepEqual(ok({ type: "dev_list", id: "d1", extra: true }), { type: "dev_list", id: "d1" });
  for (const action of DEV_ACTIONS) {
    assert.deepEqual(ok({ type: "dev_action", id: "d2", itemId: "r-lr-3f9a", action, extra: { x: 1 } }), {
      type: "dev_action",
      id: "d2",
      itemId: "r-lr-3f9a",
      action,
    });
  }
  // `remove_rule` added by T7.w.8 (additive, protocol stays 1).
  // `remove_rule` added by T7.w.8, `accept` by T7.w.11.10 (feature ha_urgency_feedback); additive, protocol stays 1.
  assert.deepEqual([...DEV_ACTIONS], ["add_rule", "ignore", "fixed", "remove_rule", "accept", "cause_stt", "cause_understanding"]);
  // T28.3: the cause actions are exact values only.
  bad({ type: "dev_action", id: "d2", itemId: "n-1", action: "cause_unknown" });
  bad({ type: "dev_action", id: "d2", itemId: "n-1", action: "CAUSE_STT" });
  bad({ type: "dev_action", id: "d2", itemId: "h-1", action: "ACCEPT" });
  bad({ type: "dev_action", id: "d2", itemId: "h-1", action: "kabul" });
  bad({ type: "dev_list" });
  bad({ type: "dev_list", id: "" });
  bad({ type: "dev_list", id: 5 });
  // The request id comes back with the rejection.
  assert.equal(bad({ type: "dev_action", id: "d2", action: "ignore" }).id, "d2");
  bad({ type: "dev_action", id: "d2", itemId: "", action: "ignore" });
  bad({ type: "dev_action", id: "d2", itemId: "x".repeat(129), action: "ignore" });
  bad({ type: "dev_action", id: "d2", itemId: 7, action: "ignore" });
  bad({ type: "dev_action", id: "d2", itemId: "n-1" });
  bad({ type: "dev_action", id: "d2", itemId: "n-1", action: "delete_rule" });
  bad({ type: "dev_action", id: "d2", itemId: "n-1", action: "REMOVE_RULE" });
  bad({ type: "dev_action", id: "d2", itemId: "n-1", action: "IGNORE" });
  bad({ type: "dev_action", id: "d2", itemId: "n-1", action: ["ignore"] });
  bad({ type: "dev_action", itemId: "n-1", action: "ignore" });
});

test("existing frames are unchanged by the dev frames", () => {
  assert.deepEqual(ok({ type: "memory_list", id: "m1" }), { type: "memory_list", id: "m1" });
  assert.deepEqual(ok({ type: "user_text", id: "t1", text: "merhaba" }), { type: "user_text", id: "t1", text: "merhaba" });
  assert.deepEqual(ok({ type: "user_text", id: "t1", text: "merhaba", onDevice: true }), { type: "user_text", id: "t1", text: "merhaba", onDevice: true });
  assert.deepEqual(ok({ type: "user_text", id: "t1", text: "merhaba", onDevice: false }), { type: "user_text", id: "t1", text: "merhaba" });
  bad({ type: "user_text", id: "t1", text: "merhaba", onDevice: "yes" });
  assert.deepEqual(ok({ type: "cancel", id: "t1" }), { type: "cancel", id: "t1" });
  bad({ type: "dev" });
  bad({ type: "dev_count", open: 1 });
});

test("notifications_list / notification_action (feature notifications): ids and action required; unknown fields ignored", () => {
  assert.deepEqual(ok({ type: "notifications_list", id: "n1", extra: true }), { type: "notifications_list", id: "n1" });
  for (const action of NOTIFICATION_ACTIONS) {
    assert.deepEqual(ok({ type: "notification_action", id: "n2", notificationId: "n-0123456789abcdef", action, extra: [1] }), {
      type: "notification_action",
      id: "n2",
      notificationId: "n-0123456789abcdef",
      action,
    });
  }
  // `suppress` ("Tekrar gösterme", T7.w.11.7) was added within protocol 1; the old three are unchanged.
  // `urgent_yes` / `urgent_no` ("Bu acildi" / "Acil değildi", T7.w.11.10, feature ha_urgency_feedback): additive.
  assert.deepEqual([...NOTIFICATION_ACTIONS], ["read", "unread", "delete", "suppress", "urgent_yes", "urgent_no"]);
  bad({ type: "notification_action", id: "n2", notificationId: "n-0123456789abcdef", action: "urgent" });
  bad({ type: "notification_action", id: "n2", notificationId: "n-0123456789abcdef", action: "URGENT_YES" });
  bad({ type: "notification_action", id: "n2", notificationId: "n-0123456789abcdef", action: true });
  bad({ type: "notifications_list" });
  bad({ type: "notifications_list", id: "" });
  bad({ type: "notifications_list", id: 5 });
  // The request id comes back with the rejection.
  assert.equal(bad({ type: "notification_action", id: "n2", action: "read" }).id, "n2");
  bad({ type: "notification_action", id: "n2", notificationId: "", action: "read" });
  bad({ type: "notification_action", id: "n2", notificationId: "x".repeat(129), action: "read" });
  bad({ type: "notification_action", id: "n2", notificationId: 7, action: "read" });
  bad({ type: "notification_action", id: "n2", notificationId: "n-1" });
  bad({ type: "notification_action", id: "n2", notificationId: "n-1", action: "archive" });
  bad({ type: "notification_action", id: "n2", notificationId: "n-1", action: "READ" });
  bad({ type: "notification_action", id: "n2", notificationId: "n-1", action: ["read"] });
  bad({ type: "notification_action", notificationId: "n-1", action: "read" });
  // An item id field from another frame does not count.
  bad({ type: "notification_action", id: "n2", itemId: "n-1", action: "read" });
});

test("existing frames are unchanged by the notification frames; Core frames are not client frames", () => {
  assert.deepEqual(ok({ type: "dev_list", id: "d1" }), { type: "dev_list", id: "d1" });
  assert.deepEqual(ok({ type: "dev_action", id: "d2", itemId: "n-1", action: "ignore" }), {
    type: "dev_action",
    id: "d2",
    itemId: "n-1",
    action: "ignore",
  });
  bad({ type: "notifications", id: "n1", items: [], unread: 0 });
  bad({ type: "notification", item: {} });
  bad({ type: "notification_removed", notificationId: "n-1" });
});

test("confirm_response.remember (T4.4b): optional, additive; only `true` is kept", () => {
  assert.deepEqual(ok({ type: "confirm_response", requestId: "c1", approved: true, remember: true }), {
    type: "confirm_response",
    requestId: "c1",
    approved: true,
    remember: true,
  });
  // An old client's frame and an explicit false are plain answers.
  assert.deepEqual(ok({ type: "confirm_response", requestId: "c1", approved: true }), { type: "confirm_response", requestId: "c1", approved: true });
  assert.deepEqual(ok({ type: "confirm_response", requestId: "c1", approved: true, remember: false }), {
    type: "confirm_response",
    requestId: "c1",
    approved: true,
  });
  // Parsed as sent; the session ignores `remember` without `approved: true` and an offer.
  assert.equal((ok({ type: "confirm_response", requestId: "c1", approved: false, remember: true }) as { remember?: boolean }).remember, true);
  for (const remember of ["yes", 1, null, {}]) bad({ type: "confirm_response", requestId: "c1", approved: true, remember });
});

test("names_list / names_delete (T4.4b, feature `names`)", () => {
  assert.deepEqual(ok({ type: "names_list", id: "n1" }), { type: "names_list", id: "n1" });
  assert.deepEqual(ok({ type: "names_delete", id: "n2", ids: ["n-3f9a1c"] }), { type: "names_delete", id: "n2", ids: ["n-3f9a1c"] });
  // Duplicates are dropped; any non-empty string passes the parser (the store ignores unknown ids).
  assert.deepEqual(ok({ type: "names_delete", id: "n3", ids: ["n-3f9a1c", "n-3f9a1c", "x"] }), { type: "names_delete", id: "n3", ids: ["n-3f9a1c", "x"] });
  const max = Array.from({ length: MAX_NAMES_DELETE_IDS }, (_, i) => `n-${i.toString(16).padStart(6, "0")}`);
  assert.equal(ok({ type: "names_delete", id: "n4", ids: max }).type, "names_delete");
  bad({ type: "names_list" });
  bad({ type: "names_list", id: "" });
  assert.equal(bad({ type: "names_delete", id: "n5" }).id, "n5");
  bad({ type: "names_delete", id: "n5", ids: [] });
  bad({ type: "names_delete", id: "n5", ids: "n-3f9a1c" });
  bad({ type: "names_delete", id: "n5", ids: ["n-3f9a1c", ""] });
  bad({ type: "names_delete", id: "n5", ids: ["n-3f9a1c", 7] });
  bad({ type: "names_delete", id: "n5", ids: [...max, "n-ffffff"] });
  bad({ type: "names_delete", ids: ["n-3f9a1c"] });
  // `names` is a Core → client frame.
  bad({ type: "names", id: "n1", items: [] });
});

test("server frames (T4.12): welcome may list `names`; confirm_request carries an optional remember offer", () => {
  // Type-checked shapes (the client parsers are tested in ui/src/protocol/protocol.test.ts).
  const feature: ProtocolFeature = "names";
  const welcome: ServerFrame = { type: "welcome", protocol: 1, sessionId: "s1", device: "browser", features: [feature] };
  const card: ServerFrame = {
    type: "confirm_request",
    requestId: "c1",
    id: "t1",
    tool: "intent__HassTurnOn",
    summary: "intent__HassTurnOn çalıştırılsın mı?",
    expiresAt: 1,
    remember: { spoken: "pompa", target: "Bahçe Pompası" },
  };
  assert.deepEqual(JSON.parse(JSON.stringify(welcome)).features, ["names"]);
  assert.deepEqual(JSON.parse(JSON.stringify(card)).remember, { spoken: "pompa", target: "Bahçe Pompası" });
  // The answer to such a card: `remember: true` is parsed (see confirm_response.remember above).
  assert.equal((ok({ type: "confirm_response", requestId: "c1", approved: true, remember: true }) as { remember?: boolean }).remember, true);
});
