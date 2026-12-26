/**
 * Push notifications (T60): settings, sealing, FCM requests, registrations, what is sent, and
 * `/device/push`. The service account key is generated here; every other value is invented.
 */
import assert from "node:assert/strict";
import { createDecipheriv, generateKeyPairSync, verify } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { loadDeviceTokens } from "../src/auth.js";
import { NotificationStore } from "../src/notifications.js";
import { FCM_RETRY_DELAYS_MS, FcmClient, OAUTH_TOKEN_URL, retryAfterMs, type SendResult } from "../src/push/fcm.js";
import { ANSWER_PUSH_TITLE, CLEAR_DELAY_MS, CLEAR_RETRY_MS, inboxItemClear, inboxItemPush, PUSH_TTL_MS, PushNotifier, type PushOptions } from "../src/push/push.js";
import { PushRegistrations, REGISTRATIONS_FILE, type Registration } from "../src/push/registrations.js";
import { MAX_CLEAR_ITEMS, MAX_PLAIN_BYTES, sealClear, sealPush, type PushContent } from "../src/push/seal.js";
import { ANDROID_PACKAGE, FCM_CLIENT_FILE_VAR, loadPushSettings, parseServiceAccount } from "../src/push/settings.js";
import { createCoreServer, DEVICE_PUSH_PATH } from "../src/server.js";
import { NotificationCenter } from "../src/session.js";

const base = mkdtempSync(join(tmpdir(), "shadow-push-test-"));
after(() => rmSync(base, { recursive: true, force: true }));
let n = 0;
const freshDir = () => {
  const d = join(base, `d${++n}`);
  mkdirSync(d);
  return d;
};

const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = rsa.privateKey.export({ type: "pkcs8", format: "pem" }) as string;
const PROJECT = "example-project";
const serviceAccount = (o: object = {}) =>
  JSON.stringify({ type: "service_account", project_id: PROJECT, client_email: "push@example.invalid", private_key: PEM, token_uri: "https://elsewhere.invalid/token", ...o });
const app = (pkg: string, id: string) => ({
  client_info: { mobilesdk_app_id: id, android_client_info: { package_name: pkg } },
  api_key: [{ current_key: `key-of-${id}` }],
});
const googleServices = (o: object = {}) =>
  JSON.stringify({ project_info: { project_id: PROJECT, project_number: "123" }, client: [app("other.app", "app-0"), app(ANDROID_PACKAGE, "app-1")], ...o });
const FIREBASE = { applicationId: "app-1", apiKey: "key-of-app-1", projectId: PROJECT, senderId: "123" };

const KEY = Buffer.from(Array.from({ length: 32 }, (_, i) => i));
const registration = (o: Partial<Registration> = {}): Registration => ({ token: "fcm-token-1", keyId: "key-id-0123456789", key: KEY.toString("base64url"), ...o });

/** What the phone does. */
function open(data: Record<string, string>, key = KEY, keyId = "key-id-0123456789"): PushContent {
  const raw = Buffer.from(data.d as string, "base64url");
  const d = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
  d.setAAD(Buffer.from(`shadow-push:v${data.v ?? 1}:${keyId}`));
  d.setAuthTag(raw.subarray(-16));
  return JSON.parse(Buffer.concat([d.update(raw.subarray(12, -16)), d.final()]).toString("utf8")) as PushContent;
}

// ---------------------------------------------------------------- settings

function settings(files: { key?: string; prefixed?: string; client?: string }, vars: NodeJS.ProcessEnv = {}) {
  const dir = freshDir();
  if (files.key !== undefined) writeFileSync(join(dir, "fcm-key"), files.key);
  if (files.prefixed !== undefined) writeFileSync(join(dir, "shadow-core.fcm-key"), files.prefixed);
  const client = join(dir, "client.json");
  if (files.client !== undefined) writeFileSync(client, files.client);
  return loadPushSettings({ ...(files.client !== undefined ? { [FCM_CLIENT_FILE_VAR]: client } : {}), ...vars }, { credentialsDir: dir });
}

