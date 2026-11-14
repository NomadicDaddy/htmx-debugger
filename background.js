let connections = {};
let messageQueue = [];
let isProcessingQueue = false;
let messageCounter = 0;
const MAX_QUEUE_SIZE = 1000;
const RATE_LIMIT_INTERVAL = 1000; // 1 second
const MAX_MESSAGES_PER_INTERVAL = 100;
const MAX_PENDING_EVENTS_PER_TAB = 250;

let heartbeatIntervals = {};
let pendingEvents = {};
// The newest document each tab has sent a captured event from. An event stamped with an older
// document was sent by a document the tab has left, so it may not repopulate the pending buffer.
// A navigation notice does not advance it: tabs.onUpdated can report 'loading' for a same-document
// navigation (hx-push-url, a hash change), and that document's later events must still buffer.
let newestDocumentId = {};

function logWithTimestamp(message, data) {
	console.log(`[${new Date().toISOString()}] ${message}`, data);
}

// The relay's rate limit is one shared budget across every arrival in an interval, not a fresh
// 100-per-call allowance: without that, each arrival ran its own pass and 1,001 sequential
// messages all processed at once. What a pass spends counts against the interval it started in,
// and the one scheduled drain for the next interval is owned by one timer, so a burst of arrivals
// can neither bypass the wait nor stack duplicate drains.
let intervalStartedAt = 0;
let intervalUsed = 0;
let drainTimer = null;

function remainingBudget() {
	const now = Date.now();
	if (now - intervalStartedAt >= RATE_LIMIT_INTERVAL) {
		intervalStartedAt = now;
		intervalUsed = 0;
	}
	return MAX_MESSAGES_PER_INTERVAL - intervalUsed;
}

// The fired timer releases its own handle first, so a drain that still finds no budget can schedule
// the next one instead of seeing a stale handle and waiting for an arrival (Morticia #49102).
function runScheduledDrain() {
	drainTimer = null;
	drainQueue();
}

function scheduleDrain() {
	if (drainTimer || isProcessingQueue) return;
	const waited = Date.now() - intervalStartedAt;
	drainTimer = setTimeout(runScheduledDrain, Math.max(RATE_LIMIT_INTERVAL - waited, 0));
}

function drainQueue() {
	if (isProcessingQueue) return;
	const budget = remainingBudget();
	if (budget <= 0 || messageQueue.length === 0) {
		// Out of budget or nothing to do: the pending drain, if one is scheduled, still stands.
		if (messageQueue.length > 0) scheduleDrain();
		return;
	}
	// This invocation is the drain, whether the scheduled timer fired it or an arrival did while
	// budget remained, so the scheduled timer is redundant and comes down.
	if (drainTimer) {
		clearTimeout(drainTimer);
		drainTimer = null;
	}

	isProcessingQueue = true;
	let processedCount = 0;

	while (messageQueue.length > 0 && processedCount < budget) {
		const { message, sender, sendResponse } = messageQueue.shift();
		try {
			handleMessage(message, sender, sendResponse);
			messageCounter++;
		} catch (error) {
			console.error('Error processing message:', error);
			reportError(error);
		}
		processedCount++;
	}
	intervalUsed += processedCount;
	isProcessingQueue = false;

	if (messageQueue.length > 0) {
		scheduleDrain();
	}

	logWithTimestamp(`Processed ${processedCount} messages. Total messages: ${messageCounter}`);
}

function queueMessage(message, sender, sendResponse) {
	if (messageQueue.length >= MAX_QUEUE_SIZE) {
		logWithTimestamp('Message queue full. Dropping oldest message.');
		messageQueue.shift();
	}
	messageQueue.push({ message, sender, sendResponse });
	drainQueue();
}

function forwardEventToPanel(tabId, request) {
	connections[tabId].postMessage({
		type: 'HTMX_EVENT_FOR_PANEL',
		data: request.data,
	});
	logWithTimestamp(`htmx event sent to panel for tab ${tabId}`);
}

