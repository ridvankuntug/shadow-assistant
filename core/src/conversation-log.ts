/**
 * Conversation records: one JSONL file per WebSocket session under
 * `<SHADOW_DATA_DIR>/conversations/YYYY-MM-DD/<sessionId>.jsonl`.
 *
 * The data dir usually lives inside the user's vault (a git repository whose
 * own .gitignore we must not edit), so on creation the Core writes a
 * `.gitignore` containing `*` into the data dir itself: the folder ignores
 * itself and everything in it.
 *
 * Role dev (docs/13 §7.7, T21.5): `dataDir` is `<mirror>/dev`, so the
 * development Core's own records go to `dev/conversations/`; the UI history
 * also reads the mirror's `conversations/` (`readDirs`). Every write path is
 * checked by the data write guard (dev-writes.ts).
 */
import { appendFile, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { assertDataWrite } from "./dev-writes.js";
import type { ConversationItem, HistoryItem } from "./protocol.js";

export type LogEntry =
  | { kind: "session_start"; device: string; client?: string; clientVersion?: string }
  | { kind: "session_end"; reason: string }
  | { kind: "user"; id: string; text: string; source: "text" | "voice" }
  | { kind: "assistant"; id: string; text: string; cancelled?: boolean }
  | { kind: "tool_call"; id: string; tool: string; level: string; reason: string; input: unknown }
  | { kind: "tool_result"; id: string; tool: string; status: "done" | "error" }
  | {
      kind: "permission";
      id: string;
      tool: string;
      decision: "allow" | "deny";
      level: string;
      by?: string;
      requestId?: string;
      /** Why the write gate raised the call to a card (docs/14 Decision 13); absent = no gate raise. */
      gate?: string;
    }
  | {
      kind: "usage";
      id: string;
      tier?: number;
      model: string;
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens?: number;
      cacheWriteTokens?: number;
      durationMs: number;
      costUsd?: number;
      outcome?: string;
    }
  | {
      /** Routing decision (T7): which tier handled the turn, and why. */
      kind: "route";
      id: string;
      tier: number;
      model?: string;
      rule?: string;
      /** Tier 0 only: why the turn fell back to the model. */
      fallback?: string;
      escalated?: boolean;
      /** T73.1: a tier-3 request on tier 2, near the daily usage threshold. */
      budget?: boolean;
    }
  | {
      /**
       * Latency split of one model turn (docs/07 §Usage records). All values in
       * ms from receiving the frame (voice: from the transcript). `warm`: the
       * model session was already running; `sdkDurationMs`: the model's own
       * duration. Readers ignore unknown kinds.
       */
      kind: "timing";
      id: string;
      tier: number;
      warm: boolean;
      queryAgeMs: number;
      routeMs: number;
      firstDeltaMs?: number;
      doneMs: number;
      sdkDurationMs: number;
      firstSpeechMs?: number;
      /** The turn waited this long for a context compaction of its device (docs/06). */
      waitedForCompactMs?: number;
    }
  /** T88.6: the user started a new conversation: no turn of the device that began before belongs to it. */
  | { kind: "conversation_new" }
  | { kind: "error"; id?: string; code: string; message: string };

export type StoredEntry = LogEntry & { ts: number; sessionId: string };

const SELF_IGNORE = "# Created by Shadow Assistant Core: this folder holds private runtime data.\n*\n";
const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** T88.1: messages of a restored conversation, and how far back its files are looked for. */
export const MAX_CONVERSATION_ITEMS = 50;
const CONVERSATION_LOOKBACK_MS = 24 * 3_600_000;
/** Day folders the UI's reads go back (as `history`). */
const MAX_DAYS = 14;

/** One turn read back from the files (T88). */
export interface StoredTurn {
  items: ConversationItem[];
  /** No answer yet and its session is open in this process. */
  running: boolean;
}

interface StoredSession {
  entries: StoredEntry[];
  /** It still runs in this process. */
  live: boolean;
}

/** When the user last started a new conversation (T88.6), epoch ms; 0 = nowhere in `entries`. */
export function newestStart(entries: readonly StoredEntry[]): number {
  return entries.reduce((at, e) => (e.kind === "conversation_new" ? Math.max(at, e.ts) : at), 0);
}

/** Local calendar date `YYYY-MM-DD`. */
export function dayStamp(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export class ConversationLog {
  private ready: Promise<void> | undefined;
  /** Sessions of this process without a `session_end`; any other file without one was cut off. */
  private readonly open = new Map<string, SessionLog>();

  /**
   * @param readDirs further `conversations` folders the history reads (role dev:
   *   the mirror's), never written. Read only by `history()`.
   */
  constructor(
    readonly dataDir: string,
    private readonly now: () => Date = () => new Date(),
    private readonly warn: (msg: string) => void = (m) => console.warn(m),
    private readonly readDirs: readonly string[] = [],
  ) {}

  /** Creates the data dir and its self-ignoring .gitignore (idempotent). */
  ensureDir(): Promise<void> {
    this.ready ??= (async () => {
      const dir = join(this.dataDir, "conversations");
      const ignore = join(this.dataDir, ".gitignore");
      assertDataWrite(dir);
      assertDataWrite(ignore);
      await mkdir(dir, { recursive: true });
      // `wx`: never overwrite a .gitignore the user may have edited.
      await writeFile(ignore, SELF_IGNORE, { flag: "wx" }).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== "EEXIST") throw err;
      });
    })();
    return this.ready;
  }

  session(sessionId: string): SessionLog {
    if (!SESSION_ID_RE.test(sessionId)) throw new Error("invalid session id");
    const file = join(this.dataDir, "conversations", dayStamp(this.now()), `${sessionId}.jsonl`);
    const s = new SessionLog(this, sessionId, file, this.now, this.warn);
    this.open.set(sessionId, s);
    return s;
  }

  /** Called by the session's own log once its `session_end` was written (or failed). */
  ended(sessionId: string): void {
    this.open.delete(sessionId);
  }

  /**
   * T88.1: the device's last conversation, oldest first: its messages back to the first pause longer
   * than `windowMs`, or to where the user started a new one (T88.6); empty when the last one is older than
   * that. Only sessions whose `session_start` names exactly this device (so no scheduled job or delayed run),
   * never the mirror (`readDirs`).
   */
  async conversation(device: string, windowMs: number): Promise<ConversationItem[]> {
    const now = this.now().getTime();
    const sessions = await this.sessionsOf((d) => d === device, now - CONVERSATION_LOOKBACK_MS);
    const start = newestStart(sessions.flatMap((s) => s.entries));
    const items = sessions
      .flatMap((s) => turnsIn(s.entries, s.live))
      // By the turn's first line: a turn stopped by "Yeni sohbet" writes its answer after the boundary.
      .filter((t) => (t.items[0]?.ts ?? 0) >= start)
      .flatMap((t) => t.items);
    items.sort((a, b) => a.ts - b.ts);
    let from = items.length;
    let next = now;
    while (from > 0 && next - (items[from - 1] as ConversationItem).ts <= windowMs) next = (items[--from] as ConversationItem).ts;
    return items.slice(Math.max(from, items.length - MAX_CONVERSATION_ITEMS));
  }

  /** T88.4, T88.5: the turn `id` of one of `devices` (session names), or undefined. */
  async turn(devices: readonly string[], id: string): Promise<StoredTurn | undefined> {
    return (await this.sessionsOf((d) => devices.includes(d), 0, id)).flatMap((s) => turnsIn(s.entries, s.live, id)).at(-1);
  }

  /** This data dir's sessions of the matching devices, from files written since `since` (`id`: only those that name it). */
  private async sessionsOf(matches: (device: string) => boolean, since: number, id?: string): Promise<StoredSession[]> {
    // The other sessions of the device may have lines still on their way to the disk.
    await Promise.all([...this.open.values()].map((s) => s.flush()));
    const root = join(this.dataDir, "conversations");
    const days = (await readdir(root).catch(() => [] as string[])).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort().slice(-MAX_DAYS);
    const out: StoredSession[] = [];
    for (const day of days) {
      for (const f of await readdir(join(root, day)).catch(() => [] as string[])) {
        if (!f.endsWith(".jsonl")) continue;
        const file = join(root, day, f);
        // By write time, not by folder: a long session keeps writing into the folder of its first day.
        if (since > 0 && ((await stat(file).catch(() => undefined))?.mtimeMs ?? 0) < since) continue;
        const text = await readFile(file, "utf8").catch(() => "");
        if (id !== undefined && !text.includes(JSON.stringify(id))) continue;
        const entries = parseLines(text);
        const start = entries.find((e) => e.kind === "session_start");
        if (start?.kind !== "session_start" || !matches(start.device)) continue;
        const live = this.open.has(start.sessionId) && !entries.some((e) => e.kind === "session_end");
        out.push({ entries, live });
      }
    }
    return out;
  }

  /**
   * Most recent user/assistant messages across all sessions (newest last).
   * Scans the newest day folders until `limit` items are collected; with
   * `readDirs`, a day is the same-named folder in each of them.
   */
  async history(limit: number, maxDays = MAX_DAYS): Promise<HistoryItem[]> {
    const roots = [join(this.dataDir, "conversations"), ...this.readDirs];
    const found = new Set<string>();
    for (const root of roots) {
      // A missing folder has no history.
      for (const d of await readdir(root).catch(() => [] as string[])) if (/^\d{4}-\d{2}-\d{2}$/.test(d)) found.add(d);
    }
    const days = [...found].sort().reverse().slice(0, maxDays);
    const items: HistoryItem[] = [];
    // A session spanning midnight keeps writing into its start-day folder, so
    // read one more (older) folder after the limit is reached.
    let extra = 1;
    for (const day of days) {
      const files: string[] = [];
      for (const root of roots) {
        for (const f of await readdir(join(root, day)).catch(() => [] as string[])) {
          if (f.endsWith(".jsonl")) files.push(join(root, day, f));
        }
      }
      for (const file of files) {
        const text = await readFile(file, "utf8").catch(() => "");
        for (const e of parseLines(text)) {
          if ((e.kind === "user" || e.kind === "assistant") && typeof e.text === "string" && e.text !== "") {
            items.push({ id: e.id, role: e.kind, text: e.text, ts: e.ts });
          }
        }
      }
      if (items.length >= limit && extra-- <= 0) break;
    }
    items.sort((a, b) => a.ts - b.ts);
    return items.slice(-limit);
  }
}

