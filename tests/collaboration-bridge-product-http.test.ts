// Actual Host HTTP, SQLite and Pi Durable with a synthetic loopback model.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import Database from 'better-sqlite3';
import { expect, test } from 'vitest';
import {
  botHandoffHttpFixture,
  waitFor,
} from './helpers/bot-handoff-http-fixture.js';

test('Group mapping and Goal receipt enforce live authority on real Node child sessions', async () => {
  const f = await botHandoffHttpFixture(undefined, {
    COLLABORATION_THREADS_V1: 'true',
    MINICLAW_PERSONAL_GOALS: 'true',
  });
  let db: Database.Database | undefined;
  try {
    const group = await f.createGroup();
    const before = await f.snapshot(group.groupId);
    const options = await f.json<any>(await f.call('/api/bot-groups/options'));
    const jid = options.workspaces[0].jid;
    const parent = (
      await f.json<any>(
        await f.call(
          `/api/groups/${encodeURIComponent(jid)}/sessions`,
          'POST',
          { name: 'Bridge parent', runtime: 'node-durable' },
        ),
      )
    ).session.id;
    f.setModel((body) => {
      const messages = JSON.stringify(body.messages);
      if (
        messages.includes('BRIDGE_CHILD_TASK') ||
        body.messages.some((m) => m.role === 'tool')
      )
        return { text: 'SYNTHETIC_PRIVATE_RESULT' };
      return {
        tool: {
          name: 'spawn_agent',
          arguments: { task: 'BRIDGE_CHILD_TASK', context: { mode: 'none' } },
        },
      };
    });
    await f.json(
      await f.call('/api/messages', 'POST', {
        chatJid: jid,
        agentId: parent,
        requestId: randomUUID(),
        content: 'Delegate a private task.',
        followUpBehavior: 'queue',
      }),
    );
    db = new Database(path.join(f.root, 'data/db/messages.db'), {
      readonly: true,
    });
    let child = '';
    await waitFor(() => {
      const row = db!
        .prepare(
          "SELECT child_thread_id FROM collaboration_spawns WHERE parent_thread_id=? AND state='submitted'",
        )
        .get(parent) as { child_thread_id: string } | undefined;
      child = row?.child_thread_id ?? '';
      return !!child;
    }, 60000);
    await waitFor(
      () =>
        !!db!
          .prepare(
            'SELECT 1 FROM product_input_task_sources WHERE session_id=?',
          )
          .get(child),
      60000,
    );
    const base = `/api/collaboration/${parent}/bridges`;
    const created = await f.call(base + '/group', 'POST', {
      childSessionId: child,
      groupId: group.groupId,
      profileId: group.profileId,
    });
    expect(created.status).toBe(201);
    const { id } = await f.json<any>(created);
    const list = await f.json<any>(await f.call(base));
    expect(list.bindings).toEqual([
      {
        id,
        kind: 'group',
        childSessionId: child,
        targetId: group.groupId,
        memberId: group.memberId,
      },
    ]);
    const row = db
      .prepare(
        'SELECT owner_user_id,child_session_id,target_member_id,grant_id,state FROM collaboration_bridge_bindings WHERE id=?',
      )
      .get(id) as any;
    expect(row).toMatchObject({
      child_session_id: child,
      target_member_id: group.memberId,
      state: 'active',
    });
    expect(row.grant_id).toBeTruthy();
    expect((await f.snapshot(group.groupId)).messages).toEqual(before.messages);
    await f.json(
      await f.call('/api/admin/users', 'POST', {
        username: 'bridge_foreign_owner',
        password: f.credentials.password,
        role: 'admin',
        must_change_password: false,
      }),
    );
    const foreignLogin = await fetch(f.origin + '/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'bridge_foreign_owner',
        password: f.credentials.password,
      }),
    });
    expect(foreignLogin.status).toBe(200);
    const foreignCookie = foreignLogin.headers.get('set-cookie')!.split(';')[0];
    await foreignLogin.body?.cancel();
    const foreignCall = (url: string, method = 'GET') =>
      fetch(f.origin + url, { method, headers: { Cookie: foreignCookie } });
    expect((await foreignCall(base)).status).toBe(404);
    expect((await foreignCall(base + '/' + id, 'DELETE')).status).toBe(404);
    const live = await f.snapshot(group.groupId);
    expect(
      (
        await f.call(
          `/api/bot-groups/${group.groupId}/members/${group.memberId}`,
          'PATCH',
          { state: 'removed', expected_revision: live.revision },
        )
      ).status,
    ).toBe(200);
    expect((await f.json<any>(await f.call(base))).bindings).toEqual([]);
    expect(
      (await f.call(`/api/collaboration/not-the-root/bridges/${id}`, 'DELETE'))
        .status,
    ).toBe(404);
    expect((await f.call(base + '/' + id, 'DELETE')).status).toBe(204);
    expect((await f.json<any>(await f.call(base))).bindings).toEqual([]);
    expect(
      JSON.stringify((await f.snapshot(group.groupId)).messages),
    ).not.toContain('SYNTHETIC_PRIVATE_RESULT');
    const childInput = db
      .prepare(
        "SELECT request_id FROM product_session_inputs WHERE session_id=? AND state='completed' ORDER BY created_at LIMIT 1",
      )
      .get(child) as { request_id: string };
    f.setModel(() => ({ hold: true }));
    const goalResponse = await f.json<any>(
      await f.call('/api/goals', 'POST', {
        workspace_jid: jid,
        objective: 'Synthetic Goal requires an approved artifact.',
        completion_criteria: ['artifact_contains:GOAL_EVIDENCE'],
        budget_max_runs: 2,
        runtime: 'node-durable',
      }),
    );
    const goal = goalResponse.goal;
    await waitFor(
      () =>
        f.held.size > 0 &&
        !!db!
          .prepare(
            "SELECT 1 FROM goal_execution_contexts c JOIN task_runs r ON r.id=c.run_id WHERE c.goal_id=? AND r.status='running'",
          )
          .get(goal.id),
      60000,
    );
    const requestsBeforeBinding = f.requests.length;
    const goalCreated = await f.call(base + '/goal', 'POST', {
      childSessionId: child,
      goalId: goal.id,
    });
    expect(goalCreated.status).toBe(201);
    const goalBinding = (await f.json<any>(goalCreated)).id;
    expect(
      (
        await foreignCall(
          base +
            '/' +
            goalBinding +
            '/receipts/' +
            encodeURIComponent(childInput.request_id),
        )
      ).status,
    ).toBe(404);
    const visibleGoalBinding = (
      await f.json<any>(await f.call(base))
    ).bindings.find((entry: any) => entry.id === goalBinding);
    expect(visibleGoalBinding.responsibility).toEqual({
      execution: 'evidence-and-cancel-only',
      goalBudget: 'scheduler-runs',
      childBudget: 'tree',
      historicalChildUsage: 'not-retroactive',
      approvals: 'not-inherited',
    });
    const receiptResponse = await f.call(
      base +
        '/' +
        goalBinding +
        '/receipts/' +
        encodeURIComponent(childInput.request_id),
    );
    expect(receiptResponse.status).toBe(200);
    const native = (await f.json<any>(receiptResponse)).receipt;
    expect(native).toMatchObject({ requestId: childInput.request_id });
    expect(native.taskId).toBeGreaterThan(0);
    expect(native.answerEntryId).toBeGreaterThan(0);
    expect(native.resultDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(f.requests).toHaveLength(requestsBeforeBinding);
    const currentGoal = (
      await f.json<any>(await f.call('/api/goals/' + goal.id))
    ).goal;
    expect(currentGoal.status).not.toBe('completed');
    const cancelled = await f.call('/api/goals/' + goal.id, 'PATCH', {
      status: 'cancelled',
      expected_revision: currentGoal.revision,
    });
    expect(cancelled.status).toBe(200);
    const cancellation = await f.json<any>(cancelled);
    expect(cancellation.goal.status).toBe('cancelled');
    expect(cancellation.collaboration_stops).toHaveLength(1);
    expect(cancellation.collaboration_stops[0].state).toBe('stopped');
    expect(
      (
        db
          .prepare(
            'SELECT state FROM collaboration_tree_controls WHERE root_session_id=?',
          )
          .get(parent) as any
      ).state,
    ).toBe('stopped');
    expect(
      (
        await f.call(
          base +
            '/' +
            goalBinding +
            '/receipts/' +
            encodeURIComponent(childInput.request_id),
        )
      ).status,
    ).toBe(404);
  } finally {
    db?.close();
    await f.dispose();
  }
}, 180000);

