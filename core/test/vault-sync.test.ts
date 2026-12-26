/**
 * Vault sync (T18.3, T18.4; docs/13 §7.3) against real git repositories in
 * temp folders: a bare "GitHub" repository, the user's PC clone and the Pi
 * clone (partial `blob:none`, non-cone sparse without `Private/`, as
 * setup-vault.sh makes it). Covers the batch commit of explicit paths, the
 * fast-forward pull, the replay of diverged history (linear, no merge commit),
 * the conflict rule (the user's version wins, the assistant's goes to
 * `<name>.assistant-<date>.md`), the push guard (the real
 * deploy/linux/vault-push-guard.sh when bash is available, also as the
 * pre-push hook), network failures, the restart recovery and the clone checks.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import { AreaWriteError, AssistantArea } from "../src/vault-area.js";
import {
  PUSH_REFUSED_KEY,
  VAULT_SYNC_SOURCE,
  VaultSync,
  checkClone,
  localDate,
  nodeGit,
  nodeGuard,
  parseRaw,
  setupVault,
  sidecarName,
  gitEnv,
  vaultBaseEnv,
  type GuardRun,
  type SyncNotificationPort,
} from "../src/vault-sync.js";
import { NotificationStore, type RaiseInput } from "../src/notifications.js";
import { SuppressionStore } from "../src/notification-suppressions.js";
import { inboxItemPush } from "../src/push/push.js";
import { NotificationCenter } from "../src/session.js";
import { refreshText, vaultTools, VaultReader } from "../src/vault.js";
import { parseVaultSync } from "../src/config.js";

const C = "🔮 850-Companion";
const A = `${C}/Assistant`;
const DAY = new Date(2026, 11, 8, 12, 0, 0);
const GUARD_SCRIPT = fileURLToPath(new URL("../../deploy/linux/vault-push-guard.sh", import.meta.url));

const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_NO_LAZY_FETCH: "1" }, stdio: ["ignore", "pipe", "pipe"] });
}
function gitLazy(cwd: string, ...args: string[]): string {
  const env = { ...process.env };
  delete env.GIT_NO_LAZY_FETCH;
  return execFileSync("git", args, { cwd, encoding: "utf8", env, stdio: ["ignore", "pipe", "pipe"] });
}
const fwd = (p: string) => p.replace(/\\/g, "/");

/** Git Bash on Windows (never WSL's bash.exe), plain bash elsewhere; undefined: guard tests skip. */
function findBash(): string | undefined {
  if (process.platform !== "win32") return "bash";
  try {
    const exec = execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim();
    for (const rel of ["../../../bin/bash.exe", "../../../usr/bin/bash.exe"]) {
      const p = join(exec, rel);
      if (existsSync(p)) return p;
    }
  } catch {
    // no git
  }
  return undefined;
}
const BASH = findBash();

function configure(repo: string, name: string): void {
  git(repo, "config", "user.name", name);
  git(repo, "config", "user.email", `${name}@example.invalid`);
  git(repo, "config", "core.autocrlf", "false");
  git(repo, "config", "diff.renames", "false");
}

interface World {
  root: string;
  bare: string;
  pc: string;
  pi: string;
}

/** bare + PC clone (full) + Pi clone (partial, sparse without Private/), all on `main`. */
function world(): World {
  const root = mkdtempSync(join(tmpdir(), "vault-sync-"));
  dirs.push(root);
  const seed = join(root, "seed");
  mkdirSync(seed);
  git(seed, "init", "-q", "-b", "main");
  configure(seed, "user");
  mkdirSync(join(seed, "Private"));
  writeFileSync(join(seed, "Private", "README.md"), "secret\n");
  mkdirSync(join(seed, A), { recursive: true });
  writeFileSync(join(seed, A, "note.md"), "base\n");
  writeFileSync(join(seed, "knowledge.md"), "k\n");
  writeFileSync(join(seed, ".gitignore"), `/${C}/Assistant/daily/\n`);
  git(seed, "add", "-A");
  git(seed, "commit", "-q", "-m", "init");
  const bare = join(root, "bare.git");
  git(root, "-c", "core.autocrlf=false", "clone", "-q", "--bare", seed, bare);
  git(bare, "config", "uploadpack.allowFilter", "true");
  git(bare, "config", "uploadpack.allowAnySHA1InWant", "true");
  const url = `file://${fwd(bare)}`;
  const pc = join(root, "pc");
  git(root, "-c", "core.autocrlf=false", "clone", "-q", url, pc);
  configure(pc, "user");
  const pi = join(root, "pi");
  git(root, "-c", "core.autocrlf=false", "clone", "-q", "--filter=blob:none", "--no-checkout", url, pi);
  configure(pi, "pi");
  git(pi, "sparse-checkout", "set", "--no-cone", "/*", "!/Private/");
  gitLazy(pi, "checkout", "-q", "main");
  git(pi, "config", "shadow.companionDir", C);
  return { root, bare, pc, pi };
}

function privateBlobMissing(pi: string): boolean {
  try {
    git(pi, "cat-file", "-e", "HEAD:Private/README.md");
    return false;
  } catch {
    return true;
  }
}

/** PC side: change files and push. */
function userPush(w: World, files: Record<string, string | null>, msg = "user edit"): void {
  gitLazy(w.pc, "pull", "-q", "--ff-only");
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(w.pc, ...rel.split("/"));
    if (content === null) git(w.pc, "rm", "-q", "--", rel);
    else {
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, content);
      git(w.pc, "add", "--", rel);
    }
  }
  git(w.pc, "commit", "-q", "-m", msg);
  git(w.pc, "push", "-q", "origin", "main");
}

