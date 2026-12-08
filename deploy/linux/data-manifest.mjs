#!/usr/bin/env node
// Data folder manifest for the copy rehearsal and the move (T17.2, T23.2 step 3;
// docs/05 section 7, "Copying the PC data to the Pi"). Plain Node 22, no
// modules, so the same file runs on the PC (PowerShell wrapper) and on the Pi
// (import-data.sh): both sides count and hash with the same code.
//
//   node data-manifest.mjs scan <dir> [--exclude a,b] [--out <file>]
//       JSON to stdout: every file's size and sha256 plus record counts.
//   node data-manifest.mjs snapshot <src> <dest> [--exclude a,b] [--attempts n] [--out <file>]
//       Copies <src> to the new folder <dest> (must not exist) and checks that
//       the copy is consistent: <src> scanned before and after the copy is the
//       same, and every copied file hashes as in that scan. Retries while the
//       running Core writes. <src> is only read. JSON manifest of the copy to stdout.
//   node data-manifest.mjs compare <a.json> <b.json> [--labels A,B]
//       Prints the counts side by side and the differing file names (never
//       contents). Exit 0 when files and counts are identical, 1 otherwise.
//
// What counts as a record follows the Core's own files (core/src):
//   conversations      conversations/<day>/<id>.jsonl (conversation-log.ts), one file per conversation
//   conversation_lines non-empty lines of those files (one turn record each)
//   memory_entries     bullet lines in memory/brief.md and memory/notes/*.md (memory/store.ts parseFile)
//   memory_index       entries / tombstones in memory/index.json
//   dev_notes_*        "notes" in dev-notes/tools.json and dev-notes/turns.json (dev-notes.ts)
//   notifications      "items" in notifications/notifications.json (notifications.ts)
//   usage_lines        non-empty lines of usage/*.jsonl (usage-log.ts)
//   session_devices    "devices" in sessions/devices.json (continuity.ts)
// A count is null when its file is missing; "unreadable" when it is not valid JSON.
// Atomic-write temp files (`<name>.tmp-<pid>-<8 hex>`, atomic-file.ts) are a
// write in progress: never copied, never listed. Symbolic links are refused.

import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync, existsSync, utimesSync } from "node:fs";
import { join, relative, resolve, isAbsolute, sep } from "node:path";

const ATOMIC_TEMP = /\.tmp-\d+-[0-9a-f]{8}$/;
const BULLET_RE = /^(\s*[-*+]\s+)(.*)$/;
const TRAILING_ID_RE = /\s*\^(m-[0-9a-fA-F]{6})\s*$/;

class UsageError extends Error {}

function parseArgs(argv) {
  const pos = [];
  const opt = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const v = argv[i + 1];
      if (v === undefined) throw new UsageError(`${a} needs a value`);
      opt[a.slice(2)] = v;
      i++;
    } else pos.push(a);
  }
  return { pos, opt };
}

