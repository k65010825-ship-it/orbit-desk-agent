# Independent ComputerTask pending-intent Stop gate — 2026-11-16

- PR #215 source: `2077134c78550c8a610459333eb4714e66b2ea62` (head rechecked after the run); base `def204a2c04d6a8a1eaa5e70ae9219360618e92f`. This is a candidate result, not a claim that the PR is merged.
- Dedicated Linux validator: Debian bookworm arm64, Node 24.22.3, physical lockfile-matched dependencies. Commands ran from the exact detached source, with `NODE_OPTIONS=--max-old-space-size=2560` and core dumps disabled.
- `npm run typecheck`: passed, including `typecheck:personal-agent`.
- `npm run build`: passed.
- `npx vitest run tests/computer-task-intent-stop-http.test.ts --maxWorkers=1 --no-file-parallelism`: 1 file, 1 test passed; 74.20 s total, 7.28 s in the test. The HTTP fixture starts the compiled `dist/index.js`, with real loopback Product HTTP and SQLite and a synthetic model. It covers unauthenticated and cross-user denial, wrong session, Child as root, invalid body, eight concurrent duplicate requests, Stop of a blocked runtime, and retry after process restart. The pending intent and Child edge are seeded fixtures. No external provider or device is called.
- A separate build and Chromium were briefly active in the same container during the first typecheck. The validator paused its TypeScript process until the other build ended and then resumed; all commands above completed successfully. No other process was changed.
- Scope is `pending_intent`: this does not establish ComputerTask admission, consent, native task cancellation, lease fencing, device effects, or recovery of an executing task.
