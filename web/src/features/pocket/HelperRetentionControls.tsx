import { useEffect, useRef, useState } from 'react';
import { collaborationApi } from '../../api/collaboration';
import type { CollaborationProjection } from '../../api/collaboration';
import type { ChildThread } from '../../components/chat/ThreadChildrenPanel';
import { useAuthStore } from '../../stores/auth';
import { changeHelperRetention } from './helper-retention';

/** Independent control for the existing owner-scoped child view. */
export function HelperRetentionControls({
  jid,
  parentId,
  thread,
  onUnavailable,
  refreshCollaboration,
}: {
  jid: string;
  parentId: string;
  thread: ChildThread;
  onUnavailable: () => void;
  refreshCollaboration: () => Promise<CollaborationProjection | null>;
}) {
  const owner = useAuthStore((state) => state.user?.id);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{
    thread: ChildThread;
    text: string;
  } | null>(null);
  const active = useRef(false);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  const helper = thread.helper;
  if (!owner || !helper || helper.version !== 1) return null;
  const update = async (choice: 'kept' | 'archived') => {
    if (busy) return;
    setBusy(true);
    setMessage(null);
    try {
      const result = await changeHelperRetention({
        client: collaborationApi,
        jid,
        parentId,
        childId: thread.thread_id,
        ownerId: owner,
        currentOwner: () => useAuthStore.getState().user?.id,
        choice,
        revision: helper.revision,
        refresh: refreshCollaboration,
      });
      if (!active.current) return;
      setMessage({
        thread: result.thread,
        text: result.confirmed
          ? choice === 'kept'
            ? '已保留对话。'
            : '已归档对话。'
          : '状态已变化，请检查后重试。',
      });
    } catch (error) {
      if (!active.current) return;
      const status = (error as { status?: number }).status;
      if (
        status === 403 ||
        status === 404 ||
        (error instanceof Error &&
          ['Unauthorized', 'Owner changed', 'Helper unavailable'].includes(
            error.message,
          ))
      ) {
        onUnavailable();
      } else {
        setMessage({ thread, text: '操作未确认，请等待状态刷新后重试。' });
      }
    } finally {
      if (active.current) setBusy(false);
    }
  };
  const canArchive = ['completed', 'failed', 'cancelled'].includes(
    thread.status,
  );
  return (
    <section
      aria-label="子对话保留"
      className="mx-4 flex flex-wrap items-center gap-2 text-sm text-muted-foreground"
    >
      <span>
        {helper.archived
          ? '已归档'
          : helper.retention === 'kept'
            ? '已保留'
            : '任务对话'}
      </span>
      {helper.retention !== 'kept' && (
        <button
          type="button"
          className="min-h-11 rounded-md px-2 hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
          disabled={busy}
          onClick={() => void update('kept')}
        >
          保留对话
        </button>
      )}
      {!helper.archived && canArchive && (
        <button
          type="button"
          className="min-h-11 rounded-md px-2 hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
          disabled={busy}
          onClick={() => void update('archived')}
        >
          归档对话
        </button>
      )}
      {message?.thread === thread && <span role="status">{message.text}</span>}
    </section>
  );
}
