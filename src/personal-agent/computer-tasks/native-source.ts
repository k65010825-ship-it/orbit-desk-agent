import { createHash } from 'node:crypto';
import type { PiDurableRuntimeAdapter } from '../durable-runtime.js';
import { authorizePrivateCollaboration } from '../collaboration/policy.js';
import {
  collaborationEpoch,
  findCollaborationInput,
  getCollaborationChild,
} from '../collaboration/store.js';

/** Host-only proof: `adapter`, native IDs, request body and expected epoch must
 * be taken from the active Pi callback and server state, never an HTTP body.
 * This establishes only provenance; it neither reserves nor authorizes a task. */
export async function verifyNativeComputerTaskSource(input: {
  adapter: PiDurableRuntimeAdapter;
  sessionId: string;
  ownerId: string;
  conversationId: Parameters<PiDurableRuntimeAdapter['productToolSource']>[0];
  taskId: number;
  callId: string;
  sourceRequestId: string;
  requestBody: string;
  expectedEpoch: number;
  expectedTool?: 'computer_task' | 'computer_task_start';
}) {
  const validateRoot = () => {
    const runtime = authorizePrivateCollaboration(
      input.sessionId,
      input.ownerId,
    );
    if (
      runtime.runtime_kind !== 'pi-durable' ||
      runtime.session_id !== input.sessionId ||
      runtime.owner_user_id !== input.ownerId ||
      runtime.conversation_id !== Number(input.conversationId) ||
      getCollaborationChild(input.sessionId) ||
      collaborationEpoch(input.sessionId) !== input.expectedEpoch
    )
      throw new Error('ComputerTask source unavailable');
    return runtime;
  };
  if (
    !input.requestBody ||
    input.requestBody.length > 65536 ||
    !input.callId ||
    !Number.isSafeInteger(input.expectedEpoch) ||
    input.expectedEpoch < 0
  )
    throw new Error('ComputerTask source unavailable');
  const before = validateRoot();
  const source = await input.adapter.verifyCollaborationToolCall(
    input.conversationId,
    input.taskId,
    input.callId,
    input.requestBody,
    input.expectedTool ?? 'computer_task',
  );
  const matches = source.inputs.filter(
    (row) => row.requestId === input.sourceRequestId,
  );
  if (
    matches.length !== 1 ||
    source.toolTaskId !== input.taskId ||
    Number(source.conversationId) !== before.conversation_id
  )
    throw new Error('ComputerTask native source unavailable');
  const productInput = findCollaborationInput(
    input.sessionId,
    matches[0].requestId,
    matches[0].submissionId,
  );
  if (!productInput) throw new Error('ComputerTask input receipt unavailable');
  const after = validateRoot();
  if (
    after.owner_user_id !== before.owner_user_id ||
    after.workspace_jid !== before.workspace_jid ||
    after.config_fingerprint !== before.config_fingerprint
  )
    throw new Error('ComputerTask source changed');
  // Opaque server-derived identity binds the source tuple and the exact
  // checkpoint arguments. It is not a capability and must not be exposed as
  // evidence of consent, image support or execution authority.
  const nativeSourceId = createHash('sha256')
    .update(
      JSON.stringify([
        input.sessionId,
        Number(input.conversationId),
        input.taskId,
        source.generationTaskId,
        source.inputs.map((item) => [
          item.requestId,
          item.submissionId,
          item.entryId,
        ]),
        input.callId,
        productInput.id,
        matches[0].requestId,
        matches[0].submissionId,
        input.expectedEpoch,
        input.requestBody,
      ]),
    )
    .digest('hex');
  return {
    nativeSourceId,
    ownerId: after.owner_user_id,
    workspaceJid: after.workspace_jid,
    rootSessionId: input.sessionId,
    inputId: productInput.id,
    sourceRequestId: matches[0].requestId,
    sourceSubmissionId: matches[0].submissionId,
    nativeTaskId: source.toolTaskId,
    generationTaskId: source.generationTaskId,
    callId: input.callId,
    epoch: input.expectedEpoch,
  };
}
