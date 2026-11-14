console.log('Panel script loaded. Tab ID:', chrome.devtools.inspectedWindow.tabId);

// panel-a11y.js loads first and leaves the disclosures, announcer and Clear on one global.
const a11y = globalThis.__htmxDebuggerPanelA11y;

let backgroundPageConnection = null;
let reconnectAttempts = 0;
let reconnectScheduled = false;
let reconnectExhaustedWarned = false;
const MAX_RECONNECT_ATTEMPTS = 5;
const RECONNECT_BASE_DELAY = 1000;
const RECONNECT_MAX_DELAY = 16000;
// A live port carries a HEARTBEAT every 5 seconds, so 16 seconds covers three missed
// heartbeats plus a delay in the background script's own scheduling.
const RECONNECT_PORT_TIMEOUT = 16000;
let portTimeoutTimer = null;

function handlePortDisconnect() {
	backgroundPageConnection = null;
	console.log('Background port disconnected. Scheduling reconnect...');
	updateConnectionStatus(false);
	scheduleReconnect();
}

function connectToBackground() {
	if (backgroundPageConnection) {
		// A port being replaced must not fire this handler again once its replacement is in
		// place, so its listeners come off before the reference is dropped.
		backgroundPageConnection.onMessage.removeListener(handlePanelMessage);
		backgroundPageConnection.onDisconnect.removeListener(handlePortDisconnect);
		// Close it too, so a silent port replaced after a heartbeat timeout doesn't stay open
		// beside its replacement. A port whose worker is already gone may throw here.
		try {
			backgroundPageConnection.disconnect();
		} catch (error) {
			console.log('Replaced port was already closed:', error);
		}
	}
	backgroundPageConnection = chrome.runtime.connect({
		name: 'panel',
	});
	backgroundPageConnection.onMessage.addListener(handlePanelMessage);
	backgroundPageConnection.onDisconnect.addListener(handlePortDisconnect);
	watchForHeartbeat();
	return backgroundPageConnection;
}

// The service worker may be stopped or replaced between messages, and a port to a dead
// worker delivers neither messages nor a disconnect. A fresh port that stays silent past
// RECONNECT_PORT_TIMEOUT is treated as dead and re-created.
function watchForHeartbeat() {
	if (portTimeoutTimer) {
		clearTimeout(portTimeoutTimer);
	}
	portTimeoutTimer = setTimeout(() => {
		portTimeoutTimer = null;
		if (!backgroundPageConnection) return;
		console.log('No heartbeat from the background script. Re-creating the port...');
		scheduleReconnect();
	}, RECONNECT_PORT_TIMEOUT);
}

function scheduleReconnect() {
	if (reconnectScheduled) return;

	// The five quick attempts are bounded. After them, checkHeartbeat (polled every 30 s, acting once
	// the heartbeat is more than 60 s stale, so about every 90 s) replaces the port and re-sends
	// init, and a page navigation re-sends init too, so a panel whose worker comes back later
	// recovers without reopening DevTools (Roger and Morticia, reviews of 8887feb and f75f83d).
	if (reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
		if (!reconnectExhaustedWarned) {
			reconnectExhaustedWarned = true;
			console.warn('Quick reconnect attempts used up. Retrying about every 90 seconds.');
		}
		return;
	}

	const delay = Math.min(RECONNECT_BASE_DELAY * Math.pow(2, reconnectAttempts), RECONNECT_MAX_DELAY);
	reconnectAttempts++;
	reconnectScheduled = true;
	console.log(`Reconnecting to the background script in ${delay} ms (attempt ${reconnectAttempts} of ${MAX_RECONNECT_ATTEMPTS})`);
	setTimeout(() => {
		reconnectScheduled = false;
		connectToBackground();
		initializePanel();
	}, delay);
}

