/* global handleHtmxEvent, addDebugMessage */
/* exported initializePanel */
// The panel's connection to the background script: the port and its heartbeat watch, reconnects,
// the messages that arrive on it, the connection status and the panel's start-up. panel.html loads
// this before panel.js; both are classic scripts sharing the panel page's global scope.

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
	} else if (message.type === 'HTMX_EVENT_FOR_PANEL') {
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
		debugInfo.innerHTML = '<p class="text-gray-500 text-center py-4">htmx-debugger initialized. Waiting for events…</p>';
	} else {
		console.error('Debug info element not found on DOMContentLoaded');
	}

	initializePanel();
	verifyConnection();

	// Start periodic connection check and heartbeat check
	setInterval(verifyConnection, 30000); // Check every 30 seconds
});
