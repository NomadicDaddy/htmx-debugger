import { expect, test } from 'bun:test';
import { createContext, runInContext } from 'node:vm';
import { loadRenderedPanel } from './panel-dom.js';
import { PANEL_SCRIPTS, runScripts } from './runtime-scripts.js';

// devtools-event-panel criteria 12-14: the panel reads a request's verb, path, status
// and response headers from where htmx puts them. The event shapes below are the ones the 11-13
// live probe captured (D:/applications/htmx-debugger/.aidd/reports/detail-probe/).

function loadPanel() {
	// Click listeners per element id, so a test can press Clear Events the way the panel wired it.
	const clickListeners = new Map();
	const element = (id) => {
		if (!clickListeners.has(id)) clickListeners.set(id, []);
		return {
			addEventListener(name, listener) {
				if (name === 'click') clickListeners.get(id).push(listener);
			},
			classList: { add() {}, remove() {}, toggle() {} },
			setAttribute() {},
			appendChild() {},
			querySelectorAll: () => [],
			dataset: {},
			textContent: '',
			children: [],
		};
	};
	const click = (id) => (clickListeners.get(id) ?? []).forEach((listener) => listener());
	const page = { origin: 1000, navigated: null };
	const context = createContext({
		chrome: {
			devtools: {
				inspectedWindow: { tabId: 1, eval: (expression, callback) => callback(page.origin) },
				network: { onNavigated: { addListener: (listener) => (page.navigated = listener) } },
			},
			runtime: { connect: () => ({ onMessage: { addListener() {} }, onDisconnect: { addListener() {} }, postMessage() {} }) },
		},
		console: { log() {}, warn() {}, error() {} },
		document: {
			addEventListener() {},
			createElement: () => element('created'),
			getElementById: (id) => element(id),
			querySelectorAll: () => [],
		},
		setTimeout() {},
		clearTimeout() {},
		setInterval() {},
		Date,
	});
	runScripts(context, PANEL_SCRIPTS);
	return { context, page, click };
}

test('htmx 2: verb and path from requestConfig, status and headers from the XHR', () => {
	const { context } = loadPanel();
	const summary = context.requestSummary({
		type: 'htmx:afterRequest',
		detail: {
			requestConfig: { verb: 'post', path: '/fragment/post' },
			pathInfo: { requestPath: '/fragment/post', finalRequestPath: '/fragment/post' },
			xhr: { status: 200, statusText: 'OK' },
		},
		responseHeaders: { 'content-type': 'text/html', 'x-probe': 'yes' },
	});
	expect(summary).toEqual({
		verb: 'POST',
		path: '/fragment/post',
		status: 200,
		headers: { 'content-type': 'text/html', 'x-probe': 'yes' },
	});
});

test('htmx 4: method and action from ctx.request, status and headers from ctx.response', () => {
	const { context } = loadPanel();
	const summary = context.requestSummary({
		type: 'htmx:before:response',
		detail: {
			ctx: {
				request: { method: 'GET', action: '/fragment/get?x=1' },
				response: { status: 200, headers: { 'x-probe': 'yes' } },
			},
		},
	});
	expect(summary).toEqual({ verb: 'GET', path: '/fragment/get?x=1', status: 200, headers: { 'x-probe': 'yes' } });
});

test('no N/A from xhr.url or xhr.method, and no request section for a non-request event', () => {
	const { context } = loadPanel();
	// Before 11-13 the xhr summary carried url: 'N/A' and method: 'N/A'; the panel never uses them.
	const summary = context.requestSummary({
		type: 'htmx:beforeRequest',
		detail: { requestConfig: { verb: 'get', path: '/a' }, xhr: { url: 'N/A', method: 'N/A', status: 'N/A' } },
	});
	expect(summary).toEqual({ verb: 'GET', path: '/a', status: null, headers: null });
	expect(context.requestSummary({ type: 'htmx:load', detail: { elt: { tagName: 'DIV' } } })).toBe(null);
	expect(context.requestSummary({ type: 'htmx:load', detail: null })).toBe(null);
});

// Roger #45711: a GET and a POST afterRequest on the same target (#out) must stay separate entries,
// each with its own Request section matching its own Full Event Data.
test('status 0 is shown once the request has ended without a response, and never before', () => {
	const { context } = loadPanel();
	const withStatus = (type, status) => context.requestSummary({ type, detail: { requestConfig: { verb: 'get', path: '/a' }, xhr: { status, statusText: '' } } }).status;
	for (const type of ['htmx:afterRequest', 'htmx:sendError', 'htmx:sendAbort', 'htmx:timeout']) expect(withStatus(type, 0)).toBe(0);
	// htmx 2 hands out the XHR before it is sent, and that one reads 0 as well.
	for (const type of ['htmx:configRequest', 'htmx:beforeRequest', 'htmx:beforeSend']) expect(withStatus(type, 0)).toBeNull();
	expect(withStatus('htmx:afterRequest', 200)).toBe(200);
	expect(withStatus('htmx:afterRequest', 'N/A')).toBeNull();
	expect(context.requestSummary({ type: 'htmx:xhr:abort', detail: {}, xhr: { status: 0 } }).status).toBe(0);
});

