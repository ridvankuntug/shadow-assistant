/**
 * T65.1: waking the PC through the Core (wake.ts, docs/13 §4.4 option C,
 * docs/12 D1). Configuration, the token file, and every answer of a fake
 * wake-svc on 127.0.0.1 (nothing here sends a magic packet).
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  loadWakeConfig,
  tokenFileModeInsecure,
  tokenFromFile,
  WAKE_BOOT_WAIT_S,
  WakeClient,
  wakeMessage,
  wakeResultOf,
  waitText,
  type TokenFileRead,
  type WakeAnswer,
  type WakeConfig,
} from "../src/wake.js";

const base = mkdtempSync(join(tmpdir(), "shadow-wake-test-"));
after(() => rmSync(base, { recursive: true, force: true }));

const TOKEN = "fake-wake-token-0123456789abcdefghijklmnop";
let files = 0;
function tokenFile(content: string = `${TOKEN}\n`): string {
  const p = join(base, `wake-token-${++files}`);
  // 0600: outside Windows a file open to others is not used (wake.ts permission check).
  writeFileSync(p, content, { mode: 0o600 });
  return p;
}

// ------------------------------------------------------------------ config

test("config: both unset = off without a warning; one of them or an invalid value = off with a warning that names no value", () => {
  assert.deepEqual(loadWakeConfig({}), { warnings: [] });
  assert.deepEqual(loadWakeConfig({ CORE_WAKE_URL: " ", CORE_WAKE_TOKEN_FILE: "" }), { warnings: [] });
  const abs = join(base, "t");
  const cases: Record<string, string>[] = [
    { CORE_WAKE_URL: "http://127.0.0.1:8704" },
    { CORE_WAKE_TOKEN_FILE: abs },
    { CORE_WAKE_URL: "http://127.0.0.1:8704", CORE_WAKE_TOKEN_FILE: "relative/token" },
    { CORE_WAKE_URL: "not a url secret-ish", CORE_WAKE_TOKEN_FILE: abs },
    { CORE_WAKE_URL: "https://127.0.0.1:8704", CORE_WAKE_TOKEN_FILE: abs },
    { CORE_WAKE_URL: "http://127.0.0.1:8704/wake", CORE_WAKE_TOKEN_FILE: abs },
    { CORE_WAKE_URL: "http://127.0.0.1:8704/?x=1", CORE_WAKE_TOKEN_FILE: abs },
    { CORE_WAKE_URL: "http://user:pw@127.0.0.1:8704", CORE_WAKE_TOKEN_FILE: abs },
    { CORE_WAKE_URL: "http://localhost:8704", CORE_WAKE_TOKEN_FILE: abs },
    { CORE_WAKE_URL: "http://wake.example.com:8704", CORE_WAKE_TOKEN_FILE: abs },
    { CORE_WAKE_URL: "http://8.8.8.8:8704", CORE_WAKE_TOKEN_FILE: abs },
    { CORE_WAKE_URL: "http://100.64.0.1:8704", CORE_WAKE_TOKEN_FILE: abs },
    { CORE_WAKE_URL: "http://0.0.0.0:8704", CORE_WAKE_TOKEN_FILE: abs },
    { CORE_WAKE_URL: "http://[fe80::1]:8704", CORE_WAKE_TOKEN_FILE: abs },
  ];
  for (const env of cases) {
    const r = loadWakeConfig(env);
    assert.equal(r.config, undefined, JSON.stringify(env));
    assert.equal(r.warnings.length, 1, JSON.stringify(env));
    assert.match(r.warnings[0]!, /CORE_WAKE_(URL|TOKEN_FILE)/);
    assert.match(r.warnings[0]!, /stays off$/);
    assert.ok(!r.warnings[0]!.includes("secret-ish") && !r.warnings[0]!.includes("example.com"), "the value is never echoed");
  }
});

test("config: loopback (IPv4 / ::1) and private IPv4 literals are taken; /wake is appended", () => {
  const abs = join(base, "t");
  const ok = (url: string) => {
    const r = loadWakeConfig({ CORE_WAKE_URL: url, CORE_WAKE_TOKEN_FILE: abs });
    assert.deepEqual(r.warnings, [], url);
    return r.config!;
  };
  assert.deepEqual(ok("http://127.0.0.1:8704"), { wakeUrl: "http://127.0.0.1:8704/wake", tokenFile: abs, timeoutMs: 5000 });
  assert.equal(ok("http://127.0.0.1:8704/").wakeUrl, "http://127.0.0.1:8704/wake");
  assert.equal(ok("http://[::1]:8704").wakeUrl, "http://[::1]:8704/wake");
  for (const ip of ["10.0.0.5", "172.16.1.2", "172.31.255.1", "192.168.1.10"]) assert.equal(ok(`http://${ip}:8704`).wakeUrl, `http://${ip}:8704/wake`);
  for (const ip of ["172.15.0.1", "172.32.0.1", "192.169.0.1"]) assert.equal(loadWakeConfig({ CORE_WAKE_URL: `http://${ip}:8704`, CORE_WAKE_TOKEN_FILE: abs }).config, undefined, ip);
});

test("token file: one trailing newline removed; empty, spaced, multi-line or too long = unusable", () => {
  assert.equal(tokenFromFile(Buffer.from(`${TOKEN}\n`)), TOKEN);
  assert.equal(tokenFromFile(Buffer.from(`${TOKEN}\r\n`)), TOKEN);
  assert.equal(tokenFromFile(Buffer.from(TOKEN)), TOKEN);
  for (const bad of ["", "\n", `${TOKEN}\n\n`, `a b`, `${TOKEN}\nmore`, " "]) assert.equal(tokenFromFile(Buffer.from(bad)), undefined, JSON.stringify(bad));
  assert.equal(tokenFromFile(Buffer.alloc(4097, "a")), undefined);
});

// ------------------------------------------------------------------ answers

test("wake-svc answers map on `error`, not on the status alone (docs/12 D1 contract)", () => {
  assert.deepEqual(wakeResultOf({ status: 202, body: '{"sent":true}' }), { result: "sent", waitS: WAKE_BOOT_WAIT_S });
  assert.deepEqual(wakeResultOf({ status: 429, body: '{"error":"auth_locked","retryAfterS":290}' }), { result: "locked", retryAfterS: 290 });
  assert.deepEqual(wakeResultOf({ status: 429, body: '{"error":"rate_limited","retryAfterS":7}' }), { result: "rate_limited", retryAfterS: 7 });
  assert.deepEqual(wakeResultOf({ status: 429, body: '{"error":"rate_limited"}', retryAfterHeader: "9" }), { result: "rate_limited", retryAfterS: 9 });
  assert.deepEqual(wakeResultOf({ status: 429, body: '{"error":"other","retryAfterS":7}' }), { result: "rate_limited" });
  assert.deepEqual(wakeResultOf({ status: 429, body: "not json" }), { result: "rate_limited" });
  assert.deepEqual(wakeResultOf({ status: 429, body: '{"error":"rate_limited","retryAfterS":-1}' }), { result: "rate_limited" });
  assert.deepEqual(wakeResultOf({ status: 401, body: '{"error":"unauthorized"}' }), { result: "rejected" });
  assert.deepEqual(wakeResultOf({ status: 503, body: '{"error":"send_failed"}' }), { result: "failed" });
  for (const status of [200, 302, 404, 405, 500]) assert.deepEqual(wakeResultOf({ status, body: "" }), { result: "failed" }, String(status));
});

test("texts: Turkish, with the wait where one is known", () => {
  assert.equal(waitText(7), "7 saniye");
  assert.equal(waitText(60), "1 dakika");
  assert.equal(waitText(290), "5 dakika");
  assert.match(wakeMessage({ result: "sent", waitS: 240 }), /^Uyandırma isteği gönderildi\..*yaklaşık 4 dakika/);
  assert.match(wakeMessage({ result: "locked", retryAfterS: 290 }), /kilitledi.*5 dakika sonra/);
  assert.doesNotMatch(wakeMessage({ result: "locked" }), /sonra/);
  assert.match(wakeMessage({ result: "rate_limited", retryAfterS: 8 }), /Az önce.*8 saniye sonra/);
  assert.match(wakeMessage({ result: "rate_limited" }), /biraz bekle/);
  assert.match(wakeMessage({ result: "unreachable" }), /ulaşılamadı/);
  assert.match(wakeMessage({ result: "not_configured" }), /yapılandırılmamış/);
  assert.match(wakeMessage({ result: "rejected" }), /kabul etmedi/);
  assert.match(wakeMessage({ result: "failed" }), /yerine getiremedi/);
  assert.match(wakeMessage({ result: "read_only" }), /salt okunur/);
});

// ------------------------------------------------------------------ against a fake wake-svc

interface Fake {
  server: Server;
  port: number;
  requests: Array<{ method?: string; url?: string; authorization?: string }>;
  answer: (req: IncomingMessage, res: ServerResponse) => void;
}

async function fakeWakeSvc(answer: Fake["answer"]): Promise<Fake> {
  const fake = { requests: [], answer } as unknown as Fake;
  fake.server = createServer((req, res) => {
    fake.requests.push({ method: req.method, url: req.url, authorization: req.headers.authorization });
    req.resume();
    fake.answer(req, res);
  });
  await new Promise<void>((r) => fake.server.listen(0, "127.0.0.1", r));
  fake.port = (fake.server.address() as AddressInfo).port;
  return fake;
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) => (_req: IncomingMessage, res: ServerResponse) => {
  res.writeHead(status, { "Content-Type": "application/json", ...headers });
  res.end(JSON.stringify(body));
};

function client(port: number, o: { file?: string; timeoutMs?: number } = {}) {
  const logs: string[] = [];
  const config: WakeConfig = { wakeUrl: `http://127.0.0.1:${port}/wake`, tokenFile: o.file ?? tokenFile(), timeoutMs: o.timeoutMs ?? 2000 };
  const c = new WakeClient({ config, log: (level, m) => logs.push(`${level}: ${m}`) });
  return { c, logs };
}

const close = (s: Server) => new Promise<void>((r) => s.close(() => r()));

test("sent: one POST /wake with the bearer token from the file; the token is never logged", async () => {
  const fake = await fakeWakeSvc(json(202, { sent: true }));
  try {
    const { c, logs } = client(fake.port);
    assert.equal(c.configured, true);
    assert.deepEqual(await c.wake("tool"), { result: "sent", waitS: WAKE_BOOT_WAIT_S });
    assert.deepEqual(fake.requests, [{ method: "POST", url: "/wake", authorization: `Bearer ${TOKEN}` }]);
    assert.deepEqual(logs, ["info: [shadow-core] wake (tool): sent"]);
  } finally {
    await close(fake.server);
  }
});

test("locked / rate limited / rejected / send failed: wake-svc's answer, its wait passed on; never the token in a log", async () => {
  const cases: Array<[Fake["answer"], unknown]> = [
    [json(429, { error: "auth_locked", retryAfterS: 291 }, { "Retry-After": "291" }), { result: "locked", retryAfterS: 291 }],
    [json(429, { error: "rate_limited", retryAfterS: 8 }, { "Retry-After": "8" }), { result: "rate_limited", retryAfterS: 8 }],
    [json(401, { error: "unauthorized" }, { "WWW-Authenticate": "Bearer" }), { result: "rejected" }],
    [json(503, { error: "send_failed" }), { result: "failed" }],
  ];
  for (const [answer, expected] of cases) {
    const fake = await fakeWakeSvc(answer);
    try {
      const { c, logs } = client(fake.port);
      assert.deepEqual(await c.wake("device phone"), expected);
      assert.equal(fake.requests.length, 1);
      assert.ok(logs.length >= 1 && logs.every((l) => !l.includes(TOKEN)), logs.join("\n"));
      assert.ok(logs.some((l) => l.includes("wake (device phone):")));
    } finally {
      await close(fake.server);
    }
  }
});

test("not configured: no request, `not_configured`", async () => {
  const c = new WakeClient();
  assert.equal(c.configured, false);
  assert.deepEqual(await c.wake("tool"), { result: "not_configured" });
});

test("token file missing, empty or not one line: `not_configured`, wake-svc is not asked", async () => {
  const fake = await fakeWakeSvc(json(202, { sent: true }));
  try {
    for (const file of [join(base, "no-such-token"), tokenFile(""), tokenFile("a\nb\n")]) {
      const { c, logs } = client(fake.port, { file });
      assert.deepEqual(await c.wake("tool"), { result: "not_configured" });
      assert.ok(logs.some((l) => l.startsWith("warn: [shadow-core] wake: CORE_WAKE_TOKEN_FILE")), logs.join("\n"));
    }
    const { c, logs } = client(fake.port, { file: join(base, "no-such-token") });
    await c.wake("tool");
    assert.ok(logs.some((l) => l.includes("(missing)")));
    assert.equal(fake.requests.length, 0);
  } finally {
    await close(fake.server);
  }
});

test("wake-svc not reachable (refused) or not answering in time: `unreachable`", async () => {
  // A port that was just free: connection refused.
  const probe = await fakeWakeSvc(json(202, {}));
  const freePort = probe.port;
  await close(probe.server);
  const refused = client(freePort);
  assert.deepEqual(await refused.c.wake("tool"), { result: "unreachable" });
  assert.ok(refused.logs.some((l) => /wake-svc not reached \(ECONNREFUSED\)/.test(l)), refused.logs.join("\n"));

  // Accepts and never answers: the Core's timeout ends it.
  const silent = await fakeWakeSvc(() => {});
  try {
    const { c, logs } = client(silent.port, { timeoutMs: 150 });
    const t0 = Date.now();
    assert.deepEqual(await c.wake("tool"), { result: "unreachable" });
    assert.ok(Date.now() - t0 < 1500);
    assert.ok(logs.some((l) => l.includes("(timeout)")), logs.join("\n"));
  } finally {
    silent.server.closeAllConnections();
    await close(silent.server);
  }
});

test("an over-long answer is not wake-svc's: `unreachable`", async () => {
  const fake = await fakeWakeSvc((_req, res) => {
    res.writeHead(202, { "Content-Type": "application/json" });
    res.end("x".repeat(10_000));
  });
  try {
    const { c } = client(fake.port);
    assert.deepEqual(await c.wake("tool"), { result: "unreachable" });
  } finally {
    await close(fake.server);
  }
});

// ------------------------------------------------------------------ token file mode (injected stat, no real chmod)

test("token file mode: others' bits or group write = too open; owner/group read (the Pi's 0440 credential) is fine", () => {
  for (const m of [0o400, 0o440, 0o600, 0o640, 0o100440, 0o100600]) assert.equal(tokenFileModeInsecure(m), false, m.toString(8));
  for (const m of [0o644, 0o666, 0o604, 0o460, 0o620, 0o601, 0o602, 0o100644]) assert.equal(tokenFileModeInsecure(m), true, m.toString(8));
});

/** A WakeClient over an injected token file and an injected POST (no network, no real file). */
function fakeClient(o: { platform: NodeJS.Platform; file: TokenFileRead; answer?: WakeAnswer }) {
  const logs: string[] = [];
  const posts: string[] = [];
  const state = { file: o.file, answer: o.answer ?? { status: 202, body: '{"sent":true}' } };
  const c = new WakeClient({
    config: { wakeUrl: "http://127.0.0.1:1/wake", tokenFile: "/run/credentials/shadow-core.service/wake-token", timeoutMs: 100 },
    platform: o.platform,
    readTokenFile: async () => state.file,
    post: async (_url, token) => {
      posts.push(token);
      return state.answer;
    },
    log: (level, m) => logs.push(`${level}: ${m}`),
  });
  return { c, logs, posts, state };
}

