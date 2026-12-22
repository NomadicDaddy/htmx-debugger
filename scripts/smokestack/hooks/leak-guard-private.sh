#!/usr/bin/env bash
# Tier 2 of the re-leak guard: the private patterns from the user-level pattern file, and the
# warnings for staged lines that match them. Sourced by leak-guard.sh beside it, in that shell, so
# it reads the guard's $added, pick and decoded_dir_of and sets local_hits and pattern_args.
# smokestack owns this file and delivers it beside leak-guard.sh with `bun run shared-core:write`;
# change it in smokestack. Like that file it must run under bash 3.2.
# shellcheck shell=bash

# The pattern file is per-machine, not per-repo, so it names every private sibling — including
# whichever one is being committed to right now. A repository cannot leak its own identity to
# itself: the name is already its directory, its remote URL, and its package name, and it says it
# constantly in its own prose. Drop the patterns that fire on this repo's own name and keep the
# rest, so a private app still guards its siblings' names while being free to write its own.
# Without this the guard is unusable in a private app, which is why it was confined to the public
# repos before. A pattern that grep cannot compile is kept rather than dropped: fail closed.
#
# The environment wins, so a deliberate LEAK_GUARD_PATTERNS still points the hook anywhere. When it
# is unset, Windows is asked directly: a process launched from a parent that predates the user-level
# variable never inherits it, and on 2026-09-25 that left every agent session committing with tier 2
# off for hours.
patterns_file="${LEAK_GUARD_PATTERNS:-}"
if [ -z "$patterns_file" ] && command -v reg.exe >/dev/null 2>&1; then
	patterns_file="$(MSYS_NO_PATHCONV=1 reg.exe query 'HKCU\Environment' /v LEAK_GUARD_PATTERNS 2>/dev/null |
		tr -d '\r' | sed -nE 's/^[[:space:]]*LEAK_GUARD_PATTERNS[[:space:]]+REG_(EXPAND_)?SZ[[:space:]]+//p' || true)"
