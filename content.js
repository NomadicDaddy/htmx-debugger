(function () {
	// capture-core.js runs first in this world and leaves its helpers on one global; content-relay.js
	// and content-connection.js leave their parts on another. Both are taken and removed here.
	const core = globalThis.__htmxDebuggerCore;
	const parts = globalThis.__htmxDebuggerContent;
	delete globalThis.__htmxDebuggerCore;
	delete globalThis.__htmxDebuggerContent;
	if (!core) {
		console.error('htmx-debugger: capture-core.js did not load before content.js.');
		return;
	}
	if (!parts) {
		console.error('htmx-debugger: content-relay.js and content-connection.js did not load before content.js.');
		return;
	}
	// This document instance's identity, htmxDebugger.documentId, stamped on every captured event and
	// on the connection check every page sends at init, so the background script can tell a new
	// document, even one without htmx, from a late message of the one the tab left. A document
	// restored from the back/forward cache keeps this script instance, so pageshow with persisted
	// re-stamps it and announces it with a connection check; otherwise its events would read as its
	// earlier self's and be dropped.
	window.addEventListener('pageshow', (event) => {
		if (!event.persisted) return;
		htmxDebugger.documentId = Date.now();
		htmxDebugger.verifyConnection();
	});
	// A stable number per event element for this page, so the panel can tell two elements apart
	// when their serialized info is identical (two id-less buttons, Roger #45787). Held weakly, so
	// a removed element does not stay alive.
	const elementKeys = new WeakMap();
	let nextElementKey = 1;
	const elementKey = (element) => {
		if (!element || (typeof element !== 'object' && typeof element !== 'function')) return null;
		let key = elementKeys.get(element);
		if (key === undefined) {
			key = nextElementKey++;
			elementKeys.set(element, key);
		}
		return key;
	};

	const htmxDebugger = {
		documentId: Date.now(),
		isConnected: false,
		isContextInvalidated: false,
		hasLoggedCloneFailure: false,
		hasWarnedOutboxFull: false,
		isSending: false,
		isReconnecting: false,
		eventCounter: 0,
		maxEvents: 1000, // Maximum number of events to log before resetting
		lastResetTime: Date.now(),
		errorCount: 0,
		maxErrors: 50, // Maximum number of errors before triggering circuit breaker
		circuitBreakerTimeout: 60000, // 1 minute timeout for circuit breaker
		isCircuitBroken: false,
		// The one shared connection verification, its owned retry timer, and the one periodic check.
		verification: null,
		settleVerification: null,
		verificationTimer: null,
		verificationAttempts: 0,
		connectionCheckActive: false,
		connectionCheckTimer: null,

		// The outbox and the shared connection verification, from content-connection.js.
		...parts.connection,

		init: async function () {
			if (this.isContextInvalidated) return;

			try {
				if (!this.isExtensionEnvironment()) {
					this.handleExtensionInvalidated();
					return;
				}

				this.setupMessageListener();
				const connected = await this.verifyConnection();
				if (!connected || this.isContextInvalidated) return;
				this.startConnectionCheck();

				if (!this.isExtensionValid()) {
					this.handleExtensionInvalidated();
					return;
				}
				htmxEvents.forEach((event) => {
					document.body.addEventListener(event, this.logEvent.bind(this));
				});

				// console.log('htmx event listeners set up');
			} catch (error) {
				if (this.isContextInvalidationError(error)) {
					this.handleExtensionInvalidated();
					return;
				}
				console.error('Error during htmx-debugger initialization:', error);
				this.handleError(error);
				if (!this.isContextInvalidated) {
					setTimeout(() => this.init(), 5000);
				}
			}
		},

		isExtensionEnvironment: function () {
			if (this.isContextInvalidated || typeof chrome === 'undefined') return false;

			try {
				return Boolean(chrome.runtime && chrome.runtime.id);
			} catch {
				return false;
			}
		},

		isExtensionValid: function () {
			return !this.isContextInvalidated && this.isExtensionEnvironment();
		},

		getElementInfo: function (element, withMarkup = false) {
			return core.getElementInfo(element, withMarkup);
		},

		// Firefox gives content scripts an X-ray view of page objects instead of a clone, so the
		// page's own detail is reachable through wrappedJSObject there. Chrome has no such path;
		// it relies on page-capture.js. Not exercised by the 2026-11-13 probe (Chrome only).
		pageDetail: function (event) {
			try {
				const unwrapped = event.wrappedJSObject;
				return unwrapped && unwrapped.detail !== undefined ? unwrapped.detail : null;
			} catch {
				return null;
			}
		},

		logEvent: function (event) {
			if (this.isContextInvalidated) return;

			if (this.isCircuitBroken) {
				return;
			}

			if (this.eventCounter >= this.maxEvents) {
				const now = Date.now();
				if (now - this.lastResetTime < 60000) {
					return;
				}
				this.eventCounter = 0;
				this.lastResetTime = now;
			}

			this.eventCounter++;

			try {
				// The page's detail only reaches this world when it can be cloned, which htmx's own
				// never can. Then the payload page-capture.js relayed for this event stands in
				// (Chrome), or the page object read through Firefox's X-ray view.
				const fromRelay = parts.relay.take(event);
				const own = event.detail ?? this.pageDetail(event);
				const payload = own !== null && own !== undefined ? core.eventPayload(own, event.type) : (fromRelay ?? {});
				// Built field by field: a payload never sets the type, timestamp or target.
				const eventInfo = {
					type: event.type,
					timestamp: new Date().toISOString(),
					// The event's own high-resolution time, for the panel's request durations.
					eventTime: event.timeStamp,
					targetKey: elementKey(event.target),
					target: this.getElementInfo(event.target, true),
					detail: payload.detail ?? null,
				};
				if (payload.xhr !== undefined) eventInfo.xhr = payload.xhr;
				if (payload.responseHeaders !== undefined) eventInfo.responseHeaders = payload.responseHeaders;
				if (payload.swapTarget !== undefined) eventInfo.swapTarget = payload.swapTarget;

				this.sendMessage({
					type: 'HTMX_EVENT',
					data: core.boundedEvent(eventInfo),
					documentId: this.documentId,
				});
			} catch (error) {
				console.error('Error logging event:', error);
				this.handleError(error);
			}
		},

		setupMessageListener: function () {
			if (chrome.runtime && chrome.runtime.onMessage) {
				chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
					if (message.type === 'TEST') {
						console.log('Received test message:', message.data);
						sendResponse({ status: 'Test message received by content script' });
						// A confirmation, not a captured event: it travels as its own type so the
						// panel shows it rather than dropping it as an empty event.
						this.sendMessage({
							type: 'TEST_CONFIRMATION',
							data: 'Content script received test message',
						});
					}
					return true; // Indicates that the response is sent asynchronously
				});
			} else {
				console.warn('chrome.runtime.onMessage not available. Message listener not set up.');
			}
		},

		isContextInvalidationError: function (error) {
			const message = typeof error === 'string' ? error : error && error.message;
			return Boolean(message && message.includes('Extension context invalidated'));
		},

		handleError: function (error) {
			if (this.isContextInvalidationError(error)) {
				this.handleExtensionInvalidated();
				return;
			}

			console.error('htmx-debugger error:', error);
			this.errorCount++;

			if (this.errorCount >= this.maxErrors) {
				this.triggerCircuitBreaker();
			}

			this.sendMessage({
				type: 'ERROR',
				// The panel labels the line by source; background.js's own errors report
				// without this field.
				source: 'content-script',
				error: typeof error === 'string' ? error : error.message,
				stack: typeof error === 'string' ? undefined : error.stack,
			});
		},

		handleExtensionInvalidated: function () {
			if (this.isContextInvalidated) return;

			this.isContextInvalidated = true;
			this.isConnected = false;
			// A pending verification must not keep retrying a dead context: settle it, drop its
			// retry timer, and stop the periodic check with it.
			if (this.verification) this.endVerification(false);
			if (this.connectionCheckTimer) {
				clearTimeout(this.connectionCheckTimer);
				this.connectionCheckTimer = null;
			}
			this.connectionCheckActive = false;
		},

		triggerCircuitBreaker: function () {
			if (!this.isCircuitBroken) {
				console.warn('Circuit breaker triggered. Pausing htmx-debugger operations.');
				this.isCircuitBroken = true;
				setTimeout(() => {
					if (this.isContextInvalidated) return;

					console.log('Circuit breaker reset. Resuming htmx-debugger operations.');
					this.isCircuitBroken = false;
					this.errorCount = 0;
					this.verifyConnection();
				}, this.circuitBreakerTimeout);
			}
		},
	};

	const htmxEvents = core.htmxEvents;

	parts.relay.listen(htmxEvents);

	function initializeDebugger() {
		try {
			if (htmxDebugger.isExtensionEnvironment()) {
				htmxDebugger.init();
			} else {
				htmxDebugger.handleExtensionInvalidated();
			}
		} catch (error) {
			console.error('Error initializing htmx-debugger:', error);
			htmxDebugger.handleError(error);
		}
	}

	// Wait for the DOM to be fully loaded before initializing
	if (document.readyState === 'loading') {
		document.addEventListener('DOMContentLoaded', initializeDebugger);
	} else {
		initializeDebugger();
	}
})();
