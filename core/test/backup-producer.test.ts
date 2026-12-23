/**
 * T7.w.11.2: the backup notification producer (docs/09 (a)). Fixture status
 * files in a temp dir, a fake clock and a fake notification port that records
 * raise / resolve and keeps the items (for startup adoption).
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  BACKUP_KEY_FAILED,
  BACKUP_KEY_STALE,
  BACKUP_KEY_WARNING,
  BACKUP_STALE_MS,
  BACKUP_STATUS_MAX_BYTES,
  BACKUP_STUCK_MS,
  BACKUP_URGENT_MS,
  BACKUP_WARNINGS_TR,
  BackupProducer,
  backupStatusPath,
  parseBackupStatus,
  type BackupNotificationPort,
} from "../src/backup-producer.js";
import type { NotificationItem, RaiseInput, RaiseResult } from "../src/notifications.js";

const base = mkdtempSync(join(tmpdir(), "shadow-backup-producer-test-"));
after(() => rmSync(base, { recursive: true, force: true }));

const H = 3_600_000;
const T0 = Date.parse("2026-11-10T03:30:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();

type Stored = Pick<NotificationItem, "source" | "key" | "urgency" | "title" | "body" | "createdAt" | "updatedAt">;

/** Records every call; keeps keyed items like the store does. */
class FakeCenter implements BackupNotificationPort {
  readonly raises: RaiseInput[] = [];
  /** `onlyIfExists` raises that found no item (T20.2): nothing created. */
  readonly missed: RaiseInput[] = [];
  readonly resolves: string[] = [];
  readonly items = new Map<string, Stored>();
  unavailable = false;
  constructor(private readonly clock: () => number) {}
  async raise(input: RaiseInput): Promise<RaiseResult> {
    if (this.unavailable) return { ok: false, reason: "unavailable" };
    const k = `${input.source}|${input.key}`;
    const prev = this.items.get(k);
    if (input.onlyIfExists && !prev) {
      this.missed.push(input);
      return { ok: false, reason: "missing" };
    }
    this.raises.push(input);
    const stamp = iso(this.clock());
    const item = {
      source: input.source,
      key: input.key,
      urgency: input.urgency ?? "normal",
      title: input.title,
      body: input.body ?? "",
      createdAt: prev?.createdAt ?? stamp,
      updatedAt: stamp,
    };
    this.items.set(k, item);
    return { ok: true, item: { ...item, id: "n-0", readAt: null, raised: 1 } as NotificationItem, created: !prev };
  }
  async resolve(source: string, key: string): Promise<boolean> {
    if (this.unavailable) throw new Error("unavailable");
    this.resolves.push(key);
    return this.items.delete(`${source}|${key}`);
  }
  async list(): Promise<Stored[]> {
    if (this.unavailable) throw new Error("unavailable");
    return [...this.items.values()];
  }
}

let n = 0;
function setup(o: { items?: Stored[] } = {}) {
  const dataDir = join(base, `d${++n}`);
  mkdirSync(join(dataDir, "backup"), { recursive: true });
  const file = backupStatusPath(dataDir);
  let now = T0;
  const center = new FakeCenter(() => now);
  for (const i of o.items ?? []) center.items.set(`${i.source}|${i.key}`, i);
  const warns: string[] = [];
  const producer = new BackupProducer({
    statusFile: file,
    notifications: center,
    logger: { info: () => {}, warn: (m) => warns.push(m) },
    now: () => now,
  });
  let mtime = 1_000_000;
  return {
    file,
    center,
    warns,
    producer,
    set: (ms: number) => {
      now = ms;
    },
    /** Writes the status; every write gets a new mtime so the mtime check sees it. */
    write(status: Record<string, unknown> | string) {
      writeFileSync(file, typeof status === "string" ? status : JSON.stringify({ version: 1, ...status }));
      mtime += 10;
      utimesSync(file, mtime, mtime);
    },
    check: () => producer.checkNow(),
  };
}

