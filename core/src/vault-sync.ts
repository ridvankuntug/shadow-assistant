/**
 * Vault sync of the Pi's clone (docs/13 §7.3, R6, decision 3; T18.3, T18.4).
 *
 * Off unless CORE_VAULT_SYNC is on AND SHADOW_VAULT_DIR is the top folder of a
 * git clone whose `git config shadow.companionDir` equals SHADOW_ASSISTANT_DIR
 * (the clone setup-vault.sh makes, T18.1). The PC's Core never syncs: the
 * setting is off by default there, and the user's own vault has no
 * `shadow.companionDir` either (`checkClone`).
 *
 * Writes: `write()` puts a note through the write area (vault-area.ts, T18.2)
 * and remembers its vault-relative path for the next commit (not for
 * `daily/`, which stays out of git, T18.6).
 *
 * One cycle (every CORE_VAULT_SYNC_MIN minutes; `refresh()` runs the pull part
 * at once, "hafızanı güncelle"):
 *   1. commit: `git add -- <remembered paths>` and `git commit -- <same
 *      paths>`: explicit paths only, never `git add -A`; one commit per batch.
 *      The first cycle also picks up area files left uncommitted by a restart
 *      (`git status` below the area, each path checked by the write area).
 *   2. pull: `git fetch` of the upstream branch, then
 *      - behind only: `git merge --ff-only`;
 *      - diverged: the local commits are replayed onto the remote as ONE new
 *        commit (`replay`); history stays linear, the Core never creates a
 *        merge commit (so the push guard's merge limit, T18.1, cannot apply
 *        to the Core's own pushes). Conflict rule (decision 3, T18.4): where
 *        the remote changed a path the local commits changed too, the user's
 *        (remote) version wins and the assistant's version is added beside it
 *        as `<name>.assistant-<YYYY-MM-DD>.md` (`-2`, `-3`, ... if taken).
 *        The new commit is built in a temporary index from blobs already
 *        here, then one `git reset --keep` moves the branch and the working
 *        tree: a crash before it changes nothing.
 *   3. push (timer cycles only): when ahead of the remote, the push guard runs
 *      first (`vault-push-guard check <remote> <HEAD>`, the one written rule,
 *      deploy/linux/vault-push-guard.sh). Refused (exit 1): nothing is pushed,
 *      the reasons go to the journal and the inbox gets one item (source
 *      `vault-sync`, key `push-refused`). Only the first refusal alerts; until
 *      it is resolved a new refused tip updates that item quietly (its `ref` is
 *      the newest tip, so also over a Core restart) and does not bring back one
 *      the user deleted. Resolved by the next successful push, or when nothing
 *      is left to push (the commit was removed by hand); a refusal after that
 *      alerts again. Any other exit (2, missing
 *      guard): nothing is pushed, logged, retried next cycle. Then `git push
 *      <remote> <HEAD oid>:<branch>`, where the pre-push hook runs the same
 *      rule again (second line).
 * Every git call has a time limit; any failure is logged and the cycle ends;
 * the next cycle tries again. Nothing here throws into the timer.
 *
 * Git runs with a fixed environment (`gitEnv`): no secret of the Core, only
 * CREDENTIALS_DIRECTORY (vault-ssh reads the deploy key from it), and
 * GIT_NO_LAZY_FETCH=1 except for the two commands that check out new files of
 * the sparse set (`merge --ff-only`, `reset --keep`; the sparse pattern keeps
 * `Private/` out of them).
 *
 * All writes and cycles run one at a time on one chain, so a pull never runs
 * next to a write.
 */
