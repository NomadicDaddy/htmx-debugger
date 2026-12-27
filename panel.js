/* global initializePanel, timeRequest, requestSummary, elementSnapshot, pairSwapSnapshot, forgetExpiredCorrelations */
/* global dropOldestOccurrences, droppedNotice */
/* global requestStarts:writable, beforeSwapMarkup:writable */
/* exported handleHtmxEvent, addDebugMessage, noteNavigationWrite */
console.log('Panel script loaded. Tab ID:', chrome.devtools.inspectedWindow.tabId);

// panel-a11y.js loads first and leaves the disclosures, announcer and Clear on one global;
// panel-render.js leaves the event list's DOM on another.
const a11y = globalThis.__htmxDebuggerPanelA11y;
const render = globalThis.__htmxDebuggerPanelRender;

// Group names come from the inspected element's id, and a page may legally use an element named
// constructor, __proto__ or toString, so the store must have no prototype: on a plain object,
// eventGroups['__proto__'] mutates it and eventGroups['constructor'] matches an inherited value
// that is not an event array, and grouping then throws before such an element's events render.
// Every reset goes through here, so no plain-object store can come back by Clear or navigation.
const newEventGroups = () => Object.create(null);
let eventGroups = newEventGroups();
let droppedOccurrences = 0;
let activeFilter = 'ALL';
const FILTER_EVENT_TYPES = {
	REQUEST: ['htmx:beforeRequest', 'htmx:before:request', 'htmx:beforeSend', 'htmx:before:send', 'htmx:xhr:loadstart'],
	RESPONSE: ['htmx:afterRequest', 'htmx:after:request', 'htmx:before:response', 'htmx:response:error', 'htmx:xhr:loadend', 'htmx:load', 'htmx:xhr:load'],
};

// The panel rebuilds its whole list on every event. Expansion and keyboard focus are carried across
// each rebuild, so an open entry stays open and a focused disclosure keeps focus while events arrive.
function updateDebugInfo() {
	const debugInfo = document.getElementById('debug-info');
	const expansion = new Map();
	const isOpen = (element) => !element.classList.contains('hidden');
	debugInfo.querySelectorAll('.event-group').forEach((group) => {
		expansion.set(group.dataset.group, {
			open: isOpen(group.querySelector('.events-container')),
			entries: new Map(
				Array.from(group.querySelectorAll('.htmx-event'), (entry) => [
					entry.dataset.entry,
					{
						open: isOpen(entry.querySelector('.event-content')),
						fullDataOpen: isOpen(entry.querySelector('.full-data-content')),
					},
				])
			),
		});
	});
	const focusKey = a11y.focusedKey();
	debugInfo.innerHTML = '';
	if (droppedOccurrences > 0) debugInfo.appendChild(render.messageLine(droppedNotice(droppedOccurrences), 'text-yellow-800'));

	Object.entries(eventGroups).forEach(([groupName, events]) => {
		const groupElement = render.createGroupElement(groupName, events);
		const state = expansion.get(groupName);
		if (state) {
			a11y.setExpanded(groupElement.querySelector('.group-header'), groupElement.querySelector('.events-container'), state.open);
			groupElement.querySelectorAll('.htmx-event').forEach((entry) => {
				const entryState = state.entries.get(entry.dataset.entry);
				if (!entryState) return;
				a11y.setExpanded(entry.querySelector('.event-header'), entry.querySelector('.event-content'), entryState.open);
				a11y.setExpanded(entry.querySelector('.full-data-toggle'), entry.querySelector('.full-data-content'), entryState.fullDataOpen);
			});
		}
		debugInfo.appendChild(groupElement);
	});
	filterDebugInfo();
	a11y.restoreFocus(debugInfo, focusKey);
}

document.getElementById('search-input').addEventListener('input', () => filterDebugInfo());

a11y.confirmingClear(document.getElementById('clear-button'), {
	hasCaptures: () => Object.keys(eventGroups).length > 0,
	clear: () => {
		document.getElementById('debug-info').innerHTML = '<p class="text-gray-500 text-center py-4">Debug information cleared. Waiting for new htmx events…</p>';
		eventGroups = newEventGroups();
		droppedOccurrences = 0;
		beforeSwapMarkup = new Map();
		requestStarts = new Map();
	},
});

