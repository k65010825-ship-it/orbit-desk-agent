import { readComputerCapability } from '../computer-capability-settings.js';
import { deviceNodesEnabled } from '../device-node-settings.js';
import { listPersonalDevices } from '../device-store.js';
import { sessionMcpOptions } from '../mcp-session-store.js';
import { requireProductRuntime } from '../product-runtime-store.js';
import {
  LOCAL_DEVICE_CAPABILITIES,
  type ComputerReadProjection,
} from './contract.js';
import { readScreenLeaseSummary } from './screen-lease.js';

/** Read only. This does not provision, connect, grant, or dispatch. The caller
 * must authenticate ownerId; requireProductRuntime enforces workspace ownership. */
export function readLocalComputer(
  sessionId: string,
  ownerId: string,
): ComputerReadProjection | undefined {
  requireProductRuntime(sessionId, ownerId);
  if (!deviceNodesEnabled()) return undefined;
  const configured = readComputerCapability(ownerId);
  if (!configured) return undefined;
  const device = listPersonalDevices(ownerId).find(
    (entry) => entry.id === configured.nodeId,
  );
  if (!device || device.manifest.capability !== 'mcp') return undefined;
  const options = sessionMcpOptions(sessionId, ownerId);
  if (!options.supported || !options.dot_id) return undefined;
  const server = options.servers.find(
    (entry) =>
      entry.server_id === configured.serverId &&
      entry.location.kind === 'device' &&
      entry.location.node_id === device.id,
  );
  if (
    !server ||
    !device.manifest.servers.some(
      (entry) => entry.server_id === configured.serverId,
    )
  )
    return undefined;
  const capabilities = { ...LOCAL_DEVICE_CAPABILITIES };
  if (!server.tools.includes('observe_window'))
    capabilities.observe = 'unsupported';
  if (!server.tools.includes('act_on_window')) capabilities.act = 'unsupported';
  const online = device.state === 'active' && device.online;
  return {
    version: 1,
    resource: {
      id: device.id,
      kind: 'local-device',
      state:
        device.state !== 'active'
          ? 'unavailable'
          : device.online
            ? 'online'
            : 'offline',
      revision: device.revision,
      capabilities,
    },
    binding: { sessionId, dotId: options.dot_id, resourceId: device.id },
    screenLease: readScreenLeaseSummary({
      resourceId: device.id,
      ownerId,
      sessionId,
      available: online,
    }),
  };
}
