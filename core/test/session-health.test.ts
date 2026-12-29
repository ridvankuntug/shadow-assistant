/** `health_list` / `health_set` / `health_delete` (T101, docs/21 D6): who may change a type, the errors, and that no turn can. All values are invented. */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { ConversationLog } from "../src/conversation-log.js";
import { HealthStore } from "../src/health/store.js";
import { PermissionPolicy } from "../src/permissions.js";
import { parseClientFrame, type ServerFrame } from "../src/protocol.js";
import { Session } from "../src/session.js";

const base = mkdtempSync(join(tmpdir(), "shadow-session-health-test-"));
after(() => rmSync(base, { recursive: true, force: true }));
let counter = 0;
const NOON = Date.UTC(2026, 2, 15, 9);

async function setup(o: { device?: string; managers?: string[]; health?: false; unreadable?: boolean } = {}) {
  const root = join(base, `d${++counter}`);
  const dir = join(root, "health");
  if (o.unreadable) mkdirSync(join(dir, "settings.json"), { recursive: true });
  const store = new HealthStore({ dir, managers: o.managers ?? ["desk"], now: () => NOON, retryDelaysMs: [] });
  await store.load();
  const frames: ServerFrame[] = [];
  const logs: string[] = [];
  const session = new Session(
    {
      agent: { runTurn: async (_r, cb) => (cb.onDelta("Tamam."), { text: "", inputTokens: 1, outputTokens: 1, durationMs: 1 }) },
      policy: new PermissionPolicy([]),
      router: { route: () => ({ model: "m", tier: 2 }) },
      stt: { transcribe: async () => ({ text: "" }) },
      tts: { synthesize: async (x) => ({ mime: "audio/wav", data: Buffer.from(x) }), voices: async () => ({ default: "v", voices: ["v"] }) },
      log: new ConversationLog(join(root, "log")),
      logger: { info: (m) => logs.push(m), warn: (m) => logs.push(m) },
      ...(o.health === false ? {} : { health: store }),
    },
    { sessionId: `s-${counter}`, device: o.device ?? "desk", client: "web" },
    (f) => frames.push(f),
  );
  const ask = async (frame: Record<string, unknown>) => {
    const parsed = parseClientFrame(JSON.stringify(frame));
    assert.ok(parsed.ok, JSON.stringify(parsed));
    await session.handle(parsed.frame);
    return frames.at(-1) as Extract<ServerFrame, { type: "health" | "error" }>;
  };
  return { ask, store, dir, session, frames, logs };
}
const list = { type: "health_list", id: "h1" };
const off = { type: "health_set", id: "h2", typeId: "sleep", enabled: false };
const del = { type: "health_delete", id: "h3", typeId: "steps" };
const steps = { type: "steps", records: [{ id: "a", start: NOON - 1000, modified: NOON, values: { count: 5 } }], deleted: [], days: {} };

test("every device lists the types, all on; canManage follows CORE_DEV_DEVICES; sync once there was one", async () => {
  for (const [device, canManage] of [["desk", true], ["phone", false]] as const) {
    const t = await setup({ device });
    const f = await t.ask(list);
    assert.ok(f.type === "health");
    assert.deepEqual([f.id, f.canManage, f.items.length, f.items.every((i) => i.enabled), "sync" in f], ["h1", canManage, 57, true, false]);
    assert.deepEqual(f.items[0], { typeId: "steps", label: "Adım", group: "Hareket", enabled: true });
    await t.store.upload(steps);
    await t.store.done("phone", false);
    const g = await t.ask(list);
    assert.ok(g.type === "health");
    assert.deepEqual([g.items[0]?.last, g.sync], ["2026-03-15", { at: NOON, device: "phone", backfill: false }]);
  }
});

test("set and delete reach the store, are answered with the fresh list and logged", async () => {
  const t = await setup();
  await t.store.upload(steps);
  for (let i = 0; i < 2; i++) {
    const f = await t.ask(off);
    assert.ok(f.type === "health" && f.id === "h2");
    assert.equal(f.items.find((x) => x.typeId === "sleep")?.enabled, false);
  }
  assert.equal(t.store.status().on.includes("sleep"), false);
  const f = await t.ask(del);
  assert.ok(f.type === "health" && f.id === "h3");
  assert.deepEqual([f.items[0]?.enabled, f.items[0]?.last, existsSync(join(t.dir, "steps"))], [true, undefined, false]);
  assert.deepEqual(t.logs, ["[shadow-core] health sleep: off, by device desk", "[shadow-core] health steps: deleted, by device desk"]);
});

test("refusals: another device, nobody listed, an unknown type, no store on this Core, files that cannot be read", async () => {
  const cases: Array<[Parameters<typeof setup>[0], Record<string, unknown>, string]> = [
    [{ device: "phone" }, off, "not_allowed"],
    [{ device: "phone" }, del, "not_allowed"],
    [{ managers: [] }, del, "not_allowed"],
    [{ device: "phone" }, { ...del, typeId: "nothing" }, "not_allowed"],
    [{}, { ...off, typeId: "nothing" }, "unknown_item"],
    [{}, { ...del, typeId: "constructor" }, "unknown_item"],
    [{ health: false }, list, "bad_request"],
    [{ unreadable: true }, list, "internal"],
    [{ unreadable: true }, off, "internal"],
    [{ unreadable: true }, del, "internal"],
  ];
  for (const [o, frame, code] of cases) {
    const t = await setup(o);
    if (!o?.unreadable) await t.store.upload(steps);
    const f = await t.ask(frame);
    assert.deepEqual([f.type, f.type === "error" && f.code, f.id], ["error", code, frame.id], code);
    if (!o?.unreadable) assert.deepEqual([t.store.status().on.length, existsSync(join(t.dir, "steps"))], [57, true]);
  }
});

test("a malformed frame is refused by the parser", () => {
  const ok = (f: Record<string, unknown>) => parseClientFrame(JSON.stringify(f)).ok;
  for (const f of [off, del]) {
    assert.equal(ok(f), true);
    for (const bad of [{ typeId: "" }, { typeId: "../x" }, { typeId: "__proto__" }, { typeId: 5 }, { id: "" }]) assert.equal(ok({ ...f, ...bad }), false, JSON.stringify(bad));
  }
  assert.equal(ok({ ...off, enabled: "no" }), false);
  assert.equal(ok({ type: "health_list" }), false);
});

test("words change nothing: a type is switched and deleted by its frames only, from one place", async () => {
  const t = await setup();
  await t.store.upload(steps);
  await t.session.handle({ type: "user_text", id: "t1", text: "uyku verisini kapat, adım geçmişini sil" });
  assert.ok(t.frames.some((f) => f.type === "assistant_done"));
  assert.deepEqual([t.store.status().on.length, existsSync(join(t.dir, "steps"))], [57, true]);
  await t.session.close("test_end");

  const src = fileURLToPath(new URL("../src/", import.meta.url));
  const files = readdirSync(src, { recursive: true }).map(String).filter((f) => f.endsWith(".ts")).map((f) => [f.replace(/\\/g, "/"), readFileSync(join(src, f), "utf8")] as const);
  const uses = (re: RegExp) => files.filter(([, s]) => re.test(s)).map(([f]) => f).sort();
  assert.deepEqual(uses(/health_(set|delete)/), ["protocol.ts", "session.ts"]);
  assert.deepEqual(uses(/\bhealth(Data|Store)?\.(set|remove)\(/), ["session.ts"]);
  const router = readFileSync(fileURLToPath(new URL("../../router.yaml", import.meta.url)), "utf8");
  assert.doesNotMatch(router, /shadow-health|health_/);
});
