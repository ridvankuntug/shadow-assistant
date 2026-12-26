#!/usr/bin/env bash
# Offline scenario tests for shadow-backup.sh (T19.2, T19.3, T19.5; docs/13
# section 7.6). No network, no root, no systemd: the "Drive" remote is an
# rclone local remote in a temp folder, with the real crypt layer on top
# (throw-away test passwords), and systemd's STATE_DIRECTORY,
# RUNTIME_DIRECTORY and CREDENTIALS_DIRECTORY are temp folders.
#
# Needs Linux with bash, GNU tar, flock, rclone and Node 22 or newer, e.g. the Pi:
#   bash deploy/linux/tests/shadow-backup.test.sh
# Exit 0 when every check passes.

# check takes its condition in single quotes on purpose (evaluated later).
# shellcheck disable=SC2016
set -uo pipefail
export LC_ALL=C

HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
B="$HERE/shadow-backup.sh"
SETUP="$HERE/setup-backup.sh"
W="$(mktemp -d)"
trap 'rm -rf -- "$W"' EXIT
command -v rclone >/dev/null || { echo "rclone is needed" >&2; exit 2; }
command -v node >/dev/null || { echo "node is needed" >&2; exit 2; }
command -v flock >/dev/null || { echo "flock is needed" >&2; exit 2; }

PASS=0
FAIL=0
SCENARIOS=0
CURRENT_TEST=""
ok() { PASS=$((PASS + 1)); }
bad() { FAIL=$((FAIL + 1)); printf 'FAIL [%s]: %s\n' "$CURRENT_TEST" "$*"; printf -- '--- output:\n'; sed 's/^/    /' "$W/out" 2>/dev/null; }
check() { if eval "$1"; then ok; else bad "$2"; fi; }
RC=0
has() { grep -qF -- "$1" "$W/out"; }

# Throw-away test secrets (never real ones).
PW="test-password-$RANDOM-not-a-secret"
SALT="test-salt-$RANDOM-not-a-secret"
C='🔮 850-Companion'

# One fresh world per scenario: data folder, vault, state/runtime/credentials, remote.
D="" V="" CRED="" REMOTE="" STATE="" RUNTIME=""
scenario() {
  CURRENT_TEST="$1"; SCENARIOS=$((SCENARIOS + 1)); : > "$W/out"
  local s="$W/s$SCENARIOS"
  D="$s/data"; V="$s/vault"; CRED="$s/cred"; REMOTE="$s/remote"; STATE="$s/state"; RUNTIME="$s/run"
  mkdir -p "$D/conversations/2026-12-01" "$D/memory" "$D/agent" "$D/backup" "$V" "$CRED" "$REMOTE" "$STATE" "$RUNTIME"
  chmod 0700 "$CRED"
  printf '{"t":1}\n{"t":2}\n' > "$D/conversations/2026-12-01/a.jsonl"
  printf -- '- one\n- two ^m-abcdef\n' > "$D/memory/brief.md"
  printf '{"entries":{},"forgotten":[]}\n' > "$D/memory/index.json"
  printf 'x\n' > "$D/.gitignore"
  printf '[gdrive]\ntype = local\n' > "$CRED/shadow-backup.rclone.conf"
  printf '%s\n' "$PW" > "$CRED/shadow-backup.crypt-password"
  printf '%s\n' "$SALT" > "$CRED/shadow-backup.crypt-salt"
  EXTRA=()
}
EXTRA=()
# runb <args...>: the script with the unit's environment (env -i: nothing from the caller).
runb() {
  env -i PATH="$PATH" HOME="$W/home" LC_ALL=C \
    STATE_DIRECTORY="$STATE" RUNTIME_DIRECTORY="$RUNTIME" CREDENTIALS_DIRECTORY="$CRED" \
    SHADOW_DATA_DIR="$D" SHADOW_VAULT_DIR="$V" \
    SHADOW_BACKUP_DRIVE_PATH="$REMOTE" \
    "${EXTRA[@]}" bash "$B" "$@" > "$W/out" 2>&1
  RC=$?
}
status_field() { node -e 'const o = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); const v = o[process.argv[2]]; process.stdout.write(v === undefined ? "<absent>" : v === null ? "<null>" : String(v));' "$D/backup/status.json" "$1" 2>/dev/null; }
newest_local() { find "$STATE/archives" -maxdepth 1 -name 'shadow-assistant-pi-*.tar.gz' -printf '%f\n' 2>/dev/null | sort | tail -n1; }
remote_files() { find "$REMOTE" -type f | wc -l; }
seed_status() {
  printf '{"version":1,"runId":"seed","startedAt":"2026-12-01T03:30:00.000Z","finishedAt":"2026-12-01T03:31:00.000Z","result":"ok","lastSuccessAt":"2026-12-01T03:31:00.000Z"}\n' > "$D/backup/status.json"
}

