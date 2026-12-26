/**
 * Development notes (T7.y, T7.w.3; docs/08-learning-fast-path.md): counted,
 * privacy-safe notes for the Development tab. Two files in
 * `<SHADOW_DATA_DIR>/dev-notes/`, both version 1:
 *
 * `tools.json` (writer: the MCP gateway's tool-list refresh):
 *
 *   {
 *     "version": 1,
 *     "catalog": { "<service>": ["<tool>", …] },   // last tool list seen
 *     "notes": [ { kind, service, tool, level?, count, firstSeen, lastSeen, status?, statusAt? } ]
 *   }
 *
 *   Note kinds (one note per kind + service + tool; repeats only bump `count`
 *   and `lastSeen`, at most once per `touchMs`, so the file does not grow):
 *   - `new_tool`       "new tool: classify" — listed, but no services.yaml rule names it
 *                      (it runs at `confirm` until classified). Closed by itself (T27):
 *                      a list in which a rule classifies the tool marks an open note
 *                      `fixed` (with the new `level`); an ignored note is left as is,
 *                      and the note opens again if the tool loses its rule
 *   - `tool_added`     appeared since the previous list (not on the first list)
 *   - `tool_removed`   was in the previous list, gone now (a rename shows as removed + added)
 *   - `rule_unmatched` an exact services.yaml rule names a tool the service does not list
 *
 * `turns.json` (writers: the session and the gateway's call path, T7.w.3b):
 *
 *   { "version": 1, "notes": [ { kind, …key fields, message, count, firstSeen, lastSeen,
 *                                 lastTurnId?, commands?, status?, statusAt? } ] }
 *
 *   - `missing_capability` key: reason + service + tool
 *   - `wandering`          key: tier + route source/rule + sorted unique tool names (max 5)
 *   - `tool_error`         key: service + tool + errorClass (`classifyToolError`); not for a PC answer that
 *                          only says "nothing to do / not there" (T98.5, `PC_EXPECTED_CODES`)
 *   - `rule_suspended`     key: rule id + reason
 *   - `unknown_name`       key: the spoken name (normalized): a tier-0 rule found no
 *                          entity for it and the turn fell back to the model (T7.w.10i);
 *                          at most MAX_UNKNOWN_NAME_NOTES of them (T50)
 *   - `misunderstood`      key: `ref` (T28.3, docs/08 §T28.3): the user flagged a completed turn with a
 *                          correction phrase ("yanlış anladın"). `ref` is Core-made
 *                          (`misunderstoodRef`: hash of session id + client turn id), plus `input`
 *                          (`voice` | `text`), `cause` (`stt` | `understanding` | `unknown`; a text turn
 *                          is always `understanding`), `causeAt`, the final `tier` and `routeSource` /
 *                          `routeRule`, and exactly one `commands` entry: the flagged turn's text and
 *                          start. Written by `recordMisunderstood` only (never by `record`, never
 *                          forwarded: role dev keeps none); a repeat flag is a no-op (no count bump, no
 *                          reopen); at most MAX_MISUNDERSTOOD_NOTES of them
 *   Every occurrence counts (except `misunderstood`); writes are coalesced (at most one per
 *   `coalesceMs`, `flush()` on shutdown).
 *
 *   `commands` (T69): the user commands of the last MAX_NOTE_COMMANDS turns that
 *   produced the note, newest first, each `{ text, at }` (`clipCommand`: one
 *   line, at most MAX_COMMAND_CHARS characters, "…" if clipped; `at` = turn
 *   start, ISO). A copy, not a link: it survives a deleted conversation log.
 *   Optional: notes written before T69 have none, and a malformed list is
 *   dropped on read (the note is kept).
 *
 * Both files share the counting logic (`observeNote`: find by key, bump
 * `count` / `lastSeen`; `capNotes`: keep the MAX_NOTES most recently seen) and
 * the file handling (`CountedNotesFile`: quarantine on corruption, serialized
 * atomic writes). `status` (`ignored` / `fixed`, absent = open) is set by the
 * Development tab; a `fixed` note observed again after `statusAt` is open again,
 * an `ignored` note keeps counting.
 *
 * Privacy: only enum values, tool / service / rule names, tier, counts, times
 * and the opaque turn id are stored. Never arguments, results, entity or room
 * names, error messages, URLs or tokens, and no user text except the two
 * approved exceptions below. TurnNotes copies the
 * whitelisted fields of its input one by one (never spreads it), and names it
 * cannot trust (a tool name the model made up) must look like an identifier.
 * One exception, approved for T7.w.10i: an `unknown_name` note keeps the name
 * the user said (normalized, bounded, letters / digits / spaces only), because
 * that name is exactly what the developer has to add as an HA alias. It stays
 * in this local file: the Development tab item carries only the fixed message,
 * and nothing here logs it. Error texts are only classified, never stored.
 * The second, approved for T69 (user, 2026-12-10): a turn note keeps a clipped
 * copy of the triggering commands (`commands`), so the developer can see what
 * was asked; they are shown in the Development tab and in
 * `Gelistirme-Notlari.md` (the vault's private git repository, like the "not
 * al" notes). Command texts are never logged and never forwarded over the
 * development Core's write link (`DevNoteOp` carries key fields only).
 *
 * Role dev (docs/13 §7.7, T21.2): with `forward` set, both files are read from
 * the mirror and never written (no write, no quarantine); every change is
 * applied in memory (so the development Core's Development tab shows it) and
 * handed to `forward` as a `DevNoteOp` (the Core sends it to the Pi as a
 * `dev_note` write). The op carries the same whitelisted fields the file would.
 * On the Pi (T21.3, dev-role.ts) the op is checked again and applied through
 * the same methods with `origin: "dev"`.
 */
import { createHash } from "node:crypto";
import { join } from "node:path";
import { readJsonOrQuarantine, writeFileAtomic } from "./atomic-file.js";
import { dayStamp } from "./conversation-log.js";

// ---------------------------------------------------------------------------
// Shared counted-notes helper

export type NoteStatus = "ignored" | "fixed";

/** The fields every counted note has. */
export interface CountedNote {
  count: number;
  firstSeen: string;
  lastSeen: string;
  /** Development-tab state; absent = open. */
  status?: NoteStatus;
  /** When `status` was set (ISO). */
  statusAt?: string;
  /**
   * T21.3 (docs/13 §7.7, M7): `"dev"` on a note the development Core created
   * over its write link (`dev_note`). Set only when the note is created; a
   * note that already existed keeps its origin. Absent on every other note.
   */
  origin?: "dev";
}

export interface ObserveResult<N> {
  note: N;
  created: boolean;
  /** Whether anything in the note list changed (the file needs a write). */
  changed: boolean;
}

/**
 * Finds the note whose `keyOf` equals `key` and records one observation, or
 * appends `create(stamp)`. With `touchMs` set, a repeat bumps `count` /
 * `lastSeen` only if the last one is at least `touchMs` old; without it every
 * observation counts. A `fixed` note observed after its `statusAt` is opened
 * again (status cleared), whether or not the observation counts.
 */