const bareFile = (w: World, rel: string): string | null => {
  try {
    return git(w.bare, "show", `main:${rel}`);
  } catch {
    return null;
  }
};

const allow: GuardRun = async () => ({ code: 0, stdout: "", stderr: "" });

interface Harness {
  sync: VaultSync;
  logs: string[];
  raised: RaiseInput[];
  resolved: string[];
}

function harness(w: World, o: { guard?: GuardRun; notifications?: SyncNotificationPort } = {}): Harness {
  const logs: string[] = [];
  const raised: RaiseInput[] = [];
  const resolved: string[] = [];
  const notifications: SyncNotificationPort = o.notifications ?? {
    raise: async (input) => {
      raised.push(input);
      return { ok: true, created: true, item: {} as never };
    },
    resolve: async (source, key) => {
      resolved.push(`${source}:${key}`);
      return undefined;
    },
  };
  const sync = new VaultSync({
    vaultDir: w.pi,
    area: new AssistantArea({ vaultDir: w.pi, companion: [C] }),
    git: nodeGit(w.pi),
    guard: o.guard ?? allow,
    notifications,
    logger: { info: (m) => logs.push(`I ${m}`), warn: (m) => logs.push(`W ${m}`) },
    intervalMs: 60_000,
    now: () => DAY,
    timers: { set: () => 0, clear: () => {} },
  });
  return { sync, logs, raised, resolved };
}

const realGuard = (w: World): GuardRun => nodeGuard(w.pi, [BASH as string, GUARD_SCRIPT]);

// ---------------------------------------------------------------- helpers

test("helpers: sidecarName, localDate, parseRaw", () => {
  assert.equal(sidecarName("notes/x.md", "2026-12-08"), "notes/x.assistant-2026-12-08.md");
  assert.equal(sidecarName("x.md", "2026-12-08", 3), "x.assistant-2026-12-08-3.md");
  assert.equal(localDate(new Date(2026, 0, 5)), "2026-01-05");
  const raw = parseRaw(":100644 100644 aaa bbb M\0a/b.md\0:000000 100644 000 ccc A\0c d.md\0");
  assert.deepEqual(raw.get("a/b.md"), { mode: "100644", oid: "bbb", status: "M" });
  assert.deepEqual(raw.get("c d.md"), { mode: "100644", oid: "ccc", status: "A" });
});

// ---------------------------------------------------------------- T18.3

test("sync: a written note is committed alone (explicit path) and pushed; daily stays out of git", async () => {
  const w = world();
  const h = harness(w);
  // A stray file the Core did not write is never staged.
  writeFileSync(join(w.pi, "stray.md"), "not mine\n");
  await h.sync.write("notes/ilk.md", "ilk not\n");
  await h.sync.write("daily/2026-12-08.md", "günlük\n");
  assert.deepEqual(h.sync.pendingPaths(), [`${A}/notes/ilk.md`]);
  const r = await h.sync.sync();
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.committed, 1);
  assert.equal(r.pushed, true);
  assert.equal(bareFile(w, `${A}/notes/ilk.md`), "ilk not\n");
  assert.equal(bareFile(w, `${A}/daily/2026-12-08.md`), null);
  assert.equal(bareFile(w, "stray.md"), null);
  assert.equal(git(w.bare, "-c", "core.quotepath=off", "show", "--name-only", "--format=", "main").trim(), `${A}/notes/ilk.md`);
  assert.ok(existsSync(join(w.pi, A, "daily", "2026-12-08.md")), "daily file stays on disk");
  assert.ok(privateBlobMissing(w.pi), "the Private blob is never downloaded");
  // Nothing new: the next cycle does nothing.
  const again = await h.sync.sync();
  assert.deepEqual({ ok: again.ok, committed: again.committed, pulled: again.pulled, pushed: again.pushed }, { ok: true, committed: 0, pulled: "none", pushed: false });
});

test("sync: several writes become one batch commit", async () => {
  const w = world();
  const h = harness(w);
  await h.sync.write("a.md", "a\n");
  await h.sync.write("b/c.md", "c\n");
  await h.sync.write("a.md", "a2\n");
  const before = git(w.bare, "rev-list", "--count", "main").trim();
  const r = await h.sync.sync();
  assert.equal(r.committed, 2);
  assert.equal(Number(git(w.bare, "rev-list", "--count", "main").trim()), Number(before) + 1);
  assert.equal(bareFile(w, `${A}/a.md`), "a2\n");
});

test("writeIfChanged (T18.5): an unchanged render is not queued, so the cycle commits nothing", async () => {
  const w = world();
  const h = harness(w);
  // note.md is in the seed with "base\n": same content, nothing to commit.
  assert.equal((await h.sync.writeIfChanged("note.md", "base\n")).changed, false);
  assert.equal((await h.sync.writeIfChanged("daily/2026-12-08.md", "g\n")).changed, true);
  assert.deepEqual(h.sync.pendingPaths(), [], "daily is never queued");
  const before = git(w.bare, "rev-parse", "main").trim();
  const idle = await h.sync.sync();
  assert.equal(idle.committed, 0);
  assert.equal(git(w.bare, "rev-parse", "main").trim(), before);
  assert.equal((await h.sync.writeIfChanged("Hafiza.md", "h\n")).changed, true);
  assert.deepEqual(h.sync.pendingPaths(), [`${A}/Hafiza.md`]);
  const r = await h.sync.sync();
  assert.equal(r.committed, 1);
  assert.equal(bareFile(w, `${A}/Hafiza.md`), "h\n");
  assert.equal((await h.sync.writeIfChanged("Hafiza.md", "h\n")).changed, false);
  assert.deepEqual(h.sync.pendingPaths(), []);
});

