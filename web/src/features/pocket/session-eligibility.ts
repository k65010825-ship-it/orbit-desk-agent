import type { AgentInfo } from '../../types';

/** Read-only Computer and Collaboration endpoints are only authorized for
 * owned, manual, private Node sessions (never Cloud, Thread, or IM-bound). */
export function isPrivateComputerSession(
  agent: AgentInfo | null | undefined,
): boolean {
  if (!agent || agent.kind !== 'conversation') return false;
  if (!['pi-durable', 'pi-coding-agent'].includes(agent.runtime_kind ?? ''))
    return false;
  if (agent.runtime_router === 'cloudflare-durable') return false;
  if (agent.source_kind && agent.source_kind !== 'manual') return false;
  if (agent.linked_im_groups && agent.linked_im_groups.length > 0) return false;
  return true;
}

/** Private collaboration threads only exist on manual private Node durable sessions. */
export function isPrivateCollaborationSession(
  agent: AgentInfo | null | undefined,
): boolean {
  return (
    isPrivateComputerSession(agent) && agent?.runtime_kind === 'pi-durable'
  );
}
