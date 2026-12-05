/**
 * The development Core's data layout and write rules (docs/13 §7.7, K10a, M6,
 * M7; T21.2, T21.5).
 *
 * A role-dev Core runs on the PC with `SHADOW_DATA_DIR` = the mirror of the Pi's
 * data folder. The mirror has one writer, the tray's mirror writer, and that
 * writer never touches the top-level `dev/` folder. So a role-dev Core:
 *
 * - **reads** memory (`memory/`), dev-notes (`dev-notes/`) and conversations
 *   (`conversations/`, next to its own) from the mirror;
 * - **writes** every file it needs to run under `<dataDir>/dev/` (`stateDir`):
 *   its conversations, sessions, usage, notifications, … (`dataLayout`);
 * - **never writes** memory or dev-notes itself: those writes go to a
 *   `DevWriteSink`, which hands them to the Pi Core (T21.3/T21.4) or, without a
 *   link, appends them to `dev/dropped-writes.jsonl` (`DroppedWriteSink`, M7);
 * - is held to it by the write guard: with `installDataWriteGuard(dataDir)`
 *   every write path of the Core (atomic writes, quarantine renames, the
 *   conversation and usage logs, the Agent SDK folder, the memory health check,
 *   the dropped-writes file) is checked by `assertDataWrite`, which throws for
 *   a path inside `dataDir` but outside `dataDir/dev`, also when a link or
 *   junction on the way under `dev/` leads elsewhere (the real path of the
 *   deepest existing folder must be in the real `dataDir/dev`). Paths outside
 *   `dataDir` (temp files of the SDK, the CLI's own folder) are not the guard's
 *   business.
 *
 * In role prod nothing here changes a path: `stateDir` is `dataDir`, no guard
 * is installed and no sink is built.
 */
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { appendFile, mkdir } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { DevWriteKind } from "./protocol.js";
import type { CoreRole } from "./role.js";

/** The top-level folder of the data folder that belongs to the development Core (M6). */
export const DEV_DIR = "dev";
/** `dev/dropped-writes.jsonl`: writes the Pi did not take (M7). */
export const DROPPED_WRITES_FILE = "dropped-writes.jsonl";

// ---------------------------------------------------------------------------
// Layout

export interface DataLayout {
  /** The data folder (role dev: the mirror). Memory, dev-notes and conversations are read here. */
  dataDir: string;
  /** Where the Core writes its own files: `dataDir` in role prod, `<dataDir>/dev` in role dev. */
  stateDir: string;
  /** Role dev: memory and dev-notes are read only, their writes go to a `DevWriteSink`. */
  readOnlyShared: boolean;
  /**
   * Conversation folders read for the UI history besides the Core's own
   * (`<stateDir>/conversations`): role dev adds the mirror's `conversations/`.
   */
  extraConversationDirs: string[];
}

export function dataLayout(dataDir: string, role: CoreRole): DataLayout {
  if (role !== "dev") return { dataDir, stateDir: dataDir, readOnlyShared: false, extraConversationDirs: [] };
  return {
    dataDir,
    stateDir: join(dataDir, DEV_DIR),
    readOnlyShared: true,
    extraConversationDirs: [join(dataDir, "conversations")],
  };
}

// ---------------------------------------------------------------------------
// Write guard

/** Thrown when a role-dev Core tries to write into the data folder outside `dev/`. */
export class DataWriteRefused extends Error {
  constructor() {
    // No path in the message: it ends up in logs next to user data.
    super("role dev: write outside the data folder's dev/ refused (docs/13 §7.7)");
    this.name = "DataWriteRefused";
  }
}

interface Guard {
  /** The data folder as given (normalized). */
  root: string;
  dev: string;
  /** Its real path (links resolved) at install, for the link check. */
  realDev: string;
}

let guard: Guard | undefined;

const norm = (p: string): string => {
  const r = resolve(p);
  return process.platform === "win32" ? r.toLowerCase() : r;
};

