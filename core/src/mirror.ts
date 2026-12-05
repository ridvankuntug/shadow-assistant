/**
 * The Pi side of the mirror (docs/13 §7.4, M6, T13.6): lists the files of two
 * roots and serves their content in chunks to the PC service over the agent
 * channel (`mirror_list_request` / `mirror_list`, `mirror_get` / `mirror_chunk`).
 * The service compares, fetches and hands the bytes to the tray, which writes
 * the PC copy; nothing here writes.
 *
 * Roots:
 * - `data`  = the data folder (SHADOW_DATA_DIR) -> `<vault>\.shadow-assistant\` on the PC;
 * - `daily` = `<SHADOW_VAULT_DIR>/<SHADOW_ASSISTANT_DIR>/Assistant/daily/`; off
 *   (`mirror_root_unavailable`) while either setting is missing.
 * A root folder that does not exist answers `mirror_root_unavailable`, never an
 * empty list: an empty list would read as "everything was deleted". The same
 * holds when the root disappears or is replaced while it is being listed: the
 * root's real path and identity (device + inode) are taken before the walk and
 * checked again after it; a difference fails the list instead of returning the
 * part that was seen.
 *
 * Never listed, never served (so never fetched, and never a delete on the PC):
 * - the top-level `dev` folder of a root, compared case-insensitively because
 *   the PC target is case-insensitive (`DEV/x` would land in `dev\`);
 * - atomic-write temp files (atomic-file.ts `isAtomicTempName`);
 * - symbolic links (and junctions) at any depth: listing does not follow them,
 *   and a requested path whose real path differs from the plain join (a link
 *   somewhere on the way) is refused;
 * - names holding a backslash, which a forward-slash path cannot express;
 * - anything that is not a regular file or a folder (a FIFO is never opened:
 *   it is checked with lstat first and opened non-blocking where the platform
 *   has that flag, then checked again on the handle).
 *
 * Opening a file (listing and serving) is checked against a link swapped in on
 * the way after the path was checked: real path == plain join, then lstat, then
 * open (the last component without following a link), then the handle's
 * device + inode must equal the lstat and the real path must still equal the
 * plain join. A path with a link on it is refused (`mirror_bad_path`) or, when
 * listing, left out like any link; a file that keeps being replaced between the
 * checks (after a few tries) fails the request rather than being left out of a
 * list. A folder is descended into only if its real path, taken after reading
 * it, is still the plain join.
 *
 * Hashes: sha256 of the whole file, cached per root and path under
 * size + mtime + inode, so a re-list (after a reconnect too) reads only files
 * that changed. A list drops cache entries of files no longer present. A hash
 * is cached only when the file's stat is the same after hashing as before.
 *
 * Chunks: one `mirror_get` answers one `mirror_chunk` of up to
 * MIRROR_CHUNK_BYTES raw bytes from `offset`; the service asks for the next
 * offset until `final`. Every chunk carries `sha256` and `size` of the whole
 * file as it is at that read. A file that changes during a transfer therefore
 * shows a different `sha256`/`size` in a later chunk (the service abandons the
 * file for this round); a change too fast for size and mtime to show is caught
 * by the tray's hash check at `final` (`ok:false`, the next round retries).
 *
 * All I/O is async and files are hashed in bounded reads, so a large file does
 * not block the event loop or load into memory. Errors carry codes and generic
 * messages, never absolute paths or file content.
 */
import { createHash } from "node:crypto";
import { constants as fsConstants, type BigIntStats, type Dirent } from "node:fs";
import * as nodeFs from "node:fs/promises";
import { join, normalize } from "node:path";
import { isAtomicTempName } from "./atomic-file.js";

export const MIRROR_ROOTS = ["data", "daily"] as const;
export type MirrorRoot = (typeof MIRROR_ROOTS)[number];
/** docs/13 §7.4: up to 1 MiB raw per chunk (about 1.4 MB as base64). */
export const MIRROR_CHUNK_BYTES = 1024 * 1024;
/** Longest relative path accepted in a `mirror_get`. */
export const MAX_MIRROR_PATH_CHARS = 1024;
/** The folder of a root that is never mirrored (docs/13 §7.4, §7.7). */
export const MIRROR_EXCLUDED_TOP = "dev";
/** Read size while hashing. */
const HASH_READ_BYTES = 1024 * 1024;