import { execFile } from "node:child_process";
import { lstat, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { AREA_DIR, AssistantArea, COPY_LIMITS, checkAreaPath, companionSegments, foldName, type AreaWriteResult } from "./vault-area.js";
import type { RaiseInput, RaiseResult } from "./notifications.js";
import type { ProducerTimers } from "./service-producer.js";
import type { Logger } from "./session.js";

export const VAULT_SYNC_SOURCE = "vault-sync";
export const PUSH_REFUSED_KEY = "push-refused";
export const DEFAULT_VAULT_SYNC_MIN = 15;
export const DEFAULT_PUSH_GUARD = "/usr/local/lib/shadow-assistant/vault-push-guard";
/** First cycle after the start (the Core settles first). */
export const FIRST_CYCLE_DELAY_MS = 60_000;
/** Local git commands. */
export const GIT_LOCAL_TIMEOUT_MS = 60_000;
/** fetch, push, and checkouts that may download blobs. */
export const GIT_NETWORK_TIMEOUT_MS = 180_000;
const MAX_SIDECAR_TRIES = 50;
/** Longest wait of `close()` for a cycle in progress. */
export const CLOSE_WAIT_MS = 500;

// ---------------------------------------------------------------- git runner

export interface GitOutput {
  /** Exit code; -1 when git could not run or was killed (timeout). */
  code: number;
  stdout: string;
  stderr: string;
}

export interface GitCallOptions {
  /** Allow a partial clone's on-demand blob download (default off: GIT_NO_LAZY_FETCH=1). */
  lazyFetch?: boolean;
  timeoutMs?: number;
  /** Extra environment (e.g. GIT_INDEX_FILE). */
  env?: Record<string, string>;
}

export type GitRun = (args: string[], o?: GitCallOptions) => Promise<GitOutput>;

/** Variables git may inherit; everything else (tokens, GIT_*) is left out. */
const ENV_KEEP = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "TMPDIR",
  "CREDENTIALS_DIRECTORY",
  // Windows (tests, development).
  "SystemRoot",
  "SYSTEMROOT",
  "windir",
  "ComSpec",
  "PATHEXT",
  "TEMP",
  "TMP",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "APPDATA",
  "LOCALAPPDATA",
  "ProgramData",
  "ProgramFiles",
];

/** process.env with CREDENTIALS_DIRECTORY put back for the sync's own processes only. */
export function vaultBaseEnv(base: NodeJS.ProcessEnv, credentialsDir: string | undefined): NodeJS.ProcessEnv {
  return credentialsDir ? { ...base, CREDENTIALS_DIRECTORY: credentialsDir } : base;
}

/** The environment of every git (and push guard) process of the sync. */
export function gitEnv(base: NodeJS.ProcessEnv, lazyFetch: boolean, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const k of ENV_KEEP) if (base[k] !== undefined) out[k] = base[k];
  out.LC_ALL = "C";
  out.GIT_TERMINAL_PROMPT = "0";
  // Paths given to git are names, never patterns.
  out.GIT_LITERAL_PATHSPECS = "1";
  if (!lazyFetch) out.GIT_NO_LAZY_FETCH = "1";
  return { ...out, ...extra };
}

function runProcess(file: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number): Promise<GitOutput> {
  return new Promise((resolveRun) => {
    execFile(
      file,
      args,
      { cwd, env, timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024, windowsHide: true, encoding: "utf8" },
      (err, stdout, stderr) => {
        if (!err) return resolveRun({ code: 0, stdout, stderr });
        const code = typeof (err as { code?: unknown }).code === "number" ? ((err as { code: number }).code) : -1;
        resolveRun({ code, stdout: stdout ?? "", stderr: stderr || err.message });
      },
    );
  });
}

/** git in `dir` with `gitEnv(process.env)`. */
export function nodeGit(dir: string, base: NodeJS.ProcessEnv = process.env): GitRun {
  return (args, o = {}) =>
    runProcess("git", args, dir, gitEnv(base, o.lazyFetch === true, o.env), o.timeoutMs ?? GIT_LOCAL_TIMEOUT_MS);
}

/** The push guard as `<command...> check <base> <tip>` in `dir` (exit 0 allowed, 1 refused, else error). */
export type GuardRun = (base: string, tip: string) => Promise<GitOutput>;

export function nodeGuard(dir: string, command: readonly string[], base: NodeJS.ProcessEnv = process.env): GuardRun {
  const [file, ...pre] = command;
  return (b, t) =>
    file === undefined
      ? Promise.resolve({ code: -1, stdout: "", stderr: "no push guard configured" })
      : runProcess(file, [...pre, "check", b, t], dir, gitEnv(base, false), GIT_LOCAL_TIMEOUT_MS);
}

// ---------------------------------------------------------------- clone check

export type CloneCheck = { ok: true } | { ok: false; reason: string };

/**
 * Whether `vaultDir` is the top folder of a clone set up for the sync:
 * `git rev-parse --show-toplevel` is the folder itself (not a parent repo), and
 * `git config shadow.companionDir` equals `companion` (the push guard reads the
 * same setting; with another value every push would be refused).
 */
