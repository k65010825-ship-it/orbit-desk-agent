import { createHash } from 'node:crypto';
import type { PiDurableRuntimeAdapter } from '../durable-runtime.js';
import {
  productTaskSource,
  listProductInputs,
  markProductInputSubmitted,
  type ProductInputPayload,
} from '../product-runtime-store.js';
import { authorizePrivateCollaboration } from './policy.js';
import {
  findCollaborationInput,
  getCollaborationChild,
  markCollaborationSubmitted,
} from './store.js';
import {
  admitCollaborationMessage,
  admitWaitingChildren,
  collaborationNativeEntry,
  listMailboxThreads,
  mailboxThreadContext,
} from './mailbox-store.js';
import {
  FollowupTaskArguments,
  ListAgentsArguments,
  SendMessageArguments,
} from './mailbox-wire.js';

type ToolName = 'send_message' | 'followup_task' | 'list_agents' | 'wait_agent';
export type MailboxNativeContext = {
  adapter: PiDurableRuntimeAdapter;
  sessionId: string;
  ownerId: string;
  conversationId: Parameters<PiDurableRuntimeAdapter['productToolSource']>[0];
  taskId: number;
  callId: string;
};
function enabled() {
  if (process.env.COLLABORATION_THREADS_V1 !== 'true')
    throw new Error('Collaboration is disabled');
}
function authority(context: MailboxNativeContext, allowTerminal = false) {
  enabled();
  const runtime = authorizePrivateCollaboration(
    context.sessionId,
    context.ownerId,
    allowTerminal,
  );
  if (runtime.conversation_id !== Number(context.conversationId))
    throw new Error('Mailbox conversation changed');
  const tree = mailboxThreadContext(context.sessionId, context.ownerId);
  if (!tree || tree.state !== 'active')
    throw new Error('Mailbox tree unavailable');
  return tree;
}
async function verify(
  context: MailboxNativeContext,
  name: ToolName,
  args: unknown,
) {
  const before = authority(context);
  // A's verifier must validate the expected name against the actual assistant
  // tool call. The expected name is selected here, never from model arguments.
  const source = await context.adapter.verifyCollaborationToolCall(
    context.conversationId,
    context.taskId,
    context.callId,
    JSON.stringify(args),
    name,
  );
  if (
    source.toolTaskId !== context.taskId ||
    Number(source.conversationId) !== Number(context.conversationId) ||
    !source.inputs.length
  )
    throw new Error('Mailbox native source unavailable');
  const bound = [];
  for (const item of source.inputs) {
    let binding = findCollaborationInput(
      context.sessionId,
      item.requestId,
      item.submissionId,
    );
    if (!binding) {
      const product = listProductInputs(context.sessionId).find(
        (row) => row.request_id === item.requestId,
      );
      if (
        !product ||
        product.state !== 'admitted' ||
        product.submission_id !== null
      )
        throw new Error('Mailbox native input binding unavailable');
      const payload = JSON.parse(product.payload) as ProductInputPayload;
      const whenBusy =
        payload.followUpBehavior === 'steer' ? 'steer' : 'followUp';
      const entry = collaborationNativeEntry(context.sessionId, item.requestId);
      const original = entry
        ? JSON.stringify({ content: product.payload, whenBusy, entry })
        : JSON.stringify({ content: product.payload, whenBusy });
      await context.adapter.verifyActiveProductInput(
        context.conversationId,
        item.requestId,
        original,
      );
      authority(context);
      const current = await context.adapter.productToolSource(
        context.conversationId,
        context.taskId,
      );
      if (
        current.generationTaskId !== source.generationTaskId ||
        JSON.stringify(current.inputs) !== JSON.stringify(source.inputs)
      )
        throw new Error('Mailbox native source changed');
      markProductInputSubmitted(product.id, item.submissionId);
      binding = findCollaborationInput(
        context.sessionId,
        item.requestId,
        item.submissionId,
      );
      if (!binding) throw new Error('Mailbox native input binding unavailable');
    }
    bound.push({ item, binding });
  }
  const child = getCollaborationChild(context.sessionId);
  if (child?.state === 'uncertain') {
    if (
      !child.spawn_id ||
      !bound.some(
        ({ item }) => item.requestId === `collaboration:${child.spawn_id}`,
      )
    )
      throw new Error('Mailbox native spawn binding unavailable');
    authority(context);
    markCollaborationSubmitted(child.spawn_id, context.ownerId);
  }
  const after = authority(context);
  if (
    before.root_session_id !== after.root_session_id ||
    before.epoch !== after.epoch
  )
    throw new Error('Mailbox authority changed');
  return { tree: after, source, last: bound[bound.length - 1] };
}

