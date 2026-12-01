// Fixture-only regression runner. This script is not a live-provider evaluation.
// It operates on a committed Git snapshot and creates no user workspace data.
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  collectSnapshotArtifactDigests,
  DATASET_VERSION,
  fixtureDigest,
  suites,
  summarize,
  summarizeTotals,
} from './cases.mjs';
import { render } from './rakazo/report.mjs';

function parseCliArgs(argv) {
  const usage =
    'Usage: node scripts/evaluation/run-isolated-regression.mjs /absolute/path/to/new-report.json [--html /absolute/path/to/new-report.html] [--suites id1,id2]';
  const args = argv.slice(2);
  if (args.length === 0) throw new Error(usage);
  const output = args[0];
  if (!output || output.startsWith('-') || !path.isAbsolute(output))
    throw new Error(usage);
  let htmlOutput = null;
  let suiteFilter = null;
  for (let i = 1; i < args.length; i++) {
    const flag = args[i];
    if (flag === '--html') {
      const target = args[++i];
      if (!target || !path.isAbsolute(target)) throw new Error(usage);
      htmlOutput = target;
    } else if (flag === '--suites') {
      const list = args[++i];
      if (!list) throw new Error(usage);
      suiteFilter = list
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean);
      if (suiteFilter.length === 0) throw new Error(usage);
    } else {
      throw new Error(usage);
    }
  }
  return { output, htmlOutput, suiteFilter };
}

const repository = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);
const { output, htmlOutput, suiteFilter } = parseCliArgs(process.argv);
const selectedSuites = suiteFilter
  ? suites.filter((s) => suiteFilter.includes(s.id))
  : suites;
if (suiteFilter && selectedSuites.length !== new Set(suiteFilter).size) {
  const known = new Set(suites.map((s) => s.id));
  const unknown = suiteFilter.filter((id) => !known.has(id));
  throw new Error(`Unknown evaluation suite(s): ${unknown.join(', ')}`);
}

const run = (command, args, options = {}) =>
  spawnSync(command, args, {
    cwd: repository,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    ...options,
  });
const git = run('git', ['rev-parse', '--verify', 'HEAD']);
if (git.status !== 0 || !/^[0-9a-f]{40}$/.test(git.stdout.trim()))
  throw new Error('A committed Git snapshot is required');
const revision = git.stdout.trim();
const dependencyRoots = [
  'node_modules',
  'web/node_modules',
  'container/agent-runner/node_modules',
];
for (const name of dependencyRoots)
  if (!existsSync(path.join(repository, name)))
    throw new Error(
      `Install locked dependencies before the evaluation: ${name}`,
    );
