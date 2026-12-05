/**
 * The Pi side of the mirror (docs/13 §7.4, T13.6): roots, path rules, listing
 * (path, size, mtime, sha256), the hash cache (size + mtime), chunked serving,
 * deletions as absence, the `dev/` exception and atomic-write temp files; a
 * root removed or replaced during a list, links swapped in between the checks
 * and the open (test hooks), FIFOs.
 * Temp folders only; the channel frames are tested in agent-channel.test.ts.
 */
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  MIRROR_CHUNK_BYTES,
  MirrorError,
  MirrorProvider,
  mirrorPathSegments,
  resolveMirrorRoots,
  type MirrorErrorCode,
  type MirrorProvider as Provider,
} from "../src/mirror.js";

const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function freshDir(): string {
  const d = mkdtempSync(join(tmpdir(), "shadow-mirror-"));
  dirs.push(d);
  return d;
}

function put(root: string, rel: string, data: string | Buffer): void {
  const full = join(root, ...rel.split("/"));
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, data);
}

const sha = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

async function rejectsWith(p: Promise<unknown>, code: MirrorErrorCode, label: string = code): Promise<void> {
  await assert.rejects(p, (err: unknown) => {
    assert.ok(err instanceof MirrorError, label);
    assert.equal(err.code, code, label);
    return true;
  });
}

/** Fetches a whole file chunk by chunk, as the service does; checks sha256/size stay the same. */
async function fetchAll(m: Provider, root: string, path: string): Promise<{ bytes: Buffer; sha256: string; size: number; chunks: number }> {
  const parts: Buffer[] = [];
  let offset = 0;
  let first: { sha256: string; size: number } | undefined;
  for (let chunks = 1; ; chunks++) {
    const c = await m.get(root, path, offset);
    assert.equal(c.offset, offset);
    assert.equal(c.path, path);
    first ??= { sha256: c.sha256, size: c.size };
    assert.deepEqual({ sha256: c.sha256, size: c.size }, first, "every chunk carries the same file identity");
    const data = Buffer.from(c.data, "base64");
    parts.push(data);
    offset += data.length;
    if (c.final) {
      assert.equal(offset, c.size);
      return { bytes: Buffer.concat(parts), ...first, chunks };
    }
    assert.ok(data.length > 0, "a non-final chunk moves forward");
  }
}

// ---------------------------------------------------------------- roots and paths

test("roots: data is the data folder; daily is <vault>/<companion>/Assistant/daily only with both settings", () => {
  const data = join("x", "data");
  const vault = join("x", "vault");
  assert.deepEqual(resolveMirrorRoots({ dataDir: data, vaultDir: vault, companion: undefined }), { roots: { data }, warnings: [] });
  assert.deepEqual(resolveMirrorRoots({ dataDir: data, vaultDir: vault, companion: "  " }), { roots: { data }, warnings: [] });
  assert.deepEqual(resolveMirrorRoots({ dataDir: data, vaultDir: vault, companion: "Comp/Sub" }).roots, {
    data,
    daily: join(vault, "Comp", "Sub", "Assistant", "daily"),
  });
  for (const bad of ["../out", "a/../b", "/abs", "C:/x", "C:x", ".", "\\\\server\\share", "\\abs", "Comp\\Sub"]) {
    const r = resolveMirrorRoots({ dataDir: data, vaultDir: vault, companion: bad });
    assert.equal(r.roots.daily, undefined, bad);
    assert.equal(r.warnings.length, 1, bad);
  }
  const noVault = resolveMirrorRoots({ dataDir: data, vaultDir: undefined, companion: "Comp" });
  assert.equal(noVault.roots.daily, undefined);
  assert.match(noVault.warnings[0] as string, /SHADOW_VAULT_DIR/);
});

