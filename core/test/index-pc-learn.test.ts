/**
 * T37: the wiring in index.ts, run for real: the Core as a child process with CORE_PC_LEARNING on and off, asked over
 * its WebSocket and shut down. Everything it could read or reach is this test's: the environment is built from nothing
 * (no `.env`, no inherited variables), the home and Claude folders are temporary, the login file is a dummy, there are
 * no services, no PC and no persistent model session, and no request here needs a model.
 */
import assert from "node:assert/strict";
import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { WebSocket } from "ws";
import { PC_LEARNED_RULES, PC_LEARNED_RULES_FILE } from "../src/learn/pc-rules.js";
import { pcSignatureOf } from "../src/learn/pc-extract.js";
import { LearnedRuleStore } from "../src/learn/store.js";
import { PcPermissionStore } from "../src/pc/permissions.js";
import { PROTOCOL_VERSION, type ServerFrame } from "../src/protocol.js";
import { parseRouterConfig } from "../src/router-config.js";

const base = mkdtempSync(join(tmpdir(), "shadow-index-pc-learn-"));
after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
const CORE = fileURLToPath(new URL("..", import.meta.url));
const TOKEN = "test-token-not-a-secret";
const TIMEOUT_MS = 60_000;

/** A data folder with an app row (off), an approved rule and one that was made active by hand although it says "açma". */
async function dataDir(name: string): Promise<{ root: string; rules: string }> {
  const root = join(base, name);
  const dir = join(root, "data", "fast-path");
  mkdirSync(dir, { recursive: true });
  const permissions = new PcPermissionStore({ dir: join(root, "data", "pc"), managers: [] });
  await permissions.load();
  assert.ok((await permissions.recordRefusal({ action: "open_app", kind: "app", id: "Valve.Steam", label: "Steam" })).ok);
  const store = new LearnedRuleStore({ dir, config: parseRouterConfig("version: 1"), kind: PC_LEARNED_RULES });
  for (const word of ["açıver", "açma"]) {
    for (let i = 0; i < 3; i++) {
      await store.observe({ tokens: ["<hedef>", word], service: "shadow-pc", tool: "pc_open_app", domains: [], keywords: [], binding: { target: "hedef" }, signature: pcSignatureOf("pc_open_app") });
    }
  }
  const rules = join(dir, PC_LEARNED_RULES_FILE);
  const file = JSON.parse(readFileSync(rules, "utf8")) as { rules: Array<Record<string, unknown>> };
  for (const r of file.rules) Object.assign(r, { status: "active", activatedAt: "2026-01-01T00:00:00.000Z", activatedBy: "pc" });
  writeFileSync(rules, JSON.stringify(file));
  return { root, rules };
}

async function freePort(): Promise<number> {
  const s = createServer().listen(0, "127.0.0.1");
  await once(s, "listening");
  const { port } = s.address() as AddressInfo;
  s.close();
  await once(s, "close");
  return port;
}