test('cancelling an explicitly bound Goal fences the running tree before Goal cancellation', async () => {
  const faultRoot = fs.mkdtempSync(
    path.join(os.tmpdir(), 'goal-stop-uncertain-'),
  );
  const preload = path.join(faultRoot, 'stop.mjs');
  const orderProofPath = path.join(faultRoot, 'order.json');
  const moduleUrl = pathToFileURL(
    path.join(process.cwd(), 'dist/personal-agent/product-runtime.js'),
  ).href;
  fs.writeFileSync(
    preload,
    `import { ProductRuntimeService } from ${JSON.stringify(moduleUrl)};
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
const original = ProductRuntimeService.prototype.stopCollaborationTree;
let first = true;
ProductRuntimeService.prototype.stopCollaborationTree = async function (...args) {
  if (first) {
    const db = new DatabaseSync('data/db/messages.db', { readOnly: true });
    const row = db.prepare("SELECT g.status AS goal_status,i.state AS intent_state FROM collaboration_goal_cancel_intents i JOIN personal_goals g ON g.id=i.goal_id WHERE i.request_id=?").get(args[0].requestId);
    db.close();
    fs.writeFileSync(${JSON.stringify(orderProofPath)}, JSON.stringify(row));
    if (row?.goal_status !== 'cancelled' || row?.intent_state !== 'pending') throw Error('GOAL_FENCE_ORDER_INVALID');
  }
  const receipt = await original.apply(this, args);
  if (first) { first = false; return { ...receipt, state: 'uncertain' }; }
  return receipt;
};
`,
  );
  const environment = {
    COLLABORATION_THREADS_V1: 'true',
    MINICLAW_PERSONAL_GOALS: 'true',
  };
  const f = await botHandoffHttpFixture(preload, environment);
  let db: Database.Database | undefined;
  try {
    const options = await f.json<any>(await f.call('/api/bot-groups/options'));
    const jid = options.workspaces[0].jid;
    const parent = (
      await f.json<any>(
        await f.call(
          `/api/groups/${encodeURIComponent(jid)}/sessions`,
          'POST',
          { name: 'Cancellation parent', runtime: 'node-durable' },
        ),
      )
    ).session.id;
    f.setModel((body) => {
      const messages = JSON.stringify(body.messages);
      if (
        messages.includes('RUNNING_CHILD_TASK') ||
        body.messages.some((m) => m.role === 'tool')
      )
        return { hold: true };
      return {
        tool: {
          name: 'spawn_agent',
          arguments: { task: 'RUNNING_CHILD_TASK', context: { mode: 'none' } },
        },
      };
    });
    await f.json(
      await f.call('/api/messages', 'POST', {
        chatJid: jid,
        agentId: parent,
        requestId: randomUUID(),
        content: 'Start a private child.',
        followUpBehavior: 'queue',
      }),
    );
    db = new Database(path.join(f.root, 'data/db/messages.db'), {
      readonly: true,
    });
    let child = '';
    await waitFor(() => {
      const row = db!
        .prepare(
          "SELECT child_thread_id FROM collaboration_spawns WHERE parent_thread_id=? AND state='submitted'",
        )
        .get(parent) as { child_thread_id: string } | undefined;
      child = row?.child_thread_id ?? '';
      return !!child && f.held.size > 0;
    }, 60000);
    f.setModel(() => ({ hold: true }));
    const response = await f.json<any>(
      await f.call('/api/goals', 'POST', {
        workspace_jid: jid,
        objective: 'Stop the running synthetic Goal.',
        completion_criteria: ['artifact_contains:COMPLETE'],
        budget_max_runs: 2,
        runtime: 'node-durable',
      }),
    );
    const goal = response.goal;
    await waitFor(
      () =>
        !!db!
          .prepare(
            "SELECT 1 FROM goal_execution_contexts c JOIN task_runs r ON r.id=c.run_id WHERE c.goal_id=? AND r.status='running'",
          )
          .get(goal.id),
      60000,
    );
    const base = `/api/collaboration/${parent}/bridges`;
    expect(
      (
        await f.call(base + '/goal', 'POST', {
          childSessionId: child,
          goalId: goal.id,
        })
      ).status,
    ).toBe(201);
    await f.stop('SIGKILL');
    environment.COLLABORATION_THREADS_V1 = 'false';
    await f.start(preload);
    const current = (await f.json<any>(await f.call('/api/goals/' + goal.id)))
      .goal;
    expect(
      (
        await f.call('/api/goals/' + goal.id, 'PATCH', {
          status: 'cancelled',
          expected_revision: current.revision + 1,
        })
      ).status,
    ).toBe(409);
    expect(
      (
        db
          .prepare(
            'SELECT state FROM collaboration_tree_controls WHERE root_session_id=?',
          )
          .get(parent) as any
      ).state,
    ).toBe('active');
    const cancelled = await f.call('/api/goals/' + goal.id, 'PATCH', {
      status: 'cancelled',
      expected_revision: current.revision,
    });
    expect(cancelled.status).toBe(202);
    const result = await f.json<any>(cancelled);
    expect(result.goal.status).toBe('cancelled');
    expect(result.collaboration_stops).toHaveLength(1);
    expect(result.collaboration_stops[0].state).toBe('uncertain');
    expect(result.code).toBe('GOAL_COLLABORATION_STOP_PENDING');
    expect(JSON.parse(fs.readFileSync(orderProofPath, 'utf8'))).toEqual({
      goal_status: 'cancelled',
      intent_state: 'pending',
    });
    expect(
      (
        db
          .prepare(
            'SELECT state FROM collaboration_goal_cancel_intents WHERE goal_id=?',
          )
          .get(goal.id) as any
      ).state,
    ).toBe('uncertain');
    const repeated = await f.call('/api/goals/' + goal.id, 'PATCH', {
      status: 'cancelled',
      expected_revision: current.revision,
    });
    expect(repeated.status).toBe(200);
    const replay = await f.json<any>(repeated);
    expect(replay.goal.status).toBe('cancelled');
    expect(replay.collaboration_stops[0].state).toBe('stopped');
    expect(replay.collaboration_stops[0].stopId).toBe(
      result.collaboration_stops[0].stopId,
    );
    expect(replay.collaboration_stops[0].requestId).toBe(
      result.collaboration_stops[0].requestId,
    );
    if (process.env.MINICLAW_BRIDGE_PROOF_DIR) {
      fs.mkdirSync(process.env.MINICLAW_BRIDGE_PROOF_DIR, {
        recursive: true,
        mode: 0o700,
      });
      fs.writeFileSync(
        path.join(
          process.env.MINICLAW_BRIDGE_PROOF_DIR,
          'goal-cancel-uncertain.json',
        ),
        JSON.stringify(
          {
            order: JSON.parse(fs.readFileSync(orderProofPath, 'utf8')),
            first: result.collaboration_stops,
            retry: replay.collaboration_stops,
            goalStatus: replay.goal.status,
          },
          null,
          2,
        ) + '\n',
        { mode: 0o600 },
      );
    }

    expect(
      (
        db
          .prepare(
            'SELECT state FROM collaboration_goal_cancel_intents WHERE goal_id=?',
          )
          .get(goal.id) as any
      ).state,
    ).toBe('stopped');

    expect(
      (
        db
          .prepare(
            'SELECT state FROM collaboration_tree_controls WHERE root_session_id=?',
          )
          .get(parent) as any
      ).state,
    ).toBe('stopped');
    expect(
      (
        db
          .prepare('SELECT status FROM collaboration_threads WHERE thread_id=?')
          .get(child) as any
      ).status,
    ).toBe('cancelled');
    expect((await f.call(base)).status).toBe(404);
    expect(
      (
        db
          .prepare(
            "SELECT count(*) AS n FROM collaboration_bridge_bindings WHERE root_session_id=? AND kind='goal' AND state='active'",
          )
          .get(parent) as any
      ).n,
    ).toBe(0);
  } finally {
    db?.close();
    await f.dispose();
    fs.rmSync(faultRoot, { recursive: true, force: true });
  }
}, 180000);
