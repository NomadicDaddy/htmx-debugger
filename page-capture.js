/* global CustomEvent */
/**
 * Runs in the page's own world (Chrome, content script with "world": "MAIN", document_start).
 *
 * The extension's content script lives in an isolated world. A CustomEvent's detail crosses into
 * it only if it can be structured-cloned, and htmx's detail cannot: it holds DOM elements, the
 * XHR or Fetch objects and functions. So content.js saw every htmx event with detail null, and the
 * request path, verb, status and headers never reached the panel (probe 2026-11-13, record
 * remediation-20261113-event-detail-never-reaches-the-content-script).
 *
 * Here, in the page's world, the same capture-core rules turn each htmx event's detail into plain
 * values. They are handed to content.js on a private event that fires synchronously inside the
 * htmx event's own dispatch: this listener runs in the window's capture phase, content.js's
 * listener for the htmx event runs later in the bubble phase on document.body, so the relayed
 * payload is always the one for the event content.js is about to log.
 */
(function () {
	const core = globalThis.__htmxDebuggerCore;
	// No page script has run yet, so taking the helper and removing the global leaves the page
	// without a stray name and without a handle on the copy used here.
	delete globalThis.__htmxDebuggerCore;
	if (!core) return;

	const RELAY_EVENT = 'htmx-debugger:page-detail';
	// A relay larger than this is replaced by a marker rather than cloned into the other world.
	const MAX_RELAY_CHARS = 256 * 1024;

	const relay = (event) => {
		let payload;
		try {
			payload = core.eventPayload(event.detail, event.type);
			if (JSON.stringify(payload).length > MAX_RELAY_CHARS) {
				payload = { detail: { relayTruncated: true } };
			}
		} catch {
			payload = { detail: { relayFailed: true } };
		}
		// timeStamp is a number both worlds read off the same underlying event, so content.js can
		// match this payload to exactly the event it describes, not merely to one of its type.
		document.dispatchEvent(new CustomEvent(RELAY_EVENT, { detail: { type: event.type, timeStamp: event.timeStamp, payload } }));
	};

	core.htmxEvents.forEach((name) => {
		window.addEventListener(name, relay, true);
	});
})();
