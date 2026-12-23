#!/usr/bin/env bash
# shadow-backup: the encrypted backup of the Pi Core's data (docs/13-pi-core-and-agents.md
# section 7.6, K8, T19; steps: docs/05-deploy.md section 7 "Backups on the Pi").
# Installed by setup-backup.sh as /usr/local/lib/shadow-assistant/shadow-backup
# (with data-manifest.mjs next to it) and run by shadow-backup@.service as the
# Core's account:
#
#   shadow-backup --instance <systemd instance>    (the unit: %I)
#   shadow-backup run | list | restore [<archive>] | restore-test [<archive>]
#
#   run           1. copies the data folder (SHADOW_DATA_DIR) without backup/
#                    and, if it exists, <SHADOW_VAULT_DIR>/<SHADOW_ASSISTANT_DIR>/Assistant/daily/
#                    into a work folder, consistently while the Core writes
#                    (data-manifest.mjs snapshot: sha256 of every file);
#                 2. packs data/, daily/ and their manifests (manifest/*.json)
#                    into shadow-assistant-pi-YYYYMMDD-HHMMSS.tar.gz (UTC);
#                 3. copies it to the rclone crypt remote (names encrypted too)
#                    on top of the Drive remote and checks it is listed there;
#                 4. deletes this script's archives older than
#                    SHADOW_BACKUP_REMOTE_DAYS days on the remote and keeps the
#                    newest SHADOW_BACKUP_LOCAL_KEEP locally.
#                 Status for the Core: <data>/backup/status.json (below).
#   list          the archives on the remote (this script's and the PC's
#                 backup-data.ps1 ones, shadow-assistant-data-*).
#   restore       downloads one archive (default: the newest of this script)
#                 and unpacks it into $STATE_DIRECTORY/restore/<name>/, which
#                 must not exist. The live data folder is never written.
#   restore-test  the restore drill (T19.3): downloads an archive of this
#                 script (default: the newest) into a temporary folder, checks
#                 that it is the same file as the local copy (sha256, when that
#                 copy is still kept), unpacks it and compares every file with
#                 the manifest written at backup time (file list, size, sha256,
#                 record counts). Then, for information only, the archive
#                 against the live data folder. Exit 0 = PASS. The temporary
#                 folder is removed; the live data is only read.
#
# Settings: the environment of the unit (EnvironmentFile=/etc/shadow-assistant/core.env,
# the Core's own file, T17.1): SHADOW_DATA_DIR (absolute; required),
# SHADOW_VAULT_DIR and SHADOW_ASSISTANT_DIR (the daily summaries; unset = not in
# the backup), SHADOW_BACKUP_DRIVE_REMOTE (gdrive), SHADOW_BACKUP_DRIVE_PATH
# (shadow-assistant-backup), SHADOW_BACKUP_CRYPT_REMOTE (shadowcrypt),
# SHADOW_BACKUP_REMOTE_DAYS (60; 0 = never delete), SHADOW_BACKUP_LOCAL_KEEP (3):
# the same names and defaults as the PC's backup-data.ps1.
# From systemd: STATE_DIRECTORY (archives, work folders, the lock),
# CREDENTIALS_DIRECTORY. Each process makes its own temporary folder (the rclone
# config copy, rclone's cache) under the unit's private /tmp (PrivateTmp=;
# RUNTIME_DIRECTORY instead when set, for the tests) and removes it at exit.
#
# Secrets (ImportCredential=shadow-backup.* of the unit, from
# /etc/credstore/shadow-backup.<name>, root 0600; never in core.env):
#   shadow-backup.rclone.conf       the rclone config with the Drive remote
#                                   (OAuth token). Copied to the temporary folder
#                                   for each run, so a refreshed token can be
#                                   written there (and is dropped afterwards).
#   shadow-backup.crypt-password    the crypt passwords of the PC's .env
#   shadow-backup.crypt-salt        (SHADOW_BACKUP_CRYPT_PASSWORD / _SALT).
# As on the PC, the crypt remote is defined through rclone's environment
# config (RCLONE_CONFIG_<NAME>_*) of the rclone processes only, with the
# passwords obscured by "rclone obscure -" from stdin; never on a command line,
# never logged. Without the two password files a crypt remote of that name in
# the rclone config is used, only if it is of type crypt.
#
# Status file (the Core's backup-producer.ts reads it; the shape of the PC's
# backup-data.ps1): {version: 1, runId, startedAt, finishedAt?, result:
# running|ok|failed, stage?: setup|archive|upload|prune, lastSuccessAt}, ISO
# 8601 UTC, written atomically (status.json.tmp + rename) at the start and the
# end of a run. Additive: "reason": "not_configured" on a setup failure caused
# by missing or unusable secrets / remotes; "warnings": [codes] on ok and
# failed (T19.8), the codes of WARNING_CODES below seen by this run, [] when
# none (on failed: only what was seen until then). No error text, paths or file
# names (journalctl -u 'shadow-backup@*'). Not written when the data folder is
# missing. A run stopped by SIGTERM (TimeoutStartSec, systemctl stop) ends as
# failed.
#
# This file holds no user names, addresses, remote names of a real setup or secrets.

