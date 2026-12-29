/**
 * Health data on disk (docs/21 D3): `<data folder>/health/`, per type one file per month (busy types:
 * per ten days), plus `settings.json` (switches, deletes) and `state.json` (last sync, last days, the
 * months whose vault note must be written again).
 *
 * - **One chain** for uploads, switches and deletes. Every file is written atomically, one data file is in
 *   memory at a time, and the event loop gets a turn between files (the Core also does live speech).
 * - **Repeats are harmless:** what is already stored causes no write. A crash in the middle of an upload
 *   leaves some files written; the phone got no answer and sends the same request again.
 * - **A delete survives a crash:** its `purge` mark is on disk before anything is removed, and is finished at
 *   the next start, or before the next upload of the type. While it is open the type reads as empty.
 * - **Fail closed:** lost settings = every type off. Files that cannot be read (I/O) = not `available`
 *   until a restart, nothing is written.
 *
 * Log lines hold type ids, counts and error codes only.
 */
import { randomBytes } from "node:crypto";
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { isAtomicTempName, readJsonOrQuarantine, writeFileAtomic, type AtomicFs, type QuarantineInfo } from "../atomic-file.js";
import { DAY_MS, dayOf, isDay, isDayBlocked, localDay, summarizeDay, type DaySummary } from "./days.js";
import { isObj, isRecordId, isTime, MAX_TIME_MS, parseAggregate, parseRecord, sameRecord, type HealthRecord, type Values } from "./record.js";
import { cutAt, isOff, isRefused, renderSettings, sinceOf, switched, validateSettings, type HealthSettings, type TypeSettings } from "./settings.js";
import { hasAggregate, healthType, HEALTH_TYPES, type HealthType } from "./types.js";

export const HEALTH_DIR = "health";
const SETTINGS_FILE = "settings.json";
const STATE_FILE = "state.json";
const DATA_FILE_RE = /^\d{4}-\d{2}(-[0-3])?\.json$/;
/** Records checked before the event loop gets a turn. */
const CHUNK = 100;

export interface HealthUpload {
  type: string;
  /** `records` is everything of the type with `from` <= start < `to` (`null`: no end). */
  window?: { from: number; to: number | null };
  records: readonly unknown[];
  deleted: readonly string[];
  days: Readonly<Record<string, unknown>>;
}

/** Records and day values together; `stored`: new or changed, so a repeat has 0. */
export interface UploadCounts {
  stored: number;
  removed: number;
  refused: number;
  invalid: number;
}

export interface HealthSyncInfo {
  at: number;
  device: string;
  backfill: boolean;
}

export interface HealthItem {
  typeId: string;
  label: string;
  group: string;
  enabled: boolean;
  last?: string;
}

export type HealthChangeCode = "not_allowed" | "unknown_item" | "internal";
export type HealthChangeResult = { ok: true; changed: boolean } | { ok: false; code: HealthChangeCode };

export class HealthUnavailableError extends Error {
  constructor() {
    super("health data unavailable");
    this.name = "HealthUnavailableError";
  }
}

interface HealthState {
  sync?: HealthSyncInfo;
  last: ReadonlyMap<string, string>;
  dirty: ReadonlySet<string>;
  /** Day of the last vault run (D8); a delete clears it, so a run it could not start is made up for. */
  vaultDay?: string | undefined;
}

/** What the vault needs written: the marked months, each with the mark it had (`vaultDone`). */
export interface VaultWork {
  day: string | undefined;
  months: ReadonlyMap<string, number>;
  /** Deletes since the start: after one that came meanwhile the daily run is not done. */
  deletes: number;
}

interface DataFile {
  records: Map<string, HealthRecord>;
  days: Map<string, Values>;
}

/** What one upload does to one file. */
interface FilePlan {
  put: Map<string, HealthRecord>;
  /** Copies whose record now lies in another file. */
  moved: Set<string>;
  deleted: Set<string>;
  window: boolean;
  days: Map<string, Values>;
}

