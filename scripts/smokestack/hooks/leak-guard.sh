#!/usr/bin/env bash
# Re-leak guard for the public repository (two tiers).
#
# Tier 1 (tracked, below): generic high-signal secret formats and home-directory path shapes.
# Nothing machine- or fleet-specific. Tier 2 (untracked): private literals loaded from
# LEAK_GUARD_PATTERNS, else the Windows user-level value of the same name, else
# $HOME/.config/leak-guard/patterns (extended regexes, one per line; blank lines and # comments
# ignored). Seeded by leak-guard-setup.sh beside it (runs via the `prepare` script). Tier 2 WARNS:
# each matching added line is reported as `leak-guard warning: <file>:<line>: internal reference:
# ...` with a count line, and the commit is not refused for it, because a private name is a
# judgement call (make it generic, or confirm the use), not a secret (leak-guard-private-tier-warns,
# Phillip via Steward #63083). A broken setup still fails closed: a configured file that is missing,
# empty, unreadable or holds a pattern grep cannot compile stops the commit unless
# LEAK_GUARD_ALLOW_NO_PRIVATE=1 is set for it; with nothing configured the guard says so and runs
# tier 1 only.
#
# Scans staged ADDITIONS only. A confirmed false positive is the user's call.
# Additions to this file itself are excluded, because it has to spell out the patterns it looks
# for; what keeps this one file honest is that every repository's copy is byte-checked against
# its owner. The hooks run this under whichever of /usr/bin/bash and /bin/bash exists, and on
# macOS that is bash 3.2, so nothing here may need a newer bash.
#
# smokestack owns this file and delivers it with `bun run shared-core:write`. Change it in
# smokestack; every repository that takes it holds a byte-identical copy. Keep it in step with
# scripts/smokestack/check-leak-guard.sh in a repository that takes it (scripts/check-leak-guard.sh
# here), which tests it.
set -euo pipefail
# A Git client can set these for the hooks it runs, and a repository's own dispatcher (such as
# simple-git-hooks) may call this guard without the delivered pre-commit (#80385, Roger #80605).
unset GIT_LITERAL_PATHSPECS GIT_GLOB_PATHSPECS GIT_NOGLOB_PATHSPECS GIT_ICASE_PATHSPECS

# Every scan is counted (pick, picks, scan_count in leak-guard-scan.sh beside this file): a grep
# killed mid-scan exits 0 or 1 like an answer, and only a count that agrees proves one. pick runs in
# this shell; in a $(…) a refusal ends only that subshell, so each such caller adds `|| exit 1`.
scan_module="$(dirname "$0")/leak-guard-scan.sh"
[ -f "$scan_module" ] || { echo "x leak-guard: $scan_module is missing, so nothing was checked." >&2; exit 1; }
# shellcheck source-path=SCRIPTDIR source=leak-guard-scan.sh disable=SC1091
. "$scan_module"

# What is scanned: everything staged but this file, whose path git gives (.githooks/ here,
# scripts/smokestack/hooks/ elsewhere). A copy git does not index is in no staged diff.
self_path="$(git ls-files --full-name -- "$0" 2>/dev/null || true)"
self_path="${self_path%%$'\n'*}"
scanned=(.)
[ -n "$self_path" ] && scanned+=(":(exclude)$self_path")
# Every "${name[@]}" in the guard's files either carries a `nonempty:` reason on its line or the line
# above, as scanned's do (it starts as (.) and is only appended to), or is written ${name[@]+...}.
# bash 3.2, which macOS ships, stops on an empty array expanded bare under set -u; the self-test
# refuses an expansion with neither (leak-guard-bash-3-2-empty-pattern-array).

# Tier 1c reads every staged name, third-party folders included: there is no exemption list for key
# files by name (design review #17104). nonempty: scanned starts as (.).
named=("${scanned[@]}")

