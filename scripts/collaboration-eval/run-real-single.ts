// Opt-in isolated real-provider quality probe. Never store provider credentials
// or model output; only synthetic inputs, hashes and deterministic grades.
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import {
  botHandoffHttpFixture,
  waitFor,
} from '../../tests/helpers/bot-handoff-http-fixture.js';
import {
  discussionRealProvider,
  readDiscussionModelCredentials,
} from '../lib/discussion-real-provider.js';
import { cases, version } from './cases.mjs';
import { grade } from './grade.mjs';
import { buildFingerprint } from './build-fingerprint.mjs';
import { readRateLimit } from './rate-limit.mjs';

const [expected, receiptPath, configPath, outputPath] = process.argv.slice(2);
if (
  !/^[a-f0-9]{40}$/.test(expected || '') ||
  !receiptPath ||
  !configPath ||
  !outputPath
)
  throw Error(
    'usage: run-real-single.ts EXPECTED_SHA BUILD_RECEIPT PRIVATE_CONFIG OUTPUT',
  );
const git = (...args: string[]) =>
  execFileSync('git', args, { encoding: 'utf8' }).trim();
if (
  git('rev-parse', 'HEAD') !== expected ||
  git('status', '--porcelain', '--untracked-files=normal')
)
  throw Error('source mismatch');
const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
if (
  receipt.sourceHead !== expected ||
  receipt.status !== 'passed' ||
  receipt.buildSha256 !== buildFingerprint()
)
  throw Error('build mismatch');
const credentials = readDiscussionModelCredentials(configPath);
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
function containsPrompt(value: unknown, prompt: string, depth = 0): boolean {
  if (depth > 8) return false;
  if (typeof value === 'string') {
    if (value.includes(prompt)) return true;
    try {
      return containsPrompt(JSON.parse(value), prompt, depth + 1);
    } catch {
      return false;
    }
  }
  if (Array.isArray(value))
    return value.some((item) => containsPrompt(item, prompt, depth + 1));
  return (
    !!value &&
    typeof value === 'object' &&
    Object.values(value).some((item) => containsPrompt(item, prompt, depth + 1))
  );
}

const evidence: any = {
  version,
  sourceHead: expected,
  providerKind: 'real-model',
  runtime: 'actual-node-pi-durable',
  modelIdentitySha256: hash(credentials.model),
  buildSha256: receipt.buildSha256,
  cases: [],
};
const save = () =>
  fs.writeFileSync(outputPath, JSON.stringify(evidence, null, 2) + '\n', {
    mode: 0o600,
  });
let f: Awaited<ReturnType<typeof botHandoffHttpFixture>> | undefined;
let observer: Awaited<ReturnType<typeof discussionRealProvider>> | undefined;
let db: Database.Database | undefined;
let rateLimitEvidence: unknown = null;
let rateLimited = false,
  upstreamCalls = 0,
  suppressedRetries = 0;
let current:
  | { sessionId: string; requestId: string; prompt: string }
  | undefined;