/** Whether `child` is `parent` or inside it (both normalized). */
function within(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

/**
 * Turns the guard on for the process (role dev, once at startup): from now on
 * `assertDataWrite` refuses paths inside `dataDir` but outside `dataDir/dev`.
 */
export function installDataWriteGuard(dataDir: string): void {
  const root = norm(dataDir);
  const realRoot = existsSync(dataDir) ? realpathSync.native(dataDir) : dataDir;
  guard = { root, dev: norm(join(dataDir, DEV_DIR)), realDev: norm(join(realRoot, DEV_DIR)) };
}

/** Test seam: turns the guard off again. */
export function clearDataWriteGuard(): void {
  guard = undefined;
}

/** False when the guard is on and `path` is in the data folder but not under `dev/`. */
export function dataWriteAllowed(path: string): boolean {
  if (!guard) return true;
  const p = norm(path);
  if (!within(guard.root, p)) return true;
  if (!within(guard.dev, p)) return false;
  const real = realOfDeepestExisting(path);
  return real !== undefined && within(guard.realDev, real);
}

/**
 * The real path of `path`'s deepest existing part, with the rest appended
 * (normalized): a link or junction anywhere on the way is followed. A part
 * that exists but cannot be resolved (a dangling link, no access) gives
 * `undefined`: the caller refuses (fail closed).
 */
function realOfDeepestExisting(path: string): string | undefined {
  try {
    let existing = resolve(path);
    const rest: string[] = [];
    // lstat, not exists: a dangling link is an existing entry (its realpath fails below).
    while (lstatSync(existing, { throwIfNoEntry: false }) === undefined) {
      const up = dirname(existing);
      if (up === existing) break;
      rest.unshift(basename(existing));
      existing = up;
    }
    return norm(join(realpathSync.native(existing), ...rest));
  } catch {
    return undefined;
  }
}

/** Throws `DataWriteRefused` where `dataWriteAllowed` is false. Every write path of the Core calls it. */
export function assertDataWrite(path: string): void {
  if (!dataWriteAllowed(path)) throw new DataWriteRefused();
}

// ---------------------------------------------------------------------------
// Forwarded writes

/**
 * What a role-dev Core would have written into the shared data (docs/13 §7.7
 * `dev_write.kind`, protocol.ts). The payload shapes are fixed by T21.3
 * (docs/02 "Development Core link"; the Pi checks them in dev-role.ts):
 * - `memory_note`: `{kind, text, keywords?}` or `{kind:"lesson", rule, target, keywords?}`
 *   (the `memory_note` tool's checked arguments);
 * - `memory_forget`: `{ids:[…]}` only (the tool and a UI delete; `all` is sent
 *   as the ids the mirror holds, a text alone is not sent);
 * - `memory_update`: reserved; nothing in role dev produces it and the Pi
 *   answers `unsupported`;
 * - `dev_note`: one dev-notes change (`DevNoteOp` in dev-notes.ts).
 */
export type { DevWriteKind };

/** Why a write did not reach the Pi. `no_link`: there is no link yet (T21.3/T21.4 build it). */
export type DevWriteDropReason = "no_link";

export type DevWriteOutcome = { status: "forwarded" } | { status: "dropped"; reason: DevWriteDropReason };

/**
 * Where a role-dev Core sends its memory and dev-notes writes. The Pi link
 * (T21.3/T21.4) is the second implementation. Never rejects.
 */
export interface DevWriteSink {
  forward(kind: DevWriteKind, payload: unknown): Promise<DevWriteOutcome>;
  /** Resolves once every write handed over so far is settled (shutdown). Never rejects. */
  flush(): Promise<void>;
}

export interface DroppedWriteSinkOptions {
  /** The role-dev `stateDir` (`<dataDir>/dev`). */
  stateDir: string;
  log?: (level: "info" | "warn", message: string) => void;
  now?: () => number;
  reason?: DevWriteDropReason;
}

/**
 * M7 "Pi unreachable": each write is appended with its full content to
 * `dev/dropped-writes.jsonl` as `{ts, kind, payload, reason}`, one warning log
 * line (kind and reason only, never the payload). No resend. Appends are
 * serialized; a failed append is logged and the write is lost.
 */
export class DroppedWriteSink implements DevWriteSink {
  readonly file: string;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly o: DroppedWriteSinkOptions) {
    this.file = join(o.stateDir, DROPPED_WRITES_FILE);
  }

  forward(kind: DevWriteKind, payload: unknown): Promise<DevWriteOutcome> {
    const reason = this.o.reason ?? "no_link";
    const line = `${JSON.stringify({ ts: (this.o.now ?? Date.now)(), kind, payload, reason })}\n`;
    const run = this.queue.then(async () => {
      try {
        assertDataWrite(this.file);
        await mkdir(this.o.stateDir, { recursive: true });
        await appendFile(this.file, line, "utf8");
        this.o.log?.("warn", `[shadow-core] dev write ${kind} not sent to the Pi (${reason}); kept in dev/${DROPPED_WRITES_FILE}`);
      } catch (err) {
        this.o.log?.("warn", `[shadow-core] dev write ${kind} not sent to the Pi (${reason}) and not kept: ${(err as Error)?.name ?? "error"}`);
      }
    });
    this.queue = run;
    return run.then(() => ({ status: "dropped", reason }));
  }

  /** Resolves when all queued appends finished. */
  flush(): Promise<void> {
    return this.queue.then(() => undefined);
  }
}
