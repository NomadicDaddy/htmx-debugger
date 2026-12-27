import { createContext } from 'node:vm';
import { PANEL_SCRIPTS, runScripts } from './runtime-scripts.js';

// A small DOM stand-in for panel.html, enough for the panel's real code to render its event list,
// disclosures, filters, Clear and announcements into it.
export class FakeElement {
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
	removeChild(child) {
		this.children.splice(this.children.indexOf(child), 1);
		child.parentElement = null;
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

export function loadRenderedPanel() {
	const timers = [];
	let timerIds = 0;
	// The inspected page: a test changes its origin and calls navigated, as a reload does.
	const page = { origin: 1000, navigated: null };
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
				inspectedWindow: { tabId: 1, eval: (expression, callback) => callback(page.origin) },
				network: { onNavigated: { addListener: (listener) => (page.navigated = listener) } },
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
	runScripts(context, PANEL_SCRIPTS);
	// The announcer's lines, oldest first, and its newest.
	const announced = () => byId['panel-announcer'].children.map((line) => line.textContent);
	const spoken = () => announced().at(-1);
	return { context, document, byId, page, timers, announced, spoken };
}
