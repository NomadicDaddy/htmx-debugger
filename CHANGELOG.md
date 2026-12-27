# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.4.0] - 2026-12-26

### Added

- The Firefox add-on declares that it collects no data. Firefox 140 and later can show that; older
  versions run the add-on as before.

### Changed

- The panel keeps the newest 1,000 events. On a page that stayed open, its list and its memory used to
  grow without end. When older events are dropped, a line above the list says how many.
  A request that takes longer than 10 minutes shows no duration.
- A very large event stays readable. Texts over 65,536 characters, such as a long response, are cut
  with a note of how much is missing, and a very long list ends in "[Left out: too large]". In the
  rare case that an event is still too large, the panel shows only its type, time and element.
  Before, Chrome left out all of a large event's details, and Firefox had no limit at all.

### Security

- The extension no longer writes what it captures to its own consoles. Passwords, authorization headers
  and tokens from a page's requests used to be copied into the console of the background script and of
  the panel, where **Clear Events** did not remove them. Those lines now name only the kind of message
  and the tab. The panel itself still shows these values. A console that was open during the update
  keeps its old lines until you clear it.

### Fixed

- With htmx 2, a request that failed or was aborted shows **Status: 0** in its Request section. It
  used to show no status there and "N/A" in the full event data.
- After a reload, an entry of the new page no longer opens by itself because the entry in its place on
  the old page was open.

### Known issues

These three also affect 1.3.1. Fixes are planned for the next version.

- When a new event arrives, the list is drawn again: text you had selected is no longer selected, and
  an error message shown there disappears.
- A search or filter without a match shows an empty list and doesn't say why.
- In a narrow panel the connection status can be hidden behind **Clear Events**.

Also good to know:

- The Firefox add-on can be installed from Firefox 112 on, but its styles are made for Firefox 128
  and later. In older versions colors can be missing. It was checked in Firefox 162.
- The automated code audits last ran on 2026-11-13 and were not repeated for this version. Every
  change since then was reviewed.

## [1.3.1] - 2026-12-26

### Fixed

- The event list no longer cuts off what doesn't fit. It was limited to the panel's height minus 250
  pixels and could not be scrolled, so events and details below that edge, such as a request's
  duration, were out of reach, and in a low panel the list showed nothing at all. The whole panel now
  scrolls as one page. This affected Chrome and Firefox since 1.1.1.
- In Firefox, a request made with htmx 2 shows its status in the panel. Firefox gives the content
  script the page's request object from another JavaScript world, so the extension did not recognize
  it and passed on only its name.
- Elements whose `id` is `constructor`, `__proto__` or `toString` now group and fold in the panel
  like any other id. The panel kept its event groups in a plain object, so such a valid element id
  collided with the object's inherited properties: `__proto__` mutated the store instead of holding
  a group, and `constructor` or `toString` matched a value that is not an event list, which made
  grouping throw and the element's events never appeared. The event store, its Clear Events reset
  and its navigation reset now use a prototype-free object, and regression tests cover the reserved
  ids, folding, and grouping again after Clear and navigation.
- The background script's 100-message-per-second relay limit now holds across everything that
  arrives in that second, not per batch. Before, every arriving message ran its own processing
  pass with a fresh allowance, so 1,001 messages sent one after another all processed immediately
  and several busy tabs together could bypass the intended throttle entirely. The budget is now
  shared: what one pass spends counts against the interval it started in, and the rest waits for
  a single scheduled drain (one owned timer, so arrivals can neither bypass the wait nor stack
  duplicate drains), still draining oldest first out of the same bounded queue.
- The content script now runs one connection verification at a time instead of letting overlapping
  checks each start their own retry chain. Before, every periodic check, disconnected send,
  circuit-breaker recovery and init each created a fresh verification that retried every second
  without end, so a sustained failure multiplied pending retry timers and connection checks over
  time (25 timers and about 1,400 checks after two minutes in the audit's probe). All of those
  callers now share one verification with one retry timer: three quick one-second attempts, then a
  capped 16-second interval, and the check is released as soon as it succeeds or the extension
  context is gone. The periodic check never starts a second verification while one is running.
- Pending events held for a tab whose panel is not open now expire with the tab and the document.
  Closing a tab used to leave its held events and queued messages behind for the background
  script's remaining lifetime, and navigating without a panel could replay an earlier page's
  events beside the new one. The background script now removes a closed tab's pending buffer,
  queued messages and heartbeat state. Every page's content script stamps its startup connection
  check and its captured events with its document's identity (its load time; a document restored
  from the back/forward cache re-stamps itself on pageshow and checks again), so a new page retires
  what the tab held as soon as it loads, even a page without htmx, and a late message from a page
  the tab has left is refused. A same-document navigation, such as `hx-push-url` or a hash change,
  keeps that document's whole history, and the current document's events still replay when its
  panel connects. No new permissions.

