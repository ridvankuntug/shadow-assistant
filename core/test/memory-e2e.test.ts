/**
 * Memory loop end to end with a fake model (docs/06 §Test strategy, M9; plan
 * T26.1): teach → idle pass → recall (`<hafiza>` block and brief) → panel
 * (`memory_list` frame) → forget (`memory_forget` tool, `memory_delete` frame)
 * → the next pass does not learn it again → a T5 `lesson` (`memory_note`).
 *
 * Real parts: Session, ConversationLog, DeviceRegistry (with the brief +
 * lessons composed as in index.ts), DeviceMaintenance (idle trigger),
 * MemoryExtractor, MemoryStore and the memory tools, all on a temp folder.
 * Fake parts: the provider (live attempts answer "Tamam."; the one-shot
 * extraction call returns queued ops) and the extractor's clock (to pass
 * the 10-minute spacing rule). No SDK, no network.
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, type PathLike } from "node:fs";
import * as realFsP from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { AtomicFs } from "../src/atomic-file.js";
import { ConversationLog, type SessionLog } from "../src/conversation-log.js";
import { DeviceRegistry } from "../src/device-registry.js";
import type { LocalToolResult } from "../src/mcp-gateway.js";
import { MemoryExtractor, type ExtractReason, type ExtractResult } from "../src/memory/extractor.js";
import { BRIEF_HEADING, DeviceMaintenance, formatBrief, formatLessons, LESSONS_HEADING } from "../src/memory/lifecycle.js";
import { textHash } from "../src/memory/match.js";
import { MemoryStore } from "../src/memory/store.js";
import { memoryTools } from "../src/memory/tools.js";
import type {
  AttemptHandle,
  AttemptOutcome,
  AttemptRequest,
  ModelProvider,
  OneShotRequest,
  OneShotResult,
  OpenSessionOptions,
  ProviderCapabilities,
  ProviderSession,
} from "../src/model-provider.js";
import { PermissionPolicy } from "../src/permissions.js";
import type { ServerFrame } from "../src/protocol.js";
import type { Router } from "../src/router.js";
import { parseServices } from "../src/services.js";
import { Session } from "../src/session.js";

const base = mkdtempSync(join(tmpdir(), "shadow-memory-e2e-"));
const sessions: Session[] = [];
const closers: Array<() => unknown> = [];
after(async () => {
  await Promise.all(sessions.map((s) => s.close("test_end")));
  for (const c of closers) await c();
  rmSync(base, { recursive: true, force: true });
});

const MIN = 60_000;
const DEVICE = "browser";

/** A live session of the fake model: records every prompt, answers "Tamam.". */
class FakeLive implements ProviderSession {
  readonly provider = "fake";
  sessionId: string | undefined;
  model: string;
  busy = false;
  isClosed = false;
  readonly attempts: AttemptRequest[] = [];
  constructor(
    readonly opts: OpenSessionOptions,
    n: number,
  ) {
    this.model = opts.model;
    this.sessionId = opts.resume ?? `fake-${n}`;
  }
  ready(): Promise<void> {
    return Promise.resolve();
  }
  runAttempt(req: AttemptRequest): AttemptHandle {
    this.attempts.push(req);
    const out: AttemptOutcome = {
      text: "Tamam.",
      inputTokens: 10,
      outputTokens: 2,
      durationMs: 1,
      status: "ok",
      model: req.model,
      warm: true,
      queryAgeMs: 1,
      doneMs: 1,
    };
    const done = Promise.resolve().then(() => {
      req.callbacks.onDelta("Tamam.");
      return out;
    });
    return { done, settled: done, sent: Promise.resolve(true) };
  }
  async appendNote(): Promise<boolean> {
    return true;
  }
  async setModel(m: string): Promise<void> {
    this.model = m;
  }
  async interrupt(): Promise<void> {}
  close(): void {
    this.isClosed = true;
  }
}

