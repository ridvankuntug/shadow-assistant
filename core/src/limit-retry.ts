/**
 * Requests that hit the provider's usage limit wait here for its reset and are then
 * tried once more (T73.2, docs/04 §Waiting for the usage limit).
 *
 * The turn itself ends at once, so nothing holds a turn, a session, a socket or the
 * device while it waits. The later run is `run` (limit-retry-run.ts): a session of its
 * own that can only read. Its answer goes to the inbox.
 *
 * In memory only: a planned shutdown reports what still waits; a crash loses it.
 * Nothing probes or works around the limit: one run, after the reset time the provider gave.
 */
import type { RaiseInput } from "./notifications.js";
import { normalizeTurkish } from "./permissions.js";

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

const QUESTION_CHARS = 200;
const ANSWER_CHARS = 1_500;

export const LIMIT_RETRY_NOTICE = {
  source: "turn",
  answerTitle: "Limit yüzünden bekleyen isteğinin yanıtı",
  failedTitle: "Bekleyen isteğin yanıtlanamadı",
  cut: "… (devamı sohbet geçmişinde)",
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
    `Kullanım limiti doldu. Bu isteğini saat ${hhmm} gibi bir kez daha deneyeceğim, yanıtı bildirimlere gelecek. ` +
    "O zaman yalnız bilgi verebilirim; evde ya da bilgisayarda bir işlem istediysen yeniden söylemen gerekir. " +
    "Vazgeçersen “bekleyen isteği iptal et” de."
  );
}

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
  /** One read-only run; the answer, or undefined when there is none. Must end soon after `signal` aborts. */
  run: (req: LimitRetryRequest, signal: AbortSignal) => Promise<string | undefined>;
  raise: (input: RaiseInput) => Promise<{ ok: boolean }>;
  log?: (msg: string) => void;
}

interface Waiting {
  req: LimitRetryRequest;
  timer: NodeJS.Timeout;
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
      timer: setTimeout(() => {
        this.chain = this.chain.then(() => this.start(item));
      }, retryAt + LIMIT_RETRY_SLACK_MS - now),
    };
    item.timer.unref?.();
    this.items.add(item);
    this.o.log?.(`[shadow-core] a request of device '${device}' waits for the usage limit reset (${this.items.size} waiting)`);
    return true;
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
    await Promise.all(left.map((item) => this.notice(item.req, undefined, LIMIT_RETRY_NOTICE.shutdown)));
  }

  private remove(item: Waiting): void {
    this.items.delete(item);
    clearTimeout(item.timer);
    item.abort.abort();
  }

  private async start(item: Waiting): Promise<void> {
    if (!this.items.has(item)) return;
    item.running = true;
    let answer: string | undefined;
    let why: string = LIMIT_RETRY_NOTICE.failed;
    if (Date.now() > item.req.retryAt + LIMIT_RETRY_SLACK_MS + LIMIT_RETRY_LATE_MS) {
      why = LIMIT_RETRY_NOTICE.late;
    } else {
      const limit = setTimeout(() => item.abort.abort(), LIMIT_RETRY_RUN_MS);
      limit.unref?.();
      try {
        answer = await this.o.run(item.req, item.abort.signal);
      } catch (err) {
        this.o.log?.(`[shadow-core] delayed request failed: ${(err as Error)?.name ?? "error"}`);
      } finally {
        clearTimeout(limit);
      }
    }
    if (!this.items.delete(item)) return; // cancelled or reported meanwhile
    await this.notice(item.req, answer?.trim() || undefined, why);
  }

  /** Never rejects; no text of the request or the answer is logged. */
  private async notice(req: LimitRetryRequest, answer: string | undefined, why: string): Promise<void> {
    const question = `Sorun: “${clip(req.text.trim(), QUESTION_CHARS, "…")}”`;
    const body = answer === undefined ? why : clip(answer, ANSWER_CHARS, LIMIT_RETRY_NOTICE.cut);
    try {
      const r = await this.o.raise({
        source: LIMIT_RETRY_NOTICE.source,
        urgency: "normal",
        title: answer === undefined ? LIMIT_RETRY_NOTICE.failedTitle : LIMIT_RETRY_NOTICE.answerTitle,
        body: `${question}\n${body}`,
      });
      if (!r.ok) this.o.log?.("[shadow-core] delayed request notice not stored");
    } catch (err) {
      this.o.log?.(`[shadow-core] delayed request notice failed: ${(err as Error)?.name ?? "error"}`);
    }
  }
}

/** Never half of a surrogate pair at the cut. */
function clip(text: string, max: number, tail: string): string {
  return text.length > max ? text.slice(0, max).replace(/[\uD800-\uDBFF]$/u, "") + tail : text;
}
