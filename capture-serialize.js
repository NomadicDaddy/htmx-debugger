/* global Element, Event */
/**
 * Detail serialization for capture-core.js's helpers. Both worlds load this right after
 * capture-core.js and before their own consumer, and it adds its rules to the same single global,
 * __htmxDebuggerCore, so the consumer still takes and removes one global on load.
 */
(function () {
	const core = globalThis.__htmxDebuggerCore;
	if (!core) return;

	Object.assign(core, {
		parseHeaders: function (headerStr) {
			const headers = {};
			if (!headerStr) {
				return headers;
			}
			headerStr.split('\r\n').forEach((headerPair) => {
				const index = headerPair.indexOf(': ');
				if (index > 0) {
					headers[headerPair.substring(0, index)] = headerPair.substring(index + 2);
				}
			});
			return headers;
		},

		// A Headers object as plain name/value pairs. Firefox's content script sees the page's
		// Headers through an X-ray view, where the iterator entries() returns has next() but can't
		// be spread or iterated, so Object.fromEntries threw and the whole event was dropped
		// (Phillip's hand check, Room #47314). forEach works across the X-ray; next() is the
		// fallback; an unreadable object becomes a placeholder rather than losing the event.
		headersObject: function (input) {
			const output = {};
			try {
				if (typeof input.forEach === 'function') {
					input.forEach((value, name) => {
						output[name] = value;
					});
					return output;
				}
				const entries = input.entries();
				for (let step = entries.next(); !step.done; step = entries.next()) {
					output[step.value[0]] = step.value[1];
				}
				return output;
			} catch {
				return '[Headers]';
			}
		},

		sanitizeDetail: function (input, seen = new WeakSet()) {
			if (input === null || input === undefined) return null;
			const inputType = typeof input;
			if (inputType === 'string' || inputType === 'number' || inputType === 'boolean') return input;
			if (input instanceof Date) return input.toISOString();
			if (inputType === 'bigint' || inputType === 'symbol') return input.toString();
			if (inputType === 'function') return undefined;
			const tag = Object.prototype.toString.call(input);
			if (tag === '[object Headers]') return this.headersObject(input);
			if (tag === '[object Response]') return this.responseInfo(input, seen);
			// By tag, not instanceof: Firefox's content script has an XMLHttpRequest of its own, so the
			// page's one fails instanceof there and its status was lost.
			if (tag === '[object XMLHttpRequest]') return this.getXhrInfo(input);
			if (typeof Element !== 'undefined' && input instanceof Element) return this.getElementInfo(input);
			if (typeof Event !== 'undefined' && input instanceof Event) return this.eventInfo(input);
			if (input && input.constructor && input.constructor.name === 'ValidityState') return this.validityFlags(input);
			if (Array.isArray(input)) return this.sanitizeArray(input, seen);
			if (this.isPlainObject(input)) return this.sanitizeObject(input, seen);
			return input.toString ? input.toString() : Object.prototype.toString.call(input);
		},

		// htmx owns the body stream; inspect metadata without reading it.
		responseInfo: function (response, seen) {
			return {
				status: response.status,
				statusText: response.statusText,
				url: response.url,
				headers: this.sanitizeDetail(response.headers, seen),
			};
		},

		eventInfo: function (event) {
			return {
				type: event.type,
				timestamp: event.timeStamp,
				target: this.getElementInfo(event.target),
			};
		},

		validityFlags: function (validity) {
			const validityProps = [
				'badInput',
				'customError',
				'patternMismatch',
				'rangeOverflow',
				'rangeUnderflow',
				'stepMismatch',
				'tooLong',
				'tooShort',
				'typeMismatch',
				'valid',
				'valueMissing',
			];
			return validityProps.reduce((acc, prop) => {
				if (prop in validity) {
					acc[prop] = validity[prop];
				}
				return acc;
			}, {});
		},

		// Only containers are tracked for cycles, and only while they are on the current
		// path — otherwise two sibling references to the same element (htmx routinely
		// puts the same node on `elt` and `target`) report the second one as circular.
		sanitizeArray: function (input, seen) {
			if (seen.has(input)) {
				return '[Circular]';
			}
			seen.add(input);
			try {
				return input.map((item) => this.sanitizeDetail(item, seen)).filter((item) => item !== undefined);
			} finally {
				seen.delete(input);
			}
		},

		// Page events cross into the content script's isolated world. Their plain
		// Object.prototype belongs to another realm, so identity alone is insufficient.
		isPlainObject: function (input) {
			const proto = Object.getPrototypeOf(input);
			return proto === Object.prototype || proto === null || Object.getPrototypeOf(proto) === null;
		},

		sanitizeObject: function (input, seen) {
			if (seen.has(input)) {
				return '[Circular]';
			}
			seen.add(input);
			try {
				const output = {};
				Object.keys(input).forEach((key) => {
					const value = this.sanitizeDetail(input[key], seen);
					if (value !== undefined) {
						output[key] = value;
					}
				});
				return output;
			} finally {
				seen.delete(input);
			}
		},

		// What a captured event carries besides its target: the sanitized detail, a summary of
		// the XHR on htmx 2's xhr events, and the response headers when an XHR is present. Both
		// worlds build it the same way, so the panel sees one shape whichever world produced it.
		eventPayload: function (detail, type) {
			const payload = { detail: this.sanitizeDetail(detail) };
			// The element htmx swaps (htmx 2's detail.target, htmx 4's ctx.target), with its markup
			// as it is at this moment: before the swap on a before-swap event, after it on an
			// after-swap one.
			const ctx = detail && typeof detail.ctx === 'object' ? detail.ctx : null;
			const swapTarget = (detail && detail.target) || (ctx && ctx.target);
			if (typeof Element !== 'undefined' && swapTarget instanceof Element) {
				payload.swapTarget = this.getElementInfo(swapTarget, true);
			}
			if (type.startsWith('htmx:xhr:') && detail && detail.xhr) {
				payload.xhr = this.getXhrInfo(detail.xhr);
			}
			if (detail && detail.xhr && typeof detail.xhr.getAllResponseHeaders === 'function') {
				const rawHeaders = detail.xhr.getAllResponseHeaders();
				if (rawHeaders) {
					payload.responseHeaders = this.parseHeaders(rawHeaders);
				}
			}
			return payload;
		},
	});
})();
