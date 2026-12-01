import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { afterAll, afterEach, beforeAll, expect, test, vi } from 'vitest';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'routine-sched-edges-'));
const executeGoalRuntimeStepMock = vi.fn();

vi.mock('../src/config.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  DATA_DIR: root,
  STORE_DIR: path.join(root, 'db'),
  GROUPS_DIR: path.join(root, 'groups'),
  WEB_SESSION_SECRET: 'routine-edge-test-secret',
}));
vi.mock('../src/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../src/personal-agent/goal-runtime.js', () => ({
  executeGoalRuntimeStep: executeGoalRuntimeStepMock,
}));

const db = await import('../src/db.js');
const config = await import('../src/runtime-config.js');
const auth = await import('../src/auth.js');
const goals = await import('../src/personal-agent/goal-store.js');
const { startProductRuntimeService, getProductRuntimeService } =
  await import('../src/personal-agent/product-runtime.js');
const {
  startSchedulerLoop,
  stopSchedulerLoop,
  processClaimedTaskRunNotification,
} = await import('../src/task-scheduler.js');
const goalRoutes = (await import('../src/routes/goals.js')).default;
const routineRoutes = (await import('../src/routes/routines.js')).default;

let cookie = '';
let workspaceJid = '';
let profileId = '';
let runtimeService: ReturnType<typeof startProductRuntimeService>;

beforeAll(() => {
  vi.stubEnv('MINICLAW_PERSONAL_GOALS', 'true');
  vi.stubEnv('MINICLAW_DURABLE_RUNTIME', 'true');
  db.initDatabase();
  runtimeService = startProductRuntimeService();
  const now = new Date().toISOString();
  db.createUser({
    id: 'owner',
    username: 'owner',
    display_name: 'Owner',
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
    user_id: 'owner',
    ip_address: null,
    user_agent: null,
    created_at: now,
    last_active_at: now,
    expires_at: new Date(Date.now() + 3_600_000).toISOString(),
  });
  cookie = `miniclaw_session=${auth.signSessionToken(token)}`;
  workspaceJid = 'web:owner';
  db.setRegisteredGroup(workspaceJid, {
    name: 'Owner',
    folder: 'owner',
    created_by: 'owner',
    executionMode: 'host',
    added_at: now,
    is_home: false,
  });
  const profile = db.getOrCreateDefaultAgentProfile('owner');
  profileId = profile.id;
  db.assignWorkspaceAgentProfile('owner', profileId);
  config.createProvider({
    name: 'Routine edge fixture',
    type: 'third_party',
    anthropicBaseUrl: 'http://127.0.0.1:1/v1',
    anthropicApiKey: 'test-key',
    anthropicModel: 'routine-edge-model',
    customEnv: { MINICLAW_MODEL_API: 'openai-completions' },
  });
});

afterEach(async () => {
  await stopSchedulerLoop({ drainMs: 1_000 });
  executeGoalRuntimeStepMock.mockReset();
  for (const run of db.getTaskRunsByStatus([
    'queued',
    'running',
    'retry_wait',
  ])) {
    db.cancelTaskRun(run.id);
  }
});

