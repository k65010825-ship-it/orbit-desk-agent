// Repeatable Group synthetic fault checks, separate from the 22-task benchmark.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { buildFingerprint } from './build-fingerprint.mjs';
import { groupCases } from './offline-cases.mjs';
const [expected, receiptPath, outputDir] = process.argv.slice(2);
if (!/^[a-f0-9]{40}$/.test(expected || '') || !receiptPath || !outputDir)
  throw Error(
    'usage: node run-group-controls.mjs EXPECTED_SHA BUILD_RECEIPT OUTPUT_DIR',
  );
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const clean = () =>
  git('rev-parse', 'HEAD') === expected &&
  !git('status', '--porcelain', '--untracked-files=normal');
const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
if (
  !clean() ||
  receipt.sourceHead !== expected ||
  receipt.status !== 'passed' ||
  receipt.buildSha256 !== buildFingerprint()
)
  throw Error('source or build mismatch');
const titles = groupCases;
const proofByTitle = {
  [titles[6]]: ['final-before-peer-consumption.json'],
  [titles[7]]: ['private-native-context-isolation.json'],
  [titles[8]]: ['model-budget-fenced.json'],
  [titles[9]]: ['upstream-errors-charged.json'],
  [titles[10]]: ['expired-original-question.json'],
  [titles[11]]: ['bounded-cycle-with-control.json'],
  [titles[12]]: [
    'existing-session-added-permission.json',
    'existing-session-removed-permission-after-restart.json',
  ],
};
const files = [
  'tests/group-member-inbox-controls-http.test.ts',
  'tests/group-member-stop-http.test.ts',
  'tests/group-member-inbox-permissions-http.test.ts',
  'tests/group-discussion-http.test.ts',
];
const root = resolve(outputDir);
mkdirSync(root, { recursive: true, mode: 0o700 });
if (readdirSync(root).length) throw Error('output directory must be empty');
const output = join(root, 'vitest.json');
const byIndex = (index) =>
  index < 6
    ? files[3]
    : index < 12
      ? files[0]
      : index === 12
        ? files[2]
        : files[1];
const suites = [];
const results = [];
let commandsPassed = true;
for (let i = 0; i < titles.length; i++) {
  const title = titles[i],
    proofId = 'group-' + String(i + 1).padStart(2, '0');
  const file = join(root, proofId + '-test.json');
  const pattern =
    '^' + title.replace(/[.*+?^$\u007b\u007d()|[\]\\]/g, '\\$&') + '$';
  const run = spawnSync(
    process.execPath,
    [
      'node_modules/vitest/vitest.mjs',
      'run',
      byIndex(i),
      '--maxWorkers=1',
      '-t',
      pattern,
      '--reporter=json',
      '--outputFile=' + file,
    ],
    {
      env: {
        ...process.env,
        MINICLAW_MEMBER_PROOF_DIR: root,
        COLLAB_EVAL_PROOF_DIR: root,
        COLLAB_EVAL_PROOF_ID: proofId,
        COLLAB_EVAL_HEAD: expected,
        NODE_OPTIONS:
          '--import ' +
          join(process.cwd(), 'scripts/collaboration-eval/capture-fixture.mjs'),
      },
      encoding: 'utf8',
    },
  );
  let report;
  try {
    report = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    commandsPassed = false;
    results.push({ title, status: 'failed', proofs: [] });
    continue;
  }
  suites.push(...report.testResults);
  const matches = report.testResults
    .flatMap((suite) => suite.assertionResults)
    .filter((item) => item.title === title);
  const proofs = [...(proofByTitle[title] || []), proofId + '-native.json'];
  const available = proofs.every((name) => {
    try {
      const value = JSON.parse(readFileSync(join(root, name), 'utf8'));
      if (name.endsWith('-native.json'))
        return (
          value.sourceHead === expected &&
          (value.nativeAnswers?.length ||
            value.productInputs?.some((input) => input.submission_id))
        );
      return !!value.run?.id && Array.isArray(value.inputs);
    } catch {
      return false;
    }
  });
  const passed =
    run.status === 0 &&
    report.success &&
    matches.length === 1 &&
    matches[0].status === 'passed' &&
    !!available;
  if (!passed) commandsPassed = false;
  results.push({
    title,
    status: passed
      ? 'passed'
      : matches.length === 1 && matches[0].status === 'failed'
        ? 'failed'
        : 'unmeasured',
    proofs,
  });
}
writeFileSync(output, JSON.stringify({ testResults: suites }, null, 2) + '\n', {
  mode: 0o600,
});
const artifacts = readdirSync(root)
  .filter((name) => name.endsWith('.json') && name !== 'vitest.json')
  .map((name) => ({
    path: name,
    sha256: createHash('sha256')
      .update(readFileSync(join(root, name)))
      .digest('hex'),
  }));
const integrity = clean() && receipt.buildSha256 === buildFingerprint();
const valid =
  commandsPassed &&
  results.every((r) => r.status === 'passed') &&
  clean() &&
  receipt.buildSha256 === buildFingerprint();
writeFileSync(
  join(root, 'index.json'),
  JSON.stringify(
    {
      sourceHead: expected,
      providerKind: 'synthetic',
      runtime: 'actual-node-pi-durable',
      buildSha256: receipt.buildSha256,
      status: valid ? 'passed' : 'failed',
      integrity,
      results,
      artifacts,
      limitations:
        'These are Group control tests, not completed benchmark scenarios or other runtimes.',
    },
    null,
    2,
  ) + '\n',
  { mode: 0o600 },
);
if (!valid) process.exitCode = 1;
