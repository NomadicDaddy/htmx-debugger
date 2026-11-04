import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { setImmediate } from 'node:timers';
import { URL } from 'node:url';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../content.js', import.meta.url), 'utf8');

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
	runInNewContext(source, {
		chrome,
		console,
		Date,
		document,
		Element: TestElement,
		Event: globalThis.Event,
		Response: globalThis.Response,
		setTimeout() {},
	});
	documentListeners.get('DOMContentLoaded')();
	await new Promise((resolve) => setImmediate(resolve));
	return { listeners, messages, target: new TestElement() };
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
