/**
 * The assistant's write area (T18.2, docs/13 §7.3): lexical rules, the daily
 * folder, links / junctions on the way, case variants, the area root itself.
 * Temp folders only.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { AreaWriteError, AssistantArea, COPY_LIMITS, MAX_AREA_FILE_BYTES, checkAreaPath, companionSegments, foldName } from "../src/vault-area.js";

const COMPANION = "🔮 850-Companion";
const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function vault(): { root: string; area: AssistantArea; areaDir: string } {
  const root = mkdtempSync(join(tmpdir(), "vault-area-"));
  dirs.push(root);
  mkdirSync(join(root, COMPANION), { recursive: true });
  return { root, area: new AssistantArea({ vaultDir: root, companion: [COMPANION] }), areaDir: join(root, COMPANION, "Assistant") };
}

/** A folder link: a junction on Windows (no privilege needed), a symlink elsewhere. */
function linkDir(target: string, path: string): void {
  symlinkSync(target, path, process.platform === "win32" ? "junction" : "dir");
}

const refused = async (p: Promise<unknown>, re?: RegExp) => {
  await assert.rejects(p, (err: unknown) => {
    assert.ok(err instanceof AreaWriteError, String(err));
    if (re) assert.match((err as Error).message, re);
    return true;
  });
};

test("checkAreaPath: plain relative .md paths pass; daily is untracked", () => {
  assert.deepEqual(checkAreaPath("notes/2026-12-08.md"), { segments: ["notes", "2026-12-08.md"], rel: "notes/2026-12-08.md", tracked: true });
  assert.equal(checkAreaPath("hafıza özeti.md").tracked, true);
  assert.equal(checkAreaPath("daily/2026-12-08.md").tracked, false);
  assert.equal(checkAreaPath("notes/daily/x.md").tracked, true, "only the top-level daily folder is out of git");
});

test("checkAreaPath: refuses traversal, absolute, hidden, odd names, case variants of daily", () => {
  const bad = [
    "",
    "../x.md",
    "notes/../../x.md",
    "./x.md",
    "notes//x.md",
    "/etc/x.md",
    "C:/x.md",
    "c:x.md",
    "notes\\x.md",
    ".git/x.md",
    ".hidden.md",
    "notes/.obsidian/x.md",
    "x.txt",
    "x.MD",
    "x",
    "a:b.md",
    "a*b.md",
    "a?.md",
    "a\u0001.md",
    "notes./x.md",
    "notes /x.md",
    "con.md",
    "NUL.md",
    "lpt1/x.md",
    "Daily/x.md",
    "DAILY/x.md",
    "dAiLy/x.md",
    "daily.md/",
    "cafe\u0301.md",
    `${"a".repeat(300)}.md`,
    `${"ş".repeat(101)}.md`,
  ];
  for (const p of bad) assert.throws(() => checkAreaPath(p), AreaWriteError, JSON.stringify(p));
  assert.throws(() => checkAreaPath(undefined), AreaWriteError);
  assert.throws(() => checkAreaPath(42), AreaWriteError);
});

test("companionSegments: the same rule as the daily mirror root", () => {
  assert.deepEqual(companionSegments(COMPANION), [COMPANION]);
  assert.deepEqual(companionSegments(" a/b "), ["a", "b"]);
  for (const v of [undefined, "", " ", "/abs", "a/", "a//b", "../a", "a/./b", "a\\b", "C:/x", "c:x"]) {
    assert.equal(companionSegments(v), null, String(v));
  }
});

test("write: creates Assistant/ and folders, writes the note, returns the vault path", async () => {
  const v = vault();
  const r = await v.area.write("notes/ilk not.md", "merhaba\n");
  assert.equal(r.vaultRel, `${COMPANION}/Assistant/notes/ilk not.md`);
  assert.equal(r.tracked, true);
  assert.equal(readFileSync(join(v.areaDir, "notes", "ilk not.md"), "utf8"), "merhaba\n");
  // Overwrite in place.
  await v.area.write("notes/ilk not.md", "ikinci\n");
  assert.equal(readFileSync(join(v.areaDir, "notes", "ilk not.md"), "utf8"), "ikinci\n");
  const d = await v.area.write("daily/2026-12-08.md", "gün\n");
  assert.equal(d.tracked, false);
  assert.ok(existsSync(join(v.areaDir, "daily", "2026-12-08.md")));
});

