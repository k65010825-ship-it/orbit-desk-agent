import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { buildFingerprint } from './build-fingerprint.mjs';
import { parentCases } from './offline-cases.mjs';
const [expected, receiptPath, outputDir] = process.argv.slice(2);
if (!/^[a-f0-9]{40}$/.test(expected || '') || !receiptPath || !outputDir)
  throw Error(
    'usage: node run-parent-controls.mjs EXPECTED_SHA BUILD_RECEIPT EMPTY_OUTPUT_DIR',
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
const root = resolve(outputDir);
mkdirSync(root, { recursive: true, mode: 0o700 });
if (readdirSync(root).length) throw Error('output directory must be empty');
const suites = [],
  results = [];
let commandsPassed = true;
for (let i = 0; i < parentCases.length; i++) {
  const [file, title] = parentCases[i],
    id = 'parent-' + String(i + 1).padStart(2, '0'),
    testOutput = join(root, id + '-test.json');
  const run = spawnSync(
    process.execPath,
    [
      'node_modules/vitest/vitest.mjs',
      'run',
      file,
      '--maxWorkers=1',
      '--reporter=json',
      '--outputFile=' + testOutput,
    ],
    {
      env: {
        ...process.env,
        COLLAB_EVAL_PROOF_DIR: root,
        COLLAB_EVAL_PROOF_ID: id,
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
    report = JSON.parse(readFileSync(testOutput, 'utf8'));
  } catch {
    commandsPassed = false;
    results.push({ title, status: 'unmeasured', proofs: [] });
    continue;
  }
  suites.push(...report.testResults);
  const matches = report.testResults
    .flatMap((s) => s.assertionResults)
    .filter((a) => a.title === title);
  const proofName = id + '-native.json';
  let available = false;
  try {
    const p = JSON.parse(readFileSync(join(root, proofName), 'utf8'));
    available =
      p.sourceHead === expected &&
      !!(
        p.nativeAnswers?.length || p.productInputs?.some((v) => v.submission_id)
      );
  } catch {}
  const passed =
    run.status === 0 &&
    report.success &&
    matches.length === 1 &&
    matches[0].status === 'passed' &&
    available;
  if (!passed) commandsPassed = false;
  results.push({
    title,
    status: passed
      ? 'passed'
      : matches.length === 1 && matches[0].status === 'failed'
        ? 'failed'
        : 'unmeasured',
    proofs: available ? [proofName] : [],
  });
}
writeFileSync(
  join(root, 'vitest.json'),
  JSON.stringify({ testResults: suites }, null, 2) + '\n',
  { mode: 0o600 },
);
const artifacts = readdirSync(root)
  .filter((name) => name.endsWith('-native.json'))
  .map((name) => ({
    path: name,
    sha256: createHash('sha256')
      .update(readFileSync(join(root, name)))
      .digest('hex'),
  }));
const integrity = clean() && receipt.buildSha256 === buildFingerprint();
const valid =
  commandsPassed && integrity && results.every((r) => r.status === 'passed');
writeFileSync(
  join(root, 'index.json'),
  JSON.stringify(
    {
      sourceHead: expected,
      providerKind: 'synthetic',
      runtime: 'actual-node-pi-durable',
      buildSha256: receipt.buildSha256,
      integrity,
      status: valid ? 'passed' : 'failed',
      results,
      artifacts,
      limitations:
        'Each case is a distinct Parent–Child control assertion; it is not a comparable quality benchmark.',
    },
    null,
    2,
  ) + '\n',
  { mode: 0o600 },
);
if (!valid) process.exitCode = 1;