test("settings: key credential and client file give the phone's values of the released app", () => {
  for (const files of [{ key: serviceAccount() }, { prefixed: serviceAccount() }]) {
    const r = settings({ ...files, client: googleServices() });
    assert.equal(r.off, undefined);
    assert.deepEqual(r.settings?.client, FIREBASE);
    assert.equal(r.settings?.account.projectId, PROJECT);
    assert.equal(r.consumedCredentials.length, 1);
  }
});

test("settings: nothing, or a step still to do, is off without a warning; the unit's stand-in counts as missing", () => {
  assert.deepEqual([loadPushSettings({}).off, loadPushSettings({}).broken], ["not configured", false]);
  const standIn = settings({ key: "none" });
  assert.deepEqual([standIn.off, standIn.broken, standIn.consumedCredentials], ["not configured", false, ["fcm-key"]]);
  const keyOnly = settings({ key: serviceAccount() });
  assert.equal(keyOnly.settings, undefined);
  assert.equal(keyOnly.broken, false);
});

test("settings: unusable input is off with a warning that quotes nothing of it", () => {
  const cases = [
    settings({ client: googleServices() }),
    settings({ key: "SECRET-not-json", client: googleServices() }),
    settings({ key: serviceAccount({ private_key: "SECRET" }), client: googleServices() }),
    settings({ key: serviceAccount({ project_id: "../SECRET" }), client: googleServices() }),
    settings({ key: serviceAccount(), client: "SECRET" }),
    settings({ key: serviceAccount(), client: googleServices({ client: [app("other.app", "SECRET")] }) }),
    settings({ key: serviceAccount({ project_id: "secret-other" }), client: googleServices() }),
    settings({ key: serviceAccount() }, { [FCM_CLIENT_FILE_VAR]: join(base, "missing.json") }),
  ];
  for (const r of cases) {
    assert.equal(r.settings, undefined);
    assert.equal(r.broken, true);
    assert.doesNotMatch(r.off ?? "", /secret/i);
  }
});

// ---------------------------------------------------------------- sealing

const content = (o: Partial<PushContent> = {}): PushContent => ({ sentAt: 1, item: "n-1", raise: 1, title: "Kapı açık", body: "Örnek", urgent: true, ...o });

test("sealing: opens with the device's key and key id only; a changed byte is refused", () => {
  const data = sealPush(KEY, "key-id-0123456789", content());
  assert.deepEqual(Object.keys(data), ["v", "d"]);
  assert.deepEqual(open(data), content());
  assert.throws(() => open(data, Buffer.alloc(32, 9)));
  assert.throws(() => open(data, KEY, "another-key-id-00"));
  const raw = Buffer.from(data.d as string, "base64url");
  raw.writeUInt8(raw.readUInt8(20) ^ 1, 20);
  assert.throws(() => open({ d: raw.toString("base64url") }));
  assert.notEqual(sealPush(KEY, "key-id-0123456789", content()).d, data.d);
});

test("sealing: the length does not follow the text, and the longest text fits into an FCM message", () => {
  const size = (body: string) => (sealPush(KEY, "k", content({ body })).d as string).length;
  assert.equal(size(""), size("x".repeat(100)));
  for (const body of ["x".repeat(5000), "ş".repeat(5000), "\u0001".repeat(5000), "😀".repeat(3000)]) {
    const data = sealPush(KEY, "k", content({ title: body, body }));
    assert.ok((data.d as string).length < 4000);
    const c = open(data, KEY, "k");
    assert.ok(c.body.length > 0 && c.title.length <= 120);
    assert.doesNotMatch(c.body, /[\uD800-\uDBFF]$/);
  }
  assert.ok(MAX_PLAIN_BYTES < 3000);
});

test("sealing a clearing message: another version, not to be passed off as the other kind; the longest ids fit", () => {
  const items = Array.from({ length: MAX_CLEAR_ITEMS }, (_, i) => ({ item: `turn:${String(i).padStart(128, "x")}`, raise: 1 }));
  const data = sealClear(KEY, "key-id-0123456789", items);
  assert.deepEqual([Object.keys(data), data.v], [["v", "d"], "2"]);
  assert.deepEqual(open(data) as unknown, { clear: items.map((i) => [i.item, 1]) });
  assert.throws(() => open({ ...data, v: "1" }));
  assert.throws(() => open({ ...sealPush(KEY, "key-id-0123456789", content()), v: "2" }));
  assert.ok((data.d as string).length < 4000);
  const short = sealClear(KEY, "key-id-0123456789", [{ item: "n-1", raise: 1 }]);
  assert.equal(short.d?.length, sealPush(KEY, "k", content()).d?.length, "as long as a short notification");
});