const ok = (runId: string, at: number) => ({ runId, startedAt: iso(at - 60_000), finishedAt: iso(at), result: "ok", lastSuccessAt: iso(at) });
const failed = (runId: string, at: number, lastSuccess: number | null, stage = "upload") => ({
  runId,
  startedAt: iso(at - 60_000),
  finishedAt: iso(at),
  result: "failed",
  stage,
  lastSuccessAt: lastSuccess === null ? null : iso(lastSuccess),
});
const running = (runId: string, at: number, lastSuccess: number | null) => ({
  runId,
  startedAt: iso(at),
  result: "running",
  lastSuccessAt: lastSuccess === null ? null : iso(lastSuccess),
});

test("missing file: no notification", async () => {
  const h = setup();
  await h.check();
  h.set(T0 + 100 * H);
  await h.check();
  assert.deepEqual(h.center.raises, []);
  assert.deepEqual(h.center.resolves, []);
  assert.deepEqual(h.warns, []);
});

test("running (not stuck): nothing raised", async () => {
  const h = setup();
  h.write(running("r1", T0, T0 - 24 * H));
  h.set(T0 + BACKUP_STUCK_MS);
  await h.check();
  assert.deepEqual(h.center.raises, []);
});

test("ok: nothing raised; ok after failed resolves backup:failed", async () => {
  const h = setup();
  h.write(ok("r1", T0));
  await h.check();
  assert.deepEqual(h.center.raises, []);
  h.write(failed("r2", T0 + 24 * H, T0));
  h.set(T0 + 24 * H);
  await h.check();
  assert.equal(h.center.raises.length, 1);
  h.write(ok("r3", T0 + 48 * H));
  h.set(T0 + 48 * H);
  await h.check();
  assert.deepEqual(h.center.resolves, [BACKUP_KEY_FAILED]);
  assert.equal(h.center.items.size, 0);
});

test("failed: backup:failed normal, stage in Turkish, no error text", async () => {
  const h = setup();
  h.write(failed("r1", T0, T0 - 24 * H, "upload"));
  await h.check();
  assert.equal(h.center.raises.length, 1);
  const r = h.center.raises[0]!;
  assert.equal(r.source, "backup");
  assert.equal(r.key, BACKUP_KEY_FAILED);
  assert.equal(r.urgency, "normal");
  assert.equal(r.title, "Yedekleme başarısız");
  assert.match(r.body ?? "", /yükleme aşamasında/);
  assert.equal(r.spoken, "Yedekleme başarısız oldu.");
  // Re-reads without change raise nothing more.
  h.set(T0 + 60_000);
  await h.check();
  assert.equal(h.center.raises.length, 1);
});

test("a new failed runId re-raises with renotify; the same runId does not", async () => {
  const h = setup();
  h.write(failed("r1", T0, T0 - 24 * H));
  await h.check();
  // Next day's run starts: running holds the item.
  h.write(running("r2", T0 + 24 * H, T0 - 24 * H));
  h.set(T0 + 24 * H);
  await h.check();
  assert.equal(h.center.raises.length, 1);
  // Same runId written again (e.g. a touch): no renotify, no raise.
  h.write(failed("r1", T0, T0 - 24 * H));
  await h.check();
  assert.equal(h.center.raises.length, 1);
  h.write(failed("r2", T0 + 24 * H + 60_000, T0 - 24 * H));
  h.set(T0 + 24 * H + 60_000);
  await h.check();
  assert.equal(h.center.raises.length, 2);
  assert.equal(h.center.raises[1]!.renotify, true);
});

test("running older than 2 h 15 min: backup:failed 'takıldı'; later failed for the same run does not renotify", async () => {
  const h = setup();
  h.write(running("r1", T0, T0 - 24 * H));
  h.set(T0 + BACKUP_STUCK_MS + 1);
  await h.check();
  assert.equal(h.center.raises.length, 1);
  assert.equal(h.center.raises[0]!.key, BACKUP_KEY_FAILED);
  assert.match(h.center.raises[0]!.title, /takıldı/);
  h.write(failed("r1", T0 + BACKUP_STUCK_MS + 2 * 60_000, T0 - 24 * H, "archive"));
  h.set(T0 + BACKUP_STUCK_MS + 3 * 60_000);
  await h.check();
  assert.equal(h.center.raises.length, 2);
  assert.equal(h.center.raises[1]!.renotify, false);
  assert.match(h.center.raises[1]!.body ?? "", /arşivleme/);
  // T20.2: the text update only updates an existing item; the first raise creates.
  assert.equal(h.center.raises[0]!.onlyIfExists, undefined);
  assert.equal(h.center.raises[1]!.onlyIfExists, true);
});

