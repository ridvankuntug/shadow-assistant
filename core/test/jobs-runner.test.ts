/**
 * Scheduled jobs (docs/19): the store, the read-only reader, the runner with a clock set by the
 * test, and the model kind. No test waits for real time: `h.now` is the clock, `check()` the timer.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { AgentRunner, TurnCallbacks, TurnRequest, TurnResult } from "../src/agent.js";
import type { AtomicFs } from "../src/atomic-file.js";
import { ConversationLog } from "../src/conversation-log.js";
import { MODEL_JOB_NOTE, modelJobServices, runModelJob, type ModelJobDeps } from "../src/jobs/model.js";
import { createJobReader, JobReadError, type JobReaderDeps } from "../src/jobs/reader.js";
import { JOB_CHECK_MS, JOB_TEXT, JobRunner, type JobRunnerOptions } from "../src/jobs/runner.js";
import { JobStore } from "../src/jobs/store.js";
import { JobFailure, type JobDef, type JobRead, type JobResult, type ModelJobDef, type ReadJobDef } from "../src/jobs/types.js";
import { McpGateway, type GatewaySource } from "../src/mcp-gateway.js";
import type { RaiseInput, RaiseResult } from "../src/notifications.js";
import { wakeServiceDef } from "../src/pc/wake-tool.js";
import { parseServices, type ServiceDef } from "../src/services.js";

const base = mkdtempSync(join(tmpdir(), "shadow-jobs-test-"));
after(() => rmSync(base, { recursive: true, force: true }));
let counter = 0;
const newDir = () => join(base, `d${++counter}`);

const EVENING = new Date(2026, 11, 22, 23, 0);
const at = (h: number, m: number, dayOffset = 0) => new Date(2026, 11, 22 + dayOffset, h, m);
const card = (note = "ok"): JobResult => ({ kind: "card", title: "Başlık", body: "Metin", spoken: "Cümle.", note });

function job(id: JobDef["id"], run: ReadJobDef["run"] = async () => card(), defaultTime = "23:00"): ReadJobDef {
  return { kind: "read", id, title: id === "evening-check" ? "Akşam kontrolü" : "Sabah özeti", hint: "h", defaultTime, timeoutMs: 60_000, reads: { home: { service: "s", tool: "t", args: {} } }, run };
}

interface Harness {
  now: Date;
  raised: RaiseInput[];
  resolved: string[];
  reads: string[];
  logs: string[];
  store: JobStore;
  runner: JobRunner;
  on(id?: string, time?: string): Promise<unknown>;
  outcome(id?: string): string | undefined;
}

async function harness(
  defs: JobDef[],
  o: { dir?: string; now?: Date; read?: (name: string) => Promise<string>; raise?: (i: RaiseInput) => Promise<RaiseResult>; fs?: AtomicFs; model?: JobRunnerOptions["model"]; resolve?: () => Promise<boolean> } = {},
): Promise<Harness> {
  const dir = o.dir ?? newDir();
  const h = { now: o.now ?? at(12, 0), raised: [] as RaiseInput[], resolved: [] as string[], reads: [] as string[], logs: [] as string[] } as Harness;
  h.store = new JobStore({ dir, defs, managers: ["desk"], now: () => h.now, log: (m) => h.logs.push(m), retryDelaysMs: [], ...(o.fs ? { fs: o.fs } : {}) });
  h.runner = new JobRunner({
    defs,
    store: h.store,
    reader: () => async (name) => {
      h.reads.push(name);
      return o.read ? o.read(name) : "text";
    },
    ...(o.model ? { model: o.model } : {}),
    notifications: {
      raise: async (i) => {
        h.raised.push(i);
        return o.raise ? o.raise(i) : ({ ok: true, item: {}, created: true } as RaiseResult);
      },
      resolve: async (source, key) => {
        h.resolved.push(`${source}/${key}`);
        return o.resolve ? o.resolve() : true;
      },
    },
    now: () => h.now,
    log: (m) => h.logs.push(m),
  });
  h.on = (id = "evening-check", time = "23:00") => h.runner.set("desk", id, true, time);
  h.outcome = (id = "evening-check") => h.runner.list().find((j) => j.jobId === id)?.last?.outcome;
  await h.runner.load();
  return h;
}

const fileOf = (dir: string) => join(dir, "jobs.json");
const onDisk = (h: Harness) => JSON.parse(readFileSync(h.store.file, "utf8")) as { jobs: Record<string, { enabled: boolean; last?: { outcome: string; day: string } }> };
const saved = (o: Record<string, unknown> = {}) => ({ version: 1, jobs: { "evening-check": { enabled: true, time: "23:00", since: "2026-01-01T00:00:00.000Z", ...o } } });
const started = (day = "2026-12-22") => saved({ last: { day, startedAt: EVENING.toISOString(), outcome: "started" } });
function dirWith(content: unknown): string {
  const dir = newDir();
  mkdirSync(dir, { recursive: true });
  writeFileSync(fileOf(dir), typeof content === "string" ? content : JSON.stringify(content));
  return dir;
}
const realFs = (over: Partial<AtomicFs>): AtomicFs => ({
  mkdir: (p, x) => fsp.mkdir(p, x),
  open: (p, f, m) => fsp.open(p, f, m),
  rename: (a, b) => fsp.rename(a, b),
  unlink: (p) => fsp.unlink(p),
  readFile: (p, e) => fsp.readFile(p, e),
  readdir: (p) => fsp.readdir(p),
  ...over,
});
const fail = (code: string) => Object.assign(new Error(code), { code });

// ---------------------------------------------------------------- store

test("every job is off by default: nothing is read, nothing raised, no file written", async () => {
  const h = await harness([job("morning-summary", undefined, "09:00"), job("evening-check")]);
  for (const now of [at(9, 0), at(23, 0), at(23, 30)]) {
    h.now = now;
    await h.runner.check();
  }
  assert.deepEqual([h.reads, h.raised, existsSync(h.store.file)], [[], [], false]);
  assert.deepEqual(h.runner.list().map((j) => [j.jobId, j.enabled, j.time, j.last]), [["morning-summary", false, "09:00", undefined], ["evening-check", false, "23:00", undefined]]);
});

test("a corrupt file is moved aside once: every job off, the store still usable", async () => {
  for (const content of ["{", { version: 2, jobs: {} }, saved({ time: "9" }), saved({ last: { day: "x", startedAt: "2026-01-01", outcome: "done" } }), saved({ last: { day: "2026-12-22", startedAt: "2026-01-01", outcome: "odd" } })]) {
    const dir = dirWith(content);
    const h = await harness([job("evening-check")], { dir, now: EVENING });
    await h.runner.check();
    assert.deepEqual([h.reads.length, h.runner.available, h.logs.length], [0, true, 1]);
    assert.ok(readdirSync(dir).some((f) => f.startsWith("jobs.json.corrupt-")));
    assert.deepEqual(await h.on(), { ok: true, changed: true });
  }
});

test("an unreadable file, or a corrupt one that cannot be moved: every job off, nothing written over it", async () => {
  const locked = realFs({ readFile: async () => Promise.reject(fail("EACCES")) });
  const stuck = realFs({ rename: async () => Promise.reject(fail("EACCES")) });
  for (const [fs, content] of [[locked, saved()], [stuck, "{"]] as const) {
    const dir = dirWith(content);
    const before = readFileSync(fileOf(dir), "utf8");
    const h = await harness([job("evening-check")], { dir, fs, now: EVENING });
    await h.runner.check();
    assert.deepEqual([h.runner.available, h.reads.length], [false, 0]);
    assert.deepEqual(await h.on(), { ok: false, code: "internal" });
    assert.equal(readFileSync(fileOf(dir), "utf8"), before);
  }
});

test("set: who may, which job, which time; a failed write changes nothing", async () => {
  let broken = false;
  const fs = realFs({ open: (p, f, m) => (broken ? Promise.reject(fail("ENOSPC")) : fsp.open(p, f, m)) });
  const h = await harness([job("evening-check")], { fs });
  assert.deepEqual(await h.runner.set("phone", "evening-check", true, "23:00"), { ok: false, code: "not_allowed" });
  assert.deepEqual(await h.runner.set("desk", "toString", true, "23:00"), { ok: false, code: "unknown_item" });
  assert.deepEqual(await h.runner.set("desk", "evening-check", true, "24:00"), { ok: false, code: "bad_request" });
  broken = true;
  assert.deepEqual(await h.on(), { ok: false, code: "internal" });
  assert.equal(h.runner.list()[0]?.enabled, false);
  broken = false;
  assert.deepEqual(await h.on(), { ok: true, changed: true });
  const { since } = h.store.get("evening-check");
  h.now = at(23, 10);
  assert.deepEqual(await h.on(), { ok: true, changed: false });
  assert.equal(h.store.get("evening-check").since, since, "a repeat does not move `since`");
});

test("the start is on disk before the first read; without it there is no run", async () => {
  let broken = false;
  const fs = realFs({ open: (p, f, m) => (broken ? Promise.reject(fail("ENOSPC")) : fsp.open(p, f, m)) });
  const seen: Array<string | undefined> = [];
  const h = await harness([job("evening-check", async (read) => (await read("home"), card()))], {
    fs,
    read: async () => {
      seen.push(onDisk(h).jobs["evening-check"]?.last?.outcome);
      return "x";
    },
  });
  await h.on();
  h.now = EVENING;
  broken = true;
  await h.runner.check();
  assert.deepEqual([h.reads.length, h.raised.length, h.outcome()], [0, 0, undefined]);
  broken = false;
  await h.runner.check();
  assert.deepEqual([seen, h.outcome()], [["started"], "done"]);
  assert.equal(onDisk(h).jobs["evening-check"]?.last?.outcome, "done");
});

test("a run cut by a crash: interrupted, not run again, a card only within the 60 minutes and while on", async () => {
  for (const [now, content, cards] of [
    [at(23, 40), started(), 1],
    [at(0, 1, 1), started(), 0],
    [at(23, 40), { ...started(), jobs: { "evening-check": { ...started().jobs["evening-check"], enabled: false } } }, 0],
  ] as const) {
    const h = await harness([job("evening-check")], { dir: dirWith(content), now });
    await h.runner.check();
    await h.runner.check();
    assert.deepEqual([h.reads.length, h.raised.length, h.outcome()], [0, cards, "interrupted"]);
    if (cards) assert.deepEqual([h.raised[0]?.title, h.raised[0]?.body], ["Akşam kontrolü yapılamadı", JOB_TEXT.interrupted]);
    assert.equal(onDisk(h).jobs["evening-check"]?.last?.outcome, "interrupted");
  }
});

// ---------------------------------------------------------------- reader

const services: ServiceDef[] = [
  ...parseServices(
    [
      "services:",
      "  - name: home-assistant",
      "    kind: mcp",
      "    url: http://localhost:1/sse",
      "    permission: read",
      "    confirm_inputs:",
      "      domain: [lock]",
      "    tools:",
      '      "homeassistant__GetLiveContext": read',
      '      "intent__HassTurnOn": write',
      '      "lock__*": confirm',
      '      "off_tool": deny',
      "  - name: vault",
      "    kind: vault",
      "    permission: read",
      "  - name: off",
      "    kind: mcp",
      "    enabled: false",
      "    url: http://localhost:2/sse",
      "    permission: read",
      "    tools:",
      '      "x": read',
    ].join("\n"),
    {},
  ).services,
  { name: "shadow-weather", kind: "weather", enabled: true, permission: "read", tools: [{ pattern: "weather", level: "read" }], confirmInputs: {} },
  { name: "shadow-pc", kind: "pc", enabled: true, permission: "read", tools: [{ pattern: "pc_status", level: "read" }], confirmInputs: {} } as ServiceDef,
  wakeServiceDef(),
];

function readerDeps(over: Partial<JobReaderDeps> = {}) {
  const sent: string[] = [];
  const deps: JobReaderDeps = {
    services,
    remote: {
      callTool: async (s, t) => {
        sent.push(`${s}/${t}`);
        return { text: "raw", isError: false };
      },
    },
    gateway: {
      call: async (s, t) => {
        sent.push(`gw:${s}/${t}`);
        return { content: [], isError: true };
      },
    },
    ...over,
  };
  return { deps, sent };
}

test("the reader refuses everything that is not a named read; nothing reaches a client", async () => {
  const { deps, sent } = readerDeps();
  const read = (service: string, tool: string, args: Record<string, unknown> = {}): JobRead => ({ service, tool, args });
  const reads: Record<string, [JobRead, string]> = {
    write: [read("home-assistant", "intent__HassTurnOn"), "refused"],
    confirm: [read("home-assistant", "lock__open"), "refused"],
    denied: [read("home-assistant", "off_tool"), "refused"],
    unclassified: [read("home-assistant", "something_new"), "refused"],
    risky: [read("home-assistant", "homeassistant__GetLiveContext", { domain: "lock" }), "refused"],
    pc: [read("shadow-pc", "pc_status"), "refused"],
    wake: [read("shadow-wake", "pc_status"), "refused"],
    disabled: [read("off", "x"), "not_configured"],
    missing: [read("nobody", "x"), "not_configured"],
  };
  const r = createJobReader(deps, Object.fromEntries(Object.entries(reads).map(([k, [v]]) => [k, v])), new AbortController().signal);
  for (const [name, [, problem]] of Object.entries(reads)) await assert.rejects(r(name), (e: JobReadError) => e.problem === problem, name);
  for (const name of ["unknown", "toString", "__proto__"]) await assert.rejects(r(name), JobReadError, name);
  assert.deepEqual(sent, []);
});

test("the reader gives the raw text of a remote service and the user text of a built-in one; an error has no text", async () => {
  const args: unknown[] = [];
  const source: GatewaySource = {
    kind: "local",
    service: "shadow-weather",
    tools: [{ name: "weather", description: "d", shape: {}, handler: async (a) => (args.push(a), { text: "for the model", isError: false, user: { text: "Bugün açık.", status: "done" } }) }],
  };
  const reads = { home: { service: "home-assistant", tool: "homeassistant__GetLiveContext", args: {} }, weather: { service: "shadow-weather", tool: "weather", args: {} } };
  const { deps } = readerDeps({ gateway: new McpGateway({ sources: [source] }) });
  const r = createJobReader(deps, reads, new AbortController().signal);
  assert.deepEqual([await r("home"), await r("weather"), args.length], ["raw", "Bugün açık.", 1]);

  for (const callTool of [async () => ({ text: "http://secret", isError: true }), async () => Promise.reject(new Error("http://secret"))]) {
    const bad = createJobReader(readerDeps({ remote: { callTool } }).deps, reads, new AbortController().signal);
    await assert.rejects(bad("home"), (e: JobReadError) => e.problem === "failed" && !e.message.includes("secret"));
  }
  await assert.rejects(createJobReader(readerDeps().deps, reads, new AbortController().signal)("weather"), JobReadError);
});

// ---------------------------------------------------------------- runner

test("runs once a day, late at most 60 minutes; each day's card replaces the last one", async () => {
  const h = await harness([job("evening-check")]);
  await h.on();
  const times: Array<[Date, number]> = [[at(22, 59), 0], [at(23, 0), 1], [at(23, 1), 1], [at(23, 59, 1), 2], [at(0, 0, 3), 2], [at(12, 0, 3), 2]];
  for (const [now, count] of times) {
    h.now = now;
    await h.runner.check();
    assert.equal(h.raised.length, count, now.toISOString());
  }
  assert.deepEqual(h.raised[1], { source: "job", key: "evening-check", urgency: "normal", title: "Başlık", body: "Metin", spoken: "Cümle.", renotify: true });
  assert.deepEqual(h.runner.list()[0]?.last, { day: "2026-12-23", outcome: "done", note: "ok" });
});

test("a day that ran does not run again after a restart or with a new time", async () => {
  const dir = newDir();
  const h = await harness([job("evening-check")], { dir });
  await h.on();
  h.now = EVENING;
  await h.runner.check();
  const again = await harness([job("evening-check")], { dir, now: at(23, 5) });
  await again.runner.check();
  await again.on("evening-check", "23:10");
  again.now = at(23, 10);
  await again.runner.check();
  assert.deepEqual([h.raised.length, again.raised.length], [1, 0]);
  again.now = at(23, 10, 1);
  await again.runner.check();
  assert.equal(again.raised.length, 1);
});

test("nothing to say: the old card goes, no new one", async () => {
  const h = await harness([job("evening-check", async () => ({ kind: "clear", note: "hepsi kapalı" }))]);
  await h.on();
  h.now = EVENING;
  await h.runner.check();
  assert.deepEqual([h.raised, h.resolved, h.outcome()], [[], ["job/evening-check"], "clear"]);
});

test("a failed run raises a card with the job's fixed text; an unexpected error's text goes nowhere", async () => {
  for (const [err, why] of [[new JobFailure("Ev durumu okunamadı."), "Ev durumu okunamadı."], [new Error("http://secret"), JOB_TEXT.failed]] as const) {
    const h = await harness([job("evening-check", () => Promise.reject(err))]);
    await h.on();
    h.now = EVENING;
    await h.runner.check();
    assert.deepEqual([h.raised[0]?.title, h.raised[0]?.body, h.raised[0]?.key, h.outcome()], ["Akşam kontrolü yapılamadı", why, "evening-check", "failed"]);
    assert.equal(h.raised[0]?.spoken, "Akşam kontrolü yapılamadı.");
    assert.ok(!JSON.stringify([h.logs, h.raised, onDisk(h)]).includes("secret"));
  }
});

test("a hidden card is `suppressed`; an inbox that cannot be written is `failed`", async () => {
  for (const [reason, outcome] of [["suppressed", "suppressed"], ["unavailable", "failed"]] as const) {
    const h = await harness([job("evening-check")], { raise: async () => ({ ok: false, reason }) });
    await h.on();
    h.now = EVENING;
    await h.runner.check();
    assert.equal(h.outcome(), outcome);
  }
});

const settle = async () => {
  for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
};
/** Waits until the job's read is open; without a timer, because tests replace those. The disk may be slow. */
const until = async (cond: () => boolean) => {
  const end = performance.now() + 30_000;
  while (!cond() && performance.now() < end) await new Promise((r) => setImmediate(r));
  assert.ok(cond());
};
const hanging = (id: JobDef["id"] = "evening-check", more: Partial<ReadJobDef> = {}): ReadJobDef => ({ ...job(id, async (read) => (await read("home"), card())), ...more });

