import { useCallback, useEffect, useState } from 'react';
import { api } from '../../api/client';
import { Link } from 'react-router-dom';

type Item = {
  id: string;
  kind: string;
  task_id: string | null;
  dot_id: string | null;
  created_at: string;
  seen_at: string | null;
  source_goal_id: string | null;
  source_session_id: string | null;
  goal_title: string | null;
  task_title: string | null;
  dot_name: string | null;
  workspace_folder: string;
};
type Mute = { scope_kind: 'task' | 'dot'; scope_id: string };
const labels: Record<string, string> = {
  goal_completed: '目标已完成',
  goal_failed: '目标执行失败',
  task_success: '任务已完成',
  task_failed: '任务执行失败',
  approval_pending: '需要你的批准',
};
export function ImportantNotifications() {
  const [items, setItems] = useState<Item[]>([]);
  const [mutes, setMutes] = useState<Mute[]>([]);
  const [error, setError] = useState(false);
  const load = useCallback(async () => {
    try {
      const data = await api.get<{ notifications: Item[]; mutes: Mute[] }>(
        '/api/important-notifications',
      );
      setItems(data.notifications);
      setMutes(data.mutes);
      setError(false);
    } catch {
      setItems([]);
      setMutes([]);
      setError(true);
    }
  }, []);
  useEffect(() => {
    void load();
    const timer = window.setInterval(() => void load(), 30000);
    return () => window.clearInterval(timer);
  }, [load]);
  async function mute(kind: 'task' | 'dot', id: string, muted: boolean) {
    try {
      await api.put(
        `/api/important-notifications/mutes/${kind}/${encodeURIComponent(id)}`,
        { muted },
      );
      await load();
    } catch {
      setError(true);
    }
  }
  async function seen(id: string) {
    try {
      await api.post(
        `/api/important-notifications/${encodeURIComponent(id)}/seen`,
      );
      await load();
    } catch {
      setError(true);
    }
  }
  return (
    <section aria-label="重要通知" className="space-y-2 rounded-lg border p-4">
      <h2 className="font-medium">重要通知</h2>
      {error && <p role="alert">暂时无法更新通知，请稍后重试。</p>}
      {!items.length && (
        <p className="text-sm text-muted-foreground">暂无通知</p>
      )}
      {items.map((item) => (
        <div key={item.id} className="border-t py-2 text-sm">
          <p>
            {labels[item.kind] ?? '工作状态已更新'}{' '}
            {item.seen_at ? '' : '· 未读'}
          </p>
          {item.goal_title && (
            <p className="break-words">目标：{item.goal_title}</p>
          )}
          {item.task_title && (
            <p className="break-words">
              任务：{item.task_title} · {item.task_id}
            </p>
          )}
          {item.dot_name && <p className="break-words">Dot：{item.dot_name}</p>}
          {item.kind === 'approval_pending' && (
            <p>审批编号：{item.id.slice('approval:'.length)}</p>
          )}
          <time className="text-muted-foreground">{item.created_at}</time>
          <div className="flex flex-wrap gap-3">
            {item.source_session_id ? (
              <Link
                className="min-h-11 py-3 underline"
                to={`/chat/${encodeURIComponent(item.workspace_folder)}?agent=${encodeURIComponent(item.source_session_id)}`}
              >
                查看审批
              </Link>
            ) : item.source_goal_id ? (
              <Link
                className="min-h-11 py-3 underline"
                to={`/goals?goal=${encodeURIComponent(item.source_goal_id)}`}
              >
                查看目标
              </Link>
            ) : (
              item.task_id && (
                <Link className="min-h-11 py-3 underline" to="/tasks">
                  查看任务
                </Link>
              )
            )}
            {!item.seen_at && (
              <button
                className="min-h-11 underline"
                onClick={() => void seen(item.id)}
              >
                标记已读
              </button>
            )}
            {item.task_id && (
              <button
                className="min-h-11 underline"
                onClick={() => void mute('task', item.task_id!, true)}
              >
                静音此任务
              </button>
            )}
            {item.dot_id && (
              <button
                className="min-h-11 underline"
                onClick={() => void mute('dot', item.dot_id!, true)}
              >
                静音此 Dot
              </button>
            )}
          </div>
        </div>
      ))}
      {!!mutes.length && (
        <details>
          <summary className="min-h-11 cursor-pointer py-3 text-sm">
            管理静音
          </summary>
          {mutes.map((m) => (
            <div
              key={`${m.scope_kind}:${m.scope_id}`}
              className="flex flex-wrap items-center gap-3 text-sm"
            >
              <span className="break-all">
                {m.scope_kind === 'task' ? '任务' : 'Dot'}：{m.scope_id}
              </span>
              <button
                className="min-h-11 underline"
                onClick={() => void mute(m.scope_kind, m.scope_id, false)}
              >
                取消静音
              </button>
            </div>
          ))}
        </details>
      )}
    </section>
  );
}
