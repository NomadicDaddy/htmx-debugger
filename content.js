(function () {
	/* global queueMicrotask */

	// capture-core.js runs first in this world and leaves its helpers on one global.
	const core = globalThis.__htmxDebuggerCore;
	delete globalThis.__htmxDebuggerCore;
	if (!core) {
		console.error('htmx-debugger: capture-core.js did not load before content.js.');
		return;
	}
	const RELAY_EVENT = 'htmx-debugger:page-detail';
	// This document instance's identity, stamped on every captured event and on the connection check
	// every page sends at init, so the background script can tell a new document, even one without
	// htmx, from a late message of the one the tab left. A document restored from the back/forward
	// cache keeps this script instance, so pageshow with persisted re-stamps it and announces it with
	// a connection check; otherwise its events would read as its earlier self's and be dropped.
	let documentId = Date.now();
	window.addEventListener('pageshow', (event) => {
		if (!event.persisted) return;
		documentId = Date.now();
		htmxDebugger.verifyConnection();
	});
	// Relayed payloads from page-capture.js, keyed by the event they describe: its type and its
	// timeStamp, which both worlds read off the same underlying event. A nested htmx event of the
	// same type has its own timeStamp, so it can never hand its payload to the outer one (Roger
	// #45680). Each key holds a list; more than one entry under a key is ambiguous and yields none.
	const relayed = new Map();
	const relayKey = (type, timeStamp) => `${type}|${timeStamp}`;
	// The ordered outbox behind sendMessage, and its bounds.
	const outbox = [];
	const MAX_OUTBOX = 500;
	const MAX_SEND_ATTEMPTS = 3;
	const SEND_RETRY_DELAY_MS = 1000;
	// A connection verification's quick retries share the send retry's rhythm and attempt bound;
	// past them it falls back to a capped 16-second interval — the panel's own cap for re-creating
	// a silent port, which covers three missed 5-second heartbeats.
	const VERIFY_BACKOFF_MS = 16000;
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
	// The page can dispatch the relay event itself, so the receiver enforces the bound and the
	// shape too: only these fields are taken, and nothing larger than page-capture.js would send.
	const RELAY_FIELDS = ['detail', 'xhr', 'responseHeaders', 'swapTarget'];
	const MAX_RELAY_CHARS = 256 * 1024;
	// Relays waiting for their event within one task. Real nesting is a handful deep.
	const MAX_PENDING_RELAYS = 64;
	let cleanupScheduled = false;

	const htmxDebugger = {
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

		// What page-capture.js relayed for exactly this event, if anything. Two relays under one
		// key cannot be told apart, so neither is used: no detail is better than the wrong one.
		takeRelayed: function (event) {
			const key = relayKey(event.type, event.timeStamp);
			const entries = relayed.get(key);
			relayed.delete(key);
			return entries && entries.length === 1 ? entries[0] : null;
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
				const fromRelay = this.takeRelayed(event);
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
					data: eventInfo,
					documentId,
				});
			} catch (error) {
				console.error('Error logging event:', error);
				this.handleError(error);
			}
		},

		// Every message carries its own top-level type. Captured events are 'HTMX_EVENT' (wrapped by
		// logEvent, the only producer of captured events) and everything else — an error report, the
		// test confirmation, a connection check — travels as its own distinct type. Wrapping them all
		// as HTMX_EVENT turned them into captured events with no target and no detail, which the panel
		// drops under SUPPRESS_EMPTY_EVENTS, so they never reached it.
		// Messages go out through an ordered outbox, one in flight at a time. A send that fails
		// transiently (the service worker stopped or restarting, a port closed before its
		// response) stays at the head and is retried once the connection is confirmed, so it is
		// neither lost nor overtaken: a request's before-request event can't arrive after its
		// after-request event. The 1.3.0 native pass saw a whole request's events lost this way,
		// because one failure set isConnected false and every later event was dropped.
		sendMessage: function (message) {
			if (this.isContextInvalidated) return;
			outbox.push({ attempts: 0, message });
			if (outbox.length > MAX_OUTBOX) {
				// Drop the oldest UNSENT message. The head may be in flight; it stays until its
				// own callback settles it (Roger #46327).
				outbox.splice(this.isSending ? 1 : 0, 1);
				if (!this.hasWarnedOutboxFull) {
					this.hasWarnedOutboxFull = true;
					console.warn('htmx-debugger: the background script is not keeping up; the oldest unsent events were dropped.');
				}
			}
			this.pumpOutbox();
		},

		pumpOutbox: function () {
			if (this.isContextInvalidated || this.isSending || outbox.length === 0) return;

			if (!this.isConnected) {
				if (this.isReconnecting) return;
				this.isReconnecting = true;
				this.verifyConnection().then((connected) => {
					this.isReconnecting = false;
					if (connected) this.pumpOutbox();
				});
				return;
			}

			const entry = outbox[0];
			entry.attempts++;
			this.isSending = true;
			// A settled message removes itself by identity, never "whatever is first now".
			const remove = () => {
				const index = outbox.indexOf(entry);
				if (index !== -1) outbox.splice(index, 1);
			};

			const settle = (error) => {
				this.isSending = false;
				if (!error) {
					remove();
					this.pumpOutbox();
					return;
				}
				if (this.isContextInvalidationError(error)) {
					this.handleExtensionInvalidated();
					return;
				}
				if (this.isCloneError(error)) {
					// It would fail the same way again, so it is dropped (see reportCloneFailure).
					remove();
					this.reportCloneFailure(error);
					this.pumpOutbox();
					return;
				}
				// Transient: keep it at the head, confirm the connection, then retry. Only a
				// message that keeps failing is given up and reported.
				if (entry.attempts >= MAX_SEND_ATTEMPTS) {
					remove();
					this.handleError(new Error(`Message dropped after ${entry.attempts} attempts: ${error.message || error}`));
				}
				this.isConnected = false;
				setTimeout(() => this.pumpOutbox(), SEND_RETRY_DELAY_MS);
			};

			try {
				chrome.runtime.sendMessage(entry.message, () => {
					let runtimeError;
					try {
						runtimeError = chrome.runtime.lastError;
					} catch (error) {
						settle(error);
						return;
					}
					settle(runtimeError || null);
				});
			} catch (error) {
				settle(error);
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

		isCloneError: function (error) {
			if (error && error.name === 'DataCloneError') return true;
			const message = typeof error === 'string' ? error : error && error.message;
			return Boolean(message && /could not be cloned|could not (?:be )?serialized?/i.test(message));
		},

		reportCloneFailure: function (error) {
			// A payload that fails structured cloning will fail again on retry, so the event is
			// dropped rather than fed to handleError, which would trip the circuit breaker and
			// flood the console on a page that emits the offending event repeatedly.
			if (this.hasLoggedCloneFailure) return;

			this.hasLoggedCloneFailure = true;
			console.warn('htmx-debugger: dropped an event that could not be serialized. Further occurrences are suppressed.', error);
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

		// One connection verification at a time, shared by every caller — init, the outbox pump, the
		// periodic check and circuit-breaker recovery. A caller joining while one is in flight
		// reuses its promise instead of starting another retry chain, so a sustained failure keeps
		// exactly one verification and one owned retry timer pending, not one chain per caller.
		// The quick retries share the send retry's rhythm and attempt bound; past them the same
		// operation falls back to a capped interval. Success or extension invalidation settles the
		// shared operation and releases it, so a later health check can start a fresh one.
		verifyConnection: function () {
			if (this.verification) return this.verification;
			// Held in a local as well as on the object: a check that settles synchronously (as the
			// first one does when the background answers at once) releases the shared state before
			// the return runs, and the caller must still get the promise to await.
			const verification = new Promise((resolve) => {
				this.settleVerification = resolve;
			});
			this.verification = verification;
			this.verificationAttempts = 0;
			const attempt = () => {
				if (this.isContextInvalidated) {
					this.endVerification(false);
					return;
				}

				if (!this.isExtensionEnvironment()) {
					this.handleExtensionInvalidated();
					return;
				}

				try {
					if (chrome.runtime.sendMessage) {
						chrome.runtime.sendMessage(
							{
								type: 'CONNECTION_TEST',
								documentId,
								data: { message: 'Content script connection check' },
							},
							() => {
								const runtimeError = chrome.runtime.lastError;
								if (runtimeError && this.isContextInvalidationError(runtimeError)) {
									this.handleExtensionInvalidated();
								} else if (runtimeError) {
									retry(runtimeError);
								} else {
									this.isConnected = true;
									this.endVerification(true);
								}
							}
						);
					} else {
						console.warn('chrome.runtime.sendMessage not available, retrying...');
						retry(new Error('chrome.runtime.sendMessage not available'));
					}
				} catch (error) {
					if (this.isContextInvalidationError(error)) {
						this.handleExtensionInvalidated();
					} else {
						retry(error);
					}
				}
			};
			const retry = (error) => {
				this.verificationAttempts++;
				console.warn('Connection check failed, retrying...', error);
				const delay = this.verificationAttempts <= MAX_SEND_ATTEMPTS ? SEND_RETRY_DELAY_MS : VERIFY_BACKOFF_MS;
				this.verificationTimer = setTimeout(() => {
					this.verificationTimer = null;
					attempt();
				}, delay);
			};
			attempt();
			return verification;
		},

		endVerification: function (connected) {
			if (this.verificationTimer) {
				clearTimeout(this.verificationTimer);
				this.verificationTimer = null;
			}
			const resolve = this.settleVerification;
			this.verification = null;
			this.settleVerification = null;
			this.verificationAttempts = 0;
			if (resolve) resolve(connected);
		},

		startConnectionCheck: function () {
			// One periodic check per page: a second schedule would only stack more checks.
			if (this.connectionCheckActive) return;
			this.connectionCheckActive = true;
			const periodicCheck = () => {
				if (this.isContextInvalidated) {
					this.connectionCheckActive = false;
					return;
				}

				try {
					if (this.isExtensionEnvironment()) {
						// A verification already in flight owns the retrying; starting another would
						// duplicate its checks.
						if (!this.verification) this.verifyConnection();
					} else {
						this.handleExtensionInvalidated();
					}
				} catch (error) {
					if (this.isContextInvalidationError(error)) {
						this.handleExtensionInvalidated();
					} else {
						console.error('Error during periodic check:', error);
					}
				} finally {
					if (!this.isContextInvalidated) {
						this.connectionCheckTimer = setTimeout(periodicCheck, 5000);
					} else {
						this.connectionCheckActive = false;
					}
				}
			};

			periodicCheck();
		},
	};

	const htmxEvents = core.htmxEvents;

	// The bounded, allowlisted copy of a relayed payload, or null when it is not one page-capture.js
	// could have sent. A page can dispatch the relay event itself; its payload never sets anything
	// but these fields, and never more than the size page-capture.js caps itself at.
	const acceptRelayPayload = (payload) => {
		if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
		const accepted = {};
		for (const field of RELAY_FIELDS) {
			if (payload[field] !== undefined) accepted[field] = payload[field];
		}
		const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
		if (accepted.xhr !== undefined && !isObject(accepted.xhr)) return null;
		if (accepted.responseHeaders !== undefined && !isObject(accepted.responseHeaders)) return null;
		if (accepted.swapTarget !== undefined && !isObject(accepted.swapTarget)) return null;
		try {
			if (JSON.stringify(accepted).length > MAX_RELAY_CHARS) return null;
		} catch {
			return null;
		}
		return accepted;
	};

	// page-capture.js relays each htmx event's payload just before the event reaches document.body.
	// Accept only the expected shape, for an htmx event name this script listens for.
	document.addEventListener(RELAY_EVENT, (event) => {
		const relay = event.detail;
		if (!relay || typeof relay.type !== 'string' || !htmxEvents.includes(relay.type)) return;
		if (typeof relay.timeStamp !== 'number' || !Number.isFinite(relay.timeStamp)) return;
		const payload = acceptRelayPayload(relay.payload);
		if (!payload) return;
		const key = relayKey(relay.type, relay.timeStamp);
		const entries = relayed.get(key);
		if (entries) {
			// A second relay under one key makes it ambiguous; takeRelayed then uses neither.
			if (entries.length < 2) entries.push(payload);
		} else {
			// A page can dispatch relay events itself, as many as it likes in one task. Past the
			// cap a new relay is refused, never evicting an older one, so a flood can only cost an
			// event its detail and can never hand it another's (Roger #45690).
			if (relayed.size >= MAX_PENDING_RELAYS) return;
			relayed.set(key, [payload]);
		}
		// Relay and log happen inside one synchronous dispatch, so anything still pending when
		// the task ends belongs to an event that never reached document.body. One cleanup per task
		// clears it all; a per-relay cleanup could grow without bound and delete a newer entry.
		if (!cleanupScheduled) {
			cleanupScheduled = true;
			queueMicrotask(() => {
				relayed.clear();
				cleanupScheduled = false;
			});
		}
	});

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