test('an aborted request shows Status: 0 in the Request section and in the Full Event Data', () => {
	const { context, byId } = loadRenderedPanel();
	context.handlePanelMessage({
		type: 'HTMX_EVENT_FOR_PANEL',
		data: {
			type: 'htmx:sendAbort',
			target: { tagName: 'BUTTON', id: 'go', attributes: [] },
			detail: { requestConfig: { verb: 'get', path: '/slow' }, xhr: { status: 0, statusText: '' } },
		},
	});
	const list = byId['debug-info'];
	expect(list.querySelector('.request-info').textContent).toContain('Status: 0');
	expect(list.querySelector('.full-data-content').textContent).toContain('"status": 0');
});

test('different requests on one target keep separate, consistent entries', () => {
	const { context } = loadPanel();
	runInContext('updateDebugInfo = () => {};', context);
	const target = { tagName: 'DIV', id: 'out', className: '', attributes: [] };
	const afterRequest = (verb, path, at) => ({
		type: 'htmx:afterRequest',
		timestamp: at,
		target,
		detail: { requestConfig: { verb, path }, xhr: { status: 200, statusText: 'OK' } },
		responseHeaders: { 'x-path': path },
	});
	context.handleHtmxEvent(afterRequest('get', '/fragment/get?x=1', 't1'));
	context.handleHtmxEvent(afterRequest('post', '/fragment/post', 't2'));
	context.handleHtmxEvent(afterRequest('post', '/fragment/post', 't3'));
	const entries = runInContext('eventGroups', context).out;
	expect(entries).toHaveLength(2);
	const [get, post] = entries;
	expect(get.request.verb).toBe('GET');
	expect(get.request.path).toBe('/fragment/get?x=1');
	expect(get.detail.requestConfig.path).toBe('/fragment/get?x=1');
	expect(get.responseHeaders['x-path']).toBe('/fragment/get?x=1');
	expect(get.timestamps).toEqual(['t1']);
	expect(post.request.path).toBe('/fragment/post');
	expect(post.detail.requestConfig.path).toBe('/fragment/post');
	expect(post.timestamps).toEqual(['t2', 't3']);
});

// audit-data-architecture-1794580242, audit-code-quality-1794580819 and
// audit-architecture-1794579033: a page may legally use an element named constructor, __proto__ or
// toString. Grouping must treat every id as an ordinary key, so the event store has no prototype
// and an inherited name can never stand in for an event group.
const reservedIdTarget = (id) => ({ tagName: 'DIV', id, className: '', attributes: [] });
const reservedIdEvent = (id, at) => ({ type: 'htmx:load', timestamp: at, target: reservedIdTarget(id), detail: { elt: {} } });
const reservedIds = ['constructor', '__proto__', 'toString', 'out', 'hasOwnProperty'];

test('an element id that names an inherited property groups and folds like any other id', () => {
	const { context } = loadPanel();
	runInContext('updateDebugInfo = () => {};', context);
	for (const id of reservedIds) {
		context.handleHtmxEvent(reservedIdEvent(id, `t-${id}-1`));
		context.handleHtmxEvent(reservedIdEvent(id, `t-${id}-2`));
	}
	// Each id is its own group, including the reserved ones; repeats fold into one entry each.
	expect(runInContext('Object.keys(eventGroups)', context).sort()).toEqual([...reservedIds].sort());
	for (const id of reservedIds) {
		const entries = runInContext(`eventGroups[${JSON.stringify(id)}]`, context);
		expect(Array.isArray(entries)).toBe(true);
		expect(entries).toHaveLength(1);
		expect(entries[0].timestamps).toEqual([`t-${id}-1`, `t-${id}-2`]);
	}
	// Nothing inherited stands in for a group: the store has no prototype, and its inherited
	// members are absent rather than Object's own.
	expect(runInContext('Object.getPrototypeOf(eventGroups)', context)).toBe(null);
	expect(runInContext('eventGroups.valueOf', context)).toBe(undefined);
	expect(runInContext('eventGroups.hasOwn', context)).toBe(undefined);
});

