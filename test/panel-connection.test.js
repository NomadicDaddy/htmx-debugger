import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import { createContext, runInContext } from 'node:vm';

// remediation-20261113-panel-says-disconnected-while-events-arrive: every message over the port
// marks the connection live, so the header doesn't read "Disconnected" beside arriving events.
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
	runInContext('globalThis.__status = []; updateConnectionStatus = (s) => __status.push(s); updateDebugInfo = () => {}; addDebugMessage = () => {};', context);
	return context;
}

test('an htmx event over the port marks the panel connected, before any heartbeat', () => {
	const context = loadPanel();
	context.handlePanelMessage({
		type: 'HTMX_EVENT_FOR_PANEL',
		data: { type: 'htmx:load', target: { tagName: 'DIV', id: 'out', className: '', attributes: [] }, detail: { elt: {} } },
	});
	expect(runInContext('__status', context)).toEqual([true]);
	expect(runInContext('Object.keys(eventGroups)', context)).toEqual(['out']);
});

test('heartbeats and errors also count; a dropped port still reads disconnected', () => {
	const context = loadPanel();
	context.handlePanelMessage({ type: 'HEARTBEAT' });
	context.handlePanelMessage({ type: 'ERROR', error: 'boom' });
	expect(runInContext('__status', context)).toEqual([true, true]);
	runInContext('scheduleReconnect = () => {};', context);
	context.handlePortDisconnect();
	expect(runInContext('__status', context)).toEqual([true, true, false]);
});