const file = (mode: number, token: string = TOKEN, mtimeMs = 1_000): TokenFileRead => {
  const bytes = Buffer.from(`${token}\n`);
  return { bytes, mode: 0o100000 | mode, size: bytes.length, mtimeMs };
};

test("too open token file outside Windows: `not_configured`, wake-svc not asked, one warning with path and mode, never the token", async () => {
  for (const mode of [0o644, 0o666, 0o604, 0o460]) {
    const { c, logs, posts } = fakeClient({ platform: "linux", file: file(mode) });
    for (let i = 0; i < 3; i++) assert.deepEqual(await c.wake("tool"), { result: "not_configured" });
    assert.equal(posts.length, 0);
    const warnings = logs.filter((l) => l.includes("open to others or group-writable"));
    assert.equal(warnings.length, 1, logs.join("\n"));
    assert.ok(warnings[0]!.includes("/run/credentials/shadow-core.service/wake-token"));
    assert.ok(warnings[0]!.includes(`mode ${mode.toString(8).padStart(4, "0")}`), warnings[0]);
    assert.ok(logs.every((l) => !l.includes(TOKEN)), logs.join("\n"));
  }
});

test("token file mode: fixed then broken again warns again; a different bad mode warns again", async () => {
  const { c, logs, posts, state } = fakeClient({ platform: "linux", file: file(0o644) });
  const warned = () => logs.filter((l) => l.includes("open to others")).length;
  await c.wake("tool");
  await c.wake("tool");
  assert.equal(warned(), 1);
  state.file = file(0o666);
  await c.wake("tool");
  assert.equal(warned(), 2);
  state.file = file(0o440);
  assert.deepEqual(await c.wake("tool"), { result: "sent", waitS: WAKE_BOOT_WAIT_S });
  assert.equal(posts.length, 1);
  state.file = file(0o666);
  await c.wake("tool");
  assert.equal(warned(), 3);
});

