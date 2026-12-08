#!/usr/bin/env bash
# import-data.sh: put a copy of the PC's data folder into the Pi Core's data
# folder (T17.2 copy rehearsal, T23.2 step 3; docs/05-deploy.md section 7,
# "Copying the PC data to the Pi"). Run as root on the Pi from a folder that
# also holds data-manifest.mjs; normally started by
# deploy/windows/copy-data-to-pi.ps1 on the PC.
#
#   import-data.sh --archive <data.tar.gz> [--out <dir>] [--data-dir <dir>]
#                  [--user <name>] [--no-start] [--dry-run] [--root <dir>]
#
# Steps:
#   1. Checks the archive (only relative names, no `..`), extracts it into a
#      new staging folder next to the data folder and refuses anything but
#      regular files and folders in it. Writes <out>/pi-staged.json.
#   2. --dry-run stops here: the staging folder is removed, nothing else changes.
#   3. Writes <out>/pi-before.json (the current data folder), stops
#      shadow-core, renames the data folder to <data>.bak-<UTC stamp> (the
#      backup: nothing in it is changed or deleted), renames the staging folder
#      to the data folder, gives it to the Core's account (folders 0700, files
#      0600) and writes <out>/pi-placed.json.
#   4. Starts shadow-core (not with --no-start), waits for it, prints its
#      journal lines since the stop that name the data folder or a load
#      problem, and the /health answer, and writes <out>/pi-started.json.
#   If step 3 fails before the copy is in place, the backup is renamed back
#   and the Core is started again.
#
# The data folder is SHADOW_DATA_DIR from /etc/shadow-assistant/core.env
# (default /var/lib/shadow-assistant/data); the account is the owner of the
# current data folder (or --user). The rehearsal flag (CORE_REHEARSAL) is only
# reported, never changed. Never touches the credstore, core.env, the vault
# clone or the Claude login. --root <dir> prefixes every system path and skips
# systemctl, journalctl and the /health call (tests only).

set -euo pipefail
umask 077

PROG=import-data
HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
UNIT=shadow-core
ARCHIVE=""
OUT=""
DATA_DIR=""
CORE_USER=""
NO_START=0
DRY_RUN=0
ROOT=""

die() { printf '%s: error: %s\n' "$PROG" "$*" >&2; exit 1; }
info() { printf '%s: %s\n' "$PROG" "$*"; }
warn() { printf '%s: WARNING: %s\n' "$PROG" "$*" >&2; }
need_value() { [[ $# -ge 2 && -n "$2" && "$2" != --* ]] || die "$1 needs a value"; }
usage() { sed -n '2,33p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --archive) need_value "$@"; ARCHIVE="$2"; shift 2 ;;
    --out) need_value "$@"; OUT="$2"; shift 2 ;;
    --data-dir) need_value "$@"; DATA_DIR="$2"; shift 2 ;;
    --user) need_value "$@"; CORE_USER="$2"; shift 2 ;;
    --root) need_value "$@"; ROOT="$2"; shift 2 ;;
    --no-start) NO_START=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown argument: $1 (see --help)" ;;
  esac
done

p() { printf '%s%s' "$ROOT" "$1"; }   # on-disk path of a real path

[[ -n "$ARCHIVE" ]] || die "--archive is required"
[[ -f "$ARCHIVE" ]] || die "archive not found: $ARCHIVE"
ARCHIVE="$(cd -- "$(dirname -- "$ARCHIVE")" && pwd -P)/$(basename -- "$ARCHIVE")"
[[ -n "$OUT" ]] || OUT="$(dirname -- "$ARCHIVE")"
[[ -d "$OUT" ]] || die "--out is not a folder: $OUT"
MANIFEST="$HERE/data-manifest.mjs"
[[ -f "$MANIFEST" ]] || die "data-manifest.mjs is not next to this script ($HERE)"
NODE="$(command -v node || true)"
[[ -z "$ROOT" && -x /usr/bin/node ]] && NODE=/usr/bin/node
[[ -n "$NODE" ]] || die "node not found"
if [[ -z "$ROOT" && $EUID -ne 0 ]]; then die "run as root (sudo bash $0 ...)"; fi