test("the time limit ends a run whose read ignores the signal; its late result is dropped", async (t) => {
  let answer: (s: string) => void = () => {};
  const h = await harness([hanging()], { read: () => new Promise((r) => (answer = r)) });
  await h.on();
  h.now = EVENING;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const done = h.runner.check();
  await until(() => h.reads.length === 1);
  t.mock.timers.tick(59_999);
  await settle();
  assert.equal(h.raised.length, 0);
  t.mock.timers.tick(1);
  await done;
  answer("late");
  await settle();
  assert.deepEqual([h.raised.length, h.raised[0]?.body, h.outcome()], [1, JOB_TEXT.timeout, "timeout"]);
});

test("switched off during the run: no card, the old one goes; a changed time lets the run end", async () => {
  let answer: (s: string) => void = () => {};
  const read = () => new Promise<string>((r) => (answer = r));
  const off = await harness([hanging()], { read });
  await off.on();
  off.now = EVENING;
  let done = off.runner.check();
  await until(() => off.reads.length === 1);
  assert.deepEqual(await off.runner.set("desk", "evening-check", false, "23:00"), { ok: true, changed: true });
  await done;
  answer("late");
  await settle();
  assert.deepEqual([off.raised, off.resolved.at(-1), off.outcome()], [[], "job/evening-check", "cancelled"]);

  const moved = await harness([hanging()], { read });
  await moved.on();
  moved.now = EVENING;
  done = moved.runner.check();
  await until(() => moved.reads.length === 1);
  await moved.on("evening-check", "23:30");
  answer("x");
  await done;
  moved.now = at(23, 30);
  await moved.runner.check();
  assert.deepEqual([moved.raised.length, moved.outcome(), moved.runner.list()[0]?.time], [1, "done", "23:30"]);
});

