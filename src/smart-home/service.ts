import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { sealHostPrivateJson } from '../runtime-config.js';
import {
  completeCommand,
  createCommand,
  createProvider,
  deleteGrant as deleteGrantRow,
  deleteProvider as deleteProviderRow,
  getCommand,
  getDevice,
  getGrant,
  getProvider,
  getProviderSecretSealed,
  insertEvent,
  listCommands,
  listDevices,
  listEvents,
  listGrants,
  listProviders,
  replaceProviderDevices,
  setProviderEnabled as setProviderEnabledRow,
  updateDeviceState,
  upsertGrant,
} from './store.js';
import {
  HomeAssistantProvider,
  McpProvider,
  MockProvider,
  XiaomiProvider,
  providerSecret,
} from './providers.js';
import { xiaomiAuthFilePath } from './xiaomi-binding.js';
import type {
  ProviderCommandResult,
  SmartHomeApprovalMode,
  SmartHomeCommand,
  SmartHomeDevice,
  SmartHomeGrantMode,
  SmartHomeProvider,
  SmartHomeProviderInput,
  SmartHomeProviderKind,
  SmartHomeProviderRecord,
} from './types.js';

export class SmartHomeError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const APPROVAL_CODES = new Set([
  'approval_required',
  'approval_denied',
  'read_only',
  'grant_required',
]);

function providerFor(provider: SmartHomeProviderRecord): SmartHomeProvider {
  if (provider.provider_type === 'mock')
    return new MockProvider(provider.config);
  if (provider.provider_type === 'home_assistant') {
    return new HomeAssistantProvider(
      provider.config,
      providerSecret(
        provider,
        getProviderSecretSealed(provider.owner_user_id, provider.id),
      ),
    );
  }
  if (provider.provider_type === 'mcp') {
    if (provider.config.adapter === 'xiaomi') {
      return new XiaomiProvider(provider.owner_user_id, provider.config);
    }
    return new McpProvider(provider.owner_user_id, provider.config);
  }
  throw new SmartHomeError('provider_unsupported', 'Provider is not supported');
}

function providerSummary(provider: SmartHomeProviderRecord) {
  const config = { ...provider.config };
  for (const key of ['accessToken', 'token', 'password', 'secret', 'apiKey']) {
    if (key in config) config[key] = '[redacted]';
  }
  if (config.adapter !== 'xiaomi') return { ...provider, config };
  const devices = listDevices(provider.owner_user_id, {
    providerId: provider.id,
  });
  const lastSyncedAt = devices.reduce<string | null>(
    (latest, device) =>
      !latest || device.synced_at > latest ? device.synced_at : latest,
    null,
  );
  return {
    ...provider,
    config,
    connection: {
      authState: fs.existsSync(xiaomiAuthFilePath(provider.owner_user_id))
        ? 'configured'
        : 'not_configured',
      deviceCount: devices.length,
      lastSyncedAt,
    },
  };
}

export function createSmartHomeProvider(
  ownerUserId: string,
  input: SmartHomeProviderInput,
) {
  const id = randomUUID();
  const secret = input.secret ?? {};
  const sealedSecret =
    Object.keys(secret).length > 0
      ? sealHostPrivateJson(
          {
            ownerId: ownerUserId,
            recordId: id,
            purpose: 'smart_home.provider.credentials',
          },
          secret,
        )
      : '';
  const isXiaomi = input.kind === 'xiaomi';
  const provider = createProvider({
    id,
    ownerUserId,
    name: input.name,
    // The current schema stores the transport kind. Xiaomi remains an
    // MCP-backed provider and is identified by config.adapter.
    providerType: isXiaomi ? 'mcp' : (input.kind as SmartHomeProviderKind),
    config: isXiaomi
      ? {
          serverId: 'opendot-xiaomi',
          ...(input.config ?? {}),
          adapter: 'xiaomi',
          dialect: 'mijia_api',
        }
      : (input.config ?? {}),
    sealedSecret,
  });
  return providerSummary(provider);
}

export function listSmartHomeProviders(ownerUserId: string) {
  return listProviders(ownerUserId).map(providerSummary);
}

