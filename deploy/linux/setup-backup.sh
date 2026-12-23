#!/usr/bin/env bash
# setup-backup.sh: the encrypted backup of the Pi Core (docs/13-pi-core-and-agents.md
# section 7.6, K8, T19; steps: docs/05-deploy.md section 7 "Backups on the Pi").
# Run as root from a copy of deploy/linux/ (shadow-backup.sh, data-manifest.mjs
# and the two units are taken from this script's folder), after install-core.sh install.
#
#   setup-backup.sh install [--user <name>]
#   setup-backup.sh set-secret rclone-conf|crypt-password|crypt-salt [--replace]
#   setup-backup.sh check
#   setup-backup.sh run | list | restore [<archive>] | restore-test [<archive>]
#   setup-backup.sh --help
#
#   install      idempotent; safe to run again: installs
#                /usr/local/lib/shadow-assistant/shadow-backup, data-manifest.mjs
#                and a copy of this script (setup-backup: every command but install),
#                the units shadow-backup@.service and shadow-backup.timer, the
#                drop-in shadow-backup@.service.d/local.conf (User= the Core's
#                account: --user, else User= of shadow-core.service.d/local.conf;
#                ReadWritePaths= the status folder <SHADOW_DATA_DIR>/backup of
#                core.env, created as that account if missing), reloads systemd
#                and enables the timer (daily 03:30). Runs are skipped until the
#                rclone config is in the credstore. Needs systemd >= 254, rclone
#                and /usr/bin/node; installs none of them.
#   set-secret   one secret into /etc/credstore/shadow-backup.<name> (root 0600,
#                written 0600 from the start; never printed, never on a command line):
#                  rclone-conf     the rclone config file, piped in on stdin
#                                  (CR removed; must hold the Drive remote);
#                  crypt-password  the PC's SHADOW_BACKUP_CRYPT_PASSWORD,
#                  crypt-salt      the PC's SHADOW_BACKUP_CRYPT_SALT: typed twice
#                                  without echo on a terminal, else one line from stdin.
#                An existing one is changed only with --replace.
#   check        which secrets exist (yes/no, never contents), the drop-in, the
#                timer, the last status.json (result, stage, times, warnings).
#   run, list, restore, restore-test
#                start that instance of shadow-backup@.service now, wait for it
#                and print its journal lines (shadow-backup.sh describes them).
#                restore unpacks into /var/lib/shadow-assistant-backup/restore/<archive>/.
#
# This file holds no user names, addresses, remote names of a real setup or secrets.

set -euo pipefail
umask 022
export LC_ALL=C

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
readonly SCRIPT_DIR
readonly CREDSTORE=/etc/credstore
readonly ETC=/etc/shadow-assistant
readonly ENV_FILE="$ETC/core.env"
readonly LIB=/usr/local/lib/shadow-assistant
readonly BIN="$LIB/shadow-backup"
readonly MANIFEST_JS="$LIB/data-manifest.mjs"
readonly SETUP_COPY="$LIB/setup-backup"
readonly SYSTEMD_DIR=/etc/systemd/system
readonly SERVICE="shadow-backup@.service"
readonly TIMER="shadow-backup.timer"
readonly DROPIN_DIR="$SYSTEMD_DIR/shadow-backup@.service.d"
readonly DROPIN="$DROPIN_DIR/local.conf"
readonly CORE_LOCAL_CONF="$SYSTEMD_DIR/shadow-core.service.d/local.conf"
readonly STATE=/var/lib/shadow-assistant-backup
readonly SYSTEMD_MIN=254            # ImportCredential=
readonly CONF_MAX_BYTES=65536
readonly PASSWORD_MAX=1024
readonly NAME_RE='^shadow-assistant-(pi|data)-[0-9]{8}-[0-9]{6}\.tar\.gz$'

die() { printf 'setup-backup: error: %s\n' "$*" >&2; exit 1; }
info() { printf 'setup-backup: %s\n' "$*"; }

