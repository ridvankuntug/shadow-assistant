/**
 * Contents of the assistant's vault area (T18.5, docs/13 §7.3): the renders
 * (notes, memory summary, dev-notes, daily summary), the day's activity from
 * real conversation records, and the producer against a real write area in a
 * temp folder (unchanged renders are not written, the day before is rendered
 * after midnight, a refused write is logged once). No git here: the commit of
 * the tracked files is vault-sync's (see vault-sync.test.ts "writeIfChanged").
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  AssistantContent,
  DEV_NOTES_SUMMARY_FILE,
  MEMORY_SUMMARY_FILE,
  NOTES_FILE,
  dailyFile,
  readDayActivity,
  renderDaily,
  renderDevNotes,
  renderMemorySummary,
  renderNotes,
  inlineText,
  type ContentSink,
  type ContentSources,
} from "../src/assistant-content.js";
import type { DevNotesFile, TurnNotesFile } from "../src/dev-notes.js";
import { MemoryStore } from "../src/memory/store.js";
import type { MemoryState } from "../src/memory/types.js";
import type { NotificationItem } from "../src/notifications.js";
import { AreaWriteError, AssistantArea } from "../src/vault-area.js";

const COMPANION = "🔮 850-Companion";
const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
function temp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

/** Local time (the renders use Core-host local time). */
const at = (y: number, mo: number, d: number, h = 12, mi = 0): number => new Date(y, mo - 1, d, h, mi).getTime();
const iso = (ms: number): string => new Date(ms).toISOString();

async function memoryWith(): Promise<MemoryStore> {
  let t = at(2026, 12, 8, 9, 0);
  const store = new MemoryStore({ dir: join(temp("content-mem-"), "memory"), now: () => (t += 60_000), retryDelaysMs: [] });
  const add = async (kind: "fact" | "preference" | "alias", text: string, by: "tool" | "extract") => {
    const r = await store.add({ kind, text, source: { by } });
    assert.equal(r.ok, true, JSON.stringify(r));
  };
  await add("preference", "Kahveyi sütsüz içer.", "tool");
  await add("fact", "Arabanın muayenesi mart ayında.", "tool");
  await add("alias", "Otomodos oturma odasıdır.", "extract");
  return store;
}

const STATE: MemoryState = {
  version: 1,
  devices: {
    phone: { cursorTs: at(2026, 12, 8, 10, 5), lastRunAt: at(2026, 12, 8, 10, 6), modelTurnsSinceRun: 2 },
    browser: { cursorTs: at(2026, 12, 7, 22, 0), lastRunAt: at(2026, 12, 7, 22, 1), modelTurnsSinceRun: 0, failures: 1 },
  },
  day: "2026-12-08",
  runsToday: 3,
  usageLimitUntil: 0,
};

const TOOLS: DevNotesFile = {
  version: 1,
  catalog: {},
  notes: [
    { kind: "new_tool", service: "ha", tool: "HassX", level: "confirm", message: "yeni araç: sınıflandır", count: 1, firstSeen: iso(at(2026, 12, 1)), lastSeen: iso(at(2026, 12, 1)) },
    { kind: "tool_removed", service: "ha", tool: "Old|Pipe", message: "araç kayboldu (adı değişmiş olabilir)", count: 2, firstSeen: iso(at(2026, 12, 2)), lastSeen: iso(at(2026, 12, 3)), status: "fixed", statusAt: iso(at(2026, 12, 4)) },
  ],
};
const TURNS: TurnNotesFile = {
  version: 1,
  notes: [
    {
      kind: "tool_error", service: "ha", tool: "HassTurnOn", errorClass: "timeout", message: "araç zaman aşımına uğradı", count: 4, firstSeen: iso(at(2026, 12, 5)), lastSeen: iso(at(2026, 12, 8)), lastTurnId: "t42",
      // T69: newest first; only the newest goes into the file.
      commands: [
        { text: "salon | [[ışığı]] aç", at: iso(at(2026, 12, 8, 11, 59)) },
        { text: "eski komut", at: iso(at(2026, 12, 7)) },
      ],
    },
    { kind: "unknown_name", name: "gizli oda adı", message: "bilinmeyen ad", count: 1, firstSeen: iso(at(2026, 12, 6)), lastSeen: iso(at(2026, 12, 6)) },
  ],
};

