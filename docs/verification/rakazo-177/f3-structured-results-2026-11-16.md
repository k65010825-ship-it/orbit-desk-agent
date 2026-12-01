# F3 structured results and notifications: independent candidate validation

Date: 2026-11-16. Candidate: `741ccf91b9431255ea5116a53a7e7c92a0214292` (PR #247). Schema v120 producer: `97949c5388` (PR #242). This records an isolated candidate check, not a decision to merge or deploy it.

## Results

- Root typecheck and build, Web and E2E TypeScript checks, and opt-in Rakazo Web build passed. Normal Vitest with compiled product global setup: `structured-results`, `routes-structured-results`, `important-notifications`, `goal-durable-store`, `schema-v119-routines`, and `db-upgrade-safety`: 6 files, 22 tests passed, one worker.
- Compiled product HTTP plus Chromium, one combined test passed in 10.9 s. It exercised desktop 1440×900 and phone 390×844: initial write, same-request replay, conflicting request, second revision, old revision, refresh, chart and attachment rendering, literal script remaining inert, and two same-kind approval notices with distinct IDs and an actual approval-link navigation. Owner attachment returned 200 with sandbox CSP; a different logged-in user received 404 for result and attachment. A synthetic change of workspace owner caused result/attachment 404 and, after a fresh click, the already-open browser cleared the old result and displayed its access error. No 403 was observed or claimed.
- The server and SQLite were real local processes; provider, content, users and approvals were synthetic. The provider received zero model requests. The fixture creates the session with compiled `provisionAutomaticGoal` and commits artifacts through the approval and artifact stores. To make the existing Goal details UI show a receipt, it seeds the synthetic run's `goal_execution_contexts.evidence` row directly. It is not a model-generated Goal run or evidence of a real device, external message, or real provider.
- Actual v120-to-v121 migration passed across two compiled source revisions. The v120 process created an encrypted Home checkpoint, a Goal, a scheduled task and a Routine confirmation-store receipt; the v121 process opened the same data and verified decrypted Home content, identical receipt and checkpoint records, task timezone, SQLite integrity and foreign keys. The generated v120 backup independently passed integrity and contained the exact pre-upgrade receipt and encrypted checkpoint records. The Routine confirmation uses synthetic authorization/preview callbacks against the compiled store; this is migration preservation, not a complete HTTP Routine confirmation test. After hardening the replay fixture, a fresh guarded seed and verify also passed; caller-selected seed paths, unmarked directories and repeated verification were rejected. Inherited external backup-directory settings were overridden by a path inside the private run; a replay with an external sentinel confirmed that directory was unchanged.

## Failed attempts and interpretation

The first browser fixture used a nonexistent provider and fake configuration fingerprint. Startup recovery correctly blocked that synthetic Session; approval access then returned 404 and the initial result PUT returned 409 (`Result update unavailable or conflict`). It did not establish a product defect. The corrected fixture uses `provisionAutomaticGoal` with the configured local synthetic provider and lets normal restart recovery validate it; no database update to the runtime state was used. The first diagnostic trace is locally retained under `/tmp/opendot-247-product-diagnostic-host`.

An intermediate browser run then failed to locate notifications while the Goal detail dialog made the background inaccessible. Opening the notifications view before the dialog corrected the test navigation; its trace is locally retained under `/tmp/opendot-247-product-provision-host`. The final test retained the assertions and added actual link navigation and revocation checks.

## Reproduction notes

The scripts in `f3-fixture/` are disposable verification fixtures, not product code. They assume `/work/opendot` is a Linux checkout with lockfile-matched dependencies and compiled `dist` at the specified revision, Node 24, Chromium, and the repository's independent Playwright configuration. The test copies are deliberately separate from the product test suite.

1. On candidate `741ccf91...`, compile root and opt-in Web. Copy `f3-fixture/seed.mjs` to `/tmp/opendot-247-seed.mjs` and `f3-fixture/product.spec.ts` to `web/tests/e2e/rakazo-f3-product.spec.ts`. From `web`, run `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/usr/bin/chromium RAKAZO_CHROMIUM_NO_SANDBOX=1 RAKAZO_EVIDENCE_DIR=/tmp/opendot-247-product-final npx playwright test --config tests/e2e/rakazo-independent.config.ts tests/e2e/rakazo-f3-product.spec.ts --workers=1`.
2. For migration, copy `f3-fixture/migration.mjs` to `/tmp/opendot-247-migration.mjs`. In a disposable `/work/opendot` checkout with matching installed dependencies, run the following steps serially. The script checks exact source commits and tracked-file cleanliness before importing product code; the explicit builds are required because the script cannot attest that `dist` was built from the checked-out source. Untracked files and the installed dependencies are not attested by the Git checks.

   ```sh
   git -C /work/opendot checkout --detach 97949c5388350a7456f6d368b37d20960d60b014
   git -C /work/opendot diff --exit-code
   git -C /work/opendot diff --cached --exit-code
   (cd /work/opendot && npm run build)
   MINICLAW_PERSONAL_GOALS=true node /tmp/opendot-247-migration.mjs seed
   # Copy the printed private run directory for the verify command below.
   git -C /work/opendot checkout --detach 741ccf91b9431255ea5116a53a7e7c92a0214292
   git -C /work/opendot diff --exit-code
   git -C /work/opendot diff --cached --exit-code
   (cd /work/opendot && npm run build)
   MINICLAW_PERSONAL_GOALS=true node /tmp/opendot-247-migration.mjs verify /tmp/opendot-f3-migration-REPLACE_WITH_PRINTED_SUFFIX
   ```

   Seed creates a new private temporary directory and refuses a caller-supplied location. Before loading product code, both phases override any inherited `MINICLAW_MIGRATION_BACKUP_DIR` with a path inside that run. Verify requires the private completed-seed marker and refuses reuse before opening the database. The script checks versions, decrypted payload, rows, backup, integrity and foreign keys. Run it only in the disposable environment described above.

The browser fixture intentionally changes ownership only inside its disposable database. Preserve the original failure evidence when comparing future runs. These checks do not authorize merging the candidate.