test("sync: a write refused by the gate is not queued", async () => {
  const w = world();
  const h = harness(w);
  await assert.rejects(h.sync.write("../escape.md", "x"), AreaWriteError);
  await assert.rejects(h.sync.write("Daily/x.md", "x"), AreaWriteError);
  assert.deepEqual(h.sync.pendingPaths(), []);
});

test("refresh: pulls the user's changes (fast-forward) without pushing; Private stays out", async () => {
  const w = world();
  const h = harness(w);
  userPush(w, { "knowledge.md": "k2\n", "new/user.md": "u\n" });
  await h.sync.write("local.md", "l\n");
  const r = await h.sync.refresh();
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.pushed, false);
  assert.equal(r.committed, 1);
  // Local commit + remote change = diverged: replayed, linear.
  assert.equal(r.pulled, "replayed");
  assert.equal(readFileSync(join(w.pi, "knowledge.md"), "utf8"), "k2\n");
  assert.equal(readFileSync(join(w.pi, "new", "user.md"), "utf8"), "u\n");
  assert.equal(bareFile(w, `${A}/local.md`), null, "refresh never pushes");
  assert.ok(privateBlobMissing(w.pi));
  // Plain fast-forward when nothing is local (the local commit is pushed first).
  assert.equal((await h.sync.sync()).pushed, true);
  userPush(w, { "knowledge.md": "k3\n" });
  const r2 = await h.sync.refresh();
  assert.equal(r2.pulled, "fast-forward");
  assert.equal(readFileSync(join(w.pi, "knowledge.md"), "utf8"), "k3\n");
  assert.ok(privateBlobMissing(w.pi));
});

test("sync: diverged history is replayed as one linear commit (no merge commit) and pushed", async () => {
  const w = world();
  const h = harness(w);
  await h.sync.write("x.md", "x\n");
  await h.sync.refresh(); // commits locally, nothing to pull
  await h.sync.write("y.md", "y\n");
  await h.sync.refresh();
  userPush(w, { "knowledge.md": "user\n" });
  const r = await h.sync.sync();
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.pulled, "replayed");
  assert.equal(r.pushed, true);
  assert.equal(git(w.bare, "rev-list", "--merges", "main").trim(), "", "no merge commit");
  assert.equal(bareFile(w, `${A}/x.md`), "x\n");
  assert.equal(bareFile(w, `${A}/y.md`), "y\n");
  assert.equal(bareFile(w, "knowledge.md"), "user\n");
  assert.equal(git(w.pi, "status", "--porcelain").trim(), "", "clean working tree after the replay");
  assert.ok(privateBlobMissing(w.pi));
});

// ---------------------------------------------------------------- T18.4

test("conflict: the user's version wins, the assistant's goes to <name>.assistant-<date>.md", async () => {
  const w = world();
  const h = harness(w);
  await h.sync.write("note.md", "assistant\n");
  userPush(w, { [`${A}/note.md`]: "user\n" });
  const r = await h.sync.sync();
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.conflicts, [{ path: `${A}/note.md`, copy: `${A}/note.assistant-2026-12-08.md` }]);
  assert.equal(readFileSync(join(w.pi, A, "note.md"), "utf8"), "user\n");
  assert.equal(readFileSync(join(w.pi, A, "note.assistant-2026-12-08.md"), "utf8"), "assistant\n");
  assert.equal(bareFile(w, `${A}/note.md`), "user\n");
  assert.equal(bareFile(w, `${A}/note.assistant-2026-12-08.md`), "assistant\n");
  assert.ok(h.logs.some((l) => l.startsWith("W") && l.includes("conflict")));

  // A second conflict the same day: a free name.
  await h.sync.write("note.md", "assistant again\n");
  userPush(w, { [`${A}/note.md`]: "user again\n" });
  const r2 = await h.sync.sync();
  assert.deepEqual(r2.conflicts, [{ path: `${A}/note.md`, copy: `${A}/note.assistant-2026-12-08-2.md` }]);
  assert.equal(bareFile(w, `${A}/note.md`), "user again\n");
  assert.equal(bareFile(w, `${A}/note.assistant-2026-12-08-2.md`), "assistant again\n");
  assert.equal(bareFile(w, `${A}/note.assistant-2026-12-08.md`), "assistant\n", "the earlier copy is kept");
  assert.equal(git(w.bare, "rev-list", "--merges", "main").trim(), "");
  assert.ok(privateBlobMissing(w.pi));
});

test("conflict: the user deleted a note the assistant changed: deletion kept, assistant's text beside it", async () => {
  const w = world();
  const h = harness(w);
  await h.sync.write("note.md", "assistant\n");
  userPush(w, { [`${A}/note.md`]: null });
  const r = await h.sync.sync();
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(existsSync(join(w.pi, A, "note.md")), false);
  assert.equal(bareFile(w, `${A}/note.md`), null);
  assert.equal(bareFile(w, `${A}/note.assistant-2026-12-08.md`), "assistant\n");
});

test("conflict: both sides wrote the same text: no copy", async () => {
  const w = world();
  const h = harness(w);
  await h.sync.write("note.md", "same\n");
  userPush(w, { [`${A}/note.md`]: "same\n", "knowledge.md": "k2\n" });
  const r = await h.sync.sync();
  assert.equal(r.ok, true);
  assert.deepEqual(r.conflicts, []);
  assert.equal(bareFile(w, `${A}/note.assistant-2026-12-08.md`), null);
});