// Pending events are owned by the document that captured them, and each captured event carries
// its content script's documentId (its load time; a document restored from the back/forward cache
// re-stamps itself on pageshow). A newer document supersedes what an earlier one held pending, so
// navigating without a panel never replays the old page beside the new one, and once a newer
// document has been seen, an event from an earlier one (a late message) is refused instead of
// recreating the lost buffer. An event without a documentId (the raw htmx:* message path) joins
// whatever the tab currently holds.
function queuePendingEvent(tabId, request) {
	const documentId = typeof request.documentId === 'number' ? request.documentId : null;
	if (documentId !== null) {
		const newest = newestDocumentId[tabId];
		if (typeof newest === 'number' && documentId < newest) {
			logWithTimestamp(`Dropping a late message from an earlier document for tab ${tabId}`);
			return;
		}
		newestDocumentId[tabId] = documentId;
	}

	const held = pendingEvents[tabId];
	if (!held || (documentId !== null && documentId > held.documentId)) {
		pendingEvents[tabId] = { documentId, events: [], navigated: false };
	} else if (documentId !== null && documentId === held.documentId) {
		// The document that owns the buffer is still sending, so the navigation was within it.
		held.navigated = false;
	}

	const events = pendingEvents[tabId].events;
	if (events.length >= MAX_PENDING_EVENTS_PER_TAB) {
		events.shift();
	}
	events.push(request);
}

function flushPendingEvents(tabId) {
	const held = pendingEvents[tabId];
	if (!held || held.events.length === 0) return;
	if (held.navigated) {
		// Nothing has confirmed that the document which captured these is still the tab's page.
		logWithTimestamp(`Dropping ${held.events.length} pending events from a page the tab may have left`);
		delete pendingEvents[tabId];
		return;
	}

	logWithTimestamp(`Forwarding ${held.events.length} pending htmx events to panel for tab ${tabId}`);
	held.events.forEach((request) => forwardEventToPanel(tabId, request));
	delete pendingEvents[tabId];
}

function handleMessage(request, sender, sendResponse) {
	logWithTimestamp('Processing message:', request);

	if (sender.tab) {
		const tabId = sender.tab.id;
		if (request.type === 'HTMX_EVENT' || request.type.startsWith('htmx:')) {
			if (tabId in connections) {
				logWithTimestamp(`Forwarding htmx event to panel for tab ${tabId}:`, request);
				forwardEventToPanel(tabId, request);
			} else {
				queuePendingEvent(tabId, request);
			}
		} else if (request.type === 'CONNECTION_TEST') {
			logWithTimestamp(`Received CONNECTION_TEST from tab ${tabId}`);
		} else if (tabId in connections) {
			logWithTimestamp(`Forwarding message to panel for tab ${tabId}:`, request);
			connections[tabId].postMessage(request);
			logWithTimestamp(`Message sent to panel for tab ${tabId}`);
		} else {
			logWithTimestamp('Tab not found in connection list:', tabId);
		}
	} else if (request.type === 'TEST') {
		logWithTimestamp('Received test message:', request);
		Object.values(connections).forEach((port) => {
			port.postMessage(request);
			logWithTimestamp('Test message sent to panel');
		});
	} else {
		logWithTimestamp('sender.tab not defined and not a test message.');
	}

	// Always send a response to avoid timeouts
	if (sendResponse) {
		sendResponse({ status: 'Message processed' });
	}
}

