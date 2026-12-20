#!/usr/bin/env bun
/**
 * Runs a fork's hooks from outside its working tree, from verified bytes only.
 *
 * A fork's branch cut from upstream has no scripts/smokestack/hooks, so an in-tree core.hooksPath
 * runs nothing there. A clone opted in here runs a copy kept under its git common directory, which
 * git never tracks, every linked worktree shares, and which goes with the clone
 * (leak-guard-runs-on-fork-pr-branches; Roger #85126, #85130, #85134, #85323; Morticia #85125,
 * #85128).
 *
 *   bun scripts/smokestack/hooks/hooks-outside-tree.ts --fork --source <branch>   opt in, refresh
 *   bun scripts/smokestack/hooks/hooks-outside-tree.ts --refresh                  refresh only
 *
 * Never read from a working tree: a branch with edited hooks must not install them. The source
 * branch is resolved to one commit and verified once (hooks-outside-copy.ts), and that one set is
 * published to its generation folder and selected by one core.hooksPath write.
 *
 * Where hooks run is git's own answer (`--git-path hooks`), so a value from any config level or
 * include counts. The path is moved only from one that is ours: git's default folder with no live
 * hook, the in-tree folder, or an earlier generation. After the write git must name the new
 * generation, and the source ref is recorded last. Any failure after the first write puts both
 * values back as they were, so a refusal leaves the clone dispatching as before. No generation is
 * removed: another worktree can still select one, and a running hook still needs its siblings.
 *
 * smokestack owns this file and delivers it with `bun run shared-core:write`. Change it in
 * smokestack; every repository that takes it holds a byte-identical copy.
 */
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import {
	canonical,
	commonDir,
	dispatchFolder,
	generationFolder,
	git,
	holds,
	HOOKS_PREFIX,
	scoped,
	scopeFlag,
	SOURCE_REF_KEY,
	store,
	type Verified,
	verifiedAt,
} from './hooks-outside-copy.ts';

interface Result {
	code: 0 | 1;
	message: string;
}

type Selected = Extract<Verified, { ok: true }>;

function sourceRef(root: string): null | string {
	const value = scoped(root, '--local', SOURCE_REF_KEY);
	return value === null || value === '' ? null : value;
}

/** Why the folder git runs hooks from is not ours to move, or null when it is. */
function foreignReason(root: string, common: string, dispatching: string): null | string {
	const path = canonical(dispatching);
	if (path === canonical(join(common, 'hooks'))) {
		const names = existsSync(dispatching) ? readdirSync(dispatching) : [];
		return names.some((name) => !name.endsWith('.sample'))
			? `${dispatching} holds live hooks`
			: null;
	}
	const top = git(root, ['rev-parse', '--show-toplevel']).text;
	if (top !== '' && path === canonical(join(top, HOOKS_PREFIX))) return null;
	if (path.startsWith(`${canonical(common)}/smokestack/hooks-`)) return null;
	return `git runs hooks from ${dispatching}, another tool's`;
}

/** Sets `key` at `flag` to `value`, or unsets it for null; true when git then reads it so. */
function put(
	root: string,
	flag: '--local' | '--worktree',
	key: string,
	value: null | string,
): boolean {
	if (scoped(root, flag, key) === value) return true;
	git(root, value === null ? ['config', flag, '--unset-all', key] : ['config', flag, key, value]);
	return scoped(root, flag, key) === value;
}

/**
 * Publishes `verified`, read at `at.branch`, and selects it for the clone holding `root`, recording
 * the branch as the source when `at.record` is set. On a failure after the first write both values
 * are put back.
 */
function install(
	root: string,
	verified: Selected,
	at: { branch: string; record: boolean },
	fail: (reason: string) => Result,
): Result {
	const common = commonDir(root);
	if (common === null) return fail('this is not a git repository');
	const dispatching = dispatchFolder(root);
	if (dispatching === null) return fail('git cannot say where hooks run from');
	const foreign = foreignReason(root, common, dispatching);
	if (foreign !== null) return fail(foreign);
	const folder = generationFolder(common, verified.lines);
	mkdirSync(`${common}/smokestack`, { recursive: true });
	const failed = store(folder, verified.hooks);
	if (failed !== null) return fail(failed);

	const flag = scopeFlag(root);
	const before = {
		hooks: scoped(root, flag, 'core.hooksPath'),
		source: scoped(root, '--local', SOURCE_REF_KEY),
	};
	const undo = (reason: string): Result => {
		const restored =
			put(root, flag, 'core.hooksPath', before.hooks) &&
			put(root, '--local', SOURCE_REF_KEY, before.source);
		return fail(restored ? reason : `${reason}; and the previous config could not be restored`);
	};
	if (canonical(dispatching) !== canonical(folder)) {
		if (!git(root, ['config', flag, 'core.hooksPath', folder]).ok)
			return undo('git could not write core.hooksPath');
	}
	const now = dispatchFolder(root);
	if (now === null || canonical(now) !== canonical(folder))
		return undo(`after the write git runs hooks from ${String(now)}, not ${folder}`);
	if (!holds(folder, verified.hooks)) return undo(`${folder} is no longer the verified set`);
	if (at.record && !put(root, '--local', SOURCE_REF_KEY, at.branch))
		return undo(`git could not write ${SOURCE_REF_KEY}`);
	return { code: 0, message: `leak-guard: hooks run from ${folder} (verified at ${at.branch}).` };
}

/**
 * Refreshes and selects the copy for the clone holding `root`; not opted in, does nothing.
 * @public smokestack's tests drive it; a carrier runs this file by path, never imports it.
 */
export function refresh(root: string): Result {
	const branch = sourceRef(root);
	if (branch === null) return { code: 0, message: '' };
	const keep = (reason: string): Result => ({
		code: 1,
		message: `leak-guard: kept the current hooks; ${reason}.`,
	});
	const verified = verifiedAt(root, branch);
	if (!verified.ok) return keep(verified.reason);
	return install(root, verified, { branch, record: false }, keep);
}

/**
 * Verifies `branch` once, publishes and selects that set, and only then records the branch as the
 * source. A refused opt-in leaves both config values and the dispatch as they were.
 * @public smokestack's tests drive it; a carrier runs this file by path, never imports it.
 */
export function optIn(root: string, branch: string): Result {
	const refuse = (reason: string): Result => ({
		code: 1,
		message: `leak-guard: not opted in; ${reason}.`,
	});
	const verified = verifiedAt(root, branch);
	if (!verified.ok) return refuse(verified.reason);
	return install(root, verified, { branch, record: true }, refuse);
}

if (import.meta.main) {
	const [mode, flag, branch, ...extra] = process.argv.slice(2);
	let result: Result = {
		code: 1,
		message: 'usage: hooks-outside-tree.ts --fork --source <branch> | --refresh',
	};
	if (mode === '--refresh' && flag === undefined) {
		result = refresh(process.cwd());
	} else if (
		mode === '--fork' &&
		flag === '--source' &&
		branch !== undefined &&
		extra.length === 0
	) {
		result = optIn(process.cwd(), branch);
	}
	if (result.message !== '') console.error(result.message);
	process.exit(result.code);
}
