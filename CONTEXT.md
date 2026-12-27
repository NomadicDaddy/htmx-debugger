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
: The Chrome path for event details that arrive as `null` in the isolated world. htmx details
can hold DOM nodes, XHR or Fetch objects and functions that cannot cross intact. `page-capture.js`
runs in the page's world (`"world": "MAIN"`), builds the same sanitized payload with
`capture-core.js` and `capture-serialize.js`, and relays it on the `htmx-debugger:page-detail`
event inside the htmx event's own dispatch. `content.js` uses it when its own `detail` is `null`. In Firefox, whose MV2 manifest
has no page world, `content.js` reads the page's detail through `event.wrappedJSObject`.

**Target info**
: The serialized description of an event's target element: `id`, `tagName`, `className`, every
attribute as a name and value, and `hxAttributes`, the subset whose names start with `hx-`. It is
read through `Element.prototype` so a form control named `id` or `attributes` cannot shadow it.
A non-element target (document, window) gives empty fields.

**Size limit**
: One captured event has at most 262,144 characters as JSON (256 × 1,024), on every path. Before that,
single parts are cut where they are copied: a text at 65,536 characters, one element's attributes at
32,768 together, a detail at 131,072 in all and 20 levels deep. What is missing shows as "… (N more characters)" or "[Left out: too
large]". An event that is still too large keeps its type, times and element, and `captureTruncated`.

**Pending events**
: Captured events the background script holds while the tab has no connected panel, up to 250 per
tab with the oldest dropped first. The buffer is replayed when the panel connects and discarded
when the tab closes or a newer document announces itself.

**Panel**
: The "htmx" DevTools panel (`panel.html`, `panel.js`). It keeps displayed captures in memory.
Closing DevTools discards that panel's captures. A document change clears the previous document's
entries after the panel checks the inspected document's identity.

**Group**
: A collapsible block in the panel. Events are grouped by the target's `id`, else its lower-case
tag name, else the event name without the `htmx:` prefix, else `other`.

**Entry**
: One line inside a group. Repeats fold when the event type, target info, request verb and path,
duration, and displayed snapshot match. The header lists every occurrence's timestamp. The
expanded details describe the first occurrence.
_Avoid_: "event" when the folded entry is meant; one entry can stand for many events.

**Panel history**
: The occurrences the panel keeps: the newest 1,000 across all groups. When one more arrives, the
oldest is dropped, whichever group it is in, and a line above the groups says how many are gone. A
folded entry loses its oldest timestamp first and keeps its details. Clear Events and a document
change start the count again.
_Avoid_: "event limit", which is the content script's limit on capturing.

**Request duration**
: The elapsed time between matching before-request and after-request events on the same element
and with the same verb and path. The after-request entry shows it in whole milliseconds. The panel
remembers the newest 200 starts for up to 10 minutes, so a longer request shows no duration.

**Element snapshot**
: The captured markup included in an entry. When the panel pairs a swap's start with its end by
target ID, the completed entry can show the swap target's before and after markup. The markup before
a swap is remembered like a request's start: the newest 200, for up to 10 minutes.

**Filter**
: The All, Requests and Responses buttons. Requests and Responses match each entry's exact event
type against `FILTER_EVENT_TYPES` in `panel.js`. The search box matches the entry's content without
case sensitivity. An entry is visible only when both the selected filter and search text match;
groups with no visible entries are hidden.

**Connection status**
: The Connected or Disconnected label in the panel header. Any background port message establishes
liveness. The background sends a heartbeat at registration and every 5 seconds thereafter. After
16 seconds of silence the panel schedules a replacement port.
It also checks every 30 seconds and turns Disconnected, then re-registers with the background script,
when more than 60 seconds have passed without a heartbeat. Failed connections get five quick retries
before the panel retries about every 90 seconds and after page navigation.

**Circuit breaker**
: The content script's 60-second pause after 50 errors. On expiry it resets its error count and
tries to verify the connection again.

**Event limit**
: The content script captures at most 1,000 events per window. Once the limit is reached, events
are skipped, not queued, until 60 seconds have passed since the window began; the count then
starts again.
