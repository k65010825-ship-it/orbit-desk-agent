// Run after a clean, SHA-bound build; uses a loopback synthetic provider.
// This measures execution provenance only, not scenario quality or fault cases.
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { buildFingerprint } from './build-fingerprint.mjs';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import {
  botHandoffHttpFixture,
  waitFor,
} from '../../tests/helpers/bot-handoff-http-fixture.js';
import {
  threeDotGroup,
  turnContext,
} from '../../tests/helpers/group-discussion-fixture.js';
import { cases, version } from './cases.mjs';
import { grade } from './grade.mjs';

const [expected, buildReceiptPath, output] = process.argv.slice(2);
if (
  !expected ||
  !/^[a-f0-9]{40}$/.test(expected) ||
  !buildReceiptPath ||
  !output
)
  throw Error('usage: run-synthetic.ts EXPECTED_SHA BUILD_RECEIPT OUTPUT');
const git = (...args: string[]) =>
  execFileSync('git', args, { encoding: 'utf8' }).trim();
const head = git('rev-parse', 'HEAD');
if (
  head !== expected ||
  git('status', '--porcelain', '--untracked-files=normal')
)
  throw Error('HEAD mismatch or dirty source tree');
const receipt = JSON.parse(fs.readFileSync(buildReceiptPath, 'utf8'));
if (
  receipt.sourceHead !== expected ||
  receipt.status !== 'passed' ||
  receipt.buildSha256 !== buildFingerprint()
)
  throw Error('build receipt does not match expected HEAD');
const selected =
  process.env.COLLAB_EVAL_CASES?.split(',') ?? cases.map(([id]) => id);
if (
  !selected.length ||
  new Set(selected).size !== selected.length ||
  selected.some((id) => !cases.some(([known]) => id === known))
)
  throw Error('invalid case selection');
const evidence: any = {
  version,
  sourceHead: head,
  providerKind: 'synthetic',
  runtime: 'actual-node-pi-durable',
  limitations:
    'Scripted loopback output; the three oracle matches verify transport and projection, not model reasoning. Other prompts do not inject named faults.',
  cases: [],
};
const save = () =>
  fs.writeFileSync(output, JSON.stringify(evidence, null, 2) + '\n', {
    mode: 0o600,
  });