const temp = realpathSync(
  mkdtempSync(path.join(realpathSync(tmpdir()), 'opendot-eval-')),
);
const snapshot = path.join(temp, 'snapshot');
mkdirSync(snapshot, { mode: 0o700 });
try {
  const archive = spawnSync('git', ['archive', '--format=tar', revision], {
    cwd: repository,
    maxBuffer: 512 * 1024 * 1024,
  });
  if (archive.status !== 0)
    throw new Error('Could not archive committed snapshot');
  const extract = spawnSync('tar', ['-xf', '-', '-C', snapshot], {
    input: archive.stdout,
    maxBuffer: 1024 * 1024,
  });
  if (extract.status !== 0)
    throw new Error('Could not unpack committed snapshot');
  if (
    !readFileSync(path.join(repository, 'scripts/evaluation/cases.mjs')).equals(
      readFileSync(path.join(snapshot, 'scripts/evaluation/cases.mjs')),
    )
  )
    throw new Error('Evaluation manifest differs from committed snapshot');
  for (const name of dependencyRoots)
    symlinkSync(
      realpathSync(path.join(repository, name)),
      path.join(snapshot, name),
      'dir',
    );
  const home = path.join(temp, 'home');
  const scratch = path.join(temp, 'scratch');
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(scratch, { mode: 0o700 });
  // No provider, Mem0, Cloud, MCP, proxy, user HOME or other credentials are inherited.
  const baseEnvironment = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: home,
    TMPDIR: scratch,
    TZ: 'UTC',
    CI: '1',
    NODE_ENV: 'test',
  };
  // The archive excludes generated output. Product HTTP fixtures start the
  // server from dist/, so build the exact snapshot before any case runs.
  const backendBuild = run(
    process.execPath,
    [
      path.join(snapshot, 'node_modules/typescript/bin/tsc'),
      '-p',
      path.join(snapshot, 'tsconfig.json'),
    ],
    { cwd: snapshot, env: baseEnvironment, timeout: 180_000 },
  );
  if (backendBuild.status !== 0)
    throw new Error('Isolated backend build failed; no evaluation was run');
  // Coding fixtures also require the archived runner, never a host build.
  const runnerBuild = run(
    process.execPath,
    [
      path.join(
        snapshot,
        'container/agent-runner/node_modules/typescript/bin/tsc',
      ),
      '-p',
      path.join(snapshot, 'container/agent-runner/tsconfig.json'),
    ],
    { cwd: snapshot, env: baseEnvironment, timeout: 180_000 },
  );
  if (runnerBuild.status !== 0)
    throw new Error(
      'Isolated Agent Runner build failed; no evaluation was run',
    );

  const cases = [];
  const allCaseArtifacts = [];
  for (const suite of selectedSuites) {
    const reportFile = path.join(temp, `${suite.id}.json`);
    const telemetryFile = path.join(temp, `${suite.id}.telemetry.json`);
    const startedAt = Date.now();
    const result = run(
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
        cwd: snapshot,
        env: {
          ...baseEnvironment,
          OPENDOT_EVAL_TELEMETRY_FILE: telemetryFile,
        },
        timeout: 360_000,
        maxBuffer: 4 * 1024 * 1024,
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
      /* Build/runner failure is reported as unavailable, never a pass. */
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
      /* Suites that do not write telemetry sidecars use wallclock timing. */
    }
    const summarized = summarize(
      suite,
      report,
      result.status,
      result.error?.code === 'ETIMEDOUT',
      {
        durationMs,
        runtime: 'node',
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
  const report = {
    format: 'opendot-isolated-regression-v2',
    datasetVersion: DATASET_VERSION,
    datasetDigest: fixtureDigest(snapshot),
    datasetDigestScope: 'declared-fixture-files-and-required-assertions',
    revision,
    createdAt: new Date().toISOString(),
    model: 'synthetic-loopback-fixture',
    environment: {
      model: 'synthetic-model',
      runtime: 'node',
      device: 'none',
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
    },
    repetitions: 1,
    partialRun: Boolean(suiteFilter),
    coverage: suiteFilter
      ? 'partial-fixture-subset'
      : 'fixture-regression-only',
    externalNetworkSandbox: false,
    totals: {
      suitesTotal: aggregate.suitesTotal,
      suitesPassed: aggregate.suitesPassed,
      suitesFailed: aggregate.suitesFailed,
      testsPassed: aggregate.testsPassed,
      testsFailed: aggregate.testsFailed,
      testsSkipped: aggregate.testsSkipped,
    },
    telemetry: aggregate.telemetry,
    artifactDigests: collectSnapshotArtifactDigests(snapshot, allCaseArtifacts),
    limitations: [
      'No live provider, Mem0, device, Cloud or judge is exercised.',
      'This runner does not enforce an OS network sandbox.',
      'Source snapshot is Git HEAD; uncommitted changes are excluded.',
      ...(suiteFilter
        ? [
            `Partial suite subset executed (${suiteFilter.join(', ')}); remaining suites were not run.`,
          ]
        : []),
    ],
    cases,
  };
  const serialized = JSON.stringify(report, null, 2) + '\n';
  writeFileSync(output, serialized, {
    flag: 'wx',
    mode: 0o600,
  });
  if (htmlOutput) {
    const reportJsonSha256 = createHash('sha256')
      .update(serialized)
      .digest('hex');
    writeFileSync(htmlOutput, render(report, revision, { reportJsonSha256 }), {
      flag: 'wx',
      mode: 0o600,
    });
  }
  if (cases.some((item) => item.status !== 'passed')) process.exitCode = 1;
} finally {
  rmSync(temp, { recursive: true, force: true });
}