// Group names come from the inspected element's id, and a page may legally use an element named
// constructor, __proto__ or toString, so the store must have no prototype: on a plain object,
// eventGroups['__proto__'] mutates it and eventGroups['constructor'] matches an inherited value
// that is not an event array, and grouping then throws before such an element's events render.
// Every reset goes through here, so no plain-object store can come back by Clear or navigation.
const newEventGroups = () => Object.create(null);
let eventGroups = newEventGroups();
let activeFilter = 'ALL';
const FILTER_EVENT_TYPES = {
	REQUEST: ['htmx:beforeRequest', 'htmx:before:request', 'htmx:beforeSend', 'htmx:before:send', 'htmx:xhr:loadstart'],
	RESPONSE: ['htmx:afterRequest', 'htmx:after:request', 'htmx:before:response', 'htmx:response:error', 'htmx:xhr:loadend', 'htmx:load', 'htmx:xhr:load'],
};

let lastHeartbeatTime = Date.now();
const HEARTBEAT_TIMEOUT = 60000; // 60 seconds (twice the polling interval)

function checkHeartbeat() {
	const currentTime = Date.now();
	if (currentTime - lastHeartbeatTime > HEARTBEAT_TIMEOUT) {
		console.log('Heartbeat timeout, attempting to reconnect...');
		updateConnectionStatus(false);
		// Replace the port even when one is still set: a silent port to a stopped worker never
		// answers init, so re-posting on it would never recover (Morticia, review of f75f83d).
		connectToBackground();
		initializePanel();
	}
}

// Any message over the port proves the background is there, so every one counts as a heartbeat.
// Only HEARTBEAT used to, so a panel receiving live events still read "Disconnected" until the
// first heartbeat about 5 seconds after it connected (1.3.0 native acceptance).
function markConnectionLive() {
	lastHeartbeatTime = Date.now();
	reconnectAttempts = 0;
	reconnectExhaustedWarned = false;
	watchForHeartbeat();
	updateConnectionStatus(true);
}

function handlePanelMessage(message) {
	console.log('Panel received message:', message);
	markConnectionLive();
	if (message.type === 'HEARTBEAT') {
		// Nothing more: markConnectionLive is all a heartbeat does.
	} else if (message.type === 'HTMX_DEBUG_INFO' || message.type === 'HTMX_EVENT' || message.type === 'HTMX_EVENT_FOR_PANEL') {
		console.log('Received htmx event:', message.data);
		if (message.data) {
			handleHtmxEvent(message.data);
		} else {
			console.warn('Received htmx event message without data:', message);
		}
	} else if (message.type === 'TEST') {
		console.log('Received test message:', message.data);
		addDebugMessage(`Test message received: ${message.data}`, 'text-blue-700');
		updateConnectionStatus(true);
	} else if (message.type === 'TEST_CONFIRMATION') {
		console.log('Received test confirmation:', message.data);
		addDebugMessage(`Test confirmation: ${message.data}`, 'text-green-700');
		updateConnectionStatus(true);
	} else if (message.type === 'ERROR') {
		console.error('Received error message:', message.error);
		// Content-script errors are labelled by source; a missing source means the error came
		// from the background script itself.
		const source = message.source === 'content-script' ? ' [content script]' : ' [background]';
		addDebugMessage(`Error${source}: ${message.error}`, 'text-red-700');
	} else if (message.type === 'CONNECTION_TEST') {
		console.log('Received CONNECTION_TEST message');
		// No need to update UI for CONNECTION_TEST
	} else {
		console.warn('Received unknown message type:', message);
	}
}

function initializePanel() {
	if (!backgroundPageConnection) {
		// initializePanel is called on load, on navigation and after a heartbeat timeout;
		// with no port there is nothing to post on, so reconnect first.
		connectToBackground();
	}
	try {
		backgroundPageConnection.postMessage({
			name: 'init',
			tabId: chrome.devtools.inspectedWindow.tabId,
		});
	} catch (error) {
		// A port whose service worker died can throw on post; the 16-second heartbeat
		// watch re-creates it rather than letting the panel go dark.
		console.error('Failed to post init on the background port:', error);
		scheduleReconnect();
		return;
	}
	console.log('Panel initialized for tab:', chrome.devtools.inspectedWindow.tabId);
	lastHeartbeatTime = Date.now(); // Reset heartbeat time on initialization
}