export async function checkClone(vaultDir: string, companion: string, git: GitRun): Promise<CloneCheck> {
  const top = await git(["rev-parse", "--show-toplevel"]);
  if (top.code !== 0) return { ok: false, reason: "SHADOW_VAULT_DIR is not a git clone" };
  let same: boolean;
  try {
    same = (await realpath(top.stdout.trim())) === (await realpath(vaultDir));
  } catch {
    same = false;
  }
  if (!same) return { ok: false, reason: "SHADOW_VAULT_DIR is not the top folder of its git clone" };
  const cfg = await git(["config", "--get", "shadow.companionDir"]);
  if (cfg.code !== 0 || cfg.stdout.replace(/\r?\n$/u, "") !== companion) {
    return { ok: false, reason: "git config shadow.companionDir of the clone does not equal SHADOW_ASSISTANT_DIR (setup-vault.sh install sets it)" };
  }
  return { ok: true };
}

// ---------------------------------------------------------------- the sync

export interface SyncNotificationPort {
  raise(input: RaiseInput): Promise<RaiseResult>;
  resolve(source: string, key: string): Promise<unknown>;
  /** `ref` of the open item of a key; undefined without one. Rejects while the inbox cannot be read. */
  openRef?(source: string, key: string): Promise<string | undefined>;
}

export interface VaultSyncOptions {
  /** The clone's top folder (SHADOW_VAULT_DIR). */
  vaultDir: string;
  area: AssistantArea;
  git: GitRun;
  guard: GuardRun;
  notifications?: SyncNotificationPort;
  logger: Logger;
  /** Timer cycle (commit, pull, push). */
  intervalMs: number;
  firstDelayMs?: number;
  timers?: ProducerTimers;
  /** Local date of a conflict copy's name. */
  now?: () => Date;
}

export type PullOutcome = "none" | "fast-forward" | "replayed";

export interface SyncReport {
  ok: boolean;
  /** Files in this cycle's batch commit. */
  committed: number;
  pulled: PullOutcome;
  /** Vault-relative paths where the user's version won (T18.4). */
  conflicts: { path: string; copy: string | null }[];
  pushed: boolean;
  /** The push guard's reasons when it refused. */
  refused?: string[];
  /** `<stage>: <text>` when the cycle stopped on an error. */
  error?: string;
}

class CycleError extends Error {}

interface Upstream {
  branch: string;
  remote: string;
  /** refs/heads/<name> on the remote. */
  merge: string;
  /** The local remote-tracking ref. */
  tracking: string;
}

interface RawEntry {
  mode: string;
  oid: string;
  status: string;
}

const ZERO_OID = /^0+$/u;
const REMOTE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;

/** `YYYY-MM-DD` in local time. */
export function localDate(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** `notes/x.md` -> `notes/x.assistant-<date>.md` (n > 1: `...-<date>-<n>.md`). */
export function sidecarName(areaRel: string, date: string, n = 1): string {
  const stem = areaRel.slice(0, -".md".length);
  return `${stem}.assistant-${date}${n > 1 ? `-${n}` : ""}.md`;
}

export interface TreeEntry {
  /** The entry's own name (last path part). */
  name: string;
  mode: string;
  oid: string;
}

/** Parses `git ls-tree -z <tree> -- <dir>/` output, keyed by folded name (`foldName`). */
export function parseTree(out: string): Map<string, TreeEntry> {
  const map = new Map<string, TreeEntry>();
  for (const line of out.split("\0")) {
    const tab = line.indexOf("\t");
    if (tab < 0) continue;
    const [mode = "", , oid = ""] = line.slice(0, tab).split(" ");
    const path = line.slice(tab + 1);
    const name = path.slice(path.lastIndexOf("/") + 1);
    map.set(foldName(name), { name, mode, oid });
  }
  return map;
}

/** Parses `git diff-tree -r -z --raw --no-renames` output. */
export function parseRaw(out: string): Map<string, RawEntry> {
  const map = new Map<string, RawEntry>();
  const parts = out.split("\0");
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const meta = parts[i] as string;
    const path = parts[i + 1] as string;
    if (!meta.startsWith(":")) break;
    const [, newMode = "", , newOid = "", status = ""] = meta.slice(1).split(" ");
    map.set(path, { mode: newMode, oid: newOid, status: status.slice(0, 1) });
  }
  return map;
}

export class VaultSync {
  private readonly pending = new Set<string>();
  private chain: Promise<unknown> = Promise.resolve();
  private timer: unknown;
  private closed = false;
  private recovered = false;
  /** Newest refused tip the inbox was told of; undefined while no refusal is open (the next one alerts). */
  private refusedTip: string | undefined;
  /** `refusedTip` was taken over from the item an earlier run left open (T97.2). */
  private refusedTipAdopted = false;
  /** Whether a refusal item may be open (unknown at start: resolved by the first good push). */
  private refusalMayBeOpen = true;
  private readonly timers: ProducerTimers;