export interface HealthStoreOptions {
  /** `<state dir>/health`. */
  dir: string;
  /** CORE_DEV_DEVICES: may upload, switch and delete. */
  managers: readonly string[];
  now?: () => number;
  log?: (msg: string) => void;
  fs?: AtomicFs;
  retryDelaysMs?: readonly number[];
  /** Removes a file or folder; replaced in tests to stop a delete half way. */
  remove?: (path: string) => Promise<void>;
}

export class HealthStore {
  private readonly now: () => number;
  private settings: HealthSettings = { epoch: "", types: new Map() };
  private state: HealthState = { last: new Map(), dirty: new Set() };
  private readable = false;
  private chain: Promise<unknown> = Promise.resolve();
  /** type -> file -> sorted hashes of its record ids; built at the first upload of the type. */
  private readonly ids = new Map<string, Map<string, Uint32Array>>();
  /** month -> its changes since the start: one that came while the vault was written keeps the month marked. */
  private readonly marks = new Map<string, number>();
  private deletes = 0;
  /** Called after a delete that took something out of a vault note (D8); must not wait for the store. */
  onDeleted: (() => void) | undefined;

  constructor(private readonly o: HealthStoreOptions) {
    this.now = o.now ?? Date.now;
  }

  /** False before `load()` and when the files could not be read. */
  get available(): boolean {
    return this.readable;
  }

  /** Startup, before the route opens. Never rejects. */
  load(): Promise<void> {
    return this.serial(async () => {
      try {
        await this.loadSettings();
        await this.loadState();
      } catch (err) {
        this.o.log?.(`[shadow-core] health data could not be read or written (${errName(err)}); off until a restart`);
        return;
      }
      for (const t of HEALTH_TYPES) {
        if (!this.entry(t).purge) continue;
        await this.finishPurge(t).catch((err: unknown) => this.o.log?.(`[shadow-core] health ${t.id}: delete not finished yet (${errName(err)})`));
      }
      this.readable = true;
    });
  }

  canManage(device: string): boolean {
    return this.o.managers.includes(device);
  }

  /** The rows of the settings page, in table order. */
  list(): HealthItem[] {
    return HEALTH_TYPES.map((t) => {
      const { blocked, purge } = this.entry(t);
      const last = purge ? undefined : this.state.last.get(t.id);
      return { typeId: t.id, label: t.label, group: t.group, enabled: !isOff(blocked), ...(last ? { last } : {}) };
    });
  }

  get sync(): HealthSyncInfo | undefined {
    return this.state.sync;
  }

  /** The answer to the phone's GET: what to send. */
  status(): { version: 1; epoch: string; on: string[]; since: Record<string, number> } {
    if (!this.readable) throw new HealthUnavailableError();
    const on = HEALTH_TYPES.filter((t) => !isOff(this.entry(t).blocked));
    const since = on.flatMap((t): Array<[string, number]> => {
      const at = sinceOf(this.entry(t).blocked);
      return at === undefined ? [] : [[t.id, at]];
    });
    return { version: 1, epoch: this.settings.epoch, on: on.map((t) => t.id), since: Object.fromEntries(since) };
  }

  /** One switch (explicit value: a repeat changes nothing). */
  set(device: string, typeId: string, enabled: boolean): Promise<HealthChangeResult> {
    return this.change(device, typeId, async (type) => {
      const old = this.entry(type);
      const blocked = switched(old.blocked, enabled, this.now());
      if (blocked === old.blocked) return false;
      await this.saveSettings(type, { ...old, blocked });
      return true;
    });
  }

  /** "Geçmişi sil": what was measured until now goes, and does not come back with a later sync. */
  remove(device: string, typeId: string): Promise<HealthChangeResult> {
    return this.change(device, typeId, async (type) => {
      await this.saveSettings(type, { blocked: cutAt(this.entry(type).blocked, this.now()), purge: true });
      await this.finishPurge(type);
      return true;
    });
  }

  /** The end of a run of the phone. */
  done(device: string, backfill: boolean): Promise<void> {
    return this.serial(async () => {
      if (!this.readable) throw new HealthUnavailableError();
      await this.saveState({ sync: { at: this.now(), device, backfill } });
    });
  }

