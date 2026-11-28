import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import { createContext, runInContext } from 'node:vm';

// audit-techdebt-1794579879: one envelope per hop. content.js sends a captured event to the
// background as HTMX_EVENT; the background forwards it to the panel as HTMX_EVENT_FOR_PANEL. The
// htmx event name, htmx 2 camel-case or htmx 4 colon-separated, travels inside data.type. The
// old aliases (a raw htmx:* message type at the background, HTMX_EVENT or HTMX_DEBUG_INFO at the
// panel) no longer enter captured-event handling.
const backgroundSource = readFileSync(new URL('../background.js', import.meta.url), 'utf8');
const a11ySource = readFileSync(new URL('../panel-a11y.js', import.meta.url), 'utf8');
const panelSource = readFileSync(new URL('../panel.js', import.meta.url), 'utf8');

function loadBackground() {
	const listeners = {};
	const capture = (name) => ({ addListener: (listener) => (listeners[name] = listener) });
	const timers = [];
	const clock = { now: 1_000_000 };
	class ClockDate extends Date {
		static now() {
			return clock.now;
		}
	}
	const context = createContext({
		chrome: {
			runtime: {
				onConnect: capture('connect'),
				onMessage: capture('message'),
				onInstalled: { addListener() {} },
				onUpdateAvailable: { addListener() {} },
			},
			tabs: { onRemoved: capture('removed'), onUpdated: capture('updated') },
			alarms: { create() {}, onAlarm: { addListener() {} } },
		},
		console: { log() {}, warn() {}, error() {} },
		Date: ClockDate,
		setTimeout: (callback, ms) => {
			const entry = { callback, ms };
			timers.push(entry);
			return entry;
		},
		clearTimeout: (entry) => {
			const index = timers.indexOf(entry);
			if (index !== -1) timers.splice(index, 1);
		},
		setInterval: () => 1,
		clearInterval() {},
		addEventListener() {},
	});
	runInContext(backgroundSource, context);
	const received = [];
	const port = {
		name: 'panel',
		postMessage: (message) => received.push(message),
		onMessage: { addListener: (listener) => (port.send = listener), removeListener() {} },
		onDisconnect: { addListener() {} },
	};
	listeners.connect(port);
	port.send({ name: 'init', tabId: 7 });
	const send = (message) => listeners.message(message, { tab: { id: 7 } }, () => {});
	const drainOut = () => {
		for (let round = 0; round < 20 && timers.length > 0; round++) {
			clock.now += 1000;
			timers.splice(0).forEach((timer) => timer.callback());
		}
	};
	const captured = () => received.filter((message) => message.type === 'HTMX_EVENT_FOR_PANEL');
	return { send, drainOut, captured };
}

function loadPanel() {
	const inert = { addEventListener() {}, classList: { add() {}, remove() {}, toggle() {} } };
	const context = createContext({
		chrome: {
			devtools: {
				inspectedWindow: { tabId: 1, eval: (expression, callback) => callback(1) },
				network: { onNavigated: { addListener() {} } },
			},
			runtime: {
				connect: () => ({ onMessage: { addListener() {} }, onDisconnect: { addListener() {} }, postMessage() {} }),
			},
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
	runInContext('updateConnectionStatus = () => {}; updateDebugInfo = () => {}; addDebugMessage = () => {};', context);
	return context;
}

const target = { tagName: 'DIV', id: 'out', className: '', attributes: [] };

test('the background forwards HTMX_EVENT to the panel as HTMX_EVENT_FOR_PANEL, keeping data.type', () => {
	const { send, drainOut, captured } = loadBackground();
	send({ type: 'HTMX_EVENT', data: { type: 'htmx:afterRequest', target } });
	send({ type: 'HTMX_EVENT', data: { type: 'htmx:after:request', target } });
	drainOut();
	expect(captured().map((message) => message.data.type)).toEqual(['htmx:afterRequest', 'htmx:after:request']);
});

test('a raw htmx:* message type is no longer treated as a captured event by the background', () => {
	const { send, drainOut, captured } = loadBackground();
	send({ type: 'HTMX_EVENT', data: { type: 'htmx:load', target } });
	send({ type: 'htmx:load', data: { type: 'htmx:load', target } });
	drainOut();
	expect(captured().map((message) => message.data.type)).toEqual(['htmx:load']);
});

test('the panel takes HTMX_EVENT_FOR_PANEL as a captured event, and only that envelope', () => {
	const context = loadPanel();
	context.handlePanelMessage({ type: 'HTMX_EVENT', data: { type: 'htmx:load', target: { ...target, id: 'a' } } });
	context.handlePanelMessage({ type: 'HTMX_DEBUG_INFO', data: { type: 'htmx:load', target: { ...target, id: 'b' } } });
	expect(runInContext('Object.keys(eventGroups)', context)).toEqual([]);
	context.handlePanelMessage({ type: 'HTMX_EVENT_FOR_PANEL', data: { type: 'htmx:load', target: { ...target, id: 'c' } } });
	expect(runInContext('Object.keys(eventGroups)', context)).toEqual(['c']);
});