# Third-party copies (Phillip, 2026-11-30): a file copied byte for byte from an upstream could only
# be fixed upstream, and scanning 41,225 such lines cost an hour on one commit. The list
# scripts/smokestack/leak-guard-third-party has `<folder> <manifest>` lines; a manifest has
# `<blob id><TAB><path under the folder>` lines. Both are read from HEAD, so a commit cannot exempt
# what it stages itself (Morticia #77544). A staged regular file in the folder skips the content tiers
# only when its exact staged blob is the one the manifest records for its path (Roger #77543); any
# other file, and every file when the manifest is missing or not such a list, is scanned, aloud. The
# list and every manifest are always scanned (Roger #77547); key names are checked everywhere
# (#17104). A line whose paths aren't plain (. _ @ + - letters and digits joined by /, no . or ..
# segment) or that names scripts/smokestack, .githooks or above refuses the commit, staged or in HEAD.
third_party_list=scripts/smokestack/leak-guard-third-party
plain_path() {
	picks "$1" -E '^[A-Za-z0-9._@+-]+(/[A-Za-z0-9._@+-]+)*$' || return 1
	if picks "$1" -E '(^|/)\.\.?(/|$)'; then return 1; fi
	case "$1" in scripts | scripts/smokestack | scripts/smokestack/* | .githooks | .githooks/*) return 1 ;; esac
}
# Prints the `<folder> <manifest>` pairs of the list at $1 (:path or HEAD:path), refusing a bad line.
list_pairs() {
	local entry folder manifest extra
	while IFS= read -r entry || [ -n "$entry" ]; do
		entry="${entry%$'\r'}"
		case "$entry" in '' | '#'*) continue ;; esac
		folder='' manifest='' extra=''
		read -r folder manifest extra <<<"$entry"
		if [ -z "$manifest" ] || [ -n "$extra" ] || ! plain_path "${folder%/}" || ! plain_path "$manifest"; then
			echo "x leak-guard: $third_party_list has a line that is not \`<folder> <manifest>\` of plain paths, so nothing was checked." >&2
			exit 1
		fi
		printf '%s %s\n' "${folder%/}" "$manifest"
	done < <(git show "$1" 2>/dev/null || true)
}
list_pairs ":$third_party_list" >/dev/null
pairs="$(list_pairs "HEAD:$third_party_list")" || exit 1
policy=$'\n'
while read -r _ manifest; do policy="$policy$manifest"$'\n'; done <<<"$pairs"
while read -r folder manifest; do
	[ -n "$folder" ] || continue
	staged_raw="$(git diff --cached --raw --no-abbrev --no-renames --diff-filter=ACMRT -- ":(literal)$folder")" ||
		{ echo "x leak-guard: git could not list the staged files in $folder." >&2; exit 1; }
	[ -n "$staged_raw" ] || continue
	listed="$(git show "HEAD:$manifest" 2>/dev/null || true)"
	listed="${listed//$'\r'/}"
	if [ -z "$listed" ] || picks "$listed" -vE -e '^$|^([0-9a-f]{40}|[0-9a-f]{64})'$'\t''[^'$'\t'']+$'; then
		echo "leak-guard: $manifest is missing or not a blob list, so $folder was scanned." >&2
		continue
	fi
	candidates='' read_n=0 rows=()
	scan_lines rows "$staged_raw"
	for raw_line in ${rows[@]+"${rows[@]}"}; do
		read_n=$((read_n + 1)) meta="${raw_line%%$'\t'*}" path="${raw_line#*$'\t'}"
		read -r _ new_mode _ new_blob _ <<<"$meta"
		case "$new_mode" in 100644 | 100755) candidates="$candidates$new_blob"$'\t'"${path#"$folder"/}"$'\n' ;; esac
	done
	scan_all raw "$read_n"
	SCAN_PATTERNS="$listed" pick matched "${candidates%$'\n'}" -Fx
	total="$read_n" verified=0 read_n=0
	# shellcheck disable=SC2154 # pick sets matched and scan_n; no row is blank, so scan_n counts
	scan_lines rows "$matched" "${candidates:+$scan_n}" # rows, but an empty text is tallied
	for line in ${rows[@]+"${rows[@]}"}; do
		read_n=$((read_n + 1))
		case "$policy" in *$'\n'"$folder/${line#*$'\t'}"$'\n'*) continue ;; esac
		scanned+=(":(exclude,literal)$folder/${line#*$'\t'}")
		verified=$((verified + 1))
	done
	scan_all matched "$read_n"
	if [ "$verified" -gt 0 ]; then
		echo "leak-guard: $verified staged file(s) in $folder match $manifest and were not scanned for content; their names were checked for key files." >&2
	fi
	if [ "$total" -gt "$verified" ]; then
		echo "leak-guard: $((total - verified)) staged file(s) in $folder do not match $manifest, so they were scanned." >&2
	fi
done <<<"$pairs"

# Tier 1c: key files by name. A binary or encrypted key (DER .key, PKCS#12/#8, PuTTY, a keystore, a
# wrapped PEM) has no header for the content scan. A bare .gpg or .pgp is refused, since nothing in
# it names what it wraps; .asc (mostly signatures) and .der (as often a public certificate) are not.
# A deletion is never refused. There is no exemption list (design review #17104).
key_name_pattern='\.(pem|key|p12|pfx|p8|ppk|jks|keystore)(\.(gpg|asc|pgp|age|enc))?$|\.(gpg|pgp)$'
# Prints each staged file whose last path segment is key-shaped, NUL-terminated; -z keeps a name
# with a newline, quotes or non-ASCII whole, and T counts a symlink that became a file.
key_named_files() {
	local file
	# A pipeline, not < <(…): under pipefail a failed listing fails this function, and its caller. The
	# loop cannot tell an unlistable index from an empty one, so the listing itself refuses.
	{
		# nonempty: named is a copy of scanned, which starts as (.).
		git diff --cached --name-only -z --diff-filter=ACMRT -- "${named[@]}" ||
			{ echo "x leak-guard: git could not list the staged files, so key file names were not checked." >&2; exit 1; }
	} | while IFS= read -r -d '' file; do
		if line_matches "${file##*/}" "$key_name_pattern"; then printf '%s\0' "$file" || exit 1; fi
	done
}
key_hits="$(key_named_files | tr '\0' '\n')" || exit 1