// The selected filter is told by aria-pressed as well as by color, and its colors, hover included,
// keep white text at 4.5:1 or better.
const ACTIVE_FILTER_CLASSES = ['active', 'bg-blue-700', 'text-white', 'hover:bg-blue-800'];
const INACTIVE_FILTER_CLASSES = ['bg-gray-200', 'text-gray-700', 'hover:bg-gray-300'];

document.querySelectorAll('.filter-button').forEach((button) => {
	button.addEventListener('click', function () {
		document.querySelectorAll('.filter-button').forEach((btn) => {
			btn.classList.remove(...ACTIVE_FILTER_CLASSES);
			btn.classList.add(...INACTIVE_FILTER_CLASSES);
			btn.setAttribute('aria-pressed', 'false');
		});
		this.classList.remove(...INACTIVE_FILTER_CLASSES);
		this.classList.add(...ACTIVE_FILTER_CLASSES);
		this.setAttribute('aria-pressed', 'true');
		activeFilter = this.dataset.filter;
		filterDebugInfo();
	});
});

function filterDebugInfo() {
	const searchTerm = document.getElementById('search-input').value.toLowerCase();
	document.querySelectorAll('.htmx-event').forEach((event) => {
		const matchesFilter = activeFilter === 'ALL' || FILTER_EVENT_TYPES[activeFilter].includes(event.dataset.eventType);
		const matchesSearch = event.querySelector('.event-content').textContent.toLowerCase().includes(searchTerm);
		event.style.display = matchesFilter && matchesSearch ? 'block' : 'none';
	});
	document.querySelectorAll('.event-group').forEach((group) => {
		const shown = Array.from(group.querySelectorAll('.htmx-event')).some((event) => event.style.display === 'block');
		group.style.display = shown ? 'block' : 'none';
	});
}

function addDebugMessage(message, className = 'text-gray-600') {
	document.getElementById('debug-info').appendChild(render.messageLine(message, className));
	a11y.announce(message);
}

// Page reloads. onNavigated also fires for the page the panel opened on, a moment after it opens,
// and clearing then wiped a request in flight: its first events and its start time
// (remediation-20261113-htmx4-first-request-untimed-in-native-panel). So the panel clears only
// when the inspected document changed, which its performance.timeOrigin tells; an unreadable
// origin counts as a change. The check is asynchronous, and everything stays live while it runs,
// so a request that ends during it is still timed. A reload then removes only what existed when
// it fired: the store's entries, and the request starts and before-swap markup not written again
// since, so a new page's request that starts during the check keeps its start (Morticia #46785).
const pendingNavigationChecks = new Set();

// Repeats of the same event on the same target fold into one entry. For a request event the
// request (verb and path) is part of that identity: a GET and a POST that both update #out are
// different requests and keep separate entries, so each one's details stay inspectable, and a
// folded entry's Request section and Full Event Data both describe its first occurrence (Roger
// #45711). The snapshot the entry displays is part of it too: its markup, or the swap target's
// Before and After, which on htmx 4 belong to #out while the event fires on an unchanged button.
// An occurrence whose snapshot differs is a new entry rather than a fold that would hide it
// (Roger #45776). A request's duration is part of it as well, so each timed request keeps its
// own entry.
function sameEntry(a, b) {
	const requestKey = (entry) => (entry.request ? `${entry.request.verb ?? ''} ${entry.request.path ?? ''} ${entry.request.duration ?? ''}` : '');
	const snapshotKey = (entry) => JSON.stringify([entry.snapshot, entry.beforeSwap ?? null]);
	return a.type === b.type && JSON.stringify(a.target) === JSON.stringify(b.target) && requestKey(a) === requestKey(b) && snapshotKey(a) === snapshotKey(b);
}

function heldByNavigationCheck(entry) {
	for (const check of pendingNavigationChecks) {
		if (check.stale.has(entry)) return true;
	}
	return false;
}

// A map Clear replaced during the check is new, so a check has no record of it and leaves it be.
function noteNavigationWrite(map, key) {
	for (const check of pendingNavigationChecks) check.written.get(map)?.add(key);
}

function forgetStale(map, check) {
	const written = check.written.get(map);
	if (!written) return;
	for (const key of check.snapshot.get(map)) {
		if (!written.has(key)) map.delete(key);
	}
}

