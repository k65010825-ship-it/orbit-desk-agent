import Database from 'better-sqlite3';
import { expect, test, vi } from 'vitest';
import { Hono } from 'hono';
vi.mock('../src/middleware/auth.js', () => ({
  authMiddleware: async (c: any, next: any) => {
    const id = c.req.header('x-test-owner');
    if (!id) return c.json({ error: 'unauthorized' }, 401);
    c.set('user', { id });
    await next();
  },
}));
const mocks = vi.hoisted(() => ({
  grant: vi.fn(),
  group: vi.fn(),
  goal: vi.fn(),
  run: vi.fn(),
}));
vi.mock('../src/bot-groups/discussion-store.js', () => ({
  targetGrant: mocks.grant,
}));
vi.mock('../src/bot-groups/store.js', () => ({
  botGroupReadContext: mocks.group,
}));
vi.mock('../src/personal-agent/goal-store.js', () => ({
  getPersonalGoal: mocks.goal,
  activeGoalExecution: mocks.run,
}));
import { createCollaborationBridgeSchema } from '../src/personal-agent/collaboration/bridge-store.js';
import { collaborationBridgeAdmission } from '../src/personal-agent/collaboration/bridge-admission.js';
import { collaborationBridgeRoutes } from '../src/routes/collaboration-bridges.js';
function setup() {
  const db = new Database(':memory:');
  db.exec(
    "CREATE TABLE users(id TEXT PRIMARY KEY); CREATE TABLE collaboration_threads(thread_id TEXT PRIMARY KEY); INSERT INTO users VALUES ('owner'); INSERT INTO collaboration_threads VALUES ('root'), ('child'), ('child-2');",
  );
  createCollaborationBridgeSchema(db);
  createCollaborationBridgeSchema(db);
  const authority = {
    assertPrivate: vi.fn(() => ({ runtime: { workspace_jid: 'workspace' } })),
    committedReceipt: vi.fn(),
  };
  const service = collaborationBridgeAdmission(db, authority);
  mocks.group.mockReturnValue({
    group: { owner_user_id: 'owner', state: 'active' },
    member: { role: 'owner' },
  });
  mocks.grant.mockReturnValue({
    id: 'grant',
    member_id: 'member',
    runtime_kind: 'node-durable',
  });
  mocks.goal.mockReturnValue({
    id: 'goal',
    session_id: 'goal-session',
    workspace_jid: 'workspace',
  });
  mocks.run.mockReturnValue({
    goal_id: 'goal',
    owner_user_id: 'owner',
    run_id: 'run',
    lease_owner: 'lease',
    lease_token: 2,
  });
  const common = {
    owner_user_id: 'owner',
    root_session_id: 'root',
    child_session_id: 'child',
    epoch: 1,
  };
  const group = {
    ...common,
    kind: 'group' as const,
    target_id: 'group',
    target_member_id: 'member',
    target_profile_id: 'profile',
    grant_id: 'grant',
    goal_run_id: null,
    goal_session_id: null,
    goal_lease_owner: null,
    goal_lease_token: null,
  };
  const goal = {
    ...common,
    kind: 'goal' as const,
    target_id: 'goal',
    target_member_id: null,
    target_profile_id: null,
    grant_id: null,
    goal_run_id: 'run',
    goal_session_id: 'goal-session',
    goal_lease_owner: 'lease',
    goal_lease_token: 2,
  };
  return { db, service, authority, group, goal };
}
test('explicit Group mapping rechecks tree, owner and exact live member grant', () => {
  const { db, service, authority, group } = setup();
  const id = service.bind(group);
  expect(service.load(id, 'owner').target_member_id).toBe('member');
  expect(authority.assertPrivate).toHaveBeenCalledWith({
    sessionId: 'child',
    ownerId: 'owner',
    rootSessionId: 'root',
    epoch: 1,
    readOnly: true,
  });
  expect(() => service.load(id, 'other')).toThrow();
  mocks.grant.mockReturnValueOnce({
    id: 'new-grant',
    member_id: 'member',
    runtime_kind: 'node-durable',
  });
  expect(() => service.load(id, 'owner')).toThrow('Group grant changed');
  expect(service.revoke(id, 'other')).toBe(false);
  expect(service.revoke(id, 'owner')).toBe(true);
  expect(() => service.load(id, 'owner')).toThrow();
  expect(service.bind(group)).not.toBe(id);
  expect(() =>
    db
      .prepare(
        "UPDATE collaboration_bridge_bindings SET state='active' WHERE id=?",
      )
      .run(id),
  ).toThrow();
  db.close();
});
test('Goal receipt rechecks the active Goal lease and revocation after native IO', async () => {
  const { db, service, authority, goal } = setup();
  const id = service.bind(goal);
  authority.committedReceipt.mockResolvedValueOnce({ taskId: 7 });
  expect(await service.committedGoalReceipt(id, 'owner', 'request')).toEqual({
    taskId: 7,
  });
  mocks.run.mockReturnValueOnce({
    goal_id: 'goal',
    owner_user_id: 'owner',
    run_id: 'run',
    lease_owner: 'lease',
    lease_token: 3,
  });
  await expect(
    service.committedGoalReceipt(id, 'owner', 'request'),
  ).rejects.toThrow('Goal authority changed');
  authority.committedReceipt.mockImplementationOnce(async () => {
    service.revoke(id, 'owner');
    return { taskId: 7 };
  });
  await expect(
    service.committedGoalReceipt(id, 'owner', 'request'),
  ).rejects.toThrow('Bridge binding unavailable');
  db.close();
});