test("switched off while its card is being stored: the card is removed after it", async () => {
  const order: string[] = [];
  let stored: () => void = () => {};
  const h = await harness([job("evening-check")], {
    raise: (i) => new Promise((r) => (stored = () => (order.push(`raise ${i.key}`), r({ ok: true } as RaiseResult)))),
    resolve: async () => (order.push("resolve"), true),
  });
  await h.on();
  h.now = EVENING;
  const done = h.runner.check();
  await until(() => h.raised.length === 1);
  order.length = 0;
  const off = h.runner.set("desk", "evening-check", false, "23:00");
  stored(); // the inbox serializes: the raise was asked for first
  await Promise.all([off, done]);
  assert.deepEqual(order, ["raise evening-check", "resolve"]);
});

test("the card of a job that is off is removed as soon as the inbox can be read", async () => {
  let readable = false;
  const h = await harness([job("evening-check")], { resolve: () => (readable ? Promise.resolve(true) : Promise.reject(new Error("unreadable"))) });
  await h.on();
  await h.runner.set("desk", "evening-check", false, "23:00");
  await h.runner.check();
  readable = true;
  await h.runner.check();
  const tries = h.resolved.length;
  await h.runner.check();
  assert.deepEqual([tries, h.resolved.length], [3, 3]);
});

