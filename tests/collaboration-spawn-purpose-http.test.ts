// Real Product HTTP + Node Pi Durable; provider and elapsed completion time are synthetic.
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import {
  botHandoffHttpFixture,
  waitFor,
} from './helpers/bot-handoff-http-fixture.js';

const preload = path.join(
  process.cwd(),
  'tests/helpers/retention-fast-maintenance.mjs',
);

async function setupParent(
  f: Awaited<ReturnType<typeof botHandoffHttpFixture>>,
) {
  const groups = await f.json<{
    groups: Record<string, { execution_mode?: string }>;
  }>(await f.call('/api/groups'));
  const jid = Object.keys(groups.groups).find(
    (id) =>
      id.startsWith('web:') && groups.groups[id].execution_mode === 'host',
  );
  expect(jid).toBeTruthy();
  const created = await f.json<{ session: { id: string } }>(
    await f.call(`/api/groups/${encodeURIComponent(jid!)}/sessions`, 'POST', {
      name: 'long-lived dot',
      runtime: 'node-durable',
    }),
  );
  return { jid: jid!, parent: created.session.id };
}

test('spawning 3 ephemeral helpers under 1 long-lived Dot creates 0 extra profiles, isolates Mem0/grants, blocks referenced cleanup, and preserves receipts after folding', async () => {
  const f = await botHandoffHttpFixture(preload, {
    COLLABORATION_THREADS_V1: 'true',
  });
  try {
    const { jid, parent } = await setupParent(f);
    const filename = path.join(f.root, 'data/db/messages.db');
    const initialProfiles = await f.json<{ profiles: unknown[] }>(
      await f.call('/api/agent-profiles'),
    );
    expect(initialProfiles.profiles).toHaveLength(1);

    const spawnedTasks = new Set<string>();
    f.setModel((body) => {
      const users = body.messages
        .filter((m) => m.role === 'user')
        .map((m) =>
          typeof m.content === 'string' ? m.content : JSON.stringify(m.content),
        )
        .join('\n');
      if (users.includes('ephemeral helper one'))
        return { text: 'HELPER_ONE_DONE' };
      if (users.includes('ephemeral helper two'))
        return { text: 'HELPER_TWO_DONE' };
      if (users.includes('ephemeral helper three'))
        return { text: 'HELPER_THREE_DONE' };
      if (body.messages.at(-1)?.role === 'tool')
        return { text: 'PARENT_SPAWNED' };
      for (const [marker, task, explicit] of [
        ['Delegate helper 1', 'ephemeral helper one', true],
        ['Delegate helper 2', 'ephemeral helper two', false],
        ['Delegate helper 3', 'ephemeral helper three', true],
      ] as const) {
        if (users.includes(marker) && !spawnedTasks.has(task)) {
          spawnedTasks.add(task);
          return {
            tool: {
              name: 'spawn_agent',
              arguments: explicit
                ? {
                    task,
                    purpose: 'helper',
                    retention_policy: 'ephemeral',
                    context: { mode: 'none' },
                  }
                : { task, context: { mode: 'none' } },
            },
          };
        }
      }
      return { text: 'PARENT_READY' };
    });

    for (const content of [
      'Delegate helper 1',
      'Delegate helper 2',
      'Delegate helper 3',
    ]) {
      expect(
        (
          await f.call('/api/messages', 'POST', {
            chatJid: jid,
            agentId: parent,
            requestId: randomUUID(),
            content,
            followUpBehavior: 'queue',
          })
        ).status,
      ).toBe(200);
    }

    const base = `/api/groups/${encodeURIComponent(jid)}/sessions/${parent}/collaboration`;
    let threads: Array<{
      thread_id: string;
      status: string;
      helper: { retention: string; revision: number; archived: boolean };
      policy: { version: number; purpose: string; retention_policy: string };
    }> = [];
    await waitFor(async () => {
      const res = await f.call(base);
      if (!res.ok) return false;
      const data = (await res.json()) as { tree?: { threads: typeof threads } };
      threads = data.tree?.threads ?? [];
      return (
        threads.length === 3 && threads.every((t) => t.status === 'completed')
      );
    }, 90000);

    for (const thread of threads) {
      expect(thread.policy).toEqual({
        version: 1,
        purpose: 'helper',
        retention_policy: 'ephemeral',
      });
      expect(thread.helper).toMatchObject({
        version: 1,
        purpose: 'task',
        retention: 'default',
        revision: 0,
        archived: false,
      });
    }

    // Trigger parent turn so all 3 FINAL notices are consumed & settled.
    expect(
      (
        await f.call('/api/messages', 'POST', {
          chatJid: jid,
          agentId: parent,
          requestId: randomUUID(),
          content: 'Summarize helper results.',
          followUpBehavior: 'queue',
        })
      ).status,
    ).toBe(200);
    await waitFor(() => {
      const probe = new DatabaseSync(filename, { readOnly: true });
      try {
        const settled = probe
          .prepare(
            `SELECT count(*) AS n FROM collaboration_messages m
             JOIN collaboration_delivery_receipts d ON d.message_id=m.id
             WHERE m.root_session_id=? AND m.kind='FINAL' AND m.state='completed' AND d.state='completed'`,
          )
          .get(parent) as { n: number };
        return settled.n === 3;
      } finally {
        probe.close();
      }
    }, 30000);

    // 0 extra permanent Dot Profiles, isolated workspaces, no Mem0/device/MCP leaks on children.
    const profilesAfter = await f.json<{ profiles: unknown[] }>(
      await f.call('/api/agent-profiles'),
    );
    expect(profilesAfter.profiles).toHaveLength(1);
    const groupsAfter = await f.json<{ groups: Record<string, unknown> }>(
      await f.call('/api/groups'),
    );
    expect(
      Object.keys(groupsAfter.groups).some((id) =>
        id.startsWith('web:collaboration-'),
      ),
    ).toBe(false);

    const childRequests = f.requests.filter((r) =>
      JSON.stringify(r.messages.filter((m) => m.role === 'user')).includes(
        'ephemeral helper',
      ),
    );
    expect(childRequests).toHaveLength(3);
    for (const req of childRequests) {
      const toolNames = (req.tools ?? []).map((t) => t.function.name);
      expect(toolNames).not.toContain('personal_memory');
      expect(toolNames).not.toContain('list_personal_devices');
      expect(toolNames).not.toContain('read_device_file');
      expect(toolNames).not.toContain('read_file');
      expect(toolNames).not.toContain('artifact');
      expect(toolNames).not.toContain('spawn_agent');
    }

    const childIds = threads.map((t) => t.thread_id);
    const dbCheck = new DatabaseSync(filename);
    expect(
      (
        dbCheck.prepare('SELECT count(*) AS n FROM agent_profiles').get() as {
          n: number;
        }
      ).n,
    ).toBe(1);
    for (const childId of childIds) {
      expect(
        (
          dbCheck
            .prepare(
              'SELECT count(*) AS n FROM mem0_private_capture_intents WHERE input_id IN (SELECT id FROM product_session_inputs WHERE session_id=?)',
            )
            .get(childId) as { n: number }
        ).n,
      ).toBe(0);
      expect(
        (
          dbCheck
            .prepare(
              'SELECT count(*) AS n FROM mem0_private_recall_snapshots WHERE input_id IN (SELECT id FROM product_session_inputs WHERE session_id=?)',
            )
            .get(childId) as { n: number }
        ).n,
      ).toBe(0);
    }

    // Age all 3 children, mark child 0 and child 2 read (leaving child 1 unread),
    // and attach an uncertain wait subscription dependency referencing child 2's FINAL.
    for (const childId of childIds) {
      dbCheck
        .prepare(
          "UPDATE collaboration_threads SET completed_at='2020-01-01T00:00:00.000Z' WHERE thread_id=?",
        )
        .run(childId);
    }
    const seed = dbCheck
      .prepare(
        `SELECT s.source_input_id, t.owner_user_id FROM collaboration_spawns s
         JOIN collaboration_threads t ON t.thread_id=s.parent_thread_id
         WHERE s.parent_thread_id=? LIMIT 1`,
      )
      .get(parent) as { source_input_id: string; owner_user_id: string };
    const child2Final = dbCheck
      .prepare(
        "SELECT id FROM collaboration_messages WHERE sender_session_id=? AND kind='FINAL'",
      )
      .get(childIds[2]) as { id: string };
    dbCheck
      .prepare(
        `INSERT INTO collaboration_wait_subscriptions
         (id,root_session_id,owner_user_id,source_input_id,source_tool_task_id,source_generation_id,source_call_id,cancel_epoch,native_request_id,message_id,state,created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        'wait-dep',
        parent,
        seed.owner_user_id,
        seed.source_input_id,
        'tool-dep',
        'gen-dep',
        'call-dep',
        0,
        `wait-dep:${randomUUID()}`,
        child2Final.id,
        'uncertain',
        Date.now(),
      );
    dbCheck.close();

    const projectionBeforeRead = await f.json<{
      tree: {
        notices: Array<{ child_session_id: string; revision: number }>;
      };
    }>(await f.call(base));
    for (const target of [childIds[0], childIds[2]]) {
      const maxRev = Math.max(
        ...projectionBeforeRead.tree.notices
          .filter((n) => n.child_session_id === target)
          .map((n) => n.revision),
      );
      expect(
        (
          await f.call(`${base}/children/${target}/read`, 'POST', {
            throughRevision: maxRev,
          })
        ).status,
      ).toBe(200);
    }

    const tickFile = path.join(f.root, '.retention-maintenance-ticks');
    const ticks = () =>
      fs.existsSync(tickFile) ? Number(fs.readFileSync(tickFile, 'utf8')) : 0;
    const t0 = ticks();
    await waitFor(() => ticks() > t0, 10000);

    // Child 0 (read + unreferenced) folds; Child 1 (unread) & Child 2 (wait dependency) stay unarchived.
    await waitFor(async () => {
      const snap = await f.json<{ tree: { threads: typeof threads } }>(
        await f.call(base),
      );
      const byId = new Map(snap.tree.threads.map((t) => [t.thread_id, t]));
      return byId.get(childIds[0])?.helper.archived === true;
    }, 15000);
    const midSnap = await f.json<{ tree: { threads: typeof threads } }>(
      await f.call(base),
    );
    const midById = new Map(midSnap.tree.threads.map((t) => [t.thread_id, t]));
    expect(midById.get(childIds[1])?.helper.archived).toBe(false);
    expect(midById.get(childIds[2])?.helper.archived).toBe(false);

    // Clear the wait dependency on child 2 and mark child 1 read; both then fold.
    const dbClear = new DatabaseSync(filename);
    dbClear
      .prepare(
        "UPDATE collaboration_wait_subscriptions SET state='completed' WHERE id='wait-dep'",
      )
      .run();
    dbClear.close();
    const child1Rev = Math.max(
      ...projectionBeforeRead.tree.notices
        .filter((n) => n.child_session_id === childIds[1])
        .map((n) => n.revision),
    );
    expect(
      (
        await f.call(`${base}/children/${childIds[1]}/read`, 'POST', {
          throughRevision: child1Rev,
        })
      ).status,
    ).toBe(200);

    await waitFor(async () => {
      const snap = await f.json<{ tree: { threads: typeof threads } }>(
        await f.call(base),
      );
      return snap.tree.threads.every((t) => t.helper.archived === true);
    }, 15000);

    // Native receipts and child messages/results remain preserved after folding.
    for (const childId of childIds) {
      const detail = await f.json<{
        messages: unknown[];
        toolReceipts: { availability: string };
      }>(await f.call(`${base}/children/${childId}`));
      expect(detail.messages.length).toBeGreaterThan(0);
      expect(detail.toolReceipts.availability).toBe('available');
    }
    const dbFinal = new DatabaseSync(filename, { readOnly: true });
    expect(
      (
        dbFinal
          .prepare(
            "SELECT count(*) AS n FROM collaboration_messages WHERE root_session_id=? AND kind='FINAL' AND state='completed'",
          )
          .get(parent) as { n: number }
      ).n,
    ).toBe(3);
    dbFinal.close();
  } finally {
    await f.dispose();
  }
}, 240_000);

test('rejects invalid persistent/ephemeral policy and keeps persistent_thread & owner-kept helpers visible and continuable across restart', async () => {
  const f = await botHandoffHttpFixture(preload, {
    COLLABORATION_THREADS_V1: 'true',
  });
  try {
    const { jid, parent } = await setupParent(f);
    const filename = path.join(f.root, 'data/db/messages.db');

    let invalidAttempted = false;
    let persistentSpawned = false;
    let ephemeralSpawned = false;
    f.setModel((body) => {
      const users = body.messages
        .filter((m) => m.role === 'user')
        .map((m) =>
          typeof m.content === 'string' ? m.content : JSON.stringify(m.content),
        )
        .join('\n');
      if (users.includes('persistent task'))
        return { text: 'PERSISTENT_INITIAL_DONE' };
      if (users.includes('Continue persistent thread after restart'))
        return { text: 'PERSISTENT_CONTINUED_DONE' };
      if (users.includes('ephemeral task to keep'))
        return { text: 'EPHEMERAL_INITIAL_DONE' };
      if (body.messages.at(-1)?.role === 'tool')
        return { text: 'PARENT_TURN_DONE' };
      if (users.includes('Try invalid policy') && !invalidAttempted) {
        invalidAttempted = true;
        return {
          tool: {
            name: 'spawn_agent',
            arguments: {
              task: 'contradictory child',
              purpose: 'persistent_thread',
              retention_policy: 'ephemeral',
              context: { mode: 'none' },
            },
          },
        };
      }
      if (users.includes('Spawn persistent thread') && !persistentSpawned) {
        persistentSpawned = true;
        return {
          tool: {
            name: 'spawn_agent',
            arguments: {
              task: 'persistent task',
              purpose: 'persistent_thread',
              retention_policy: 'kept',
              context: { mode: 'none' },
            },
          },
        };
      }
      if (users.includes('Spawn ephemeral helper') && !ephemeralSpawned) {
        ephemeralSpawned = true;
        return {
          tool: {
            name: 'spawn_agent',
            arguments: {
              task: 'ephemeral task to keep',
              purpose: 'helper',
              retention_policy: 'ephemeral',
              context: { mode: 'none' },
            },
          },
        };
      }
      return { text: 'PARENT_DONE' };
    });

    // 1. Invalid policy (persistent_thread + ephemeral) creates 0 child threads.
    expect(
      (
        await f.call('/api/messages', 'POST', {
          chatJid: jid,
          agentId: parent,
          requestId: randomUUID(),
          content: 'Try invalid policy',
          followUpBehavior: 'queue',
        })
      ).status,
    ).toBe(200);
    await waitFor(
      () =>
        invalidAttempted &&
        f.requests.some((r) => r.messages.some((m) => m.role === 'tool')),
      30000,
    );
    const base = `/api/groups/${encodeURIComponent(jid)}/sessions/${parent}/collaboration`;
    const afterInvalid = await f.json<{ tree: unknown }>(await f.call(base));
    expect(afterInvalid.tree).toBeNull();

    // 2. Spawn persistent_thread + ephemeral helper.
    for (const content of [
      'Spawn persistent thread',
      'Spawn ephemeral helper',
    ]) {
      expect(
        (
          await f.call('/api/messages', 'POST', {
            chatJid: jid,
            agentId: parent,
            requestId: randomUUID(),
            content,
            followUpBehavior: 'queue',
          })
        ).status,
      ).toBe(200);
    }

    let threads: Array<{
      thread_id: string;
      status: string;
      helper: { retention: string; revision: number; archived: boolean };
      policy: { version: number; purpose: string; retention_policy: string };
    }> = [];
    await waitFor(async () => {
      const res = await f.call(base);
      if (!res.ok) return false;
      const data = (await res.json()) as { tree?: { threads: typeof threads } };
      threads = data.tree?.threads ?? [];
      return (
        threads.length === 2 && threads.every((t) => t.status === 'completed')
      );
    }, 60000);

    const persistent = threads.find(
      (t) => t.policy.purpose === 'persistent_thread',
    )!;
    const ephemeral = threads.find((t) => t.policy.purpose === 'helper')!;
    expect(persistent.policy).toEqual({
      version: 1,
      purpose: 'persistent_thread',
      retention_policy: 'kept',
    });
    expect(persistent.helper).toMatchObject({
      retention: 'kept',
      revision: 1,
      archived: false,
    });
    expect(ephemeral.policy).toEqual({
      version: 1,
      purpose: 'helper',
      retention_policy: 'ephemeral',
    });
    expect(ephemeral.helper).toMatchObject({
      retention: 'default',
      revision: 0,
      archived: false,
    });

    // Owner explicitly keeps the ephemeral helper.
    expect(
      (
        await f.call(
          `${base}/children/${ephemeral.thread_id}/retention`,
          'POST',
          {
            retention: 'kept',
            expectedRevision: 0,
          },
        )
      ).status,
    ).toBe(200);

    // Settle FINALs, age completed_at, mark read, and run maintenance ticks.
    expect(
      (
        await f.call('/api/messages', 'POST', {
          chatJid: jid,
          agentId: parent,
          requestId: randomUUID(),
          content: 'Acknowledge both threads.',
          followUpBehavior: 'queue',
        })
      ).status,
    ).toBe(200);
    await waitFor(() => {
      const probe = new DatabaseSync(filename, { readOnly: true });
      try {
        return (
          (
            probe
              .prepare(
                "SELECT count(*) AS n FROM collaboration_messages m JOIN collaboration_delivery_receipts d ON d.message_id=m.id WHERE m.root_session_id=? AND m.kind='FINAL' AND m.state='completed' AND d.state='completed'",
              )
              .get(parent) as { n: number }
          ).n === 2
        );
      } finally {
        probe.close();
      }
    }, 30000);

    const dbAge = new DatabaseSync(filename);
    for (const id of [persistent.thread_id, ephemeral.thread_id]) {
      dbAge
        .prepare(
          "UPDATE collaboration_threads SET completed_at='2020-01-01T00:00:00.000Z' WHERE thread_id=?",
        )
        .run(id);
    }
    dbAge.close();

    const preRead = await f.json<{
      tree: { notices: Array<{ child_session_id: string; revision: number }> };
    }>(await f.call(base));
    for (const id of [persistent.thread_id, ephemeral.thread_id]) {
      const maxRev = Math.max(
        ...preRead.tree.notices
          .filter((n) => n.child_session_id === id)
          .map((n) => n.revision),
      );
      expect(
        (
          await f.call(`${base}/children/${id}/read`, 'POST', {
            throughRevision: maxRev,
          })
        ).status,
      ).toBe(200);
    }

    const tickFile = path.join(f.root, '.retention-maintenance-ticks');
    const ticks = () =>
      fs.existsSync(tickFile) ? Number(fs.readFileSync(tickFile, 'utf8')) : 0;
    const t0 = ticks();
    await waitFor(() => ticks() > t0, 10000);

    // Restart server and verify both remain visible & kept, and persistent_thread continues in the same context.
    await f.stop();
    await f.start(preload);

    const afterRestart = await f.json<{ tree: { threads: typeof threads } }>(
      await f.call(base),
    );
    const persistentAfter = afterRestart.tree.threads.find(
      (t) => t.thread_id === persistent.thread_id,
    )!;
    const ephemeralAfter = afterRestart.tree.threads.find(
      (t) => t.thread_id === ephemeral.thread_id,
    )!;
    expect(persistentAfter.helper).toMatchObject({
      retention: 'kept',
      archived: false,
    });
    expect(persistentAfter.policy).toEqual({
      version: 1,
      purpose: 'persistent_thread',
      retention_policy: 'kept',
    });
    expect(ephemeralAfter.helper).toMatchObject({
      retention: 'kept',
      archived: false,
    });

    const followup = await f.call(
      `${base}/children/${persistent.thread_id}/followup`,
      'POST',
      {
        requestId: 'persistent-continue-1',
        userIntent: 'followup',
        content: 'Continue persistent thread after restart',
      },
    );
    expect(followup.status).toBe(200);

    await waitFor(() => {
      const probe = new DatabaseSync(filename, { readOnly: true });
      try {
        return (
          (
            probe
              .prepare(
                "SELECT count(*) AS n FROM collaboration_messages WHERE sender_session_id=? AND kind='FINAL'",
              )
              .get(persistent.thread_id) as { n: number }
          ).n === 2
        );
      } finally {
        probe.close();
      }
    }, 30000);

    const dbCheck = new DatabaseSync(filename, { readOnly: true });
    expect(
      (
        dbCheck.prepare('SELECT count(*) AS n FROM agent_profiles').get() as {
          n: number;
        }
      ).n,
    ).toBe(1);
    dbCheck.close();
  } finally {
    await f.dispose();
  }
}, 240_000);