// ---------------------------------------------------------------- FCM requests

type Reply = { status: number; body?: unknown; headers?: Record<string, string> } | Error;
const fcmError = (status: number, errorCode?: string): Reply => ({ status, body: { error: { details: errorCode ? [{ errorCode }] : [] } } });

function fcm(replies: Reply[], tokenReplies: Reply[] = []) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const waits: number[] = [];
  const log: string[] = [];
  const clock = { now: 1_800_000_000_000 };
  let tokens = 0;
  const client = new FcmClient({
    account: parseServiceAccount(Buffer.from(serviceAccount()))!,
    log: (m) => log.push(m),
    now: () => clock.now,
    sleep: async (ms) => void waits.push(ms),
    fetchFn: (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      const oauth = url === OAUTH_TOKEN_URL;
      const r = (oauth ? tokenReplies : replies).shift() ?? { status: 200, body: oauth ? { access_token: `access-${++tokens}`, expires_in: 3600 } : {} };
      if (r instanceof Error) throw r;
      return new Response(JSON.stringify(r.body ?? {}), { status: r.status, ...(r.headers ? { headers: r.headers } : {}) });
    }) as typeof fetch,
  });
  const live = new AbortController();
  return {
    client,
    calls,
    waits,
    log,
    clock,
    closing: live,
    send: (): Promise<SendResult> => client.send("fcm-token-1", { data: { v: "1", d: "sealed" }, ttlMs: PUSH_TTL_MS }, live.signal, new AbortController().signal),
    sends: () => calls.filter((c) => c.url !== OAUTH_TOKEN_URL),
  };
}

test("FCM: a signed assertion for Google's own address, one access token for an hour, a data message only", async () => {
  const f = fcm([]);
  assert.deepEqual(await Promise.all([f.send(), f.send()]), ["sent", "sent"]);
  assert.equal(f.calls.filter((c) => c.url === OAUTH_TOKEN_URL).length, 1);
  const form = f.calls[0]?.init.body as URLSearchParams;
  const [head, claims, sig] = (form.get("assertion") ?? "").split(".") as [string, string, string];
  assert.ok(verify("RSA-SHA256", Buffer.from(`${head}.${claims}`), rsa.publicKey, Buffer.from(sig, "base64url")));
  const c = JSON.parse(Buffer.from(claims, "base64url").toString()) as Record<string, unknown>;
  assert.deepEqual([c.aud, c.iss, (c.exp as number) - (c.iat as number)], [OAUTH_TOKEN_URL, "push@example.invalid", 3600]);

  const [call] = f.sends();
  assert.equal(call?.url, `https://fcm.googleapis.com/v1/projects/${PROJECT}/messages:send`);
  assert.equal((call?.init.headers as Record<string, string>).authorization, "Bearer access-1");
  assert.deepEqual(JSON.parse(call?.init.body as string), {
    message: { token: "fcm-token-1", data: { v: "1", d: "sealed" }, android: { priority: "HIGH", ttl: "43200s" } },
  });

  const quiet = fcm([]);
  await quiet.client.send("fcm-token-1", { data: { v: "2", d: "sealed" }, ttlMs: 1000, priority: "NORMAL" }, new AbortController().signal, new AbortController().signal);
  assert.deepEqual(JSON.parse(quiet.sends()[0]?.init.body as string), {
    message: { token: "fcm-token-1", data: { v: "2", d: "sealed" }, android: { priority: "NORMAL", ttl: "1s" } },
  });

  f.clock.now += 56 * 60_000;
  await f.send();
  assert.equal((f.sends().at(-1)?.init.headers as Record<string, string>).authorization, "Bearer access-2");
});

