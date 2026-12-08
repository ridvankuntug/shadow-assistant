#!/usr/bin/env bash
# vault-push-guard.sh: the push guard of the Pi's vault clone (docs/13 section
# 7.3, R6, T18.1). The one written form of the rule; the Core's own check before
# a push (T18.3) must give the same answer (it may call `check` below).
#
#   vault-push-guard.sh check <base> <tip>     is pushing <tip> onto <base> allowed?
#   vault-push-guard.sh pre-push <remote> <url> as a git pre-push hook (ref lines on stdin)
#   vault-push-guard.sh --help
# Run inside the vault clone (or with GIT_DIR). Exit 0: allowed; 1: refused
# (one "refused:" line per reason on stderr); 2: usage or git error (also no
# push). A hook that exits non-zero stops the whole push: nothing is sent.
#
# THE RULE (C = the companion folder, git config shadow.companionDir; with it
# unset or invalid every push is refused):
#   1. Only branch updates: refs/heads/<name> on the remote. No new remote
#      branch, no deletion, no tag, no forced (non-fast-forward) update; the
#      remote's commit must be in the local object database (fetch first).
#   2. Every path the push changes must start with exactly "C/Assistant/"
#      (byte-exact, so a case or Unicode-normalization variant is refused) and
#      must not be "C/Assistant/daily" or below it, compared case-insensitively
#      (the PC's file system is case-insensitive; daily summaries stay out of
#      git, T18.6).
#   3. A changed path that ends as a symlink or a submodule is refused (a link
#      inside Assistant/ could point anywhere on the PC's checkout).
#   "Every path the push changes" is checked three ways, so nothing reaches the
#   remote's history that the net change would hide:
#     - the net change <base>..<tip>;
#     - each non-merge commit in <base>..<tip> against its parent (a file added
#       and deleted again inside the range is still refused);
#     - each merge commit in the range: the paths that differ from every parent
#       (a conflict resolution or an "evil merge"); paths taken unchanged from
#       one side are covered by that side's own commits.
#     Known limit (review T18.1): a merge that takes a forbidden path's
#     version unchanged from one parent is not reported, also when chained
#     merges flip that path between two versions both already in the
#     remote's history. No new content can pass this way (every version is
#     a parent's, and a parent in the range is checked itself), only history
#     that moves such a path between known versions. The Core (T18.3) may
#     refuse merge commits altogether if it pushes linear history only.
#   Renames count as a deletion plus an addition (--no-renames): both ends must
#   pass. Paths are read NUL-separated (-z), so core.quotepath and non-ASCII or
#   emoji names do not matter.
#
# Never fetches anything: GIT_NO_LAZY_FETCH=1 (a partial clone would otherwise
# download missing objects on demand); tree diffs need no file contents.

set -uo pipefail
export LC_ALL=C
export GIT_NO_LAZY_FETCH=1
# Paths given to git (ls-tree) are names, not patterns.
export GIT_LITERAL_PATHSPECS=1

readonly ZERO_RE='^0+$'
PROG="vault-push-guard"

