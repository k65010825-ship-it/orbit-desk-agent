// Runs inside a disposable Docker network namespace; never consumes host env.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import {
  collectSnapshotArtifactDigests,
  DATASET_VERSION,
  fixtureDigest,
  suites,
  summarize,
  summarizeTotals,
} from './cases.mjs';

mkdirSync(process.env.HOME, { recursive: true, mode: 0o700 });
mkdirSync(process.env.TMPDIR, { recursive: true, mode: 0o700 });
const cases = [];
const allCaseArtifacts = [];
for (const suite of suites) {
  const reportFile = `/tmp/${suite.id}-report.json`;
  const telemetryFile = `/tmp/${suite.id}-telemetry.json`;
  const startedAt = Date.now();
  const result = spawnSync(
    process.execPath,
    [
      'scripts/run-node-cli.mjs',
      'vitest',
      'run',
      suite.file,
      '--reporter=json',
      `--outputFile=${reportFile}`,
    ],
    {
      cwd: '/work',
      encoding: 'utf8',
      timeout: 360_000,
      maxBuffer: 4 * 1024 * 1024,
      env: {
        PATH: '/usr/local/bin:/usr/bin:/bin',
        HOME: process.env.HOME,
        TMPDIR: process.env.TMPDIR,
        TZ: 'UTC',
        CI: '1',
        NODE_ENV: 'test',
        OPENDOT_EVAL_TELEMETRY_FILE: telemetryFile,
      },
    },
  );
  const durationMs = Date.now() - startedAt;
  let report = null;
  const suiteArtifacts = [];
  try {
    const rawReport = readFileSync(reportFile);
    report = JSON.parse(rawReport.toString('utf8'));
    suiteArtifacts.push({
      name: `${suite.id}.vitest.json`,
      kind: 'vitest-report',
      sha256: createHash('sha256').update(rawReport).digest('hex'),
      bytes: rawReport.byteLength,
    });
  } catch {
    /* No output or timeout is never a pass. */
  }
  let sidecarTelemetry = null;
  try {
    sidecarTelemetry = JSON.parse(readFileSync(telemetryFile, 'utf8'));
    if (Array.isArray(sidecarTelemetry?.artifacts)) {
      for (const artifact of sidecarTelemetry.artifacts) {
        suiteArtifacts.push(artifact);
      }
    }
  } catch {
    /* Suites without telemetry sidecars use wallclock timing. */
  }
  const summarized = summarize(
    suite,
    report,
    result.status,
    result.error?.code === 'ETIMEDOUT',
    {
      durationMs,
      runtime: 'docker',
      telemetry: sidecarTelemetry,
      artifacts: suiteArtifacts,
    },
  );
  cases.push(summarized);
  for (const artifact of summarized.artifacts) {
    allCaseArtifacts.push({ suiteId: suite.id, ...artifact });
  }
}
const aggregate = summarizeTotals(cases);
process.stdout.write(
  'OPENDOT_EVAL_RESULT=' +
    JSON.stringify({
      datasetVersion: DATASET_VERSION,
      datasetDigest: fixtureDigest('/work'),
      totals: {
        suitesTotal: aggregate.suitesTotal,
        suitesPassed: aggregate.suitesPassed,
        suitesFailed: aggregate.suitesFailed,
        testsPassed: aggregate.testsPassed,
        testsFailed: aggregate.testsFailed,
        testsSkipped: aggregate.testsSkipped,
      },
      telemetry: aggregate.telemetry,
      artifactDigests: collectSnapshotArtifactDigests(
        '/work',
        allCaseArtifacts,
      ),
      environment: {
        model: 'synthetic-model',
        runtime: 'docker',
        device: 'none',
        nodeVersion: process.version,
        platform: process.platform,
        arch: process.arch,
      },
      cases,
    }) +
    '\n',
);
if (cases.some((item) => item.status !== 'passed')) process.exitCode = 1;
