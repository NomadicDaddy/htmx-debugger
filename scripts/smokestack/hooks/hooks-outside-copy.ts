/**
 * The verified copy behind hooks-outside-tree.ts: git read in isolation, the set a source branch's
 * lock records, and the generation folder that holds it.
 *
 * Every git call drops the repository variables git names (`git rev-parse --local-env-vars`:
 * GIT_DIR, GIT_WORK_TREE, GIT_CONFIG_PARAMETERS and the rest), so `git -C <root>` answers for that
 * clone even when this runs from inside another repository's hook (Roger #85323, as
 * lib/shared-core/dispatched.ts targetEnv). Where git cannot name them, nothing is read.
 *
 * A copy counts only when it is usable as git would run it: a real folder of regular files, never
 * links, each byte-identical to the verified blob and, on POSIX, executable exactly when the lock
 * records 100755. Windows has no executable bit to compare, and git there runs any hook file.
 *
 * It imports only node modules, and uses no Bun global, because a fork can take only the hook
 * groups and a carrier may type-check them with Node's types alone. It sits beside
 * hooks-outside-tree.ts in both the owner (.githooks) and a target (scripts/smokestack/hooks).
 * test/hooks-outside-tree-worktrees.test.ts holds its lock reading, hashing and git resolution to
 * lib/shared-core.
 *
 * smokestack owns this file and delivers it with `bun run shared-core:write`. Change it in
 * smokestack; every repository that takes it holds a byte-identical copy.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';

export const SOURCE_REF_KEY = 'smokestack.hooksSourceRef';
export const HOOKS_PREFIX = 'scripts/smokestack/hooks/';
const LOCK_FILE = 'scripts/smokestack/smokestack.lock';
const VARIANT = `${HOOKS_PREFIX}pre-commit-leak-guard-only`;
// Node's spawnSync stops a child past 1 MiB of output unless told otherwise, where Bun.spawnSync
// never did; a blob or listing past this cap reads as a failed call and so is refused, not cut.
const MAX_GIT_OUTPUT = 64 * 1024 * 1024;

interface VerifiedHook {
	body: Uint8Array;
	mode: '100644' | '100755';
	name: string;
}

export type Verified =
	{ hooks: VerifiedHook[]; lines: string[]; ok: true } | { ok: false; reason: string };

interface Entry {
	claim?: unknown;
	mode?: unknown;
	sha256?: unknown;
}

function fold(name: string): string {
	return process.platform === 'win32' ? name.toUpperCase() : name;
}

/** This process's environment without the repository variables git names, or null. */
function isolatedEnv(): null | Record<string, string> {
	const asked = spawnSync('git', ['rev-parse', '--local-env-vars'], { windowsHide: true });
	if (asked.status !== 0) return null;
	const drop = new Set(asked.stdout.toString().split(/\s+/u).filter(Boolean).map(fold));
	const env: Record<string, string> = {};
	for (const [name, value] of Object.entries(process.env)) {
		if (value !== undefined && !drop.has(fold(name))) env[name] = value;
	}
	return env;
}

export function git(
	root: string,
	args: string[],
): { bytes: Uint8Array; ok: boolean; text: string } {
	const env = isolatedEnv();
	if (env === null) return { bytes: new Uint8Array(), ok: false, text: '' };
	const run = spawnSync(
		'git',
		['-C', root, '--no-optional-locks', '-c', 'core.fsmonitor=false', ...args],
		{ env, maxBuffer: MAX_GIT_OUTPUT, windowsHide: true },
	);
	const bytes = new Uint8Array(run.stdout);
	return { bytes, ok: run.status === 0, text: new TextDecoder().decode(bytes).trim() };
}

/**
 * sha256 of a file's text with CRLF read as LF, as lib/shared-core/lock.ts hashText.
 * @public smokestack's tests hold it to lib/shared-core; a carrier runs this file, never imports it.
 */
export function hashText(text: string): string {
	return createHash('sha256').update(text.replaceAll('\r\n', '\n')).digest('hex');
}

/**
 * Every entry the lock records under the hooks folder, by installed path; throws on a bad lock.
 * @public smokestack's tests hold it to lib/shared-core; a carrier runs this file, never imports it.
 */
export function lockedHooks(text: string): Map<string, Entry> {
	const lock: unknown = JSON.parse(text);
	const groups = (lock as { groups?: unknown } | null)?.groups;
	if (typeof groups !== 'object' || groups === null) throw new Error('the lock has no groups');
	const found = new Map<string, Entry>();
	for (const group of Object.values(groups as Record<string, { files?: unknown } | null>)) {
		const files = group?.files;
		if (files === undefined) continue;
		if (typeof files !== 'object' || files === null) throw new Error('a group has bad files');
		for (const [installed, entry] of Object.entries(files as Record<string, Entry>)) {
			if (installed.startsWith(HOOKS_PREFIX)) found.set(installed, entry);
		}
	}
	return found;
}

/** The scope that keeps core.hooksPath to one checkout, as lib/shared-core/hooks-scope.ts. */
export function scopeFlag(root: string): '--local' | '--worktree' {
	const on = git(root, ['config', '--bool', '--get', 'extensions.worktreeConfig']).text;
	return on === 'true' ? '--worktree' : '--local';
}

/**
 * The folder git runs hooks from in `root`, as git resolves it (every config level and include,
 * a worktree value, or the common directory's hooks), as dispatched.ts hooksFolder; or null.
 */
