import { beforeEach, expect, test, vi } from 'vitest';

const m = vi.hoisted(() => ({
  authorize: vi.fn(),
  agent: vi.fn(),
  channel: vi.fn(),
  mounts: vi.fn(),
  bindings: vi.fn(),
  group: vi.fn(),
  handoff: vi.fn(),
  cloud: vi.fn(),
}));

vi.mock('../src/db.js', () => ({
  getAgent: m.agent,
  getSessionChannelOwner: m.channel,
  listChannelMountsBySession: m.mounts,
  listImContextBindingsByAgent: m.bindings,
}));
vi.mock('../src/bot-groups/discussion-store.js', () => ({
  groupSessionOrigin: m.group,
}));
vi.mock('../src/bot-groups/handoff-store.js', () => ({
  getBotHandoffAssociationBySession: m.handoff,
}));
vi.mock('../src/personal-agent/product-runtime-store.js', () => ({
  getCloudPlacement: m.cloud,
}));
vi.mock('../src/personal-agent/product-runtime.js', () => ({
  getProductRuntimeService: () => ({ authorize: m.authorize }),
}));

import {
  authorizeCollaborationSpawnPolicy,
  resolveCollaborationSpawnPolicy,
} from '../src/personal-agent/collaboration/policy.js';
import {
  SpawnIntentV1,
  SpawnPolicyV1,
} from '../src/personal-agent/collaboration/types.js';

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('COLLABORATION_THREADS_V1', 'true');
  m.authorize.mockReturnValue({
    state: 'ready',
    goal_id: null,
    group_folder: 'folder',
  });
  m.agent.mockReturnValue({ source_kind: 'manual' });
  m.mounts.mockReturnValue([]);
  m.bindings.mockReturnValue([]);
});

test('resolves versioned spawn purpose and retention defaults and rejects invalid combinations', () => {
  expect(resolveCollaborationSpawnPolicy()).toEqual({
    version: 1,
    purpose: 'helper',
    retention_policy: 'ephemeral',
  });
  expect(
    resolveCollaborationSpawnPolicy({ purpose: 'persistent_thread' }),
  ).toEqual({
    version: 1,
    purpose: 'persistent_thread',
    retention_policy: 'kept',
  });
  expect(
    resolveCollaborationSpawnPolicy({
      version: 1,
      purpose: 'helper',
      retention_policy: 'kept',
    }),
  ).toEqual({
    version: 1,
    purpose: 'helper',
    retention_policy: 'kept',
  });
  expect(() =>
    resolveCollaborationSpawnPolicy({
      purpose: 'persistent_thread',
      retention_policy: 'ephemeral',
    }),
  ).toThrow();
  expect(() =>
    resolveCollaborationSpawnPolicy({
      version: 2,
      purpose: 'helper',
      retention_policy: 'ephemeral',
    }),
  ).toThrow();
  expect(
    SpawnPolicyV1.safeParse({
      version: 1,
      purpose: 'helper',
      retention_policy: 'ephemeral',
      extra: true,
    }).success,
  ).toBe(false);
  expect(
    SpawnIntentV1.safeParse({
      request_id: 'req',
      request_digest: 'a'.repeat(64),
      source_input_id: 'inp',
      source_native_tool_task_id: '1',
      source_generation_task_id: '2',
      source_call_id: 'call',
      context_mode: 'none',
      context_digest: 'b'.repeat(64),
      grant_digest: 'c'.repeat(64),
      policy_version: 1,
      purpose: 'persistent_thread',
      retention_policy: 'ephemeral',
    }).success,
  ).toBe(false);
});

test('enforces private owner authority and blocks child or peer-triggered persistent_thread spawns', () => {
  expect(
    authorizeCollaborationSpawnPolicy({
      sessionId: 'root',
      ownerId: 'owner',
      isChildSession: false,
      hasDirectOwnerInput: true,
      policy: { purpose: 'persistent_thread', retention_policy: 'kept' },
    }).policy,
  ).toEqual({
    version: 1,
    purpose: 'persistent_thread',
    retention_policy: 'kept',
  });

  expect(() =>
    authorizeCollaborationSpawnPolicy({
      sessionId: 'child',
      ownerId: 'owner',
      isChildSession: true,
      hasDirectOwnerInput: true,
    }),
  ).toThrow('Collaboration child cannot spawn children');

  expect(() =>
    authorizeCollaborationSpawnPolicy({
      sessionId: 'root',
      ownerId: 'owner',
      isChildSession: false,
      hasDirectOwnerInput: false,
      policy: { purpose: 'persistent_thread' },
    }),
  ).toThrow('Persistent thread spawn requires direct owner input');

  m.group.mockReturnValueOnce({});
  expect(() =>
    authorizeCollaborationSpawnPolicy({
      sessionId: 'root',
      ownerId: 'owner',
      hasDirectOwnerInput: true,
      policy: { purpose: 'helper', retention_policy: 'ephemeral' },
    }),
  ).toThrow('Private collaboration authority unavailable');

  vi.stubEnv('COLLABORATION_THREADS_V1', 'false');
  expect(() =>
    authorizeCollaborationSpawnPolicy({
      sessionId: 'root',
      ownerId: 'owner',
    }),
  ).toThrow('Collaboration is disabled');
  vi.unstubAllEnvs();
});
