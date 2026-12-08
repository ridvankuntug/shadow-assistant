#!/usr/bin/env bash
# setup-vault.sh: the vault clone of the Pi Core (docs/13-pi-core-and-agents.md
# section 7.3, K7, R6, T18.1; steps: docs/05-deploy.md section 7 "Vault clone").
# Run as root from a copy of deploy/linux/ (vault-ssh.sh and vault-push-guard.sh
# are taken from this script's folder), after install-core.sh install.
#
#   setup-vault.sh keygen
#   setup-vault.sh install --companion <folder> [--repo <ssh url>] [--user <name>] [--known-hosts <file>]
#   setup-vault.sh check [--user <name>]
#   setup-vault.sh git [--lazy-fetch] <git arguments...>
#   setup-vault.sh --help
#
#   keygen   creates the deploy key once: ed25519, private half in
#            /etc/credstore/shadow-core.vault-deploy-key (root 0600; never
#            printed), public half in /etc/shadow-assistant/vault-deploy-key.pub
#            (0644). An existing key is kept. Add the public key to the vault
#            repository as a deploy key WITH write access (only that repository).
#   install  idempotent; safe to run again:
#            - installs /usr/local/lib/shadow-assistant/vault-ssh (the ssh
#              command, reads the key from $CREDENTIALS_DIRECTORY only),
#              vault-push-guard (the push rule) and vault-hooks/pre-push;
#            - writes /etc/shadow-assistant/vault-known_hosts (the server's
#              pinned host key: GitHub's ed25519 key unless --known-hosts);
#            - writes the drop-in shadow-core.service.d/vault.conf
#              (LoadCredential=vault-deploy-key:...) and reloads systemd; the
#              running Core gets the key at its next restart (it uses it from T18.3);
#            - clones the repository into SHADOW_VAULT_DIR (core.env; default
#              /var/lib/shadow-assistant/vault) as the Core's account if it is
#              not a clone yet: partial (--filter=blob:none) and sparse, with the
#              non-cone pattern "everything except /Private/". A folder there
#              that is not empty and not a clone is renamed to vault.bak-<UTC
#              stamp> first (never deleted). An existing clone of another
#              repository stops the script;
#            - sets the clone's git configuration (below) and the sparse
#              pattern again, then runs check.
#   check    the K7 checks: partial clone, sparse pattern, no Private/ file in
#            the working tree (index entries only, skip-worktree), the blobs of
#            the tracked Private/ files missing from the object database, plus
#            the configuration and files of install. Exit 1 if one fails.
#   git      runs git in the clone as the Core's account with the deploy key
#            (a transient systemd unit with the same LoadCredential= line as the
#            Core), with GIT_NO_LAZY_FETCH=1 unless --lazy-fetch: e.g.
#            `setup-vault.sh git fetch`, `setup-vault.sh git status`.
#            --lazy-fetch lets git download missing file contents (needed by a
#            checkout or merge that brings new files of the sparse set); the
#            sparse pattern keeps a checkout from asking for Private/ files,
#            but other commands (log -p, show, diff of old commits) would.
#
# Git configuration of the clone (repository-local):
#   core.sshCommand=/usr/local/lib/shadow-assistant/vault-ssh, ssh.variant=ssh
#   core.hooksPath=/usr/local/lib/shadow-assistant/vault-hooks (root-owned)
#   shadow.companionDir=<folder>   (the push guard's C, see vault-push-guard.sh)
#   core.quotepath=false, diff.renames=false (rename detection would read file
#   contents, i.e. download blobs, Private/ ones included; also merge.renames)
#   user.name / user.email: a fixed name for the Pi, no personal data.
#
# This file holds no user names, addresses or repository names.