  /** Stores one request (D3 "Merge", D5 "Order in one request"); resolves once it is on disk. Rejects on a file error. */
  upload(req: HealthUpload): Promise<UploadCounts | "type_off"> {
    return this.serial(async () => {
      if (!this.readable) throw new HealthUnavailableError();
      const type = healthType(req.type);
      if (!type || isOff(this.entry(type).blocked)) return "type_off";
      // New data must not lie in a folder that is still to be removed.
      if (this.entry(type).purge) await this.finishPurge(type);
      return this.merge(type, req);
    });
  }

  /** The summaries of the days `from`..`to` (`YYYY-MM-DD`, both included) that have data, oldest first. */
  async days(typeId: string, from: string, to: string): Promise<Map<string, DaySummary>> {
    if (!this.readable) throw new HealthUnavailableError();
    const out = new Map<string, DaySummary>();
    const type = healthType(typeId);
    if (!type || this.entry(type).purge) return out;
    for (const file of await this.files(type)) {
      if (file < fileOf(type, from) || file > fileOf(type, to)) continue;
      await breathe();
      const data = await this.read(type, file);
      const byDay = new Map<string, HealthRecord[]>([...data.days.keys()].map((d) => [d, []]));
      for (const r of data.records.values()) {
        const day = dayOf(type, r);
        const list = byDay.get(day);
        if (list) list.push(r);
        else byDay.set(day, [r]);
      }
      for (const [day, records] of [...byDay].sort(([a], [b]) => (a < b ? -1 : 1))) {
        if (day < from || day > to) continue;
        const summary = summarizeDay(type, day, records, data.days.get(day), this.entry(type).blocked);
        if (summary) out.set(day, summary);
      }
    }
    return out;
  }

  /** The newest records of the days `from`..`to` (absent = no end), newest first; `more`: there are older ones. */
  async newest(typeId: string, limit: number, from = "", to = "9"): Promise<{ records: HealthRecord[]; more: boolean }> {
    if (!this.readable) throw new HealthUnavailableError();
    const type = healthType(typeId);
    const found: HealthRecord[] = [];
    if (!type || this.entry(type).purge) return { records: found, more: false };
    for (const file of (await this.files(type)).reverse()) {
      if ((from !== "" && file < fileOf(type, from)) || (to !== "9" && file > fileOf(type, to))) continue;
      if (found.length > limit) break;
      await breathe();
      for (const r of (await this.read(type, file)).records.values()) {
        const day = dayOf(type, r);
        if (day >= from && day <= to) found.push(r);
      }
    }
    found.sort((a, b) => b.start - a.start);
    return { records: found.slice(0, limit), more: found.length > limit };
  }

  /** The months whose vault note must be written. On the chain: no upload is half way when the marks are taken. */
  vaultWork(): Promise<VaultWork> {
    return this.serial(async () => ({ day: this.state.vaultDay, months: new Map([...this.state.dirty].map((m) => [m, this.marks.get(m) ?? 0])), deletes: this.deletes }));
  }

  /** `written` (months of `work`) are in the vault: unmarked, unless they changed since. `day`: the daily run is done. */
  vaultDone(work: VaultWork, written: ReadonlySet<string>, day?: string): Promise<void> {
    return this.serial(async () => {
      const dirty = new Set([...this.state.dirty].filter((m) => !written.has(m) || work.months.get(m) !== (this.marks.get(m) ?? 0)));
      const done = day !== undefined && work.deletes === this.deletes;
      if (dirty.size === this.state.dirty.size && !done) return;
      await this.saveState({ dirty, ...(done ? { vaultDay: day } : {}) });
    });
  }

  private mark(months: Iterable<string>): void {
    for (const m of new Set(months)) this.marks.set(m, (this.marks.get(m) ?? 0) + 1);
  }

  // ---------------------------------------------------------------- merge

