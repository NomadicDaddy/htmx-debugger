import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { setImmediate } from 'node:timers';
import { URL } from 'node:url';
import { createContext, runInContext } from 'node:vm';

const coreSource = readFileSync(new URL('../capture-core.js', import.meta.url), 'utf8');
const source = readFileSync(new URL('../content.js', import.meta.url), 'utf8');

// audit-architecture-1794579033 and audit-data-architecture-1794580242: one connection
// verification at a time, shared by every caller and owning one retry timer — quick retries at
// the send-retry rhythm first, then a capped interval. A sustained failure must keep a constant,
// small number of pending timers and a bounded number of checks, not one growing retry chain per
// overlapping caller; recovery and invalidation must settle the shared operation.
class CheckElement {
	get attributes() {
		return [{ name: 'id', value: 'get' }];
	}

	get tagName() {
		return 'BUTTON';
	}
}

async function mountCheckingConnection() {
	const listeners = new Map();
	const documentListeners = new Map();
	const timers = [];
	const checks = [];
	const clock = { now: 1_000_000 };
	const state = { failing: false, invalidated: false };
	const settle = () => new Promise((resolve) => setImmediate(resolve));
	const chrome = {
		runtime: {
			id: 'test-extension',
			onMessage: { addListener() {} },
			sendMessage(message, callback) {
				checks.push(message.type);
				const error = state.invalidated
					? { message: 'Extension context invalidated.' }
					: state.failing && message.type === 'CONNECTION_TEST'
						? { message: 'Could not establish connection. Receiving end does not exist.' }
						: undefined;
				globalThis.queueMicrotask(() => {
					chrome.runtime.lastError = error;
					try {
						callback?.();
					} finally {
						chrome.runtime.lastError = undefined;
					}
				});
			},
		},
	};
	class ClockDate extends Date {
		static now() {
			return clock.now;
		}
	}
	const context = createContext({
		chrome,
		console: { log() {}, warn() {}, error() {} },
		Date: ClockDate,
		document: {
			readyState: 'loading',
			addEventListener: (name, listener) => documentListeners.set(name, listener),
			body: { addEventListener: (name, listener) => listeners.set(name, listener) },
		},
		Element: CheckElement,
		Event: globalThis.Event,
		Response: globalThis.Response,
		window: { addEventListener() {} },
		queueMicrotask: (cb) => globalThis.queueMicrotask(cb),
		setTimeout: (callback, ms) => {
			const entry = { callback, ms };
			timers.push(entry);
			return entry;
		},
		clearTimeout: (entry) => {
			const index = timers.indexOf(entry);
			if (index !== -1) timers.splice(index, 1);
		},
	});
	runInContext(coreSource, context);
	runInContext(source, context);
	documentListeners.get('DOMContentLoaded')();
	await settle();
	// Runs every timer that falls due within the next `budget` simulated milliseconds, earliest
	// first, sampling after each step.
	const advance = async (budget, sample) => {
		let elapsed = 0;
		while (elapsed < budget && timers.length > 0) {
			const soonest = Math.min(...timers.map((timer) => timer.ms));
			if (elapsed + soonest > budget) break;
			elapsed += soonest;
			for (const timer of timers) timer.ms -= soonest;
			const due = timers.filter((timer) => timer.ms === 0);
			timers.splice(0, timers.length, ...timers.filter((timer) => timer.ms > 0));
			due.forEach((timer) => timer.callback());
			await settle();
			sample?.();
		}
	};
	const fire = (type) => listeners.get(type)({ type, timeStamp: 1, target: new CheckElement(), detail: {} });
	return { advance, timers, checks, state, fire, settle };
}

test('a sustained connection failure holds one verification and one periodic timer, not growing chains', async () => {
	const { advance, timers, checks, state } = await mountCheckingConnection();
	state.failing = true;
	let maxPending = 0;
	await advance(120_000, () => {
		maxPending = Math.max(maxPending, timers.length);
	});
	// One owned verification retry timer and one periodic check, throughout — the chains used to
	// accumulate a new one per overlapping caller, reaching 25 timers in 120 seconds.
	expect(maxPending).toBe(2);
	// The verification keeps retrying, but bounded: quick attempts first, then the capped interval.
	const connectionTests = checks.filter((type) => type === 'CONNECTION_TEST').length;
	expect(connectionTests).toBeGreaterThan(5);
	expect(connectionTests).toBeLessThanOrEqual(15);
	expect(timers.length).toBe(2);
});

test('a sustained failure recovers once the background answers again', async () => {
	const { advance, timers, checks, state, fire, settle } = await mountCheckingConnection();
	state.failing = true;
	await advance(120_000);
	state.failing = false;
	await advance(20_000);
	expect(checks.filter((type) => type === 'HTMX_EVENT').length).toBe(0);
	fire('htmx:load');
	await settle();
	expect(checks.filter((type) => type === 'HTMX_EVENT').length).toBe(1);
	// The verification released on success, so only the periodic check remains pending.
	expect(timers.length).toBe(1);
});

test('invalidation during a sustained failure settles the verification and leaves nothing scheduled', async () => {
	const { advance, timers, checks, state } = await mountCheckingConnection();
	state.failing = true;
	await advance(10_000);
	const checksBefore = checks.length;
	state.invalidated = true;
	await advance(20_000);
	expect(timers.length).toBe(0);
	await advance(60_000);
	expect(timers.length).toBe(0);
	expect(checks.length).toBe(checksBefore + 1);
});
