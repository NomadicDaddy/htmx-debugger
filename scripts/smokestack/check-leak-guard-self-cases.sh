# Cases 10a-10l: the repository's own name is cleared only through a verified record (register row
# E25, leak-guard-own-name-comes-from-a-verified-record). Sourced by check-leak-guard.sh in its main
# lane after case 10, in that shell: it uses make_repo, link_worktree, record_self, run_guard,
# passed_quietly, passed_warning and fail from check-leak-guard-setup.sh. Every case runs from a main
# checkout and from a task-named linked worktree of it, the fleet's applications.worktrees layout,
# and the folders are named so that no folder could lend the name.
#
# smokestack owns this file and delivers it with `bun run shared-core:write`. Change it in
# smokestack; every repository that takes it holds a byte-identical copy.
#
# SC2154 is off for this file only, as in check-leak-guard-cases.sh: the variables it reads
# unassigned (guard, guard_repo, synthetic, tmp) are set by check-leak-guard.sh before it sources it.
# shellcheck shell=bash disable=SC2154

# Sourced only. Run alone, guard_repo and tmp are empty, so every path below would name a folder at
# the root and every git -C would act on the checkout it was started from. It stops here, before any
# git call, unless check-leak-guard.sh has set both.
: "${guard_repo:?is unset: check-leak-guard-self-cases.sh is sourced by check-leak-guard.sh only}" \
	"${tmp:?is unset: check-leak-guard-self-cases.sh is sourced by check-leak-guard.sh only}"

# Whether the last run said, in its one line, that the own name was not cleared because of $1.
unproven_for() { grep -q "own name is not cleared: .*$1" "$tmp/stderr"; }
# Whether the last run said nothing about the own name: an unverified repository stays quiet.
no_self_line() { ! grep -q 'own name is not cleared' "$tmp/stderr"; }
# Whether the run that exited $1 passed with the staged line warned on, and said its name was not
# cleared because of $2.
warned_unproven() { passed_warning "$1" staged.txt:1 && unproven_for "$2"; }
# The main checkout $tmp/$1 and a linked worktree of it at $tmp/tasks/$1/task, one per line.
layouts() { link_worktree "$1" "tasks/$1/task" && printf '%s\n%s\n' "$tmp/$1" "$tmp/tasks/$1/task"; }
own='mentions zzz-synthetic-app somewhere'

# 10a. A verified record and a matching declaration clear the name in both layouts, and a sibling's
# name is still warned on (Carl #79009's task-named worktree keeps the clearing).
both="$(layouts zzz-synthetic-app)" || fail 'case 10a setup failed'
while IFS= read -r guard_repo; do
	passed_quietly "$(run_guard "$tmp/patterns-pair" "$own")" || fail "a verified record did not clear its name ($guard_repo)"
	passed_warning "$(run_guard "$tmp/patterns-pair" 'mentions zzz-sibling-app somewhere')" staged.txt:1 || fail "a verified record cleared a sibling's name ($guard_repo)"
done <<<"$both"

# 10b. No folder lends a name: a worktree folder, a main checkout and separate git data stored as
# <name>/.git, each named for the pattern with no record, are warned on, and say nothing about it.
link_worktree repo wt/zzz-synthetic-app || fail 'case 10b setup failed'
{ make_repo own/zzz-synthetic-app && link_worktree own/zzz-synthetic-app wt/own/task; } || fail 'case 10b setup failed'
{ mkdir -p "$tmp/storage/zzz-synthetic-app" && make_repo sep-checkout --separate-git-dir "$tmp/storage/zzz-synthetic-app/.git" && link_worktree sep-checkout wt/sep/task; } || fail 'case 10b setup failed'
for guard_repo in "$tmp/wt/zzz-synthetic-app" "$tmp/own/zzz-synthetic-app" "$tmp/wt/own/task" "$tmp/sep-checkout" "$tmp/wt/sep/task"; do
	passed_warning "$(run_guard "$synthetic" "$own")" staged.txt:1 || fail "a folder lent its name ($guard_repo)"
	no_self_line || fail "an unrecorded repository spoke about its name ($guard_repo)"
