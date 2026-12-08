/**
 * The assistant's write area in the vault (docs/13 §7.3, decision 3, T18.2):
 * `<SHADOW_VAULT_DIR>/<companion>/Assistant/`. This module is the one gate for
 * every write of the Core into the vault; nothing else in the Core writes
 * vault notes (the data folder is not vault content and has its own rules).
 *
 * A request names a path relative to the area (`notes/2026-12-08.md`,
 * `daily/2026-12-08.md`). It is refused unless every rule holds:
 *
 * Lexical (`checkAreaPath`, pure):
 *   - a plain relative forward-slash path: no leading `/`, no drive (`C:`), no
 *     backslash, no NUL or control character, no empty, `.` or `..` segment,
 *     at most MAX_AREA_PATH_CHARS characters and MAX_SEGMENT_BYTES UTF-8 bytes
 *     per name (room is left for a conflict copy's `.assistant-<date>-<n>`
 *     suffix, T18.4, below the file systems' limits);
 *   - no segment starting with `.` (hidden files, `.git`, `.obsidian`);
 *   - every segment is a name the PC (Windows, where the vault is checked out
 *     too) can hold: none of `<>:"|?*`, no trailing dot or space, not a
 *     reserved device name (`CON`, `nul.md`, `COM1`, ...); and it is in
 *     Unicode NFC form (a decomposed variant would be a second file on the Pi
 *     but the same name for the user);
 *   - the file name ends with `.md` (the area holds notes only);
 *   - a first segment equal to `daily` in any case must be exactly `daily`
 *     (`Daily/` would be committed on the Pi and land in `daily\` on the PC).
 *     `daily/` is inside the area, but outside git (T18.6): `tracked: false`.
 *
 * On disk (`resolve` / `write`), against links, junctions and case variants:
 *   - the area root's real path must equal `<real vault>/<companion>/Assistant`
 *     byte for byte (no link on the way, exact case);
 *   - from the area root down, every existing part is checked with lstat: a
 *     symbolic link (or junction) anywhere refuses the write, a folder part
 *     must be a folder, the file itself (if present) a regular file;
 *   - an existing entry whose name differs from the requested one only in case
 *     refuses the write (`notes/` vs `Notes/`: two folders on the Pi, one on
 *     the PC). Names are compared with `foldName` (upper case), which also
 *     joins `σ`/`ς`/`Σ` and `ı`/`i`/`I` like the PC's case-insensitive file
 *     system; it may refuse a few names NTFS would keep apart (fail closed);
 *   - missing folders are created one level at a time, each checked again.
 * The file is written atomically (temp file + rename: a rename replaces a link
 * that appears in the meantime instead of following it). Limit: a link swapped
 * in between the check and the write of a missing folder is not caught; the
 * only other writer under the area on the Pi is git itself (pull), and writes
 * and pulls are serialized by vault-sync.ts.
 */
import { lstat, mkdir, readdir, readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { writeFileAtomic } from "./atomic-file.js";

/** The area folder below the companion folder (decision 3). */
export const AREA_DIR = "Assistant";
/** The area's top-level folder that stays out of git (T18.6). */
export const DAILY_DIR = "daily";
export const MAX_AREA_PATH_CHARS = 270;
/** Longest name (UTF-8 bytes) a write may use; a conflict copy adds up to 25 ASCII characters. */
export const MAX_SEGMENT_BYTES = 200;
/** Limits of a conflict copy's path (T18.4): the area's own limit plus the suffix, and ext4's 255-byte names. */
export const COPY_LIMITS: PathLimits = { maxChars: 300, maxSegmentBytes: 255 };
const WRITE_LIMITS: PathLimits = { maxChars: MAX_AREA_PATH_CHARS, maxSegmentBytes: MAX_SEGMENT_BYTES };

export interface PathLimits {
  maxChars: number;
  maxSegmentBytes: number;
}

/**
 * The form two names are compared in for "same name in another case": upper
 * case (JS full mapping). Joins what a case-insensitive file system joins
 * (`ς`/`σ`/`Σ`, `ı`/`i`), over-joins a few (`ß`/`SS`): fail closed.
 */
export function foldName(name: string): string {
  return name.normalize("NFC").toUpperCase();
}
/** Upper bound of one note; a larger write is refused. */
export const MAX_AREA_FILE_BYTES = 1024 * 1024;

export class AreaWriteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AreaWriteError";
  }
}

export interface AreaPath {
  /** The checked segments below the area root. */
  segments: string[];
  /** Forward-slash path relative to the area root. */
  rel: string;
  /** False for `daily/...` (outside git, T18.6). */
  tracked: boolean;
}

