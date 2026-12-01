import { useId, useState, type ReactNode } from 'react';
import { useAuthStore } from '../../stores/auth';
import {
  browserServerIdentity,
  useComposerDraft,
} from '../../hooks/useComposerDraft';
import type { Message } from '../../stores/chat';
import type { SafeToolReceipts } from '../../api/collaboration';
import { ConversationDock } from './ConversationDock';
import { MessageList } from './MessageList';
import { ThreadBreadcrumb, type ChildThread } from './ThreadChildrenPanel';

/** View state and operations are supplied by the authorized parent scope. */
export function ChildThreadView({
  thread,
  parentName,
  messages,
  toolReceipts,
  toolOffset,
  onToolPage,
  loading,
  hasMore,
  onLoadMore,
  onParent,
  onFollowup,
  onStop,
  stopPending,
  receipt,
  error,
  retentionControls,
}: {
  thread: ChildThread;
  parentName: string;
  messages: Message[];
  toolReceipts: SafeToolReceipts;
  toolOffset: number;
  onToolPage: (offset: number) => void;
  loading: boolean;
  hasMore: boolean;
  onLoadMore: () => void;
  onParent: () => void;
  onFollowup: (content: string) => Promise<boolean>;
  onStop: () => Promise<void>;
  stopPending: boolean;
  receipt: string | null;
  error: string | null;
  retentionControls?: ReactNode;
}) {
  const inputId = useId();
  const accountId = useAuthStore((state) => state.user?.id);
  const {
    text: draft,
    setText: setDraft,
    snapshot: draftSnapshot,
    clearCommitted,
    beginSubmission,
    discardPending,
    allowRetry,
    pendingSubmission,
    pendingNeedsReview,
    restoredDraft,
    acknowledgeRestored,
    storageAvailable,
  } = useComposerDraft(
    accountId
      ? {
          server: browserServerIdentity(),
          accountId,
          kind: 'child',
          conversationId: JSON.stringify([
            thread.workspace_jid,
            thread.parent_session_id,
            thread.thread_id,
          ]),
        }
      : null,
  );
  const [busy, setBusy] = useState(false);
  const canStop =
    stopPending ||
    ['running', 'waiting', 'ready', 'blocked'].includes(thread.status);
  const send = async () => {
    const content = draft.trim();
    if (!content || busy) return;
    const sentDraft = draftSnapshot();
    if (!beginSubmission(sentDraft)) return;
    setBusy(true);
    try {
      if (await onFollowup(content)) clearCommitted(sentDraft);
    } finally {
      setBusy(false);
    }
  };
  const stop = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await onStop();
    } finally {
      setBusy(false);
    }
  };
  return (
    <div
      data-conversation-canvas
      className="conversation-canvas flex min-h-0 flex-1 flex-col"
    >
      <ThreadBreadcrumb
        parentName={parentName}
        childName={thread.name || '子对话'}
        onParent={onParent}
      />
      {retentionControls}
      <details className="mx-4 max-h-40 shrink-0 overflow-y-auto text-xs text-muted-foreground">
        <summary className="min-h-11 cursor-pointer py-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
          工具回执
        </summary>
        {toolReceipts.availability === 'unavailable' ? (
          <p>工具回执暂不可用</p>
        ) : toolReceipts.receipts.length === 0 ? (
          <p>暂无可显示的工具回执</p>
        ) : (
          <ul>
            {toolReceipts.receipts.map((receipt) => (
              <li key={receipt.id}>
                {(
                  {
                    spawn_agent: '派生子对话',
                    send_message: '发送消息',
                    followup_task: '追加任务',
                    list_agents: '查看协作会话',
                    other_tool: '其他工具',
                  } as Record<string, string>
                )[receipt.name] || '其他工具'}{' '}
                ·{' '}
                {(
                  {
                    admitted: '已接收',
                    running: '进行中',
                    completed: '已完成',
                    failed: '失败',
                    cancelled: '已取消',
                    uncertain: '结果待确认',
                  } as Record<string, string>
                )[receipt.state] || '状态待确认'}
              </li>
            ))}
          </ul>
        )}
        {toolReceipts.availability === 'available' &&
          (toolOffset > 0 || toolReceipts.nextOffset !== undefined) && (
            <div className="flex gap-2">
              <button
                type="button"
                disabled={toolOffset === 0}
                onClick={() => onToolPage(Math.max(0, toolOffset - 50))}
                className="min-h-11 px-2 disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-ring"
              >
                上一页
              </button>
              <button
                type="button"
                disabled={toolReceipts.nextOffset === undefined}
                onClick={() => onToolPage(toolReceipts.nextOffset!)}
                className="min-h-11 px-2 disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-ring"
              >
                下一页
              </button>
            </div>
          )}
        {toolReceipts.availability === 'available' && toolReceipts.partial && (
          <p>当前只显示部分工具回执。</p>
        )}
      </details>
      <MessageList
        messages={messages}
        loading={loading}
        hasMore={hasMore}
        onLoadMore={onLoadMore}
        groupJid={thread.workspace_jid}
        agentId={thread.thread_id}
        contextLabel={thread.name || '子对话'}
      />
      <ConversationDock>
        <div className="mx-auto w-full max-w-3xl px-4 pb-3">
          {receipt && (
            <p role="status" className="pb-2 text-sm text-muted-foreground">
              {receipt}
            </p>
          )}
          {error && (
            <p role="alert" className="pb-2 text-sm text-destructive">
              {error}
            </p>
          )}
          {restoredDraft && !pendingSubmission && (
            <div role="status" className="pb-2 text-xs">
              已恢复本地草稿，请核对是否已发送。{' '}
              <button
                type="button"
                className="min-h-11 underline"
                onClick={acknowledgeRestored}
              >
                已核对
              </button>
            </div>
          )}
          {pendingSubmission && (
            <div role="status" className="pb-2 text-xs">
              此前提交可能已发送，请先核对；不会自动重发。{' '}
              {pendingNeedsReview && (
                <button
                  type="button"
                  className="min-h-11 underline"
                  onClick={allowRetry}
                >
                  核对后继续重试
                </button>
              )}{' '}
              <button
                type="button"
                className="min-h-11 underline"
                onClick={discardPending}
              >
                清除待核对草稿
              </button>
            </div>
          )}
          {!storageAvailable && (
            <p role="status" className="pb-2 text-xs text-muted-foreground">
              草稿无法可靠保存，已发送的旧草稿可能重新出现；请核对后再发送。
            </p>
          )}
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void send();
            }}
            className="flex items-end gap-2 rounded-xl border border-input bg-background p-2"
          >
            <label className="sr-only" htmlFor={inputId}>
              给子对话追加指令
            </label>
            <textarea
              id={inputId}
              disabled={busy}
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              placeholder="给子对话追加指令"
              rows={2}
              className="min-h-11 min-w-0 flex-1 resize-y rounded-md bg-transparent px-2 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            />
            {canStop && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void stop()}
                className="min-h-11 rounded-md px-3 text-sm hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
              >
                {stopPending ? '查询停止结果' : '停止'}
              </button>
            )}
            <button
              type="submit"
              disabled={busy || !draft.trim()}
              className="min-h-11 rounded-md bg-primary px-3 text-sm text-primary-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
            >
              发送
            </button>
          </form>
        </div>
      </ConversationDock>
    </div>
  );
}
