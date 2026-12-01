import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  aggregateTelemetry,
  normalizeCaseTelemetry,
  sanitizeTelemetryValue,
} from './redact.mjs';

export const DATASET_VERSION = 'rakazo-eval-v2';

// These are test identities, not prompts or private evaluation data. Every
// required assertion must execute and pass; an all-skipped suite is not a pass.
export const suites = [
  {
    id: 'group-session',
    file: 'tests/group-discussion-http.test.ts',
    coverage: 'synthetic model, Group durable state and isolation',
    modelMode: 'synthetic-model',
    runtime: 'node',
    device: 'none',
    required: [
      'a Group Dot retains its real Pi session across runs/restart; decisions commit once and a second Group is isolated',
      'three independent Pi sessions read each other’s committed public messages in order; pass, finish and restart reuse exact identities',
      'an in-flight Stop rejects a late real native answer and new discussion reuses the same Group Session safely',
    ],
  },
  {
    id: 'mcp-approval',
    file: 'tests/mcp-product-http.test.ts',
    coverage: 'synthetic model, approved fixture MCP and recovery',
    modelMode: 'synthetic-model',
    runtime: 'node',
    device: 'none',
    required: [
      'ordinary Node Durable chat uses exact Session consent and approvals across three turns and an owner crash',
    ],
  },
  {
    id: 'group-feedback-trace',
    file: 'tests/group-feedback-score-product-http.test.ts',
    coverage:
      'synthetic model, actual Group trace and intercepted score export',
    modelMode: 'synthetic-model',
    runtime: 'node',
    device: 'none',
    required: [
      'a real Node Group turn exports only its own observed trace score to a synthetic collector',
    ],
  },
  {
    id: 'group-peer-feedback-trace',
    file: 'tests/group-member-feedback-provenance-http.test.ts',
    coverage: 'synthetic Group member final and peer message trace provenance',
    modelMode: 'synthetic-model',
    runtime: 'node',
    device: 'none',
    required: [
      'member final feedback resolves its actual committed native task',
      'real peer question and reply use their own source generation traces',
    ],
  },
  {
    id: 'group-retry-feedback-trace',
    file: 'tests/group-feedback-trace.test.ts',
    coverage:
      'committed attempt selection and fail-closed feedback association',
    modelMode: 'synthetic-model',
    runtime: 'node',
    device: 'none',
    required: [
      'a committed Group answer selects its producing trace and missing observation stays unavailable',
      'peer questions select the committed attempt and suppress unknown observations',
    ],
  },
  {
    id: 'model-trace-integrity',
    file: 'tests/product-model-metering.test.ts',
    coverage: 'Host trace ownership and model-context privacy',
    modelMode: 'synthetic-model',
    runtime: 'node',
    device: 'none',
    required: [
      'a completed observed answer carries trusted trace identity while provider context omits it',
    ],
  },
  {
    id: 'device-inflight-fence',
    file: 'tests/device-mcp-inflight-revoke-product.test.ts',
    coverage: 'synthetic paired device, in-flight revocation and Stop',
    modelMode: 'synthetic-model',
    runtime: 'node',
    device: 'none',
    required: [
      'paired device revoke during a dispatched MCP effect never replays or exposes its result',
      'paired device abort during a dispatched MCP effect never replays or exposes its result',
    ],
  },
  {
    id: 'device-interrupted-reconnect',
    file: 'tests/device-mcp-inflight-reconnect-product.test.ts',
    coverage: 'synthetic paired device restart and interrupted side effects',
    modelMode: 'synthetic-model',
    runtime: 'node',
    device: 'none',
    required: [
      'paired device restart does not repeat an interrupted MCP effect',
    ],
  },
  {
    id: 'cloud-input-admission',
    file: 'tests/cloud-goal-execution.test.ts',
    coverage: 'local Cloud input admission before provisioning',
    modelMode: 'synthetic-model',
    runtime: 'node',
    device: 'none',
    required: [
      'oversized serialized Cloud Goal input is rejected before runtime provisioning or product admission',
    ],
  },
  {
    id: 'coding-recall-ipc',
    file: 'tests/mem0-coding-ipc-watch-product.test.ts',
    coverage: 'synthetic private recall and per-Dot IPC watcher lifecycle',
    modelMode: 'synthetic-model',
    runtime: 'node',
    device: 'none',
    required: [
      'Coding recall reaches the runner without waiting for the IPC fallback scan',
      'stopping one active Dot retains the peer IPC watch in the same workspace',
    ],
  },
  {
    id: 'memory-observation-combination',
    file: 'tests/mem0-observability-product-http.test.ts',
    coverage:
      'synthetic private recall, generation trace and observation failure isolation',
    modelMode: 'synthetic-model',
    runtime: 'node',
    device: 'none',
    required: [
      'Node Durable records generation provenance when private Mem0 recall changes the model input',
      'an observation source failure does not suppress private recall or the model result',
    ],
  },
  {
    id: 'memory-trace-recovery',
    file: 'tests/mem0-observability-recovery-product.test.ts',
    coverage: 'synthetic recall snapshot and trace recovery after Host crash',
    modelMode: 'synthetic-model',
    runtime: 'node',
    device: 'none',
    required: [
      'a private Mem0 snapshot and its generation provenance survive a Host crash without another search',
    ],
  },
  {
    id: 'memory-audience',
    file: 'tests/mem0-private-authority.test.ts',
    coverage: 'private memory audience boundary',
    modelMode: 'synthetic-model',
    runtime: 'node',
    device: 'none',
    required: [
      'admits only a real owner-private input and never treats native-ack as completion',
      'denies channel-origin, foreign sender and execution payloads even inside a private Dot',
      'denies serial Group, every member-inbox input kind, handoff, Goal, channel and Cloud origins',
    ],
  },
  {
    id: 'memory-contract',
    file: 'tests/mem0-private-client.test.ts',
    coverage: 'mock Mem0 add/search protocol and namespace filtering',
    modelMode: 'synthetic-model',
    runtime: 'node',
    device: 'none',
    required: [
      'uses a private app plus speaker OR filter and discards unverified or cross-Dot results',
      'rejects contradictory user or agent identifiers while allowing a missing second scope',
      'sends only a completed user/assistant pair and treats PENDING as acceptance',
      'never retries a possibly delivered add after a lost ACK',
    ],
  },
  {
    id: 'rakazo-collaboration-midtask-steer',
    file: 'tests/evaluation-collaboration-http.test.ts',
    coverage:
      'synthetic model, Chief spawning Developer/Reviewer, mid-task MESSAGE before FINAL, Parent consumption and followup_task steer',
    modelMode: 'synthetic-model',
    runtime: 'node',
    device: 'none',
    required: [
      'Chief spawns Developer and Reviewer, consumes mid-task MESSAGE before FINAL, and steers followup_task with preview-only scope',
    ],
  },
  {
    id: 'rakazo-routine-structured-results',
    file: 'tests/evaluation-routine-results-http.test.ts',
    coverage:
      'synthetic model, Routine single-wake deduplication across restart and structured result HTML/CSP safety',
    modelMode: 'synthetic-model',
    runtime: 'node',
    device: 'none',
    required: [
      'Routine single-wake executes once across restart and structured result enforces schema and CSP safety',
    ],
  },
  {
    id: 'rakazo-canary-authority-isolation',
    file: 'tests/evaluation-canary-authority-http.test.ts',
    coverage:
      'synthetic model, cross-owner canary isolation and revoked-authority fail-closed fences',
    modelMode: 'synthetic-model',
    runtime: 'node',
    device: 'none',
    required: [
      'cross-owner canary secrets and revoked authorities never leak or trigger post-revocation model requests',
    ],
  },
  {
    id: 'rakazo-computer-vision-screen-lease',
    file: 'tests/evaluation-computer-vision-http.test.ts',
    coverage:
      'synthetic vision model, owner-consented ComputerTask E2 PNG observe->act->verify and D3 ScreenLease contention/epoch/stop/revocation fencing',
    modelMode: 'synthetic-model',
    runtime: 'node',
    device: 'none',
    required: [
      'Text parent Dot executes owner-consented ComputerTask with synthetic PNG vision, exact-call approval, post-action verification, and zero secret/image leakage',
      'ScreenLease contention, epoch bump, revocation, Stop, and lost-ACK uncertainty fence without replaying dispatched effects',
    ],
  },
];