test("T20.2: an item deleted before a text update is not recreated; a new failed run raises it again", async () => {
  const h = setup();
  h.write(running("r1", T0, T0 - 24 * H));
  h.set(T0 + BACKUP_STUCK_MS + 1);
  await h.check();
  assert.equal(h.center.items.size, 1);
  // The user deletes the item ("Gördüm") before the same run's failure updates the text.
  h.center.items.clear();
  h.write(failed("r1", T0 + BACKUP_STUCK_MS + 2 * 60_000, T0 - 24 * H, "archive"));
  h.set(T0 + BACKUP_STUCK_MS + 3 * 60_000);
  await h.check();
  assert.equal(h.center.items.size, 0);
  assert.equal(h.center.raises.length, 1);
  assert.equal(h.center.missed.length, 1);
  // The same text is not tried again on the next round.
  h.set(T0 + BACKUP_STUCK_MS + 4 * 60_000);
  await h.check();
  assert.equal(h.center.missed.length, 1);
  assert.equal(h.center.raises.length, 1);
  // A new failed run is a new condition: created again with renotify.
  h.write(failed("r2", T0 + 24 * H, T0 - 24 * H));
  h.set(T0 + 24 * H + 60_000);
  await h.check();
  assert.equal(h.center.items.size, 1);
  assert.equal(h.center.raises.at(-1)!.renotify, true);
  assert.equal(h.center.raises.at(-1)!.onlyIfExists, undefined);
  // The key stayed open meanwhile: ok resolves it.
  h.write(ok("r3", T0 + 25 * H));
  h.set(T0 + 25 * H);
  await h.check();
  assert.deepEqual(h.center.resolves, [BACKUP_KEY_FAILED]);
  assert.equal(h.center.items.size, 0);
});

test("T20.2: the 72 h urgent escalation still raises over an item the user deleted", async () => {
  const h = setup();
  h.write(ok("r1", T0));
  h.set(T0 + 30 * H);
  await h.check();
  assert.equal(h.center.raises[0]!.key, BACKUP_KEY_STALE);
  h.center.items.clear();
  h.set(T0 + BACKUP_URGENT_MS + 1);
  await h.check();
  assert.equal(h.center.items.size, 1);
  const r = h.center.raises.at(-1)!;
  assert.equal(r.urgency, "urgent");
  assert.equal(r.renotify, true);
  assert.equal(r.onlyIfExists, undefined);
});

test("stale: 26 h boundary, ok after resolves", async () => {
  const h = setup();
  h.write(ok("r1", T0));
  h.set(T0 + BACKUP_STALE_MS);
  await h.check();
  assert.deepEqual(h.center.raises, []);
  h.set(T0 + BACKUP_STALE_MS + 1);
  await h.check();
  assert.equal(h.center.raises.length, 1);
  const r = (h.center.raises as RaiseInput[])[0]!;
  assert.equal(r.key, BACKUP_KEY_STALE);
  assert.equal(r.urgency, "normal");
  assert.equal(r.title, "Yedek alınmadı");
  h.set(T0 + BACKUP_STALE_MS + 10 * 60_000);
  await h.check();
  assert.equal(h.center.raises.length, 1);
  h.write(ok("r2", T0 + 27 * H));
  h.set(T0 + 27 * H);
  await h.check();
  assert.deepEqual(h.center.resolves, [BACKUP_KEY_STALE]);
});