test('after Clear Events the store stays prototype-free and reserved ids group again', () => {
	const { context, click } = loadPanel();
	runInContext('updateDebugInfo = () => {};', context);
	context.handleHtmxEvent(reservedIdEvent('constructor', 'before-clear-1'));
	context.handleHtmxEvent(reservedIdEvent('constructor', 'before-clear-2'));
	// Clear asks twice when there is something to clear; the second press discards.
	click('clear-button');
	click('clear-button');
	expect(runInContext('Object.keys(eventGroups)', context)).toEqual([]);
	expect(runInContext('Object.getPrototypeOf(eventGroups)', context)).toBe(null);
	context.handleHtmxEvent(reservedIdEvent('__proto__', 'after-clear'));
	const entries = runInContext('eventGroups["__proto__"]', context);
	expect(Array.isArray(entries)).toBe(true);
	expect(entries[0].timestamps).toEqual(['after-clear']);
});

test('after a navigation reset, reserved ids still group and no inherited key exists', async () => {
	const { context, page } = loadPanel();
	runInContext('updateDebugInfo = () => {};', context);
	await Promise.resolve();
	context.handleHtmxEvent(reservedIdEvent('constructor', 'old-1'));
	page.origin = 2000;
	page.navigated('http://127.0.0.1/');
	await Promise.resolve();
	await Promise.resolve();
	expect(runInContext('Object.keys(eventGroups)', context)).toEqual([]);
	expect(runInContext('Object.getPrototypeOf(eventGroups)', context)).toBe(null);
	context.handleHtmxEvent(reservedIdEvent('toString', 'new-1'));
	expect(runInContext('eventGroups.toString', context)).toHaveLength(1);
	expect(runInContext('eventGroups.toString[0].timestamps', context)).toEqual(['new-1']);
});

// audit-complication-1794579430 (createEventElement): an entry's sections render in order, the
// target section only for an event with a target, and Full Event Data opens, and stays open and
// focused across the re-render updateDebugInfo does for every event, through the same selectors.
test('an entry renders its target and Full Event Data sections, and keeps them across re-renders', () => {
	const { context, document, byId } = loadRenderedPanel();
	const hxTarget = {
		tagName: 'BUTTON',
		id: 'save',
		className: 'primary',
		attributes: [],
		hxAttributes: [{ name: 'hx-post', value: '/save' }],
		markup: '<button id="save"></button>',
	};
	context.handleHtmxEvent({ type: 'htmx:afterRequest', timestamp: 't1', target: hxTarget, detail: { requestConfig: { verb: 'post', path: '/save' } } });
	context.handleHtmxEvent({ type: 'htmx:load', timestamp: 't2', target: { tagName: 'DIV', id: '', className: '', attributes: [] }, detail: {} });
	context.handleHtmxEvent({ type: 'htmx:trigger', timestamp: 't3', detail: { note: 'no target' } });
	const entries = () => byId['debug-info'].querySelectorAll('.htmx-event');
	const sections = (entry) => entry.querySelector('.event-content').children.map((child) => child.className || child.tagName);
	const [populated, plain, targetless] = entries();
	expect(sections(populated)).toEqual(['DIV', 'request-info', 'snapshot-info mt-4', 'H4', 'full-data-content hidden']);
	const targetLines = populated.querySelector('.event-content').children[0].children.map((child) => child.textContent);
	expect(targetLines).toEqual(['Target Element:', 'Tag: BUTTON', 'ID: save', 'Class: primary', 'HX Attributes:', 'hx-post: /save']);
	expect(plain.querySelector('.event-content').children[0].textContent).toBe('Target Element:Tag: DIVID: N/AClass: N/ANo HX attributes found.');
	expect(sections(targetless)).toEqual(['H4', 'full-data-content hidden']);
	expect(targetless.textContent).not.toContain('Target Element:');

	const toggle = () => entries()[0].querySelector('.full-data-toggle');
	const fullData = () => entries()[0].querySelector('.full-data-content');
	expect(JSON.parse(fullData().textContent).request).toEqual({ verb: 'POST', path: '/save', status: null, headers: null });
	expect(toggle().getAttribute('aria-expanded')).toBe('false');
	toggle().click();
	toggle().focus();
	expect(toggle().getAttribute('aria-expanded')).toBe('true');
	expect(fullData().classList.contains('hidden')).toBe(false);
	const before = toggle();
	context.handleHtmxEvent({ type: 'htmx:trigger', timestamp: 't4', detail: { note: 'another' } });
	expect(toggle()).not.toBe(before);
	expect(toggle().getAttribute('aria-expanded')).toBe('true');
	expect(fullData().classList.contains('hidden')).toBe(false);
	expect(document.activeElement).toBe(toggle());
	expect(toggle().dataset.focusKey).toBe('full|save|0');
	toggle().click();
	expect(fullData().classList.contains('hidden')).toBe(true);
});