  constructor(private readonly o: VaultSyncOptions) {
    this.timers = o.timers ?? { set: (fn, ms) => setTimeout(fn, ms), clear: (h) => clearTimeout(h as NodeJS.Timeout) };
  }

  get intervalMs(): number {
    return this.o.intervalMs;
  }

  /** Paths waiting for the next commit (vault-relative). */
  pendingPaths(): string[] {
    return [...this.pending].sort();
  }

  start(): void {
    if (this.closed || this.timer !== undefined) return;
    this.schedule(this.o.firstDelayMs ?? FIRST_CYCLE_DELAY_MS);
  }

  private schedule(ms: number): void {
    if (this.closed) return;
    this.timer = this.timers.set(() => {
      this.timer = undefined;
      void this.sync().finally(() => this.schedule(this.o.intervalMs));
    }, ms);
  }

  /**
   * Stops the timer and waits at most `waitMs` for the write or cycle in
   * progress, so a slow fetch or push never eats the shutdown budget of the
   * other closes. A cycle cut off by the exit leaves a consistent clone: every
   * step is one git command, and the replay's only change is one `reset`.
   */
  async close(waitMs = CLOSE_WAIT_MS): Promise<void> {
    this.closed = true;
    if (this.timer !== undefined) this.timers.clear(this.timer);
    this.timer = undefined;
    let t: NodeJS.Timeout | undefined;
    await Promise.race([this.chain.catch(() => {}), new Promise<void>((res) => (t = setTimeout(res, waitMs)))]);
    clearTimeout(t);
  }