// The same document after all: a repeat that arrived during the check becomes the fold into its
// held twin that it would otherwise have been.
function foldRepeatsIntoHeldTwins(check) {
	let merged = false;
	for (const [groupName, events] of Object.entries(eventGroups)) {
		eventGroups[groupName] = events.filter((entry) => {
			if (check.stale.has(entry)) return true;
			const twin = events.find((e) => check.stale.has(e) && sameEntry(e, entry));
			if (!twin) return true;
			twin.timestamps.push(...entry.timestamps);
			merged = true;
			return false;
		});
	}
	if (merged) updateDebugInfo();
}

function readDocumentOrigin() {
	return new Promise((resolve) => {
		chrome.devtools.inspectedWindow.eval('performance.timeOrigin', (result, exception) => {
			resolve(exception || typeof result !== 'number' ? null : result);
		});
	});
}
let documentOrigin = readDocumentOrigin();

chrome.devtools.network.onNavigated.addListener(function () {
	const check = {
		stale: new Set(Object.values(eventGroups).flat()),
		snapshot: new Map([
			[requestStarts, [...requestStarts.keys()]],
			[beforeSwapMarkup, [...beforeSwapMarkup.keys()]],
		]),
		written: new Map([
			[requestStarts, new Set()],
			[beforeSwapMarkup, new Set()],
		]),
	};
	pendingNavigationChecks.add(check);
	const before = documentOrigin;
	documentOrigin = readDocumentOrigin();
	Promise.all([before, documentOrigin]).then(([previous, current]) => {
		pendingNavigationChecks.delete(check);
		if (previous !== null && previous === current) {
			foldRepeatsIntoHeldTwins(check);
			return;
		}
		console.log('Page reloaded, reinitializing htmx-debugger');
		const kept = newEventGroups();
		for (const [groupName, events] of Object.entries(eventGroups)) {
			const fresh = events.filter((entry) => !check.stale.has(entry));
			if (fresh.length > 0) kept[groupName] = fresh;
		}
		eventGroups = kept;
		droppedOccurrences = 0;
		forgetStale(requestStarts, check);
		forgetStale(beforeSwapMarkup, check);
		updateDebugInfo();
		addDebugMessage('Page reloaded. Waiting for new htmx events…', 'text-yellow-800');
		initializePanel();
	});
});

// Add configurable option to suppress empty events
const SUPPRESS_EMPTY_EVENTS = true; // Set to false to allow all events

function handleHtmxEvent(event) {
	if (SUPPRESS_EMPTY_EVENTS && !event.target && (!event.detail || Object.keys(event.detail).length === 0)) {
		console.log(`Suppressed empty ${event.type} event`);
		return;
	}

	// Check if event is a valid object
	if (typeof event !== 'object' || event === null) {
		console.warn(`Received an event that is no object: ${typeof event}`);
		return;
	}

	forgetExpiredCorrelations();

	// Determine the event type and timestamp
	let eventType = event.type || (event.detail && event.detail.type) || 'unknown';
	let eventTimestamp = event.timestamp || new Date().toISOString();

	// Create a normalized event object
	let normalizedEvent = {
		type: eventType,
		timestamps: [eventTimestamp],
		target: event.target || event.detail?.target || null,
		detail: event.detail || null,
		xhr: event.xhr || null,
		responseHeaders: event.responseHeaders || null,
		request: requestSummary(event),
		snapshot: elementSnapshot(event.swapTarget || event.target),
		// Add any other properties you want to preserve
	};
	pairSwapSnapshot(normalizedEvent, event.swapTarget || event.target);
	timeRequest(normalizedEvent, event);

	let groupName = determineGroupName(normalizedEvent);

	if (!eventGroups[groupName]) {
		eventGroups[groupName] = [];
	}

	// An entry held by a pending navigation check may belong to a page that is gone, so nothing
	// folds into it until the check settles (Roger #46828).
	let existingEvent = eventGroups[groupName].find((e) => !heldByNavigationCheck(e) && sameEntry(e, normalizedEvent));

	if (existingEvent) {
		// If it exists, add the new timestamp to the existing event
		existingEvent.timestamps.push(eventTimestamp);
	} else {
		// Otherwise, add the new event to the group
		eventGroups[groupName].push(normalizedEvent);
	}

	droppedOccurrences += dropOldestOccurrences(eventGroups);

	// Update the display
	updateDebugInfo();
}

function determineGroupName(event) {
	if (event.target && event.target.id) {
		return event.target.id;
	} else if (event.target && event.target.tagName) {
		return event.target.tagName.toLowerCase();
	} else if (event.type && event.type.startsWith('htmx:')) {
		return event.type.slice('htmx:'.length);
	} else {
		return 'other';
	}
}