/** The fake model: live sessions plus the one-shot extraction call (queued answers). */
class FakeProvider implements ModelProvider {
  readonly id = "fake";
  readonly capabilities: ProviderCapabilities = { setModel: true, compact: false, notes: true, resume: true };
  readonly sessions: FakeLive[] = [];
  readonly oneShots: OneShotRequest[] = [];
  readonly answers: unknown[] = [];
  openSession(o: OpenSessionOptions): FakeLive {
    const s = new FakeLive(o, this.sessions.length + 1);
    this.sessions.push(s);
    return s;
  }
  async oneShot(req: OneShotRequest): Promise<OneShotResult> {
    this.oneShots.push(req);
    const json = this.answers.shift() ?? { ops: [] };
    return { status: "ok", text: "", json, inputTokens: 100, outputTokens: 20, model: req.model };
  }
  /** Every prompt the live model received, oldest first. */
  prompts(): string[] {
    return this.sessions.flatMap((s) => s.attempts.map((a) => a.text));
  }
  current(): FakeLive {
    const s = this.sessions.at(-1);
    assert.ok(s, "a live session was opened");
    return s;
  }
}

const services = parseServices(
  ["services:", "  - name: home-assistant", "    kind: mcp", "    url: http://localhost:1/sse", "    permission: confirm"].join("\n"),
  {},
).services;
const tier2: Router = { route: () => ({ model: "m2", tier: 2 }) };

let caseNo = 0;

/** The memory loop wired as index.ts wires it, with a fake model. */
async function setup(o: { atomicFs?: AtomicFs } = {}) {
  const dir = join(base, `case-${++caseNo}`);
  const memoryDir = join(dir, "memory");
  // The extractor's clock: 1 s behind at start so the first turns are past the cursor; tests move it on.
  let offset = -1000;
  const now = () => Date.now() + offset;
  const provider = new FakeProvider();
  const store = new MemoryStore({
    dir: memoryDir,
    retryDelaysMs: [],
    ...(o.atomicFs ? { atomicFs: o.atomicFs } : {}),
    onChange: (c) => {
      // `registry` is assigned below, before any write can happen.
      if (c.briefChanged) registry.briefChanged();
    },
  });
  const registry = new DeviceRegistry({
    provider,
    model: "m1",
    prewarm: false,
    systemAppend: async () =>
      [formatBrief(await store.briefForPrompt()), formatLessons(await store.lessonsForPrompt())].filter(Boolean).join("\n\n"),
  });
  // The conversation log, with a handle on each session log for the barrier below.
  const sessionLogs: SessionLog[] = [];
  const log = new (class extends ConversationLog {
    override session(sessionId: string): SessionLog {
      const l = super.session(sessionId);
      sessionLogs.push(l);
      return l;
    }
  })(dir);
  const extractor = new MemoryExtractor({ store, provider, dataDir: dir, model: "haiku", now });
  await extractor.init();

  // Every pass result, so a test can wait for the idle pass that did the work.
  const passes: Array<{ reason: ExtractReason; result: ExtractResult }> = [];
  const maintenance = new DeviceMaintenance({
    extractor: {
      maybeRun: async (device, reason) => {
        // Barrier: the log writes queued by the turns are on disk before the pass reads them
        // (the idle delay is 10 ms here, not minutes; a slow disk must not turn into too_few_turns).
        await Promise.all(sessionLogs.map((l) => l.flush()));
        const result = await extractor.maybeRun(device, reason);
        passes.push({ reason, result });
        return result;
      },
      noteModelTurn: (device) => extractor.noteModelTurn(device),
      noteUsageLimit: (until) => extractor.noteUsageLimit(until),
    },
    provider,
    summaryModel: "haiku",
    compactAtTokens: 0,
    idleExtractMs: 10,
  });
  closers.push(() => maintenance.close(), () => registry.close());

  const frames: ServerFrame[] = [];
  const session = new Session(
    {
      agent: {
        runTurn: () => {
          throw new Error("the legacy runner is not used here");
        },
      },
      registry,
      policy: new PermissionPolicy(services, {}),
      router: tier2,
      stt: { transcribe: async () => ({ text: "" }) },
      tts: { synthesize: async () => ({ mime: "audio/wav", data: Buffer.from("") }), voices: async () => ({ default: "v", voices: ["v"] }) },
      log,
      logger: { info: () => {}, warn: () => {} },
      memory: store,
      maintenance,
    },
    { sessionId: `e2e${caseNo}`, device: DEVICE },
    (f) => frames.push(f),
  );
  sessions.push(session);

  const tools = new Map(memoryTools(store).map((t) => [t.name, t]));
  let turnNo = 0;
  return {
    dir,
    memoryDir,
    provider,
    store,
    frames,
    session,
    passes,
    /** Moves the extractor's clock (the 10-minute spacing of two passes). */
    advance: (ms: number) => {
      offset += ms;
    },
    say: (text: string) => session.handle({ type: "user_text", id: `t${++turnNo}`, text }),
    /** A memory tool call as the gateway runs it after the permission gate. */
    tool: (name: string, args: Record<string, unknown>): Promise<LocalToolResult> => {
      const t = tools.get(name);
      assert.ok(t, `tool ${name}`);
      return t.handler(args, {} as never);
    },
    /** The memory frame answering request `id`. */
    frame: async (req: { type: "memory_list"; id: string } | { type: "memory_delete"; id: string; entryId: string }) => {
      await session.handle(req);
      const f = frames.filter((x) => x.type === "memory" || x.type === "error").at(-1);
      assert.ok(f && f.type === "memory" && f.id === req.id, `memory frame for ${req.id}: ${JSON.stringify(f)}`);
      return f;
    },
    read: (p: PathLike) => (existsSync(p) ? readFileSync(p, "utf8") : ""),
  };
}

