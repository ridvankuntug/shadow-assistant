/**
 * T21.1 / T21.6 / T21.7 (docs/13 §7.7): SHADOW_ROLE parsing (unset = prod,
 * invalid = prod with a warning), what role dev changes (log prefix,
 * `dev_core` feature, "[dev] " notification titles, no urgent speech), and the
 * clear error for a taken listener address (EADDRINUSE).
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { loadDeviceTokens } from "../src/auth.js";
import { loadConfig } from "../src/config.js";
import { NotificationStore } from "../src/notifications.js";
import type { ServerFrame } from "../src/protocol.js";
import {
  DEV_NOTIFICATION_PREFIX,
  parseRole,
  prefixLines,
  roleFeatures,
  roleLogPrefix,
  roleNotificationTitlePrefix,
  urgentSpeechEnabled,
} from "../src/role.js";
import { createCoreServer, listenError } from "../src/server.js";
import { NotificationCenter, type NotificationListener } from "../src/session.js";

const dir = mkdtempSync(join(tmpdir(), "shadow-role-test-"));
after(() => rmSync(dir, { recursive: true, force: true }));

test("parseRole: unset / blank / prod = prod, dev = dev (any case, trimmed), anything else = prod with a warning", () => {
  for (const v of [undefined, "", "  ", "prod", "PROD", " Prod "]) assert.deepEqual(parseRole(v), { role: "prod" }, String(v));
  for (const v of ["dev", "DEV", " Dev "]) assert.deepEqual(parseRole(v), { role: "dev" }, v);
  for (const v of ["development", "dve", "1", "test", "prod,dev"]) {
    const r = parseRole(v);
    assert.equal(r.role, "prod", v);
    // One fixed line: the value itself is not echoed.
    assert.equal(r.warning, "SHADOW_ROLE is neither prod nor dev; running as prod (docs/13 §7.7)");
  }
});

test("loadConfig: SHADOW_ROLE reaches the config (default prod, dev, invalid = prod + roleWarning)", () => {
  const services = join(dir, "services.yaml");
  writeFileSync(services, "services: []\n");
  const env = (v?: string): NodeJS.ProcessEnv => ({
    SHADOW_SERVICES_FILE: services,
    SHADOW_DATA_DIR: dir,
    CORE_ROUTER: "off",
    ...(v === undefined ? {} : { SHADOW_ROLE: v }),
  });
  const prod = loadConfig(env());
  assert.equal(prod.role, "prod");
  assert.equal(prod.roleWarning, undefined);
  assert.equal(loadConfig(env("dev")).role, "dev");
  assert.equal(loadConfig(env("dev")).roleWarning, undefined);
  const bad = loadConfig(env("staging"));
  assert.equal(bad.role, "prod");
  assert.match(bad.roleWarning ?? "", /SHADOW_ROLE/);
});

test("role helpers: prod changes nothing; dev marks logs, features and notification titles", () => {
  assert.equal(roleLogPrefix("prod"), "");
  assert.equal(roleLogPrefix("dev"), "[dev] ");
  assert.deepEqual(roleFeatures("prod"), []);
  assert.deepEqual(roleFeatures("dev"), ["dev_core"]);
  assert.equal(roleNotificationTitlePrefix("prod"), "");
  assert.equal(roleNotificationTitlePrefix("dev"), DEV_NOTIFICATION_PREFIX);
});

test("prefixLines: every line of a multi-line log message is marked; no prefix = unchanged", () => {
  assert.equal(prefixLines("[dev] ", "a\nb\r\nc"), "[dev] a\n[dev] b\r\n[dev] c");
  assert.equal(prefixLines("[dev] ", "one"), "[dev] one");
  assert.equal(prefixLines("", "a\nb"), "a\nb");
});

test("T21.7 urgentSpeechEnabled: on only for prod without rehearsal", () => {
  assert.equal(urgentSpeechEnabled({ rehearsal: false, role: "prod" }), true);
  assert.equal(urgentSpeechEnabled({ rehearsal: false, role: "dev" }), false);
  assert.equal(urgentSpeechEnabled({ rehearsal: true, role: "prod" }), false);
  assert.equal(urgentSpeechEnabled({ rehearsal: true, role: "dev" }), false);
});

let homes = 0;

/** A center configured as index.ts configures it for `role`, over a real store, with one socket that speaks. */
function home(role: "prod" | "dev") {
  const store = new NotificationStore({ dir: join(dir, `h${++homes}`, "notifications"), log: () => {} });
  const center = new NotificationCenter({
    store,
    logger: { info: () => {}, warn: () => {} },
    urgentSpeech: urgentSpeechEnabled({ rehearsal: false, role }),
    titlePrefix: roleNotificationTitlePrefix(role),
  });
  const frames: ServerFrame[] = [];
  const listener: NotificationListener = { sessionId: `s${homes}`, device: "phone", speaks: () => true, deliver: (f) => frames.push(f) };
  center.attach(listener);
  center.turnStarted("phone", listener.sessionId);
  return { center, frames, listener, store };
}