test("token file mode: 0400 / 0440 / 0600 / 0640 are used outside Windows; on Windows the mode is not checked", async () => {
  for (const mode of [0o400, 0o440, 0o600, 0o640]) {
    const { c, posts } = fakeClient({ platform: "linux", file: file(mode) });
    assert.deepEqual(await c.wake("tool"), { result: "sent", waitS: WAKE_BOOT_WAIT_S }, mode.toString(8));
    assert.deepEqual(posts, [TOKEN]);
  }
  const { c, logs, posts } = fakeClient({ platform: "win32", file: file(0o666) });
  assert.deepEqual(await c.wake("tool"), { result: "sent", waitS: WAKE_BOOT_WAIT_S });
  assert.equal(posts.length, 1);
  assert.ok(!logs.some((l) => l.includes("open to others")));
});

// ------------------------------------------------------------------ 401 memory

test("after a 401 the same token file is not sent again: `rejected` at once, one warning, never the token", async () => {
  const { c, logs, posts } = fakeClient({ platform: "linux", file: file(0o440), answer: { status: 401, body: '{"error":"unauthorized"}' } });
  for (let i = 0; i < 4; i++) assert.deepEqual(await c.wake("tool"), { result: "rejected" });
  assert.equal(posts.length, 1, "only the first wake reaches wake-svc");
  assert.equal(logs.filter((l) => l.includes("refused the Core's token")).length, 1, logs.join("\n"));
  // Every wake keeps its result line, but only the first one is a warning.
  assert.equal(logs.filter((l) => l.startsWith("warn:")).length, 2, logs.join("\n"));
  assert.equal(logs.filter((l) => l === "info: [shadow-core] wake (tool): rejected").length, 3, logs.join("\n"));
  assert.ok(logs.every((l) => !l.includes(TOKEN)), logs.join("\n"));
});