/** Called exclusively from the host-owned native tool callback. */
export async function sendNativeMailbox(
  context: MailboxNativeContext,
  name: 'send_message' | 'followup_task',
  raw: unknown,
) {
  enabled();
  const args =
    name === 'send_message'
      ? SendMessageArguments.parse(raw)
      : FollowupTaskArguments.parse(raw);
  const content = 'content' in args ? args.content : args.task;
  const target = args.target_session_id;
  authorizePrivateCollaboration(target, context.ownerId, true);
  const { tree, source, last } = await verify(context, name, raw);
  authorizePrivateCollaboration(target, context.ownerId, true);
  const row = admitCollaborationMessage({
    rootSessionId: tree.root_session_id,
    senderSessionId: context.sessionId,
    receiverSessionId: target,
    ownerId: context.ownerId,
    sourceInputId: last.binding!.id,
    sourceRequestId: last.item.requestId,
    sourceSubmissionId: last.item.submissionId,
    sourceToolTaskId: String(source.toolTaskId),
    sourceGenerationId: String(source.generationTaskId),
    sourceCallId: context.callId,
    kind: name === 'send_message' ? 'MESSAGE' : 'FOLLOWUP',
    content,
    replyTo: args.reply_to,
    epoch: tree.epoch,
    now: Date.now(),
  });
  if (
    (row.state === 'admitted' && row.deadline_at <= Date.now()) ||
    row.state === 'cancelled' ||
    row.state === 'expired'
  )
    throw new Error('Mailbox message no longer admitted');
  // A replay returns the same identity and its current durable state; an ACK
  // or a later consumed state must never create another message.
  return { message_id: row.id, state: row.state };
}
export async function listNativeMailboxAgents(
  context: MailboxNativeContext,
  raw: unknown,
) {
  enabled();
  ListAgentsArguments.parse(raw);
  const { tree } = await verify(context, 'list_agents', raw);
  const threads = listMailboxThreads(
    tree.root_session_id,
    context.ownerId,
  ).filter((thread) => {
    try {
      authorizePrivateCollaboration(
        (thread as { session_id: string }).session_id,
        context.ownerId,
        true,
      );
      return true;
    } catch {
      return false;
    }
  });
  return { threads };
}

/** Subscribe to the next committed child final, then return immediately;
 * this native ToolTask never waits while holding the parent execution owner. */
export async function subscribeNativeChildren(
  context: MailboxNativeContext,
  raw: unknown,
) {
  ListAgentsArguments.parse(raw);
  const { tree, source, last } = await verify(context, 'wait_agent', raw);
  if (tree.root_session_id !== context.sessionId)
    throw new Error('Only a parent can wait for children');
  const wait = admitWaitingChildren({
    rootSessionId: tree.root_session_id,
    ownerId: context.ownerId,
    sourceInputId: last.binding!.id,
    sourceToolTaskId: String(source.toolTaskId),
    sourceGenerationId: String(source.generationTaskId),
    sourceCallId: context.callId,
    epoch: tree.epoch,
    now: Date.now(),
  });
  return wait
    ? { wait_id: wait.id, state: wait.state }
    : { state: 'no_active_children' as const };
}

/** Deterministic UTF-8 excerpt; no model generates or rewrites the answer. */
export function projectMailboxFinal(text: string) {
  const limit = 4096;
  if (!text)
    return {
      content: '[Empty final answer; open the child session.]',
      truncated: false,
    };
  if (Buffer.byteLength(text, 'utf8') <= limit)
    return { content: text, truncated: false };
  const suffix =
    '\n[Final truncated; open the child session for the full answer.]';
  const budget = limit - Buffer.byteLength(suffix, 'utf8');
  let content = '';
  let bytes = 0;
  for (const char of text) {
    const size = Buffer.byteLength(char, 'utf8');
    if (bytes + size > budget) break;
    content += char;
    bytes += size;
  }
  return { content: content + suffix, truncated: true };
}

/** Host completion callback only. Text and task are read from committed Pi
 * storage and checked against the immutable Product Input source receipt. */
export async function admitNativeMailboxFinal(input: {
  adapter: PiDurableRuntimeAdapter;
  sessionId: string;
  ownerId: string;
  conversationId: Parameters<PiDurableRuntimeAdapter['productToolSource']>[0];
  requestId: string;
  receiverSessionId: string;
}) {
  enabled();
  const context = { ...input, taskId: 0, callId: '' };
  const tree = authority(context, true);
  authorizePrivateCollaboration(input.receiverSessionId, input.ownerId);
  const product = listProductInputs(input.sessionId).find(
    (row) => row.request_id === input.requestId,
  );
  if (
    !product ||
    product.state !== 'completed' ||
    product.submission_id === null
  )
    throw new Error('Committed final unavailable');
  const receipt = productTaskSource(product.id);
  const result = await input.adapter.committedInputResult(
    input.conversationId,
    product.submission_id as Parameters<
      PiDurableRuntimeAdapter['committedInputResult']
    >[1],
  );
  if (
    !receipt ||
    !result.completed ||
    !result.taskId ||
    result.taskId !== receipt.task_id ||
    result.answerEntryId !== receipt.answer_entry_id
  )
    throw new Error('Committed final source mismatch');
  const after = authority(context, true);
  authorizePrivateCollaboration(input.receiverSessionId, input.ownerId);
  if (
    after.root_session_id !== tree.root_session_id ||
    after.epoch !== tree.epoch
  )
    throw new Error('Mailbox authority changed');
  const projection = projectMailboxFinal(result.text);
  const row = admitCollaborationMessage({
    rootSessionId: tree.root_session_id,
    senderSessionId: input.sessionId,
    receiverSessionId: input.receiverSessionId,
    ownerId: input.ownerId,
    sourceInputId: product.id,
    sourceRequestId: product.request_id,
    sourceSubmissionId: product.submission_id,
    sourceToolTaskId: `final:${product.id}`,
    sourceGenerationId: String(result.taskId),
    sourceCallId: `final:${product.id}`,
    kind: 'FINAL',
    content: projection.content,
    finalProof: {
      answerEntryId: result.answerEntryId!,
      resultDigest: createHash('sha256').update(result.text).digest('hex'),
      truncated: projection.truncated,
    },
    epoch: tree.epoch,
    now: Date.now(),
  });
  return { message_id: row.id, state: row.state };
}
