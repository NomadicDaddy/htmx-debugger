import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import { createContext, runInContext } from 'node:vm';

// The panel's disclosures, filters, Clear and announcements, rendered by the real panel code into a
// small DOM stand-in. A browser supplies what this can't, Tab order and Enter and Space on a native
// button; here each disclosure is checked to be a native button with its state, and focus and
// expansion are checked to survive incoming events.
const a11ySource = readFileSync(new URL('../panel-a11y.js', import.meta.url), 'utf8');
const panelSource = readFileSync(new URL('../panel.js', import.meta.url), 'utf8');

class FakeElement {
	constructor(document, tagName) {
		this.ownerDocument = document;
		this.tagName = tagName.toUpperCase();
		this.children = [];
		this.parentElement = null;
		this.className = '';
		this.dataset = {};
		this.style = {};
		this.attributes = new Map();
		this.listeners = new Map();
		this.ownText = '';
		this.id = '';
		this.value = '';
		const element = this;
		this.classList = {
			contains: (name) => element.className.split(/\s+/).includes(name),
			add: (...names) => names.forEach((name) => element.classList.toggle(name, true)),
			remove: (...names) => names.forEach((name) => element.classList.toggle(name, false)),
			toggle: (name, force) => {
				const names = element.className.split(/\s+/).filter(Boolean);
				const on = force ?? !names.includes(name);
				element.className = (on ? [...new Set([...names, name])] : names.filter((n) => n !== name)).join(' ');
			},
		};
	}
	get textContent() {
		return this.ownText + this.children.map((child) => child.textContent).join('');
	}
	set textContent(text) {
		this.children = [];
		this.ownText = String(text);
	}
	set innerHTML(markup) {
		this.children = [];
		this.ownText = String(markup).replace(/<[^>]*>/g, '');
	}
	appendChild(child) {
		child.parentElement = this;
		this.children.push(child);
		return child;
	}
	setAttribute(name, value) {
		this.attributes.set(name, String(value));
	}
	getAttribute(name) {
		return this.attributes.get(name) ?? null;
	}
	addEventListener(type, listener) {
		this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
	}
	dispatch(type, event = {}) {
		for (const listener of this.listeners.get(type) ?? []) listener.call(this, { target: this, ...event });
	}
	click() {
		this.dispatch('click');
	}
	focus() {
		this.ownerDocument.activeElement = this;
	}
	matches(selector) {
		if (selector.startsWith('.')) return this.classList.contains(selector.slice(1));
		return this.tagName === selector.toUpperCase();
	}
	querySelectorAll(selector) {
		const found = [];
		const walk = (element) => {
			for (const child of element.children) {
				if (child.matches(selector)) found.push(child);
				walk(child);
			}
		};
		walk(this);
		return found;
	}
	querySelector(selector) {
		return this.querySelectorAll(selector)[0] ?? null;
	}
}

function loadPanel() {
	const timers = [];
	let timerIds = 0;
	const document = { activeElement: null, addEventListener() {} };
	const root = new FakeElement(document, 'body');
	const byId = {};
	const make = (tag, id, className = '') => {
		const element = root.appendChild(new FakeElement(document, tag));
		element.id = id;
		element.className = className;
		byId[id] = element;
		return element;
	};
	make('div', 'connection-status-container');
	make('button', 'clear-button').textContent = 'Clear Events';
	make('input', 'search-input');
	for (const filter of ['ALL', 'REQUEST', 'RESPONSE']) {
		const button = make('button', `filter-${filter}`, filter === 'ALL' ? 'filter-button active' : 'filter-button');
		button.dataset.filter = filter;
	}
	make('div', 'debug-info');
	make('div', 'panel-announcer');
	Object.assign(document, {
		createElement: (tag) => new FakeElement(document, tag),
		getElementById: (id) => byId[id] ?? null,
		querySelectorAll: (selector) => root.querySelectorAll(selector),
	});
	const context = createContext({
		chrome: {
			devtools: {
				inspectedWindow: { tabId: 1, eval: () => {} },
				network: { onNavigated: { addListener() {} } },
			},
			runtime: { connect: () => ({ onMessage: { addListener() {} }, onDisconnect: { addListener() {} }, postMessage() {} }) },
		},
		console: { log() {}, warn() {}, error() {} },
		document,
		setTimeout: (callback, ms) => {
			const id = ++timerIds;
			timers.push({ id, callback, ms });
			return id;
		},
		clearTimeout: (id) => {
			const index = timers.findIndex((timer) => timer.id === id);
			if (index !== -1) timers.splice(index, 1);
		},
		setInterval() {},
		Date,
	});
	runInContext(a11ySource, context);
	runInContext(panelSource, context);
	// What the announcer says once its pending message is written.
	const spoken = () => {
		const due = timers.filter((timer) => timer.ms === 100);
		due.forEach((timer) => {
			timers.splice(timers.indexOf(timer), 1);
			timer.callback();
		});
		return byId['panel-announcer'].textContent;
	};
	return { context, document, byId, timers, spoken };
}

const target = (id) => ({ tagName: 'P', id, className: '', attributes: [], markup: `<p id="${id}"></p>` });
const arrive = (context, type, id = 'x') => context.handleHtmxEvent({ type, target: target(id) });
const button = (scope, selector) => scope.querySelector(selector);
const controlled = (byId, disclosure) => byId['debug-info'].querySelectorAll('div').find((element) => element.id === disclosure.getAttribute('aria-controls'));

