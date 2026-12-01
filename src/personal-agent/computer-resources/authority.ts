import { mcpDigest } from '../../mcp-contract.js';
import { readComputerCapability } from '../computer-capability-settings.js';
import { deviceNodesEnabled } from '../device-node-settings.js';
import { requireActiveDeviceMcpBinding } from '../mcp-session-store.js';

/** Server-derived snapshot of a live device grant and active MCP consent.
 * This is neither an approval nor a bearer credential. Resolve afresh before
 * every use and pass the actual operation through the existing MCP ledger. */
export type ComputerExecutionBinding = {
  version: 1;
  kind: 'local-device';
  sessionId: string;
  dotId: string;
  resourceId: string;
  consentId: string;
  deviceGrantId: string;
  expiresAt: number;
  observe: boolean;
  act: boolean;
  images: boolean;
  authorityDigest: string;
};

/** ownerId is the authenticated actor, never a body parameter supplied by a
 * model. The resource, Dot, expiry and capabilities are read from live stores. */
export function resolveComputerExecutionBinding(
  sessionId: string,
  ownerId: string,
  consentId: string,
): ComputerExecutionBinding {
  if (!deviceNodesEnabled()) throw new Error('Computer unavailable');
  const configured = readComputerCapability(ownerId);
  if (!configured) throw new Error('Computer unavailable');
  const { startup, allowImages } = requireActiveDeviceMcpBinding(
    sessionId,
    ownerId,
    consentId,
  );
  if (
    configured.nodeId !== startup.node_id ||
    configured.serverId !== startup.server_id
  )
    throw new Error('Computer binding changed');
  const result = {
    version: 1 as const,
    kind: 'local-device' as const,
    sessionId: startup.session_id,
    dotId: startup.dot_id,
    resourceId: startup.node_id,
    consentId: startup.consent_id,
    deviceGrantId: startup.device_grant_id,
    expiresAt: startup.expires_at,
    observe: startup.tools.includes('observe_window'),
    act: startup.tools.includes('act_on_window'),
    images: allowImages,
  };
  return { ...result, authorityDigest: mcpDigest({ startup, allowImages }) };
}

/** Compare an immutable task snapshot with live authority. The caller must
 * still check native task/lease, target scope and exact-call approval. */
export function assertComputerExecutionBinding(
  ownerId: string,
  snapshot: ComputerExecutionBinding,
): void {
  const current = resolveComputerExecutionBinding(
    snapshot.sessionId,
    ownerId,
    snapshot.consentId,
  );
  if (mcpDigest(current) !== mcpDigest(snapshot))
    throw new Error('Computer binding changed');
}