export const MIRROR_ERROR_CODES = [
  "mirror_bad_root",
  "mirror_root_unavailable",
  "mirror_bad_path",
  "mirror_not_found",
  "mirror_bad_offset",
  "mirror_failed",
] as const;
export type MirrorErrorCode = (typeof MIRROR_ERROR_CODES)[number];

/** A refused or failed mirror request; `message` is safe to send (no absolute path, no content). */
export class MirrorError extends Error {
  constructor(
    readonly code: MirrorErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "MirrorError";
  }
}

/** One file of a root (`mirror_list`); `mtime` in epoch ms. */
export interface MirrorFileEntry {
  path: string;
  size: number;
  mtime: number;
  sha256: string;
}

/** The body of one `mirror_chunk` (the channel adds `type` and `requestId`). */
export interface MirrorChunk {
  root: MirrorRoot;
  path: string;
  sha256: string;
  size: number;
  offset: number;
  /** base64 of the raw bytes from `offset`. */
  data: string;
  final: boolean;
}

/** What the agent channel needs from the provider. */
export interface MirrorSource {
  list(root: string): Promise<MirrorFileEntry[]>;
  get(root: string, path: string, offset: number): Promise<MirrorChunk>;
}

export interface MirrorRootsConfig {
  /** Absolute folder per root; a missing root answers `mirror_root_unavailable`. */
  roots: Partial<Record<MirrorRoot, string>>;
  /** Start-log lines. */
  warnings: string[];
}

/**
 * The two roots from the resolved settings. `companion` is SHADOW_ASSISTANT_DIR:
 * the companion folder relative to the vault (docs/13 §7.3 `<companion>`), with
 * forward slashes only, no `..` segment and not absolute; otherwise `daily`
 * stays off with a warning. The rule is the same on every platform: a leading
 * `/` or `\`, a drive prefix and any backslash are refused (a backslash is a
 * separator on Windows but a name character on the Pi, and the mirror's
 * forward-slash paths cannot express it either; see `mirrorPathSegments`).
 */
export function resolveMirrorRoots(opts: { dataDir: string; vaultDir: string | undefined; companion: string | undefined }): MirrorRootsConfig {
  const roots: Partial<Record<MirrorRoot, string>> = { data: opts.dataDir };
  const warnings: string[] = [];
  const companion = opts.companion?.trim() ?? "";
  if (companion === "") return { roots, warnings };
  const segments = companion.split("/").filter((s) => s !== "");
  if (
    companion.startsWith("/") ||
    companion.includes("\\") ||
    companion.includes("\0") ||
    /^[A-Za-z]:/.test(companion) ||
    segments.length === 0 ||
    segments.some((s) => s === "." || s === "..")
  ) {
    warnings.push("SHADOW_ASSISTANT_DIR must be a forward-slash folder relative to SHADOW_VAULT_DIR without '..'; the daily mirror stays off");
    return { roots, warnings };
  }
  if (opts.vaultDir === undefined) {
    warnings.push("SHADOW_ASSISTANT_DIR is set but SHADOW_VAULT_DIR is not an existing folder; the daily mirror stays off");
    return { roots, warnings };
  }
  roots.daily = join(opts.vaultDir, ...segments, "Assistant", "daily");
  return { roots, warnings };
}

/**
 * The segments of a requested path, or null when it is not a plain relative
 * forward-slash path inside the mirrored set: empty, too long, NUL, backslash,
 * leading slash, drive prefix, empty / `.` / `..` segment, the excluded `dev`
 * folder, or an atomic-write temp file.
 */
export function mirrorPathSegments(path: string): string[] | null {
  if (path === "" || path.length > MAX_MIRROR_PATH_CHARS) return null;
  if (path.includes("\0") || path.includes("\\")) return null;
  if (path.startsWith("/") || /^[A-Za-z]:/.test(path)) return null;
  const segments = path.split("/");
  if (segments.some((s) => s === "" || s === "." || s === "..")) return null;
  if (isExcludedTop(segments[0] as string)) return null;
  if (isAtomicTempName(segments[segments.length - 1] as string)) return null;
  return segments;
}

function isExcludedTop(name: string): boolean {
  return name.toLowerCase() === MIRROR_EXCLUDED_TOP;
}

function isMirrorRoot(root: string): root is MirrorRoot {
  return (MIRROR_ROOTS as readonly string[]).includes(root);
}

function errCode(err: unknown): string | undefined {
  return typeof err === "object" && err !== null && typeof (err as { code?: unknown }).code === "string"
    ? (err as { code: string }).code
    : undefined;
}

/** Gone between seeing and opening it: not an error for a listing. */
const VANISHED = new Set(["ENOENT", "ENOTDIR"]);

