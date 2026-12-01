import { createHash, randomUUID } from 'node:crypto';
import {
  getAgentProfileForUser,
  getWorkspaceAgentProfileId,
} from '../../db.js';
import type { PiDurableRuntimeAdapter } from '../durable-runtime.js';
import { authorizePrivateCollaboration } from './policy.js';
import {
  chargeCollaborationUsage,
  configureCollaborationUsage,
  type CollaborationUsageLimits,
  type CollaborationUsageMetric,
  fenceCollaborationTree,
  finishCollaborationChild,
  failUnprovisionedReservation,
  findCollaborationInput,
  reserveCollaborationIntent,
  reserveCollaborationSpawn,
} from './store.js';
import {
  resolveCollaborationSpawnPolicy,
  SpawnIntentV1,
  type SpawnPurposeV1,
  type SpawnRetentionPolicyV1,
} from './types.js';

/** Host-only entry point: adapter, task and call identifiers must come from the
 * active Pi Durable tool callback, not model arguments or HTTP. No child is
 * created here. Callers must reauthorize before every later side effect. */
export async function reserveNativeCollaboration(input: {
  adapter: PiDurableRuntimeAdapter;
  sessionId: string;
  ownerId: string;
  conversationId: Parameters<PiDurableRuntimeAdapter['productToolSource']>[0];
  taskId: number;
  callId: string;
  sourceRequestId: string;
  expectedEpoch: number;
  requestId: string;
  requestBody: string;
  contextMode: 'none' | 'summary' | 'last_n';
  contextDigest: string;
  grantDigest: string;
  policy?: {
    version?: number;
    purpose?: SpawnPurposeV1;
    retention_policy?: SpawnRetentionPolicyV1;
  };
  frozen?: {
    childSessionId: string;
    childWorkspaceJid: string;
    childProfileId?: string;
    task: string;
    contextJson: string;
  };
}) {
  if (process.env.COLLABORATION_THREADS_V1 !== 'true')
    throw new Error('Collaboration is disabled');
  let runtime = authorizePrivateCollaboration(input.sessionId, input.ownerId);
  if (runtime.conversation_id !== Number(input.conversationId))
    throw new Error('Collaboration conversation changed');
  const source = await input.adapter.verifyCollaborationToolCall(
    input.conversationId,
    input.taskId,
    input.callId,
    input.requestBody,
  );
  const matches = source.inputs.filter(
    (item) => item.requestId === input.sourceRequestId,
  );
  if (
    matches.length !== 1 ||
    source.toolTaskId !== input.taskId ||
    Number(source.conversationId) !== runtime.conversation_id ||
    !input.callId
  )
    throw new Error('Native source unavailable');
  const bound = findCollaborationInput(
    input.sessionId,
    matches[0].requestId,
    matches[0].submissionId,
  );
  if (!bound) throw new Error('Native input binding unavailable');
  const profileId = getWorkspaceAgentProfileId(runtime.group_folder);
  if (!profileId || !getAgentProfileForUser(profileId, input.ownerId))
    throw new Error('Profile authority unavailable');
  if (!input.requestBody || input.requestBody.length > 65536)
    throw new Error('Invalid collaboration request');
  const requestDigest = createHash('sha256')
    .update(
      JSON.stringify([
        input.requestBody,
        input.contextMode,
        input.contextDigest,
        input.grantDigest,
      ]),
    )
    .digest('hex');
  const policy = resolveCollaborationSpawnPolicy(input.policy);
  const intent = SpawnIntentV1.parse({
    request_id: input.requestId,
    request_digest: requestDigest,
    source_input_id: bound.id,
    source_native_tool_task_id: String(source.toolTaskId),
    source_generation_task_id: String(source.generationTaskId),
    source_call_id: input.callId,
    context_mode: input.contextMode,
    context_digest: input.contextDigest,
    grant_digest: input.grantDigest,
    policy_version: policy.version,
    purpose: policy.purpose,
    retention_policy: policy.retention_policy,
  });
  runtime = authorizePrivateCollaboration(input.sessionId, input.ownerId);
  if (runtime.conversation_id !== Number(input.conversationId))
    throw new Error('Collaboration conversation changed');
  const reservation = {
    ownerId: input.ownerId,
    workspaceJid: runtime.workspace_jid,
    rootSessionId: input.sessionId,
    profileId,
    expectedEpoch: input.expectedEpoch,
    sourceInputId: intent.source_input_id,
    sourceRequestId: input.sourceRequestId,
    sourceToolTaskId: intent.source_native_tool_task_id,
    sourceGenerationTaskId: intent.source_generation_task_id,
    sourceCallId: intent.source_call_id,
    requestId: intent.request_id,
    requestDigest: intent.request_digest,
    contextMode: intent.context_mode,
    contextDigest: intent.context_digest,
    grantDigest: intent.grant_digest,
    policyVersion: policy.version,
    purpose: policy.purpose,
    retentionPolicy: policy.retention_policy,
    id: randomUUID(),
    now: new Date().toISOString(),
  };
  if (!input.frozen) return reserveCollaborationIntent(reservation);
  return reserveCollaborationSpawn(reservation, {
    ...input.frozen,
    contextDigest: input.contextDigest,
    now: reservation.now,
  });
}

