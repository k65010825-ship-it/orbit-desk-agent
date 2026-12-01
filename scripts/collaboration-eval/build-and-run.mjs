import { execFileSync, spawnSync } from 'node:child_process';
import { writeFileSync, realpathSync, rmSync } from 'node:fs';
import { buildFingerprint } from './build-fingerprint.mjs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const repository = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
if (realpathSync(process.cwd()) !== realpathSync(repository))
  throw Error('run from repository root');
const [expected, output] = process.argv.slice(2);
if (!/^[a-f0-9]{40}$/.test(expected || '') || !output)
  throw Error('usage: node build-and-run.mjs EXPECTED_SHA OUTPUT');
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
if (
  git('rev-parse', 'HEAD') !== expected ||
  git('status', '--porcelain', '--untracked-files=normal')
)
  throw Error('HEAD mismatch or dirty source tree');
const outputPath = resolve(output);
const receipt = outputPath + '.build.json';
// This entry point runs only in an isolated checkout; remove stale output first.
for (const directory of ['dist', 'container/agent-runner/dist'])
  rmSync(directory, { recursive: true, force: true });
for (const [name, args] of [
  ['backend', ['node_modules/typescript/bin/tsc']],
  [
    'agent-runner',
    [
      'container/agent-runner/node_modules/typescript/bin/tsc',
      '-p',
      'container/agent-runner/tsconfig.json',
    ],
  ],
]) {
  const result = spawnSync(process.execPath, args, { stdio: 'inherit' });
  if (result.status !== 0) {
    writeFileSync(
      receipt,
      JSON.stringify({ sourceHead: expected, status: 'failed', step: name }) +
        '\n',
      { mode: 0o600 },
    );
    process.exit(1);
  }
}
if (
  git('rev-parse', 'HEAD') !== expected ||
  git('status', '--porcelain', '--untracked-files=normal')
)
  throw Error('source changed during build');
writeFileSync(
  receipt,
  JSON.stringify({
    sourceHead: expected,
    status: 'passed',
    buildSha256: buildFingerprint(),
    builtAt: new Date().toISOString(),
  }) + '\n',
  { mode: 0o600 },
);
const result = spawnSync(
  process.execPath,
  [
    '--import',
    'tsx',
    'scripts/collaboration-eval/run-synthetic.ts',
    expected,
    realpathSync(receipt),
    outputPath,
  ],
  { stdio: 'inherit' },
);
process.exit(result.status ?? 1);
