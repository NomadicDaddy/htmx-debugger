import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import { createContext, runInContext } from 'node:vm';

// devtools-event-panel criteria 15-17 and htmx-event-capture 19: the snapshot shows bounded markup, a
// swap shows its Before and After, and a target that failed to serialize still reaches the panel.
const coreSource = readFileSync(new URL('../capture-core.js', import.meta.url), 'utf8');
const a11ySource = readFileSync(new URL('../panel-a11y.js', import.meta.url), 'utf8');
const panelSource = readFileSync(new URL('../panel.js', import.meta.url), 'utf8');

class TestElement {
	constructor(markup, attributes = [{ name: 'id', value: 'out' }]) {
		this.markup = markup;
		this.attrs = attributes;
	}

	get attributes() {
		return this.attrs;
	}

	get outerHTML() {
		return this.markup;
	}

	get tagName() {
		return 'DIV';
	}
}

function loadCore() {
	const context = createContext({ console, Element: TestElement });
	runInContext(coreSource, context);
	return runInContext('__htmxDebuggerCore', context);
}

function loadPanel() {
	const inert = { addEventListener() {}, classList: { add() {}, remove() {}, toggle() {} } };
	const context = createContext({
		chrome: {
			devtools: { inspectedWindow: { tabId: 1, eval: (expression, callback) => callback(1) }, network: { onNavigated: { addListener() {} } } },
			runtime: { connect: () => ({ onMessage: { addListener() {} }, onDisconnect: { addListener() {} }, postMessage() {} }) },
		},
		console: { log() {}, warn() {}, error() {} },
		document: { addEventListener() {}, getElementById: () => inert, querySelectorAll: () => [] },
		setTimeout() {},
		clearTimeout() {},
		setInterval() {},
		Date,
	});
	runInContext(a11ySource, context);
	runInContext(panelSource, context);
	runInContext('updateDebugInfo = () => {};', context);
	return context;
}

test('the event element and the swap target carry bounded markup; other elements do not', () => {
	const core = loadCore();
	const element = new TestElement('<div id="out">empty</div>');
	expect(core.getElementInfo(element, true).markup).toBe('<div id="out">empty</div>');
	expect(core.getElementInfo(element).markup).toBe(undefined);

	const large = core.getElementInfo(new TestElement(`<div id="out">${'x'.repeat(5000)}</div>`), true).markup;
	expect(large.startsWith('<div id="out">xxx')).toBe(true);
	expect(large.endsWith('… (1020 more characters)')).toBe(true);
	expect(large.length).toBeLessThan(4100);

	// htmx 2 puts the swap target in detail.target, htmx 4 in ctx.target.
	const v2 = core.eventPayload({ target: new TestElement('<div id="out">GET</div>') }, 'htmx:afterSwap');
	expect(v2.swapTarget.markup).toBe('<div id="out">GET</div>');
	expect(v2.detail.target.markup).toBe(undefined);
	const v4 = core.eventPayload({ ctx: { target: new TestElement('<div id="out">four</div>') } }, 'htmx:after:swap');
	expect(v4.swapTarget.markup).toBe('<div id="out">four</div>');
	expect(core.eventPayload({ elt: new TestElement('<p></p>') }, 'htmx:load').swapTarget).toBe(undefined);
});

test('a swap shows the target before and after it, and the two differ', () => {
	const context = loadPanel();
	const button = { tagName: 'BUTTON', id: 'get', className: '', attributes: [], markup: '<button id="get">GET</button>' };
	const out = (markup) => ({ tagName: 'DIV', id: 'out', className: '', attributes: [], markup });
	context.handleHtmxEvent({ type: 'htmx:beforeSwap', target: button, swapTarget: out('<div id="out">empty</div>') });
	context.handleHtmxEvent({ type: 'htmx:afterSwap', target: button, swapTarget: out('<div id="out">GET 1</div>') });
	const entries = runInContext('eventGroups', context).get;
	const before = entries.find((e) => e.type === 'htmx:beforeSwap');
	const after = entries.find((e) => e.type === 'htmx:afterSwap');
	expect(before.snapshot.markup).toBe('<div id="out">empty</div>');
	expect(before.beforeSwap).toBe(undefined);
	expect(after.beforeSwap).toBe('<div id="out">empty</div>');
	expect(after.snapshot.markup).toBe('<div id="out">GET 1</div>');
});

