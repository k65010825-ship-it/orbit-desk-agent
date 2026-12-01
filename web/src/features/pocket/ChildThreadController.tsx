import { useAuthStore } from '../../stores/auth';
import {
  readPendingControl,
  savePendingControl,
  clearPendingControl,
  controlDigest,
} from './collaboration-receipts';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  collaborationApi,
  type CollaborationProjection,
  type SafeToolReceipts,
} from '../../api/collaboration';
import { wsManager } from '../../api/ws';
import { ChildThreadView } from '../../components/chat/ChildThreadView';
import type { ChildThread } from '../../components/chat/ThreadChildrenPanel';
import type { Message } from '../../stores/chat';
import { HelperRetentionControls } from './HelperRetentionControls';

/** Child history and controls always use the parent scope, not a bare child workspace. */
export function ChildThreadController({
  jid,
  parentId,
  parentName,
  thread,
  onParent,
  refreshCollaboration,
}: {
  jid: string;
  parentId: string;
  parentName: string;
  thread: ChildThread;
  onParent: () => void;
  refreshCollaboration: () => Promise<CollaborationProjection | null>;
}) {
  const [messages, setMessages] = useState<Message[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [toolOffset, setToolOffset] = useState(0);
  const [toolReceipts, setToolReceipts] = useState<SafeToolReceipts>({
    availability: 'unavailable',
    receipts: [],
  });
  const [error, setError] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<string | null>(null);
  const [stopPending, setStopPending] = useState(false);
  const owner = useAuthStore((state) => state.user?.id);
  const generation = useRef(0);
  const historyLoaded = useRef(false);
  const refresh = useCallback(
    async (before?: string) => {
      const current = ++generation.current;
      try {
        const result = await collaborationApi.child(
          jid,
          parentId,
          thread.thread_id,
          before,
          toolOffset,
        );
        if (generation.current !== current) return;
        setMessages((old) => {
          const items = before
            ? [...result.messages, ...old]
            : [...old, ...result.messages];
          return [
            ...new Map(items.map((item) => [item.id, item])).values(),
          ].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
        });
        if (before) historyLoaded.current = true;
        if (before || !historyLoaded.current) setHasMore(result.hasMore);
        setToolReceipts(
          result.toolReceipts ?? { availability: 'unavailable', receipts: [] },
        );
        setError(null);
      } catch {
        if (generation.current !== current) return;
        setMessages([]);
        setToolReceipts({ availability: 'unavailable', receipts: [] });
        setHasMore(false);
        setError('无法读取子对话，请检查连接和访问权限。');
      } finally {
        if (generation.current === current) setLoading(false);
      }
    },
    [jid, parentId, thread.thread_id, toolOffset],
  );
  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), 5000);
    const connected = wsManager.on('connected', () => void refresh());
    const event = wsManager.on(
      'collaboration_update',
      (data: { rootSessionId?: string }) => {
        if (data.rootSessionId === parentId) void refresh();
      },
    );
    const message = wsManager.on(
      'new_message',
      (data: { chatJid?: string }) => {
        if (data.chatJid === jid) void refresh();
      },
    );
    return () => {
      generation.current++;
      clearInterval(timer);
      connected();
      event();
      message();
    };
  }, [refresh, parentId, jid]);
  useEffect(() => {
    if (loading || error) return;
    let cancelled = false;
    void collaborationApi
      .markRead(jid, parentId, thread.thread_id, thread.read_revision)
      .then(() => {
        if (!cancelled && thread.unread_count > 0) {
          void refreshCollaboration();
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [
    jid,
    parentId,
    thread.thread_id,
    thread.read_revision,
    thread.unread_count,
    loading,
    error,
    refreshCollaboration,
  ]);
  useEffect(() => {
    if (!owner) return;
    try {
      if (readPendingControl(owner, parentId, thread.thread_id, 'followup'))
        setReceipt('此前的追加指令尚未确认；重新输入相同内容可查询。');
      if (readPendingControl(owner, parentId, thread.thread_id, 'stop')) {
        setStopPending(true);
        setReceipt('此前的停止请求尚未确认；可再次点击停止查询。');
      }
    } catch {
      setError('无法读取待确认操作，请检查浏览器存储。');
    }
  }, [owner, parentId, thread.thread_id]);
  const send = async (content: string) => {
    if (!owner) {
      setError('登录状态已变化。');
      return false;
    }
    try {
      const digest = await controlDigest(content);
      if (useAuthStore.getState().user?.id !== owner)
        throw new Error('Owner changed');
      const pending = readPendingControl(
        owner,
        parentId,
        thread.thread_id,
        'followup',
      );
      if (pending && pending.digest !== digest) {
        setError('此前的追加指令尚未确认，请先用原内容重试。');
        return false;
      }
      const operation = pending ?? { id: crypto.randomUUID(), digest };
      savePendingControl(
        owner,
        parentId,
        thread.thread_id,
        'followup',
        operation,
      );
      const result = await collaborationApi.followup(
        jid,
        parentId,
        thread.thread_id,
        operation.id,
        content,
      );
      if (useAuthStore.getState().user?.id !== owner)
        throw new Error('Owner changed');
      const labels: Record<string, string> = {
        queued: '追加指令已排队。',
        submitted: '追加指令已提交。',
        completed: '追加指令已完成。',
        cancelled: '追加指令已取消。',
        uncertain: '追加指令结果尚未确认，可重试查询。',
      };
      setReceipt(labels[result.state] || '追加指令状态尚未确认。');
      setError(null);
      void refresh();
      if (result.state === 'uncertain' || !labels[result.state]) return false;
      clearPendingControl(
        owner,
        parentId,
        thread.thread_id,
        'followup',
        operation.id,
      );
      return result.state !== 'cancelled';
    } catch (cause) {
      if ([403, 404].includes((cause as { status?: number }).status ?? 0)) {
        setMessages([]);
        onParent();
      }
      setError('追加指令未确认，请检查权限或网络后重试。');
      return false;
    }
  };
  const stop = async () => {
    if (!owner) {
      setError('登录状态已变化。');
      return;
    }
    try {
      const operation = readPendingControl(
        owner,
        parentId,
        thread.thread_id,
        'stop',
      ) ?? { id: crypto.randomUUID() };
      savePendingControl(owner, parentId, thread.thread_id, 'stop', operation);
      setStopPending(true);
      const result = await collaborationApi.stop(
        jid,
        parentId,
        thread.thread_id,
        operation.id,
      );
      if (
        useAuthStore.getState().user?.id !== owner ||
        result.scope !== 'child'
      )
        throw new Error('Control scope changed');
      if (result.state === 'stopped') {
        setStopPending(false);
        clearPendingControl(
          owner,
          parentId,
          thread.thread_id,
          'stop',
          operation.id,
        );
      }
      setReceipt(
        result.state === 'stopped'
          ? '已停止此子对话。'
          : '停止结果尚未确认，可重试查询；已发生的操作无法撤销。',
      );
      setError(null);
      void refresh();
    } catch (cause) {
      if ([403, 404].includes((cause as { status?: number }).status ?? 0)) {
        setMessages([]);
        onParent();
      }
      setError('停止请求未确认，请检查权限或网络后重试。');
    }
  };
  return (
    <ChildThreadView
      thread={thread}
      parentName={parentName}
      messages={messages}
      toolReceipts={toolReceipts}
      toolOffset={toolOffset}
      onToolPage={setToolOffset}
      loading={loading}
      hasMore={hasMore}
      onLoadMore={() => {
        if (messages[0]) void refresh(messages[0].timestamp);
      }}
      onParent={onParent}
      onFollowup={send}
      onStop={stop}
      stopPending={stopPending}
      receipt={receipt}
      error={error}
      retentionControls={
        <HelperRetentionControls
          key={thread.thread_id}
          jid={jid}
          parentId={parentId}
          thread={thread}
          refreshCollaboration={refreshCollaboration}
          onUnavailable={onParent}
        />
      }
    />
  );
}