let f: Awaited<ReturnType<typeof botHandoffHttpFixture>> | undefined;
let db: Database.Database | undefined;
try {
  f = await botHandoffHttpFixture();
  db = new Database(path.join(f.root, 'data/db/messages.db'), {
    readonly: true,
  });
  const options = await f.json<any>(await f.call('/api/bot-groups/options'));
  const jid = options.workspaces[0].jid;
  const scriptedAnswers: Record<string, string> = {
    'research-1': JSON.stringify({ option: 'A', source: 'A' }),
    'research-2': JSON.stringify({
      retentionDays: [7, 30],
      exportRequires: 'owner approval',
    }),
    'research-3': JSON.stringify({
      claimSupported: false,
      against: 'A',
      for: 'B',
    }),
  };
  for (const [id, scenario, prompt] of cases.filter(([id]) =>
    selected.includes(id),
  )) {
    for (const baseline of ['singleDot', 'existingGroup'] as const) {
      const started = Date.now(),
        before = f.requests.length;
      const item: any = {
        caseId: id,
        scenario,
        baseline,
        status: 'unmeasured',
        sourceHead: head,
        reason:
          'Synthetic execution only; scenario success and faults require separate assertions.',
      };
      try {
        if (baseline === 'singleDot') {
          const session = (
            await f.json<any>(
              await f.call(
                `/api/groups/${encodeURIComponent(jid)}/sessions`,
                'POST',
                { name: 'Synthetic evaluation ' + id, runtime: 'node-durable' },
              ),
            )
          ).session.id;
          const requestId = randomUUID();
          f.setModel(() => ({
            text: scriptedAnswers[id] ?? 'SYNTHETIC_EVALUATION_RESPONSE',
          }));
          await f.json(
            await f.call('/api/messages', 'POST', {
              chatJid: jid,
              agentId: session,
              requestId,
              content: prompt,
              followUpBehavior: 'queue',
            }),
          );
          let row: any;
          await waitFor(() => {
            row = db!
              .prepare(
                `SELECT i.id input_id,i.submission_id,i.state,s.task_id,s.answer_entry_id,s.result_digest,r.message_id,m.content
              FROM product_session_inputs i LEFT JOIN product_input_task_sources s ON s.input_id=i.id
              LEFT JOIN product_input_results r ON r.input_id=i.id
              LEFT JOIN messages m ON m.id=r.message_id AND m.chat_jid=?
              WHERE i.session_id=? AND i.request_id=?`,
              )
              .get(jid + '#agent:' + session, session, requestId);
            return (
              row?.state === 'completed' &&
              row?.task_id &&
              row?.answer_entry_id &&
              row?.message_id &&
              typeof row?.content === 'string'
            );
          }, 60000);
          if (
            createHash('sha256').update(row.content).digest('hex') !==
            row.result_digest
          )
            throw Error('native answer digest mismatch');
          const { content, ...native } = row;
          item.native = { session, requestId, ...native };
          if (scriptedAnswers[id]) {
            const verdict = grade(id, content);
            item.status = verdict.status;
            item.reason = 'Scripted synthetic output: ' + verdict.reason;
          }
        } else {
          const { groupId } = await threeDotGroup(
            f,
            'node-durable',
            [],
            'relay-v1',
          );
          let state = await f.snapshot(groupId);
          f.setModel((body) => {
            const context = turnContext(body);
            return {
              text: JSON.stringify({
                version: 2,
                public_message:
                  context.speaker_contract.role === 'coordinator'
                    ? (scriptedAnswers[id] ?? 'SYNTHETIC_PUBLIC_SUMMARY')
                    : 'SYNTHETIC_PUBLIC_RESPONSE',
                control: {
                  action:
                    context.speaker_contract.role === 'coordinator'
                      ? 'finish'
                      : 'reply',
                },
              }),
            };
          });
          const previousRunId = state.discussion?.run?.id;
          await f.json(
            await f.call(`/api/bot-groups/${groupId}/messages`, 'POST', {
              content: prompt,
              mentions: [],
            }),
          );
          await waitFor(
            async () =>
              ((current) =>
                current.discussion?.run?.id !== previousRunId &&
                current.discussion?.run?.status === 'completed')(
                await f!.snapshot(groupId),
              ),
            60000,
          );
          state = await f.snapshot(groupId);
          const runId = state.discussion!.run!.id;
          const rows = db
            .prepare(
              `SELECT i.id input_id,i.session_id,i.request_id,i.submission_id,i.state,
            s.task_id,s.answer_entry_id,r.message_id FROM bot_group_discussion_turns t
            JOIN product_session_inputs i ON i.session_id=t.session_id AND i.request_id=t.request_id
            LEFT JOIN product_input_task_sources s ON s.input_id=i.id
            LEFT JOIN product_input_results r ON r.input_id=i.id WHERE t.run_id=?`,
            )
            .all(runId);
          if (
            !rows.length ||
            rows.some(
              (r: any) => !r.task_id || !r.answer_entry_id || !r.message_id,
            )
          )
            throw Error('missing committed native task source');
          item.native = { runId, inputs: rows };
          if (scriptedAnswers[id]) {
            const answer = state.messages
              .filter((message) => message.author_kind === 'bot')
              .at(-1)?.content;
            const verdict = grade(id, answer ?? '');
            item.status = verdict.status;
            item.reason = 'Scripted synthetic output: ' + verdict.reason;
          }
        }
        item.execution = 'completed';
      } catch (error) {
        item.execution = 'failed';
        item.error =
          error instanceof Error
            ? error.message.slice(0, 300)
            : 'unknown failure';
      }
      item.wallMs = Date.now() - started;
      item.modelAttempts = f.requests.length - before;
      evidence.cases.push(item);
      save();
    }
  }
} finally {
  db?.close();
  await f?.dispose();
  save();
}
if (
  evidence.cases.some(
    (entry: any) => entry.execution === 'failed' || entry.status === 'fail',
  )
)
  process.exitCode = 1;