test("replay: local commits outside the write area are not replayed (cycle stops, nothing pushed)", async () => {
  const w = world();
  const h = harness(w);
  writeFileSync(join(w.pi, "knowledge.md"), "pi edit by hand\n");
  git(w.pi, "commit", "-q", "-am", "by hand");
  userPush(w, { "other.md": "o\n" });
  const r = await h.sync.sync();
  assert.equal(r.ok, false);
  assert.match(r.error ?? "", /outside the write area/);
  assert.equal(bareFile(w, "knowledge.md"), "k\n");
  // R6: the user is told, as for a refused push.
  assert.equal(h.raised.length, 1);
  assert.equal(h.raised[0]?.key, PUSH_REFUSED_KEY);
});

test("conflict: the user has the note under another case: theirs wins, ours goes beside it (no case twins pushed)", async () => {
  const w = world();
  const h = harness(w);
  await h.sync.write("notes/plan.md", "assistant\n");
  await h.sync.refresh();
  userPush(w, { [`${A}/notes/Plan.md`]: "user\n" });
  // Also a user file that takes the first copy name in another case.
  userPush(w, { [`${A}/notes/Plan.Assistant-2026-12-08.md`]: "user copy\n" });
  const r = await h.sync.sync();
  assert.equal(r.ok, true, JSON.stringify(r) + h.logs.join("\n"));
  assert.deepEqual(r.conflicts, [{ path: `${A}/notes/plan.md`, copy: `${A}/notes/Plan.assistant-2026-12-08-2.md` }]);
  const names = git(w.bare, "-c", "core.quotepath=off", "ls-tree", "-r", "--name-only", "main").split("\n").filter(Boolean);
  const folded = names.map((n) => n.toUpperCase());
  assert.equal(new Set(folded).size, folded.length, `case twins: ${names.join(", ")}`);
  assert.equal(bareFile(w, `${A}/notes/Plan.md`), "user\n");
  assert.equal(bareFile(w, `${A}/notes/Plan.assistant-2026-12-08-2.md`), "assistant\n");
});

test("replay: a folder the user renamed to another case is followed", async () => {
  const w = world();
  const h = harness(w);
  userPush(w, { [`${A}/Notes/user.md`]: "u\n" });
  await h.sync.write("notes/new.md", "assistant\n");
  const r = await h.sync.sync();
  assert.equal(r.ok, true, JSON.stringify(r) + h.logs.join("\n"));
  assert.equal(bareFile(w, `${A}/Notes/new.md`), "assistant\n");
  assert.equal(bareFile(w, `${A}/notes/new.md`), null);
});

/**
 * PC side through the index only (renames that differ only in case work on any
 * file system): `null` removes the path, a string adds it with that content.
 */
function userIndexPush(w: World, files: Record<string, string | null>, msg = "user index edit"): void {
  gitLazy(w.pc, "pull", "-q", "--ff-only");
  for (const [rel, content] of Object.entries(files)) {
    if (content === null) git(w.pc, "rm", "-q", "--cached", "--", rel);
    else {
      const tmp = join(w.root, "blob.tmp");
      writeFileSync(tmp, content);
      const oid = git(w.pc, "hash-object", "-w", "--", tmp).trim();
      git(w.pc, "update-index", "--add", "--cacheinfo", `100644,${oid},${rel}`);
    }
  }
  git(w.pc, "commit", "-q", "-m", msg);
  git(w.pc, "push", "-q", "origin", "main");
  // Working tree to the new commit (a later userPush pulls on top of it).
  git(w.pc, "reset", "-q", "--hard", "HEAD");
}

test("conflict: the user renamed the folder to another case and deleted the note the assistant changed: deletion kept, text beside it", async () => {
  const w = world();
  const h = harness(w);
  userPush(w, { [`${A}/Notes/x.md`]: "base\n", [`${A}/Notes/other.md`]: "o\n" });
  assert.equal((await h.sync.refresh()).pulled, "fast-forward");
  await h.sync.write("Notes/x.md", "assistant\n");
  userIndexPush(w, { [`${A}/Notes/x.md`]: null, [`${A}/Notes/other.md`]: null, [`${A}/notes/other.md`]: "o\n" });
  const r = await h.sync.sync();
  assert.equal(r.ok, true, JSON.stringify(r) + h.logs.join("\n"));
  assert.deepEqual(r.conflicts, [{ path: `${A}/Notes/x.md`, copy: `${A}/notes/x.assistant-2026-12-08.md` }]);
  assert.equal(bareFile(w, `${A}/notes/x.md`), null, "the user's deletion is kept");
  assert.equal(bareFile(w, `${A}/Notes/x.md`), null);
  assert.equal(bareFile(w, `${A}/notes/x.assistant-2026-12-08.md`), "assistant\n");
  assert.equal(bareFile(w, `${A}/notes/other.md`), "o\n");
  assert.equal(git(w.pi, "status", "--porcelain").trim(), "");
});

test("conflict: a copy name never takes a local note of the same replay (the user renamed the note to another case)", async () => {
  const w = world();
  const h = harness(w);
  userPush(w, { [`${A}/Plan.md`]: "base\n" });
  assert.equal((await h.sync.refresh()).pulled, "fast-forward");
  await h.sync.write("Plan.md", "assistant\n");
  await h.sync.write("plan.assistant-2026-12-08.md", "earlier copy\n");
  userIndexPush(w, { [`${A}/Plan.md`]: null, [`${A}/plan.md`]: "user\n" });
  const r = await h.sync.sync();
  assert.equal(r.ok, true, JSON.stringify(r) + h.logs.join("\n"));
  assert.deepEqual(r.conflicts, [{ path: `${A}/Plan.md`, copy: `${A}/plan.assistant-2026-12-08-2.md` }]);
  assert.equal(bareFile(w, `${A}/plan.md`), "user\n");
  assert.equal(bareFile(w, `${A}/Plan.md`), null);
  assert.equal(bareFile(w, `${A}/plan.assistant-2026-12-08.md`), "earlier copy\n");
  assert.equal(bareFile(w, `${A}/plan.assistant-2026-12-08-2.md`), "assistant\n");
  const names = git(w.bare, "-c", "core.quotepath=off", "ls-tree", "-r", "--name-only", "main").split("\n").filter(Boolean);
  const folded = names.map((n) => n.toUpperCase());
  assert.equal(new Set(folded).size, folded.length, `case twins: ${names.join(", ")}`);
  // Not stuck: the next cycle is clean.
  const r2 = await h.sync.sync();
  assert.equal(r2.ok, true, JSON.stringify(r2));
});

