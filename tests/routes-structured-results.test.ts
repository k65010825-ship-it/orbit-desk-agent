import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { afterAll, expect, test, vi } from 'vitest';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'routes-results-'));
vi.mock('../src/config.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  DATA_DIR: root,
  STORE_DIR: path.join(root, 'db'),
  GROUPS_DIR: path.join(root, 'groups'),
  WEB_SESSION_SECRET: 'results-test-signing-secret',
}));
vi.mock('../src/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
const db = await import('../src/db.js');
const goals = await import('../src/personal-agent/goal-store.js');
const approvals = await import('../src/personal-agent/approval-store.js');
const artifacts = await import('../src/personal-agent/artifact-effect.js');
const auth = await import('../src/auth.js');
const routes = (await import('../src/routes/results.js')).default;
const notificationRoutes = (
  await import('../src/routes/important-notifications.js')
).default;
const cookies = new Map<string, string>();
afterAll(() => {
  db.closeDatabase();
  fs.rmSync(root, { recursive: true, force: true });
  vi.unstubAllEnvs();
});
test('authenticates live source and attachment ownership on every result revision and retry', async () => {
  vi.stubEnv('MINICLAW_PERSONAL_GOALS', 'true');
  db.initDatabase();
  const now = new Date().toISOString();
  for (const id of ['alice', 'bob']) {
    db.createUser({
      id,
      username: id,
      display_name: id,
      password_hash: 'fixture',
      role: 'admin',
      status: 'active',
      must_change_password: false,
      created_at: now,
      updated_at: now,
    });
    const token = auth.generateSessionToken();
    db.createUserSession({
      id: token,
      user_id: id,
      ip_address: null,
      user_agent: null,
      created_at: now,
      last_active_at: now,
      expires_at: new Date(Date.now() + 3600000).toISOString(),
    });
    cookies.set(id, `miniclaw_session=${auth.signSessionToken(token)}`);
  }
  db.setRegisteredGroup('web:alice', {
    name: 'Alice',
    folder: 'alice',
    created_by: 'alice',
    executionMode: 'host',
    added_at: now,
    is_home: false,
  });
  let taskId = '';
  const goal = goals.createPersonalGoal(
    'alice',
    randomUUID(),
    {
      workspace_jid: 'web:alice',
      objective: 'Report',
      completion_criteria: ['Evidence'],
      budget_max_runs: 2,
    },
    (goal) => {
      const session = randomUUID();
      taskId = randomUUID();
      db.createAgent(
        {
          id: session,
          chat_jid: 'web:alice',
          group_folder: 'alice',
          name: 'Goal',
          prompt: '',
          kind: 'conversation',
          status: 'idle',
          created_by: 'alice',
          created_at: now,
          completed_at: null,
          result_summary: null,
          last_im_jid: null,
          spawned_from_jid: null,
        },
        {
          kind: 'pi-durable',
          providerId: 'fixture',
          configFingerprint: 'frozen',
          goalId: goal.id,
        },
      );
      db.createTask({
        id: taskId,
        chat_jid: 'web:alice',
        group_folder: 'alice',
        prompt: 'Report',
        schedule_type: 'interval',
        schedule_value: '86400000',
        context_mode: 'isolated',
        execution_type: 'agent',
        execution_mode: 'host',
        script_command: null,
        next_run: null,
        status: 'paused',
        created_at: now,
        created_by: 'alice',
      });
      goals.attachAutomaticGoalSession('alice', goal.id, session);
      goals.linkPersonalGoalTask('alice', goal.id, taskId, goal.revision);
      goals.markAutomaticGoalTask(goal.id, taskId);
    },
  );
  const task = db.getTaskById(taskId)!;
  const run = db.createTaskRun({ task, triggerType: 'manual' }).run;
  const claim = db.claimNextTaskRun('fixture', 60000)!;
  db.markTaskRunExecutionStarted(
    claim.id,
    claim.lease_owner,
    claim.lease_token,
  );
  function artifact(toolId: number, content: string) {
    const row = approvals.requestArtifactApproval(
      goal.session_id!,
      toolId,
      content,
      { goalId: goal.id, taskId, runId: run.id },
    );
    approvals.decideProductApproval(
      'alice',
      row.id,
      row.parameters_digest,
      'approve',
      randomUUID(),
    );
    artifacts.executeApprovedArtifact(row.id, 'alice', () => undefined);
    return row.id;
  }
  const id = artifact(1, 'source text'),
    attachment = artifact(2, 'safe attachment');
  async function req(
    url: string,
    user = 'alice',
    method = 'GET',
    body?: unknown,
  ) {
    return routes.request(url, {
      method,
      headers: {
        cookie: cookies.get(user)!,
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  }
  expect((await routes.request(`/${id}`)).status).toBe(401);
  expect((await req(`/${id}`, 'bob')).status).toBe(404);
  const document = {
    version: 1,
    title: 'Report',
    audience: 'private',
    components: [
      { type: 'text', text: '<script>not executable</script>' },
      { type: 'attachment', label: 'Evidence', artifactId: attachment },
    ],
  };
  const input = { expectedRevision: 0, requestId: randomUUID(), document };
  expect((await req(`/${id}`, 'alice', 'PUT', input)).status).toBe(201);
  expect((await req(`/${id}`, 'alice', 'PUT', input)).status).toBe(200);
  expect((await req(`/${id}`, 'bob', 'PUT', input)).status).toBe(409);
  const response = await req(`/${id}/attachments/${attachment}?revision=1`);
  expect(response.status).toBe(200);
  expect(response.headers.get('content-security-policy')).toContain(
    "default-src 'none'",
  );
  expect(await response.text()).toBe('safe attachment');
  expect(
    (await req(`/${id}/attachments/${attachment}?revision=1`, 'bob')).status,
  ).toBe(404);
  expect(
    (
      await req(`/${id}`, 'alice', 'PUT', {
        ...input,
        requestId: randomUUID(),
        document: { ...document, html: '<script />' },
      })
    ).status,
  ).toBe(409);
  // Rich data components (table, chart, reference) serialize and enforce ownership.
  const richDoc = {
    version: 1,
    title: 'Rich Structured Result',
    audience: 'private',
    components: [
      { type: 'text', text: '<img src=x onerror=alert(1)>' },
      {
        type: 'table',
        columns: ['Metric', 'Value'],
        rows: [['Latency', '12ms']],
      },
      {
        type: 'chart',
        title: 'Trend',
        labels: ['T1', 'T2'],
        series: [{ name: 'Count', values: [3, 7] }],
      },
      {
        type: 'reference',
        label: 'Source',
        excerpt: 'Verified excerpt',
        artifactId: attachment,
      },
    ],
  };
  expect(
    (
      await req(`/${id}`, 'alice', 'PUT', {
        expectedRevision: 1,
        requestId: randomUUID(),
        document: richDoc,
      })
    ).status,
  ).toBe(201);
  expect((await req(`/${id}?revision=2`, 'bob')).status).toBe(404);
  expect((await req(`/${id}?revision=2`, 'alice')).status).toBe(200);
  // A pending approval is an actual server event; resolved approvals disappear.
  const pending = approvals.requestArtifactApproval(
    goal.session_id!,
    3,
    'awaiting decision',
    { goalId: goal.id, taskId, runId: run.id },
  );
  const pending2 = approvals.requestArtifactApproval(
    goal.session_id!,
    4,
    'another decision',
    { goalId: goal.id, taskId, runId: run.id },
  );
  async function notify(
    url: string,
    user = 'alice',
    method = 'GET',
    body?: unknown,
  ) {
    return notificationRoutes.request(url, {
      method,
      headers: {
        cookie: cookies.get(user)!,
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  }
  // Simulate elapsed time without calling the approval reader's lazy expiry path.
  const expiryFixture = new Database(path.join(root, 'db/messages.db'));
  const previousExpiry = (
    expiryFixture
      .prepare('SELECT expires_at FROM product_approvals WHERE id=?')
      .get(pending2.id) as { expires_at: string }
  ).expires_at;
  expiryFixture.exec('DROP TRIGGER product_approval_goal_scope_immutable');
  expiryFixture
    .prepare('UPDATE product_approvals SET expires_at=? WHERE id=?')
    .run('2000-01-01T00:00:00.000Z', pending2.id);
  const expiredInbox = (await (await notify('/')).json()) as {
    notifications: Array<{ id: string }>;
  };
  expect(
    expiredInbox.notifications.some((n) => n.id === `approval:${pending2.id}`),
  ).toBe(false);
  expect(
    expiryFixture
      .prepare('SELECT state FROM product_approvals WHERE id=?')
      .get(pending2.id),
  ).toEqual({ state: 'pending' });
  expiryFixture
    .prepare('UPDATE product_approvals SET expires_at=? WHERE id=?')
    .run(previousExpiry, pending2.id);
  expiryFixture.close();
  let inbox = (await (await notify('/')).json()) as {
    notifications: Array<{
      id: string;
      seen_at: string | null;
      source_goal_id: string | null;
      source_session_id: string | null;
      goal_title: string | null;
      task_id: string | null;
      workspace_folder: string;
    }>;
  };
  expect(inbox.notifications.map((n) => n.id).sort()).toEqual(
    [`approval:${pending.id}`, `approval:${pending2.id}`].sort(),
  );
  for (const item of inbox.notifications)
    expect(item).toMatchObject({
      source_goal_id: goal.id,
      source_session_id: goal.session_id,
      goal_title: 'Report',
      task_id: taskId,
      workspace_folder: 'alice',
    });
  expect(
    ((await (await notify('/', 'bob')).json()) as { notifications: unknown[] })
      .notifications,
  ).toEqual([]);
  expect(
    (await notify(`/approval:${pending.id}/seen`, 'bob', 'POST')).status,
  ).toBe(404);
  expect(
    (await notify(`/approval:${pending.id}/seen`, 'alice', 'POST')).status,
  ).toBe(200);
  db.closeDatabase();
  db.initDatabase();
  inbox = (await (await notify('/')).json()) as typeof inbox;
  expect(
    inbox.notifications.find((n) => n.id === `approval:${pending.id}`)?.seen_at,
  ).toBeTruthy();
  expect(
    (await notify(`/mutes/task/${taskId}`, 'bob', 'PUT', { muted: true }))
      .status,
  ).toBe(404);
  expect(
    (await notify(`/mutes/task/${taskId}`, 'alice', 'PUT', { muted: true }))
      .status,
  ).toBe(200);
  expect(
    ((await (await notify('/')).json()) as typeof inbox).notifications,
  ).toEqual([]);
  expect(
    (await notify(`/mutes/task/${taskId}`, 'alice', 'PUT', { muted: false }))
      .status,
  ).toBe(200);
  expect(
    ((await (await notify('/')).json()) as typeof inbox).notifications,
  ).toHaveLength(2);
  const raw = new Database(path.join(root, 'db/messages.db'));
  raw
    .prepare('UPDATE registered_groups SET created_by=? WHERE jid=?')
    .run('bob', 'web:alice');
  expect((await req(`/${id}`)).status).toBe(404);
  expect(
    ((await (await notify('/')).json()) as typeof inbox).notifications,
  ).toEqual([]);
  raw
    .prepare('UPDATE registered_groups SET created_by=? WHERE jid=?')
    .run('alice', 'web:alice');
  raw.close();
  approvals.decideProductApproval(
    'alice',
    pending.id,
    pending.parameters_digest,
    'deny',
    randomUUID(),
  );
  expect(
    ((await (await notify('/')).json()) as typeof inbox).notifications.map(
      (n) => n.id,
    ),
  ).toEqual([`approval:${pending2.id}`]);
  approvals.decideProductApproval(
    'alice',
    pending2.id,
    pending2.parameters_digest,
    'deny',
    randomUUID(),
  );
  expect(
    ((await (await notify('/')).json()) as typeof inbox).notifications,
  ).toEqual([]);
  const pending3 = approvals.requestArtifactApproval(
    goal.session_id!,
    5,
    'pending source task',
    { goalId: goal.id, taskId, runId: run.id },
  );
  const secondTask = randomUUID();
  db.createTask({
    id: secondTask,
    chat_jid: 'web:alice',
    group_folder: 'alice',
    prompt: 'Second task',
    schedule_type: 'interval',
    schedule_value: '86400000',
    context_mode: 'isolated',
    execution_type: 'agent',
    execution_mode: 'host',
    script_command: null,
    next_run: null,
    status: 'paused',
    created_at: now,
    created_by: 'alice',
  });
  goals.linkPersonalGoalTask(
    'alice',
    goal.id,
    secondTask,
    goals.getPersonalGoal('alice', goal.id)!.revision,
  );
  const ordering = new Database(path.join(root, 'db/messages.db'));
  ordering
    .prepare('UPDATE personal_goal_tasks SET linked_at=? WHERE task_id=?')
    .run('2000-01-01T00:00:00Z', taskId);
  ordering
    .prepare('UPDATE personal_goal_tasks SET linked_at=? WHERE task_id=?')
    .run('2001-01-01T00:00:00Z', secondTask);
  ordering.close();
  goals.patchPersonalGoal('alice', goal.id, {
    expected_revision: goals.getPersonalGoal('alice', goal.id)!.revision,
    status: 'completed',
  });
  let goalNotice = (
    (await (await notify('/')).json()) as typeof inbox
  ).notifications.find((n) => n.id.startsWith(`goal:${goal.id}:completed:`));
  expect(goalNotice).toMatchObject({
    source_goal_id: goal.id,
    task_id: taskId,
    goal_title: 'Report',
  });
  expect(
    (await notify(`/mutes/task/${taskId}`, 'alice', 'PUT', { muted: true }))
      .status,
  ).toBe(200);
  expect(
    ((await (await notify('/')).json()) as typeof inbox).notifications.some(
      (n) => n.id === goalNotice!.id,
    ),
  ).toBe(false);
  db.cancelTaskRun(run.id);
  expect(
    db.softDeleteTaskWithRevision(taskId, db.getTaskById(taskId)!.revision)
      .status,
  ).toBe('updated');
  const afterDelete = ((await (await notify('/')).json()) as typeof inbox)
    .notifications;
  goalNotice = afterDelete.find((n) =>
    n.id.startsWith(`goal:${goal.id}:completed:`),
  );
  expect(goalNotice).toMatchObject({
    source_goal_id: goal.id,
    task_id: null,
    goal_title: 'Report',
    task_title: null,
  });
  expect(afterDelete.some((n) => n.id === `approval:${pending3.id}`)).toBe(
    false,
  );
  expect(
    (await notify(`/${goalNotice!.id}/seen`, 'alice', 'POST')).status,
  ).toBe(200);
  expect(
    ((await (await notify('/', 'bob')).json()) as typeof inbox).notifications,
  ).toEqual([]);
  // Per-Dot mute persists across restarts, isolates owners, and hides task/goal notices.
  const aliceDot = db.getOrCreateDefaultAgentProfile('alice');
  db.assignWorkspaceAgentProfile('alice', aliceDot.id);
  const standaloneTask = randomUUID();
  db.createTask({
    id: standaloneTask,
    chat_jid: 'web:alice',
    group_folder: 'alice',
    prompt: 'Standalone notification task',
    schedule_type: 'interval',
    schedule_value: '86400000',
    context_mode: 'isolated',
    execution_type: 'agent',
    execution_mode: 'host',
    script_command: null,
    next_run: null,
    status: 'paused',
    created_at: now,
    created_by: 'alice',
  });
  const standaloneRun = db.createTaskRun({
    task: db.getTaskById(standaloneTask)!,
    triggerType: 'manual',
  }).run;
  const standaloneClaim = db.claimNextTaskRun('fixture', 60000)!;
  db.markTaskRunExecutionStarted(
    standaloneClaim.id,
    standaloneClaim.lease_owner,
    standaloneClaim.lease_token,
  );
  db.completeTaskRun(
    standaloneRun.id,
    standaloneClaim.lease_owner,
    standaloneClaim.lease_token,
    {
      status: 'failed',
      error: 'Synthetic task failure',
      notificationStatus: 'skipped',
    },
  );
  const withTaskFailure = (await (await notify('/')).json()) as {
    notifications: Array<{ id: string; kind: string; dot_id: string | null }>;
    mutes: Array<{ scope_kind: string; scope_id: string }>;
  };
  expect(
    withTaskFailure.notifications.some(
      (n) =>
        n.id === `run:${standaloneRun.id}:failed` && n.dot_id === aliceDot.id,
    ),
  ).toBe(true);
  expect(
    (await notify(`/mutes/dot/${aliceDot.id}`, 'bob', 'PUT', { muted: true }))
      .status,
  ).toBe(404);
  expect(
    (await notify(`/mutes/dot/${aliceDot.id}`, 'alice', 'PUT', { muted: true }))
      .status,
  ).toBe(200);
  db.closeDatabase();
  db.initDatabase();
  const mutedByDot = (await (await notify('/')).json()) as {
    notifications: Array<{ id: string }>;
    mutes: Array<{ scope_kind: string; scope_id: string }>;
  };
  expect(
    mutedByDot.notifications.some(
      (n) => n.id === `run:${standaloneRun.id}:failed`,
    ),
  ).toBe(false);
  expect(mutedByDot.mutes).toContainEqual({
    scope_kind: 'dot',
    scope_id: aliceDot.id,
  });
  expect(
    (
      await notify(`/mutes/dot/${aliceDot.id}`, 'alice', 'PUT', {
        muted: false,
      })
    ).status,
  ).toBe(200);
  const unmutedByDot = (await (await notify('/')).json()) as {
    notifications: Array<{ id: string }>;
  };
  expect(
    unmutedByDot.notifications.some(
      (n) => n.id === `run:${standaloneRun.id}:failed`,
    ),
  ).toBe(true);
  fs.unlinkSync(path.join(root, 'db/private-artifacts', `${attachment}.txt`));
  expect((await req(`/${id}`)).status).toBe(404);
  expect((await req(`/${id}`, 'alice', 'PUT', input)).status).toBe(409);
});
