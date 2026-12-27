/* global Element */
/**
 * Capture helpers shared by both worlds: page-capture.js (the page's own world, Chrome) and
 * content.js (the extension's isolated world). They turn an htmx event's target and detail into
 * plain values that survive structured cloning.
 *
 * Two copies of the same rules would drift, so this file is loaded into each world and leaves a
 * single global behind, __htmxDebuggerCore, which each consumer takes and removes on load.
 * capture-serialize.js, loaded right after it, adds the detail serialization to that global.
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
	// One text value, and all the attributes of one element together.
	const MAX_TEXT_CHARS = 64 * 1024;
	const MAX_ATTRIBUTES_CHARS = 32 * 1024;

	const core = {
		// The most one captured event may weigh as JSON, whichever way it was read: the relay from the
		// page's world, the content script's own reading and Firefox's X-ray view all keep to it.
		MAX_CAPTURE_CHARS: 256 * 1024,
		// What a captured detail may hold in all, with room left for the element, the headers and JSON's
		// own characters, and how deep it may go. sanitizeDetail stops there and leaves this marker.
		MAX_DETAIL_CHARS: 128 * 1024,
		MAX_DETAIL_DEPTH: 20,
		LEFT_OUT: '[Left out: too large]',

		// A text cut at its limit, with a note of how much was left out.
		cutText: function (text, limit = MAX_TEXT_CHARS) {
			if (text.length <= limit) return text;
			return `${text.slice(0, limit)}\n… (${text.length - limit} more characters)`;
		},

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
			return this.cutText(markup, MAX_MARKUP_CHARS);
		},

		// An element's attributes as plain name and value pairs, together no more than
		// MAX_ATTRIBUTES_CHARS: the one that passes it is cut there, and a marker stands for the rest.
		attributeList: function (element) {
			const list = [];
			let left = MAX_ATTRIBUTES_CHARS;
			for (const { name, value } of Array.from(elementAttributes.call(element))) {
				if (left <= 0) {
					list.push({ name: '…', value: this.LEFT_OUT });
					break;
				}
				list.push({ name: this.cutText(name, left), value: this.cutText(value, left) });
				left -= name.length + value.length;
			}
			return list;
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
				const attributes = this.attributeList(element);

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
				// Status 0 with an empty text is what a request that failed or was aborted reports, so
				// both are kept as they are; N/A stands only for a value that is missing.
				return {
					status: xhr.status ?? 'N/A',
					statusText: xhr.statusText ?? 'N/A',
				};
			} catch (error) {
				console.error('Error getting XHR info:', error);
				return { error: 'Failed to get XHR info' };
			}
		},
	};
	globalThis.__htmxDebuggerCore = core;
})();