test("a failure explains a missing backup: stale is resolved, failed shown", async () => {
  const h = setup();
  h.write(ok("r1", T0));
  h.set(T0 + 30 * H);
  await h.check();
  assert.equal(h.center.raises[0]!.key, BACKUP_KEY_STALE);
  h.write(failed("r2", T0 + 30 * H, T0));
  await h.check();
  assert.deepEqual(h.center.resolves, [BACKUP_KEY_STALE]);
  assert.equal(h.center.raises.at(-1)!.key, BACKUP_KEY_FAILED);
});

test("older than 72 h: the open item is re-raised urgent with renotify once", async () => {
  const h = setup();
  h.write(ok("r1", T0));
  h.set(T0 + 30 * H);
  await h.check();
  h.set(T0 + BACKUP_URGENT_MS);
  await h.check();
  assert.equal(h.center.raises.length, 1);
  h.set(T0 + BACKUP_URGENT_MS + 1);
  await h.check();
  assert.equal(h.center.raises.length, 2);
  assert.equal(h.center.raises[1]!.key, BACKUP_KEY_STALE);
  assert.deepEqual(h.center.raises.map((r) => r.spoken), ["Son başarılı yedek 26 saatten eski.", "3 günden uzun süredir başarılı yedek yok."]);
  assert.equal(h.center.raises[1]!.urgency, "urgent");
  assert.equal(h.center.raises[1]!.renotify, true);
  for (let i = 1; i <= 5; i++) {
    h.set(T0 + BACKUP_URGENT_MS + i * 60_000);
    await h.check();
  }
  assert.equal(h.center.raises.length, 2);
});

test("failed for 3 days: backup:failed becomes urgent once", async () => {
  const h = setup();
  h.write(failed("r1", T0 + 70 * H, T0));
  h.set(T0 + 70 * H);
  await h.check();
  assert.equal(h.center.raises[0]!.urgency, "normal");
  h.set(T0 + BACKUP_URGENT_MS + 1);
  await h.check();
  h.set(T0 + BACKUP_URGENT_MS + 2 * 60_000);
  await h.check();
  assert.equal(h.center.raises.length, 2);
  assert.equal(h.center.raises[1]!.urgency, "urgent");
  assert.equal(h.center.raises[1]!.renotify, true);
});

test("never succeeded: failed covers it; urgency counts from the first known start", async () => {
  const h = setup();
  h.write(failed("r1", T0, null, "setup"));
  await h.check();
  assert.equal(h.center.raises.length, 1);
  assert.equal(h.center.raises[0]!.urgency, "normal");
  assert.match(h.center.raises[0]!.body ?? "", /hazırlık/);
  // Later failing runs: the reference stays at the first start seen.
  h.write(failed("r2", T0 + 24 * H, null));
  h.set(T0 + 24 * H);
  await h.check();
  h.write(failed("r3", T0 + 73 * H, null));
  h.set(T0 + 73 * H);
  await h.check();
  assert.equal(h.center.raises.at(-1)!.urgency, "urgent");
  assert.ok(!h.center.raises.some((r) => r.key === BACKUP_KEY_STALE));
});

test("invalid JSON: logged once, no item; a valid file afterwards works", async () => {
  const h = setup();
  h.write("{ not json");
  await h.check();
  h.set(T0 + 60_000);
  await h.check();
  h.write("{\"version\":2}");
  await h.check();
  assert.equal(h.warns.length, 1);
  assert.deepEqual(h.center.raises, []);
  h.write(failed("r1", T0, T0 - 24 * H));
  await h.check();
  assert.equal(h.center.raises.length, 1);
});

test("invalid file keeps open items; a missing file resolves them", async () => {
  const h = setup();
  h.write(failed("r1", T0, T0 - 24 * H));
  await h.check();
  h.write("garbage");
  await h.check();
  assert.deepEqual(h.center.resolves, []);
  unlinkSync(h.file);
  await h.check();
  assert.deepEqual(h.center.resolves, [BACKUP_KEY_FAILED]);
});

