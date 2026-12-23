/**
 * Daily usage threshold (T73.1, docs/04 §Daily usage threshold): near the limit the
 * router sends tier-3 requests to tier 2 for the rest of the local day.
 *
 * Measured in `costUsd` of the usage records, because that is the one number that
 * weighs models and cache reads; tokens of different models cannot be added up. It
 * is the SDK's estimate, not a bill, and a record without it (e.g. the first call
 * after a resume) counts as 0, so the sum is a lower bound.
 *
 * The sum is seeded from today's usage file, so a Core restart does not reopen tier 3.
 */
import { readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { dayStamp } from "./conversation-log.js";
import { assertDataWrite } from "./dev-writes.js";
import type { RaiseInput } from "./notifications.js";
import type { UsageRecord } from "./router.js";

/** Tier 3 closes at this share of the limit ("near the threshold"). */
export const TIER3_OFF_SHARE = 0.8;

/** In `usage/`: the day the user was last told (`YYYY-MM-DD`), so a deleted item does not come back after a restart. */
export const TOLD_FILE = "tier3-off-told";

export const BUDGET_NOTICE = { source: "usage", key: "tier3-off", title: "Günlük kullanım eşiğine yaklaşıldı" } as const;

/** The inbox (index.ts: the notification center). */
export interface BudgetNotices {
  raise(input: RaiseInput): Promise<{ ok: boolean }>;
  resolve(source: string, key: string): Promise<unknown>;
  /** Writes what is still held back to disk; false = that failed. */
  flush(): Promise<boolean>;
}

export interface DailyUsageBudgetOptions {
  /** CORE_DAILY_BUDGET_USD. */
  limitUsd: number;
  /** The folder that holds `usage/` (as given to UsageLog). */
  dataDir: string;
  now?: () => Date;
  log?: (msg: string) => void;
}

export class DailyUsageBudget {
  private readonly now: () => Date;
  private day: string;
  private spent: number;
  private notices: BudgetNotices | undefined;
  /** The state the inbox was last told; undefined = nothing yet. */
  private toldOpen: boolean | undefined;

  constructor(private readonly o: DailyUsageBudgetOptions) {
    this.now = o.now ?? (() => new Date());
    this.day = dayStamp(this.now());
    this.spent = this.readDay(this.day);
  }

  /** Today's sum so far (USD, estimate). */
  get spentUsd(): number {
    this.roll();
    return this.spent;
  }

  /** Whether tier-3 requests may use the tier-3 model now. A new local day opens it again. */
  tier3Open(): boolean {
    this.roll();
    this.tell();
    return this.isOpen();
  }

  /** One usage record, as it is appended to the usage log. */
  add(record: Pick<UsageRecord, "costUsd">): void {
    this.roll();
    const cost = record.costUsd;
    if (cost !== undefined && Number.isFinite(cost) && cost > 0) this.spent += cost;
    this.tell();
  }

  /** Connects the inbox, which is created after the usage log. Closed at startup: told only if today's notice is not out yet. */
  start(notices: BudgetNotices): void {
    this.notices = notices;
    this.roll();
    if (!this.isOpen() && this.readTold() === this.day) this.toldOpen = false;
    this.tell();
  }

  private isOpen(): boolean {
    return this.spent < this.o.limitUsd * TIER3_OFF_SHARE;
  }

  private roll(): void {
    const today = dayStamp(this.now());
    if (today === this.day) return;
    if (today < this.day) {
      // The clock was set back. Around midnight the day goes on, or its sum would be lost and the user told
      // twice. More than a day back, the clock was wrong before: what the file of today holds counts.
      const before = new Date(this.now());
      before.setDate(before.getDate() + 1);
      if (dayStamp(before) === this.day) return;
    }
    this.spent = today < this.day ? this.readDay(today) : 0;
    this.day = today;
    // At once: the first record of the new day may close tier 3 again, which is a new item.
    this.tell();
  }

  /** Tells the inbox when the state changed: one item per closed day, removed once a new day opens tier 3. */
  private tell(): void {
    const open = this.isOpen();
    if (!this.notices || open === this.toldOpen) return;
    this.toldOpen = open;
    const day = this.day;
    if (!open) this.o.log?.(`[shadow-core] daily usage threshold: tier 3 off until midnight (about $${this.spent.toFixed(2)} of $${this.o.limitUsd})`);
    const done = open
      ? this.notices.resolve(BUDGET_NOTICE.source, BUDGET_NOTICE.key)
      : this.notices
          .raise({ source: BUDGET_NOTICE.source, key: BUDGET_NOTICE.key, urgency: "normal", title: BUDGET_NOTICE.title, body: this.body(), renotify: true })
          .then(async (r) => {
            if (!r.ok) return;
            // The inbox writes a little later: a crash in between must not leave "told" without the item.
            if (await this.notices?.flush()) await this.writeTold(day);
          });
    done.catch((err: unknown) => this.o.log?.(`[shadow-core] daily usage notice failed: ${(err as Error)?.name ?? "error"}`));
  }

  private body(): string {
    const [, month, day] = this.day.split("-");
    return (
      `${day}.${month} için ayarlanan günlük eşiğin %${Math.round(TIER3_OFF_SHARE * 100)}'i doldu. ` +
      "Derin analiz ve plan istekleri gece yarısına kadar güçlü model yerine normal modelle yanıtlanacak; sonra kendiliğinden eski haline döner."
    );
  }

  private get toldFile(): string {
    return join(this.o.dataDir, "usage", TOLD_FILE);
  }

  private async writeTold(day: string): Promise<void> {
    assertDataWrite(this.toldFile);
    await mkdir(join(this.o.dataDir, "usage"), { recursive: true });
    await writeFile(this.toldFile, day, "utf8");
  }

  /** Missing or unreadable = not told: at worst the user is told again. */
  private readTold(): string | undefined {
    try {
      return readFileSync(this.toldFile, "utf8").trim();
    } catch {
      return undefined;
    }
  }

  private readDay(day: string): number {
    let text: string;
    try {
      text = readFileSync(join(this.o.dataDir, "usage", `${day}.jsonl`), "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        this.o.log?.(`[shadow-core] daily usage threshold: today's usage file could not be read (${(err as NodeJS.ErrnoException).code ?? "error"}); counting from 0`);
      }
      return 0;
    }
    let sum = 0;
    for (const line of text.split("\n")) {
      try {
        const cost = (JSON.parse(line) as { costUsd?: unknown } | null)?.costUsd;
        if (typeof cost === "number" && Number.isFinite(cost) && cost > 0) sum += cost;
      } catch {
        // an empty or half-written line
      }
    }
    return sum;
  }
}