  private locked<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => {});
    return run;
  }

  /**
   * Writes a note into the write area (`rel` relative to `Assistant/`); a
   * tracked path is committed with the next cycle. Throws AreaWriteError when
   * the gate refuses.
   */
  write(rel: string, content: string | Uint8Array): Promise<AreaWriteResult> {
    return this.locked(async () => {
      const r = await this.o.area.write(rel, content);
      if (r.tracked) this.pending.add(r.vaultRel);
      return r;
    });
  }

  /**
   * `write`, but an unchanged file is not touched and not queued for a commit
   * (T18.5, generated notes; AssistantArea.writeIfChanged).
   */
  writeIfChanged(rel: string, content: string | Uint8Array): Promise<AreaWriteResult & { changed: boolean }> {
    return this.locked(async () => {
      const r = await this.o.area.writeIfChanged(rel, content);
      if (r.changed && r.tracked) this.pending.add(r.vaultRel);
      return r;
    });
  }

  /** Commit + pull now, no push ("hafızanı güncelle"). */
  refresh(): Promise<SyncReport> {
    return this.locked(() => this.cycle(false));
  }

  /** A full cycle now (the timer's): commit, pull, push. */
  sync(): Promise<SyncReport> {
    return this.locked(() => this.cycle(true));
  }

  // ------------------------------------------------------------ cycle

  private async cycle(push: boolean): Promise<SyncReport> {
    const report: SyncReport = { ok: false, committed: 0, pulled: "none", conflicts: [], pushed: false };
    try {
      const up = await this.upstream();
      if (!this.recovered) {
        await this.recoverUncommitted();
        this.recovered = true;
      }
      report.committed = await this.commitPending();
      await this.must("fetch", ["fetch", "--quiet", "--no-tags", up.remote, `+${up.merge}:${up.tracking}`], { timeoutMs: GIT_NETWORK_TIMEOUT_MS });
      const remote = await this.revParse(up.tracking);
      let head = await this.revParse("HEAD");
      if (head !== remote) {
        if (await this.isAncestor(head, remote)) {
          await this.must("merge", ["merge", "--ff-only", "--quiet", remote], { lazyFetch: true, timeoutMs: GIT_NETWORK_TIMEOUT_MS });
          report.pulled = "fast-forward";
        } else if (!(await this.isAncestor(remote, head))) {
          report.conflicts = await this.replay(head, remote);
          report.pulled = "replayed";
        }
        head = await this.revParse("HEAD");
      }
      if (head === remote) await this.refusalOver();
      else if (push) await this.push(up, remote, head, report);
      report.ok = report.refused === undefined;
      if (report.committed > 0 || report.pulled !== "none" || report.pushed) {
        this.o.logger.info(
          `[vault-sync] ${push ? "cycle" : "refresh"}: ${report.committed} file(s) committed, pull ${report.pulled}${report.conflicts.length > 0 ? `, ${report.conflicts.length} conflict(s)` : ""}${report.pushed ? ", pushed" : ""}`,
        );
      }
    } catch (err) {
      report.error = err instanceof CycleError ? err.message : `unexpected: ${err instanceof Error ? err.message : String(err)}`;
      this.o.logger.warn(`[vault-sync] ${push ? "cycle" : "refresh"} stopped, retried next cycle: ${report.error}`);
    }
    return report;
  }

  private async must(stage: string, args: string[], o?: GitCallOptions): Promise<string> {
    const r = await this.o.git(args, o);
    if (r.code !== 0) throw new CycleError(`${stage}: ${oneLine(r.stderr) || `git exit ${r.code}`}`);
    return r.stdout;
  }

  private async revParse(ref: string): Promise<string> {
    return (await this.must("rev-parse", ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])).trim();
  }

  private async isAncestor(a: string, b: string): Promise<boolean> {
    const r = await this.o.git(["merge-base", "--is-ancestor", a, b]);
    if (r.code === 0) return true;
    if (r.code === 1) return false;
    throw new CycleError(`merge-base: ${oneLine(r.stderr) || `git exit ${r.code}`}`);
  }

  private async upstream(): Promise<Upstream> {
    const b = await this.o.git(["symbolic-ref", "--quiet", "--short", "HEAD"]);
    if (b.code !== 0) throw new CycleError("branch: HEAD is not on a branch");
    const branch = b.stdout.trim();
    const remote = (await this.o.git(["config", "--get", `branch.${branch}.remote`])).stdout.trim();
    const merge = (await this.o.git(["config", "--get", `branch.${branch}.merge`])).stdout.trim();
    if (!REMOTE_RE.test(remote) || !merge.startsWith("refs/heads/") || merge.length <= "refs/heads/".length) {
      throw new CycleError(`branch: ${branch} has no upstream branch`);
    }
    return { branch, remote, merge, tracking: `refs/remotes/${remote}/${merge.slice("refs/heads/".length)}` };
  }

  /** Area files left modified or untracked (a restart before the commit): back to `pending`. */
  private async recoverUncommitted(): Promise<void> {
    const prefix = `${this.o.area.prefix}/`;
    const out = await this.must("status", ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", prefix]);
    let found = 0;
    for (const entry of out.split("\0")) {
      if (entry.length < 4) continue;
      const xy = entry.slice(0, 2);
      const path = entry.slice(3);
      if (xy.includes("D")) continue;
      if (await this.o.area.isCommittable(path)) {
        if (!this.pending.has(path)) found++;
        this.pending.add(path);
      }
    }
    if (found > 0) this.o.logger.info(`[vault-sync] ${found} uncommitted area file(s) found at start; committed with this cycle`);
  }

  /** One commit of the remembered paths; returns how many files it holds. */
  private async commitPending(): Promise<number> {
    if (this.pending.size === 0) return 0;
    const batch = [...this.pending].sort();
    const files: string[] = [];
    for (const p of batch) {
      try {
        const st = await lstat(join(this.o.vaultDir, ...p.split("/")));
        if (st.isFile()) files.push(p);
      } catch {
        // Gone since the write: nothing to commit for it.
      }
    }
    if (files.length > 0) {
      await this.must("add", ["add", "--", ...files]);
      const staged = await this.o.git(["diff", "--cached", "--quiet", "--", ...files]);
      if (staged.code === 1) {
        await this.must("commit", ["commit", "--quiet", "--no-edit", "-m", `assistant: update ${files.length} note(s)`, "--", ...files]);
      } else if (staged.code !== 0) {
        throw new CycleError(`diff: ${oneLine(staged.stderr) || `git exit ${staged.code}`}`);
      } else {
        files.length = 0;
      }
    }
    for (const p of batch) this.pending.delete(p);
    return files.length;
  }

  /**
   * Diverged: the local commits (base..head) as one new commit on `remote`;
   * conflicts per decision 3. Returns the conflicts.
   */
  private async replay(head: string, remote: string): Promise<{ path: string; copy: string | null }[]> {
    const base = (await this.must("merge-base", ["merge-base", head, remote])).trim();
    const local = parseRaw(await this.must("diff-tree", ["diff-tree", "-r", "-z", "--raw", "--no-renames", base, head]));
    const theirs = parseRaw(await this.must("diff-tree", ["diff-tree", "-r", "-z", "--raw", "--no-renames", base, remote]));
    const prefix = `${this.o.area.prefix}/`;
    const date = localDate(this.o.now?.() ?? new Date());
    const ops: { path: string; mode: string; oid: string | null }[] = [];
    const conflicts: { path: string; copy: string | null }[] = [];
    /** Folded vault paths this replay adds (no two may differ only in case). */
    const taken = new Set<string>();
    /**
     * Folded paths of every local change, decided before any copy name is
     * chosen: a copy never takes the name of a local note handled later in
     * this loop (that `add` would fail on every cycle). Folding also covers a
     * folder renamed to another case (`canon` only changes case).
     */
    const localNames = new Set([...local.keys()].map(foldName));
    const listings = new Map<string, Map<string, TreeEntry>>();
    /** The remote's entries of one folder, by folded name. */
    const list = async (dir: string): Promise<Map<string, TreeEntry>> => {
      let m = listings.get(dir);
      if (m === undefined) {
        m = parseTree(await this.must("ls-tree", ["ls-tree", "-z", remote, "--", `${dir}/`]));
        listings.set(dir, m);
      }
      return m;
    };
    /**
     * `areaRel` with its folders in the remote's case (a folder the user
     * renamed to another case is followed), plus the remote's entry at the
     * file name: `exact` (same bytes) or `clash` (same name in another case).
     */
    const canon = async (areaRel: string): Promise<{ rel: string; exact?: TreeEntry; clash?: TreeEntry }> => {
      const segs = areaRel.split("/");
      const out: string[] = [];
      let dir = this.o.area.prefix;
      for (let i = 0; i < segs.length; i++) {
        const seg = segs[i] as string;
        const m = (await list(dir)).get(foldName(seg));
        if (i === segs.length - 1) {
          out.push(seg);
          const rel = out.join("/");
          if (m === undefined) return { rel };
          return m.name === seg ? { rel, exact: m } : { rel, clash: m };
        }
        if (m === undefined) return { rel: [...out, ...segs.slice(i)].join("/") };
        out.push(m.name);
        dir = `${dir}/${m.name}`;
      }
      return { rel: out.join("/") };
    };
    const add = (path: string, mode: string, oid: string) => {
      const f = foldName(path);
      if (taken.has(f)) throw new CycleError("replay: two notes differ only in case");
      taken.add(f);
      ops.push({ path, mode, oid });
    };
    /** A free `<name>.assistant-<date>[-n].md` beside `areaRel` (already in the remote's folder case). */
    const copyFor = async (areaRel: string, oid: string, mode: string): Promise<string> => {
      const slash = areaRel.lastIndexOf("/");
      const dir = slash < 0 ? this.o.area.prefix : `${prefix}${areaRel.slice(0, slash)}`;
      for (let n = 1; n <= MAX_SIDECAR_TRIES; n++) {
        const candidate = sidecarName(areaRel, date, n);
        try {
          checkAreaPath(candidate, COPY_LIMITS);
        } catch {
          break;
        }
        const full = `${prefix}${candidate}`;
        const name = candidate.slice(slash + 1);
        if (taken.has(foldName(full)) || localNames.has(foldName(full)) || (await list(dir)).has(foldName(name))) continue;
        add(full, mode, oid);
        return full;
      }
      throw new CycleError("replay: no free name for a conflict copy");
    };

    for (const [path, l] of local) {
      // The Core's own commits only hold tracked area files; anything else is not replayed.
      let areaRel = "";
      let inArea = path.startsWith(prefix);
      if (inArea) {
        areaRel = path.slice(prefix.length);
        try {
          inArea = checkAreaPath(areaRel, COPY_LIMITS).tracked;
        } catch {
          inArea = false;
        }
      }
      if (!inArea) {
        // Same answer the push guard would give; the user is told (R6).
        await this.raiseRefused(head);
        throw new CycleError("replay: local commits change a path outside the write area or in daily/; nothing pushed (fix the clone by hand)");
      }
      const deleted = l.status === "D" || ZERO_OID.test(l.oid);
      const r = theirs.get(path);
      const rDeleted = r !== undefined && (r.status === "D" || ZERO_OID.test(r.oid));
      if (deleted) {
        // The user's version wins: a note the user changed again stays.
        if (r === undefined) ops.push({ path, mode: l.mode, oid: null });
        else if (!rDeleted) conflicts.push({ path, copy: null });
        continue;
      }
      if (l.mode !== "100644" && l.mode !== "100755") throw new CycleError("replay: a local change is not a regular file");
      const c = await canon(areaRel);
      const target = `${prefix}${c.rel}`;
      if (c.clash !== undefined) {
        // The user has this note under another case: theirs wins, ours goes beside it.
        const slash = c.rel.lastIndexOf("/");
        const userRel = `${slash < 0 ? "" : `${c.rel.slice(0, slash)}/`}${c.clash.name}`;
        if (c.clash.oid === l.oid) continue;
        conflicts.push({ path, copy: await copyFor(userRel, l.oid, l.mode) });
        continue;
      }
      if (r === undefined && target === path) {
        add(path, l.mode, l.oid);
        continue;
      }
      const there = c.exact;
      if (there === undefined && target !== path && r === undefined) {
        // The user only renamed a folder to another case (and did not touch
        // this note: a new one, or one the remote has no change for): follow it.
        // When the remote changed or deleted the note (`r`), the user's version
        // wins below, as for a note deleted without a folder rename.
        add(target, l.mode, l.oid);
        continue;
      }
      if (there !== undefined && there.oid === l.oid && there.mode === l.mode) continue;
      // Changed or deleted by the user: the user's version stays, the assistant's goes beside it.
      conflicts.push({ path, copy: await copyFor(c.rel, l.oid, l.mode) });
    }

    const gitDir = (await this.must("rev-parse", ["rev-parse", "--absolute-git-dir"])).trim();
    const index = join(gitDir, "shadow-replay.index");
    const env = { GIT_INDEX_FILE: index };
    try {
      await rm(index, { force: true });
      await this.must("read-tree", ["read-tree", remote], { env });
      for (const op of ops) {
        if (op.oid === null) await this.must("update-index", ["update-index", "--force-remove", "--", op.path], { env });
        else await this.must("update-index", ["update-index", "--add", "--cacheinfo", `${op.mode},${op.oid},${op.path}`], { env });
      }
      const tree = (await this.must("write-tree", ["write-tree", "--missing-ok"], { env })).trim();
      const msg =
        conflicts.length > 0
          ? `assistant: replay local notes onto ${remote.slice(0, 12)} (${conflicts.length} conflict(s): user's version kept)`
          : `assistant: replay local notes onto ${remote.slice(0, 12)}`;
      const commit = (await this.must("commit-tree", ["commit-tree", tree, "-p", remote, "-m", msg])).trim();
      // A commit made by hand meanwhile would be dropped by the reset: stop instead (next cycle replays it,
      // or refuses it when it is outside the area). The remaining window is the reset itself.
      if ((await this.revParse("HEAD")) !== head) throw new CycleError("replay: the branch moved meanwhile; retried next cycle");
      // One step for the branch and the working tree; refuses (changes nothing) if a local edit would be lost.
      await this.must("reset", ["reset", "--keep", commit], { lazyFetch: true, timeoutMs: GIT_NETWORK_TIMEOUT_MS });
    } finally {
      await rm(index, { force: true }).catch(() => {});
    }
    for (const c of conflicts) {
      this.o.logger.warn(
        `[vault-sync] conflict on ${c.path}: the user's version is kept${c.copy ? `, the assistant's is in ${c.copy}` : " (the assistant had deleted it)"}`,
      );
    }
    return conflicts;
  }

  private async push(up: Upstream, remote: string, head: string, report: SyncReport): Promise<void> {
    if (!(await this.isAncestor(remote, head))) throw new CycleError("push: HEAD is not ahead of the remote");
    const g = await this.o.guard(remote, head);
    if (g.code === 1) {
      const reasons = g.stderr
        .split(/\r?\n/u)
        .map((l) => l.trim())
        .filter((l) => l !== "");
      report.refused = reasons;
      this.o.logger.warn(`[vault-sync] push refused by the push guard; nothing was pushed (${head.slice(0, 12)}):`);
      for (const r of reasons) this.o.logger.warn(`[vault-sync]   ${r}`);
      await this.raiseRefused(head);
      return;
    }
    if (g.code !== 0) throw new CycleError(`push guard: did not run (exit ${g.code}): ${oneLine(g.stderr)}; nothing was pushed`);
    await this.must("push", ["push", "--porcelain", "--no-follow-tags", up.remote, `${head}:${up.merge}`], { timeoutMs: GIT_NETWORK_TIMEOUT_MS });
    report.pushed = true;
    await this.refusalOver();
  }

  /** No refused commit is waiting any more: the item goes away, the next refusal alerts. */
  private async refusalOver(): Promise<void> {
    this.refusedTip = undefined;
    // An item that could not be resolved below is not taken over: the next refusal is news.
    this.refusedTipAdopted = true;
    if (!this.refusalMayBeOpen || !this.o.notifications) return;
    try {
      await this.o.notifications.resolve(VAULT_SYNC_SOURCE, PUSH_REFUSED_KEY);
      this.refusalMayBeOpen = false;
    } catch {
      // Retried in the next cycle with nothing refused.
    }
  }

  private async raiseRefused(tip: string): Promise<void> {
    this.refusalMayBeOpen = true;
    if (!this.o.notifications) return;
    try {
      if (!this.refusedTipAdopted) {
        this.refusedTip = await this.o.notifications.openRef?.(VAULT_SYNC_SOURCE, PUSH_REFUSED_KEY);
        this.refusedTipAdopted = true;
      }
      if (this.refusedTip === tip) return;
      const r = await this.o.notifications.raise({
        source: VAULT_SYNC_SOURCE,
        key: PUSH_REFUSED_KEY,
        title: "Vault gönderimi durduruldu",
        body:
          `Pi'deki vault kopyası, asistanın yazma alanı (${AREA_DIR}/) dışında ya da günlük özet klasöründe bir değişiklik ` +
          "göndermek üzereydi. Hiçbir şey gönderilmedi. Ayrıntı Pi çekirdeğinin günlüğünde.",
        spoken: "Vault gönderimi durduruldu, Pi'deki vault kopyasına bakman gerekiyor.",
        // Told already: a quiet update, and only of an item the user has not deleted.
        ...(this.refusedTip === undefined ? { renotify: true } : { onlyIfExists: true }),
        ref: tip,
      });
      if (!r.ok && r.reason === "unavailable") return; // Told in the next cycle.
      this.refusedTip = tip;
    } catch {
      // Told in the next cycle.
    }
  }
}