afterAll(async () => {
  await runtimeService.close();
  db.closeDatabase();
  fs.rmSync(root, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

async function createConfirmedRoutine(schedule: unknown, maxRuns = 5) {
  const draft = {
    timezone: 'America/New_York',
    schedule,
    workspaceJid,
    targetDotId: profileId,
    objective: 'Edge routine check',
    completionCriteria: ['Done'],
    budget: { maxRuns },
    requestedPermissions: [],
    destination: { kind: 'goal-session' },
  };
  const previewRes = await routineRoutes.request('/preview', {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ draft }),
  });
  expect(previewRes.status).toBe(200);
  const preview = (await previewRes.json()) as {
    preview: { referenceTime: string; schedulerTimezone: string };
    token: string;
  };
  const confirmRes = await routineRoutes.request('/confirm', {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({
      draft,
      referenceTime: preview.preview.referenceTime,
      schedulerTimezone: preview.preview.schedulerTimezone,
      token: preview.token,
      requestId: randomUUID(),
    }),
  });
  expect(confirmRes.status).toBe(201);
  const { receipt } = (await confirmRes.json()) as {
    receipt: { goalId: string; taskId: string };
  };
  return receipt;
}

function schedulerDeps(storeResultAndNotify = vi.fn(async () => undefined)) {
  const group = db.getRegisteredGroup(workspaceJid)!;
  return {
    registeredGroups: () => ({ [workspaceJid]: group }),
    getSessions: () => ({}),
    queue: {
      enqueueTask: () => true,
      stopGroup: async () => undefined,
      isGroupMutationPaused: () => false,
      isShuttingDown: () => false,
    } as never,
    onProcess: () => undefined,
    sendMessage: async () => undefined,
    storeResultAndNotify,
    assistantName: 'Dot',
  };
}

test('missed recurring cron wake is recorded as missed without execution after restart, while missed once wake backfills once', async () => {
  const recurring = await createConfirmedRoutine({
    kind: 'cron',
    expression: '0 * * * *',
  });
  const onceInstant = new Date(Date.now() + 30_000).toISOString();
  const once = await createConfirmedRoutine(
    {
      kind: 'once',
      instant: onceInstant,
    },
    1,
  );

  const overdueIso = new Date(Date.now() - 2 * 3_600_000).toISOString();
  db.updateTask(recurring.taskId, { next_run: overdueIso });
  db.updateTask(once.taskId, { next_run: overdueIso });

  executeGoalRuntimeStepMock.mockImplementation(async (claim) => {
    getProductRuntimeService().bindGoalClaim(claim);
    return {
      completed: true,
      result: 'backfill ok',
      evidence: [],
    };
  });

  startSchedulerLoop(schedulerDeps());
  await vi.waitFor(
    () => {
      const onceRuns = db.getTaskRunsForTask(once.taskId);
      const cronRuns = db.getTaskRunsForTask(recurring.taskId);
      expect(cronRuns).toHaveLength(1);
      expect(onceRuns).toHaveLength(1);
      expect(['success', 'failed']).toContain(onceRuns[0].status);
    },
    { timeout: 10_000 },
  );

  const cronRun = db.getTaskRunsForTask(recurring.taskId)[0];
  expect(cronRun.status).toBe('missed');
  expect(cronRun.trigger_type).toBe('backfill');
  expect(cronRun.scheduled_for).toBe(overdueIso);
  expect(cronRun.error).toContain('Missed while scheduler was offline');
  const cronTaskAfter = db.getTaskById(recurring.taskId)!;
  expect(cronTaskAfter.schedule_timezone).toBe('America/New_York');
  expect(Date.parse(cronTaskAfter.next_run!)).toBeGreaterThan(Date.now());

  const onceRun = db.getTaskRunsForTask(once.taskId)[0];
  expect(onceRun.trigger_type).toBe('backfill');
  expect(onceRun.occurrence_key).toBe(`${once.taskId}:${overdueIso}`);
  expect(executeGoalRuntimeStepMock).toHaveBeenCalledTimes(1);

  await stopSchedulerLoop();
  await runtimeService.close();
  db.closeDatabase();
  db.initDatabase();
  runtimeService = startProductRuntimeService();

  startSchedulerLoop(schedulerDeps());
  await new Promise((resolve) => setTimeout(resolve, 250));
  expect(db.getTaskRunsForTask(recurring.taskId)).toHaveLength(1);
  expect(db.getTaskRunsForTask(once.taskId)).toHaveLength(1);
  expect(executeGoalRuntimeStepMock).toHaveBeenCalledTimes(1);
}, 15_000);

test('cancelled Routine Goal persists across restart and never schedules due occurrences', async () => {
  const routine = await createConfirmedRoutine({
    kind: 'interval',
    milliseconds: 60_000,
  });
  const goalBefore = goals.getPersonalGoal('owner', routine.goalId)!;
  const cancelRes = await goalRoutes.request(`/${routine.goalId}`, {
    method: 'PATCH',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({
      status: 'cancelled',
      expected_revision: goalBefore.revision,
    }),
  });
  expect(cancelRes.status).toBe(200);

  db.updateTask(routine.taskId, {
    next_run: new Date(Date.now() - 10_000).toISOString(),
  });
  await runtimeService.close();
  db.closeDatabase();
  db.initDatabase();
  runtimeService = startProductRuntimeService();

  expect(goals.getPersonalGoal('owner', routine.goalId)?.status).toBe(
    'cancelled',
  );
  expect(
    db.getDueTaskDefinitionsV2().some((t) => t.id === routine.taskId),
  ).toBe(false);

  startSchedulerLoop(schedulerDeps());
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(db.getTaskRunsForTask(routine.taskId)).toHaveLength(0);
  expect(executeGoalRuntimeStepMock).not.toHaveBeenCalled();

  const reopenRes = await goalRoutes.request(`/${routine.goalId}`, {
    method: 'PATCH',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({
      status: 'pending',
      expected_revision: goals.getPersonalGoal('owner', routine.goalId)!
        .revision,
    }),
  });
  expect(reopenRes.status).toBe(409);
});

test('routine notification delivery failure retries without re-running model and respects pause suppression', async () => {
  const routine = await createConfirmedRoutine({
    kind: 'interval',
    milliseconds: 60_000,
  });
  const task = db.getTaskById(routine.taskId)!;
  const created = db.createTaskRun({
    task,
    triggerType: 'scheduled',
    scheduledFor: new Date().toISOString(),
    occurrenceKey: `${task.id}:delivery-failure-test`,
  });
  const runId = created.run.id;
  const claim = db.claimNextTaskRun('test-runner', 60_000)!;
  expect(claim.id).toBe(runId);
  db.markTaskRunExecutionStarted(runId, claim.lease_owner, claim.lease_token);
  db.completeIsolatedTaskRunWithWorkspaceResultIntent({
    runId,
    taskId: task.id,
    leaseOwner: claim.lease_owner,
    leaseToken: claim.lease_token,
    status: 'success',
    result: 'Routine summary',
    error: null,
    payload: {
      kind: 'workspace_result',
      chatJid: workspaceJid,
      text: 'Routine summary',
      options: {
        ownerId: 'owner',
        notifyChannels: [],
        sourceKind: 'scheduled_task_result',
        messageId: `scheduled-task-result:${runId}`,
        skipStore: false,
        workspaceFolder: 'owner',
      },
    },
  });

  const storeMock = vi
    .fn()
    .mockRejectedValueOnce(new Error('transient store failure'))
    .mockResolvedValueOnce(undefined);
  const deps = schedulerDeps(storeMock);

  const firstClaim = db.claimNextTaskRunNotification('notify-1', 60_000)!;
  expect(firstClaim.runId).toBe(runId);
  expect(
    await processClaimedTaskRunNotification(firstClaim, deps, 60_000),
  ).toBe(true);
  expect(storeMock).toHaveBeenCalledTimes(1);

  const afterFailure = db.getTaskRunById(runId)!;
  expect(afterFailure.notification_status).toBe('failed');
  expect(afterFailure.notification_attempt).toBe(1);
  expect(executeGoalRuntimeStepMock).not.toHaveBeenCalled();

  // Force backoff elapsed and retry delivery without re-executing the task.
  const raw = new Database(path.join(root, 'db/messages.db'));
  try {
    raw
      .prepare('UPDATE task_runs SET notification_available_at=? WHERE id=?')
      .run(new Date(Date.now() - 100).toISOString(), runId);
  } finally {
    raw.close();
  }
  const secondClaim = db.claimNextTaskRunNotification('notify-2', 60_000)!;
  expect(secondClaim.runId).toBe(runId);
  expect(
    await processClaimedTaskRunNotification(secondClaim, deps, 60_000),
  ).toBe(true);
  expect(storeMock).toHaveBeenCalledTimes(2);
  expect(db.getTaskRunById(runId)?.notification_status).toBe('success');

  // A paused Routine Goal suppresses subsequent pending notification delivery.
  const createdPaused = db.createTaskRun({
    task,
    triggerType: 'scheduled',
    scheduledFor: new Date().toISOString(),
    occurrenceKey: `${task.id}:delivery-paused-test`,
  });
  const pausedClaim = db.claimNextTaskRun('test-runner', 60_000)!;
  db.markTaskRunExecutionStarted(
    pausedClaim.id,
    pausedClaim.lease_owner,
    pausedClaim.lease_token,
  );
  db.completeIsolatedTaskRunWithWorkspaceResultIntent({
    runId: createdPaused.run.id,
    taskId: task.id,
    leaseOwner: pausedClaim.lease_owner,
    leaseToken: pausedClaim.lease_token,
    status: 'success',
    result: 'Suppressed summary',
    error: null,
    payload: {
      kind: 'workspace_result',
      chatJid: workspaceJid,
      text: 'Suppressed summary',
      options: {
        ownerId: 'owner',
        notifyChannels: [],
        sourceKind: 'scheduled_task_result',
        messageId: `scheduled-task-result:${createdPaused.run.id}`,
        skipStore: false,
        workspaceFolder: 'owner',
      },
    },
  });
  const goal = goals.getPersonalGoal('owner', routine.goalId)!;
  goals.patchPersonalGoal('owner', routine.goalId, {
    status: 'paused',
    expected_revision: goal.revision,
  });
  const pausedNotify = db.claimNextTaskRunNotification('notify-3', 60_000)!;
  expect(
    await processClaimedTaskRunNotification(pausedNotify, deps, 60_000),
  ).toBe(true);
  expect(storeMock).toHaveBeenCalledTimes(2);
  expect(db.getTaskRunById(createdPaused.run.id)?.notification_status).toBe(
    'skipped',
  );
});
