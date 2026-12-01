import { beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({
  scope: vi.fn(),
  followup: vi.fn(),
  stop: vi.fn(),
  authorize: vi.fn(),
  edge: vi.fn(),
}));
vi.mock('../src/middleware/auth.js', () => ({
  authMiddleware: async (c: any, next: () => Promise<void>) => {
    c.set('user', { id: c.req.header('x-user'), role: 'admin' });
    await next();
  },
}));
vi.mock('../src/web-context.js', () => ({
  canAccessGroup: (user: { id: string }) => user.id === 'owner',
}));
vi.mock('../src/db.js', () => ({
  getRegisteredGroup: () => ({ created_by: 'owner' }),
}));
vi.mock('../src/personal-agent/product-runtime.js', () => ({
  getProductRuntimeService: () => ({
    followupCollaborationChild: mocks.followup,
    stopCollaborationChild: mocks.stop,
  }),
}));
vi.mock('../src/personal-agent/collaboration/policy.js', () => ({
  collaborationCapabilities: () => ({ foundation: 'opt-in' }),
  authorizePrivateCollaboration: mocks.authorize,
}));
vi.mock('../src/personal-agent/collaboration/store.js', () => ({
  getCollaborationChild: mocks.edge,
}));
vi.mock('../src/personal-agent/collaboration/ui-projection.js', () => ({
  assertOwnerChildScope: mocks.scope,
  readOwnerCollaborationProjection: vi.fn(),
  readOwnerChildMessages: vi.fn(),
  markOwnerCollaborationRead: vi.fn(),
}));
import routes from '../src/routes/agents-collaboration.js';
const base = '/web%3Aparent/sessions/root/collaboration/children/child';
const post = (suffix: string, body: unknown, owner = 'owner') =>
  routes.request(`${base}/${suffix}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-user': owner },
    body: JSON.stringify(body),
  });
beforeEach(() => {
  vi.clearAllMocks();
  mocks.scope.mockReturnValue({});
  mocks.authorize.mockImplementation((id: string) => ({
    workspace_jid: id === 'root' ? 'web:parent' : 'web:child',
  }));
  mocks.edge.mockReturnValue({
    parent_thread_id: 'root',
    bound_child: 'child',
    child_owner: 'owner',
    child_workspace_jid: 'web:child',
  });
  mocks.followup.mockResolvedValue({ state: 'queued', requestId: 'r' });
  mocks.stop.mockResolvedValue({
    state: 'stopped',
    scope: 'child',
    requestId: 's',
  });
});
describe('child control routes', () => {
  it('requires explicit intent and calls only the exact child service', async () => {
    expect(
      (await post('followup', { requestId: 'r', content: 'x' })).status,
    ).toBe(400);
    expect(
      (await post('stop', { requestId: 's', userIntent: 'followup' })).status,
    ).toBe(400);
    expect(
      (
        await post(
          'followup',
          { requestId: 'r', userIntent: 'followup', content: 'x' },
          'other',
        )
      ).status,
    ).toBe(404);
    expect(mocks.followup).not.toHaveBeenCalled();
    const followup = await post('followup', {
      requestId: 'r',
      userIntent: 'followup',
      content: 'x',
    });
    expect(followup.status).toBe(200);
    expect(mocks.followup).toHaveBeenCalledWith({
      ownerId: 'owner',
      parentSessionId: 'root',
      childSessionId: 'child',
      requestId: 'r',
      userIntent: 'followup',
      content: 'x',
    });
    const stop = await post('stop', { requestId: 's', userIntent: 'stop' });
    expect(await stop.json()).toMatchObject({
      scope: 'child',
      state: 'stopped',
    });
    expect(mocks.stop).toHaveBeenCalledWith({
      ownerId: 'owner',
      parentSessionId: 'root',
      childSessionId: 'child',
      requestId: 's',
      userIntent: 'stop',
    });
  });
  it('hides receipts if authorization changes during the operation', async () => {
    mocks.authorize
      .mockImplementationOnce((id: string) => ({
        workspace_jid: id === 'root' ? 'web:parent' : 'web:child',
      }))
      .mockImplementationOnce(() => ({ workspace_jid: 'web:child' }))
      .mockImplementation(() => {
        throw new Error('revoked');
      });
    const response = await post('stop', { requestId: 's', userIntent: 'stop' });
    expect(response.status).toBe(404);
    expect(await response.text()).not.toContain('stopped');
  });
});

it('allows stop-only scope even if ordinary projection is disabled, while denying a forged edge', async () => {
  mocks.scope.mockImplementation(() => {
    throw Error('feature disabled');
  });
  expect(
    (await post('stop', { requestId: 's', userIntent: 'stop' })).status,
  ).toBe(200);
  expect(
    (
      await post('followup', {
        requestId: 'r',
        userIntent: 'followup',
        content: 'x',
      })
    ).status,
  ).toBe(404);
  mocks.edge.mockReturnValueOnce({
    parent_thread_id: 'another-root',
    bound_child: 'child',
    child_owner: 'owner',
    child_workspace_jid: 'web:child',
  });
  expect(
    (await post('stop', { requestId: 's2', userIntent: 'stop' })).status,
  ).toBe(404);
});
