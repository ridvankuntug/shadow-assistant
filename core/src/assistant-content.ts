/**
 * Contents of the assistant's vault area (T18.5, docs/13 §7.3, decision 10):
 * readable Markdown copies the Core renders from its own data on a timer and
 * writes through the write gate (vault-area.ts) and the sync (vault-sync.ts).
 *
 *   Assistant/Notlar.md               "not al" notes: memory entries the
 *                                     `memory_note` tool wrote (source `tool`)
 *   Assistant/Hafiza.md               memory summary: entry counts and budgets
 *                                     per place, warnings, and the extraction
 *                                     state (`memory/state.json`) in words
 *   Assistant/Gelistirme-Notlari.md   development notes (`dev-notes/`)
 *   Assistant/daily/<YYYY-MM-DD>.md   daily summary (outside git, T18.6)
 *
 * Copies, not moves: the data folder (`memory/`, `dev-notes/`, ...) stays the
 * source of truth and nothing reads these files back. Removing this module
 * leaves every store as it was; a deleted copy is written again on the next run.
 *
 * Deterministic: a render depends only on the data (no "generated at" line),
 * times are Core-host local minutes. A file whose render did not change is not
 * touched (`writeIfChanged`), so the sync has nothing to commit. A hand edit
 * of a copy is overwritten on the next run (each file says so at the top).
 *
 * Privacy: the three tracked files go into the vault's (private) git
 * repository by decision 10. `Notlar.md` holds the note texts the user asked
 * to be noted; `Hafiza.md` holds counts and times only, never entry texts;
 * `Gelistirme-Notlari.md` holds the dev-notes' whitelisted fields only, and
 * leaves out the spoken name of an `unknown_name` note and the turn ids (those
 * stay in the local file, dev-notes.ts); a turn note's last triggering command
 * (T69: the clipped copy dev-notes.ts keeps; user-approved, 2026-12-10) is
 * shown, as escaped plain text. The daily summary (counts, notification
 * titles, the day's "not al" notes) stays out of git. No model call anywhere.
 *
 * When it runs (index.ts): only where the vault sync runs (Pi, CORE_VAULT_SYNC
 * on, role prod), so the PC Core never writes into the user's vault working
 * copy (the M6 mirror brings `daily/` there). First run shortly after start
 * (before the sync's first cycle), then every sync interval; the day before is
 * rendered once more at start and after midnight, so its last hours are kept.
 */
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { dayStamp, type StoredEntry } from "./conversation-log.js";
import { groupToolChanges, MAX_COMMAND_CHARS, type DevNote, type DevNotesFile, type NoteStatus, type TurnNote, type TurnNotesFile } from "./dev-notes.js";
import { DELAYED_SUFFIX } from "./limit-retry.js";
import type { MemorySnapshot } from "./memory/store.js";
import { MEMORY_BUDGETS, TOPIC_TITLES, warningKey, type MemoryEntry, type MemoryLocation, type MemoryState } from "./memory/types.js";
import type { NotificationItem } from "./notifications.js";
import type { ProducerTimers } from "./service-producer.js";
import type { Logger } from "./session.js";
import { AreaWriteError } from "./vault-area.js";

export const NOTES_FILE = "Notlar.md";
export const MEMORY_SUMMARY_FILE = "Hafiza.md";
export const DEV_NOTES_SUMMARY_FILE = "Gelistirme-Notlari.md";
/** `daily/<day>.md` (relative to `Assistant/`). */
export const dailyFile = (day: string): string => `daily/${day}.md`;

/** First run after start: before the sync's first cycle (FIRST_CYCLE_DELAY_MS, 60 s). */
export const CONTENT_FIRST_DELAY_MS = 30_000;
/** Most notification titles listed in one daily summary. */
export const MAX_DAILY_NOTIFICATIONS = 50;
/** Most rows per dev-notes table (the files hold at most 500 notes each). */
export const MAX_DEV_NOTE_ROWS = 200;

