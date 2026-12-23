import type { ShellCoreStatus } from "../platform/types.ts";
import { CORE_RETRY_NO_ANSWER_TEXT, coreRetryFailedText } from "./strings.ts";

/** "Bağlanıyor…" stays at least this long: a check that fails at once must still be seen. */
export const RETRY_MIN_MS = 600;
/** No answer from the shell: the button works again. Its slowest check (home, then away) takes about 9 s. */
export const RETRY_TIMEOUT_MS = 20_000;

export type CoreRetryView = {
  /** The shell is checking: the button is disabled and spins. */
  retrying: boolean;
  /** What the last try came to, while its screen is still up; null = nothing tried. */
  note: string | null;
};

const IDLE: CoreRetryView = { retrying: false, note: null };

/**
 * "Tekrar dene" on the shell's Core screen (T83.1). The shell answers a retry only with its next
 * `coreStatus` event, the same one as after any other check, so whichever comes first ends the
 * retry. Page only: the shell needs nothing new, an older one works the same.
 */
export class CoreRetry {
  #view = IDLE;
  #startedAt = 0;
  /** Set while the result waits for RETRY_MIN_MS. */
  #hold: ReturnType<typeof setTimeout> | undefined;
  #timeout: ReturnType<typeof setTimeout> | undefined;
  /** What to do once the Core is reached after a press; at most once per press. */
  #reached: (() => void) | undefined;
  readonly #listeners = new Set<() => void>();

  readonly view = (): CoreRetryView => this.#view;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  /**
   * Starts a try with [ask]; nothing while one runs. [reached] runs once, at the next `ok` (also one
   * that comes after the timeout), without waiting for RETRY_MIN_MS.
   */
  start(ask: () => void, reached?: () => void): void {
    if (this.#view.retrying) return;
    this.#reached = reached;
    this.#clearTimers();
    this.#startedAt = Date.now();
    this.#timeout = setTimeout(() => this.#end(CORE_RETRY_NO_ANSWER_TEXT), RETRY_TIMEOUT_MS);
    this.#set({ retrying: true, note: null });
    ask();
  }

  /** A status from the shell: shown at once, during a try not before RETRY_MIN_MS (the latest one wins). */
  status(status: ShellCoreStatus, show: (status: ShellCoreStatus) => void): void {
    if (status.state === "ok") {
      const reached = this.#reached;
      this.#reached = undefined;
      reached?.();
    }
    if (!this.#view.retrying) {
      if (status.state === "ok") this.#set(IDLE);
      show(status);
      return;
    }
    clearTimeout(this.#hold);
    const finish = () => {
      this.#end(status.state === "ok" ? null : coreRetryFailedText(status.state, new Date()));
      show(status);
    };
    const left = this.#startedAt + RETRY_MIN_MS - Date.now();
    if (left <= 0) finish();
    else this.#hold = setTimeout(finish, left);
  }

  /** The screen was left ("Adresi değiştir", Back) or is gone: nothing is awaited any more. */
  reset(): void {
    this.#reached = undefined;
    this.#end(null);
  }

  #end(note: string | null): void {
    this.#clearTimers();
    this.#set({ retrying: false, note });
  }

  #clearTimers(): void {
    clearTimeout(this.#hold);
    clearTimeout(this.#timeout);
  }

  #set(view: CoreRetryView): void {
    if (view.retrying === this.#view.retrying && view.note === this.#view.note) return;
    this.#view = view;
    for (const l of this.#listeners) l();
  }
}
