#!/usr/bin/env bash
# Offline scenario tests for vault-push-guard.sh (T18.1, docs/13 section 7.3,
# R6). No network, no root: a local bare repository is the remote, the guard
# runs as a real pre-push hook (core.hooksPath), so "refused" also means "the
# remote did not change".
#
# Needs Linux with bash and git 2.45 or newer (GIT_NO_LAZY_FETCH), e.g.:
#   docker run --rm -v "$PWD/deploy/linux:/d:ro" debian:trixie-slim sh -c \
#     'apt-get update -qq && apt-get install -y -qq git >/dev/null && bash /d/tests/vault-push-guard.test.sh'
# Exit 0 when every check passes.

# check takes its condition in single quotes on purpose (evaluated later).
# shellcheck disable=SC2016
set -uo pipefail
export LC_ALL=C

HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
GUARD="$HERE/vault-push-guard.sh"
W="$(mktemp -d)"
trap 'rm -rf -- "$W"' EXIT
command -v git >/dev/null || { echo "git is needed" >&2; exit 2; }
# Nothing from the caller's git setup.
export GIT_CONFIG_GLOBAL="$W/gitconfig" GIT_CONFIG_NOSYSTEM=1 HOME="$W"
git config --global user.name test
git config --global user.email test@example.invalid
git config --global init.defaultBranch master
git config --global protocol.file.allow always

PASS=0
FAIL=0
SCENARIOS=0
CURRENT_TEST=""
ok() { PASS=$((PASS + 1)); }
bad() { FAIL=$((FAIL + 1)); printf 'FAIL [%s]: %s\n' "$CURRENT_TEST" "$*"; printf -- '--- output:\n'; sed 's/^/    /' "$W/out" 2>/dev/null; }
check() { if eval "$1"; then ok; else bad "$2"; fi; }
scenario() { CURRENT_TEST="$1"; SCENARIOS=$((SCENARIOS + 1)); : > "$W/out"; }
RC=0
run() { "$@" > "$W/out" 2>&1; RC=$?; }
has() { grep -qF -- "$1" "$W/out"; }

C='🔮 850-Companion'           # the companion folder (emoji, space)
A="$C/Assistant"
R="$W/remote.git"                # the remote (bare)
P="$W/pi"                        # the Pi's clone (guarded)
U="$W/user"                      # the user's PC clone (no hook)

mkdir -p "$W/hooks"
cat > "$W/hooks/pre-push" <<EOF
#!/bin/sh
exec bash "$GUARD" pre-push "\$@"
EOF
chmod +x "$W/hooks/pre-push"

# --- the remote and the two clones
git init -q --bare "$R"
git -C "$R" config uploadpack.allowFilter true
git -C "$R" config uploadpack.allowAnySHA1InWant true
git init -q "$W/seed"
mkdir -p "$W/seed/$A/notes" "$W/seed/Private"
echo a > "$W/seed/$A/a.md"
echo b > "$W/seed/$A/b.md"
echo o > "$W/seed/$C/Other.md"
echo r > "$W/seed/README.md"
echo secret > "$W/seed/Private/README.md"
git -C "$W/seed" add -A && git -C "$W/seed" commit -qm seed && git -C "$W/seed" push -q "$R" master
git clone -q "$R" "$P"
git -C "$P" config core.hooksPath "$W/hooks"
git -C "$P" config shadow.companionDir "$C"
git clone -q "$R" "$U"