test("FCM: retries are limited and wait as asked; a refused access token is replaced", async () => {
  const busy = fcm([{ status: 503 }, new TypeError("fetch failed"), { status: 429, headers: { "retry-after": "30" } }]);
  assert.equal(await busy.send(), "sent");
  assert.deepEqual(busy.waits, [2_000, 15_000, 60_000]);

  const down = fcm(Array.from({ length: 9 }, () => ({ status: 500 })));
  assert.equal(await down.send(), "failed");
  assert.equal(down.sends().length, FCM_RETRY_DELAYS_MS.length + 1);

  const later = fcm([{ status: 429, headers: { "retry-after": "86400" } }]);
  assert.equal(await later.send(), "failed");
  assert.deepEqual(later.waits, []);

  const stale = fcm([{ status: 401 }]);
  assert.equal(await stale.send(), "sent");
  assert.equal(stale.calls.filter((c) => c.url === OAUTH_TOKEN_URL).length, 2);

  const closing = fcm([{ status: 503 }]);
  closing.closing.abort();
  assert.equal(await closing.send(), "failed");
  assert.equal(closing.sends().length, 1);

  assert.equal(retryAfterMs("7", 0), 7000);
  assert.equal(retryAfterMs(new Date(5000).toUTCString(), 1000), 4000);
  assert.equal(retryAfterMs("soon", 0), undefined);
});

test("FCM: only FCM's own code makes a device gone; other refusals are final; no secret in the log", async () => {
  assert.equal(await fcm([fcmError(404, "UNREGISTERED")]).send(), "gone");
  assert.equal(await fcm([fcmError(403, "SENDER_ID_MISMATCH")]).send(), "gone");
  const lines: string[] = [];
  for (const f of [fcm([fcmError(404)]), fcm([fcmError(400, "INVALID_ARGUMENT")]), fcm([], [{ status: 400, body: { error: "invalid_grant" } }])]) {
    assert.equal(await f.send(), "failed");
    assert.deepEqual(f.waits, []);
    lines.push(...f.log);
  }
  assert.equal(lines.length, 3);
  assert.doesNotMatch(lines.join("\n"), /fcm-token|access-|sealed|example/);
});

// ---------------------------------------------------------------- registrations

test("registrations: kept in the file; a device without a token any more and the same phone under another name are dropped", async () => {
  const dir = freshDir();
  const log = () => {};
  const a = new PushRegistrations({ dir, log });
  await a.load(() => true);
  await a.set("phone", registration());
  await a.set("tablet", registration({ token: "fcm-token-2" }));
  await a.set("renamed", registration());
  assert.deepEqual(a.names(), ["tablet", "renamed"]);
  const b = new PushRegistrations({ dir, log });
  await b.load((d) => d === "renamed");
  assert.deepEqual(b.names(), ["renamed"]);
  assert.doesNotMatch(readFileSync(join(dir, REGISTRATIONS_FILE), "utf8"), /tablet/);

  const old = b.get("renamed")!;
  await b.set("renamed", registration({ token: "fcm-token-3" }));
  await b.remove("renamed", old);
  assert.equal(b.get("renamed")?.token, "fcm-token-3");

  writeFileSync(join(dir, REGISTRATIONS_FILE), "{broken");
  const c = new PushRegistrations({ dir, log });
  await c.load(() => true);
  assert.deepEqual(c.names(), []);
});

// ---------------------------------------------------------------- what is sent

async function notifier(o: { result?: SendResult } = {}) {
  const registrations = new PushRegistrations({ dir: freshDir(), log: () => {} });
  await registrations.set("phone", registration());
  await registrations.set("tablet", registration({ token: "fcm-token-2" }));
  const sent: Array<{ to: string; c: PushContent }> = [];
  const lines: string[] = [];
  const state = { result: o.result ?? ("sent" as SendResult), now: 42 };
  const cleared: Array<{ to: string; items: unknown[]; priority: unknown }> = [];
  const client: PushOptions["client"] = {
    send: async (to, msg) => {
      const c = open(msg.data);
      if (msg.data.v === "2") cleared.push({ to, items: (c as unknown as { clear: unknown[] }).clear, priority: msg.priority });
      else sent.push({ to, c });
      return state.result;
    },
  };
  const timers: Array<{ ms: number; fire: () => void }> = [];
  const push = new PushNotifier({
    registrations,
    client,
    firebase: FIREBASE,
    logger: { info: (m) => lines.push(m), warn: (m) => lines.push(m) },
    now: () => state.now,
    setTimer: (fire, ms) => {
      const t = { ms, fire };
      timers.push(t);
      return () => void (timers.includes(t) && timers.splice(timers.indexOf(t), 1));
    },
  });
  /** The clock reaches the one waiting timer. */
  const fire = async () => {
    assert.equal(timers.length, 1);
    const [t] = timers.splice(0);
    state.now += t!.ms;
    t!.fire();
    await settle();
  };
  return { push, sent, cleared, timers, fire, lines, registrations, state };
}
const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
};

