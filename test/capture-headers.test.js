import { expect, test } from 'bun:test';
import { createContext, runInContext } from 'node:vm';
import { CAPTURE_SCRIPTS, runScripts } from './runtime-scripts.js';

// remediation-20261113-firefox-drops-events-with-headers: in Firefox the content script reads
// htmx 4's detail through an X-ray view, and the iterator a page Headers object's entries()
// returns there has next() but can't be spread or iterated from the content script. Phillip's
// hand check (Room #47314) showed every such event thrown away with "input.entries() is not
// iterable" at sanitizeDetail. These stand-ins reproduce that shape without Firefox.
function loadCore() {
	const context = createContext({ console });
	runScripts(context, CAPTURE_SCRIPTS);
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

test("the page's XMLHttpRequest keeps its status although it is no instance of this world's class", () => {
	const context = createContext({ console, XMLHttpRequest: class {} });
	runScripts(context, CAPTURE_SCRIPTS);
	const core = runInContext('__htmxDebuggerCore', context);
	// A real request keeps its status in getters on its prototype, so copying its own keys finds none.
	class PageRequest {
		get status() {
			return 200;
		}
		get statusText() {
			return 'OK';
		}
		get [Symbol.toStringTag]() {
			return 'XMLHttpRequest';
		}
	}
	expect(core.sanitizeDetail({ xhr: new PageRequest() })).toEqual({ xhr: { status: 200, statusText: 'OK' } });
});

test('a request that failed or was aborted keeps its status 0 and its empty text; N/A marks a missing value', () => {
	const core = loadCore();
	expect(core.getXhrInfo({ status: 0, statusText: '' })).toEqual({ status: 0, statusText: '' });
	expect(core.getXhrInfo({ status: 200, statusText: 'OK' })).toEqual({ status: 200, statusText: 'OK' });
	expect(core.getXhrInfo({})).toEqual({ status: 'N/A', statusText: 'N/A' });
});

test('real Headers are unchanged', () => {
	const core = loadCore();
	expect(core.sanitizeDetail(new globalThis.Headers({ 'x-probe': 'yes' }))).toEqual({ 'x-probe': 'yes' });
});
