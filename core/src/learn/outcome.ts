/**
 * Outcome tracking of learned rules (T75; docs/08 §Outcome tracking): did a
 * use of an active rule help the user? Pure: no I/O, no clock, no model call.
 *
 * A use gets one result:
 * - `failed`: explicit. The correction phrase ("yanlış anladın") marked the
 *   turn, or the rule itself could not run and the model took over.
 * - `mixed`: the call succeeded, but the user came straight back to it: the
 *   same words, the same device, or an objection ("hayır, …").
 * - `worked`: the call succeeded and the time to object passed without one, or
 *   the user went on with another command the Core knows.
 * - `unknown`: anything else. Never guessed, never part of the hit rate.
 *
 * Only counters are stored; words and device names stay in the session's
 * memory until the use is judged. Nothing here is specific to Home Assistant
 * rules: other learned rules (T37, PC commands) can keep the same record.
 */
import { normalizeTurkish } from "../permissions.js";

export type RuleResult = "worked" | "mixed" | "failed" | "unknown";

/** Result counts of one rule since its last activation. */
export type RuleResults = Record<RuleResult, number>;

/** Time after the answer in which the next utterance is read as a reaction to it. */
export const OUTCOME_WINDOW_MS = 60_000;
/** Known results (`unknown` excluded) below which no rate is given. */
export const MIN_KNOWN_RESULTS = 5;
/** A rate (percent) under this makes the Development tab suggest a review. */
export const LOW_HIT_RATE = 60;

/** First words of an utterance that object to the answer before it (whole words, after `normalizeTurkish`). */
const OBJECTIONS = ["hayır", "yanlış", "öyle değil", "onu değil", "o değil", "bunu değil"].map(normalizeTurkish);

/** Own failures that say nothing about the rule: the home's state could not be read. */
const UNCLEAR_FAILURES: ReadonlySet<string> = new Set(["live_context_error", "live_context_unparseable"]);

/** The device a home call named; `name` absent = the call named none (a whole area, a scene, …). Folded by the caller. */
export interface CallTarget {
  name?: string;
  area?: string;
}

/** A successful run that is not judged yet. */
export interface RuleRun {
  ruleId: string;
  text: string;
  /** Epoch ms of the answer. */
  endedAt: number;
  target: CallTarget | undefined;
  /**
   * Epoch ms up to which "no reaction" is known: the connection was lost then, or an
   * utterance not (yet) understood came in. Absent = nothing of the kind happened.
   */
  quietUntil?: number;
}

/** What the turn after a run did. */
export interface NextTurn {
  text: string;
  /** Arrival of the utterance (for voice: of the audio), epoch ms. */
  heardAt: number;
  /** Ended with an answer (not cancelled, no error). */
  completed: boolean;
  /** Carried out without a model: a command the Core knows, not a remark about the last one. */
  direct: boolean;
  /** Started by "Hey Shadow" (T42): maybe a false wake, so its words are no reaction. */
  wake: boolean;
  /** Its non-read home calls, denied ones included (the user asked for them). */
  targets: readonly CallTarget[];
}

export function emptyResults(): RuleResults {
  return { worked: 0, mixed: 0, failed: 0, unknown: 0 };
}

/** Result of a run that ended in the rule's own fallback. */
export function resultOfFailure(reason: string | undefined): RuleResult {
  return reason !== undefined && UNCLEAR_FAILURES.has(reason) ? "unknown" : "failed";
}

/** Result when nothing (readable) followed the run until `now`. */
export function judgeSilence(run: RuleRun, now: number): RuleResult {
  return Math.min(now, run.quietUntil ?? now) - run.endedAt >= OUTCOME_WINDOW_MS ? "worked" : "unknown";
}

/** Result from the turn that followed the run (the correction phrase is no turn; the session handles it). */
export function judgeNextTurn(run: RuleRun, next: NextTurn): RuleResult {
  // Later than the window it is a new wish, not a reaction.
  if (next.heardAt - run.endedAt >= OUTCOME_WINDOW_MS) return judgeSilence(run, next.heardAt);
  if (next.wake) return "unknown";
  const words = normalizeTurkish(next.text);
  if (words === normalizeTurkish(run.text)) return "mixed";
  if (OBJECTIONS.some((o) => words === o || words.startsWith(`${o} `))) return "mixed";
  if (next.targets.some((t) => sameTarget(run.target, t))) return "mixed";
  // A model turn may be a remark ("neden açılmadı?"), and a call without a name may include the device.
  if (!next.completed || !next.direct || next.targets.some((t) => t.name === undefined)) return "unknown";
  return "worked";
}

/** Same device name; areas count only when both calls gave one (the area is optional next to a name). */
function sameTarget(a: CallTarget | undefined, b: CallTarget): boolean {
  if (a?.name === undefined || a.name !== b.name) return false;
  return a.area === undefined || b.area === undefined || a.area === b.area;
}

/** Percent of the known results that `worked`, or undefined while there are too few of them. */
export function hitRate(r: RuleResults): number | undefined {
  const known = r.worked + r.mixed + r.failed;
  return known < MIN_KNOWN_RESULTS ? undefined : Math.round((r.worked / known) * 100);
}

/** The stored counts, or undefined when absent or malformed. */
export function parseResults(v: unknown): RuleResults | undefined {
  if (typeof v !== "object" || v === null) return undefined;
  const o = v as Record<string, unknown>;
  const out = emptyResults();
  for (const k of Object.keys(out) as RuleResult[]) {
    const n = o[k];
    if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0) return undefined;
    out[k] = n;
  }
  return out;
}
