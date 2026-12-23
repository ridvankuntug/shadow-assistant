/**
 * The one later run of a request that waited for the usage limit (T73.2, limit-retry.ts).
 *
 * It is an ordinary turn of a session that no client is bound to: same router, prompt,
 * gate code, conversation log and usage records. Three things differ:
 * - the policy is read only (as with CORE_READ_ONLY): an old command never changes
 *   anything in the home or on the PC, and no confirm card is opened that nobody sees;
 * - no device registry: a fresh model conversation, so the run neither blocks the
 *   device ("busy") nor joins what the user talks about by then;
 * - no `limitRetry`: a second limit ends it, it never waits again.
 */
import { randomUUID } from "node:crypto";
import type { LimitRetryRequest } from "./limit-retry.js";
import { PermissionPolicy } from "./permissions.js";
import type { ServiceDef } from "./services.js";
import { Session, type SessionDeps } from "./session.js";

/** Told to the model with the request; the gate enforces the read-only part. */
export const DELAYED_REQUEST_NOTE =
  "(Sistem notu: Kullanım limiti dolduğu için bu istek şimdi, sorulduktan epey sonra çalışıyor. Yalnız bilgi veren araçlar açık; hiçbir işlem yapamazsın. İstek bir işlemse yapmadığını ve yeniden istemesi gerektiğini söyle. Önceki konuşmayı görmüyorsun; istek ona bağlıysa bunu kısaca söyle. Kullanıcı şu an karşında değil, soru sorma.)";

/** What the run needs; everything else of a session (inbox, learning, names, PC and wake rules) stays off. */
export type DelayedRunDeps = Pick<
  SessionDeps,
  "agent" | "router" | "stt" | "tts" | "log" | "logger" | "direct" | "tierServices" | "memory" | "turnNotes" | "gateWords" | "modelLogin"
> & {
  services: readonly ServiceDef[];
  /** The provider's limit message, which the per-turn runner reports as an ordinary answer. */
  isLimitText: (text: string) => boolean;
};

/** The answer, or undefined when the run failed or was stopped. */
export async function runDelayedRequest(deps: DelayedRunDeps, req: LimitRetryRequest, signal: AbortSignal): Promise<string | undefined> {
  if (signal.aborted) return undefined;
  const { services, isLimitText, ...shared } = deps;
  let answer: string | undefined;
  let failed = false;
  const session = new Session(
    { ...shared, policy: new PermissionPolicy(services, { readOnly: true }), coreNote: DELAYED_REQUEST_NOTE },
    { sessionId: randomUUID(), device: req.device, client: "core-delayed" },
    (frame) => {
      if (frame.type === "assistant_done") answer = frame.text;
      else if (frame.type === "error") failed = true;
    },
  );
  const stop = () => void session.close("limit_retry_stopped");
  signal.addEventListener("abort", stop, { once: true });
  try {
    await session.handle({ type: "user_text", id: "delayed", text: req.text });
  } finally {
    signal.removeEventListener("abort", stop);
    await session.close("limit_retry_done");
  }
  return failed || signal.aborted || answer === undefined || isLimitText(answer) ? undefined : answer;
}