  private async merge(type: HealthType, req: HealthUpload): Promise<UploadCounts> {
    const { blocked } = this.entry(type);
    const counts: UploadCounts = { stored: 0, removed: 0, refused: 0, invalid: 0 };
    const index = await this.index(type);
    const plans = new Map<string, FilePlan>();
    const plan = (file: string): FilePlan => {
      let p = plans.get(file);
      if (!p) plans.set(file, (p = { put: new Map(), moved: new Set(), deleted: new Set(), window: false, days: new Map() }));
      return p;
    };

    /** Every id of the list, also of a refused or bad record: the window does not remove it. */
    const listed = new Set<string>();
    const incoming = new Map<string, HealthRecord>();
    for (const [i, raw] of req.records.entries()) {
      if (i % CHUNK === CHUNK - 1) await breathe();
      const parsed = parseRecord(type, raw);
      if (!parsed) {
        counts.invalid++;
        if (isObj(raw) && isRecordId(raw.id)) listed.add(raw.id);
        continue;
      }
      const { id, record } = parsed;
      listed.add(id);
      if (isRefused(type, blocked, record)) counts.refused++;
      else if (!((incoming.get(id)?.modified ?? -1) > record.modified)) incoming.set(id, record);
    }
    for (const [i, id] of req.deleted.entries()) {
      if (i % CHUNK === CHUNK - 1) await breathe();
      incoming.delete(id);
      for (const file of filesWith(index, id)) plan(file).deleted.add(id);
    }
    await this.findMoved(type, index, incoming, plan);
    for (const [id, record] of incoming) plan(fileOf(type, dayOf(type, record))).put.set(id, record);
    if (req.window) {
      // A day more at both ends: the file follows the record's own offset, for a session its end.
      const first = fileOf(type, localDay(Math.max(0, req.window.from - DAY_MS)));
      const last = req.window.to === null ? undefined : fileOf(type, localDay(Math.min(MAX_TIME_MS, req.window.to + DAY_MS)));
      for (const file of index.keys()) if (file >= first && (last === undefined || file <= last)) plan(file).window = true;
    }
    if (hasAggregate(type)) {
      for (const [i, [day, raw]] of Object.entries(req.days).entries()) {
        if (i % CHUNK === CHUNK - 1) await breathe();
        const aggregate = isDay(day) ? parseAggregate(type, raw) : undefined;
        if (!aggregate) counts.invalid++;
        else if (isDayBlocked(blocked, day)) counts.refused++;
        else plan(fileOf(type, day)).days.set(day, aggregate);
      }
    }

    let lostLast = false;
    for (const [file, p] of [...plans].sort(([a], [b]) => (a < b ? -1 : 1))) {
      await breathe();
      lostLast = (await this.applyPlan(type, index, file, p, { ...req, listed }, counts)) || lostLast;
    }
    if (lostLast) await this.saveState({ last: withLast(this.state.last, type, await this.lastDay(type)) });
    return counts;
  }

  /**
   * Copies of incoming records in another file than the new one (the start moved over a file's edge):
   * an older copy is planned to go, a newer one stays and the incoming record is left out.
   */
  private async findMoved(type: HealthType, index: Map<string, Uint32Array>, incoming: Map<string, HealthRecord>, plan: (file: string) => FilePlan): Promise<void> {
    const suspects = new Map<string, string[]>();
    let n = 0;
    for (const [id, record] of incoming) {
      if (++n % CHUNK === 0) await breathe();
      const target = fileOf(type, dayOf(type, record));
      for (const file of filesWith(index, id)) if (file !== target) suspects.set(file, [...(suspects.get(file) ?? []), id]);
    }
    for (const [file, ids] of suspects) {
      await breathe();
      const { records } = await this.read(type, file);
      for (const id of ids) {
        const old = records.get(id);
        const next = incoming.get(id);
        if (!old || !next) continue; // a false hit, or a newer copy in a file before this one
        if (old.modified > next.modified) incoming.delete(id);
        else plan(file).moved.add(id);
      }
    }
  }