test('tree fencing, Group ACL changes and Goal cancellation fail closed', async () => {
  const { db, service, authority, group, goal } = setup();
  const groupId = service.bind(group);
  const goalId = service.bind(goal);
  mocks.run.mockReturnValueOnce({
    goal_id: 'goal',
    owner_user_id: 'owner',
    run_id: 'other-run',
    lease_owner: 'lease',
    lease_token: 2,
  });
  expect(() =>
    service.bind({
      ...goal,
      child_session_id: 'child-2',
      goal_run_id: 'other-run',
    }),
  ).toThrow('Goal tree association conflict');
  authority.assertPrivate.mockImplementationOnce(() => {
    throw Error('epoch changed');
  });
  expect(() => service.load(groupId, 'owner')).toThrow('epoch changed');
  mocks.group.mockReturnValueOnce({
    group: { owner_user_id: 'owner', state: 'active' },
    member: { role: 'member' },
  });
  expect(() => service.load(groupId, 'owner')).toThrow(
    'Group authority changed',
  );
  mocks.goal.mockReturnValueOnce({
    id: 'goal',
    session_id: 'goal-session',
    workspace_jid: 'other-workspace',
  });
  expect(() => service.load(goalId, 'owner')).toThrow('Goal authority changed');
  mocks.run.mockReturnValueOnce(undefined);
  await expect(
    service.committedGoalReceipt(goalId, 'owner', 'request'),
  ).rejects.toThrow('Goal authority changed');
  expect(authority.committedReceipt).not.toHaveBeenCalled();
  db.close();
});

test('binding identities are immutable and roots cannot masquerade as children', () => {
  const { db, service, group } = setup();
  expect(() => service.bind({ ...group, child_session_id: 'root' })).toThrow(
    'Bridge requires a child',
  );
  const id = service.bind(group);
  expect(() =>
    db
      .prepare(
        "UPDATE collaboration_bridge_bindings SET target_member_id='other' WHERE id=?",
      )
      .run(id),
  ).toThrow('immutable');
  expect(() => service.bind(group)).toThrow();
  db.close();
});

