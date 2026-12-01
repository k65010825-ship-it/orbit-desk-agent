import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'collaboration-route-'));
const mocks = vi.hoisted(() => ({ authorize: vi.fn() }));
vi.mock('../src/config.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  DATA_DIR: root,
  STORE_DIR: path.join(root, 'db'),
  GROUPS_DIR: path.join(root, 'groups'),
}));
vi.mock('../src/middleware/auth.ts', () => ({
  authMiddleware: async (c: any, next: any) => {
    c.set('user', {
      id: c.req.header('x-test-user'),
      role: 'admin',
      permissions: [],
    });
    await next();
  },
}));
vi.mock('../src/personal-agent/collaboration/policy.js', () => ({
  authorizePrivateCollaboration: mocks.authorize,
  collaborationCapabilities: () => ({
    foundation: 'disabled',
    spawn: 'unsupported',
    mailbox: 'unsupported',
    wake: 'unsupported',
  }),
}));
vi.mock('../src/web.js', () => ({
  broadcastAgentStatus: () => {},
  broadcastAgentRemoved: () => {},
}));
const db = await import('../src/db.js');
const routes = (await import('../src/routes/agents.js')).default;
beforeAll(() => {
  db.initDatabase();
  db.setRegisteredGroup('web:owner', {
    name: 'Owner',
    folder: 'owner',
    created_by: 'owner',
    executionMode: 'host',
    added_at: new Date().toISOString(),
    is_home: false,
  });
});
afterAll(() => {
  db.closeDatabase();
  fs.rmSync(root, { recursive: true, force: true });
});
test('read-only status hides cross-user and revoked sessions without creating a tree', async () => {
  mocks.authorize.mockReturnValue({ workspace_jid: 'web:owner' });
  const url = `/${encodeURIComponent('web:owner')}/sessions/session/collaboration`;
  const owner = await routes.request(url, {
    headers: { 'x-test-user': 'owner' },
  });
  expect(owner.status).toBe(200);
  expect(owner.headers.get('cache-control')).toBe('private, no-store');
  expect(await owner.json()).toMatchObject({
    tree: null,
    capabilities: { spawn: 'unsupported' },
  });
  expect(mocks.authorize).toHaveBeenCalledWith('session', 'owner', true);
  const outsider = await routes.request(url, {
    headers: { 'x-test-user': 'outsider' },
  });
  expect(outsider.status).toBe(404);
  mocks.authorize.mockImplementation(() => {
    throw new Error('revoked');
  });
  const revoked = await routes.request(url, {
    headers: { 'x-test-user': 'owner' },
  });
  expect(revoked.status).toBe(404);
});