test('an element without an id is never paired, and a non-swap event shows only its own markup', () => {
	const context = loadPanel();
	const anonymous = (markup) => ({ tagName: 'DIV', id: '', className: '', attributes: [], markup });
	context.handleHtmxEvent({ type: 'htmx:beforeSwap', target: anonymous('<div>a</div>') });
	context.handleHtmxEvent({ type: 'htmx:afterSwap', target: anonymous('<div>b</div>') });
	const entries = runInContext('eventGroups', context).div;
	expect(entries.find((e) => e.type === 'htmx:afterSwap').beforeSwap).toBe(undefined);
	context.handleHtmxEvent({ type: 'htmx:load', target: { tagName: 'P', id: 'x', className: '', attributes: [], markup: '<p id="x"></p>' } });
	const load = runInContext('eventGroups', context).x[0];
	expect(load.snapshot).toEqual({ markup: '<p id="x"></p>' });
	expect(load.beforeSwap).toBe(undefined);
});

test('a target that failed to serialize reaches the panel with a readable line', () => {
	const context = loadPanel();
	context.handleHtmxEvent({ type: 'htmx:afterRequest', target: { error: 'Failed to get element info' } });
	const groups = runInContext('eventGroups', context);
	const entry = Object.values(groups).flat()[0];
	expect(entry.type).toBe('htmx:afterRequest');
	expect(entry.snapshot).toEqual({ unavailable: 'Snapshot unavailable: Failed to get element info' });
	expect(context.elementSnapshot({ tagName: 'DIV', id: '', attributes: [] })).toEqual({
		unavailable: 'Snapshot unavailable: no markup was captured for this element',
	});
});

// Roger #45776: on htmx 4, after:swap fires on the button while ctx.target is #out. Two swaps from
// the same unchanged button and the same request, with different #out markup, must stay separate.
test('htmx 4 repeats on one button with different swap-target markup keep separate entries', () => {
	const context = loadPanel();
	const button = { tagName: 'BUTTON', id: 'get', className: '', attributes: [], markup: '<button id="get">GET</button>' };
	const out = (markup) => ({ tagName: 'DIV', id: 'out', className: '', attributes: [], markup });
	const detail = { ctx: { request: { method: 'GET', action: '/fragment/get' } } };
	const swap = (type, markup) => context.handleHtmxEvent({ type, target: button, swapTarget: out(markup), detail });
	swap('htmx:before:swap', '<div id="out">empty</div>');
	swap('htmx:after:swap', '<div id="out"><p>1</p></div>');
	swap('htmx:before:swap', '<div id="out"><p>1</p></div>');
	swap('htmx:after:swap', '<div id="out"><p>2</p></div>');
	swap('htmx:before:swap', '<div id="out"><p>2</p></div>');
	swap('htmx:after:swap', '<div id="out"><p>2</p></div>');
	const after = runInContext('eventGroups', context).get.filter((e) => e.type === 'htmx:after:swap');
	expect(after.map((e) => [e.beforeSwap, e.snapshot.markup])).toEqual([
		['<div id="out">empty</div>', '<div id="out"><p>1</p></div>'],
		['<div id="out"><p>1</p></div>', '<div id="out"><p>2</p></div>'],
		['<div id="out"><p>2</p></div>', '<div id="out"><p>2</p></div>'],
	]);
	// A true repeat (same Before and After) still folds.
	swap('htmx:before:swap', '<div id="out"><p>2</p></div>');
	swap('htmx:after:swap', '<div id="out"><p>2</p></div>');
	const folded = runInContext('eventGroups', context).get.filter((e) => e.type === 'htmx:after:swap');
	expect(folded).toHaveLength(3);
	expect(folded[2].timestamps).toHaveLength(2);
});
