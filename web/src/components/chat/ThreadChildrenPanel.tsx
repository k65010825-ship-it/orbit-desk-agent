import { useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { ArchivedHelpers } from './ArchivedHelpers';
import { partitionArchivedHelpers } from './archive-partition';

export interface ThreadNotice {
  message_id: string;
  child_session_id: string;
  kind: 'MESSAGE' | 'FINAL';
  content: string;
  created_at: string;
  revision: number;
}

export interface ChildThread {
  thread_id: string;
  parent_session_id: string;
  workspace_jid: string;
  status: string;
  unread_count: number;
  last_safe_summary: string | null;
  revision: number;
  read_revision: number;
  name?: string;
  helper?: {
    version: 1;
    purpose: 'task';
    retention: 'default' | 'kept' | 'archived';
    revision: number;
    archived: boolean;
  };
  policy?: {
    version: 1;
    purpose: 'helper' | 'persistent_thread';
    retention_policy: 'ephemeral' | 'kept';
  };
}

const statusLabels: Record<string, string> = {
  provisioning: '正在准备',
  ready: '已准备',
  running: '进行中',
  waiting: '等待中',
  blocked: '需要处理',
  uncertain: '结果待确认',
  stopping: '正在停止',
  completed: '已完成',
  failed: '失败',
  cancelled: '已取消',
};

/** The HTTP projection is authoritative; collapse duplicate IDs in a snapshot. */
export function uniqueThreadNotices(notices: ThreadNotice[]): ThreadNotice[] {
  const byId = new Map<string, ThreadNotice>();
  for (const notice of notices) {
    const previous = byId.get(notice.message_id);
    if (!previous || notice.revision > previous.revision)
      byId.set(notice.message_id, notice);
  }
  return [...byId.values()];
}

export function ThreadBreadcrumb({
  parentName,
  childName,
  onParent,
}: {
  parentName: string;
  childName: string;
  onParent: () => void;
}) {
  return (
    <nav
      aria-label="会话路径"
      className="flex min-w-0 items-center gap-1 px-2 text-sm text-muted-foreground"
    >
      <button
        type="button"
        onClick={onParent}
        className="min-h-11 min-w-0 max-w-[50%] truncate rounded-md px-2 hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {parentName}
      </button>
      <ChevronRight aria-hidden="true" className="h-4 w-4 shrink-0" />
      <span
        aria-current="page"
        className="min-w-0 flex-1 truncate text-foreground"
      >
        {childName}
      </span>
    </nav>
  );
}

export function ChildThreadCard({
  thread,
  notices,
  onOpen,
}: {
  thread: ChildThread;
  notices: ThreadNotice[];
  onOpen: (thread: ChildThread) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const name = thread.name || '子对话';
  const messages = uniqueThreadNotices(
    notices.filter((item) => item.child_session_id === thread.thread_id),
  );
  return (
    <li className="border-t border-border py-2 first:border-t-0">
      <button
        type="button"
        onClick={() => onOpen(thread)}
        className="flex min-h-11 w-full items-center justify-between gap-3 rounded-md px-2 text-left hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span className="min-w-0">
          <span className="block truncate font-medium">{name}</span>
          <span className="block text-xs text-muted-foreground">
            {statusLabels[thread.status] || '状态待确认'}
            {thread.unread_count > 0 ? ` · ${thread.unread_count} 条未读` : ''}
          </span>
        </span>
        <ChevronRight aria-hidden="true" className="h-4 w-4 shrink-0" />
      </button>
      {thread.last_safe_summary && (
        <p className="break-words px-2 text-sm text-muted-foreground">
          {thread.last_safe_summary}
        </p>
      )}
      {messages.length > 0 && (
        <div className="px-2">
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
            className="min-h-11 text-sm text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {expanded ? '收起消息' : `查看消息（${messages.length}）`}
          </button>
          {expanded && (
            <ul className="space-y-2 pb-2">
              {messages.map((message) => (
                <li key={message.message_id} className="break-words text-sm">
                  <span className="text-muted-foreground">
                    {message.kind === 'FINAL' ? '结果：' : '消息：'}
                  </span>
                  {message.content}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </li>
  );
}

export function ThreadChildrenPanel({
  threads,
  notices,
  onOpen,
}: {
  threads: ChildThread[];
  notices: ThreadNotice[];
  onOpen: (thread: ChildThread) => void;
}) {
  const [expanded, setExpanded] = useState(true);
  if (!threads.length) return null;
  const { visible, archived } = partitionArchivedHelpers(threads);
  return (
    <section
      aria-label="子对话"
      className="mx-auto max-h-48 w-full max-w-3xl shrink-0 overflow-y-auto px-4 py-2 text-sm"
    >
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
        className="flex min-h-11 items-center gap-2 rounded-md px-2 font-medium hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <ChevronDown
          aria-hidden="true"
          className={`h-4 w-4 transition-transform motion-reduce:transition-none ${expanded ? '' : '-rotate-90'}`}
        />
        子对话（{threads.length}）
      </button>
      {expanded && (
        <>
          <ul>
            {visible.map((thread) => (
              <ChildThreadCard
                key={thread.thread_id}
                thread={thread}
                notices={notices}
                onOpen={onOpen}
              />
            ))}
          </ul>
          <ArchivedHelpers
            count={archived.length}
            unread={archived.reduce(
              (total, thread) => total + thread.unread_count,
              0,
            )}
          >
            <ul>
              {archived.map((thread) => (
                <ChildThreadCard
                  key={thread.thread_id}
                  thread={thread}
                  notices={notices}
                  onOpen={onOpen}
                />
              ))}
            </ul>
          </ArchivedHelpers>
        </>
      )}
    </section>
  );
}