/** Paths compared as the file system does (Windows: case-insensitive; the development Core runs there). */
function samePath(a: string, b: string): boolean {
  const na = normalize(a);
  const nb = normalize(b);
  return process.platform === "win32" ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

/**
 * Opens for reading without following a final symlink where the platform allows
 * it, and (POSIX) non-blocking, so a FIFO swapped in after the lstat does not
 * hang the open; the handle is then checked to be a regular file. Reads of a
 * regular file are unaffected by O_NONBLOCK.
 */
const OPEN_FLAGS =
  fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (process.platform === "win32" ? 0 : (fsConstants.O_NONBLOCK ?? 0));

/** How often an open is retried when the file is replaced between the checks (e.g. an atomic write). */
const OPEN_ATTEMPTS = 3;

/** Same file or folder: device + inode, as bigint (Windows file ids do not fit a double). */
interface Identity {
  dev: bigint;
  ino: bigint;
}
const sameIdentity = (a: Identity, b: Identity) => a.dev === b.dev && a.ino === b.ino;

/** Why a file was not opened: gone, a link on the way, not a regular file, or replaced on every try. */
type OpenRefusal = "vanished" | "link" | "not_file" | "changed";

interface RootInfo {
  name: MirrorRoot;
  /** The configured folder, as given. */
  configured: string;
  /** Its real path at the start of the request. */
  dir: string;
  id: Identity;
}

/** Test hooks: run at these points so a test can change the tree in between. */
export interface MirrorTestHooks {
  /** After a folder was read, before its real path is checked; `rel` = its segments ([] = the root). */
  afterReaddir?(rel: readonly string[]): void | Promise<void>;
  /** After the real path and lstat checks of a file, before it is opened. */
  beforeOpen?(full: string): void | Promise<void>;
}

interface CachedHash {
  size: number;
  mtimeMs: number;
  ino: number;
  sha256: string;
}

interface FileStat {
  size: number;
  mtimeMs: number;
  ino: number;
  isFile(): boolean;
}

const sameStat = (a: Omit<FileStat, "isFile">, b: Omit<FileStat, "isFile">) => a.size === b.size && a.mtimeMs === b.mtimeMs && a.ino === b.ino;

export interface MirrorProviderOptions {
  roots: Partial<Record<MirrorRoot, string>>;
  /** Raw bytes per chunk; default MIRROR_CHUNK_BYTES (tests use less). */
  chunkBytes?: number;
  /** Test hooks. */
  hooks?: MirrorTestHooks;
}

export class MirrorProvider implements MirrorSource {
  private readonly cache = new Map<string, CachedHash>();
  private readonly chunkBytes: number;
  /** Files hashed so far (cache misses); for tests and diagnostics. */
  hashCount = 0;

  constructor(private readonly opts: MirrorProviderOptions) {
    this.chunkBytes = opts.chunkBytes ?? MIRROR_CHUNK_BYTES;
  }

  /** Every file of `root` (sorted by path), with size, mtime and sha256. */
  async list(root: string): Promise<MirrorFileEntry[]> {
    const info = await this.rootDir(root);
    const { name, dir } = info;
    const out: MirrorFileEntry[] = [];
    const seen = new Set<string>();
    await this.walk(name, dir, [], out, seen);
    // A root removed or replaced during the walk makes its sub-folders and files
    // look vanished; that partial list would read as deletions on the PC.
    await this.assertRootUnchanged(info);
    const prefix = `${name}\0`;
    for (const key of [...this.cache.keys()]) {
      if (key.startsWith(prefix) && !seen.has(key)) this.cache.delete(key);
    }
    return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  }

  /** One chunk of `path` in `root` from `offset` (docs/13 §7.4; see the module comment). */
  async get(root: string, path: string, offset: number): Promise<MirrorChunk> {
    const { name, dir } = await this.rootDir(root);
    const segments = mirrorPathSegments(path);
    if (segments === null) throw new MirrorError("mirror_bad_path", "path is not allowed");
    if (!Number.isSafeInteger(offset) || offset < 0) throw new MirrorError("mirror_bad_offset", "offset out of range");
    const opened = await this.openVerified(join(dir, ...segments));
    if (typeof opened === "string") {
      // A link anywhere on the way (also one pointing back inside the root): listing never shows it.
      if (opened === "link" || opened === "changed") throw new MirrorError("mirror_bad_path", "path is not allowed");
      throw new MirrorError("mirror_not_found", "no such file");
    }
    const handle = opened;
    try {
      const st = await handle.stat();
      if (!st.isFile()) throw new MirrorError("mirror_not_found", "no such file");
      if (offset > st.size) throw new MirrorError("mirror_bad_offset", "offset out of range");
      const sha256 = await this.hashOf(name, path, handle, st);
      const length = Math.min(this.chunkBytes, st.size - offset);
      const buf = Buffer.alloc(length);
      let filled = 0;
      while (filled < length) {
        const { bytesRead } = await handle.read(buf, filled, length - filled, offset + filled);
        if (bytesRead === 0) throw new MirrorError("mirror_failed", "file changed while reading");
        filled += bytesRead;
      }
      return { root: name, path, sha256, size: st.size, offset, data: buf.toString("base64"), final: offset + length === st.size };
    } catch (err) {
      if (err instanceof MirrorError) throw err;
      throw new MirrorError("mirror_failed", "file could not be read");
    } finally {
      await handle.close().catch(() => {});
    }
  }

  /** The real folder of a root and its identity; refuses unknown, unconfigured and missing roots. */
  private async rootDir(root: string): Promise<RootInfo> {
    if (!isMirrorRoot(root)) throw new MirrorError("mirror_bad_root", "unknown root");
    const configured = this.opts.roots[root];
    if (configured === undefined) throw new MirrorError("mirror_root_unavailable", "root is not configured");
    try {
      const dir = await nodeFs.realpath(configured);
      const st = await nodeFs.stat(dir, { bigint: true });
      if (!st.isDirectory()) throw new Error("not a folder");
      return { name: root, configured, dir, id: { dev: st.dev, ino: st.ino } };
    } catch {
      throw new MirrorError("mirror_root_unavailable", "root folder is not available");
    }
  }

  /** The root still resolves to the same real folder (path and identity) as at the start of the request. */
  private async assertRootUnchanged(info: RootInfo): Promise<void> {
    try {
      const dir = await nodeFs.realpath(info.configured);
      const st = await nodeFs.stat(dir, { bigint: true });
      if (samePath(dir, info.dir) && st.isDirectory() && sameIdentity(st, info.id)) return;
    } catch {
      // Gone: the same answer as a changed root.
    }
    throw new MirrorError("mirror_root_unavailable", "root folder changed while listing");
  }

  /**
   * Opens `full` (a plain join under a real root folder) for reading, or says
   * why not; see the module comment. "changed" means the file was replaced
   * between the checks on every one of OPEN_ATTEMPTS tries. Errors other than
   * a vanished path throw `mirror_failed`.
   */
  private async openVerified(full: string): Promise<nodeFs.FileHandle | OpenRefusal> {
    for (let attempt = 1; attempt <= OPEN_ATTEMPTS; attempt++) {
      const pre = await this.checkPath(full);
      if (pre !== "ok") return pre;
      let ls: BigIntStats;
      try {
        ls = await nodeFs.lstat(full, { bigint: true });
      } catch (err) {
        if (VANISHED.has(errCode(err) ?? "")) return "vanished";
        throw new MirrorError("mirror_failed", "file could not be checked");
      }
      if (ls.isSymbolicLink()) return "link";
      // Never open what is not a regular file (a FIFO would block the open).
      if (!ls.isFile()) return "not_file";
      await this.opts.hooks?.beforeOpen?.(full);
      let handle: nodeFs.FileHandle;
      try {
        handle = await nodeFs.open(full, OPEN_FLAGS);
      } catch (err) {
        const code = errCode(err) ?? "";
        if (VANISHED.has(code)) return "vanished";
        if (code === "EISDIR") return "not_file";
        if (code === "ELOOP") return "link";
        throw new MirrorError("mirror_failed", "file could not be opened");
      }
      let keep = false;
      try {
        const hs = await handle.stat({ bigint: true });
        if (!hs.isFile()) return "not_file";
        // Another file than the one checked: a link swapped in on the way, or a replace (retried).
        if (!sameIdentity(hs, ls)) continue;
        const post = await this.checkPath(full);
        if (post !== "ok") return post;
        keep = true;
        return handle;
      } catch (err) {
        if (err instanceof MirrorError) throw err;
        throw new MirrorError("mirror_failed", "file could not be checked");
      } finally {
        if (!keep) await handle.close().catch(() => {});
      }
    }
    return "changed";
  }

  /** The real path of `full` is `full` itself (no link anywhere on the way). */
  private async checkPath(full: string): Promise<"ok" | "vanished" | "link"> {
    let real: string;
    try {
      real = await nodeFs.realpath(full);
    } catch (err) {
      const code = errCode(err) ?? "";
      if (VANISHED.has(code)) return "vanished";
      if (code === "ELOOP") return "link";
      throw new MirrorError("mirror_failed", "file could not be resolved");
    }
    return samePath(real, full) ? "ok" : "link";
  }

  /**
   * Adds the files under `dir` (relative segments `rel`) to `out`. A file or
   * folder that vanishes meanwhile is skipped (it is deleted); any other error
   * fails the whole list, because a partial list would read as deletions.
   */
  private async walk(root: MirrorRoot, dir: string, rel: string[], out: MirrorFileEntry[], seen: Set<string>): Promise<void> {
    let entries: Dirent[];
    try {
      entries = await nodeFs.readdir(dir, { withFileTypes: true });
    } catch (err) {
      if (rel.length > 0 && VANISHED.has(errCode(err) ?? "")) return;
      throw new MirrorError("mirror_failed", "folder could not be read");
    }
    await this.opts.hooks?.afterReaddir?.(rel);
    // A sub-folder swapped for a link (junction) after its parent was read: what
    // was just read may be another folder's content, so nothing under it is
    // listed (a link is never followed). Checked after reading, so the swap
    // cannot fall between the check and the read. The root is checked once, after
    // the whole walk (list).
    if (rel.length > 0 && (await this.checkPath(dir)) !== "ok") return;
    for (const entry of entries) {
      const name = entry.name;
      if (rel.length === 0 && isExcludedTop(name)) continue;
      if (name.includes("\\") || entry.isSymbolicLink()) continue;
      const segments = [...rel, name];
      if (entry.isDirectory()) {
        await this.walk(root, join(dir, name), segments, out, seen);
        continue;
      }
      if (!entry.isFile() || isAtomicTempName(name)) continue;
      const path = segments.join("/");
      const file = await this.describe(root, path, join(dir, name));
      if (file === null) continue;
      seen.add(cacheKey(root, path));
      out.push(file);
    }
  }

  /**
   * Size, mtime and hash of one listed file; null when it vanished, is no longer
   * a regular file, or has a link on its way now (not listed, like any link). A
   * file replaced on every open attempt fails the list instead: leaving it out
   * would read as its deletion.
   */
  private async describe(root: MirrorRoot, path: string, full: string): Promise<MirrorFileEntry | null> {
    const opened = await this.openVerified(full);
    if (opened === "changed") throw new MirrorError("mirror_failed", "file kept changing while it was opened");
    if (typeof opened === "string") return null;
    const handle = opened;
    try {
      const st = await handle.stat();
      const sha256 = await this.hashOf(root, path, handle, st);
      return { path, size: st.size, mtime: Math.trunc(st.mtimeMs), sha256 };
    } catch (err) {
      if (err instanceof MirrorError) throw err;
      throw new MirrorError("mirror_failed", "file could not be read");
    } finally {
      await handle.close().catch(() => {});
    }
  }

  /**
   * sha256 of the first `st.size` bytes of the open file, from the cache when
   * size, mtime and inode still match. Exactly `st.size` bytes are hashed, so an
   * append during hashing does not mix two versions; the result is cached only
   * if the stat after hashing equals `st`.
   */
  private async hashOf(root: MirrorRoot, path: string, handle: nodeFs.FileHandle, st: FileStat): Promise<string> {
    const key = cacheKey(root, path);
    const hit = this.cache.get(key);
    if (hit !== undefined && sameStat(hit, st)) return hit.sha256;
    this.hashCount += 1;
    const hash = createHash("sha256");
    const buf = Buffer.alloc(Math.min(HASH_READ_BYTES, Math.max(st.size, 1)));
    let pos = 0;
    while (pos < st.size) {
      const { bytesRead } = await handle.read(buf, 0, Math.min(buf.length, st.size - pos), pos);
      if (bytesRead === 0) throw new MirrorError("mirror_failed", "file changed while reading");
      hash.update(buf.subarray(0, bytesRead));
      pos += bytesRead;
    }
    const sha256 = hash.digest("hex");
    const after = await handle.stat();
    if (sameStat(after, st)) this.cache.set(key, { size: st.size, mtimeMs: st.mtimeMs, ino: st.ino, sha256 });
    else this.cache.delete(key);
    return sha256;
  }
}

function cacheKey(root: MirrorRoot, path: string): string {
  return `${root}\0${path}`;
}