# ---------------------------------------------------------------- settings
ENV_FILE="$(p /etc/shadow-assistant/core.env)"
env_value() { # env_value <NAME>: the last NAME=value line of core.env, quotes removed
  [[ -f "$ENV_FILE" ]] || return 0
  sed -n "s/^[[:space:]]*$1[[:space:]]*=[[:space:]]*//p" "$ENV_FILE" | tail -n 1 | sed -e 's/[[:space:]]*$//' -e "s/^[\"']//" -e "s/[\"']\$//"
}
if [[ -z "$DATA_DIR" ]]; then
  DATA_DIR="$(env_value SHADOW_DATA_DIR)"
  [[ -n "$DATA_DIR" ]] || DATA_DIR=/var/lib/shadow-assistant/data
fi
[[ "$DATA_DIR" == /* ]] || die "the data folder must be an absolute path: $DATA_DIR"
DATA_DIR="${DATA_DIR%/}"
case "$DATA_DIR" in
  ""|/|*/..|*/../*|*/.|*/./*) die "refusing data folder: '$DATA_DIR'" ;;
esac
DATA="$(p "$DATA_DIR")"
PARENT="$(dirname -- "$DATA")"
[[ "$(dirname -- "$DATA_DIR")" != / ]] || die "refusing a data folder directly under /: $DATA_DIR"
[[ -d "$PARENT" ]] || die "the data folder's parent does not exist: ${PARENT#"$ROOT"}"
[[ ! -L "$DATA" ]] || die "the data folder is a symbolic link: $DATA_DIR"

if [[ -z "$CORE_USER" ]]; then
  [[ -d "$DATA" ]] || die "no data folder at $DATA_DIR: name the Core's account with --user"
  CORE_USER="$(stat -c '%U' -- "$DATA")"
fi
id -u -- "$CORE_USER" >/dev/null 2>&1 || die "no such account: $CORE_USER"
[[ "$(id -u -- "$CORE_USER")" -ne 0 ]] || die "refusing to give the data to root"
CORE_GROUP="$(id -gn -- "$CORE_USER")"

REHEARSAL="$(env_value CORE_REHEARSAL)"
info "data folder: $DATA_DIR (owner $CORE_USER:$CORE_GROUP)"
info "rehearsal flag: CORE_REHEARSAL=${REHEARSAL:-<not set>} (not changed by this script)"
STAMP="$(date -u +%Y%m%d-%H%M%S)"
BACKUP="$DATA.bak-$STAMP"
[[ ! -e "$BACKUP" ]] || die "backup path exists already: ${BACKUP#"$ROOT"}"

# Files we hand back to the caller belong to the owner of the out folder (the SSH account).
OUT_OWNER="$(stat -c '%U:%G' -- "$OUT")"
write_manifest() { # write_manifest <name> <folder>
  local f="$OUT/$1.json"
  "$NODE" "$MANIFEST" scan "$2" > "$f.tmp"
  mv -f -- "$f.tmp" "$f"
  [[ -n "$ROOT" ]] || chown -- "$OUT_OWNER" "$f"
  info "manifest written: $f"
}

# ---------------------------------------------------------------- 1. check and stage
bad_name="$(tar -tzf "$ARCHIVE" | grep -E '^/|(^|/)\.\.(/|$)' | head -n 1 || true)"
[[ -z "$bad_name" ]] || die "unsafe name in the archive: $bad_name"
# Member types from the verbose list: only regular files (-) and folders (d); no
# hard links (h), symbolic links (l) or devices.
bad_type="$(tar -tvzf "$ARCHIVE" | cut -c1 | grep -v -E '^[-d]$' | head -n 1 || true)"
[[ -z "$bad_type" ]] || die "the archive holds a member of type '$bad_type' (only files and folders are allowed)"
if [[ $DRY_RUN -eq 1 ]]; then STAGING="$(mktemp -d)"; else STAGING="$(mktemp -d "$PARENT/.$(basename -- "$DATA").import-XXXXXX")"; fi
PLACED=0
MOVED=0
STOPPED=0
on_exit() {
  local rc=$?
  if [[ $PLACED -eq 0 ]]; then
    [[ -z "$STAGING" || ! -d "$STAGING" ]] || rm -rf -- "$STAGING"
    if [[ $MOVED -eq 1 ]]; then
      warn "putting the old data folder back"
      # Something at the data path now can only be the half-placed copy: set aside, never deleted.
      if [[ -e "$DATA" ]]; then mv -- "$DATA" "$DATA.failed-$STAMP" || true; fi
      if [[ ! -e "$DATA" ]] && mv -- "$BACKUP" "$DATA"; then MOVED=0; else warn "could not put it back: the old data is in ${BACKUP#"$ROOT"}"; fi
    fi
    if [[ $STOPPED -eq 1 && $MOVED -eq 1 ]]; then
      # The old data is not back in place: a started Core would write into a wrong or empty folder.
      warn "$UNIT left stopped: put ${BACKUP#"$ROOT"} back at $DATA_DIR by hand, then start it"
    elif [[ $STOPPED -eq 1 && $NO_START -eq 0 ]]; then
      warn "starting $UNIT again with the old data"
      systemctl_do start "$UNIT" || true
    fi
  fi
  exit "$rc"
}
systemctl_do() {
  if [[ -n "$ROOT" ]]; then info "skipped (--root): systemctl $*"; return 0; fi
  systemctl "$@"
}
trap on_exit EXIT

tar -xzf "$ARCHIVE" -C "$STAGING" --no-same-owner --no-same-permissions
odd="$(find "$STAGING" -mindepth 1 ! -type f ! -type d -printf '%P\n' | head -n 1)"
[[ -z "$odd" ]] || die "not a regular file or folder in the archive: $odd"
shared="$(find "$STAGING" -type f -links +1 -printf '%P\n' | head -n 1)"
[[ -z "$shared" ]] || die "a file in the archive is a hard link: $shared"
write_manifest pi-staged "$STAGING"

if [[ $DRY_RUN -eq 1 ]]; then
  info "dry run: the archive is valid; nothing was changed (the copy would replace $DATA_DIR, backup ${BACKUP#"$ROOT"})"
  exit 0
fi

# ---------------------------------------------------------------- 2. swap
if [[ -d "$DATA" ]]; then write_manifest pi-before "$DATA"; fi
info "stopping $UNIT"
STOPPED=1
systemctl_do stop "$UNIT"
if [[ -z "$ROOT" ]] && systemctl is-active --quiet "$UNIT"; then die "$UNIT is still running"; fi
STOP_AT="$(date '+%Y-%m-%d %H:%M:%S')"
if [[ -e "$DATA" ]]; then
  mv -- "$DATA" "$BACKUP"
  MOVED=1
  info "backup of the previous data folder: ${BACKUP#"$ROOT"}"
else
  info "no previous data folder (nothing to back up)"
fi
chown -R -- "$CORE_USER:$CORE_GROUP" "$STAGING"
find "$STAGING" -type d -exec chmod 0700 {} +
find "$STAGING" -type f -exec chmod 0600 {} +
mv -- "$STAGING" "$DATA"
PLACED=1
STAGING=""
info "copy placed at $DATA_DIR"
write_manifest pi-placed "$DATA"

# ---------------------------------------------------------------- 3. start and look
if [[ $NO_START -eq 1 ]]; then
  info "not started (--no-start): sudo systemctl start $UNIT"
  exit 0
fi
info "starting $UNIT"
systemctl_do start "$UNIT"
if [[ -z "$ROOT" ]]; then
  for _ in $(seq 1 30); do systemctl is-active --quiet "$UNIT" && break; sleep 1; done
  systemctl is-active --quiet "$UNIT" || die "$UNIT did not start; see journalctl -u $UNIT"
  # Give the startup reads (memory, notes, inbox) time to finish and log.
  sleep 10
  systemctl is-active --quiet "$UNIT" || die "$UNIT stopped after starting; see journalctl -u $UNIT"
  info "journal since the stop (data folder, load problems):"
  journalctl -u "$UNIT" --since "$STOP_AT" --no-pager -o cat \
    | grep -E -i 'data folder|quarantin|corrupt|unreadable|invalid|error|REHEARSAL' | sed 's/^/  /' || true
  port="$(env_value CORE_PORT)"
  health="$(curl -s -m 5 -w ' (HTTP %{http_code})' "http://127.0.0.1:${port:-8700}/health" || true)"
  info "health: ${health:0:300}"
fi
write_manifest pi-started "$DATA"
info "done"
