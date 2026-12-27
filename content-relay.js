/* global queueMicrotask */
/**
 * The isolated world's end of the page-world relay: it receives what page-capture.js relays for
 * each htmx event and hands it to content.js for exactly the event it describes. Loaded before
 * content.js, it leaves its part on __htmxDebuggerContent, which content.js takes and removes.
 */
(function () {
	const RELAY_EVENT = 'htmx-debugger:page-detail';
	// Relayed payloads from page-capture.js, keyed by the event they describe: its type and its
	// timeStamp, which both worlds read off the same underlying event. A nested htmx event of the
	// same type has its own timeStamp, so it can never hand its payload to the outer one (Roger
	// #45680). Each key holds a list; more than one entry under a key is ambiguous and yields none.
	const relayed = new Map();
	const relayKey = (type, timeStamp) => `${type}|${timeStamp}`;
	// The page can dispatch the relay event itself, so the receiver enforces the bound and the
	// shape too: only these fields are taken, and nothing larger than page-capture.js would send.
	const RELAY_FIELDS = ['detail', 'xhr', 'responseHeaders', 'swapTarget'];
	const { MAX_CAPTURE_CHARS } = globalThis.__htmxDebuggerCore;
	// Relays waiting for their event within one task. Real nesting is a handful deep.
	const MAX_PENDING_RELAYS = 64;
	let cleanupScheduled = false;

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
			if (JSON.stringify(accepted).length > MAX_CAPTURE_CHARS) return null;
		} catch {
			return null;
		}
		return accepted;
	};

	const parts = (globalThis.__htmxDebuggerContent ??= {});
	parts.relay = {
		// page-capture.js relays each htmx event's payload just before the event reaches
		// document.body. Accept only the expected shape, for an htmx event name this script listens for.
		listen: function (htmxEvents) {
			document.addEventListener(RELAY_EVENT, (event) => {
				const relay = event.detail;
				if (!relay || typeof relay.type !== 'string' || !htmxEvents.includes(relay.type)) return;
				if (typeof relay.timeStamp !== 'number' || !Number.isFinite(relay.timeStamp)) return;
				const payload = acceptRelayPayload(relay.payload);
				if (!payload) return;
				const key = relayKey(relay.type, relay.timeStamp);
				const entries = relayed.get(key);
				if (entries) {
					// A second relay under one key makes it ambiguous; take then uses neither.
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
		},

		// What page-capture.js relayed for exactly this event, if anything. Two relays under one
		// key cannot be told apart, so neither is used: no detail is better than the wrong one.
		take: function (event) {
			const key = relayKey(event.type, event.timeStamp);
			const entries = relayed.get(key);
			relayed.delete(key);
			return entries && entries.length === 1 ? entries[0] : null;
		},
	};
})();