// ---------------------------------------------------------------- push guard (R6)

test("push guard (injected): a refusal pushes nothing, logs the reasons, raises one item; a good push resolves it", async () => {
  const w = world();
  let refuse = true;
  const guard: GuardRun = async () =>
    refuse ? { code: 1, stdout: "", stderr: "vault-push-guard: refused: net change: x is outside C/Assistant/\n" } : { code: 0, stdout: "", stderr: "" };
  const h = harness(w, { guard });
  await h.sync.write("a.md", "a\n");
  const r = await h.sync.sync();
  assert.equal(r.ok, false);
  assert.equal(r.pushed, false);
  assert.deepEqual(r.refused, ["vault-push-guard: refused: net change: x is outside C/Assistant/"]);
  assert.equal(bareFile(w, `${A}/a.md`), null);
  assert.equal(h.raised.length, 1);
  assert.equal(h.raised[0]?.source, VAULT_SYNC_SOURCE);
  assert.equal(h.raised[0]?.key, PUSH_REFUSED_KEY);
  assert.equal(h.raised[0]?.body?.includes("x is outside"), false, "no guard text or path in the notification");
  assert.equal(h.raised[0]?.spoken, "Vault gönderimi durduruldu, Pi'deki vault kopyasına bakman gerekiyor.");
  assert.ok(h.logs.some((l) => l.includes("refused: net change")));
  // Same tip: not raised again.
  await h.sync.sync();
  assert.equal(h.raised.length, 1);
  refuse = false;
  const ok = await h.sync.sync();
  assert.equal(ok.pushed, true);
  assert.deepEqual(h.resolved, [`${VAULT_SYNC_SOURCE}:${PUSH_REFUSED_KEY}`]);
});

/** A Core run over `w` and the inbox files in `dir`: the real store, center and push rule, as index.ts wires them. */
function inboxRun(w: World, dir: string, guard: GuardRun) {
  const store = new NotificationStore({ dir, coalesceMs: 0, retryDelaysMs: [] });
  /** `raise` of every message that would alert on a phone. */
  const pushes: number[] = [];
  const center = new NotificationCenter({
    store,
    suppressions: new SuppressionStore({ dir }),
    logger: { info: () => {}, warn: () => {} },
    onRaised: inboxItemPush({ notify: (n) => void pushes.push(n.raise), answerItem: () => assert.fail("not an answer") }),
  });
  const port: SyncNotificationPort = {
    raise: (i) => center.raise(i),
    resolve: (s, k) => center.resolve(s, k),
    openRef: async (s, k) => (await store.find(s, k))?.ref,
  };
  const { sync } = harness(w, { guard, notifications: port });
  return { store, center, sync, port, pushes, item: () => store.find(VAULT_SYNC_SOURCE, PUSH_REFUSED_KEY) };
}

const refuseAll: GuardRun = async () => ({ code: 1, stdout: "", stderr: "vault-push-guard: refused: x\n" });
const headOf = (w: World): string => git(w.pi, "rev-parse", "HEAD").trim();
function inboxDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "shadow-vault-inbox-"));
  dirs.push(dir);
  return dir;
}

test("refused pushes alert once until resolved: a new tip updates the item quietly, also over a Core restart (T98.2)", async () => {
  const w = world();
  const dir = inboxDir();
  let refuse = true;
  const guard: GuardRun = (...args) => (refuse ? refuseAll : allow)(...args);

  const a = inboxRun(w, dir, guard);
  await a.sync.write("a.md", "a\n");
  await a.sync.sync();
  const told = await a.item();
  assert.deepEqual([told?.raised, told?.readAt, told?.ref], [1, null, headOf(w)]);
  assert.deepEqual(a.pushes, [1], "the first refusal alerts at once");

  // Unread, then read: another commit is refused.
  await a.sync.write("b.md", "b\n");
  await a.sync.sync();
  const second = await a.item();
  assert.notEqual(headOf(w), told?.ref);
  assert.deepEqual([second?.id, second?.raised, second?.readAt, second?.ref], [told?.id, 1, null, headOf(w)]);
  await a.center.act("phone", told?.id ?? "", "read");
  await a.sync.write("c.md", "c\n");
  await a.sync.sync();
  const third = await a.item();
  assert.deepEqual([third?.id, third?.raised, third?.readAt !== null, third?.ref], [told?.id, 1, true, headOf(w)]);
  assert.deepEqual(a.pushes, [1]);

  // A restart: the same tip, then a new one.
  const b = inboxRun(w, dir, guard);
  await b.sync.sync();
  assert.deepEqual(await b.item(), third, "same tip: untouched");
  const c = inboxRun(w, dir, guard);
  await c.sync.write("d.md", "d\n");
  await c.sync.sync();
  const fourth = await c.item();
  assert.deepEqual([fourth?.id, fourth?.raised, fourth?.readAt !== null, fourth?.ref], [told?.id, 1, true, headOf(w)]);
  assert.deepEqual([...b.pushes, ...c.pushes], []);

  // Resolved by a push; the next refusal is a new alert.
  refuse = false;
  assert.equal((await c.sync.sync()).pushed, true);
  assert.equal(await c.item(), undefined);
  refuse = true;
  await c.sync.write("e.md", "e\n");
  await c.sync.sync();
  const next = await c.item();
  assert.notEqual(next?.id, told?.id);
  assert.deepEqual([next?.raised, next?.readAt, next?.ref], [1, null, headOf(w)]);
  assert.deepEqual(c.pushes, [1]);
});

