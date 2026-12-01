import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { memberCases, groupCases } from './offline-cases.mjs';
import { offlineReport } from './offline-report.mjs';
test('requires matching revision and preserves all unmeasured baselines and metrics', () => {
  const root = mkdtempSync(join(tmpdir(), 'offline-eval-')),
    member = join(root, 'member'),
    group = join(root, 'group');
  mkdirSync(member);
  mkdirSync(group);
  const head = 'a'.repeat(40);
  const hash = (s) => createHash('sha256').update(s).digest('hex');
  const records = memberCases.map(([title, proof]) => {
    const text = JSON.stringify({
      run: { id: 'run' },
      inputs: [
        { product: { submission_id: 4 }, native_answer: { task_id: 5 } },
      ],
      model_dispatches: [{}],
    });
    writeFileSync(join(member, proof + '.json'), text);
    return {
      title,
      status: 'passed',
      artifact: { path: proof + '.json', sha256: hash(text) },
    };
  });
  for (const dir of [member, group])
    writeFileSync(join(dir, 'vitest.json'), '{}');
  writeFileSync(
    join(member, 'index.json'),
    JSON.stringify({
      sourceHead: head,
      providerKind: 'synthetic',
      status: 'passed',
      records,
    }),
  );
  writeFileSync(
    join(group, 'index.json'),
    JSON.stringify({
      sourceHead: head,
      providerKind: 'synthetic',
      status: 'passed',
      results: groupCases.map((title) => ({
        title,
        status: 'passed',
        proofs: [],
      })),
      artifacts: [],
    }),
  );
  const result = offlineReport(head, member, group);
  assert.equal(result.results.length, 117);
  assert.equal(result.results.filter((r) => r.status === 'pass').length, 22);
  assert.equal(
    result.results.filter(
      (r) => r.baseline !== 'existingGroup' && r.status === 'unmeasured',
    ).length,
    78,
  );
  assert.equal(
    result.results.find(
      (r) => r.baseline === 'existingGroup' && r.source === 'controls',
    ).metrics.tokens,
    null,
  );
  assert.throws(() => offlineReport('b'.repeat(40), member, group));
  const indexPath = join(member, 'index.json');
  writeFileSync(
    indexPath,
    JSON.stringify({
      sourceHead: head,
      providerKind: 'synthetic',
      status: 'passed',
      integrity: false,
      records,
    }),
  );
  assert.throws(() => offlineReport(head, member, group));
  writeFileSync(
    indexPath,
    JSON.stringify({
      sourceHead: head,
      providerKind: 'synthetic',
      status: 'passed',
      records,
    }),
  );
  writeFileSync(join(member, memberCases[0][1] + '.json'), 'tampered');
  assert.throws(() => offlineReport(head, member, group));
});