fi
# Configured: a pattern file was named or seeded. Neither (a scaffolded project) only warns, tier 1.
configured=0
[ -n "$patterns_file" ] && configured=1
patterns_file="${patterns_file:-$HOME/.config/leak-guard/patterns}"
[ -e "$patterns_file" ] && configured=1
# The repository's own name comes from a record smokestack's delivery wrote after verifying the
# checkout, never from a folder: nothing git keeps tells <checkout>/.git from git data stored as
# <name>/.git, so no folder can prove a name (Roger #81277, #81281, #81888; register row E25). The
# delivery checks that the target is the top level of its main checkout and that its common
# directory lies inside it, then records the name and that common directory in the repository's
# local config (lib/shared-core/self-record.ts). A name is cleared only when three things agree:
# that record, read with --local (the config every linked worktree shares, so a task-named worktree
# in applications.worktrees clears what its main checkout clears, Carl #79009); the common directory
# git resolves for this commit, which must be the recorded one (-ef: the same directory, whatever
# case a Windows path was typed in), so a moved or copied .git or a clone carrying the config fails;
# and the commit's tracked scripts/smokestack/leak-guard-self, read from the INDEX. Each is read
# exactly as git holds it and its form checked before anything is used (Roger #82249): one value per
# key on one line with no CR, and a declaration of the name and one line ending, nothing else.
# Anything else clears no name and says why in one line. A repository with neither record nor
# declaration has never been verified and stays quiet, as it did before a name was ever recorded.
self_unproven() { echo "leak-guard: this repository's own name is not cleared: $1" >&2; }
# One plain name, the shape the delivery writes (lib/shared-core/self-record.ts).
plain_name() { case "$1" in '' | [!a-z0-9]* | *[!a-z0-9._-]*) return 1 ;; esac; }
# A local config key's one value, untrimmed. Exit 1 when the key is absent, 2 when git fails, and 3
# when it holds anything but one value ending in one newline: a second value, even an empty one, a
# CR, or a newline inside it. The x keeps the newlines that command substitution would drop.
one_value() {
	local raw status=0
	raw="$(git config --local --get-all "$1" && printf x)" || status=$?
	[ "$status" = 0 ] || { [ "$status" = 1 ] && return 1; return 2; }
	raw="${raw%x}"
	case "$raw" in '' | *$'\r'* | *$'\n'*$'\n'* | *[!$'\n']) return 3 ;; esac
	printf '%s' "${raw%$'\n'}"
}
# The verified own name on stdout, or nothing (and at most one line on stderr saying why).
own_name() {
	local name dir entry blob size raw live name_status=0 dir_status=0
	name="$(one_value smokestack.leakGuardSelf)" || name_status=$?
	dir="$(one_value smokestack.leakGuardSelfCommonDir)" || dir_status=$?
	{ [ "$name_status" != 2 ] && [ "$dir_status" != 2 ]; } || { self_unproven 'git could not read its record'; return 0; }
	# The declaration's index entry: no line when it is absent, and a git failure is its own answer.
	entry="$(git ls-files --full-name -s -- ':(top)scripts/smokestack/leak-guard-self')" || { self_unproven 'git could not read its declaration'; return 0; }
	if [ -z "$entry" ]; then
		[ "$name_status$dir_status" = 11 ] || self_unproven 'the commit declares no name in scripts/smokestack/leak-guard-self'
		return 0
	fi
	[ "$name_status$dir_status" != 11 ] || { self_unproven "no verified record in this repository's local git config (smokestack's delivery writes it)"; return 0; }
	{ [ "$name_status" = 0 ] && plain_name "$name"; } || { self_unproven 'its record does not hold exactly one plain name'; return 0; }
	case "$dir_status:$dir" in 0:/* | 0:[A-Za-z]:/*) ;; *) self_unproven 'its record does not hold one absolute common directory'; return 0 ;; esac
	# Both paths are compared as directories, not strings (-ef): git prints C:/ and Git Bash /c/ for
	# one folder, and cd -P keeps whatever case a path was typed in (Morticia #82192).
	live="$(git rev-parse --path-format=absolute --git-common-dir)" || { self_unproven 'git could not resolve the common directory'; return 0; }
	{ [ -d "$dir" ] && [ "$dir" -ef "$live" ]; } || { self_unproven 'the recorded common directory is not this one (a moved or copied .git, or a clone)'; return 0; }
	# One regular file at stage 0 at exactly this path (the pathspec also matches a directory of that
	# name, so the path after the tab is compared too), its blob read whole: the name and one LF or
	# CRLF, nothing else (Roger #82285, Morticia #82287).
	case "$entry" in
	*$'\n'*) blob='' ;;
	100644' '*' 0'$'\t''scripts/smokestack/leak-guard-self') blob="${entry#100644 }" && blob="${blob%% *}" ;;
	*) blob='' ;;
	esac
	case "$blob" in '' | *[!0-9a-f]*) blob='' ;; esac
	[ -n "$blob" ] || { self_unproven 'scripts/smokestack/leak-guard-self is not one staged file'; return 0; }
	# Command substitution drops NUL bytes, so a NUL must be refused before the blob becomes a string:
	# its byte count with every NUL removed must still be its size.
	size="$(git cat-file -s "$blob")" || { self_unproven 'git could not read its declaration'; return 0; }
	[ "$(git cat-file blob "$blob" | tr -d '\000' | wc -c)" -eq "$size" ] || { self_unproven 'scripts/smokestack/leak-guard-self does not name the recorded repository'; return 0; }
	raw="$(git cat-file blob "$blob" && printf x)" || { self_unproven 'git could not read its declaration'; return 0; }
	raw="${raw%x}"
	{ [ "$raw" = "$name"$'\n' ] || [ "$raw" = "$name"$'\r\n' ]; } || { self_unproven 'scripts/smokestack/leak-guard-self does not name the recorded repository'; return 0; }
	printf '%s' "$name"
}
self_name="$(own_name)" || self_name=''
# A public site may advertise sibling products whose names are private everywhere else, and the
# self-name rule cannot express that. The tracked scripts/smokestack/leak-guard-publishes lists the
# names this repository is cleared to publish, one per line. It is read from the INDEX, so what
# governs a commit is what that commit's reviewer sees, not an unstaged local edit. A pattern is
# cleared only when it matches a listed name in full (-x), so one concatenated entry cannot clear
# two patterns. It clears tier 2 only; secret formats and home paths are never exempt, and each use
# is announced.
publishes="$({ git show :scripts/smokestack/leak-guard-publishes 2>/dev/null || true; } | tr -d '\r')" || exit 1
pick publishes "$publishes" -vE '^[[:space:]]*(#|$)'
local_hits=''
# A configured tier the guard cannot read is a guard that is off, and it used to say so in one stderr
# line above 'passed'. A configured file that is missing or unreadable (an account the file's ACL
# leaves out) now stops the commit. Committing without it is the user's call, made per commit.
tier2_off() {
	if [ "$configured" = 0 ]; then
		echo "leak-guard: $1 ($patterns_file); generic checks only" >&2
		return 0
	fi
	if [ "${LEAK_GUARD_ALLOW_NO_PRIVATE:-}" = 1 ]; then
		echo "leak-guard: $1 ($patterns_file); LEAK_GUARD_ALLOW_NO_PRIVATE=1, generic checks only" >&2
		return 0
	fi
	echo "x leak-guard: $1 ($patterns_file), so the private tier cannot run." >&2
	echo "  Point LEAK_GUARD_PATTERNS at a pattern file this account can read. Committing without" >&2
	echo "  it is the user's call, made for that commit with LEAK_GUARD_ALLOW_NO_PRIVATE=1." >&2
	exit 1
}
if [ ! -f "$patterns_file" ]; then
	tier2_off 'no local pattern file'
elif [ ! -r "$patterns_file" ]; then
	tier2_off 'local pattern file is not readable'
else
	# The file is read first and its failure checked here, because -r above is not reliable against
	# Windows ACLs; then its active lines are a counted scan of what was read.
	grep_status=0
	active="$(<"$patterns_file")" || grep_status=2
	[ "$grep_status" != 0 ] || pick active "$active" -vE '^[[:space:]]*(#|$)'
	# Each way the tier turns off ends here. tier2_off returns when the commit may go on without it
	# (a scaffolded project, or LEAK_GUARD_ALLOW_NO_PRIVATE=1), and then no pattern work runs at all:
	# it used to fall through to the greps below with no pattern, which bash 3.2 (macOS) stops on as
	# an unbound array under set -u (leak-guard-bash-3-2-empty-pattern-array, starsync CI).
	if [ "$grep_status" -gt 1 ]; then
		tier2_off 'local pattern file could not be read'
	elif [ -z "$active" ]; then
		# A file with no active line is a tier that is off, as surely as a missing file, and it used to
		# skip the private tier without a word. Patterns this repository's own name or its publishes
		# list clear are another matter: those are legitimate, and only announced below.
		tier2_off 'local pattern file holds no pattern'
	else
		# The filter runs in this shell, on a here-string, and keeps each pattern as a grep -e argument,
		# so no failed printf or subshell can drop one; only a match (status 0) clears a pattern. One
		# grep of all settles the usual case, none cleared (exit 1); any other answer walks them one at
		# a time.
		read_patterns="$active" active='' pattern_args=() cleared=0
		while IFS= read -r pattern; do
			if [ -n "$pattern" ]; then active="$active$pattern"$'\n' && pattern_args+=(-e "$pattern"); fi
		done <<<"$read_patterns"
		# No own name clears nothing, even for a pattern that matches an empty line.
		# nonempty: read_patterns holds at least one active line here, so pattern_args has its -e pair.
		{ [ -n "$self_name" ] && scan_match "$self_name" -Ei "${pattern_args[@]}"; } || cleared=$?
		# nonempty: the same pattern_args as the line above.
		if [ "$cleared" = 1 ] && [ -n "$publishes" ]; then cleared=0; scan_match "$publishes" -xEi "${pattern_args[@]}" || cleared=$?; fi
		[ "$cleared" = 1 ] || { active='' pattern_args=(); while IFS= read -r pattern; do
			[ -z "$pattern" ] && continue
			cleared=0; { [ -n "$self_name" ] && scan_match "$self_name" -Ei -e "$pattern"; } || cleared=$?
			[ "$cleared" = 0 ] && continue
			cleared=0; [ -n "$publishes" ] && scan_match "$publishes" -xEi -e "$pattern" || cleared=$?
			[ "$cleared" = 0 ] && echo "leak-guard: a private pattern is cleared for this repo by its leak-guard-publishes" >&2 && continue
			active="$active$pattern"$'\n' && pattern_args+=(-e "$pattern")
		done <<<"$read_patterns"; }
		[ -n "$active" ] || echo "leak-guard: every private pattern is cleared for this repository (its own name or its leak-guard-publishes)" >&2
		if [ -n "$active" ]; then
			# grep exits 1 for no match and 2 when it cannot use a pattern; a pattern it cannot compile
			# is kept above so that it stops the commit here, rather than the private tier going
			# silently off. The staged text without its diff markers, the text private_lines numbers
			# too, so a line-anchored pattern selects the same lines in both passes (Roger #63408).
			# One sed pass drops each line's leading +, in time linear in the text: one bash substitution
			# over all of it held a 1.6 MB commit for over an hour in a hook's UTF-8 locale (Hugo #83689).
			# Every line sed sees ends in a newline, as BSD sed needs; the x keeps the ones $(…) drops.
			grep_status=0 off=''
			# shellcheck disable=SC2154 # added is set by leak-guard.sh before it sources this file
			added_text="$(printf '%s\n' "$added" | sed 's/^+//' && printf x)" ||
				off='the staged text could not be prepared for the private patterns'
			added_text="${added_text%$'\n'x}"
			# Counted: 2 is grep's own error (a bad pattern); any other is a scan that did not finish.
			# nonempty: active is non-empty here, and each of its lines added its -e pair alongside.
			[ -n "$off" ] || { SCAN_SOFT=1 pick local_hits "$added_text" -nEi "${pattern_args[@]}" && local_hits_n="$scan_n"; } || grep_status=$?
			case "$grep_status" in 0) ;; 2) off='a private pattern is not a valid expression, so none could be applied' ;; *) exit 1 ;; esac
			if [ -n "$off" ]; then
				# shellcheck disable=SC2034 # local_hits is read by leak-guard.sh after this file returns
				local_hits=''
				tier2_off "$off"
			fi
		fi
	fi
fi

# "<section>\t<new-file line>\t<text>" for each added line of a patch. A section is one file's diff,
# counted from 1 at each `diff --git`, whose header runs to the first `@@` as hunks() reads it; a
# decoded diff, headers already gone, is all section 0. Removed lines and "\ No newline" markers are
# not in the new file, so they move no line number, and context lines do.
numbered_additions() {
	awk '/^diff --git /{ s++; h=1; next } h && !/^@@/ { next } /^@@ /{ h=0; split($3, n, ","); line = substr(n[1], 2) + 0; next } /^\+/{ printf "%d\t%d\t%s\n", s, line, substr($0, 2); line++; next } /^ /{ line++ }' || exit 1
}

# "<section> <line>" for each row whose text matches a private pattern, once however many patterns
# it matches, in row order. The text column alone is matched, so a number never is. Each step checks
# its own exits (a failure before grep once left it no input, read as no match). One awk pass picks
# the rows, linear in rows plus matches (a bash loop took hours on 505 files, Carl #78806, #79009).
private_hits() {
	local rows="$1" text rows_n matched status=0 scan_out='' scan_n=''
	[ -n "$rows" ] || return 0
	scan_cut "$rows" -f3- && text="$scan_out" rows_n="$scan_n"
	# local_hits scanned this very text with these patterns (nothing decoded): take its proved lines.
	if [[ "$text" == "$added_text" ]]; then matched="$local_hits" scan_n="$local_hits_n"
	else SCAN_SOFT=1 pick matched "$text" -nEi "${pattern_args[@]}" || status=$?; fi # nonempty: only from warn_private, after local_hits matched
	[ "$status" = 0 ] || { echo "x leak-guard: a private pattern could not be applied, so the staged content was not checked." >&2; exit 1; }
	[ -n "$matched" ] || return 0
	# awk reads grep's matched lines ("<row>:…", never blank), one blank line, then the rows. At its
	# end it fails unless it read every row (3) and printed each wanted row once (4).
	printf '%s\n\n%s\n' "$matched" "$rows" | awk -F'\t' -v rows_expected="$rows_n" -v want_expected="$scan_n" 'part == 0 { if ($0 == "") { part = 1; next } sub(/:.*/, ""); if (!($0 in want)) wanted++; want[$0]; next }
		(++row in want) { print $1, $2; printed++ }
		END { if (row != rows_expected) exit 3; if (wanted != want_expected || printed != wanted) exit 4 }'
	[ "${PIPESTATUS[0]} ${PIPESTATUS[1]}" = '0 0' ] || scan_refuse 'the private rows could not be matched'
}