usage() { sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'; }
die() { printf '%s: error: %s\n' "$PROG" "$*" >&2; exit 2; }
# Control characters of a path are shown as '?' (a name could hold a newline).
show() { local s="$1"; printf '%s' "${s//[$'\001'-$'\037'$'\177']/?}"; }

REFUSED=0
refuse() { printf '%s: refused: %s\n' "$PROG" "$*" >&2; REFUSED=1; }

COMPANION=""
read_companion() {
  COMPANION="$(git config --get shadow.companionDir 2>/dev/null || true)"
  # A plain relative folder: no leading or trailing slash, no empty, "." or ".."
  # part. Anything else stops every push (fail closed).
  if [[ -z "$COMPANION" || "$COMPANION" == /* || "$COMPANION" == */ || "$COMPANION" == *//* \
     || "/$COMPANION/" == */./* || "/$COMPANION/" == */../* || "$COMPANION" == *$'\n'* ]]; then
    refuse "git config shadow.companionDir is not set or not a plain relative folder; every push is refused (setup-vault.sh install sets it)"
    return 1
  fi
  return 0
}

# path_allowed <path>: 0 when the rule's path part allows it.
path_allowed() {
  local p="$1" lower daily
  [[ "$p" == "$COMPANION/Assistant/"* ]] || return 1
  lower="${p,,}"
  daily="${COMPANION,,}/assistant/daily"
  [[ "$lower" == "$daily" || "$lower" == "$daily/"* ]] && return 1
  return 0
}

# check_raw <label>: reads `git diff-tree -r -z --raw --no-renames` output on
# stdin (":<old mode> <new mode> <old oid> <new oid> <status>\0<path>\0" ...).
check_raw() {
  local label="$1" meta path newmode status
  while IFS= read -r -d '' meta && IFS= read -r -d '' path; do
    # meta: ":100644 100644 <oid> <oid> M"
    read -r _ newmode _ _ status <<<"${meta#:}"
    check_path "$label" "$path" "$newmode" "$status"
  done
}

# check_path <label> <path> <new mode or ""> <status letter or "">
check_path() {
  local label="$1" path="$2" mode="$3" status="$4"
  if ! path_allowed "$path"; then
    if [[ "$path" == "$COMPANION/Assistant/"* ]]; then
      refuse "$label: $(show "$path") is in $(show "$COMPANION")/Assistant/daily/ (stays out of git)"
    else
      refuse "$label: $(show "$path") is outside $(show "$COMPANION")/Assistant/"
    fi
    return
  fi
  if [[ "$status" != D && ( "$mode" == 120000 || "$mode" == 160000 ) ]]; then
    refuse "$label: $(show "$path") is a symlink or a submodule (mode $mode)"
  fi
}

# check_range <base> <tip>: the path rule over the range (see THE RULE). No
# pipes into the checks: they set REFUSED, which a subshell would lose.
check_range() {
  local base="$1" tip="$2" c parents n path mode list out plist=()
  list="$(mktemp)" && out="$(mktemp)" || die "mktemp failed"
  # Net change.
  git diff-tree -r -z --raw --no-renames "$base" "$tip" >"$out" || { rm -f -- "$list" "$out"; die "git diff-tree $base $tip failed"; }
  check_raw "net change" <"$out"
  # Each commit in the range.
  git rev-list --parents "$base..$tip" >"$list" || { rm -f -- "$list" "$out"; die "git rev-list $base..$tip failed"; }
  while read -r c parents; do
    read -ra plist <<<"$parents"
    n=${#plist[@]}
    if (( n <= 1 )); then
      # --root: a parentless commit (unrelated history) is compared with the empty tree.
      git diff-tree -r -z --raw --no-renames --no-commit-id --root "$c" >"$out" || { rm -f -- "$list" "$out"; die "git diff-tree $c failed"; }
      check_raw "commit ${c:0:12}" <"$out"
    else
      # Combined diff: the paths that differ from every parent. The mode is
      # read from the merge's own tree (empty: the path was deleted).
      git diff-tree -r -z -c --name-only --no-commit-id "$c" >"$out" || { rm -f -- "$list" "$out"; die "git diff-tree -c $c failed"; }
      while IFS= read -r -d '' path; do
        [[ -n "$path" ]] || continue
        mode="$(git ls-tree "$c" -- "$path")" || { rm -f -- "$list" "$out"; die "git ls-tree $c failed"; }
        mode="${mode%% *}"
        check_path "merge ${c:0:12}" "$path" "$mode" "$([[ -z "$mode" ]] && echo D)"
      done <"$out"
    fi
  done <"$list"
  rm -f -- "$list" "$out"
}

is_commit() { git cat-file -e "$1^{commit}" 2>/dev/null; }

# check_update <local ref> <local oid> <remote ref> <remote oid>: one ref line.
check_update() {
  local lref="$1" loid="$2" rref="$3" roid="$4"
  if [[ "$loid" =~ $ZERO_RE ]]; then refuse "$rref: deleting a remote branch or tag is not allowed"; return; fi
  if [[ "$rref" != refs/heads/* ]]; then refuse "$rref: only branches may be pushed (no tags or other refs)"; return; fi
  if [[ "$roid" =~ $ZERO_RE ]]; then refuse "$rref: creating a new remote branch is not allowed"; return; fi
  if ! is_commit "$roid"; then refuse "$rref: the remote's commit ${roid:0:12} is not here; fetch and merge first"; return; fi
  is_commit "$loid" || die "$lref: ${loid:0:12} is not a commit"
  if ! git merge-base --is-ancestor "$roid" "$loid"; then refuse "$rref: not a fast-forward of the remote (a forced push is not allowed)"; return; fi
  check_range "$roid" "$loid"
}

main() {
  local cmd="${1:-}"
  case "$cmd" in
    -h|--help) usage; exit 0 ;;
    check)
      [[ $# -eq 3 ]] || die "usage: check <base> <tip>"
      git rev-parse --git-dir >/dev/null 2>&1 || die "not inside a git repository"
      local base tip
      base="$(git rev-parse --verify --quiet "$2^{commit}")" || die "$2 is not a commit here"
      tip="$(git rev-parse --verify --quiet "$3^{commit}")" || die "$3 is not a commit here"
      read_companion || exit 1
      git merge-base --is-ancestor "$base" "$tip" || { refuse "$3 is not a fast-forward of $2"; exit 1; }
      check_range "$base" "$tip"
      ;;
    pre-push)
      [[ $# -ge 2 ]] || die "usage: pre-push <remote> <url> (ref lines on stdin)"
      git rev-parse --git-dir >/dev/null 2>&1 || die "not inside a git repository"
      local lines=() line lref loid rref roid
      while IFS= read -r line; do [[ -n "$line" ]] && lines+=("$line"); done
      (( ${#lines[@]} > 0 )) || exit 0   # nothing to push
      read_companion || { printf '%s: push to %s stopped; nothing was sent\n' "$PROG" "$(show "$2")" >&2; exit 1; }
      for line in "${lines[@]}"; do
        read -r lref loid rref roid <<<"$line"
        [[ -n "$roid" ]] || die "malformed pre-push line: $(show "$line")"
        check_update "$lref" "$loid" "$rref" "$roid"
      done
      if (( REFUSED )); then printf '%s: push to %s stopped; nothing was sent\n' "$PROG" "$(show "$2")" >&2; fi
      ;;
    *) usage >&2; exit 2 ;;
  esac
  (( REFUSED )) && exit 1
  exit 0
}

main "$@"