function parseLines(text: string): StoredEntry[] {
  const out: StoredEntry[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line) as StoredEntry | null;
      if (typeof e === "object" && e !== null) out.push(e);
    } catch {
      // A torn last line (crash mid-write) is skipped.
    }
  }
  return out;
}

/** The turns (or only `id`) of one session file; `live`: the session still runs in this process. */
function turnsIn(entries: readonly StoredEntry[], live: boolean, id?: string): StoredTurn[] {
  interface Turn {
    user?: StoredEntry & { kind: "user" };
    answer?: StoredEntry & { kind: "assistant" };
    failed?: boolean;
    routed?: boolean;
  }
  const turns = new Map<string, Turn>();
  for (const e of entries) {
    if (e.kind !== "user" && e.kind !== "assistant" && e.kind !== "error" && e.kind !== "route") continue;
    if (typeof e.id !== "string" || (id !== undefined && e.id !== id)) continue;
    let t = turns.get(e.id);
    if (!t) turns.set(e.id, (t = {}));
    if (e.kind === "user") t.user = e;
    else if (e.kind === "assistant") t.answer = e;
    else if (e.kind === "error") t.failed = true;
    else t.routed = true;
  }
  const out: StoredTurn[] = [];
  for (const [turnId, t] of turns) {
    const items: ConversationItem[] = [];
    const running = !t.answer && !t.failed && live;
    // A spoken "evet" to a card is a user line without a route: nothing is missing after it.
    const unanswered = !t.answer && !running && (t.failed === true || t.routed === true);
    if (typeof t.user?.text === "string" && t.user.text !== "") {
      items.push({ id: turnId, role: "user", text: t.user.text, ts: t.user.ts, ...(unanswered ? { state: "unanswered" as const } : {}) });
    }
    if (typeof t.answer?.text === "string" && t.answer.text !== "") {
      items.push({ id: turnId, role: "assistant", text: t.answer.text, ts: t.answer.ts, ...(t.answer.cancelled ? { state: "cancelled" as const } : {}) });
    }
    if (items.length > 0) out.push({ items, running });
  }
  return out;
}

export class SessionLog {
  private queue: Promise<void> = Promise.resolve();
  private dirMade = false;

  constructor(
    private readonly log: ConversationLog,
    readonly sessionId: string,
    readonly file: string,
    private readonly now: () => Date,
    private readonly warn: (msg: string) => void,
  ) {}

  /** Appends one entry; false = it is not on disk. Writes are serialized; failures are warned, never thrown. */
  append(entry: LogEntry): Promise<boolean> {
    const line = `${JSON.stringify({ ts: this.now().getTime(), sessionId: this.sessionId, ...entry })}\n`;
    const written = this.queue
      .then(async () => {
        await this.log.ensureDir();
        assertDataWrite(this.file);
        if (!this.dirMade) {
          await mkdir(join(this.file, ".."), { recursive: true });
          this.dirMade = true;
        }
        await appendFile(this.file, line, "utf8");
        return true;
      })
      .catch((err: Error) => {
        this.warn(`[shadow-core] conversation log write failed: ${err.message}`);
        return false;
      });
    this.queue = written.then(() => {
      if (entry.kind === "session_end") this.log.ended(this.sessionId);
    });
    return written;
  }

  /** Resolves when all queued writes finished. */
  flush(): Promise<void> {
    return this.queue;
  }
}