export function observeNote<N extends CountedNote>(
  notes: N[],
  keyOf: (n: N) => string,
  key: string,
  nowMs: number,
  create: (stamp: string) => N,
  touchMs?: number,
): ObserveResult<N> {
  const stamp = new Date(nowMs).toISOString();
  const existing = notes.find((n) => keyOf(n) === key);
  if (!existing) {
    const note = create(stamp);
    notes.push(note);
    return { note, created: true, changed: true };
  }
  let changed = false;
  // `!(now <= at)` also reopens a note whose statusAt is missing or unparsable.
  if (existing.status === "fixed" && !(nowMs <= Date.parse(existing.statusAt ?? ""))) {
    delete existing.status;
    delete existing.statusAt;
    changed = true;
  }
  if (touchMs === undefined || nowMs - Date.parse(existing.lastSeen) >= touchMs) {
    existing.count++;
    existing.lastSeen = stamp;
    changed = true;
  }
  return { note: existing, created: false, changed };
}

/** Drops the least recently seen notes beyond `max`. Returns whether it dropped any. */
export function capNotes<N extends CountedNote>(notes: N[], max: number): boolean {
  if (notes.length <= max) return false;
  notes.sort((a, b) => Date.parse(b.lastSeen) - Date.parse(a.lastSeen));
  notes.length = max;
  return true;
}

/**
 * Sets `status` on the note with `key`. Returns false if there is no such note.
 * Setting the status a note already has is a no-op (statusAt unchanged).
 */
export function setNoteStatus<N extends CountedNote>(
  notes: N[],
  keyOf: (n: N) => string,
  key: string,
  status: NoteStatus,
  nowMs: number,
): { found: boolean; changed: boolean } {
  const note = notes.find((n) => keyOf(n) === key);
  if (!note) return { found: false, changed: false };
  if (note.status === status) return { found: true, changed: false };
  note.status = status;
  note.statusAt = new Date(nowMs).toISOString();
  return { found: true, changed: true };
}

export interface CountedNotesFileOptions<F> {
  /** `<SHADOW_DATA_DIR>/dev-notes`. */
  dir: string;
  /** File name inside `dir`. */
  name: string;
  /** Log prefix after "[shadow-core] ", e.g. "dev-notes". */
  label: string;
  validate: (value: unknown) => F | undefined;
  empty: () => F;
  log?: (msg: string) => void;
  /**
   * 0 / undefined: every changing update is written before its promise
   * settles. > 0: changes are kept in memory and written at most once per
   * this many ms (and on `flush()`); a failed write is retried by the next
   * write.
   */
  coalesceMs?: number;
  /** Role dev: never written; changes stay in memory (the caller forwards them). */
  readOnly?: boolean;
}

/**
 * One JSON file of counted notes: lazy load (an invalid file is quarantined and
 * a fresh one started), updates serialized in-process, atomic writes. Never
 * throws from `update()` / `flush()`: failures are logged and the in-memory
 * state is kept.
 */
export class CountedNotesFile<F> {
  readonly file: string;
  private data: F | undefined;
  /** Serializes load + update + write. */
  private chain: Promise<unknown> = Promise.resolve();
  /** In-memory changes not yet on disk (a coalesced change, or a failed write). */
  private pending = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly coalesceMs: number;

  constructor(private readonly o: CountedNotesFileOptions<F>) {
    this.file = join(o.dir, o.name);
    this.coalesceMs = o.coalesceMs ?? 0;
  }

  /**
   * Runs `fn` on the loaded data; `fn` returns whether it changed anything.
   * The promise settles once the change is applied (and, without coalescing,
   * written or failed to write). Never rejects.
   */
  update(fn: (data: F) => boolean): Promise<void> {
    return this.enqueue(async () => {
      const data = await this.load();
      if (!fn(data) || this.o.readOnly) return;
      // Set in both modes and cleared only by a successful write, so flush()
      // retries a failed immediate write too.
      this.pending = true;
      if (this.coalesceMs > 0) {
        this.schedule();
        return;
      }
      await this.write(data);
      this.pending = false;
    });
  }

  /** Writes pending coalesced changes now (shutdown). Never rejects. */
  flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    return this.enqueue(async () => {
      if (!this.pending || this.data === undefined) return;
      await this.write(this.data);
      this.pending = false;
    });
  }

  /** A copy of the current contents, after all queued updates. */
  async read(): Promise<F> {
    await this.chain;
    return structuredClone(await this.load());
  }

  private enqueue(step: () => Promise<void>): Promise<void> {
    const run = this.chain.then(step);
    this.chain = run.catch(() => {});
    return run.catch((err: unknown) =>
      this.o.log?.(`[shadow-core] ${this.o.label} write failed: ${(err as Error)?.message ?? String(err)}`),
    );
  }

  private schedule(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush();
    }, this.coalesceMs);
    // A pending write never keeps the process alive; shutdown calls flush().
    this.timer.unref?.();
  }

  private async load(): Promise<F> {
    if (this.data === undefined) {
      const loaded = await readJsonOrQuarantine(this.file, this.o.validate, {
        onQuarantine: () => this.o.log?.(`[shadow-core] ${this.o.label} file was invalid and was moved aside`),
      });
      this.data = loaded ?? this.o.empty();
    }
    return this.data;
  }

  private async write(data: F): Promise<void> {
    // writeFileAtomic creates the directory.
    await writeFileAtomic(this.file, `${JSON.stringify(data, null, 2)}\n`);
  }
}

// ---------------------------------------------------------------------------
// tools.json (T7.y)

export type DevNoteKind = "new_tool" | "tool_added" | "tool_removed" | "rule_unmatched";

export interface DevNote extends CountedNote {
  kind: DevNoteKind;
  service: string;
  tool: string;
  /** Short Turkish text for the Development tab. */
  message: string;
  /** Permission level a plain call gets (new_tool / tool_added). */
  level?: string;
}

export interface DevNotesFile {
  version: 1;
  catalog: Record<string, string[]>;
  notes: DevNote[];
}

/** One tool of a fresh list, as the policy classifies it. */
export interface CatalogEntry {
  name: string;
  classified: boolean;
  level: string;
}

export const DEV_NOTES_FILE = "tools.json";
/** A repeated observation updates `count`/`lastSeen` at most this often. */
export const DEFAULT_TOUCH_MS = 60 * 60_000;
/** Hard cap so a service with a huge or churning tool list cannot grow the file without bound. */
export const MAX_NOTES = 500;

const MESSAGES: Record<DevNoteKind, string> = {
  new_tool: "yeni araç: sınıflandır",
  tool_added: "araç eklendi",
  tool_removed: "araç kayboldu (adı değişmiş olabilir)",
  rule_unmatched: "services.yaml kuralındaki araç listede yok (adı değişmiş olabilir)",
};

/** Identity of a tools.json note (one note per key). */
export function toolNoteKey(n: Pick<DevNote, "kind" | "service" | "tool">): string {
  return JSON.stringify([n.kind, n.service, n.tool]);
}

/**
 * One dev-notes change of a role-dev Core, forwarded to the Pi as the payload
 * of `dev_write {kind:"dev_note"}`. Shape fixed by T21.3 (docs/02 "Development
 * Core link"); the Pi takes no other field:
 * - `catalog`: the arguments of `recordCatalog`;
 * - `turn`: the note's key fields as `TurnNotes.record` takes them (a
 *   `TurnNoteInput` without `turnId`: the development Core's turn ids point
 *   into its own conversation log, not the Pi's; the Pi builds `message`);
 * - `status`: a Development-tab status change of one note by its key.
 */