test("overlapping wakes with the same token file share one POST: a wrong token costs wake-svc one try, one warning", async () => {
  let release!: (a: WakeAnswer) => void;
  const posts: string[] = [];
  const logs: string[] = [];
  const c = new WakeClient({
    config: { wakeUrl: "http://127.0.0.1:1/wake", tokenFile: "/run/credentials/shadow-core.service/wake-token", timeoutMs: 100 },
    platform: "linux",
    readTokenFile: async () => file(0o440),
    post: (_url, token) => {
      posts.push(token);
      return new Promise<WakeAnswer>((r) => (release = r));
    },
    log: (level, m) => logs.push(`${level}: ${m}`),
  });
  const pending = [c.wake("tool"), c.wake("device phone"), c.wake("device tablet")];
  await new Promise((r) => setImmediate(r));
  assert.equal(posts.length, 1);
  release({ status: 401, body: "" });
  for (const r of await Promise.all(pending)) assert.deepEqual(r, { result: "rejected" });
  assert.equal(posts.length, 1);
  assert.equal(logs.filter((l) => l.startsWith("warn:")).length, 2, logs.join("\n"));
  assert.deepEqual(await c.wake("tool"), { result: "rejected" });
  assert.equal(posts.length, 1);
});

/** A WakeClient whose token file reads and POSTs each wait until the test releases them, to force any ordering. */
function steppedClient() {
  const reads: Array<(f: TokenFileRead) => void> = [];
  const posts: Array<{ token: string; release: (a: WakeAnswer) => void }> = [];
  const logs: string[] = [];
  const c = new WakeClient({
    config: { wakeUrl: "http://127.0.0.1:1/wake", tokenFile: "/run/credentials/shadow-core.service/wake-token", timeoutMs: 100 },
    platform: "linux",
    readTokenFile: () => new Promise<TokenFileRead>((r) => reads.push(r)),
    post: (_url, token) => new Promise<WakeAnswer>((release) => posts.push({ token, release })),
    log: (level, m) => logs.push(`${level}: ${m}`),
  });
  return { c, reads, posts, logs };
}

