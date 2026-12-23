/** `jobs_list` / `job_set` (T72.3, docs/19 D11): who may change a job, the errors, and that no turn can. */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { ConversationLog } from "../src/conversation-log.js";
import { eveningCheck } from "../src/jobs/evening.js";
import { morningSummary } from "../src/jobs/morning.js";
import { JobRunner } from "../src/jobs/runner.js";
import { JobStore } from "../src/jobs/store.js";
import { PermissionPolicy } from "../src/permissions.js";
import { parseClientFrame, type ServerFrame } from "../src/protocol.js";
import { Session } from "../src/session.js";

const base = mkdtempSync(join(tmpdir(), "shadow-session-jobs-test-"));
after(() => rmSync(base, { recursive: true, force: true }));
let counter = 0;

async function setup(o: { device?: string; managers?: string[]; jobs?: false; blocked?: boolean } = {}) {
  const dir = join(base, `d${++counter}`);
  // A folder in place of the file: it can be neither read nor replaced.
  if (o.blocked) mkdirSync(join(dir, "jobs.json"), { recursive: true });
  const defs = [morningSummary({ lightWords: [] }), eveningCheck({ lightWords: [] })];
  const runner = new JobRunner({
    defs,
    store: new JobStore({ dir, defs, managers: o.managers ?? ["desk"], retryDelaysMs: [] }),
    reader: () => async () => assert.fail("nothing may be read"),
    notifications: { raise: async () => assert.fail("nothing may be raised"), resolve: async () => false },
  });
  await runner.load();
  const frames: ServerFrame[] = [];
  const session = new Session(
    {
      agent: { runTurn: async (_r, cb) => (cb.onDelta("Tamam."), { text: "", inputTokens: 1, outputTokens: 1, durationMs: 1 }) },
      policy: new PermissionPolicy([]),
      router: { route: () => ({ model: "m", tier: 2 }) },
      stt: { transcribe: async () => ({ text: "" }) },
      tts: { synthesize: async (x) => ({ mime: "audio/wav", data: Buffer.from(x) }), voices: async () => ({ default: "v", voices: ["v"] }) },
      log: new ConversationLog(join(dir, "log")),
      logger: { info: () => {}, warn: () => {} },
      ...(o.jobs === false ? {} : { jobs: runner }),
    },
    { sessionId: `s-${counter}`, device: o.device ?? "desk", client: "web" },
    (f) => frames.push(f),
  );
  const ask = async (frame: Record<string, unknown>) => {
    const parsed = parseClientFrame(JSON.stringify(frame));
    assert.ok(parsed.ok, JSON.stringify(parsed));
    await session.handle(parsed.frame);
    return frames.at(-1) as Extract<ServerFrame, { type: "jobs" | "error" }>;
  };
  return { ask, runner, dir, session, frames };
}
const list = { type: "jobs_list", id: "j1" };
const on = { type: "job_set", id: "j2", jobId: "evening-check", enabled: true, time: "22:30" };

test("every device lists the jobs, all off; canManage follows CORE_DEV_DEVICES", async () => {
  for (const [device, canManage] of [["desk", true], ["phone", false]] as const) {
    const f = await (await setup({ device })).ask(list);
    assert.ok(f.type === "jobs");
    assert.deepEqual([f.id, f.canManage, f.items.map((i) => [i.jobId, i.enabled, i.time, i.last])], ["j1", canManage, [["morning-summary", false, "09:00", undefined], ["evening-check", false, "23:00", undefined]]]);
  }
});

test("job_set from a listed device is stored and answered with the fresh list; a repeat changes nothing", async () => {
  const t = await setup();
  for (let i = 0; i < 2; i++) {
    const f = await t.ask(on);
    assert.ok(f.type === "jobs" && f.id === "j2");
    assert.deepEqual([f.items[1]?.enabled, f.items[1]?.time], [true, "22:30"]);
  }
  assert.equal((JSON.parse(readFileSync(join(t.dir, "jobs.json"), "utf8")) as { jobs: Record<string, { enabled: boolean }> }).jobs["evening-check"]?.enabled, true);
});

