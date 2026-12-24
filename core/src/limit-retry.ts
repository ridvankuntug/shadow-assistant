/**
 * Requests that hit the provider's usage limit wait here for its reset and are then
 * tried once more (T73.2, docs/04 §Waiting for the usage limit).
 *
 * The turn itself ends at once, so nothing holds a turn, a session, a socket or the
 * device while it waits. The later run is `run` (limit-retry-run.ts): a session of its
 * own that can only read. Its answer is in the conversation history; the inbox item only says so.
 *
 * In memory only: a planned shutdown reports what still waits; a crash loses it.
 * Nothing probes or works around the limit: one run, after the reset time the provider gave.
 */
import type { RaiseInput } from "./notifications.js";
import { normalizeTurkish } from "./permissions.js";
import { timedRun } from "./timed-run.js";

/** Longest wait: covers the 5-hour window, not a weekly limit (an answer days later helps nobody). */
export const LIMIT_WAIT_MAX_MS = 6 * 60 * 60_000;
/** The run starts this long after the reset time, for clock differences. */
export const LIMIT_RETRY_SLACK_MS = 60_000;
/** A run that would start later than this after its time (the machine slept) is dropped. */
export const LIMIT_RETRY_LATE_MS = 30 * 60_000;
/** Time limit of the run itself (as a turn without a socket, session.ts DETACHED_TURN_MAX_MS). */
export const LIMIT_RETRY_RUN_MS = 120_000;
/** Waiting requests, all devices together; a further one ends as a normal `usage_limit` error. */
export const LIMIT_WAIT_MAX_ITEMS = 5;

/** Title of an inbox item for an answer: the whole home sees the inbox, so it only points to the history (T82.1). */
export const ANSWER_READY_TITLE = "Yanıt hazır, geçmişe bak";

/** The inbox items; they hold neither the question nor the answer. */
export const LIMIT_RETRY_NOTICE = {
  source: "turn",
  answerTitle: ANSWER_READY_TITLE,
  failedTitle: "Bekleyen isteğin yanıtlanamadı",
  failed: "Limit sıfırlandıktan sonra bir kez denedim, olmadı. İstersen yeniden sor.",
  late: "Zamanı geldiğinde çekirdek çalışmıyordu, artık denemeyeceğim. İstersen yeniden sor.",
  shutdown: "Çekirdek yeniden başladığı için bekleme bitti. İstersen yeniden sor.",
} as const;

export const LIMIT_WAIT_CANCELLED = "Tamam, bekleyen isteğini iptal ettim.";

/** What the user is told (shown and spoken) in place of an answer. */
export function limitWaitText(retryAt: number): string {
  const d = new Date(retryAt);
  const hhmm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  return (
    `Kullanım limiti doldu. Bu isteğini saat ${hhmm} gibi bir kez daha deneyeceğim; bitince bildirim gelecek, yanıtı sohbet geçmişinde bulursun. ` +
    "O zaman yalnız bilgi verebilirim; evde ya da bilgisayarda bir işlem istediysen yeniden söylemen gerekir. " +
    "Vazgeçersen “bekleyen isteği iptal et” de."
  );
}

/** Suffix of the log name of a later run (`delayedDevice`): no device of its own. */
export const DELAYED_SUFFIX = "#delayed";
/** Not a possible DEVICE_TOKEN_<NAME> name, so no device's records are mixed with it. */
export const delayedDevice = (device: string): string => `${device}${DELAYED_SUFFIX}`;

const CANCEL_PHRASES = new Set(
  [
    "bekleyen isteği iptal et",
    "bekleyen isteğimi iptal et",
    "bekleyen istekleri iptal et",
    "bekleyen isteklerimi iptal et",
    "bekleyeni iptal et",
    "beklemeyi iptal et",
  ].map(normalizeTurkish),
);

/** Whether `text` is, as a whole, one of the cancel phrases (no model: there is none at the limit). */
export function parseLimitWaitCancel(text: string): boolean {
  return CANCEL_PHRASES.has(normalizeTurkish(text));
}

export interface LimitRetryRequest {
  device: string;
  text: string;
  /** The provider's reset time (epoch ms). */
  retryAt: number;
}

export interface LimitRetryOptions {
  /** One read-only run; the turn id of its answer in the conversation history (undefined = none there). Must end soon after `signal` aborts. */
  run: (req: LimitRetryRequest, signal: AbortSignal) => Promise<string | undefined>;
  raise: (input: RaiseInput) => Promise<{ ok: boolean }>;
  /** T60: a later answer is in the history (its turn id): the device that asked may be told. Must not throw. */
  answered?: (device: string, turnId: string) => void;
  log?: (msg: string) => void;
}