test("paths: only plain relative forward-slash paths outside dev/ and temp files", () => {
  assert.deepEqual(mirrorPathSegments("a.json"), ["a.json"]);
  assert.deepEqual(mirrorPathSegments("conversations/2026-12-01/s.jsonl"), ["conversations", "2026-12-01", "s.jsonl"]);
  assert.deepEqual(mirrorPathSegments("x/dev/y"), ["x", "dev", "y"], "only the top-level dev folder is excluded");
  assert.deepEqual(mirrorPathSegments("devices.json"), ["devices.json"]);
  for (const bad of [
    "",
    "/etc/passwd",
    "../x",
    "a/../../x",
    "a/./b",
    "a//b",
    "a/",
    "C:/x",
    "c:x",
    "a\\b",
    "\\\\server\\share\\x",
    "a\0b",
    "dev/dropped-writes.jsonl",
    "Dev/x",
    "DEV/x",
    "dev",
    "a/b.json.tmp-12-deadbeef",
    "x".repeat(1025),
  ]) {
    assert.equal(mirrorPathSegments(bad), null, JSON.stringify(bad));
  }
});

// ---------------------------------------------------------------- listing

test("list: every file with relative path, size, mtime and sha256, sorted; no folders", async () => {
  const root = freshDir();
  put(root, "a.json", '{"v":1}');
  put(root, "conversations/2026-12-01/s1.jsonl", "line\n");
  put(root, "memory/state.json", "{}");
  put(root, ".gitignore", "*\n");
  mkdirSync(join(root, "empty-folder"));
  // .5 s: exact in binary, so the seconds-as-double that utimes passes on loses
  // nothing (a value like .123 s comes back as ...122.99 ms on Linux and truncates to 122).
  utimesSync(join(root, "a.json"), new Date(1_700_000_000_000), new Date(1_700_000_000_500));
  const m = new MirrorProvider({ roots: { data: root } });
  const files = await m.list("data");
  assert.deepEqual(
    files.map((f) => f.path),
    [".gitignore", "a.json", "conversations/2026-12-01/s1.jsonl", "memory/state.json"],
  );
  const a = files.find((f) => f.path === "a.json");
  assert.deepEqual(a, { path: "a.json", size: 7, mtime: 1_700_000_000_500, sha256: sha('{"v":1}') });
  const s1 = files.find((f) => f.path.endsWith("s1.jsonl"));
  assert.equal(s1?.sha256, sha("line\n"));
  assert.equal(s1?.size, 5);
});

test("list: dev/ (any case) and atomic-write temp files are never listed", async () => {
  const root = freshDir();
  put(root, "keep.json", "1");
  put(root, "dev/dropped-writes.jsonl", "x");
  put(root, "dev/conversations/2026-12-01/s.jsonl", "x");
  put(root, "DEV/x.json", "x");
  put(root, "keep.json.tmp-123-deadbeef", "half");
  put(root, "sub/state.json.tmp-9-0a0b0c0d", "half");
  put(root, "sub/real.json", "2");
  put(root, "sub/dev/inner.json", "3");
  const m = new MirrorProvider({ roots: { data: root } });
  assert.deepEqual(
    (await m.list("data")).map((f) => f.path),
    ["keep.json", "sub/dev/inner.json", "sub/real.json"],
  );
});

test("list: a folder link (junction on Windows) is not followed and cannot be fetched through", async () => {
  const root = freshDir();
  const outside = freshDir();
  put(outside, "secret.txt", "outside");
  put(root, "in.txt", "in");
  // A junction needs no privilege on Windows; elsewhere "junction" is a plain directory symlink.
  symlinkSync(outside, join(root, "linkdir"), "junction");
  // A link that points back inside the root is not followed either.
  symlinkSync(join(root, "inner"), join(root, "loop"), "junction");
  put(root, "inner/x.txt", "x");
  const m = new MirrorProvider({ roots: { data: root } });
  assert.deepEqual((await m.list("data")).map((f) => f.path), ["in.txt", "inner/x.txt"]);
  await rejectsWith(m.get("data", "linkdir/secret.txt", 0), "mirror_bad_path", "escape through the link");
  await rejectsWith(m.get("data", "loop/x.txt", 0), "mirror_bad_path", "link back inside the root");
});