set -euo pipefail
umask 022
export LC_ALL=C

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
readonly SCRIPT_DIR
readonly CRED_ID=vault-deploy-key
readonly CREDSTORE=/etc/credstore
readonly KEY="$CREDSTORE/shadow-core.$CRED_ID"
readonly ETC=/etc/shadow-assistant
readonly ENV_FILE="$ETC/core.env"
readonly PUB="$ETC/vault-deploy-key.pub"
readonly KNOWN_HOSTS="$ETC/vault-known_hosts"
readonly LIB=/usr/local/lib/shadow-assistant
readonly SSH_CMD="$LIB/vault-ssh"
readonly GUARD="$LIB/vault-push-guard"
readonly HOOKS="$LIB/vault-hooks"
readonly DROPIN_DIR=/etc/systemd/system/shadow-core.service.d
readonly DROPIN="$DROPIN_DIR/vault.conf"
readonly LOCAL_CONF="$DROPIN_DIR/local.conf"
readonly DEFAULT_VAULT=/var/lib/shadow-assistant/vault
readonly KEY_COMMENT="shadow-core vault deploy key"
readonly GIT_NAME="Shadow Assistant (Pi)"
readonly GIT_EMAIL="shadow-assistant@pi.invalid"
# Non-cone sparse pattern: everything, except the Private/ folder at the root
# (cone mode cannot exclude a folder; K7).
readonly SPARSE_PATTERNS=('/*' '!/Private/')
readonly PRIVATE_DIR=Private
# GitHub's published ed25519 host key (docs.github.com, "GitHub's SSH key
# fingerprints": SHA256:+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU).
readonly GITHUB_KNOWN_HOST="github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl"

usage() { sed -n '2,11p' "$0" | sed 's/^# \{0,1\}//'; }
die() { printf 'setup-vault: error: %s\n' "$*" >&2; exit 1; }
info() { printf 'setup-vault: %s\n' "$*"; }
need_value() { [[ $# -ge 2 && -n "$2" && "$2" != --* ]] || die "$1 needs a value"; }

CMD=""
USER_NAME=""
REPO=""
COMPANION=""
KNOWN_SRC=""
LAZY=0
GIT_ARGS=()

parse_args() {
  [[ $# -gt 0 ]] || { usage >&2; exit 2; }
  CMD="$1"; shift
  case "$CMD" in
    -h|--help) usage; exit 0 ;;
    keygen|install|check) ;;
    git)
      if [[ "${1:-}" == --lazy-fetch ]]; then LAZY=1; shift; fi
      [[ $# -gt 0 ]] || die "git needs arguments"
      GIT_ARGS=("$@"); return 0 ;;
    *) usage >&2; exit 2 ;;
  esac
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --user) need_value "$@"; USER_NAME="$2"; shift 2 ;;
      --repo) need_value "$@"; REPO="$2"; shift 2 ;;
      --companion) need_value "$@"; COMPANION="$2"; shift 2 ;;
      --known-hosts) need_value "$@"; KNOWN_SRC="$2"; shift 2 ;;
      *) die "unknown option: $1" ;;
    esac
  done
}

# ---------------------------------------------------------------- helpers
require_root() { [[ $EUID -eq 0 ]] || die "run as root (sudo)"; }

# put_file <mode> <path> < content: atomic, root:root; prints whether it changed.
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

