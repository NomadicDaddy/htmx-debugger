import { expect, test } from 'bun:test';
import { inspect } from 'node:util';
import { createContext, runInContext } from 'node:vm';
import { PANEL_SCRIPTS, runBackground, runScripts } from './runtime-scripts.js';

// A captured request can hold passwords and tokens. The panel shows them on purpose, and Clear
// Events removes them there, so no console line may keep a copy: not the background script's, not
// the panel's. Each message goes the whole way, from the content script's send to the panel's list.
const SECRETS = {
	authorization: 'Bearer synthetic-authorization-1',
	nestedJson: 'synthetic-nested-2',
	password: 'synthetic-password-3',
	providerKey: 'synthetic-provider-key-4',
	queryToken: 'synthetic-query-5',
};

const capturedEvent = () => ({
	type: 'htmx:configRequest',
	timestamp: '2026-01-01T00:00:00.000Z',
	target: { tagName: 'FORM', id: 'sign-in', className: '', attributes: [{ name: 'value', value: SECRETS.password }], markup: `<form data-key="${SECRETS.providerKey}">` },
	detail: {
		headers: { Authorization: SECRETS.authorization },
		parameters: { password: SECRETS.password, body: JSON.stringify({ session: { token: SECRETS.nestedJson } }) },
		path: `/login?token=${SECRETS.queryToken}`,
	},
});

const inert = { addEventListener() {}, classList: { add() {}, remove() {}, toggle() {} } };
const timers = { setTimeout: () => 1, clearTimeout() {}, setInterval: () => 1, clearInterval() {} };

function recordingConsole() {
	const lines = [];
	const record = (...args) => lines.push(args.map((arg) => (typeof arg === 'string' ? arg : inspect(arg, { depth: null }))).join(' '));
	return { lines, console: { log: record, info: record, debug: record, warn: record, error: record } };
}

async function loadBoth() {
	const { lines, console } = recordingConsole();
	const listeners = {};
	const capture = (name) => ({ addListener: (listener) => (listeners[name] = listener) });
	const ignored = { addListener() {} };
	const background = createContext({
		chrome: {
			runtime: { onConnect: capture('connect'), onMessage: capture('message'), onInstalled: ignored, onUpdateAvailable: ignored },
			tabs: { onRemoved: ignored },
			alarms: { create() {}, onAlarm: ignored },
		},
		console,
		Date,
		...timers,
		addEventListener() {},
	});
	await runBackground(background);

	const panel = createContext({
		chrome: {
			devtools: { inspectedWindow: { tabId: 1, eval: (expression, callback) => callback(1) }, network: { onNavigated: ignored } },
			runtime: { connect: () => ({ onMessage: ignored, onDisconnect: ignored, postMessage() {} }) },
		},
		console,
		document: { addEventListener() {}, getElementById: () => inert, querySelectorAll: () => [] },
		...timers,
		Date,
	});
	runScripts(panel, PANEL_SCRIPTS);
	runInContext('globalThis.__notes = []; updateConnectionStatus = () => {}; updateDebugInfo = () => {}; addDebugMessage = (text) => __notes.push(text);', panel);

	const openPanel = () => {
		const port = {
			name: 'panel',
			postMessage: (message) => panel.handlePanelMessage(message),
			onMessage: { addListener: (listener) => (port.send = listener), removeListener() {} },
			onDisconnect: ignored,
		};
		listeners.connect(port);
		port.send({ name: 'init', tabId: 1 });
	};
	const send = (message, sender = { tab: { id: 1 } }) => listeners.message(message, sender, () => {});
	const shown = () => runInContext('JSON.stringify(eventGroups)', panel);
	return { lines, openPanel, panel, send, shown };
}

function expectNoSecret(lines) {
	// A control: the console was really recorded, so an empty list can't pass as a clean one.
	expect(lines.length).toBeGreaterThan(0);
	for (const secret of Object.values(SECRETS)) expect(lines.filter((line) => line.includes(secret))).toEqual([]);
}

test('a captured request reaches the panel whole and no console line holds its secrets', async () => {
	const { lines, openPanel, send, shown } = await loadBoth();
	openPanel();
	send({ type: 'HTMX_EVENT', data: capturedEvent() });
	for (const secret of Object.values(SECRETS)) expect(shown()).toContain(secret);
	expect(lines.some((line) => line.includes('HTMX_EVENT'))).toBe(true);
	expectNoSecret(lines);
});

test('events held until the panel opens are not logged either', async () => {
	const { lines, openPanel, send, shown } = await loadBoth();
	send({ type: 'HTMX_EVENT', data: capturedEvent() });
	expect(shown()).toBe('{}');
	openPanel();
	expect(shown()).toContain(SECRETS.password);
	expectNoSecret(lines);
});

test('messages of every other type are logged by type alone', async () => {
	const { lines, openPanel, panel, send } = await loadBoth();
	const data = capturedEvent();
	send({ type: 'UNSEEN', data }); // No panel is connected yet.
	openPanel();
	for (const type of ['UNSEEN', 'TEST_CONFIRMATION', 'CONNECTION_TEST']) send({ type, data });
	send({ type: 'ERROR', error: SECRETS.password, source: 'content-script' });
	send({ type: 'TEST', data: SECRETS.queryToken }, {});
	send({ type: 'TEST', data: SECRETS.queryToken });
	panel.handlePanelMessage({ type: 'HTMX_EVENT_FOR_PANEL', extra: data });
	expect(lines.some((line) => line.includes('Unknown message type UNSEEN'))).toBe(true);
	// The panel still shows an error's text and a test's data.
	expect(runInContext('__notes.join()', panel)).toContain(SECRETS.password);
	expectNoSecret(lines);
});

test('an event the panel does not list is not logged with its content', async () => {
	const { lines, panel, shown } = await loadBoth();
	panel.handleHtmxEvent({ type: 'htmx:load', detail: {}, stray: capturedEvent() });
	panel.handleHtmxEvent(SECRETS.password);
	expect(shown()).toBe('{}');
	expectNoSecret(lines);
});