function startHeartbeat(tabId) {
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

// Listen for connections from the devtools panel
chrome.runtime.onConnect.addListener(function (port) {
	if (port.name !== 'panel') return;

	const extensionListener = function (message) {
		if (message.name === 'init') {
			connections[message.tabId] = port;
			logWithTimestamp(`Panel connected for tab ${message.tabId}`);
			startHeartbeat(message.tabId);
			flushPendingEvents(message.tabId);
		}
	};

	port.onMessage.addListener(extensionListener);

	port.onDisconnect.addListener(function (disconnectedPort) {
		port.onMessage.removeListener(extensionListener);
		const tabs = Object.keys(connections);
		for (let i = 0, len = tabs.length; i < len; i++) {
			if (connections[tabs[i]] === disconnectedPort) {
				logWithTimestamp(`Panel disconnected for tab ${tabs[i]}`);
				delete connections[tabs[i]];
				clearInterval(heartbeatIntervals[tabs[i]]);
				delete heartbeatIntervals[tabs[i]];
				break;
			}
		}
	});
});

// Listen for messages from content scripts
chrome.runtime.onMessage.addListener(function (request, sender, sendResponse) {
	// Use queueMessage instead of directly calling handleMessage
	queueMessage(request, sender, sendResponse);
	return true; // Indicate that the response is sent asynchronously
});

// A closed tab's state must not outlive it: its pending events, its queued messages (whose delayed
// processing would otherwise recreate the buffer it lost) and whatever heartbeat its panel still
// holds. The panel port's own disconnect, when it arrives later, finds nothing left to clean.
function cleanupTab(tabId) {
	delete pendingEvents[tabId];
	delete newestDocumentId[tabId];
	delete connections[tabId];
	if (heartbeatIntervals[tabId]) {
		clearInterval(heartbeatIntervals[tabId]);
		delete heartbeatIntervals[tabId];
	}
	const kept = messageQueue.filter((entry) => !(entry.sender && entry.sender.tab && entry.sender.tab.id === tabId));
	if (kept.length !== messageQueue.length) {
		logWithTimestamp(`Dropped ${messageQueue.length - kept.length} queued messages for closed tab ${tabId}`);
	}
	messageQueue = kept;
}

chrome.tabs.onRemoved.addListener(cleanupTab);

// A navigation may start a new document, or may stay within one: a same-document navigation
// (hx-push-url, a hash change) can report 'loading' too (Morticia #49102, Roger #49116). So the
// notice only marks what the tab holds. The next event from the same document clears the mark and
// keeps its history; a newer document's first event supersedes the buffer; and a panel that
// connects while the mark still stands gets no replay, so an earlier page never shows as the
// current one.
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
	if (changeInfo.status !== 'loading') return;
	const held = pendingEvents[tabId];
	if (held) held.navigated = true;
});

logWithTimestamp('Background service worker loaded');

// Keep the service worker alive and manage periodic tasks
chrome.runtime.onInstalled.addListener(() => {
	logWithTimestamp('Extension installed or updated');
	chrome.alarms.create('keep-alive', { periodInMinutes: 1 });
	chrome.alarms.create('reset-counter', { periodInMinutes: 60 }); // Reset counter every hour
	chrome.alarms.create('log-stats', { periodInMinutes: 5 }); // Log stats every 5 minutes
});

chrome.runtime.onUpdateAvailable.addListener((details) => {
	logWithTimestamp(`Extension update ${details.version} available; it will be installed when the service worker becomes idle.`);
});

chrome.alarms.onAlarm.addListener((alarm) => {
	switch (alarm.name) {
		case 'keep-alive':
			logWithTimestamp('Keep-alive ping');
			break;
		case 'reset-counter':
			logWithTimestamp(`Resetting message counter. Previous count: ${messageCounter}`);
			messageCounter = 0;
			break;
		case 'log-stats':
			logWithTimestamp(`Current message count: ${messageCounter}`);
			logWithTimestamp(`Current queue size: ${messageQueue.length}`);
			break;
	}
});

// global error handling
function reportError(error) {
	console.error('Error in background script:', error);
	Object.values(connections).forEach((port) => {
		port.postMessage({ type: 'ERROR', error: error.message, stack: error.stack });
	});
}
globalThis.addEventListener('error', (event) => {
	reportError(event.error);
});
globalThis.addEventListener('unhandledrejection', (event) => {
	reportError(event.reason);
});

chrome.runtime.onInstalled.addListener(() => {
	logWithTimestamp('Extension installed');
});
