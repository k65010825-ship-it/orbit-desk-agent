import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { readRateLimit } from './rate-limit.mjs';
test('retains only allowed response fields and leaves the original body readable', async () => {
  const response = new Response(
    JSON.stringify({
      error: {
        code: 'rate_limit_exceeded',
        type: 'rate_limit_error',
        message: 'do not retain',
      },
      secret: 'do not retain',
    }),
    {
      status: 429,
      headers: { 'retry-after': '30', 'x-ratelimit-reset-requests': '2s' },
    },
  );
  assert.deepEqual(await readRateLimit(response), {
    headers: { 'retry-after': '30', 'x-ratelimit-reset-requests': '2s' },
    error: { code: 'rate_limit_exceeded', type: 'rate_limit_error' },
  });
  assert.ok((await response.text()).includes('do not retain'));
  const unsafe = new Response(
    JSON.stringify({
      error: { code: 'url:contains/slash', type: 'secret value' },
    }),
    { status: 429, headers: { 'retry-after': 'bad/value' } },
  );
  assert.deepEqual(await readRateLimit(unsafe), {
    headers: {},
    error: { code: null, type: null },
  });
});