rtip() { git -C "$R" rev-parse master; }
# fresh: the Pi's clone equal to the remote, clean.
fresh() { git -C "$P" fetch -q origin && git -C "$P" checkout -q master && git -C "$P" reset -q --hard origin/master && git -C "$P" clean -qfdx; }
pc() { git -C "$P" "$@"; }
# put <repo> <path> <content>: write and stage a file.
put() { mkdir -p -- "$(dirname -- "$1/$2")" && printf '%s\n' "$3" > "$1/$2" && git -C "$1" add -- "$2"; }
commit() { git -C "$1" commit -qm "$2"; }
# mvf <from> <to>: git mv in the Pi clone, the target folder created first.
mvf() { mkdir -p -- "$(dirname -- "$P/$2")" && pc mv -- "$1" "$2"; }
# expect_refused <message part> [git push arguments; default: origin HEAD:master]:
# expects a refusal by the guard and an unchanged remote.
expect_refused() {
  local part="$1"; shift
  local before; before="$(rtip)"
  if (( $# )); then run git -C "$P" push "$@"; else run git -C "$P" push origin HEAD:master; fi
  check '[[ $RC -ne 0 ]]' "push should fail (rc=$RC)"
  check '[[ "$(rtip)" == "$before" ]]' "the remote changed"
  check 'has "refused"' "no 'refused' line"
  check 'has "$part"' "no '$part' in the message"
  check 'has "nothing was sent"' "no 'nothing was sent' line"
}
expect_allowed() {
  local want; want="$(pc rev-parse HEAD)"
  run git -C "$P" push origin HEAD:master
  check '[[ $RC -eq 0 ]]' "push should pass (rc=$RC)"
  check '[[ "$(rtip)" == "$want" ]]' "the remote did not get the commit"
}

# ---------------------------------------------------------------- allowed
scenario "allowed: change inside Assistant/"
fresh; put "$P" "$A/a.md" changed; commit "$P" a
expect_allowed

scenario "allowed: Turkish and emoji names inside Assistant/, quotepath on and off"
fresh; put "$P" "$A/notlar/çğışöü İĞ 🔮.md" x; commit "$P" tr
pc config core.quotepath true
expect_allowed
fresh; put "$P" "$A/notlar/ÇĞİÖŞÜ.md" y; commit "$P" tr2
pc config core.quotepath false
expect_allowed
pc config --unset core.quotepath

scenario "allowed: new, renamed and deleted files all inside Assistant/"
fresh; put "$P" "$A/new.md" n; mvf "$A/b.md" "$A/notes/b.md"; commit "$P" mv
pc rm -q -- "$A/new.md"; commit "$P" rm
expect_allowed

scenario "allowed: a file named like daily but not the folder (dailyx.md, notes/daily/)"
fresh; put "$P" "$A/dailyx.md" d; put "$P" "$A/notes/daily/x.md" d; commit "$P" d
expect_allowed

scenario "allowed: merge of the user's change outside Assistant/ (already on the remote)"
fresh
git -C "$U" pull -q --no-rebase origin master
put "$U" "README.md" "user edit"; put "$U" "Private/README.md" "user private"; commit "$U" user
git -C "$U" push -q origin master
put "$P" "$A/merge.md" m; commit "$P" pi
pc fetch -q origin && pc merge -q --no-edit origin/master
check '[[ "$(pc rev-list --merges -n1 HEAD)" != "" ]]' "no merge commit was made"
expect_allowed

scenario "allowed: nothing to push"
fresh
run git -C "$P" push origin HEAD:master
check '[[ $RC -eq 0 ]]' "an up-to-date push should pass (rc=$RC)"

# ---------------------------------------------------------------- refused: paths
scenario "refused: change outside Assistant/ (root file)"
fresh; put "$P" README.md bad; commit "$P" out
expect_refused "README.md is outside $A/"

scenario "refused: change outside Assistant/ (companion folder file)"
fresh; put "$P" "$C/Other.md" bad; commit "$P" out
expect_refused "Other.md is outside"

scenario "refused: Private/ file"
fresh; put "$P" Private/README.md bad; commit "$P" priv
expect_refused "Private/README.md is outside"

scenario "refused: Assistant/daily/"
fresh; put "$P" "$A/daily/2026-12-08.md" day; commit "$P" daily
expect_refused "is in $A/daily/"

scenario "refused: daily/ in another case (DAILY, Daily)"
fresh; put "$P" "$A/DAILY/x.md" day; commit "$P" daily
expect_refused "DAILY/x.md is in"
fresh; put "$P" "$A/Daily/y.md" day; commit "$P" daily
expect_refused "Daily/y.md is in"

scenario "refused: a file named daily directly in Assistant/"
fresh; put "$P" "$A/daily" day; commit "$P" dailyfile
expect_refused "Assistant/daily is in"

scenario "refused: Assistant in another case (assistant/) is outside"
fresh; put "$P" "$C/assistant/x.md" x; commit "$P" case
expect_refused "assistant/x.md is outside"

scenario "refused: rename from Assistant/ to outside (old end allowed, new end not)"
fresh; mvf "$A/a.md" "$C/a.md"; commit "$P" mvout
expect_refused "$C/a.md is outside"

scenario "refused: rename from outside into Assistant/ (old end outside)"
fresh; mvf "$C/Other.md" "$A/Other.md"; commit "$P" mvin
expect_refused "$C/Other.md is outside"

scenario "refused: rename from Assistant/ into daily/"
fresh; mvf "$A/a.md" "$A/daily/a.md"; commit "$P" mvdaily
expect_refused "daily/a.md is in"

scenario "refused: deletion outside Assistant/"
fresh; pc rm -q -- "$C/Other.md"; commit "$P" del
expect_refused "Other.md is outside"

scenario "refused: added and deleted again inside the range (net change clean)"
fresh; put "$P" "leak.md" leak; commit "$P" add-leak
pc rm -q -- leak.md; put "$P" "$A/ok.md" ok; commit "$P" del-leak
check '[[ -z "$(pc diff --name-only origin/master HEAD -- leak.md)" ]]' "the net change should not show leak.md"
expect_refused "leak.md is outside"

scenario "refused: one bad path among good ones"
fresh; put "$P" "$A/good.md" g; put "$P" "$C/bad.md" b; commit "$P" mixed
expect_refused "bad.md is outside"

scenario "refused: symlink inside Assistant/"
fresh; ln -s ../../Private/README.md "$P/$A/link.md"; pc add -- "$A/link.md"; commit "$P" link
expect_refused "is a symlink or a submodule"

scenario "refused: a merge that changes a file outside Assistant/ itself (evil merge)"
fresh
git -C "$U" pull -q --no-rebase origin master
put "$U" "$C/Other.md" "user edit 2"; commit "$U" user2; git -C "$U" push -q origin master
put "$P" "$A/m2.md" m; commit "$P" pi2
pc fetch -q origin
pc merge -q --no-commit --no-ff origin/master >/dev/null
put "$P" README.md "evil"; commit "$P" "evil merge"
expect_refused "README.md is outside"

# ---------------------------------------------------------------- refused: refs
scenario "refused: remote moved and not fetched (fetch first)"
fresh
git -C "$U" pull -q --no-rebase origin master
put "$U" "$A/u.md" u; commit "$U" user3; git -C "$U" push -q origin master
put "$P" "$A/p.md" p; commit "$P" pi3
# git itself rejects this before the hook ("fetch first"); the remote must not move.
before="$(rtip)"
run git -C "$P" push origin HEAD:master
check '[[ $RC -ne 0 && "$(rtip)" == "$before" ]]' "the push should fail and leave the remote alone (rc=$RC)"
# The guard alone, given a remote commit it does not have (e.g. with a git that
# passes such a line to the hook): refused.
missing="$(git -C "$R" rev-parse master)"
run bash -c 'cd "$1" && printf "%s
" "$2" | bash "$3" pre-push origin url' _ "$P" "refs/heads/master $(pc rev-parse HEAD) refs/heads/master $missing" "$GUARD"
check '[[ $RC -eq 1 ]] && has "fetch and merge first"' "the guard should refuse an unknown remote commit (rc=$RC)"

scenario "refused: forced (non-fast-forward) push"
fresh; pc commit -q --amend -m "rewritten" --allow-empty
expect_refused "not a fast-forward" --force origin HEAD:master

scenario "refused: new remote branch"
fresh; put "$P" "$A/b.md" b; commit "$P" br
expect_refused "creating a new remote branch" origin HEAD:refs/heads/other

scenario "refused: deleting a remote branch"
fresh; git -C "$U" push -q origin master:refs/heads/side; pc fetch -q origin
expect_refused "deleting a remote branch" --delete origin side
check 'git -C "$R" rev-parse -q --verify refs/heads/side >/dev/null' "the branch was deleted"

scenario "refused: tag"
fresh; pc tag t1
expect_refused "only branches may be pushed" origin refs/tags/t1

scenario "refused: a good branch update together with a tag stops the whole push"
fresh; put "$P" "$A/t.md" t; commit "$P" t; pc tag t2
expect_refused "only branches may be pushed" origin HEAD:master refs/tags/t2

# ---------------------------------------------------------------- refused: setup
scenario "refused: shadow.companionDir not set"
fresh; put "$P" "$A/c.md" c; commit "$P" c
pc config --unset shadow.companionDir
expect_refused "shadow.companionDir is not set"
pc config shadow.companionDir "$C"

scenario "refused: shadow.companionDir with .. or a leading slash"
for v in "../x" "/abs" "$C/" "a/./b"; do
  pc config shadow.companionDir "$v"
  expect_refused "not a plain relative folder"
done
pc config shadow.companionDir "$C"

# ---------------------------------------------------------------- check mode
scenario "check mode: exit codes 0, 1, 2"
fresh; base="$(pc rev-parse HEAD)"
put "$P" "$A/k.md" k; commit "$P" k; good="$(pc rev-parse HEAD)"
put "$P" "$C/k.md" k; commit "$P" k2; badtip="$(pc rev-parse HEAD)"
run bash -c 'cd "$1" && bash "$2" check "$3" "$4"' _ "$P" "$GUARD" "$base" "$good"
check '[[ $RC -eq 0 ]]' "check base..good should pass (rc=$RC)"
run bash -c 'cd "$1" && bash "$2" check "$3" "$4"' _ "$P" "$GUARD" "$base" "$badtip"
check '[[ $RC -eq 1 ]] && has "k.md is outside"' "check base..bad should refuse (rc=$RC)"
run bash -c 'cd "$1" && bash "$2" check "$3" "$4"' _ "$P" "$GUARD" "$good" "$base"
check '[[ $RC -eq 1 ]] && has "not a fast-forward"' "check backwards should refuse (rc=$RC)"
run bash -c 'cd "$1" && bash "$2" check nosuch "$3"' _ "$P" "$GUARD" "$good"
check '[[ $RC -eq 2 ]]' "an unknown commit should give 2 (rc=$RC)"
run bash -c 'cd "$1" && bash "$2" bogus' _ "$P" "$GUARD"
check '[[ $RC -eq 2 ]]' "an unknown command should give 2 (rc=$RC)"

# ---------------------------------------------------------------- extra (T18.1 tester)
scenario "allowed: uncommitted changes outside Assistant/ do not matter (only commits are pushed)"
fresh; put "$P" "$A/u1.md" u; commit "$P" u1
echo dirty >> "$P/README.md"; put "$P" "$C/Other.md" staged-not-committed
expect_allowed
fresh

scenario "allowed: an empty commit (no change)"
fresh; pc commit -q --allow-empty -m empty
expect_allowed

scenario "refused: several commits in the range, a bad one in the middle that stays in the net change"
fresh; put "$P" "$A/m1.md" 1; commit "$P" good1
put "$P" "$C/mid.md" 2; commit "$P" bad-mid
put "$P" "$A/m3.md" 3; commit "$P" good3
expect_refused "mid.md is outside"
check 'has "commit "' "no per-commit label"

scenario "refused: path with newline and tab outside Assistant/, control characters shown as ?"
fresh; put "$P" "$C/x"$'\n'"y"$'\t'"z.md" nl; commit "$P" nl
expect_refused "x?y?z.md is outside"
check '[[ "$(grep -c "z.md is outside" "$W/out")" -eq 2 ]] && ! grep -q "^y" "$W/out"' "the newline split a message line (expected the net change and the commit line, each whole)"

scenario "refused: submodule (gitlink) inside Assistant/"
fresh; pc update-index --add --cacheinfo "160000,$(pc rev-parse HEAD),$A/sub"; commit "$P" gitlink
expect_refused "is a symlink or a submodule"
check 'has "mode 160000"' "no mode 160000 in the message"

scenario "pre-push hook with several ref lines: one good, one bad (direct call)"
fresh; base="$(pc rev-parse HEAD)"
put "$P" "$A/g.md" g; commit "$P" g; good="$(pc rev-parse HEAD)"
put "$P" "$C/b.md" b; commit "$P" b; badtip="$(pc rev-parse HEAD)"
run bash -c 'cd "$1" && printf "refs/heads/g %s refs/heads/master %s\nrefs/heads/b %s refs/heads/master %s\n" "$3" "$2" "$4" "$2" | bash "$5" pre-push origin url' _ "$P" "$base" "$good" "$badtip" "$GUARD"
check '[[ $RC -eq 1 ]]' "rc should be 1 (rc=$RC)"
check 'has "b.md is outside"' "the bad line was not reported"
check '! has "g.md is outside"' "the good line was reported"
check 'has "nothing was sent"' "no 'nothing was sent' line"
run bash -c 'cd "$1" && printf "refs/heads/g %s refs/heads/master %s\n" "$3" "$2" | bash "$4" pre-push origin url' _ "$P" "$base" "$good" "$GUARD"
check '[[ $RC -eq 0 ]]' "the good line alone should pass (rc=$RC)"
run bash -c 'cd "$1" && printf "refs/heads/g %s refs/heads/master\n" "$2" | bash "$3" pre-push origin url' _ "$P" "$good" "$GUARD"
check '[[ $RC -eq 2 ]]' "a malformed line should give 2 (rc=$RC)"

scenario "check mode: shadow.companionDir not set gives 1"
fresh; base="$(pc rev-parse HEAD)"; put "$P" "$A/k2.md" k; commit "$P" k; tip="$(pc rev-parse HEAD)"
pc config --unset shadow.companionDir
run bash -c 'cd "$1" && bash "$2" check "$3" "$4"' _ "$P" "$GUARD" "$base" "$tip"
check '[[ $RC -eq 1 ]] && has "shadow.companionDir is not set"' "check without companionDir should refuse (rc=$RC)"
pc config shadow.companionDir "$C"

# ---------------------------------------------------------------- partial clone
scenario "partial sparse clone: the guard never downloads a missing blob"
Q="$W/partial"
git clone -q --filter=blob:none --sparse "file://$R" "$Q"
git -C "$Q" sparse-checkout set --no-cone '/*' '!/Private/' 2>/dev/null
git -C "$Q" config core.hooksPath "$W/hooks"
git -C "$Q" config shadow.companionDir "$C"
pblob="$(git -C "$Q" rev-parse HEAD:Private/README.md)"
check '! GIT_NO_LAZY_FETCH=1 git -C "$Q" cat-file -e "$pblob" 2>/dev/null' "the Private blob is in the partial clone before the push"
check '[[ ! -e "$Q/Private" ]]' "Private/ is in the working tree"
put "$Q" "$A/partial.md" p; commit "$Q" partial
run git -C "$Q" push origin HEAD:master
check '[[ $RC -eq 0 ]]' "push from the partial clone should pass (rc=$RC)"
put "$Q" "$C/Other.md" bad; commit "$Q" bad
run git -C "$Q" push origin HEAD:master
check '[[ $RC -ne 0 ]] && has "Other.md is outside"' "a change outside from the partial clone should be refused"
GIT_NO_LAZY_FETCH=1 git -C "$Q" reset -q --hard HEAD~1
check '! GIT_NO_LAZY_FETCH=1 git -C "$Q" cat-file -e "$pblob" 2>/dev/null' "the Private blob was downloaded"

printf '%d scenarios, %d checks passed, %d failed\n' "$SCENARIOS" "$PASS" "$FAIL"
(( FAIL == 0 ))
