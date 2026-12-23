/**
 * One run with a time limit, shared by the delayed request (limit-retry.ts, T73.2)
 * and the scheduled jobs (jobs/runner.ts, T72.2).
 */

/**
 * Runs `fn` with the signal of `abort` and aborts it after `ms`. Undefined when `fn` threw (`log`
 * gets the error's name only, its message can hold external text) or when `abort` was aborted by
 * then, by the limit or by the caller. Waits for `fn` itself: one that may ignore the signal has to
 * be wrapped by the caller (`untilAborted`).
 */
export async function timedRun<T>(
  fn: (signal: AbortSignal) => Promise<T>,
  ms: number,
  abort: AbortController,
  log?: (errorName: string) => void,
): Promise<T | undefined> {
  const limit = setTimeout(() => abort.abort(), ms);
  limit.unref?.();
  try {
    const result = await fn(abort.signal);
    return abort.signal.aborted ? undefined : result;
  } catch (err) {
    log?.((err as Error)?.name ?? "error");
    return undefined;
  } finally {
    clearTimeout(limit);
  }
}
