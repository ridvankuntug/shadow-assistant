/** `/device/health` (docs/21 D5): who, limits, every status, and a log without values. All values are invented. */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { request } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { loadDeviceTokens } from "../src/auth.js";
import { HealthRoute, MAX_HEALTH_BYTES } from "../src/health/route.js";
import { HealthStore } from "../src/health/store.js";
import { createCoreServer, DEVICE_HEALTH_PATH } from "../src/server.js";

const PHONE = "phone-token-0123456789abcdef";
const OTHER = "other-token-0123456789abcdef";
const NOON = Date.UTC(2026, 2, 15, 9);
const base = mkdtempSync(join(tmpdir(), "shadow-health-route-test-"));
const closers: Array<() => Promise<void>> = [];
after(async () => {
  for (const c of closers) await c();
  rmSync(base, { recursive: true, force: true });
});
let counter = 0;

interface Res {
  status: number;
  json: Record<string, unknown>;
  headers: Record<string, string | string[] | undefined>;
}

async function setup(o: { without?: boolean; unreadable?: boolean; timeoutMs?: number } = {}) {
  const dir = join(base, `d${++counter}`);
  if (o.unreadable) mkdirSync(join(dir, "settings.json"), { recursive: true });
  const logs: string[] = [];
  const logger = { info: (m: string) => void logs.push(m), warn: (m: string) => void logs.push(m) };
  const clock = { now: NOON };
  const store = new HealthStore({ dir, managers: ["phone"], now: () => clock.now, log: logger.warn, retryDelaysMs: [] });
  await store.load();
  const server = createCoreServer({
    tokens: loadDeviceTokens({ DEVICE_TOKEN_PHONE: PHONE, DEVICE_TOKEN_TABLET: OTHER }),
    logger,
    createSession: () => assert.fail("no sessions in this test"),
    ...(o.timeoutMs ? { deviceStateBodyTimeoutMs: o.timeoutMs } : {}),
    ...(o.without ? {} : { healthData: new HealthRoute({ store, logger, now: () => clock.now }) }),
  });
  const { port } = await server.listen(0, "127.0.0.1");
  closers.push(() => server.close());
  const send = (method: string, body?: unknown, { token = PHONE, type = "application/json" } = {}): Promise<Res> =>
    new Promise((resolve, reject) => {
      const raw = body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body);
      const req = request(
        { host: "127.0.0.1", port, method, path: DEVICE_HEALTH_PATH, headers: { Authorization: `Bearer ${token}`, "Content-Type": type, ...(raw === undefined ? {} : { "Content-Length": String(Buffer.byteLength(raw)) }) } },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, json: JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>, headers: res.headers }));
        },
      );
      let answered = false;
      req.on("response", () => (answered = true));
      req.on("error", (err) => (answered ? undefined : reject(err)));
      // Too large: declared, but only begun. Sending it all could lose the answer to a connection reset.
      if (raw !== undefined && raw.length > MAX_HEALTH_BYTES) req.write("x");
      else req.end(raw);
    });
  return { send, store, logs, clock, port, dir };
}
const status = (r: Res) => [r.status, r.json.error];

test("GET says what to send, POST stores it, done ends the run", async () => {
  const t = await setup();
  await t.store.set("phone", "sleep", false);
  await t.store.remove("phone", "weight");
  const get = await t.send("GET");
  assert.equal(get.status, 200);
  assert.deepEqual(Object.keys(get.json), ["version", "epoch", "on", "since"]);
  assert.deepEqual([get.json.version, (get.json.on as string[]).includes("sleep"), (get.json.on as string[]).length, get.json.since], [1, false, 56, { weight: NOON }]);
  const post = await t.send("POST", { type: "steps", records: [{ id: "a", start: NOON - 10, modified: NOON, values: { count: 5 } }], deleted: ["b"], days: { "2026-03-14": { count: 7 } }, window: { from: 0, to: null } });
  assert.deepEqual([post.status, post.json], [200, { stored: 2, removed: 0, refused: 0, invalid: 0 }]);
  const done = await t.send("POST", { done: true, backfill: true });
  assert.deepEqual([done.status, done.json], [200, { stored: 0, removed: 0, refused: 0, invalid: 0 }]);
  assert.deepEqual(t.store.sync, { at: NOON, device: "phone", backfill: true });
});

