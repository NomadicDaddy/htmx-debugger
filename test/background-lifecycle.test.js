import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import { createContext, runInContext } from 'node:vm';

// audit-data-architecture-1794580242, audit-code-quality-1794580819 and
// audit-architecture-1794579033: pending replay data expires with the tab and the document.
// Closing a tab drops its pending buffer, its queued messages and its heartbeat state; a
// navigation drops what the previous document held pending and refuses that document's late
// messages, while the current document's events still replay to the panel that connects later.
const source = readFileSync(new URL('../background.js', import.meta.url), 'utf8');

// A document's identity is the content script's load time, so the clock must be controllable for
// a test to say which document is the earlier and which is the current one.
function load() {
	const listeners = {};
	const capture = (name) => ({ addListener: (listener) => (listeners[name] = listener) });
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
		setTimeout() {},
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
	const send = (tabId, n, documentId) => {
		const message = { type: 'HTMX_EVENT', data: { n } };
		if (documentId !== undefined) message.documentId = documentId;
		listeners.message(message, { tab: { id: tabId } }, () => {});
	};
	const closeTab = (tabId) => listeners.removed(tabId);
	// The connection check every page's content script sends at init, stamped with its document.
	const announce = (tabId, documentId) => listeners.message({ type: 'CONNECTION_TEST', documentId, data: {} }, { tab: { id: tabId } }, () => {});
	const replayed = (events) => events().map((message) => message.data.n);
	return { context, openPanel, send, closeTab, announce, replayed, listeners };
}

test('closing a tab drops its pending events, its queued messages and its heartbeat state', () => {
	const { context, openPanel, send, closeTab, replayed } = load();
	send(7, 'a');
	send(7, 'b');
	send(8, 'c');
	expect(runInContext('pendingEvents[7].events.length', context)).toBe(2);
	// Hold processing, as while a batch is still running, so messages for tab 7 sit in the queue.
	runInContext('isProcessingQueue = true', context);
	send(7, 'held-1');
	send(8, 'held-2');
	closeTab(7);
	expect(runInContext('7 in pendingEvents', context)).toBe(false);
	expect(runInContext('messageQueue.some((entry) => entry.sender.tab.id === 7)', context)).toBe(false);
	// Delayed processing cannot recreate the closed tab's buffer.
	runInContext('isProcessingQueue = false; drainQueue()', context);
	expect(runInContext('7 in pendingEvents', context)).toBe(false);
	// The surviving tab still replays, in order, and only its own events.
	const events = openPanel(8);
	expect(replayed(events)).toEqual(['c', 'held-2']);
	expect(runInContext('8 in pendingEvents', context)).toBe(false);
});

test('closing a tab with a panel clears its connection and heartbeat state', () => {
	const { context, openPanel, closeTab } = load();
	openPanel(9);
	expect(runInContext('9 in connections', context)).toBe(true);
	expect(runInContext('9 in heartbeatIntervals', context)).toBe(true);
	closeTab(9);
	expect(runInContext('9 in connections', context)).toBe(false);
	expect(runInContext('9 in heartbeatIntervals', context)).toBe(false);
});

test('a new page retires the held events when it announces itself, even with no htmx', () => {
	const { context, openPanel, send, announce, replayed } = load();
	send(7, 'old-1', 500_000);
	send(7, 'old-2', 500_000);
	expect(runInContext('pendingEvents[7].events.length', context)).toBe(2);
	// Changed design (Jimmy, on Morticia #49119 and Roger #49116): the next document's connection
	// check retires the buffer, not a tabs.onUpdated 'loading' notice, which a same-document
	// navigation can report too.
	announce(7, 2_000_000);
	expect(runInContext('7 in pendingEvents', context)).toBe(false);
	const events = openPanel(7);
	expect(replayed(events)).toEqual([]);
});

test('a panel that connects while the new page check is still queued replays nothing old', () => {
	const { context, openPanel, send, announce, replayed } = load();
	send(7, 'old-1', 500_000);
	// A busy interval (Roger #49138): the new page's check waits in the rate-limited queue while
	// the panel's init arrives on its own port and flushes at once.
	runInContext('isProcessingQueue = true', context);
	announce(7, 2_000_000);
	expect(runInContext('messageQueue.length', context)).toBe(1);
	// The check is noted on arrival (Morticia #49141), so the old page is retired before it waits.
	expect(runInContext('7 in pendingEvents', context)).toBe(false);
	const events = openPanel(7);
	expect(replayed(events)).toEqual([]);
});

test('a new page check evicted from a full queue by other tabs still retires the old page', () => {
	const { context, openPanel, send, announce, replayed } = load();
	send(7, 'old-1', 500_000);
	runInContext('isProcessingQueue = true', context);
	announce(7, 2_000_000);
	// Roger #49159: the queue is shared, and 1000 messages from another tab push the check out.
	for (let n = 0; n < 1000; n++) send(8, `other-${String(n)}`);
	expect(runInContext('messageQueue.some((entry) => entry.sender.tab.id === 7)', context)).toBe(false);
	const events = openPanel(7);
	expect(replayed(events)).toEqual([]);
});

test('late messages from a page the tab left are refused once the next one announces itself', () => {
	const { context, openPanel, send, announce, replayed } = load();
	send(7, 'old-1', 500_000);
	announce(7, 2_000_000);
	send(7, 'late-1', 500_000);
	expect(runInContext('7 in pendingEvents', context)).toBe(false);
	// The current document's events buffer and replay to the panel that connects later.
	send(7, 'new-1', 2_000_000);
	send(7, 'new-2', 2_000_000);
	const events = openPanel(7);
	expect(replayed(events)).toEqual(['new-1', 'new-2']);
	expect(runInContext('7 in pendingEvents', context)).toBe(false);
});

test('a connection check from the same document keeps what it holds', () => {
	const { context, send, announce } = load();
	send(7, 'a-1', 500_000);
	announce(7, 500_000);
	expect(runInContext('pendingEvents[7].events.map((event) => event.data.n)', context)).toEqual(['a-1']);
});

test("a same-document navigation keeps that document's whole history", () => {
	const { openPanel, send, replayed, listeners } = load();
	// hx-push-url or a hash change can report 'loading' without a new document. The background
	// listens for no such notice, so the document's history before the push stays with it.
	send(7, 'before-push', 500_000);
	expect(listeners.updated).toBeUndefined();
	send(7, 'after-push', 500_000);
	const events = openPanel(7);
	expect(replayed(events)).toEqual(['before-push', 'after-push']);
});

test('an event from a newer document supersedes the earlier one without a navigation notice', () => {
	const { context, send } = load();
	send(7, 'old-1', 500_000);
	send(7, 'new-1', 2_000_000);
	expect(runInContext('pendingEvents[7].events.map((event) => event.data.n)', context)).toEqual(['new-1']);
	// A late message from the superseded document cannot join it or bring its events back.
	send(7, 'late-1', 500_000);
	expect(runInContext('pendingEvents[7].events.map((event) => event.data.n)', context)).toEqual(['new-1']);
});
