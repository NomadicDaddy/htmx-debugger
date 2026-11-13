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
				const failAlways = message.type === 'HTMX_EVENT' && message.data.type === state.failAlways;
				const fail = failAlways || (message.type === 'HTMX_EVENT' && state.failNext);
				if (fail && !failAlways) state.failNext = false;
				if (!fail && message.type === 'HTMX_EVENT') delivered.push(message.data.type);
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
		queueMicrotask: (cb) => globalThis.queueMicrotask(cb),
		setTimeout: (cb) => timers.push(cb),
	});
	runInContext(coreSource, context);
	runInContext(source, context);
	documentListeners.get('DOMContentLoaded')();
	await new Promise((resolve) => setImmediate(resolve));
	const fire = (type) => listeners.get(type)({ type, timeStamp: Math.random() * 1000, target: new TestElement(), detail: {} });
	// The periodic connection check re-arms itself, so run a bounded number of rounds.
	const runTimers = async () => {
		for (let round = 0; round < 5; round++) {
			const due = timers.splice(0);
			for (const cb of due) cb();
			await new Promise((resolve) => setImmediate(resolve));
		}
	};
	return { fire, delivered, state, runTimers };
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