export function findXiaomiSmartHomeProvider(ownerUserId: string) {
  const provider = listProviders(ownerUserId).find(
    (entry) => entry.config.adapter === 'xiaomi',
  );
  return provider ? providerSummary(provider) : null;
}

export function removeSmartHomeProvider(
  ownerUserId: string,
  providerId: string,
) {
  if (!deleteProviderRow(ownerUserId, providerId))
    throw new SmartHomeError('provider_not_found', 'Provider not found');
}

export function setSmartHomeProviderEnabled(
  ownerUserId: string,
  providerId: string,
  enabled: boolean,
) {
  const provider = setProviderEnabledRow(ownerUserId, providerId, enabled);
  if (!provider)
    throw new SmartHomeError('provider_not_found', 'Provider not found');
  return providerSummary(provider);
}

function requireProvider(ownerUserId: string, providerId: string) {
  const provider = getProvider(ownerUserId, providerId);
  if (!provider)
    throw new SmartHomeError('provider_not_found', 'Provider not found');
  if (!provider.enabled)
    throw new SmartHomeError('provider_disabled', 'Provider is disabled');
  return provider;
}

export async function syncSmartHomeProvider(
  ownerUserId: string,
  providerId: string,
) {
  const provider = requireProvider(ownerUserId, providerId);
  let devices;
  try {
    devices = await providerFor(provider).syncDevices();
  } catch (error) {
    throw new SmartHomeError(
      'provider_sync_failed',
      error instanceof Error ? error.message : 'Provider sync failed',
    );
  }
  const saved = replaceProviderDevices(ownerUserId, providerId, devices);
  return { provider: providerSummary(provider), devices: saved };
}

export function listSmartHomeDevices(
  ownerUserId: string,
  filters: {
    providerId?: string;
    room?: string;
    type?: string;
    query?: string;
  } = {},
) {
  return listDevices(ownerUserId, filters);
}

function normalize(value: string) {
  return value
    .toLowerCase()
    .replace(/\s+/g, '')
    .replace(/[，,。.!！?？]/g, '');
}

export function resolveSmartHomeDevices(
  ownerUserId: string,
  query: string,
  filters: { room?: string; type?: string } = {},
) {
  const devices = listDevices(ownerUserId, filters);
  const needle = normalize(query);
  const scored = devices
    .map((device) => {
      const name = normalize(device.name);
      const room = normalize(device.room ?? '');
      const type = normalize(device.device_type);
      let score = 0;
      if (name === needle) score = 100;
      else if (name.includes(needle) || needle.includes(name)) score = 80;
      else if ((room + type).includes(needle) || needle.includes(room + type))
        score = 60;
      else {
        const tokens = query.split(/\s+/).filter(Boolean).map(normalize);
        score = tokens.reduce(
          (total, token) =>
            total +
            (name.includes(token) ||
            room.includes(token) ||
            type.includes(token)
              ? 20
              : 0),
          0,
        );
      }
      return { device, score };
    })
    .filter((entry) => entry.score > 0)
    .sort((left, right) => right.score - left.score);
  return scored.slice(0, 8).map((entry) => entry.device);
}

function grantAllows(
  grant: ReturnType<typeof getGrant>,
  device: SmartHomeDevice,
) {
  if (!grant)
    throw new SmartHomeError(
      'grant_required',
      'Smart home workspace grant is required',
    );
  if (grant.mode === 'read')
    throw new SmartHomeError('read_only', 'Smart home grant is read-only');
  if (grant.device_ids.length > 0 && !grant.device_ids.includes(device.id))
    throw new SmartHomeError(
      'grant_required',
      'Device is not granted to this workspace',
    );
  if (grant.approval_mode === 'deny')
    throw new SmartHomeError(
      'approval_denied',
      'Device control is denied by policy',
    );
  return grant;
}

function commandResult(command: SmartHomeCommand) {
  return {
    success: command.status === 'completed',
    status: command.status,
    command_id: command.id,
    device_id: command.device_id,
    capability: command.capability,
    value: command.requested_value,
    result: command.result,
    error: command.error,
    approval_required: command.status === 'pending_approval',
  };
}