export function dispatchFolder(root: string): null | string {
	const run = git(root, ['rev-parse', '--path-format=absolute', '--git-path', 'hooks']);
	return run.ok && run.text !== '' ? run.text.replaceAll('\\', '/') : null;
}

export function commonDir(root: string): null | string {
	const run = git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
	return run.ok && run.text !== '' ? run.text.replaceAll('\\', '/') : null;
}

/** A config value at one scope, or null when it is unset there. */
export function scoped(root: string, flag: '--local' | '--worktree', key: string): null | string {
	const run = git(root, ['config', flag, '--get', key]);
	return run.ok ? run.text : null;
}

/** One folder per exact set, named from its sorted `name mode sha256` lines. */
export function generationFolder(common: string, lines: string[]): string {
	const digest = createHash('sha256')
		.update([...lines].sort().join('\n'))
		.digest('hex');
	return `${common}/smokestack/hooks-${digest.slice(0, 12)}`;
}

/** Reads and verifies, from git objects at the branch's one commit, the set the lock records. */
export function verifiedAt(root: string, branch: string): Verified {
	const refuse = (reason: string): Verified => ({ ok: false, reason });
	const commit = git(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`]);
	if (!commit.ok) return refuse(`${branch} is not a local branch`);
	const at = commit.text;
	const lockText = git(root, ['show', `${at}:${LOCK_FILE}`]);
	if (!lockText.ok) return refuse(`${branch} has no ${LOCK_FILE}`);
	let entries: Map<string, Entry>;
	try {
		entries = lockedHooks(new TextDecoder().decode(lockText.bytes));
	} catch (err) {
		return refuse(
			`the lock at ${branch} cannot be read: ${err instanceof Error ? err.message : String(err)}`,
		);
	}
	const hook = entries.get(`${HOOKS_PREFIX}pre-commit`);
	const variant = entries.get(VARIANT);
	if (hook?.sha256 === undefined || hook.sha256 !== variant?.sha256) {
		return refuse(
			`the locked pre-commit at ${branch} is not the delivered leak-guard-only variant`,
		);
	}
	const hooks: VerifiedHook[] = [];
	const lines: string[] = [];
	for (const [installed, entry] of entries) {
		const name = installed.slice(HOOKS_PREFIX.length);
		if (name.includes('/')) return refuse(`${installed} is in a subfolder`);
		if (entry.claim !== undefined)
			return refuse(`${installed} is locked as a claim, with no hash`);
		const listed = git(root, [
			'ls-tree',
			'--format=%(objectmode) %(objecttype)',
			at,
			'--',
			installed,
		]);
		const [mode, type] = listed.text.split(' ');
		if (type !== 'blob' || mode !== entry.mode || (mode !== '100644' && mode !== '100755')) {
			return refuse(`${installed} at ${branch} is not the locked mode`);
		}
		const body = git(root, ['show', `${at}:${installed}`]);
		if (!body.ok || hashText(new TextDecoder().decode(body.bytes)) !== entry.sha256) {
			return refuse(`${installed} at ${branch} does not match the lock`);
		}
		hooks.push({ body: body.bytes, mode, name });
		lines.push(`${name} ${mode} ${entry.sha256}`);
	}
	return { hooks, lines, ok: true };
}

/** A path resolved, with forward slashes, no trailing one, and one case on Windows. */
export function canonical(path: string): string {
	const resolved = resolve(path).replaceAll('\\', '/').replace(/\/+$/u, '');
	return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** A regular file, not a link, holding the hook's bytes, executable exactly as its mode says. */
function usable(path: string, hook: VerifiedHook): boolean {
	const stat = lstatSync(path, { throwIfNoEntry: false });
	if (stat?.isFile() !== true) return false;
	const executable = (stat.mode & 0o111) !== 0;
	if (process.platform !== 'win32' && executable !== (hook.mode === '100755')) return false;
	return Buffer.from(readFileSync(path)).equals(hook.body);
}

/** True when `folder` is a real folder holding exactly `hooks`, each usable as git runs it. */
export function holds(folder: string, hooks: VerifiedHook[]): boolean {
	if (lstatSync(folder, { throwIfNoEntry: false })?.isDirectory() !== true) return false;
	const wanted = hooks.map((hook) => hook.name).sort();
	if (readdirSync(folder).sort().join('\n') !== wanted.join('\n')) return false;
	return hooks.every((hook) => usable(join(folder, hook.name), hook));
}

/** Publishes `hooks` at `folder`, or says why not; an existing generation is reused, never changed. */
export function store(folder: string, hooks: VerifiedHook[]): null | string {
	if (holds(folder, hooks)) return null;
	if (existsSync(folder))
		return `${folder} exists and is not the verified set as git would run it`;
	const temp = `${folder}.tmp-${process.pid}`;
	try {
		rmSync(temp, { force: true, recursive: true });
		mkdirSync(temp, { recursive: true });
		for (const hook of hooks) {
			writeFileSync(join(temp, hook.name), hook.body);
			chmodSync(join(temp, hook.name), hook.mode === '100755' ? 0o755 : 0o644);
		}
		if (!holds(temp, hooks)) return `the copy written to ${temp} did not read back as verified`;
		renameSync(temp, folder);
		return null;
	} catch (err) {
		// Another checkout may have published this same generation since the check above.
		if (holds(folder, hooks)) return null;
		return `${folder} could not be published: ${err instanceof Error ? err.message : String(err)}`;
	} finally {
		rmSync(temp, { force: true, recursive: true });
	}
}