test("two jobs due at once run one after the other; a failed one does not stop the next", async () => {
  const order: string[] = [];
  const slow = (id: JobDef["id"]) =>
    job(id, async () => {
      order.push(`${id} in`);
      await settle();
      order.push(`${id} out`);
      if (id === "morning-summary") throw new Error("x");
      return card();
    });
  const h = await harness([slow("morning-summary"), slow("evening-check")]);
  await h.on("morning-summary");
  await h.on();
  h.now = EVENING;
  await Promise.all([h.runner.check(), h.runner.check()]);
  assert.deepEqual(order, ["morning-summary in", "morning-summary out", "evening-check in", "evening-check out"]);
});

test("the timer checks every 30 seconds; close stops the run, which the next start reports", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const dir = newDir();
  const h = await harness([hanging()], { dir, read: () => new Promise(() => {}) });
  await h.on();
  h.runner.start();
  await h.runner.check();
  h.now = EVENING;
  t.mock.timers.tick(JOB_CHECK_MS);
  await until(() => h.reads.length === 1);
  await h.runner.close();
  assert.deepEqual([h.raised.length, onDisk(h).jobs["evening-check"]?.last?.outcome], [0, "started"]);
  h.now = at(23, 0, 1);
  t.mock.timers.tick(JOB_CHECK_MS);
  await settle();
  assert.equal(h.reads.length, 1);

  const next = await harness([hanging()], { dir, now: at(23, 2) });
  next.runner.start();
  await next.runner.check();
  assert.deepEqual([next.raised.map((r) => r.body), next.reads.length], [[JOB_TEXT.interrupted], 0]);
  await next.runner.close();
});

