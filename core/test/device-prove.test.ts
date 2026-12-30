/** `POST /device/prove` (docs/22): who gets the Core's signature, every status, and a log without values. All values are invented. */
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { request } from "node:http";
import { after, before, beforeEach, test } from "node:test";
import { loadDeviceTokens } from "../src/auth.js";
import { createCoreServer, DEVICE_PROVE_PATH, MAX_DEVICE_PROVE_BYTES } from "../src/server.js";

/** The fixed values are the same as in the app's CoreProofTest.kt: both sides must compute them alike. */
const PHONE = "phone-token-0123456789abcdef";
const NONCE = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f";
const PHONE_MAC = "2052e1d1135cafb2804c6de7db8f72122735df9f751e9c675260112a20c113c7";
const CORE_MAC = "59c48929968b615c8bf308fbc8fa75ab887874e2dbdce332d1488d4412125474";

const TABLET = "tablet-token-0123456789abcdef";
const DEV = "devcore-token-0123456789abcdef";
const mac = (token: string, side: "phone" | "core", nonce = NONCE) =>
  createHmac("sha256", createHash("sha256").update(token, "utf8").digest()).update(`shadow-prove-1 ${side}\n${nonce}`).digest("hex");

const infos: string[] = [];
const warnings: string[] = [];
const server = createCoreServer({
  tokens: loadDeviceTokens({ DEVICE_TOKEN_DEVCORE: DEV, DEVICE_TOKEN_PHONE: PHONE, DEVICE_TOKEN_TABLET: TABLET }),
  logger: { info: (m) => void infos.push(m), warn: (m) => void warnings.push(m) },
  createSession: () => assert.fail("no sessions in this test"),
  devRole: { isDevDevice: (d) => d === "devcore", refusal: () => assert.fail("no hello"), open: () => assert.fail("no hello") },
});
let port = 0;
before(async () => void ({ port } = await server.listen(0, "127.0.0.1")));
after(() => server.close());
beforeEach(() => {
  infos.length = 0;
  warnings.length = 0;
});

interface Res {
  status: number;
  json: Record<string, unknown>;
  headers: Record<string, string | string[] | undefined>;
  continued: boolean;
}
function send(body: unknown, { method = "POST", type = "application/json", expect = false } = {}): Promise<Res> {
  return new Promise((resolve, reject) => {
    const raw = typeof body === "string" ? body : JSON.stringify(body);
    let continued = false;
    const headers = { "Content-Type": type, "Content-Length": String(Buffer.byteLength(raw)), ...(expect ? { Expect: "100-continue" } : {}) };
    const req = request({ host: "127.0.0.1", port, method, path: DEVICE_PROVE_PATH, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, json: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>, headers: res.headers, continued }));
    });
    req.on("error", reject);
    if (!expect) req.end(raw);
    else {
      req.on("continue", () => {
        continued = true;
        req.end(raw);
      });
      req.flushHeaders();
    }
  });
}

test("who knows a token gets the Core's signature with the same token; nothing is logged", async () => {
  assert.equal(mac(PHONE, "phone"), PHONE_MAC);
  const r = await send({ nonce: NONCE, mac: PHONE_MAC });
  assert.deepEqual([r.status, r.json, r.headers["cache-control"]], [200, { service: "core", mac: CORE_MAC }, "no-store"]);
  // Another device: signed with its own token.
  assert.deepEqual((await send({ nonce: NONCE, mac: mac(TABLET, "phone") })).json, { service: "core", mac: mac(TABLET, "core") });
  assert.deepEqual([...infos, ...warnings], []);
});

test("401 without a signature: unknown token, another nonce, the Core's own label, a refused device", async () => {
  const other = "f".repeat(64);
  for (const body of [
    { nonce: NONCE, mac: mac("unknown-token-0123456789", "phone") },
    { nonce: other, mac: PHONE_MAC },
    { nonce: NONCE, mac: CORE_MAC },
    { nonce: NONCE, mac: mac(DEV, "phone") },
  ]) {
    const r = await send(body);
    assert.deepEqual([r.status, r.json], [401, { error: "unauthorized", service: "core" }]);
  }
  assert.equal(warnings.length, 4);
  for (const secret of [NONCE, PHONE_MAC, CORE_MAC, PHONE]) assert.ok(!warnings.join("\n").includes(secret));
});

test("405, 415, 413, 400", async () => {
  const good = { nonce: NONCE, mac: PHONE_MAC };
  const put = await send(good, { method: "PUT" });
  assert.deepEqual([put.status, put.headers.allow], [405, "POST"]);
  assert.equal((await send(good, { type: "text/plain" })).status, 415);
  assert.equal((await send({ ...good, pad: "x".repeat(MAX_DEVICE_PROVE_BYTES) })).status, 413);
  const bad: unknown[] = ["{", "null", "[]", {}, { nonce: NONCE }, { mac: PHONE_MAC }, { nonce: 1, mac: PHONE_MAC },
    { nonce: NONCE.slice(2), mac: PHONE_MAC }, { nonce: NONCE, mac: PHONE_MAC.toUpperCase() }, { nonce: `${NONCE}\n`, mac: PHONE_MAC }];
  for (const b of bad) assert.deepEqual([(await send(b)).status, JSON.stringify(b)], [400, JSON.stringify(b)]);
});

test("Expect: 100-continue: the body is asked for without a bearer token, not for another method", async () => {
  const r = await send({ nonce: NONCE, mac: PHONE_MAC }, { expect: true });
  assert.deepEqual([r.status, r.continued], [200, true]);
  const put = await send({}, { method: "PUT", expect: true });
  assert.deepEqual([put.status, put.continued], [405, false]);
});

test("no device token: 401", async () => {
  const empty = createCoreServer({ tokens: loadDeviceTokens({}), logger: { info: () => {}, warn: () => {} }, createSession: () => assert.fail("no sessions") });
  const saved = port;
  ({ port } = await empty.listen(0, "127.0.0.1"));
  try {
    assert.equal((await send({ nonce: NONCE, mac: PHONE_MAC })).status, 401);
  } finally {
    port = saved;
    await empty.close();
  }
});
