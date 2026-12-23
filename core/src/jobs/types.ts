/**
 * Scheduled jobs (T72, docs/19): what a job is and how a run ends.
 * A job only reads; its result is one card in the inbox under its own id.
 */

/** Also the notification key (source `job`), the key in jobs.json and the `jobId` of the protocol. */
export type JobId = "morning-summary" | "evening-check";

export type JobResult =
  /** `spoken`: one sentence for speech (docs/19 D15); a job's card is `normal`, so nobody hears it today. */
  | { kind: "card"; title: string; body: string; spoken: string; note: string }
  /** Nothing to say: the card of an earlier day is removed. */
  | { kind: "clear"; note: string };

/** One read a job may make. Service, tool and arguments are constants: nothing a run learns changes a call. */
export interface JobRead {
  service: string;
  tool: string;
  args: Readonly<Record<string, unknown>>;
}

interface JobBase {
  id: JobId;
  /** Turkish, sent to the settings page. Titles never name a device (they go into the vault's daily summary). */
  title: string;
  hint: string;
  /** `HH:MM`, Core host local time. */
  defaultTime: string;
  /** The job can have a second time for office days (T84.1); this is the one offered first. Absent = one time only. */
  officeTime?: string;
  timeoutMs: number;
}

/** A job of code: named reads and a function over their texts. */
export interface ReadJobDef extends JobBase {
  kind: "read";
  reads: Readonly<Record<string, JobRead>>;
  run(read: (name: string) => Promise<string>, ctx: { now: Date; signal: AbortSignal }): Promise<JobResult>;
}

/**
 * A job of one model turn (jobs/model.ts): its answer is the card's text. The prompt is a constant,
 * so no text from outside is in it (docs/18); outside text reaches the turn through its tools only.
 */
export interface ModelJobDef extends JobBase {
  kind: "model";
  prompt: string;
  /** The only tools of the turn, by exact name; each must be `read` in the Core's own rules. */
  tools: ReadonlyArray<{ service: string; tool: string }>;
}

export type JobDef = ReadJobDef | ModelJobDef;

/**
 * How a run ended. `started` is on disk while it runs; found at startup it becomes `interrupted`.
 * `suppressed`: the user chose "Tekrar gösterme", so the card was not shown. `skipped`: a model
 * job at the usage limit or the daily threshold.
 */
export const JOB_OUTCOMES = ["started", "done", "clear", "failed", "timeout", "cancelled", "suppressed", "skipped", "interrupted"] as const;
export type JobOutcome = (typeof JOB_OUTCOMES)[number];

/** A job could not do its work. `message` is a fixed text of the Core: it is shown, stored and logged. */
export class JobFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JobFailure";
  }
}
