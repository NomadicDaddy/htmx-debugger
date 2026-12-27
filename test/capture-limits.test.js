import { expect, test } from 'bun:test';
import { createContext, runInContext } from 'node:vm';
import { CAPTURE_SCRIPTS, CONTENT_SCRIPTS, PAGE_WORLD_SCRIPTS, runBackground, runScripts } from './runtime-scripts.js';

// One captured event has at most 262,144 characters as JSON on every path: read by the content script itself,
// through Firefox's X-ray view, or relayed from the page's world. Too much of a detail is cut where it
// is copied, so the rest of the event stays readable.
const LIMIT = 256 * 1024;
const weight = (value) => JSON.stringify(value).length;

class PageElement {
	constructor(attributes) {
		this.list = attributes;
	}
	get attributes() {
		return this.list;
	}
	get tagName() {
		return 'DIV';
	}
}

function loadCore() {
	const context = createContext({ console, Element: PageElement });
	runScripts(context, CAPTURE_SCRIPTS);
	return runInContext('__htmxDebuggerCore', context);
}

function mountContent() {
	const listeners = new Map();
	const events = [];
	const context = createContext({
		chrome: {
			runtime: {
				id: 'test',
				onMessage: { addListener() {} },
				sendMessage(message, callback) {
					if (message.type === 'HTMX_EVENT') events.push(message.data);
					callback?.();
				},
			},
		},
		console,
		Date,
		document: { readyState: 'complete', addEventListener() {}, body: { addEventListener: (name, listener) => listeners.set(name, listener) } },
		Element: PageElement,
		queueMicrotask: globalThis.queueMicrotask,
		setTimeout: () => 1,
		clearTimeout() {},
		window: { addEventListener() {} },
	});
	runScripts(context, CONTENT_SCRIPTS);
	return {
		events,
		fire: (event) => listeners.get('htmx:afterRequest')({ type: 'htmx:afterRequest', timeStamp: 1, target: new PageElement([{ name: 'id', value: 'save' }]), ...event }),
	};
}
const settle = async () => {
	for (let i = 0; i < 10; i++) await Promise.resolve();
};

test('an ordinary detail is copied whole', () => {
	const detail = { requestConfig: { verb: 'post', path: '/save', parameters: { name: 'x'.repeat(5000) } }, elements: [1, 2, 3] };
	expect(loadCore().sanitizeDetail(detail)).toEqual(detail);
});

test('a long text is cut with a note, and what stands beside it stays', () => {
	const copy = loadCore().sanitizeDetail({ serverResponse: 'x'.repeat(100_000), path: '/after' });
	expect(copy.serverResponse).toEndWith(`… (${100_000 - 64 * 1024} more characters)`);
	expect(copy.path).toBe('/after');
});

test('a detail with too much in it is cut off, without walking what is left', () => {
	const core = loadCore();
	let read = 0;
	const endless = new Proxy([], {
		get(target, name) {
			if (name === 'length') return 200_000;
			if (typeof name === 'string' && /^\d+$/.test(name)) read++;
			return typeof name === 'string' && /^\d+$/.test(name) ? 'some text' : target[name];
		},
	});
	const copy = core.sanitizeDetail(endless);
	expect(copy.at(-1)).toBe(core.LEFT_OUT);
	expect(read).toBeLessThan(20_000);
	const wide = Object.fromEntries(Array.from({ length: 50_000 }, (_, n) => [`key-${n}`, 'value']));
	expect(weight(core.sanitizeDetail(wide))).toBeLessThan(LIMIT);
	expect(Object.values(core.sanitizeDetail(wide)).at(-1)).toBe(core.LEFT_OUT);
});

test('very many small values count as much as a few large ones', () => {
	const core = loadCore();
	const shared = {};
	for (const value of [7, null, true, '', new Date(0), {}, [], { a: 1 }]) {
		const copy = core.sanitizeDetail(Array.from({ length: 200_000 }, () => value));
		expect(copy.at(-1)).toBe(core.LEFT_OUT);
		expect(weight(copy)).toBeLessThan(core.MAX_DETAIL_CHARS + 100);
	}
	shared.self = shared;
	expect(weight(core.sanitizeDetail(Array.from({ length: 200_000 }, () => shared)))).toBeLessThan(core.MAX_DETAIL_CHARS + 100);
	expect(core.sanitizeDetail(Array.from({ length: 10_000 }, () => 7))).toHaveLength(10_000);
});

test('a cut detail ends in the marker when a function comes next', () => {
	const core = loadCore();
	const long = Array.from({ length: 3 }, () => 'x'.repeat(60_000));
	expect(core.sanitizeDetail([...long, () => {}, 'after']).at(-1)).toBe(core.LEFT_OUT);
	expect(core.sanitizeDetail({ ...long, then() {} }).then).toBe(core.LEFT_OUT);
	expect(core.sanitizeDetail(['short', () => {}, 'after'])).toEqual(['short', 'after']);
});

