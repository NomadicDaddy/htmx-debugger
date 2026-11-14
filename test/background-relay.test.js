import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import { createContext, runInContext } from 'node:vm';

// background.js's relay limits: the 1000-message queue keeps the newest, each tab holds at most
// 250 events for a panel that isn't open yet, tabs never share them, and a panel's registration
// replays its tab's held events in order and then forgets them. Each limit is checked after a
// control proving that, in the same harness, an event does reach a panel.
const source = readFileSync(new URL('../background.js', import.meta.url), 'utf8');

function load() {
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
			tabs: {
				onRemoved: capture('removed'),
				onUpdated: capture('updated'),
			},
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
	runInContext(source, context);
	// A panel port for one tab, recording what reaches it.
	const openPanel = (tabId) => {
		const received = [];
		const port = {
			name: 'panel',
			postMessage: (message) => received.push(message),
			onMessage: { addListener: (listener) => (port.send = listener), removeListener() {} },
			onDisconnect: { addListener() {} },
		};
		listeners.connect(port);
		port.send({ name: 'init', tabId });
		return received.filter.bind(received, (message) => message.type === 'HTMX_EVENT_FOR_PANEL');
	};
	const send = (tabId, n) => listeners.message({ type: 'HTMX_EVENT', data: { n } }, { tab: { id: tabId } }, () => {});
	// Lets the relay's scheduled drains run: each round advances past the interval and fires the
	// timers due, so queued messages are processed within their per-interval budget.
	const drainOut = () => {
		for (let round = 0; round < 20 && timers.length > 0; round++) {
			clock.now += 1000;
			timers.splice(0).forEach((timer) => timer.callback());
		}
	};
	return { context, openPanel, send, drainOut, timers };
}

const numbers = (events) => events.map((event) => event.data.n);

test('a registered panel receives its tab events directly', () => {
	const { openPanel, send } = load();
	const events = openPanel(1);
	send(1, 'a');
	expect(numbers(events())).toEqual(['a']);
});

test('the message queue holds at most 1000, dropping the oldest', () => {
	const { context, openPanel, send, drainOut } = load();
	const events = openPanel(1);
	// Hold processing, as while a batch is still running, so the queue itself has to bound them.
	runInContext('isProcessingQueue = true', context);
	for (let n = 0; n < 1001; n++) send(1, n);
	expect(runInContext('messageQueue.length', context)).toBe(1000);
	expect(runInContext('messageQueue[0].message.data.n', context)).toBe(1);
	runInContext('isProcessingQueue = false; drainQueue()', context);
	drainOut();
	expect(numbers(events()).slice(0, 3)).toEqual([1, 2, 3]);
});

test('a tab holds at most 250 events for a closed panel, replays them in order, then forgets them', () => {
	const { context, openPanel, send, drainOut } = load();
	for (let n = 0; n < 260; n++) send(7, n);
	for (let n = 0; n < 3; n++) send(8, `other-${n}`);
	// The relay budget processes 100 per interval, so the rest drain across the next ones.
	drainOut();
	expect(runInContext('pendingEvents[7].events.length', context)).toBe(250);
	expect(runInContext('pendingEvents[8].events.length', context)).toBe(3);
	const events = openPanel(7);
	const expected = Array.from({ length: 250 }, (_, i) => i + 10);
	expect(numbers(events())).toEqual(expected);
	expect(runInContext('7 in pendingEvents', context)).toBe(false);
	expect(runInContext('pendingEvents[8].events.length', context)).toBe(3);
	send(7, 'live');
	expect(numbers(events()).at(-1)).toBe('live');
	expect(numbers(events()).length).toBe(251);
});