export type DevNoteOp =
  | { op: "catalog"; service: string; tools: CatalogEntry[]; exactRules: string[] }
  | { op: "turn"; note: TurnNoteWire }
  | { op: "status"; file: "tools" | "turns"; key: string; status: NoteStatus };

/** The key fields of a turn note on the write link (docs/02 "Development Core link"). */
export type TurnNoteWire = Omit<TurnNote, keyof CountedNote | "lastTurnId" | "message" | "commands">;

/** Options of a write that comes over the development Core's link (T21.3). */
export interface NoteWriteOptions {
  /** Stored on a note this write creates. */
  origin?: "dev";
}

/**
 * Hands one op to the Pi. May return a promise that settles once the write is
 * settled (forwarded or dropped; never rejects); `setStatusAll` waits for it.
 */
export type DevNoteForward = (op: DevNoteOp) => void | Promise<unknown>;

export interface DevNotesOptions {
  /** `<SHADOW_DATA_DIR>/dev-notes`. */
  dir: string;
  now?: () => number;
  touchMs?: number;
  log?: (msg: string) => void;
  /** Role dev: read only, changes go here (module comment). */
  forward?: DevNoteForward;
}

export class DevNotes {
  readonly file: string;
  private readonly now: () => number;
  private readonly touchMs: number;
  private readonly store: CountedNotesFile<DevNotesFile>;
  private readonly forward: DevNoteForward | undefined;

  constructor(o: DevNotesOptions) {
    this.now = o.now ?? Date.now;
    this.touchMs = o.touchMs ?? DEFAULT_TOUCH_MS;
    this.forward = o.forward;
    this.store = new CountedNotesFile({
      dir: o.dir,
      name: DEV_NOTES_FILE,
      label: "dev-notes",
      validate: validateToolsFile,
      empty: () => ({ version: 1, catalog: {}, notes: [] }),
      log: o.log,
      readOnly: o.forward !== undefined,
    });
    this.file = this.store.file;
  }

  /**
   * Records one successful tool list of `service`. `exactRules` are the
   * services.yaml exact rule names of the service. Never throws; the
   * returned promise settles once the file is written (or the write failed).
   */
  recordCatalog(service: string, tools: readonly CatalogEntry[], exactRules: readonly string[] = [], opts: NoteWriteOptions = {}): Promise<void> {
    return this.store.update((data) => {
      const changed = this.apply(data, service, tools, exactRules, opts.origin);
      if (changed) this.forward?.({ op: "catalog", service, tools: tools.map((t) => ({ ...t })), exactRules: [...exactRules] });
      return changed;
    });
  }

  /**
   * Sets the Development-tab status of the note with `key` (see toolNoteKey).
   * Resolves false if there is no such note. Never rejects.
   */
  async setStatus(key: string, status: NoteStatus): Promise<boolean> {
    let found = false;
    await this.store.update((data) => {
      const r = setNoteStatus(data.notes, toolNoteKey, key, status, this.now());
      found = r.found;
      if (r.changed) this.forward?.({ op: "status", file: "tools", key, status });
      return r.changed;
    });
    return found;
  }

  /**
   * `setStatus` for several notes (a `tool_changes` group, T27), one after the
   * other. Role dev: waits for each forwarded op to settle before the next, so
   * a large group never fills the write link's pending limit (dropped `busy`).
   * Resolves whether any key was found. Never rejects.
   */
  async setStatusAll(keys: readonly string[], status: NoteStatus): Promise<boolean> {
    let found = false;
    for (const key of keys) {
      let sent: void | Promise<unknown> = undefined;
      await this.store.update((data) => {
        const r = setNoteStatus(data.notes, toolNoteKey, key, status, this.now());
        if (r.found) found = true;
        if (r.changed) sent = this.forward?.({ op: "status", file: "tools", key, status });
        return r.changed;
      });
      await Promise.resolve(sent).catch(() => undefined);
    }
    return found;
  }

  /** Current contents (for tests and the Development tab). */
  read(): Promise<DevNotesFile> {
    return this.store.read();
  }

  private apply(data: DevNotesFile, service: string, tools: readonly CatalogEntry[], exactRules: readonly string[], origin?: "dev"): boolean {
    const nowMs = this.now();
    let dirty = false;
    const observe = (kind: DevNoteKind, tool: string, level?: string) => {
      const r = observeNote(
        data.notes,
        toolNoteKey,
        toolNoteKey({ kind, service, tool }),
        nowMs,
        (stamp) => ({
          kind,
          service,
          tool,
          message: MESSAGES[kind],
          ...(level !== undefined ? { level } : {}),
          count: 1,
          firstSeen: stamp,
          lastSeen: stamp,
          ...(origin !== undefined ? { origin } : {}),
        }),
        this.touchMs,
      );
      if (r.changed) dirty = true;
      if (!r.created && level !== undefined && r.note.level !== level) {
        r.note.level = level;
        dirty = true;
      }
    };

    // A listed tool a rule now classifies closes its open "new tool: classify" note (T27).
    const closeClassified = (tool: string, level: string) => {
      const note = data.notes.find((n) => n.kind === "new_tool" && n.service === service && n.tool === tool);
      if (!note || note.status !== undefined) return;
      note.status = "fixed";
      note.statusAt = new Date(nowMs).toISOString();
      note.level = level;
      dirty = true;
    };

    const names = new Set(tools.map((t) => t.name));
    const previous = data.catalog[service];
    for (const t of tools) {
      if (!t.classified) observe("new_tool", t.name, t.level);
      else closeClassified(t.name, t.level);
      if (previous && !previous.includes(t.name)) observe("tool_added", t.name, t.level);
    }
    for (const old of previous ?? []) if (!names.has(old)) observe("tool_removed", old);
    for (const rule of exactRules) if (!names.has(rule)) observe("rule_unmatched", rule);

    const sorted = [...names].sort();
    if (!previous || previous.length !== sorted.length || previous.some((n, i) => n !== sorted[i])) {
      data.catalog[service] = sorted;
      dirty = true;
    }
    if (capNotes(data.notes, MAX_NOTES)) dirty = true;
    return dirty;
  }
}

/**
 * `tool_added` / `tool_removed` notes shown together (T27, user 2026-12-11): one
 * row per service and day instead of one per tool, e.g. "home-assistant: 51
 * araç eklendi, 1 araç kayboldu (2026-12-10)", the tool names as a detail list.
 * Display only: `tools.json` keeps one note per tool (old files read as before),
 * and a status set on a group is set on each of its notes.
 */
export interface ToolChangeGroup {
  /** `toolChangeGroupKey(service, day)`. */
  key: string;
  service: string;
  /** Core-host local day of the notes' `lastSeen` (the latest change), `YYYY-MM-DD`; `?` if unparsable. */
  day: string;
  /** Tool names, sorted. */
  added: string[];
  removed: string[];
  /** The member notes (each keeps its own key and status). */
  notes: DevNote[];
  /** Open (absent) if any member is open; else `ignored` if any is; else `fixed`. */
  status?: NoteStatus;
  /** Sum of the members' counts. */
  count: number;
  /** Earliest `firstSeen` / latest `lastSeen` of the members. */
  firstSeen: string;
  lastSeen: string;
  /** "<service>: N araç eklendi, M araç kayboldu (<day>)". */
  message: string;
}