test('authenticated mapping routes derive the grant, isolate owners, and revoke without leaking the mapping', async () => {
  const { db, service } = setup();
  const app = new Hono();
  app.route(
    '/',
    collaborationBridgeRoutes(
      () => service,
      (root, owner) => {
        if (root !== 'root' || owner !== 'owner') throw Error('not found');
        return 1;
      },
    ),
  );
  const request = (
    url: string,
    method: string,
    owner: string,
    body?: unknown,
  ) =>
    app.request(url, {
      method,
      headers: { 'x-test-owner': owner, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  expect((await app.request('/root/bridges')).status).toBe(401);
  expect(
    (
      await request('/root/bridges/group', 'POST', 'owner', {
        childSessionId: 'child',
        groupId: 'group',
        profileId: 'profile',
        grantId: 'forged',
      })
    ).status,
  ).toBe(400);
  const created = await request('/root/bridges/group', 'POST', 'owner', {
    childSessionId: 'child',
    groupId: 'group',
    profileId: 'profile',
  });
  expect(created.status).toBe(201);
  const { id } = (await created.json()) as { id: string };
  expect(service.load(id, 'owner').grant_id).toBe('grant');
  expect((await request('/root/bridges', 'GET', 'other')).status).toBe(404);
  expect(
    (await request('/wrong/bridges/' + id, 'DELETE', 'owner')).status,
  ).toBe(404);
  expect((await request('/root/bridges/' + id, 'DELETE', 'other')).status).toBe(
    404,
  );
  const listed = await request('/root/bridges', 'GET', 'owner');
  expect(listed.headers.get('cache-control')).toBe('private, no-store');
  expect(
    ((await listed.json()) as { bindings: unknown[] }).bindings,
  ).toHaveLength(1);
  mocks.grant.mockReturnValueOnce({
    id: 'revoked-grant',
    member_id: 'member',
    runtime_kind: 'node-durable',
  });
  expect(
    (
      (await (await request('/root/bridges', 'GET', 'owner')).json()) as {
        bindings: unknown[];
      }
    ).bindings,
  ).toHaveLength(0);
  expect((await request('/root/bridges/' + id, 'DELETE', 'owner')).status).toBe(
    204,
  );
  expect(
    (
      (await (await request('/root/bridges', 'GET', 'owner')).json()) as {
        bindings: unknown[];
      }
    ).bindings,
  ).toHaveLength(0);
  db.close();
});

test('Goal route derives the live run and only returns a rechecked native receipt', async () => {
  const { db, service, authority } = setup();
  const app = new Hono();
  app.route(
    '/',
    collaborationBridgeRoutes(
      () => service,
      (root, owner) => {
        if (root !== 'root' || owner !== 'owner') throw Error('not found');
        return 1;
      },
    ),
  );
  const request = (
    url: string,
    method: string,
    owner: string,
    body?: unknown,
  ) =>
    app.request(url, {
      method,
      headers: { 'x-test-owner': owner, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  expect(
    (
      await request('/root/bridges/goal', 'POST', 'owner', {
        childSessionId: 'child',
        goalId: 'goal',
        goalRunId: 'forged',
      })
    ).status,
  ).toBe(400);
  const created = await request('/root/bridges/goal', 'POST', 'owner', {
    childSessionId: 'child',
    goalId: 'goal',
  });
  expect(created.status).toBe(201);
  const { id } = (await created.json()) as { id: string };
  expect(service.load(id, 'owner').goal_run_id).toBe('run');
  authority.committedReceipt.mockResolvedValueOnce({
    taskId: 7,
    answerEntryId: 8,
  });
  const receipt = await request(
    '/root/bridges/' + id + '/receipts/request',
    'GET',
    'owner',
  );
  expect(receipt.status).toBe(200);
  expect(await receipt.json()).toEqual({
    receipt: { taskId: 7, answerEntryId: 8 },
  });
  expect(
    (await request('/root/bridges/' + id + '/receipts/request', 'GET', 'other'))
      .status,
  ).toBe(404);
  authority.committedReceipt.mockRejectedValueOnce(
    Error('Collaboration native owner unavailable'),
  );
  expect(
    (await request('/root/bridges/' + id + '/receipts/request', 'GET', 'owner'))
      .status,
  ).toBe(503);
  expect(service.load(id, 'owner').goal_run_id).toBe('run');
  db.close();
});