// ---------------------------------------------------------------- office days (T84.1); 2026-12-22 is a Tuesday

const morning = (run?: ReadJobDef["run"]): ReadJobDef => ({ ...job("morning-summary", run, "09:00"), officeTime: "07:45" });
const setOffice = (h: Harness, days: number[], o: { time?: string; office?: string; enabled?: boolean } = {}) =>
  h.runner.set("desk", "morning-summary", o.enabled ?? true, o.time ?? "09:00", { time: o.office ?? "07:45", days });
const savedMorning = (o: Record<string, unknown> = {}) => ({ version: 1, jobs: { "morning-summary": { enabled: true, time: "09:00", since: "2026-01-01T00:00:00.000Z", ...o } } });
const morningOnDisk = (h: Harness) => (JSON.parse(readFileSync(h.store.file, "utf8")) as { jobs: Record<string, Record<string, unknown>> }).jobs["morning-summary"];
const runAt = async (h: Harness, ...times: Date[]) => {
  for (const now of times) {
    h.now = now;
    await h.runner.check();
  }
  return h.raised.length;
};

test("a record from before office days runs at its one time every day; neither loading, running nor an old client's save adds `office`", async () => {
  const dir = dirWith(savedMorning());
  const before = readFileSync(fileOf(dir), "utf8");
  const h = await harness([morning()], { dir, now: at(6, 0) });
  assert.equal(readFileSync(fileOf(dir), "utf8"), before);
  assert.deepEqual(h.runner.list()[0]?.office, { time: "07:45", days: [] });
  for (let d = 0; d < 7; d++) assert.equal(await runAt(h, at(7, 45, d), at(8, 59, d), at(9, 0, d), at(9, 30, d)), d + 1);
  await h.on("morning-summary", "08:30");
  assert.deepEqual([morningOnDisk(h)?.time, "office" in (morningOnDisk(h) ?? {})], ["08:30", false]);
});

