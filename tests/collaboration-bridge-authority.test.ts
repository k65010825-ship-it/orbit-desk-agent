import { createHash } from 'node:crypto';
import { beforeEach, expect, test, vi } from 'vitest';

const m = vi.hoisted(() => ({
  authorize: vi.fn(),
  tree: vi.fn(),
  inputs: vi.fn(),
  source: vi.fn(),
  result: vi.fn(),
}));
vi.mock('../src/personal-agent/collaboration/policy.js', () => ({
  authorizePrivateCollaboration: m.authorize,
}));
vi.mock('../src/personal-agent/collaboration/mailbox-store.js', () => ({
  mailboxThreadContext: m.tree,
}));
vi.mock('../src/personal-agent/product-runtime-store.js', () => ({
  listProductInputs: m.inputs,
  productTaskSource: m.source,
}));
import {
  assertPrivateCollaborationAuthority,
  readCommittedCollaborationReceipt,
} from '../src/personal-agent/collaboration/bridge-authority.js';
import type { PiDurableRuntimeAdapter } from '../src/personal-agent/durable-runtime.js';

const scope = {
  sessionId: 'child',
  ownerId: 'owner',
  rootSessionId: 'root',
  epoch: 3,
};
const digest = createHash('sha256').update('answer').digest('hex');
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('COLLABORATION_THREADS_V1', 'true');
  m.authorize.mockReturnValue({ conversation_id: 10 });
  m.tree.mockReturnValue({
    root_session_id: 'root',
    epoch: 3,
    state: 'active',
  });
  m.inputs.mockReturnValue([
    {
      id: 'input',
      request_id: 'request',
      submission_id: 11,
      state: 'completed',
    },
  ]);
  m.source.mockReturnValue({
    session_id: 'child',
    task_id: 12,
    answer_entry_id: 13,
    result_digest: digest,
  });
  m.result.mockResolvedValue({
    completed: true,
    taskId: 12,
    answerEntryId: 13,
    text: 'answer',
  });
});
const receipt = () =>
  readCommittedCollaborationReceipt({
    ...scope,
    requestId: 'request',
    conversationId: 10 as never,
    adapter: {
      committedInputResult: m.result,
    } as unknown as PiDurableRuntimeAdapter,
  });

test('requires live private authority and the exact tree epoch', () => {
  expect(assertPrivateCollaborationAuthority(scope).tree.epoch).toBe(3);
  m.tree.mockReturnValueOnce({
    root_session_id: 'root',
    epoch: 4,
    state: 'active',
  });
  expect(() => assertPrivateCollaborationAuthority(scope)).toThrow(
    'authority changed',
  );
  m.authorize.mockImplementationOnce(() => {
    throw new Error('revoked');
  });
  expect(() => assertPrivateCollaborationAuthority(scope)).toThrow('revoked');
  m.tree.mockReturnValue({
    root_session_id: 'root',
    epoch: 4,
    state: 'stopped',
  });
  expect(() =>
    assertPrivateCollaborationAuthority({ ...scope, epoch: 4 }),
  ).toThrow('authority changed');
  expect(
    assertPrivateCollaborationAuthority({ ...scope, epoch: 4, readOnly: true })
      .tree.state,
  ).toBe('stopped');
  vi.stubEnv('COLLABORATION_THREADS_V1', 'false');
  expect(() => assertPrivateCollaborationAuthority(scope)).toThrow('disabled');
});

test('requires a matching completed native source and rechecks authority after reading', async () => {
  await expect(receipt()).resolves.toEqual({
    inputId: 'input',
    requestId: 'request',
    submissionId: 11,
    taskId: 12,
    answerEntryId: 13,
    resultDigest: digest,
  });
  m.result.mockResolvedValueOnce({
    completed: true,
    taskId: 12,
    answerEntryId: 13,
    text: 'changed',
  });
  await expect(receipt()).rejects.toThrow('source mismatch');
  m.result.mockImplementationOnce(async () => {
    m.tree.mockReturnValue({
      root_session_id: 'root',
      epoch: 4,
      state: 'stopping',
    });
    return { completed: true, taskId: 12, answerEntryId: 13, text: 'answer' };
  });
  await expect(receipt()).rejects.toThrow('authority changed');
});
