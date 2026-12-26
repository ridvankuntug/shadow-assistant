/**
 * "The speech containers did not stop" (T97.3, docs/09 (e)): one keyed inbox item while game mode is on and the
 * tray reports that the old speech containers on the PC could not be stopped (`pc.speechContainersLeft`,
 * docs/13 §1.6), so the user hears it on the phone too and not only in the tray's balloon.
 *
 * - `true` → raised once with `renotify`; the same failure is not told again after a lost connection, a tray restart
 *   or the user's delete. An item of an earlier run of the Core is taken over without a new alert.
 * - `false`, or game mode off → `resolve`. The next failure is a new one.
 * - Anything else (PC away, still trying, an older tray or service) says nothing: the item stays as it is.
 * - A failed store call is tried again after RETRY_MS, or at the next report.
 *
 * After a Core restart an item the user had deleted may come once more (the common rule of docs/09).
 */
import type { NotificationItem, RaiseInput, RaiseResult } from "../notifications.js";
import type { PcSnapshot, PcStateListener } from "../pc-state.js";
import type { ProducerTimers } from "../service-producer.js";
import type { Logger } from "../session.js";

export const SPEECH_CONTAINERS_NOTIFICATION = {
  source: "pc",
  key: "speech-containers",
  title: "Oyun modu: ekran kartı boşalmamış olabilir",
  body:
    "Bilgisayarda Docker'daki eski konuşma servisleri durdurulamadı; çalışıyorlarsa ekran kartını tutarlar. " +
    "Bilgisayarda Docker Desktop'ı kapat ya da oyun modunu kapatıp yeniden aç.",
} as const;
const { source: SOURCE, key: KEY } = SPEECH_CONTAINERS_NOTIFICATION;
const RETRY_MS = 60_000;

export interface SpeechContainersProducerOptions {
  state: { snapshot(): PcSnapshot; subscribe(listener: PcStateListener): () => void };
  notifications: {
    raise(input: RaiseInput): Promise<RaiseResult>;
    /** Rejects when the inbox cannot be read. */
    resolve(source: string, key: string): Promise<boolean>;
    list(): Promise<ReadonlyArray<Pick<NotificationItem, "source" | "key">>>;
  };
  logger: Pick<Logger, "info" | "warn">;
  timers?: ProducerTimers;
}

const defaultTimers: ProducerTimers = {
  set(fn, ms) {
    const t = setTimeout(fn, ms);
    t.unref?.();
    return t;
  },
  clear: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

/** Whether the containers are left; undefined = this snapshot does not say. */
export function containersLeft({ pc }: PcSnapshot): boolean | undefined {
  if (!pc) return undefined;
  return pc.gameMode ? pc.speechContainersLeft : false;
}

export class SpeechContainersProducer {
  /** The last thing the PC said; undefined before that. */
  private wanted: boolean | undefined;
  /** What the inbox was told; undefined before the first report after a start. */
  private told: boolean | undefined;
  private unsubscribe: (() => void) | undefined;
  private closed = false;
  private running: Promise<void> | undefined;
  private retry: unknown;
  private readonly timers: ProducerTimers;

  constructor(private readonly o: SpeechContainersProducerOptions) {
    this.timers = o.timers ?? defaultTimers;
  }

  start(): void {
    if (this.unsubscribe || this.closed) return;
    this.unsubscribe = this.o.state.subscribe((s) => this.report(s));
    this.report(this.o.state.snapshot());
  }

  /** Resolves when no store call is in progress (tests, shutdown). */
  async idle(): Promise<void> {
    await this.running;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.unsubscribe?.();
    this.clearRetry();
    await this.running;
  }

  private report(snapshot: PcSnapshot): void {
    const left = containersLeft(snapshot);
    if (left === undefined) return;
    this.wanted = left;
    this.kick();
  }

  private kick(): void {
    // A run in progress looks again at its end.
    if (this.closed || this.running || this.wanted === this.told) return;
    this.clearRetry();
    this.running = this.run();
  }

  /** Until the inbox matches the last report. Never rejects. */
  private async run(): Promise<void> {
    let ok = true;
    while (ok && !this.closed && this.wanted !== undefined && this.wanted !== this.told) {
      const left = this.wanted;
      ok = await (left ? this.raise() : this.resolve()).catch(() => false);
      if (ok) this.told = left;
    }
    // In the same step as the last look at `wanted`, so no report falls between the two.
    this.running = undefined;
    if (!ok && !this.closed) this.retry = this.timers.set(() => this.kick(), RETRY_MS);
  }

  /** False (or a rejection) = the store call failed. */
  private async raise(): Promise<boolean> {
    if (this.told === undefined && (await this.o.notifications.list()).some((i) => i.source === SOURCE && i.key === KEY)) return true;
    const r = await this.o.notifications.raise({ ...SPEECH_CONTAINERS_NOTIFICATION, urgency: "normal", renotify: true });
    if (r.ok) this.o.logger.info("[shadow-core] game mode: the PC's old speech containers did not stop; notification raised");
    // `suppressed`: "Tekrar gösterme", ended by the resolve.
    else if (r.reason !== "suppressed") {
      if (r.reason !== "unavailable") this.o.logger.warn(`[shadow-core] speech containers notification refused (${r.reason})`);
      return false;
    }
    return true;
  }

  private async resolve(): Promise<boolean> {
    if (await this.o.notifications.resolve(SOURCE, KEY)) this.o.logger.info("[shadow-core] speech containers notification resolved");
    return true;
  }

  private clearRetry(): void {
    if (this.retry !== undefined) this.timers.clear(this.retry);
    this.retry = undefined;
  }
}