const TOOL_CHANGE_KINDS: ReadonlySet<string> = new Set<DevNoteKind>(["tool_added", "tool_removed"]);

/** Identity of a ToolChangeGroup (never equal to a `toolNoteKey`: `tool_changes` is no note kind). */
export function toolChangeGroupKey(service: string, day: string): string {
  return JSON.stringify(["tool_changes", service, day]);
}

function localDay(iso: string): string {
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? "?" : dayStamp(new Date(ms));
}

/**
 * Splits tools.json notes into ToolChangeGroups (`tool_added` / `tool_removed`,
 * per service + local day of `lastSeen`, newest day first) and the other notes
 * (unchanged, in their order).
 */
export function groupToolChanges(notes: readonly DevNote[]): { groups: ToolChangeGroup[]; others: DevNote[] } {
  const byKey = new Map<string, ToolChangeGroup>();
  const others: DevNote[] = [];
  for (const n of notes) {
    if (!TOOL_CHANGE_KINDS.has(n.kind)) {
      others.push(n);
      continue;
    }
    const day = localDay(n.lastSeen);
    const key = toolChangeGroupKey(n.service, day);
    let g = byKey.get(key);
    if (!g) {
      g = { key, service: n.service, day, added: [], removed: [], notes: [], count: 0, firstSeen: n.firstSeen, lastSeen: n.lastSeen, message: "" };
      byKey.set(key, g);
    }
    g.notes.push(n);
    (n.kind === "tool_added" ? g.added : g.removed).push(n.tool);
    g.count += n.count;
    if (Date.parse(n.firstSeen) < Date.parse(g.firstSeen)) g.firstSeen = n.firstSeen;
    if (Date.parse(n.lastSeen) > Date.parse(g.lastSeen)) g.lastSeen = n.lastSeen;
  }
  const groups = [...byKey.values()];
  for (const g of groups) {
    g.added.sort();
    g.removed.sort();
    const statuses = g.notes.map((n) => n.status);
    const status = statuses.includes(undefined) ? undefined : statuses.includes("ignored") ? "ignored" : "fixed";
    if (status !== undefined) g.status = status;
    const parts = [
      ...(g.added.length > 0 ? [`${g.added.length} araç eklendi`] : []),
      ...(g.removed.length > 0 ? [`${g.removed.length} araç kayboldu`] : []),
    ];
    g.message = `${g.service}: ${parts.join(", ")} (${g.day})`;
  }
  // Newest day first (an unparsable `?` day last), then by service.
  const dayRank = (d: string) => (d === "?" ? "" : d);
  groups.sort((a, b) => {
    const da = dayRank(a.day);
    const db = dayRank(b.day);
    if (da !== db) return da < db ? 1 : -1;
    return a.service < b.service ? -1 : a.service > b.service ? 1 : 0;
  });
  return { groups, others };
}

function validateToolsFile(v: unknown): DevNotesFile | undefined {
  if (typeof v !== "object" || v === null) return undefined;
  const o = v as Record<string, unknown>;
  if (o.version !== 1 || typeof o.catalog !== "object" || o.catalog === null || !Array.isArray(o.notes)) return undefined;
  const catalog: Record<string, string[]> = {};
  for (const [k, list] of Object.entries(o.catalog as Record<string, unknown>)) {
    if (Array.isArray(list)) catalog[k] = list.filter((x): x is string => typeof x === "string");
  }
  const notes = (o.notes as unknown[]).filter(
    (n): n is DevNote =>
      isCountedNote(n) &&
      typeof (n as DevNote).kind === "string" &&
      typeof (n as DevNote).service === "string" &&
      typeof (n as DevNote).tool === "string",
  );
  return { version: 1, catalog, notes };
}

function isCountedNote(n: unknown): n is CountedNote {
  return (
    typeof n === "object" &&
    n !== null &&
    typeof (n as CountedNote).count === "number" &&
    typeof (n as CountedNote).firstSeen === "string" &&
    typeof (n as CountedNote).lastSeen === "string"
  );
}

// ---------------------------------------------------------------------------
// turns.json (T7.w.3)

export type TurnNoteKind = "missing_capability" | "wandering" | "tool_error" | "rule_suspended" | "unknown_name" | "misunderstood";
/** How a flagged turn came in (T28.3): `audio` transcribed by the Core or `user_text` the phone recognized (`onDevice`, T98.1) = voice; other `user_text` = text. */
export type MisunderstoodInput = "voice" | "text";
/** Error source of a `misunderstood` note (T28.3); `unknown` until the user sets it on a voice note. */
export type MisunderstoodCause = "stt" | "understanding" | "unknown";
/** The causes a user may set (`dev_action` `cause_stt` / `cause_understanding`). */
export type SettableCause = Exclude<MisunderstoodCause, "unknown">;
/** Why a capability is missing: a built-in tool (gate), a tool outside the tier's services, a name the gateway does not list. */
export type MissingReason = "builtin" | "tier_service" | "unknown_tool";
/** What made a turn wander: ≥ `wander_calls` tool calls, or the tool-call cap stopped it. */
export type WanderTrigger = "calls" | "tool_cap";
/**
 * Class of a failed tool call (`classifyToolError`, T7.w.10j): the call timed
 * out, the service found no such target, refused it (permission), could not
 * be reached, or rejected a value; anything else is `error`. Files written
 * before T7.w.10j may still hold `unavailable` (the old "unreachable"); such
 * notes are kept as stored and never written again (LegacyToolErrorClass).
 */
export type ToolErrorClass = "timeout" | "not_found" | "forbidden" | "unreachable" | "invalid_value" | "error";
/** The pre-T7.w.10j class of an unreachable service; read from old files only. */
export type LegacyToolErrorClass = "unavailable";
/** Model tiers (router.ts `Tier`). */
export type NoteTier = 0 | 1 | 2 | 3;

/** What a caller reports. Only these fields are read; anything else on the object is ignored. */
export type TurnNoteInput = TurnNoteInputFields & {
  /**
   * The user command of the turn (T69), copied clipped into the note's
   * `commands`. Never logged, never forwarded (DevNoteOp).
   */
  command?: TurnCommand;
};

/** The user command of a turn as the caller hands it over: raw text and turn start (epoch ms). */
export interface TurnCommand {
  text: string;
  at: number;
}

/** A stored copy of one triggering command (T69): clipped text (`clipCommand`) and ISO time. */
export interface NoteCommand {
  text: string;
  at: string;
}