# One warning per matching line, with its file (control characters shown as ?) and new-file line,
# then the count. Never the pattern or the matched text. The fixed prefix is what a replay counts.
# The lines come from the staged patch tier 1 reads, so a rename or type change is judged by what
# it changed (Morticia M-1, L-1), and the match and its line come from one text (Roger #63408).
# git lists the patch's files in the same order with --name-status -z: each record is one section,
# a type change (T) two (its deletion, then its addition), and a rename or copy carries two names,
# warned by the new one. Names stay NUL-delimited, so a name holding a newline is still one file.
# A pipeline, not < <(…): under pipefail a failed listing, or an exit inside the loop, fails the
# group. The guard calls this on the right of &&, where errexit is off, so every step checks its
# own status, and a section or warning count that disagrees with what was matched refuses.
# Linear in files plus matches: the hits come in patch order, so in ascending section order, and one
# cursor walks them as git lists the files. No file reads the whole list, and no name starts a process.
warn_private() {
	local rows hits sections
	# shellcheck disable=SC2154 # patch is set by leak-guard.sh before it sources this file
	rows="$(printf '%s\n' "$patch" | numbered_additions)" || exit 1
	hits="$(private_hits "$rows")" || exit 1
	sections="$(printf '%s\n' "$patch" | awk '/^diff --git /{ s++ } END { print s + 0 }')" || exit 1
	# shellcheck disable=SC2154 # scanned is set by leak-guard.sh, nonempty: it starts as (.)
	git diff --cached --name-status -z -- "${scanned[@]}" | {
		local status name first last section=0 dir own safe total=0 expected=0 hit at=0 count=0 control
		local had_lc_all=0 caller_lc_all='' own_n
		local -a hit_sec hit_line exp_rows hit_rows own_rows
		# Every control character, listed one by one rather than as a range a locale could reorder, so a
		# name is made safe in this shell: each control byte shows as ?, as LC_ALL=C tr did.
		control="[$(printf '\001\002\003\004\005\006\007\010\011\012\013\014\015\016\017\020\021\022\023\024\025\026\027\030\031\032\033\034\035\036\037\177')]" || exit 1
		[ -z "${LC_ALL+set}" ] || had_lc_all=1 caller_lc_all="$LC_ALL"
		# The name made safe byte by byte, as LC_ALL=C tr did: the substitution alone runs under C, so
		# an invalid UTF-8 byte beside a control byte is read the same in every locale, and the
		# caller's LC_ALL, set or not, is put back before anything else runs (Roger #79096).
		safe_name() {
			LC_ALL=C
			safe="${name//$control/?}"
			if [ "$had_lc_all" = 1 ]; then LC_ALL="$caller_lc_all"; else unset LC_ALL; fi
		}
		# One warning for the current file at line $1, its safe name worked out at its first warning.
		warn_at() {
			[ -n "$safe" ] || safe_name
			printf 'leak-guard warning: %s:%s: internal reference: make it generic, or confirm the use is appropriate\n' "$safe" "$1" >&2 || exit 1
			total=$((total + 1))
		}
		scan_lines exp_rows "$local_hits" "$local_hits_n"
		for _ in ${exp_rows[@]+"${exp_rows[@]}"}; do expected=$((expected + 1)); done; scan_all expected "$expected"
		# Read once into two arrays. A hit no file claims is never warned on, so the check below refuses.
		scan_lines hit_rows "$hits"
		for hit in ${hit_rows[@]+"${hit_rows[@]}"}; do
			hit_sec[count]="${hit%% *}" hit_line[count]="${hit#* }" count=$((count + 1))
		done; scan_all hits "$count"
		while IFS= read -r -d '' status; do
			case "$status" in
			R* | C*) { IFS= read -r -d '' name && IFS= read -r -d '' name; } || exit 1 ;;
			*) IFS= read -r -d '' name || exit 1 ;;
			esac
			first=$((section + 1)) section=$((section + 1)) dir='' safe=''
			[ "$status" = T ] && section=$((section + 1))
			last=$section
			while [ "$at" -lt "$count" ] && [ "${hit_sec[at]}" -lt "$first" ]; do at=$((at + 1)); done
			# A decoded UTF-16 file adds no line to the patch; its own decoded diff, all section 0, is read.
			[ -n "${decoded:-}" ] && dir="$(decoded_dir_of "$name")"
			if [ -n "$dir" ]; then
				own="$(numbered_additions <"$dir/u0")" || exit 1
				own="$(private_hits "$own")" || exit 1
				scan_lines own_rows "$own" && own_n=0
				for hit in ${own_rows[@]+"${own_rows[@]}"}; do own_n=$((own_n + 1)); [ "${hit%% *}" != 0 ] || warn_at "${hit#* }"; done; scan_all decoded "$own_n"
				continue
			fi
			while [ "$at" -lt "$count" ] && [ "${hit_sec[at]}" -le "$last" ]; do
				warn_at "${hit_line[at]}"
				at=$((at + 1))
			done
		done
		printf 'leak-guard warning: %d internal reference(s)\n' "$total" >&2 || exit 1
		[ "$section" = "$sections" ] || { echo "x leak-guard: git listed $section staged file(s) but the patch holds $sections, so warnings could not be placed." >&2; exit 1; }
		[ "$total" = "$expected" ] || { echo "x leak-guard: $expected private match(es) but $total warning(s), so a match was not placed at its line." >&2; exit 1; }
	} || exit 1
}
