import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import { createContext, runInContext } from 'node:vm';

// devtools-event-panel criteria 12-14: the panel reads a request's verb, path, status
// and response headers from where htmx puts them. The event shapes below are the ones the 11-13
// live probe captured (D:/applications/htmx-debugger/.aidd/reports/detail-probe/).
const a11ySource = readFileSync(new URL('../panel-a11y.js', import.meta.url), 'utf8');
const panelSource = readFileSync(new URL('../panel.js', import.meta.url), 'utf8');

function loadPanel() {
	const inert = { addEventListener() {}, classList: { add() {}, remove() {}, toggle() {} } };
	const context = createContext({
		chrome: {
			devtools: { inspectedWindow: { tabId: 1, eval: (expression, callback) => callback(1) }, network: { onNavigated: { addListener() {} } } },
			runtime: { connect: () => ({ onMessage: { addListener() {} }, onDisconnect: { addListener() {} }, postMessage() {} }) },
		},
		console: { log() {}, warn() {}, error() {} },
		document: {
			addEventListener() {},
			getElementById: () => inert,
			querySelectorAll: () => [],
		},
		setTimeout() {},
		clearTimeout() {},
		setInterval() {},
		Date,
	});
	runInContext(a11ySource, context);
	runInContext(panelSource, context);
	return context;
}

test('htmx 2: verb and path from requestConfig, status and headers from the XHR', () => {
	const { requestSummary } = loadPanel();
	const summary = requestSummary({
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
	const { requestSummary } = loadPanel();
	const summary = requestSummary({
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
	const { requestSummary } = loadPanel();
	// Before 11-13 the xhr summary carried url: 'N/A' and method: 'N/A'; the panel never uses them.
	const summary = requestSummary({
		type: 'htmx:beforeRequest',
		detail: { requestConfig: { verb: 'get', path: '/a' }, xhr: { url: 'N/A', method: 'N/A', status: 'N/A' } },
	});
	expect(summary).toEqual({ verb: 'GET', path: '/a', status: null, headers: null });
	expect(requestSummary({ type: 'htmx:load', detail: { elt: { tagName: 'DIV' } } })).toBe(null);
	expect(requestSummary({ type: 'htmx:load', detail: null })).toBe(null);
});

// Roger #45711: a GET and a POST afterRequest on the same target (#out) must stay separate entries,
// each with its own Request section matching its own Full Event Data.
test('different requests on one target keep separate, consistent entries', () => {
	const context = loadPanel();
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