// The panel rebuilds its whole list on every event. Expansion and keyboard focus are carried across
// each rebuild, so an open entry stays open and a focused disclosure keeps focus while events arrive.
function updateDebugInfo() {
	const debugInfo = document.getElementById('debug-info');
	const expansion = new Map();
	const isOpen = (element) => !element.classList.contains('hidden');
	debugInfo.querySelectorAll('.event-group').forEach((group) => {
		expansion.set(group.dataset.group, {
			open: isOpen(group.querySelector('.events-container')),
			entries: Array.from(group.querySelectorAll('.htmx-event'), (entry) => ({
				open: isOpen(entry.querySelector('.event-content')),
				fullDataOpen: isOpen(entry.querySelector('.full-data-content')),
			})),
		});
	});
	const focusKey = a11y.focusedKey();
	debugInfo.innerHTML = '';

	Object.entries(eventGroups).forEach(([groupName, events]) => {
		const groupElement = createGroupElement(groupName, events);
		const state = expansion.get(groupName);
		if (state) {
			a11y.setExpanded(groupElement.querySelector('.group-header'), groupElement.querySelector('.events-container'), state.open);
			groupElement.querySelectorAll('.htmx-event').forEach((entry, index) => {
				const entryState = state.entries[index];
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

// Groups are h2 under the panel's h1, entries h3, and an entry's sections h4, each disclosure a
// native button inside its heading.
function createGroupElement(groupName, events) {
	const groupElement = document.createElement('div');
	groupElement.className = 'event-group mb-4 border border-gray-200 rounded-lg overflow-hidden';
	groupElement.dataset.group = groupName;

	const eventsContainer = document.createElement('div');
	eventsContainer.className = 'events-container hidden';
	events.forEach((event, index) => {
		eventsContainer.appendChild(createEventElement(event, `${groupName}|${index}`));
	});

	groupElement.appendChild(
		a11y.disclosure({
			level: 2,
			label: `Group: ${groupName} (${events.length} events)`,
			className: 'group-header w-full text-left text-lg font-semibold bg-gray-100 px-4 py-2 cursor-pointer hover:bg-gray-200 transition-colors duration-200',
			content: eventsContainer,
			focusKey: `group|${groupName}`,
		})
	);
	groupElement.appendChild(eventsContainer);
	return groupElement;
}

function createEventElement(eventData, entryKey) {
	const eventElement = document.createElement('div');
	eventElement.className = 'htmx-event border-t border-gray-200 mb-4';
	eventElement.dataset.eventType = eventData.type;

	const eventContent = document.createElement('div');
	eventContent.className = 'event-content hidden px-4 py-2 bg-white';

	if (eventData.target) {
		const targetInfo = document.createElement('div');

		const targetHeader = document.createElement('h4');
		targetHeader.className = 'font-bold mt-2';
		targetHeader.textContent = 'Target Element:';
		targetInfo.appendChild(targetHeader);

		const tagP = document.createElement('p');
		tagP.textContent = `Tag: ${eventData.target.tagName || 'N/A'}`;
		targetInfo.appendChild(tagP);

		const idP = document.createElement('p');
		idP.textContent = `ID: ${eventData.target.id || 'N/A'}`;
		targetInfo.appendChild(idP);

		const classP = document.createElement('p');
		classP.textContent = `Class: ${eventData.target.className || 'N/A'}`;
		targetInfo.appendChild(classP);

		// Handle HX Attributes
		if (eventData.target.hxAttributes && eventData.target.hxAttributes.length > 0) {
			const hxHeader = document.createElement('h4');
			hxHeader.className = 'font-bold mt-2 text-blue-600';
			hxHeader.textContent = 'HX Attributes:';
			targetInfo.appendChild(hxHeader);

			const hxList = document.createElement('ul');
			hxList.className = 'list-disc pl-5';
			eventData.target.hxAttributes.forEach((attr) => {
				const li = document.createElement('li');
				li.textContent = `${attr.name}: ${attr.value}`;
				li.className = 'text-blue-600';
				hxList.appendChild(li);
			});
			targetInfo.appendChild(hxList);
		} else {
			const noHx = document.createElement('p');
			noHx.className = 'text-gray-500';
			noHx.textContent = 'No HX attributes found.';
			targetInfo.appendChild(noHx);
		}

		eventContent.appendChild(targetInfo);
	}

	if (eventData.request) {
		eventContent.appendChild(createRequestElement(eventData.request));
	}

	// Add snapshot information
	if (eventData.snapshot) {
		eventContent.appendChild(createSnapshotElement(eventData));
	}

	const fullDataContent = document.createElement('div');
	fullDataContent.className = 'full-data-content hidden';

	const fullDataPre = document.createElement('pre');
	fullDataPre.className = 'mt-2 p-2 bg-gray-100 rounded overflow-x-auto text-sm';
	fullDataPre.textContent = JSON.stringify(eventData, null, 2);

	fullDataContent.appendChild(fullDataPre);

	eventContent.appendChild(
		a11y.disclosure({
			level: 4,
			label: 'Full Event Data',
			className: 'full-data-toggle mt-4 cursor-pointer text-left font-bold',
			content: fullDataContent,
			focusKey: `full|${entryKey}`,
		})
	);
	eventContent.appendChild(fullDataContent);

	eventElement.appendChild(
		a11y.disclosure({
			level: 3,
			label: `${eventData.type || 'Unknown Event'} (${eventData.timestamps.join(', ')})`,
			className: 'event-header w-full text-left text-md font-medium bg-gray-50 px-4 py-2 cursor-pointer hover:bg-gray-100 transition-colors duration-200',
			content: eventContent,
			focusKey: `entry|${entryKey}`,
		})
	);
	eventElement.appendChild(eventContent);
	return eventElement;
}

document.getElementById('search-input').addEventListener('input', () => filterDebugInfo());

a11y.confirmingClear(document.getElementById('clear-button'), {
	hasCaptures: () => Object.keys(eventGroups).length > 0,
	clear: () => {
		document.getElementById('debug-info').innerHTML = '<p class="text-gray-500 text-center py-4">Debug information cleared. Waiting for new htmx events...</p>';
		eventGroups = newEventGroups();
		beforeSwapMarkup = new Map();
		requestStarts = new Map();
	},
});

// The selected filter is told by aria-pressed as well as by colour, and its colours, hover included,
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
	const debugInfo = document.getElementById('debug-info');
	const messageElement = document.createElement('p');
	messageElement.className = `${className} py-1`;
	messageElement.textContent = message;
	debugInfo.appendChild(messageElement);
	a11y.announce(message);
}

// The status region announces a change, so an unchanged status (every message refreshes it) leaves
// it alone rather than re-announcing "Connected".
let shownConnectionStatus = null;

function updateConnectionStatus(status) {
	const statusContainer = document.getElementById('connection-status-container');
	if (!statusContainer || status === shownConnectionStatus) return;
	shownConnectionStatus = status;
	statusContainer.innerHTML = '';
	const statusElement = document.createElement('span');
	statusElement.textContent = status ? 'Connected' : 'Disconnected';
	statusElement.className = status ? 'text-green-400' : 'text-red-400';
	statusContainer.appendChild(statusElement);
}

// The background script already signals liveness with a HEARTBEAT every 5 seconds; the
// periodic 'test' port message it never answered is gone, so this checks the heartbeat only.
function verifyConnection() {
	checkHeartbeat();
}

// Initialize the panel
document.addEventListener('DOMContentLoaded', function () {
	const debugInfo = document.getElementById('debug-info');
	if (debugInfo) {
		debugInfo.innerHTML = '<p class="text-gray-500 text-center py-4">htmx-debugger initialized. Waiting for events...</p>';
	} else {
		console.error('Debug info element not found on DOMContentLoaded');
	}

	initializePanel();
	verifyConnection();

	// Start periodic connection check and heartbeat check
	setInterval(verifyConnection, 30000); // Check every 30 seconds
});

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
		forgetStale(requestStarts, check);
		forgetStale(beforeSwapMarkup, check);
		updateDebugInfo();
		addDebugMessage('Page reloaded. Waiting for new htmx events...', 'text-yellow-800');
		initializePanel();
	});
});

// Add configurable option to suppress empty events
const SUPPRESS_EMPTY_EVENTS = true; // Set to false to allow all events

function handleHtmxEvent(event) {
	if (SUPPRESS_EMPTY_EVENTS && !event.target && (!event.detail || Object.keys(event.detail).length === 0)) {
		console.log('Suppressed empty event:', event);
		return;
	}

	console.log('Handling htmx event:', event);

	// Check if event is a valid object
	if (typeof event !== 'object' || event === null) {
		console.warn('Received invalid event:', event);
		return;
	}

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

	// Update the display
	updateDebugInfo();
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
		requestStarts.set(key, event.eventTime);
		noteNavigationWrite(requestStarts, key);
	} else if (REQUEST_END_TYPES.includes(entry.type) && requestStarts.has(key)) {
		const duration = Math.round(event.eventTime - requestStarts.get(key));
		requestStarts.delete(key);
		if (duration >= 0) entry.request = { ...entry.request, duration };
	}
}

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
	const number = (value) => (typeof value === 'number' && value > 0 ? value : null);
	const verb = text(config.verb) || text(request.method);
	const path = text(config.path) || text(pathInfo.finalRequestPath) || text(pathInfo.requestPath) || text(request.action);
	const status = number(detail.xhr && detail.xhr.status) || number(response.status) || number(event.xhr && event.xhr.status);
	const headerSource = event.responseHeaders || response.headers;
	const headers = headerSource && typeof headerSource === 'object' && Object.keys(headerSource).length > 0 ? headerSource : null;
	if (!verb && !path && status === null && !headers) return null;
	return { verb: verb ? verb.toUpperCase() : null, path, status, headers };
}