test("write: refuses a note over the size limit and invalid paths before touching the disk", async () => {
  const v = vault();
  await refused(v.area.write("x.md", Buffer.alloc(MAX_AREA_FILE_BYTES + 1)), /too large/);
  await refused(v.area.write("../escape.md", "x"));
  assert.equal(existsSync(join(v.root, COMPANION, "escape.md")), false);
  assert.equal(existsSync(v.areaDir), false, "nothing created for a refused path");
});

test("write: refuses a folder link (symlink / junction) inside the area; the target is untouched", async () => {
  const v = vault();
  const outside = mkdtempSync(join(tmpdir(), "vault-outside-"));
  dirs.push(outside);
  mkdirSync(v.areaDir);
  linkDir(outside, join(v.areaDir, "notes"));
  await refused(v.area.write("notes/x.md", "x"), /link/);
  assert.equal(existsSync(join(outside, "x.md")), false);
  // A link deeper down.
  mkdirSync(join(v.areaDir, "a"));
  linkDir(outside, join(v.areaDir, "a", "b"));
  await refused(v.area.write("a/b/c/x.md", "x"), /link/);
  assert.equal(existsSync(join(outside, "c")), false);
});

test("write: refuses when the target file itself is a symlink", async (t) => {
  const v = vault();
  mkdirSync(v.areaDir);
  const outside = join(v.root, "outside.md");
  writeFileSync(outside, "keep");
  try {
    symlinkSync(outside, join(v.areaDir, "x.md"), "file");
  } catch (err) {
    t.skip(`file symlinks not available here (${(err as NodeJS.ErrnoException).code})`);
    return;
  }
  await refused(v.area.write("x.md", "changed"), /link/);
  assert.equal(readFileSync(outside, "utf8"), "keep");
});

test("write: refuses when Assistant/ itself (or the companion folder) is reached through a link", async () => {
  const v = vault();
  const elsewhere = mkdtempSync(join(tmpdir(), "vault-elsewhere-"));
  dirs.push(elsewhere);
  linkDir(elsewhere, v.areaDir);
  await refused(v.area.write("x.md", "x"), /link|case/);
  assert.equal(existsSync(join(elsewhere, "x.md")), false);

  const v2 = vault();
  const other = mkdtempSync(join(tmpdir(), "vault-companion-"));
  dirs.push(other);
  linkDir(other, join(v2.root, "linked"));
  const area = new AssistantArea({ vaultDir: v2.root, companion: ["linked"] });
  await refused(area.write("x.md", "x"), /link|case/);
  assert.equal(existsSync(join(other, "Assistant")), false);
});

test("write: refuses case variants of existing names (folder, file, Assistant/, the companion)", async () => {
  const v = vault();
  mkdirSync(join(v.areaDir, "Notes"), { recursive: true });
  await refused(v.area.write("notes/x.md", "x"), /case variant/);
  writeFileSync(join(v.areaDir, "Notes", "X.md"), "user");
  await refused(v.area.write("Notes/x.md", "x"), /case variant/);
  assert.equal(readFileSync(join(v.areaDir, "Notes", "X.md"), "utf8"), "user");
  // The exact names work.
  await v.area.write("Notes/X.md", "assistant");

  const v2 = vault();
  mkdirSync(join(v2.root, COMPANION, "assistant"));
  await refused(v2.area.write("x.md", "x"), /case/);

  const v3 = vault();
  const lower = new AssistantArea({ vaultDir: v3.root, companion: [COMPANION.toLowerCase()] });
  await refused(lower.write("x.md", "x"));
});

