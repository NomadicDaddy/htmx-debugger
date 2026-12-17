# shellcheck shell=bash
# Counted scans for the leak guard, sourced by leak-guard.sh before anything else runs, and used by
# leak-guard-private.sh and leak-guard-decode.sh beside it (leak-guard-killed-scan-fails-closed).
#
# A scanner's exit status alone is not an answer. On Windows a process ended by taskkill exits 1, and
# one ended by other tools can exit 0, so a grep killed mid-scan read as "no match" (or, for a
# clearing check, as "matched"), and Git created a commit the guard never finished checking. So every
# scan whose answer is used runs twice on the same text, held in a variable and given to both passes
# as a here-string, with the same options: once for its lines, once as `grep -c`. The answer stands
# only when -c printed exactly one number, both exits agree with it (0 for a count above 0, 1 for 0),
# and the first pass printed that many lines. Anything else stops the commit and says the scan did
# not finish. Producers (git, awk, sed) run before a scan, each under its own `|| exit 1`, so a failed
# producer refuses before any grep runs, and an empty text only ever means nothing to scan.
#
# Every pass reads its text with -a. Git has already called the text text; without -a, grep calls a
# line of other bytes (Latin-1, say) binary and prints none of it, so that line was never scanned.
#
# smokestack owns this file and delivers it with `bun run shared-core:write`, beside leak-guard.sh.

# Stops the guard. Called in a $(…), it ends that subshell with 1, and each caller adds `|| exit 1`.
scan_refuse() {
	echo "x leak-guard: a scan did not finish ($1), so the staged content was not checked." >&2
	exit 1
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
	scan_n="$(grep -ac "$@" <<<"$text" 2>/dev/null)" || status=$?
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

# pick_in TEXT GREP-ARGS...: prints the lines of TEXT grep selects, exactly, once a count agrees.
# A grep error refuses with "grep failed", or returns 2 when SCAN_SOFT=1, for a caller that names
# the failure itself. With SCAN_PATTERNS set, each pass also reads it as a pattern list (-f), since a
# process substitution in the arguments could be read only once.
pick_in() {
	local text="$1" out status=0 count lines=0 counted=0
	shift
	if [ -n "${SCAN_PATTERNS:-}" ]; then
		out="$(grep -a "$@" -f <(printf '%s\n' "$SCAN_PATTERNS") <<<"$text" 2>/dev/null; s=$?; printf x; exit "$s")" || status=$?
	else
		out="$(grep -a "$@" <<<"$text" 2>/dev/null; s=$?; printf x; exit "$s")" || status=$?
	fi
	if [ "$status" -gt 1 ]; then
		[ -z "${SCAN_SOFT:-}" ] || return 2
		echo "x leak-guard: grep failed ($status), so the staged content was not checked." >&2
		exit 1
	fi
	case "$out" in *x) out="${out%x}" ;; *) scan_refuse 'grep printed no end marker' ;; esac
	if [ -n "${SCAN_PATTERNS:-}" ]; then
		count="$(grep -ac "$@" -f <(printf '%s\n' "$SCAN_PATTERNS") <<<"$text" 2>/dev/null)" || counted=$?
	else
		count="$(grep -ac "$@" <<<"$text" 2>/dev/null)" || counted=$?
	fi
	{ [ "$counted" = "$status" ] && scan_agrees "$status" "$count"; } || scan_refuse "grep exited $status, grep -c exited $counted with '$count'"
	if [ -n "$out" ]; then
		# Every selected line ends in a newline; the count of lines is read back the same proved way.
		scan_tally "${out%$'\n'}" '' || scan_refuse 'its lines could not be counted'
		lines="$scan_n"
	fi
	[ "$lines" = "$count" ] || scan_refuse "grep printed $lines line(s) for a count of $count"
	printf '%s' "$out"
}

# The marker pre-commit reads: a guard that exits 0 without writing it did not finish. Every clean
# end of leak-guard.sh goes through here, and nothing is written when no hook asked for it.
finish_clean() {
	if [ -n "${LEAK_GUARD_MARKER:-}" ]; then
		printf 'leak-guard: finished\n' >"$LEAK_GUARD_MARKER" || exit 1
	fi
	exit 0
}