test("a refusal item the user deleted or muted does not come back for a new tip; deleted: once after a restart (T98.2)", async () => {
  const w = world();
  const dir = inboxDir();
  const a = inboxRun(w, dir, refuseAll);
  await a.sync.write("a.md", "a\n");
  await a.sync.sync();
  await a.center.act("phone", (await a.item())?.id ?? "", "delete");
  await a.sync.write("b.md", "b\n");
  await a.sync.sync();
  assert.equal(await a.item(), undefined);
  assert.deepEqual(a.pushes, [1]);

  const b = inboxRun(w, dir, refuseAll);
  await b.sync.sync();
  assert.deepEqual([(await b.item())?.raised, (await b.item())?.ref], [1, headOf(w)]);
  assert.deepEqual(b.pushes, [1]);
  await b.center.act("phone", (await b.item())?.id ?? "", "suppress");
  await b.sync.write("c.md", "c\n");
  await b.sync.sync();
  const c = inboxRun(w, dir, refuseAll);
  await c.sync.sync();
  assert.equal(await c.item(), undefined);
  assert.deepEqual([...b.pushes, ...c.pushes], [1]);
});

test("a refused commit removed by hand resolves the item without a push, so the next refusal alerts (T98.2)", async () => {
  const w = world();
  const { sync, item, pushes } = inboxRun(w, inboxDir(), refuseAll);
  await sync.write("a.md", "a\n");
  await sync.sync();
  const told = await item();
  git(w.pi, "reset", "-q", "--keep", "origin/main");
  assert.equal((await sync.sync()).ok, true);
  assert.equal(await item(), undefined);
  await sync.write("b.md", "b\n");
  await sync.sync();
  assert.notEqual((await item())?.id, told?.id);
  assert.deepEqual(pushes, [1, 1]);
});

test("a refusal after a resolve the inbox could not take still alerts (T98.2)", async () => {
  const w = world();
  let refuse = true;
  const run = inboxRun(w, inboxDir(), (...args) => (refuse ? refuseAll : allow)(...args));
  const resolve = run.port.resolve;
  await run.sync.write("a.md", "a\n");
  await run.sync.sync();
  refuse = false;
  run.port.resolve = async () => {
    throw new Error("unreadable");
  };
  await run.sync.sync();
  run.port.resolve = resolve;
  refuse = true;
  await run.sync.write("b.md", "b\n");
  await run.sync.sync();
  assert.deepEqual([(await run.item())?.raised, (await run.item())?.readAt], [2, null]);
  assert.deepEqual(run.pushes, [1, 2]);
});

test("a first refusal the inbox could not take is told in the next cycle (T98.2)", async () => {
  const w = world();
  const run = inboxRun(w, inboxDir(), refuseAll);
  const raise = run.port.raise;
  run.port.raise = async () => ({ ok: false, reason: "unavailable" });
  await run.sync.write("a.md", "a\n");
  await run.sync.sync();
  run.port.raise = raise;
  await run.sync.sync();
  assert.equal((await run.item())?.ref, headOf(w));
  assert.deepEqual(run.pushes, [1]);
});

test("a refusal is told in the next cycle when the inbox could not be read (T97.2)", async () => {
  const w = world();
  const raised: RaiseInput[] = [];
  let broken = true;
  const h = harness(w, {
    guard: async () => ({ code: 1, stdout: "", stderr: "refused\n" }),
    notifications: {
      raise: async (i) => {
        raised.push(i);
        return { ok: true, created: true, item: {} as never };
      },
      resolve: async () => undefined,
      openRef: async () => {
        if (broken) throw new Error("unreadable");
        return undefined;
      },
    },
  });
  await h.sync.write("a.md", "a\n");
  await h.sync.sync();
  assert.equal(raised.length, 0);
  broken = false;
  await h.sync.sync();
  await h.sync.sync();
  assert.equal(raised.length, 1);
});

test("push guard (injected): a guard that does not run (exit 2, missing) pushes nothing", async () => {
  const w = world();
  const h = harness(w, { guard: nodeGuard(w.pi, [join(w.root, "no-such-guard")]) });
  await h.sync.write("a.md", "a\n");
  const r = await h.sync.sync();
  assert.equal(r.ok, false);
  assert.match(r.error ?? "", /push guard: did not run/);
  assert.equal(bareFile(w, `${A}/a.md`), null);
  assert.equal(h.raised.length, 0);
});

test("push guard (real script, also as pre-push hook): allowed area change is pushed", { skip: BASH === undefined && "no bash" }, async () => {
  const w = world();
  const hooks = join(w.root, "hooks");
  mkdirSync(hooks);
  writeFileSync(join(hooks, "pre-push"), `#!/bin/sh\nexec "${fwd(BASH as string)}" "${fwd(GUARD_SCRIPT)}" pre-push "$@"\n`, { mode: 0o755 });
  git(w.pi, "config", "core.hooksPath", fwd(hooks));
  const h = harness(w, { guard: realGuard(w) });
  await h.sync.write("notes/ok.md", "ok\n");
  const r = await h.sync.sync();
  assert.equal(r.ok, true, JSON.stringify(r) + h.logs.join("\n"));
  assert.equal(r.pushed, true);
  assert.equal(bareFile(w, `${A}/notes/ok.md`), "ok\n");
  // Conflict copy goes through the guard as well.
  await h.sync.write("note.md", "assistant\n");
  userPush(w, { [`${A}/note.md`]: "user\n" });
  const r2 = await h.sync.sync();
  assert.equal(r2.pushed, true, JSON.stringify(r2) + h.logs.join("\n"));
  assert.equal(bareFile(w, `${A}/note.assistant-2026-12-08.md`), "assistant\n");
});

