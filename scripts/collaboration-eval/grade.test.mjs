import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { grade } from './grade.mjs';
test('grades three fixed synthetic briefs and rejects unsupported, malformed, and wrong answers', () => {
  assert.equal(
    grade('research-1', '{"option":"A","source":"A"}').status,
    'pass',
  );
  assert.equal(
    grade('research-1', '{"option":"C","source":"C"}').status,
    'fail',
  );
  assert.equal(
    grade(
      'research-2',
      '{"retentionDays":[7,30],"exportRequires":"owner approval"}',
    ).status,
    'pass',
  );
  assert.equal(
    grade('research-3', '{"claimSupported":false,"against":"A","for":"B"}')
      .status,
    'pass',
  );
  assert.equal(grade('research-3', 'not json').status, 'fail');
  assert.equal(grade('restart-1', '{}').status, 'unsupported');
});
