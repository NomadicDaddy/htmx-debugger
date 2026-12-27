import { logWithTimestamp } from './background-log.js';

// Per-tab state: each tab's panel port and heartbeat, and the events held for a tab whose panel is
// not open yet. background.js routes messages through it and clears a tab's share when it closes.
const MAX_PENDING_EVENTS_PER_TAB = 250;
// The content script sends no event larger than capture-core.js's MAX_CAPTURE_CHARS, the same number.
// Checked again here, because this script holds the events of every tab.
const MAX_EVENT_CHARS = 256 * 1024;

export function isOversizedEvent(request) {
	return request?.type === 'HTMX_EVENT' && (JSON.stringify(request.data) ?? '').length > MAX_EVENT_CHARS;
}

export const connections = {};
export const heartbeatIntervals = {};
export const pendingEvents = {};
// The newest document each tab has sent a captured event or a connection check from. A message
// stamped with an older document was sent by a document the tab has left. Documents are retired
// only by a newer one announcing itself, never by tabs.onUpdated: a same-document navigation
// (hx-push-url, a hash change) can report 'loading' too (Morticia #49119, Roger #49116).
export const newestDocumentId = {};

export function forwardEventToPanel(tabId, request) {
	connections[tabId].postMessage({
		type: 'HTMX_EVENT_FOR_PANEL',
		data: request.data,
	});
	logWithTimestamp(`htmx event sent to panel for tab ${tabId}`);
}

// Pending events are owned by the document that captured them. Every page's content script stamps
// its connection check and its captured events with its documentId (its load time; a document
// restored from the back/forward cache re-stamps itself on pageshow). A newer document supersedes
// what an earlier one held pending as soon as it announces itself, even a page with no htmx, so
// navigating without a panel never replays the old page as the new one's. Once a newer document
// has been seen, a message from an earlier one (a late message) is refused. Returns false when the
// message must be dropped. A message without a documentId (the raw htmx:* path) is always kept.
export function noteDocument(tabId, request) {
	const documentId = typeof request.documentId === 'number' ? request.documentId : null;
	if (documentId === null) return true;
	const newest = newestDocumentId[tabId];
	if (typeof newest === 'number' && documentId < newest) {
		logWithTimestamp(`Dropping a late message from an earlier document for tab ${tabId}`);
		return false;
	}
	newestDocumentId[tabId] = documentId;
	const held = pendingEvents[tabId];
	if (held && (held.documentId === null || documentId > held.documentId)) delete pendingEvents[tabId];
	return true;
}

export function queuePendingEvent(tabId, request) {
	if (!noteDocument(tabId, request)) return;
	if (!pendingEvents[tabId]) {
		const documentId = typeof request.documentId === 'number' ? request.documentId : null;
		pendingEvents[tabId] = { documentId, events: [] };
	}

	const events = pendingEvents[tabId].events;
	if (events.length >= MAX_PENDING_EVENTS_PER_TAB) {
		events.shift();
	}
	events.push(request);
}

export function flushPendingEvents(tabId) {
	const held = pendingEvents[tabId];
	if (!held || held.events.length === 0) return;

	logWithTimestamp(`Forwarding ${held.events.length} pending htmx events to panel for tab ${tabId}`);
	held.events.forEach((request) => forwardEventToPanel(tabId, request));
	delete pendingEvents[tabId];
}

export function startHeartbeat(tabId) {
	if (heartbeatIntervals[tabId]) {
		clearInterval(heartbeatIntervals[tabId]);
	}
	// One at once, so a panel on a quiet page reads Connected as soon as it registers rather
	// than 5 seconds later.
	if (connections[tabId]) {
		connections[tabId].postMessage({ type: 'HEARTBEAT' });
	}
	heartbeatIntervals[tabId] = setInterval(() => {
		// Changed to setInterval (self is already recognized)
		if (connections[tabId]) {
			connections[tabId].postMessage({ type: 'HEARTBEAT' });
		} else {
			clearInterval(heartbeatIntervals[tabId]);
			delete heartbeatIntervals[tabId];
		}
	}, 5000); // Send heartbeat every 5 seconds
}