# The staged patch is read whole and its exit checked: piped, a failed one left the tiers nothing.
staged_patch() {
	# nonempty: scanned starts as (.).
	if ! git diff --cached --unified="$1" --no-color --no-textconv -- "${scanned[@]}"; then
		echo "x leak-guard: git could not produce the staged changes, so their content was not checked." >&2
		exit 1
	fi
}
# Headers run from `diff --git` to the first `@@` and are the only lines dropped: content starting ++
# reads `+++…`, and was dropped unscanned with them (Morticia, 7f2bc58). One patch, one context line.
hunks() { awk '/^diff --git /{h=1} h&&/^@@/{h=0} !h' || exit 1; }
patch="$(staged_patch 1)" || exit 1
patch_lines="$(printf '%s\n' "$patch" | hunks)" || exit 1
pick added "$patch_lines" -E '^\+'
# A file git calls binary adds no lines here: leak-guard-decode.sh, beside this one, reads it instead.
# nonempty: scanned starts as (.).
numstat="$(git diff --cached --numstat -- "${scanned[@]}")" || exit 1
decoded_pem='' pem_lines="$patch_lines"
case $'\n'"$numstat" in *$'\n-\t-\t'*)
	decoder="$(dirname "$0")/leak-guard-decode.sh"
	if [ ! -f "$decoder" ]; then
		echo "x leak-guard: binary files are staged and $decoder is missing, so they were not checked." >&2
		exit 1
	fi
	# With -x, ShellCheck follows the decoder through SCRIPTDIR; a plain run follows no sourced file.
	# shellcheck source-path=SCRIPTDIR source=leak-guard-decode.sh disable=SC1091
	. "$decoder"
	trap '[ -n "$decoded" ] && rm -rf "$decoded"' EXIT
	decode_staged_binaries
	# shellcheck disable=SC2154 # set by decode_staged_binaries in leak-guard-decode.sh
	added="$added$decoded_added"
	;;