export const GENERATED =
  "> Shadow Assistant çekirdeği bu dosyayı kendi verisinden üretir. Elle yapılan değişiklik bir sonraki güncellemede üzerine yazılır.";

// ------------------------------------------------------------------ format

const pad = (n: number): string => String(n).padStart(2, "0");

/** Core-host local `YYYY-MM-DD HH:MM`; `-` for a missing or invalid time. */
export function localMinute(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms) || ms <= 0) return "-";
  const d = new Date(ms);
  return `${dayStamp(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function isoMinute(iso: string | undefined): string {
  return iso === undefined ? "-" : localMinute(Date.parse(iso));
}

/** One line, at most `max` characters. */
function oneLine(s: string, max = 200): string {
  const t = s.replace(/\s+/gu, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/**
 * Free text (a note, a notification title) as plain Markdown text: one line,
 * with `\`, `[`, `]`, `<`, `>`, `` ` ``, `|`, `*`, `_`, `#`, `!`, `^`, `=` and `~`
 * escaped, so Obsidian never embeds (`![[...]]`), links, renders HTML or
 * starts a block from it.
 */
export function inlineText(s: string, max = 200): string {
  return oneLine(s, max).replace(/[\\[\]<>`|*_#!^=~]/gu, (c) => `\\${c}`);
}

/** A table cell: one line, `|` escaped. */
function cell(s: string | number | undefined): string {
  if (s === undefined || s === "") return "-";
  return oneLine(String(s)).replace(/\|/gu, "\\|");
}

const LOCATION_ORDER = (snapshot: MemorySnapshot): MemoryLocation[] => ["brief", ...snapshot.topics.map((t) => t.topic)];

function locationEntries(snapshot: MemorySnapshot, loc: MemoryLocation): MemoryEntry[] {
  if (loc === "brief") return snapshot.brief.entries;
  return snapshot.topics.find((t) => t.topic === loc)?.entries ?? [];
}

/** "not al" entries (written by the `memory_note` tool), in place order then creation order. */
export function noteEntries(snapshot: MemorySnapshot): MemoryEntry[] {
  const out: MemoryEntry[] = [];
  for (const loc of LOCATION_ORDER(snapshot)) {
    const list = locationEntries(snapshot, loc).filter((e) => e.source.by === "tool");
    list.sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    out.push(...list);
  }
  return out;
}

// ------------------------------------------------------------------ renders

/** `Notlar.md`: the "not al" notes grouped by place. */
export function renderNotes(snapshot: MemorySnapshot): string {
  const lines = ["# Notlar", "", GENERATED, "", "\"Not al\", \"bunu hatırla\" denerek kaydedilen notlar (hafızadaki yerine göre).", ""];
  const notes = noteEntries(snapshot);
  if (notes.length === 0) lines.push("Henüz not yok.", "");
  for (const loc of LOCATION_ORDER(snapshot)) {
    const here = notes.filter((e) => e.location === loc);
    if (here.length === 0) continue;
    lines.push(`## ${TOPIC_TITLES[loc]}`, "");
    for (const e of here) lines.push(`- ${inlineText(e.text, 400)} (${dayStamp(new Date(e.createdAt))})`);
    lines.push("");
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

/**
 * `Hafiza.md`: counts and budgets per place, warnings, extraction state. No
 * entry text. The extraction state is coarse on purpose (day of the last run,
 * failures; no cursors, turn counters or runs per day): those change with
 * every conversation and would put minute-level usage times into git history
 * and a commit into nearly every sync cycle (review T18.5).
 */
export function renderMemorySummary(snapshot: MemorySnapshot, state: MemoryState | undefined): string {
  const lines = ["# Hafıza özeti", "", GENERATED, "", "## Kayıtlar", "", "| Yer | Kayıt | Karakter | Uyarı eşiği |", "|---|---|---|---|"];
  lines.push(`| ${TOPIC_TITLES.brief} | ${snapshot.brief.entries.length} | ${snapshot.brief.chars} | ${snapshot.brief.budget} |`);
  for (const t of snapshot.topics) lines.push(`| ${cell(t.title)} | ${t.entries.length} | ${t.chars} | ${t.budget} |`);
  lines.push("", `Toplam kayıt: ${snapshot.count} / ${MEMORY_BUDGETS.entriesMax}`);
  lines.push(`Uyarılar: ${snapshot.warnings.length === 0 ? "yok" : snapshot.warnings.map(warningKey).sort().join(", ")}`);
  lines.push("", "## Konuşmalardan öğrenme (state.json)", "");
  if (state === undefined) {
    lines.push("Durum dosyası yok ya da okunamadı.");
  } else {
    lines.push(`Kullanım sınırı: ${state.usageLimitUntil > 0 ? `${localMinute(state.usageLimitUntil)} saatine kadar` : "yok"}`);
    if (state.resetAt !== undefined) lines.push(`Sıfırlandı: ${localMinute(state.resetAt)}`);
    if (state.pending !== undefined) lines.push("Yarım kalan bir öğrenme geçişi var.");
    const devices = Object.keys(state.devices).sort();
    lines.push("");
    if (devices.length === 0) lines.push("Henüz cihaz yok.");
    else {
      lines.push("| Cihaz | Son öğrenme günü | Art arda hata |", "|---|---|---|");
      for (const d of devices) {
        const s = state.devices[d];
        if (!s) continue;
        lines.push(`| ${cell(d)} | ${s.lastRunAt > 0 ? dayStamp(new Date(s.lastRunAt)) : "-"} | ${s.failures ?? 0} |`);
      }
    }
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

const STATUS_TEXT: Record<NoteStatus | "open", string> = { open: "açık", ignored: "yok sayıldı", fixed: "düzeltildi" };
const STATUS_RANK: Record<NoteStatus | "open", number> = { open: 0, ignored: 1, fixed: 2 };

function byStatusThenRecent<N extends { status?: NoteStatus; lastSeen: string }>(a: N, b: N, keyA: string, keyB: string): number {
  const r = STATUS_RANK[a.status ?? "open"] - STATUS_RANK[b.status ?? "open"];
  if (r !== 0) return r;
  if (a.lastSeen !== b.lastSeen) return a.lastSeen < b.lastSeen ? 1 : -1;
  return keyA < keyB ? -1 : keyA > keyB ? 1 : 0;
}

/** T28.3: a `misunderstood` note's input and cause, as the subject shows them. */
const INPUT_TEXT: Readonly<Record<string, string>> = { voice: "sesli", text: "yazılı" };
const CAUSE_TEXT: Readonly<Record<string, string>> = { stt: "ses tanıma hatası", understanding: "anlama hatası", unknown: "belirlenmedi" };

/** What a turn note is about, from its whitelisted fields (never the spoken name of `unknown_name`). */
function turnSubject(n: TurnNote): string {
  switch (n.kind) {
    case "missing_capability":
      return [n.reason, n.service, n.tool].filter(Boolean).join(" / ");
    case "wandering":
      return [`tier ${n.tier ?? "?"}`, n.routeSource, n.routeRule, (n.tools ?? []).join(", ")].filter(Boolean).join(" / ");
    case "tool_error":
      return [n.service, n.tool, n.errorClass].filter(Boolean).join(" / ");
    case "rule_suspended":
      return [n.ruleId, n.reason].filter(Boolean).join(" / ");
    case "misunderstood":
      // T28.3: input and cause in Turkish; the flagged text is in the "Son komut" column.
      return `yanlış anlaşılan komut: ${INPUT_TEXT[n.input ?? ""] ?? "?"}, ${CAUSE_TEXT[n.cause ?? "unknown"] ?? CAUSE_TEXT.unknown}`;
    default:
      return "";
  }
}

/**
 * A turn note's newest triggering command (T69) as `"…" (YYYY-MM-DD HH:MM)`,
 * escaped plain text (`inlineText`); `-` for a note without one (older notes).
 */
function lastCommand(n: TurnNote): string {
  const c = n.commands?.[0];
  if (!c) return "-";
  // Escaped, not cut again: the stored text is already clipped to MAX_COMMAND_CHARS code points
  // (dev-notes.ts), and `oneLine` counts UTF-16 units, so a lower limit could split a surrogate pair.
  return `"${inlineText(c.text, MAX_COMMAND_CHARS * 2)}" (${isoMinute(c.at)})`;
}

/** One row of a dev-notes table: a note, or a group of added / removed tools (T27). */
interface NoteRow {
  kind: string;
  status?: NoteStatus;
  message: string;
  subject: string;
  count: number;
  firstSeen: string;
  lastSeen: string;
  /** The extra column's value (only with `extraTitle`). */
  extra?: string;
}

function table(lines: string[], rows: readonly NoteRow[], extraTitle?: string): void {
  if (rows.length === 0) {
    lines.push("Not yok.", "");
    return;
  }
  const keyed = rows.map((n) => ({ n, key: `${n.kind}\u0000${n.subject}` }));
  keyed.sort((a, b) => byStatusThenRecent(a.n, b.n, a.key, b.key));
  lines.push(
    `| Durum | Not | Konu | Sayı | İlk | Son |${extraTitle ? ` ${extraTitle} |` : ""}`,
    `|---|---|---|---|---|---|${extraTitle ? "---|" : ""}`,
  );
  for (const { n } of keyed.slice(0, MAX_DEV_NOTE_ROWS)) {
    lines.push(
      `| ${STATUS_TEXT[n.status ?? "open"]} | ${cell(n.message)} | ${cell(n.subject)} | ${n.count} | ${isoMinute(n.firstSeen)} | ${isoMinute(n.lastSeen)} |${extraTitle ? ` ${n.extra ?? "-"} |` : ""}`,
    );
  }
  if (keyed.length > MAX_DEV_NOTE_ROWS) lines.push("", `(${keyed.length - MAX_DEV_NOTE_ROWS} eski not gösterilmedi)`);
  lines.push("");
}

const noteRow = <N extends DevNote | TurnNote>(n: N, subject: string, extra?: string): NoteRow => ({
  kind: n.kind,
  ...(n.status !== undefined ? { status: n.status } : {}),
  message: n.message,
  subject,
  count: n.count,
  firstSeen: n.firstSeen,
  lastSeen: n.lastSeen,
  ...(extra !== undefined ? { extra } : {}),
});

/**
 * `Gelistirme-Notlari.md`: both dev-notes files, open first, newest first. Added /
 * removed tools are one row per service and day (T27, `groupToolChanges`), their
 * names in a list under the table.
 */
export function renderDevNotes(tools: DevNotesFile, turns: TurnNotesFile): string {
  const lines = ["# Geliştirme notları", "", GENERATED, "", "## Araç listeleri", ""];
  const { groups, others } = groupToolChanges(tools.notes);
  table(lines, [
    ...others.map((n) => noteRow(n, [n.service, n.tool, n.level].filter(Boolean).join(" / "))),
    ...groups.map((g) => ({
      kind: "tool_changes",
      ...(g.status !== undefined ? { status: g.status } : {}),
      message: g.message,
      subject: g.service,
      count: g.count,
      firstSeen: g.firstSeen,
      lastSeen: g.lastSeen,
    })),
  ]);
  if (groups.length > 0) {
    lines.push("### Eklenen ve kaybolan araçlar", "");
    for (const g of groups.slice(0, MAX_DEV_NOTE_ROWS)) {
      lines.push(`- ${inlineText(g.message)}`);
      if (g.added.length > 0) lines.push(`  - eklendi: ${g.added.map((t) => inlineText(t)).join(", ")}`);
      if (g.removed.length > 0) lines.push(`  - kayboldu: ${g.removed.map((t) => inlineText(t)).join(", ")}`);
    }
    if (groups.length > MAX_DEV_NOTE_ROWS) lines.push("", `(${groups.length - MAX_DEV_NOTE_ROWS} eski gün gösterilmedi)`);
    lines.push("");
  }
  lines.push("## Turlar", "");
  table(lines, turns.notes.map((n) => noteRow(n, turnSubject(n), lastCommand(n))), "Son komut");
  return `${lines.join("\n").trimEnd()}\n`;
}

/** One day's activity in the conversation records. */
export interface DayActivity {
  /** Sessions started that day, per device; the later run of a request that waited for the usage limit is none. */
  sessions: Record<string, number>;
  userText: number;
  userVoice: number;
  replies: number;
  toolCalls: number;
  errors: number;
}

const emptyActivity = (): DayActivity => ({ sessions: {}, userText: 0, userVoice: 0, replies: 0, toolCalls: 0, errors: 0 });

/**
 * Counts the records of local day `day` in `<conversationsDir>/<day>/` and the
 * day before (a session that spans midnight keeps writing into its start-day
 * folder). Missing folders and torn lines count as nothing.
 */
export async function readDayActivity(conversationsDir: string, day: string): Promise<DayActivity> {
  const a = emptyActivity();
  const prev = dayStamp(new Date(new Date(`${day}T12:00:00`).getTime() - 86_400_000));
  for (const folder of [prev, day]) {
    const dir = join(conversationsDir, folder);
    const files = (await readdir(dir).catch(() => [] as string[])).filter((f) => f.endsWith(".jsonl")).sort();
    for (const f of files) {
      const text = await readFile(join(dir, f), "utf8").catch(() => "");
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        let e: StoredEntry;
        try {
          e = JSON.parse(line) as StoredEntry;
        } catch {
          continue;
        }
        if (typeof e?.ts !== "number" || dayStamp(new Date(e.ts)) !== day) continue;
        switch (e.kind) {
          case "session_start":
            if (typeof e.device === "string" && !e.device.endsWith(DELAYED_SUFFIX)) a.sessions[e.device] = (a.sessions[e.device] ?? 0) + 1;
            break;
          case "user":
            if (e.source === "voice") a.userVoice++;
            else a.userText++;
            break;
          case "assistant":
            // A model turn that ended without text has a line too (session.ts), but is no reply.
            if (e.text !== "" || e.cancelled) a.replies++;
            break;
          case "tool_call":
            a.toolCalls++;
            break;
          case "error":
            a.errors++;
            break;
        }
      }
    }
  }
  return a;
}

export interface DailyInput {
  day: string;
  activity: DayActivity;
  /** Notifications created that day (any order). */
  notifications: readonly Pick<NotificationItem, "createdAt" | "title" | "source" | "urgency">[];
  /** "not al" entries created that day (any order). */
  notes: readonly Pick<MemoryEntry, "createdAt" | "text" | "id">[];
}

/** Whether anything happened that day (an empty day gets no file). */
export function dailyHasContent(d: DailyInput): boolean {
  const a = d.activity;
  return Object.keys(a.sessions).length > 0 || a.userText + a.userVoice + a.replies + a.toolCalls + a.errors > 0 || d.notifications.length > 0 || d.notes.length > 0;
}

/** `daily/<day>.md`: counts, notification titles and the day's notes. Outside git. */
export function renderDaily(d: DailyInput): string {
  const a = d.activity;
  const lines = [`# ${d.day}`, "", GENERATED, "", "## Konuşmalar", ""];
  const devices = Object.keys(a.sessions).sort();
  lines.push(`- Oturum: ${devices.length === 0 ? "0" : devices.map((k) => `${k} ${a.sessions[k]}`).join(", ")}`);
  lines.push(`- Mesaj: ${a.userText + a.userVoice} (yazılı ${a.userText}, sesli ${a.userVoice})`);
  lines.push(`- Cevap: ${a.replies}`, `- Araç çağrısı: ${a.toolCalls}`, `- Hata: ${a.errors}`, "");
  lines.push("## Bildirimler", "");
  const items = [...d.notifications].sort((x, y) => (x.createdAt < y.createdAt ? -1 : x.createdAt > y.createdAt ? 1 : x.title < y.title ? -1 : x.title > y.title ? 1 : 0));
  if (items.length === 0) lines.push("Bildirim yok.");
  for (const n of items.slice(0, MAX_DAILY_NOTIFICATIONS)) {
    const at = isoMinute(n.createdAt).slice(11) || "-";
    lines.push(`- ${at} ${inlineText(n.title)}${n.urgency === "urgent" ? " (acil)" : ""} [${cell(n.source)}]`);
  }
  if (items.length > MAX_DAILY_NOTIFICATIONS) lines.push(`- (${items.length - MAX_DAILY_NOTIFICATIONS} bildirim daha)`);
  lines.push("", "## Alınan notlar", "");
  const notes = [...d.notes].sort((x, y) => x.createdAt - y.createdAt || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
  if (notes.length === 0) lines.push("Not yok.");
  for (const n of notes) lines.push(`- ${localMinute(n.createdAt).slice(11)} ${inlineText(n.text, 400)}`);
  return `${lines.join("\n").trimEnd()}\n`;
}

// ------------------------------------------------------------------ producer

/** Where the renders go: VaultSync (commits tracked paths) or AssistantArea. */
export interface ContentSink {
  writeIfChanged(rel: string, content: string): Promise<{ changed: boolean }>;
}

export interface ContentSources {
  /** Undefined with CORE_MEMORY=off: no notes, no memory summary, no notes in the daily summary. */
  memory?: { snapshot(): Promise<MemorySnapshot>; readState(): Promise<MemoryState | undefined> };
  devNotes: { tools(): Promise<DevNotesFile>; turns(): Promise<TurnNotesFile> };
  notifications: { list(): Promise<NotificationItem[]> };
  /** `<SHADOW_DATA_DIR>/conversations`. */
  conversationsDir: string;
}

export interface AssistantContentOptions {
  sink: ContentSink;
  sources: ContentSources;
  intervalMs: number;
  logger: Logger;
  firstDelayMs?: number;
  now?: () => Date;
  timers?: ProducerTimers;
}

export interface ContentRunReport {
  /** Area paths written (changed) in this run. */
  written: string[];
  /** Area paths whose render failed or the gate refused. */
  failed: string[];
}

export class AssistantContent {
  private timer: unknown;
  private closed = false;
  private running: Promise<ContentRunReport> | undefined;
  /** Local day of the last run (undefined before the first): a change renders the day before once more. */
  private lastDay: string | undefined;
  /** Last failure text per path, so a lasting failure is logged once, not every run. */
  private readonly lastError = new Map<string, string>();
  private readonly timers: ProducerTimers;
  private readonly now: () => Date;

  constructor(private readonly o: AssistantContentOptions) {
    this.now = o.now ?? (() => new Date());
    this.timers = o.timers ?? {
      set: (fn, ms) => {
        const t = setTimeout(fn, ms);
        t.unref?.();
        return t;
      },
      clear: (h) => clearTimeout(h as NodeJS.Timeout),
    };
  }

  get intervalMs(): number {
    return this.o.intervalMs;
  }

  start(): void {
    if (this.closed || this.timer !== undefined) return;
    this.schedule(this.o.firstDelayMs ?? CONTENT_FIRST_DELAY_MS);
  }

  private schedule(ms: number): void {
    if (this.closed) return;
    this.timer = this.timers.set(() => {
      this.timer = undefined;
      void this.run().finally(() => this.schedule(this.o.intervalMs));
    }, ms);
  }

  /** Stops the timer and waits at most `waitMs` for a run in progress. */
  async close(waitMs = 500): Promise<void> {
    this.closed = true;
    if (this.timer !== undefined) this.timers.clear(this.timer);
    this.timer = undefined;
    if (!this.running) return;
    let t: NodeJS.Timeout | undefined;
    await Promise.race([this.running.catch(() => {}), new Promise<void>((res) => (t = setTimeout(res, waitMs)))]);
    clearTimeout(t);
  }

  /** One run now (the timer's); a run already in progress is joined. Never rejects. */
  run(): Promise<ContentRunReport> {
    this.running ??= this.runOnce().finally(() => (this.running = undefined));
    return this.running;
  }

  private async runOnce(): Promise<ContentRunReport> {
    const report: ContentRunReport = { written: [], failed: [] };
    const today = dayStamp(this.now());
    const days = [today];
    if (this.lastDay !== today) {
      const noon = new Date(`${today}T12:00:00`).getTime();
      days.unshift(dayStamp(new Date(noon - 86_400_000)));
    }
    const { memory, devNotes } = this.o.sources;
    // One snapshot per run: the notes, the memory summary and the daily notes agree.
    let snapshot: MemorySnapshot | undefined;
    if (memory) {
      try {
        snapshot = await memory.snapshot();
      } catch (err) {
        this.failed(report, NOTES_FILE, err);
        this.failed(report, MEMORY_SUMMARY_FILE, err);
      }
    }
    if (memory && snapshot) {
      const snap = snapshot;
      await this.emit(report, NOTES_FILE, async () => renderNotes(snap));
      await this.emit(report, MEMORY_SUMMARY_FILE, async () => renderMemorySummary(snap, await memory.readState()));
    }
    await this.emit(report, DEV_NOTES_SUMMARY_FILE, async () => renderDevNotes(await devNotes.tools(), await devNotes.turns()));
    let allDaysOk = true;
    // Without the memory snapshot the day's notes are unknown: no daily file this run (and the day before
    // is tried again), so a read error never replaces a good summary with one that lists no notes.
    const dailyBlocked = memory !== undefined && snapshot === undefined;
    for (const day of dailyBlocked ? [] : days) {
      const ok = await this.emit(report, dailyFile(day), () => this.renderDay(day, snapshot));
      if (!ok) allDaysOk = false;
    }
    // A failed (or skipped) day before is tried again next run.
    if (allDaysOk && !dailyBlocked && !this.closed) this.lastDay = today;
    return report;
  }

  /** Renders the daily summary of `day`; undefined when nothing happened (no file). */
  private async renderDay(day: string, snapshot: MemorySnapshot | undefined): Promise<string | undefined> {
    const activity = await readDayActivity(this.o.sources.conversationsDir, day);
    const notifications = (await this.o.sources.notifications.list()).filter((n) => dayStamp(new Date(Date.parse(n.createdAt))) === day);
    const notes = snapshot ? noteEntries(snapshot).filter((e) => dayStamp(new Date(e.createdAt)) === day) : [];
    const input: DailyInput = { day, activity, notifications, notes };
    return dailyHasContent(input) ? renderDaily(input) : undefined;
  }

  /** Renders and writes one file; true when it is in place (written, unchanged or nothing to write). */
  private async emit(report: ContentRunReport, rel: string, render: () => Promise<string | undefined>): Promise<boolean> {
    // After close() nothing new is queued for the sync (it is closing right after this producer).
    if (this.closed) return false;
    try {
      const content = await render();
      if (content === undefined) return true;
      if (this.closed) return false;
      const r = await this.o.sink.writeIfChanged(rel, content);
      if (r.changed) report.written.push(rel);
      if (this.lastError.delete(rel)) this.o.logger.info(`[shadow-core] assistant content: ${rel} written again`);
      return true;
    } catch (err) {
      this.failed(report, rel, err);
      return false;
    }
  }

  private failed(report: ContentRunReport, rel: string, err: unknown): void {
    report.failed.push(rel);
    // Gate refusals carry a fixed reason; other errors only their class (no paths or data in the journal).
    const why = err instanceof AreaWriteError ? err.message : err instanceof Error ? err.name : "error";
    if (this.lastError.get(rel) === why) return;
    this.lastError.set(rel, why);
    this.o.logger.warn(`[shadow-core] assistant content: ${rel} not written (${why}); retried next run`);
  }
}