  /** Changes one file, if anything changes at all; true = a day that may have been the type's last one lost data. */
  private async applyPlan(
    type: HealthType,
    index: Map<string, Uint32Array>,
    file: string,
    p: FilePlan,
    { window, listed }: { window?: HealthUpload["window"]; listed: ReadonlySet<string> },
    counts: UploadCounts,
  ): Promise<boolean> {
    const data = await this.read(type, file);
    await breathe(); // parsing, merging and writing a full file each take a few ms
    const { blocked } = this.entry(type);
    const before = new Map(data.days);
    /** Days whose records changed. */
    const changed = new Set<string>();
    let lost = false;
    const drop = (id: string, r: HealthRecord) => {
      const day = dayOf(type, r);
      data.records.delete(id);
      data.days.delete(day);
      changed.add(day);
      lost = true;
    };

    for (const [id, record] of p.put) {
      const old = data.records.get(id);
      if (old && (old.modified > record.modified || sameRecord(type, old, record))) continue;
      const day = dayOf(type, record);
      if (old && dayOf(type, old) !== day) drop(id, old);
      data.records.set(id, record);
      // A new aggregate of such a day is refused for good, so the stored one would hide this record.
      if (isDayBlocked(blocked, day)) data.days.delete(day);
      changed.add(day);
      counts.stored++;
    }
    for (const id of p.moved) {
      const r = data.records.get(id);
      if (r) drop(id, r);
    }
    for (const [id, r] of [...data.records]) {
      const missing = p.window && window && !listed.has(id) && r.start >= window.from && r.start < (window.to ?? Infinity);
      if (!missing && !p.deleted.has(id)) continue;
      drop(id, r);
      counts.removed++;
    }
    for (const [day, aggregate] of p.days) {
      if (JSON.stringify(before.get(day)) !== JSON.stringify(aggregate)) {
        counts.stored++;
        changed.add(day);
      }
      data.days.set(day, aggregate);
    }
    if (changed.size === 0) return false;

    await breathe();
    // First: a crash after the data file must not leave its month out of the vault or the last day behind.
    const here = lastOf(type, data);
    const last = this.state.last.get(type.id);
    const newer = here !== undefined && (last === undefined || here > last);
    const touched = type.day === "none" ? [] : [...changed].map((d) => d.slice(0, 7));
    this.mark(touched);
    const months = touched.filter((m) => !this.state.dirty.has(m));
    if (newer || months.length > 0) {
      await this.saveState({
        ...(newer ? { last: withLast(this.state.last, type, here) } : {}),
        ...(months.length > 0 ? { dirty: new Set([...this.state.dirty, ...months]) } : {}),
      });
    }

    const path = join(this.folder(type), file);
    if (data.records.size === 0 && data.days.size === 0) {
      await this.removePath(path);
      index.delete(file);
    } else {
      await breathe();
      await writeFileAtomic(path, renderData(data), this.io());
      index.set(file, hashes(data.records.keys()));
    }
    return lost && last !== undefined && [...changed].some((d) => d >= last);
  }

  // ---------------------------------------------------------------- files

  private folder(type: HealthType): string {
    return join(this.o.dir, type.id);
  }

  /** The type's data files, oldest first. */
  private async files(type: HealthType): Promise<string[]> {
    return (await names(this.folder(type))).filter((n) => DATA_FILE_RE.test(n)).sort();
  }

  private async read(type: HealthType, file: string): Promise<DataFile> {
    const data = await readJsonOrQuarantine(join(this.folder(type), file), validateData, {
      ...this.io(),
      onQuarantine: (q) => this.quarantined(`${type.id} file`, q),
    });
    return data ?? { records: new Map(), days: new Map() };
  }

  private async index(type: HealthType): Promise<Map<string, Uint32Array>> {
    let index = this.ids.get(type.id);
    if (index) return index;
    index = new Map();
    for (const file of await this.files(type)) {
      await breathe();
      index.set(file, hashes((await this.read(type, file)).records.keys()));
    }
    this.ids.set(type.id, index);
    return index;
  }

  private async lastDay(type: HealthType): Promise<string | undefined> {
    for (const file of (await this.files(type)).reverse()) {
      await breathe();
      const day = lastOf(type, await this.read(type, file));
      if (day !== undefined) return day;
    }
    return undefined;
  }

  // ---------------------------------------------------------------- settings, delete, state

  private entry(type: HealthType): TypeSettings {
    return this.settings.types.get(type.id) ?? { blocked: [] };
  }