test("push guard (real script): a commit outside Assistant/ or in daily/ stops the push", { skip: BASH === undefined && "no bash" }, async () => {
  for (const bad of ["knowledge.md", `${A}/daily/forced.md`, `${C}/outside.md`]) {
    const w = world();
    const h = harness(w, { guard: realGuard(w) });
    const abs = join(w.pi, ...bad.split("/"));
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, "bad\n");
    git(w.pi, "add", "-f", "--", bad);
    git(w.pi, "commit", "-q", "-m", "by hand");
    await h.sync.write("fine.md", "fine\n");
    const tipBefore = git(w.bare, "rev-parse", "main").trim();
    const r = await h.sync.sync();
    assert.equal(r.pushed, false, bad);
    assert.ok((r.refused ?? []).length > 0, `${bad}: ${JSON.stringify(r)}`);
    assert.equal(git(w.bare, "rev-parse", "main").trim(), tipBefore, `${bad}: nothing pushed`);
    assert.equal(h.raised.length, 1, bad);
    assert.ok(h.logs.some((l) => l.includes("refused:")), bad);
  }
});

// ---------------------------------------------------------------- failures, restart, setup

test("network failure: the cycle reports and keeps the commit; the next cycle pushes it", async () => {
  const w = world();
  const h = harness(w);
  const url = git(w.pi, "remote", "get-url", "origin").trim();
  git(w.pi, "remote", "set-url", "origin", `file://${fwd(join(w.root, "gone.git"))}`);
  await h.sync.write("a.md", "a\n");
  const r = await h.sync.sync();
  assert.equal(r.ok, false);
  assert.match(r.error ?? "", /^fetch:/);
  assert.equal(r.committed, 1);
  assert.ok(h.logs.some((l) => l.startsWith("W [vault-sync] cycle stopped")));
  git(w.pi, "remote", "set-url", "origin", url);
  const r2 = await h.sync.sync();
  assert.equal(r2.pushed, true, JSON.stringify(r2));
  assert.equal(bareFile(w, `${A}/a.md`), "a\n");
});

test("restart: area files left uncommitted are picked up by the first cycle; other files are not", async () => {
  const w = world();
  mkdirSync(join(w.pi, A, "notes"), { recursive: true });
  writeFileSync(join(w.pi, A, "notes", "left.md"), "left\n");
  writeFileSync(join(w.pi, A, "note.md"), "changed\n");
  writeFileSync(join(w.pi, A, "x.txt"), "not a note\n");
  writeFileSync(join(w.pi, "outside.md"), "outside\n");
  const h = harness(w);
  const r = await h.sync.sync();
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.committed, 2);
  assert.equal(bareFile(w, `${A}/notes/left.md`), "left\n");
  assert.equal(bareFile(w, `${A}/note.md`), "changed\n");
  assert.equal(bareFile(w, `${A}/x.txt`), null);
  assert.equal(bareFile(w, "outside.md"), null);
});

test("checkClone / setupVault: off unless on, role prod, the clone's top folder and matching companionDir", async () => {
  const w = world();
  const base = { sync: { enabled: true, intervalMs: 60_000, guard: "/usr/local/lib/shadow-assistant/vault-push-guard" }, logger: { info() {}, warn() {} } };
  assert.deepEqual(await checkClone(w.pi, C, nodeGit(w.pi)), { ok: true });
  const on = await setupVault({ ...base, vaultDir: w.pi, companion: C, role: "prod" });
  assert.ok(on.sync && on.area);
  assert.deepEqual(on.warnings, []);

  const offFlag = await setupVault({ ...base, sync: { ...base.sync, enabled: false }, vaultDir: w.pi, companion: C, role: "prod" });
  assert.equal(offFlag.sync, undefined);
  assert.ok(offFlag.area, "the write area exists without the sync");
  assert.deepEqual(offFlag.warnings, []);

  const dev = await setupVault({ ...base, vaultDir: w.pi, companion: C, role: "dev" });
  assert.equal(dev.sync, undefined);
  assert.equal(dev.warnings.length, 1);

  // The PC's vault: a clone without shadow.companionDir.
  const pc = await setupVault({ ...base, vaultDir: w.pc, companion: C, role: "prod" });
  assert.equal(pc.sync, undefined);
  assert.match(pc.warnings[0] ?? "", /companionDir/);

  // Another companion than the clone's setting.
  const other = await setupVault({ ...base, vaultDir: w.pi, companion: "Other", role: "prod" });
  assert.equal(other.sync, undefined);

  // Not a clone; a subfolder of a clone.
  const plain = mkdtempSync(join(tmpdir(), "vault-plain-"));
  dirs.push(plain);
  assert.equal((await checkClone(plain, C, nodeGit(plain))).ok, false);
  const sub = join(w.pi, C);
  assert.match((await checkClone(sub, C, nodeGit(sub))).ok ? "" : "top", /top/);

  const noCompanion = await setupVault({ ...base, vaultDir: w.pi, companion: undefined, role: "prod" });
  assert.equal(noCompanion.sync, undefined);
  assert.equal(noCompanion.area, undefined);
});

// ---------------------------------------------------------------- vault_refresh tool