async function executeCommand(
  ownerUserId: string,
  command: SmartHomeCommand,
): Promise<SmartHomeCommand> {
  const device = getDevice(ownerUserId, command.device_id);
  if (!device) throw new SmartHomeError('device_not_found', 'Device not found');
  const provider = requireProvider(ownerUserId, device.provider_id);
  let result: ProviderCommandResult;
  try {
    result = await providerFor(provider).setState(
      device,
      command.capability,
      command.requested_value,
      command.request_id,
    );
  } catch (error) {
    return completeCommand({
      ownerUserId,
      commandId: command.id,
      status: 'uncertain',
      error: error instanceof Error ? error.message : 'Provider control failed',
    })!;
  }
  if (!result.success) {
    return completeCommand({
      ownerUserId,
      commandId: command.id,
      status: result.status === 'uncertain' ? 'uncertain' : 'failed',
      error: result.error ?? 'Provider rejected the command',
      result: result.result,
    })!;
  }
  if (result.state)
    updateDeviceState(ownerUserId, device.id, result.state, device.online);
  return completeCommand({
    ownerUserId,
    commandId: command.id,
    status: 'completed',
    result: {
      ...(result.result ?? {}),
      state: result.state ?? null,
    },
  })!;
}

export async function setSmartHomeDeviceState(input: {
  ownerUserId: string;
  workspaceJid: string;
  agentProfileId?: string;
  deviceId: string;
  capability: string;
  value: unknown;
  requestId?: string;
}) {
  const device = getDevice(input.ownerUserId, input.deviceId);
  if (!device) throw new SmartHomeError('device_not_found', 'Device not found');
  if (!device.online)
    throw new SmartHomeError('device_offline', 'Device is offline');
  if (!device.capabilities.includes(input.capability))
    throw new SmartHomeError(
      'unsupported_capability',
      `Device does not support ${input.capability}`,
    );
  const grant = getGrant(
    input.ownerUserId,
    input.workspaceJid,
    input.agentProfileId ?? '',
  );
  grantAllows(grant, device);
  const requestId = input.requestId?.trim() || randomUUID();
  const requiresApproval =
    device.risk_level === 'high' || grant?.approval_mode === 'confirm';
  const { command, replayed } = createCommand({
    ownerUserId: input.ownerUserId,
    workspaceJid: input.workspaceJid,
    agentProfileId: input.agentProfileId,
    deviceId: device.id,
    capability: input.capability,
    value: input.value,
    requestId,
    status: requiresApproval ? 'pending_approval' : 'executing',
  });
  if (replayed) return commandResult(command);
  if (requiresApproval) return commandResult(command);
  return commandResult(await executeCommand(input.ownerUserId, command));
}

export function listSmartHomeGrants(ownerUserId: string) {
  return listGrants(ownerUserId);
}

export function getSmartHomeGrant(
  ownerUserId: string,
  workspaceJid: string,
  agentProfileId = '',
) {
  return getGrant(ownerUserId, workspaceJid, agentProfileId);
}

export function saveSmartHomeGrant(input: {
  ownerUserId: string;
  workspaceJid: string;
  agentProfileId?: string;
  mode: SmartHomeGrantMode;
  deviceIds?: string[];
  approvalMode: SmartHomeApprovalMode;
}) {
  return upsertGrant(input);
}

export function removeSmartHomeGrant(ownerUserId: string, grantId: string) {
  if (!deleteGrantRow(ownerUserId, grantId))
    throw new SmartHomeError('grant_not_found', 'Grant not found');
}

export function listSmartHomeCommands(ownerUserId: string, limit = 50) {
  return listCommands(ownerUserId, limit);
}

export async function approveSmartHomeCommand(
  ownerUserId: string,
  commandId: string,
) {
  const command = getCommand(ownerUserId, commandId);
  if (!command)
    throw new SmartHomeError('command_not_found', 'Command not found');
  if (command.status !== 'pending_approval')
    throw new SmartHomeError(
      'command_not_pending',
      'Command is not pending approval',
    );
  return commandResult(await executeCommand(ownerUserId, command));
}