test("office days: 07:45 on the marked days, 09:00 on the others, once a day, also after a restart", async () => {
  const dir = newDir();
  const h = await harness([morning()], { dir, now: at(6, 0) });
  assert.deepEqual(await setOffice(h, [5, 2, 4]), { ok: true, changed: true });
  assert.deepEqual(morningOnDisk(h)?.office, { time: "07:45", days: [2, 4, 5] });
  assert.equal(await runAt(h, at(7, 45), at(8, 0), at(9, 0), at(9, 30)), 1); // Tuesday
  assert.equal(await runAt(h, at(7, 45, 1), at(8, 59, 1)), 1); // Wednesday
  assert.equal(await runAt(h, at(9, 0, 1), at(9, 1, 1)), 2);

  // Restarts on Thursday, an office day: late within the 60 minutes, once; a later one does nothing.
  for (const [now, count] of [[at(8, 20, 2), 1], [at(8, 30, 2), 0], [at(9, 0, 2), 0]] as const) {
    const next = await harness([morning()], { dir, now });
    await next.runner.check();
    assert.equal(next.raised.length, count, now.toISOString());
  }
  // Friday: up again after the 60 minutes of 07:45. The day is skipped, also at 09:00.
  assert.equal(await runAt(await harness([morning()], { dir, now: at(8, 45, 3) }), at(8, 45, 3), at(9, 0, 3), at(9, 30, 3)), 0);
});

test("days or times changed after the run: not a second time that day", async () => {
  for (const change of [(h: Harness) => setOffice(h, []), (h: Harness) => setOffice(h, [2], { office: "08:30" }), (h: Harness) => setOffice(h, [], { time: "08:10" })]) {
    const h = await harness([morning()], { now: at(6, 0) });
    await setOffice(h, [2]);
    assert.equal(await runAt(h, at(7, 45)), 1);
    h.now = at(8, 0);
    assert.deepEqual(await change(h), { ok: true, changed: true });
    assert.equal(await runAt(h, at(8, 0), at(8, 10), at(8, 30), at(9, 0), at(9, 30)), 1);
  }
});

test("days changed before the run: today moves to its new time; one already past starts the next such day", async () => {
  const unmarked = await harness([morning()], { now: at(6, 0) });
  await setOffice(unmarked, [2]);
  unmarked.now = at(7, 30);
  await setOffice(unmarked, []);
  assert.equal(await runAt(unmarked, at(7, 45), at(8, 59)), 0);
  assert.equal(await runAt(unmarked, at(9, 0)), 1);

  const marked = await harness([morning()], { now: at(6, 0) });
  await setOffice(marked, []);
  await marked.on("morning-summary", "09:00");
  marked.now = at(8, 0);
  await setOffice(marked, [2]);
  assert.equal(await runAt(marked, at(8, 0), at(9, 0), at(9, 30)), 0);
  assert.equal(await runAt(marked, at(9, 0, 1), at(7, 45, 7)), 2);

  // Taken back at once: today is at 09:00 again.
  const back = await harness([morning()], { now: at(6, 0) });
  await back.on("morning-summary", "09:00");
  back.now = at(8, 0);
  await setOffice(back, [2]);
  await setOffice(back, []);
  assert.equal(await runAt(back, at(8, 1), at(9, 0)), 1);
});

test("switched on, or moved to a time just past, within the 60 minutes: today does not start at once", async () => {
  const off = await harness([morning()], { dir: dirWith(savedMorning({ enabled: false })), now: at(9, 20) });
  await off.on("morning-summary", "09:00");
  assert.equal(await runAt(off, at(9, 20), at(9, 59)), 0);
  assert.equal(await runAt(off, at(9, 0, 1)), 1);

  const moved = await harness([morning()], { dir: dirWith(savedMorning({ office: { time: "07:45", days: [2] } })), now: new Date(2026, 11, 22, 7, 46, 10) });
  await setOffice(moved, [2], { office: "07:46" });
  assert.equal(await runAt(moved, at(7, 47), at(9, 0)), 0);
});