const tick = () => new Promise((r) => setImmediate(r));
const TOKEN_B = TOKEN.replace(/^f/, "g");

test("a slow read of an older token file does not hide a newer file's POST: a later wake joins it, no second try", async () => {
  const { c, reads, posts } = steppedClient();
  const w1 = c.wake("tool"); // reads version A, slowly
  const w2 = c.wake("device phone"); // reads version B
  await tick();
  assert.equal(reads.length, 2);
  reads[1]!(file(0o440, TOKEN_B, 2_000));
  await tick();
  reads[0]!(file(0o440, TOKEN, 1_000)); // the old read finishes after B's POST started
  await tick();
  assert.deepEqual(posts.map((p) => p.token), [TOKEN_B, TOKEN]);
  const w3 = c.wake("device tablet"); // B again while POST(B) is still out
  await tick();
  reads[2]!(file(0o440, TOKEN_B, 2_000));
  await tick();
  assert.equal(posts.length, 2, "wake3 joins POST(B) instead of sending B a second time");
  posts[0]!.release({ status: 401, body: "" });
  posts[1]!.release({ status: 401, body: "" });
  assert.deepEqual(await Promise.all([w1, w2, w3]), [{ result: "rejected" }, { result: "rejected" }, { result: "rejected" }]);
  // Both refused versions are remembered, though A's answer came last.
  for (const [token, mtimeMs] of [[TOKEN_B, 2_000], [TOKEN, 1_000]] as const) {
    const w = c.wake("tool");
    await tick();
    reads[reads.length - 1]!(file(0o440, token, mtimeMs));
    assert.deepEqual(await w, { result: "rejected" });
  }
  assert.equal(posts.length, 2);
});

