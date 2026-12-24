# shellcheck shell=bash
# Counted scans for the leak guard, sourced by leak-guard.sh before anything else runs, and used by
# leak-guard-private.sh and leak-guard-decode.sh beside it
# (leak-guard-private-tier-warns criterion 14).
#
# A scanner's exit status alone is not an answer. On Windows a process ended by taskkill exits 1, and
# one ended by other tools can exit 0, so a grep killed mid-scan read as "no match" (or, for a
# clearing check, as "matched"), and Git created a commit the guard never finished checking. So every
# scan whose answer is used runs twice on the same text, held in a variable and fed to both passes
# through a pipe, with the same options: once for its lines, once as `grep -c`. The answer stands
# only when -c printed exactly one number, both exits agree with it (0 for a count above 0, 1 for 0),
# and the first pass printed that many lines. Anything else stops the commit and says the scan did
# not finish. Producers (git, awk, sed) run before a scan, each under its own `|| exit 1`, so a failed
# producer refuses before any grep runs, and an empty text only ever means nothing to scan.
#
# No text reaches a command as a here-string, since bash writes one whole before the reader starts,
# and on Git Bash one of about 64 KiB never returned (leak-guard-private-tier-warns criterion 11). A
# pipe's printf must exit 0, so a cut-short feed refuses, and no reader stops early (scan_args). A
# loop reads an array split in this shell (scan_lines), so nothing feeds it that could stop short.
#
# Every pass reads its text with -a. Git has already called the text text; without -a, grep calls a
# line of other bytes (Latin-1, say) binary and prints none of it, so that line was never scanned.
#
# smokestack owns this file and delivers it with `bun run shared-core:write`, beside leak-guard.sh.

# Stops the guard. Called in a $(…), it ends that subshell with 1 (or with $2), and each caller adds
# `|| exit 1`.
scan_refuse() {
	echo "x leak-guard: a scan did not finish ($1), so the staged content was not checked." >&2
	exit "${2:-1}"
}

# scan_args MANIFEST GREP-ARGS...: refuses, before any grep runs, an argument list outside the three
# forms the guard's callers use, so no flag that stops grep reading early (-q, -m, -l) reaches a pipe
# whose printf has to write all of its text. A: an optional mode bundle, then one pattern that is not
# an option. B: a bundle, then one or more `-e OPERAND` pairs, each operand data. C (MANIFEST=1,
# pick under SCAN_PATTERNS): a bundle alone, since the patterns come from -f.
scan_args() {
	local manifest="$1" bundle=0
	shift
	case "${1-}" in -E | -Ei | -nE | -nEi | -vE | -xEi | -Fx) bundle=1 && shift ;; esac
	if [ "$manifest" = 1 ]; then
		[ "$bundle" = 1 ] && [ "$#" = 0 ] && return 0
	elif [ "$bundle" = 1 ] && [ "${1-}" = -e ]; then
		while [ "$#" -ge 2 ] && [ "$1" = -e ]; do shift 2; done
		[ "$#" = 0 ] && return 0
	elif [ "$#" = 1 ]; then
		case "$1" in -*) ;; *) return 0 ;; esac
	fi
	echo "x leak-guard: a scan was given an option it does not take (${1-none}), so the staged content was not checked." >&2
	exit 1
}

# scan_feed TEXT PATTERNS GREP-ARGS...: grep -a over TEXT, read from a pipe, with PATTERNS as its -f
# list when set, returning grep's status. A printf that did not write all of TEXT refuses with 200,
# which no caller reads as an answer. For a $(…) only.
scan_feed() {
	local text="$1" patterns="$2" codes
	shift 2
	if [ -n "$patterns" ]; then
		printf '%s\n' "$text" | grep -a "$@" -f <(printf '%s\n' "$patterns") 2>/dev/null
	else
		printf '%s\n' "$text" | grep -a "$@" 2>/dev/null
	fi
	codes="${PIPESTATUS[0]} ${PIPESTATUS[1]}"
	[ "${codes%% *}" = 0 ] || scan_refuse "the staged text could not be fed to grep (printf ${codes%% *})" 200
	return "${codes#* }"
}

# True when grep's exit $1 and its printed count $2 agree: one number, 0 exactly when it exited 1.
scan_agrees() {
	[[ $2 =~ ^[0-9]+$ ]] || return 1
	{ [ "$1" = 0 ] && [ "$2" -gt 0 ]; } || { [ "$1" = 1 ] && [ "$2" = 0 ]; }
}

