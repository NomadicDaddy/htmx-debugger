import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import { createContext, runInContext } from 'node:vm';

// remediation-20261113-htmx4-first-request-untimed-in-native-panel: Chrome fires onNavigated for
// the page the panel opened on, a moment after it opens. The panel clears its store only when the
// inspected document changed (its performance.timeOrigin), so a request in flight keeps its first
// events and its start time.
const panelSource = readFileSync(new URL('../panel.js', import.meta.url), 'utf8');

function loadPanel() {
	const inert = { addEventListener() {}, appendChild() {}, classList: { add() {}, remove() {}, toggle() {} } };
	const page = { origin: 1000, navigated: null };
	const context = createContext({
		chrome: {
			devtools: {
				inspectedWindow: {
					tabId: 1,
					eval: (expression, callback) => {
						const origin = page.origin;
						Promise.resolve().then(() => callback(origin));
					},
				},
				network: { onNavigated: { addListener: (listener) => (page.navigated = listener) } },
			},
			runtime: { connect: () => ({ onMessage: { addListener() {} }, onDisconnect: { addListener() {} }, postMessage() {} }) },
		},
		console: { log() {}, warn() {}, error() {} },
		document: { addEventListener() {}, createElement: () => ({ ...inert }), getElementById: () => inert, querySelectorAll: () => [] },
		setTimeout() {},
		clearTimeout() {},
		setInterval() {},
		Date,
	});
	runInContext(panelSource, context);
	runInContext('updateDebugInfo = () => {}; updateConnectionStatus = () => {}; globalThis.__inits = 0; initializePanel = () => __inits++;', context);
	return { context, page };
}

const target = { tagName: 'BUTTON', id: 'get', className: '', attributes: [] };
const request = { method: 'GET', action: '/fragment/get?x=1' };
const event = (type, eventTime) => ({
	type: 'HTMX_EVENT_FOR_PANEL',
	data: { type, target, targetKey: 1, eventTime, detail: { ctx: { request } } },
});
const settle = async () => {
	for (let i = 0; i < 5; i++) await Promise.resolve();
};
const stored = (context) => runInContext('Object.values(eventGroups).flat().map((e) => e.type)', context);

test('onNavigated for the same document leaves a request in flight whole and timed', async () => {
	const { context, page } = loadPanel();
	await settle();
	context.handlePanelMessage(event('htmx:config:request', 100));
	context.handlePanelMessage(event('htmx:before:request', 105));
	page.navigated('http://127.0.0.1/');
	await settle();
	context.handlePanelMessage(event('htmx:after:request', 130));
	expect(stored(context)).toEqual(['htmx:config:request', 'htmx:before:request', 'htmx:after:request']);
	expect(runInContext('eventGroups.get[2].request.duration', context)).toBe(25);
	expect(runInContext('__inits', context)).toBe(0);
});

test('a request that ends during a same-document check is still timed', async () => {
	const { context, page } = loadPanel();
	await settle();
	context.handlePanelMessage(event('htmx:before:request', 100));
	page.navigated('http://127.0.0.1/');
	context.handlePanelMessage(event('htmx:after:request', 140));
	await settle();
	expect(runInContext('eventGroups.get[1].request.duration', context)).toBe(40);
});

test('a reload drops the old page and times a new-page request that starts during the check', async () => {
	const { context, page } = loadPanel();
	await settle();
	context.handlePanelMessage(event('htmx:config:request', 90));
	context.handlePanelMessage(event('htmx:before:request', 100));
	page.origin = 2000;
	page.navigated('http://127.0.0.1/');
	context.handlePanelMessage(event('htmx:before:request', 5));
	await settle();
	context.handlePanelMessage(event('htmx:after:request', 30));
	expect(stored(context)).toEqual(['htmx:before:request', 'htmx:after:request']);
	expect(runInContext('eventGroups.get[0].timestamps.length', context)).toBe(1);
	expect(runInContext('eventGroups.get[1].request.duration', context)).toBe(25);
	expect(runInContext('__inits', context)).toBe(1);
});

test('a reload forgets an old request start that nothing rewrote', async () => {
	const { context, page } = loadPanel();
	await settle();
	context.handlePanelMessage(event('htmx:before:request', 100));
	page.origin = 2000;
	page.navigated('http://127.0.0.1/');
	await settle();
	expect(stored(context)).toEqual([]);
	expect(runInContext('requestStarts.size', context)).toBe(0);
});

test('an unreadable document origin counts as a change', async () => {
	const { context, page } = loadPanel();
	page.origin = undefined;
	await settle();
	context.handlePanelMessage(event('htmx:before:request', 100));
	page.navigated('http://127.0.0.1/');
	await settle();
	expect(stored(context)).toEqual([]);
});
