/**
 * Backup notification producer (docs/09 (a), T7.w.11.2).
 *
 * Reads the status file `backup-data.ps1` writes to
 * `<data dir>/backup/status.json`:
 *   {version: 1, runId, startedAt, finishedAt?, result: running|ok|failed,
 *    stage?: setup|archive|upload|prune, lastSuccessAt}   (ISO 8601 UTC,
 *    lastSuccessAt null until the first success)
 * (the Pi's `shadow-backup.sh` the same, plus `warnings`, below) once per interval (default 60 s; `stat` first, the file is parsed again only
 * when its mtime or size changed) and keeps keyed items of source `backup`:
 *
 * - `backup:failed` (normal): `result: failed`, or `running` for longer than
 *   2 h 15 min (the task's 2 h limit + margin: "takıldı"). Each new failed
 *   `runId` re-raises it with `renotify` (one unread reminder per failed run);
 *   the same run never renotifies (a stuck run that later reads `failed` only
 *   updates the text).
 * - `backup:stale` (normal, "Yedek alınmadı"): the last success is older than
 *   26 h and no failure explains it (a failure resolves it: `backup:failed`
 *   says more).
 * - No successful backup for more than 72 h: the open item is re-raised as
 *   **urgent** with `renotify` (spoken once by NotificationCenter); it is
 *   raised again only when its run or content changes, never every interval.
 * - `result: ok` resolves `backup:failed`; `backup:stale` resolves once the
 *   last success is recent again (a fresh `ok` always is).
 * - A run in progress (`running`, not stuck) changes nothing: the open items
 *   wait for its result.
 * - A text-only update of an open item (same run, no escalation) is written
 *   only while the item still exists (`onlyIfExists`, T20.2): an item the user
 *   deleted ("Gördüm") is not recreated by it. A new failed run or the urgent
 *   escalation raises it again as before.
 * - No file = backup not set up = no notification (open items are resolved).
 *   Logged once (info, with the path) each time the file is found missing, so
 *   a script that resolves another data folder (T20.3, docs/05 "Data folder")
 *   can be told from "not set up" by comparing with backup.log.
 *   An unreadable or invalid file is logged once (until a valid read) and
 *   changes nothing.
 *
 * Reference for "no success for N hours" when `lastSuccessAt` is null (no run
 * ever succeeded): the earliest known start of a failing setup, i.e. the
 * earliest `startedAt` seen since the Core started, or the `createdAt` of an
 * open backup item adopted at startup (it persists across restarts). Default
 * decision, awaiting the user's approval (docs/09).
 *
 * Startup reconcile: before the first evaluation the existing `backup` items
 * are read from the store and adopted as raised, so recovery resolves them and
 * an unchanged condition is not raised again. An adopted `backup:failed` item
 * is treated as a new failure (renotify) only when the status run ended after
 * the item was last updated. Keys the user suppressed ("Tekrar gösterme",
 * T7.w.11.7) are adopted as open too, so a condition that ended while the
 * Core was down still resolves them (which clears the suppression); a raise
 * answered `suppressed` also counts as open. Only an unreadable inbox blocks
 * the rounds; an unreadable suppression list is logged once and re-read every
 * round (its keys are adopted once it can be read), the rounds run meanwhile.
 *
 * Warnings (T19.8): `warnings: [codes]` of a finished run (`shadow-backup.sh`; the PC script writes
 * none) is a third item, `backup:warning` (normal), one sentence per code (BACKUP_WARNINGS_TR).
 * - Raised (`renotify`) only when the set of codes differs from the set last told, also over an
 *   item the user deleted; the same set is never told twice, whatever the order or the run.
 * - `ok` decides the set: no codes, or no `warnings` field (an older script), resolves the item.
 * - `failed`: the run may have stopped before it could look, so nothing is taken away; codes not
 *   told yet are added. `backup:failed` stays the main message and is raised first.
 * - `running` (stuck or not) and a `warnings` that is not a list change nothing.
 * - The set last told is kept in `<state dir>/notifications/backup-warnings.json` (codes only), so a
 *   Core restart repeats nothing, not even an item the user deleted. An open item says it better
 *   than the file (its sentences are read back), so a failed write repeats nothing either.
 *   Written one round after the raise (or at close): the inbox reaches the disk with a delay, and
 *   a crash in between must not leave "told" without the item.
 * - "Tekrar gösterme" covers the codes known then: a code that comes on top ends it.
 * - Unknown codes and entries of another type all count as one code, `unknown`, with a fixed
 *   sentence: nothing of the file reaches a text.
 *
 * Texts are Turkish; they never hold remote names, paths or error text (the
 * script does not write the error either, only the stage).
 */