interface Waiting {
  req: LimitRetryRequest;
  timer: NodeJS.Timeout | undefined;
  abort: AbortController;
  running: boolean;
}

export class LimitRetryQueue {
  /** An item leaves the set exactly once: cancelled, reported at shutdown, or finished. Only who removes it reports it. */
  private readonly items = new Set<Waiting>();
  /** Runs go one after another. */
  private chain: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(private readonly o: LimitRetryOptions) {}

  /** Takes a request; false = it does not wait (no usable reset time, too far away, queue full, shutting down). */
  wait(req: LimitRetryRequest): boolean {
    const { retryAt, device, text } = req;
    const now = Date.now();
    if (this.closed || !Number.isFinite(retryAt) || retryAt <= now || retryAt - now > LIMIT_WAIT_MAX_MS) return false;
    // Asked again while it waits: still one run, at the time the user is told now.
    for (const i of [...this.items]) if (!i.running && i.req.device === device && i.req.text === text) this.remove(i);
    if (this.items.size >= LIMIT_WAIT_MAX_ITEMS) return false;
    const item: Waiting = {
      req,
      abort: new AbortController(),
      running: false,
      timer: undefined,
    };
    this.items.add(item);
    this.arm(item);
    this.o.log?.(`[shadow-core] a request of device '${device}' waits for the usage limit reset (${this.items.size} waiting)`);
    return true;
  }

  /**
   * Starts the run at its time on the wall clock. A clock set back meanwhile fires the timer before the
   * reset: it is armed again for the rest, the one run is not spent.
   */
  private arm(item: Waiting): void {
    const left = item.req.retryAt + LIMIT_RETRY_SLACK_MS - Date.now();
    item.timer = setTimeout(() => {
      this.chain = this.chain.then(() => this.start(item));
    }, Math.min(left, LIMIT_WAIT_MAX_MS + LIMIT_RETRY_SLACK_MS));
    item.timer.unref?.();
  }

  /** Whether the device has a waiting (or just running) request. */
  waiting(device: string): boolean {
    return [...this.items].some((i) => i.req.device === device);
  }

  /** Drops the device's requests, also one that is running; nothing is reported for them. */
  cancel(device: string): void {
    for (const item of [...this.items]) if (item.req.device === device) this.remove(item);
  }

  /** Shutdown: no further run; each request still waiting becomes an inbox item. */
  async close(): Promise<void> {
    this.closed = true;
    const left = [...this.items];
    for (const item of left) this.remove(item);
    await Promise.all(left.map(() => this.notice(undefined, LIMIT_RETRY_NOTICE.shutdown)));
  }

  private remove(item: Waiting): void {
    this.items.delete(item);
    clearTimeout(item.timer);
    item.abort.abort();
  }

  private async start(item: Waiting): Promise<void> {
    if (!this.items.has(item)) return;
    // Here, not at the timer: the clock may also be set back while the item waits behind another run.
    if (Date.now() < item.req.retryAt + LIMIT_RETRY_SLACK_MS) return this.arm(item);
    item.running = true;
    let answer: string | undefined;
    let why: string = LIMIT_RETRY_NOTICE.failed;
    if (Date.now() > item.req.retryAt + LIMIT_RETRY_SLACK_MS + LIMIT_RETRY_LATE_MS) {
      why = LIMIT_RETRY_NOTICE.late;
    } else {
      answer = await timedRun(
        (signal) => this.o.run(item.req, signal),
        LIMIT_RETRY_RUN_MS,
        item.abort,
        (name) => this.o.log?.(`[shadow-core] delayed request failed: ${name}`),
      );
    }
    if (!this.items.delete(item)) return; // cancelled or reported meanwhile
    await this.notice(answer, why);
    if (answer !== undefined) this.o.answered?.(item.req.device, answer);
  }

  /** Never rejects. The item holds no text of the request or the answer, nor does the log. */
  private async notice(answer: string | undefined, why: string): Promise<void> {
    try {
      const r = await this.o.raise({
        source: LIMIT_RETRY_NOTICE.source,
        urgency: "normal",
        ...(answer !== undefined ? { title: LIMIT_RETRY_NOTICE.answerTitle, turnId: answer } : { title: LIMIT_RETRY_NOTICE.failedTitle, body: why }),
      });
      if (!r.ok) this.o.log?.("[shadow-core] delayed request notice not stored");
    } catch (err) {
      this.o.log?.(`[shadow-core] delayed request notice failed: ${(err as Error)?.name ?? "error"}`);
    }
  }
}