test('each disclosure is a native button in its heading, naming the region it controls', () => {
	const { context, byId } = loadPanel();
	arrive(context, 'htmx:load');
	const info = byId['debug-info'];
	for (const [selector, level] of [
		['.group-header', 'H2'],
		['.event-header', 'H3'],
		['.full-data-toggle', 'H4'],
	]) {
		const disclosure = button(info, selector);
		expect(disclosure.tagName).toBe('BUTTON');
		expect(disclosure.type).toBe('button');
		expect(disclosure.parentElement.tagName).toBe(level);
		expect(disclosure.getAttribute('aria-expanded')).toBe('false');
		expect(controlled(byId, disclosure).classList.contains('hidden')).toBe(true);
	}
	const ids = info.querySelectorAll('button').map((disclosure) => disclosure.getAttribute('aria-controls'));
	expect(new Set(ids).size).toBe(ids.length);
});

test('operating a disclosure keeps aria-expanded in step, and incoming events keep it open', () => {
	const { context, byId } = loadPanel();
	arrive(context, 'htmx:load');
	const info = byId['debug-info'];
	for (const selector of ['.group-header', '.event-header', '.full-data-toggle']) button(info, selector).click();
	for (const selector of ['.group-header', '.event-header', '.full-data-toggle']) {
		expect(button(info, selector).getAttribute('aria-expanded')).toBe('true');
	}
	arrive(context, 'htmx:afterSwap', 'y');
	arrive(context, 'htmx:load');
	for (const selector of ['.group-header', '.event-header', '.full-data-toggle']) {
		const disclosure = button(info, selector);
		expect(disclosure.getAttribute('aria-expanded')).toBe('true');
		expect(controlled(byId, disclosure).classList.contains('hidden')).toBe(false);
	}
	button(info, '.event-header').click();
	expect(button(info, '.event-header').getAttribute('aria-expanded')).toBe('false');
});

test('a focused disclosure keeps focus on the same control when events arrive', () => {
	const { context, document, byId } = loadPanel();
	arrive(context, 'htmx:load');
	const info = byId['debug-info'];
	button(info, '.group-header').click();
	const before = button(info, '.event-header');
	before.focus();
	arrive(context, 'htmx:afterSwap', 'y');
	const after = button(info, '.event-header');
	expect(after).not.toBe(before);
	expect(document.activeElement).toBe(after);
	expect(after.dataset.focusKey).toBe(before.dataset.focusKey);
});

test('the selected filter is told by aria-pressed', () => {
	const { byId } = loadPanel();
	byId['filter-REQUEST'].click();
	expect(byId['filter-REQUEST'].getAttribute('aria-pressed')).toBe('true');
	expect(byId['filter-ALL'].getAttribute('aria-pressed')).toBe('false');
	expect(byId['filter-REQUEST'].classList.contains('bg-blue-700')).toBe(true);
	expect(byId['filter-ALL'].classList.contains('bg-blue-700')).toBe(false);
});

test('Clear asks first: one press keeps every capture, a second clears, waiting or Escape cancels', () => {
	const { context, byId, timers, spoken } = loadPanel();
	const clear = byId['clear-button'];
	const captured = () => runInContext('Object.keys(eventGroups).length', context);
	arrive(context, 'htmx:load');
	clear.click();
	expect(captured()).toBe(1);
	expect(clear.textContent).toBe('Press again to clear');
	expect(spoken()).toContain('again within 5 seconds');
	timers.find((timer) => timer.ms === 5000).callback();
	expect(captured()).toBe(1);
	expect(clear.textContent).toBe('Clear Events');
	clear.click();
	clear.dispatch('keydown', { key: 'Escape' });
	expect(captured()).toBe(1);
	expect(spoken()).toBe('Clear cancelled. Captured events kept.');
	clear.click();
	clear.click();
	expect(captured()).toBe(0);
	expect(spoken()).toBe('Captured events cleared.');
	expect(byId['debug-info'].textContent).toContain('Waiting for new htmx events');
	clear.click();
	expect(clear.textContent).toBe('Clear Events');
});

test('diagnostics are announced, and an unchanged connection status is not re-announced', () => {
	const { context, byId, spoken } = loadPanel();
	const status = byId['connection-status-container'];
	context.updateConnectionStatus(true);
	const shown = status.children[0];
	expect(shown.textContent).toBe('Connected');
	context.updateConnectionStatus(true);
	expect(status.children[0]).toBe(shown);
	context.updateConnectionStatus(false);
	expect(status.textContent).toBe('Disconnected');
	context.handlePanelMessage({ type: 'ERROR', error: 'boom' });
	expect(spoken()).toBe('Error [background]: boom');
});

// Morticia #47876: emptying and refilling the region in one task leaves no change to speak, so a
// repeated message must clear the region first and write itself back only after a delay.
test('a repeated diagnostic empties the announcer before saying it again', () => {
	const { context, byId, spoken } = loadPanel();
	context.handlePanelMessage({ type: 'ERROR', error: 'boom' });
	expect(byId['panel-announcer'].textContent).toBe('');
	expect(spoken()).toBe('Error [background]: boom');
	context.handlePanelMessage({ type: 'ERROR', error: 'boom' });
	expect(byId['panel-announcer'].textContent).toBe('');
	expect(spoken()).toBe('Error [background]: boom');
	context.handlePanelMessage({ type: 'ERROR', error: 'first' });
	context.handlePanelMessage({ type: 'ERROR', error: 'second' });
	expect(spoken()).toBe('Error [background]: second');
});
