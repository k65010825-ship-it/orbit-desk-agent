import { api } from './client';
import type {
  ChildThread,
  ThreadNotice,
} from '../components/chat/ThreadChildrenPanel';
import type { Message } from '../stores/chat';

export interface CollaborationProjection {
  capabilities: { foundation: string };
  tree: null | {
    threads: ChildThread[];
    notices?: ThreadNotice[];
    revision?: number;
  };
}
export interface SafeToolReceipts {
  availability: 'available' | 'unavailable';
  partial?: boolean;
  total?: number;
  nextOffset?: number;
  receipts: { id: string; name: string; state: string }[];
}
export interface ChildProjection {
  messages: Message[];
  hasMore: boolean;
  toolReceipts: SafeToolReceipts;
}
export interface ControlReceipt {
  state: string;
  scope?: 'child' | 'tree';
  requestId?: string;
  stopId?: string;
}

function scope(jid: string, sessionId: string): string {
  return `/api/groups/${encodeURIComponent(jid)}/sessions/${encodeURIComponent(sessionId)}/collaboration`;
}
function childScope(jid: string, sessionId: string, childId: string): string {
  return `${scope(jid, sessionId)}/children/${encodeURIComponent(childId)}`;
}
export const collaborationApi = {
  read: (jid: string, sessionId: string) =>
    api.get<CollaborationProjection>(scope(jid, sessionId)),
  child: (
    jid: string,
    sessionId: string,
    childId: string,
    before?: string,
    toolOffset = 0,
  ) => {
    const params = new URLSearchParams({ toolOffset: String(toolOffset) });
    if (before) params.set('before', before);
    return api.get<ChildProjection>(
      `${childScope(jid, sessionId, childId)}?${params}`,
    );
  },
  markRead: (
    jid: string,
    sessionId: string,
    childId: string,
    throughRevision: number,
  ) =>
    api.post<void>(`${childScope(jid, sessionId, childId)}/read`, {
      throughRevision,
    }),
  setRetention: (
    jid: string,
    sessionId: string,
    childId: string,
    retention: 'kept' | 'archived',
    expectedRevision: number,
  ) =>
    api.post<{ retention: 'kept' | 'archived'; revision: number }>(
      `${childScope(jid, sessionId, childId)}/retention`,
      { retention, expectedRevision },
    ),
  followup: (
    jid: string,
    sessionId: string,
    childId: string,
    requestId: string,
    content: string,
  ) =>
    api.post<ControlReceipt>(
      `${childScope(jid, sessionId, childId)}/followup`,
      { requestId, userIntent: 'followup', content },
      30000,
    ),
  stop: (jid: string, sessionId: string, childId: string, requestId: string) =>
    api.post<ControlReceipt>(
      `${childScope(jid, sessionId, childId)}/stop`,
      {
        requestId,
        userIntent: 'stop',
      },
      15000,
    ),
};