test("list: a file symlink is not listed or served", async (t) => {
  const root = freshDir();
  const outside = freshDir();
  put(outside, "secret.txt", "outside");
  put(root, "in.txt", "in");
  try {
    symlinkSync(join(outside, "secret.txt"), join(root, "link.txt"), "file");
  } catch {
    t.skip("file symlinks need a privilege on this machine");
    return;
  }
  const m = new MirrorProvider({ roots: { data: root } });
  assert.deepEqual((await m.list("data")).map((f) => f.path), ["in.txt"]);
  await rejectsWith(m.get("data", "link.txt", 0), "mirror_bad_path");
});

test("deleted files: absent from the next list (that absence is the delete signal)", async () => {
  const root = freshDir();
  put(root, "a.json", "a");
  put(root, "sub/b.json", "b");
  const m = new MirrorProvider({ roots: { data: root } });
  assert.deepEqual((await m.list("data")).map((f) => f.path), ["a.json", "sub/b.json"]);
  rmSync(join(root, "sub"), { recursive: true });
  assert.deepEqual((await m.list("data")).map((f) => f.path), ["a.json"]);
  await rejectsWith(m.get("data", "sub/b.json", 0), "mirror_not_found");
  // Recreated with the same size: hashed again (the cache entry went with the deletion).
  const before = m.hashCount;
  put(root, "sub/b.json", "c");
  const again = await m.list("data");
  assert.equal(m.hashCount, before + 1);
  assert.equal(again.find((f) => f.path === "sub/b.json")?.sha256, sha("c"));
});

test("dev/ exception: nothing under dev/ is listed or served, so it never produces a delete", async () => {
  const root = freshDir();
  put(root, "a.json", "a");
  const m = new MirrorProvider({ roots: { data: root } });
  const first = await m.list("data");
  put(root, "dev/dropped-writes.jsonl", "x");
  const second = await m.list("data");
  assert.deepEqual(second, first, "a new dev/ file changes nothing");
  rmSync(join(root, "dev"), { recursive: true });
  assert.deepEqual(await m.list("data"), first, "removing dev/ changes nothing either");
  put(root, "dev/x.json", "x");
  await rejectsWith(m.get("data", "dev/x.json", 0), "mirror_bad_path");
  await rejectsWith(m.get("data", "DEV/x.json", 0), "mirror_bad_path");
});

// ---------------------------------------------------------------- races (test hooks)

test("list: a root removed or replaced during the walk fails the list, never a partial one", async () => {
  for (const how of ["removed", "replaced"] as const) {
    const parent = freshDir();
    const root = join(parent, "root");
    put(root, "a.json", "a");
    put(root, "sub/b.json", "b");
    put(root, "sub2/c.json", "c");
    let fired = false;
    const m = new MirrorProvider({
      roots: { data: root },
      hooks: {
        afterReaddir(rel) {
          if (fired || rel.length !== 1) return;
          fired = true;
          if (how === "removed") {
            rmSync(root, { recursive: true });
          } else {
            renameSync(root, join(parent, "old"));
            mkdirSync(root);
          }
        },
      },
    });
    await rejectsWith(m.list("data"), "mirror_root_unavailable", how);
    assert.ok(fired, how);
  }
});

test("list: a sub-folder swapped for a link after it was read is not listed through", async () => {
  const root = freshDir();
  const outside = freshDir();
  put(root, "keep.txt", "k");
  put(root, "sub/a.txt", "inside");
  put(outside, "a.txt", "outside");
  let fired = false;
  const m = new MirrorProvider({
    roots: { data: root },
    hooks: {
      afterReaddir(rel) {
        if (fired || rel.join("/") !== "sub") return;
        fired = true;
        renameSync(join(root, "sub"), join(root, "sub-real"));
        symlinkSync(outside, join(root, "sub"), "junction");
      },
    },
  });
  const files = await m.list("data");
  assert.ok(fired);
  assert.deepEqual(
    files.map((f) => f.path),
    ["keep.txt"],
    "nothing under the link, and no outside content",
  );
});

