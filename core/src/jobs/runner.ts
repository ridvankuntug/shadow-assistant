/**
 * Runs the scheduled jobs (docs/19 D4-D7) and answers the settings page.
 *
 * One look at the clock every JOB_CHECK_MS decides what is due (schedule.ts), so sleep, a clock set
 * after boot and a changed setting need no code of their own. Jobs run one after another. Each run
 * is on disk before its first read (store.ts), so a day never runs twice.
 *
 * The card is source `job`, key = the job's id, `normal`: each day replaces the last one. A run that
 * failed, timed out or was cut raises a card too: a missing one would read as "all closed".
 */
import { clipText } from "../ha-producer.js";
import { untilAborted } from "../mcp-direct.js";
import type { RaiseInput, RaiseResult } from "../notifications.js";
import type { ReadOnlyTurnResult } from "../read-only-turn.js";
import { timedRun } from "../timed-run.js";
import { dueOccurrence, inWindow, occurrenceOfDay, type OfficeDays } from "./schedule.js";
import type { JobLast, JobSetResult, JobState, JobStore } from "./store.js";
import { JobFailure, type JobDef, type JobId, type JobOutcome, type JobRead, type JobResult, type ModelJobDef } from "./types.js";

export const JOB_SOURCE = "job";
export const JOB_CHECK_MS = 30_000;
const MODEL_ANSWER_CHARS = 1_500;

export const JOB_TEXT = {
  failed: "İş tamamlanamadı.",
  timeout: "Süresi doldu.",
  interrupted: "Çekirdek iş sırasında yeniden başladı.",
  skipped: "Kullanım sınırı nedeniyle atlandı.",
  notStored: "Bildirim kutusuna yazılamadı.",
  modelDone: "Yanıt hazırlandı",
} as const;

export interface JobView {
  jobId: string;
  title: string;
  hint: string;
  enabled: boolean;
  time: string;
  /** Only for a job that can have office days. */
  office?: { time: string; days: number[] };
  last?: Pick<JobLast, "day" | "outcome" | "note">;
}

export interface JobRunnerOptions {
  defs: readonly JobDef[];
  store: JobStore;
  /** The reads of one run (`createJobReader`). */
  reader: (reads: Readonly<Record<string, JobRead>>, signal: AbortSignal) => (name: string) => Promise<string>;
  /** One turn of a model job (`runModelJob`). Absent = such a job fails. */
  model?: (def: ModelJobDef, signal: AbortSignal) => Promise<ReadOnlyTurnResult>;
  notifications: {
    raise(input: RaiseInput): Promise<RaiseResult>;
    /** Rejects when the inbox cannot be read. */
    resolve(source: string, key: string): Promise<boolean>;
  };
  now?: () => Date;
  log?: (msg: string) => void;
}

interface Run {
  id: JobId;
  abort: AbortController;
  /** Switched off meanwhile: the result is dropped. */
  cancelled: boolean;
}

type RunEnd = JobResult | { kind: "failed"; note: string } | { kind: "skipped" };

export class JobRunner {
  private readonly now: () => Date;
  private timer: NodeJS.Timeout | undefined;
  /** The check in progress, its runs included. */
  private checking: Promise<void> | undefined;
  private current: Run | undefined;
  private closed = false;
  private cut: JobId[] = [];
  /** Jobs that are off and whose card still has to go (the inbox could not be read, or a crash came between). */
  private readonly toResolve = new Set<JobId>();

  constructor(private readonly o: JobRunnerOptions) {
    this.now = o.now ?? (() => new Date());
  }

  /** Reads the settings; before anything can ask for the list. */
  async load(): Promise<void> {
    this.cut = await this.o.store.load();
  }

  start(): void {
    if (this.closed || this.timer) return;
    if (this.o.store.available) for (const d of this.o.defs) if (!this.o.store.get(d.id).enabled) this.toResolve.add(d.id);
    this.timer = setInterval(() => void this.check(), JOB_CHECK_MS);
    this.timer.unref?.();
    void this.check();
  }

  /** Runs what is due now; the one in progress when there is one. Never rejects. */
  check(): Promise<void> {
    this.checking ??= this.checkAll()
      .catch((err: unknown) => this.o.log?.(`[shadow-core] jobs: check failed: ${(err as Error)?.name ?? "error"}`))
      .finally(() => (this.checking = undefined));
    return this.checking;
  }

  /** Stops the run in progress; its record stays `started`, so the next start reports it. */
  async close(): Promise<void> {
    this.closed = true;
    clearInterval(this.timer);
    this.current?.abort.abort();
    await this.checking;
  }

  get available(): boolean {
    return this.o.store.available;
  }

  canManage(device: string): boolean {
    return this.o.store.canManage(device);
  }

  list(): JobView[] {
    return this.o.defs.map((d) => {
      const s = this.o.store.get(d.id);
      const last = s.last && { day: s.last.day, outcome: s.last.outcome, ...(s.last.note ? { note: s.last.note } : {}) };
      const office = this.o.store.officeOf(d.id);
      return { jobId: d.id, title: d.title, hint: d.hint, enabled: s.enabled, time: s.time, ...(office ? { office: { time: office.time, days: [...office.days] } } : {}), ...(last ? { last } : {}) };
    });
  }

