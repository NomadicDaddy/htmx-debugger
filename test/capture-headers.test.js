import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import { createContext, runInContext } from 'node:vm';

// remediation-20261113-firefox-drops-events-with-headers: in Firefox the content script reads
// htmx 4's detail through an X-ray view, and the iterator a page Headers object's entries()
// returns there has next() but can't be spread or iterated from the content script. Phillip's
// hand check (Room #47314) showed every such event thrown away with "input.entries() is not
// iterable" at sanitizeDetail. These stand-ins reproduce that shape without Firefox.
const coreSource = readFileSync(new URL('../capture-core.js', import.meta.url), 'utf8');

function loadCore() {
	const context = createContext({ console });
	runInContext(coreSource, context);
	return runInContext('__htmxDebuggerCore', context);
}

// A Headers object as Firefox's X-ray view presents it: tagged Headers, entries() gives an
// iterator object that is not iterable here, and forEach is callable.
function xrayHeaders(pairs, { forEach = true } = {}) {
	const headers = {
		entries() {
			let i = 0;
			return { next: () => (i < pairs.length ? { done: false, value: pairs[i++] } : { done: true, value: undefined }) };
		},
		get [Symbol.toStringTag]() {
			return 'Headers';
		},
	};
	if (forEach) headers.forEach = (callback) => pairs.forEach(([key, value]) => callback(value, key));
	return headers;
}

test('Headers seen through an X-ray view are copied rather than thrown on', () => {
	const core = loadCore();
	const pairs = [
		['content-type', 'text/html'],
		['x-probe', 'yes'],
	];
	expect(core.sanitizeDetail({ ctx: { request: { headers: xrayHeaders(pairs) } } })).toEqual({
		ctx: { request: { headers: { 'content-type': 'text/html', 'x-probe': 'yes' } } },
	});
});

test('without forEach, the iterator is walked by hand', () => {
	const core = loadCore();
	expect(core.sanitizeDetail(xrayHeaders([['accept', 'text/html']], { forEach: false }))).toEqual({ accept: 'text/html' });
});

test('Headers that cannot be read at all become a placeholder, not a dropped event', () => {
	const core = loadCore();
	const unreadable = {
		entries() {
			throw new Error('Permission denied');
		},
		get [Symbol.toStringTag]() {
			return 'Headers';
		},
	};
	expect(core.sanitizeDetail({ headers: unreadable })).toEqual({ headers: '[Headers]' });
});

test('real Headers are unchanged', () => {
	const core = loadCore();
	expect(core.sanitizeDetail(new globalThis.Headers({ 'x-probe': 'yes' }))).toEqual({ 'x-probe': 'yes' });
});