try {
  f = await botHandoffHttpFixture();
  f.setModel(() => {
    throw Error('SYNTHETIC_FALLBACK_FORBIDDEN');
  });
  db = new Database(path.join(f.root, 'data/db/messages.db'), {
    readonly: true,
  });
  observer = await discussionRealProvider({
    upstream: credentials,
    // The product may retry 429. Once the real upstream rate-limits, return
    // a local 429 to subsequent retries and stop after this case.
    forward: async (url, init) => {
      if (rateLimited) {
        suppressedRetries++;
        return new Response(null, { status: 429 });
      }
      upstreamCalls++;
      const response = await fetch(url, init);
      if (response.status === 429) {
        rateLimited = true;
        rateLimitEvidence = await readRateLimit(response);
      }
      return response;
    },
    limit: 12,
    bind(body: any) {
      if (!current) throw Error('UNBOUND_NATIVE_INPUT');
      const row = db!
        .prepare(
          'SELECT payload FROM product_session_inputs WHERE session_id=? AND request_id=?',
        )
        .get(current.sessionId, current.requestId) as
        | { payload: string }
        | undefined;
      const frozenInputMatches =
        !!row &&
        JSON.parse(row.payload).content === current.prompt &&
        containsPrompt(body.messages, current.prompt);
      return {
        sessionId: current.sessionId,
        requestId: current.requestId,
        groupId: 'private',
        frozenInputMatches,
        publicReads: [],
        userMessageIds: [],
        containsIsolationCanary: false,
      };
    },
  });
  const providers = await f.json<any>(
    await f.call('/api/config/claude/providers'),
  );
  const providerId = providers.defaultProviderId ?? providers.providers[0].id;
  await f.json(
    await f.call('/api/config/claude/providers/' + providerId, 'PATCH', {
      name: 'Private evaluation observer',
      anthropicBaseUrl: observer.baseUrl,
      anthropicModel: credentials.model,
      customEnv: { MINICLAW_MODEL_API: credentials.api },
    }),
  );
  await f.json(
    await f.call(
      '/api/config/claude/providers/' + providerId + '/secrets',
      'PUT',
      { anthropicApiKey: observer.token },
    ),
  );
  const options = await f.json<any>(await f.call('/api/bot-groups/options'));
  const jid = options.workspaces[0].jid;
  for (const [caseId, , prompt] of cases.filter(([id]) =>
    ['research-1', 'research-2', 'research-3'].includes(id),
  )) {
    const item: any = {
      caseId,
      baseline: 'singleDot',
      sourceHead: expected,
      status: 'unmeasured',
    };
    const start = Date.now(),
      before = observer.traces.length,
      beforeUpstream = upstreamCalls,
      beforeSuppressed = suppressedRetries;
    try {
      const sessionId = (
        await f.json<any>(
          await f.call(
            '/api/groups/' + encodeURIComponent(jid) + '/sessions',
            'POST',
            { name: 'Synthetic quality ' + caseId, runtime: 'node-durable' },
          ),
        )
      ).session.id;
      const requestId = randomUUID();
      current = { sessionId, requestId, prompt };
      await f.json(
        await f.call('/api/messages', 'POST', {
          chatJid: jid,
          agentId: sessionId,
          requestId,
          content: prompt,
          followUpBehavior: 'queue',
        }),
      );
      let row: any;
      await waitFor(() => {
        const state = db!
          .prepare(
            'SELECT state FROM product_session_inputs WHERE session_id=? AND request_id=?',
          )
          .get(sessionId, requestId) as { state: string } | undefined;
        if (state?.state === 'failed') throw Error('PRODUCT_INPUT_FAILED');
        row = db!
          .prepare(
            `SELECT i.id input_id,i.submission_id,i.state,s.task_id,s.answer_entry_id,s.result_digest,r.message_id,m.content
          FROM product_session_inputs i JOIN product_input_task_sources s ON s.input_id=i.id
          JOIN product_input_results r ON r.input_id=i.id JOIN messages m ON m.id=r.message_id AND m.chat_jid=?
          WHERE i.session_id=? AND i.request_id=?`,
          )
          .get(jid + '#agent:' + sessionId, sessionId, requestId);
        return row?.state === 'completed' && !!row.content;
      }, 120000);
      const traces = observer.traces.slice(before);
      if (
        !traces.length ||
        traces.some(
          (t) =>
            t.sessionId !== sessionId ||
            t.requestId !== requestId ||
            t.status !== 200 ||
            !t.completionSentinel ||
            !t.finishReason,
        )
      )
        throw Error('NATIVE_PROVIDER_EVIDENCE_MISSING');
      if (hash(row.content) !== row.result_digest)
        throw Error('NATIVE_RESULT_DIGEST_MISMATCH');
      const verdict = grade(caseId, row.content);
      item.status = verdict.status;
      item.reason = verdict.reason;
      item.nativeSource = {
        sessionId,
        requestId,
        inputId: row.input_id,
        submissionId: row.submission_id,
        taskId: row.task_id,
        answerEntryId: row.answer_entry_id,
        resultDigest: row.result_digest,
      };
      item.answerSha256 = hash(row.content);
      item.modelAttempts = traces.length;
      item.tokens = traces.every((t) => t.usage)
        ? traces.reduce((sum, t) => sum + t.usage!.total, 0)
        : null;
    } catch {
      item.reason = 'execution or native/provider evidence unavailable';
      item.execution = 'failed';
      item.providerRejected = observer.rejected;
      item.providerTrace = observer.traces.slice(before).map((t) => ({
        status: t.status ?? null,
        errorCode: t.errorCode ?? null,
        completionSentinel: !!t.completionSentinel,
      }));
    }
    item.wallMs = Date.now() - start;
    if (rateLimited) item.rateLimit = rateLimitEvidence;
    item.upstreamCalls = upstreamCalls - beforeUpstream;
    item.suppressedRateLimitRetries = suppressedRetries - beforeSuppressed;
    evidence.cases.push(item);
    save();
    current = undefined;
    if (rateLimited) break;
  }
} finally {
  db?.close();
  await f?.dispose();
  await observer?.close();
  save();
}
if (evidence.cases.some((item: any) => item.status !== 'pass'))
  process.exitCode = 1;
