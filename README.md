# htmx-debugger v1.4.0 - 2026-12-26

## Overview

htmx-debugger is a powerful browser extension (compatible with Chrome and Firefox) designed to help developers debug and analyze htmx applications. It provides a comprehensive and user-friendly interface for viewing htmx events, requests, and responses in real-time. This tool is essential for understanding and troubleshooting htmx-powered web applications, making the development process smoother and more efficient.

![htmx-debugger panel with events](htmx-panel-with-events.jpg)

## Features

- Real-time capture and display of htmx events
- Support for htmx 2 and htmx 4.0.1 event names
- Events grouped by target element, with repeats of the same event folded into one entry
- A timestamp for every occurrence of each event
- Request and response details (htmx 4: request method and URL, Fetch response status and headers;
  htmx 2: request verb and path, XHR status and response headers), verified on live pages in Chrome
  111 and later, and in Firefox 162 with htmx 2.0.11 and 4.0.1
- Each completed request's duration in milliseconds, from its before-request event to its
  after-request event
- The markup of each event's element, and for a swap the target's markup before and after it
- Events fired before the DevTools panel opens are kept (up to 250 per tab) and shown when it opens
- The panel keeps the newest 1,000 events and says how many older ones it dropped
- Very long texts, such as a large response, are cut with a note of how much is missing
- Search to filter events by their content
- A clear button that asks for a second press before it discards the captured events
- Usable from the keyboard, with states and diagnostics announced to screen readers
- Event filtering (All, Requests, Responses)
- Collapsible event details for a cleaner interface
- Live connection status indicator
- Automatic periodic connection checks for improved stability
- Error handling that pauses capture after repeated failures instead of flooding the console

## Future

- Export functionality to save captured events as a JSON file
- Import capability to load and analyze events from a JSON file

## Installation

### Chrome Web Store (Recommended)

