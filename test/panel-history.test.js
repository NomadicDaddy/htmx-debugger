import { expect, test } from 'bun:test';
import { runInContext } from 'node:vm';
import { loadRenderedPanel } from './panel-dom.js';

// The panel keeps the newest 1,000 occurrences across its groups, and the newest 200 request starts
// and before-swap markups for 10 minutes, so a page that stays open can't grow it without end.

const LIMIT = 1000;
let clock = 0;
const stamp = () => new Date(Date.UTC(2026, 0, 1) + clock++).toISOString();
const event = (id, type = 'htmx:load', more = {}) => ({
	type,
	timestamp: stamp(),
	target: { tagName: 'P', id, className: '', attributes: [], markup: `<p id="${id}"></p>` },
	...more,
});
const request = (path, more) => ({ detail: { ctx: { request: { method: 'GET', action: path } } }, targetKey: 1, ...more });
const settle = async () => {
	for (let i = 0; i < 5; i++) await Promise.resolve();
};

// Rendering is switched off while the history fills up, and back on for what a test looks at.
function loadPanel() {
	const panel = loadRenderedPanel();
	const { context } = panel;
	const read = (expression) => runInContext(expression, context);
	read('globalThis.__render = updateDebugInfo');
	const fill = (events) => {
		read('updateDebugInfo = () => {}');
		events.forEach((one) => context.handleHtmxEvent(one));
		read('updateDebugInfo = __render');
	};
	const kept = () => read('Object.values(eventGroups).flat().reduce((total, entry) => total + entry.timestamps.length, 0)');
	const shown = () => panel.byId['debug-info'].textContent;
	return { ...panel, read, fill, kept, shown };
}
const times = (count, make) => Array.from({ length: count }, (_, n) => make(n));

test('distinct entries past the limit push out the oldest, whichever group they are in', () => {
	const { context, fill, kept, read, shown } = loadPanel();
	fill([event('first'), event('second'), ...times(LIMIT - 2, (n) => event(`later-${n % 7}`, 'htmx:load', request(`/${n}`)))]);
	expect(kept()).toBe(LIMIT);
	expect(read('droppedOccurrences')).toBe(0);
	fill([event('newest')]);
	expect(kept()).toBe(LIMIT);
	// The group without entries is gone with its last one; the next oldest stays.
	expect(read('Object.keys(eventGroups)')).not.toContain('first');
	expect(read('Object.keys(eventGroups)')).toContain('second');
	expect(read('Object.keys(eventGroups)')).toContain('newest');
	context.handleHtmxEvent(event('one-more'));
	expect(shown()).toStartWith('The panel keeps the newest 1,000 events. 2 older events were dropped.');
});

test('a folded entry loses its oldest timestamps and stays', () => {
	const { fill, kept, read } = loadPanel();
	const repeats = times(LIMIT + 5, () => event('x'));
	fill(repeats);
	expect(kept()).toBe(LIMIT);
	expect(read('eventGroups.x.length')).toBe(1);
	expect(read('eventGroups.x[0].timestamps[0]')).toBe(repeats[5].timestamp);
	expect(read('eventGroups.x[0].timestamps.at(-1)')).toBe(repeats.at(-1).timestamp);
	expect(read('droppedNotice(droppedOccurrences)')).toContain('5 older events were dropped');
	expect(read('droppedNotice(1)')).toContain('1 older event was dropped');
});

test('an open entry stays the open one when an older entry of its group is dropped', () => {
	const { context, byId, document, fill } = loadPanel();
	fill([event('x', 'htmx:load'), event('x', 'htmx:afterSwap'), event('x', 'htmx:afterSettle'), ...times(LIMIT - 4, () => event('filler', 'htmx:trigger'))]);
	context.handleHtmxEvent(event('filler', 'htmx:trigger'));
	const entry = (type) => byId['debug-info'].querySelectorAll('.htmx-event').find((one) => one.dataset.eventType === type);
	const isOpen = (type) => !entry(type).querySelector('.event-content').classList.contains('hidden');
	entry('htmx:afterSwap').querySelector('.event-header').click();
	entry('htmx:afterSwap').querySelector('.event-header').focus();
	context.handleHtmxEvent(event('filler', 'htmx:trigger'));
	expect(entry('htmx:load')).toBeUndefined();
	expect([isOpen('htmx:afterSwap'), isOpen('htmx:afterSettle')]).toEqual([true, false]);
	expect(document.activeElement).toBe(entry('htmx:afterSwap').querySelector('.event-header'));
});

test('Clear Events and a reload start the count again', async () => {
	const { context, byId, fill, page, read, shown } = loadPanel();
	await settle();
	fill(times(LIMIT + 1, () => event('x')));
	byId['clear-button'].click();
	byId['clear-button'].click();
	expect(read('droppedOccurrences')).toBe(0);
	fill(times(LIMIT + 1, () => event('x')));
	expect(read('droppedOccurrences')).toBe(1);
	page.origin = 2000;
	page.navigated('http://127.0.0.1/');
	await settle();
	context.handleHtmxEvent(event('new-page'));
	expect(shown()).not.toContain('dropped');
});

test('unanswered requests and swaps are remembered up to 200 each, newest first', () => {
	const { fill, read } = loadPanel();
	fill(times(300, (n) => event('x', 'htmx:before:request', request(`/${n}`, { eventTime: n }))));
	fill(times(300, (n) => event('x', 'htmx:before:swap', { swapTarget: { tagName: 'DIV', id: `out-${n}`, attributes: [], markup: `<div>${n}</div>` } })));
	expect(read('[requestStarts.size, beforeSwapMarkup.size]')).toEqual([200, 200]);
	fill([event('x', 'htmx:after:request', request('/99', { eventTime: 1000 })), event('x', 'htmx:after:request', request('/100', { eventTime: 1000 }))]);
	const durations = read(`eventGroups.x.filter((entry) => entry.type === 'htmx:after:request').map((entry) => entry.request.duration ?? null)`);
	expect(durations).toEqual([null, 900]);
	expect(read(`beforeSwapMarkup.has('DIV#out-99')`)).toBe(false);
	expect(read(`beforeSwapMarkup.has('DIV#out-100')`)).toBe(true);
});

test('what is older than 10 minutes is forgotten with the next event', () => {
	const { fill, read } = loadPanel();
	read('globalThis.__now = 0; Date.now = () => __now;');
	const swap = { swapTarget: { tagName: 'DIV', id: 'out', attributes: [], markup: '<div id="out"></div>' } };
	fill([event('x', 'htmx:before:request', request('/a', { eventTime: 1 })), event('x', 'htmx:before:swap', swap)]);
	read('__now = 10 * 60 * 1000');
	fill([event('x')]);
	expect(read('[requestStarts.size, beforeSwapMarkup.size]')).toEqual([1, 1]);
	read('__now += 1');
	fill([event('x')]);
	expect(read('[requestStarts.size, beforeSwapMarkup.size]')).toEqual([0, 0]);
});
