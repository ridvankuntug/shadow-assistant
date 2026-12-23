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
import { appendFile, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { assertDataWrite } from "./dev-writes.js";
import type { HistoryItem } from "./protocol.js";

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
  | { kind: "error"; id?: string; code: string; message: string };

export type StoredEntry = LogEntry & { ts: number; sessionId: string };

const SELF_IGNORE = "# Created by Shadow Assistant Core: this folder holds private runtime data.\n*\n";
const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** Local calendar date `YYYY-MM-DD`. */
export function dayStamp(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export class ConversationLog {
  private ready: Promise<void> | undefined;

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
    return new SessionLog(this, sessionId, file, this.now, this.warn);
  }

  /**
   * Most recent user/assistant messages across all sessions (newest last).
   * Scans the newest day folders until `limit` items are collected; with
   * `readDirs`, a day is the same-named folder in each of them.
   */
  async history(limit: number, maxDays = 14): Promise<HistoryItem[]> {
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
        for (const line of text.split("\n")) {
          if (!line.trim()) continue;
          try {
            const e = JSON.parse(line) as StoredEntry;
            if ((e.kind === "user" || e.kind === "assistant") && typeof e.text === "string" && e.text !== "") {
              items.push({ id: e.id, role: e.kind, text: e.text, ts: e.ts });
            }
          } catch {
            // A torn last line (crash mid-write) is skipped.
          }
        }
      }
      if (items.length >= limit && extra-- <= 0) break;
    }
    items.sort((a, b) => a.ts - b.ts);
    return items.slice(-limit);
  }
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
    this.queue = written.then(() => {});
    return written;
  }

  /** Resolves when all queued writes finished. */
  flush(): Promise<void> {
    return this.queue;
  }
}
