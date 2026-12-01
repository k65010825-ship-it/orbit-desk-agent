# Independent mobile wiring check, 2026-11-16

Source `73727f8ea993a26ea081bb0f9bb7a43dbf06fc76`, #193 draft head at test time, including #185. This is not an integrated-main or physical-device result. Environment and independent dependency setup are described in `chrome-product-2026-11-16.md`: macOS arm64, Node 24.20.0, Chrome 157.0.8103.52, Playwright 1.62.1, synthetic fixtures and task-exclusive dependency directories. The three lockfiles match the independently installed checkout. Backend, Agent Runner and opt-in Web were built from this exact source; TypeScript and Vite builds passed, with the Vite chunk-size warning.

From `web`, `node node_modules/@playwright/test/cli.js test --config playwright.rakazo-independent.config.ts tests/e2e/mobile-inbox-product.spec.ts tests/e2e/thread-real-runtime.spec.ts tests/e2e/conversation-shell.spec.ts` produced **3 passed, 1 failed**. The passing tests cover authorized Dot/Group entry, retained search/selection through 390→768→1024→390 viewport changes, real Group invitation/revocation, account switches and reload, disconnect/reconnect, no automatic model submission, and the existing conversation shell. These are real isolated HTTP/SQLite paths with synthetic data. The two mobile inbox tests do not comprehensively assert browser console or failed HTTP; do not treat them as a complete UI gate.

The failed Child/Parent test timed out before browser interaction while waiting for its server readiness handshake. The test compares the announced `process.cwd()` string to the original temporary directory string. A separate macOS probe created a directory under `/var/folders/...` and showed the spawned child's `process.cwd()` as `/private/var/folders/...`; this mismatch explains the strict comparison, although the first handshake message itself was not captured. The first-run failure trace is retained under `/tmp/opendot-177-preserved/193-first/`.

With `TMPDIR` set to `fs.realpathSync(os.tmpdir())`, rerunning only `tests/e2e/thread-real-runtime.spec.ts` using the same config and source produced **1 passed** in 30.6 seconds. It exercises the real Node Durable parent/child projection and synthetic loopback model, including Child-to-Parent return, retained Parent draft/scroll, and its page error/console/API failure assertions. This is an environment-adjusted retry, not a replacement for the initial failure. Its private evidence is under `/tmp/opendot-177-preserved/193-thread-rerun/`. A first-run existing shell mobile keyboard screenshot has SHA-256 `71348f9d0462f1da5e814e0752927c65faea9159a0ae3e9bee22a5ff3277e1b4`.

Pending: merged combination SHA, diagnostics for unrelated UI flows, upstream same-state visual comparison, iOS/Android physical devices and PWA keyboard/safe area, real-provider conversations, and Computer/Live Flow. No actual model, external messaging or deployment was used.

## Additional browser diagnostics

A temporary copy of `mobile-inbox-product.spec.ts` added listeners to each tested page for `pageerror`, console errors, API responses >=400 and failed API requests. It exempted console/request failures while the test deliberately set the context offline; the explicit APIRequestContext 404 assertion after revocation is expected and is outside page response observation. `node node_modules/@playwright/test/cli.js test --config playwright.rakazo-independent.config.ts tests/e2e/rakazo-independent-inbox.spec.ts` returned **2 passed** in 19.2 seconds at the same SHA and Chrome environment. No observed online diagnostics were reported. The temporary instrumented copy is retained privately at `/tmp/opendot-177-preserved/rakazo-independent-inbox.spec.ts`, SHA-256 `ace2b42b28290ec7d28aef4bf56afaf00b15cbb90412332557aaf067b4204828`; it does not replace product tests, prove physical-device behavior, or cover unrelated flows.

## Rebased #193 head

At `81c70bd179c2fab7a2dfd82b361620fbe7557396`, the rebased #193 head at test time, all three lockfiles matched the task-exclusive installation. Backend, Agent Runner and opt-in Web were rebuilt from this exact SHA. With canonical `TMPDIR`, system Chrome and the same temporary config, the command selecting `rakazo-independent-inbox.spec.ts`, `thread-real-runtime.spec.ts`, and `conversation-shell.spec.ts` returned **4 passed** in 52.8 seconds. The instrumented inbox test is the same private fixture identified above and checks online page/console errors, API 4xx/5xx and failed API requests, with the documented intentional-offline exception. Evidence is under `/tmp/opendot-177-preserved/193-81c/`. This is the draft branch head, not a later merge SHA, and remains emulated-browser/synthetic-model evidence.

The coordinator reported a distinct #199 retention-projection ordering race involving delayed write reconciliation and a newer pending-work projection at the same retention revision. The sequential and lost-response checks in `helper-retention-2026-11-16.md` do not cover that race. Independent delayed-interleaving replay of the fix head is recorded in `helper-retention-2026-11-16.md`; the merged combination remains pending and no complete Helper lifecycle acceptance is claimed.

### Reproduce the inbox diagnostic fixture

At source `73727f8ea993a26ea081bb0f9bb7a43dbf06fc76` (also unchanged in the tested `81c70bd` inbox spec), the config and patch are not in that historical tree. Fetch the evidence branch and extract them from the fixed evidence commit before generating the fixture:

```sh
git fetch origin refs/pull/198/head
git show 969daee4356e940ea61ab514e9efd518acd7032e:web/tests/e2e/rakazo-independent.config.ts > web/tests/e2e/rakazo-independent.config.ts
git show 969daee4356e940ea61ab514e9efd518acd7032e:docs/verification/rakazo-177/mobile-inbox-diagnostics.patch > /tmp/mobile-inbox-diagnostics.patch
cp web/tests/e2e/mobile-inbox-product.spec.ts web/tests/e2e/rakazo-independent-inbox.spec.ts
git apply /tmp/mobile-inbox-diagnostics.patch
```

The generated file must hash to `ace2b42b28290ec7d28aef4bf56afaf00b15cbb90412332557aaf067b4204828`. Build the backend, Agent Runner and opt-in Web from that same checkout with independent lockfile dependencies, then from `web` run:

```sh
PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/absolute/path/to/chromium \
  node node_modules/@playwright/test/cli.js test \
  --config tests/e2e/rakazo-independent.config.ts rakazo-independent-inbox.spec.ts
```

The [minimal config](../../../web/tests/e2e/rakazo-independent.config.ts) uses one worker and no retries; set `RAKAZO_CHROMIUM_NO_SANDBOX=1` only for an isolated container that requires it. `RAKAZO_EVIDENCE_DIR` can select a private output directory. The additional diagnostic listeners and the intentional-offline exception are visible in the patch. Remove the generated test and extracted config after the run. The reported runs used an equivalent temporary config; this committed config is a reproduction aid and was verified with `--list` (2 tests), but was not itself used for the original run.