function oneLine(s: string): string {
  return s.replace(/\s+/gu, " ").trim().slice(0, 300);
}

// ---------------------------------------------------------------- startup

export interface VaultSetup {
  /** The write area (T18.2): with SHADOW_VAULT_DIR and a valid SHADOW_ASSISTANT_DIR. */
  area?: AssistantArea;
  /** The sync (T18.3): only with CORE_VAULT_SYNC on, role prod and a checked clone. */
  sync?: VaultSync;
  /** One start-log line. */
  status: string;
  /** Warn lines (a setting that keeps the sync off). */
  warnings: string[];
}

export interface VaultSetupOptions {
  sync: { enabled: boolean; intervalMs: number; guard: string };
  vaultDir: string | undefined;
  /** SHADOW_ASSISTANT_DIR. */
  companion: string | undefined;
  role: "prod" | "dev";
  notifications?: SyncNotificationPort;
  logger: Logger;
  /**
   * $CREDENTIALS_DIRECTORY as systemd set it. index.ts removes it from
   * process.env at start, so the git and guard processes get it from here
   * (vault-ssh reads the deploy key from it).
   */
  credentialsDir?: string;
  /** Test seams. */
  git?: GitRun;
  guard?: GuardRun;
  timers?: ProducerTimers;
}

/**
 * The write area and, when every condition holds, the sync. Never throws: a
 * condition that fails keeps the sync off with a warning (fail closed: no
 * commit, no push).
 */