test("inbox items go to every phone when they are new or raised again, not for a changed text", async () => {
  const h = await notifier();
  const store = new NotificationStore({ dir: freshDir(), coalesceMs: 0, retryDelaysMs: [] });
  const center = new NotificationCenter({ store, logger: { info: () => {}, warn: () => {} }, titlePrefix: "[x] ", onRaised: inboxItemPush(h.push) });
  const r = await center.raise({ source: "ha", key: "door", urgency: "urgent", title: "Kapı açık", body: "Ön kapı" });
  await settle();
  const id = r.ok ? r.item.id : "";
  assert.deepEqual(
    h.sent.map(({ to, c }) => [to, c.item, c.title, c.body, c.urgent, c.raise, c.sentAt]),
    [
      ["fcm-token-1", id, "[x] Kapı açık", "Ön kapı", true, 1, 42],
      ["fcm-token-2", id, "[x] Kapı açık", "Ön kapı", true, 1, 42],
    ],
  );
  await center.raise({ source: "ha", key: "door", urgency: "urgent", title: "Kapı açık", body: "Hâlâ" }); // a text update
  await center.raise({ source: "service", key: "gone", title: "Hiç", onlyIfExists: true });
  await settle();
  assert.equal(h.sent.length, 2);
  await center.raise({ source: "ha", key: "door", urgency: "urgent", title: "Kapı açık", renotify: true });
  await settle();
  assert.equal(h.sent.length, 4);
  assert.equal(h.sent[3]?.c.raise, 2, "the item's own count, as the page gets it; the text update did not count");
  await center.raise({ source: "job", key: "morning-summary", title: "Sabah özeti", body: "Açık", renotify: true });
  await settle();
  assert.deepEqual(h.sent.slice(4).map(({ to, c }) => [to, c.title, c.body, c.urgent]), [
    ["fcm-token-1", "[x] Sabah özeti", "Açık", false],
    ["fcm-token-2", "[x] Sabah özeti", "Açık", false],
  ]);
  assert.doesNotMatch(h.lines.join("\n"), /Kapı|fcm-token/);
});

test("resolved, deleted and suppressed items leave every phone: silent, collected, under the answer's id too (T97.2)", async () => {
  const h = await notifier();
  const store = new NotificationStore({ dir: freshDir(), coalesceMs: 0, retryDelaysMs: [] });
  const center = new NotificationCenter({
    store,
    logger: { info: () => {}, warn: () => {} },
    onRaised: inboxItemPush(h.push),
    onRemoved: inboxItemClear(h.push),
  });
  const raise = async (o: object) => {
    const r = await center.raise({ source: "ha", title: "Kapı açık", ...o });
    return r.ok ? r.item.id : "";
  };
  const door = await raise({ key: "door" });
  await raise({ key: "door", renotify: true });
  const window = await raise({ key: "window" });
  const answer = await raise({ source: "turn", turnId: "t1" });
  await center.resolve("ha", "door");
  await center.resolve("ha", "door"); // nothing left
  await center.act("phone", window, "suppress");
  await center.act("phone", answer, "delete");
  await center.act("phone", answer, "delete"); // unknown by now
  assert.deepEqual(h.cleared, []);
  assert.deepEqual(h.timers.map((t) => t.ms), [CLEAR_DELAY_MS]);
  await h.fire();
  const items = [[door, 2], [window, 1], [answer, 1], ["turn:t1", 1]];
  assert.deepEqual(h.cleared, [
    { to: "fcm-token-1", items, priority: "NORMAL" },
    { to: "fcm-token-2", items, priority: "NORMAL" },
  ]);
  assert.equal(h.timers.length, 0);
  // The condition comes back: another item, shown as any new one.
  h.sent.length = 0;
  const again = await raise({ key: "door" });
  await settle();
  assert.notEqual(again, door);
  assert.deepEqual(h.sent.map(({ c }) => [c.item, c.raise]), [[again, 1], [again, 1]]);
});

