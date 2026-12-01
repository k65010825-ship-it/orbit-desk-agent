/** Presentation contracts only. The server remains authoritative for access and state. */
export type ConversationKind = 'direct' | 'group' | 'child';
export interface ConversationRow<T> {
  kind: ConversationKind;
  id: string;
  title: string;
  unreadCount: number | null;
  source: T;
}

export interface Message<T> {
  id: string;
  conversationId: string;
  content: string;
  source: T;
}

/** Matches the authorized owner projection; never reconstruct access from this object. */
export interface ThreadChild<T> {
  id: string;
  parentSessionId: string;
  workspaceJid: string;
  revision: number;
  status: string;
  unreadCount: number;
  source: T;
}

/** Attention is separate from delivery, execution and authorization. */
export interface Attention<T> {
  kind: 'unread' | 'approval' | 'other';
  source: T;
}

export interface ComputerCapability<T> {
  availability: 'supported' | 'pending' | 'unsupported';
  source: T;
}

export interface ChildProjection {
  thread_id: string;
  parent_session_id: string;
  workspace_jid: string;
  revision: number;
  status: string;
  unread_count: number;
}

/** Pure projection of a server-authorized child. It neither fetches nor grants access. */
export function adaptThreadChild<T extends ChildProjection>(
  source: T,
): ThreadChild<T> {
  return {
    id: source.thread_id,
    parentSessionId: source.parent_session_id,
    workspaceJid: source.workspace_jid,
    revision: source.revision,
    status: source.status,
    unreadCount: source.unread_count,
    source,
  };
}

export interface ChatMessageSource {
  id: string;
  chat_jid: string;
  content: string;
}

export function adaptMessage<T extends ChatMessageSource>(
  source: T,
): Message<T> {
  return {
    id: source.id,
    conversationId: source.chat_jid,
    content: source.content,
    source,
  };
}