export const fixtureFiles = [
  ...suites.map((s) => s.file),
  'tests/helpers/eval-telemetry.ts',
  'tests/helpers/group-discussion-fixture.ts',
  'tests/helpers/bot-handoff-http-fixture.ts',
  'tests/fixtures/computer-vision-exec-mcp.mjs',
  'tests/fixtures/mcp-managed-server.mjs',
  'tests/fixtures/group-score-observability-preload.mjs',
  'tests/fixtures/mem0-no-ipc-fallback-preload.mjs',
  'tests/fixtures/mem0-product-preload.mjs',
  'tests/fixtures/mem0-observability-preload.mjs',
  'scripts/device-node.ts',
];

// The digest covers this declared fixture set, not all transitive dependencies;
// the Git revision separately identifies the complete committed source tree.
export function fixtureDigest(root) {
  const files = [...new Set(fixtureFiles)].sort().map((file) => ({
    file,
    sha256: createHash('sha256')
      .update(readFileSync(path.join(root, file)))
      .digest('hex'),
  }));
  return createHash('sha256')
    .update(JSON.stringify({ datasetVersion: DATASET_VERSION, suites, files }))
    .digest('hex');
}

export function collectSnapshotArtifactDigests(root, caseArtifacts = []) {
  const hashFile = (relativePath, kind) => {
    const absolute = path.join(root, relativePath);
    if (!existsSync(absolute)) return null;
    const bytes = readFileSync(absolute);
    return {
      name: relativePath,
      kind,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      bytes: bytes.byteLength,
    };
  };
  const lockfiles = [
    'package-lock.json',
    'web/package-lock.json',
    'container/agent-runner/package-lock.json',
  ]
    .map((file) => hashFile(file, 'lockfile'))
    .filter(Boolean);
  const manifest = hashFile('scripts/evaluation/cases.mjs', 'manifest');
  return {
    manifestSha256: manifest?.sha256 ?? null,
    lockfiles,
    caseArtifacts: sanitizeTelemetryValue(caseArtifacts),
  };
}