# The vault folder: SHADOW_VAULT_DIR of core.env (last assignment, quotes
# removed as systemd does), else the default.
VAULT=""
read_vault_dir() {
  local v=""
  if [[ -f "$ENV_FILE" ]]; then
    v="$(sed -n 's/^[[:space:]]*SHADOW_VAULT_DIR[[:space:]]*=[[:space:]]*//p' "$ENV_FILE" | tail -n1)"
    v="${v%"${v##*[![:space:]]}"}"
    if [[ "$v" =~ ^\"(.*)\"$ || "$v" =~ ^\'(.*)\'$ ]]; then v="${BASH_REMATCH[1]}"; fi
  fi
  VAULT="${v:-$DEFAULT_VAULT}"
  [[ "$VAULT" == /* && "$VAULT" != */ ]] || die "SHADOW_VAULT_DIR in $ENV_FILE must be an absolute path without a trailing slash: $VAULT"
}

# The Core's account: --user, else User= of local.conf (install-core.sh).
USER_GROUP=""
USER_HOME=""
resolve_user() {
  if [[ -z "$USER_NAME" && -f "$LOCAL_CONF" ]]; then
    USER_NAME="$(sed -n 's/^User=\(.*\)$/\1/p' "$LOCAL_CONF" | tail -n1)"
  fi
  [[ -n "$USER_NAME" ]] || die "no --user and no User= in $LOCAL_CONF (run install-core.sh install first)"
  [[ "$USER_NAME" =~ ^[a-z_][a-z0-9_-]*$ ]] || die "'$USER_NAME' is not a plain account name"
  local entry
  entry="$(getent passwd "$USER_NAME")" || die "no account '$USER_NAME'"
  [[ "$(cut -d: -f3 <<<"$entry")" != 0 ]] || die "the Core's account must not be root"
  USER_HOME="$(cut -d: -f6 <<<"$entry")"
  USER_GROUP="$(id -gn -- "$USER_NAME")"
}

# as_user git <args>: git in the vault as the Core's account, no key, no lazy fetch.
as_user() {
  runuser -u "$USER_NAME" -- env HOME="$USER_HOME" LC_ALL=C GIT_NO_LAZY_FETCH=1 git -C "$VAULT" "$@"
}

# with_key [--lazy-fetch] <command...>: a command as the Core's account in a
# transient unit that gets the deploy key as the credential vault-deploy-key
# (the same way as the Core). Its exit code is the command's.
with_key() {
  local lazy=0
  if [[ "${1:-}" == --lazy-fetch ]]; then lazy=1; shift; fi
  local env=(-E LC_ALL=C)
  (( lazy )) || env+=(-E GIT_NO_LAZY_FETCH=1)
  [[ -f "$KEY" ]] || die "no deploy key ($KEY): run '$0 keygen' first"
  systemd-run --quiet --pipe --wait --collect --service-type=exec \
    --uid="$USER_NAME" --gid="$USER_GROUP" \
    -p UMask=0077 -p NoNewPrivileges=yes \
    -p "LoadCredential=$CRED_ID:$KEY" \
    -p "WorkingDirectory=$(dirname -- "$VAULT")" \
    "${env[@]}" -- "$@"
}

# A partial clone of origin: recent git (2.47 on the Pi) marks the remote
# (remote.origin.promisor), older versions set extensions.partialClone.
is_partial() {
  [[ "$(as_user config --get remote.origin.promisor || true)" == true \
     || "$(as_user config --get extensions.partialclone || true)" == origin ]]
}

valid_companion() {
  local c="$1"
  [[ -n "$c" && "$c" != /* && "$c" != */ && "$c" != *//* && "/$c/" != */./* && "/$c/" != */../* && "$c" != *$'\n'* ]]
}

# ---------------------------------------------------------------- keygen
keygen() {
  require_root
  command -v ssh-keygen >/dev/null || die "ssh-keygen is missing (openssh-client)"
  root_dir 0755 "$ETC"
  [[ -d "$CREDSTORE" ]] || install -d -m 0700 -o root -g root -- "$CREDSTORE"
  [[ "$(stat -c '%a' -- "$CREDSTORE")" == 700 ]] || info "WARNING: $CREDSTORE has mode $(stat -c '%a' -- "$CREDSTORE"), expected 700"
  if [[ -e "$KEY" || -L "$KEY" ]]; then
    [[ -f "$KEY" && ! -L "$KEY" ]] || die "$KEY exists and is not a regular file"
    chmod 0600 -- "$KEY"; chown root:root -- "$KEY"
    info "deploy key exists, kept: $KEY"
  else
    local tmp
    tmp="$(umask 077; mktemp -d)" || die "mktemp failed"
    # shellcheck disable=SC2064
    trap "rm -rf -- '$tmp'" EXIT
    ssh-keygen -q -t ed25519 -N '' -C "$KEY_COMMENT" -f "$tmp/key" </dev/null >/dev/null || die "ssh-keygen failed"
    chmod 0600 -- "$tmp/key"
    # Same file system as the credstore not assumed: install copies, then the temp folder goes.
    install -m 0600 -o root -g root -- "$tmp/key" "$KEY"
    rm -rf -- "$tmp"; trap - EXIT
    info "created the deploy key: $KEY (root 0600; never printed)"
  fi
  # The public half is derived from the private one, so the two always match.
  # (-y may print the stored comment too; type and key only, then the fixed comment.)
  ssh-keygen -y -f "$KEY" | awk -v c="$KEY_COMMENT" 'NR == 1 { print $1, $2, c }' | put_file 0644 "$PUB"
  info "public key: $PUB ($(ssh-keygen -l -f "$PUB" | awk '{print $2}'))"
  info "add it to the vault repository as a deploy key with write access, e.g. on a machine with gh:"
  info "  gh repo deploy-key add vault-deploy-key.pub --repo <owner>/<vault repo> --allow-write --title 'shadow-core vault (Pi)'"
}

# ---------------------------------------------------------------- install
install_files() {
  local f
  for f in vault-ssh.sh vault-push-guard.sh; do
    [[ -f "$SCRIPT_DIR/$f" ]] || die "$SCRIPT_DIR/$f is missing (run from a copy of deploy/linux/)"
  done
  root_dir 0755 "$LIB"
  root_dir 0755 "$HOOKS"
  put_file 0755 "$SSH_CMD" <"$SCRIPT_DIR/vault-ssh.sh"
  put_file 0755 "$GUARD" <"$SCRIPT_DIR/vault-push-guard.sh"
  put_file 0755 "$HOOKS/pre-push" <<EOF
#!/bin/sh
# pre-push hook of the Pi's vault clone (core.hooksPath), written by
# setup-vault.sh: the second line of the push guard (docs/13 section 7.3, R6).
exec $GUARD pre-push "\$@"
EOF
  if [[ -n "$KNOWN_SRC" ]]; then
    [[ -f "$KNOWN_SRC" ]] || die "--known-hosts $KNOWN_SRC is not a file"
    put_file 0644 "$KNOWN_HOSTS" <"$KNOWN_SRC"
  elif [[ -f "$KNOWN_HOSTS" ]] && ! grep -qxF "$GITHUB_KNOWN_HOST" "$KNOWN_HOSTS"; then
    info "keeping $KNOWN_HOSTS as it is (not the GitHub default; written with --known-hosts earlier)"
  else
    printf '%s\n' "$GITHUB_KNOWN_HOST" | put_file 0644 "$KNOWN_HOSTS"
  fi
}

install_dropin() {
  [[ -d "$DROPIN_DIR" ]] || die "$DROPIN_DIR is missing: run install-core.sh install first"
  put_file 0644 "$DROPIN" <<EOF
# Written by deploy/linux/setup-vault.sh (T18.1): the vault deploy key for the
# Core (docs/13 section 7.3). The Core ignores this credential ID itself; git
# reads it through core.sshCommand ($SSH_CMD).
# Remove this file together with the key, else the Core does not start
# (status=243/CREDENTIALS).
[Service]
LoadCredential=$CRED_ID:$KEY
EOF
  if (( CHANGED )); then
    systemctl daemon-reload
    info "systemd reloaded; the Core gets the key at its next restart (systemctl restart shadow-core)"
  fi
}

# The vault folder: a clone of REPO already, or empty (a non-empty folder that
# is not a clone is moved aside). Sets CLONE_NEEDED.
# Its parent (the StateDirectory) belongs to the Core's account, which could
# swap the folder for a symlink at any moment: so every change there (rename,
# mkdir, chmod) runs AS that account (user_sh), never as root, and root never
# chowns or chmods a path inside it. The checks below are only for clear
# messages; a race cannot gain anything beyond the account's own rights.
CLONE_NEEDED=0
# user_sh <script> [args]: a small shell script as the Core's account.
user_sh() { runuser -u "$USER_NAME" -- env HOME="$USER_HOME" LC_ALL=C sh -c "$@"; }
prepare_vault_dir() {
  local parent
  parent="$(dirname -- "$VAULT")"
  [[ -d "$parent" ]] || die "$parent is missing: run install-core.sh install first"
  [[ "$(stat -c '%U' -- "$parent")" == "$USER_NAME" ]] || die "$parent is not owned by $USER_NAME (install-core.sh install sets it)"
  [[ ! -L "$VAULT" ]] || die "$VAULT is a symlink; refusing"
  if [[ -d "$VAULT/.git" ]]; then
    local origin
    origin="$(as_user config --get remote.origin.url || true)"
    [[ -n "$origin" ]] || die "$VAULT is a git repository without remote 'origin'; move it aside by hand"
    if [[ -n "$REPO" && "$origin" != "$REPO" ]]; then
      die "$VAULT is a clone of another repository ($origin); move it aside by hand"
    fi
    is_partial || die "$VAULT is a full clone, not a partial one; move it aside by hand and run install again"
    REPO="$origin"
    info "$VAULT is a clone already; updating its configuration"
    return 0
  fi
  [[ -n "$REPO" ]] || die "no clone at $VAULT yet: --repo <ssh url> is needed"
  [[ "$REPO" =~ ^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:[A-Za-z0-9._/-]+$ || "$REPO" =~ ^ssh://[A-Za-z0-9._@:/-]+$ ]]     || die "--repo must be an ssh address (git@<host>:<owner>/<repo>.git or ssh://...)"
  local bak
  bak="$VAULT.bak-$(date -u +%Y%m%d-%H%M%S)"
  # As the account: move a non-empty folder aside, create an empty 0700 one.
  # (-h/-L tests: a symlink is refused, never followed.)
  user_sh '
    v="$1"; bak="$2"
    if [ -L "$v" ]; then echo "$v is a symlink; refusing" >&2; exit 1; fi
    if [ -e "$v" ]; then
      [ -d "$v" ] || { echo "$v exists and is not a folder" >&2; exit 1; }
      if [ -n "$(find "$v" -mindepth 1 -maxdepth 1 -print -quit)" ]; then
        [ ! -e "$bak" ] || { echo "$bak exists" >&2; exit 1; }
        mv -T -- "$v" "$bak" || exit 1
        echo "setup-vault: $v was not empty and not a clone: moved to $bak (nothing deleted)"
      fi
    fi
    [ -d "$v" ] || mkdir -m 0700 -- "$v" || exit 1
    [ ! -L "$v" ] && [ -O "$v" ] || { echo "$v is not a folder of this account" >&2; exit 1; }
    chmod 0700 -- "$v"
  ' sh "$VAULT" "$bak" || die "cannot prepare $VAULT as $USER_NAME (owned by another account? move it aside by hand)"
  CLONE_NEEDED=1
}

configure_clone() {
  as_user config core.sshCommand "$SSH_CMD"
  as_user config ssh.variant ssh
  as_user config core.hooksPath "$HOOKS"
  as_user config shadow.companionDir "$COMPANION"
  as_user config core.quotepath false
  as_user config diff.renames false
  as_user config user.name "$GIT_NAME"
  as_user config user.email "$GIT_EMAIL"
}

install_main() {
  require_root
  valid_companion "$COMPANION" || die "--companion <folder> is needed: the companion folder relative to the vault root (no leading/trailing slash, no . or ..)"
  resolve_user
  read_vault_dir
  [[ -f "$KEY" ]] || die "no deploy key ($KEY): run '$0 keygen' first and add the public key to the repository"
  install_files
  install_dropin
  prepare_vault_dir
  if (( CLONE_NEEDED )); then
    info "cloning $REPO into $VAULT (partial, sparse; may take a while)"
    # --sparse: only the root's files are checked out at first; the non-cone
    # pattern below then brings the rest except Private/. Lazy fetching is
    # needed for that checkout (it downloads the blobs of the sparse set only).
    with_key --lazy-fetch env HOME="$USER_HOME" git -c core.sshCommand="$SSH_CMD" -c ssh.variant=ssh \
      clone --filter=blob:none --sparse --no-tags -- "$REPO" "$VAULT" \
      || die "git clone failed (deploy key added with write access? host key in $KNOWN_HOSTS?)"
  fi
  configure_clone
  # Always set again: keeps the pattern exact if it was changed by hand.
  with_key --lazy-fetch env HOME="$USER_HOME" git -C "$VAULT" sparse-checkout set --no-cone -- "${SPARSE_PATTERNS[@]}" \
    || die "git sparse-checkout set failed"
  check_main
}

# ---------------------------------------------------------------- check
FAILS=0
ok() { printf 'ok:   %s\n' "$*"; }
fail() { printf 'FAIL: %s\n' "$*"; FAILS=$((FAILS + 1)); }
expect_config() { # expect_config <key> <value>
  local v
  v="$(as_user config --get "$1" || true)"
  if [[ "$v" == "$2" ]]; then ok "git config $1 = $2"; else fail "git config $1 is '$v', expected '$2'"; fi
}

check_main() {
  require_root
  resolve_user
  read_vault_dir
  FAILS=0
  # Files of install.
  if [[ -f "$KEY" && "$(stat -c '%a %U' -- "$KEY")" == "600 root" ]]; then ok "deploy key $KEY (root 0600)"; else fail "deploy key $KEY missing or not root 0600"; fi
  if [[ -f "$DROPIN" ]] && grep -qxF "LoadCredential=$CRED_ID:$KEY" "$DROPIN"; then ok "drop-in $DROPIN"; else fail "drop-in $DROPIN missing or without the LoadCredential= line"; fi
  if [[ -s "$KNOWN_HOSTS" ]]; then ok "known hosts $KNOWN_HOSTS"; else fail "known hosts $KNOWN_HOSTS missing"; fi
  local f
  for f in "$SSH_CMD" "$GUARD" "$HOOKS/pre-push"; do
    if [[ -x "$f" && "$(stat -c '%U' -- "$f")" == root ]] && (( (8#$(stat -c '%a' -- "$f") & 8#022) == 0 )); then ok "$f"; else fail "$f missing, not root's or writable by others"; fi
  done
  [[ -d "$VAULT/.git" ]] || { fail "$VAULT is not a clone"; printf '%d check(s) failed\n' "$FAILS"; exit 1; }
  if [[ "$(stat -c '%U' -- "$VAULT")" == "$USER_NAME" ]]; then ok "$VAULT owned by $USER_NAME"; else fail "$VAULT is not owned by $USER_NAME"; fi
  # Partial, sparse, non-cone.
  if is_partial; then ok "partial clone (origin is the promisor remote)"; else fail "not a partial clone of origin"; fi
  expect_config remote.origin.partialclonefilter blob:none
  expect_config core.sparseCheckout true
  expect_config core.sparseCheckoutCone false
  local want got
  want="$(printf '%s\n' "${SPARSE_PATTERNS[@]}")"
  got="$(as_user sparse-checkout list 2>/dev/null || true)"
  if [[ "$got" == "$want" ]]; then ok "sparse pattern: $(tr '\n' ' ' <<<"$got")"; else fail "sparse pattern is '$(tr '\n' ' ' <<<"$got")', expected '$(tr '\n' ' ' <<<"$want")'"; fi
  expect_config core.sshCommand "$SSH_CMD"
  expect_config core.hooksPath "$HOOKS"
  local comp
  comp="$(as_user config --get shadow.companionDir || true)"
  if valid_companion "$comp"; then ok "git config shadow.companionDir is set"; else fail "git config shadow.companionDir is missing or invalid"; fi
  expect_config diff.renames false
  # Private/: no file in the working tree, index entries with skip-worktree only.
  if [[ -e "$VAULT/$PRIVATE_DIR" ]]; then fail "$VAULT/$PRIVATE_DIR exists in the working tree"; else ok "no $PRIVATE_DIR/ in the working tree"; fi
  local entries tagged
  entries="$(as_user ls-files -t -- "$PRIVATE_DIR/" | wc -l)"
  tagged="$(as_user ls-files -t -- "$PRIVATE_DIR/" | grep -vc '^S ' || true)"
  if [[ "$tagged" == 0 ]]; then ok "$PRIVATE_DIR/: $entries index entr(y/ies), all skip-worktree (S)"; else fail "$PRIVATE_DIR/: $tagged index entr(y/ies) without skip-worktree"; fi
  # The tracked Private/ blobs must be missing from the object database
  # (GIT_NO_LAZY_FETCH=1 in as_user: cat-file -e would otherwise download them).
  # The list is taken first and its exit code checked: a list that cannot be
  # read (missing tree) must fail the check, not count as "no blob".
  local oid present=0 total=0 tree
  if ! tree="$(as_user ls-tree -r HEAD -- "$PRIVATE_DIR/")"; then
    fail "$PRIVATE_DIR/: cannot list the tracked files (git ls-tree HEAD failed)"
    tree=""; present=-1
  fi
  while read -r _ _ oid; do
    [[ -n "$oid" ]] || continue
    total=$((total + 1))
    if as_user cat-file -e "$oid" 2>/dev/null; then present=$((present + 1)); fi
  done < <(cut -f1 <<<"$tree")
  if (( present == -1 )); then
    :
  elif (( total == 0 )); then
    ok "$PRIVATE_DIR/: no tracked file in HEAD"
  elif (( present == 0 )); then ok "$PRIVATE_DIR/: $total tracked blob(s), none in the object database"; else fail "$PRIVATE_DIR/: $present of $total tracked blob(s) ARE in the object database"; fi
  if (( FAILS )); then printf '%d check(s) failed\n' "$FAILS"; exit 1; fi
  info "all checks passed"
}

# ---------------------------------------------------------------- git
git_main() {
  require_root
  resolve_user
  read_vault_dir
  [[ -d "$VAULT/.git" ]] || die "$VAULT is not a clone: run '$0 install' first"
  local lazy=()
  (( LAZY )) && lazy=(--lazy-fetch)
  with_key "${lazy[@]}" env HOME="$USER_HOME" git -C "$VAULT" "${GIT_ARGS[@]}"
}

parse_args "$@"
case "$CMD" in
  keygen) keygen ;;
  install) install_main ;;
  check) check_main ;;
  git) git_main ;;
esac
