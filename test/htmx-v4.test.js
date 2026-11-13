import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { setImmediate } from 'node:timers';
import { URL } from 'node:url';
import { createContext, runInContext } from 'node:vm';

const coreSource = readFileSync(new URL('../capture-core.js', import.meta.url), 'utf8');
const source = readFileSync(new URL('../content.js', import.meta.url), 'utf8');
const pageSource = readFileSync(new URL('../page-capture.js', import.meta.url), 'utf8');
const RELAY_EVENT = 'htmx-debugger:page-detail';

async function mountContentScript() {
	const listeners = new Map();
	const messages = [];
	const documentListeners = new Map();
	class TestElement {
		get attributes() {
			return [
				{ name: 'id', value: 'save' },
				{ name: 'hx-post', value: '/save' },
			];
		}

		get tagName() {
			return 'BUTTON';
		}
	}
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
	const chrome = {
		runtime: {
			id: 'test-extension',
			onMessage: { addListener() {} },
			sendMessage(message, callback) {
				messages.push(message);
				callback?.();
			},
		},
	};
	// The manifests load capture-core.js before content.js in the same world.
	const context = createContext({
		chrome,
		console,
		Date,
		document,
		Element: TestElement,
		Event: globalThis.Event,
		Response: globalThis.Response,
		queueMicrotask: globalThis.queueMicrotask,
		setTimeout() {},
	});
	runInContext(coreSource, context);
	runInContext(source, context);
	documentListeners.get('DOMContentLoaded')();
	await new Promise((resolve) => setImmediate(resolve));
	const relay = (type, payload, timeStamp = 10) => documentListeners.get(RELAY_EVENT)({ detail: { type, timeStamp, payload } });
	return { listeners, messages, relay, context, target: new TestElement() };
}

test('captures the released htmx 4.0.1 final swap event name', async () => {
	const { listeners, messages, target } = await mountContentScript();
	expect(listeners.has('htmx:finally:swap')).toBe(true);
	expect(listeners.has('htmx:swap:finally')).toBe(false);
	listeners.get('htmx:finally:swap')({ type: 'htmx:finally:swap', target, detail: {} });
	expect(messages.find((message) => message.type === 'HTMX_EVENT')?.data.type).toBe('htmx:finally:swap');
});

test('serializes htmx 4 Fetch response metadata without reading its body', async () => {
	const { listeners, messages, target } = await mountContentScript();
	const raw = new globalThis.Response('<p>invalid</p>', {
		status: 422,
		headers: { 'content-type': 'text/html', 'x-request-id': 'test-42' },
	});
	listeners.get('htmx:before:response')({
		type: 'htmx:before:response',
		target,
		detail: {
			ctx: {
				request: { action: '/save', method: 'POST' },
				response: { status: 422, headers: raw.headers, raw },
			},
		},
	});
	const captured = messages.find((message) => message.type === 'HTMX_EVENT')?.data;
	expect(captured.target.id).toBe('save');
	expect(captured.detail.ctx.request.action).toBe('/save');
	expect(captured.detail.ctx.response.headers['x-request-id']).toBe('test-42');
	expect(captured.detail.ctx.response.raw.status).toBe(422);
	expect(captured.detail.ctx.response.raw.headers['content-type']).toBe('text/html');
	expect(raw.bodyUsed).toBe(false);
	expect(() => globalThis.structuredClone(captured)).not.toThrow();
});

// htmx's own detail is null in the content script's isolated world (probe 2026-11-13). The
// payload page-capture.js relays in the same dispatch stands in for it.
test('uses the relayed page-world payload when the event detail is null', async () => {
	const { listeners, messages, relay, context, target } = await mountContentScript();
	expect(context.__htmxDebuggerCore).toBeUndefined();
	relay('htmx:beforeRequest', {
		detail: { requestConfig: { verb: 'post', path: '/save' }, pathInfo: { requestPath: '/save' } },
	});
	listeners.get('htmx:beforeRequest')({ type: 'htmx:beforeRequest', timeStamp: 10, target, detail: null });
	const captured = messages.find((message) => message.type === 'HTMX_EVENT')?.data;
	expect(captured.detail.requestConfig.path).toBe('/save');
	expect(captured.detail.requestConfig.verb).toBe('post');
	expect(captured.target.id).toBe('save');
});

test('drops a relayed payload that no htmx event consumed in its own task', async () => {
	const { listeners, messages, relay, target } = await mountContentScript();
	relay('htmx:load', { detail: { stale: true } });
	await new Promise((resolve) => setImmediate(resolve));
	listeners.get('htmx:load')({ type: 'htmx:load', timeStamp: 10, target, detail: null });
	const captured = messages.find((message) => message.type === 'HTMX_EVENT')?.data;
	expect(captured.detail).toBe(null);
});

test('ignores a relay for an event name the content script does not capture', async () => {
	const { listeners, messages, relay, target } = await mountContentScript();
	relay('htmx:notAnEvent', { detail: { injected: true } });
	relay('htmx:load', 'not an object');
	listeners.get('htmx:load')({ type: 'htmx:load', timeStamp: 10, target, detail: null });
	const captured = messages.find((message) => message.type === 'HTMX_EVENT')?.data;
	expect(captured.detail).toBe(null);
});