test('a detail nested too deeply ends in the marker', () => {
	const core = loadCore();
	let nested = { end: true };
	for (let n = 0; n < 5000; n++) nested = { nested };
	const copy = JSON.stringify(core.sanitizeDetail(nested));
	expect(copy).toContain(core.LEFT_OUT);
	expect(copy.match(/nested/g)).toHaveLength(core.MAX_DETAIL_DEPTH);
});

test('the attributes of one element are bounded together', () => {
	const core = loadCore();
	const info = core.getElementInfo(new PageElement([{ name: 'id', value: 'big' }, ...Array.from({ length: 1000 }, (_, n) => ({ name: `data-${n}`, value: 'x'.repeat(1000) }))]));
	expect(info.id).toBe('big');
	expect(weight(info.attributes)).toBeLessThan(40 * 1024);
	expect(info.attributes.at(-1)).toEqual({ name: '…', value: core.LEFT_OUT });
});

test('the content script sends no larger event, read directly or through the X-ray view', async () => {
	const { events, fire } = mountContent();
	await settle();
	const large = { requestConfig: { verb: 'get', path: '/a' }, text: 'x'.repeat(1_048_576), list: Array.from({ length: 40 }, () => 'y'.repeat(50_000)) };
	const heavy = new PageElement([
		{ name: 'id', value: 'save' },
		{ name: 'data-state', value: 'z'.repeat(2_000_000) },
	]);
	fire({ detail: large, target: heavy });
	fire({ detail: null, wrappedJSObject: { detail: large } });
	await settle();
	expect(events).toHaveLength(2);
	for (const event of events) {
		expect(weight(event)).toBeLessThanOrEqual(LIMIT);
		expect([event.target.id, event.detail.requestConfig.path]).toEqual(['save', '/a']);
	}
});

test('an event that is still too large in all keeps only what names it', () => {
	const core = loadCore();
	const event = {
		type: 'htmx:load',
		timestamp: 't',
		eventTime: 1,
		targetKey: 2,
		target: { id: 'save', tagName: 'P', className: 'c', attributes: [] },
		detail: { quotes: '"'.repeat(LIMIT) },
	};
	expect(core.boundedEvent(event)).toEqual({ ...event, target: { ...event.target, className: '' }, detail: { captureTruncated: true } });
	expect(core.boundedEvent({ ...event, target: null }).target).toBeNull();
	const small = { ...event, detail: { a: 1 } };
	expect(core.boundedEvent(small)).toBe(small);
});

test('the page world relays a large detail cut, not gone', () => {
	const listeners = new Map();
	const relayed = [];
	const context = createContext({
		CustomEvent: class {
			constructor(type, init) {
				Object.assign(this, init);
			}
		},
		document: { dispatchEvent: (event) => relayed.push(event.detail.payload) },
		Element: PageElement,
		window: { addEventListener: (name, listener) => listeners.set(name, listener) },
	});
	runScripts(context, PAGE_WORLD_SCRIPTS);
	listeners.get('htmx:afterRequest')({ type: 'htmx:afterRequest', timeStamp: 1, detail: { path: '/a', response: 'x'.repeat(1_000_000) } });
	expect(relayed[0].detail.path).toBe('/a');
	expect(weight(relayed[0])).toBeLessThan(LIMIT);
});

test('the background keeps no event above the limit and forwards one at it', async () => {
	const listeners = {};
	const capture = (name) => ({ addListener: (listener) => (listeners[name] = listener) });
	const ignored = { addListener() {} };
	const probe = await runBackground(
		createContext({
			chrome: {
				runtime: { onConnect: capture('connect'), onMessage: capture('message'), onInstalled: ignored, onUpdateAvailable: ignored },
				tabs: { onRemoved: ignored },
				alarms: { create() {}, onAlarm: ignored },
			},
			console: { log() {}, error() {} },
			Date,
			setTimeout: () => 1,
			clearTimeout() {},
			setInterval: () => 1,
			clearInterval() {},
			addEventListener() {},
		})
	);
	const answers = [];
	const send = (length) => listeners.message({ type: 'HTMX_EVENT', data: 'x'.repeat(length - 2) }, { tab: { id: 1 } }, (answer) => answers.push(answer.status));
	send(LIMIT + 1);
	expect(probe('pendingEvents[1]')).toBeUndefined();
	send(LIMIT);
	expect(probe('pendingEvents[1].events.length')).toBe(1);
	expect(answers).toEqual(['Event too large', 'Message processed']);
	expect(loadCore().MAX_CAPTURE_CHARS).toBe(LIMIT);
});