test("startup adoption: an existing item is resolved by recovery", async () => {
  const stamp = iso(T0 - 24 * H);
  const h = setup({
    items: [
      { source: "backup", key: BACKUP_KEY_FAILED, urgency: "normal", title: "Yedekleme başarısız", body: "x", createdAt: stamp, updatedAt: stamp },
      { source: "service", key: BACKUP_KEY_FAILED, urgency: "normal", title: "other", body: "", createdAt: stamp, updatedAt: stamp },
    ],
  });
  h.write(ok("r1", T0));
  await h.check();
  assert.deepEqual(h.center.raises, []);
  assert.deepEqual(h.center.resolves, [BACKUP_KEY_FAILED]);
  assert.equal(h.center.items.size, 1); // the other source's item stays
});

test("startup adoption: same failure is not renotified; a newer failed run is", async () => {
  const at = T0;
  const h = setup();
  h.write(failed("r1", at, at - 24 * H));
  await h.check();
  const stored = [...h.center.items.values()];
  // A restarted Core over the same inbox.
  const h2 = setup({ items: stored });
  h2.write(failed("r1", at, at - 24 * H));
  h2.set(at + H);
  await h2.check();
  assert.deepEqual(h2.center.raises, []);
  h2.write(failed("r2", at + 24 * H, at - 24 * H));
  h2.set(at + 24 * H);
  await h2.check();
  assert.equal(h2.center.raises.length, 1);
  assert.equal((h2.center.raises as RaiseInput[])[0]!.renotify, true);

  // Adopted item older than the failed run in the file (it failed while the Core was down): renotify.
  const old = iso(at - 48 * H);
  const h3 = setup({
    items: [{ source: "backup", key: BACKUP_KEY_FAILED, urgency: "normal", title: "Yedekleme başarısız", body: "y", createdAt: old, updatedAt: old }],
  });
  h3.write(failed("r9", at, at - 72 * H + H));
  await h3.check();
  assert.equal(h3.center.raises.length, 1);
  assert.equal(h3.center.raises[0]!.renotify, true);
});

test("inbox unreadable: adoption and resolve are retried next round", async () => {
  const stamp = iso(T0 - H);
  const h = setup({
    items: [{ source: "backup", key: BACKUP_KEY_STALE, urgency: "normal", title: "Yedek alınmadı", body: "", createdAt: stamp, updatedAt: stamp }],
  });
  h.write(ok("r1", T0));
  h.center.unavailable = true;
  await h.check();
  await h.check();
  assert.equal(h.warns.length, 1);
  h.center.unavailable = false;
  await h.check();
  assert.deepEqual(h.center.resolves, [BACKUP_KEY_STALE]);
});

test("close stops the timer; start after close does nothing", async () => {
  const h = setup();
  await h.producer.close();
  h.producer.start();
  h.write(failed("r1", T0, T0));
  await h.check();
  assert.deepEqual(h.center.raises, []);
});

test("parseBackupStatus: BOM, ok without lastSuccessAt, bad timestamps", () => {
  const s = parseBackupStatus(String.fromCharCode(0xfeff) + JSON.stringify({ version: 1, runId: "a", startedAt: iso(T0), finishedAt: iso(T0 + 1000), result: "ok" }));
  assert.equal(s?.lastSuccessAt, T0 + 1000);
  assert.equal(parseBackupStatus(JSON.stringify({ version: 1, runId: "a", startedAt: "nope", result: "ok" })), undefined);
  assert.equal(parseBackupStatus(JSON.stringify({ version: 1, runId: "a", startedAt: iso(T0), result: "done" })), undefined);
  assert.equal(parseBackupStatus("[]"), undefined);
});

test("missing file: its path is logged once (info) until the file exists again (T20.3)", async () => {
  const dataDir = join(base, `d${++n}`);
  const file = backupStatusPath(dataDir);
  const infos: string[] = [];
  const warns: string[] = [];
  const producer = new BackupProducer({
    statusFile: file,
    notifications: new FakeCenter(() => T0),
    logger: { info: (m) => infos.push(m), warn: (m) => warns.push(m) },
    now: () => T0,
  });
  const missingLines = () => infos.filter((m) => m.includes("no status file"));
  await producer.checkNow();
  await producer.checkNow();
  assert.equal(missingLines().length, 1);
  assert.ok(missingLines()[0]?.includes(file));
  // The file appears: no new line; it disappears again: logged once more.
  mkdirSync(join(dataDir, "backup"), { recursive: true });
  writeFileSync(file, JSON.stringify({ version: 1, ...ok("r1", T0) }));
  await producer.checkNow();
  assert.equal(missingLines().length, 1);
  unlinkSync(file);
  await producer.checkNow();
  await producer.checkNow();
  assert.equal(missingLines().length, 2);
  assert.deepEqual(warns, []);
  await producer.close();
});