esac
[ -n "$added$key_hits" ] || finish_clean

# Tier 1a: secret formats (case-insensitive like the rest of the scan).
secret_pattern='AKIA[0-9A-Z]{16}|xox[baprs]-[0-9A-Za-z-]{10,}|gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,}|\bsk-[A-Za-z0-9_-]{20,}'

# Tier 1a, PEM: the header alone is a legitimate constant (validators compare against it, docs show
# it, and a scaffolded project stages it in its first commit), so it says "a key goes here". The leak
# is the key material: base64 after the header on its line (a one-line JSON or .env value), or a
# whole added line of base64 (a pasted body). A placeholder like `\n...` matches neither. The header
# need not belong to this commit; the body is what leaks.
pem_header_pattern='-----BEGIN [A-Z ]*PRIVATE KEY-----'
pem_inline_pattern="${pem_header_pattern}.*[A-Za-z0-9+/]{20,}"
pem_body_pattern='^\+[A-Za-z0-9+/]{20,}={0,2}[[:space:]]*$'

# Tier 1b: home-directory paths. Case-SENSITIVE so lowercase route-style
# paths (/users/:id) don't trip it.
path_pattern='[A-Za-z]:[\\/]+Users[\\/]+[A-Za-z0-9._-]+|/Users/[A-Za-z0-9._-]+/|/home/[a-z0-9._-]+/'

# -e keeps the leading '-----BEGIN …' of the PEM patterns from being parsed as a grep option.
pick secret_hits "$added" -nEi -e "$secret_pattern"
pick path_hits "$added" -nE -e "$path_pattern"

# The PEM walk reads a diff with one line of context, not $added: a body pasted under a committed
# header (the likeliest leak) pairs an addition with a context line. pem_scan TEXT prints one per key.
pem_scan() {
	local pem_diff pem_header_lines pem_line_no pem_pair pem_header_line pem_next_line scan_out=''
	# Removed lines and "\ No newline" markers are not in the staged file, so the next line kept is
	# the one after the header there (Roger, 887d656). Only a header line and the line after it can
	# decide the rule, and a header line starts + or space, so with none in the text there is no walk.
	picks "$1" -Ei -e "^[+ ].*${pem_header_pattern}" || return 0
	pick pem_diff "$1" -vE '^(-|\\)'
	pick pem_header_lines "$pem_diff" -nEi -e "^[+ ].*${pem_header_pattern}"
	scan_cut "$pem_header_lines" -d: -f1
	for pem_line_no in $scan_out; do
		pem_pair="$(printf '%s\n' "$pem_diff" | sed -n "${pem_line_no},$((pem_line_no + 1))p")" || exit 1
		pem_header_line="${pem_pair%%$'\n'*}"
		pem_next_line=''
		case "$pem_pair" in *$'\n'*) pem_next_line="${pem_pair#*$'\n'}" ;; esac
		# Inline material counts only on an ADDED header. A committed header that already carries
		# key material is not what this commit is leaking, and reporting it would block every later
		# commit to that file with no way to clear it short of the bypass.
		if picks "$pem_header_line" -Ei -e "^\+.*${pem_inline_pattern}" ||
			picks "$pem_next_line" -E -e "$pem_body_pattern"; then
			printf 'key\n' || exit 1
		fi
	done
}
[ -z "$decoded_pem" ] || pem_lines="$(printf '%s\n' "$patch$decoded_pem" | hunks)" || exit 1
pem_hits="$(pem_scan "$pem_lines")" || exit 1