# scan_tally TEXT GREP-ARGS...: sets scan_n to how many lines of TEXT grep selects, proved by grep -c,
# in this shell (a fork costs tens of milliseconds under Git for Windows). Returns 2 when grep
# reported an error of its own (a pattern it cannot compile); an unproved count stops the guard.
scan_tally() {
	local text="$1" status=0
	shift
	scan_args 0 "$@"
	scan_n="$(scan_feed "$text" '' -c "$@")" || status=$?
	[ "$status" != 200 ] || exit 1
	[ "$status" -le 1 ] || return 2
	scan_agrees "$status" "$scan_n" || scan_refuse "grep -c exited $status without a count"
}

# scan_tally_file FILE GREP-ARGS...: scan_tally over a file, for text too large to hold in a variable.
# A file grep cannot read is its own error (2).
scan_tally_file() {
	local file="$1" status=0
	shift
	scan_n="$(grep -ac "$@" "$file" 2>/dev/null)" || status=$?
	[ "$status" -le 1 ] || return 2
	scan_agrees "$status" "$scan_n" || scan_refuse "grep -c exited $status without a count"
}

# scan_count TEXT GREP-ARGS...: scan_tally, printing the count.
scan_count() {
	scan_tally "$@" || return 2
	printf '%s\n' "$scan_n"
}

# scan_match TEXT GREP-ARGS...: 0 when grep selects a line of TEXT, 1 when it selects none, 2 when it
# reported an error of its own. Each answer is proved by a count; an unproved one stops the guard.
scan_match() {
	scan_tally "$@" || return 2
	[ "$scan_n" -gt 0 ]
}

# picks TEXT GREP-ARGS...: scan_match, where a grep error refuses (the guard's own patterns are
# constants, so an error means grep itself failed).
picks() {
	local status=0
	scan_match "$@" || status=$?
	[ "$status" -le 1 ] || { echo "x leak-guard: grep failed ($status), so the staged content was not checked." >&2; exit 1; }
	[ "$status" = 0 ]
}

# line_matches TEXT ERE: true when a line of TEXT matches ERE, ignoring case, judged line by line as
# grep -aiE judges it, in this shell. It starts no process, so there is no scan to be killed and no
# count to prove: it is for many short texts, one file name at a time, where a grep each would cost
# tens of milliseconds a name (505 names took 20 s).
line_matches() {
	local rest="$1" line had=0 found=1
	if shopt -q nocasematch; then had=1; fi
	shopt -s nocasematch
	while :; do
		line="${rest%%$'\n'*}"
		if [[ $line =~ $2 ]]; then
			found=0
			break
		fi
		[ "$line" != "$rest" ] || break
		rest="${rest#*$'\n'}"
	done
	[ "$had" = 1 ] || shopt -u nocasematch
	return "$found"
}

# scan_lines NAME TEXT [COUNT]: sets the array NAME to the non-empty lines of TEXT, split in this
# shell, and scan_expect to how many there are, proved by a counted scan (grep -c .: each loop's lines
# start in ASCII), or COUNT when pick has already proved it for a TEXT with no empty line. Spaces,
# tabs, backslashes and glob characters stay as they are. NAME is always one of the guard's own names.
scan_lines() {
	local had=0 name='^[a-z_]+$'
	[[ $1 =~ $name ]] || scan_refuse "scan_lines was given the name $1"
	if [ -n "${3-}" ]; then
		scan_expect="$3"
	else
		scan_tally "$2" . || scan_refuse 'its lines could not be counted'
		scan_expect="$scan_n"
	fi
	local IFS=$'\n'
	case $- in *f*) had=1 ;; esac
	set -f
	eval "$1=(\$2)" || { [ "$had" = 1 ] || set +f; scan_refuse 'its lines could not be split'; }
	[ "$had" = 1 ] || set +f
}

# scan_all WHAT N: refuses unless the loop over scan_lines's array consumed all scan_expect lines.
scan_all() {
	[ "$2" = "$scan_expect" ] || scan_refuse "the $1 loop read $2 of $scan_expect lines"
}

# scan_cut TEXT CUT-ARGS...: sets scan_out to cut's output over TEXT, fed through a pipe, with every
# line kept (a blank last one too), and scan_n to its line count. It refuses unless both commands
# exited 0 and cut printed one line for each line of TEXT.
scan_cut() {
	local text="$1" lines
	shift
	scan_out="$(printf '%s\n' "$text" | cut "$@"; c="${PIPESTATUS[0]} ${PIPESTATUS[1]}"; printf x; [ "$c" = '0 0' ])" ||
		scan_refuse 'cut was not given all of its text, or did not finish'
	case "$scan_out" in *x) scan_out="${scan_out%x}" ;; *) scan_refuse 'cut printed no end marker' ;; esac
	scan_out="${scan_out%$'\n'}"
	scan_tally "$text" '' || scan_refuse 'its lines could not be counted'
	lines="$scan_n"
	scan_tally "$scan_out" '' || scan_refuse 'its lines could not be counted'
	[ "$scan_n" = "$lines" ] || scan_refuse "cut printed $scan_n line(s) for $lines"
}

