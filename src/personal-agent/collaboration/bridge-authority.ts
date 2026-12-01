import { createHash } from 'node:crypto';
import type { PiDurableRuntimeAdapter } from '../durable-runtime.js';
import {
  listProductInputs,
  productTaskSource,
} from '../product-runtime-store.js';
import { mailboxThreadContext } from './mailbox-store.js';
import { authorizePrivateCollaboration } from './policy.js';

/** Private Node collaboration only. This does not authorize a Group or Goal
 * bridge; its caller must independently authorize the other endpoint. Recheck
 * immediately before each effect, not merely before preparing it. */
export function assertPrivateCollaborationAuthority(input: {
  sessionId: string;
  ownerId: string;
  rootSessionId: string;
  epoch: number;
  readOnly?: boolean;
}) {
  if (process.env.COLLABORATION_THREADS_V1 !== 'true')
    throw new Error('Collaboration is disabled');
  const runtime = authorizePrivateCollaboration(
    input.sessionId,
    input.ownerId,
    input.readOnly,
  );
  const tree = mailboxThreadContext(input.sessionId, input.ownerId);
  if (
    !tree ||
    (!input.readOnly && tree.state !== 'active') ||
    (input.readOnly &&
      !['active', 'stopping', 'stopped'].includes(tree.state)) ||
    tree.root_session_id !== input.rootSessionId ||
    tree.epoch !== input.epoch
  )
    throw new Error('Collaboration authority changed');
  return { runtime, tree };
}

/** Verify a completed Product Input against its committed Pi answer and source.
 * This reads only: neither admission nor execution is implied by this receipt. */
export async function readCommittedCollaborationReceipt(input: {
  sessionId: string;
  ownerId: string;
  rootSessionId: string;
  epoch: number;
  requestId: string;
  adapter: PiDurableRuntimeAdapter;
  conversationId: Parameters<
    PiDurableRuntimeAdapter['committedInputResult']
  >[0];
}) {
  const authority = { ...input, readOnly: true };
  const { runtime } = assertPrivateCollaborationAuthority(authority);
  if (runtime.conversation_id !== Number(input.conversationId))
    throw new Error('Collaboration conversation changed');
  const product = listProductInputs(input.sessionId).find(
    (row) => row.request_id === input.requestId,
  );
  if (
    !product ||
    product.state !== 'completed' ||
    product.submission_id === null
  )
    throw new Error('Committed input unavailable');
  const source = productTaskSource(product.id);
  const result = await input.adapter.committedInputResult(
    input.conversationId,
    product.submission_id as Parameters<
      PiDurableRuntimeAdapter['committedInputResult']
    >[1],
  );
  if (
    !source ||
    source.session_id !== input.sessionId ||
    !result.completed ||
    result.taskId !== source.task_id ||
    result.answerEntryId !== source.answer_entry_id ||
    createHash('sha256').update(result.text).digest('hex') !==
      source.result_digest
  )
    throw new Error('Committed source mismatch');
  const current = assertPrivateCollaborationAuthority(authority);
  if (current.runtime.conversation_id !== Number(input.conversationId))
    throw new Error('Collaboration conversation changed');
  return {
    inputId: product.id,
    requestId: product.request_id,
    submissionId: product.submission_id,
    taskId: source.task_id,
    answerEntryId: source.answer_entry_id,
    resultDigest: source.result_digest,
  };
}
