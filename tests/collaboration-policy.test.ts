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
  authorizePrivateCollaboration,
  canRegisterCollaborationSpawn,
  collaborationCapabilities,
} from '../src/personal-agent/collaboration/policy.js';
beforeEach(() => {
  vi.resetAllMocks();
  m.authorize.mockReturnValue({
    state: 'ready',
    goal_id: null,
    group_folder: 'folder',
  });
  m.agent.mockReturnValue({ source_kind: null });
  m.mounts.mockReturnValue([]);
  m.bindings.mockReturnValue([]);
});
test('checks owner with live product authority and allows legacy private sessions', () => {
  expect(authorizePrivateCollaboration('s', 'owner')).toMatchObject({
    state: 'ready',
  });
  expect(m.authorize).toHaveBeenCalledWith('s', 'owner');
  authorizePrivateCollaboration('s', 'owner', true);
  expect(m.authorize).toHaveBeenLastCalledWith('s', 'owner', {
    readOnly: true,
  });
  m.authorize.mockImplementation(() => {
    throw new Error('revoked');
  });
  expect(() => authorizePrivateCollaboration('s', 'other')).toThrow();
});
test('rejects unsupported origins and identifies disabled capabilities', () => {
  for (const fn of [m.group, m.handoff, m.cloud, m.channel]) {
    fn.mockReturnValueOnce({});
    expect(() => authorizePrivateCollaboration('s', 'owner')).toThrow();
  }
  m.agent.mockReturnValueOnce({ source_kind: 'native_thread' });
  expect(() => authorizePrivateCollaboration('s', 'owner')).toThrow();
  m.mounts.mockReturnValueOnce([{}]);
  expect(() => authorizePrivateCollaboration('s', 'owner')).toThrow();
  m.bindings.mockReturnValueOnce([{}]);
  expect(() => authorizePrivateCollaboration('s', 'owner')).toThrow();
  vi.stubEnv('COLLABORATION_THREADS_V1', 'false');
  expect(collaborationCapabilities()).toMatchObject({
    foundation: 'disabled',
    spawn: 'disabled',
    mailbox: 'disabled',
    wake: 'disabled',
  });
  expect(collaborationCapabilities().runtimes).toMatchObject({
    node_private: 'disabled',
    coding: 'unsupported',
    cloud: 'unsupported',
    group: 'unsupported',
    handoff: 'unsupported',
    goal: 'unsupported',
    im: 'unsupported',
  });
  vi.stubEnv('COLLABORATION_THREADS_V1', 'true');
  expect(collaborationCapabilities().runtimes.node_private).toBe('opt-in');
  expect(collaborationCapabilities()).toMatchObject({
    spawn: 'opt-in',
    mailbox: 'opt-in',
    wake: 'opt-in',
  });
  vi.unstubAllEnvs();
});

test('registers spawn only for opt-in private root contexts', () => {
  const runtime = {
    session_id: 's',
    owner_user_id: 'owner',
    group_folder: 'folder',
    goal_id: null,
  };
  vi.stubEnv('COLLABORATION_THREADS_V1', 'false');
  expect(canRegisterCollaborationSpawn(runtime)).toBe(false);
  vi.stubEnv('COLLABORATION_THREADS_V1', 'true');
  expect(canRegisterCollaborationSpawn(runtime)).toBe(true);
  m.group.mockReturnValueOnce({});
  expect(canRegisterCollaborationSpawn(runtime)).toBe(false);
  m.channel.mockReturnValueOnce({});
  expect(canRegisterCollaborationSpawn(runtime)).toBe(false);
  expect(canRegisterCollaborationSpawn({ ...runtime, goal_id: 'goal' })).toBe(
    false,
  );
  vi.unstubAllEnvs();
});