test("a change of other weekdays just after today's time does not lose today's run", async () => {
  const h = await harness([morning()], { now: at(6, 0) });
  await setOffice(h, [2]);
  const { since } = h.store.get("morning-summary");
  h.now = new Date(2026, 11, 22, 7, 45, 10); // due, not looked at yet
  await setOffice(h, [2, 4]);
  await setOffice(h, [2, 4], { time: "09:30" });
  assert.equal(h.store.get("morning-summary").since, since);
  assert.equal(await runAt(h, at(7, 46), at(9, 30)), 1);

  // Yesterday marked shortly after midnight does not start yesterday's run.
  const night = await harness([morning()], { now: at(0, 10) });
  await setOffice(night, [], { office: "23:30" });
  night.now = at(0, 10, 1);
  await setOffice(night, [2], { office: "23:30" });
  assert.equal(await runAt(night, at(0, 11, 1)), 0);
});

test("a client from before office days changes the switch and the other days' time, never the marks", async () => {
  const h = await harness([morning()], { now: at(6, 0) });
  await setOffice(h, [2, 4]);
  await h.runner.set("desk", "morning-summary", false, "09:00");
  await h.on("morning-summary", "10:00");
  assert.deepEqual(h.runner.list().map((j) => [j.enabled, j.time, j.office]), [[true, "10:00", { time: "07:45", days: [2, 4] }]]);
  assert.deepEqual(morningOnDisk(h)?.office, { time: "07:45", days: [2, 4] });
  assert.equal(await runAt(h, at(7, 45), at(10, 0)), 1);
  assert.equal(await runAt(h, at(7, 45, 1), at(10, 0, 1)), 2);
});

test("office days: a repeat changes nothing, a job with one time refuses them, a failed write keeps the old ones", async () => {
  let broken = false;
  const fs = realFs({ open: (p, f, m) => (broken ? Promise.reject(fail("ENOSPC")) : fsp.open(p, f, m)) });
  const h = await harness([morning(), job("evening-check")], { fs, now: at(6, 0) });
  await setOffice(h, [2, 4]);
  assert.deepEqual(await setOffice(h, [4, 2]), { ok: true, changed: false });
  const office = { time: "07:45", days: [1] };
  assert.deepEqual(await h.runner.set("phone", "morning-summary", true, "09:00", office), { ok: false, code: "not_allowed" });
  assert.deepEqual(await h.runner.set("desk", "evening-check", true, "23:00", office), { ok: false, code: "bad_request" });
  assert.deepEqual(await setOffice(h, [8]), { ok: false, code: "bad_request" });
  broken = true;
  assert.deepEqual(await setOffice(h, [1]), { ok: false, code: "internal" });
  assert.deepEqual(h.runner.list().map((j) => j.office), [{ time: "07:45", days: [2, 4] }, undefined]);
});

test("the stored office days: read back, malformed ones make the file corrupt, ignored on a job with one time", async () => {
  const office = { time: "07:45", days: [2] };
  const h = await harness([morning()], { dir: dirWith(savedMorning({ office })), now: at(7, 45) });
  await h.runner.check();
  assert.deepEqual([h.raised.length, h.runner.list()[0]?.office], [1, office]);
  for (const bad of [null, { time: "07:45" }, { time: "7:45", days: [2] }, { time: "07:45", days: [9] }]) {
    const dir = dirWith(savedMorning({ office: bad }));
    const c = await harness([morning()], { dir, now: at(9, 0) });
    await c.runner.check();
    assert.deepEqual([c.reads.length, c.logs.length, readdirSync(dir).filter((f) => f.includes(".corrupt-")).length], [0, 1, 1]);
  }
  const one = await harness([job("evening-check")], { dir: dirWith(saved({ office: { time: "07:45", days: [2] } })), now: at(7, 45) });
  assert.equal(await runAt(one, at(7, 45), at(23, 0)), 1);
});

test("an office-day run cut by a crash is reported within the 60 minutes of that day's own time", async () => {
  const last = { day: "2026-12-22", startedAt: at(7, 45).toISOString(), outcome: "started" };
  for (const [now, cards] of [[at(8, 44), 1], [at(9, 10), 0]] as const) {
    const h = await harness([morning()], { dir: dirWith(savedMorning({ office: { time: "07:45", days: [2] }, last })), now });
    assert.equal(await runAt(h, now, at(9, 30)), cards);
    assert.deepEqual([h.reads.length, h.outcome("morning-summary")], [0, "interrupted"]);
  }
});

// ---------------------------------------------------------------- model jobs

const modelDef: ModelJobDef = {
  kind: "model",
  id: "morning-summary",
  title: "Deneme",
  hint: "h",
  defaultTime: "23:00",
  timeoutMs: 60_000,
  prompt: "Evi özetle.",
  tools: [{ service: "home-assistant", tool: "homeassistant__GetLiveContext" }],
};