  private change(device: string, typeId: string, fn: (type: HealthType) => Promise<boolean>): Promise<HealthChangeResult> {
    return this.serial<HealthChangeResult>(async () => {
      if (!this.canManage(device)) return { ok: false, code: "not_allowed" };
      const type = healthType(typeId);
      if (!type) return { ok: false, code: "unknown_item" };
      if (!this.readable) return { ok: false, code: "internal" };
      try {
        return { ok: true, changed: await fn(type) };
      } catch (err) {
        this.o.log?.(`[shadow-core] health ${type.id}: change not finished (${errName(err)})`);
        return { ok: false, code: "internal" };
      }
    });
  }

  /** Steps 2-4 of a delete (D3); step 1, the `purge` mark, is on disk. Every step may be repeated. */
  private async finishPurge(type: HealthType): Promise<void> {
    const months = type.day === "none" ? [] : (await names(this.folder(type))).filter((n) => /^\d{4}-\d{2}/.test(n)).map((n) => n.slice(0, 7));
    this.mark(months);
    if (months.length > 0) this.deletes++;
    await this.saveState({
      dirty: new Set([...this.state.dirty, ...months]),
      last: withLast(this.state.last, type, undefined),
      ...(months.length > 0 ? { vaultDay: undefined } : {}),
    });
    this.ids.delete(type.id);
    await this.removePath(this.folder(type));
    await this.saveSettings(type, { blocked: this.entry(type).blocked });
    if (months.length > 0) this.onDeleted?.();
  }

  private async saveSettings(type: HealthType, entry: TypeSettings): Promise<void> {
    await this.writeSettings({ ...this.settings, types: new Map(this.settings.types).set(type.id, entry) });
  }

  /** In memory only once it is on disk. */
  private async writeSettings(next: HealthSettings): Promise<void> {
    await writeFileAtomic(join(this.o.dir, SETTINGS_FILE), renderSettings(next), this.io());
    this.settings = next;
  }

  private async saveState(change: Partial<HealthState>): Promise<void> {
    const next = { ...this.state, ...change };
    const { sync, last, dirty, vaultDay } = next;
    const file = { v: 1, ...(sync ? { sync } : {}), last: Object.fromEntries(last), dirty: [...dirty].sort(), ...(vaultDay ? { vaultDay } : {}) };
    await writeFileAtomic(join(this.o.dir, STATE_FILE), `${JSON.stringify(file)}\n`, this.io());
    this.state = next;
  }

  private async loadSettings(): Promise<void> {
    // Looked at first: a corrupt file is moved aside, which still counts as "there was something".
    const known = (await names(this.o.dir)).some((n) => !isAtomicTempName(n));
    const saved = await readJsonOrQuarantine(join(this.o.dir, SETTINGS_FILE), validateSettings, {
      ...this.io(),
      onQuarantine: (q) => this.quarantined(SETTINGS_FILE, q),
    });
    if (saved) {
      this.settings = saved;
      return;
    }
    const off: TypeSettings = { blocked: [[0, null]] };
    if (known) this.o.log?.("[shadow-core] health: the settings are lost; every type is off until it is switched on again");
    await this.writeSettings({ epoch: randomBytes(16).toString("hex"), types: new Map(known ? HEALTH_TYPES.map((t) => [t.id, off]) : []) });
  }

  /** Lost state is built again from the data files; every month is then written to the vault again. */
  private async loadState(): Promise<void> {
    const saved = await readJsonOrQuarantine(join(this.o.dir, STATE_FILE), validateState, {
      ...this.io(),
      onQuarantine: (q) => this.quarantined(STATE_FILE, q),
    });
    if (saved) {
      this.state = saved;
      return;
    }
    const last = new Map<string, string>();
    const dirty = new Set<string>();
    for (const t of HEALTH_TYPES) {
      const day = await this.lastDay(t);
      if (day !== undefined) last.set(t.id, day);
      if (t.day !== "none") for (const file of await this.files(t)) dirty.add(file.slice(0, 7));
    }
    // Written also when empty: with it next to them, lost settings are never taken for a first start.
    await this.saveState({ last, dirty });
  }