function excludeSet(raw) {
  return new Set(
    (raw ?? "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
}

/** Relative file paths ('/' separated, sorted) under root; top-level names in `exclude` are skipped. */
function listFiles(root, exclude) {
  const out = [];
  const walk = (rel) => {
    const abs = rel ? join(root, ...rel.split("/")) : root;
    for (const ent of readdirSync(abs, { withFileTypes: true })) {
      const r = rel ? `${rel}/${ent.name}` : ent.name;
      if (!rel && exclude.has(ent.name.toLowerCase())) continue;
      const st = lstatSync(join(abs, ent.name));
      if (st.isSymbolicLink()) throw new Error(`symbolic link refused: ${r}`);
      if (st.isDirectory()) walk(r);
      else if (st.isFile()) {
        if (!ATOMIC_TEMP.test(ent.name)) out.push(r);
      } else throw new Error(`not a regular file: ${r}`);
    }
  };
  walk("");
  return out.sort();
}

function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function readJson(buf) {
  let s = buf.toString("utf8");
  if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
  return JSON.parse(s);
}

function nonEmptyLines(buf) {
  return buf
    .toString("utf8")
    .split(/\r?\n/)
    .filter((l) => l.trim() !== "").length;
}

function memoryEntries(buf) {
  let s = buf.toString("utf8");
  if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
  let n = 0;
  for (const line of s.split(/\r?\n/)) {
    const m = BULLET_RE.exec(line);
    if (!m) continue;
    let text = (m[2] ?? "").trim();
    const idm = TRAILING_ID_RE.exec(text);
    if (idm) text = text.slice(0, idm.index).trim();
    if (text !== "") n++;
  }
  return n;
}

/** Record counts from the file contents (see the header). */
function countRecords(contents) {
  const c = {
    files: contents.size,
    bytes: 0,
    conversations: 0,
    conversation_lines: 0,
    memory_entries: 0,
    memory_index_entries: null,
    memory_index_forgotten: null,
    dev_notes_tools: null,
    dev_notes_turns: null,
    notifications: null,
    usage_lines: 0,
    session_devices: null,
  };
  const json = (buf, pick) => {
    try {
      const v = pick(readJson(buf));
      return typeof v === "number" ? v : "unreadable";
    } catch {
      return "unreadable";
    }
  };
  const arrLen = (v) => (Array.isArray(v) ? v.length : undefined);
  const objLen = (v) => (v && typeof v === "object" && !Array.isArray(v) ? Object.keys(v).length : undefined);
  for (const [rel, buf] of contents) {
    c.bytes += buf.length;
    const p = rel.split("/");
    if (p[0] === "conversations" && p.length === 3 && p[2].endsWith(".jsonl")) {
      c.conversations++;
      c.conversation_lines += nonEmptyLines(buf);
    } else if (p[0] === "usage" && p.length === 2 && p[1].endsWith(".jsonl")) {
      c.usage_lines += nonEmptyLines(buf);
    } else if (rel === "memory/brief.md" || (p[0] === "memory" && p[1] === "notes" && p.length === 3 && p[2].endsWith(".md"))) {
      c.memory_entries += memoryEntries(buf);
    } else if (rel === "memory/index.json") {
      c.memory_index_entries = json(buf, (v) => objLen(v.entries));
      c.memory_index_forgotten = json(buf, (v) => arrLen(v.forgotten));
    } else if (rel === "dev-notes/tools.json") {
      c.dev_notes_tools = json(buf, (v) => arrLen(v.notes));
    } else if (rel === "dev-notes/turns.json") {
      c.dev_notes_turns = json(buf, (v) => arrLen(v.notes));
    } else if (rel === "notifications/notifications.json") {
      c.notifications = json(buf, (v) => arrLen(v.items));
    } else if (rel === "sessions/devices.json") {
      c.session_devices = json(buf, (v) => objLen(v.devices));
    }
  }
  return c;
}

function manifestOf(contents, root, exclude) {
  // No prototype: a file named `__proto__` or `constructor` is an ordinary key.
  const files = Object.create(null);
  for (const [rel, buf] of contents) files[rel] = { size: buf.length, sha256: sha256(buf) };
  return { version: 1, root, excluded: [...exclude].sort(), files, counts: countRecords(contents) };
}

function readAll(root, exclude, mtimes) {
  const contents = new Map();
  for (const rel of listFiles(root, exclude)) {
    const abs = join(root, ...rel.split("/"));
    contents.set(rel, readFileSync(abs));
    if (mtimes) mtimes.set(rel, lstatSync(abs).mtime);
  }
  return contents;
}

function sameFiles(a, b) {
  const ka = Object.keys(a);
  if (ka.length !== Object.keys(b).length) return false;
  return ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && b[k].sha256 === a[k].sha256 && b[k].size === a[k].size);
}

/** Whether `child` is `parent` or lies under it (case-insensitive on Windows). */
function inside(parent, child) {
  const norm = (x) => (process.platform === "win32" ? x.toLowerCase() : x);
  const r = relative(norm(parent), norm(child));
  return r === "" || (r !== ".." && !r.startsWith(`..${sep}`) && !isAbsolute(r));
}

function scan(root, exclude) {
  if (!lstatSync(root).isDirectory()) throw new Error(`not a folder: ${root}`);
  return manifestOf(readAll(root, exclude), root, exclude);
}

function snapshot(src, dest, exclude, attempts) {
  if (!lstatSync(src).isDirectory()) throw new Error(`not a folder: ${src}`);
  if (existsSync(dest)) throw new Error(`destination exists: ${dest}`);
  if (inside(src, dest) || inside(dest, src)) throw new Error("the destination must lie outside the source (and the other way round)");
  for (let i = 1; i <= attempts; i++) {
    let before;
    let after;
    const mtimes = new Map();
    try {
      before = readAll(src, exclude, mtimes);
      after = scan(src, exclude);
    } catch (e) {
      // A file renamed away between listing and reading (an atomic write): read again.
      if (e && e.code === "ENOENT") {
        process.stderr.write(`snapshot attempt ${i}: a file vanished while reading; retrying\n`);
        continue;
      }
      throw e;
    }
    // `before` is what we write; it is consistent when a second full read finds the same files.
    const m = manifestOf(before, src, exclude);
    if (!sameFiles(m.files, after.files)) {
      process.stderr.write(`snapshot attempt ${i}: the source changed while reading; retrying\n`);
      continue;
    }
    mkdirSync(dest, { recursive: true });
    for (const [rel, buf] of before) {
      const parts = rel.split("/");
      mkdirSync(join(dest, ...parts.slice(0, -1)), { recursive: true });
      writeFileSync(join(dest, ...parts), buf, { flag: "wx" });
      // Keep the modification time: the memory extractor picks conversation files by mtime (memory/log-source.ts).
      const mt = mtimes.get(rel);
      if (mt) utimesSync(join(dest, ...parts), mt, mt);
    }
    // Directories without files (e.g. agent/) are part of the layout; keep them.
    copyEmptyDirs(src, dest, exclude);
    const copied = scan(dest, exclude);
    if (!sameFiles(m.files, copied.files)) throw new Error("the copy does not match the source read");
    return { ...copied, root: src, snapshotAttempts: i };
  }
  throw new Error(`the source kept changing over ${attempts} attempts; try again when the Core is idle`);
}

function copyEmptyDirs(src, dest, exclude, rel = "") {
  const abs = rel ? join(src, ...rel.split("/")) : src;
  for (const ent of readdirSync(abs, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue;
    if (!rel && exclude.has(ent.name.toLowerCase())) continue;
    const r = rel ? `${rel}/${ent.name}` : ent.name;
    mkdirSync(join(dest, ...r.split("/")), { recursive: true });
    copyEmptyDirs(src, dest, exclude, r);
  }
}

function compare(a, b, labels) {
  const [la, lb] = labels;
  const keys = [...new Set([...Object.keys(a.counts), ...Object.keys(b.counts)])];
  const fmt = (v) => (v === null || v === undefined ? "-" : String(v));
  const w = Math.max(...keys.map((k) => k.length), 5);
  const lines = [];
  let countDiff = 0;
  lines.push(`${"count".padEnd(w)}  ${la.padStart(10)}  ${lb.padStart(10)}`);
  for (const k of keys) {
    const va = fmt(a.counts[k]);
    const vb = fmt(b.counts[k]);
    const mark = va === vb ? "" : "  DIFFERENT";
    if (mark) countDiff++;
    lines.push(`${k.padEnd(w)}  ${va.padStart(10)}  ${vb.padStart(10)}${mark}`);
  }
  const onlyA = [];
  const onlyB = [];
  const changed = [];
  const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
  for (const k of Object.keys(a.files)) {
    if (!has(b.files, k)) onlyA.push(k);
    else if (b.files[k].sha256 !== a.files[k].sha256 || b.files[k].size !== a.files[k].size) changed.push(k);
  }
  for (const k of Object.keys(b.files)) if (!has(a.files, k)) onlyB.push(k);
  const same = Object.keys(a.files).length - onlyA.length - changed.length;
  lines.push("");
  lines.push(`files: ${same} identical (sha256), ${changed.length} different, ${onlyA.length} only in ${la}, ${onlyB.length} only in ${lb}`);
  for (const k of changed.sort()) lines.push(`  different: ${k}`);
  for (const k of onlyA.sort()) lines.push(`  only in ${la}: ${k}`);
  for (const k of onlyB.sort()) lines.push(`  only in ${lb}: ${k}`);
  const match = countDiff === 0 && changed.length === 0 && onlyA.length === 0 && onlyB.length === 0;
  lines.push(match ? "RESULT: MATCH" : "RESULT: MISMATCH");
  return { text: lines.join("\n"), match };
}

/** The manifest as UTF-8 JSON: to --out <file> (no console code page in between), else stdout. */
function emit(manifest, out) {
  const text = `${JSON.stringify(manifest, null, 1)}\n`;
  if (out) writeFileSync(out, text, { encoding: "utf8", flag: "wx" });
  else process.stdout.write(text);
}

function main(argv) {
  const [cmd, ...rest] = argv;
  const { pos, opt } = parseArgs(rest);
  const exclude = excludeSet(opt.exclude);
  switch (cmd) {
    case "scan":
      if (pos.length !== 1) throw new UsageError("scan <dir>");
      emit(scan(resolve(pos[0]), exclude), opt.out);
      return 0;
    case "snapshot": {
      if (pos.length !== 2) throw new UsageError("snapshot <src> <dest>");
      const attempts = Number(opt.attempts ?? "5");
      if (!Number.isInteger(attempts) || attempts < 1) throw new UsageError("--attempts must be a positive integer");
      emit(snapshot(resolve(pos[0]), resolve(pos[1]), exclude, attempts), opt.out);
      return 0;
    }
    case "compare": {
      if (pos.length !== 2) throw new UsageError("compare <a.json> <b.json>");
      const labels = (opt.labels ?? "A,B").split(",");
      if (labels.length !== 2) throw new UsageError("--labels A,B");
      const load = (f) => readJson(readFileSync(f));
      const r = compare(load(pos[0]), load(pos[1]), labels);
      process.stdout.write(`${r.text}\n`);
      return r.match ? 0 : 1;
    }
    default:
      throw new UsageError("usage: data-manifest.mjs scan|snapshot|compare ...");
  }
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (e) {
  process.stderr.write(`data-manifest: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exitCode = e instanceof UsageError ? 2 : 3;
}
