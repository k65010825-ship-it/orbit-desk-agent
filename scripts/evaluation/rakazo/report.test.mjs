import { test } from 'node:test';
import assert from 'node:assert/strict';
import { render } from './report.mjs';

const sha = 'a'.repeat(40);
const digest = 'b'.repeat(64);
const report = {
  format: 'opendot-isolated-regression-v2',
  datasetVersion: 'rakazo-eval-v2',
  revision: sha,
  datasetDigest: digest,
  environment: {
    model: 'synthetic-model',
    runtime: 'node',
    device: 'chromium',
    nodeVersion: 'v22.19.0',
    platform: 'darwin',
    arch: 'arm64',
  },
  totals: {
    suitesTotal: 1,
    suitesPassed: 0,
    suitesFailed: 1,
    testsPassed: 1,
    testsFailed: 1,
    testsSkipped: 2,
  },
  telemetry: {
    durationMs: 2450,
    modelRequests: 3,
    tokens: { input: 300, output: 120, total: 420 },
    estimatedCostUsd: 0.0012,
    costSource: 'synthetic-fixture',
    redacted: true,
  },
  artifactDigests: {
    manifestSha256: 'c'.repeat(64),
    lockfiles: [
      {
        name: 'package-lock.json',
        kind: 'lockfile',
        sha256: 'd'.repeat(64),
        bytes: 1024,
      },
    ],
    caseArtifacts: [],
  },
  cases: [
    {
      id: '<script>',
      coverage:
        'fixture sk-secret12345678901234 oc_sk_abcdef123456 Bearer topsecret999 data:image/png;base64,AAAA',
      status: 'failed',
      environment: {
        model: 'synthetic-model',
        runtime: 'node',
        device: 'chromium',
      },
      telemetry: {
        durationMs: 2450,
        modelRequests: 3,
        tokens: { input: 300, output: 120, total: 420 },
        estimatedCostUsd: 0.0012,
        costSource: 'synthetic-fixture',
      },
      artifacts: [
        {
          name: 'vitest-report',
          kind: 'vitest-report',
          sha256: 'e'.repeat(64),
        },
      ],
      summary: {
        passed: 1,
        failed: 1,
        skipped: 2,
        missingRequired: ['missing'],
        failedCases: ['failed miniclaw_session=abc123token'],
      },
    },
  ],
};

test('renders failures, escapes untrusted metadata, and redacts secrets and raw screenshots', () => {
  const html = render(report, sha, { reportJsonSha256: 'f'.repeat(64) });
  assert.match(html, /&lt;script&gt;/);
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /Content-Security-Policy/);
  assert.match(html, /script-src &#39;none&#39;|script-src 'none'/);
  assert.match(html, /failed/);
  assert.match(html, /missing/);
  assert.match(html, /rakazo-eval-v2/);
  assert.match(html, /<code>model=synthetic-model<\/code>/);
  assert.match(html, /<code>runtime=node<\/code>/);
  assert.match(html, /<code>device=chromium<\/code>/);
  assert.match(html, /300 \/ 120 \/ 420/);
  assert.match(html, /\$0\.001200/);
  assert.match(html, new RegExp('f'.repeat(64)));
  assert.match(html, new RegExp('c'.repeat(64)));
  assert.doesNotMatch(html, /sk-secret12345678901234/);
  assert.doesNotMatch(html, /oc_sk_abcdef123456/);
  assert.doesNotMatch(html, /topsecret999/);
  assert.doesNotMatch(html, /abc123token/);
  assert.doesNotMatch(html, /data:image\/png;base64/);
});

test('accepts container regression format', () => {
  const html = render(
    { ...report, format: 'opendot-container-regression-v2' },
    sha,
  );
  assert.match(html, /opendot-container-regression-v2/);
});

test('rejects stale, incomplete and unrecognized evidence', () => {
  assert.throws(() => render(report, 'b'.repeat(40)));
  assert.throws(() => render({ ...report, cases: [] }, sha));
  assert.throws(() =>
    render(
      { ...report, cases: [{ ...report.cases[0], status: 'skipped' }] },
      sha,
    ),
  );
  assert.throws(() => render({ ...report, datasetDigest: 'unknown' }, sha));
  assert.throws(() => render({ ...report, format: 'unknown-format' }, sha));
});
