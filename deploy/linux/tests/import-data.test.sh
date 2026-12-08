#!/usr/bin/env bash
# Offline scenario tests for data-manifest.mjs and import-data.sh (T17.2). No
# network, no systemd, no root: import-data.sh runs with --root <test root>
# and --user <the current account>; every system path lives under the test
# root (systemctl, journalctl and /health are skipped by --root).
#
# Needs Linux with bash, GNU coreutils/findutils/tar and node, e.g.:
#   docker run --rm -u 1000 -v "$PWD/deploy/linux:/d:ro" node:22-bookworm-slim bash /d/tests/import-data.test.sh
# Exit 0 when every check passes.

# check takes its condition in single quotes on purpose (evaluated later).
# shellcheck disable=SC2016,SC2012,SC2034
set -uo pipefail
export LC_ALL=C

HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
W="$(mktemp -d)"
trap 'rm -rf -- "$W"' EXIT
mkdir -p "$W/tmp"
export TMPDIR="$W/tmp"
NODE_BIN="$(command -v node || command -v nodejs || true)"
[[ -n "$NODE_BIN" ]] || { echo "node is needed" >&2; exit 2; }
for t in tar sha256sum find xargs; do command -v "$t" >/dev/null || { echo "$t is needed" >&2; exit 2; }; done
ME="$(id -un)"

PASS=0
FAIL=0
SCENARIOS=0
CURRENT_TEST=""
ok() { PASS=$((PASS + 1)); }
bad() { FAIL=$((FAIL + 1)); printf 'FAIL [%s]: %s\n' "$CURRENT_TEST" "$*"; printf -- '--- output:\n'; sed 's/^/    /' "$W/out" 2>/dev/null; }
check() { if eval "$1"; then ok; else bad "$2"; fi; }
scenario() { CURRENT_TEST="$1"; SCENARIOS=$((SCENARIOS + 1)); : > "$W/out"; }

