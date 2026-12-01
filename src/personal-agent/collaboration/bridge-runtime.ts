import { getProductRuntimeService } from '../product-runtime.js';
import { assertPrivateCollaborationAuthority } from './bridge-authority.js';
import { collaborationBridgeAdmission } from './bridge-admission.js';
import {
  collaborationBridgeDatabase,
  goalBridgeRoots,
  goalCancelIntents,
  reserveGoalCancelIntents,
  updateGoalCancelIntent,
  updateGoalSessionStopState,
  revokeGoalBridgeBindings,
} from './bridge-store.js';
import { mailboxThreadContext } from './mailbox-store.js';

/** Host-only wiring: never creates another durable owner. */
export function getCollaborationBridgeService() {
  return collaborationBridgeAdmission(collaborationBridgeDatabase(), {
    assertPrivate: assertPrivateCollaborationAuthority,
    committedReceipt: ({
      sessionId,
      ownerId,
      rootSessionId,
      requestId,
      epoch,
    }) =>
      getProductRuntimeService().readCollaborationReceipt({
        ownerId,
        parentSessionId: rootSessionId,
        childSessionId: sessionId,
        requestId,
        epoch,
      }),
  });
}
export function currentCollaborationRootEpoch(root: string, owner: string) {
  const context = mailboxThreadContext(root, owner);
  if (
    !context ||
    context.root_session_id !== root ||
    context.state !== 'active'
  )
    throw Error('Tree unavailable');
  assertPrivateCollaborationAuthority({
    sessionId: root,
    ownerId: owner,
    rootSessionId: root,
    epoch: context.epoch,
    readOnly: true,
  });
  return context.epoch;
}

/** Reserve within the Goal update transaction; no runtime effect is started. */
export function reserveGoalCollaborationCancellation(
  goalId: string,
  ownerId: string,
  revision: number,
) {
  reserveGoalCancelIntents(
    collaborationBridgeDatabase(),
    goalId,
    ownerId,
    revision,
  );
}
export function listGoalCollaborationCancellations(
  goalId: string,
  ownerId: string,
) {
  return goalCancelIntents(collaborationBridgeDatabase(), goalId, ownerId);
}
export async function stopGoalCollaborationTrees(
  goalId: string,
  ownerId: string,
) {
  const db = collaborationBridgeDatabase();
  const receipts = [];
  for (const intent of goalCancelIntents(db, goalId, ownerId)) {
    if (intent.state === 'stopped') {
      receipts.push({
        rootSessionId: intent.root_session_id,
        requestId: intent.request_id,
        stopId: intent.stop_id,
        state: 'stopped' as const,
      });
      continue;
    }
    try {
      const receipt = await getProductRuntimeService().stopCollaborationTree({
        ownerId,
        parentSessionId: intent.root_session_id,
        requestId: intent.request_id,
        userIntent: 'stop',
      });
      if (intent.stop_id && intent.stop_id !== receipt.stopId)
        throw Error('Stop identity changed');
      updateGoalCancelIntent(
        db,
        intent.request_id,
        ownerId,
        receipt.state,
        receipt.stopId,
      );
      receipts.push({ rootSessionId: intent.root_session_id, ...receipt });
    } catch {
      updateGoalCancelIntent(db, intent.request_id, ownerId, 'uncertain', null);
      receipts.push({
        rootSessionId: intent.root_session_id,
        requestId: intent.request_id,
        stopId: intent.stop_id,
        state: 'uncertain' as const,
      });
    }
  }
  return receipts;
}
export function goalCollaborationRoots(goalId: string, ownerId: string) {
  return goalBridgeRoots(collaborationBridgeDatabase(), goalId, ownerId);
}
export function revokeGoalCollaborationBindings(
  goalId: string,
  ownerId: string,
) {
  return revokeGoalBridgeBindings(
    collaborationBridgeDatabase(),
    goalId,
    ownerId,
  );
}

export function recordGoalSessionStop(
  goalId: string,
  ownerId: string,
  state: 'uncertain' | 'stopped',
) {
  updateGoalSessionStopState(
    collaborationBridgeDatabase(),
    goalId,
    ownerId,
    state,
  );
}