// Roger #45680, finding 1: a page can dispatch the relay event itself.
test('takes only the allowed relay fields, and refuses an oversized relay', async () => {
	const { listeners, messages, relay, target } = await mountContentScript();
	relay('htmx:load', { detail: { real: true }, type: 'forged', target: { id: 'fake' }, timestamp: 'forged' });
	listeners.get('htmx:load')({ type: 'htmx:load', timeStamp: 10, target, detail: null });
	const first = messages.filter((message) => message.type === 'HTMX_EVENT')[0].data;
	expect(first.type).toBe('htmx:load');
	expect(first.target.id).toBe('save');
	expect(first.timestamp).not.toBe('forged');
	expect(first.detail.real).toBe(true);
	relay('htmx:load', { detail: { big: 'x'.repeat(300000) } }, 11);
	listeners.get('htmx:load')({ type: 'htmx:load', timeStamp: 11, target, detail: null });
	const second = messages.filter((message) => message.type === 'HTMX_EVENT')[1].data;
	expect(second.detail).toBe(null);
	relay('htmx:load', { detail: {}, xhr: 'not an object' }, 12);
	listeners.get('htmx:load')({ type: 'htmx:load', timeStamp: 12, target, detail: null });
	expect(messages.filter((message) => message.type === 'HTMX_EVENT')[2].data.detail).toBe(null);
});

// Roger #45680, finding 2: an outer htmx event's relay, then a nested one of the same type that
// never reaches document.body, then the outer event. The outer event gets its own payload.
test('matches a relay to its own event, not to a nested event of the same type', async () => {
	const { listeners, messages, relay, target } = await mountContentScript();
	relay('htmx:load', { detail: { marker: 'outer' } }, 20);
	relay('htmx:load', { detail: { marker: 'inner' } }, 21);
	listeners.get('htmx:load')({ type: 'htmx:load', timeStamp: 20, target, detail: null });
	const captured = messages.find((message) => message.type === 'HTMX_EVENT')?.data;
	expect(captured.detail.marker).toBe('outer');
});

test('uses no relay when two share one event key', async () => {
	const { listeners, messages, relay, target } = await mountContentScript();
	relay('htmx:load', { detail: { marker: 'a' } }, 30);
	relay('htmx:load', { detail: { marker: 'b' } }, 30);
	listeners.get('htmx:load')({ type: 'htmx:load', timeStamp: 30, target, detail: null });
	const captured = messages.find((message) => message.type === 'HTMX_EVENT')?.data;
	expect(captured.detail).toBe(null);
});

test('page-capture relays plain values for a detail that cannot cross worlds', () => {
	const windowListeners = new Map();
	const dispatched = [];
	class TestElement {
		get attributes() {
			return [{ name: 'hx-get', value: '/fragment' }];
		}

		get tagName() {
			return 'BUTTON';
		}
	}
	class FakeXhr {
		constructor() {
			this.status = 200;
			this.statusText = 'OK';
		}

		getAllResponseHeaders() {
			return 'content-type: text/html\r\nx-probe: yes\r\n';
		}
	}
	const context = createContext({
		console,
		Date,
		CustomEvent: class {
			constructor(type, init) {
				this.type = type;
				this.detail = init.detail;
			}
		},
		document: { dispatchEvent: (event) => dispatched.push(event) },
		Element: TestElement,
		Event: globalThis.Event,
		XMLHttpRequest: FakeXhr,
		window: {
			addEventListener(name, listener, capture) {
				windowListeners.set(name, { listener, capture });
			},
		},
	});
	runInContext(coreSource, context);
	runInContext(pageSource, context);
	expect(context.__htmxDebuggerCore).toBeUndefined();
	expect(windowListeners.get('htmx:xhr:loadend')?.capture).toBe(true);
	windowListeners.get('htmx:xhr:loadend').listener({
		type: 'htmx:xhr:loadend',
		timeStamp: 42,
		detail: {
			elt: new TestElement(),
			xhr: new FakeXhr(),
			requestConfig: { verb: 'get', path: '/fragment', triggeringEvent: () => {} },
		},
	});
	expect(dispatched).toHaveLength(1);
	const { type, timeStamp, payload } = dispatched[0].detail;
	expect(dispatched[0].type).toBe(RELAY_EVENT);
	expect(type).toBe('htmx:xhr:loadend');
	expect(timeStamp).toBe(42);
	expect(payload.detail.requestConfig.path).toBe('/fragment');
	expect(payload.detail.requestConfig.triggeringEvent).toBeUndefined();
	expect(payload.detail.elt.tagName).toBe('BUTTON');
	expect(payload.xhr.status).toBe(200);
	expect(payload.responseHeaders['x-probe']).toBe('yes');
	expect(() => globalThis.structuredClone(payload)).not.toThrow();
});
