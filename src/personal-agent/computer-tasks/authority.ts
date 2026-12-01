import { createHash } from 'node:crypto';
import { getAgentProfileForUser } from '../../db.js';
import { computerConnectionRevision } from '../../runtime-config.js';
import { productModelConfiguration } from '../product-model.js';
import { resolveComputerExecutionBinding } from '../computer-resources/authority.js';
import { assertHumanScreenControlAbsent } from '../computer-resources/screen-lease.js';
import { authorizePrivateCollaboration } from '../collaboration/policy.js';
import { getCollaborationChild } from '../collaboration/store.js';
import { listPersonalDevices } from '../device-store.js';
import {
  ComputerTaskDeviceDisconnectedError,
  ComputerTaskNeedsConfigurationError,
  ComputerTaskTakeoverPausedError,
  readComputerTaskExecution,
} from './execution-store.js';
import {
  computerTaskImageConsent,
  readComputerTaskModelBinding,
  readComputerTaskNativeLease,
  type ComputerTaskRequest,
  type ImageConsentModel,
  type ImageConsentScope,
} from './request-store.js';

export function computerTaskModelConfigurationDigest(model: {
  id: string;
  api: string;
  baseUrl: string;
  modelId: string;
  maxOutputTokens: number;
  visionInput: boolean;
}) {
  return createHash('sha256')
    .update(
      JSON.stringify({
        id: model.id,
        api: model.api,
        baseUrl: model.baseUrl,
        modelId: model.modelId,
        maxOutputTokens: model.maxOutputTokens,
        visionInput: model.visionInput,
      }),
    )
    .digest('hex');
}

export function assertComputerTaskFrozenModel(
  jid: string,
  ownerId: string,
  frozen: ImageConsentModel,
) {
  const profile = getAgentProfileForUser(frozen.profile_id, ownerId);
  if (
    !profile?.model_config_id ||
    profile.model_config_id !== frozen.provider_id ||
    profile.identity_hash !== frozen.profile_identity_hash
  )
    throw new ComputerTaskNeedsConfigurationError('Profile changed');
  let revision: string;
  let model: ReturnType<typeof productModelConfiguration>;
  try {
    revision = computerConnectionRevision(profile.model_config_id);
    model = productModelConfiguration(jid, profile.model_config_id, {
      readOnly: true,
    });
  } catch (error) {
    throw new ComputerTaskNeedsConfigurationError(
      error instanceof Error
        ? error.message
        : 'Model configuration unavailable',
    );
  }
  const digest = computerTaskModelConfigurationDigest(model);
  if (
    !model.visionInput ||
    model.id !== frozen.provider_id ||
    model.modelId !== frozen.model_id ||
    revision !== frozen.connection_revision ||
    digest !== frozen.configuration_digest ||
    computerConnectionRevision(model.id) !== revision
  )
    throw new ComputerTaskNeedsConfigurationError('Model changed');
  return { profile, model, revision, digest };
}

export function assertComputerTaskDeviceOnline(
  ownerId: string,
  resourceId: string,
) {
  const device = listPersonalDevices(ownerId).find(
    (entry) => entry.id === resourceId,
  );
  if (!device || device.state !== 'active' || !device.online)
    throw new ComputerTaskDeviceDisconnectedError(
      'Computer device disconnected',
    );
  return device;
}

export function imageConsentScope(
  jid: string,
  session: string,
  ownerId: string,
  deviceConsentId: string,
  request: ComputerTaskRequest,
  frozen: ImageConsentModel,
): ImageConsentScope {
  const root = authorizePrivateCollaboration(session, ownerId, true);
  if (root.workspace_jid !== jid || getCollaborationChild(session))
    throw new Error('Session unavailable');
  assertComputerTaskFrozenModel(jid, ownerId, frozen);
  const computer = resolveComputerExecutionBinding(
    session,
    ownerId,
    deviceConsentId,
  );
  if (!computer.images || !computer.observe || computer.expiresAt <= Date.now())
    throw new Error('Image-enabled Computer grant unavailable');
  return {
    version: 1,
    purpose: 'send_computer_images_to_selected_model',
    request,
    model: frozen,
    computer,
  };
}

export function assertComputerTaskExecutionAuthority(input: {
  workspaceJid: string;
  parentSessionId: string;
  ownerId: string;
  requestId: string;
  deviceConsentId: string;
  consentDigest: string;
  requireActiveLease?: boolean;
  allowPaused?: boolean;
}) {
  const frozen = readComputerTaskModelBinding(input.requestId);
  if (!frozen)
    throw new ComputerTaskNeedsConfigurationError(
      'ComputerTask model binding unavailable',
    );
  const resolved = assertComputerTaskFrozenModel(
    input.workspaceJid,
    input.ownerId,
    frozen,
  );
  const decision = computerTaskImageConsent({
    ownerId: input.ownerId,
    sessionId: input.parentSessionId,
    requestId: input.requestId,
    resolve: (request, model) =>
      imageConsentScope(
        input.workspaceJid,
        input.parentSessionId,
        input.ownerId,
        input.deviceConsentId,
        request,
        model,
      ),
  });
  if (
    decision.decision !== 'allow' ||
    decision.digest !== input.consentDigest ||
    Date.now() >= decision.expiresAt
  )
    throw new Error('ComputerTask consent unavailable');
  assertComputerTaskDeviceOnline(input.ownerId, decision.computerId);
  const lease = readComputerTaskNativeLease(
    input.ownerId,
    input.parentSessionId,
    input.requestId,
  );
  if (input.requireActiveLease && lease?.state !== 'active')
    throw new Error('ComputerTask lease unavailable');
  if (lease && lease.state !== 'active')
    throw new Error('ComputerTask lease stopped');
  const execution = readComputerTaskExecution(
    input.ownerId,
    input.parentSessionId,
    input.requestId,
  );
  if (execution) {
    if (execution.outcome === 'awaiting_human_takeover') {
      if (!input.allowPaused)
        throw new ComputerTaskTakeoverPausedError(
          'ComputerTask is paused for human takeover',
        );
    } else if (execution.outcome !== 'running') {
      throw new Error('ComputerTask execution is terminal');
    }
  }
  if (!input.allowPaused) {
    assertHumanScreenControlAbsent(decision.computerId, input.ownerId);
  }
  return { decision, frozen, model: resolved.model, lease };
}
