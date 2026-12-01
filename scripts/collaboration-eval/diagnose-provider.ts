// One direct, bounded diagnostic request; no Product Runtime retry or fallback.
// The output contains only safe status and rate-limit metadata, never body,
// URL, credential or model identity. Run only in an authorized window.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { readDiscussionModelCredentials } from '../lib/discussion-real-provider.js';
import { opencodeSessionHeaders } from '../../src/personal-agent/opencode-headers.js';
import { readRateLimit } from './rate-limit.mjs';
const [expected, configPath, output] = process.argv.slice(2);
if (!/^[a-f0-9]{40}$/.test(expected || '') || !configPath || !output)
  throw Error('usage: diagnose-provider.ts EXPECTED_SHA PRIVATE_CONFIG OUTPUT');
const git = (...args: string[]) =>
  execFileSync('git', args, { encoding: 'utf8' }).trim();
if (
  git('rev-parse', 'HEAD') !== expected ||
  git('status', '--porcelain', '--untracked-files=normal')
)
  throw Error('source mismatch');
const config = readDiscussionModelCredentials(configPath);
const result: any = {
  sourceHead: expected,
  observedAt: new Date().toISOString(),
  requests: 1,
  status: null,
  hasAnswer: false,
  rateLimit: null,
};
try {
  const response = await fetch(
    config.baseUrl.replace(/\/$/, '') + '/chat/completions',
    {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(30000),
      headers: {
        Authorization: 'Bearer ' + config.apiKey,
        'Content-Type': 'application/json',
        ...opencodeSessionHeaders(config.baseUrl, randomUUID()),
      },
      body: JSON.stringify({
        model: config.model,
        messages: [{ role: 'user', content: 'Reply OK.' }],
        stream: false,
        max_tokens: 32,
      }),
    },
  );
  result.status = response.status;
  if (response.status === 429) result.rateLimit = await readRateLimit(response);
  if (response.ok) {
    try {
      const data = (await response.json()) as any;
      result.hasAnswer =
        typeof data?.choices?.[0]?.message?.content === 'string' &&
        !!data.choices[0].message.content.trim();
    } catch {
      /* response remains unverified */
    }
  }
} catch {
  result.failure = 'transport_unavailable';
}
fs.writeFileSync(output, JSON.stringify(result, null, 2) + '\n', {
  mode: 0o600,
});
if (result.status !== 200 || !result.hasAnswer) process.exitCode = 1;
