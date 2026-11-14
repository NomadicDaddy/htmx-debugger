import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { setImmediate } from 'node:timers';
import { URL } from 'node:url';
import { createContext, runInContext } from 'node:vm';

// content.js's safety limits: the capture window, the error circuit breaker, one warning for
// payloads that can't be cloned, and a full stop once the extension context is gone. Each limit
// is checked after a control proving that, in the same harness, an ordinary event does arrive.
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

const settle = () => new Promise((resolve) => setImmediate(resolve));

async function mount() {
	const listeners = new Map();
	const documentListeners = new Map();
	const windowListeners = new Map();
	const sent = [];
	const documentIds = [];
	const checkIds = [];
	const warnings = [];
	const timers = [];
	const clock = { now: 1_000_000 };
	// fail: the error the next HTMX_EVENT send reports, kept until cleared.
	const state = { fail: null, lastError: undefined };
	const chrome = {
		runtime: {
			id: 'test-extension',
			onMessage: { addListener() {} },
			get lastError() {
				return state.lastError;
			},
			sendMessage(message, callback) {
				const error = message.type === 'HTMX_EVENT' ? state.fail : null;
				if (!error) {
					sent.push(message.type === 'HTMX_EVENT' ? message.data.type : message.type);
					if (message.type === 'HTMX_EVENT') documentIds.push(message.documentId);
					if (message.type === 'CONNECTION_TEST') checkIds.push(message.documentId);
				}
				globalThis.queueMicrotask(() => {
					state.lastError = error ?? undefined;
					try {
						callback?.();
					} finally {
						state.lastError = undefined;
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
		console: { log() {}, warn: (...args) => warnings.push(args), error() {} },
		Date: ClockDate,
		document: {
			readyState: 'loading',
			addEventListener: (name, listener) => documentListeners.set(name, listener),
			body: { addEventListener: (name, listener) => listeners.set(name, listener) },
		},
		Element: TestElement,
		Event: globalThis.Event,
		Response: globalThis.Response,
		window: { addEventListener: (name, listener) => windowListeners.set(name, listener) },
		queueMicrotask: (cb) => globalThis.queueMicrotask(cb),
		setTimeout: (callback, ms) => timers.push({ callback, ms }),
		clearTimeout() {},
	});
	runInContext(coreSource, context);
	runInContext(source, context);
	documentListeners.get('DOMContentLoaded')();
	await settle();
	let stamp = 0;
	const fire = (type = 'htmx:afterRequest') => listeners.get(type)({ type, timeStamp: stamp++, target: new TestElement(), detail: {} });
	// An event whose detail throws when read, so logEvent's own error path handles it.
	const fireBroken = (type = 'htmx:afterRequest') =>
		listeners.get(type)({
			type,
			timeStamp: stamp++,
			target: new TestElement(),
			get detail() {
				throw new Error('detail unreadable');
			},
		});
	const captured = () => sent.filter((type) => type.startsWith('htmx:')).length;
	const runDue = (ms) => {
		const due = timers.filter((timer) => timer.ms === ms);
		timers.splice(0, timers.length, ...timers.filter((timer) => timer.ms !== ms));
		due.forEach((timer) => timer.callback());
	};
	return { fire, fireBroken, sent, documentIds, checkIds, windowListeners, warnings, timers, clock, state, captured, runDue };
}

test('capture sends at most 1000 events per window and resumes at the 60000 ms boundary', async () => {
	const { fire, clock, captured } = await mount();
	fire();
	await settle();
	expect(captured()).toBe(1);
	// One at a time, so the 500-message outbox never overflows and only the window limits them.
	for (let i = 1; i < 1005; i++) {
		fire();
		await settle();
	}
	expect(captured()).toBe(1000);
	clock.now += 59_999;
	fire();
	await settle();
	expect(captured()).toBe(1000);
	clock.now += 1;
	fire();
	await settle();
	expect(captured()).toBe(1001);
});

test('50 errors pause capture, and the breaker resets after 60000 ms', async () => {
	const { fire, fireBroken, captured, runDue, timers } = await mount();
	fire();
	await settle();
	expect(captured()).toBe(1);
	for (let i = 0; i < 49; i++) fireBroken();
	await settle();
	fire();
	await settle();
	expect(captured()).toBe(2);
	fireBroken();
	fire();
	for (let i = 0; i < 5; i++) await settle();
	expect(captured()).toBe(2);
	expect(timers.some((timer) => timer.ms === 60_000)).toBe(true);
	runDue(60_000);
	await settle();
	fire();
	for (let i = 0; i < 5; i++) await settle();
	expect(captured()).toBe(3);
});

test('payloads that cannot be cloned warn once per page and never advance the error breaker', async () => {
	const { fire, warnings, state, captured, sent } = await mount();
	fire();
	await settle();
	expect(captured()).toBe(1);
	state.fail = { message: 'Error in invocation of runtime.sendMessage: could not be cloned.' };
	for (let i = 0; i < 60; i++) {
		fire();
		await settle();
	}
	state.fail = null;
	const cloneWarnings = warnings.filter(([message]) => String(message).includes('could not be serialized'));
	expect(cloneWarnings.length).toBe(1);
	expect(sent).not.toContain('ERROR');
	fire();
	await settle();
	expect(captured()).toBe(2);
});

test('after the context is invalidated nothing more is sent or scheduled', async () => {
	const { fire, state, captured, sent, timers } = await mount();
	fire();
	await settle();
	expect(captured()).toBe(1);
	state.fail = { message: 'Extension context invalidated.' };
	fire();
	await settle();
	state.fail = null;
	const sentBefore = sent.length;
	timers.splice(0).forEach((timer) => timer.callback());
	await settle();
	fire();
	await settle();
	expect(sent.length).toBe(sentBefore);
	expect(timers.length).toBe(0);
});

// audit-data-architecture-1794580242 and its companion records: every page announces its document
// with the connection check it sends at init, so the background can retire an earlier page's
// buffer even when the new page has no htmx. A document restored from the back/forward cache keeps
// its original content script, so it re-stamps itself on pageshow and announces that too; without
// it, its events would read as an earlier document's and be dropped as late messages.
test('a back/forward cache restore re-stamps and announces the document', async () => {
	const { fire, documentIds, checkIds, windowListeners, clock, captured } = await mount();
	expect(checkIds.length).toBeGreaterThan(0);
	expect(typeof checkIds[0]).toBe('number');
	fire();
	await settle();
	expect(captured()).toBe(1);
	const before = documentIds[0];
	expect(checkIds.at(-1)).toBe(before);
	clock.now += 60_000;
	windowListeners.get('pageshow')({ persisted: true });
	await settle();
	expect(checkIds.at(-1)).toBeGreaterThan(before);
	fire();
	await settle();
	expect(captured()).toBe(2);
	expect(documentIds[1]).toBeGreaterThan(before);
	expect(documentIds[1]).toBe(checkIds.at(-1));
	// An ordinary pageshow (no restore) keeps the document's identity.
	windowListeners.get('pageshow')({ persisted: false });
	fire();
	await settle();
	expect(documentIds[2]).toBe(documentIds[1]);
});