test("write: a missing companion folder or vault is refused, nothing is created", async () => {
  const v = vault();
  const area = new AssistantArea({ vaultDir: v.root, companion: ["missing"] });
  await refused(area.write("x.md", "x"));
  assert.equal(existsSync(join(v.root, "missing")), false);
  const gone = new AssistantArea({ vaultDir: join(v.root, "nope"), companion: [COMPANION] });
  await refused(gone.write("x.md", "x"), /vault folder/);
});

test("isCommittable: only existing, tracked, regular area files with exact names", async () => {
  const v = vault();
  await v.area.write("notes/a.md", "a");
  await v.area.write("daily/d.md", "d");
  assert.ok(await v.area.isCommittable(`${COMPANION}/Assistant/notes/a.md`));
  assert.equal(await v.area.isCommittable(`${COMPANION}/Assistant/daily/d.md`), null);
  assert.equal(await v.area.isCommittable(`${COMPANION}/Assistant/notes/missing.md`), null);
  assert.equal(await v.area.isCommittable(`${COMPANION}/Assistant/Notes/a.md`), null);
  assert.equal(await v.area.isCommittable(`${COMPANION}/other.md`), null);
  assert.equal(await v.area.isCommittable("k.md"), null);
  writeFileSync(join(v.areaDir, "notes", "a.md.tmp-1-abcdef01"), "temp");
  assert.equal(await v.area.isCommittable(`${COMPANION}/Assistant/notes/a.md.tmp-1-abcdef01`), null);
});

test("foldName and limits: Greek sigma forms and dotless i are one name; copies get extra room", async () => {
  assert.equal(foldName("Σ.md"), foldName("ς.md"));
  assert.equal(foldName("σ.md"), foldName("ς.md"));
  assert.equal(foldName("ılık.md"), foldName("ILIK.md"));
  const v = vault();
  mkdirSync(v.areaDir);
  writeFileSync(join(v.areaDir, "Σ.md"), "user");
  await refused(v.area.write("ς.md", "x"), /case variant/);
  assert.equal(readFileSync(join(v.areaDir, "Σ.md"), "utf8"), "user");
  // The longest write name and path plus the longest copy suffix still pass the copy limits.
  checkAreaPath(`${"a".repeat(197)}.md`);
  checkAreaPath(`${"a".repeat(197)}.assistant-2026-12-08-50.md`, COPY_LIMITS);
  checkAreaPath(`${"b/".repeat(132)}ccc.md`);
  checkAreaPath(`${"b/".repeat(132)}ccc.assistant-2026-12-08-50.md`, COPY_LIMITS);
});

test("writeIfChanged (T18.5): same bytes leave the file alone; new bytes are written; gate rules still apply", async () => {
  const v = vault();
  const first = await v.area.writeIfChanged("Hafiza.md", "a\n");
  assert.equal(first.changed, true);
  const file = join(v.areaDir, "Hafiza.md");
  const before = statSync(file).mtimeMs;
  await new Promise((res) => setTimeout(res, 20));
  assert.equal((await v.area.writeIfChanged("Hafiza.md", "a\n")).changed, false);
  assert.equal((await v.area.writeIfChanged("Hafiza.md", Buffer.from("a\n"))).changed, false);
  assert.equal(statSync(file).mtimeMs, before, "unchanged file not touched");
  // Same size, other bytes.
  assert.equal((await v.area.writeIfChanged("Hafiza.md", "b\n")).changed, true);
  assert.equal(readFileSync(file, "utf8"), "b\n");
  await refused(v.area.writeIfChanged("../x.md", "x"));
  await refused(v.area.writeIfChanged("hafiza.md", "x"), /case variant/);
  await refused(v.area.writeIfChanged("big.md", "x".repeat(MAX_AREA_FILE_BYTES + 1)), /too large/);
  mkdirSync(join(v.areaDir, "dir.md"));
  await refused(v.area.writeIfChanged("dir.md", "x"), /not a regular file/);
});
