import { beforeEach, expect, test, vi } from 'vitest';
const m = vi.hoisted(() => ({
  authorize: vi.fn(),
  find: vi.fn(),
  child: vi.fn(),
  tree: vi.fn(),
  admit: vi.fn(),
  threads: vi.fn(),
  source: vi.fn(),
  inputs: vi.fn(),
}));
vi.mock('../src/personal-agent/collaboration/policy.js', () => ({
  authorizePrivateCollaboration: m.authorize,
}));
vi.mock('../src/personal-agent/collaboration/store.js', () => ({
  findCollaborationInput: m.find,
  getCollaborationChild: m.child,
}));
vi.mock('../src/personal-agent/collaboration/mailbox-store.js', () => ({
  mailboxThreadContext: m.tree,
  admitCollaborationMessage: m.admit,
  listMailboxThreads: m.threads,
}));
vi.mock('../src/personal-agent/product-runtime-store.js', () => ({
  productTaskSource: m.source,
  listProductInputs: m.inputs,
}));
import {
  sendNativeMailbox,
  listNativeMailboxAgents,
} from '../src/personal-agent/collaboration/mailbox-service.js';
import type { PiDurableRuntimeAdapter } from '../src/personal-agent/durable-runtime.js';
const verify = vi.fn();
const ctx = {
  adapter: {
    verifyCollaborationToolCall: verify,
  } as unknown as PiDurableRuntimeAdapter,
  sessionId: 'child',
  ownerId: 'owner',
  conversationId: 1 as Parameters<
    PiDurableRuntimeAdapter['productToolSource']
  >[0],
  taskId: 2,
  callId: 'call',
};
const args = { target_session_id: 'root', content: 'working' };
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('COLLABORATION_THREADS_V1', 'true');
  m.authorize.mockReturnValue({ conversation_id: 1 });
  m.tree.mockReturnValue({
    root_session_id: 'root',
    epoch: 0,
    state: 'active',
  });
  m.child.mockReturnValue({ state: 'submitted', spawn_id: 'spawn' });
  m.find.mockImplementation((sessionId, requestId, submissionId) =>
    sessionId === 'child' &&
    requestId === 'collaboration:spawn' &&
    submissionId === 4
      ? { id: 'input' }
      : undefined,
  );
  m.inputs.mockReturnValue([]);
  m.admit.mockReturnValue({
    id: 'message',
    state: 'admitted',
    deadline_at: Date.now() + 10000,
  });
  verify.mockResolvedValue({
    conversationId: 1,
    toolTaskId: 2,
    generationTaskId: 3,
    inputs: [{ requestId: 'collaboration:spawn', submissionId: 4, entryId: 5 }],
  });
});
test('derives source and tool name from the native host callback', async () => {
  expect(await sendNativeMailbox(ctx, 'send_message', args)).toEqual({
    message_id: 'message',
    state: 'admitted',
  });
  expect(verify).toHaveBeenCalledWith(
    1,
    2,
    'call',
    JSON.stringify(args),
    'send_message',
  );
  expect(m.find).toHaveBeenCalledWith('child', 'collaboration:spawn', 4);
  expect(m.admit).toHaveBeenCalledWith(
    expect.objectContaining({
      senderSessionId: 'child',
      ownerId: 'owner',
      sourceInputId: 'input',
      sourceToolTaskId: '2',
      sourceGenerationId: '3',
      sourceCallId: 'call',
      kind: 'MESSAGE',
    }),
  );
  await expect(
    sendNativeMailbox(ctx, 'send_message', {
      ...args,
      sender_session_id: 'root',
    }),
  ).rejects.toThrow();
});
test('fails closed on disabled capability, native forgery, missing binding, and revocation', async () => {
  vi.stubEnv('COLLABORATION_THREADS_V1', 'false');
  await expect(sendNativeMailbox(ctx, 'send_message', args)).rejects.toThrow(
    'disabled',
  );
  vi.stubEnv('COLLABORATION_THREADS_V1', 'true');
  verify.mockRejectedValueOnce(new Error('forged'));
  await expect(sendNativeMailbox(ctx, 'send_message', args)).rejects.toThrow(
    'forged',
  );
  m.find.mockReturnValueOnce(undefined);
  await expect(sendNativeMailbox(ctx, 'send_message', args)).rejects.toThrow(
    'binding',
  );
  m.authorize
    .mockImplementationOnce(() => ({ conversation_id: 1 }))
    .mockImplementationOnce(() => ({ conversation_id: 1 }))
    .mockImplementationOnce(() => {
      throw new Error('revoked');
    });
  await expect(sendNativeMailbox(ctx, 'send_message', args)).rejects.toThrow(
    'revoked',
  );
  expect(m.admit).not.toHaveBeenCalled();
});
test('list filters revoked sessions and is a verified native read', async () => {
  m.threads.mockReturnValue([
    { session_id: 'root' },
    { session_id: 'revoked' },
  ]);
  m.authorize.mockImplementation((id: string) => {
    if (id === 'revoked') throw new Error('revoked');
    return { conversation_id: 1 };
  });
  expect(await listNativeMailboxAgents(ctx, {})).toEqual({
    threads: [{ session_id: 'root' }],
  });
  expect(verify).toHaveBeenCalledWith(1, 2, 'call', '{}', 'list_agents');
});