// T19.8: `backup:warning`.

const warningsOf = (c: FakeCenter) => c.raises.filter((r) => r.key === BACKUP_KEY_WARNING);
const text = (code: string) => BACKUP_WARNINGS_TR.get(code)!;
/** A whole Core run: start, one round, a clean stop. */
async function lifetime(h: ReturnType<typeof setup>, file: string) {
  const { producer } = restart(h, file);
  await producer.checkNow();
  await producer.close();
}

/** The next Core start: a new producer with the same files and inbox. */
function restart(h: ReturnType<typeof setup>, warningsFile?: string) {
  const logs: string[] = [];
  const producer = new BackupProducer({
    statusFile: h.file,
    notifications: h.center,
    logger: { info: () => {}, warn: (m) => logs.push(m) },
    now: () => T0,
    ...(warningsFile ? { warningsFile } : {}),
  });
  return { producer, logs };
}

test("warnings: one normal item, a sentence per code; the same set in any order or run is not told again", async () => {
  const h = setup();
  h.write({ ...ok("r1", T0), warnings: ["undecryptable_remote", "rclone_deprecation"] });
  await h.check();
  assert.equal(h.center.raises.length, 1);
  const r = h.center.raises[0]!;
  assert.equal(r.key, BACKUP_KEY_WARNING);
  assert.equal(r.urgency, "normal");
  assert.equal(r.title, "Yedekleme uyarısı");
  assert.equal(r.body, `${text("rclone_deprecation")} ${text("undecryptable_remote")} Ayrıntı yedekleme günlüğünde.`);
  assert.equal(r.spoken, "Yedekleme 2 uyarı verdi.");
  h.write({ ...ok("r2", T0), warnings: ["rclone_deprecation", "undecryptable_remote", "rclone_deprecation"] });
  await h.check();
  // Also not when the user deleted the item.
  h.center.items.clear();
  h.write({ ...ok("r3", T0), warnings: ["rclone_deprecation", "undecryptable_remote"] });
  await h.check();
  assert.equal(h.center.raises.length, 1);
  // Another set, larger or smaller: told once.
  h.write({ ...ok("r4", T0), warnings: ["undecryptable_remote"] });
  await h.check();
  await h.check();
  assert.equal(h.center.raises.length, 2);
  assert.equal(h.center.raises[1]!.renotify, true);
  assert.equal(h.center.raises[1]!.spoken, "Yedekleme bir uyarı verdi.");
});

test("warnings: a clean run resolves the item, also an older script's without the field; the same code later is told again", async () => {
  const h = setup();
  for (const clean of [{ warnings: [] }, {}]) {
    h.center.raises.length = h.center.resolves.length = 0;
    h.write({ ...ok("r1", T0), warnings: ["daily_not_plain"] });
    await h.check();
    h.write({ ...ok("r2", T0), ...clean });
    await h.check();
    assert.equal(h.center.raises.length, 1);
    assert.deepEqual(h.center.resolves, [BACKUP_KEY_WARNING]);
    assert.equal(h.center.items.size, 0);
  }
});