test("get: a folder on the way swapped for a link between the checks and the open is refused", async () => {
  const root = freshDir();
  const outside = freshDir();
  put(root, "sub/f.txt", "inside");
  put(outside, "f.txt", "outside");
  let fired = false;
  const m = new MirrorProvider({
    roots: { data: root },
    hooks: {
      beforeOpen() {
        if (fired) return;
        fired = true;
        renameSync(join(root, "sub"), join(root, "sub-real"));
        symlinkSync(outside, join(root, "sub"), "junction");
      },
    },
  });
  await rejectsWith(m.get("data", "sub/f.txt", 0), "mirror_bad_path");
  assert.ok(fired);
});

test("open: a file replaced once between the checks is retried; replaced every time fails the request", async () => {
  const root = freshDir();
  put(root, "s.json", "old");
  let replacements = 0;
  let every = false;
  const replace = () => {
    if (!every && replacements > 0) return;
    replacements += 1;
    // An atomic write: a new file (new inode) renamed over the old one.
    put(root, "s.json.new", `v${replacements}`);
    renameSync(join(root, "s.json.new"), join(root, "s.json"));
  };
  const m = new MirrorProvider({ roots: { data: root }, hooks: { beforeOpen: replace } });
  assert.deepEqual(
    (await m.list("data")).map((f) => [f.path, f.sha256]),
    [["s.json", sha("v1")]],
    "listed with the new content, not left out (that would read as a delete)",
  );
  every = true;
  await rejectsWith(m.list("data"), "mirror_failed", "list");
  await rejectsWith(m.get("data", "s.json", 0), "mirror_bad_path", "get");
});

test(
  "FIFO: never opened in a blocking way, not listed, not served",
  { skip: process.platform === "win32" ? "no FIFOs on Windows" : false, timeout: 10_000 },
  async () => {
    const root = freshDir();
    put(root, "a.txt", "a");
    execFileSync("mkfifo", [join(root, "pipe")]);
    const m = new MirrorProvider({ roots: { data: root } });
    assert.deepEqual((await m.list("data")).map((f) => f.path), ["a.txt"]);
    await rejectsWith(m.get("data", "pipe", 0), "mirror_not_found");
    // Swapped in after the lstat: the non-blocking open returns and the handle check refuses it.
    put(root, "b.txt", "b");
    const swapping = new MirrorProvider({
      roots: { data: root },
      hooks: {
        beforeOpen(full) {
          if (!full.endsWith("b.txt")) return;
          rmSync(full);
          execFileSync("mkfifo", [full]);
        },
      },
    });
    await rejectsWith(swapping.get("data", "b.txt", 0), "mirror_not_found");
  },
);

// ---------------------------------------------------------------- cache

test("cache: a re-list hashes only files whose size or mtime changed", async () => {
  const root = freshDir();
  for (let i = 0; i < 5; i++) put(root, `f${i}.txt`, `content ${i}`);
  const m = new MirrorProvider({ roots: { data: root } });
  const first = await m.list("data");
  assert.equal(m.hashCount, 5);
  // After a drop and reconnect the service lists again: nothing is re-read.
  assert.deepEqual(await m.list("data"), first);
  assert.equal(m.hashCount, 5, "unchanged files are not hashed again");
  // One file changes (same size, new mtime): only that one is hashed again.
  put(root, "f2.txt", "CONTENT 2");
  utimesSync(join(root, "f2.txt"), new Date(), new Date(Date.now() + 5_000));
  const third = await m.list("data");
  assert.equal(m.hashCount, 6);
  const changed = third.filter((f, i) => f.sha256 !== first[i]?.sha256);
  assert.deepEqual(changed.map((f) => f.path), ["f2.txt"]);
  assert.equal(changed[0]?.sha256, sha("CONTENT 2"));
  // A size change alone is enough too.
  put(root, "f4.txt", "longer content 4");
  await m.list("data");
  assert.equal(m.hashCount, 7);
  // Serving a listed file uses the cached hash.
  await m.get("data", "f0.txt", 0);
  assert.equal(m.hashCount, 7);
});

