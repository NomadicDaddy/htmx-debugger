import { expect, test } from 'bun:test';
import { createContext, runInContext } from 'node:vm';
import { loadRenderedPanel } from './panel-dom.js';
import { PANEL_SCRIPTS, runScripts } from './runtime-scripts.js';

// remediation-20261113-htmx4-first-request-untimed-in-native-panel: Chrome fires onNavigated for
// the page the panel opened on, a moment after it opens. The panel clears its store only when the
// inspected document changed (its performance.timeOrigin), so a request in flight keeps its first
// events and its start time.

function loadPanel() {
	const inert = { addEventListener() {}, appendChild() {}, children: [], classList: { add() {}, remove() {}, toggle() {} } };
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
	runScripts(context, PANEL_SCRIPTS);
	runInContext('updateDebugInfo = () => {}; updateConnectionStatus = () => {}; globalThis.__inits = 0; initializePanel = () => __inits++;', context);
	return { context, page };
}

const target = { tagName: 'BUTTON', id: 'get', className: '', attributes: [] };
const request = { method: 'GET', action: '/fragment/get?x=1' };
const event = (type, eventTime, page = 'old') => ({
	type: 'HTMX_EVENT_FOR_PANEL',
	data: { type, target, targetKey: 1, eventTime, detail: { ctx: { request }, page } },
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
	context.handlePanelMessage(event('htmx:before:request', 5, 'new'));
	await settle();
	context.handlePanelMessage(event('htmx:after:request', 30, 'new'));
	expect(stored(context)).toEqual(['htmx:before:request', 'htmx:after:request']);
	// The new page's before:request is its own entry with its own data, not the old one's (Roger #46828).
	expect(runInContext('eventGroups.get[0].timestamps.length', context)).toBe(1);
	expect(runInContext('eventGroups.get[0].detail.page', context)).toBe('new');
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

test("a reload takes the old page's data off the screen before any new event arrives", async () => {
	const { context, byId, page } = loadRenderedPanel();
	const shown = () => byId['debug-info'].textContent;
	const post = (password) => ({
		type: 'HTMX_EVENT_FOR_PANEL',
		data: { type: 'htmx:config:request', target, detail: { ctx: { request }, parameters: { password } } },
	});
	await settle();
	context.handlePanelMessage(post('synthetic-old-password'));
	expect(shown()).toContain('synthetic-old-password');
	page.origin = 2000;
	page.navigated('http://127.0.0.1/');
	await settle();
	expect(shown()).toBe('Page reloaded. Waiting for new htmx events…');
	// A control: the new page's event renders as usual.
	context.handlePanelMessage(post('synthetic-new-password'));
	expect(shown()).toContain('synthetic-new-password');
	expect(shown()).not.toContain('synthetic-old-password');
});

test('a repeat during a same-document check folds into its twin once the check settles', async () => {
	const { context, page } = loadPanel();
	await settle();
	context.handlePanelMessage(event('htmx:config:request', 90));
	page.navigated('http://127.0.0.1/');
	context.handlePanelMessage(event('htmx:config:request', 95, 'repeat'));
	context.handlePanelMessage(event('htmx:config:request', 96, 'repeat'));
	await settle();
	expect(stored(context)).toEqual(['htmx:config:request']);
	expect(runInContext('eventGroups.get[0].timestamps.length', context)).toBe(3);
	expect(runInContext('eventGroups.get[0].detail.page', context)).toBe('old');
});