test("warnings: running and failed runs clear nothing; a failed run adds what is new, after backup:failed", async () => {
  const h = setup();
  h.write({ ...ok("r1", T0), warnings: ["daily_not_plain"] });
  await h.check();
  h.write(running("r2", T0, T0));
  await h.check();
  h.write({ ...failed("r2", T0, T0, "setup"), warnings: [] });
  await h.check();
  h.write(failed("r3", T0, T0));
  await h.check();
  assert.equal(warningsOf(h.center).length, 1);
  assert.deepEqual(h.center.resolves, []);
  h.center.raises.length = 0;
  h.write({ ...failed("r4", T0, T0), warnings: ["rclone_deprecation"] });
  await h.check();
  assert.deepEqual(h.center.raises.map((r) => r.key), [BACKUP_KEY_FAILED, BACKUP_KEY_WARNING]);
  assert.ok(h.center.raises[1]!.body!.includes(text("daily_not_plain")));
  assert.ok(h.center.raises[1]!.body!.includes(text("rclone_deprecation")));
  // The next good run decides the set again.
  h.write({ ...ok("r5", T0), warnings: ["rclone_deprecation"] });
  await h.check();
  assert.equal(warningsOf(h.center).length, 2);
  assert.ok(!h.center.items.get(`backup|${BACKUP_KEY_WARNING}`)!.body.includes(text("daily_not_plain")));
  assert.deepEqual(h.center.resolves, [BACKUP_KEY_FAILED]);
});

test("warnings: a Core restart repeats nothing, also after the user deleted the item; a change while down is seen", async () => {
  const h = setup();
  const file = join(base, `d${n}`, "notifications", "backup-warnings.json");
  h.write({ ...ok("r1", T0), warnings: ["daily_bad_setting"] });
  await lifetime(h, file);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { version: 1, codes: ["daily_bad_setting"] });
  await lifetime(h, file);
  h.center.items.clear();
  await lifetime(h, file);
  assert.equal(h.center.raises.length, 1);
  h.write({ ...ok("r2", T0), warnings: ["daily_bad_setting", "undecryptable_remote"] });
  await lifetime(h, file);
  assert.equal(h.center.raises.length, 2);
  // Cleared while the Core was down: resolved, and the file says so.
  h.write({ ...ok("r3", T0), warnings: [] });
  await lifetime(h, file);
  assert.deepEqual(h.center.resolves, [BACKUP_KEY_WARNING]);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).codes, []);
});

test("warnings: without a usable state file the open item says what was told", async () => {
  const h = setup();
  const file = join(base, `d${n}`, "backup-warnings.json");
  h.write({ ...ok("r1", T0), warnings: ["daily_not_plain"] });
  await h.check();
  writeFileSync(file, "{ not json");
  const second = restart(h, file);
  await second.producer.checkNow();
  assert.equal(h.center.raises.length, 1);
  assert.equal(second.logs.length, 1);
  // A state file that cannot be written: logged once, told once.
  const noFile = restart(h, h.file + "/x/y.json");
  h.write({ ...ok("r2", T0), warnings: ["undecryptable_remote"] });
  await noFile.producer.checkNow();
  await noFile.producer.checkNow();
  await noFile.producer.checkNow();
  assert.equal(h.center.raises.length, 2);
  assert.equal(noFile.logs.filter((m) => m.includes("not written")).length, 1);
});

test("warnings: a crash right after the raise loses nothing; the open item wins over an older state file", async () => {
  const h = setup();
  const file = join(base, `d${n}`, "backup-warnings.json");
  writeFileSync(file, JSON.stringify({ version: 1, codes: ["daily_bad_setting"] }));
  h.write({ ...ok("r1", T0), warnings: ["daily_not_plain"] });
  await restart(h, file).producer.checkNow();
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).codes, ["daily_bad_setting"]);
  // The item did not reach the disk: told again. It did: not again, and the file is corrected.
  h.center.items.clear();
  await restart(h, file).producer.checkNow();
  assert.equal(h.center.raises.length, 2);
  await restart(h, file).producer.checkNow();
  assert.equal(h.center.raises.length, 2);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).codes, ["daily_not_plain"]);
});

test("warnings: 'Tekrar gösterme' holds for the codes known then; a new code ends it", async () => {
  const h = setup();
  let suppressed = false;
  const p = new BackupProducer({
    statusFile: h.file,
    notifications: {
      raise: async (i) => (suppressed ? { ok: false, reason: "suppressed" } : h.center.raise(i)),
      resolve: async (src, key) => {
        suppressed = false;
        return h.center.resolve(src, key);
      },
      list: () => h.center.list(),
    },
    logger: { info: () => {}, warn: () => {} },
    now: () => T0,
  });
  const run = async (...warnings: string[]) => {
    h.write({ ...ok("r", T0), warnings });
    await p.checkNow();
  };
  await run("rclone_deprecation", "undecryptable_remote");
  suppressed = true;
  await run("rclone_deprecation");
  assert.ok(suppressed);
  assert.equal(h.center.raises.length, 1);
  await run("rclone_deprecation", "daily_not_plain");
  assert.ok(!suppressed);
  assert.equal(h.center.raises.length, 2);
});

