/**
 * The PC action log (docs/11 D9, vault plan T30): append-only JSONL, one file
 * per local day under `<SHADOW_DATA_DIR>/pc/actions/YYYY-MM-DD.jsonl`, one line
 * per decision on a PC tool call (run, refused, declined, failed…).
 *
 * Like `usage/`, the folder ignores itself: before the first write the Core
 * puts a `.gitignore` containing `*` into it (never overwriting one). Only the
 * whitelisted fields below are written: no arguments, search texts or window
 * titles (those stay in the conversation log). Files older than
 * `PC_ACTION_RETENTION_DAYS` days are removed by `prune()`, which the Core
 * calls once at startup. Role dev: `dataDir` is `<mirror>/dev` (docs/13 §7.7);
 * writes are checked by the data write guard (dev-writes.ts).
 */
import { appendFile, mkdir, readdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { dayStamp } from "../conversation-log.js";
import { assertDataWrite } from "../dev-writes.js";

/** Folder under the data dir (`<dataDir>/pc/actions`). */
export const PC_ACTIONS_DIR = join("pc", "actions");
export const PC_ACTION_RETENTION_DAYS = 90;

/** docs/11 D9 decisions (`ambiguous`: app resolution found several, T31). */
export type PcActionDecision =
  | "done"
  | "ambiguous"
  | "failed"
  | "not_found"
  | "not_allowed"
  | "declined"
  | "timeout"
  | "locked"
  | "unavailable"
  | "submitted";

/**
 * Why the user was asked: `level` = the tool always asks (power), `fullscreen`
 * = docs/11 D8 asked for a window-opening action; null = not asked.
 */
export type PcActionConfirm = "level" | "fullscreen" | null;

/** One decision. `ts` is added on write. */
export interface PcActionRecord {
  device: string | null;
  sessionId: string | null;
  turnId: string | null;
  tier: number | null;
  /** Model tool name (`pc_lock`). */
  tool: string;
  /** docs/11 D2 action (`lock`). */
  action: string;
  /** Permission row id; null when the target was not resolved or the list is unavailable. */
  row: string | null;
  /** The row's display name ("Ekranı kilitle"); a catalogue name, never user text. */
  label: string | null;
  decision: PcActionDecision;
  confirm: PcActionConfirm;
  /** The desktop flags when the decision was made; null outside `full`. */
  state: { locked: boolean; fullscreen: boolean } | null;
}

/** What the PC tools need of the log. */
export interface PcActionSink {
  append(record: PcActionRecord): Promise<void>;
}

const SELF_IGNORE = "# Created by Shadow Assistant Core: this folder holds private runtime data.\n*\n";
const DAY_FILE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;
const DAY_MS = 24 * 60 * 60 * 1000;

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);

export class PcActionLog implements PcActionSink {
  private queue: Promise<void> = Promise.resolve();
  private ready: Promise<void> | undefined;
  readonly dir: string;

  constructor(
    dataDir: string,
    private readonly now: () => Date = () => new Date(),
    private readonly warn: (msg: string) => void = (m) => console.warn(m),
  ) {
    this.dir = join(dataDir, PC_ACTIONS_DIR);
  }

  private ensureDir(): Promise<void> {
    this.ready ??= (async () => {
      assertDataWrite(join(this.dir, ".gitignore"));
      await mkdir(this.dir, { recursive: true });
      // `wx`: never overwrite a .gitignore the user may have edited.
      await writeFile(join(this.dir, ".gitignore"), SELF_IGNORE, { flag: "wx" }).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== "EEXIST") throw err;
      });
    })();
    // Retry on the next append if setup failed.
    this.ready.catch(() => {
      this.ready = undefined;
    });
    return this.ready;
  }

  /** Appends one record. Writes are serialized; failures are warned, never thrown. */
  append(record: PcActionRecord): Promise<void> {
    this.queue = this.queue
      .then(async () => {
        const at = this.now();
        // Field by field: nothing the caller adds to the object can reach the file.
        const line = `${JSON.stringify({
          ts: at.getTime(),
          device: str(record.device),
          sessionId: str(record.sessionId),
          turnId: str(record.turnId),
          tier: typeof record.tier === "number" && Number.isFinite(record.tier) ? record.tier : null,
          tool: record.tool,
          action: record.action,
          row: str(record.row),
          label: str(record.label),
          decision: record.decision,
          confirm: record.confirm ?? null,
          state: record.state ? { locked: record.state.locked === true, fullscreen: record.state.fullscreen === true } : null,
        })}\n`;
        await this.ensureDir();
        const file = join(this.dir, `${dayStamp(at)}.jsonl`);
        assertDataWrite(file);
        await appendFile(file, line, "utf8");
      })
      .catch((err: Error) => this.warn(`[shadow-core] pc action log write failed: ${err.message}`));
    return this.queue;
  }

  /**
   * Removes day files older than the retention (by their name's date, local
   * days like the writer). Only `YYYY-MM-DD.jsonl` files are touched. Returns
   * how many were removed; never throws (a missing folder is 0).
   */
  async prune(): Promise<number> {
    const cutoff = dayStamp(new Date(this.now().getTime() - PC_ACTION_RETENTION_DAYS * DAY_MS));
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") this.warn(`[shadow-core] pc action log prune failed: ${(err as Error).message}`);
      return 0;
    }
    let removed = 0;
    for (const name of names) {
      const m = DAY_FILE.exec(name);
      if (!m || (m[1] as string) >= cutoff) continue;
      try {
        const file = join(this.dir, name);
        assertDataWrite(file);
        await unlink(file);
        removed++;
      } catch (err) {
        this.warn(`[shadow-core] pc action log prune failed for ${name}: ${(err as Error).message}`);
      }
    }
    return removed;
  }

  /** Resolves when all queued writes finished. */
  flush(): Promise<void> {
    return this.queue;
  }
}
