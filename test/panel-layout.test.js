import { expect, test } from 'bun:test';
import { readSource } from './runtime-scripts.js';

// devtools-event-panel: the list carries overflow-hidden for its rounded
// corners, and Tailwind 4 puts utility classes in a later cascade layer than the panel's own rules,
// so a height limit on the list cuts events off instead of scrolling them. The page scrolls instead.
test('nothing limits the height of the event list', () => {
	for (const file of ['tailwind.css', 'output.css']) {
		expect(readSource(file)).not.toMatch(/#debug-info[^{}]*\{[^}]*(?:height|max-h-|\bh-)/);
	}
	const classes = /<div id="debug-info" class="([^"]*)"/.exec(readSource('panel.html'))?.[1];
	expect(classes).toBeDefined();
	expect(classes).not.toMatch(/(?:^|\s)(?:max-)?h-/);
});
