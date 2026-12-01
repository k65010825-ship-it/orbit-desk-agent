# Isolated fixture evaluation

The local and container runners use `cases.mjs` as the versioned fixture manifest (`DATASET_VERSION = 'rakazo-eval-v2'`).
Each case reports success only if Vitest exited successfully, at least one test
passed, and every named critical assertion appeared exactly once with `passed`
status. A missing, skipped, duplicated, failed or unparseable critical result is
failure. Other skips remain visible in the result; they are not counted as passes.

Report format v2 hashes the manifest, dataset version, and declared fixture files,
and records snapshot lockfile and per-suite report/artifact SHA-256 digests.
This digest does not include every transitive dependency or model configuration:
use the recorded Git revision and lockfiles for the complete code identity. The
host runner refuses to use a manifest that differs from its committed snapshot.
The container runner computes its digest inside the archived build and runs with
Docker network disabled; the local runner does not enforce a network sandbox.
Both use synthetic fixtures (`synthetic-model`) and do not validate live models,
Mem0, devices, Langfuse or deployed Cloudflare.

The host runner supports generating both the mode-0600 JSON report and a
CSP-safe, redacted HTML report (`--html /absolute/path/to/report.html`), as well
as an explicit partial subset (`--suites id1,id2`, marked `partialRun: true`).
All telemetry (duration, model requests, token counts, cost) and diagnostic
strings are sanitized by `redact.mjs` so secrets, memory plaintext, and raw
screenshots are never emitted.

The local runner builds the archived backend and Agent Runner before executing
cases. If either build fails, no fixture is reported as a pass. Coding IPC and crash
recovery cases use synthetic data and do not replace real-provider acceptance.