# --- 1. no credentials at all: failed, setup, not_configured; lastSuccessAt kept
scenario "not configured: no credentials"
seed_status
rm -f "$CRED"/*
runb run
check '[[ $RC -ne 0 ]]' "exit code should be non-zero"
check '[[ "$(status_field result)" == failed ]]' "result failed"
check '[[ "$(status_field stage)" == setup ]]' "stage setup"
check '[[ "$(status_field reason)" == not_configured ]]' "reason not_configured"
check '[[ "$(status_field lastSuccessAt)" == 2026-12-01T03:31:00.000Z ]]' "lastSuccessAt kept from the previous status"
check '[[ "$(status_field runId)" != seed ]]' "a new runId"
check '[[ "$(status_field finishedAt)" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]{12}Z$ ]]' "finishedAt ISO UTC"
check '[[ ! -e "$D/backup/status.json.tmp" ]]' "no temp file left"
check 'has "not configured: credential shadow-backup.rclone.conf"' "journal names the missing credential"
check '[[ "$(remote_files)" == 0 ]]' "nothing uploaded"

# --- 2. no status file yet: lastSuccessAt null
scenario "not configured: first run, lastSuccessAt null"
rm -f "$D/backup/status.json"; rmdir "$D/backup"
rm -f "$CRED/shadow-backup.rclone.conf"
runb run
check '[[ $RC -ne 0 ]]' "non-zero exit"
check '[[ "$(status_field lastSuccessAt)" == "<null>" ]]' "lastSuccessAt null"
check '[[ "$(stat -c %a "$D/backup/status.json")" == 600 ]]' "status file 0600"

# --- 3. Drive remote missing from the config
scenario "not configured: Drive remote missing"
printf '[other]\ntype = local\n' > "$CRED/shadow-backup.rclone.conf"
runb run
check '[[ $RC -ne 0 && "$(status_field reason)" == not_configured ]]' "not_configured"
check 'has "remote '"'"'gdrive'"'"' is not in"' "names the missing remote"

# --- 4. only one crypt password
scenario "not configured: salt missing"
rm -f "$CRED/shadow-backup.crypt-salt"
runb run
check '[[ $RC -ne 0 && "$(status_field reason)" == not_configured ]]' "not_configured"
check 'has "both crypt passwords are needed"' "says both are needed"

# --- 5. no passwords, same-named remote in the config is not crypt: refused
scenario "no passwords, shadowcrypt is not a crypt remote"
rm -f "$CRED/shadow-backup.crypt-password" "$CRED/shadow-backup.crypt-salt"
printf '[gdrive]\ntype = local\n\n[shadowcrypt]\ntype = local\n' > "$CRED/shadow-backup.rclone.conf"
runb run
check '[[ $RC -ne 0 && "$(status_field reason)" == not_configured ]]' "refused as not_configured"
check 'has "not of type crypt"' "says why"
check '[[ "$(remote_files)" == 0 ]]' "nothing uploaded unencrypted"

# --- 6. a full run: archive, upload (encrypted names), status ok
scenario "full run"
seed_status
runb run
check '[[ $RC -eq 0 ]]' "exit 0"
check '[[ "$(status_field result)" == ok ]]' "result ok"
check '[[ "$(status_field stage)" == "<absent>" && "$(status_field reason)" == "<absent>" ]]' "no stage/reason on ok"
check '[[ "$(status_field lastSuccessAt)" == "$(status_field finishedAt)" ]]' "lastSuccessAt = finishedAt"
NAME="$(newest_local)"
check '[[ "$NAME" =~ ^shadow-assistant-pi-[0-9]{8}-[0-9]{6}\.tar\.gz$ ]]' "local archive named shadow-assistant-pi-<stamp>.tar.gz"
check '[[ "$(remote_files)" == 1 ]]' "one file on the remote"
check '! find "$REMOTE" -type f -name "*shadow*" | grep -q .' "remote file name is encrypted"
check '! grep -qF "conversations" -r "$REMOTE"' "remote content is encrypted"
tar -tzf "$STATE/archives/$NAME" > "$W/list" 2>/dev/null
check 'grep -qx "data/conversations/2026-12-01/a.jsonl" "$W/list"' "archive holds data/"
check 'grep -qx "manifest/data.json" "$W/list"' "archive holds the data manifest"
check '! grep -q "^data/backup" "$W/list"' "backup/ (status.json) left out"
check 'grep -qx "data/agent/" "$W/list"' "empty folders kept"
check '! grep -q "^daily" "$W/list"' "no daily/ when SHADOW_ASSISTANT_DIR is unset"
check 'has "daily summaries: not in this backup (SHADOW_ASSISTANT_DIR is not set)"' "logs why daily is not included"
check '! grep -rqF -- "$PW" "$W/out" "$D/backup/status.json" && ! grep -rqF -- "$SALT" "$W/out"' "no password in the output or status"
check '[[ ! -e "$STATE/work" ]]' "work folder removed"
# list
runb list
check '[[ $RC -eq 0 ]] && has "$NAME  (Pi)"' "list shows the archive"

# --- 7. restore test passes; restore unpacks; a second restore refuses
runb restore-test
check '[[ $RC -eq 0 ]] && has "RESTORE TEST: PASS"' "restore-test PASS"
check 'has "download: identical to the local copy (sha256)"' "download compared with the local copy"
check 'has "RESULT: MATCH"' "manifest compare MATCH"
check '[[ ! -e "$STATE/restore-test" ]]' "drill folder removed"
check '[[ "$(status_field result)" == ok ]]' "restore-test does not touch status.json"
runb restore
check '[[ $RC -eq 0 && -f "$STATE/restore/${NAME%.tar.gz}/data/conversations/2026-12-01/a.jsonl" ]]' "restore unpacks into state/restore/<name>/"
check 'cmp -s "$STATE/restore/${NAME%.tar.gz}/data/memory/brief.md" "$D/memory/brief.md"' "restored file equals the source"
runb restore "$NAME"
check '[[ $RC -ne 0 ]] && has "exists; remove it first"' "restore refuses an existing destination"
# instance form, hand-typed (%I gives restore/test)
runb --instance restore/test
check '[[ $RC -eq 0 ]] && has "RESTORE TEST: PASS"' "--instance restore/test works"
runb --instance "restore-test:$NAME"
check '[[ $RC -eq 0 ]] && has "RESTORE TEST: PASS ($NAME)"' "--instance restore-test:<archive> works"
check '[[ -z "$(ls -A "$RUNTIME")" ]]' "no temporary folder left behind"

# --- 8. the drill fails on a damaged remote copy, and on a local copy that differs
# One byte of a file changes. It never keeps its value: writing a fixed character would, once in 256 runs.
damage() { # <file> <offset>
    local c=X
    [[ "$(dd if="$1" bs=1 skip="$2" count=1 status=none | od -An -tx1 | tr -d ' ')" == 58 ]] && c=Y
    printf '%s' "$c" | dd of="$1" bs=1 seek="$2" conv=notrunc status=none
}
scenario "restore test detects damage"
runb run
NAME="$(newest_local)"
cp "$STATE/archives/$NAME" "$W/keep.tgz"
damage "$STATE/archives/$NAME" 100
runb restore-test
check '[[ $RC -ne 0 ]] && has "download differs from the local copy"' "local copy differs -> FAIL"
check 'has "RESTORE TEST: FAIL"' "FAIL line"
cp "$W/keep.tgz" "$STATE/archives/$NAME"
F="$(find "$REMOTE" -type f | head -n1)"
damage "$F" 200
runb restore-test
check '[[ $RC -ne 0 ]]' "damaged remote ciphertext -> non-zero"
check '! has "RESTORE TEST: PASS"' "no PASS"
runb restore-test shadow-assistant-data-20260101-000000.tar.gz
check '[[ $RC -ne 0 ]] && has "restore-test checks archives of this script only"' "PC archives refused by restore-test"
runb restore-test "../etc"
check '[[ $RC -ne 0 ]] && has "not an archive name"' "bad archive name refused"

# a Pi archive without data/ (only daily/) never passes the drill
scenario "restore test needs data/"
mkdir -p "$W/fake/daily" "$W/fake/manifest" "$STATE/archives"
printf '# d
' > "$W/fake/daily/x.md"
node "$HERE/data-manifest.mjs" scan "$W/fake/daily" --out "$W/fake/manifest/daily.json" >/dev/null
FAKE=shadow-assistant-pi-20200102-000000.tar.gz
tar -C "$W/fake" -czf "$W/$FAKE" daily manifest
CE0=(RCLONE_CONFIG_SHADOWCRYPT_TYPE=crypt RCLONE_CONFIG_SHADOWCRYPT_REMOTE="gdrive:$REMOTE"
    RCLONE_CONFIG_SHADOWCRYPT_FILENAME_ENCRYPTION=standard RCLONE_CONFIG_SHADOWCRYPT_DIRECTORY_NAME_ENCRYPTION=true
    RCLONE_CONFIG_SHADOWCRYPT_PASSWORD="$(printf '%s' "$PW" | rclone obscure -)" RCLONE_CONFIG_SHADOWCRYPT_PASSWORD2="$(printf '%s' "$SALT" | rclone obscure -)")
env "${CE0[@]}" rclone --config "$CRED/shadow-backup.rclone.conf" copy "$W/$FAKE" shadowcrypt: >/dev/null 2>&1
runb restore-test "$FAKE"
check '[[ $RC -ne 0 ]] && has "data/ or manifest/data.json is missing" && has "RESTORE TEST: FAIL"' "daily-only archive fails the drill"

# a failed status write never replaces the last good file
scenario "status write failure keeps the old file"
seed_status
mkdir "$D/backup/status.json.tmp"
rm -f "$CRED"/*
runb run
check '[[ $RC -ne 0 && "$(status_field runId)" == seed ]]' "old status.json kept when the temp file cannot be written"

# --- 9. daily summaries (T19.5): included when present, never through a link
scenario "daily summaries included"
mkdir -p "$V/$C/Assistant/daily"
printf '# day\n' > "$V/$C/Assistant/daily/2026-12-01.md"
EXTRA=(SHADOW_ASSISTANT_DIR="$C")
runb run
NAME="$(newest_local)"
tar -tzf "$STATE/archives/$NAME" > "$W/list" 2>/dev/null
check '[[ $RC -eq 0 ]]' "exit 0"
check 'grep -qx "daily/2026-12-01.md" "$W/list" && grep -qx "manifest/daily.json" "$W/list"' "daily/ and its manifest in the archive"
runb restore-test
check '[[ $RC -eq 0 ]] && [[ "$(grep -c "RESULT: MATCH" "$W/out")" -ge 2 ]]' "drill checks data and daily"
# trailing slash and empty segments are fine (the mirror's rule)
EXTRA=(SHADOW_ASSISTANT_DIR="$C/")
runb run
check '[[ $RC -eq 0 ]] && has "daily summaries copied"' "companion with a trailing slash"

scenario "daily summaries missing or refused"
EXTRA=(SHADOW_ASSISTANT_DIR="$C")
runb run
check '[[ $RC -eq 0 && "$(status_field result)" == ok ]]' "missing daily folder: backup still ok"
check 'has "daily summaries: no folder yet"' "logs the missing folder"
mkdir -p "$W/elsewhere" "$V/$C/Assistant"
printf 'secret\n' > "$W/elsewhere/x.md"
ln -s "$W/elsewhere" "$V/$C/Assistant/daily"
sleep 1
runb run
NAME="$(newest_local)"
check '[[ $RC -eq 0 ]] && has "is not a plain folder"' "a linked daily folder is not followed"
check '! tar -tzf "$STATE/archives/$NAME" | grep -q "^daily/"' "nothing from the link target"
EXTRA=(SHADOW_ASSISTANT_DIR="../x")
runb run
check '[[ $RC -eq 0 ]] && has "without '"'"'..'"'"'"' "companion with .. refused, backup ok"
EXTRA=(SHADOW_ASSISTANT_DIR="/abs")
runb run
check '[[ $RC -eq 0 ]] && has "forward-slash folder relative"' "absolute companion refused"

# --- 10. local keep, remote prune (own archives only)
scenario "keep and prune"
EXTRA=(SHADOW_BACKUP_LOCAL_KEEP=2 SHADOW_BACKUP_REMOTE_DAYS=1)
for _ in 1 2 3; do runb run; sleep 1; done
check '[[ "$(find "$STATE/archives" -name "shadow-assistant-pi-*" | wc -l)" == 2 ]]' "local keeps 2"
# Old files on the remote through the crypt layer: one of this script, one of the PC.
CE=(RCLONE_CONFIG_SHADOWCRYPT_TYPE=crypt RCLONE_CONFIG_SHADOWCRYPT_REMOTE="gdrive:$REMOTE"
    RCLONE_CONFIG_SHADOWCRYPT_FILENAME_ENCRYPTION=standard RCLONE_CONFIG_SHADOWCRYPT_DIRECTORY_NAME_ENCRYPTION=true
    RCLONE_CONFIG_SHADOWCRYPT_PASSWORD="$(printf '%s' "$PW" | rclone obscure -)" RCLONE_CONFIG_SHADOWCRYPT_PASSWORD2="$(printf '%s' "$SALT" | rclone obscure -)")
env "${CE[@]}" rclone --config "$CRED/shadow-backup.rclone.conf" touch --timestamp 2020-01-01T00:00:00 shadowcrypt:shadow-assistant-pi-20200101-000000.tar.gz >/dev/null 2>&1
env "${CE[@]}" rclone --config "$CRED/shadow-backup.rclone.conf" touch --timestamp 2020-01-01T00:00:00 shadowcrypt:shadow-assistant-data-20200101-000000.tar.gz >/dev/null 2>&1
runb list
check 'has "shadow-assistant-data-20200101-000000.tar.gz  (PC, backup-data.ps1)"' "list shows PC archives too"
check 'has "shadow-assistant-pi-20200101-000000.tar.gz  (Pi)"' "old Pi archive on the remote before the prune"
runb run
check '[[ $RC -eq 0 ]] && has "remote pruned"' "prune ran"
runb list
check '! has "shadow-assistant-pi-20200101-000000.tar.gz"' "old Pi archive deleted on the remote"
check 'has "shadow-assistant-data-20200101-000000.tar.gz"' "old PC archive left alone"

# --- 11. crypt remote from the rclone config (no password files)
scenario "crypt remote from the rclone config"
rm -f "$CRED/shadow-backup.crypt-password" "$CRED/shadow-backup.crypt-salt"
rclone --config "$CRED/shadow-backup.rclone.conf" config create shadowcrypt crypt remote="gdrive:$REMOTE" \
  password="$PW" password2="$SALT" filename_encryption=standard directory_name_encryption=true >/dev/null 2>&1
runb run
check '[[ $RC -eq 0 ]] && has "crypt remote: '"'"'shadowcrypt'"'"' from the rclone config"' "uses the config's crypt remote"
check '! find "$REMOTE" -type f -name "*shadow*" | grep -q .' "still encrypted"

# --- 12. setup failures without a status file
scenario "data folder missing or relative"
EXTRA=(SHADOW_DATA_DIR="relative/data")
runb run
check '[[ $RC -ne 0 ]] && has "SHADOW_DATA_DIR must be an absolute path"' "relative SHADOW_DATA_DIR refused"
EXTRA=(SHADOW_DATA_DIR="$W/nope")
runb run
check '[[ $RC -ne 0 ]] && has "data folder does not exist" && [[ ! -e "$W/nope" ]]' "missing data folder: not created, no status"
EXTRA=(SHADOW_BACKUP_LOCAL_KEEP=0)
runb run
check '[[ $RC -ne 0 && "$(status_field stage)" == setup && "$(status_field reason)" == "<absent>" ]]' "bad setting: setup failure without not_configured"
EXTRA=(SHADOW_BACKUP_CRYPT_REMOTE="bad-name")
runb run
check '[[ $RC -ne 0 ]] && has "may contain only letters"' "crypt remote name checked"

# --- 13. archive stage failure: a symlink in the data folder
scenario "symlink in the data folder"
ln -s /etc/hostname "$D/memory/link"
runb run
check '[[ $RC -ne 0 && "$(status_field stage)" == archive ]]' "failed at archive"
check '[[ "$(remote_files)" == 0 ]]' "nothing uploaded"

# --- 14. upload failure: the remote folder is not writable
scenario "upload failure"
chmod 0500 "$REMOTE"
runb run
chmod 0700 "$REMOTE"
check '[[ $RC -ne 0 && "$(status_field stage)" == upload ]]' "failed at upload"

# --- 15. lock: a second run does not touch the status
scenario "lock held"
seed_status
( flock -n 9 && sleep 5 ) 9>"$STATE/lock" &
LOCKPID=$!
sleep 0.5
runb run
check '[[ $RC -ne 0 ]] && has "another backup"' "refused while locked"
check '[[ "$(status_field runId)" == seed ]]' "status untouched"
wait "$LOCKPID" 2>/dev/null

# --- 16. SIGTERM (TimeoutStartSec, systemctl stop): failed with the stage
scenario "stopped by SIGTERM"
cat > "$W/slow-rclone" <<EOF
#!/bin/bash
if [[ " \$* " == *" copy "* ]]; then sleep 30; fi
exec rclone "\$@"
EOF
chmod +x "$W/slow-rclone"
EXTRA=(SHADOW_BACKUP_RCLONE="$W/slow-rclone")
setsid bash -c 'exec "$@"' _ env -i PATH="$PATH" HOME="$W/home" STATE_DIRECTORY="$STATE" RUNTIME_DIRECTORY="$RUNTIME" \
  CREDENTIALS_DIRECTORY="$CRED" SHADOW_DATA_DIR="$D" SHADOW_BACKUP_DRIVE_PATH="$REMOTE" "${EXTRA[@]}" bash "$B" run > "$W/out" 2>&1 &
BPID=$!
for _ in $(seq 1 50); do [[ "$(status_field result)" == running ]] && has "archive written" && break; sleep 0.2; done
sleep 0.5
kill -TERM -- "-$BPID" 2>/dev/null
wait "$BPID"; RC=$?
check '[[ $RC -ne 0 ]]' "non-zero after SIGTERM"
check '[[ "$(status_field result)" == failed && "$(status_field stage)" == upload ]]' "failed, stage upload"

# --- 18. more root-less scenarios
scenario "instance form: unknown command and extra argument"
runb --instance bogus
check '[[ $RC -ne 0 ]] && has "unknown command '"'"'bogus'"'"'"' "--instance bogus refused"
runb --instance "bogus:x"
check '[[ $RC -ne 0 ]] && has "unknown command '"'"'bogus'"'"'"' "--instance bogus:<arg> refused"
runb --instance run:extra
check '[[ $RC -ne 0 ]] && has "run takes no archive"' "--instance run:<arg> refused"
runb --instance list:extra
check '[[ $RC -ne 0 ]] && has "list takes no archive"' "--instance list:<arg> refused"
runb --instance run extra
check '[[ $RC -ne 0 ]] && has "--instance takes one value"' "--instance with two values refused"
check '[[ "$(remote_files)" == 0 ]]' "nothing uploaded by refused commands"

scenario "REMOTE_DAYS=0 never prunes the remote"
EXTRA=(SHADOW_BACKUP_REMOTE_DAYS=0)
CE2=(RCLONE_CONFIG_SHADOWCRYPT_TYPE=crypt RCLONE_CONFIG_SHADOWCRYPT_REMOTE="gdrive:$REMOTE"
    RCLONE_CONFIG_SHADOWCRYPT_FILENAME_ENCRYPTION=standard RCLONE_CONFIG_SHADOWCRYPT_DIRECTORY_NAME_ENCRYPTION=true
    RCLONE_CONFIG_SHADOWCRYPT_PASSWORD="$(printf '%s' "$PW" | rclone obscure -)" RCLONE_CONFIG_SHADOWCRYPT_PASSWORD2="$(printf '%s' "$SALT" | rclone obscure -)")
printf 'old\n' > "$W/old.tgz"
env "${CE2[@]}" rclone --config "$CRED/shadow-backup.rclone.conf" copyto "$W/old.tgz" shadowcrypt:shadow-assistant-pi-20200101-000000.tar.gz >/dev/null 2>&1
env "${CE2[@]}" rclone --config "$CRED/shadow-backup.rclone.conf" touch --timestamp 2020-01-01T00:00:00 shadowcrypt:shadow-assistant-pi-20200101-000000.tar.gz >/dev/null 2>&1
runb run
check '[[ $RC -eq 0 ]] && ! has "remote pruned"' "run ok, prune skipped"
check 'has "remote keeps 0 days"' "log shows 0 days"
runb list
check 'has "shadow-assistant-pi-20200101-000000.tar.gz  (Pi)"' "old Pi archive still on the remote"
EXTRA=(SHADOW_BACKUP_REMOTE_DAYS=abc)
runb run
check '[[ $RC -ne 0 ]] && has "SHADOW_BACKUP_REMOTE_DAYS must be a whole number"' "non-numeric REMOTE_DAYS refused"

scenario "restore-test without a local copy"
runb run
NAME="$(newest_local)"
rm -f "$STATE/archives/$NAME"
runb restore-test
check '[[ $RC -eq 0 ]] && has "no local copy kept any more" && has "RESTORE TEST: PASS"' "passes against the manifest only"
check '! has "identical to the local copy"' "no local comparison claimed"

scenario "no secret in output, status or any rclone argv"
cat > "$W/spy-rclone" <<EOF
#!/bin/bash
echo "\$*" >> "$W/argv.log"
if [[ " \$* " == *" copy "* ]]; then sleep 3; fi
exec rclone "\$@"
EOF
chmod +x "$W/spy-rclone"; : > "$W/argv.log"; : > "$W/ps.log"
EXTRA=(SHADOW_BACKUP_RCLONE="$W/spy-rclone")
runb run &
RPID=$!
for _ in $(seq 1 60); do grep -q ' copy ' "$W/argv.log" && break; sleep 0.1; done
for _ in 1 2 3; do ps -eo args >> "$W/ps.log"; sleep 0.3; done
wait "$RPID"
check '[[ -s "$W/argv.log" ]] && grep -q " copy " "$W/argv.log"' "spy saw the rclone calls"
check '! grep -qF -- "$PW" "$W/argv.log" "$W/ps.log" && ! grep -qF -- "$SALT" "$W/argv.log" "$W/ps.log"' "no password in rclone argv or ps"
check '! grep -qE "RCLONE_CONFIG_[A-Z]+_PASSWORD" "$W/argv.log" "$W/ps.log"' "no crypt setting on a command line"
check '! grep -qF -- "$PW" "$W/out" "$D/backup/status.json" && ! grep -qF -- "$SALT" "$W/out"' "no password in output or status"
check '! grep -rqF -- "$PW" "$STATE" 2>/dev/null' "no password in the state folder"

scenario "leftover .partial is cleaned"
mkdir -p "$STATE/archives"
printf 'junk' > "$STATE/archives/shadow-assistant-pi-20200101-000000.tar.gz.partial"
runb run
check '[[ $RC -eq 0 ]] && ! find "$STATE/archives" -name "*.partial" | grep -q .' "stale .partial removed after a good run"
check '[[ "$(find "$STATE/archives" -name "*.tar.gz" | wc -l)" == 1 ]]' "one real archive"

# --- 19. warnings (T19.8): fixed codes in status.json, the text only in the journal
# warnings_json: the list as JSON, "<absent>" without the field.
warnings_json() { node -e 'const o = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); process.stdout.write("warnings" in o ? JSON.stringify(o.warnings) : "<absent>");' "$D/backup/status.json" 2>&1; }
# rclone with $NOTICE on stderr of every copy, then the shell line $AFTER_NOTICE.
cat > "$W/noisy-rclone" <<'EOF'
#!/bin/bash
if [[ " $* " == *" copy "* ]]; then printf '%s\n' "$NOTICE" >&2; eval "${AFTER_NOTICE:-}"; fi
exec rclone "$@"
EOF
chmod +x "$W/noisy-rclone"
NOTICE="2026/12/01 03:30:00 NOTICE: gdrive: This remote uses rclone's shared drive client_id, which is being retired and will stop working during 2026."

scenario "warnings: none"
runb run
check '[[ $RC -eq 0 && "$(warnings_json)" == "[]" ]]' "a clean run writes an empty list"
EXTRA=(SHADOW_ASSISTANT_DIR="$C")
runb run
check '[[ $RC -eq 0 && "$(warnings_json)" == "[]" ]]' "no daily folder yet is not a warning"
EXTRA=(SHADOW_ASSISTANT_DIR="$C" SHADOW_VAULT_DIR=)
runb run
check '[[ $RC -eq 0 && "$(warnings_json)" == "[]" ]]' "no vault is not a warning"

scenario "warnings: rclone deprecation"
EXTRA=(SHADOW_BACKUP_RCLONE="$W/noisy-rclone" NOTICE="$NOTICE")
runb run
check '[[ $RC -eq 0 && "$(status_field result)" == ok ]]' "the backup is ok"
check '[[ "$(warnings_json)" == "[\"rclone_deprecation\"]" ]]' "code for a client_id being retired"
check 'has "shared drive client_id"' "rclone's text is in the journal"
check '! grep -qi "client_id\|gdrive" "$D/backup/status.json"' "and not in status.json"
EXTRA=(SHADOW_BACKUP_RCLONE="$W/noisy-rclone" NOTICE="NOTICE: this option is Deprecated")
runb run
check '[[ "$(warnings_json)" == "[\"rclone_deprecation\"]" ]]' "code for the word deprecated"
EXTRA=(SHADOW_BACKUP_RCLONE="$W/noisy-rclone" NOTICE="NOTICE: something else")
runb run
check '[[ "$(warnings_json)" == "[]" ]]' "another notice is no warning; the next clean run clears the list"

scenario "warnings: files that cannot be decrypted, and several codes"
printf 'x' > "$REMOTE/deprecated-notes.txt"
runb run
check '[[ $RC -eq 0 && "$(warnings_json)" == "[\"undecryptable_remote\"]" ]]' "undecryptable_remote; a file name is not a deprecation"
check 'has "could not be decrypted"' "still in the journal"
mkdir -p "$W/elsewhere19" "$V/$C/Assistant"
ln -s "$W/elsewhere19" "$V/$C/Assistant/daily"
EXTRA=(SHADOW_ASSISTANT_DIR="$C" SHADOW_BACKUP_RCLONE="$W/noisy-rclone" NOTICE="$NOTICE")
runb run
check '[[ $RC -eq 0 && "$(warnings_json)" == "[\"rclone_deprecation\",\"undecryptable_remote\",\"daily_not_plain\"]" ]]' "all three, a linked daily folder included"
runb list
check '[[ "$(status_field result)" == ok ]] && [[ "$(warnings_json)" == *daily_not_plain* ]]' "list leaves status.json alone"

scenario "warnings: bad daily settings"
for bad in "SHADOW_ASSISTANT_DIR=../x" "SHADOW_ASSISTANT_DIR=/abs" 'SHADOW_ASSISTANT_DIR=a\b'; do
  EXTRA=("$bad")
  runb run
  check '[[ $RC -eq 0 && "$(warnings_json)" == "[\"daily_bad_setting\"]" ]]' "daily_bad_setting for $bad"
done
EXTRA=(SHADOW_ASSISTANT_DIR="$C" SHADOW_VAULT_DIR=relative/vault)
runb run
check '[[ $RC -eq 0 && "$(warnings_json)" == "[\"daily_bad_setting\"]" ]]' "daily_bad_setting for a relative vault"

scenario "warnings: a failed run keeps what it saw"
EXTRA=(SHADOW_ASSISTANT_DIR=../x SHADOW_BACKUP_RCLONE="$W/noisy-rclone" NOTICE="$NOTICE" AFTER_NOTICE="exit 7")
runb run
check '[[ $RC -ne 0 && "$(status_field result)" == failed && "$(status_field stage)" == upload ]]' "rclone's exit status still fails the run"
check '[[ "$(warnings_json)" == "[\"rclone_deprecation\",\"daily_bad_setting\"]" ]]' "with the codes"
rm -f "$CRED"/*
runb run
check '[[ "$(status_field reason)" == not_configured && "$(warnings_json)" == "[]" ]]' "failed in setup: an empty list"

scenario "warnings: their files cannot be written"
# In a loop: the script may only now be creating the log.
EXTRA=(SHADOW_BACKUP_RCLONE="$W/noisy-rclone" NOTICE="$NOTICE" AFTER_NOTICE="cd $RUNTIME/shadow-backup.* && until rm -rf rclone.log warnings; mkdir rclone.log warnings; do :; done; echo blocked >&2; cd /")
printf 'x' > "$REMOTE/foreign.bin"
runb run
check '[[ $RC -eq 0 && "$(status_field result)" == ok && "$(warnings_json)" == "[]" ]] && has "blocked"' "the backup is not affected"

scenario "warnings: stopped by SIGTERM"
EXTRA=(SHADOW_BACKUP_RCLONE="$W/noisy-rclone" NOTICE="$NOTICE" AFTER_NOTICE="sleep 30")
setsid bash -c 'exec "$@"' _ env -i PATH="$PATH" HOME="$W/home" STATE_DIRECTORY="$STATE" RUNTIME_DIRECTORY="$RUNTIME" \
  CREDENTIALS_DIRECTORY="$CRED" SHADOW_DATA_DIR="$D" SHADOW_BACKUP_DRIVE_PATH="$REMOTE" "${EXTRA[@]}" bash "$B" run > "$W/out" 2>&1 &
BPID=$!
for _ in $(seq 1 50); do has "being retired" && break; sleep 0.2; done
check '[[ "$(status_field result)" == running && "$(warnings_json)" == "<absent>" ]]' "rclone's text comes at once; no list while running"
kill -TERM -- "-$BPID" 2>/dev/null
wait "$BPID"; RC=$?
check '[[ $RC -ne 0 && "$(status_field result)" == failed && "$(status_field stage)" == upload ]]' "failed, stage upload"
check '[[ "$(warnings_json)" == "[\"rclone_deprecation\"]" && ! -e "$D/backup/status.json.tmp" ]]' "valid status with the code"
check '[[ -z "$(ls -A "$RUNTIME")" ]]' "no temporary folder left behind"

# --- 17. usage
scenario "usage"
runb bogus
check '[[ $RC -ne 0 ]] && has "unknown command"' "unknown command"
runb run extra
check '[[ $RC -ne 0 ]]' "run takes no argument"
bash "$SETUP" set-secret bogus > "$W/out" 2>&1; RC=$?
check '[[ $RC -ne 0 ]] && has "set-secret needs rclone-conf"' "setup-backup: unknown secret name"
bash "$SETUP" restore-test "../x" > "$W/out" 2>&1; RC=$?
check '[[ $RC -ne 0 ]] && has "not an archive name"' "setup-backup: bad archive name"
if [[ $EUID -ne 0 ]]; then
  bash "$SETUP" install > "$W/out" 2>&1; RC=$?
  check '[[ $RC -ne 0 ]] && has "run as root"' "setup-backup: install needs root"
fi

printf '\n%d scenarios, %d checks passed, %d failed\n' "$SCENARIOS" "$PASS" "$FAIL"
[[ $FAIL -eq 0 ]]