function item(createdAt: number, title: string, extra: Partial<NotificationItem> = {}): NotificationItem {
  return { id: `n-${createdAt}`, source: "ha", urgency: "normal", title, body: "gövde metni", createdAt: iso(createdAt), updatedAt: iso(createdAt), readAt: null, raised: 1, ...extra };
}

// ---------------------------------------------------------------- renders

test("renderDevNotes (T27): added / removed tools are one row per service and day, names listed below", () => {
  const n = (kind: "tool_added" | "tool_removed", service: string, tool: string, day: number, extra: Partial<DevNotesFile["notes"][number]> = {}) => ({
    kind,
    service,
    tool,
    message: kind === "tool_added" ? "araç eklendi" : "araç kayboldu (adı değişmiş olabilir)",
    count: 1,
    firstSeen: iso(at(2026, 12, day)),
    lastSeen: iso(at(2026, 12, day)),
    ...extra,
  });
  const file: DevNotesFile = {
    version: 1,
    catalog: {},
    notes: [
      n("tool_added", "home-assistant", "config__create_area", 10, { level: "confirm" }),
      n("tool_added", "home-assistant", "automation__get_config", 10, { level: "read" }),
      n("tool_removed", "home-assistant", "assist_satellite__HassBroadcast", 10),
      n("tool_added", "home-assistant", "todo__get_items", 9, { status: "fixed", statusAt: iso(at(2026, 12, 9, 13)) }),
      n("tool_added", "other", "x__y", 10, { status: "ignored", statusAt: iso(at(2026, 12, 10, 13)) }),
    ],
  };
  const md = renderDevNotes(file, { version: 1, notes: [] });
  const tools = md.slice(md.indexOf("## Araç listeleri"), md.indexOf("## Turlar"));
  // One row per service + day, open first; no per-tool rows.
  const rows = tools.split("\n").filter((l) => l.startsWith("| ") && !l.startsWith("| Durum"));
  assert.deepEqual(rows, [
    "| açık | home-assistant: 2 araç eklendi, 1 araç kayboldu (2026-12-10) | home-assistant | 3 | 2026-12-10 12:00 | 2026-12-10 12:00 |",
    "| yok sayıldı | other: 1 araç eklendi (2026-12-10) | other | 1 | 2026-12-10 12:00 | 2026-12-10 12:00 |",
    "| düzeltildi | home-assistant: 1 araç eklendi (2026-12-09) | home-assistant | 1 | 2026-12-09 12:00 | 2026-12-09 12:00 |",
  ]);
  // The names, sorted, newest day first.
  assert.match(
    tools,
    /### Eklenen ve kaybolan araçlar\n\n- home-assistant: 2 araç eklendi, 1 araç kayboldu \(2026-12-10\)\n {2}- eklendi: automation\\_\\_get\\_config, config\\_\\_create\\_area\n {2}- kayboldu: assist\\_satellite\\_\\_HassBroadcast\n- other: 1 araç eklendi \(2026-12-10\)\n {2}- eklendi: x\\_\\_y\n- home-assistant: 1 araç eklendi \(2026-12-09\)\n {2}- eklendi: todo\\_\\_get\\_items\n/,
  );
});