### Changed

- Documented the contributor prerequisites and how to run the extension's regression suite.
- The panel's search placeholder and its three waiting messages end in a true ellipsis (…) rather
  than three periods.
- Each captured event now travels as one message type per hop: `HTMX_EVENT` from the page to the
  background script and `HTMX_EVENT_FOR_PANEL` from there to the panel. The older alias types are
  no longer accepted. What the panel shows is unchanged.
- The extension's scripts are split so none is longer than 300 lines. The panel, content and
  background scripts each load a few small companion files in a fixed order, listed in both
  manifests and in `panel.html`. Capture, relay, connection recovery and the panel behave as
  before.
- The README's Testing section says what the automated tests cover, adds a short manual check in
  Chrome and Firefox with htmx 2 and htmx 4, and warns that `bun run build` formats and rebuilds the
  working tree.
- Development tooling: the unused `globals` package is removed, and the unused JSON highlighting
  styles are dropped from the stylesheet. Nothing in the extension itself changes.
- Development tooling: prettier 3.10.1 and eslint 10.15.0, now pinned to exact versions. Nothing in
  the extension itself changes.
- Development tooling: the git hooks and leak-guard scripts now live under `scripts/smokestack/`,
  where smokestack delivers them, and `core.hooksPath` points at `scripts/smokestack/hooks`. The old
  copies in `.githooks/` and `scripts/` are gone. Nothing in the extension itself changes.

### Known issues

- The extension writes what it captures to its own consoles as well, in the background script and in
  the panel, passwords and authorization headers included. **Clear Events** doesn't clear those
  copies. They stay in your browser and are sent nowhere, but keep it in mind before you share a
  console log.
- The Firefox add-on can be installed from Firefox 112 on, but its styles are made for Firefox 128
  and later. In older versions colors can be missing. It was checked in Firefox 162.
- The automated code audits last ran on 2026-11-13 and were not repeated for this version. Every
  change since then was reviewed.

## [1.3.0] - 2026-11-13

### Added

- Each completed request shows its duration in milliseconds on its after-request entry
  (`htmx:afterRequest` on htmx 2, `htmx:after:request` on htmx 4), measured from the
  before-request event on the same element with the same verb and path, using the events' own
  high-resolution times. Each timed request keeps its own entry. The README describes the request
  section, the element snapshot and the fold rule as they now are.

### Fixed

- Request and response details now reach the panel on real pages. htmx's own event detail holds
  DOM nodes, the XHR or Fetch objects and functions, which cannot cross into the content script's
  isolated world, so every htmx event arrived with no detail and the request path, verb, status and
  headers never showed (measured on htmx 2.0.4 and 4.0.1 pages). A new page-world script,
  `page-capture.js`, builds the same sanitized detail in the page and relays it to the content
  script during the event's own dispatch. The capture helpers moved into `capture-core.js`, which
  both scripts load. In Firefox the content script reads the page's detail through
  `wrappedJSObject`.
- Each request event in the panel now has a Request section with the real verb and path, the
  status and the response headers: from `requestConfig` and `pathInfo` on htmx 2, and from
  `ctx.request` and `ctx.response` on htmx 4. The panel used to drop the captured XHR summary and
  response headers, and the summary's `url` and `method` always read N/A because an
  XMLHttpRequest has neither; those two fields are gone. Different requests to the same element
  (a GET and a POST that both update `#out`) keep separate entries; only true repeats fold, and a
  folded entry's Request section and Full Event Data both describe its first occurrence.
- The element snapshot shows real markup. The capture records the `outerHTML` of the event's
  element and of the swap target (htmx 2's `detail.target`, htmx 4's `ctx.target`) when the event
  fires, cut at 4,000 characters with a note of how much was left out. A swap's after-swap and
  after-settle entries show the target's markup before and after the swap, paired by its id, so
  the two differ when htmx changed it; before, "After" always equalled "Before" and neither showed
  markup. Repeats of an event fold only when their displayed snapshot matches too, so a swap that
  changed the target (even when the event fires on an unchanged button, as on htmx 4) is a new
  entry rather than a fold. An event whose element failed to serialize now reaches the panel with
  a "Snapshot unavailable" line instead of being dropped.
- Events are no longer lost when a message to the background fails for a moment, for example
  while its service worker restarts. Before, one failed send dropped every event after it until
  the connection was checked again, and the failed one was never retried. Messages now go out in
  order, one at a time, and a failed one is retried after the connection is confirmed (a message
  that fails three times is dropped and reported).
