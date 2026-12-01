// Opt-in real-provider relay baseline for the same fixed briefs as single Dot.
// Retains digests and native identities, never provider credentials or outputs.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import {
  botHandoffHttpFixture,
  waitFor,
} from '../../tests/helpers/bot-handoff-http-fixture.js';
import {
  threeDotGroup,
  groupInputContext,
} from '../../tests/helpers/group-discussion-fixture.js';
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
    'usage: run-real-group.ts EXPECTED_SHA BUILD_RECEIPT PRIVATE_CONFIG OUTPUT',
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
    limit: 30,
    bind(body: any) {
      const c = groupInputContext(body);
      if (c.kind !== 'group_discussion_context')
        throw Error('UNBOUND_GROUP_CONTEXT');
      const profile =
        c.speaker_contract.speaker_profile_id ?? c.coordinator_profile_id;
      const row = db!
        .prepare(
          `SELECT t.session_id,t.request_id,t.payload FROM bot_group_discussion_turns t
      JOIN bot_group_dot_sessions s ON s.session_id=t.session_id WHERE s.group_id=? AND s.profile_id=? AND t.run_id=? AND t.state='pending'`,
        )
        .get(c.group_id, profile, c.run_id) as any;
      if (!row) throw Error('UNBOUND_GROUP_INPUT');
      const frozen = JSON.parse(JSON.parse(row.payload).content);
      const publicReads = [
        ...(c.recent_and_delta ?? []),
        ...(c.user_interjections ?? []),
      ].map((m: any) => {
        const stored = db!
          .prepare(
            'SELECT author_id,content FROM bot_group_messages WHERE group_id=? AND id=?',
          )
          .get(c.group_id, m.id) as any;
        if (!stored || !stored.content.startsWith(m.content))
          throw Error('PUBLIC_INPUT_MISMATCH');
        return {
          id: m.id,
          authorId: stored.author_id,
          digest: hash(m.content),
          exact: stored.content === m.content,
        };
      });
      return {
        sessionId: row.session_id,
        requestId: row.request_id,
        groupId: c.group_id,
        frozenInputMatches: JSON.stringify(c) === JSON.stringify(frozen),
        publicReads,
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
  for (const [caseId, , prompt] of cases.filter(([id]) =>
    ['research-1', 'research-2', 'research-3'].includes(id),
  )) {
    const item: any = {
      caseId,
      baseline: 'existingGroup',
      sourceHead: expected,
      status: 'unmeasured',
    };
    const start = Date.now(),
      before = observer.traces.length,
      beforeUpstream = upstreamCalls,
      beforeSuppressed = suppressedRetries;
    try {
      const { groupId } = await threeDotGroup(
        f,
        'node-durable',
        [],
        'relay-v1',
      );
      await f.json(
        await f.call('/api/bot-groups/' + groupId + '/messages', 'POST', {
          content: prompt,
          mentions: [],
        }),
      );
      let snapshot: any;
      await waitFor(async () => {
        snapshot = await f!.snapshot(groupId);
        const status = snapshot.discussion?.run?.status;
        if (status === 'failed' || status === 'cancelled')
          throw Error('GROUP_RUN_FAILED');
        return status === 'completed';
      }, 120000);
      const runId = snapshot.discussion.run.id;
      const rows = db!
        .prepare(
          `SELECT i.id input_id,i.session_id,i.request_id,i.submission_id,i.state,
        s.task_id,s.answer_entry_id,s.result_digest,r.message_id FROM bot_group_discussion_turns t
        JOIN product_session_inputs i ON i.session_id=t.session_id AND i.request_id=t.request_id
        JOIN product_input_task_sources s ON s.input_id=i.id
        JOIN product_input_results r ON r.input_id=i.id AND r.session_id=s.session_id AND r.answer_entry_id=s.answer_entry_id
        WHERE t.run_id=? AND t.state='completed'`,
        )
        .all(runId) as any[];
      const traces = observer.traces.slice(before);
      if (
        !rows.length ||
        !traces.length ||
        traces.some(
          (t) =>
            t.groupId !== groupId ||
            t.status !== 200 ||
            !t.completionSentinel ||
            !t.finishReason ||
            !rows.some(
              (r) =>
                r.session_id === t.sessionId && r.request_id === t.requestId,
            ),
        )
      )
        throw Error('NATIVE_PROVIDER_EVIDENCE_MISSING');
      const answer = snapshot.messages
        .filter((m: any) => m.author_kind === 'bot')
        .at(-1)?.content;
      if (typeof answer !== 'string') throw Error('GROUP_ANSWER_MISSING');
      const verdict = grade(caseId, answer);
      item.status = verdict.status;
      item.reason = verdict.reason;
      item.nativeSource = { runId, inputs: rows };
      item.answerSha256 = hash(answer);
      item.modelAttempts = traces.length;
      item.tokens = traces.every((t) => t.usage)
        ? traces.reduce((sum, t) => sum + t.usage!.total, 0)
        : null;
      item.publicReadCount = traces.reduce(
        (sum, t) => sum + t.publicReads.length,
        0,
      );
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
