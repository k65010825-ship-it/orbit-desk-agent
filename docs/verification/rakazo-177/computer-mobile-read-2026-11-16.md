# Mobile Computer read-only sheet — 2026-11-16

The cross-device panel opens a separate Computer status sheet for a known
private Session. It reads the versioned owner-only Session Computer projection;
it does not create or connect a device, grant authority, issue a command, or
implement viewing and control. Unsupported capability states remain visible
as unsupported. An empty response is distinguished from an unreadable or
invalid response; account and Session switches invalidate stale requests.

The Chromium fixture test uses synthetic API responses to cover 320, 360, 390,
430 and 768 CSS px, light/dark themes, nested Sheet return, valid and expired
authorization, invalid and denied responses, and delayed responses after
account or Session switches. These are browser emulations.

The product test runs an isolated OpenDot HTTP server and SQLite database.
It creates and starts a real private Session with one explicitly sent setup
message and a synthetic local provider, then checks the real unconfigured
Computer projection in the mobile sheet. Opening and refreshing the sheet
sends only GET requests, adds no device-command, capability-grant or Session
consent records, and generates no additional provider request. This does not
verify an actual connected device, active device grant, native picker, system
IME, physical mobile browser or installed PWA.

From an independent checkout, build the backend and Web, start Vite separately
for the fixture harness, and run:

```sh
npm run build
(cd web && VITE_RAKAZO_SHELL=true npm run build)
(cd web && npm run dev -- --host 127.0.0.1 --port 5288 --strictPort)
# In a second shell:
(cd web && PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/usr/bin/chromium \
  node node_modules/@playwright/test/cli.js test --config=playwright.computer-read.config.ts)
```

The config accepts `OPENDOT_VERIFY_BASE_URL` for a separately managed fixture
server. The product test has its own disposable HTTP server and SQLite store.

## Review status

A pre-freeze working-tree run passed 13/13 tests: 12 browser fixtures and one
real isolated HTTP/SQLite product test. The tested ComputerReadPanel source
blob was `1c1a9684a40b02236a2d46ca8c7bd8466be4ae68`; its fixture and product
test blobs were `a5bf6fc27f9aee09bde73bdba9d4dc24bf539131` and
`0f02ecc331291d83a33d136ee6c8c73cc38eb411`. This was not a committed head.

The draft subsequently changed the explanatory text, screenshot settings,
authorization-expiry timer, projection consistency checks and test assertions.
It also replaces the default Sheet close control with a 44×44 CSS px accessible
button; the fixture now checks its geometry and taps it to return to the parent
Sheet. That new close-control test has not yet been run.
The current draft head has not yet passed its exact-head browser and build
gates. One intermediate run had an expiry assertion failure and a browser crash
while the shared validator was under memory pressure. The expiry test was
adjusted to wait for the intended refresh response, and the timer now reschedules
long expirations; these changes still require an isolated rerun. Do not use the
earlier 13/13 as proof for the current head.
