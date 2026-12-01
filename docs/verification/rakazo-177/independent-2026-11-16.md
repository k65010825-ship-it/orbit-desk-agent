# Independent fixture and UI checks, 2026-11-16

These are intermediate checks for #177, not release or epic acceptance. Each result applies only to the exact source SHA shown. The test environment was an isolated Linux aarch64 container, Node 24.22.1 and Playwright 1.62.1. The checkout directories were separate, but the copied dependency roots were later found to be symlinks to shared `/workspace` dependencies. These runs therefore do not meet the independent-dependency requirement. No user data or real provider credentials were used. Chromium phone sizes are emulation, not physical devices.

## Existing fixture runner

Source `ca074ec71db48c0cb46cdfea28bfe1e2c3a50e53` (G1 before its squash merge); fixture digest `bc9f56b8d2f224a2cb6f0e4e584dbb4f50032ed3617d406fde1fe2611f4b692e`. `node scripts/evaluation/run-isolated-regression.mjs /tmp/rakazo-177-ca074ec-report.json` exited 0: 14/14 cases passed, zero skips and no missing required assertions. The runner used its committed archive, built backend and Agent Runner, isolated HOME, actual Node product paths and a synthetic loopback model. Its host mode does not enforce an external network sandbox. It does not establish real model, device, Mem0 service, Langfuse service or Cloud acceptance. The G1 HTML renderer read this report with the exact SHA and succeeded; raw JSON and HTML remain in the private container `/tmp` and are not repository artifacts.

The macOS worktree attempt at `npm ci --no-audit --no-fund` failed during `better-sqlite3` installation: its JavaScript command was interpreted as shell. The successful run above was a separate Linux checkout; it is not evidence that the macOS install passed.

## #171 contract head

Source `7195c2f70c71b0d35caa6c0e365b16c857121414` (PR #180 head at test time). `npm test -- --run tests/rakazo-shell-contracts.test.ts`: 4 passed. `npm run build` and `VITE_RAKAZO_SHELL=true npm run build:web`: passed; Web build emitted chunk-size warnings. The icon generator reformatted the generated web manifest without changing its values.

`cd web && npx playwright test tests/e2e/conversation-shell.spec.ts --project=chromium-mobile`: first run passed the desktop iteration but failed at the five-second initial navigation assertion in the mobile iteration: expected `/chat/main?bot=<fixture-id>`, observed `/bots`. The backend was built with `npm run build` in the same `7195c2f` checkout before this test. The trace records successful auth and initial profile requests, then an incomplete profile request; it does not identify why navigation stalled. Failure trace and screenshot were retained in private container path `/tmp/rakazo-171-first-failure`. A second run, after the other checks ended, passed (1 test, 9.8s). Both outcomes are reported; the cause of the first timeout is unproven and the single retry does not establish stability. This existing test uses real isolated HTTP/SQLite, generated fixture data and desktop 1440×900 plus emulated mobile 390×844; it checks navigation, composer geometry, simulated keyboard, reconnect and no model requests. It is not a real-device or real-model result.

## #172 in-flight head

Source `198bc949ed4a8765fc5d059913a680f4bb52e31c` (branch head observed during this run; not the eventual merged SHA). `npm run build`, `VITE_RAKAZO_SHELL=true npm run build:web`, then `cd web && npx playwright test --config playwright.rakazo.config.ts`: passed, 1 test in 26.0s. This uses real isolated HTTP/SQLite with synthetic data and no model. At 1280×800, 1440×900, 1920×1080, light and dark, the test checks authorized navigation, search/clear, rail collapse, dock geometry and no API POST/model request during observation. It emitted 12 screenshots in the private container `/tmp/rakazo-172-after`; for example 1440 light expanded SHA-256 `a62ff149f6bc380385b642394f855451c7578d925fe696d516f8954e9b4dffce` and dark expanded `e2aa40868053554acaeaaebe381b6073faf1b99d958277d8a4d30baa4d4a9aa0`. These screenshots show the OpenDot fixture only. No matching upstream running-page reference was available, so they do not pass visual fidelity or the full desktop matrix.

## Outstanding

#171 upstream authenticated state captures remain pending. #173 had no published branch at inspection; its mobile behavior is not validated here. #174/#175 Computer replay, real device control, #176 lifecycle/Routine cases, integrated SHA regression, authorized repeated real-model runs, cost and Live Flow remain pending. iOS/Android physical devices, Electron and PWA are not validated by these Chromium runs. No deployment, external messaging or paid model call was made.

## #174 read projection head

Source `8ccd3395c1ac9321d41ab127b099d41c3d8d4574` (PR #181 head at test time). In the same shared-dependency environment, `npm run build` passed and `npm test -- --run tests/computer-resource-projection.test.ts tests/device-mcp-product-http.test.ts tests/device-mcp-inflight-revoke-product.test.ts tests/device-mcp-inflight-reconnect-product.test.ts` passed 8 tests across 4 files. The projection tests mock dependencies; the other tests exercise existing product paths, not a product-integrated projection. Re-run with independent dependencies is pending.

#180 head `cb9a8ef9c754ee905941c504af98bece3ecbe40d` was checked out for independent revalidation, but the container filesystem filled during copying dependencies; the incomplete copy was removed. No build or browser result is claimed for that head. A read-only scan of all 17 changed Git blobs at this SHA found valid UTF-8 with no TSD header or NUL in text and valid PNG signatures for the five images; this checks object integrity only.
