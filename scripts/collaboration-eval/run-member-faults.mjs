import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { buildFingerprint } from './build-fingerprint.mjs';
import { memberCases } from './offline-cases.mjs';

const [expected, receiptPath, outputDir] = process.argv.slice(2);
if (!/^[a-f0-9]{40}$/.test(expected || '') || !receiptPath || !outputDir)
  throw Error(
    'usage: node run-member-faults.mjs EXPECTED_SHA BUILD_RECEIPT OUTPUT_DIR',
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
  throw Error('source or build does not match expected SHA');
const targets = memberCases;
const root = resolve(outputDir);
mkdirSync(root, { recursive: true, mode: 0o700 });
const resultsPath = join(root, 'vitest.json');
const run = spawnSync(
  process.execPath,
  [
    'node_modules/vitest/vitest.mjs',
    'run',
    'tests/group-member-inbox-http.test.ts',
    '--maxWorkers=1',
    '--reporter=json',
    '--outputFile=' + resultsPath,
  ],
  {
    env: { ...process.env, MINICLAW_MEMBER_PROOF_DIR: root },
    encoding: 'utf8',
  },
);
const result = JSON.parse(readFileSync(resultsPath, 'utf8'));
const assertions = result.testResults.flatMap(
  (suite) => suite.assertionResults,
);
const records = targets.map(([title, proof]) => {
  const matches = assertions.filter((entry) => entry.title === title);
  let artifact = null;
  try {
    const bytes = readFileSync(join(root, proof + '.json'));
    const parsed = JSON.parse(bytes);
    if (
      parsed.scenario !== proof ||
      !parsed.run?.id ||
      !Array.isArray(parsed.inputs)
    )
      throw Error('invalid proof');
    artifact = {
      path: proof + '.json',
      sha256: createHash('sha256').update(bytes).digest('hex'),
    };
  } catch {
    /* A missing or malformed proof cannot pass. */
  }
  return {
    title,
    status:
      matches.length === 1 && matches[0].status === 'failed'
        ? 'failed'
        : matches.length === 1 && matches[0].status === 'passed' && artifact
          ? 'passed'
          : 'unmeasured',
    artifact,
  };
});
const integrity = clean() && receipt.buildSha256 === buildFingerprint();
const valid =
  run.status === 0 &&
  result.success &&
  records.every((record) => record.status === 'passed') &&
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
      records,
    },
    null,
    2,
  ) + '\n',
  { mode: 0o600 },
);
if (!valid) process.exitCode = 1;
