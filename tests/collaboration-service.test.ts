import { beforeEach, expect, test, vi } from 'vitest';
const mocks = vi.hoisted(() => ({
  authorize: vi.fn(),
  profile: vi.fn(),
  profileId: vi.fn(),
  find: vi.fn(),
  reserve: vi.fn(),
  reserveFrozen: vi.fn(),
}));
vi.mock('../src/db.js', () => ({
  getAgentProfileForUser: mocks.profile,
  getWorkspaceAgentProfileId: mocks.profileId,
}));
vi.mock('../src/personal-agent/collaboration/policy.js', () => ({
  authorizePrivateCollaboration: mocks.authorize,
}));
vi.mock('../src/personal-agent/collaboration/store.js', () => ({
  findCollaborationInput: mocks.find,
  reserveCollaborationIntent: mocks.reserve,
  reserveCollaborationSpawn: mocks.reserveFrozen,
  fenceCollaborationTree: vi.fn(),
  failUnprovisionedReservation: vi.fn(),
}));
import { reserveNativeCollaboration } from '../src/personal-agent/collaboration/service.js';
import type { PiDurableRuntimeAdapter } from '../src/personal-agent/durable-runtime.js';
const source = {
  conversationId: 1,
  toolTaskId: 2,
  generationTaskId: 3,
  inputs: [{ requestId: 'input', submissionId: 4, entryId: 5 }],
};
const verify = vi.fn();
const args = {
  adapter: {
    verifyCollaborationToolCall: verify,
  } as unknown as PiDurableRuntimeAdapter,
  sessionId: 's',
  ownerId: 'owner',
  conversationId: 1 as Parameters<
    PiDurableRuntimeAdapter['productToolSource']
  >[0],
  taskId: 2,
  callId: 'call',
  sourceRequestId: 'input',
  expectedEpoch: 0,
  requestId: 'request',
  requestBody: '{}',
  contextMode: 'none' as const,
  contextDigest: 'a'.repeat(64),
  grantDigest: 'b'.repeat(64),
};
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('COLLABORATION_THREADS_V1', 'true');
  mocks.authorize.mockReturnValue({
    conversation_id: 1,
    group_folder: 'folder',
    workspace_jid: 'workspace',
  });
  mocks.profileId.mockReturnValue('profile');
  mocks.profile.mockReturnValue({ id: 'profile' });
  mocks.find.mockReturnValue({ id: 'input-id' });
  mocks.reserve.mockReturnValue({ id: 'spawn' });
  verify.mockResolvedValue(source);
});
test('checks native call and input binding and reauthorizes before reservation', async () => {
  expect(await reserveNativeCollaboration(args)).toEqual({ id: 'spawn' });
  expect(verify).toHaveBeenCalledWith(1, 2, 'call', '{}');
  expect(mocks.authorize).toHaveBeenCalledTimes(2);
  expect(mocks.find).toHaveBeenCalledWith('s', 'input', 4);
  expect(mocks.reserve).toHaveBeenCalledWith(
    expect.objectContaining({
      sourceInputId: 'input-id',
      sourceToolTaskId: '2',
      sourceGenerationTaskId: '3',
      sourceCallId: 'call',
    }),
  );
});
test('refuses disabled feature, unproven calls and changed authority', async () => {
  vi.stubEnv('COLLABORATION_THREADS_V1', 'false');
  await expect(reserveNativeCollaboration(args)).rejects.toThrow();
  expect(verify).not.toHaveBeenCalled();
  vi.stubEnv('COLLABORATION_THREADS_V1', 'true');
  verify.mockRejectedValueOnce(new Error('invalid call'));
  await expect(reserveNativeCollaboration(args)).rejects.toThrow(
    'invalid call',
  );
  mocks.authorize
    .mockReturnValueOnce({
      conversation_id: 1,
      group_folder: 'folder',
      workspace_jid: 'workspace',
    })
    .mockImplementationOnce(() => {
      throw new Error('revoked');
    });
  await expect(reserveNativeCollaboration(args)).rejects.toThrow('revoked');
  expect(mocks.reserve).not.toHaveBeenCalled();
});

test('native proof reserves the exact frozen payload atomically', async () => {
  mocks.reserveFrozen.mockReturnValue({
    reservation: { id: 'spawn' },
    payload: {},
  });
  const frozen = {
    childSessionId: 'child',
    childWorkspaceJid: 'workspace',
    childProfileId: 'profile',
    task: 'task',
    contextJson: '{"mode":"none"}',
  };
  await expect(
    reserveNativeCollaboration({ ...args, frozen }),
  ).resolves.toMatchObject({ reservation: { id: 'spawn' } });
  expect(mocks.reserveFrozen).toHaveBeenCalledWith(
    expect.objectContaining({
      sourceInputId: 'input-id',
      sourceToolTaskId: '2',
      sourceCallId: 'call',
    }),
    expect.objectContaining({ ...frozen, contextDigest: args.contextDigest }),
  );
});