RC=0
# run <cmd...>: output (stdout+stderr) to $W/out, exit code to RC.
run() { "$@" > "$W/out" 2>&1; RC=$?; }
dm() { "$NODE_BIN" "$HERE/data-manifest.mjs" "$@"; }
imp() { bash "$HERE/import-data.sh" "$@"; }
# jv <file> <js expression on j>: a value from a JSON file.
jv() { "$NODE_BIN" -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const v=eval(process.argv[2]);console.log(v===null||v===undefined?"null":String(v))' "$1" "$2"; }
# cnt <manifest> <count> <expected>
cnt() { [[ "$(jv "$1" "j.counts.$2")" == "$3" ]]; }
# sig <dir>: kinds, modes, sizes, names and sha256 of everything under dir.
sig() { (cd -- "$1" && find . -printf '%y %m %s %p\n' | sort && find . -type f -print0 | sort -z | xargs -0 -r sha256sum); }

# mk_tree <dir> <tag>: a data folder with every record kind the manifest counts.
mk_tree() {
  local d="$1" tag="$2"
  mkdir -p "$d/conversations/2026-01-01" "$d/conversations/2026-01-02" "$d/memory/notes/sub" "$d/dev-notes" \
    "$d/notifications" "$d/usage" "$d/sessions" "$d/agent" "$d/notlar"
  printf '{"t":"%s1"}\n{"t":"%s2"}\n\n{"t":"%s3"}\n' "$tag" "$tag" "$tag" > "$d/conversations/2026-01-01/a.jsonl"
  printf '{"t":"1"}\r\n{"t":"2"}\r\n' > "$d/conversations/2026-01-01/b.jsonl"
  printf '{"t":"%s"}\n' "$tag" > "$d/conversations/2026-01-02/c.jsonl"
  printf -- '- a ^m-abc123\n- b\n- ^m-def456\n* c\nnot a bullet\n-\n- \n' > "$d/memory/brief.md"
  printf '\xef\xbb\xbf- x\n- y ^m-123abc\n' > "$d/memory/notes/n1.md"
  printf -- '- deep, not counted\n' > "$d/memory/notes/sub/deep.md"
  printf -- '- not markdown\n' > "$d/memory/notes/readme.txt"
  printf '{"entries":{"m-1":{},"m-2":{},"m-3":{}},"forgotten":["m-9","m-8"]}' > "$d/memory/index.json"
  printf '{"notes":[1,2]}' > "$d/dev-notes/tools.json"
  printf '{"notes":[1,2,3]}' > "$d/dev-notes/turns.json"
  printf '{"items":[{},{},{},{}]}' > "$d/notifications/notifications.json"
  printf '{"u":1}\n{"u":2}\n{"u":3}\n' > "$d/usage/2026-01.jsonl"
  printf '{"u":4}\n\n{"u":5}\n' > "$d/usage/2026-02.jsonl"
  printf '{"devices":{"d1":{},"d2":{}}}' > "$d/sessions/devices.json"
  printf 'merhaba %s\n' "$tag" > "$d/notlar/günlük-çğış-İ.md"
}

# ================================================================ 1. scan
scenario "scan counts"
mk_tree "$W/t1" one
touch "$W/t1/memory/index.json.tmp-123-deadbeef" "$W/t1/conversations/2026-01-01/z.jsonl.tmp-4-0123abcd"
run dm scan "$W/t1" --out "$W/s1.json"
check '[[ $RC -eq 0 ]]' "scan exits 0"
check 'cnt "$W/s1.json" conversations 3' "conversations = 3"
check 'cnt "$W/s1.json" conversation_lines 6' "conversation_lines = 6 (blank line not counted, CRLF ok)"
check 'cnt "$W/s1.json" memory_entries 5' "memory_entries = 5 (id and no id, id-only empty bullet skipped, BOM file, sub/ and .txt ignored)"
check 'cnt "$W/s1.json" memory_index_entries 3' "memory_index_entries = 3"
check 'cnt "$W/s1.json" memory_index_forgotten 2' "memory_index_forgotten = 2"
check 'cnt "$W/s1.json" dev_notes_tools 2' "dev_notes_tools = 2"
check 'cnt "$W/s1.json" dev_notes_turns 3' "dev_notes_turns = 3"
check 'cnt "$W/s1.json" notifications 4' "notifications = 4"
check 'cnt "$W/s1.json" usage_lines 5' "usage_lines = 5"
check 'cnt "$W/s1.json" session_devices 2' "session_devices = 2"
check 'cnt "$W/s1.json" files 15' "files = 15 (atomic temp files not counted)"
check '! grep -q "tmp-" "$W/s1.json"' "atomic temp files are not listed"
run dm scan "$W/t1"
check '[[ $RC -eq 0 ]] && grep -q "\"version\": 1" "$W/out"' "scan without --out prints the manifest to stdout"

scenario "scan unreadable and missing"
mkdir -p "$W/t2/memory" "$W/t2/sessions" "$W/t2/dev-notes" "$W/t2/notifications"
printf '{bad' > "$W/t2/memory/index.json"
printf '[1,2]' > "$W/t2/sessions/devices.json"
printf '{"notes":"x"}' > "$W/t2/dev-notes/turns.json"
run dm scan "$W/t2" --out "$W/s2.json"
check '[[ $RC -eq 0 ]]' "scan exits 0 with broken JSON"
check 'cnt "$W/s2.json" memory_index_entries unreadable' "bad JSON -> memory_index_entries unreadable"
check 'cnt "$W/s2.json" memory_index_forgotten unreadable' "bad JSON -> memory_index_forgotten unreadable"
check 'cnt "$W/s2.json" session_devices unreadable' "array instead of object -> unreadable"
check 'cnt "$W/s2.json" dev_notes_turns unreadable' "notes not an array -> unreadable"
check 'cnt "$W/s2.json" dev_notes_tools null' "missing dev-notes/tools.json -> null"
check 'cnt "$W/s2.json" notifications null' "missing notifications.json -> null"
check 'cnt "$W/s2.json" conversations 0 && cnt "$W/s2.json" usage_lines 0 && cnt "$W/s2.json" memory_entries 0' "file-less counts are 0"

scenario "scan exclude"
mkdir -p "$W/t3/Skipme" "$W/t3/keep" "$W/t3/keep/skipme" "$W/t3/other"
echo a > "$W/t3/Skipme/x.txt"; echo b > "$W/t3/keep/y.txt"; echo c > "$W/t3/keep/skipme/z.txt"; echo d > "$W/t3/other/w.txt"
run dm scan "$W/t3" --exclude skipme,other --out "$W/s3.json"
check '[[ $RC -eq 0 ]]' "scan --exclude exits 0"
check '[[ "$(jv "$W/s3.json" "Object.keys(j.files).join()")" == "keep/skipme/z.txt,keep/y.txt" || "$(jv "$W/s3.json" "Object.keys(j.files).join()")" == "keep/y.txt,keep/skipme/z.txt" ]]' "only top-level names are skipped (nested skipme stays)"
check '[[ "$(jv "$W/s3.json" "j.excluded.join()")" == "other,skipme" ]]' "excluded names are recorded"

scenario "scan refuses symlinks and bad usage"
mkdir -p "$W/t4"; echo a > "$W/t4/f"; ln -s f "$W/t4/link"
run dm scan "$W/t4"
check '[[ $RC -eq 3 ]]' "symlink -> exit 3 (got $RC)"
check 'grep -qi "symbolic link" "$W/out"' "symlink error says so"
run dm scan
check '[[ $RC -eq 2 ]]' "scan without a folder -> exit 2 (got $RC)"
run dm frobnicate
check '[[ $RC -eq 2 ]]' "unknown command -> exit 2 (got $RC)"
run dm scan "$W/does-not-exist"
check '[[ $RC -eq 3 ]]' "missing folder -> exit 3 (got $RC)"

# ================================================================ 2. compare
scenario "compare"
mk_tree "$W/c1" same; mk_tree "$W/c2" same
dm scan "$W/c1" --out "$W/c1.json"; dm scan "$W/c2" --out "$W/c2.json"
run dm compare "$W/c1.json" "$W/c2.json" --labels PC,Pi
check '[[ $RC -eq 0 ]] && grep -q "RESULT: MATCH" "$W/out"' "identical -> exit 0 and RESULT: MATCH (rc $RC)"
check 'grep -q "PC" "$W/out" && grep -q "Pi" "$W/out"' "labels are printed"

printf 'changed\n' > "$W/c2/notlar/günlük-çğış-İ.md"
dm scan "$W/c2" --out "$W/c2b.json"
run dm compare "$W/c1.json" "$W/c2b.json"
check '[[ $RC -eq 1 ]] && grep -q "RESULT: MISMATCH" "$W/out"' "content difference -> exit 1 MISMATCH (rc $RC)"
check 'grep -q "different: notlar/günlük-çğış-İ.md" "$W/out"' "different file is named"

echo extra > "$W/c2/yalniz-burada.txt"
dm scan "$W/c2" --out "$W/c2c.json"
run dm compare "$W/c1.json" "$W/c2c.json" --labels A,B
check '[[ $RC -eq 1 ]] && grep -q "only in B: yalniz-burada.txt" "$W/out"' "file only in B -> exit 1 and named"
run dm compare "$W/c2c.json" "$W/c1.json" --labels A,B
check '[[ $RC -eq 1 ]] && grep -q "only in A: yalniz-burada.txt" "$W/out"' "file only in A -> exit 1 and named"

"$NODE_BIN" -e 'const fs=require("fs");const j=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));j.counts.notifications=99;fs.writeFileSync(process.argv[2],JSON.stringify(j))' "$W/c1.json" "$W/c1-count.json"
run dm compare "$W/c1.json" "$W/c1-count.json"
check '[[ $RC -eq 1 ]] && grep -q "DIFFERENT" "$W/out" && grep -q "RESULT: MISMATCH" "$W/out"' "count difference only -> exit 1 (rc $RC)"
run dm compare "$W/c1.json"
check '[[ $RC -eq 2 ]]' "compare with one file -> exit 2 (got $RC)"
run dm compare "$W/c1.json" "$W/nope.json"
check '[[ $RC -eq 3 ]]' "compare with a missing file -> exit 3 (got $RC)"

scenario "compare with a file named __proto__"
mkdir -p "$W/p1" "$W/p2"
echo one > "$W/p1/__proto__"; echo two > "$W/p2/__proto__"
echo one > "$W/p1/constructor"; echo one > "$W/p2/constructor"
dm scan "$W/p1" --out "$W/p1.json"; dm scan "$W/p2" --out "$W/p2.json"
run dm compare "$W/p1.json" "$W/p2.json"
check '[[ $RC -eq 1 ]] && grep -q "different: __proto__" "$W/out"' "__proto__ content difference -> MISMATCH, named (rc $RC)"
check '! grep -q "different: constructor" "$W/out"' "constructor (same content) is not reported"
echo one > "$W/p2/__proto__"
dm scan "$W/p2" --out "$W/p2b.json"
run dm compare "$W/p1.json" "$W/p2b.json"
check '[[ $RC -eq 0 ]]' "__proto__ identical -> MATCH (rc $RC)"

# ================================================================ 3. snapshot
scenario "snapshot"
mk_tree "$W/sn-src" snap
touch -d '2020-01-02 03:04:05 UTC' "$W/sn-src/conversations/2026-01-01/a.jsonl" "$W/sn-src/notlar/günlük-çğış-İ.md"
before="$(sig "$W/sn-src")"
mtime_before="$(stat -c %Y "$W/sn-src/conversations/2026-01-01/a.jsonl")"
run dm snapshot "$W/sn-src" "$W/sn-dest" --out "$W/sn.json"
check '[[ $RC -eq 0 ]]' "snapshot exits 0 (rc $RC)"
dm scan "$W/sn-src" --out "$W/sn-src.json"
run dm compare "$W/sn-src.json" "$W/sn.json"
check '[[ $RC -eq 0 ]]' "the copy matches the source"
dm scan "$W/sn-dest" --out "$W/sn-dest.json"
run dm compare "$W/sn-src.json" "$W/sn-dest.json"
check '[[ $RC -eq 0 ]]' "a fresh scan of the copy matches the source"
check '[[ -d "$W/sn-dest/agent" && -z "$(ls -A "$W/sn-dest/agent")" ]]' "empty folder kept"
check '[[ "$(stat -c %Y "$W/sn-dest/conversations/2026-01-01/a.jsonl")" == "$mtime_before" ]]' "mtime kept"
check '[[ "$(stat -c %Y "$W/sn-dest/notlar/günlük-çğış-İ.md")" == "$(stat -c %Y "$W/sn-src/notlar/günlük-çğış-İ.md")" ]]' "mtime kept (Turkish name)"
check '[[ "$(sig "$W/sn-src")" == "$before" ]]' "source unchanged (sha256, names, modes)"
check '[[ "$(stat -c %Y "$W/sn-src/conversations/2026-01-01/a.jsonl")" == "$mtime_before" ]]' "source mtime unchanged"
check 'grep -q "günlük-çğış-İ.md" "$W/sn.json"' "--out file holds the Turkish name as UTF-8 bytes"
check '[[ "$(jv "$W/sn.json" "Object.keys(j.files).includes(\"notlar/günlük-çğış-İ.md\")")" == true ]]' "--out file parses as JSON with the Turkish name"
check '[[ "$(head -c 3 "$W/sn.json" | od -An -tx1 | tr -d " ")" != efbbbf ]]' "--out file has no BOM"

run dm snapshot "$W/sn-src" "$W/sn-dest"
check '[[ $RC -eq 3 ]] && grep -qi "exists" "$W/out"' "destination exists -> exit 3 (rc $RC)"
run dm snapshot "$W/sn-src" "$W/sn-src/inner"
check '[[ $RC -eq 3 && ! -e "$W/sn-src/inner" ]]' "destination under the source -> exit 3, nothing created (rc $RC)"
run dm snapshot "$W/sn-src/conversations" "$W/sn-src"
check '[[ $RC -eq 3 ]]' "source under the destination -> exit 3 (rc $RC)"
run dm snapshot "$W/sn-src" "$W/sn-dest2" --attempts 0
check '[[ $RC -eq 2 ]]' "--attempts 0 -> exit 2 (rc $RC)"
run dm snapshot "$W/sn-src" "$W/sn-dest3" --exclude notlar,agent
check '[[ $RC -eq 0 && ! -e "$W/sn-dest3/notlar" && ! -e "$W/sn-dest3/agent" && -d "$W/sn-dest3/memory" ]]' "snapshot --exclude skips those folders"

# ================================================================ 4-6. import-data.sh
if [[ $EUID -eq 0 ]]; then
  echo "SKIP: import-data.sh scenarios need a non-root account (the script refuses to give data to root)"
else

mk_tree "$W/old" old
mk_tree "$W/new" new
echo "only-in-new" > "$W/new/yeni-dosya.txt"
mkdir -p "$W/new/bos-klasor"
tar -czf "$W/new.tgz" -C "$W/new" .
dm scan "$W/new" --out "$W/new.json"
dm scan "$W/old" --out "$W/old.json"
run dm compare "$W/old.json" "$W/new.json"
check '[[ $RC -eq 1 ]]' "fixture sanity: old and new differ"

N=0
# mk_root [data dir inside the root]: a fresh test root with an old data folder; sets R, DATA, OUT, PARENT.
mk_root() {
  local d="${1:-/var/lib/shadow-assistant/data}"
  N=$((N + 1))
  R="$W/root$N"
  DATA="$R$d"; PARENT="$(dirname -- "$DATA")"; OUT="$R/out"
  mkdir -p "$PARENT" "$R/etc/shadow-assistant" "$OUT"
  cp -a "$W/old" "$DATA"
  printf '# test\nSHADOW_DATA_DIR=%s\nCORE_REHEARSAL=1\nCORE_PORT=8700\n' "$d" > "$R/etc/shadow-assistant/core.env"
  ENV_SIG="$(sha256sum < "$R/etc/shadow-assistant/core.env")"
  OLD_SIG="$(sig "$DATA")"
}
# run_import <archive> [args...]
run_import() { local a="$1"; shift; run imp --root "$R" --user "$ME" --archive "$a" --out "$OUT" "$@"; cp -- "$W/out" "$W/imp.out"; }
leftovers() { ls -A "$PARENT" | grep -v -x "$(basename -- "$DATA")" || true; }

scenario "import dry run"
mk_root
run_import "$W/new.tgz" --dry-run
check '[[ $RC -eq 0 ]]' "dry run exits 0 (rc $RC)"
check '[[ "$(sig "$DATA")" == "$OLD_SIG" ]]' "data folder untouched"
check '[[ -z "$(leftovers)" ]]' "no staging or backup next to the data folder: $(leftovers)"
check '[[ -z "$(ls -A "$TMPDIR")" ]]' "no staging left in TMPDIR: $(ls -A "$TMPDIR")"
check '[[ -f "$OUT/pi-staged.json" && ! -e "$OUT/pi-placed.json" && ! -e "$OUT/pi-before.json" ]]' "only pi-staged.json written"
run dm compare "$W/new.json" "$OUT/pi-staged.json"
check '[[ $RC -eq 0 ]]' "pi-staged.json matches the archive source"
mk_root
run_import "$W/new.tgz" --dry-run
check 'grep -qi "dry run" "$W/out"' "dry run says so"
check '! grep -q "systemctl" "$W/out"' "dry run does not touch the service"

scenario "import real run"
mk_root
run_import "$W/new.tgz"
check '[[ $RC -eq 0 ]]' "import exits 0 (rc $RC)"
baks=("$PARENT"/data.bak-*)
check '[[ ${#baks[@]} -eq 1 && -d "${baks[0]}" ]]' "exactly one data.bak-* (${#baks[@]})"
check '[[ "$(sig "${baks[0]}")" == "$OLD_SIG" ]]' "backup holds the old content byte for byte"
run dm scan "$DATA" --out "$W/placed-direct-$N.json"
run dm compare "$W/new.json" "$W/placed-direct-$N.json"
check '[[ $RC -eq 0 ]]' "new data folder matches the archive source"
run dm compare "$W/new.json" "$OUT/pi-placed.json"
check '[[ $RC -eq 0 ]]' "pi-placed.json matches the source manifest"
run dm compare "$W/old.json" "$OUT/pi-before.json"
check '[[ $RC -eq 0 ]]' "pi-before.json matches the old data"
check '[[ -f "$OUT/pi-started.json" ]]' "pi-started.json written"
check '[[ -z "$(find "$DATA" -type d ! -perm 0700)" ]]' "all folders 0700: $(find "$DATA" -type d ! -perm 0700 | head -n 2)"
check '[[ -z "$(find "$DATA" -type f ! -perm 0600)" ]]' "all files 0600: $(find "$DATA" -type f ! -perm 0600 | head -n 2)"
check '[[ -z "$(find "$DATA" ! -user "$ME")" ]]' "all owned by the account"
check '[[ -d "$DATA/bos-klasor" ]]' "empty folder from the archive kept"
check '[[ -z "$(leftovers | grep -v "^data.bak-")" ]]' "no staging or .failed left: $(leftovers)"
stop_line="$(grep -n 'systemctl stop shadow-core' "$W/imp.out" | head -n 1 | cut -d: -f1)"
start_line="$(grep -n 'systemctl start shadow-core' "$W/imp.out" | head -n 1 | cut -d: -f1)"
check '[[ -n "$stop_line" && -n "$start_line" && "$stop_line" -lt "$start_line" ]]' "stop (line ${stop_line:-?}) before start (line ${start_line:-?})"
check 'grep -q "skipped (--root): systemctl stop" "$W/imp.out"' "stop is skipped under --root"
backup_line="$(grep -n 'backup of the previous' "$W/imp.out" | head -n 1 | cut -d: -f1)"
check '[[ -n "$backup_line" && "$stop_line" -lt "$backup_line" && "$backup_line" -lt "$start_line" ]]' "backup is made between stop and start"
check 'grep -q "rehearsal flag: CORE_REHEARSAL=1" "$W/imp.out"' "CORE_REHEARSAL value reported"
check '[[ "$(sha256sum < "$R/etc/shadow-assistant/core.env")" == "$ENV_SIG" ]]' "core.env unchanged"

scenario "import --no-start"
mk_root
run_import "$W/new.tgz" --no-start
check '[[ $RC -eq 0 ]] && ! grep -q "skipped (--root): systemctl start" "$W/imp.out" && grep -q "not started" "$W/imp.out"' "--no-start does not start (rc $RC)"
check '[[ -f "$OUT/pi-placed.json" && ! -e "$OUT/pi-started.json" ]]' "pi-placed.json yes, pi-started.json no"

scenario "import uses SHADOW_DATA_DIR from core.env"
mk_root /srv/shadow/mydata
printf 'SHADOW_DATA_DIR="/srv/shadow/mydata"\nCORE_REHEARSAL="true"\n' > "$R/etc/shadow-assistant/core.env"
ENV_SIG="$(sha256sum < "$R/etc/shadow-assistant/core.env")"
run_import "$W/new.tgz"
check '[[ $RC -eq 0 ]]' "import exits 0 (rc $RC)"
run dm compare "$W/new.json" "$OUT/pi-placed.json"
check '[[ $RC -eq 0 ]]' "the configured folder holds the new data"
check '[[ ! -e "$R/var/lib/shadow-assistant" ]]' "default folder not created"
check '[[ "$(ls -d "$PARENT"/mydata.bak-* | wc -l)" -eq 1 ]]' "backup next to the configured folder"
check 'grep -q "CORE_REHEARSAL=true" "$W/imp.out"' "quoted CORE_REHEARSAL value reported without quotes"
check '[[ "$(sha256sum < "$R/etc/shadow-assistant/core.env")" == "$ENV_SIG" ]]' "core.env unchanged"

scenario "import without a previous data folder"
mk_root
rm -rf "$DATA"
run_import "$W/new.tgz"
check '[[ $RC -eq 0 ]]' "import exits 0 (rc $RC)"
run dm compare "$W/new.json" "$OUT/pi-placed.json"
check '[[ $RC -eq 0 ]] && ! ls "$PARENT"/data.bak-* >/dev/null 2>&1' "data placed, no backup"

# ---- 5. unsafe archives
mkdir -p "$W/bad1" "$W/bad2" "$W/bad3"
echo x > "$W/bad1/x"
tar -czf "$W/bad-dotdot.tgz" --transform 's,^x$,../x,' -C "$W/bad1" x 2>/dev/null
echo f > "$W/bad2/f"; ln -s /etc/passwd "$W/bad2/link"
tar -czf "$W/bad-symlink.tgz" -C "$W/bad2" .
echo f > "$W/bad3/f1"; ln "$W/bad3/f1" "$W/bad3/f2"
tar -czf "$W/bad-hardlink.tgz" -C "$W/bad3" .
check 'tar -tzf "$W/bad-dotdot.tgz" 2>/dev/null | grep -q "^\.\./x$"' "fixture: dotdot archive holds ../x"
check 'tar -tvzf "$W/bad-hardlink.tgz" | cut -c1 | grep -q "^h$"' "fixture: hardlink archive holds a hard link member"

for kind in dotdot symlink hardlink; do
  scenario "unsafe archive: $kind"
  mk_root
  run_import "$W/bad-$kind.tgz"
  check '[[ $RC -ne 0 ]]' "$kind archive refused (rc $RC)"
  check '[[ "$(sig "$DATA")" == "$OLD_SIG" ]]' "$kind: data folder untouched"
  check '[[ -z "$(leftovers)" ]]' "$kind: no backup or staging left: $(leftovers)"
  check '[[ ! -e "$OUT/pi-placed.json" ]]' "$kind: nothing placed"
  check '[[ ! -e "$R/var/lib/shadow-assistant/x" && ! -e "$R/var/lib/x" && ! -e "$R/var/x" ]]' "$kind: nothing written outside"
  check '! grep -q "systemctl stop" "$W/imp.out"' "$kind: service not stopped"
  # the same archive is refused on a dry run too
  mk_root
  run_import "$W/bad-$kind.tgz" --dry-run
  check '[[ $RC -ne 0 && -z "$(ls -A "$TMPDIR")" ]]' "$kind: dry run refused and TMPDIR clean (rc $RC)"
done

# ---- 6. rollback
scenario "rollback when placing fails"
mk_root
mkdir -p "$W/failbin"
printf '#!/bin/sh\necho "fake chown: failing" >&2\nexit 1\n' > "$W/failbin/chown"
chmod +x "$W/failbin/chown"
PATH="$W/failbin:$PATH" run_import "$W/new.tgz"
check '[[ $RC -ne 0 ]]' "import fails (rc $RC)"
check '[[ -d "$DATA" && "$(sig "$DATA")" == "$OLD_SIG" ]]' "old data folder back in place with the same content"
check '! ls "$PARENT"/data.bak-* >/dev/null 2>&1' "no data.bak-* left"
check '[[ -z "$(leftovers)" ]]' "no staging or .failed left: $(leftovers)"
check '[[ ! -e "$OUT/pi-placed.json" ]]' "pi-placed.json not written"
check 'grep -q "putting the old data folder back" "$W/imp.out"' "the rollback is announced"
check 'grep -q "skipped (--root): systemctl start shadow-core" "$W/imp.out"' "the service is started again"
check '[[ "$(sha256sum < "$R/etc/shadow-assistant/core.env")" == "$ENV_SIG" ]]' "core.env unchanged"

fi

echo
echo "scenarios: $SCENARIOS, checks: $((PASS + FAIL)), PASS: $PASS, FAIL: $FAIL"
[[ $FAIL -eq 0 ]]