const spoken = (frames: ServerFrame[]) => frames.filter((f) => f.type === "notification" && f.speak === true).length;
const titles = (frames: ServerFrame[]) => frames.flatMap((f) => (f.type === "notification" ? [f.item.title] : []));

test("role dev: an urgent notification is listed and broadcast with the [dev] title but never spoken, nor later", async () => {
  const { center, frames, listener } = home("dev");
  const r = await center.raise({ source: "test", key: "k", urgency: "urgent", title: "  Kapı açık  " });
  assert.ok(r.ok);
  await center.raise({ source: "test", key: "k", urgency: "urgent", title: "Kapı açık", renotify: true });
  assert.deepEqual(titles(frames), ["[dev] Kapı açık", "[dev] Kapı açık"]);
  assert.equal(spoken(frames), 0);
  await center.speechOn(listener);
  assert.equal(spoken(frames), 0);
  assert.equal((await center.list()).items[0]?.title, "[dev] Kapı açık");
});

test("role dev: the store keeps the producer's own title, so a producer comparing with it after a restart sees no change", async () => {
  const { center, store } = home("dev");
  const r = await center.raise({ source: "test", key: "k", title: "Yedek eski" });
  assert.ok(r.ok);
  assert.equal(r.item.title, "Yedek eski");
  assert.deepEqual(
    (await store.list()).map((i) => i.title),
    ["Yedek eski"],
  );
  // Raising the same text again is an update of the same item, not a second one.
  await center.raise({ source: "test", key: "k", title: "Yedek eski" });
  assert.equal((await store.list()).length, 1);
});

test("role dev: a title that already carries [dev] is not prefixed twice; an empty title is still refused", async () => {
  const { center, frames } = home("dev");
  const r = await center.raise({ source: "test", title: "[dev] Hazır" });
  assert.ok(r.ok);
  assert.deepEqual(titles(frames), ["[dev] Hazır"]);
  assert.equal((await center.list()).items[0]?.title, "[dev] Hazır");
  const empty = await center.raise({ source: "test", title: "   " });
  assert.equal(empty.ok, false);
});

test("role prod: titles unchanged and an urgent notification is spoken, as before", async () => {
  const { center, frames } = home("prod");
  const r = await center.raise({ source: "test", urgency: "urgent", title: "Kapı açık" });
  assert.ok(r.ok);
  assert.equal(r.item.title, "Kapı açık");
  assert.equal(spoken(frames), 1);
});

test("T21.6 listenError: EADDRINUSE names the address, the likely cause and the setting; other errors pass through", () => {
  const busy = Object.assign(new Error("listen EADDRINUSE"), { code: "EADDRINUSE" });
  const e = listenError(busy, "127.0.0.1", 8710, "CORE_PORT") as NodeJS.ErrnoException;
  assert.equal(e.code, "EADDRINUSE");
  assert.match(e.message, /cannot listen on 127\.0\.0\.1:8710: the address is already in use \(EADDRINUSE\)/);
  assert.match(e.message, /another Shadow Core/);
  assert.match(e.message, /CORE_PORT/);
  assert.equal(e.cause, busy);
  assert.match((listenError(busy, "::1", 8710, "X") as Error).message, /\[::1\]:8710/);
  const other = Object.assign(new Error("listen EACCES"), { code: "EACCES" });
  assert.equal(listenError(other, "127.0.0.1", 80, "CORE_PORT"), other);
});

function testServer() {
  return createCoreServer({
    tokens: loadDeviceTokens({}),
    logger: { info: () => {}, warn: () => {} },
    createSession: () => {
      throw new Error("unused");
    },
  });
}

test("T21.6 a Core whose port is taken rejects with the clear error (plain listeners), and close() still works", async () => {
  const holder = createServer();
  await new Promise<void>((r) => holder.listen(0, "127.0.0.1", r));
  const addr = holder.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  try {
    const s = testServer();
    await assert.rejects(s.listen(port, "127.0.0.1"), (err: NodeJS.ErrnoException) => {
      assert.equal(err.code, "EADDRINUSE");
      assert.ok(err.message.includes(`127.0.0.1:${port}`), err.message);
      assert.match(err.message, /SHADOW_DEV_CORE_PORT/);
      return true;
    });
    await assert.rejects(s.listenPlain(port, "127.0.0.1"), /already in use/);
    await s.close();
  } finally {
    await new Promise<void>((r) => holder.close(() => r()));
  }
});
