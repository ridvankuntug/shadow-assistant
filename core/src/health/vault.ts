/**
 * The vault notes of the health data (docs/21 D8): `Assistant/health/<YYYY-MM>.md`, one line per day, written
 * through the vault sync's gate and committed by it. Only numbers and the Core's own words: no medical type, no
 * coordinates, no text of another app.
 *
 * - Once a day after 10:00 Europe/Istanbul, the months that changed (`HealthStore.vaultWork`), days before today
 *   only; right after "geçmişi sil" at once.
 * - A month stays marked until its note is in place, so a failed write, a stop half way or a Core without the
 *   vault sync loses nothing. This month always stays marked: its later days still need their lines.
 * - Log lines: file names (months), counts and the reason of a refusal.
 */
import { GENERATED } from "../assistant-content.js";
import type { ProducerTimers } from "../service-producer.js";
import type { Logger } from "../session.js";
import { AreaWriteError } from "../vault-area.js";
import { localDay } from "./days.js";
import { dayText, inVault } from "./names.js";
import type { HealthStore } from "./store.js";
import { HEALTH_TYPES } from "./types.js";

export const HEALTH_VAULT_CHECK_MS = 5 * 60_000;
/** After a failed run; each one reads every marked month again. */
const RETRY_MS = 30 * 60_000;
const TEN_HOURS_MS = 10 * 3_600_000;

export interface HealthVaultOptions {
  store: Pick<HealthStore, "available" | "days" | "vaultWork" | "vaultDone">;
  sink: { writeIfChanged(rel: string, content: string): Promise<{ changed: boolean }> };
  logger: Logger;
  now?: () => number;
  timers?: ProducerTimers;
}

/** The note of `month` (`YYYY-MM`) with the days before `today`. */
export async function renderMonth(store: Pick<HealthStore, "days">, month: string, today: string): Promise<string> {
  const lines = new Map<string, string[]>();
  for (const type of HEALTH_TYPES) {
    if (!inVault(type)) continue;
    for (const [day, summary] of await store.days(type.id, `${month}-01`, `${month}-31`)) {
      const text = day < today ? dayText(type, summary) : undefined;
      if (text === undefined) continue;
      const parts = lines.get(day);
      if (parts) parts.push(text);
      else lines.set(day, [text]);
    }
  }
  const days = [...lines].sort(([a], [b]) => (a < b ? -1 : 1)).map(([day, parts]) => `- ${[`${day.slice(8)}.${day.slice(5, 7)}`, ...parts].join(" · ")}`);
  return `${[`# Sağlık ${month}`, "", GENERATED, "", ...(days.length > 0 ? days : ["Bu ay için kayıt yok."])].join("\n")}\n`;
}

export class HealthVault {
  private readonly now: () => number;
  private readonly timers: ProducerTimers;
  private timer: unknown;
  private closed = false;
  private retryAt = 0;
  /** Said once each, until a run went well. */
  private readonly errors = new Set<string>();
  private chain: Promise<void> = Promise.resolve();

  constructor(private readonly o: HealthVaultOptions) {
    this.now = o.now ?? Date.now;
    this.timers = o.timers ?? {
      set: (fn, ms) => setTimeout(fn, ms).unref(),
      clear: (h) => clearTimeout(h as NodeJS.Timeout),
    };
  }

  start(): void {
    if (this.closed || this.timer !== undefined) return;
    this.timer = this.timers.set(() => {
      this.timer = undefined;
      void this.run().finally(() => this.start());
    }, HEALTH_VAULT_CHECK_MS);
  }

  /** Stops the timer and waits at most `waitMs` for a run in progress. */
  async close(waitMs = 500): Promise<void> {
    this.closed = true;
    if (this.timer !== undefined) this.timers.clear(this.timer);
    this.timer = undefined;
    let t: NodeJS.Timeout | undefined;
    await Promise.race([this.chain, new Promise<void>((res) => (t = setTimeout(res, waitMs)))]);
    clearTimeout(t);
  }

  /** One check: writes when the daily run is due, or `atOnce` (after a delete). One after the other; never rejects. */
  run(atOnce = false): Promise<void> {
    this.chain = this.chain.then(() => this.check(atOnce)).catch((err: unknown) => this.failed("health notes", err));
    return this.chain;
  }

  private async check(atOnce: boolean): Promise<void> {
    if (this.closed || !this.o.store.available) return;
    const now = this.now();
    const today = localDay(now);
    const due = localDay(now - TEN_HOURS_MS) === today;
    if (!atOnce && (!due || now < this.retryAt)) return;
    const work = await this.o.store.vaultWork();
    if (!atOnce && work.day === today) return;

    const thisMonth = today.slice(0, 7);
    const written = new Map<string, number>();
    let changed = 0;
    let ok = true;
    for (const [month, mark] of [...work.months].sort(([a], [b]) => (a < b ? -1 : 1))) {
      // No day of it is over yet: nothing to say.
      if (month > thisMonth || today === `${month}-01`) continue;
      if (this.closed) return;
      try {
        const content = await renderMonth(this.o.store, month, today);
        if (this.closed) return;
        if ((await this.o.sink.writeIfChanged(`health/${month}.md`, content)).changed) changed++;
        if (month < thisMonth) written.set(month, mark);
      } catch (err) {
        ok = false;
        this.failed(`health/${month}.md`, err);
      }
    }
    await this.o.store.vaultDone(written, ok && due ? today : undefined);
    if (ok) this.errors.clear();
    if (changed > 0) this.o.logger.info(`[shadow-core] health notes: ${changed} month(s) written`);
  }

  private failed(what: string, err: unknown): void {
    this.retryAt = this.now() + RETRY_MS;
    // Gate refusals carry a fixed reason; other errors only their class.
    const why = `${what} not written (${err instanceof AreaWriteError ? err.message : ((err as NodeJS.ErrnoException)?.code ?? (err as Error)?.name ?? "error")})`;
    if (this.errors.has(why)) return;
    this.errors.add(why);
    this.o.logger.warn(`[shadow-core] ${why}; tried again later`);
  }
}
