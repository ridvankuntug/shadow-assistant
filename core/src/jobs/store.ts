/**
 * The switches, times and last runs of the scheduled jobs (docs/19 D5):
 * `<state dir>/jobs/jobs.json`, read once at startup, every change written at once.
 *
 * - **At most once a day:** `started()` puts the day on disk before the run; when that write fails
 *   there is no run. A `started` record found by `load()` is a run that a crash or a shutdown cut:
 *   it becomes `interrupted` and is not run again.
 * - **Fail closed:** no file, or a corrupt one (moved aside, one warning) = every job off. An
 *   unreadable file, or a corrupt one that could not be moved, is left alone: every job is off and
 *   the store is not `available` until the Core restarts.
 * - **Who may change:** `set()` checks the device itself (CORE_DEV_DEVICES; empty = nobody).
 * - **Office days (T84.1):** `office` is written only once the user set it; a record without it has
 *   one time, as before. A Core from before T84.1 loads such a file, ignores `office` and drops it
 *   with its next write (docs/19 D16).
 *
 * The file holds ids, times, outcomes and notes (fixed words and numbers); no device or entity name.
 */
import { join } from "node:path";
import { readJsonOrQuarantine, writeFileAtomic, type AtomicFs } from "../atomic-file.js";
import { dueOccurrence, isJobTime, isOfficeDays, occurrenceOn, type JobTimes, type OfficeDays } from "./schedule.js";
import { JOB_OUTCOMES, type JobDef, type JobId, type JobOutcome } from "./types.js";

export const JOBS_DIR = "jobs";
export const JOBS_FILE = "jobs.json";
const MAX_NOTE_CHARS = 200;

export interface JobLast {
  /** Local day of the occurrence, `YYYY-MM-DD`. */
  day: string;
  startedAt: string;
  endedAt?: string;
  outcome: JobOutcome;
  note?: string;
}

/** Never changed in place: a new object for every change, so a held one can be compared. */
export interface JobState extends JobTimes {
  readonly enabled: boolean;
  /** ISO: an occurrence before this does not run. */
  readonly since: string;
  readonly last?: Readonly<JobLast>;
}

export type JobSetCode = "not_allowed" | "unknown_item" | "bad_request" | "internal";
export type JobSetResult = { ok: true; changed: boolean } | { ok: false; code: JobSetCode };

export interface JobStoreOptions {
  /** `<state dir>/jobs`. */
  dir: string;
  defs: ReadonlyArray<Pick<JobDef, "id" | "defaultTime" | "officeTime">>;
  /** CORE_DEV_DEVICES. */
  managers: readonly string[];
  now?: () => Date;
  log?: (msg: string) => void;
  fs?: AtomicFs;
  retryDelaysMs?: readonly number[];
}

