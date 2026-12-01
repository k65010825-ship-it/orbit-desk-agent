import { collaborationRuntimeCapabilities } from './runtime-capabilities.js';
import { resolveCollaborationSpawnPolicy } from './types.js';
import { groupSessionOrigin } from '../../bot-groups/discussion-store.js';
import { getBotHandoffAssociationBySession } from '../../bot-groups/handoff-store.js';
import {
  getAgent,
  getSessionChannelOwner,
  listChannelMountsBySession,
  listImContextBindingsByAgent,
} from '../../db.js';
import {
  getCloudPlacement,
  requireProductRuntime,
  type ProductRuntime,
} from '../product-runtime-store.js';
import { getProductRuntimeService } from '../product-runtime.js';

function assertPrivateOrigin(runtime: ProductRuntime, sessionId: string) {
  const session = getAgent(sessionId);
  if (
    runtime.goal_id ||
    getCloudPlacement(sessionId) ||
    groupSessionOrigin(sessionId) ||
    getBotHandoffAssociationBySession(sessionId) ||
    !session ||
    (session.source_kind && session.source_kind !== 'manual') ||
    getSessionChannelOwner(runtime.group_folder, sessionId) ||
    listChannelMountsBySession(sessionId).length ||
    listImContextBindingsByAgent(sessionId).length
  )
    throw new Error('Private collaboration authority unavailable');
}

/** Check current product authority and exclude all non-private origins.
 * This check must be repeated at every admission and effect boundary. */
export function authorizePrivateCollaboration(
  sessionId: string,
  ownerId: string,
  readOnly = false,
) {
  const runtime = readOnly
    ? getProductRuntimeService().authorize(sessionId, ownerId, {
        readOnly: true,
      })
    : getProductRuntimeService().authorize(sessionId, ownerId);
  if (runtime.state !== 'ready')
    throw new Error('Private collaboration authority unavailable');
  assertPrivateOrigin(runtime, sessionId);
  return runtime;
}

/** A pending-intent Stop is safe after the runtime has been blocked. It still
 * validates current owner/workspace identity and excludes non-private origins;
 * this does not authorize execution, admission or native/device Stop. */
export function authorizePrivateIntentStop(sessionId: string, ownerId: string) {
  const runtime = requireProductRuntime(sessionId, ownerId);
  if (runtime.runtime_kind !== 'pi-durable')
    throw new Error('Private collaboration authority unavailable');
  assertPrivateOrigin(runtime, sessionId);
  return runtime;
}

/** Advertisement does not grant permission or enable unimplemented adapters. */
export function collaborationCapabilities() {
  return {
    foundation:
      process.env.COLLABORATION_THREADS_V1 === 'true' ? 'opt-in' : 'disabled',
    spawn:
      process.env.COLLABORATION_THREADS_V1 === 'true' ? 'opt-in' : 'disabled',
    mailbox:
      process.env.COLLABORATION_THREADS_V1 === 'true' ? 'opt-in' : 'disabled',
    wake:
      process.env.COLLABORATION_THREADS_V1 === 'true' ? 'opt-in' : 'disabled',
    adapterCapabilities: collaborationRuntimeCapabilities(
      process.env.COLLABORATION_THREADS_V1 === 'true',
    ),
    runtimes: {
      node_private:
        process.env.COLLABORATION_THREADS_V1 === 'true' ? 'opt-in' : 'disabled',
      coding: 'unsupported',
      cloud: 'unsupported',
      group: 'unsupported',
      handoff: 'unsupported',
      goal: 'unsupported',
      im: 'unsupported',
    },
  } as const;
}

/** Registry advertisement is not authority. Execute always rechecks the live
 * private session, native task, owner and tree fence. */
export function canRegisterCollaborationSpawn(runtime: {
  session_id: string;
  owner_user_id: string;
  group_folder: string;
  goal_id: string | null;
}) {
  const session = getAgent(runtime.session_id);
  return (
    process.env.COLLABORATION_THREADS_V1 === 'true' &&
    !runtime.goal_id &&
    !getCloudPlacement(runtime.session_id) &&
    !groupSessionOrigin(runtime.session_id) &&
    !getBotHandoffAssociationBySession(runtime.session_id) &&
    !!session &&
    (!session.source_kind || session.source_kind === 'manual') &&
    !getSessionChannelOwner(runtime.group_folder, runtime.session_id) &&
    !listChannelMountsBySession(runtime.session_id).length &&
    !listImContextBindingsByAgent(runtime.session_id).length
  );
}

export { resolveCollaborationSpawnPolicy };

/** Validate private-root owner authority and versioned spawn policy together. */
export function authorizeCollaborationSpawnPolicy(input: {
  sessionId: string;
  ownerId: string;
  isChildSession?: boolean;
  hasDirectOwnerInput?: boolean;
  policy?: {
    version?: unknown;
    purpose?: unknown;
    retention_policy?: unknown;
  };
}) {
  if (process.env.COLLABORATION_THREADS_V1 !== 'true')
    throw new Error('Collaboration is disabled');
  if (input.isChildSession)
    throw new Error('Collaboration child cannot spawn children');
  const runtime = authorizePrivateCollaboration(input.sessionId, input.ownerId);
  const policy = resolveCollaborationSpawnPolicy(input.policy);
  if (
    policy.purpose === 'persistent_thread' &&
    input.hasDirectOwnerInput === false
  )
    throw new Error('Persistent thread spawn requires direct owner input');
  return { runtime, policy };
}