test("401 memory under reverse completion: an older file's later success does not erase the newer file's refusal", async () => {
  const { c, reads, posts } = steppedClient();
  const wA = c.wake("tool");
  const wB = c.wake("device phone");
  await tick();
  reads[0]!(file(0o440, TOKEN, 1_000));
  reads[1]!(file(0o440, TOKEN_B, 2_000));
  await tick();
  assert.deepEqual(posts.map((p) => p.token), [TOKEN, TOKEN_B]);
  posts[1]!.release({ status: 401, body: "" }); // B refused first...
  assert.deepEqual(await wB, { result: "rejected" });
  posts[0]!.release({ status: 202, body: '{"sent":true}' }); // ...then A, older, answers 202
  assert.deepEqual(await wA, { result: "sent", waitS: WAKE_BOOT_WAIT_S });
  const w = c.wake("tool");
  await tick();
  reads[2]!(file(0o440, TOKEN_B, 2_000));
  assert.deepEqual(await w, { result: "rejected" });
  assert.equal(posts.length, 2, "B is still refused: not sent again");
});

test("401 memory is bounded: only the newest refused file versions are remembered", async () => {
  const { c, logs, posts, state } = fakeClient({ platform: "linux", file: file(0o440), answer: { status: 401, body: "" } });
  for (let v = 0; v < 17; v++) {
    state.file = file(0o440, TOKEN, 1_000 + v);
    assert.deepEqual(await c.wake("tool"), { result: "rejected" });
  }
  assert.equal(posts.length, 17);
  state.file = file(0o440, TOKEN, 1_016); // newest: still remembered
  await c.wake("tool");
  assert.equal(posts.length, 17);
  state.file = file(0o440, TOKEN, 1_000); // oldest: forgotten, tried again
  await c.wake("tool");
  assert.equal(posts.length, 18);
  assert.ok(logs.every((l) => !l.includes(TOKEN)), logs.join("\n"));
});