/** Stop future admissions; the caller must separately stop in-flight effects. */
export function fenceNativeCollaboration(
  sessionId: string,
  ownerId: string,
  revision: number,
  epoch: number,
) {
  if (process.env.COLLABORATION_THREADS_V1 !== 'true')
    throw new Error('Collaboration is disabled');
  authorizePrivateCollaboration(sessionId, ownerId);
  fenceCollaborationTree(sessionId, revision, epoch);
}

/** Only use after the adapter has proven provisioning did not occur. */
export function failNativeCollaborationReservation(
  sessionId: string,
  ownerId: string,
  spawnId: string,
) {
  authorizePrivateCollaboration(sessionId, ownerId);
  return failUnprovisionedReservation(
    sessionId,
    spawnId,
    new Date().toISOString(),
  );
}

/** Commit a terminal child and release its live seat; adapters must first prove
 * the native terminal state and stop further effects. */
export function finishNativeCollaborationChild(
  rootSessionId: string,
  childSessionId: string,
  ownerId: string,
  status: 'completed' | 'failed' | 'cancelled',
  revision: number,
) {
  authorizePrivateCollaboration(rootSessionId, ownerId);
  authorizePrivateCollaboration(childSessionId, ownerId);
  finishCollaborationChild(
    rootSessionId,
    childSessionId,
    status,
    revision,
    new Date().toISOString(),
  );
}

/** Adapter-only: limits must be selected by host policy, never model text. */
export function configureNativeCollaborationUsage(
  root: string,
  thread: string,
  ownerId: string,
  limits: CollaborationUsageLimits,
) {
  if (process.env.COLLABORATION_THREADS_V1 !== 'true')
    throw new Error('Collaboration is disabled');
  authorizePrivateCollaboration(root, ownerId);
  if (thread !== root) authorizePrivateCollaboration(thread, ownerId);
  configureCollaborationUsage(root, thread, limits);
}

/** Adapter-only: request ID and amount must be derived from the native effect
 * or checkpoint, and authorization must be repeated before the effect itself. */
export function chargeNativeCollaborationUsage(input: {
  root: string;
  thread: string;
  ownerId: string;
  epoch: number;
  requestId: string;
  metric: CollaborationUsageMetric;
  amount: number;
}) {
  if (process.env.COLLABORATION_THREADS_V1 !== 'true')
    throw new Error('Collaboration is disabled');
  authorizePrivateCollaboration(input.root, input.ownerId);
  if (input.thread !== input.root)
    authorizePrivateCollaboration(input.thread, input.ownerId);
  return chargeCollaborationUsage({ ...input, now: new Date().toISOString() });
}