async function start(t: TestContext, root: string, extra: NodeJS.ProcessEnv) {
  const home = join(root, "home");
  mkdirSync(join(home, ".claude"), { recursive: true });
  writeFileSync(join(home, ".claude", ".credentials.json"), JSON.stringify({ claudeAiOauth: { expiresAt: Date.now() + 86_400_000 } }));
  writeFileSync(join(root, "empty.env"), "");
  writeFileSync(join(root, "services.yaml"), "services: []\n");
  // Windows cannot send a signal to a child: a message stands in for Ctrl+C.
  const preload = join(root, "stop.mjs");
  writeFileSync(preload, 'process.on("message", () => { process.disconnect(); process.emit("SIGTERM", "SIGTERM"); });\n');
  const port = await freePort();
  const system = Object.fromEntries(["PATH", "Path", "SystemRoot", "TEMP", "TMP", "TMPDIR"].flatMap((k) => (process.env[k] !== undefined ? [[k, process.env[k]]] : [])));
  const child: ChildProcess = fork(join(CORE, "src", "index.ts"), [], {
    cwd: CORE,
    execArgv: ["--import", "tsx", "--import", pathToFileURL(preload).href],
    silent: true,
    env: {
      ...system,
      HOME: home,
      USERPROFILE: home,
      APPDATA: home,
      LOCALAPPDATA: home,
      CLAUDE_CONFIG_DIR: join(home, ".claude"),
      SHADOW_ENV_FILE: join(root, "empty.env"),
      SHADOW_SERVICES_FILE: join(root, "services.yaml"),
      SHADOW_DATA_DIR: join(root, "data"),
      CORE_HOST: "127.0.0.1",
      CORE_PORT: String(port),
      CORE_AGENT_PERSISTENT: "off",
      CORE_MEMORY: "off",
      CORE_WEB_SEARCH: "off",
      CORE_AGENT_TOKEN: "x".repeat(64),
      CORE_AGENT_SOURCE: "127.0.0.1",
      DEVICE_TOKEN_PC: TOKEN,
      ...extra,
    },
  });
  let out = "";
  child.stdout?.on("data", (d: Buffer) => (out += d.toString()));
  child.stderr?.on("data", (d: Buffer) => (out += d.toString()));
  const exited = once(child, "exit") as Promise<[number | null]>;
  t.after(() => void (child.exitCode === null && child.kill()));
  const connect = async (): Promise<WebSocket> => {
    for (;;) {
      if (child.exitCode !== null) throw new Error(`the Core ended early:\n${out}`);
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      const ok = await new Promise<boolean>((r) => ws.once("open", () => r(true)).once("error", () => r(false)));
      if (ok) return ws;
      await new Promise((r) => setTimeout(r, 100));
    }
  };
  const ws = await connect();
  const frames: ServerFrame[] = [];
  ws.on("message", (d) => void frames.push(JSON.parse(String(d)) as ServerFrame));
  const next = async <T extends ServerFrame["type"]>(type: T): Promise<Extract<ServerFrame, { type: T }>> => {
    for (;;) {
      const f = frames.find((x): x is Extract<ServerFrame, { type: T }> => x.type === type);
      if (f) return f;
      if (child.exitCode !== null || ws.readyState !== WebSocket.OPEN) throw new Error(`no ${type}; got ${JSON.stringify(frames)}\n${out}`);
      await new Promise((r) => setTimeout(r, 20));
    }
  };
  ws.send(JSON.stringify({ type: "hello", protocol: PROTOCOL_VERSION, token: TOKEN }));
  const stop = async () => {
    child.send("stop");
    return (await exited)[0];
  };
  return { send: (f: object) => ws.send(JSON.stringify(f)), next, stop, log: () => out };
}

const statuses = (file: string) => (JSON.parse(readFileSync(file, "utf8")) as { rules: Array<{ tokens: string[]; status: string }> }).rules.map((r) => [r.tokens[1], r.status]);

test("CORE_PC_LEARNING=on: the rules are loaded, listed, matched without a model, and written at shutdown", { timeout: TIMEOUT_MS }, async (t) => {
  const { root, rules } = await dataDir("on");
  const core = await start(t, root, { CORE_PC_LEARNING: "on" });
  core.send({ type: "dev_list", id: "l1" });
  const { items } = await core.next("dev");
  assert.deepEqual(items.map((i) => [i.itemId.slice(0, 5), i.rule?.tokens[1], i.status]).sort(), [["r-lp-", "açma", "suspended"], ["r-lp-", "açıver", "active"]].sort());
  // No PC is connected: the answer is tier 0's own.
  core.send({ type: "user_text", id: "t1", text: "Steam'i açıver" });
  assert.match((await core.next("assistant_done")).text, /Bu komut şu an çalışmıyor/);
  assert.match(core.log(), /learning of PC phrasings: on \(1 active learned rules\)/);
  // The suspension made at load is only in memory so far.
  assert.equal(await core.stop(), 0, core.log());
  assert.deepEqual(statuses(rules), [["açıver", "active"], ["açma", "suspended"]]);
  assert.doesNotMatch(core.log(), /fatal|timed out/i);
});

test("CORE_PC_LEARNING not set: the file is not read or written and nothing of it is shown", { timeout: TIMEOUT_MS }, async (t) => {
  const { root, rules } = await dataDir("off");
  const before = readFileSync(rules, "utf8");
  const core = await start(t, root, {});
  core.send({ type: "dev_list", id: "l1" });
  assert.deepEqual((await core.next("dev")).items, []);
  assert.equal(await core.stop(), 0, core.log());
  assert.equal(readFileSync(rules, "utf8"), before);
  assert.doesNotMatch(core.log(), /PC phrasing|CORE_PC_LEARNING|fatal/);
});

test("CORE_PC_LEARNING=on without /agent: one warning, no rule file", { timeout: TIMEOUT_MS }, async (t) => {
  const root = join(base, "no-agent");
  mkdirSync(join(root, "data"), { recursive: true });
  const core = await start(t, root, { CORE_PC_LEARNING: "on", CORE_AGENT_TOKEN: "", CORE_AGENT_SOURCE: "" });
  assert.equal(await core.stop(), 0, core.log());
  assert.match(core.log(), /CORE_PC_LEARNING is on, but/);
  assert.equal(existsSync(join(root, "data", "fast-path", PC_LEARNED_RULES_FILE)), false);
});