/** The key fields a caller reports, by kind. */
export type TurnNoteInputFields =
  | { kind: "missing_capability"; reason: MissingReason; tool: string; service?: string; turnId?: string }
  | {
      kind: "wandering";
      trigger: WanderTrigger;
      tier: NoteTier;
      /** Route source (e.g. "static", "learned", "default"). */
      routeSource: string;
      /** Static rule id or learned rule id, if the route came from one. */
      routeRule?: string;
      /** Tool names called in the turn (any order, repeats allowed). */
      tools: readonly string[];
      turnId?: string;
    }
  | { kind: "tool_error"; service: string; tool: string; errorClass: ToolErrorClass; turnId?: string }
  | { kind: "rule_suspended"; ruleId: string; reason: string; turnId?: string }
  /** `name`: the spoken name the tier-0 rule could not resolve (user data; see the privacy note above). */
  | {
      kind: "unknown_name";
      name: string;
      /** False (T85): the turn asked no home service for it, so the message does not suggest a Home Assistant alias. Absent = true. */
      homeAsked?: boolean;
      turnId?: string;
    };

export interface TurnNote extends CountedNote {
  kind: TurnNoteKind;
  reason?: string;
  service?: string;
  tool?: string;
  tier?: NoteTier;
  routeSource?: string;
  routeRule?: string;
  tools?: string[];
  /** Latest trigger of a `wandering` note (not part of its key). */
  trigger?: WanderTrigger;
  errorClass?: ToolErrorClass | LegacyToolErrorClass;
  ruleId?: string;
  /** `unknown_name` only: the normalized spoken name (`normalizeSpokenName`). */
  name?: string;
  /** `misunderstood` only (T28.3): opaque Core-made reference of the flagged turn (`misunderstoodRef`); the key. */
  ref?: string;
  /** `misunderstood` only: how the flagged turn came in. */
  input?: MisunderstoodInput;
  /** `misunderstood` only: the error source. */
  cause?: MisunderstoodCause;
  /** `misunderstood` only: when the user last set `cause` (ISO); absent while automatic. */
  causeAt?: string;
  /** Short Turkish text for the Development tab. */
  message: string;
  /** Opaque id of the last turn that produced this note (points into the local conversation log). */
  lastTurnId?: string;
  /** The last MAX_NOTE_COMMANDS triggering commands, newest first (T69; module comment). */
  commands?: NoteCommand[];
}

export interface TurnNotesFile {
  version: 1;
  notes: TurnNote[];
}

export const TURN_NOTES_FILE = "turns.json";
/** Turn notes are written at most this often (and on flush). */
export const DEFAULT_COALESCE_MS = 3_000;
/** Most tool names kept in a `wandering` note (and its key). */
export const MAX_WANDER_TOOLS = 5;
/** Stand-in for a name that does not look like an identifier (it could be anything the model wrote). */
export const INVALID_NAME = "?";

const TURN_KINDS: ReadonlySet<string> = new Set<TurnNoteKind>(["missing_capability", "wandering", "tool_error", "rule_suspended", "unknown_name", "misunderstood"]);
const MISUNDERSTOOD_INPUTS: ReadonlySet<string> = new Set<MisunderstoodInput>(["voice", "text"]);
const MISUNDERSTOOD_CAUSES: ReadonlySet<string> = new Set<MisunderstoodCause>(["stt", "understanding", "unknown"]);
/** A `misunderstood` note's `ref`: the first 16 hex characters of a SHA-256. */
const REF_RE = /^[0-9a-f]{16}$/;
const MISSING_REASONS: ReadonlySet<string> = new Set<MissingReason>(["builtin", "tier_service", "unknown_tool"]);
const WANDER_TRIGGERS: ReadonlySet<string> = new Set<WanderTrigger>(["calls", "tool_cap"]);
const ERROR_CLASSES: ReadonlySet<string> = new Set<ToolErrorClass>(["timeout", "not_found", "forbidden", "unreachable", "invalid_value", "error"]);

/** Tool, service and rule names: identifier characters only, bounded. Anything else is not stored. */
const NAME_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
/** Enum-like reasons from other modules (e.g. a suspension reason): lower snake case. */
const REASON_RE = /^[a-z][a-z0-9_]{0,39}$/;
/** Turn ids are generated by the Core; anything else is dropped. */
const TURN_ID_RE = /^[A-Za-z0-9_.:-]{1,80}$/;

const MISSING_MESSAGES: Record<MissingReason, string> = {
  builtin: "model kapalı bir yerleşik araç istedi",
  tier_service: "istenen araç bu katmanın servislerinde yok",
  unknown_tool: "model listede olmayan bir araç istedi",
};
const ERROR_MESSAGES: Record<ToolErrorClass, string> = {
  timeout: "araç çağrısı zaman aşımına uğradı",
  not_found: "araç hedefi bulamadı",
  forbidden: "servis izin vermedi (yetki reddi)",
  unreachable: "servise ulaşılamadı",
  invalid_value: "araç geçersiz bir değer bildirdi",
  error: "araç hata döndürdü",
};
const WANDER_MESSAGE = "tur dağıldı: çok fazla araç çağrısı";
const SUSPENDED_MESSAGE = "öğrenilen kural askıya alındı";
const UNKNOWN_NAME_MESSAGE = "bilinmeyen ad: hızlı yol bu adı bulamadı; HA'da bu ada takma ad eklenebilir";
/** T85: nothing in the turn showed that a home device was meant (it may have been an app, a site or no name at all). */
const UNKNOWN_NAME_MESSAGE_PLAIN = "bilinmeyen ad: hızlı yol bu adı bulamadı; komut bir ev cihazı için olmayabilir";
const MISUNDERSTOOD_MESSAGES: Record<MisunderstoodInput, string> = {
  voice: "yanlış anlaşılan komut (sesli)",
  text: "yanlış anlaşılan komut (yazılı)",
};

/** Triggering commands a turn note keeps (T69). */
export const MAX_NOTE_COMMANDS = 3;
/** Longest stored command copy, in characters (code points), "…" included (T69). */
export const MAX_COMMAND_CHARS = 120;

/**
 * The stored form of a command text (T69): NFC, control characters and runs
 * of whitespace become one space, trimmed; longer than MAX_COMMAND_CHARS
 * code points is cut and ends in "…" (the total stays within the limit).
 * Undefined for a non-string or a text that is empty after this.
 */
export function clipCommand(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const t = v.normalize("NFC").replace(/[\p{Cc}\s]+/gu, " ").trim();
  if (t === "") return undefined;
  const cps = [...t];
  return cps.length > MAX_COMMAND_CHARS ? `${cps.slice(0, MAX_COMMAND_CHARS - 1).join("").trimEnd()}…` : t;
}

/** A command as stored: clipped text, `at` as ISO (the record time if missing or invalid). */
function noteCommand(c: TurnCommand | undefined, nowMs: number): NoteCommand | undefined {
  if (typeof c !== "object" || c === null) return undefined;
  const text = clipCommand(c.text);
  if (text === undefined) return undefined;
  const at = typeof c.at === "number" && Number.isFinite(c.at) && c.at > 0 ? c.at : nowMs;
  return { text, at: new Date(at).toISOString() };
}

/**
 * `list` with `c` added (T69): the same command (text and time: one turn,
 * several occurrences, possibly interleaved with another device's turns) is
 * kept once; newest turn start first (ISO strings of one format sort as
 * times; ties keep the newer record first); at most MAX_NOTE_COMMANDS.
 */
function addCommand(list: readonly NoteCommand[] | undefined, c: NoteCommand): NoteCommand[] {
  const rest = (list ?? []).filter((x) => !(x.text === c.text && x.at === c.at));
  return [c, ...rest].sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0)).slice(0, MAX_NOTE_COMMANDS);
}

