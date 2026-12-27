/* global noteNavigationWrite */
/* exported requestStarts, beforeSwapMarkup */
/* exported timeRequest, requestSummary, elementSnapshot, pairSwapSnapshot, forgetExpiredCorrelations */
// What the panel reads from a captured event besides its target: the request it describes, that
// request's duration, and the element snapshot with a swap's Before and After. panel.html loads
// this before panel.js, which builds each entry with it.

// What an event leaves for a later one of the same request or swap: a start time, or the markup before
// the swap. The later event may never come, so each map keeps the newest MAX_CORRELATIONS and forgets
// one after MAX_CORRELATION_AGE_MS. A request that takes longer than that shows no duration.
const MAX_CORRELATIONS = 200;
const MAX_CORRELATION_AGE_MS = 10 * 60 * 1000;

function remember(map, key, value) {
	// Taken out first, so that a key written again counts as the newest.
	map.delete(key);
	map.set(key, { at: Date.now(), value });
	if (map.size > MAX_CORRELATIONS) map.delete(map.keys().next().value);
	noteNavigationWrite(map, key);
}

function forgetExpiredCorrelations() {
	const oldestAllowed = Date.now() - MAX_CORRELATION_AGE_MS;
	for (const map of [requestStarts, beforeSwapMarkup]) {
		for (const [key, { at }] of map) {
			if (at < oldestAllowed) map.delete(key);
		}
	}
}

// A request's duration: from its before-request event to its after-request event on the same
// element with the same verb and path, measured on the events' own high-resolution times. Shown
// on the after-request entry in whole milliseconds. An after-request with no matching start, or
// events without a time or an element key, gets no duration. "The same element" is the content
// script's per-element key, which tells apart elements whose serialized info is identical (two
// id-less buttons, Roger #45787).
const REQUEST_START_TYPES = ['htmx:beforeRequest', 'htmx:before:request'];
const REQUEST_END_TYPES = ['htmx:afterRequest', 'htmx:after:request'];
let requestStarts = new Map();

function timeRequest(entry, event) {
	if (!entry.request || typeof event.eventTime !== 'number' || typeof event.targetKey !== 'number') return;
	const key = `${event.targetKey} ${entry.request.verb ?? ''} ${entry.request.path ?? ''}`;
	if (REQUEST_START_TYPES.includes(entry.type)) {
		remember(requestStarts, key, event.eventTime);
	} else if (REQUEST_END_TYPES.includes(entry.type) && requestStarts.has(key)) {
		const duration = Math.round(event.eventTime - requestStarts.get(key).value);
		requestStarts.delete(key);
		if (duration >= 0) entry.request = { ...entry.request, duration };
	}
}

// An XHR reads status 0 until its response arrives, and again when it failed or was aborted. So a 0
// says something only on an event that follows the request's end; before that it is no status yet.
const NO_RESPONSE_TYPES = [...REQUEST_END_TYPES, 'htmx:sendAbort', 'htmx:sendError', 'htmx:timeout', 'htmx:xhr:abort', 'htmx:xhr:loadend'];

// The request an event describes, read from where htmx actually puts it: htmx 2's requestConfig
// (verb, path) and pathInfo, the XHR's status and the parsed response headers; htmx 4's
// ctx.request (method, action) and ctx.response (status, headers). xhr.url and xhr.method, which
// the panel once relied on, do not exist on an XMLHttpRequest. Null when the event names no request.
function requestSummary(event) {
	const detail = event.detail && typeof event.detail === 'object' ? event.detail : {};
	const config = detail.requestConfig && typeof detail.requestConfig === 'object' ? detail.requestConfig : {};
	const pathInfo = detail.pathInfo && typeof detail.pathInfo === 'object' ? detail.pathInfo : {};
	const ctx = detail.ctx && typeof detail.ctx === 'object' ? detail.ctx : {};
	const request = ctx.request && typeof ctx.request === 'object' ? ctx.request : {};
	const response = ctx.response && typeof ctx.response === 'object' ? ctx.response : {};
	const text = (value) => (typeof value === 'string' && value !== '' ? value : null);
	const ended = NO_RESPONSE_TYPES.includes(event.type);
	const statusOf = (source) => (Number.isFinite(source?.status) && (source.status > 0 || ended) ? source.status : null);
	const verb = text(config.verb) || text(request.method);
	const path = text(config.path) || text(pathInfo.finalRequestPath) || text(pathInfo.requestPath) || text(request.action);
	const status = statusOf(detail.xhr) ?? statusOf(response) ?? statusOf(event.xhr);
	const headerSource = event.responseHeaders || response.headers;
	const headers = headerSource && typeof headerSource === 'object' && Object.keys(headerSource).length > 0 ? headerSource : null;
	if (!verb && !path && status === null && !headers) return null;
	return { verb: verb ? verb.toUpperCase() : null, path, status, headers };
}

// The snapshot of an event's element, from the bounded markup the content script captured when the
// event fired: { markup }, or { unavailable } with a readable reason when the element could not be
// serialized or carried no markup. Null when the event has no element at all.
function elementSnapshot(info) {
	if (!info || typeof info !== 'object') return null;
	if (typeof info.markup === 'string') return { markup: info.markup };
	if (info.error) return { unavailable: `Snapshot unavailable: ${String(info.error)}` };
	return { unavailable: 'Snapshot unavailable: no markup was captured for this element' };
}

// A swap's Before and After. A before-swap event records the swap target's markup by id; the
// after-swap and after-settle events on the same id show it as Before beside their own markup as
// After. A target without an id is never paired, since another element could share its tag.
const BEFORE_SWAP_TYPES = ['htmx:beforeSwap', 'htmx:before:swap'];
const AFTER_SWAP_TYPES = ['htmx:afterSwap', 'htmx:after:swap', 'htmx:afterSettle', 'htmx:after:settle'];
let beforeSwapMarkup = new Map();

function pairSwapSnapshot(entry, info) {
	const id = info && typeof info.id === 'string' ? info.id : '';
	if (!id || !entry.snapshot || entry.snapshot.markup === undefined) return;
	const key = `${info.tagName}#${id}`;
	if (BEFORE_SWAP_TYPES.includes(entry.type)) {
		remember(beforeSwapMarkup, key, entry.snapshot.markup);
	} else if (AFTER_SWAP_TYPES.includes(entry.type) && beforeSwapMarkup.has(key)) {
		entry.beforeSwap = beforeSwapMarkup.get(key).value;
	}
}
