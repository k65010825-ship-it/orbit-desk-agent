# Composer product boundaries — 2026-11-16

The test in `web/tests/e2e/composer-draft-boundaries-http.spec.ts` exercises
OpenDot's built product at main `4354da84f78e91bd9dd9535f5b0359d8d004c3ec`
using disposable local HTTP, SQLite, accounts and workspaces. It runs the
three cases at both 390×844 touch emulation and 1280×800 desktop:

- A committed Group message whose localStorage cleanup fails is shown as
  uncertain after refresh; the user can clear the marker and no second message
  is sent. The test injects a browser storage exception.
- A direct message is committed by the actual server while its HTTP response
  is delayed; an edit made before the acknowledgement remains after the
  acknowledgement and reload. The persisted message is verified once through
  the real API. Response delay is injected in the browser test.
- A member is invited, opens an authorized Group and submits a draft; before
  the request is forwarded to the server, the owner disables membership. The
  server returns 404 and the message is not persisted. Reload hides the Group
  composer. The request delay is test instrumentation; the invitation,
  revocation and authorization check are actual product operations.

Build the backend and Web in an isolated checkout, then run:

```sh
npm run build
(cd web && VITE_RAKAZO_SHELL=true npm run build)
(cd web && PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/usr/bin/chromium \
  node node_modules/@playwright/test/cli.js test --config=playwright.draft-boundaries.config.ts)
```

The fixture uses a synthetic local model provider; it is not evidence for an
external provider. Browser emulation does not establish physical-device,
native file-picker, operating-system IME or installed-PWA behavior. The
browser observation attachments record page exceptions, console errors,
failed requests and HTTP error statuses; injected failures and the 404 are
expected and must be interpreted with each test's scenario.