export class JobStore {
  readonly file: string;
  private readonly now: () => Date;
  private readonly states = new Map<JobId, JobState>();
  private readable = false;
  /** Serializes the changes with their writes. */
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly o: JobStoreOptions) {
    this.file = join(o.dir, JOBS_FILE);
    this.now = o.now ?? (() => new Date());
    for (const d of o.defs) this.states.set(d.id, { enabled: false, time: d.defaultTime, since: this.now().toISOString() });
  }

  /** False before `load()` and when the file could not be read. */
  get available(): boolean {
    return this.readable;
  }

  /** Reads the file once (startup). Resolves the jobs whose run was cut. Never rejects. */
  load(): Promise<JobId[]> {
    return this.serial(async () => {
      let leftInPlace = false;
      let saved: Map<string, LoadedState> | undefined;
      try {
        saved = await readJsonOrQuarantine(this.file, validateFile, {
          ...this.io(),
          onQuarantine: (q) => {
            leftInPlace = q.movedTo === undefined;
            this.o.log?.(`[shadow-core] jobs: invalid ${JOBS_FILE} (${q.reason}) ${leftInPlace ? "could not be moved aside" : "moved aside"}; every job is off`);
          },
        });
      } catch (err) {
        this.o.log?.(`[shadow-core] jobs: ${JOBS_FILE} could not be read (${errName(err)}); every job is off until a restart`);
        return [];
      }
      if (leftInPlace) return [];
      this.readable = true;
      const cut: JobId[] = [];
      for (const id of this.states.keys()) {
        const s = saved?.get(id);
        if (!s) continue;
        if (s.office && !this.officeOf(id)) delete s.office; // this job has one time
        if (s.last?.outcome === "started") {
          cut.push(id);
          this.states.set(id, { ...s, last: { ...s.last, outcome: "interrupted" } });
        } else this.states.set(id, s);
      }
      if (cut.length > 0) await this.write().catch((err: unknown) => this.notWritten(err));
      return cut;
    });
  }

  get(id: JobId): JobState {
    return this.states.get(id) as JobState;
  }

  /** The office days of a job that can have them: the stored ones, else none marked. */
  officeOf(id: JobId): OfficeDays | undefined {
    const time = this.o.defs.find((d) => d.id === id)?.officeTime;
    return time === undefined ? undefined : (this.states.get(id)?.office ?? { time, days: [] });
  }

  canManage(device: string): boolean {
    return this.o.managers.includes(device);
  }

  /**
   * One switch and time as the settings page sends them (explicit values: a repeat changes nothing).
   * Without `office` (a client from before T84.1, or no change of it) the office days stay as they are.
   */
  set(device: string, jobId: string, enabled: boolean, time: string, office?: OfficeDays): Promise<JobSetResult> {
    return this.serial<JobSetResult>(async () => {
      if (!this.canManage(device)) return { ok: false, code: "not_allowed" };
      const id = jobId as JobId;
      const old = this.states.get(id);
      if (!old) return { ok: false, code: "unknown_item" };
      const oldOffice = this.officeOf(id);
      if (!isJobTime(time) || (office && (!oldOffice || !isOfficeDays(office)))) return { ok: false, code: "bad_request" };
      if (!this.readable) return { ok: false, code: "internal" };
      const sameOffice = !office || (office.time === oldOffice?.time && isSameDays(office.days, oldOffice.days));
      if (old.enabled === enabled && old.time === time && sameOffice) return { ok: true, changed: false };
      const next: JobState = { ...old, enabled, time, ...(sameOffice ? {} : { office: { time: office.time, days: [...office.days].sort() } }) };
      const now = this.now();
      this.states.set(id, old.enabled !== enabled || movesToday(old, next, now) ? { ...next, since: now.toISOString() } : next);
      try {
        await this.write();
      } catch (err) {
        this.states.set(id, old);
        this.notWritten(err);
        return { ok: false, code: "internal" };
      }
      return { ok: true, changed: true };
    });
  }

  /**
   * Records the start of `day`'s run before anything is read. `changed`: the job is not in the
   * state the caller saw any more, look again. `not_written`: no run now.
   */
  started(id: JobId, seen: JobState, day: string): Promise<"ok" | "changed" | "not_written"> {
    return this.serial(async () => {
      if (!this.readable || this.states.get(id) !== seen) return "changed";
      this.states.set(id, { ...seen, last: { day, startedAt: this.now().toISOString(), outcome: "started" } });
      try {
        await this.write();
        return "ok";
      } catch (err) {
        this.states.set(id, seen);
        this.notWritten(err);
        return "not_written";
      }
    });
  }

  /** The end of the run in progress. Not written: kept in memory, a restart then reads it as interrupted. */
  finished(id: JobId, outcome: JobOutcome, note?: string): Promise<void> {
    return this.serial(async () => {
      const s = this.get(id);
      if (s.last?.outcome !== "started") return;
      const last: JobLast = { day: s.last.day, startedAt: s.last.startedAt, endedAt: this.now().toISOString(), outcome };
      if (note) last.note = note.slice(0, MAX_NOTE_CHARS);
      this.states.set(id, { ...s, last });
      await this.write().catch((err: unknown) => this.notWritten(err));
    });
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn);
    this.chain = run.catch(() => {});
    return run;
  }

  private io() {
    return { ...(this.o.fs ? { fs: this.o.fs } : {}), ...(this.o.retryDelaysMs ? { retryDelaysMs: this.o.retryDelaysMs } : {}) };
  }

  private write(): Promise<void> {
    return writeFileAtomic(this.file, `${JSON.stringify({ version: 1, jobs: Object.fromEntries(this.states) })}\n`, this.io());
  }

  private notWritten(err: unknown): void {
    this.o.log?.(`[shadow-core] jobs: ${JOBS_FILE} could not be written (${errName(err)})`);
  }
}

const errName = (err: unknown): string => (err as NodeJS.ErrnoException)?.code ?? (err as Error)?.name ?? "error";
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isDate = (v: unknown): v is string => typeof v === "string" && Number.isFinite(Date.parse(v));

const isSameDays = (a: readonly number[], b: readonly number[]): boolean => a.length === b.length && a.every((d) => b.includes(d));

/**
 * Whether a change touches the occurrence of today, or whether yesterday's is due now (its 60 minutes
 * may cross midnight): then `since` moves, so a time already past does not start at once. A change of other
 * weekdays leaves `since`, so today's run that is just due is not lost.
 */
function movesToday(old: JobState, next: JobState, now: Date): boolean {
  const due = (s: JobState) => dueOccurrence({ ...s, ...(s.last ? { lastDay: s.last.day } : {}) }, now)?.day;
  return occurrenceOn(old, now)?.due !== occurrenceOn(next, now)?.due || due(old) !== due(next);
}

/** A record just read; `load()` still takes `office` off a job that has one time. */
type LoadedState = JobState & { office?: OfficeDays };

/** Strict: a record that cannot be trusted (a lost `last` could run a day twice) makes the file corrupt. */
function validateFile(v: unknown): Map<string, LoadedState> | undefined {
  if (!isRecord(v) || v.version !== 1 || !isRecord(v.jobs)) return undefined;
  const out = new Map<string, LoadedState>();
  for (const [id, s] of Object.entries(v.jobs)) {
    if (!isRecord(s) || typeof s.enabled !== "boolean" || !isJobTime(s.time) || !isDate(s.since)) return undefined;
    if (s.office !== undefined && !isOfficeDays(s.office)) return undefined;
    const office = s.office && { time: s.office.time, days: [...s.office.days].sort() };
    let last: JobLast | undefined;
    if (s.last !== undefined) {
      const l = s.last;
      if (!isRecord(l) || typeof l.day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(l.day) || !isDate(l.startedAt)) return undefined;
      if (!(JOB_OUTCOMES as readonly unknown[]).includes(l.outcome)) return undefined;
      last = {
        day: l.day,
        startedAt: l.startedAt,
        outcome: l.outcome as JobOutcome,
        ...(isDate(l.endedAt) ? { endedAt: l.endedAt } : {}),
        ...(typeof l.note === "string" ? { note: l.note.slice(0, MAX_NOTE_CHARS) } : {}),
      };
    }
    out.set(id, { enabled: s.enabled, time: s.time, ...(office ? { office } : {}), since: s.since, ...(last ? { last } : {}) });
  }
  return out;
}