// eslint-disable-next-line no-control-regex
const BAD_CHARS = /[<>:"|?*\u0000-\u001f\u007f\\]/u;
const RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/iu;

/** Why one segment is refused, or null. */
function badSegment(seg: string): string | null {
  if (seg === "" || seg === "." || seg === "..") return "empty, '.' or '..' path segment";
  if (seg.startsWith(".")) return "hidden names (starting with '.') are not written";
  if (BAD_CHARS.test(seg)) return "invalid character in path";
  if (/[. ]$/u.test(seg)) return "a name may not end with a dot or a space";
  if (RESERVED.test(seg)) return "reserved device name";
  if (seg.normalize("NFC") !== seg) return "name is not in Unicode NFC form";
  return null;
}

/**
 * The lexical rules (see the module comment). Throws AreaWriteError; the
 * message never repeats the requested path (it may come from the model).
 */
export function checkAreaPath(requested: unknown, limits: PathLimits = WRITE_LIMITS): AreaPath {
  if (typeof requested !== "string" || requested === "") throw new AreaWriteError("path is required");
  if (requested.length > limits.maxChars) throw new AreaWriteError("path is too long");
  if (requested.startsWith("/") || /^[A-Za-z]:/u.test(requested)) throw new AreaWriteError("path must be relative to the write area");
  const segments = requested.split("/");
  for (const seg of segments) {
    const bad = badSegment(seg);
    if (bad) throw new AreaWriteError(bad);
    if (Buffer.byteLength(seg, "utf8") > limits.maxSegmentBytes) throw new AreaWriteError("a name is too long");
  }
  const name = segments[segments.length - 1] as string;
  if (!name.endsWith(".md") || name === ".md") throw new AreaWriteError("only .md notes are written");
  const first = segments[0] as string;
  const isDaily = foldName(first) === foldName(DAILY_DIR);
  if (isDaily && first !== DAILY_DIR) throw new AreaWriteError("case variant of the daily folder");
  if (isDaily && segments.length === 1) throw new AreaWriteError("only .md notes are written");
  return { segments, rel: segments.join("/"), tracked: !isDaily };
}

/**
 * SHADOW_ASSISTANT_DIR as segments (the companion folder relative to the
 * vault), or null when it is not a plain relative forward-slash folder (same
 * rule as the daily mirror root, mirror.ts `resolveMirrorRoots`, and the push
 * guard's `shadow.companionDir`).
 */
export function companionSegments(raw: string | undefined): string[] | null {
  const companion = raw?.trim() ?? "";
  if (companion === "" || companion.startsWith("/") || companion.endsWith("/") || companion.includes("\\") || companion.includes("\0")) return null;
  if (/^[A-Za-z]:/u.test(companion)) return null;
  const segments = companion.split("/");
  if (segments.some((s) => s === "" || s === "." || s === "..")) return null;
  return segments;
}

const isErrno = (err: unknown, code: string): boolean => (err as NodeJS.ErrnoException | undefined)?.code === code;

export interface AssistantAreaOptions {
  vaultDir: string;
  /** SHADOW_ASSISTANT_DIR, already checked with `companionSegments`. */
  companion: string[];
  /** Test seam: the file write (default writeFileAtomic, mode 0644). */
  writeFile?: (abs: string, data: string | Uint8Array) => Promise<void>;
}

export interface AreaWriteResult extends AreaPath {
  /** Vault-relative forward-slash path (`<companion>/Assistant/<rel>`). */
  vaultRel: string;
  abs: string;
}

export class AssistantArea {
  /** `<companion>/Assistant`, vault-relative, forward slashes. */
  readonly prefix: string;
  private readonly writeFile: (abs: string, data: string | Uint8Array) => Promise<void>;

  constructor(private readonly o: AssistantAreaOptions) {
    this.prefix = [...o.companion, AREA_DIR].join("/");
    this.writeFile = o.writeFile ?? ((abs, data) => writeFileAtomic(abs, data, { mode: 0o644 }));
  }

  /** Vault-relative path of an area path (no checks). */
  vaultRel(rel: string): string {
    return `${this.prefix}/${rel}`;
  }

  /**
   * The area root's real path, created if missing. The companion folder must
   * exist; `Assistant` is created in it when no entry of that name (any case)
   * exists. The result must equal `<real vault>/<companion>/Assistant`.
   */
  private async root(): Promise<string> {
    let realVault: string;
    try {
      realVault = await realpath(this.o.vaultDir);
    } catch {
      throw new AreaWriteError("vault folder is not available");
    }
    const companionAbs = join(realVault, ...this.o.companion);
    const expected = join(companionAbs, AREA_DIR);
    let real: string;
    try {
      real = await realpath(expected);
    } catch (err) {
      if (!isErrno(err, "ENOENT")) throw new AreaWriteError("write area is not accessible");
      // Never create Assistant/ through a link or a case variant of the companion folder.
      let realCompanion: string;
      try {
        realCompanion = await realpath(companionAbs);
      } catch {
        throw new AreaWriteError("companion folder is not available");
      }
      if (realCompanion !== companionAbs) throw new AreaWriteError("companion folder is reached through a link or a case variant");
      await this.createChild(companionAbs, AREA_DIR, true);
      real = await realpath(expected);
    }
    if (real !== expected) throw new AreaWriteError("write area is reached through a link or a case variant");
    const st = await lstat(expected);
    if (!st.isDirectory()) throw new AreaWriteError("write area is not a folder");
    return expected;
  }

  /**
   * The entry `name` in `dirAbs`: "exact", "missing", or throws on a case
   * variant (another entry with the same name in any case).
   */
  private async lookup(dirAbs: string, name: string): Promise<"exact" | "missing"> {
    let names: string[];
    try {
      names = await readdir(dirAbs);
    } catch {
      throw new AreaWriteError("write area folder is not readable");
    }
    const folded = foldName(name);
    let exact = false;
    for (const n of names) {
      if (n === name) exact = true;
      else if (foldName(n) === folded) throw new AreaWriteError("a case variant of this name already exists");
    }
    return exact ? "exact" : "missing";
  }

  /** Creates folder `name` in `dirAbs` unless it exists (checked like any part). */
  private async createChild(dirAbs: string, name: string, mustBeDir: boolean): Promise<void> {
    const state = await this.lookup(dirAbs, name);
    const abs = join(dirAbs, name);
    if (state === "missing") {
      try {
        await mkdir(abs);
      } catch (err) {
        if (!isErrno(err, "EEXIST")) throw new AreaWriteError("cannot create a folder in the write area");
      }
    }
    const st = await lstat(abs);
    if (st.isSymbolicLink()) throw new AreaWriteError("a link is on the way");
    if (mustBeDir && !st.isDirectory()) throw new AreaWriteError("a path part is not a folder");
  }

  /**
   * Checks `requested` (lexical and on disk, see the module comment) and
   * creates its missing folders. Does not write.
   */
  async resolve(requested: string): Promise<AreaWriteResult> {
    const p = checkAreaPath(requested);
    const root = await this.root();
    let dir = root;
    for (const seg of p.segments.slice(0, -1)) {
      await this.createChild(dir, seg, true);
      dir = join(dir, seg);
    }
    const name = p.segments[p.segments.length - 1] as string;
    const abs = join(dir, name);
    if ((await this.lookup(dir, name)) === "exact") {
      const st = await lstat(abs);
      if (st.isSymbolicLink()) throw new AreaWriteError("the target is a link");
      if (!st.isFile()) throw new AreaWriteError("the target is not a regular file");
    }
    // Defense in depth: the folder's real path must still be the plain join.
    if ((await realpath(dir)) !== dir) throw new AreaWriteError("a link is on the way");
    return { ...p, vaultRel: this.vaultRel(p.rel), abs };
  }

  /** Checks `requested` and writes `content` there atomically. */
  async write(requested: string, content: string | Uint8Array): Promise<AreaWriteResult> {
    const size = typeof content === "string" ? Buffer.byteLength(content, "utf8") : content.byteLength;
    if (size > MAX_AREA_FILE_BYTES) throw new AreaWriteError("note is too large");
    const r = await this.resolve(requested);
    await this.writeFile(r.abs, content);
    return r;
  }

  /**
   * Like `write`, but leaves the file alone when it already holds exactly
   * `content` (T18.5: generated notes are rendered on a timer; an unchanged
   * render must not touch the file, so the sync has nothing to commit). The
   * comparison runs after every gate check, on the checked regular file.
   */
  async writeIfChanged(requested: string, content: string | Uint8Array): Promise<AreaWriteResult & { changed: boolean }> {
    const bytes = typeof content === "string" ? Buffer.from(content, "utf8") : Buffer.from(content);
    if (bytes.byteLength > MAX_AREA_FILE_BYTES) throw new AreaWriteError("note is too large");
    const r = await this.resolve(requested);
    try {
      const st = await lstat(r.abs);
      if (st.isFile() && st.size === bytes.byteLength && (await readFile(r.abs)).equals(bytes)) return { ...r, changed: false };
    } catch (err) {
      if (!isErrno(err, "ENOENT")) throw new AreaWriteError("the target is not readable");
    }
    await this.writeFile(r.abs, content);
    return { ...r, changed: true };
  }

  /**
   * Whether an existing vault-relative path (from `git status`) is a tracked
   * area file that passes every rule now (used to pick up writes that were not
   * committed before a restart). Never creates anything.
   */
  async isCommittable(vaultRel: string): Promise<AreaPath | null> {
    if (!vaultRel.startsWith(`${this.prefix}/`)) return null;
    let p: AreaPath;
    try {
      p = checkAreaPath(vaultRel.slice(this.prefix.length + 1), COPY_LIMITS);
    } catch {
      return null;
    }
    if (!p.tracked) return null;
    try {
      const root = await this.root();
      let dir = root;
      for (const seg of p.segments) {
        if ((await this.lookup(dir, seg)) !== "exact") return null;
        dir = join(dir, seg);
        const st = await lstat(dir);
        if (st.isSymbolicLink()) return null;
      }
      const st = await lstat(dir);
      if (!st.isFile()) return null;
      if ((await realpath(dir)) !== dir) return null;
    } catch {
      return null;
    }
    return p;
  }
}
