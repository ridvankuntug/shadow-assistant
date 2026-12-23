/**
 * One model turn that can only read, in a session no client is bound to: the later run of a
 * request that waited for the usage limit (limit-retry-run.ts, T73.2) and the model kind of a
 * scheduled job (jobs/model.ts, T72.2).
 *
 * It is an ordinary turn: same router, prompt, gate code, conversation log and usage records.
 * What differs:
 * - the policy is read only (as with CORE_READ_ONLY) and holds only `services`: nothing in the
 *   home or on the PC changes, and no confirm card is opened that nobody sees;
 * - `device` is the caller's log name. It must not be a possible DEVICE_TOKEN_<NAME> name, so the
 *   turn is in no device's records (memory extraction, compaction summary);
 * - no device registry: a fresh model conversation that neither blocks a device nor joins its talk;
 * - no `limitRetry`: at the usage limit it ends, it never waits.
 */
import { randomUUID } from "node:crypto";
import { PermissionPolicy } from "./permissions.js";
import type { ModelTier } from "./router.js";
import type { ServiceDef } from "./services.js";
import { Session, type SessionDeps } from "./session.js";

/** What the turn needs; everything else of a session (inbox, learning, names, PC and wake rules) stays off. */
export type ReadOnlyTurnDeps = Pick<
  SessionDeps,
  "agent" | "router" | "stt" | "tts" | "log" | "logger" | "direct" | "tierServices" | "memory" | "turnNotes" | "gateWords" | "modelLogin"
> & {
  /** The provider's limit message, which the per-turn runner reports as an ordinary answer. */
  isLimitText: (text: string) => boolean;
};

export interface ReadOnlyTurn {
  /** Log name, never a real device's. */
  device: string;
  client: string;
  text: string;
  /** The Core's note in front of `text`. */
  note: string;
  /** The only services of the turn; what their rules do not call `read` is denied. */
  services: readonly ServiceDef[];
}

/** `logged`: the answer is in the conversation history. */
export type ReadOnlyTurnResult = { kind: "answer"; turnId: string; text: string; logged: boolean } | { kind: "usage_limit" } | { kind: "failed" };

/** Never answers after `signal` aborted (`failed` then). */
export async function runReadOnlyTurn(deps: ReadOnlyTurnDeps, turn: ReadOnlyTurn, signal: AbortSignal): Promise<ReadOnlyTurnResult> {
  if (signal.aborted) return { kind: "failed" };
  const { isLimitText, ...shared } = deps;
  const loaded = turn.services.filter((s) => s.enabled).map((s) => s.name);
  const forTier = (t: ModelTier) => shared.tierServices?.[t]?.filter((n) => loaded.includes(n)) ?? loaded;
  let answer: string | undefined;
  let error: string | undefined;
  /** Unique, as the ids of client messages are: the history lists the turns of all sessions together. */
  const id = randomUUID();
  const session = new Session(
    {
      ...shared,
      policy: new PermissionPolicy(turn.services, { readOnly: true }),
      tierServices: { 1: forTier(1), 2: forTier(2), 3: forTier(3) },
      coreNote: turn.note,
    },
    { sessionId: randomUUID(), device: turn.device, client: turn.client },
    (frame) => {
      if (frame.type === "assistant_done") answer = frame.text;
      else if (frame.type === "error") error = frame.code;
    },
  );
  const stop = () => void session.close("read_only_turn_stopped");
  signal.addEventListener("abort", stop, { once: true });
  try {
    await session.handle({ type: "user_text", id, text: turn.text });
  } finally {
    signal.removeEventListener("abort", stop);
    await session.close("read_only_turn_done");
  }
  if (signal.aborted) return { kind: "failed" };
  if (error === "usage_limit" || (answer !== undefined && isLimitText(answer))) return { kind: "usage_limit" };
  if (error !== undefined || answer === undefined) return { kind: "failed" };
  return { kind: "answer", turnId: id, text: answer, logged: answer.trim() !== "" && (await session.ensureLogged(id, answer)) };
}