/**
 * The `commands` of a note read from the file (T69): entries with a string
 * `text` (clipped again) and a parsable `at`, at most MAX_NOTE_COMMANDS;
 * undefined if none is left (an old note, or a malformed list).
 */
function readCommands(v: unknown): NoteCommand[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: NoteCommand[] = [];
  for (const c of v) {
    if (out.length >= MAX_NOTE_COMMANDS) break;
    if (typeof c !== "object" || c === null) continue;
    const text = clipCommand((c as NoteCommand).text);
    const at = (c as NoteCommand).at;
    if (text === undefined || typeof at !== "string" || Number.isNaN(Date.parse(at))) continue;
    out.push({ text, at });
  }
  return out.length > 0 ? out : undefined;
}

/** Longest spoken name an `unknown_name` note keeps (a longer one is not recorded). */
export const MAX_SPOKEN_NAME = 64;
/**
 * Most `unknown_name` notes kept (the most recently seen; T50). Every misheard
 * name is a new note, so without their own limit they could push the other
 * kinds out of the shared MAX_NOTES.
 */
export const MAX_UNKNOWN_NAME_NOTES = 100;
/** Most `misunderstood` notes kept (the most recently seen; T28.3), for the same reason. */
export const MAX_MISUNDERSTOOD_NOTES = 100;

/**
 * The `ref` of a `misunderstood` note (T28.3): the first 16 hex characters of
 * SHA-256 over `sessionId:turnId`. Client turn ids (`t1`, …) repeat across
 * sessions; the pair does not. Opaque: it points to nothing outside the note.
 */
export function misunderstoodRef(sessionId: string, turnId: string): string {
  return createHash("sha256").update(`${sessionId}:${turnId}`).digest("hex").slice(0, 16);
}

/** One flagged turn as the session hands it over (T28.3). */
export interface MisunderstoodRecord {
  sessionId: string;
  /** The client's turn id of the flagged turn. */
  turnId: string;
  input: MisunderstoodInput;
  /** The final tier that answered the turn. */
  tier: NoteTier;
  /** Route source / rule id, as for `wandering`. */
  routeSource: string;
  routeRule?: string;
  /** The flagged turn's text (the STT output for a voice turn) and its original start. */
  command: TurnCommand;
}

/**
 * `recordMisunderstood` result: `created`; `exists` (this turn was flagged
 * before: nothing changed); `not_kept` (role dev: this Core keeps no such
 * notes, T28.3 "Development Core"); `invalid` (a bad enum value or no text).
 */
export type MisunderstoodResult = "created" | "exists" | "not_kept" | "invalid";
/** `setCause` result. `not_allowed`: not a voice `misunderstood` note, or role dev. */
export type SetCauseResult = "ok" | "not_found" | "not_allowed";

/** Drops the least recently seen notes of `kind` beyond `max` (in place, order of the rest kept). */
function capKind(notes: TurnNote[], kind: TurnNoteKind, max: number): void {
  const same = notes.filter((n) => n.kind === kind);
  if (same.length <= max) return;
  same.sort((a, b) => Date.parse(b.lastSeen) - Date.parse(a.lastSeen));
  const drop = new Set(same.slice(max));
  let w = 0;
  for (const n of notes) if (!drop.has(n)) notes[w++] = n;
  notes.length = w;
}
/** A normalized spoken name: starts with a letter or digit; then letters, digits, spaces, `'`, `.`, `-`. */
const SPOKEN_NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N}' .-]*$/u;

/**
 * The form an `unknown_name` note stores (and keys on): NFC, Turkish lower
 * case, trimmed, inner whitespace collapsed. Undefined (nothing recorded) for
 * a non-string, an empty or too long name, or one with any other character
 * (punctuation, symbols, control characters), so the note holds a plain name
 * and nothing else the user said.
 */
export function normalizeSpokenName(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const n = v.normalize("NFC").toLocaleLowerCase("tr-TR").replace(/[‘’]/gu, "'").trim().replace(/\s+/gu, " ");
  if (n.length === 0 || n.length > MAX_SPOKEN_NAME || !SPOKEN_NAME_RE.test(n)) return undefined;
  return n;
}

/**
 * What `classifyToolError` says about a failed result: one of the classes, or
 * `cancelled` for a result that only says the turn was cancelled or is over,
 * or that an approval came too late to run the action (the gateway's
 * GATEWAY_MESSAGES.cancelled / noTurn / tooLate): the tool was never called,
 * so it is never a `tool_error` (T50).
 */
export type ToolErrorVerdict = ToolErrorClass | "cancelled";

/** Only the start of an error text is looked at (texts are short; this bounds the regex work). */
const CLASSIFY_MAX_CHARS = 2_000;

/**
 * Tried in this order; the first match wins. The patterns cover the Core's own
 * texts (mcp-gateway.ts GATEWAY_MESSAGES, mcp-direct.ts DirectUnavailableError),
 * Node / fetch transport errors, HTTP status and JSON-RPC error codes, and
 * Home Assistant's tool errors ("Error calling tool: …"). Order matters: a
 * timed-out call is also a failed connection, and `ENOTFOUND` (DNS) means
 * unreachable, not "no such target"; `forbidden` is tried before `unreachable`
 * because McpDirectClient wraps connection errors as `connect failed: <inner>`
 * (an inner 401 must stay `forbidden`). Bare HTTP codes only count in context
 * (`status 502`, `HTTP 403`), so a stray number is never a class.
 */
