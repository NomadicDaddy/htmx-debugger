# CONTEXT: htmx-debugger

htmx-debugger is a browser DevTools extension for Chrome (Manifest V3) and Firefox (Manifest V2)
that shows the htmx events a page fires in a DevTools panel named "htmx". It is plain JavaScript
with Tailwind CSS, no backend, no storage and no network calls of its own.

This file is the domain glossary. The fuller blueprint (spec, assertions, structure) lives in
`.aidd/`, which is local only and not part of the public repository.

## Glossary

**htmx event**
: A DOM event whose name starts with `htmx:` and appears in the `htmxEvents` list in
`capture-core.js`, which both `content.js` and `page-capture.js` load. The list holds both htmx 2
camel-case names (`htmx:beforeRequest`) and
htmx 4 colon-separated names (`htmx:before:request`). An `htmx:` event outside the list is not
captured, and the listeners sit on `document.body`, so an event that never reaches the body is
not seen.
_Avoid_: "request" for an event in general; only some events belong to a request.

**Captured event**
: The plain object the content script builds from one htmx event and sends to the background
script: `type`, an ISO `timestamp`, the **target info**, a sanitized `detail`, and, where the
event carries an XHR, `xhr` (for `htmx:xhr:*` events) and parsed `responseHeaders`. htmx 4 Fetch
responses in `detail.ctx` retain status and headers as plain data without reading the response
body. Captured events hold no DOM nodes, because extension messages must survive structured
cloning.

**Page-world relay**
: htmx's own event detail never reaches the content script's isolated world: it holds DOM nodes,
the XHR or Fetch objects and functions, which cannot be cloned across, so it arrives as `null`
(only plain details from page code cross). In Chrome, `page-capture.js` runs in the page's world
(`"world": "MAIN"`), builds the same sanitized payload with `capture-core.js`, and relays it on
the private `htmx-debugger:page-detail` event inside the htmx event's own dispatch; `content.js`
uses it when its own `detail` is `null`. In Firefox, whose MV2 manifest has no page world,
`content.js` reads the page's detail through `event.wrappedJSObject`.

**Target info**
: The serialized description of an event's target element: `id`, `tagName`, `className`, every
attribute as a name and value, and `hxAttributes`, the subset whose names start with `hx-`. It is
read through `Element.prototype` so a form control named `id` or `attributes` cannot shadow it.
A non-element target (document, window) gives empty fields.

**Pending events**
: Captured events the background script holds for a tab whose panel has not connected yet, at
most 250 per tab, oldest dropped first. They are replayed into the panel when it connects.

**Panel**
: The "htmx" DevTools panel (`panel.html`, `panel.js`). It keeps captured events in memory only;
closing DevTools or navigating the inspected page discards them.

**Group**
: A collapsible block in the panel. Events are grouped by the target's `id`, else its lower-case
tag name, else the event name without the `htmx:` prefix, else `other`.

**Entry**
: One line inside a group. Repeats of the same event type on the same target info are folded into
one entry, and the entry header lists every timestamp it has seen.
_Avoid_: "event" when the folded entry is meant; one entry can stand for many events.

**Filter**
: The All, Requests and Responses buttons. Requests and Responses match each entry's exact event
type against `FILTER_EVENT_TYPES` in `panel.js`. The search box matches the entry's content without
case sensitivity. An entry is visible only when both the selected filter and search text match;
groups with no visible entries are hidden.

**Connection status**
: The Connected or Disconnected label in the panel header. It turns Connected on each heartbeat the
background script sends every 5 seconds. The panel replaces a port that stays silent for 16 seconds.
It also checks every 30 seconds and turns Disconnected, then re-registers with the background script,
when more than 60 seconds have passed without a heartbeat. Failed connections get five quick retries
before the panel retries about every 90 seconds and after page navigation.

**Circuit breaker**
: The content script's pause. After 50 errors, or after 5 failed reconnection attempts, it stops
capturing for 60 seconds and then tries again.

**Event limit**
: The content script captures at most 1,000 events per window. Once the limit is reached, events
are skipped, not queued, until 60 seconds have passed since the window began; the count then
starts again.