  // ---------------------------------------------------------------- helpers

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn);
    this.chain = run.catch(() => {});
    return run;
  }

  private io() {
    return { ...(this.o.fs ? { fs: this.o.fs } : {}), ...(this.o.retryDelaysMs ? { retryDelaysMs: this.o.retryDelaysMs } : {}) };
  }

  private removePath(path: string): Promise<void> {
    return this.o.remove ? this.o.remove(path) : rm(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }

  private quarantined(what: string, q: QuarantineInfo): void {
    this.o.log?.(`[shadow-core] health: invalid ${what} (${q.reason}) ${q.movedTo ? "moved aside" : "could not be moved aside"}`);
  }
}

const errName = (err: unknown): string => (err as NodeJS.ErrnoException)?.code ?? (err as Error)?.name ?? "error";
const breathe = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

const fileOf = (type: HealthType, day: string): string => `${day.slice(0, type.busy ? 9 : 7)}.json`;

/** An undated medical record (`start` 0) has no day to show. */
const lastOf = (type: HealthType, data: DataFile): string | undefined => {
  let last: string | undefined;
  for (const day of data.days.keys()) if (last === undefined || day > last) last = day;
  for (const r of data.records.values()) {
    if (r.start === 0) continue;
    const day = dayOf(type, r);
    if (last === undefined || day > last) last = day;
  }
  return last;
};

function withLast(all: ReadonlyMap<string, string>, type: HealthType, day: string | undefined): ReadonlyMap<string, string> {
  const next = new Map(all);
  if (day === undefined) next.delete(type.id);
  else next.set(type.id, day);
  return next;
}

async function names(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}

/** FNV-1a, 32 bits: a false hit only costs a read. */
function hash(id: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 0x01000193);
  return h >>> 0;
}

const hashes = (ids: Iterable<string>): Uint32Array => Uint32Array.from(ids, hash).sort();

/** The files that may hold `id`. */
function filesWith(index: ReadonlyMap<string, Uint32Array>, id: string): string[] {
  const h = hash(id);
  const found: string[] = [];
  for (const [file, sorted] of index) {
    let lo = 0;
    let hi = sorted.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if ((sorted[mid] as number) < h) lo = mid + 1;
      else hi = mid;
    }
    if (sorted[lo] === h) found.push(file);
  }
  return found;
}

function renderData(data: DataFile): string {
  return `${JSON.stringify({ v: 1, records: Object.fromEntries(data.records), days: Object.fromEntries(data.days) })}\n`;
}

/** The Core's own file: its shape is checked, not every value again. */
function validateData(v: unknown): DataFile | undefined {
  if (!isObj(v) || v.v !== 1 || !isObj(v.records) || !isObj(v.days)) return undefined;
  const records = Object.entries(v.records);
  const days = Object.entries(v.days);
  if (!records.every(([, r]) => isObj(r) && isTime(r.start) && isTime(r.modified) && (r.end === undefined || isTime(r.end)))) return undefined;
  if (!days.every(([day, a]) => isDay(day) && isObj(a))) return undefined;
  return { records: new Map(records as unknown as Array<[string, HealthRecord]>), days: new Map(days as Array<[string, Values]>) };
}

function validateState(v: unknown): HealthState | undefined {
  if (!isObj(v) || v.v !== 1 || !isObj(v.last) || !Array.isArray(v.dirty)) return undefined;
  const last = Object.entries(v.last);
  if (!last.every(([, day]) => typeof day === "string") || !v.dirty.every((m) => typeof m === "string" && /^\d{4}-\d{2}$/.test(m))) return undefined;
  const s = v.sync;
  if (s !== undefined && !(isObj(s) && isTime(s.at) && typeof s.device === "string" && typeof s.backfill === "boolean")) return undefined;
  return {
    ...(s ? { sync: s as unknown as HealthSyncInfo } : {}),
    last: new Map(last as Array<[string, string]>),
    dirty: new Set(v.dirty as string[]),
    ...(typeof v.vaultDay === "string" ? { vaultDay: v.vaultDay } : {}),
  };
}