test("many cleared items are a few messages; what could not be sent is tried again, with the newer ones, until it is too old (T97.2)", async () => {
  const h = await notifier();
  await h.registrations.remove("tablet", h.registrations.get("tablet")!);
  h.push.clear(Array.from({ length: MAX_CLEAR_ITEMS + 4 }, (_, i) => ({ item: `n-${i}`, raise: 1 })));
  await h.fire();
  assert.deepEqual(h.cleared.map((c) => c.items.length), [MAX_CLEAR_ITEMS, 4]);

  h.cleared.length = 0;
  h.state.result = "failed";
  h.push.clear([{ item: "n-a", raise: 1 }]);
  await h.fire();
  assert.deepEqual(h.timers.map((t) => t.ms), [CLEAR_RETRY_MS]);
  h.push.clear([{ item: "n-b", raise: 1 }]);
  assert.deepEqual(h.timers.map((t) => t.ms), [CLEAR_DELAY_MS], "a new one does not wait for the retry");
  h.state.result = "sent";
  await h.fire();
  assert.deepEqual(h.cleared.at(-1)?.items, [["n-a", 1], ["n-b", 1]]);
  assert.equal(h.timers.length, 0);

  h.state.result = "failed";
  h.push.clear([{ item: "n-c", raise: 1 }]);
  let tries = 0;
  while (h.timers.length > 0 && tries < 100) {
    await h.fire();
    tries++;
  }
  assert.ok(tries > 10 && tries < 30, `gives up after PUSH_TTL_MS (${tries})`);

  // A phone FCM does not know any more: nothing is kept for it.
  h.state.result = "gone";
  h.push.clear([{ item: "n-d", raise: 1 }]);
  await h.fire();
  assert.equal(h.timers.length, 0);
});

test("shutdown sends what waits to be cleared, and nothing later (T97.2)", async () => {
  const h = await notifier();
  h.push.clear([{ item: "n-1", raise: 1 }]);
  await h.push.close();
  assert.deepEqual(h.cleared.map((c) => c.to), ["fcm-token-1", "fcm-token-2"]);
  h.push.clear([{ item: "n-2", raise: 1 }]);
  assert.equal(h.timers.length, 0);
});

test("shutdown waits for a clearing of several messages that is already running (T97.2)", async () => {
  const h = await notifier();
  h.push.clear(Array.from({ length: MAX_CLEAR_ITEMS * 3 }, (_, i) => ({ item: `n-${i}`, raise: 1 })));
  h.timers.splice(0)[0]!.fire();
  assert.equal(h.cleared.length, 2, "the first message of each phone is on its way");
  await h.push.close();
  assert.equal(h.cleared.length, 6);
});

test("an answer goes to the device that asked, once; after a failed attempt it may go again", async () => {
  const h = await notifier({ result: "failed" });
  h.push.answer("phone", "t1", " Hava güneşli. ");
  await settle();
  h.state.result = "sent";
  h.push.answer("phone", "t1", "Hava güneşli.");
  h.push.answer("phone", "t1", "Hava güneşli.");
  h.push.answer("browser", "t2", "Kayıtlı değil.");
  await settle();
  assert.deepEqual(h.sent.map(({ to, c }) => [to, c.item, c.title, c.body, c.urgent]), [
    ["fcm-token-1", "turn:t1", ANSWER_PUSH_TITLE, "Hava güneşli.", false],
    ["fcm-token-1", "turn:t1", ANSWER_PUSH_TITLE, "Hava güneşli.", false],
  ]);
});

