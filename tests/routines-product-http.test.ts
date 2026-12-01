// Real Node HTTP, authentication, Goal and Scheduler database; provider is synthetic.
import path from 'node:path';
import Database from 'better-sqlite3';
import { expect, test } from 'vitest';
import { botHandoffHttpFixture } from './helpers/bot-handoff-http-fixture.js';

test('routine preview is read-only and confirmation atomically creates one scheduled Goal', async () => {
  const f = await botHandoffHttpFixture(undefined, {
    MINICLAW_PERSONAL_GOALS: 'true',
  });
  let raw: Database.Database | undefined;
  try {
    const data = await f.json<{
      groups: Record<
        string,
        { execution_mode?: string; agent_profile_id?: string }
      >;
    }>(await f.call('/api/groups'));
    const entry = Object.entries(data.groups).find(
      ([jid, group]) =>
        jid.startsWith('web:') &&
        group.execution_mode === 'host' &&
        group.agent_profile_id,
    );
    expect(entry).toBeDefined();
    const [workspaceJid, group] = entry!;
    raw = new Database(path.join(f.root, 'data/db/messages.db'), {
      readonly: true,
    });
    const counts = () =>
      Object.fromEntries(
        [
          'personal_goals',
          'scheduled_tasks',
          'task_runs',
          'routine_confirmation_receipts',
        ].map((table) => [
          table,
          (
            raw!.prepare(`SELECT count(*) AS n FROM ${table}`).get() as {
              n: number;
            }
          ).n,
        ]),
      );
    const before = counts();
    const draft = {
      timezone: 'America/New_York',
      schedule: { kind: 'interval', milliseconds: 3_600_000 },
      workspaceJid,
      targetDotId: group.agent_profile_id,
      objective: 'Prepare a synthetic routine report',
      completionCriteria: ['Report prepared'],
      budget: { maxRuns: 3 },
      requestedPermissions: [],
      destination: { kind: 'goal-session' },
    };
    f.setModel(() => ({
      text: JSON.stringify({
        objective: draft.objective,
        schedule: draft.schedule,
      }),
    }));
    const parsed = await f.json<{
      candidate: { objective: string; schedule: typeof draft.schedule };
    }>(
      await f.call('/api/routines/parse', 'POST', {
        description: 'Every hour prepare a synthetic routine report',
        timezone: draft.timezone,
        workspaceJid,
        targetDotId: group.agent_profile_id,
      }),
    );
    expect(parsed.candidate).toEqual({
      objective: draft.objective,
      schedule: draft.schedule,
    });
    expect(counts()).toEqual(before);
    expect(f.requests).toHaveLength(1);
    const anonymous = await fetch(f.origin + '/api/routines/preview', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ draft }),
    });
    expect(anonymous.status).toBe(401);
    const previewResponse = await f.call('/api/routines/preview', 'POST', {
      draft,
    });
    expect(previewResponse.status).toBe(200);
    expect(previewResponse.headers.get('cache-control')).toContain('no-store');
    const result = await f.json<{
      preview: {
        referenceTime: string;
        schedulerTimezone: string;
        occurrences: { utc: string }[];
      };
      token: string;
      previewId: string;
    }>(previewResponse);
    expect(result.previewId).toMatch(/^[a-f0-9]{32}$/);
    expect(
      JSON.parse(
        Buffer.from(result.token.split('.')[0], 'base64url').toString('utf8'),
      ).previewId,
    ).toBe(result.previewId);
    expect(counts()).toEqual(before);
    const body = {
      draft,
      referenceTime: result.preview.referenceTime,
      schedulerTimezone: result.preview.schedulerTimezone,
      token: result.token,
      requestId: 'synthetic-routine-1',
    };
    expect(
      (
        await f.call('/api/routines/confirm', 'POST', {
          ...body,
          token: result.token + 'x',
        })
      ).status,
    ).toBe(409);
    expect(counts()).toEqual(before);
    const [first, second] = await Promise.all([
      f.call('/api/routines/confirm', 'POST', body),
      f.call('/api/routines/confirm', 'POST', {
        ...body,
        requestId: 'different-request-id',
      }),
    ]);
    expect([first.status, second.status].sort()).toEqual([200, 201]);
    const createdResponse = first.status === 201 ? first : second;
    const parallelReplay = first.status === 200 ? first : second;
    expect((await f.json<{ replayed: boolean }>(parallelReplay)).replayed).toBe(
      true,
    );
    const created = await f.json<{
      receipt: { goalId: string; taskId: string };
      replayed: boolean;
    }>(createdResponse);
    expect(created.replayed).toBe(false);
    expect(counts()).toEqual({
      personal_goals: before.personal_goals + 1,
      scheduled_tasks: before.scheduled_tasks + 1,
      task_runs: before.task_runs,
      routine_confirmation_receipts: before.routine_confirmation_receipts + 1,
    });
    const task = raw
      .prepare(
        'SELECT status, next_run, schedule_timezone FROM scheduled_tasks WHERE id=?',
      )
      .get(created.receipt.taskId);
    expect(task).toEqual({
      status: 'active',
      next_run: result.preview.occurrences[0].utc,
      schedule_timezone: draft.timezone,
    });
    const duplicate = await f.json<{
      receipt: typeof created.receipt;
      replayed: boolean;
    }>(await f.call('/api/routines/confirm', 'POST', body));
    expect(duplicate).toEqual({ receipt: created.receipt, replayed: true });
    expect(
      (
        await f.call('/api/routines/confirm', 'POST', {
          ...body,
          draft: { ...draft, objective: 'Different' },
        })
      ).status,
    ).toBe(409);
    await f.stop();
    await f.start();
    const afterRestart = await f.json<{
      receipt: typeof created.receipt;
      replayed: boolean;
    }>(await f.call('/api/routines/confirm', 'POST', body));
    expect(afterRestart).toEqual({ receipt: created.receipt, replayed: true });
    const login = await fetch(f.origin + '/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(f.credentials),
    });
    expect(login.status).toBe(200);
    const newCookie = login.headers.get('set-cookie')!.split(';')[0];
    const newSessionConfirm = await fetch(f.origin + '/api/routines/confirm', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: newCookie },
      body: JSON.stringify({ ...body, requestId: 'new-session-retry' }),
    });
    expect(newSessionConfirm.status).toBe(409);
    const recoveredInNewSession = await fetch(
      f.origin + '/api/routines/resolve',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: newCookie },
        body: JSON.stringify({
          draft,
          referenceTime: body.referenceTime,
          schedulerTimezone: body.schedulerTimezone,
          token: body.token,
        }),
      },
    );
    expect(await recoveredInNewSession.json()).toEqual({
      state: 'committed',
      receipt: created.receipt,
    });

    const resolution = await f.json<{ state: string }>(
      await f.call('/api/routines/resolve', 'POST', {
        draft,
        referenceTime: body.referenceTime,
        schedulerTimezone: body.schedulerTimezone,
        token: body.token,
      }),
    );
    expect(resolution.state).toBe('committed');
    const newPreview = await f.json<{
      preview: typeof result.preview;
      token: string;
      previewId: string;
    }>(await f.call('/api/routines/preview', 'POST', { draft }));
    expect(newPreview.previewId).not.toBe(result.previewId);
    const newBody = {
      draft,
      referenceTime: newPreview.preview.referenceTime,
      schedulerTimezone: newPreview.preview.schedulerTimezone,
      token: newPreview.token,
    };
    const closed = await f.json<{ state: string }>(
      await f.call('/api/routines/resolve', 'POST', newBody),
    );
    expect(closed.state).toBe('closed');
    expect(
      (
        await f.call('/api/routines/confirm', 'POST', {
          ...newBody,
          requestId: 'too-late',
        })
      ).status,
    ).toBe(409);
    const goalBeforePause = raw
      .prepare('SELECT revision FROM personal_goals WHERE id=?')
      .get(created.receipt.goalId) as { revision: number };
    expect(
      (
        await f.call('/api/goals/' + created.receipt.goalId, 'PATCH', {
          status: 'paused',
          expected_revision: goalBeforePause.revision,
        })
      ).status,
    ).toBe(200);
    const goalBeforeResume = raw
      .prepare('SELECT revision FROM personal_goals WHERE id=?')
      .get(created.receipt.goalId) as { revision: number };
    expect(
      (
        await f.call('/api/goals/' + created.receipt.goalId, 'PATCH', {
          status: 'pending',
          expected_revision: goalBeforeResume.revision,
        })
      ).status,
    ).toBe(200);
    expect(counts().task_runs).toBe(before.task_runs);
    const goalPauseAgain = raw
      .prepare('SELECT revision FROM personal_goals WHERE id=?')
      .get(created.receipt.goalId) as { revision: number };
    expect(
      (
        await f.call('/api/goals/' + created.receipt.goalId, 'PATCH', {
          status: 'paused',
          expected_revision: goalPauseAgain.revision,
        })
      ).status,
    ).toBe(200);
    const writer = new Database(path.join(f.root, 'data/db/messages.db'));
    try {
      writer
        .prepare('UPDATE scheduled_tasks SET next_run=? WHERE id=?')
        .run('2000-01-01T00:00:00.000Z', created.receipt.taskId);
    } finally {
      writer.close();
    }
    const expiredGoal = raw
      .prepare('SELECT revision FROM personal_goals WHERE id=?')
      .get(created.receipt.goalId) as { revision: number };
    const deniedGoal = await f.call(
      '/api/goals/' + created.receipt.goalId,
      'PATCH',
      { status: 'pending', expected_revision: expiredGoal.revision },
    );
    expect(deniedGoal.status).toBe(409);
    expect(await deniedGoal.json()).toMatchObject({
      code: 'ROUTINE_SCHEDULE_EXPIRED',
    });
    const beforePause = raw
      .prepare('SELECT revision FROM scheduled_tasks WHERE id=?')
      .get(created.receipt.taskId) as { revision: number };
    expect(
      (
        await f.call('/api/tasks/' + created.receipt.taskId, 'PATCH', {
          status: 'paused',
          expected_revision: beforePause.revision,
        })
      ).status,
    ).toBe(200);
    await f.stop();
    await f.start();
    expect(
      raw
        .prepare('SELECT status FROM scheduled_tasks WHERE id=?')
        .get(created.receipt.taskId),
    ).toEqual({ status: 'paused' });
    const expiredTask = raw
      .prepare('SELECT revision FROM scheduled_tasks WHERE id=?')
      .get(created.receipt.taskId) as { revision: number };
    const deniedTask = await f.call(
      '/api/tasks/' + created.receipt.taskId,
      'PATCH',
      { status: 'active', expected_revision: expiredTask.revision },
    );
    expect(deniedTask.status).toBe(409);
    expect(await deniedTask.json()).toMatchObject({
      code: 'ROUTINE_SCHEDULE_EXPIRED',
    });
    expect(counts().task_runs).toBe(before.task_runs);
    expect(f.requests).toHaveLength(1);
  } finally {
    raw?.close();
    await f.dispose();
  }
}, 300_000);

