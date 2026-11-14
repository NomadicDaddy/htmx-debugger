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
	const navigate = (tabId) => listeners.updated(tabId, { status: 'loading' });
	const replayed = (events) => events().map((message) => message.data.n);
	return { context, openPanel, send, closeTab, navigate, replayed };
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

test('a navigation with no later event from that document replays nothing to the panel', () => {
	const { context, openPanel, send, navigate, replayed } = load();
	send(7, 'old-1', 500_000);
	send(7, 'old-2', 500_000);
	expect(runInContext('pendingEvents[7].events.length', context)).toBe(2);
	// Changed expectation (Jimmy, on Roger #49116): the navigation marks the buffer rather than
	// dropping it, because a same-document navigation reports 'loading' too. Unconfirmed, it is
	// dropped when a panel connects instead of replaying a page the tab may have left.
	navigate(7);
	expect(runInContext('pendingEvents[7].navigated', context)).toBe(true);
	const events = openPanel(7);
	expect(replayed(events)).toEqual([]);
	expect(runInContext('7 in pendingEvents', context)).toBe(false);
});

test('late messages from an earlier document never replay beside the next one', () => {
	const { context, openPanel, send, navigate, replayed } = load();
	send(7, 'old-1', 500_000);
	navigate(7);
	// Changed expectation (Jimmy, on Morticia #49102): a navigation notice no longer retires the
	// document by time, because same-document navigations report 'loading' too. So a late message
	// from the page just left may join the buffer, but only until the next document's first event.
	send(7, 'late-1', 500_000);
	send(7, 'late-2', 500_000);
	// The current document's events supersede them and replay to the panel that connects later.
	send(7, 'new-1', 2_000_000);
	send(7, 'new-2', 2_000_000);
	const events = openPanel(7);
	expect(replayed(events)).toEqual(['new-1', 'new-2']);
	expect(runInContext('7 in pendingEvents', context)).toBe(false);
});

test('once a newer document is seen, an earlier one is refused even after a navigation', () => {
	const { context, send, navigate } = load();
	send(7, 'a-1', 500_000);
	send(7, 'b-1', 1_500_000);
	navigate(7);
	send(7, 'a-late', 500_000);
	expect(runInContext('pendingEvents[7].events.map((event) => event.data.n)', context)).toEqual(['b-1']);
});

test("a same-document navigation keeps that document's whole history", () => {
	const { context, openPanel, send, navigate, replayed } = load();
	// hx-push-url or a hash change can report 'loading' without a new document; htmx fires its own
	// event after the push, and that event confirms the document is unchanged.
	send(7, 'before-push', 500_000);
	navigate(7);
	send(7, 'after-push-1', 500_000);
	send(7, 'after-push-2', 500_000);
	expect(runInContext('pendingEvents[7].navigated', context)).toBe(false);
	const events = openPanel(7);
	expect(replayed(events)).toEqual(['before-push', 'after-push-1', 'after-push-2']);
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
