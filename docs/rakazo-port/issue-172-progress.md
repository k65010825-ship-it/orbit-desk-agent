# Issue #172 progress (2026-11-16)

This checklist records implementation and acceptance separately. Local product tests use disposable synthetic accounts and data; they do not establish visual fidelity to the authenticated upstream application.

## Delivered on main

- [x] Shared shell slots and breakpoint (#180); opt-in desktop sidebar search and tablet collapse (#183).
- [x] Mobile inbox presentation (#185), authorized inbox integration, revocation clearing and child return (#193); opt-in mobile root entry (#205).
- [x] Composer image removal touch target (#196), desktop reading-column alignment (#203), private context panel (#207), and global group approval panel (#208).
- [x] Completed workflow and thinking details, with uncertain states kept visible (#204).
- [x] Mobile continuity read-only Computer status sheet (#246); B3 desktop ContextPanel `电脑状态` read-only Computer integration (`b3-desktop-computer.spec.ts`, branched from `c0c6c27`).

## Entry and PWA

- [ ] This change restores a protected destination after opt-in mobile login, or opens the inbox for direct login. Password-change and setup destinations retain precedence. Await merge and release verification.
- [ ] The manifest `start_url` is `./`, which resolves to the application root. Local browser tests emulate iOS standalone mode; physical iOS and Android installation, launch, login, deep links and resume remain unverified. Existing explicit `/chat` links and route restoration still require device acceptance.

## Remaining B acceptance

- [ ] Compare authenticated upstream Rakazo and OpenDot in matching states. Upstream login access and reference captures are pending; local OpenDot screenshots are fixtures, not proof of upstream visual fidelity.
- [ ] Complete the remaining responsive conversation, composer and approval acceptance matrix, including failure and recovery. Draft and keyboard work belongs to #173; coordinate with that work instead of duplicating it.
- [x] Full two-turn single-chat continuity passed in the dedicated Linux environment with real HTTP/SQLite, Chromium and synthetic inference (#200, tested commit `59bd30e`; merged as `c64a9bc`).
- [x] #191 dual-login continuity & Goal/GitHub-routine/Personal-Memory HTTP/SQLite fixture (`web/tests/e2e/product-session-continuity.spec.ts`): PR #259's 404 guards (`useDurableControl.ts`, `ChatView.tsx`, `ComputerApprovals.tsx`) hold cleanly (`collaboration-readiness-client.test.tsx` 12/12, `session-eligibility.test.ts` 2/2). Re-running `product-session-continuity.spec.ts` on `03d0a76` revealed the 90s timeout was caused by an undersized `test.setTimeout(90_000)` for a 5-restart multi-flow spec and 5s default `expect.poll` timeouts under parallel worker load (passing cleanly in 1.0m once headroom was increased); updated `test.setTimeout(180_000)` and 30s `expect.poll` budgets for Goal/runtime/model-spawn polls without relaxing assertions.
- [ ] Complete collaboration recovery and release acceptance. Existing child/stop checks used the real Node durable path with synthetic inference; they do not verify a real model or cloud service.
- [ ] Complete Computer integration and acceptance. Desktop ContextPanel (`电脑状态`) and mobile continuity (`ComputerReadSheet`) now render the server-authorized read-only projection (`/api/groups/:jid/sessions/:sessionId/computer`, verified at `1280×800`, `1440×900`, `1920×1080` light/dark against isolated HTTP/SQLite with zero model calls and zero 404s); viewer, remote control, managed Docker lifecycle, and live paired-device/model runs remain pending/unsupported.
- [ ] Verify a packaged Electron app and physical devices. On `codex/rakazo-172-electron-continuity`, hardened external-link credential checks and macOS `editMenu` shortcuts (`electron/src/main/index.ts`), unified `Cmd/Ctrl+B` to `SHELL_DESKTOP_MEDIA_QUERY` (`QuickBotDialog.tsx`, `AppLayout.tsx`), and added desktop protected deep-link & `/chat?group=...` restoration (`LoginPage.tsx`, `ChatPage.tsx`, `continuity.ts`). `node scripts/run-node-cli.mjs vitest run tests/electron-shell-contract.test.ts` (5/5), `npm run desktop:typecheck`, `npm run desktop:build`, `VITE_RAKAZO_SHELL=true npm run build:all`, and `b3-desktop-computer.spec.ts` (3/3 including `1024×700`/`1280×800`/`1440×900` resize, `Cmd/Ctrl+B`, and deep-link tests) passed. Workspace `node_modules/electron` lacks a downloaded binary (`path.txt` absent due to suppressed install script), while launching `electron/dist/main.cjs` against the compiled backend (`dist/index.js` + `web/dist`) using the isolated ad-hoc re-signed Electron 39.8.10 runtime (`/Users/helson/opendot-work/issue-172-electron-isolated`) succeeded in **normal sandbox mode** (no `--no-sandbox`/`--disable-gpu`) with isolated `userData`, verified preload bridge (`window.require === undefined`), `1024×700`/`1280×800`/`1440×900` zero-overflow resize (native macOS titlebar clearance), `Cmd+B` rail toggle, `?group=&agent=` deep-link resolution, and external popup/credential rejection; packaged `.dmg`/notarized distribution and physical iOS/Android devices remain pending.
