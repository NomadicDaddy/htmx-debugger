import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import { createContext, runInContext } from 'node:vm';

// remediation-20261009-request-timing-display: each completed request entry shows its duration,
// from its before-request to its after-request event on the same element, verb and path.
const panelSource = readFileSync(new URL('../panel.js', import.meta.url), 'utf8');

function loadPanel() {
	const inert = { addEventListener() {}, classList: { add() {}, remove() {}, toggle() {} } };
	const context = createContext({
		chrome: {
			devtools: { inspectedWindow: { tabId: 1 }, network: { onNavigated: { addListener() {} } } },
			runtime: { connect: () => ({ onMessage: { addListener() {} }, onDisconnect: { addListener() {} }, postMessage() {} }) },
		},
		console: { log() {}, warn() {}, error() {} },
		document: { addEventListener() {}, getElementById: () => inert, querySelectorAll: () => [] },
		setTimeout() {},
		clearTimeout() {},
		setInterval() {},
		Date,
	});
	runInContext(panelSource, context);
	runInContext('updateDebugInfo = () => {};', context);
	return context;
}

const button = (id) => ({ tagName: 'BUTTON', id, className: '', attributes: [] });
const htmx2 = (type, id, verb, path, eventTime) => ({ type, eventTime, target: button(id), detail: { requestConfig: { verb, path } } });
const htmx4 = (type, id, method, action, eventTime) => ({ type, eventTime, target: button(id), detail: { ctx: { request: { method, action } } } });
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
	// Events without a time (an older content script) are never timed.
	const untimed = loadPanel();
	untimed.handleHtmxEvent(htmx2('htmx:beforeRequest', 'get', 'get', '/a', undefined));
	untimed.handleHtmxEvent(htmx2('htmx:afterRequest', 'get', 'get', '/a', undefined));
	expect(afterEntries(untimed, 'get', 'htmx:afterRequest')[0].request.duration).toBe(undefined);
});