test('one scheduled wake is admitted once across a product restart', async () => {
  const f = await botHandoffHttpFixture(undefined, {
    MINICLAW_PERSONAL_GOALS: 'true',
  });
  let raw: Database.Database | undefined;
  try {
    const groups = await f.json<{
      groups: Record<
        string,
        { execution_mode?: string; agent_profile_id?: string }
      >;
    }>(await f.call('/api/groups'));
    const entry = Object.entries(groups.groups).find(
      ([jid, group]) =>
        jid.startsWith('web:') &&
        group.execution_mode === 'host' &&
        group.agent_profile_id,
    );
    expect(entry).toBeDefined();
    const [workspaceJid, group] = entry!;
    const instant = new Date(Date.now() + 10_000).toISOString();
    const draft = {
      timezone: 'UTC',
      schedule: { kind: 'once', instant },
      workspaceJid,
      targetDotId: group.agent_profile_id,
      objective: 'Observe a synthetic scheduled wake',
      completionCriteria: ['Report ready'],
      budget: { maxRuns: 2 },
      requestedPermissions: [],
      destination: { kind: 'goal-session' },
    };
    f.setModel(() => ({ hold: true }));
    const preview = await f.json<{
      preview: { referenceTime: string; schedulerTimezone: string };
      token: string;
    }>(await f.call('/api/routines/preview', 'POST', { draft }));
    const created = await f.json<{ receipt: { taskId: string } }>(
      await f.call('/api/routines/confirm', 'POST', {
        draft,
        referenceTime: preview.preview.referenceTime,
        schedulerTimezone: preview.preview.schedulerTimezone,
        token: preview.token,
        requestId: 'wake-proof',
      }),
    );
    raw = new Database(path.join(f.root, 'data/db/messages.db'), {
      readonly: true,
    });
    const runs = () =>
      raw!
        .prepare(
          'SELECT occurrence_key,scheduled_for,trigger_type FROM task_runs WHERE task_id=?',
        )
        .all(created.receipt.taskId) as {
        occurrence_key: string;
        scheduled_for: string;
        trigger_type: string;
      }[];
    expect(runs()).toEqual([]);
    const deadline = Date.now() + 25_000;
    while (!runs().length && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 100));
    expect(runs()).toHaveLength(1);
    expect(runs()[0]).toMatchObject({
      occurrence_key: `${created.receipt.taskId}:${instant}`,
      scheduled_for: instant,
    });
    expect(['scheduled', 'backfill']).toContain(runs()[0].trigger_type);
    await f.stop();
    await f.start();
    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(runs()).toHaveLength(1);
  } finally {
    raw?.close();
    await f.dispose();
  }
}, 180_000);
