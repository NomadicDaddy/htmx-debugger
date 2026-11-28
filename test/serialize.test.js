import { expect, test } from 'bun:test';
import { createContext, runInContext } from 'node:vm';
import { CAPTURE_SCRIPTS, runScripts } from './runtime-scripts.js';

// audit-complication-1794579430 (sanitizeDetail): the detail serialization both capture worlds
// share. A container is tracked only while it is on the current path, so a real cycle becomes
// '[Circular]' and a value two siblings share is copied for each; ValidityState keeps its flags,
// function values are omitted, and a plain object from another realm is still a plain object.
function loadCore() {
	const context = createContext({ console });
	runScripts(context, CAPTURE_SCRIPTS);
	return runInContext('__htmxDebuggerCore', context);
}

test('a cyclic array or object becomes [Circular] where it repeats', () => {
	const core = loadCore();
	const list = [1];
	list.push(list);
	const node = { name: 'node', child: {} };
	node.child.up = node;
	expect(core.sanitizeDetail({ list, node })).toEqual({ list: [1, '[Circular]'], node: { name: 'node', child: { up: '[Circular]' } } });
});

test('a value two siblings share is copied for each, not marked circular', () => {
	const core = loadCore();
	const shared = { id: 'out' };
	const pair = [shared, shared];
	const copy = { id: 'out' };
	expect(core.sanitizeDetail({ elt: shared, target: shared, pair, nested: { again: pair } })).toEqual({
		elt: copy,
		target: copy,
		pair: [copy, copy],
		nested: { again: [copy, copy] },
	});
});

test('a ValidityState keeps the flags it has', () => {
	class ValidityState {
		get tooLong() {
			return false;
		}

		get valid() {
			return false;
		}

		get valueMissing() {
			return true;
		}
	}
	const core = loadCore();
	expect(core.sanitizeDetail({ validity: new ValidityState() })).toEqual({ validity: { tooLong: false, valid: false, valueMissing: true } });
});

test('function values are omitted from objects and arrays', () => {
	const core = loadCore();
	expect(core.sanitizeDetail({ keep: 1, triggeringEvent: () => {}, list: [() => {}, 'kept'] })).toEqual({ keep: 1, list: ['kept'] });
	expect(core.sanitizeDetail(() => {})).toBeUndefined();
});

test('a plain object from another realm is copied as a plain object', () => {
	const core = loadCore();
	const foreign = runInContext('({ a: 1, nested: { b: [2] }, bare: Object.create(null) })', createContext({}));
	expect(core.sanitizeDetail(foreign)).toEqual({ a: 1, nested: { b: [2] }, bare: {} });
});