usage() { sed -n '2,36p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }

CMD=""
USER_NAME=""
SECRET=""
REPLACE=0
ARCHIVE=""

parse_args() {
  [[ $# -ge 1 ]] || { usage; exit 2; }
  case "$1" in
    -h|--help) usage; exit 0 ;;
    install|set-secret|check|run|list|restore|restore-test) CMD="$1"; shift ;;
    *) die "unknown command '$1' (install, set-secret, check, run, list, restore, restore-test, --help)" ;;
  esac
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --user) [[ "$CMD" == install && $# -ge 2 && -n "$2" ]] || die "--user <name> is for install only"; USER_NAME="$2"; shift 2 ;;
      --replace) [[ "$CMD" == set-secret ]] || die "--replace is for set-secret only"; REPLACE=1; shift ;;
      -*) die "unknown option '$1'" ;;
      *)
        if [[ "$CMD" == set-secret && -z "$SECRET" ]]; then SECRET="$1"
        elif [[ ( "$CMD" == restore || "$CMD" == restore-test ) && -z "$ARCHIVE" ]]; then ARCHIVE="$1"
        else die "unexpected argument '$1'"; fi
        shift ;;
    esac
  done
  if [[ "$CMD" == set-secret ]]; then
    case "$SECRET" in rclone-conf|crypt-password|crypt-salt) ;; *) die "set-secret needs rclone-conf, crypt-password or crypt-salt" ;; esac
  fi
  if [[ -n "$ARCHIVE" && ! "$ARCHIVE" =~ $NAME_RE ]]; then die "not an archive name: $ARCHIVE"; fi
}

require_root() { [[ $EUID -eq 0 ]] || die "run as root (sudo $0 $CMD ...)"; }

# put_file <mode> <path> < content: atomic, root:root; CHANGED=1 when written.
CHANGED=0
put_file() {
  local mode="$1" path="$2" tmp
  [[ ! -L "$path" ]] || die "$path is a symlink; refusing"
  tmp="$(mktemp "$(dirname -- "$path")/.$(basename -- "$path").XXXXXX")" || die "cannot write next to $path"
  if ! cat > "$tmp" || ! chmod "$mode" -- "$tmp" || ! chown root:root -- "$tmp"; then rm -f -- "$tmp"; die "cannot write $path"; fi
  if [[ -f "$path" ]] && cmp -s -- "$tmp" "$path" && [[ "$(stat -c '%a %U:%G' -- "$path")" == "${mode#0} root:root" ]]; then
    rm -f -- "$tmp"; CHANGED=0; return 0
  fi
  mv -f -T -- "$tmp" "$path" || { rm -f -- "$tmp"; die "cannot replace $path"; }
  info "wrote $path"
  CHANGED=1
}

root_dir() { # root_dir <mode> <path>
  [[ ! -L "$2" ]] || die "$2 is a symlink; refusing"
  [[ -d "$2" ]] || mkdir -p -- "$2"
  chmod "$1" -- "$2"; chown root:root -- "$2"
}