export function denySmartHomeCommand(ownerUserId: string, commandId: string) {
  const command = getCommand(ownerUserId, commandId);
  if (!command)
    throw new SmartHomeError('command_not_found', 'Command not found');
  if (command.status !== 'pending_approval')
    throw new SmartHomeError(
      'command_not_pending',
      'Command is not pending approval',
    );
  return commandResult(
    completeCommand({
      ownerUserId,
      commandId,
      status: 'denied',
      error: 'Denied by user',
    })!,
  );
}

export async function getSmartHomeDeviceState(
  ownerUserId: string,
  deviceId: string,
) {
  const device = getDevice(ownerUserId, deviceId);
  if (!device) throw new SmartHomeError('device_not_found', 'Device not found');
  const provider = requireProvider(ownerUserId, device.provider_id);
  try {
    const state = await providerFor(provider).getState(device);
    return updateDeviceState(ownerUserId, device.id, state, device.online);
  } catch (error) {
    throw new SmartHomeError(
      'provider_state_failed',
      error instanceof Error ? error.message : 'State read failed',
    );
  }
}

export async function runSmartHomeScene(input: {
  ownerUserId: string;
  workspaceJid: string;
  agentProfileId?: string;
  sceneId: string;
  requestId?: string;
}) {
  const device = getDevice(input.ownerUserId, input.sceneId);
  if (!device || device.device_type !== 'scene')
    throw new SmartHomeError('scene_not_found', 'Scene not found');
  const grant = getGrant(
    input.ownerUserId,
    input.workspaceJid,
    input.agentProfileId ?? '',
  );
  if (!grant)
    throw new SmartHomeError('grant_required', 'Scene grant is required');
  if (grant.mode === 'read')
    throw new SmartHomeError('read_only', 'Scene grant is read-only');
  if (grant.approval_mode === 'deny')
    throw new SmartHomeError(
      'approval_denied',
      'Scene execution is denied by policy',
    );
  const provider = requireProvider(input.ownerUserId, device.provider_id);
  const requestId = input.requestId?.trim() || randomUUID();
  const { command, replayed } = createCommand({
    ownerUserId: input.ownerUserId,
    workspaceJid: input.workspaceJid,
    agentProfileId: input.agentProfileId,
    deviceId: device.id,
    capability: 'run_scene',
    value: null,
    requestId,
    status: 'executing',
  });
  if (replayed) return commandResult(command);
  try {
    const result = await providerFor(provider).runScene(
      device.external_id,
      requestId,
    );
    return commandResult(
      completeCommand({
        ownerUserId: input.ownerUserId,
        commandId: command.id,
        status: result.success ? 'completed' : 'failed',
        result: result.result,
        error: result.error,
      })!,
    );
  } catch (error) {
    return commandResult(
      completeCommand({
        ownerUserId: input.ownerUserId,
        commandId: command.id,
        status: 'uncertain',
        error:
          error instanceof Error ? error.message : 'Scene execution failed',
      })!,
    );
  }
}

export async function collectSmartHomeEvents(ownerUserId: string) {
  const providers = listProviders(ownerUserId).filter(
    (provider) => provider.enabled,
  );
  for (const provider of providers) {
    if (provider.provider_type === 'mock') continue;
    try {
      const events = await providerFor(provider).getEvents();
      for (const event of events) {
        const device = listDevices(ownerUserId, {
          providerId: provider.id,
        }).find((item) => item.external_id === event.externalDeviceId);
        if (!device) continue;
        insertEvent({
          ownerUserId,
          deviceId: device.id,
          eventType: event.eventType,
          payload: event.payload,
          occurredAt: event.occurredAt,
        });
      }
    } catch {
      // One provider failure must not block other providers.
    }
  }
  return listEvents(ownerUserId);
}

export function listSmartHomeEvents(ownerUserId: string, limit = 50) {
  return listEvents(ownerUserId, limit);
}

export function isSmartHomeApprovalCode(code: string) {
  return APPROVAL_CODES.has(code);
}
