/**
 * The suggestions card (T76.1, docs/19 D13): one keyed inbox item while learned rules or HA urgency
 * suggestions wait for the user in the Development tab. It follows `DevelopmentTab.view()`
 * (`onView`), so it needs no poll of its own.
 *
 * - A number only: the suggestions quote what someone said, and the inbox is the same on every
 *   device in the home.
 * - A suggestion not seen before → raise with `renotify`. Fewer → the number is updated with
 *   `onlyIfExists`, so a card the user deleted stays deleted. None left → `resolve`.
 * - Which suggestions were seen is in memory only. The first look after a start compares with the
 *   number in the card that is there: only a higher one is news. A deleted card may come once
 *   more after a restart (the common rule of docs/09).
 * - While the urgency file cannot be read the view is incomplete: its items are a lower bound. They
 *   may raise the card, but never lower its number or remove it (nor a "Tekrar gösterme" of it).
 * - A failed store call is tried again after RETRY_MS, or at the next view.
 *
 * `normal`, never spoken. Not in role dev (not built) or rehearsal (not started).
 */
import type { NotificationItem, RaiseInput, RaiseResult } from "./notifications.js";
import type { DevItem } from "./protocol.js";
import type { ProducerTimers } from "./service-producer.js";
import type { Logger } from "./session.js";

export const DECISION_SOURCE = "decision";
export const SUGGESTIONS_KEY = "suggestions";
export const SUGGESTIONS_TITLE = "Onayını bekleyen öneri var";
const RETRY_MS = 60_000;

export interface DecisionProducerOptions {
  notifications: {
    raise(input: RaiseInput): Promise<RaiseResult>;
    /** Rejects when the inbox cannot be read. */
    resolve(source: string, key: string): Promise<boolean>;
    list(): Promise<ReadonlyArray<Pick<NotificationItem, "source" | "key" | "body">>>;
  };
  logger: Pick<Logger, "info" | "warn">;
  timers?: ProducerTimers;
}

/** Ids of the items that wait for a decision of the user; developer notes do not. */
export function waitingIds(items: readonly DevItem[]): string[] {
  return items
    .filter((i) => (i.type === "rule" ? i.status === "candidate" || i.status === "suspended" : i.kind === "ha_urgency"))
    .map((i) => i.itemId);
}

const bodyFor = (n: number) => `Geliştirme sayfasında kararını bekleyen ${n} öneri var.`;
/** The number in a card of an earlier run; 0 when there is none. */
const countIn = (body: string) => Number(/\d+/.exec(body)?.[0] ?? 0);

const defaultTimers: ProducerTimers = {
  set(fn, ms) {
    const t = setTimeout(fn, ms);
    t.unref?.();
    return t;
  },
  clear: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

interface Waiting {
  ids: readonly string[];
  /** False: more may wait (the urgency file cannot be read). */
  complete: boolean;
}

export class DecisionProducer {
  /** What waits now; undefined before the first view. */
  private wanted: Waiting | undefined;
  /** What the card stands for; undefined until the first look after a start. */
  private seen: ReadonlySet<string> | undefined;
  private started = false;
  private closed = false;
  private running: Promise<void> | undefined;
  private retry: unknown;
  private readonly timers: ProducerTimers;

  constructor(private readonly o: DecisionProducerOptions) {
    this.timers = o.timers ?? defaultTimers;
  }

  start(): void {
    this.started = true;
    this.kick();
  }

  /** `DevelopmentTab` `onView`. Never throws. */
  view(items: readonly DevItem[], complete = true): void {
    this.wanted = { ids: waitingIds(items), complete };
    this.kick();
  }

  /** Resolves when no store call is in progress (tests, shutdown). */
  async idle(): Promise<void> {
    await this.running;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.clearRetry();
    await this.running;
  }

  private kick(): void {
    // A run in progress looks again at its end.
    if (!this.started || this.closed || this.running || !this.wanted) return;
    this.clearRetry();
    this.running = this.run(this.wanted);
  }

  /** Until the card matches the last view. Never rejects. */
  private async run(first: Waiting): Promise<void> {
    let done: Waiting | undefined;
    let ok = true;
    for (let next = first; ok && done !== next && !this.closed; next = this.wanted ?? next) {
      ok = await this.apply(next).catch(() => false);
      done = next;
    }
    // In the same step as the last look at `wanted`, so no view falls between the two.
    this.running = undefined;
    if (!ok && !this.closed) this.retry = this.timers.set(() => this.kick(), RETRY_MS);
  }

  /** False (or a rejection) = the store call failed; `seen` is then unchanged. */
  private async apply({ ids, complete }: Waiting): Promise<boolean> {
    const next = new Set(ids);
    if (next.size === 0) {
      if (!complete) return true;
      // Also at the first look: a card or a "Tekrar gösterme" record of an earlier run ends here.
      if (this.seen?.size !== 0 && (await this.o.notifications.resolve(DECISION_SOURCE, SUGGESTIONS_KEY))) {
        this.o.logger.info("[shadow-core] suggestions card resolved");
      }
      this.seen = next;
      return true;
    }
    const news = await this.news(ids);
    // A lower bound counts only above the last number; else `seen` stays and the next complete view decides.
    if (!complete && (news !== "new" || next.size <= (this.seen?.size ?? 0))) return true;
    if (news !== "none") {
      const text = bodyFor(next.size);
      const r = await this.o.notifications.raise({
        source: DECISION_SOURCE,
        key: SUGGESTIONS_KEY,
        urgency: "normal",
        title: SUGGESTIONS_TITLE,
        body: text,
        spoken: text,
        ...(news === "new" ? { renotify: true } : { onlyIfExists: true }),
      });
      // `missing`: deleted by the user; `suppressed`: "Tekrar gösterme", ended by the resolve.
      if (!r.ok && r.reason !== "missing" && r.reason !== "suppressed") {
        if (r.reason !== "unavailable") this.o.logger.warn(`[shadow-core] suggestions card refused (${r.reason})`);
        return false;
      }
      if (r.ok) this.o.logger.info(`[shadow-core] suggestions card: ${next.size} waiting`);
    }
    this.seen = next;
    return true;
  }

  private async news(ids: readonly string[]): Promise<"new" | "fewer" | "none"> {
    const seen = this.seen;
    if (seen) return ids.some((id) => !seen.has(id)) ? "new" : ids.length < seen.size ? "fewer" : "none";
    const card = (await this.o.notifications.list()).find((i) => i.source === DECISION_SOURCE && i.key === SUGGESTIONS_KEY);
    const before = card ? countIn(card.body) : 0;
    return ids.length > before ? "new" : ids.length < before ? "fewer" : "none";
  }

  private clearRetry(): void {
    if (this.retry !== undefined) this.timers.clear(this.retry);
    this.retry = undefined;
  }
}