test("405, 401, 403, 415, 413, 400, 409, in this order", async () => {
  const t = await setup();
  await t.store.set("phone", "sleep", false);
  const put = await t.send("PUT", {}, { token: "wrong" });
  assert.deepEqual([...status(put), put.headers.allow], [405, "method_not_allowed", "GET, POST"]);
  const big = "x".repeat(MAX_HEALTH_BYTES + 1);
  assert.deepEqual(status(await t.send("POST", big, { token: "wrong", type: "text/plain" })), [401, "unauthorized"]);
  assert.deepEqual(status(await t.send("GET", undefined, { token: "wrong" })), [401, "unauthorized"]);
  assert.deepEqual(status(await t.send("POST", big, { token: OTHER, type: "text/plain" })), [403, "not_allowed"]);
  assert.deepEqual(status(await t.send("GET", undefined, { token: OTHER })), [403, "not_allowed"]);
  assert.deepEqual(status(await t.send("POST", big, { type: "text/plain" })), [415, "unsupported_media_type"]);
  assert.deepEqual(status(await t.send("POST", big)), [413, "payload_too_large"]);
  const bad: unknown[] = [
    "{", "[]", {}, { type: 5 }, { done: false }, { done: true, backfill: "no" },
    { type: "steps", records: {} }, { type: "steps", records: Array.from({ length: 2001 }, () => 0) },
    { type: "steps", deleted: [5] }, { type: "steps", deleted: ["__proto__"] }, { type: "steps", deleted: Array.from({ length: 2001 }, (_, i) => `d${i}`) },
    { type: "steps", days: [] }, { type: "steps", days: Object.fromEntries(Array.from({ length: 401 }, (_, i) => [`d${i}`, {}])) },
    { type: "steps", window: null }, { type: "steps", window: { from: 5 } }, { type: "steps", window: { from: 5, to: 4 } }, { type: "steps", window: { from: -1, to: null } },
  ];
  for (const b of bad) assert.deepEqual(status(await t.send("POST", b)), [400, "bad_request"], JSON.stringify(b).slice(0, 80));
  for (const type of ["sleep", "nothing", "__proto__", "../steps"]) assert.deepEqual(status(await t.send("POST", { type })), [409, "type_off"], type);
  // One odd record does not fail the request.
  assert.deepEqual((await t.send("POST", { type: "steps", records: [5] })).json, { stored: 0, removed: 0, refused: 0, invalid: 1 });
});

test("429: 120 requests a minute, and one POST at a time", async () => {
  const t = await setup({ timeoutMs: 200 });
  // A POST whose body does not come.
  const slow = connect(t.port, "127.0.0.1");
  slow.on("error", () => {});
  slow.write(`POST ${DEVICE_HEALTH_PATH} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${PHONE}\r\nContent-Type: application/json\r\nContent-Length: 50\r\n\r\n{`);
  await new Promise((r) => setTimeout(r, 80));
  const second = await t.send("POST", { done: true });
  assert.deepEqual([...status(second), second.headers["retry-after"]], [429, "rate_limited", "1"]);
  assert.equal((await t.send("GET")).status, 200, "reading is not blocked");
  await new Promise((r) => slow.once("close", r));
  assert.equal((await t.send("POST", { done: true })).status, 200, "free again after the timeout");
  for (let i = 4; i < 120; i++) assert.equal((await t.send("GET")).status, 200);
  t.clock.now += 20_000;
  const over = await t.send("GET");
  assert.deepEqual([...status(over), over.headers["retry-after"]], [429, "rate_limited", "40"]);
  t.clock.now += 40_000;
  assert.equal((await t.send("GET")).status, 200);
});

test("404 without the store, 503 when its files cannot be read, 500 when a write fails", async () => {
  const none = await setup({ without: true });
  assert.deepEqual(status(await none.send("GET")), [404, "not_found"]);
  const unreadable = await setup({ unreadable: true });
  for (const r of [await unreadable.send("GET"), await unreadable.send("POST", { type: "steps" }), await unreadable.send("POST", { done: true })]) assert.deepEqual(status(r), [503, "unavailable"]);
  const t = await setup();
  mkdirSync(join(t.dir, "steps", "2026-03-1.json"), { recursive: true });
  assert.deepEqual(status(await t.send("POST", { type: "steps", records: [{ id: "a", start: NOON, modified: NOON }] })), [500, "internal"]);
});

test("the log has the device, the type and the counts; no value, id, app, title, time or token", async () => {
  const t = await setup();
  const secret = { id: "id-4711", start: NOON - 1234, modified: NOON - 77, app: "com.secret.app", values: { count: 98_765 }, text: { title: "gizli başlık" } };
  await t.send("POST", { type: "steps", records: [secret, { ...secret, id: "id-4712", start: "bad-98765" }], days: { "2026-03-14": { count: 98_765 } } });
  await t.send("POST", { type: "no-such-type-98765", records: [secret] });
  await t.send("POST", { type: 98_765 });
  mkdirSync(join(t.dir, "weight", "2026-03.json"), { recursive: true });
  await t.send("POST", { type: "weight", records: [secret] });
  assert.deepEqual(t.logs.filter((l) => l.includes("stored")), ["[shadow-core] device 'phone' health steps: stored 2, removed 0, refused 0, invalid 1"]);
  assert.ok(t.logs.length >= 2);
  for (const l of t.logs) assert.doesNotMatch(l, /98.?765|471\d|secret|gizli|2026|17\d{8}|token-/, l);
});