function createRequestElement(request) {
	const section = document.createElement('div');
	section.className = 'request-info';

	const header = document.createElement('h4');
	header.className = 'font-bold mt-2';
	header.textContent = 'Request:';
	section.appendChild(header);

	if (request.verb || request.path) {
		const line = document.createElement('p');
		line.className = 'font-mono text-sm';
		line.textContent = [request.verb, request.path].filter(Boolean).join(' ');
		section.appendChild(line);
	}
	if (request.status !== null) {
		const status = document.createElement('p');
		status.textContent = `Status: ${request.status}`;
		section.appendChild(status);
	}
	if (typeof request.duration === 'number') {
		const duration = document.createElement('p');
		duration.className = 'request-duration';
		duration.textContent = `Duration: ${request.duration} ms`;
		section.appendChild(duration);
	}
	if (request.headers) {
		const headersHeader = document.createElement('h5');
		headersHeader.className = 'font-semibold mt-2';
		headersHeader.textContent = 'Response headers:';
		section.appendChild(headersHeader);
		const list = document.createElement('dl');
		list.className = 'response-headers grid grid-cols-[max-content_1fr] gap-x-3 font-mono text-sm';
		Object.entries(request.headers).forEach(([name, value]) => {
			const term = document.createElement('dt');
			term.className = 'text-gray-600';
			term.textContent = name;
			const definition = document.createElement('dd');
			definition.className = 'break-all';
			definition.textContent = String(value);
			list.appendChild(term);
			list.appendChild(definition);
		});
		section.appendChild(list);
	}
	return section;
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
		beforeSwapMarkup.set(key, entry.snapshot.markup);
		noteNavigationWrite(beforeSwapMarkup, key);
	} else if (AFTER_SWAP_TYPES.includes(entry.type) && beforeSwapMarkup.has(key)) {
		entry.beforeSwap = beforeSwapMarkup.get(key);
	}
}

function createSnapshotElement(eventData) {
	const section = document.createElement('div');
	section.className = 'snapshot-info mt-4';

	const header = document.createElement('h4');
	header.className = 'font-bold';
	header.textContent = 'Element Snapshot:';
	section.appendChild(header);

	const block = (label, markup) => {
		const title = document.createElement('h5');
		title.className = 'font-semibold mt-2';
		title.textContent = label;
		section.appendChild(title);
		const pre = document.createElement('pre');
		pre.className = 'mt-1 p-2 bg-gray-100 rounded overflow-x-auto text-sm whitespace-pre-wrap break-all';
		pre.textContent = markup;
		section.appendChild(pre);
	};

	if (eventData.snapshot.unavailable) {
		const line = document.createElement('p');
		line.className = 'text-gray-600';
		line.textContent = eventData.snapshot.unavailable;
		section.appendChild(line);
	} else if (eventData.beforeSwap !== undefined) {
		block('Before swap:', eventData.beforeSwap);
		block('After swap:', eventData.snapshot.markup);
	} else {
		block('Markup when the event fired:', eventData.snapshot.markup);
	}
	return section;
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