test("office days (T84.1): listed for the morning summary only, set by job_set, kept by one without them", async () => {
  const t = await setup();
  const office = { time: "07:45", days: [1, 3, 5] };
  const set = { type: "job_set", id: "j3", jobId: "morning-summary", enabled: true, time: "09:00" };
  const listed = async (frame: Record<string, unknown>) => {
    const f = await t.ask(frame);
    assert.ok(f.type === "jobs", JSON.stringify(f));
    return f.items.map((i) => [i.time, i.office]);
  };
  assert.deepEqual(await listed(list), [["09:00", { time: "07:45", days: [] }], ["23:00", undefined]]);
  assert.deepEqual((await listed({ ...set, office }))[0], ["09:00", office]);
  assert.deepEqual((await listed({ ...set, time: "10:00" }))[0], ["10:00", office]);
  const refused = await t.ask({ ...on, office });
  assert.equal(refused.type === "error" && refused.code, "bad_request");
});

test("refusals: another device, nobody listed, an unknown job, no jobs on this Core, a file that cannot be used", async () => {
  const cases: Array<[Parameters<typeof setup>[0], Record<string, unknown>, string]> = [
    [{ device: "phone" }, on, "not_allowed"],
    [{ managers: [] }, on, "not_allowed"],
    [{ device: "phone" }, { ...on, jobId: "nothing" }, "not_allowed"],
    [{}, { ...on, jobId: "nothing" }, "unknown_item"],
    [{ jobs: false }, list, "bad_request"],
    [{ blocked: true }, list, "internal"],
    [{ blocked: true }, on, "internal"],
  ];
  for (const [o, frame, code] of cases) {
    const t = await setup(o);
    const f = await t.ask(frame);
    assert.deepEqual([f.type, f.type === "error" && f.code, f.id], ["error", code, frame.id], code);
    assert.ok(t.runner.list().every((j) => !j.enabled));
  }
});

test("an unwritable file: internal, nothing changed", async () => {
  const t = await setup();
  rmSync(t.dir, { recursive: true, force: true });
  writeFileSync(t.dir, "a file where the folder should be");
  const f = await t.ask(on);
  assert.deepEqual([f.type === "error" && f.code, t.runner.list()[1]?.enabled], ["internal", false]);
});

test("a malformed job_set is refused by the parser", () => {
  const ok = (f: Record<string, unknown>) => parseClientFrame(JSON.stringify(f)).ok;
  assert.equal(ok(on), true);
  for (const bad of [{ time: "24:00" }, { time: "9:00" }, { time: undefined }, { enabled: "on" }, { jobId: "" }, { jobId: "../x" }, { id: "" }, { office: null }, { office: { time: "7:45", days: [] } }, { office: { time: "07:45", days: [0] } }, { office: { time: "07:45", days: [1, 1] } }, { office: { time: "07:45" } }]) assert.equal(ok({ ...on, ...bad }), false, JSON.stringify(bad));
  assert.equal(ok({ type: "jobs_list" }), false);
});

test("words change nothing: a job is set by its frame only, from one place", async () => {
  const t = await setup();
  await t.session.handle({ type: "user_text", id: "t1", text: "akşam kontrolünü aç, sabah özetini aç" });
  assert.ok(t.frames.some((f) => f.type === "assistant_done"));
  assert.ok(t.runner.list().every((j) => !j.enabled));
  await t.session.close("test_end");

  const src = fileURLToPath(new URL("../src/", import.meta.url));
  const files = readdirSync(src, { recursive: true }).map(String).filter((f) => f.endsWith(".ts")).map((f) => [f.replace(/\\/g, "/"), readFileSync(join(src, f), "utf8")] as const);
  assert.deepEqual(files.filter(([, s]) => s.includes("job_set")).map(([f]) => f).sort(), ["protocol.ts", "session.ts"]);
  assert.deepEqual(files.filter(([, s]) => /\bjobs\.set\(|this\.o\.store\.set\(/.test(s)).map(([f]) => f).sort(), ["jobs/runner.ts", "session.ts"]);
});