# Tier 2 lives in leak-guard-private.sh beside this file, sourced so it reads $added and sets
# local_hits. Missing, the private tier could not run, so the commit stops.
private_module="$(dirname "$0")/leak-guard-private.sh"
if [ ! -f "$private_module" ]; then
	echo "x leak-guard: $private_module is missing, so the private tier could not run." >&2
	exit 1
fi
# shellcheck source-path=SCRIPTDIR source=leak-guard-private.sh disable=SC1091
. "$private_module"

# Says which staged files hold matching additions and how many, for one class of pattern.
# It never prints a matching line: the guard has just refused that text, and echoing it would copy
# the secret into the terminal and into whatever log captures the hook's output. This runs only
# when something was found, so an ordinary commit does not pay for the per-file pass.
#
# File names are printed, because without one nobody can find the line. The guard inspects added
# lines and has never inspected names, so a file named after a secret or a private name is not
# refused for its name, and git prints that name in its own output regardless.
count_class() {
	local class="$1" file="$2" dir='' text
	# A decoded UTF-16 file is counted from what was decoded, since git's diff of it holds no lines.
	[ -n "${decoded:-}" ] && dir="$(decoded_dir_of "$file")"
	if [ "$class" = pem ]; then
		# The same walk that refused the commit, so a file is listed only if the rule fired in it.
		if [ -n "$dir" ]; then text="$(<"$dir/pem")"; else text="$(git diff --cached --unified=1 --no-color --no-textconv -- "$file" | hunks)"; fi || exit 1
		text="$(pem_scan "$text")" || exit 1
		scan_count "$text" .
		return
	fi
	if [ -n "$dir" ]; then text="$(<"$dir/added")"; else text="$(git diff --cached --unified=0 --no-color --no-textconv -- "$file" | hunks)" && pick text "$text" -E '^\+'; fi || exit 1
	case "$class" in
	secret) scan_count "$text" -Ei -e "$secret_pattern" ;;
	path) scan_count "$text" -E -e "$path_pattern" ;;
	esac
}
report_class() {
	local class="$1" label="$2" unit="$3" file count
	while IFS= read -r -d '' file; do
		count="$(count_class "$class" "$file")"
		if [ "${count:-0}" -gt 0 ]; then
			printf '  %s: %s %s, %s\n' "$file" "$count" "$unit" "$label" >&2
		fi
		# nonempty: scanned starts as (.).
	done < <(git diff --cached --name-only -z --diff-filter=ACMR -- "${scanned[@]}")
}

# Tier 2 warns and never refuses on its own (leak-guard-private-tier-warns).
[ -n "$local_hits" ] && warn_private
if [ -n "$secret_hits$pem_hits$path_hits$key_hits" ]; then
	echo "" >&2
	echo "x re-leak guard: staged changes contain forbidden private/secret patterns:" >&2
	if [ -n "$key_hits" ]; then
		# A name may hold control characters; shown raw they would drive the terminal.
		while IFS= read -r -d '' file; do
			printf '  %s: key file by name; unstage it and add it to .gitignore\n' \
				"$(printf '%s' "$file" | LC_ALL=C tr '\000-\037\177' '?')" >&2
		done < <(key_named_files)
	fi
	if [ -n "$secret_hits" ]; then report_class secret 'secret format' 'line(s)'; fi
	if [ -n "$pem_hits" ]; then report_class pem 'private key material' 'key(s)'; fi
	if [ -n "$path_hits" ]; then report_class path 'home-directory path' 'line(s)'; fi
	echo "" >&2
	echo "  The matching lines are not shown, so a refused secret is not copied into this output." >&2
	echo "  See them with: git diff --cached -- <file>" >&2
	echo "  Scrub these before committing. A confirmed false positive is the user's" >&2
	echo "  call to make, not a reason to skip the hook." >&2
	exit 1
fi
finish_clean