const ERROR_PATTERNS: ReadonlyArray<readonly [ToolErrorVerdict, RegExp]> = [
  ["cancelled", /^turn was cancelled\.?$|^the turn this call belonged to is over\b|^the approval came too late to run the action\b/],
  // GATEWAY_MESSAGES.rejected stands for any JSON-RPC error of the service (its code is only in the
  // Core log), not only a rejected value: its own wording ("invalid arguments") must not decide (T50).
  ["error", /^the service did not accept the call to '/],
  ["timeout", /\btime[d ]?out\b|\btimed out\b|\btime limit\b|\betimedout\b|\bdeadline\b|-32001\b|zaman aşımı/],
  ["forbidden", /\bforbidden\b|\bunauthori[sz]ed\b|\bpermission denied\b|\baccess denied\b|\bnot permitted\b|\bnot authori[sz]ed\b|(?:\bstatus(?: code)?|\bhttp(?:\/[\d.]+)?|\berror|\bcode)\s*[:=]?\s*40[13]\b|yetki/],
  [
    "unreachable",
    /\bnot reachable\b|\bunreachable\b|\beconnrefused\b|\beconnreset\b|\behostunreach\b|\benetunreach\b|\benotfound\b|\beai_again\b|\bconnect(?:ion)? (?:failed|refused|closed|reset)\b|\bsocket hang up\b|\bfetch failed\b|\bservice unavailable\b|\bbad gateway\b|(?:\bstatus(?: code)?|\bhttp(?:\/[\d.]+)?|\berror|\bcode)\s*[:=]?\s*50[234]\b|-32000\b|ulaşılamıyor/,
  ],
  [
    "not_found",
    /\bnot found\b|\bno such\b|\bdoes not exist\b|\bunknown (?:entity|device|area|name|target)\b|\bno (?:matching )?(?:entity|entities|device|devices|area|target)\b|\bmatch ?failed|\bno_valid_targets\b|(?:\bstatus(?: code)?|\bhttp(?:\/[\d.]+)?|\berror|\bcode)\s*[:=]?\s*404\b|bulunamadı/,
  ],
  [
    "invalid_value",
    /\binvalid\b|\bout of range\b|\bnot a valid\b|\bmust be\b|\bvalidation\b|\bexpected\b|\bnot supported\b|\bunsupported\b|\bbad request\b|(?:\bstatus(?: code)?|\bhttp(?:\/[\d.]+)?|\berror|\bcode)\s*[:=]?\s*(?:400|422)\b|-32602\b|geçersiz/,
  ],
];

/**
 * Classifies a failed tool call from what is observable: the error text of an
 * `isError` result, or the message of a thrown call. Only the verdict leaves
 * this function; the text is never stored or logged. Without a match (or
 * without a text) the verdict is `fallback`: `error` for an `isError` result;
 * tier 0 passes `unreachable` for a thrown call (a transport failure).
 */
export function classifyToolError(text: string | undefined, fallback: ToolErrorClass = "error"): ToolErrorVerdict {
  if (typeof text !== "string" || text === "") return fallback;
  const t = text.slice(0, CLASSIFY_MAX_CHARS).trim().toLowerCase();
  for (const [verdict, re] of ERROR_PATTERNS) if (re.test(t)) return verdict;
  return fallback;
}

function safeName(v: unknown): string {
  return typeof v === "string" && NAME_RE.test(v) ? v : INVALID_NAME;
}

function safeOptionalName(v: unknown): string | undefined {
  return v === undefined ? undefined : safeName(v);
}

/** Identity of a turns.json note (one note per key). */
export function turnNoteKey(
  n: Pick<TurnNote, "kind" | "reason" | "service" | "tool" | "tier" | "routeSource" | "routeRule" | "tools" | "errorClass" | "ruleId" | "name" | "ref">,
): string {
  switch (n.kind) {
    case "missing_capability":
      return JSON.stringify([n.kind, n.reason, n.service ?? "", n.tool]);
    case "wandering":
      return JSON.stringify([n.kind, n.tier, n.routeSource, n.routeRule ?? "", n.tools ?? []]);
    case "tool_error":
      return JSON.stringify([n.kind, n.service, n.tool, n.errorClass]);
    case "rule_suspended":
      return JSON.stringify([n.kind, n.ruleId, n.reason]);
    case "unknown_name":
      return JSON.stringify([n.kind, n.name]);
    case "misunderstood":
      return JSON.stringify([n.kind, n.ref]);
  }
}

/**
 * Builds the stored key fields + message from an input, copying whitelisted
 * fields only. Returns undefined for an input that is not a known kind or has
 * an invalid enum value (a programming error; nothing is recorded).
 */
export function normalizeTurnInput(input: TurnNoteInput): Omit<TurnNote, keyof CountedNote | "lastTurnId" | "commands"> | undefined {
  switch (input.kind) {
    case "missing_capability": {
      if (!MISSING_REASONS.has(input.reason)) return undefined;
      const service = safeOptionalName(input.service);
      return {
        kind: input.kind,
        reason: input.reason,
        ...(service !== undefined ? { service } : {}),
        tool: safeName(input.tool),
        message: MISSING_MESSAGES[input.reason],
      };
    }
    case "wandering": {
      if (!WANDER_TRIGGERS.has(input.trigger) || ![0, 1, 2, 3].includes(input.tier)) return undefined;
      const tools = [...new Set((Array.isArray(input.tools) ? input.tools : []).map(safeName))].sort().slice(0, MAX_WANDER_TOOLS);
      const routeRule = safeOptionalName(input.routeRule);
      return {
        kind: input.kind,
        tier: input.tier,
        routeSource: safeName(input.routeSource),
        ...(routeRule !== undefined ? { routeRule } : {}),
        tools,
        trigger: input.trigger,
        message: WANDER_MESSAGE,
      };
    }
    case "tool_error": {
      if (!ERROR_CLASSES.has(input.errorClass)) return undefined;
      return {
        kind: input.kind,
        service: safeName(input.service),
        tool: safeName(input.tool),
        errorClass: input.errorClass,
        message: ERROR_MESSAGES[input.errorClass],
      };
    }
    case "rule_suspended": {
      if (typeof input.reason !== "string" || !REASON_RE.test(input.reason)) return undefined;
      return { kind: input.kind, ruleId: safeName(input.ruleId), reason: input.reason, message: SUSPENDED_MESSAGE };
    }
    case "unknown_name": {
      const name = normalizeSpokenName(input.name);
      if (name === undefined) return undefined;
      return { kind: input.kind, name, message: input.homeAsked === false ? UNKNOWN_NAME_MESSAGE_PLAIN : UNKNOWN_NAME_MESSAGE };
    }
    default:
      return undefined;
  }
}

export interface TurnNotesOptions {
  /** `<SHADOW_DATA_DIR>/dev-notes`. */
  dir: string;
  now?: () => number;
  /** Default DEFAULT_COALESCE_MS; 0 writes on every record. */
  coalesceMs?: number;
  log?: (msg: string) => void;
  /** Role dev: read only, changes go here (module comment). */
  forward?: DevNoteForward;
}

export class TurnNotes {
  readonly file: string;
  private readonly now: () => number;
  private readonly store: CountedNotesFile<TurnNotesFile>;
  private readonly forward: DevNoteForward | undefined;

  constructor(o: TurnNotesOptions) {
    this.now = o.now ?? Date.now;
    this.forward = o.forward;
    this.store = new CountedNotesFile({
      dir: o.dir,
      name: TURN_NOTES_FILE,
      label: "dev-notes (turns)",
      validate: validateTurnsFile,
      empty: () => ({ version: 1, notes: [] }),
      log: o.log,
      coalesceMs: o.coalesceMs ?? DEFAULT_COALESCE_MS,
      readOnly: o.forward !== undefined,
    });
    this.file = this.store.file;
  }

  /**
   * Records one occurrence. Never throws; the promise settles once the
   * in-memory state is updated (the file follows within `coalesceMs` or on
   * `flush()`). An input with an unknown kind or enum value is ignored.
   */
  record(input: TurnNoteInput, opts: NoteWriteOptions = {}): Promise<void> {
    const fields = normalizeTurnInput(input);
    if (!fields) return Promise.resolve();
    const turnId = typeof input.turnId === "string" && TURN_ID_RE.test(input.turnId) ? input.turnId : undefined;
    return this.store.update((data) => {
      const nowMs = this.now();
      const command = noteCommand(input.command, nowMs);
      const r = observeNote<TurnNote>(data.notes, turnNoteKey, turnNoteKey(fields), nowMs, (stamp) => ({
        ...fields,
        count: 1,
        firstSeen: stamp,
        lastSeen: stamp,
        ...(opts.origin !== undefined ? { origin: opts.origin } : {}),
      }));
      if (!r.created && fields.trigger !== undefined) r.note.trigger = fields.trigger;
      // T85: once a turn asked the home for the name, the alias hint holds; a later turn without it does not take it back.
      if (!r.created && fields.kind === "unknown_name" && fields.message === UNKNOWN_NAME_MESSAGE) r.note.message = fields.message;
      if (turnId !== undefined) r.note.lastTurnId = turnId;
      if (command !== undefined) r.note.commands = addCommand(r.note.commands, command);
      if (fields.kind === "unknown_name") capKind(data.notes, "unknown_name", MAX_UNKNOWN_NAME_NOTES);
      capNotes(data.notes, MAX_NOTES);
      // The key fields only (DevNoteOp): no message (the Pi builds it), no turn id (it points into this
      // Core's log), no command (`fields` never has it: T69 keeps command texts off the link).
      const wire: Partial<typeof fields> = { ...fields };
      delete wire.message;
      this.forward?.({ op: "turn", note: wire as TurnNoteWire });
      return true;
    });
  }

  /** Whether this Core keeps `misunderstood` notes (false in role dev: T28.3 "Development Core"). */
  get keepsMisunderstood(): boolean {
    return this.forward === undefined;
  }

  /**
   * Records one flagged turn as a `misunderstood` note (T28.3). Idempotent:
   * an existing note with the same `ref` is left exactly as it is (no count
   * bump, no reopen after `fixed`, unlike `record`). A text turn's cause is
   * `understanding`, a voice turn's `unknown`. Never forwarded: in role dev
   * nothing is recorded (`not_kept`). Never rejects.
   */
  async recordMisunderstood(r: MisunderstoodRecord): Promise<MisunderstoodResult> {
    if (!this.keepsMisunderstood) return "not_kept";
    if (!MISUNDERSTOOD_INPUTS.has(r.input) || ![0, 1, 2, 3].includes(r.tier)) return "invalid";
    if (typeof r.sessionId !== "string" || typeof r.turnId !== "string" || r.turnId === "") return "invalid";
    const ref = misunderstoodRef(r.sessionId, r.turnId);
    const turnId = TURN_ID_RE.test(r.turnId) ? r.turnId : undefined;
    const routeRule = safeOptionalName(r.routeRule);
    let result: MisunderstoodResult = "invalid";
    await this.store.update((data) => {
      const nowMs = this.now();
      const command = noteCommand(r.command, nowMs);
      // Without the text the note says nothing the developer can use.
      if (command === undefined) return false;
      const key = turnNoteKey({ kind: "misunderstood", ref });
      if (data.notes.some((n) => turnNoteKey(n) === key)) {
        result = "exists";
        return false;
      }
      const stamp = new Date(nowMs).toISOString();
      data.notes.push({
        kind: "misunderstood",
        ref,
        input: r.input,
        cause: r.input === "text" ? "understanding" : "unknown",
        tier: r.tier,
        routeSource: safeName(r.routeSource),
        ...(routeRule !== undefined ? { routeRule } : {}),
        message: MISUNDERSTOOD_MESSAGES[r.input],
        count: 1,
        firstSeen: stamp,
        lastSeen: stamp,
        ...(turnId !== undefined ? { lastTurnId: turnId } : {}),
        commands: [command],
      });
      capKind(data.notes, "misunderstood", MAX_MISUNDERSTOOD_NOTES);
      capNotes(data.notes, MAX_NOTES);
      result = "created";
      return true;
    });
    return result;
  }

  /**
   * Sets the cause of the voice `misunderstood` note with `key` (T28.3,
   * `cause_stt` / `cause_understanding`). Changes neither `status`, `count`
   * nor `lastSeen`; the same cause again is a no-op (`causeAt` unchanged).
   * `not_allowed` for any other note (a text note's cause is fixed) and in
   * role dev. Never rejects.
   */
  async setCause(key: string, cause: SettableCause): Promise<SetCauseResult> {
    if (!this.keepsMisunderstood) return "not_allowed";
    if (cause !== "stt" && cause !== "understanding") return "not_allowed";
    let result: SetCauseResult = "not_found";
    await this.store.update((data) => {
      const note = data.notes.find((n) => turnNoteKey(n) === key);
      if (!note) return false;
      if (note.kind !== "misunderstood" || note.input !== "voice") {
        result = "not_allowed";
        return false;
      }
      result = "ok";
      if (note.cause === cause) return false;
      note.cause = cause;
      note.causeAt = new Date(this.now()).toISOString();
      return true;
    });
    return result;
  }

  /** Sets the Development-tab status of the note with `key` (see turnNoteKey). Resolves false if there is none. */
  async setStatus(key: string, status: NoteStatus): Promise<boolean> {
    let found = false;
    await this.store.update((data) => {
      const r = setNoteStatus(data.notes, turnNoteKey, key, status, this.now());
      found = r.found;
      if (r.changed) this.forward?.({ op: "status", file: "turns", key, status });
      return r.changed;
    });
    return found;
  }

  /** Writes pending notes now (shutdown). Never rejects. */
  flush(): Promise<void> {
    return this.store.flush();
  }

  /** Current contents, including notes not yet written. */
  read(): Promise<TurnNotesFile> {
    return this.store.read();
  }
}

function validateTurnsFile(v: unknown): TurnNotesFile | undefined {
  if (typeof v !== "object" || v === null) return undefined;
  const o = v as Record<string, unknown>;
  if (o.version !== 1 || !Array.isArray(o.notes)) return undefined;
  // Notes of an unknown kind are dropped (they have no key); known ones are kept as they are.
  const notes = (o.notes as unknown[]).filter(
    (n): n is TurnNote =>
      isCountedNote(n) &&
      typeof (n as TurnNote).kind === "string" &&
      TURN_KINDS.has((n as TurnNote).kind) &&
      ((n as TurnNote).kind !== "misunderstood" || isMisunderstoodNote(n as TurnNote)),
  );
  // T69: `commands` is optional (older files have none); a malformed list is dropped, the note kept.
  for (const n of notes) {
    if (!("commands" in n)) continue;
    const commands = readCommands(n.commands);
    if (commands) n.commands = commands;
    else delete n.commands;
  }
  for (const n of notes) if (n.kind === "misunderstood") readCause(n);
  return { version: 1, notes };
}

/** T28.3: a `misunderstood` note needs a valid `ref` (its key) and `input`; otherwise it is dropped. */
function isMisunderstoodNote(n: TurnNote): boolean {
  return typeof n.ref === "string" && REF_RE.test(n.ref) && typeof n.input === "string" && MISUNDERSTOOD_INPUTS.has(n.input);
}

/**
 * T28.3: the `cause` of a `misunderstood` note as read: a text note is always
 * `understanding` (no `causeAt`); an unknown value reads as `unknown`; a
 * `causeAt` is kept only with a user-set cause and a parsable time.
 */
function readCause(n: TurnNote): void {
  if (n.input === "text") {
    n.cause = "understanding";
    delete n.causeAt;
    return;
  }
  if (typeof n.cause !== "string" || !MISUNDERSTOOD_CAUSES.has(n.cause)) n.cause = "unknown";
  if (n.cause === "unknown" || typeof n.causeAt !== "string" || Number.isNaN(Date.parse(n.causeAt))) delete n.causeAt;
}
