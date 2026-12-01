import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { report } from './report.mjs';
const base = {
  revision: 'a'.repeat(40),
  environment: 'isolated Node',
  providerKind: 'synthetic',
};
test('fixed manifest expands without fabricated zeros', () => {
  const r = report(base, tmpdir());
  assert.equal(r.results.length, 66);
  assert.ok(
    r.results.every(
      (x) =>
        x.status === 'unmeasured' && x.metrics.tokens.status === 'unmeasured',
    ),
  );
});
test('observations require native source and hashed artifact; reject duplicates and escaping paths', () => {
  const dir = mkdtempSync(join(tmpdir(), 'collab-eval-'));
  writeFileSync(
    join(dir, 'evidence.log'),
    JSON.stringify({
      sourceHead: base.revision,
      caseId: 'acl-1',
      baseline: 'parentChild',
      status: 'pass',
      nativeSource: 'input-1',
    }),
  );
  const item = {
    caseId: 'acl-1',
    baseline: 'parentChild',
    status: 'pass',
    reason: 'denied',
    nativeSource: 'input-1',
    artifacts: ['evidence.log'],
    metrics: { aclLeaks: 0 },
  };
  const r = report({ ...base, results: [item] }, dir);
  const result = r.results.find(
    (x) => x.caseId === item.caseId && x.baseline === item.baseline,
  );
  assert.equal(result.metrics.aclLeaks.value, 0);
  assert.equal(result.artifacts[0].sha256.length, 64);
  assert.throws(() =>
    report({ ...base, results: [{ ...item, nativeSource: '' }] }, dir),
  );
  assert.throws(() => report({ ...base, results: [item, item] }, dir));
  assert.throws(() =>
    report({ ...base, revision: 'b'.repeat(40), results: [item] }, dir),
  );
  assert.throws(() =>
    report({ ...base, results: [{ ...item, artifacts: ['../secret'] }] }, dir),
  );
});