test("renderNotes: only memory_note entries, grouped by place, deterministic", async () => {
  const snap = await (await memoryWith()).snapshot();
  const md = renderNotes(snap);
  assert.match(md, /^# Notlar\n/);
  assert.match(md, /## Tercihler\n\n- Kahveyi sütsüz içer\. \(2026-12-08\)/);
  assert.match(md, /## Genel\n\n- Arabanın muayenesi mart ayında\. \(2026-12-08\)/);
  assert.doesNotMatch(md, /Otomodos/, "an extracted entry is not a 'not al' note");
  assert.ok(md.indexOf("## Tercihler") < md.indexOf("## Genel"), "topic order");
  assert.equal(renderNotes(snap), md);
  assert.ok(md.endsWith("\n") && !md.endsWith("\n\n"));
  const empty = renderNotes({ ...snap, brief: { ...snap.brief, entries: [] }, topics: snap.topics.map((t) => ({ ...t, entries: [] })) });
  assert.match(empty, /Henüz not yok\./);
});

test("renderMemorySummary: counts and state.json in words, never entry text", async () => {
  const snap = await (await memoryWith()).snapshot();
  const md = renderMemorySummary(snap, STATE);
  assert.match(md, /\| Tercihler \| 1 \| \d+ \| 2000 \|/);
  assert.match(md, /Toplam kayıt: 3 \/ 200/);
  assert.match(md, /Uyarılar: yok/);
  assert.match(md, /Kullanım sınırı: yok/);
  assert.match(md, /\| browser \| 2026-12-07 \| 1 \|\n\| phone \| 2026-12-08 \| 0 \|/);
  assert.doesNotMatch(md, /10:0[56]|22:0[01]/, "no minute-level usage times in a tracked file");
  // A newer cursor, run time or turn count on the same day changes nothing (no commit per conversation).
  const later: MemoryState = {
    ...STATE,
    runsToday: 9,
    devices: { ...STATE.devices, phone: { cursorTs: at(2026, 12, 8, 17), lastRunAt: at(2026, 12, 8, 17, 1), modelTurnsSinceRun: 7 } },
  };
  assert.equal(renderMemorySummary(snap, later), md);
  for (const text of ["Kahveyi", "Arabanın", "Otomodos"]) assert.doesNotMatch(md, new RegExp(text));
  assert.match(renderMemorySummary(snap, { ...STATE, usageLimitUntil: at(2026, 12, 8, 15, 30) }), /Kullanım sınırı: 2026-12-08 15:30 saatine kadar/);
  assert.match(renderMemorySummary(snap, undefined), /Durum dosyası yok ya da okunamadı\./);
  assert.equal(renderMemorySummary(snap, STATE), md);
});

test("renderDevNotes: open first, newest first; no spoken name, no turn id; pipes escaped", () => {
  const md = renderDevNotes(TOOLS, TURNS);
  assert.doesNotMatch(md, /gizli oda adı/, "the spoken name of unknown_name stays local");
  assert.doesNotMatch(md, /t42/, "turn ids stay local");
  assert.match(md, /Old\\\|Pipe/);
  const tools = md.slice(md.indexOf("## Araç listeleri"), md.indexOf("## Turlar"));
  assert.ok(tools.indexOf("HassX") < tools.indexOf("Old"), "open before fixed");
  // T27: a removed tool is shown in its service + day row, its name in the list below the table.
  assert.match(tools, /\| düzeltildi \| ha: 1 araç kayboldu \(2026-12-03\) \| ha \|/);
  assert.match(tools, /\n- ha: 1 araç kayboldu \(2026-12-03\)\n {2}- kayboldu: Old\\\|Pipe\n/);
  const turns = md.slice(md.indexOf("## Turlar"));
  assert.ok(turns.indexOf("HassTurnOn") < turns.indexOf("bilinmeyen ad"), "newest first");
  assert.match(turns, /\| Durum \| Not \| Konu \| Sayı \| İlk \| Son \| Son komut \|\n\|---\|---\|---\|---\|---\|---\|---\|\n/);
  // T69: the newest triggering command, escaped plain text with its time; `-` for a note without one (pre-T69).
  assert.match(
    turns,
    /\| açık \| araç zaman aşımına uğradı \| ha \/ HassTurnOn \/ timeout \| 4 \| 2026-12-05 12:00 \| 2026-12-08 12:00 \| "salon \\\| \\\[\\\[ışığı\\\]\\\] aç" \(2026-12-08 11:59\) \|\n/,
  );
  assert.doesNotMatch(md, /eski komut/, "only the newest command");
  assert.match(turns, /\| bilinmeyen ad \| - \| 1 \| 2026-12-06 12:00 \| 2026-12-06 12:00 \| - \|\n/);
  // A stored command is escaped, never cut again: 120 code points with an emoji (121 UTF-16 units) stay whole.
  const edge = `${"a".repeat(118)}😀b`;
  const withEmoji = renderDevNotes(TOOLS, { version: 1, notes: [{ ...TURNS.notes[0]!, commands: [{ text: edge, at: iso(at(2026, 12, 8)) }] }] });
  assert.ok(withEmoji.includes(`"${edge}"`), "the whole command, no extra cut");
  // The tools table has no command column.
  assert.match(tools, /\| Durum \| Not \| Konu \| Sayı \| İlk \| Son \|\n\|---\|---\|---\|---\|---\|---\|\n/);
  assert.match(renderDevNotes({ version: 1, catalog: {}, notes: [] }, { version: 1, notes: [] }), /Not yok\.\n\n## Turlar\n\nNot yok\.\n$/);
});

test("renderDevNotes (T28.3): a misunderstood row's subject names input and cause in Turkish; no ref", () => {
  const base = { message: "yanlış anlaşılan komut (sesli)", count: 1, firstSeen: iso(at(2026, 12, 9)), lastSeen: iso(at(2026, 12, 9)), tier: 0 as const, routeSource: "static" };
  const md = renderDevNotes(TOOLS, {
    version: 1,
    notes: [
      { ...base, kind: "misunderstood", ref: "aaaaaaaaaaaaaaaa", input: "voice", cause: "stt", commands: [{ text: "salonu aç", at: iso(at(2026, 12, 9, 11, 58)) }] },
      { ...base, kind: "misunderstood", ref: "bbbbbbbbbbbbbbbb", input: "voice", cause: "unknown", lastSeen: iso(at(2026, 12, 8)) },
      { ...base, kind: "misunderstood", ref: "cccccccccccccccc", input: "text", cause: "understanding", message: "yanlış anlaşılan komut (yazılı)", lastSeen: iso(at(2026, 12, 7)) },
    ],
  });
  assert.match(md, /\| yanlış anlaşılan komut \(sesli\) \| yanlış anlaşılan komut: sesli, ses tanıma hatası \| 1 \| .* \| "salonu aç" \(2026-12-09 11:58\) \|\n/);
  assert.match(md, /yanlış anlaşılan komut: sesli, belirlenmedi/);
  assert.match(md, /yanlış anlaşılan komut: yazılı, anlama hatası/);
  assert.doesNotMatch(md, /aaaaaaaaaaaaaaaa/, "the ref stays local");
});

test("inlineText: Obsidian/Markdown syntax in free text is escaped", () => {
  assert.equal(inlineText("![[Private/x]] <b>hi</b> `c` a|b"), "\\!\\[\\[Private/x\\]\\] \\<b\\>hi\\</b\\> \\`c\\` a\\|b");
  assert.equal(inlineText("Kahveyi sütsüz içer."), "Kahveyi sütsüz içer.");
  assert.equal(inlineText("a\n#b"), "a \\#b");
});

test("renderDaily: counts, notification titles in time order (no body), the day's notes", () => {
  const md = renderDaily({
    day: "2026-12-08",
    activity: { sessions: { phone: 2, browser: 1 }, userText: 3, userVoice: 4, replies: 6, toolCalls: 5, errors: 1 },
    notifications: [item(at(2026, 12, 8, 14, 0), "Kapı açık kaldı", { urgency: "urgent" }), item(at(2026, 12, 8, 9, 30), "Yedek alındı", { source: "backup" })],
    notes: [{ id: "m-000001", createdAt: at(2026, 12, 8, 11, 15), text: "Kahveyi sütsüz içer." }],
  });
  assert.match(md, /^# 2026-12-08\n/);
  assert.match(md, /- Oturum: browser 1, phone 2/);
  assert.match(md, /- Mesaj: 7 \(yazılı 3, sesli 4\)/);
  assert.match(md, /- 09:30 Yedek alındı \[backup\]\n- 14:00 Kapı açık kaldı \(acil\) \[ha\]/);
  assert.doesNotMatch(md, /gövde metni/);
  assert.match(md, /- 11:15 Kahveyi sütsüz içer\./);
});

test("readDayActivity: counts the day's records across the day folder and the one before; torn lines skipped", async () => {
  const conv = temp("content-conv-");
  const line = (o: object) => `${JSON.stringify(o)}\n`;
  mkdirSync(join(conv, "2026-12-07"));
  mkdirSync(join(conv, "2026-12-08"));
  // A session started before midnight writes after it into the start-day folder.
  writeFileSync(
    join(conv, "2026-12-07", "s1.jsonl"),
    line({ kind: "session_start", device: "phone", ts: at(2026, 12, 7, 23, 50), sessionId: "s1" }) +
      line({ kind: "user", id: "u1", text: "x", source: "voice", ts: at(2026, 12, 7, 23, 55), sessionId: "s1" }) +
      line({ kind: "user", id: "u2", text: "y", source: "voice", ts: at(2026, 12, 8, 0, 5), sessionId: "s1" }) +
      line({ kind: "assistant", id: "a2", text: "z", ts: at(2026, 12, 8, 0, 6), sessionId: "s1" }) +
      line({ kind: "assistant", id: "a3", text: "", ts: at(2026, 12, 8, 0, 7), sessionId: "s1" }),
  );
  writeFileSync(
    join(conv, "2026-12-08", "s2.jsonl"),
    line({ kind: "session_start", device: "browser", ts: at(2026, 12, 8, 9), sessionId: "s2" }) +
      line({ kind: "session_start", device: "browser#delayed", ts: at(2026, 12, 8, 9), sessionId: "s3" }) + // no device of its own
      line({ kind: "user", id: "u3", text: "a", source: "text", ts: at(2026, 12, 8, 9, 1), sessionId: "s2" }) +
      line({ kind: "tool_call", id: "c1", tool: "t", level: "read", reason: "", input: {}, ts: at(2026, 12, 8, 9, 2), sessionId: "s2" }) +
      line({ kind: "error", code: "x", message: "m", ts: at(2026, 12, 8, 9, 3), sessionId: "s2" }) +
      '{"kind":"user","id":"torn',
  );
  const a = await readDayActivity(conv, "2026-12-08");
  assert.deepEqual(a, { sessions: { browser: 1 }, userText: 1, userVoice: 1, replies: 1, toolCalls: 1, errors: 1 });
  const before = await readDayActivity(conv, "2026-12-07");
  assert.deepEqual(before.sessions, { phone: 1 });
  assert.equal(before.userVoice, 1);
  assert.deepEqual(await readDayActivity(join(conv, "missing"), "2026-12-08"), { sessions: {}, userText: 0, userVoice: 0, replies: 0, toolCalls: 0, errors: 0 });
});

// ---------------------------------------------------------------- producer

interface Rig {
  content: AssistantContent;
  areaDir: string;
  logs: string[];
  setNow: (ms: number) => void;
  notifications: NotificationItem[];
  writes: string[];
}

async function rig(o: { memory?: boolean; sink?: (area: AssistantArea) => ContentSink; snapshotFails?: () => boolean } = {}): Promise<Rig> {
  const vault = temp("content-vault-");
  mkdirSync(join(vault, COMPANION));
  const area = new AssistantArea({ vaultDir: vault, companion: [COMPANION] });
  const writes: string[] = [];
  const base: ContentSink = o.sink?.(area) ?? {
    writeIfChanged: async (rel, content) => {
      const r = await area.writeIfChanged(rel, content);
      if (r.changed) writes.push(rel);
      return r;
    },
  };
  const conv = temp("content-conv-");
  const notifications: NotificationItem[] = [];
  const memory = o.memory === false ? undefined : await memoryWith();
  const sources: ContentSources = {
    ...(memory
      ? {
          memory: {
            snapshot: () => (o.snapshotFails?.() ? Promise.reject(new Error("disk")) : memory.snapshot()),
            readState: async () => STATE,
          },
        }
      : {}),
    devNotes: { tools: async () => TOOLS, turns: async () => TURNS },
    notifications: { list: async () => notifications.map((n) => ({ ...n })) },
    conversationsDir: conv,
  };
  let now = at(2026, 12, 8, 18, 0);
  const logs: string[] = [];
  const content = new AssistantContent({
    sink: base,
    sources,
    intervalMs: 60_000,
    logger: { info: (m) => logs.push(`I ${m}`), warn: (m) => logs.push(`W ${m}`) },
    now: () => new Date(now),
    timers: { set: () => 0, clear: () => {} },
  });
  return { content, areaDir: join(vault, COMPANION, "Assistant"), logs, setNow: (ms) => (now = ms), notifications, writes };
}

test("producer: writes the three tracked files and today's daily; a second run with no change writes nothing", async () => {
  const r = await rig();
  r.notifications.push(item(at(2026, 12, 8, 9, 30), "Yedek alındı"));
  const first = await r.content.run();
  assert.deepEqual(first.failed, []);
  // The memory entries were created on 2026-12-08 (memoryWith), so today has a daily file; yesterday had nothing.
  assert.deepEqual(first.written.sort(), [DEV_NOTES_SUMMARY_FILE, MEMORY_SUMMARY_FILE, NOTES_FILE, dailyFile("2026-12-08")].sort());
  assert.ok(!existsSync(join(r.areaDir, "daily", "2026-12-07.md")), "an empty day gets no file");
  const daily = readFileSync(join(r.areaDir, "daily", "2026-12-08.md"), "utf8");
  assert.match(daily, /09:30 Yedek alındı/);
  assert.match(daily, /Kahveyi sütsüz içer\./);
  const mtime = statSync(join(r.areaDir, NOTES_FILE)).mtimeMs;
  const second = await r.content.run();
  assert.deepEqual(second, { written: [], failed: [] });
  assert.equal(statSync(join(r.areaDir, NOTES_FILE)).mtimeMs, mtime, "unchanged file not touched");
  // A new notification changes only the daily file.
  r.notifications.push(item(at(2026, 12, 8, 17, 0), "Kapı açık"));
  assert.deepEqual((await r.content.run()).written, [dailyFile("2026-12-08")]);
});

test("producer: after midnight the day before is rendered once more, then only today", async () => {
  const r = await rig();
  await r.content.run();
  r.notifications.push(item(at(2026, 12, 8, 23, 50), "Gece bildirimi"));
  r.setNow(at(2026, 12, 9, 0, 10));
  const after = await r.content.run();
  assert.deepEqual(after.written, [dailyFile("2026-12-08")], "yesterday's last item is kept; today is empty");
  assert.match(readFileSync(join(r.areaDir, "daily", "2026-12-08.md"), "utf8"), /23:50 Gece bildirimi/);
  r.notifications.push(item(at(2026, 12, 8, 23, 59), "Geç kalan"));
  assert.deepEqual((await r.content.run()).written, [], "the day before is not read again");
});

test("producer: a memory read error writes no daily file and retries the day before", async () => {
  let fail = false;
  const r = await rig({ snapshotFails: () => fail });
  await r.content.run();
  const good = readFileSync(join(r.areaDir, "daily", "2026-12-08.md"), "utf8");
  fail = true;
  r.setNow(at(2026, 12, 9, 0, 10));
  const rep = await r.content.run();
  assert.deepEqual(rep.failed.sort(), [MEMORY_SUMMARY_FILE, NOTES_FILE].sort());
  assert.equal(readFileSync(join(r.areaDir, "daily", "2026-12-08.md"), "utf8"), good, "yesterday keeps its notes");
  // Memory back: the day before is still rendered (lastDay did not move).
  fail = false;
  r.notifications.push(item(at(2026, 12, 8, 23, 50), "Gece bildirimi"));
  assert.deepEqual((await r.content.run()).written, [dailyFile("2026-12-08")]);
});

test("producer: close() stops a run before its next write", async () => {
  const writes: string[] = [];
  const r = await rig();
  const holder: { c?: AssistantContent } = {};
  holder.c = new AssistantContent({
    sink: {
      writeIfChanged: async (rel) => {
        writes.push(rel);
        await holder.c?.close(0);
        return { changed: true };
      },
    },
    sources: {
      devNotes: { tools: async () => TOOLS, turns: async () => TURNS },
      notifications: { list: async () => [item(at(2026, 12, 8, 9), "x")] },
      conversationsDir: r.areaDir,
    },
    intervalMs: 60_000,
    logger: { info() {}, warn() {} },
    now: () => new Date(at(2026, 12, 8, 18)),
    timers: { set: () => 0, clear: () => {} },
  });
  await holder.c.run();
  assert.deepEqual(writes, [DEV_NOTES_SUMMARY_FILE], "nothing queued after close");
});

test("producer: memory off → no notes, no memory summary; dev-notes still written", async () => {
  const r = await rig({ memory: false });
  const rep = await r.content.run();
  assert.deepEqual(rep.written, [DEV_NOTES_SUMMARY_FILE]);
  assert.ok(!existsSync(join(r.areaDir, NOTES_FILE)));
  assert.ok(!existsSync(join(r.areaDir, MEMORY_SUMMARY_FILE)));
});

test("producer: a refused write is logged once, the others still go; recovery is logged", async () => {
  let refuse = true;
  const r = await rig({
    sink: (area) => ({
      writeIfChanged: async (rel, content) => {
        if (refuse && rel === MEMORY_SUMMARY_FILE) throw new AreaWriteError("a case variant of this name already exists");
        return area.writeIfChanged(rel, content);
      },
    }),
  });
  const a = await r.content.run();
  assert.deepEqual(a.failed, [MEMORY_SUMMARY_FILE]);
  assert.ok(a.written.includes(NOTES_FILE));
  await r.content.run();
  const warns = r.logs.filter((l) => l.startsWith("W "));
  assert.equal(warns.length, 1, warns.join("\n"));
  assert.match(warns[0] as string, /Hafiza\.md not written \(a case variant of this name already exists\)/);
  refuse = false;
  assert.deepEqual((await r.content.run()).written, [MEMORY_SUMMARY_FILE]);
  assert.ok(r.logs.some((l) => /Hafiza\.md written again/.test(l)));
});

test("producer: a source error is logged by class only and does not stop the other files", async () => {
  const r = await rig();
  const content = new AssistantContent({
    sink: { writeIfChanged: async () => ({ changed: true }) },
    sources: {
      devNotes: { tools: async () => { throw new TypeError("secret path /x"); }, turns: async () => TURNS },
      notifications: { list: async () => [] },
      conversationsDir: join(r.areaDir, "none"),
    },
    intervalMs: 60_000,
    logger: { info: (m) => r.logs.push(`I ${m}`), warn: (m) => r.logs.push(`W ${m}`) },
    timers: { set: () => 0, clear: () => {} },
  });
  const rep = await content.run();
  assert.deepEqual(rep.failed, [DEV_NOTES_SUMMARY_FILE]);
  assert.ok(r.logs.some((l) => /Gelistirme-Notlari\.md not written \(TypeError\)/.test(l)));
  assert.ok(!r.logs.some((l) => /secret path/.test(l)));
});

test("producer: concurrent runs are joined; timer schedules after a run; close stops it", async () => {
  const sets: number[] = [];
  const fns: Array<() => void> = [];
  const r = await rig();
  const content = new AssistantContent({
    sink: { writeIfChanged: async () => ({ changed: false }) },
    sources: { devNotes: { tools: async () => TOOLS, turns: async () => TURNS }, notifications: { list: async () => [] }, conversationsDir: r.areaDir },
    intervalMs: 900_000,
    logger: { info() {}, warn() {} },
    firstDelayMs: 5,
    timers: { set: (fn, ms) => (fns.push(fn), sets.push(ms), sets.length), clear: () => {} },
  });
  assert.equal(content.run(), content.run());
  content.start();
  content.start();
  assert.deepEqual(sets, [5]);
  // The timer's run is over (joined here), then the event loop once: whatever follows a run has happened.
  const runOver = async () => {
    await content.run();
    await new Promise((res) => setImmediate(res));
  };
  (fns[0] as () => void)();
  await runOver();
  assert.deepEqual(sets, [5, 900_000]);
  await content.close();
  (fns[1] as () => void)();
  await runOver();
  assert.deepEqual(sets, [5, 900_000], "no new timer after close");
});