test("warnings: the inbox unavailable is retried; a removed status file resolves; suppressed counts as told", async () => {
  const h = setup();
  h.write({ ...ok("r1", T0), warnings: ["daily_not_plain"] });
  await h.check();
  h.center.unavailable = true;
  h.write({ ...ok("r2", T0), warnings: ["undecryptable_remote"] });
  await h.check();
  h.center.unavailable = false;
  await h.check();
  assert.equal(h.center.raises.length, 2);
  unlinkSync(h.file);
  h.center.unavailable = true;
  await h.check();
  h.center.unavailable = false;
  await h.check();
  assert.deepEqual(h.center.resolves, [BACKUP_KEY_WARNING]);

  const s = setup();
  let raises = 0;
  const p = new BackupProducer({
    statusFile: s.file,
    notifications: {
      raise: async () => (raises++, { ok: false, reason: "suppressed" }),
      resolve: (src, key) => s.center.resolve(src, key),
      list: () => s.center.list(),
      suppressed: async () => [{ source: "backup", key: BACKUP_KEY_WARNING }],
    },
    logger: { info: () => {}, warn: () => {} },
    now: () => T0,
  });
  s.write({ ...ok("r1", T0), warnings: ["daily_not_plain"] });
  await p.checkNow();
  await p.checkNow();
  assert.equal(raises, 1);
  s.write(ok("r2", T0));
  await p.checkNow();
  assert.deepEqual(s.center.resolves, [BACKUP_KEY_WARNING]);
});

test("warnings: untrusted input never reaches a text, breaks nothing and hides no failure", async () => {
  const h = setup();
  const evil = ["<b>/home/x</b>", "constructor", "__proto__", 7, null, ["daily_not_plain"], { a: 1 }];
  h.write({ ...ok("r1", T0), warnings: [...evil, "daily_not_plain"] });
  await h.check();
  const body = `${text("daily_not_plain")} ${text("unknown")} Ayrıntı yedekleme günlüğünde.`;
  assert.equal(h.center.raises[0]!.body, body);
  // Other unknown codes and a very long list: the same set.
  h.write({ ...ok("r2", T0), warnings: ["daily_not_plain", ...Array.from({ length: 10_000 }, (_, i) => `x${i}`)] });
  await h.check();
  // Not a list: nothing changes, the result still counts.
  for (const bad of ["daily_bad_setting", 5, null, { length: 1 }, true]) {
    h.write({ ...ok("r3", T0), warnings: bad });
    await h.check();
  }
  assert.equal(h.center.raises.length, 1);
  assert.deepEqual(h.center.resolves, []);
  h.write({ ...failed("r4", T0, T0), warnings: "x" });
  await h.check();
  assert.deepEqual(h.center.raises.map((r) => r.key), [BACKUP_KEY_WARNING, BACKUP_KEY_FAILED]);
  // A file no script writes: invalid, logged once.
  h.write({ ...ok("r5", T0), warnings: ["y".repeat(BACKUP_STATUS_MAX_BYTES)] });
  await h.check();
  await h.check();
  assert.equal(h.warns.length, 1);
  assert.equal(h.center.raises.length, 2);
});

test("warnings: every code of shadow-backup.sh has its own sentence, and no other", () => {
  const script = readFileSync(new URL("../../deploy/linux/shadow-backup.sh", import.meta.url), "utf8");
  const codes = /^readonly WARNING_CODES=\(([^)]*)\)$/m.exec(script)?.[1]?.split(" ");
  assert.deepEqual([...BACKUP_WARNINGS_TR.keys()], [...(codes ?? []), "unknown"]);
});
