import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterAll, expect, test, vi } from 'vitest';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'collaboration-child-'));
vi.mock('../src/config.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  DATA_DIR: root,
  STORE_DIR: path.join(root, 'db'),
  GROUPS_DIR: path.join(root, 'groups'),
}));
const mocks = vi.hoisted(() => ({ authorize: vi.fn() }));
vi.mock('../src/personal-agent/collaboration/policy.js', () => ({
  authorizePrivateCollaboration: mocks.authorize,
}));
vi.mock('../src/personal-agent/product-model.js', () => ({
  selectNewProductRuntime: () => ({
    kind: 'pi-durable',
    providerId: 'configured',
    configFingerprint: 'fingerprint',
  }),
}));
const db = await import('../src/db.js');
const runtime = await import('../src/personal-agent/product-runtime-store.js');
const store = await import('../src/personal-agent/collaboration/store.js');
const { serializeCollaborationContext } =
  await import('../src/personal-agent/collaboration/context-snapshot.js');
const { provisionReservedChild } =
  await import('../src/personal-agent/collaboration/spawn-service.js');

afterAll(() => {
  db.closeDatabase();
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

test('creates one separately owned child session and workspace from frozen identity', () => {
  db.initDatabase();
  vi.stubEnv('COLLABORATION_THREADS_V1', 'true');
  const owner = randomUUID(),
    parent = randomUUID(),
    child = randomUUID();
  const now = new Date().toISOString();
  db.createUser({
    id: owner,
    username: owner,
    password_hash: 'fixture',
    display_name: owner,
    role: 'admin',
    status: 'active',
    must_change_password: false,
    created_at: now,
    updated_at: now,
  });
  db.setRegisteredGroup('web:parent', {
    name: 'parent',
    folder: 'parent',
    created_by: owner,
    executionMode: 'host',
    added_at: now,
  });
  const profile = db.getOrCreateDefaultAgentProfile(owner);
  db.assignWorkspaceAgentProfile('parent', profile.id);
  db.createAgent(
    {
      id: parent,
      chat_jid: 'web:parent',
      group_folder: 'parent',
      name: 'parent',
      kind: 'conversation',
      prompt: '',
      status: 'idle',
      created_by: owner,
      created_at: now,
      completed_at: null,
      result_summary: null,
      last_im_jid: null,
      spawned_from_jid: null,
    },
    {
      kind: 'pi-durable',
      providerId: 'configured',
      configFingerprint: 'fingerprint',
    },
  );
  runtime.bindProductConversation(parent, 1);
  const input = runtime.admitProductInput(
    parent,
    'source',
    {
      content: 'task',
      followUpBehavior: 'queue',
      sender: owner,
      senderName: 'owner',
    },
    () => {},
  );
  const context = serializeCollaborationContext({ mode: 'none' });
  const spawn = randomUUID(),
    workspace = `web:collaboration-${child}`;
  store.reserveCollaborationSpawn(
    {
      ownerId: owner,
      workspaceJid: 'web:parent',
      rootSessionId: parent,
      profileId: profile.id,
      expectedEpoch: 0,
      sourceInputId: input.id,
      sourceRequestId: 'source',
      sourceToolTaskId: '1',
      sourceGenerationTaskId: '2',
      sourceCallId: 'call',
      requestId: 'spawn',
      requestDigest: 'a'.repeat(64),
      contextMode: 'none',
      contextDigest: context.digest,
      grantDigest: 'b'.repeat(64),
      id: spawn,
      now,
    },
    {
      childSessionId: child,
      childWorkspaceJid: workspace,
      task: 'work',
      contextJson: context.json,
      contextDigest: context.digest,
      now,
    },
  );
  expect(
    provisionReservedChild({
      spawnId: spawn,
      rootSessionId: parent,
      ownerId: owner,
    }),
  ).toMatchObject({ child_thread_id: child, state: 'provisioned' });
  const childRuntime = runtime.requireProductRuntime(child, owner);
  expect(childRuntime).toMatchObject({
    workspace_jid: workspace,
    state: 'provisioning',
    conversation_id: null,
  });
  expect(db.getRegisteredGroup(workspace)?.customCwd).toBe(
    path.join(root, 'db', 'collaboration-workspaces', child),
  );
  expect(db.getWorkspaceAgentProfileId(`collaboration-${child}`)).toBe(
    profile.id,
  );
  expect(
    provisionReservedChild({
      spawnId: spawn,
      rootSessionId: parent,
      ownerId: owner,
    }),
  ).toMatchObject({ child_thread_id: child });
  vi.stubEnv('COLLABORATION_THREADS_V1', 'false');
  expect(() =>
    provisionReservedChild({
      spawnId: spawn,
      rootSessionId: parent,
      ownerId: owner,
    }),
  ).toThrow('disabled');
});
