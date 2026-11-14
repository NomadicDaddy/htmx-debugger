import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import { createContext, runInContext } from 'node:vm';

// audit-data-architecture-1794580242: the relay's 100-message rate limit is one shared budget
// across every arrival in an interval, not a fresh allowance per pass. More than 100 messages
// submitted at one clock value must process 100 and wait; arrivals during the wait cannot bypass
// it or stack a second drain; the queue keeps the newest 1000 on overflow; and everything left
// drains in order across the following intervals.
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
	// A panel port for one tab, recording what reaches it in order.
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
	// One step of the clock past the relay interval, firing whatever drain is scheduled.
	const advance = () => {
		clock.now += 1000;
		timers.splice(0).forEach((timer) => timer.callback());
	};
	const replayed = (events) => events().map((message) => message.data.n);
	return { context, openPanel, send, advance, replayed, timers };
}

test('more than 100 messages at one clock value process 100 and wait, with one owned drain', () => {
	const { context, openPanel, send, advance, replayed, timers } = load();
	const events = openPanel(2);
	for (let n = 0; n < 350; n++) send(2, n);
	// Only the interval's budget has been spent, and exactly one drain is scheduled for the rest.
	expect(replayed(events)).toHaveLength(100);
	expect(runInContext('messageQueue.length', context)).toBe(250);
	expect(timers.length).toBe(1);
	// New arrivals during the wait neither bypass the interval nor stack a second drain.
	for (let n = 350; n < 400; n++) send(2, n);
	expect(timers.length).toBe(1);
	expect(runInContext('messageQueue.length', context)).toBe(300);
	// Each subsequent interval processes at most 100 more, in order, until the queue drains.
	advance();
	expect(replayed(events)).toHaveLength(200);
	expect(runInContext('messageQueue.length', context)).toBe(200);
	expect(timers.length).toBe(1);
	advance();
	advance();
	advance();
	expect(replayed(events)).toHaveLength(400);
	expect(runInContext('messageQueue.length', context)).toBe(0);
});

test('a drain that fires before the budget renews schedules the next one', () => {
	const { context, openPanel, send, advance, replayed, timers } = load();
	const events = openPanel(5);
	for (let n = 0; n < 150; n++) send(5, n);
	expect(timers.length).toBe(1);
	// The timer fires with the clock not yet past the interval (Morticia #49102): the budget still
	// reads 0, so the drain must re-arm itself rather than keep a stale handle and wait for an arrival.
	timers.splice(0).forEach((timer) => timer.callback());
	expect(replayed(events)).toHaveLength(100);
	expect(timers.length).toBe(1);
	advance();
	expect(replayed(events)).toHaveLength(150);
	expect(runInContext('messageQueue.length', context)).toBe(0);
});

test('the queue keeps the newest 1000 on overflow, oldest dropped first', () => {
	const { context, send } = load();
	// Hold processing, as while a batch is still running, so the queue itself has to bound them.
	runInContext('isProcessingQueue = true', context);
	for (let n = 0; n < 1001; n++) send(3, n);
	expect(runInContext('messageQueue.length', context)).toBe(1000);
	expect(runInContext('messageQueue[0].message.data.n', context)).toBe(1);
	expect(runInContext('messageQueue.at(-1).message.data.n', context)).toBe(1000);
});

test('a queue draining across intervals keeps the oldest-first order', () => {
	const { context, openPanel, send, advance, replayed } = load();
	const events = openPanel(4);
	for (let n = 0; n < 120; n++) send(4, n);
	expect(replayed(events)).toHaveLength(100);
	advance();
	expect(replayed(events)).toHaveLength(120);
	// The order survived the wait: the first 100 are the first sent, the tail follows in step.
	expect(replayed(events).slice(0, 3)).toEqual([0, 1, 2]);
	expect(replayed(events).slice(-2)).toEqual([118, 119]);
	expect(runInContext('messageQueue.length', context)).toBe(0);
});