# env_value <NAME>: the last assignment in core.env, quotes removed as systemd does.
env_value() {
  local v=""
  [[ -f "$ENV_FILE" ]] || return 0
  v="$(sed -n "s/^[[:space:]]*$1[[:space:]]*=[[:space:]]*//p" "$ENV_FILE" | tail -n1)"
  v="${v%"${v##*[![:space:]]}"}"
  if [[ "$v" =~ ^\"(.*)\"$ || "$v" =~ ^\'(.*)\'$ ]]; then v="${BASH_REMATCH[1]}"; fi
  printf '%s' "$v"
}

# The crypt passwords belong in the credstore; core.env is world-readable (0644).
warn_env_secrets() {
  local n
  for n in SHADOW_BACKUP_CRYPT_PASSWORD SHADOW_BACKUP_CRYPT_SALT; do
    if [[ -n "$(env_value "$n")" ]]; then
      printf 'setup-backup: WARNING: %s is set in %s (readable by every account): move it with "set-secret" and delete the line; the backup reads only the credstore\n' "$n" "$ENV_FILE" >&2
    fi
  done
}

DATA_DIR=""
read_data_dir() {
  [[ -f "$ENV_FILE" ]] || die "$ENV_FILE is missing: run install-core.sh install first"
  DATA_DIR="$(env_value SHADOW_DATA_DIR)"
  while [[ "$DATA_DIR" == */ && "$DATA_DIR" != / ]]; do DATA_DIR="${DATA_DIR%/}"; done
  [[ "$DATA_DIR" == /* && "$DATA_DIR" != *$'\n'* ]] || die "SHADOW_DATA_DIR in $ENV_FILE must be an absolute path (the backup writes its status there)"
}

# The Core's account: --user, else User= of the Core's local.conf (install-core.sh).
USER_HOME=""
resolve_user() {
  if [[ -z "$USER_NAME" && -f "$CORE_LOCAL_CONF" ]]; then
    USER_NAME="$(sed -n 's/^User=\(.*\)$/\1/p' "$CORE_LOCAL_CONF" | tail -n1)"
  fi
  [[ -n "$USER_NAME" ]] || die "no --user and no User= in $CORE_LOCAL_CONF (run install-core.sh install first)"
  [[ "$USER_NAME" =~ ^[a-z_][a-z0-9_-]*$ ]] || die "'$USER_NAME' is not a plain account name"
  local entry
  entry="$(getent passwd "$USER_NAME")" || die "no account '$USER_NAME'"
  [[ "$(cut -d: -f3 <<<"$entry")" != 0 ]] || die "the backup's account must not be root"
  USER_HOME="$(cut -d: -f6 <<<"$entry")"
}

check_systemd() {
  local v
  v="$(systemctl --version | sed -n '1s/^systemd \([0-9]*\).*/\1/p')"
  [[ "$v" =~ ^[0-9]+$ && "$v" -ge $SYSTEMD_MIN ]] || die "systemd $SYSTEMD_MIN or newer is needed (ImportCredential=); found '${v:-?}'"
}

# ---------------------------------------------------------------- install
install_main() {
  require_root
  check_systemd
  command -v rclone >/dev/null || die "rclone is missing (docs/05 section 7 \"Backups on the Pi\": install it first)"
  [[ -x /usr/bin/node ]] || die "/usr/bin/node is missing (install-core.sh needs it too)"
  local f
  for f in setup-backup.sh shadow-backup.sh data-manifest.mjs "$SERVICE" "$TIMER"; do
    [[ -f "$SCRIPT_DIR/$f" && ! -L "$SCRIPT_DIR/$f" ]] || die "$SCRIPT_DIR/$f not found (run the script from a copy of deploy/linux/)"
  done
  resolve_user
  read_data_dir
  warn_env_secrets
  [[ -d "$DATA_DIR" && ! -L "$DATA_DIR" ]] || die "the data folder $DATA_DIR does not exist (install-core.sh install creates it)"
  info "rclone: $(rclone version 2>/dev/null | head -n1)"

  root_dir 0755 "$LIB"
  put_file 0755 "$BIN" <"$SCRIPT_DIR/shadow-backup.sh"
  put_file 0644 "$MANIFEST_JS" <"$SCRIPT_DIR/data-manifest.mjs"
  # A copy of this script, for set-secret, check and the restore commands
  # later (only install needs the deploy/linux/ folder).
  put_file 0755 "$SETUP_COPY" <"$SCRIPT_DIR/setup-backup.sh"
  local reload=0
  put_file 0644 "$SYSTEMD_DIR/$SERVICE" <"$SCRIPT_DIR/$SERVICE"; (( CHANGED )) && reload=1
  put_file 0644 "$SYSTEMD_DIR/$TIMER" <"$SCRIPT_DIR/$TIMER"; (( CHANGED )) && reload=1
  root_dir 0755 "$DROPIN_DIR"
  put_file 0644 "$DROPIN" <<EOF
# Written by deploy/linux/setup-backup.sh (T19.2); rewritten on every install.
# The backup runs as the Core's account (it owns the data folder) and may write
# only the status file's folder there (docs/13 section 7.6).
[Service]
User=$USER_NAME
ReadWritePaths=-$DATA_DIR/backup
EOF
  (( CHANGED )) && reload=1

  # The status folder, as the Core's account (its folder: root never creates
  # or chowns anything inside it; a symlink is refused, never followed). It
  # must exist before a run: the unit makes only this folder writable.
  runuser -u "$USER_NAME" -- env HOME="$USER_HOME" LC_ALL=C sh -c '
    d="$1/backup"
    if [ -L "$d" ]; then echo "$d is a symlink; refusing" >&2; exit 1; fi
    [ -d "$d" ] || mkdir -m 0700 -- "$d" || exit 1
    [ -O "$d" ] || { echo "$d is not owned by this account" >&2; exit 1; }
  ' sh "$DATA_DIR" || die "cannot prepare $DATA_DIR/backup as $USER_NAME"

  (( reload == 0 )) || { systemctl daemon-reload; info "systemd reloaded"; }
  systemctl enable --now "$TIMER" >/dev/null 2>&1 || die "cannot enable $TIMER"
  info "$TIMER enabled: $(systemctl show -p NextElapseUSecRealtime --value "$TIMER" 2>/dev/null || true)"
  next_steps
}

next_steps() {
  local s missing=()
  for s in rclone-conf crypt-password crypt-salt; do
    [[ -f "$(cred_path "$s")" ]] || missing+=("$s")
  done
  if [[ ${#missing[@]} -eq 0 ]]; then
    info "all three secrets are in $CREDSTORE; test: sudo $SETUP_COPY run, then sudo $SETUP_COPY restore-test"
  else
    printf '\nNext steps (docs/05 section 7 "Backups on the Pi"):\n'
    for s in "${missing[@]}"; do printf '  - secret %s: sudo %s set-secret %s\n' "$s" "$SETUP_COPY" "$s"; done
    if [[ ! -f "$(cred_path rclone-conf)" ]]; then
      printf '  Until the rclone config is there, the daily run is skipped (no status, no notification).\n'
    else
      printf '  Until both passwords are there, each run fails as "not configured" (status.json).\n'
    fi
  fi
}

# ---------------------------------------------------------------- set-secret
cred_path() {
  case "$1" in
    rclone-conf) printf '%s/shadow-backup.rclone.conf' "$CREDSTORE" ;;
    crypt-password) printf '%s/shadow-backup.crypt-password' "$CREDSTORE" ;;
    crypt-salt) printf '%s/shadow-backup.crypt-salt' "$CREDSTORE" ;;
  esac
}

# read_password: prints the value; twice without echo on a terminal, else one
# line from stdin. CR removed.
read_password() {
  local a b
  if [[ -t 0 ]]; then
    IFS= read -r -s -p "$SECRET: " a || die "no input"; printf '\n' >&2
    IFS= read -r -s -p "$SECRET again: " b || die "no input"; printf '\n' >&2
    [[ "$a" == "$b" ]] || die "the two entries differ; nothing written"
  else
    IFS= read -r a || [[ -n "$a" ]] || die "no input on stdin"
  fi
  a="${a//$'\r'/}"
  printf '%s' "$a"
}

set_secret_main() {
  require_root
  local dst tmp value
  dst="$(cred_path "$SECRET")"
  [[ ! -L "$dst" ]] || die "$dst is a symlink; refusing"
  if [[ -e "$dst" && $REPLACE -eq 0 ]]; then die "$dst exists; use --replace to change it"; fi
  [[ -d "$CREDSTORE" ]] || install -d -m 0700 -o root -g root -- "$CREDSTORE"
  [[ ! -L "$CREDSTORE" ]] || die "$CREDSTORE is a symlink; refusing"
  # 0600 from the start: the temp file is created by mktemp (0600) under umask 077.
  tmp="$(umask 077; mktemp "$CREDSTORE/.shadow-backup.XXXXXX")" || die "cannot write in $CREDSTORE"
  # shellcheck disable=SC2064
  trap "rm -f -- '$tmp'" EXIT
  if [[ "$SECRET" == rclone-conf ]]; then
    [[ ! -t 0 ]] || die "pipe the rclone config in on stdin (docs/05 section 7 \"Backups on the Pi\"); it is never typed"
    head -c $((CONF_MAX_BYTES + 1)) | tr -d '\r' > "$tmp"
    local size
    size="$(stat -c %s -- "$tmp")"
    [[ "$size" -gt 0 ]] || die "no input on stdin; nothing written"
    [[ "$size" -le $CONF_MAX_BYTES ]] || die "more than $CONF_MAX_BYTES bytes: not an rclone config; nothing written"
    # A UTF-8 BOM (Windows PowerShell's Out-File) would hide the first section from rclone.
    sed -i '1s/^\xEF\xBB\xBF//' "$tmp"
    grep -qE '^\[[^]]+\][[:space:]]*$' "$tmp" && grep -qE '^[[:space:]]*type[[:space:]]*=' "$tmp" \
      || die "this does not look like an rclone config (no [remote] section with a type); nothing written"
    info "rclone config: $(grep -cE '^\[[^]]+\][[:space:]]*$' "$tmp") remote section(s), $size bytes (contents not shown)"
  else
    value="$(read_password)"
    [[ -n "$value" ]] || die "empty value; nothing written"
    [[ ${#value} -le $PASSWORD_MAX ]] || die "longer than $PASSWORD_MAX characters; nothing written"
    [[ "$value" != *[[:cntrl:]]* ]] || die "control characters are not allowed; nothing written"
    printf '%s\n' "$value" > "$tmp"
    value=""
  fi
  chown root:root -- "$tmp"
  chmod 0600 -- "$tmp"
  mv -f -T -- "$tmp" "$dst"
  trap - EXIT
  info "wrote $dst (root 0600; not shown)"
  next_steps
}

# ---------------------------------------------------------------- check
check_main() {
  require_root
  local s f
  for s in rclone-conf crypt-password crypt-salt; do
    f="$(cred_path "$s")"
    if [[ -f "$f" && ! -L "$f" ]]; then printf '  %-15s present (%s %s)\n' "$s" "$(stat -c '%a' -- "$f")" "$(stat -c '%U:%G' -- "$f")"
    else printf '  %-15s MISSING (%s)\n' "$s" "$f"; fi
  done
  if [[ -f "$DROPIN" ]]; then printf '  drop-in         %s\n' "$(grep -E '^(User|ReadWritePaths)=' "$DROPIN" | tr '\n' ' ')"; else printf '  drop-in         MISSING (%s)\n' "$DROPIN"; fi
  printf '  timer           %s, %s; next %s\n' "$(systemctl is-enabled "$TIMER" 2>/dev/null || true)" "$(systemctl is-active "$TIMER" 2>/dev/null || true)" \
    "$(systemctl show -p NextElapseUSecRealtime --value "$TIMER" 2>/dev/null || true)"
  printf '  last run        %s\n' "$(systemctl show -p Result,ActiveEnterTimestamp --value shadow-backup@run.service 2>/dev/null | tr '\n' ' ')"
  read_data_dir
  warn_env_secrets
  if [[ -f "$DATA_DIR/backup/status.json" ]]; then
    printf '  status.json     %s\n' "$(/usr/bin/node -e '
      try { let t = require("fs").readFileSync(process.argv[1], "utf8"); if (t.charCodeAt(0) === 0xfeff) t = t.slice(1); const o = JSON.parse(t);
        const keys = ["result", "stage", "reason", "startedAt", "finishedAt", "lastSuccessAt", "warnings"];
        process.stdout.write(keys.filter((k) => o[k] !== undefined).map((k) => `${k}=${Array.isArray(o[k]) ? o[k].join(",") || "none" : o[k]}`).join(" "));
      } catch { process.stdout.write("unreadable"); }' "$DATA_DIR/backup/status.json")"
  else
    printf '  status.json     none (%s/backup/status.json)\n' "$DATA_DIR"
  fi
}

# ---------------------------------------------------------------- run an instance
instance_main() {
  require_root
  [[ -f "$SYSTEMD_DIR/$SERVICE" ]] || die "$SERVICE is not installed: run 'setup-backup.sh install' first"
  [[ -f "$(cred_path rclone-conf)" ]] || die "not configured: $(cred_path rclone-conf) is missing ($SETUP_COPY set-secret rclone-conf); the unit would be skipped"
  local inst unit since rc=0
  inst="$CMD"
  [[ -z "$ARCHIVE" ]] || inst="$CMD:$ARCHIVE"
  unit="shadow-backup@$(systemd-escape -- "$inst").service"
  since="$(date '+%Y-%m-%d %H:%M:%S')"
  info "starting $unit (journalctl -u '$unit')"
  # A oneshot: start returns when the run has ended; non-zero when it failed.
  systemctl start "$unit" || rc=$?
  journalctl -u "$unit" --since "$since" -o cat --no-pager || true
  [[ $rc -eq 0 ]] || die "$unit failed (exit status above; systemctl status '$unit')"
}

main() {
  parse_args "$@"
  case "$CMD" in
    install) install_main ;;
    set-secret) set_secret_main ;;
    check) check_main ;;
    run|list|restore|restore-test) instance_main ;;
  esac
}

main "$@"
