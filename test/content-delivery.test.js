import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { setImmediate } from 'node:timers';
import { URL } from 'node:url';
import { createContext, runInContext } from 'node:vm';

// remediation-20261113-htmx4-first-request-untimed-in-native-panel: the native pass saw a whole
// request's events except finally:request never reach the panel. One failed send set isConnected
// false, and sendMessage then dropped every event until a reconnect round trip finished.
const coreSource = readFileSync(new URL('../capture-core.js', import.meta.url), 'utf8');
const source = readFileSync(new URL('../content.js', import.meta.url), 'utf8');

class TestElement {
	get attributes() {
		return [{ name: 'id', value: 'get' }];
	}

	get tagName() {
		return 'BUTTON';
	}
}

// failNext: the next HTMX_EVENT send reports a transient runtime error.
async function mount() {
	const listeners = new Map();
	const documentListeners = new Map();
	const delivered = [];
	const deliveredTimes = [];
	const held = [];
	const timers = [];
	const state = { failNext: false, lastError: undefined };
	const chrome = {
		runtime: {
			id: 'test-extension',
			onMessage: { addListener() {} },
			get lastError() {
				return state.lastError;
			},
			// Like Chrome: the callback runs later, and lastError is set only while it runs.
			sendMessage(message, callback) {
				// hold: keep the send unanswered until releaseNext(), like a worker that hasn't
				// replied yet. It counts as delivered only if it is answered without an error.
				if (state.hold && message.type === 'HTMX_EVENT') {
					held.push((ok) => {
						if (ok) deliveredTimes.push(message.data.eventTime);
						state.lastError = ok ? undefined : { message: 'Could not establish connection. Receiving end does not exist.' };
						try {
							callback?.();
						} finally {
							state.lastError = undefined;
						}
					});
					return;
				}
				const failAlways = message.type === 'HTMX_EVENT' && message.data.type === state.failAlways;
				const fail = failAlways || (message.type === 'HTMX_EVENT' && state.failNext);
				if (fail && !failAlways) state.failNext = false;
				if (!fail && message.type === 'HTMX_EVENT') {
					delivered.push(message.data.type);
					deliveredTimes.push(message.data.eventTime);
				}
				globalThis.queueMicrotask(() => {
					state.lastError = fail ? { message: 'The message port closed before a response was received.' } : undefined;
					try {
						callback?.();
					} finally {
						state.lastError = undefined;
					}
				});
			},
		},
	};
	const document = {
		readyState: 'loading',
		addEventListener(name, listener) {
			documentListeners.set(name, listener);
		},
		body: {
			addEventListener(name, listener) {
				listeners.set(name, listener);
			},
		},
	};
	const context = createContext({
		chrome,
		console: { log() {}, warn() {}, error() {} },
		Date,
		document,
		Element: TestElement,
		Event: globalThis.Event,
		Response: globalThis.Response,
		window: { addEventListener() {} },
		queueMicrotask: (cb) => globalThis.queueMicrotask(cb),
		setTimeout: (cb) => timers.push(cb),
		clearTimeout() {},
	});
	runInContext(coreSource, context);
	runInContext(source, context);
	documentListeners.get('DOMContentLoaded')();
	await new Promise((resolve) => setImmediate(resolve));
	const fire = (type, timeStamp = Math.random() * 1000) => listeners.get(type)({ type, timeStamp, target: new TestElement(), detail: {} });
	// Answer the held sends one at a time, as the worker would, until none are left.
	// failFirst answers the first held send with an error; a retry it schedules is run too.
	const releaseAll = async ({ failFirst = false } = {}) => {
		let first = true;
		for (let step = 0; step < 5000 && (held.length || timers.length); step++) {
			if (held.length) {
				held.shift()(!(failFirst && first));
				first = false;
			} else {
				for (const cb of timers.splice(0, 1)) cb();
			}
			await new Promise((resolve) => setImmediate(resolve));
		}
	};
	// The periodic connection check re-arms itself, so run a bounded number of rounds.
	const runTimers = async () => {
		for (let round = 0; round < 5; round++) {
			const due = timers.splice(0);
			for (const cb of due) cb();
			await new Promise((resolve) => setImmediate(resolve));
		}
	};
	return { fire, delivered, deliveredTimes, state, runTimers, releaseAll };
}

test('a transient send failure loses no later events; they arrive once the connection is back', async () => {
	const { fire, delivered, state, runTimers } = await mount();
	state.failNext = true;
	for (const type of ['htmx:config:request', 'htmx:before:request', 'htmx:after:request', 'htmx:finally:request']) fire(type);
	await runTimers();
	// The failed event is retried too, so all four arrive, in order.
	expect(delivered).toEqual(['htmx:config:request', 'htmx:before:request', 'htmx:after:request', 'htmx:finally:request']);
});

test('events sent while connected go out in order, one in flight at a time', async () => {
	const { fire, delivered } = await mount();
	for (const type of ['htmx:config:request', 'htmx:before:request', 'htmx:after:request']) fire(type);
	// Only the first is in flight until its callback; the rest follow without a timer.
	expect(delivered).toEqual(['htmx:config:request']);
	await new Promise((resolve) => setImmediate(resolve));
	expect(delivered).toEqual(['htmx:config:request', 'htmx:before:request', 'htmx:after:request']);
});

test('a message that keeps failing is given up after three attempts, and the rest still arrive', async () => {
	const { fire, delivered, state, runTimers } = await mount();
	state.failAlways = 'htmx:before:request';
	for (const type of ['htmx:config:request', 'htmx:before:request', 'htmx:after:request']) fire(type);
	await runTimers();
	expect(delivered).toEqual(['htmx:config:request', 'htmx:after:request']);
});

// Roger #46327: with one send in flight and the outbox full, eviction must drop the oldest UNSENT
// message, and the in-flight one must still settle itself, losing nothing else.
test('outbox overflow drops the oldest unsent message, never the one in flight', async () => {
	const { fire, deliveredTimes, state, releaseAll } = await mount();
	state.hold = true;
	// Event 0 goes in flight and is held; events 1..500 queue behind it; event 500 overflows
	// the 500-message outbox, so event 1 (the oldest unsent) is the one dropped.
	for (let i = 0; i <= 500; i++) fire('htmx:after:request', i);
	expect(deliveredTimes).toEqual([]);
	await releaseAll();
	const expected = [0];
	for (let i = 2; i <= 500; i++) expected.push(i);
	expect(deliveredTimes).toEqual(expected);
});

test('an in-flight send that fails after an overflow is still retried, not lost', async () => {
	const { fire, deliveredTimes, state, releaseAll } = await mount();
	state.hold = true;
	for (let i = 0; i <= 500; i++) fire('htmx:after:request', i);
	// Event 0's send fails; it must stay at the head and be retried, then the rest follow.
	await releaseAll({ failFirst: true });
	const expected = [0];
	for (let i = 2; i <= 500; i++) expected.push(i);
	expect(deliveredTimes).toEqual(expected);
});