1. Visit the [htmx-debugger page](https://chrome.google.com/webstore/detail/fkpjmdhppdadklmcjbifffmjplgoboic) on the Chrome Web Store.
2. Click the "Add to Chrome" button.
3. Confirm the installation when prompted.

### Manual Chrome Installation

1. Clone this repository or download the source code.
2. Open Google Chrome and navigate to `chrome://extensions/`.
3. Enable "Developer mode" by toggling the switch in the top right corner.
4. Click on "Load unpacked" and select the directory containing the extension files.
5. The htmx-debugger extension should now appear in your list of installed extensions.

### Firefox Add-Ons (Recommended)

1. Visit the [htmx-debugger page](https://addons.mozilla.org/en-US/firefox/addon/htmx-debugger) on the Firefox Add-Ons website.
2. Click the "Add to Firefox" button.
3. Confirm the installation when prompted.

### Manual Firefox Installation

1. Download the latest release file for Firefox browsers.
2. Open Firefox and navigate to `about:debugging#/runtime/this-firefox`.
3. Click on "Load Temporary Add-on..." and select the downloaded release file.
4. The htmx-debugger extension should now appear in your list of installed extensions.

### Safari Coming Soon

## Usage

### Opening the Debugger

1. Navigate to a webpage that uses htmx.
2. Open DevTools (Right-click > Inspect or press F12).
3. Look for the "htmx" tab in the DevTools panel. If you don't see it, click on the ">>" icon to find it in the list of additional tools.

### Debugging htmx Events

The debugger automatically captures htmx events as they occur on the page. Each event is displayed with the following information:

- Event type
- Timestamp
- Target element details
- Event-specific details
- For request events, a Request section: the verb and path, the status, the response headers and,
  on the after-request entry, the request's duration
- An element snapshot: the element's markup when the event fired, or for an after-swap or
  after-settle event the swap target's markup before and after the swap (paired by the target's
  id)

### Using the Debugger Features

1. **Connection Status**: Check the connection status indicator in the panel header to ensure the debugger is properly connected.
2. **Search**: Use the search bar at the top to filter events based on their content.
3. **Clear**: Press "Clear Events", then press it again within 5 seconds to remove all captured events. Captures aren't saved anywhere, so the first press only asks; waiting, or pressing Escape, keeps them.
4. **Event Filtering**: Use the All, Requests and Responses buttons to show all events, only request events, or only response events.
5. **Expand/Collapse**: Click a group or event header, or Tab to it and press Enter or Space, to expand or collapse its details. Full Event Data opens the same way.
6. **Repeated Events**: When the same event fires again on the same element with the same request, the same duration and the same snapshot, its timestamp is added to the existing entry. Anything that differs, such as a different request or a swap that changed the target, gets its own entry.

## Troubleshooting

- If you don't see any events in the debugger, ensure that the webpage you're debugging is actually using htmx.
- If the htmx tab doesn't appear in DevTools, try reloading the page or reopening DevTools.
- Check the browser console for any error messages related to the extension.
- If the connection status shows "Disconnected", try reloading the page. If it stays disconnected, close and reopen DevTools.
- If problems persist, try disabling and re-enabling the extension, reloading the webpage, or restarting the browser.

## Development

### Contributor prerequisites

- Bun 1.4.2, as declared in `package.json`.
- Node.js 26.x for the development toolchain, per `engines.node`.
- PowerShell 7 for `bun run build`.
- Git for the repository's installation hook and leak guard.

From the repository root, use `bun install --frozen-lockfile` to install the locked
dependencies.

### Testing

Run `bun run lint` and `bun run test` from the repository root. The regression suite covers
event capture and relay, request metadata, element snapshots, request timing and panel controls.

The tests run the extension's source in Node `vm` contexts with mocked `chrome`, DOM and port
objects. A green run does not show that the panel works in a real Chrome or Firefox DevTools
window, so check that by hand before a release:

1. Load the extension unpacked in Chrome (or the Firefox zip as a temporary add-on).
2. Open a page that uses htmx 2, open DevTools and select the htmx panel.
3. Trigger a request and confirm its events, request details, element snapshot and timing appear.
4. Repeat with an htmx 4 page, whose events use the colon-separated names.
5. Clear the panel and reload the page, and confirm the waiting messages and new events appear.

`bun run build` is not the way to run the tests. It installs dependencies, runs lint and the
tests, regenerates `output.css`, rewrites files with Prettier, replaces `dist/` and writes the
release zips to `releases/`.

### Key File Structure

- `background.js`: Background script (a module service worker in Chrome) that relays events from content scripts to the panel and holds them until the panel opens
- `background-tabs.js`: The background's per-tab state: panel ports, heartbeats and the events held for a tab until its panel opens, imported by `background.js`
- `background-log.js`: The background's timestamped console logging
- `capture-core.js`: Capture helpers (event list, target info) loaded by both content scripts
- `capture-serialize.js`: Detail sanitizing, loaded right after `capture-core.js` in both content scripts
- `content.js`: Content script for capturing htmx events and communication with background script
- `content-relay.js`: Receives the page-world relay for `content.js`, loaded before it
- `content-connection.js`: The content script's ordered outbox and connection checks, loaded before `content.js`
- `page-capture.js`: Chrome-only content script in the page's own world that relays each htmx event's detail, which cannot cross into `content.js`'s isolated world
- `devtools.html`: DevTools page that loads `devtools.js`
- `devtools.js`: Registers the "htmx" DevTools panel
- `manifest.json`: Chrome extension manifest (Manifest V3), including permissions
- `manifest-firefox.json`: Firefox extension manifest (Manifest V2), used for the Firefox build
- `panel.html`: Panel HTML for displaying captured events and debugger controls
- `panel-a11y.js`: The panel's keyboard disclosures, screen-reader announcer and two-step Clear, loaded before `panel.js`
- `panel-render.js`: The DOM for each event group, entry and section, loaded before `panel.js`
- `panel-request.js`: Each entry's request summary, request duration and element snapshot, loaded before `panel.js`
- `panel-history.js`: The limit on how many events the panel keeps, loaded before `panel.js`
- `panel-connection.js`: The panel's port to the background script, its heartbeat watch and reconnects, loaded before `panel.js`
- `panel.js`: Panel functionality for handling event display and debugger features

`bun run build` installs the locked dependencies, lints, runs the regression suite in
`test/`, compiles CSS and formats the worktree before packaging. It writes the Chrome and
Firefox zips to `releases/`. A failing test stops the build before it replaces the packaged
files.

## Privacy Policy

htmx-debugger is committed to protecting user privacy and does not collect or use any personal user data. The extension operates solely within the context of the user's browser to provide debugging functionality for htmx applications.

### Permissions and Their Justifications

The Chrome build requests one API permission. The Firefox build (Manifest V2) also declares `activeTab`.

1. **alarms**: The alarms permission schedules the background script's periodic housekeeping: a keep-alive ping every minute, an hourly reset of its message counter, and a log of its message count and queue size every five minutes. The connection checks between the page, the background script and the panel use ordinary timers.

### Single Purpose Description

The single purpose of htmx-debugger is to provide a comprehensive debugging tool for web developers working with htmx-powered applications. It captures, displays, and analyzes htmx events in real-time, offering insights into the behavior of htmx interactions within web pages.

### Data Usage Compliance

htmx-debugger complies with both the Chrome Web Store Developer Program Policies and the Firefox Add-Ons policies regarding data usage. The extension:

- Does not collect any personal user data
- Does not transmit any captured debugging information outside of the user's browser
- Only processes information necessary for its core debugging functionality
- Does not store captured events: they are held only in the extension's memory (in the background script until the DevTools panel opens, then in the panel) and are never written to storage

By using htmx-debugger, users can be assured that their privacy is respected and that the extension operates within the bounds of its stated purpose as a development tool for htmx applications.

## Version History

- v1.4.0 (2026-12-26): Captured passwords and headers no longer reach the extension's consoles, the
  panel keeps the newest 1,000 events, very large events stay readable, and an htmx 2 request that
  failed shows status 0
- v1.3.1 (2026-12-26): The whole event list can be scrolled again, Firefox shows the status of htmx 2
  requests, and events held for a closed tab or an earlier page are discarded
- v1.3.0 (2026-11-13): Request details, element markup with a swap's before and after, and request
  durations now show in the panel on real htmx 2 and 4 pages; the Chrome build requires Chrome 111
- v1.2.2 (2026-11-04): Captured the released htmx 4.0.1 final-swap event and Fetch response details,
  improved response filtering and panel reconnection, and made the release build stop on failed steps
- v1.2.1 (2026-07-30): Fixed the console flood on pages that boost forms, quieted the content
  script's per-page logging, and removed the htmx.process wrapper that never ran
- v1.2.0 (2026-07-30): Added htmx 4 event support, replayed events captured before the DevTools
  panel opens, and cleaned up extension reload and rate-limit errors
- v1.1.1 (2026-07-29): Fixed the Tailwind v4 distribution build and aligned the browser manifest
  versions
- v1.1.0 (2026-07-29): Added parsed HTTP response headers to XHR event logging, added xhr:abort event capture, migrated build toolchain from npm to bun
- v1.0.6 (2024-10-22): Added HX attributes to target element details, added snapshot information, added error handling and reporting, further reduced console log output
- v1.0.5 (2024-10-11): Before/after request/response event capture, removed activeTab permission, reduced console log output
- v1.0.4 (2024-10-03): Fixed excessive permissions per Google review
- v1.0.3 (2024-10-02): Minor update and new Firefox release, fixed sanitization issue recommended by Firefox
- v1.0.0 (2024-09-30): Initial release, core features implemented, Chrome Web Store release

For a detailed changelog, see [CHANGELOG.md](CHANGELOG.md).

## License

This project is licensed under the MIT License. See the [LICENSE](LICENSE) file for details.

## Contact

For any questions, support, or feedback, please contact the author through standard channels.

## Repository

The source code for this project is available on GitHub:

https://github.com/NomadicDaddy/htmx-debugger

For bug reports or feature requests, please use the [issue tracker](https://github.com/NomadicDaddy/htmx-debugger/issues).
