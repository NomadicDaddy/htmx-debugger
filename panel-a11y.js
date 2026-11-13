// Accessible building blocks for the panel: disclosure buttons, the polite announcer and the
// two-step Clear. panel.html loads this before panel.js, which reads them off one global.
globalThis.__htmxDebuggerPanelA11y = (() => {
	let nextContentId = 1;

	// Show or hide a disclosure's content and keep its button's state in step with it.
	function setExpanded(button, content, open) {
		content.classList.toggle('hidden', !open);
		button.classList.toggle('collapsed', !open);
		button.setAttribute('aria-expanded', String(open));
	}

	// A heading holding a native button, so Tab reaches it and Enter and Space operate it. The
	// button names the region it controls, and focusKey lets a re-render put focus back on the
	// same logical control.
	function disclosure({ level, label, className, content, focusKey }) {
		const heading = document.createElement(`h${level}`);
		const button = document.createElement('button');
		button.type = 'button';
		button.className = className;
		button.textContent = label;
		button.dataset.focusKey = focusKey;
		if (!content.id) content.id = `disclosure-${nextContentId++}`;
		button.setAttribute('aria-controls', content.id);
		setExpanded(button, content, !content.classList.contains('hidden'));
		button.addEventListener('click', () => setExpanded(button, content, content.classList.contains('hidden')));
		heading.appendChild(button);
		return heading;
	}

	// The focused disclosure's key before a re-render, and the same control after it.
	function focusedKey() {
		return document.activeElement?.dataset?.focusKey ?? null;
	}

	function restoreFocus(container, key) {
		if (key === null) return;
		const match = Array.from(container.querySelectorAll('button')).find((button) => button.dataset.focusKey === key);
		match?.focus();
	}

	// Diagnostics go to one polite live region, never the event list, which changes too often to
	// be live. The region is emptied, and the message is written ANNOUNCE_DELAY_MS later: emptying
	// and refilling it in one task can leave no change for a screen reader to speak, so a repeated
	// message would be silent (Morticia #47876). A newer message replaces one still waiting.
	const ANNOUNCE_DELAY_MS = 100;
	let pendingAnnouncement = null;
	function announce(message) {
		const region = document.getElementById('panel-announcer');
		if (!region) return;
		clearTimeout(pendingAnnouncement);
		region.textContent = '';
		pendingAnnouncement = setTimeout(() => {
			pendingAnnouncement = null;
			region.textContent = message;
		}, ANNOUNCE_DELAY_MS);
	}

	// Clear asks twice: the first press arms it for CLEAR_CONFIRM_MS and says so, the second clears.
	// Waiting it out, or Escape, cancels with nothing lost. With nothing captured it clears at once.
	const CLEAR_CONFIRM_MS = 5000;
	function confirmingClear(button, { hasCaptures, clear }) {
		const restingLabel = button.textContent;
		let armed = null;
		const disarm = () => {
			clearTimeout(armed);
			armed = null;
			button.textContent = restingLabel;
		};
		const cancel = () => {
			disarm();
			announce('Clear cancelled. Captured events kept.');
		};
		button.addEventListener('click', () => {
			if (armed === null && hasCaptures()) {
				button.textContent = 'Press again to clear';
				announce('Press Clear Events again within 5 seconds to clear every captured event.');
				armed = setTimeout(cancel, CLEAR_CONFIRM_MS);
				return;
			}
			disarm();
			clear();
			announce('Captured events cleared.');
		});
		button.addEventListener('keydown', (event) => {
			if (event.key === 'Escape' && armed !== null) cancel();
		});
	}

	return { announce, confirmingClear, disclosure, focusedKey, restoreFocus, setExpanded };
})();