- The panel header no longer says "Disconnected" while events are arriving. Any message from the
  background now marks the panel connected, and the background sends its first heartbeat as soon
  as the panel connects instead of 5 seconds later.
- The first request after opening the panel keeps all its events and its duration. Chrome reports
  a navigation for the page the panel opened on a moment after it opens, and the panel used to
  clear itself then, often in the middle of that request, so an htmx 4 page's first request lost
  its opening events and showed no duration. The panel now clears only when the page itself was
  reloaded or replaced, and a reload keeps the new page's events that arrive while it checks.
- In Firefox, htmx 4 events that carry request or response headers reach the panel. Firefox
  shows the content script the page's Headers objects through a protective wrapper whose
  iterator can't be iterated from there, so each such event threw and was dropped, which left a
  request with only its first event. Headers are now copied in a way that works through the
  wrapper, and a Headers object that can't be read at all shows as `[Headers]` instead of losing
  the event.
- The panel works from the keyboard. Groups, entries and Full Event Data were headings you could
  only click; each is now a button inside its heading, so Tab reaches it and Enter or Space opens
  and closes it, and it reports whether it's open to assistive technology. Focus stays on the
  same control when new events arrive. The headings now run in order: groups, then entries, then
  an entry's sections.
- The search box has a visible "Search events" label, and the selected filter is announced as
  pressed rather than shown only by color.
- Screen readers announce connection changes once, when they happen, and each diagnostic line
  (errors, the reload notice) through a separate announcer; the event list itself stays quiet.
- Clear Events asks first when there's something to clear: press it once and it reads "Press
  again to clear" for 5 seconds; a second press clears. Waiting, or Escape, keeps everything.
- Text on Clear Events, the selected filter, error lines and the reload notice now has at least
  4.5:1 contrast. Some of it was as low as 1.9:1.

### Changed

- The Chrome build now requires Chrome 111 or later (was 88), the first version that can run a
  content script in the page's world.
- The stylesheet is built with Tailwind CSS 4.3.5 (was 4.3.4).
- Development uses htmx 4 again: the htmx peer range now lists htmx 4 first
  (`>=4.0.0-beta6 <5 || ^2.0.11`), so installs resolve htmx 4.0.1 instead of 2.0.11. htmx 2 pages
  are still supported. The extension doesn't bundle htmx, so the published build is unchanged.
- The release build runs the test suite (`bun run test`) after lint and stops before touching
  `dist/` or `releases/` if a test fails. New tests cover the background relay's queue and per-tab
  limits, the content script's capture window, error breaker, clone-failure warning and shutdown
  after the extension reloads, and the panel's keyboard and screen-reader behavior.

## [1.2.2] - 2026-11-04

### Changed

- The development tooling now declares Node 26 (`engines.node` is `>=26.0.0 <27.0.0`), the current
  release line, instead of Node 24. The extension itself runs in the browser and is unaffected.
- Added shared Git hooks for staged secret checks and push guards. Development now requires Bun
  1.4.2; the packaged browser extension does not include the development tools.
- Refreshed ESLint, Prettier, Tailwind CSS, and their generated assets for the development build.
  The extension author metadata and repository formatting rules now match the current project.
- Included the project license and the Tailwind CSS notice in both extension archives.

### Fixed

- The release build now stops if dependency installation, linting, CSS generation, or formatting fails, instead of packaging after an earlier failed step.
- htmx 4.0.1's `htmx:finally:swap` event is captured under its released name. Event details from
  the page's JavaScript realm now survive serialization into the extension; Fetch response headers
  and status appear as structured detail without consuming the body. HTTP error events appear in
  the Responses filter.
- The panel reconnects by itself when the extension's service worker stops. It used to show
  Connected while nothing arrived, until DevTools was reopened. It now shows Disconnected, re-creates
  its port quickly (five attempts, backing off from 1 to 16 seconds), and shows Connected again once
  the worker answers. If those five attempts all fail, it replaces the port and retries about every
  90 seconds, and on each page navigation. A port that goes silent for 16 seconds is replaced the same
  way, and the old one is closed.
- The panel no longer sends a periodic `test` message that the background script never answered.
- Search and request or response filters now preserve expanded event details when the list updates.
  Content-script errors reach the panel with their source identified, and test confirmations keep
  their own message type.

### Security

- Updated the Tailwind build dependency `source-map-js` to 1.2.2, which fixes an indexed source-map denial of service in the development toolchain.
- Hardened the shared staged-secret guard to recognize added key material beneath a committed
  header, honor only exact published-token allowlist matches, and fail closed when private
  patterns cannot be read. Release screenshot enforcement now uses an explicit declaration.