set -euo pipefail
umask 077
export LC_ALL=C

HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
readonly HERE
readonly PREFIX="shadow-assistant-pi-"
readonly PC_PREFIX="shadow-assistant-data-"
readonly SUFFIX=".tar.gz"
readonly NAME_RE='^shadow-assistant-(pi|data)-[0-9]{8}-[0-9]{6}\.tar\.gz$'
readonly CRED_CONF="shadow-backup.rclone.conf"
readonly CRED_PW="shadow-backup.crypt-password"
readonly CRED_SALT="shadow-backup.crypt-salt"
# Overridable for the tests only.
MANIFEST="${SHADOW_BACKUP_MANIFEST_JS:-$HERE/data-manifest.mjs}"
NODE="${SHADOW_BACKUP_NODE:-node}"
RCLONE="${SHADOW_BACKUP_RCLONE:-rclone}"

log() { printf 'shadow-backup: %s\n' "$*"; }
err() { printf 'shadow-backup: ERROR: %s\n' "$*" >&2; }
die() { err "$*"; exit 1; }

trim() {
  local s="$1"
  s="${s#"${s%%[![:space:]]*}"}"
  s="${s%"${s##*[![:space:]]}"}"
  printf '%s' "$s"
}

now_iso() { date -u +%Y-%m-%dT%H:%M:%S.%3NZ; }

# ---------------------------------------------------------------- settings
DATA_DIR=""
STATE=""
RUNTIME=""
CRED=""
DRIVE_REMOTE=""
DRIVE_PATH=""
CRYPT_REMOTE=""
DAYS=""
KEEP=""
LOCAL_DIR=""

# The data folder as the Core resolves it on the Pi: SHADOW_DATA_DIR of
# core.env, absolute (docs/13 section 7.1; the Pi has no default folder).
resolve_data_dir() {
  local d
  d="$(trim "${SHADOW_DATA_DIR:-}")"
  [[ "$d" == /* ]] || return 1
  while [[ "$d" == */ && "$d" != / ]]; do d="${d%/}"; done
  DATA_DIR="$d"
}

resolve_dirs() {
  [[ -z "$RUNTIME" ]] || return 0   # once per process (restore calls it twice)
  STATE="${STATE_DIRECTORY:-}"
  # One StateDirectory= in the unit; take the first if more.
  STATE="${STATE%%:*}"
  [[ "$STATE" == /* && -d "$STATE" ]] || die "STATE_DIRECTORY is not set (run through the unit: setup-backup.sh, docs/05 section 7 \"Backups on the Pi\")"
  LOCAL_DIR="$STATE/archives"
  # Per process, never shared between instances (a "list" during the nightly
  # "run" must not replace its config copy).
  local base="${RUNTIME_DIRECTORY:-${TMPDIR:-/tmp}}"
  base="${base%%:*}"
  RUNTIME="$(mktemp -d "$base/shadow-backup.XXXXXX")" || die "cannot create a temporary folder in $base"
  trap cleanup_work EXIT
  WARN_FILE="$RUNTIME/warnings"
  RCLONE_LOG="$RUNTIME/rclone.log"
}

# ---------------------------------------------------------------- warnings
# The codes status.json can hold (T19.8); the Core has one sentence for each
# (backup-producer.ts, BACKUP_WARNINGS_TR). Not warnings, journal only: no daily
# summaries because the vault or the companion folder is not set (switched off)
# or the folder does not exist yet (normal until the Core writes the first one).
#   rclone_deprecation    rclone says that something this setup uses goes away
#   undecryptable_remote  files on the remote that these passwords do not open
#   daily_not_plain       the daily folder is a link or not a folder: left out
#   daily_bad_setting     SHADOW_VAULT_DIR / SHADOW_ASSISTANT_DIR unusable: left out
readonly WARNING_CODES=(rclone_deprecation undecryptable_remote daily_not_plain daily_bad_setting)
# rclone's words for it: "... is deprecated", and for the shared Google client_id
# "... is being retired and will stop working during 2026" (rclone 1.75).
readonly DEPRECATION_RE='deprecat|being retired|will stop working'
WARN_FILE=""     # codes noted so far, one per line: a file, because some come from subshells
RCLONE_LOG=""    # what rclone wrote to stderr in this run
WARNINGS=""      # the JSON list items for write_status

# Never fails: a warning must not break a backup.
note_warning() { { printf '%s\n' "$1" >> "$WARN_FILE"; } 2>/dev/null || true; }

# Sets WARNINGS. Only the fixed words of WARNING_CODES get in, each once.
collect_warnings() {
  local code list=""
  # Not the "Skipping undecryptable file name" lines: they start with a foreign file's name.
  if [[ -n "$(grep -iE -- "$DEPRECATION_RE" "$RCLONE_LOG" 2>/dev/null | grep -vi undecryptable)" ]]; then note_warning rclone_deprecation; fi
  for code in "${WARNING_CODES[@]}"; do
    if grep -qxF -- "$code" "$WARN_FILE" 2>/dev/null; then list+="${list:+, }\"$code\""; fi
  done
  WARNINGS="$list"
}

# Remote settings; a bad value is a setup failure.
resolve_remote_settings() {
  DRIVE_REMOTE="$(trim "${SHADOW_BACKUP_DRIVE_REMOTE:-}")"; DRIVE_REMOTE="${DRIVE_REMOTE:-gdrive}"
  DRIVE_PATH="$(trim "${SHADOW_BACKUP_DRIVE_PATH:-}")"; DRIVE_PATH="${DRIVE_PATH:-shadow-assistant-backup}"
  CRYPT_REMOTE="$(trim "${SHADOW_BACKUP_CRYPT_REMOTE:-}")"; CRYPT_REMOTE="${CRYPT_REMOTE:-shadowcrypt}"
  DAYS="$(trim "${SHADOW_BACKUP_REMOTE_DAYS:-}")"; DAYS="${DAYS:-60}"
  KEEP="$(trim "${SHADOW_BACKUP_LOCAL_KEEP:-}")"; KEEP="${KEEP:-3}"
  [[ "$DRIVE_REMOTE" =~ ^[A-Za-z0-9_][A-Za-z0-9_.-]*$ ]] || { err "SHADOW_BACKUP_DRIVE_REMOTE must be a plain rclone remote name"; return 1; }
  # It becomes part of an environment variable name.
  [[ "$CRYPT_REMOTE" =~ ^[A-Za-z0-9_]+$ ]] || { err "SHADOW_BACKUP_CRYPT_REMOTE may contain only letters, digits and _"; return 1; }
  [[ "$DRIVE_PATH" != *$'\n'* ]] || { err "SHADOW_BACKUP_DRIVE_PATH must be one line"; return 1; }
  [[ "$DAYS" =~ ^[0-9]{1,5}$ ]] || { err "SHADOW_BACKUP_REMOTE_DAYS must be a whole number >= 0 (got '$DAYS')"; return 1; }
  [[ "$KEEP" =~ ^[0-9]{1,4}$ && "$KEEP" -ge 1 ]] || { err "SHADOW_BACKUP_LOCAL_KEEP must be a whole number >= 1 (got '$KEEP')"; return 1; }
  DAYS=$((10#$DAYS)); KEEP=$((10#$KEEP))
}

# The daily summaries folder (docs/13 section 7.4, the mirror's rule in
# core/src/mirror.ts resolveMirrorRoots): <SHADOW_VAULT_DIR>/<SHADOW_ASSISTANT_DIR>/Assistant/daily,
# the companion a forward-slash folder relative to the vault, no "..". Prints
# the folder; returns 1 (with the reason logged) when it is off or missing:
# then the backup goes on without it (it is the only copy, but its absence is
# not an error: the Core writes it only where the vault sync runs).
daily_dir() {
  local vault comp seg out="" d real expect
  vault="$(trim "${SHADOW_VAULT_DIR:-}")"
  comp="$(trim "${SHADOW_ASSISTANT_DIR:-}")"
  if [[ -z "$comp" ]]; then log "daily summaries: not in this backup (SHADOW_ASSISTANT_DIR is not set)" >&2; return 1; fi
  if [[ "$vault" != /* ]]; then
    [[ -z "$vault" ]] || note_warning daily_bad_setting
    log "daily summaries: not in this backup (SHADOW_VAULT_DIR is not an absolute path)" >&2; return 1
  fi
  if [[ "$comp" == /* || "$comp" == *\\* || "$comp" =~ ^[A-Za-z]: ]]; then
    note_warning daily_bad_setting
    log "daily summaries: not in this backup (SHADOW_ASSISTANT_DIR must be a forward-slash folder relative to SHADOW_VAULT_DIR without '..')" >&2; return 1
  fi
  local segs=()
  IFS=/ read -r -a segs <<<"$comp"
  for seg in "${segs[@]}"; do
    [[ -n "$seg" ]] || continue
    if [[ "$seg" == . || "$seg" == .. ]]; then
      note_warning daily_bad_setting
      log "daily summaries: not in this backup (SHADOW_ASSISTANT_DIR must be a forward-slash folder relative to SHADOW_VAULT_DIR without '..')" >&2; return 1
    fi
    out="$out/$seg"
  done
  [[ -n "$out" ]] || { log "daily summaries: not in this backup (SHADOW_ASSISTANT_DIR is empty)" >&2; return 1; }
  while [[ "$vault" == */ && "$vault" != / ]]; do vault="${vault%/}"; done
  d="$vault$out/Assistant/daily"
  if [[ ! -e "$d" && ! -L "$d" ]]; then log "daily summaries: no folder yet ($d); nothing to add" >&2; return 1; fi
  # Never through a link: the real path must be the expected one (the Core's
  # write gate refuses links in the area too).
  real="$(realpath -e -- "$d" 2>/dev/null || true)"
  expect="$(realpath -e -- "$vault" 2>/dev/null || true)$out/Assistant/daily"
  if [[ ! -d "$d" || -L "$d" || "$real" != "$expect" ]]; then
    note_warning daily_not_plain
    log "WARNING: daily summaries: $d is not a plain folder (a link on the way?); not followed, not in this backup" >&2; return 1
  fi
  printf '%s' "$d"
}

# ---------------------------------------------------------------- status file
STATUS_FILE=""
RUN_ID=""
STARTED_AT=""
LAST_SUCCESS=""   # ISO or empty (= null)
STAGE="setup"
REASON=""

# lastSuccessAt of an existing status file, as ISO UTC; empty when missing,
# unreadable or invalid (as backup-common.ps1 Read-ShadowBackupLastSuccess).
read_last_success() {
  [[ -f "$STATUS_FILE" ]] || return 0
  "$NODE" -e '
    const fs = require("fs");
    try {
      let s = fs.readFileSync(process.argv[1], "utf8");
      if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
      const v = JSON.parse(s).lastSuccessAt;
      if (typeof v === "string" && v !== "") {
        const t = Date.parse(v);
        if (Number.isFinite(t)) process.stdout.write(new Date(t).toISOString());
      }
    } catch {}
  ' "$STATUS_FILE" 2>/dev/null || true
}

json_str_or_null() { if [[ -n "$1" ]]; then printf '"%s"' "$1"; else printf 'null'; fi; }

# write_status <result> [finishedAt]: every value is a fixed word, a UUID or a
# timestamp, so plain printf makes valid JSON.
write_status() {
  local result="$1" finished="${2:-}" text dir
  dir="$(dirname -- "$STATUS_FILE")"
  [[ -d "$dir" ]] || mkdir -m 0700 -- "$dir"
  text="{\"version\": 1, \"runId\": \"$RUN_ID\", \"startedAt\": \"$STARTED_AT\""
  [[ -z "$finished" ]] || text+=", \"finishedAt\": \"$finished\""
  text+=", \"result\": \"$result\""
  if [[ "$result" == failed ]]; then
    text+=", \"stage\": \"$STAGE\""
    [[ -z "$REASON" ]] || text+=", \"reason\": \"$REASON\""
  fi
  [[ "$result" == running ]] || text+=", \"warnings\": [$WARNINGS]"
  text+=", \"lastSuccessAt\": $(json_str_or_null "$LAST_SUCCESS")}"
  # Checked step by step: callers use "write_status || ...", where set -e is
  # off, and a failed write must never replace the last good file.
  if ! printf '%s\n' "$text" > "$STATUS_FILE.tmp"; then rm -f -- "$STATUS_FILE.tmp"; return 1; fi
  mv -f -T -- "$STATUS_FILE.tmp" "$STATUS_FILE" || { rm -f -- "$STATUS_FILE.tmp"; return 1; }
}

# ---------------------------------------------------------------- rclone
CONF=""
CRYPT_ENV=()

# The crypt variables are set with the builtin export in a subshell, so the
# obscured passwords never appear in a command line (argv of env or rclone).
rcl() {
  (
    if [[ ${#CRYPT_ENV[@]} -gt 0 ]]; then export "${CRYPT_ENV[@]}"; fi
    exec "$RCLONE" --config "$CONF" --cache-dir "$RUNTIME/rclone-cache" "$@"
  )
}

# rcl for the long commands: rclone's stderr goes to the journal as it comes and
# is also kept for collect_warnings. The exit status is rclone's (pipefail); tee
# never counts, so a full /tmp does not fail the backup.
rcl_logged() {
  { rcl "$@" 2>&1 >&3 3>&- | { tee -a -- "$RCLONE_LOG" 2>/dev/null || true; } >&2; } 3>&1
}

# Sets CONF and CRYPT_ENV. Returns 1 (REASON=not_configured) when a secret or
# remote is missing or unusable; the reason goes to the journal only.
setup_rclone() {
  CRED="${CREDENTIALS_DIRECTORY:-}"
  REASON="not_configured"
  command -v "$RCLONE" >/dev/null 2>&1 || { err "rclone not found (docs/05 section 7 \"Backups on the Pi\")"; REASON=""; return 1; }
  if [[ -z "$CRED" || ! -s "$CRED/$CRED_CONF" ]]; then
    err "not configured: credential $CRED_CONF is missing or empty (/etc/credstore/$CRED_CONF; setup-backup.sh set-secret rclone-conf)"; return 1
  fi
  CONF="$RUNTIME/rclone.conf"
  rm -f -- "$CONF"
  # A private copy: rclone writes a refreshed OAuth token back to its config.
  ( umask 077; cat -- "$CRED/$CRED_CONF" > "$CONF" ) || { err "cannot copy the rclone config to $RUNTIME"; return 1; }
  local remotes
  remotes="$("$RCLONE" --config "$CONF" listremotes 2>/dev/null)" || { err "not configured: rclone cannot read the rclone config ($CRED_CONF)"; return 1; }
  if ! grep -qxF -- "$DRIVE_REMOTE:" <<<"$remotes"; then
    err "not configured: rclone remote '$DRIVE_REMOTE' is not in $CRED_CONF (SHADOW_BACKUP_DRIVE_REMOTE)"; return 1
  fi
  local have_pw=0 have_salt=0
  [[ -s "$CRED/$CRED_PW" ]] && have_pw=1
  [[ -s "$CRED/$CRED_SALT" ]] && have_salt=1
  if (( have_pw != have_salt )); then
    err "not configured: both crypt passwords are needed ($CRED_PW and $CRED_SALT; setup-backup.sh set-secret crypt-password / crypt-salt)"; return 1
  fi
  if (( have_pw == 0 )); then
    if ! grep -qxF -- "$CRYPT_REMOTE:" <<<"$remotes"; then
      err "not configured: no crypt passwords ($CRED_PW, $CRED_SALT) and no '$CRYPT_REMOTE' remote in $CRED_CONF"; return 1
    fi
    # Refuse anything but a crypt remote: a same-named drive or local remote
    # would upload the data unencrypted. (Output not logged: holds secrets.)
    if ! "$RCLONE" --config "$CONF" config show "$CRYPT_REMOTE" 2>/dev/null | grep -qE '^[[:space:]]*type[[:space:]]*=[[:space:]]*crypt[[:space:]]*$'; then
      err "not configured: rclone remote '$CRYPT_REMOTE' is not of type crypt; refusing to upload unencrypted data"; return 1
    fi
    log "crypt remote: '$CRYPT_REMOTE' from the rclone config"
    REASON=""
    return 0
  fi
  local o1 o2 pfx
  # One line each; "obscure -" reads it from stdin (never a command-line argument).
  o1="$(head -n1 -- "$CRED/$CRED_PW" | tr -d '\r' | "$RCLONE" obscure - 2>/dev/null | tail -n1)" || o1=""
  o2="$(head -n1 -- "$CRED/$CRED_SALT" | tr -d '\r' | "$RCLONE" obscure - 2>/dev/null | tail -n1)" || o2=""
  if [[ -z "$o1" || -z "$o2" ]]; then err "not configured: rclone could not read the crypt passwords"; return 1; fi
  pfx="RCLONE_CONFIG_${CRYPT_REMOTE^^}_"
  CRYPT_ENV=(
    "${pfx}TYPE=crypt"
    "${pfx}REMOTE=$DRIVE_REMOTE:$DRIVE_PATH"
    "${pfx}FILENAME_ENCRYPTION=standard"
    "${pfx}DIRECTORY_NAME_ENCRYPTION=true"
    "${pfx}PASSWORD=$o1"
    "${pfx}PASSWORD2=$o2"
  )
  log "crypt remote: '$CRYPT_REMOTE' on $DRIVE_REMOTE:$DRIVE_PATH (passwords from the credentials)"
  REASON=""
  return 0
}

# Remote archive names (one per line, sorted), filtered by the name rule.
# Names rclone cannot decrypt are reported (wrong passwords or foreign files).
remote_names() {
  local out errf n
  errf="$RUNTIME/lsf.err"
  out="$(rcl lsf "$CRYPT_REMOTE:" --files-only --include "$PREFIX*$SUFFIX" --include "$PC_PREFIX*$SUFFIX" 2>"$errf")" || { cat -- "$errf" >&2; rm -f -- "$errf"; return 1; }
  { cat -- "$errf" >> "$RCLONE_LOG"; } 2>/dev/null || true
  n="$(grep -ci 'decrypt' "$errf" || true)"
  [[ "$n" == 0 ]] || note_warning undecryptable_remote
  [[ "$n" == 0 ]] || log "WARNING: $n file(s) on the remote could not be decrypted: other crypt passwords, or files not written by this crypt remote" >&2
  rm -f -- "$errf"
  grep -E "$NAME_RE" <<<"$out" | sort || true
}

# ---------------------------------------------------------------- lock
take_lock() {
  exec 9>"$STATE/lock"
  flock -n 9 || die "another backup, restore or restore test is running (lock $STATE/lock)"
}

# ---------------------------------------------------------------- run
WORK=""
cleanup_work() {
  [[ -z "$WORK" ]] || rm -rf -- "$WORK"
  [[ -z "$RUNTIME" ]] || rm -rf -- "$RUNTIME"
}

finish() {
  local rc=$?
  trap - EXIT TERM INT
  collect_warnings || true   # before cleanup_work removes its files
  cleanup_work
  if [[ -n "$STATUS_FILE" ]]; then
    if [[ $rc -eq 0 ]]; then
      local fin; fin="$(now_iso)"
      LAST_SUCCESS="$fin"
      write_status ok "$fin" || { err "backup status not written ($STATUS_FILE)"; rc=1; }
    else
      write_status failed "$(now_iso)" || err "backup status not written ($STATUS_FILE)"
    fi
  fi
  if [[ $rc -eq 0 ]]; then log "backup done"; else err "backup FAILED (stage $STAGE${REASON:+, $REASON})"; fi
  exit "$rc"
}

cmd_run() {
  STAGE="setup"
  resolve_data_dir || die "SHADOW_DATA_DIR must be an absolute path (core.env); backup status not written"
  resolve_dirs
  log "data folder: $DATA_DIR (from SHADOW_DATA_DIR); status file: $DATA_DIR/backup/status.json"
  [[ -d "$DATA_DIR" ]] || die "data folder does not exist: $DATA_DIR (backup status not written)"
  take_lock
  STATUS_FILE="$DATA_DIR/backup/status.json"
  RUN_ID="$(cat /proc/sys/kernel/random/uuid)"
  STARTED_AT="$(now_iso)"
  LAST_SUCCESS="$(read_last_success)"
  trap finish EXIT
  trap 'err "stopped by a signal"; exit 143' TERM INT
  write_status running

  resolve_remote_settings || exit 1
  setup_rclone || exit 1
  command -v "$NODE" >/dev/null 2>&1 || { err "node not found"; exit 1; }
  [[ -f "$MANIFEST" ]] || { err "data-manifest.mjs not found ($MANIFEST)"; exit 1; }

  STAGE="archive"
  local name archive daily stage_dir parts=(data manifest)
  name="$PREFIX$(date -u +%Y%m%d-%H%M%S)$SUFFIX"
  archive="$LOCAL_DIR/$name"
  log "backup start: $DATA_DIR -> $name -> $CRYPT_REMOTE: (remote keeps $DAYS days, local keeps $KEEP)"
  [[ -d "$LOCAL_DIR" ]] || mkdir -m 0700 -- "$LOCAL_DIR"
  WORK="$STATE/work"
  rm -rf -- "$WORK"           # left over by a killed run
  mkdir -m 0700 -- "$WORK"
  stage_dir="$WORK/stage"
  mkdir -p -- "$stage_dir/manifest"
  # backup/ holds only the status file (and its temp file): left out, so a
  # restore never brings an old status back (as on the PC).
  "$NODE" "$MANIFEST" snapshot "$DATA_DIR" "$stage_dir/data" --exclude backup --out "$stage_dir/manifest/data.json" >/dev/null \
    || { err "could not copy the data folder consistently (data-manifest.mjs snapshot)"; exit 1; }
  log "data folder copied: $(manifest_summary "$stage_dir/manifest/data.json")"
  if daily="$(daily_dir)"; then
    "$NODE" "$MANIFEST" snapshot "$daily" "$stage_dir/daily" --out "$stage_dir/manifest/daily.json" >/dev/null \
      || { err "could not copy the daily summaries consistently ($daily)"; exit 1; }
    parts=(data daily manifest)
    log "daily summaries copied: $(manifest_summary "$stage_dir/manifest/daily.json")"
  fi
  tar -C "$stage_dir" --sort=name --owner=0 --group=0 --numeric-owner -czf "$archive.partial" -- "${parts[@]}" \
    || { rm -f -- "$archive.partial"; err "tar failed"; exit 1; }
  mv -f -T -- "$archive.partial" "$archive"
  log "archive written: $name ($(stat -c %s -- "$archive") bytes, sha256 $(sha256sum -- "$archive" | cut -c1-16)...)"
  rm -rf -- "$WORK"; WORK=""

  STAGE="upload"
  rcl_logged copy "$archive" "$CRYPT_REMOTE:" || { err "rclone copy failed"; exit 1; }
  if ! remote_names | grep -qxF -- "$name"; then err "upload finished but $name is not listed on $CRYPT_REMOTE:"; exit 1; fi
  log "uploaded: $name"

  STAGE="prune"
  if (( DAYS > 0 )); then
    # --min-age is relative to now, so the archive just uploaded never matches;
    # only this script's archives (the PC's are left to the PC).
    rcl_logged delete "$CRYPT_REMOTE:" --min-age "${DAYS}d" --include "$PREFIX*$SUFFIX" || { err "rclone delete failed"; exit 1; }
    log "remote pruned: archives older than $DAYS days"
  fi
  local old f
  old="$(find "$LOCAL_DIR" -maxdepth 1 -type f -name "$PREFIX*$SUFFIX" -printf '%f\n' | sort -r | tail -n +$((KEEP + 1)))"
  while IFS= read -r f; do
    [[ -n "$f" ]] || continue
    rm -f -- "$LOCAL_DIR/$f"
    log "local pruned: $f"
  done <<<"$old"
  find "$LOCAL_DIR" -maxdepth 1 -type f -name '*.partial' -delete
}

# "N files, B bytes" of a manifest.
manifest_summary() {
  "$NODE" -e 'const m = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); process.stdout.write(`${m.counts.files} files, ${m.counts.bytes} bytes`);' "$1" 2>/dev/null || printf '?'
}

# ---------------------------------------------------------------- list / restore
setup_for_read() {
  resolve_dirs
  resolve_remote_settings || exit 1
  setup_rclone || exit 1
}

cmd_list() {
  setup_for_read
  local names
  names="$(remote_names)" || die "rclone lsf failed"
  if [[ -z "$names" ]]; then log "no archives on $CRYPT_REMOTE:"; return 0; fi
  local n
  while IFS= read -r n; do
    if [[ "$n" == "$PREFIX"* ]]; then printf '%s  (Pi)\n' "$n"; else printf '%s  (PC, backup-data.ps1)\n' "$n"; fi
  done <<<"$names"
}

# pick_archive <requested or empty> <pi-only 0|1>: prints the archive name.
pick_archive() {
  local want="$1" pi_only="$2" names
  if [[ -n "$want" ]]; then
    [[ "$want" =~ $NAME_RE ]] || die "not an archive name: $want"
    if [[ "$pi_only" == 1 && "$want" != "$PREFIX"* ]]; then die "restore-test checks archives of this script only ($PREFIX*); use restore for $want"; fi
  fi
  names="$(remote_names)" || die "rclone lsf failed"
  if [[ -z "$want" ]]; then
    want="$(grep -F -- "$PREFIX" <<<"$names" | tail -n1 || true)"
    [[ -n "$want" ]] || die "no archive of this script ($PREFIX*) on $CRYPT_REMOTE: that can be decrypted with the configured passwords"
  elif ! grep -qxF -- "$want" <<<"$names"; then
    die "$want is not on $CRYPT_REMOTE: (shadow-backup list)"
  fi
  printf '%s' "$want"
}

# download <name> <folder>: the archive into the folder; prints its path.
download() {
  mkdir -p -- "$2"
  rcl copy "$CRYPT_REMOTE:$1" "$2" >&2 || die "rclone copy of $1 failed"
  [[ -f "$2/$1" ]] || die "$1 was not downloaded"
  printf '%s' "$2/$1"
}

cmd_restore() {
  local want="${1:-}" name dest file tmp
  resolve_dirs
  take_lock
  setup_for_read
  name="$(pick_archive "$want" 0)"
  dest="$STATE/restore/${name%"$SUFFIX"}"
  [[ ! -e "$dest" && ! -L "$dest" ]] || die "$dest exists; remove it first"
  mkdir -p -m 0700 -- "$STATE/restore"
  tmp="$STATE/restore/.download"
  rm -rf -- "$tmp"
  file="$(download "$name" "$tmp")"
  mkdir -m 0700 -- "$dest"
  if ! tar -C "$dest" --no-same-owner -xzf "$file"; then rm -rf -- "$tmp"; die "tar could not unpack $name (left in $dest)"; fi
  rm -rf -- "$tmp"
  log "restored $name into $dest (the live data folder was not touched; copy what you need with the Core stopped)"
}

cmd_restore_test() {
  local want="${1:-}" name work file local_sum remote_sum result=PASS
  resolve_data_dir || die "SHADOW_DATA_DIR must be an absolute path (core.env)"
  resolve_dirs
  take_lock
  setup_for_read
  command -v "$NODE" >/dev/null 2>&1 || die "node not found"
  [[ -f "$MANIFEST" ]] || die "data-manifest.mjs not found ($MANIFEST)"
  name="$(pick_archive "$want" 1)"
  work="$STATE/restore-test"
  rm -rf -- "$work"
  mkdir -m 0700 -- "$work"
  WORK="$work"
  trap cleanup_work EXIT
  log "restore test: $name"
  file="$(download "$name" "$work/download")"
  remote_sum="$(sha256sum -- "$file" | cut -d' ' -f1)"
  if [[ -f "$LOCAL_DIR/$name" ]]; then
    local_sum="$(sha256sum -- "$LOCAL_DIR/$name" | cut -d' ' -f1)"
    if [[ "$local_sum" == "$remote_sum" ]]; then log "download: identical to the local copy (sha256)"; else err "download differs from the local copy (sha256)"; result=FAIL; fi
  else
    log "download: no local copy kept any more; checked against the manifest only"
  fi
  mkdir -m 0700 -- "$work/x"
  tar -C "$work/x" --no-same-owner -xzf "$file" || die "tar could not unpack $name: restore test FAILED"
  local part
  # data/ is required (it is what the drill proves); daily/ is optional.
  if [[ ! -f "$work/x/manifest/data.json" || ! -d "$work/x/data" ]]; then err "data/ or manifest/data.json is missing from $name"; result=FAIL; fi
  for part in data daily; do
    if [[ -f "$work/x/manifest/$part.json" ]]; then
      if [[ ! -d "$work/x/$part" ]]; then err "$part/ is missing from the archive"; result=FAIL; continue; fi
      "$NODE" "$MANIFEST" scan "$work/x/$part" --out "$work/$part.restored.json" >/dev/null || { err "cannot scan the restored $part/"; result=FAIL; continue; }
      log "--- $part: backup manifest vs restored files"
      if ! "$NODE" "$MANIFEST" compare "$work/x/manifest/$part.json" "$work/$part.restored.json" --labels backup,restored; then result=FAIL; fi
    elif [[ -d "$work/x/$part" ]]; then
      err "$part/ is in the archive without its manifest"; result=FAIL
    fi
  done
  if [[ -d "$DATA_DIR" && -d "$work/x/data" ]]; then
    # For information only: the live folder has changed since the backup.
    if "$NODE" "$MANIFEST" scan "$DATA_DIR" --exclude backup --out "$work/live.json" >/dev/null 2>&1; then
      log "--- for information: restored data vs the live data folder now (differences since the backup are expected)"
      "$NODE" "$MANIFEST" compare "$work/data.restored.json" "$work/live.json" --labels restored,live || true
    else
      log "for information: the live data folder could not be scanned (it changed while reading); skipped"
    fi
  fi
  log "RESTORE TEST: $result ($name)"
  [[ "$result" == PASS ]]
}

# ---------------------------------------------------------------- main
main() {
  local cmd="${1:-}" arg=""
  if [[ "$cmd" == --instance ]]; then
    # The unit's %I: "<command>" or "<command>:<archive>".
    # %I turns a '-' of an unescaped instance name into '/' (a hand-typed
    # shadow-backup@restore-test): no command or archive name holds a '/'.
    local inst="${2:-}"
    inst="${inst//\//-}"
    cmd="${inst%%:*}"
    [[ "$inst" != *:* ]] || arg="${inst#*:}"
    [[ $# -le 2 ]] || die "--instance takes one value"
  else
    arg="${2:-}"
    [[ $# -le 2 ]] || die "too many arguments"
  fi
  case "$cmd" in
    run) [[ -z "$arg" ]] || die "run takes no archive"; cmd_run ;;
    list) [[ -z "$arg" ]] || die "list takes no archive"; cmd_list ;;
    restore) cmd_restore "$arg" ;;
    restore-test) cmd_restore_test "$arg" ;;
    -h|--help|"") sed -n '2,36p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; [[ -n "$cmd" ]] ;;
    *) die "unknown command '$cmd' (run, list, restore, restore-test)" ;;
  esac
}

main "$@"
