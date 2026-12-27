// The panel's DOM for its captured events: a group, its entries and each entry's sections, every
// value written as textContent. panel.html loads this after panel-a11y.js and before panel.js,
// which reads it off one global.
globalThis.__htmxDebuggerPanelRender = (() => {
	const a11y = globalThis.__htmxDebuggerPanelA11y;

	// An entry's key names the entry itself, not its place in the group: the oldest entries drop out, and
	// a place would then hand one entry's open state and focus to the next.
	const entryIds = new WeakMap();
	let nextEntryId = 0;
	function entryKeyOf(groupName, entry) {
		if (!entryIds.has(entry)) entryIds.set(entry, nextEntryId++);
		return `${groupName}|${entryIds.get(entry)}`;
	}

	// Groups are h2 under the panel's h1, entries h3, and an entry's sections h4, each disclosure a
	// native button inside its heading.
	function createGroupElement(groupName, events) {
		const groupElement = document.createElement('div');
		groupElement.className = 'event-group mb-4 border border-gray-200 rounded-lg overflow-hidden';
		groupElement.dataset.group = groupName;

		const eventsContainer = document.createElement('div');
		eventsContainer.className = 'events-container hidden';
		events.forEach((event) => {
			eventsContainer.appendChild(createEventElement(event, entryKeyOf(groupName, event)));
		});

		groupElement.appendChild(
			a11y.disclosure({
				level: 2,
				label: `Group: ${groupName} (${events.length} events)`,
				className: 'group-header w-full text-left text-lg font-semibold bg-gray-100 px-4 py-2 cursor-pointer hover:bg-gray-200 transition-colors duration-200',
				content: eventsContainer,
				focusKey: `group|${groupName}`,
			})
		);
		groupElement.appendChild(eventsContainer);
		return groupElement;
	}

	function createEventElement(eventData, entryKey) {
		const eventElement = document.createElement('div');
		eventElement.className = 'htmx-event border-t border-gray-200 mb-4';
		eventElement.dataset.eventType = eventData.type;
		eventElement.dataset.entry = entryKey;

		const eventContent = document.createElement('div');
		eventContent.className = 'event-content hidden px-4 py-2 bg-white';

		if (eventData.target) {
			eventContent.appendChild(createTargetElement(eventData.target));
		}

		if (eventData.request) {
			eventContent.appendChild(createRequestElement(eventData.request));
		}

		// Add snapshot information
		if (eventData.snapshot) {
			eventContent.appendChild(createSnapshotElement(eventData));
		}

		appendFullEventData(eventContent, eventData, entryKey);

		eventElement.appendChild(
			a11y.disclosure({
				level: 3,
				label: `${eventData.type || 'Unknown Event'} (${eventData.timestamps.join(', ')})`,
				className: 'event-header w-full text-left text-md font-medium bg-gray-50 px-4 py-2 cursor-pointer hover:bg-gray-100 transition-colors duration-200',
				content: eventContent,
				focusKey: `entry|${entryKey}`,
			})
		);
		eventElement.appendChild(eventContent);
		return eventElement;
	}

	function createTargetElement(target) {
		const targetInfo = document.createElement('div');

		const targetHeader = document.createElement('h4');
		targetHeader.className = 'font-bold mt-2';
		targetHeader.textContent = 'Target Element:';
		targetInfo.appendChild(targetHeader);

		const tagP = document.createElement('p');
		tagP.textContent = `Tag: ${target.tagName || 'N/A'}`;
		targetInfo.appendChild(tagP);

		const idP = document.createElement('p');
		idP.textContent = `ID: ${target.id || 'N/A'}`;
		targetInfo.appendChild(idP);

		const classP = document.createElement('p');
		classP.textContent = `Class: ${target.className || 'N/A'}`;
		targetInfo.appendChild(classP);

		// Handle HX Attributes
		if (target.hxAttributes && target.hxAttributes.length > 0) {
			const hxHeader = document.createElement('h4');
			hxHeader.className = 'font-bold mt-2 text-blue-600';
			hxHeader.textContent = 'HX Attributes:';
			targetInfo.appendChild(hxHeader);

			const hxList = document.createElement('ul');
			hxList.className = 'list-disc pl-5';
			target.hxAttributes.forEach((attr) => {
				const li = document.createElement('li');
				li.textContent = `${attr.name}: ${attr.value}`;
				li.className = 'text-blue-600';
				hxList.appendChild(li);
			});
			targetInfo.appendChild(hxList);
		} else {
			const noHx = document.createElement('p');
			noHx.className = 'text-gray-500';
			noHx.textContent = 'No HX attributes found.';
			targetInfo.appendChild(noHx);
		}

		return targetInfo;
	}

	// The entry's whole captured event as JSON, behind its own disclosure. updateDebugInfo carries
	// its open state across re-renders through the .full-data-toggle and .full-data-content classes.
	function appendFullEventData(container, eventData, entryKey) {
		const fullDataContent = document.createElement('div');
		fullDataContent.className = 'full-data-content hidden';

		const fullDataPre = document.createElement('pre');
		fullDataPre.className = 'mt-2 p-2 bg-gray-100 rounded overflow-x-auto text-sm';
		fullDataPre.textContent = JSON.stringify(eventData, null, 2);

		fullDataContent.appendChild(fullDataPre);

		container.appendChild(
			a11y.disclosure({
				level: 4,
				label: 'Full Event Data',
				className: 'full-data-toggle mt-4 cursor-pointer text-left font-bold',
				content: fullDataContent,
				focusKey: `full|${entryKey}`,
			})
		);
		container.appendChild(fullDataContent);
	}

	function createRequestElement(request) {
		const section = document.createElement('div');
		section.className = 'request-info';

		const header = document.createElement('h4');
		header.className = 'font-bold mt-2';
		header.textContent = 'Request:';
		section.appendChild(header);

		if (request.verb || request.path) {
			const line = document.createElement('p');
			line.className = 'font-mono text-sm';
			line.textContent = [request.verb, request.path].filter(Boolean).join(' ');
			section.appendChild(line);
		}
		if (request.status !== null) {
			const status = document.createElement('p');
			status.textContent = `Status: ${request.status}`;
			section.appendChild(status);
		}
		if (typeof request.duration === 'number') {
			const duration = document.createElement('p');
			duration.className = 'request-duration';
			duration.textContent = `Duration: ${request.duration} ms`;
			section.appendChild(duration);
		}
		if (request.headers) {
			const headersHeader = document.createElement('h5');
			headersHeader.className = 'font-semibold mt-2';
			headersHeader.textContent = 'Response headers:';
			section.appendChild(headersHeader);
			const list = document.createElement('dl');
			list.className = 'response-headers grid grid-cols-[max-content_1fr] gap-x-3 font-mono text-sm';
			Object.entries(request.headers).forEach(([name, value]) => {
				const term = document.createElement('dt');
				term.className = 'text-gray-600';
				term.textContent = name;
				const definition = document.createElement('dd');
				definition.className = 'break-all';
				definition.textContent = String(value);
				list.appendChild(term);
				list.appendChild(definition);
			});
			section.appendChild(list);
		}
		return section;
	}

	function createSnapshotElement(eventData) {
		const section = document.createElement('div');
		section.className = 'snapshot-info mt-4';

		const header = document.createElement('h4');
		header.className = 'font-bold';
		header.textContent = 'Element Snapshot:';
		section.appendChild(header);

		const block = (label, markup) => {
			const title = document.createElement('h5');
			title.className = 'font-semibold mt-2';
			title.textContent = label;
			section.appendChild(title);
			const pre = document.createElement('pre');
			pre.className = 'mt-1 p-2 bg-gray-100 rounded overflow-x-auto text-sm whitespace-pre-wrap break-all';
			pre.textContent = markup;
			section.appendChild(pre);
		};

		if (eventData.snapshot.unavailable) {
			const line = document.createElement('p');
			line.className = 'text-gray-600';
			line.textContent = eventData.snapshot.unavailable;
			section.appendChild(line);
		} else if (eventData.beforeSwap !== undefined) {
			block('Before swap:', eventData.beforeSwap);
			block('After swap:', eventData.snapshot.markup);
		} else {
			block('Markup when the event fired:', eventData.snapshot.markup);
		}
		return section;
	}

	function messageLine(message, className) {
		const messageElement = document.createElement('p');
		messageElement.className = `${className} px-4 py-1`;
		messageElement.textContent = message;
		return messageElement;
	}

	return { createGroupElement, messageLine };
})();