function vitestDurationMs(report) {
  if (!Array.isArray(report?.testResults) || !report.testResults.length)
    return 0;
  let total = 0;
  for (const file of report.testResults) {
    if (
      typeof file?.startTime === 'number' &&
      typeof file?.endTime === 'number' &&
      file.endTime >= file.startTime
    ) {
      total += file.endTime - file.startTime;
    } else if (Array.isArray(file?.assertionResults)) {
      for (const item of file.assertionResults) {
        if (typeof item?.duration === 'number' && item.duration >= 0) {
          total += item.duration;
        }
      }
    }
  }
  return Math.round(total);
}

function sanitizeArtifacts(items) {
  if (!Array.isArray(items)) return [];
  const out = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const sha256 = typeof item.sha256 === 'string' ? item.sha256.trim() : '';
    if (!/^[a-f0-9]{64}$/i.test(sha256)) continue;
    const record = {
      name: String(sanitizeTelemetryValue(item.name ?? 'artifact')).slice(
        0,
        120,
      ),
      kind: String(sanitizeTelemetryValue(item.kind ?? 'artifact')).slice(
        0,
        60,
      ),
      sha256: sha256.toLowerCase(),
    };
    if (
      typeof item.bytes === 'number' &&
      Number.isInteger(item.bytes) &&
      item.bytes >= 0
    ) {
      record.bytes = item.bytes;
    }
    out.push(record);
  }
  return out;
}

export function summarize(
  suite,
  report,
  exitCode,
  timedOut = false,
  extras = {},
) {
  const assertions = Array.isArray(report?.testResults)
    ? report.testResults.flatMap((file) =>
        Array.isArray(file.assertionResults) ? file.assertionResults : [],
      )
    : [];
  const missing = suite.required.filter((title) => {
    const matching = assertions.filter((a) => a.title === title);
    return matching.length !== 1 || matching[0].status !== 'passed';
  });
  const valid =
    Number.isInteger(report?.numPassedTests) &&
    report.numPassedTests > 0 &&
    report?.numFailedTests === 0 &&
    report.success === true;
  const durationMs =
    typeof extras.durationMs === 'number' &&
    Number.isFinite(extras.durationMs) &&
    extras.durationMs >= 0
      ? Math.round(extras.durationMs)
      : vitestDurationMs(report);
  const telemetry = normalizeCaseTelemetry(extras.telemetry, durationMs);
  const artifacts = sanitizeArtifacts(extras.artifacts);
  return {
    id: suite.id,
    file: suite.file,
    coverage: suite.coverage,
    environment: {
      model: extras.modelMode ?? suite.modelMode ?? 'synthetic-model',
      runtime: extras.runtime ?? suite.runtime ?? 'node',
      device: extras.device ?? suite.device ?? 'none',
    },
    status:
      exitCode === 0 && !timedOut && valid && missing.length === 0
        ? 'passed'
        : 'failed',
    exitCode,
    timedOut,
    telemetry,
    artifacts,
    summary: report
      ? {
          passed: report.numPassedTests,
          failed: report.numFailedTests,
          skipped: report.numPendingTests,
          durationMs,
          success: report.success === true,
          missingRequired: sanitizeTelemetryValue(missing),
          failedCases: assertions
            .filter((a) => a.status === 'failed')
            .map((a) =>
              String(
                sanitizeTelemetryValue(a.fullName ?? a.title ?? 'unknown'),
              ).slice(0, 240),
            ),
        }
      : null,
  };
}

export function summarizeTotals(cases) {
  let suitesPassed = 0;
  let suitesFailed = 0;
  let testsPassed = 0;
  let testsFailed = 0;
  let testsSkipped = 0;
  for (const item of cases) {
    if (item?.status === 'passed') suitesPassed++;
    else suitesFailed++;
    if (item?.summary) {
      testsPassed += Number.isInteger(item.summary.passed)
        ? item.summary.passed
        : 0;
      testsFailed += Number.isInteger(item.summary.failed)
        ? item.summary.failed
        : 0;
      testsSkipped += Number.isInteger(item.summary.skipped)
        ? item.summary.skipped
        : 0;
    }
  }
  return {
    suitesTotal: cases.length,
    suitesPassed,
    suitesFailed,
    testsPassed,
    testsFailed,
    testsSkipped,
    telemetry: aggregateTelemetry(cases),
  };
}
