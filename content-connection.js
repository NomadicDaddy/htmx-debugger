/**
 * The content script's connection to the background script: the ordered outbox every message
 * leaves through, and the one shared connection verification. Loaded before content.js, it leaves
 * its methods on __htmxDebuggerContent; content.js takes and removes that global and gives them to
 * its htmxDebugger, whose state they read and write.
 */
(function () {
	// The ordered outbox behind sendMessage, and its bounds.
	const outbox = [];
	const MAX_OUTBOX = 500;
	const MAX_SEND_ATTEMPTS = 3;
	const SEND_RETRY_DELAY_MS = 1000;
	// A connection verification's quick retries share the send retry's rhythm and attempt bound;
	// past them it falls back to a capped 16-second interval — the panel's own cap for re-creating
	// a silent port, which covers three missed 5-second heartbeats.
	const VERIFY_BACKOFF_MS = 16000;

	const parts = (globalThis.__htmxDebuggerContent ??= {});
	parts.connection = {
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
								documentId: this.documentId,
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
})();