# pick NAME TEXT GREP-ARGS...: sets NAME to the lines of TEXT grep selects, as $(…) would hold them,
# and scan_n to how many, once a count agrees. It runs in the caller's shell, so the proved count is
# the caller's to reuse rather than scan again. The counted pass runs first, and a proved count of 0
# is the answer, as it is for picks: the text is not read a second time for lines it cannot hold.
# Every other outcome, refusal and message is pick_in's.
# A grep error refuses with "grep failed", or returns 2 when SCAN_SOFT=1, for a caller that names
# the failure itself. With SCAN_PATTERNS set, each pass also reads it as a pattern list (-f), since a
# process substitution in the arguments could be read only once. NAME is one of the guard's own.
pick() {
	local pick_var="$1" pick_text="$2" pick_out='' pick_status=0 pick_count pick_counted=0
	local pick_manifest=0 pick_names='^[a-z_]+$' pick_proved
	{ [[ $pick_var =~ $pick_names ]] && [[ $pick_var != pick_* && $pick_var != scan_* ]]; } ||
		scan_refuse "pick was given the name $pick_var"
	shift 2
	[ -z "${SCAN_PATTERNS:-}" ] || pick_manifest=1
	scan_args "$pick_manifest" "$@"
	pick_count="$(scan_feed "$pick_text" "${SCAN_PATTERNS:-}" -c "$@")" || pick_counted=$?
	[ "$pick_counted" != 200 ] || exit 1
	# Only a count whose exit agrees is an answer. Any other is judged after the lines pass, as
	# pick_in judged it: a grep error there is the grep failure, and otherwise the count refuses.
	pick_proved=0
	if [ "$pick_counted" -le 1 ] && scan_agrees "$pick_counted" "$pick_count"; then pick_proved=1; fi
	if [ "$pick_proved" = 0 ] || [ "$pick_count" -gt 0 ]; then
		pick_out="$(scan_feed "$pick_text" "${SCAN_PATTERNS:-}" "$@"; s=$?; printf x; exit "$s")" || pick_status=$?
		pick_answered "$pick_status" || return 2
		case "$pick_out" in *x) pick_out="${pick_out%x}" ;; *) scan_refuse 'grep printed no end marker' ;; esac
		{ [ "$pick_proved" = 1 ] && [ "$pick_status" = 0 ]; } ||
			scan_refuse "grep exited $pick_status, grep -c exited $pick_counted with '$pick_count'"
		# Every selected line ends in a newline; the count of lines is read back the same proved way.
		# Nothing printed is no line, never the one line an empty text feeds grep.
		scan_n=0
		if [ -n "$pick_out" ]; then
			scan_tally "${pick_out%$'\n'}" '' || scan_refuse 'its lines could not be counted'
		fi
		[ "$scan_n" = "$pick_count" ] || scan_refuse "grep printed $scan_n line(s) for a count of $pick_count"
		# As $(…) does. ${…%…} only where it matches: on a text it does not end, bash tries every
		# suffix, quadratic in the text (16,000 lines took 10 s).
		while [[ $pick_out == *$'\n' ]]; do pick_out="${pick_out%$'\n'}"; done
	fi
	scan_n="$pick_count"
	eval "$pick_var=\$pick_out"
}

# pick_answered STATUS: true when grep answered (0 or 1). It stops the guard on a feed that was cut
# short (200) or a grep error (above 1), or returns 1 for a grep error when SCAN_SOFT=1.
pick_answered() {
	[ "$1" != 200 ] || exit 1
	[ "$1" -gt 1 ] || return 0
	[ -z "${SCAN_SOFT:-}" ] || return 1
	echo "x leak-guard: grep failed ($1), so the staged content was not checked." >&2
	exit 1
}

# The marker pre-commit reads: a guard that exits 0 without writing it did not finish. Every clean
# end of leak-guard.sh goes through here, and nothing is written when no hook asked for it.
finish_clean() {
	if [ -n "${LEAK_GUARD_MARKER:-}" ]; then
		printf 'leak-guard: finished\n' >"$LEAK_GUARD_MARKER" || exit 1
	fi
	exit 0
}