// ---------------------------------------------------------------- serving

test("first sync: an empty target gets every file; chunks reassemble to the source bytes", async () => {
  const root = freshDir();
  const big = randomBytes(10_000);
  put(root, "big.bin", big);
  put(root, "exact.bin", randomBytes(3_000));
  put(root, "empty.txt", "");
  put(root, "notes/a.md", "# a\n");
  const m = new MirrorProvider({ roots: { data: root }, chunkBytes: 1_000 });
  const files = await m.list("data");
  assert.equal(files.length, 4);
  for (const f of files) {
    const got = await fetchAll(m, "data", f.path);
    assert.equal(got.sha256, f.sha256, f.path);
    assert.equal(got.size, f.size, f.path);
    assert.equal(sha(got.bytes), f.sha256, `${f.path}: reassembled bytes equal the source`);
  }
  assert.equal((await fetchAll(m, "data", "big.bin")).chunks, 10);
  assert.equal((await fetchAll(m, "data", "exact.bin")).chunks, 3, "a size that is a multiple of the chunk ends on a full chunk");
  const empty = await m.get("data", "empty.txt", 0);
  assert.deepEqual({ data: empty.data, final: empty.final, size: empty.size }, { data: "", final: true, size: 0 });
});

test("chunks: default size is 1 MiB raw; one get answers one chunk", async () => {
  const root = freshDir();
  const data = randomBytes(MIRROR_CHUNK_BYTES + 10);
  put(root, "x.bin", data);
  const m = new MirrorProvider({ roots: { data: root } });
  const c0 = await m.get("data", "x.bin", 0);
  assert.equal(Buffer.from(c0.data, "base64").length, MIRROR_CHUNK_BYTES);
  assert.equal(c0.final, false);
  const c1 = await m.get("data", "x.bin", MIRROR_CHUNK_BYTES);
  assert.deepEqual(Buffer.from(c1.data, "base64"), data.subarray(MIRROR_CHUNK_BYTES));
  assert.equal(c1.final, true);
  assert.equal(c1.sha256, sha(data));
});

test("a file that changes during a transfer shows another sha256/size in the next chunk", async () => {
  const root = freshDir();
  put(root, "s.jsonl", "a".repeat(2_500));
  const m = new MirrorProvider({ roots: { data: root }, chunkBytes: 1_000 });
  const c0 = await m.get("data", "s.jsonl", 0);
  put(root, "s.jsonl", "b".repeat(2_600));
  const c1 = await m.get("data", "s.jsonl", 1_000);
  assert.notEqual(c1.sha256, c0.sha256);
  assert.notEqual(c1.size, c0.size);
  assert.equal(c1.sha256, sha("b".repeat(2_600)));
});