done

# 10c. The separate-storage layout clears only through a record of its own common directory; the
# delivery never writes one there (self-record.ts verifySelf), but the guard judges the record.
# Linked after the record, so its index holds the declaration the record's commit added.
{ record_self sep-checkout zzz-synthetic-app && link_worktree sep-checkout wt/sep/recorded; } || fail 'case 10c setup failed'
for guard_repo in "$tmp/sep-checkout" "$tmp/wt/sep/recorded"; do
	passed_quietly "$(run_guard "$synthetic" "$own")" || fail "a record of separate storage did not clear its name ($guard_repo)"
done

# 10k. One directory recorded in another spelling still clears it, from a linked worktree too: the
# shell's resolved form (on Windows /tmp/... or /c/..., where git writes C:/...) and, where the path
# has a drive letter, that letter in the other case (Morticia #82192).
{ make_repo spelled && record_self spelled zzz-synthetic-app; } || fail 'case 10k setup failed'
both="$(layouts spelled)" || fail 'case 10k setup failed'
common="$(git -C "$tmp/spelled" rev-parse --path-format=absolute --git-common-dir)" || fail 'case 10k setup failed'
spellings="$(cd "$common" && pwd -P)" || fail 'case 10k setup failed'
case "$common" in [A-Z]:/*) spellings="$spellings"$'\n'"$(printf '%s' "${common%%:*}" | tr '[:upper:]' '[:lower:]'):${common#*:}" ;; esac
while IFS= read -r spelling; do
	# Stored as spelled: Git Bash would otherwise turn a /tmp/ argument into C:/ for git.exe.
	(cd "$tmp/spelled" && MSYS_NO_PATHCONV=1 git config --local --replace-all smokestack.leakGuardSelfCommonDir "$spelling") || fail 'case 10k setup failed'
	[ "$(git -C "$tmp/spelled" config --local --get smokestack.leakGuardSelfCommonDir)" = "$spelling" ] || fail "case 10k could not store the spelling $spelling"
	while IFS= read -r guard_repo; do
		passed_quietly "$(run_guard "$synthetic" "$own")" || fail "the record spelled $spelling did not clear its name ($guard_repo)"
	done <<<"$both"
done <<<"$spellings"

# 10d-10j. Each way the three can disagree clears nothing and says why in one line.
# 10d. A record with no declaration in the commit.
make_repo no-declaration || fail 'case 10d setup failed'
{ git -C "$tmp/no-declaration" config --local smokestack.leakGuardSelf zzz-synthetic-app && git -C "$tmp/no-declaration" config --local smokestack.leakGuardSelfCommonDir "$(git -C "$tmp/no-declaration" rev-parse --path-format=absolute --git-common-dir)"; } || fail 'case 10d setup failed'
both="$(layouts no-declaration)" || fail 'case 10d setup failed'
while IFS= read -r guard_repo; do
	warned_unproven "$(run_guard "$synthetic" "$own")" 'declares no name' || fail "a record with no declaration cleared its name ($guard_repo)"
done <<<"$both"

# 10e. A declaration staged to another name.
{ make_repo edited && record_self edited zzz-synthetic-app; } || fail 'case 10e setup failed'
both="$(layouts edited)" || fail 'case 10e setup failed'
while IFS= read -r guard_repo; do
	{ printf '%s\n' zzz-sibling-app >"$guard_repo/scripts/smokestack/leak-guard-self" && git -C "$guard_repo" add scripts/smokestack/leak-guard-self; } || fail 'case 10e setup failed'
	warned_unproven "$(run_guard "$synthetic" "$own")" 'does not name the recorded repository' || fail "an edited declaration cleared a name ($guard_repo)"
done <<<"$both"

# 10f. A record naming two repositories.
{ make_repo multi && record_self multi zzz-synthetic-app && git -C "$tmp/multi" config --local --add smokestack.leakGuardSelf zzz-sibling-app; } || fail 'case 10f setup failed'
both="$(layouts multi)" || fail 'case 10f setup failed'
while IFS= read -r guard_repo; do
	warned_unproven "$(run_guard "$synthetic" "$own")" 'exactly one plain name' || fail "a two-name record cleared a name ($guard_repo)"
done <<<"$both"

# 10g. A copied repository, its .git and config with it: the record names the original's common
# directory, which is not the copy's.
{ make_repo original && record_self original zzz-synthetic-app && cp -R "$tmp/original" "$tmp/copied"; } || fail 'case 10g setup failed'
both="$(layouts copied)" || fail 'case 10g setup failed'
while IFS= read -r guard_repo; do
	warned_unproven "$(run_guard "$synthetic" "$own")" 'is not this one' || fail "a copied .git cleared its name ($guard_repo)"
done <<<"$both"

# 10h. A clone: the declaration is tracked and came along, the record did not.
{ git clone -q "$tmp/zzz-synthetic-app" "$tmp/cloned" 2>/dev/null && own_scratch_repo "$tmp/cloned" && git -C "$tmp/cloned" config core.hooksPath "$tmp/no-hooks" && copy_guard "$tmp/cloned"; } || fail 'case 10h setup failed'
both="$(layouts cloned)" || fail 'case 10h setup failed'
while IFS= read -r guard_repo; do
	warned_unproven "$(run_guard "$synthetic" "$own")" 'no verified record' || fail "a clone cleared its name ($guard_repo)"
done <<<"$both"

# 10i. A relative common directory, and a name that is not plain.
{ make_repo relative && record_self relative zzz-synthetic-app && git -C "$tmp/relative" config --local --replace-all smokestack.leakGuardSelfCommonDir .git; } || fail 'case 10i setup failed'
{ make_repo shouted && record_self shouted Zzz-Synthetic-App; } || fail 'case 10i setup failed'
both="$(layouts relative)" || fail 'case 10i setup failed'
while IFS= read -r guard_repo; do
	warned_unproven "$(run_guard "$synthetic" "$own")" 'one absolute common directory' || fail "a relative common directory cleared a name ($guard_repo)"
done <<<"$both"
both="$(layouts shouted)" || fail 'case 10i setup failed'
while IFS= read -r guard_repo; do
	warned_unproven "$(run_guard "$synthetic" "$own")" 'exactly one plain name' || fail "a name that is not plain cleared a name ($guard_repo)"
done <<<"$both"

# 10j. git failing to read the record, then the declaration's index entry: a git that fails only on
# the call whose arguments contain FAIL_ON.
mkdir -p "$tmp/failing-git" || fail 'case 10j setup failed'
# shellcheck disable=SC2016 # single-quoted on purpose: the fake git expands $* and $FAIL_ON itself
printf '#!/usr/bin/env bash\ncase "$*" in *"$FAIL_ON"*) exit 3 ;; esac\nexec %q "$@"\n' "$(command -v git)" >"$tmp/failing-git/git" || fail 'case 10j setup failed'
chmod +x "$tmp/failing-git/git" || fail 'case 10j setup failed'
for failing in 'smokestack.leakGuardSelf|could not read its record' 'ls-files --full-name -s -- :(top)scripts/smokestack/leak-guard-self|could not read its declaration'; do
	for guard_repo in "$tmp/zzz-synthetic-app" "$tmp/tasks/zzz-synthetic-app/task"; do
		{ printf '%s\n' "$own" >"$guard_repo/staged.txt" && git -C "$guard_repo" add staged.txt; } || fail 'case 10j setup failed'
		code=0
		(cd "$guard_repo" && FAIL_ON="${failing%%|*}" PATH="$tmp/failing-git:$PATH" LEAK_GUARD_PATTERNS="$synthetic" bash "$guard") 2>"$tmp/stderr" || code=$?
		warned_unproven "$code" "${failing#*|}" || fail "a git error (${failing%%|*}) cleared a name ($guard_repo)"
	done
done

# 10l. The record's form is checked as git holds it, before anything trims it (Roger #82249): an
# empty second value, a CR in the name, an empty second common directory, a declaration with a line
# after the name, one with a NUL byte, and a directory of the declaration's name holding a correct
# file each clear nothing (Roger #82285, Morticia #82287); a declaration ending in CRLF still clears.
{ make_repo empty-extra && record_self empty-extra zzz-synthetic-app && git -C "$tmp/empty-extra" config --local --add smokestack.leakGuardSelf ''; } || fail 'case 10l setup failed'
{ make_repo cr-name && record_self cr-name zzz-synthetic-app && git -C "$tmp/cr-name" config --local --replace-all smokestack.leakGuardSelf "zzz-synthetic-app"$'\r'; } || fail 'case 10l setup failed'
{ make_repo dir-extra && record_self dir-extra zzz-synthetic-app && git -C "$tmp/dir-extra" config --local --add smokestack.leakGuardSelfCommonDir ''; } || fail 'case 10l setup failed'
for malformed in 'empty-extra|exactly one plain name' 'cr-name|exactly one plain name' 'dir-extra|one absolute common directory'; do
	both="$(layouts "${malformed%%|*}")" || fail 'case 10l setup failed'
	while IFS= read -r guard_repo; do
		warned_unproven "$(run_guard "$synthetic" "$own")" "${malformed#*|}" || fail "a malformed record (${malformed%%|*}) cleared a name ($guard_repo)"
	done <<<"$both"
done
{ make_repo declared-form && record_self declared-form zzz-synthetic-app; } || fail 'case 10l setup failed'
both="$(layouts declared-form)" || fail 'case 10l setup failed'
while IFS= read -r guard_repo; do
	{ printf 'zzz-synthetic-app\n\n' >"$guard_repo/scripts/smokestack/leak-guard-self" && git -C "$guard_repo" add scripts/smokestack/leak-guard-self; } || fail 'case 10l setup failed'
	warned_unproven "$(run_guard "$synthetic" "$own")" 'does not name the recorded repository' || fail "a declaration with a second line cleared a name ($guard_repo)"
	{ printf 'zzz-synthetic-app\000\n' >"$guard_repo/scripts/smokestack/leak-guard-self" && git -C "$guard_repo" add scripts/smokestack/leak-guard-self; } || fail 'case 10l setup failed'
	[ "$(git -C "$guard_repo" cat-file -s :scripts/smokestack/leak-guard-self)" = 19 ] || fail 'case 10l could not stage a NUL byte'
	warned_unproven "$(run_guard "$synthetic" "$own")" 'does not name the recorded repository' || fail "a declaration with a NUL byte cleared a name ($guard_repo)"
	{ printf 'zzz-synthetic-app\r\n' >"$guard_repo/scripts/smokestack/leak-guard-self" && git -C "$guard_repo" -c core.autocrlf=false add scripts/smokestack/leak-guard-self; } || fail 'case 10l setup failed'
	passed_quietly "$(run_guard "$synthetic" "$own")" || fail "a declaration ending in CRLF did not clear its name ($guard_repo)"
	# A directory of the declaration's name, holding the name in a file the pathspec also matches.
	declared_dir="$guard_repo/scripts/smokestack/leak-guard-self"
	{ git -C "$guard_repo" rm -q --cached scripts/smokestack/leak-guard-self && rm -f "$declared_dir" && mkdir "$declared_dir" && printf 'zzz-synthetic-app\n' >"$declared_dir/x" && git -C "$guard_repo" add scripts/smokestack/leak-guard-self/x; } || fail 'case 10l setup failed'
	warned_unproven "$(run_guard "$synthetic" "$own")" 'is not one staged file' || fail "a directory named leak-guard-self cleared a name ($guard_repo)"
done <<<"$both"
guard_repo="$tmp/repo"
