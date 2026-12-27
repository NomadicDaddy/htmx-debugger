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
						output[name] = this.cutText(value);
					});
					return output;
				}
				const entries = input.entries();
				for (let step = entries.next(); !step.done; step = entries.next()) {
					output[step.value[0]] = this.cutText(step.value[1]);
				}
				return output;
			} catch {
				return '[Headers]';
			}
		},

		// The page decides how large a detail is, so the copy keeps account while it is made: `left` is
		// what may still be copied, and once it is used up every further value is the LEFT_OUT marker.
		// Counting afterward would mean building the whole copy first.
		sanitizeDetail: function (input, walk = { depth: 0, left: this.MAX_DETAIL_CHARS, seen: new WeakSet() }) {
			// Before a function is skipped: a cut list must end in the marker whatever comes next in it.
			if (walk.left <= 0) return this.LEFT_OUT;
			const inputType = typeof input;
			if (inputType === 'function') return undefined;
			if (input === null || input === undefined) return this.counted(null, walk);
			if (inputType === 'number' || inputType === 'boolean') return this.counted(input, walk);
			if (inputType === 'string') return this.counted(this.cutText(input), walk);
			if (input instanceof Date) return this.counted(input.toISOString(), walk);
			if (inputType === 'bigint' || inputType === 'symbol') return this.counted(this.cutText(input.toString()), walk);
			const described = this.describeObject(input);
			if (described !== undefined) return this.counted(described, walk);
			if (Array.isArray(input) || this.isPlainObject(input)) return this.sanitizeContainer(input, walk);
			return this.counted(this.cutText(String(input.toString ? input.toString() : Object.prototype.toString.call(input))), walk);
		},

		// Each value weighs what it takes as JSON, and one more for the comma or colon beside it: a list
		// of very many small values is mostly commas.
		counted: function (value, walk) {
			walk.left -= JSON.stringify(value).length + 1;
			return value;
		},

		// What is worth showing of an object with a known type, or undefined for any other. Asked before
		// the plain-object check, which Firefox's X-ray view of such an object can pass.
		describeObject: function (input) {
			const tag = Object.prototype.toString.call(input);
			if (tag === '[object Headers]') return this.headersObject(input);
			if (tag === '[object Response]') return this.responseInfo(input);
			// By tag, not instanceof: Firefox's content script has an XMLHttpRequest of its own, so the
			// page's one fails instanceof there and its status was lost.
			if (tag === '[object XMLHttpRequest]') return this.getXhrInfo(input);
			if (typeof Element !== 'undefined' && input instanceof Element) return this.getElementInfo(input);
			if (typeof Event !== 'undefined' && input instanceof Event) return this.eventInfo(input);
			if (input && input.constructor && input.constructor.name === 'ValidityState') return this.validityFlags(input);
			return undefined;
		},

		// htmx owns the body stream; inspect metadata without reading it.
		responseInfo: function (response) {
			return {
				status: response.status,
				statusText: response.statusText,
				url: this.cutText(String(response.url)),
				headers: response.headers ? this.headersObject(response.headers) : null,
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
		sanitizeContainer: function (input, walk) {
			if (walk.seen.has(input)) return this.counted('[Circular]', walk);
			if (walk.depth >= this.MAX_DETAIL_DEPTH) return this.counted(this.LEFT_OUT, walk);
			walk.seen.add(input);
			// Its two brackets and the comma beside it.
			walk.left -= 3;
			walk.depth++;
			try {
				return Array.isArray(input) ? this.sanitizeArray(input, walk) : this.sanitizeObject(input, walk);
			} finally {
				walk.depth--;
				walk.seen.delete(input);
			}
		},

		// Both stop at the first value that no longer fits, so what is left of a huge list costs nothing.
		sanitizeArray: function (input, walk) {
			const output = [];
			for (let index = 0; index < input.length; index++) {
				const spent = walk.left <= 0;
				const value = this.sanitizeDetail(input[index], walk);
				if (value !== undefined) output.push(value);
				if (spent) break;
			}
			return output;
		},

		// Page events cross into the content script's isolated world. Their plain
		// Object.prototype belongs to another realm, so identity alone is insufficient.
		isPlainObject: function (input) {
			const proto = Object.getPrototypeOf(input);
			return proto === Object.prototype || proto === null || Object.getPrototypeOf(proto) === null;
		},

		sanitizeObject: function (input, walk) {
			const output = {};
			for (const key of Object.keys(input)) {
				const spent = walk.left <= 0;
				const name = this.counted(this.cutText(key), walk);
				const value = this.sanitizeDetail(input[key], walk);
				if (value !== undefined) output[name] = value;
				if (spent) break;
			}
			return output;
		},

		// The captured event as it is sent, or, where it is still too large in all, only what names it.
		boundedEvent: function (event) {
			if (JSON.stringify(event).length <= this.MAX_CAPTURE_CHARS) return event;
			const { eventTime, target, targetKey, timestamp, type } = event;
			const named = target && { id: this.cutText(String(target.id), 1000), tagName: target.tagName, className: '', attributes: [] };
			return { type, timestamp, eventTime, targetKey, target: named, detail: { captureTruncated: true } };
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
