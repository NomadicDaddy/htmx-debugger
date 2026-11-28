import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import { runInContext } from 'node:vm';
import { loadRenderedPanel as loadPanel } from './panel-dom.js';

// The panel's disclosures, filters, Clear and announcements, rendered by the real panel code into a
// small DOM stand-in. A browser supplies what this can't, Tab order and Enter and Space on a native
// button; here each disclosure is checked to be a native button with its state, and focus and
// expansion are checked to survive incoming events.
const shippedCss = readFileSync(new URL('../output.css', import.meta.url), 'utf8');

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

// Morticia #47876 and Roger #47903: every diagnostic line is announced in order. A repeat is a new
// line, a second message close behind the first never replaces it, and only the newest 10 stay.
test('each diagnostic, repeats and quick successors included, is its own announced line', () => {
	const { context, announced } = loadPanel();
	context.handlePanelMessage({ type: 'ERROR', error: 'boom' });
	context.handlePanelMessage({ type: 'ERROR', error: 'boom' });
	context.addDebugMessage('Page reloaded. Waiting for new htmx events...', 'text-yellow-800');
	expect(announced()).toEqual(['Error [background]: boom', 'Error [background]: boom', 'Page reloaded. Waiting for new htmx events...']);
	for (let i = 1; i <= 12; i++) context.handlePanelMessage({ type: 'ERROR', error: `e${i}` });
	expect(announced().length).toBe(10);
	expect(announced()[0]).toBe('Error [background]: e3');
	expect(announced().at(-1)).toBe('Error [background]: e12');
});

// The disclosure arrow is CSS ::before content, which browsers fold into a button's accessible
// name, so a screen reader read "▶" before every disclosure (b4f74f6 panel check). The shipped
// stylesheet gives it empty alternative text after the plain fallback.
test('the shipped disclosure arrow carries empty alternative text', () => {
	const plain = shippedCss.indexOf("content: '▶';");
	const withAlt = shippedCss.indexOf("content: '▶' / '';");
	expect(plain).not.toBe(-1);
	expect(withAlt).toBeGreaterThan(plain);
});