test("too open token file: the per-wake result line is a warning only the first time", async () => {
  const { c, logs } = fakeClient({ platform: "linux", file: file(0o644) });
  for (let i = 0; i < 3; i++) await c.wake("tool");
  assert.equal(logs.filter((l) => l.startsWith("warn:")).length, 2, logs.join("\n"));
  assert.equal(logs.filter((l) => l === "info: [shadow-core] wake (tool): not_configured").length, 2, logs.join("\n"));
});

test("401 memory: the result line of a repeat carries no token either", async () => {
  const { c, logs } = fakeClient({ platform: "linux", file: file(0o440), answer: { status: 401, body: "" } });
  await c.wake("tool");
  await c.wake("tool");
  assert.ok(logs.every((l) => !l.includes(TOKEN)), logs.join("\n"));
});

test("after a 401 a changed token file (content, or only its mtime) is tried again", async () => {
  const { c, logs, posts, state } = fakeClient({ platform: "linux", file: file(0o440), answer: { status: 401, body: "" } });
  assert.deepEqual(await c.wake("tool"), { result: "rejected" });
  assert.deepEqual(await c.wake("tool"), { result: "rejected" });
  assert.equal(posts.length, 1);
  // New token, same length and mtime: only the digest differs, and it goes out.
  const other = TOKEN.replace(/^f/, "g");
  state.file = file(0o440, other);
  state.answer = { status: 202, body: '{"sent":true}' };
  assert.deepEqual(await c.wake("tool"), { result: "sent", waitS: WAKE_BOOT_WAIT_S });
  assert.deepEqual(posts, [TOKEN, other]);
  // Refused again, then only touched (wake-svc's side fixed): tried again.
  state.answer = { status: 401, body: "" };
  assert.deepEqual(await c.wake("tool"), { result: "rejected" });
  assert.deepEqual(await c.wake("tool"), { result: "rejected" });
  assert.equal(posts.length, 3);
  state.file = file(0o440, other, 2_000);
  state.answer = { status: 202, body: '{"sent":true}' };
  assert.deepEqual(await c.wake("tool"), { result: "sent", waitS: WAKE_BOOT_WAIT_S });
  assert.equal(posts.length, 4);
  assert.equal(logs.filter((l) => l.includes("refused the Core's token")).length, 2, "one warning per refused file version");
});

test("after a 401 from the fake wake-svc the second wake does not reach it", async () => {
  const fake = await fakeWakeSvc(json(401, { error: "unauthorized" }));
  try {
    const { c } = client(fake.port);
    assert.deepEqual(await c.wake("tool"), { result: "rejected" });
    assert.deepEqual(await c.wake("tool"), { result: "rejected" });
    assert.equal(fake.requests.length, 1);
  } finally {
    await close(fake.server);
  }
});