### Documentation

- Updated the README and context glossary to match the panel's event and response details,
  reconnect behavior, exact request and response filters, and actual browser-extension scope.

### Release checks

- For this release, Phillip accepted the Moderate `minimatch@10.2.6` advisory in the development
  toolchain (Room #34698). Neither extension archive contains `minimatch` or `node_modules`; a
  compatible upstream fix remains pending.
- Phillip accepted the missing current aidd audit reports for this release (Room #34698). This
  release does not claim an audit pass.
- Phillip accepted F1/F3/F4 as named Red release exceptions (Room #34920). The 1.2.2 Chrome
  archive loaded as an enabled unpacked extension, and both browser archives passed content and
  notice checks. The native DevTools panel was not exercised in Chrome or Firefox, its critical
  journeys and required viewport screenshots remain unverified, and no post-change design sweep
  was completed. These checks are still required for a later release.

## [1.2.1] - 2026-07-30

### Fixed

- Pages that boost forms no longer flood the console with
  `DOMException: HTMLElement object could not be cloned`. A form control named `id`, `class`,
  or `attributes` shadows the matching property on the form element, so element details are
  now read through `Element.prototype` rather than off the element itself. This is the crash
  reported in issue #8.
- SVG elements no longer break event capture. Their `className` is an `SVGAnimatedString`
  instead of a string, and the class is now read from the attribute.
- An event that still fails to serialize is dropped with one console warning instead of being
  retried, counted toward the circuit breaker, and logged again on every occurrence.
- Element details are no longer reported as `[Circular]` when the same element appears twice
  in one event, which htmx does routinely with `detail.elt` and `detail.target`.

### Changed

- The content script no longer logs its startup and per-message progress to the console of
  every page it runs on. Warnings and errors are unchanged, and the "not connected to the
  background script" warning now appears once per disconnect rather than once per event.
- The htmx peer dependency range accepts the 4.0.0-beta6 prerelease.

### Removed

- Dropped the `htmx.process` wrapper and its synthetic `htmx:process` entry. Content scripts
  run in an isolated world and never see the page's `window.htmx`, so the wrapper never ran.
  htmx's own process events already report the same work, so the event log is unchanged.

## [1.2.0] - 2026-07-30

### Added

- The debugger now captures htmx 4's colon-separated lifecycle events while continuing to
  support htmx 2, including request and response filtering in the DevTools panel.

### Fixed

- Events emitted before the DevTools panel opens are kept in a bounded per-tab queue and shown
  when the panel connects.
- Reloading or updating the extension now stops invalidated content scripts cleanly instead of
  retrying and filling Chrome's extension error list.
- High-volume pages still apply the event limit without Chrome treating the expected rate limit
  as an extension error.

## [1.1.1] - 2026-07-29

### Fixed

- `bun run build` runs to completion again after the Tailwind v4 upgrade. The CSS build
  step pointed at the standalone Tailwind CLI, which no longer ships in v4; it now uses
  the dedicated `@tailwindcss/cli` package.
- The distribution build is reproducible from a clean checkout and can be re-run at the
  same version. It creates the `dist` directory before copying files, and rebuilding
  overwrites the existing release archives instead of erroring.
- The extension version shown in the browser now matches the package version. It had
  stayed at 1.0.6 since the 1.1.0 release because the manifest files were not bumped
  alongside `package.json`.

## [1.1.0] - 2026-07-29

### Added

- The event log now records the parsed HTTP response headers for every htmx request that runs over
  an XHR, and it captures `htmx:xhr:abort` events when a request is canceled.

### Changed

- Migrated the package manager and build toolchain from npm to bun. The build script now installs
  dependencies with `bun install --frozen-lockfile` and runs the lint, CSS, and format steps through
  `bun run`.
- Updated the development dependencies to current releases, including Tailwind CSS v4 and ESLint 10.

## [1.0.6] - 2024-10-22

### Added

- HX attributes in target element details, snapshot information, and error handling and reporting,
  with reduced console log output.

## [1.0.5] - 2024-10-11

### Changed

- Captured before and after request and response events, removed the activeTab permission, and
  reduced console log output.

## [1.0.4] - 2024-10-03

### Fixed

- Excessive extension permissions flagged in a Google review.

## [1.0.3] - 2024-10-02

### Changed

- Added a Firefox release and fixed an HTML sanitization issue raised by Firefox review.

## [1.0.0] - 2024-09-30

### Added

- Initial release with the core debugging features and the Chrome Web Store launch.