function modelDeps(script: (req: TurnRequest, cb: TurnCallbacks) => Promise<Partial<TurnResult> | void>, over: Partial<ModelJobDeps> = {}) {
  const calls: TurnRequest[] = [];
  const agent: AgentRunner = {
    async runTurn(req, cb) {
      calls.push(req);
      return { text: "", inputTokens: 1, outputTokens: 1, durationMs: 1, ...((await script(req, cb)) ?? {}) };
    },
  };
  const deps: ModelJobDeps = {
    agent,
    services,
    model: "m",
    isLimitText: (x) => x.startsWith("You've hit your limit"),
    stt: { transcribe: async () => ({ text: "" }) },
    tts: { synthesize: async (x) => ({ mime: "audio/wav", data: Buffer.from(x) }), voices: async () => ({ default: "v", voices: ["v"] }) },
    log: new ConversationLog(newDir()),
    logger: { info: () => {}, warn: () => {} },
    ...over,
  };
  return { deps, calls };
}
const use = (req: TurnRequest, name: string) => req.canUseTool(name, {}, { signal: req.signal, toolUseID: name } as never);

test("a model job can use its own tools only, also of the ones that are read elsewhere", async () => {
  const seen: Record<string, string> = {};
  const { deps, calls } = modelDeps(async (req, cb) => {
    for (const name of ["home-assistant__homeassistant__GetLiveContext", "home-assistant__intent__HassTurnOn", "home-assistant__something", "vault__read_note", "memory__memory_list", "shadow-pc__pc_status"])
      seen[name] = (await use(req, `mcp__${name}`)).behavior;
    cb.onDelta("Ev sakin.");
  });
  // What index.ts would hand over by mistake must not reach the turn.
  const leaky = { ...deps, memory: { relevant: () => assert.fail("memory read") }, limitRetry: {} } as unknown as ModelJobDeps;
  const { turnId, ...result } = (await runModelJob(leaky, modelDef, new AbortController().signal)) as { turnId: string };
  assert.deepEqual(result, { kind: "answer", text: "Ev sakin.", logged: true });
  assert.equal(typeof turnId, "string");
  assert.deepEqual(Object.entries(seen).filter(([, b]) => b === "allow").map(([n]) => n), ["home-assistant__homeassistant__GetLiveContext"]);
  assert.equal(Object.keys(seen).length, 6);
  assert.deepEqual([calls[0]?.mcpServerNames, calls[0]?.prompt, calls[0]?.resume], [["home-assistant"], `${MODEL_JOB_NOTE}\nEvi özetle.`, undefined]);
});

test("a model job cannot make a tool `read` that the Core's rules do not", () => {
  const bad = [["home-assistant", "intent__HassTurnOn"], ["home-assistant", "*"], ["shadow-pc", "pc_status"], ["shadow-wake", "pc_wake"], ["off", "x"]] as const;
  for (const [service, tool] of bad) assert.throws(() => modelJobServices([...modelDef.tools, { service, tool }], services), JobFailure, tool);
  assert.deepEqual(modelJobServices(modelDef.tools, services).map((s) => [s.name, s.permission, s.tools.length]), [["home-assistant", "confirm", 1]]);
});

test("a model job at the usage limit or the daily threshold is skipped: no card, not tried again that day", async () => {
  for (const over of [{ open: () => false }, {}]) {
    const { deps, calls } = modelDeps(async (_req, cb) => cb.onDelta("You've hit your limit · resets 5pm"), over);
    const h = await harness([modelDef], { model: (def, signal) => runModelJob(deps, def, signal) });
    await h.on("morning-summary");
    h.now = EVENING;
    await h.runner.check();
    h.now = at(23, 30);
    await h.runner.check();
    assert.deepEqual([h.raised, h.outcome("morning-summary"), calls.length], [[], "skipped", over.open ? 0 : 1]);
  }
});

test("a model job's answer is its card; no answer, an error or the time limit is a failed run", async (t) => {
  const run = async (script: Parameters<typeof modelDeps>[0], during?: () => Promise<void>) => {
    const { deps, calls } = modelDeps(script);
    const h = await harness([modelDef], { model: (def, signal) => runModelJob(deps, def, signal) });
    await h.on("morning-summary");
    h.now = EVENING;
    const done = h.runner.check();
    if (during) {
      await until(() => calls.length === 1);
      await during();
    }
    await done;
    return [h.raised[0]?.title, h.raised[0]?.body, h.outcome("morning-summary")];
  };
  assert.deepEqual(await run(async (_r, cb) => cb.onDelta("Ev sakin.")), ["Deneme", "Ev sakin.", "done"]);
  assert.deepEqual(await run(async () => {}), ["Deneme yapılamadı", JOB_TEXT.failed, "failed"]);
  assert.deepEqual(await run(async (_r, cb) => (cb.onDelta("yarım"), { error: "x" })), ["Deneme yapılamadı", JOB_TEXT.failed, "failed"]);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  assert.deepEqual(await run(() => new Promise(() => {}), async () => t.mock.timers.tick(60_000)), ["Deneme yapılamadı", JOB_TEXT.timeout, "timeout"]);
});
