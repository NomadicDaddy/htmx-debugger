/* global Element, XMLHttpRequest, Event */
/**
 * Capture helpers shared by both worlds: page-capture.js (the page's own world, Chrome) and
 * content.js (the extension's isolated world). They turn an htmx event's target and detail into
 * plain values that survive structured cloning.
 *
 * Two copies of the same rules would drift, so this file is loaded into each world and leaves a
 * single global behind, __htmxDebuggerCore, which each consumer takes and removes on load.
 */
(function () {
	// Unshadowable accessors for element properties, captured before any page script runs.
	const elementAccessor = (name) => {
		const descriptor = typeof Element !== 'undefined' && Object.getOwnPropertyDescriptor(Element.prototype, name);
		return descriptor && descriptor.get
			? descriptor.get
			: function () {
					return this[name];
				};
	};
	const elementAttributes = elementAccessor('attributes');
	const elementTagName = elementAccessor('tagName');
	const elementOuterHTML = elementAccessor('outerHTML');
	const MAX_MARKUP_CHARS = 4000;

	const core = {
		htmxEvents: [
			'htmx:abort',
			'htmx:after:cleanup',
			'htmx:after:history:push',
			'htmx:after:history:replace',
			'htmx:after:history:update',
			'htmx:after:implicitInheritance',
			'htmx:after:init',
			'htmx:after:process',
			'htmx:after:request',
			'htmx:after:settle',
			'htmx:after:swap',
			'htmx:after:viewTransition',
			'htmx:afterOnLoad',
			'htmx:afterProcessNode',
			'htmx:afterRequest',
			'htmx:afterSettle',
			'htmx:afterSwap',
			'htmx:before:cleanup',
			'htmx:before:history:restore',
			'htmx:before:history:update',
			'htmx:before:init',
			'htmx:before:morph:attr',
			'htmx:before:morph:node',
			'htmx:before:on:init',
			'htmx:before:process',
			'htmx:before:request',
			'htmx:before:response',
			'htmx:before:settle',
			'htmx:before:swap',
			'htmx:before:viewTransition',
			'htmx:beforeCleanupElement',
			'htmx:beforeHistorySave',
			'htmx:beforeHistoryUpdate',
			'htmx:beforeOnLoad',
			'htmx:beforeProcessNode',
			'htmx:beforeRequest',
			'htmx:beforeSend',
			'htmx:beforeSwap',
			'htmx:beforeTransition',
			'htmx:config:request',
			'htmx:configRequest',
			'htmx:confirm',
			'htmx:error',
			'htmx:finally:request',
			'htmx:finally:swap',
			'htmx:historyCacheError',
			'htmx:historyCacheHit',
			'htmx:historyCacheMiss',
			'htmx:historyCacheMissError',
			'htmx:historyCacheMissLoad',
			'htmx:historyCacheMissLoadError',
			'htmx:historyRestore',
			'htmx:load',
			'htmx:noSSESourceError',
			'htmx:oobAfterSwap',
			'htmx:oobBeforeSwap',
			'htmx:oobErrorNoTarget',
			'htmx:onLoadError',
			'htmx:prompt',
			'htmx:pushedIntoHistory',
			'htmx:replacedInHistory',
			'htmx:response:error',
			'htmx:responseError',
			'htmx:sendAbort',
			'htmx:sendError',
			'htmx:scope',
			'htmx:sseError',
			'htmx:swapError',
			'htmx:targetError',
			'htmx:timeout',
			'htmx:trigger',
			'htmx:validateUrl',
			'htmx:validation:failed',
			'htmx:validation:halted',
			'htmx:validation:validate',
			'htmx:xhr:abort',
			'htmx:xhr:loadend',
			'htmx:xhr:loadstart',
			'htmx:xhr:progress',
		],

		// The element's outerHTML, cut at MAX_MARKUP_CHARS with a note of how much was left out, so
		// one large target can't crowd every other event out of the relay and the panel.
		elementMarkup: function (element) {
			const markup = elementOuterHTML.call(element);
			if (typeof markup !== 'string') return undefined;
			if (markup.length <= MAX_MARKUP_CHARS) return markup;
			return `${markup.slice(0, MAX_MARKUP_CHARS)}\n… (${markup.length - MAX_MARKUP_CHARS} more characters)`;
		},

		// withMarkup adds the element's bounded markup. Only the event's own element and the swap
		// target carry it: every other element inside the detail stays attributes-only.
		getElementInfo: function (element, withMarkup = false) {
			if (!element) return null;
			try {
				if (typeof Element === 'undefined' || !(element instanceof Element)) {
					// document, window, and other non-element event targets
					return { id: '', tagName: '', className: '', attributes: [] };
				}

				// Read through Element.prototype rather than off the element. A form whose
				// controls are named `id`, `attributes`, or `getAttribute` shadows those
				// properties with the control itself, which then leaks a DOM node into the
				// message and makes chrome.runtime.sendMessage fail to clone it.
				const attributes = Array.from(elementAttributes.call(element)).map((attr) => ({
					name: attr.name,
					value: attr.value,
				}));

				const hxAttributes = attributes.filter((attr) => attr.name.startsWith('hx-'));
				const attributeValue = (name) => {
					const attr = attributes.find((candidate) => candidate.name === name);
					return attr ? attr.value : '';
				};

				const info = {
					id: attributeValue('id'),
					tagName: elementTagName.call(element),
					// SVG elements expose className as a non-cloneable SVGAnimatedString
					className: attributeValue('class'),
					attributes: attributes,
					hxAttributes: hxAttributes.length > 0 ? hxAttributes : undefined,
				};
				const markup = withMarkup ? this.elementMarkup(element) : undefined;
				if (markup !== undefined) info.markup = markup;
				return info;
			} catch (error) {
				console.error('Error getting element info:', error);
				return { error: 'Failed to get element info' };
			}
		},

		getXhrInfo: function (xhr) {
			if (!xhr) return null;
			try {
				// An XMLHttpRequest has no url or method property, so those always read N/A. The
				// request's path and verb live in htmx's requestConfig and pathInfo instead.
				return {
					status: xhr.status || 'N/A',
					statusText: xhr.statusText || 'N/A',
				};
			} catch (error) {
				console.error('Error getting XHR info:', error);
				return { error: 'Failed to get XHR info' };
			}
		},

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
			if (input === null || input === undefined) {
				return null;
			}

			const inputType = typeof input;
			if (inputType === 'string' || inputType === 'number' || inputType === 'boolean') {
				return input;
			}
			if (input instanceof Date) {
				return input.toISOString();
			}
			if (inputType === 'bigint') {
				return input.toString();
			}
			if (inputType === 'symbol') {
				return input.toString();
			}

			if (inputType === 'function') {
				return undefined;
			}
			if (Object.prototype.toString.call(input) === '[object Headers]') {
				return this.headersObject(input);
			}
			if (Object.prototype.toString.call(input) === '[object Response]') {
				// htmx owns the body stream; inspect metadata without reading it.
				return {
					status: input.status,
					statusText: input.statusText,
					url: input.url,
					headers: this.sanitizeDetail(input.headers, seen),
				};
			}

			if (typeof Element !== 'undefined' && input instanceof Element) {
				return this.getElementInfo(input);
			}

			if (typeof XMLHttpRequest !== 'undefined' && input instanceof XMLHttpRequest) {
				return this.getXhrInfo(input);
			}

			if (typeof Event !== 'undefined' && input instanceof Event) {
				return {
					type: input.type,
					timestamp: input.timeStamp,
					target: this.getElementInfo(input.target),
				};
			}

			if (input && input.constructor && input.constructor.name === 'ValidityState') {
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
					if (prop in input) {
						acc[prop] = input[prop];
					}
					return acc;
				}, {});
			}

			// Only containers are tracked for cycles, and only while they are on the current
			// path — otherwise two sibling references to the same element (htmx routinely
			// puts the same node on `elt` and `target`) report the second one as circular.
			if (Array.isArray(input)) {
				if (seen.has(input)) {
					return '[Circular]';
				}
				seen.add(input);
				try {
					return input.map((item) => this.sanitizeDetail(item, seen)).filter((item) => item !== undefined);
				} finally {
					seen.delete(input);
				}
			}

			const proto = Object.getPrototypeOf(input);
			// Page events cross into the content script's isolated world. Their plain
			// Object.prototype belongs to another realm, so identity alone is insufficient.
			if (proto === Object.prototype || proto === null || Object.getPrototypeOf(proto) === null) {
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
			}

			return input.toString ? input.toString() : Object.prototype.toString.call(input);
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
	};
	globalThis.__htmxDebuggerCore = core;
})();
