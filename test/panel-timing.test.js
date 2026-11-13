import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import { createContext, runInContext } from 'node:vm';

// devtools-event-panel criterion 18 and htmx-event-capture 20: each completed request shows its duration,
// from its before-request to its after-request event on the same element, verb and path.
const a11ySource = readFileSync(new URL('../panel-a11y.js', import.meta.url), 'utf8');
const panelSource = readFileSync(new URL('../panel.js', import.meta.url), 'utf8');

function loadPanel() {
	const inert = { addEventListener() {}, classList: { add() {}, remove() {}, toggle() {} } };
	const context = createContext({
		chrome: {
			devtools: { inspectedWindow: { tabId: 1, eval: (expression, callback) => callback(1) }, network: { onNavigated: { addListener() {} } } },
			runtime: { connect: () => ({ onMessage: { addListener() {} }, onDisconnect: { addListener() {} }, postMessage() {} }) },
		},
		console: { log() {}, warn() {}, error() {} },
		document: { addEventListener() {}, getElementById: () => inert, querySelectorAll: () => [] },
		setTimeout() {},
		clearTimeout() {},
		setInterval() {},
		Date,
	});
	runInContext(a11ySource, context);
	runInContext(panelSource, context);
	runInContext('updateDebugInfo = () => {};', context);
	return context;
}

const button = (id) => ({ tagName: 'BUTTON', id, className: '', attributes: [] });
// The content script sends each element's own key as targetKey; one key per button id here.
const keys = { get: 1, post: 2, one: 3, two: 4 };
const htmx2 = (type, id, verb, path, eventTime) => ({ type, eventTime, targetKey: keys[id], target: button(id), detail: { requestConfig: { verb, path } } });
const htmx4 = (type, id, method, action, eventTime) => ({ type, eventTime, targetKey: keys[id], target: button(id), detail: { ctx: { request: { method, action } } } });
const afterEntries = (context, group, type) => runInContext('eventGroups', context)[group].filter((e) => e.type === type);

test('htmx 2 and 4: the after-request entry shows the duration from its own before-request', () => {
	const context = loadPanel();
	context.handleHtmxEvent(htmx2('htmx:beforeRequest', 'get', 'get', '/a', 1000.2));
	context.handleHtmxEvent(htmx2('htmx:afterRequest', 'get', 'get', '/a', 1012.9));
	const [after] = afterEntries(context, 'get', 'htmx:afterRequest');
	expect(after.request.duration).toBe(13);
	const [before] = afterEntries(context, 'get', 'htmx:beforeRequest');
	expect(before.request.duration).toBe(undefined);

	context.handleHtmxEvent(htmx4('htmx:before:request', 'post', 'POST', '/b', 2000));
	context.handleHtmxEvent(htmx4('htmx:after:request', 'post', 'POST', '/b', 2041.4));
	expect(afterEntries(context, 'post', 'htmx:after:request')[0].request.duration).toBe(41);
});

test('concurrent requests from different elements or paths are timed separately', () => {
	const context = loadPanel();
	context.handleHtmxEvent(htmx2('htmx:beforeRequest', 'one', 'get', '/slow', 0));
	context.handleHtmxEvent(htmx2('htmx:beforeRequest', 'two', 'get', '/fast', 5));
	context.handleHtmxEvent(htmx2('htmx:afterRequest', 'two', 'get', '/fast', 15));
	context.handleHtmxEvent(htmx2('htmx:afterRequest', 'one', 'get', '/slow', 300));
	expect(afterEntries(context, 'two', 'htmx:afterRequest')[0].request.duration).toBe(10);
	expect(afterEntries(context, 'one', 'htmx:afterRequest')[0].request.duration).toBe(300);
});

test('repeated requests each keep their own duration, and an unmatched end gets none', () => {
	const context = loadPanel();
	for (const [start, end] of [
		[0, 20],
		[100, 150],
	]) {
		context.handleHtmxEvent(htmx2('htmx:beforeRequest', 'get', 'get', '/a', start));
		context.handleHtmxEvent(htmx2('htmx:afterRequest', 'get', 'get', '/a', end));
	}
	expect(afterEntries(context, 'get', 'htmx:afterRequest').map((e) => e.request.duration)).toEqual([20, 50]);
	context.handleHtmxEvent(htmx2('htmx:afterRequest', 'get', 'get', '/a', 400));
	const last = afterEntries(context, 'get', 'htmx:afterRequest').at(-1);
	expect(last.request.duration).toBe(undefined);
	// Events without a time are never timed.
	const untimed = loadPanel();
	untimed.handleHtmxEvent(htmx2('htmx:beforeRequest', 'get', 'get', '/a', undefined));
	untimed.handleHtmxEvent(htmx2('htmx:afterRequest', 'get', 'get', '/a', undefined));
	expect(afterEntries(untimed, 'get', 'htmx:afterRequest')[0].request.duration).toBe(undefined);
});

// Roger #45787: two id-less buttons of the same tag making the same request at once. Their
// serialized info is identical; the content script's per-element key tells them apart.
test('two id-less buttons with the same concurrent request are timed from their own starts', () => {
	const context = loadPanel();
	const anonymous = { tagName: 'BUTTON', id: '', className: '', attributes: [] };
	const event = (type, targetKey, eventTime) => ({ type, eventTime, targetKey, target: anonymous, detail: { requestConfig: { verb: 'get', path: '/x' } } });
	context.handleHtmxEvent(event('htmx:beforeRequest', 1, 0));
	context.handleHtmxEvent(event('htmx:beforeRequest', 2, 5));
	context.handleHtmxEvent(event('htmx:afterRequest', 2, 15));
	context.handleHtmxEvent(event('htmx:afterRequest', 1, 40));
	const ends = afterEntries(context, 'button', 'htmx:afterRequest');
	expect(ends.map((e) => e.request.duration)).toEqual([10, 40]);

	// Without an element key there is nothing to pair by, so nothing is timed, even with an id: the
	// panel has no tag-and-id fallback (Roger #45789).
	const keyless = loadPanel();
	const named = (type, eventTime) => ({ type, eventTime, target: button('get'), detail: { requestConfig: { verb: 'get', path: '/x' } } });
	keyless.handleHtmxEvent(named('htmx:beforeRequest', 0));
	keyless.handleHtmxEvent(named('htmx:afterRequest', 15));
	expect(afterEntries(keyless, 'get', 'htmx:afterRequest')[0].request.duration).toBe(undefined);
});