export async function setupVault(o: VaultSetupOptions): Promise<VaultSetup> {
  const warnings: string[] = [];
  const segments = companionSegments(o.companion);
  const area = o.vaultDir !== undefined && segments !== null ? new AssistantArea({ vaultDir: o.vaultDir, companion: segments }) : undefined;
  const off = (why: string, warn: boolean): VaultSetup => {
    if (warn) warnings.push(`CORE_VAULT_SYNC is on but the vault sync stays off: ${why}`);
    return { ...(area ? { area } : {}), status: `vault sync: off (${why})`, warnings };
  };
  if (!o.sync.enabled) return off("CORE_VAULT_SYNC not on", false);
  if (o.role !== "prod") return off("the development Core never writes the vault", true);
  if (o.vaultDir === undefined || area === undefined || segments === null) {
    return off("needs SHADOW_VAULT_DIR and a plain relative SHADOW_ASSISTANT_DIR", true);
  }
  const base = vaultBaseEnv(process.env, o.credentialsDir);
  const git = o.git ?? nodeGit(o.vaultDir, base);
  const clone = await checkClone(o.vaultDir, segments.join("/"), git);
  if (!clone.ok) return off(clone.reason, true);
  const sync = new VaultSync({
    vaultDir: o.vaultDir,
    area,
    git,
    guard: o.guard ?? nodeGuard(o.vaultDir, [o.sync.guard], base),
    ...(o.notifications ? { notifications: o.notifications } : {}),
    logger: o.logger,
    intervalMs: o.sync.intervalMs,
    ...(o.timers ? { timers: o.timers } : {}),
  });
  return {
    area,
    sync,
    status: `vault sync: on, every ${o.sync.intervalMs / 60_000} min (commit, pull, push through ${o.sync.guard})`,
    warnings,
  };
}