import { stat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { readJsonOrQuarantine, writeFileAtomic } from "./atomic-file.js";
import type { NotificationItem, NotificationUrgency, RaiseInput, RaiseResult } from "./notifications.js";
import type { Logger } from "./session.js";

export const BACKUP_SOURCE = "backup";
export const BACKUP_KEY_FAILED = "backup:failed";
export const BACKUP_KEY_STALE = "backup:stale";
export const BACKUP_KEY_WARNING = "backup:warning";
/** In the notifications folder of the state dir: the warning codes last told. */
export const BACKUP_WARNINGS_FILE = "backup-warnings.json";
export const BACKUP_STATUS_DIR = "backup";
export const BACKUP_STATUS_FILE = "status.json";

export const DEFAULT_BACKUP_INTERVAL_MS = 60_000;
const HOUR = 3_600_000;
/** Task limit (2 h) + 15 min margin: a `running` status older than this is stuck. */
export const BACKUP_STUCK_MS = 2 * HOUR + 15 * 60_000;
/** Daily run + 2 h: no success for longer than this → `backup:stale`. */
export const BACKUP_STALE_MS = 26 * HOUR;
/** No success for longer than this → the open item becomes urgent. */
export const BACKUP_URGENT_MS = 72 * HOUR;

/** A larger status file is invalid: the scripts write a few hundred bytes. */
export const BACKUP_STATUS_MAX_BYTES = 256 * 1024;

const UNKNOWN_WARNING = "unknown";
/**
 * One sentence per code of `WARNING_CODES` in deploy/linux/shadow-backup.sh, in the order they are
 * shown. A Map: a code from the file must not find a property of Object.
 */
export const BACKUP_WARNINGS_TR: ReadonlyMap<string, string> = new Map([
  [
    "rclone_deprecation",
    "rclone, kullandığın bir ayarın ya da ortak Google Drive kimliğinin (client_id) kaldırılacağını bildirdi; değiştirilmezse yedekleme ileride durabilir.",
  ],
  ["undecryptable_remote", "Uzak yedek klasöründe şu anki şifrelerle açılamayan dosyalar var."],
  ["daily_not_plain", "Günlük özetler yedeğe girmedi: özet klasörü düz bir klasör değil (bağlantı olabilir)."],
  ["daily_bad_setting", "Günlük özetler yedeğe girmedi: vault ya da asistan klasörü ayarı geçersiz."],
  [UNKNOWN_WARNING, "Yedekleme, bu Core sürümünün tanımadığı bir uyarı verdi."],
]);

/** `<data dir>/backup/status.json`, the file backup-data.ps1 writes. */
export function backupStatusPath(dataDir: string): string {
  return join(dataDir, BACKUP_STATUS_DIR, BACKUP_STATUS_FILE);
}

/** What the producer needs from NotificationCenter (raise / resolve) and the store (startup adoption). */
export interface BackupNotificationPort {
  raise(input: RaiseInput): Promise<RaiseResult>;
  /** Rejects when the inbox cannot be read; the producer retries on the next round. */
  resolve(source: string, key: string): Promise<boolean>;
  /** Every item (any source); rejects when the inbox cannot be read. */
  list(): Promise<ReadonlyArray<Pick<NotificationItem, "source" | "key" | "urgency" | "title" | "body" | "createdAt" | "updatedAt">>>;
  /** Suppressed keys (NotificationCenter.suppressed, T7.w.11.7); absent = none. Rejects when unreadable (re-read every round). */
  suppressed?(): Promise<ReadonlyArray<{ source: string; key: string }>>;
}

export interface BackupProducerOptions {
  /** Full path of the status file (`backupStatusPath(cfg.dataDir)`). */
  statusFile: string;
  notifications: BackupNotificationPort;
  logger: Logger;
  /** Where the warning codes last told are kept (BACKUP_WARNINGS_FILE); absent = in memory only. */
  warningsFile?: string;
  now?: () => number;
  intervalMs?: number;
}

export type BackupResult = "running" | "ok" | "failed";

/** A valid status file, timestamps as epoch ms. */
export interface BackupStatus {
  runId: string;
  startedAt: number;
  finishedAt: number | undefined;
  result: BackupResult;
  stage: string | undefined;
  lastSuccessAt: number | null;
  /** Known codes (see BACKUP_WARNINGS_TR), each once, in its order; undefined without the field, "invalid" when it is not a list. */
  warnings: readonly string[] | "invalid" | undefined;
}

/** The set of codes in a list from a file; anything not known becomes `unknown`. */
function warningCodes(list: readonly unknown[]): string[] {
  const seen = new Set<unknown>(list.map((c) => (typeof c === "string" && BACKUP_WARNINGS_TR.has(c) ? c : UNKNOWN_WARNING)));
  return [...BACKUP_WARNINGS_TR.keys()].filter((c) => seen.has(c));
}

const sameCodes = (a: readonly string[], b: readonly string[]) => a.join() === b.join();

/** Parses the status file text; undefined when it is not valid JSON of the version 1 shape. */
export function parseBackupStatus(text: string): BackupStatus | undefined {
  let raw: unknown;
  try {
    // PowerShell may write a UTF-8 BOM; JSON.parse does not accept it.
    raw = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch {
    return undefined;
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  if (o.version !== 1) return undefined;
  if (typeof o.runId !== "string" || o.runId === "") return undefined;
  if (o.result !== "running" && o.result !== "ok" && o.result !== "failed") return undefined;
  const startedAt = time(o.startedAt);
  if (startedAt === undefined) return undefined;
  let finishedAt: number | undefined;
  if (o.finishedAt !== undefined && o.finishedAt !== null) {
    finishedAt = time(o.finishedAt);
    if (finishedAt === undefined) return undefined;
  }
  let lastSuccessAt: number | null = null;
  if (o.lastSuccessAt !== undefined && o.lastSuccessAt !== null) {
    const t = time(o.lastSuccessAt);
    if (t === undefined) return undefined;
    lastSuccessAt = t;
  }
  // An `ok` run is itself a success (the script writes lastSuccessAt = finishedAt).
  if (o.result === "ok" && lastSuccessAt === null) lastSuccessAt = finishedAt ?? startedAt;
  const stage = typeof o.stage === "string" && o.stage !== "" ? o.stage : undefined;
  // A bad list never makes the file invalid: the result matters more.
  const warnings = o.warnings === undefined ? undefined : Array.isArray(o.warnings) ? warningCodes(o.warnings) : "invalid";
  return { runId: o.runId, startedAt, finishedAt, result: o.result, stage, lastSuccessAt, warnings };
}

function time(v: unknown): number | undefined {
  if (typeof v !== "string" || v === "") return undefined;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : undefined;
}

const STAGE_TR: Record<string, string> = {
  setup: "hazırlık",
  archive: "arşivleme",
  upload: "yükleme",
  prune: "eski yedekleri temizleme",
};

const URGENT_NOTE = "3 günden uzun süredir başarılı yedek yok.";
/** The same at the end of a spoken sentence. */
const URGENT_SPOKEN = ", 3 günden uzun süredir başarılı yedek yok";
const LOG_NOTE = "Ayrıntı yedekleme günlüğünde.";
const WARNING_TITLE = "Yedekleme uyarısı";

/** What one key should show now. */
interface Desired {
  urgency: NotificationUrgency;
  title: string;
  body: string;
  /** Said instead of title + body (docs/19 D15); follows from the other texts, so it needs no comparison. */
  spoken: string;
  /** The run behind a `backup:failed` item; undefined for `backup:stale`. */
  runId: string | undefined;
  /** When the condition arose (adopted-item comparison). */
  at: number;
}

/** What the producer believes the inbox shows for one key. */
interface Open {
  urgency: NotificationUrgency;
  title: string;
  body: string;
  /** Undefined for an adopted item (the run is not stored in the inbox). */
  runId: string | undefined;
  /** Adopted items only: their `updatedAt` (ms). */
  updatedAt: number | undefined;
}

/** `hold`: change nothing for this key; `none`: the key should not exist. */
type Want = Desired | "none" | "hold";

interface Cached {
  mtimeMs: number;
  size: number;
  status: BackupStatus | undefined;
}

export class BackupProducer {
  private readonly now: () => number;
  private readonly intervalMs: number;
  private readonly open = new Map<string, Open>();
  private adopted = false;
  /** Earliest known start of a never-succeeded setup (see the module comment). */
  private firstNoSuccess: number | undefined;
  private cached: Cached | undefined;
  /** An invalid / unreadable file was logged; cleared by a valid read or a missing file. */
  private loggedBad = false;
  /** The missing file was logged; cleared once the file exists again. */
  private loggedMissing = false;
  private loggedAdoptFailure = false;
  /** The suppressed keys were read and adopted (T7.w.11.7); until then re-read every round. */
  private suppressedAdopted = false;
  private loggedSuppressedFailure = false;
  /** The warning codes last told, in canonical order; undefined = nothing known (no state file, no item). */
  private toldWarnings: readonly string[] | undefined;
  /** An item or a suppression of `backup:warning` may exist: its end must be resolved. */
  private warningOpen = false;
  /** `toldWarnings` is not in the state file yet; written again every round until it is. */
  private warningsUnsaved = false;
  private loggedWarningsUnsaved = false;
  private running: Promise<void> | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private started = false;
  private closed = false;

  constructor(private readonly o: BackupProducerOptions) {
    this.now = o.now ?? Date.now;
    const ms = o.intervalMs ?? DEFAULT_BACKUP_INTERVAL_MS;
    this.intervalMs = Number.isFinite(ms) && ms > 0 ? ms : DEFAULT_BACKUP_INTERVAL_MS;
  }

  /** Runs the first round now and then one round per interval. */
  start(): void {
    if (this.started || this.closed) return;
    this.started = true;
    void this.checkNow();
  }

  /** Runs a round now; joins the running one instead of starting a second. Never rejects. */
  checkNow(): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (this.running) return this.running;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.running = this.round()
      .catch((err: unknown) => this.o.logger.warn(`[shadow-core] backup producer: round failed (${(err as Error)?.name ?? "error"})`))
      .finally(() => {
        this.running = null;
        this.schedule();
      });
    return this.running;
  }

  /** Stops the timer and waits for the running round. */
  async close(): Promise<void> {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await this.running;
    if (this.warningsUnsaved) await this.saveWarnings();
  }

  private schedule(): void {
    if (this.closed || !this.started || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.checkNow();
    }, this.intervalMs);
    // The HTTP server keeps the process alive; the producer alone must not.
    this.timer.unref?.();
  }

  private async round(): Promise<void> {
    if (!this.adopted && !(await this.adopt())) return;
    if (!this.suppressedAdopted) await this.adoptSuppressed();
    const read = await this.read();
    if (read === "bad") return; // logged once; the open items stay as they are
    if (read === "missing") {
      await this.apply(BACKUP_KEY_FAILED, "none");
      await this.apply(BACKUP_KEY_STALE, "none");
      await this.applyWarnings([]);
      return;
    }
    const { failed, stale } = this.evaluate(read, this.now());
    await this.apply(BACKUP_KEY_FAILED, failed);
    await this.apply(BACKUP_KEY_STALE, stale);
    await this.applyWarnings(this.wantedWarnings(read));
  }

  /** The codes that should be shown after this status; undefined = change nothing. */
  private wantedWarnings(s: BackupStatus): readonly string[] | undefined {
    if (s.result === "running" || s.warnings === "invalid") return undefined;
    if (s.result === "ok") return s.warnings ?? [];
    // failed: only additions.
    if (!s.warnings?.length) return undefined;
    return warningCodes([...(this.toldWarnings ?? []), ...s.warnings]);
  }

  /** Brings `backup:warning` to `codes`; a failed store call leaves the state as it was (retried next round). */
  private async applyWarnings(codes: readonly string[] | undefined): Promise<void> {
    // First the set of an earlier round: its item is on disk by now (see the module comment).
    if (this.warningsUnsaved) await this.saveWarnings();
    if (codes !== undefined) await this.showWarnings(codes);
  }

  private async showWarnings(codes: readonly string[]): Promise<void> {
    if (codes.length === 0) {
      if (this.warningOpen) {
        try {
          await this.o.notifications.resolve(BACKUP_SOURCE, BACKUP_KEY_WARNING);
        } catch {
          return; // inbox unreadable: retried next round
        }
        this.warningOpen = false;
        this.o.logger.info(`[shadow-core] backup producer: ${BACKUP_KEY_WARNING} resolved`);
      }
      this.told(codes);
      return;
    }
    if (this.toldWarnings && sameCodes(this.toldWarnings, codes)) return;
    const told = this.toldWarnings;
    const input: RaiseInput = {
      source: BACKUP_SOURCE,
      key: BACKUP_KEY_WARNING,
      urgency: "normal",
      title: WARNING_TITLE,
      body: [...codes.map((c) => BACKUP_WARNINGS_TR.get(c)), LOG_NOTE].join(" "),
      spoken: codes.length === 1 ? "Yedekleme bir uyarı verdi." : `Yedekleme ${codes.length} uyarı verdi.`,
      renotify: true,
    };
    let r = await this.o.notifications.raise(input);
    if (!r.ok && r.reason === "suppressed" && told && codes.some((c) => !told.includes(c))) {
      // The user silenced the codes told so far, not this new one.
      try {
        await this.o.notifications.resolve(BACKUP_SOURCE, BACKUP_KEY_WARNING);
      } catch {
        return; // retried next round
      }
      r = await this.o.notifications.raise(input);
    }
    if (!r.ok && r.reason !== "suppressed") {
      if (r.reason !== "unavailable") this.o.logger.warn(`[shadow-core] backup producer: ${BACKUP_KEY_WARNING} raise refused (${r.reason})`);
      return;
    }
    this.warningOpen = true;
    this.told(codes);
    this.o.logger.info(`[shadow-core] backup producer: ${BACKUP_KEY_WARNING} ${r.ok ? "raised" : "suppressed by the user"} (${codes.join(", ")})`);
  }

  private told(codes: readonly string[]): void {
    // No state file yet and nothing to tell (the PC, an older script): none is made.
    if (this.toldWarnings ? !sameCodes(this.toldWarnings, codes) : codes.length > 0) this.warningsUnsaved = true;
    this.toldWarnings = codes;
  }

  private async saveWarnings(): Promise<void> {
    if (!this.o.warningsFile) return;
    try {
      await writeFileAtomic(this.o.warningsFile, `${JSON.stringify({ version: 1, codes: this.toldWarnings ?? [] })}\n`);
      this.warningsUnsaved = false;
      this.loggedWarningsUnsaved = false;
    } catch {
      if (this.loggedWarningsUnsaved) return;
      this.loggedWarningsUnsaved = true;
      this.o.logger.warn(`[shadow-core] backup producer: ${BACKUP_WARNINGS_FILE} not written; retried every round`);
    }
  }

  /** The codes told before this start; undefined when there is no usable file. */
  private async loadWarnings(): Promise<readonly string[] | undefined> {
    if (!this.o.warningsFile) return undefined;
    const drop = () => this.o.logger.warn(`[shadow-core] backup producer: ${BACKUP_WARNINGS_FILE} unusable; the open item decides what was told`);
    try {
      return await readJsonOrQuarantine(
        this.o.warningsFile,
        (v) => {
          const o = v as { version?: unknown; codes?: unknown } | null;
          return o?.version === 1 && Array.isArray(o.codes) ? warningCodes(o.codes) : undefined;
        },
        { onQuarantine: drop },
      );
    } catch {
      drop();
      return undefined;
    }
  }

  /** Startup reconcile: the store's `backup` items count as raised. False when the inbox could not be read (retried next round). */
  private async adopt(): Promise<boolean> {
    let items: Awaited<ReturnType<BackupNotificationPort["list"]>>;
    try {
      items = await this.o.notifications.list();
    } catch {
      if (!this.loggedAdoptFailure) {
        this.loggedAdoptFailure = true;
        this.o.logger.warn("[shadow-core] backup producer: notifications unreadable; startup reconcile retried next round");
      }
      return false;
    }
    let inItem: string[] | undefined;
    for (const item of items) {
      if (item.source !== BACKUP_SOURCE) continue;
      if (item.key === BACKUP_KEY_WARNING) {
        this.warningOpen = true;
        inItem = [...BACKUP_WARNINGS_TR].filter(([, text]) => item.body.includes(text)).map(([code]) => code);
        continue;
      }
      if (item.key !== BACKUP_KEY_FAILED && item.key !== BACKUP_KEY_STALE) continue;
      const updatedAt = Date.parse(item.updatedAt);
      this.open.set(item.key, {
        urgency: item.urgency,
        title: item.title,
        body: item.body,
        runId: undefined,
        updatedAt: Number.isFinite(updatedAt) ? updatedAt : 0,
      });
      const createdAt = Date.parse(item.createdAt);
      if (Number.isFinite(createdAt)) this.firstNoSuccess = min(this.firstNoSuccess, createdAt);
    }
    const saved = await this.loadWarnings();
    this.toldWarnings = inItem?.length ? inItem : saved;
    this.warningsUnsaved = this.toldWarnings !== undefined && !(saved && sameCodes(saved, this.toldWarnings));
    this.adopted = true;
    return true;
  }

  /**
   * Suppressed keys (T7.w.11.7): open with no known text, so this round either resolves them or
   * raises (answered `suppressed`, nothing shown) and records the current text. An unreadable
   * suppression list does not stop the rounds (a raise is then not treated as suppressed): logged
   * once and re-read next round.
   */
  private async adoptSuppressed(): Promise<void> {
    let suppressed: Awaited<ReturnType<NonNullable<BackupNotificationPort["suppressed"]>>>;
    try {
      suppressed = (await this.o.notifications.suppressed?.()) ?? [];
    } catch {
      if (!this.loggedSuppressedFailure) {
        this.loggedSuppressedFailure = true;
        this.o.logger.warn("[shadow-core] backup producer: suppression list (suppressed.json) unreadable; re-read next round");
      }
      return;
    }
    for (const s of suppressed) {
      if (s.source === BACKUP_SOURCE && s.key === BACKUP_KEY_WARNING) this.warningOpen = true;
      if (s.source !== BACKUP_SOURCE || (s.key !== BACKUP_KEY_FAILED && s.key !== BACKUP_KEY_STALE) || this.open.has(s.key)) continue;
      this.open.set(s.key, { urgency: "normal", title: "", body: "", runId: undefined, updatedAt: 0 });
    }
    this.suppressedAdopted = true;
  }

  /** The current status, "missing" (no file) or "bad" (unreadable / invalid, logged once). */
  private async read(): Promise<BackupStatus | "missing" | "bad"> {
    let mtimeMs: number;
    let size: number;
    try {
      const st = await stat(this.o.statusFile);
      if (!st.isFile()) return this.bad("not a file");
      mtimeMs = st.mtimeMs;
      size = st.size;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return this.missing();
      return this.bad("unreadable");
    }
    this.loggedMissing = false;
    const c = this.cached;
    if (size > BACKUP_STATUS_MAX_BYTES) return this.bad("too large");
    if (!c || c.mtimeMs !== mtimeMs || c.size !== size) {
      let text: string;
      try {
        text = await readFile(this.o.statusFile, "utf8");
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return this.missing();
        return this.bad("unreadable");
      }
      this.cached = { mtimeMs, size, status: parseBackupStatus(text) };
    }
    const status = this.cached?.status;
    if (!status) return this.bad("invalid");
    this.loggedBad = false;
    return status;
  }

  private missing(): "missing" {
    this.cached = undefined;
    this.loggedBad = false;
    if (!this.loggedMissing) {
      this.loggedMissing = true;
      this.o.logger.info(
        `[shadow-core] backup producer: no status file at ${this.o.statusFile}; no backup notifications until it appears ` +
          `(backups not set up, or backup-data.ps1 resolves another data folder: compare the "data folder" line in backup.log, docs/05 "Data folder")`,
      );
    }
    return "missing";
  }

  private bad(why: "invalid" | "unreadable" | "not a file" | "too large"): "bad" {
    if (!this.loggedBad) {
      this.loggedBad = true;
      this.o.logger.warn(`[shadow-core] backup producer: status file ${why}; ignored until it changes`);
    }
    return "bad";
  }

  /** The rules of docs/09 (a) for one status at `now`. */
  private evaluate(s: BackupStatus, now: number): { failed: Want; stale: Want } {
    if (s.lastSuccessAt === null) this.firstNoSuccess = min(this.firstNoSuccess, s.startedAt);
    else this.firstNoSuccess = undefined;
    const ref = s.lastSuccessAt ?? this.firstNoSuccess;
    const urgent = ref !== undefined && now - ref > BACKUP_URGENT_MS;
    const urgency: NotificationUrgency = urgent ? "urgent" : "normal";

    if (s.result === "failed") {
      const where = s.stage ? STAGE_TR[s.stage] : undefined;
      const lead = where ? `Yedekleme ${where} aşamasında başarısız oldu.` : "Son yedekleme başarısız oldu.";
      return {
        failed: {
          urgency,
          title: "Yedekleme başarısız",
          body: [lead, urgent ? URGENT_NOTE : "", LOG_NOTE].filter(Boolean).join(" "),
          spoken: `Yedekleme başarısız oldu${urgent ? URGENT_SPOKEN : ""}.`,
          runId: s.runId,
          at: s.finishedAt ?? s.startedAt,
        },
        // A failure explains the missing backup: the failed item says more.
        stale: "none",
      };
    }
    if (s.result === "running") {
      if (now - s.startedAt <= BACKUP_STUCK_MS) return { failed: "hold", stale: "hold" };
      return {
        failed: {
          urgency,
          title: "Yedekleme takıldı",
          body: ["Yedekleme 2 saat 15 dakikadır bitmedi; görev durdurulmuş ya da takılmış olabilir.", urgent ? URGENT_NOTE : "", LOG_NOTE]
            .filter(Boolean)
            .join(" "),
          spoken: `Yedekleme takıldı${urgent ? URGENT_SPOKEN : ""}.`,
          runId: s.runId,
          at: s.startedAt + BACKUP_STUCK_MS,
        },
        stale: "none",
      };
    }
    // ok: the last run succeeded; stale only if that success is old (PC off since).
    const last = s.lastSuccessAt ?? s.finishedAt ?? s.startedAt;
    if (now - last <= BACKUP_STALE_MS) return { failed: "none", stale: "none" };
    return {
      failed: "none",
      stale: {
        urgency,
        title: "Yedek alınmadı",
        body: [
          urgent ? URGENT_NOTE : "Son başarılı yedek 26 saatten eski.",
          "Zamanlanmış yedekleme görevi çalışmamış olabilir (bilgisayar kapalı mıydı?).",
        ].join(" "),
        spoken: urgent ? URGENT_NOTE : "Son başarılı yedek 26 saatten eski.",
        runId: undefined,
        at: last + BACKUP_STALE_MS,
      },
    };
  }

  /** Brings one key to `want`; a failed store call leaves the state as it was (retried next round). */
  private async apply(key: string, want: Want): Promise<void> {
    if (want === "hold") return;
    const cur = this.open.get(key);
    if (want === "none") {
      if (!cur) return;
      try {
        await this.o.notifications.resolve(BACKUP_SOURCE, key);
      } catch {
        return; // inbox unreadable: still open, retried next round
      }
      this.open.delete(key);
      this.o.logger.info(`[shadow-core] backup producer: ${key} resolved`);
      return;
    }
    let renotify: boolean;
    let update = false;
    if (!cur) {
      renotify = true;
    } else {
      const newRun =
        want.runId !== undefined &&
        (cur.runId !== undefined ? cur.runId !== want.runId : cur.updatedAt !== undefined && want.at > cur.updatedAt);
      const escalated = want.urgency === "urgent" && cur.urgency !== "urgent";
      renotify = newRun || escalated;
      const changed = cur.urgency !== want.urgency || cur.title !== want.title || cur.body !== want.body;
      if (!renotify && !changed) {
        cur.runId = want.runId; // an adopted item now belongs to this run
        cur.updatedAt = undefined;
        return;
      }
      // A text update (same run, same urgency): only while the item still exists, checked by the
      // store in the same step as the write (T20.2). A new failed run or the urgent escalation
      // raises as before, also over an item the user deleted.
      update = !renotify;
    }
    const r = await this.o.notifications.raise({
      source: BACKUP_SOURCE,
      key,
      urgency: want.urgency,
      title: want.title,
      body: want.body,
      spoken: want.spoken,
      renotify,
      ...(update ? { onlyIfExists: true } : {}),
    });
    if (!r.ok && r.reason === "missing") {
      // Deleted by the user ("Gördüm"): the key stays open (its end resolves it) with the new text,
      // so the same text is not tried again; a new run or the escalation raises it again.
      this.open.set(key, { urgency: want.urgency, title: want.title, body: want.body, runId: want.runId, updatedAt: undefined });
      this.o.logger.info(`[shadow-core] backup producer: ${key} deleted by the user; not updated until it resolves`);
      return;
    }
    if (!r.ok && r.reason !== "suppressed") {
      if (r.reason !== "unavailable") this.o.logger.warn(`[shadow-core] backup producer: ${key} raise refused (${r.reason})`);
      return;
    }
    // Suppressed ("Tekrar gösterme"): nothing shown, but the key is open, so its recovery resolves it.
    this.open.set(key, { urgency: want.urgency, title: want.title, body: want.body, runId: want.runId, updatedAt: undefined });
    if (!r.ok) {
      this.o.logger.info(`[shadow-core] backup producer: ${key} suppressed by the user; not shown until it resolves`);
      return;
    }
    this.o.logger.info(`[shadow-core] backup producer: ${key} raised (${want.urgency}${renotify ? ", renotify" : ""})`);
  }
}

function min(a: number | undefined, b: number): number {
  return a === undefined ? b : Math.min(a, b);
}