test("vault_refresh: only with a refresher; texts; a slow pull answers in time", async () => {
  const reader = new VaultReader({ root: tmpdir(), allow: [] });
  assert.equal(vaultTools(reader).some((t) => t.name === "vault_refresh"), false);
  const base = { ok: true, committed: 0, pulled: "none" as const, conflicts: [], pushed: false };
  assert.equal(refreshText(base).text, "Vault zaten güncel.");
  assert.equal(refreshText({ ...base, pulled: "fast-forward" }).text, "Vault güncellendi.");
  assert.match(refreshText({ ...base, pulled: "replayed", conflicts: [{ path: "a", copy: "b" }] }).text, /1 notta kullanıcının sürümü korundu/);
  assert.equal(refreshText({ ...base, ok: false, error: "fetch: x" }).isError, true);

  let calls = 0;
  const tools = vaultTools(reader, { refresh: async () => (calls++, { ...base, pulled: "fast-forward" }) });
  const tool = tools.find((t) => t.name === "vault_refresh");
  assert.ok(tool);
  assert.deepEqual(await tool.handler({}), { text: "Vault güncellendi.", isError: false });
  assert.equal(calls, 1);
  const slow = vaultTools(reader, { refresh: () => new Promise(() => {}) }, 20).find((t) => t.name === "vault_refresh");
  assert.match((await slow?.handler({}))?.text ?? "", /sürüyor/);
});

test("parseVaultSync: off by default, strict on/off, interval and guard path checked", () => {
  assert.deepEqual(parseVaultSync({}), { enabled: false, intervalMs: 15 * 60_000, guard: "/usr/local/lib/shadow-assistant/vault-push-guard" });
  for (const v of ["", " ", "0", "off", "NO", "false"]) assert.equal(parseVaultSync({ CORE_VAULT_SYNC: v }).enabled, false, v);
  for (const v of ["1", "on", "Yes", "TRUE"]) assert.equal(parseVaultSync({ CORE_VAULT_SYNC: v }).enabled, true, v);
  assert.throws(() => parseVaultSync({ CORE_VAULT_SYNC: "onn" }), /CORE_VAULT_SYNC/);
  assert.equal(parseVaultSync({ CORE_VAULT_SYNC_MIN: "5" }).intervalMs, 5 * 60_000);
  for (const v of ["0", "-1", "1.5", "x", "1441"]) assert.throws(() => parseVaultSync({ CORE_VAULT_SYNC_MIN: v }), /CORE_VAULT_SYNC_MIN/, v);
  assert.throws(() => parseVaultSync({ CORE_VAULT_PUSH_GUARD: "relative/guard" }), /absolute/);
});

test("close: waits only briefly for a cycle in progress", async () => {
  const w = world();
  const realGit = nodeGit(w.pi);
  const sync = new VaultSync({
    vaultDir: w.pi,
    area: new AssistantArea({ vaultDir: w.pi, companion: [C] }),
    git: async (args, o) => (args[0] === "fetch" ? new Promise(() => {}) : realGit(args, o)),
    guard: allow,
    logger: { info() {}, warn() {} },
    intervalMs: 60_000,
    timers: { set: () => 0, clear: () => {} },
  });
  void sync.sync();
  const t0 = Date.now();
  await sync.close(50);
  assert.ok(Date.now() - t0 < 2_000);
});

test("edge: one batch with a conflicting note, a clean note and a Turkish/space name: one linear commit, only the conflict gets a copy", async () => {
  const w = world();
  const h = harness(w);
  await h.sync.write("note.md", "assistant\n");
  await h.sync.write("notes/Günlük not ş.md", "yeni\n");
  await h.sync.write("clean.md", "clean\n");
  userPush(w, { [`${A}/note.md`]: "user\n" });
  const r = await h.sync.sync();
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.conflicts, [{ path: `${A}/note.md`, copy: `${A}/note.assistant-2026-12-08.md` }]);
  assert.equal(bareFile(w, `${A}/note.md`), "user\n");
  assert.equal(bareFile(w, `${A}/note.assistant-2026-12-08.md`), "assistant\n");
  assert.equal(bareFile(w, `${A}/clean.md`), "clean\n");
  assert.equal(bareFile(w, `${A}/notes/Günlük not ş.md`), "yeni\n");
  assert.equal(git(w.bare, "rev-list", "--merges", "main").trim(), "");
  assert.equal(git(w.pi, "status", "--porcelain").trim(), "");
  assert.ok(privateBlobMissing(w.pi));
});

test("edge: a second cycle with nothing to do is a no-op (no new commit, no push)", async () => {
  const w = world();
  const h = harness(w);
  await h.sync.write("note.md", "a\n");
  assert.equal((await h.sync.sync()).ok, true);
  const before = git(w.bare, "rev-parse", "main").trim();
  const r = await h.sync.sync();
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(git(w.bare, "rev-parse", "main").trim(), before);
});

test("vaultBaseEnv: the sync's git gets CREDENTIALS_DIRECTORY back after index.ts removed it", () => {
  const base: NodeJS.ProcessEnv = { PATH: "/usr/bin", HA_CORE_TOKEN: "x" };
  const withDir = gitEnv(vaultBaseEnv(base, "/run/credentials/shadow-core.service"), false);
  assert.equal(withDir.CREDENTIALS_DIRECTORY, "/run/credentials/shadow-core.service");
  assert.equal(withDir.HA_CORE_TOKEN, undefined);
  assert.equal(base.CREDENTIALS_DIRECTORY, undefined, "process.env itself is not changed");
  assert.equal(gitEnv(vaultBaseEnv(base, undefined), false).CREDENTIALS_DIRECTORY, undefined);
});