  /** The settings page's change; the store checks the device. Switched off: the run in progress and the card go. */
  async set(device: string, jobId: string, enabled: boolean, time: string, office?: OfficeDays): Promise<JobSetResult> {
    const r = await this.o.store.set(device, jobId, enabled, time, office);
    if (!r.ok || !r.changed) return r;
    const id = jobId as JobId;
    if (enabled) this.toResolve.delete(id);
    else {
      if (this.current?.id === id) {
        this.current.cancelled = true;
        this.current.abort.abort();
      }
      this.toResolve.add(id);
      await this.resolveOff();
    }
    return r;
  }

  private async resolveOff(): Promise<void> {
    for (const id of [...this.toResolve]) {
      if (!this.toResolve.has(id)) continue; // switched on meanwhile
      try {
        await this.o.notifications.resolve(JOB_SOURCE, id);
        this.toResolve.delete(id);
      } catch {
        // The inbox could not be read (its store logs that): again at the next check.
      }
    }
  }

  private async checkAll(): Promise<void> {
    await this.resolveOff();
    for (const id of this.cut.splice(0)) await this.reportCut(id);
    for (const def of this.o.defs) {
      if (this.closed) return;
      const state = this.o.store.get(def.id);
      if (!this.o.store.available || !state.enabled) continue;
      const due = dueOccurrence({ ...state, ...(state.last ? { lastDay: state.last.day } : {}) }, this.now());
      if (due) await this.runOne(def, state, due.day);
    }
  }

  /** A run cut by a crash or a restart: said once, only while that day's occurrence could still have run. */
  private async reportCut(id: JobId): Promise<void> {
    const def = this.o.defs.find((d) => d.id === id);
    const state = this.o.store.get(id);
    const occurrence = state.last && occurrenceOfDay(state, state.last.day);
    if (def && state.enabled && occurrence && inWindow(occurrence, this.now())) await this.raiseFailed(def, JOB_TEXT.interrupted);
  }

  private async runOne(def: JobDef, state: JobState, day: string): Promise<void> {
    const run: Run = { id: def.id, abort: new AbortController(), cancelled: false };
    this.current = run;
    try {
      if ((await this.o.store.started(def.id, state, day)) !== "ok") return;
      // Stopped while the start was written: nothing is read.
      const end = run.abort.signal.aborted
        ? undefined
        : await timedRun((signal) => this.end(def, signal), def.timeoutMs, run.abort, (name) =>
            this.o.log?.(`[shadow-core] job ${def.id} failed: ${name}`),
          );
      if (end === undefined && this.closed && !run.cancelled) return; // stays `started`
      const [outcome, note] = await this.report(def, run, end);
      await this.o.store.finished(def.id, outcome, note);
      this.o.log?.(`[shadow-core] job ${def.id}: ${outcome}${note ? ` (${note})` : ""}`);
    } finally {
      this.current = undefined;
    }
  }

  /** The job's own part. Settles as soon as `signal` aborts, also when a read ignores it. */
  private async end(def: JobDef, signal: AbortSignal): Promise<RunEnd> {
    try {
      if (def.kind === "read") return await untilAborted(def.run(this.o.reader(def.reads, signal), { now: this.now(), signal }), signal);
      if (!this.o.model) return { kind: "failed", note: JOB_TEXT.failed };
      const r = await untilAborted(this.o.model(def, signal), signal);
      if (r.kind === "usage_limit") return { kind: "skipped" };
      const body = r.kind === "answer" ? clipText(r.text, MODEL_ANSWER_CHARS) : "";
      return body ? { kind: "card", title: def.title, body, spoken: `${def.title} hazır.`, note: JOB_TEXT.modelDone } : { kind: "failed", note: JOB_TEXT.failed };
    } catch (err) {
      if (err instanceof JobFailure) return { kind: "failed", note: err.message };
      if (signal.aborted) return { kind: "failed", note: JOB_TEXT.timeout }; // dropped by timedRun; not an error to log
      throw err;
    }
  }

  private async report(def: JobDef, run: Run, end: RunEnd | undefined): Promise<[JobOutcome, string?]> {
    // Checked right before each raise, without an await between: `set()` resolves the card after it marks the run.
    if (run.cancelled) return ["cancelled"];
    if (end?.kind === "skipped") return ["skipped", JOB_TEXT.skipped];
    if (end === undefined || end.kind === "failed") {
      const timedOut = end === undefined && run.abort.signal.aborted;
      const note = end?.note ?? (timedOut ? JOB_TEXT.timeout : JOB_TEXT.failed);
      await this.raiseFailed(def, note);
      return run.cancelled ? ["cancelled"] : [timedOut ? "timeout" : "failed", note];
    }
    let outcome: JobOutcome;
    if (end.kind === "clear") {
      outcome = await this.o.notifications.resolve(JOB_SOURCE, def.id).then((): JobOutcome => "clear", (): JobOutcome => "failed");
    } else {
      const r = await this.raise(def, end);
      outcome = r.ok ? "done" : r.reason === "suppressed" ? "suppressed" : "failed";
    }
    return run.cancelled ? ["cancelled"] : [outcome, outcome === "failed" ? JOB_TEXT.notStored : end.note];
  }

  private raise(def: JobDef, { title, body, spoken }: { title: string; body: string; spoken: string }): Promise<RaiseResult> {
    return this.o.notifications.raise({ source: JOB_SOURCE, key: def.id, urgency: "normal", title, body, spoken, renotify: true });
  }

  private async raiseFailed(def: JobDef, why: string): Promise<void> {
    const title = `${def.title} yapılamadı`;
    const r = await this.raise(def, { title, body: why, spoken: `${title}.` });
    if (!r.ok && r.reason !== "suppressed") this.o.log?.(`[shadow-core] job ${def.id}: its card could not be stored (${r.reason})`);
  }
}