test("the inbox item of an answer goes only to the phones that did not get the answer itself, as the same notification", async () => {
  const h = await notifier();
  const store = new NotificationStore({ dir: freshDir(), coalesceMs: 0, retryDelaysMs: [] });
  const center = new NotificationCenter({ store, logger: { info: () => {}, warn: () => {} }, onRaised: inboxItemPush(h.push) });
  h.push.answer("phone", "t1", "Hava güneşli.");
  await center.raise({ source: "turn", title: "Yanıt geçmişte", turnId: "t1" });
  await center.raise({ source: "turn", title: "Yanıt alınamadı" });
  await settle();
  assert.deepEqual(h.sent.map(({ to, c }) => [to, c.item, c.raise, c.title, c.body]), [
    ["fcm-token-1", "turn:t1", 1, ANSWER_PUSH_TITLE, "Hava güneşli."],
    ["fcm-token-2", "turn:t1", 1, "Yanıt geçmişte", ""],
    ["fcm-token-1", h.sent[2]?.c.item, 1, "Yanıt alınamadı", ""],
    ["fcm-token-2", h.sent[2]?.c.item, 1, "Yanıt alınamadı", ""],
  ]);
  assert.match(h.sent[2]?.c.item ?? "", /^n-/);
});

test("a device FCM does not know any more is forgotten and gets nothing further", async () => {
  const h = await notifier({ result: "gone" });
  h.push.notify({ item: "n-1", raise: 1, title: "a", body: "", urgent: true }, ["phone"]);
  await settle();
  await h.push.close();
  assert.deepEqual(h.registrations.names(), ["tablet"]);
  assert.equal(h.push.status("phone").keyId, null);
});

// ---------------------------------------------------------------- /device/push

test("/device/push: bearer token first, the client values and key id on GET, registration on POST", async (t) => {
  const h = await notifier();
  const TOKEN = "phone-token-0123456789abcdef";
  const NEW = "newphone-token-0123456789abcdef";
  const lines: string[] = [];
  const log = (m: string) => void lines.push(m);
  const options = {
    tokens: loadDeviceTokens({ DEVICE_TOKEN_PHONE: TOKEN, DEVICE_TOKEN_NEWPHONE: NEW }),
    logger: { info: log, warn: log },
    createSession: () => {
      throw new Error("no sessions in this test");
    },
  };
  const server = createCoreServer({ ...options, push: h.push });
  t.after(() => server.close());
  const { port } = await server.listen(0, "127.0.0.1");
  const call = (method: string, token?: string, body?: string, type = "application/json", p = port) =>
    fetch(`http://127.0.0.1:${p}${DEVICE_PUSH_PATH}`, {
      method,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { "content-type": type } : {}) },
      ...(body !== undefined ? { body } : {}),
    });

  assert.equal((await call("GET")).status, 401);
  assert.equal((await call("POST", "wrong", JSON.stringify(registration()))).status, 401);
  assert.equal((await call("DELETE", TOKEN)).status, 405);
  const known = await call("GET", TOKEN);
  assert.equal(known.headers.get("cache-control"), "no-store");
  assert.deepEqual(await known.json(), { firebase: FIREBASE, keyId: "key-id-0123456789" });
  assert.deepEqual(await (await call("GET", NEW)).json(), { firebase: FIREBASE, keyId: null });

  assert.equal((await call("POST", NEW, JSON.stringify(registration()), "text/plain")).status, 415);
  assert.equal((await call("POST", NEW, "{")).status, 400);
  assert.equal((await call("POST", NEW, "x".repeat(5000))).status, 413);
  for (const bad of [{ token: "" }, { token: "a b" }, { key: "c2hvcnQ" }, { keyId: "short" }]) {
    assert.equal((await call("POST", NEW, JSON.stringify(registration(bad)))).status, 400);
  }
  assert.equal(h.registrations.get("newphone"), undefined);
  assert.equal((await call("POST", NEW, JSON.stringify(registration({ token: "fcm-token-9", keyId: "key-id-9999999999" })))).status, 204);
  assert.equal(((await (await call("GET", NEW)).json()) as { keyId: string }).keyId, "key-id-9999999999");
  assert.doesNotMatch(lines.join("\n"), /fcm-token|key-id|phone-token/);

  const off = createCoreServer(options);
  t.after(() => off.close());
  const { port: offPort } = await off.listen(0, "127.0.0.1");
  assert.equal((await call("GET", TOKEN, undefined, undefined, offPort)).status, 404);
});