test("get errors: unknown root, unconfigured or missing root, bad path, missing file, folder, offset", async () => {
  const root = freshDir();
  put(root, "a.json", "abc");
  put(root, "sub/b.json", "b");
  const m = new MirrorProvider({ roots: { data: root } });
  await rejectsWith(m.get("vault", "a.json", 0), "mirror_bad_root");
  await rejectsWith(m.list("Data"), "mirror_bad_root");
  await rejectsWith(m.get("daily", "a.json", 0), "mirror_root_unavailable", "daily not configured");
  await rejectsWith(new MirrorProvider({ roots: { data: join(root, "missing") } }).list("data"), "mirror_root_unavailable", "missing root folder");
  await rejectsWith(new MirrorProvider({ roots: { data: join(root, "a.json") } }).list("data"), "mirror_root_unavailable", "root is a file");
  for (const bad of ["../a.json", "sub/../a.json", "/a.json", join(root, "a.json"), "sub\\b.json", "a.json.tmp-1-deadbeef"]) {
    await rejectsWith(m.get("data", bad, 0), "mirror_bad_path", bad);
  }
  await rejectsWith(m.get("data", "nope.json", 0), "mirror_not_found");
  await rejectsWith(m.get("data", "a.json/x", 0), "mirror_not_found", "a file used as a folder");
  await rejectsWith(m.get("data", "sub", 0), "mirror_not_found", "a folder");
  await rejectsWith(m.get("data", "a.json", 4), "mirror_bad_offset");
  await rejectsWith(m.get("data", "a.json", -1), "mirror_bad_offset");
  await rejectsWith(m.get("data", "a.json", 1.5), "mirror_bad_offset");
  const end = await m.get("data", "a.json", 3);
  assert.deepEqual({ data: end.data, final: end.final }, { data: "", final: true }, "offset at the end: empty final chunk");
  // Messages never hold the absolute folder.
  await assert.rejects(m.get("data", "nope.json", 0), (err: Error) => !err.message.includes(root));
});

// ---------------------------------------------------------------- scope

test("scope: data = the data folder, daily = <companion>/Assistant/daily of the vault, nothing else of the vault", async () => {
  const vault = freshDir();
  const data = join(vault, ".shadow-assistant");
  put(data, "usage/2026-12-01.jsonl", "{}\n");
  put(vault, "Comp/Assistant/daily/2026-12-01.md", "# day\n");
  put(vault, "Comp/Assistant/notes/n.md", "not mirrored");
  put(vault, "Comp/other.md", "not mirrored");
  put(vault, "top.md", "not mirrored");
  const { roots } = resolveMirrorRoots({ dataDir: data, vaultDir: vault, companion: "Comp" });
  const m = new MirrorProvider({ roots });
  assert.deepEqual((await m.list("data")).map((f) => f.path), ["usage/2026-12-01.jsonl"]);
  assert.deepEqual((await m.list("daily")).map((f) => f.path), ["2026-12-01.md"]);
  assert.equal(Buffer.from((await m.get("daily", "2026-12-01.md", 0)).data, "base64").toString(), "# day\n");
  await rejectsWith(m.get("daily", "../notes/n.md", 0), "mirror_bad_path");
  // The same relative name in two roots is two cache entries.
  put(data, "2026-12-01.md", "other");
  const fromData = await m.list("data");
  assert.equal(fromData.find((f) => f.path === "2026-12-01.md")?.sha256, sha("other"));
  assert.equal((await m.list("daily"))[0]?.sha256, sha("# day\n"));
});

// ---------------------------------------------------------------- edges

test("chunks: a file of exactly 1 MiB is one final chunk; 1 MiB + 0 offset-at-end gives an empty final chunk", async () => {
  const root = freshDir();
  const data = randomBytes(MIRROR_CHUNK_BYTES);
  put(root, "exact.bin", data);
  const m = new MirrorProvider({ roots: { data: root } });
  const c = await m.get("data", "exact.bin", 0);
  assert.equal(c.final, true);
  assert.deepEqual(Buffer.from(c.data, "base64"), data);
  const end = await m.get("data", "exact.bin", MIRROR_CHUNK_BYTES);
  assert.deepEqual({ data: end.data, final: end.final }, { data: "", final: true });
});

test("unicode file and folder names are listed and served", async () => {
  const root = freshDir();
  put(root, "günlük/öğle yemeği-ş.md", "içerik\n");
  const m = new MirrorProvider({ roots: { data: root } });
  const files = await m.list("data");
  assert.deepEqual(files.map((f) => f.path), ["günlük/öğle yemeği-ş.md"]);
  const got = await fetchAll(m, "data", "günlük/öğle yemeği-ş.md");
  assert.equal(got.bytes.toString(), "içerik\n");
});
