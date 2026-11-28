import { logWithTimestamp } from './background-log.js';
import {
	connections,
	flushPendingEvents,
	forwardEventToPanel,
	heartbeatIntervals,
	newestDocumentId,
	noteDocument,
	pendingEvents,
	queuePendingEvent,
	startHeartbeat,
} from './background-tabs.js';

let messageQueue = [];
let isProcessingQueue = false;
let messageCounter = 0;
const MAX_QUEUE_SIZE = 1000;
const RATE_LIMIT_INTERVAL = 1000; // 1 second
const MAX_MESSAGES_PER_INTERVAL = 100;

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

function handleMessage(request, sender, sendResponse) {
	logWithTimestamp('Processing message:', request);

	if (sender.tab) {
		const tabId = sender.tab.id;
		if (request.type === 'HTMX_EVENT') {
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
	// A document announces itself the moment its check arrives, not when the rate-limited queue
	// reaches it: a panel's init flushes at once, and a full queue evicts its oldest entries across
	// every tab, so a queued check could be late or lost (Morticia #49141, Roger #49138, #49159).
	if (request && request.type === 'CONNECTION_TEST' && sender.tab) noteDocument(sender.tab.id, request);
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