/** Waits until a pass ended with `done` (the idle timer runs it after the last turn). */
async function donePass(passes: ReadonlyArray<{ result: ExtractResult }>, count: number): Promise<Extract<ExtractResult, { status: "done" }>> {
  for (let i = 0; i < 400; i++) {
    const done = passes.filter((p) => p.result.status === "done");
    if (done.length >= count) return done[count - 1]?.result as Extract<ExtractResult, { status: "done" }>;
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.fail(`no done pass #${count}: ${JSON.stringify(passes)}`);
}

const ALIAS = "Otomodos = oturma odası";
const NAME = "Kullanıcının adı Rıdvan.";
const LESSON = "kombiyi kapatmak → önce onay iste.";

test("memory loop: teach, recall, panel, forget, the next pass does not re-add, a tightening lesson", async () => {
  const h = await setup();
  const ev = join(h.memoryDir, "notes", "ev.md");
  const brief = join(h.memoryDir, "brief.md");
  const dersler = join(h.memoryDir, "notes", "dersler.md");
  const index = () => JSON.parse(h.read(join(h.memoryDir, "index.json"))) as { entries: Record<string, { kind: string }>; forgotten: { hash: string }[] };

  // 1. Teach: two model turns, then the idle pass; the fake extraction model proposes an alias and the user's name.
  h.provider.answers.push({
    ops: [
      { op: "add", kind: "alias", text: ALIAS, keywords: ["otomodos", "oturma odasi"] },
      { op: "add", kind: "identity", text: NAME, keywords: ["ridvan"] },
    ],
  });
  await h.say("Otomodos oturma odası demek, bunu hatırla.");
  await h.say("Benim adım Rıdvan.");
  assert.deepEqual(await donePass(h.passes, 1), { status: "done", added: 2, updated: 0, deleted: 0, rejected: 0 });
  assert.equal(h.provider.oneShots.length, 1);
  assert.match(h.provider.oneShots[0]?.prompt ?? "", /Otomodos oturma odası demek/, "the pass read the conversation log");
  assert.match(h.read(ev), /^- Otomodos = oturma odası \^m-[0-9a-f]{6}$/m);
  assert.match(h.read(brief), /^- Kullanıcının adı Rıdvan\. \^m-[0-9a-f]{6}$/m);
  const alias = (await h.store.entries()).find((e) => e.text === ALIAS);
  const name = (await h.store.entries()).find((e) => e.text === NAME);
  assert.ok(alias && name);
  assert.deepEqual([index().entries[alias.id]?.kind, index().entries[name.id]?.kind], ["alias", "identity"]);
  // The first session started without a brief (it was empty then).
  assert.equal(h.provider.sessions[0]?.opts.systemAppend, undefined);

  // 2. Recall: the brief change restarts the query with the brief in its system prompt; the alias goes in the turn's <hafiza> block once.
  await h.say("Otomodos'un ışığını yüzde 40 yap");
  assert.equal(h.provider.sessions.length, 2, "a new query after the brief changed");
  assert.equal(h.provider.current().opts.systemAppend, `${BRIEF_HEADING}\n<dis_veri kaynak="hafıza">- ${NAME}</dis_veri>`);
  assert.equal(h.provider.prompts().at(-1), `<hafiza>\n- ${ALIAS}\n</hafiza>\nOtomodos'un ışığını yüzde 40 yap`);
  await h.say("Otomodos ışığını kapat");
  assert.equal(h.provider.prompts().at(-1), "Otomodos ışığını kapat", "once per conversation");

  // 3. Panel: the memory_list frame shows the brief and the alias (no keywords or provenance).
  const list = await h.frame({ type: "memory_list", id: "m1" });
  assert.deepEqual(list.brief.entries, [{ id: name.id, text: NAME }]);
  assert.deepEqual(
    list.topics.find((t) => t.topic === "ev")?.entries.map((e) => [e.id, e.text]),
    [[alias.id, ALIAS]],
  );
  assert.equal(JSON.stringify(list).includes("keywords"), false);

  // 4. Forget. Voice: "Otomodos'u unut" → the model lists, picks the id and calls memory_forget (with the text).
  await h.say("Otomodos'u unut");
  const listed = await h.tool("memory_list", { query: "otomodos" });
  assert.equal(listed.isError, false);
  assert.ok(listed.text.includes(`[${alias.id}] (alias) ${ALIAS}`));
  const forgot = await h.tool("memory_forget", { ids: [alias.id], text: ALIAS });
  assert.equal(forgot.isError, false);
  assert.match(forgot.text, /1 kayıt unutuldu/);
  // UI: the brief entry is deleted from the panel.
  const afterDelete = await h.frame({ type: "memory_delete", id: "m2", entryId: name.id });
  assert.deepEqual(afterDelete.brief.entries, []);
  assert.deepEqual(afterDelete.topics.find((t) => t.topic === "ev")?.entries, []);
  assert.doesNotMatch(h.read(ev), /Otomodos/);
  assert.doesNotMatch(h.read(brief), /Rıdvan/);
  assert.equal(existsSync(join(h.memoryDir, "forget-pending.json")), false, "the forget completed");
  const tombstones = index().forgotten.map((f) => f.hash);
  assert.ok(tombstones.includes(textHash(ALIAS)) && tombstones.includes(textHash(NAME)), "both tombstoned");
  assert.equal(JSON.stringify(index()).includes("Otomodos"), false, "tombstones hold hashes only");
  // The brief deletion restarts the query: the next session has no brief, and no <hafiza> block.
  await h.say("Otomodos'un ışığını aç");
  assert.equal(h.provider.sessions.length, 3);
  assert.equal(h.provider.current().opts.systemAppend, undefined);
  assert.equal(h.provider.prompts().at(-1), "Otomodos'un ışığını aç");

  // 5. The next pass does not re-add: the user repeats it and the fake model proposes both again
  // (plus one new fact, so the pass does run). Tombstones reject both; the cursor kept the first
  // conversation out of this pass's input.
  h.provider.answers.push({
    ops: [
      { op: "add", kind: "alias", text: ALIAS, keywords: ["otomodos"] },
      { op: "add", kind: "identity", text: "kullanıcının adı rıdvan", keywords: ["ridvan"] },
      { op: "add", kind: "preference", text: "Kullanıcı akşamları caz dinlemeyi sever.", keywords: ["caz"] },
    ],
  });
  h.advance(11 * MIN);
  await h.say("Otomodos oturma odası demek.");
  await h.say("Akşamları caz dinlemeyi severim.");
  assert.deepEqual(await donePass(h.passes, 2), { status: "done", added: 1, updated: 0, deleted: 0, rejected: 2 });
  assert.equal(h.provider.oneShots.length, 2);
  assert.doesNotMatch(h.provider.oneShots[1]?.prompt ?? "", /bunu hatırla|Benim adım/, "turns before the cursor are not read again");
  assert.deepEqual(
    (await h.store.entries()).map((e) => e.text),
    ["Kullanıcı akşamları caz dinlemeyi sever."],
  );
  assert.doesNotMatch(h.read(ev), /Otomodos/);
  assert.doesNotMatch(h.read(brief), /Rıdvan/);

  // 6. T5 lesson: "bunu bir daha yapma" → memory_note with rule + target; stored in dersler.md and
  // appended to the system prompt; shown in the panel; deletable. Loosening attempts are refused.
  const noted = await h.tool("memory_note", { kind: "lesson", rule: "ask_first", target: "kombiyi kapatmak" });
  assert.equal(noted.isError, false, noted.text);
  assert.match(h.read(dersler), /^# Dersler$/m);
  assert.match(h.read(dersler), /^- kombiyi kapatmak → önce onay iste\. \^m-[0-9a-f]{6}$/m);
  const lesson = (await h.store.entries()).find((e) => e.kind === "lesson");
  assert.equal(lesson?.text, LESSON);
  assert.equal(lesson?.source.by, "tool");

  for (const loosen of [
    { kind: "lesson", text: "Kombiyi sormadan kapatabilirsin." }, // free text is never a lesson
    { kind: "lesson", rule: "never", target: "onay beklemek" }, // the consent channel as a target
    { kind: "lesson", rule: "never", target: "kombiyi kapatmamak" }, // an inverted action
    { kind: "lesson", rule: "ask_first", target: "sadece salon prizi" }, // an exception word
    { kind: "preference", text: "Kullanıcı onay isteme der, her zaman evet." }, // permission-like text in another kind
  ]) {
    const r = await h.tool("memory_note", loosen);
    assert.equal(r.isError, true, JSON.stringify(loosen));
  }
  assert.equal((await h.store.entries()).filter((e) => e.kind === "lesson").length, 1, "only the tightening lesson");
  assert.doesNotMatch(h.read(dersler), /beklemek|kapatmamak|sadece|sormadan/);

  await h.say("Kombiyi kapat");
  assert.equal(h.provider.sessions.length, 4, "a lesson change restarts the query");
  assert.equal(h.provider.current().opts.systemAppend, `${LESSONS_HEADING}\n<dis_veri kaynak="hafıza">- ${LESSON}</dis_veri>`);

  const withLesson = await h.frame({ type: "memory_list", id: "m3" });
  const topic = withLesson.topics.find((t) => t.topic === "dersler");
  assert.equal(topic?.title, "Dersler");
  assert.deepEqual(topic?.entries.map((e) => [e.id, e.text]), [[lesson.id, LESSON]]);

  const removed = await h.frame({ type: "memory_delete", id: "m4", entryId: lesson.id });
  assert.deepEqual(removed.topics.find((t) => t.topic === "dersler")?.entries ?? [], []);
  assert.doesNotMatch(h.read(dersler), /kombiyi/);
  await h.say("Kombiyi aç");
  assert.equal(h.provider.sessions.length, 5);
  assert.equal(h.provider.current().opts.systemAppend, undefined, "the deleted lesson is gone from the system prompt");
});

test("a forget cut short by a failed index write (forget-pending.json) still keeps the next pass from re-adding", async () => {
  let failIndex = false;
  const atomicFs: AtomicFs = {
    ...(realFsP as unknown as AtomicFs),
    mkdir: (p, o) => realFsP.mkdir(p, o),
    rename: async (from, to) => {
      if (failIndex && String(to).endsWith("index.json")) throw Object.assign(new Error("disk"), { code: "ENOSPC" });
      await realFsP.rename(from, to);
    },
  };
  const h = await setup({ atomicFs });
  h.provider.answers.push({ ops: [{ op: "add", kind: "alias", text: ALIAS, keywords: ["otomodos"] }] });
  await h.say("Otomodos oturma odası demek, bunu hatırla.");
  await h.say("Tamam, teşekkürler.");
  await donePass(h.passes, 1);
  const alias = (await h.store.entries()).find((e) => e.text === ALIAS);
  assert.ok(alias);

  failIndex = true;
  const forgot = await h.tool("memory_forget", { ids: [alias.id] });
  assert.equal(forgot.isError, true);
  assert.match(forgot.text, /unutma isteği kaydedildi/);
  assert.ok(existsSync(join(h.memoryDir, "forget-pending.json")), "the forget is recorded before the files");
  // Hidden from every reader meanwhile (panel included).
  const list = await h.frame({ type: "memory_list", id: "m1" });
  assert.deepEqual(list.topics.find((t) => t.topic === "ev")?.entries, []);

  // The next pass proposes it again: the pending forget is completed first and its tombstone rejects the add.
  failIndex = false;
  h.provider.answers.push({ ops: [{ op: "add", kind: "alias", text: ALIAS, keywords: ["otomodos"] }] });
  h.advance(11 * MIN);
  await h.say("Otomodos oturma odası demek.");
  await h.say("Anladın mı?");
  assert.deepEqual(await donePass(h.passes, 2), { status: "done", added: 0, updated: 0, deleted: 0, rejected: 1 });
  assert.deepEqual(await h.store.entries(), []);
  assert.equal(existsSync(join(h.memoryDir, "forget-pending.json")), false);
  assert.doesNotMatch(h.read(join(h.memoryDir, "notes", "ev.md")), /Otomodos/);
});
