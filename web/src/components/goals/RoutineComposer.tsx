import { useEffect, useRef, useState } from 'react';
import { api } from '../../api/client';
import { browserServerIdentity } from '../../hooks/useComposerDraft';
import { useAuthStore } from '../../stores/auth';

import {
  prefixFor,
  readPending,
  type Draft,
  type Preview,
  type Pending,
} from './routine-pending';

type Workspace = {
  jid: string;
  name: string;
  profileId: string;
  profileName: string;
};
export function RoutineComposer({
  workspaces,
  ownerId,
  onCreated,
}: {
  workspaces: Workspace[];
  ownerId: string;
  onCreated: () => void;
}) {
  const server = browserServerIdentity();
  const prefix = prefixFor(server, ownerId);
  const scope = JSON.stringify([server, ownerId]);
  const activeScope = useRef(scope);
  activeScope.current = scope;
  const mounted = useRef(true);
  const [workspace, setWorkspace] = useState('');
  const [description, setDescription] = useState('');
  const [timezone, setTimezone] = useState(
    () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
  );
  const [criteria, setCriteria] = useState('');
  const [budget, setBudget] = useState(10);
  const [candidate, setCandidate] = useState<Pick<
    Draft,
    'objective' | 'schedule'
  > | null>(null);
  const [recovery, setRecovery] = useState<{
    scope: string;
    entries: Pending[];
    unavailable: boolean;
  }>(() => {
    try {
      return {
        scope,
        entries: readPending(prefix, localStorage),
        unavailable: false,
      };
    } catch {
      return { scope, entries: [], unavailable: true };
    }
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState(false);
  const selected = workspaces.find((item) => item.jid === workspace);
  const isCurrent = () =>
    mounted.current &&
    activeScope.current === scope &&
    browserServerIdentity() === server &&
    useAuthStore.getState().user?.id === ownerId;
  function refresh() {
    if (!isCurrent()) return;
    try {
      setRecovery({
        scope,
        entries: readPending(prefix, localStorage),
        unavailable: false,
      });
    } catch {
      setRecovery({ scope, entries: [], unavailable: true });
    }
  }
  useEffect(() => {
    mounted.current = true;
    refresh();
    const onStorage = (event: StorageEvent) => {
      if (
        event.storageArea === localStorage &&
        (event.key === null || event.key.startsWith(prefix))
      )
        refresh();
    };
    window.addEventListener('storage', onStorage);
    return () => {
      mounted.current = false;
      window.removeEventListener('storage', onStorage);
    };
  }, [scope, prefix]);
  const pending = recovery.scope === scope ? recovery.entries : [];
  const unavailable =
    recovery.scope !== scope || recovery.unavailable || !prefix;
  const clear = () => {
    setCandidate(null);
    setError('');
    setDone(false);
  };
  async function parse() {
    if (!selected || unavailable || !isCurrent()) return;
    setBusy(true);
    setError('');
    setCandidate(null);
    try {
      const result = await api.post<{
        candidate: Pick<Draft, 'objective' | 'schedule'>;
      }>(
        '/api/routines/parse',
        {
          description,
          timezone,
          workspaceJid: selected.jid,
          targetDotId: selected.profileId,
        },
        70_000,
      );
      if (isCurrent()) setCandidate(result.candidate);
    } catch {
      if (isCurrent())
        setError('无法理解时间安排，请补充明确的时间和时区后重试。');
    } finally {
      if (isCurrent()) setBusy(false);
    }
  }
  async function preview() {
    if (!selected || !candidate || unavailable || !isCurrent()) return;
    setBusy(true);
    setError('');
    try {
      const draft: Draft = {
        ...candidate,
        timezone,
        workspaceJid: selected.jid,
        targetDotId: selected.profileId,
        completionCriteria: criteria
          .split('\n')
          .map((item) => item.trim())
          .filter(Boolean),
        budget: { maxRuns: budget },
        requestedPermissions: [],
        destination: { kind: 'goal-session' },
      };
      const result = await api.post<{
        draft: Draft;
        preview: Preview;
        token: string;
        previewId: string;
      }>('/api/routines/preview', { draft });
      if (!isCurrent()) return;
      const item = { ...result, requestId: crypto.randomUUID() };
      // Each preview owns its own storage key, so independent tabs cannot overwrite it.
      localStorage.setItem(prefix + item.previewId, JSON.stringify(item));
      refresh();
    } catch {
      if (isCurrent())
        setError(
          '无法预览或保存待确认的内容，请检查工作区权限、完成条件、预算、时间和浏览器存储。',
        );
    } finally {
      if (isCurrent()) setBusy(false);
    }
  }
  async function confirm(item: Pending) {
    if (!isCurrent()) return;
    setBusy(true);
    setError('');
    try {
      await api.post('/api/routines/confirm', {
        draft: item.draft,
        referenceTime: item.preview.referenceTime,
        schedulerTimezone: item.preview.schedulerTimezone,
        token: item.token,
        requestId: item.requestId,
      });
      if (!isCurrent()) return;
      localStorage.removeItem(prefix + item.previewId);
      refresh();
      setCandidate(null);
      setDescription('');
      setDone(true);
      onCreated();
    } catch {
      if (isCurrent())
        setError(
          '提交结果尚未确认。请保留该预览，并核对原提交或用同一预览重试。',
        );
    } finally {
      if (isCurrent()) setBusy(false);
    }
  }
  async function resolve(item: Pending) {
    if (!isCurrent()) return;
    setBusy(true);
    setError('');
    try {
      const result = await api.post<{ state: 'committed' | 'closed' }>(
        '/api/routines/resolve',
        {
          draft: item.draft,
          referenceTime: item.preview.referenceTime,
          schedulerTimezone: item.preview.schedulerTimezone,
          token: item.token,
        },
      );
      if (!isCurrent()) return;
      localStorage.removeItem(prefix + item.previewId);
      refresh();
      setCandidate(null);
      if (result.state === 'committed') {
        setDone(true);
        onCreated();
      } else setError('该未提交的预览已关闭。');
    } catch {
      if (isCurrent()) setError('暂时无法核对原提交，请保留此预览并稍后重试。');
    } finally {
      if (isCurrent()) setBusy(false);
    }
  }
  const field =
    'w-full rounded-lg border border-input bg-background px-3 py-2 text-sm';
  return (
    <section className="space-y-3 py-4" aria-label="创建定时例行">
      <h3 className="font-medium">创建定时例行</h3>
      {unavailable ? (
        <p role="alert">
          无法确定当前服务或读取待确认的预览，暂时不能创建例行。
        </p>
      ) : pending.length === 0 ? (
        <>
          <label className="block text-sm">
            工作区与 Dot
            <select
              disabled={busy}
              className={field}
              value={workspace}
              onChange={(e) => {
                setWorkspace(e.target.value);
                clear();
              }}
            >
              <option value="">请选择</option>
              {workspaces.map((item) => (
                <option key={item.jid} value={item.jid}>
                  {item.name} · {item.profileName}
                </option>
              ))}
            </select>
          </label>
          <label className="block text-sm">
            任务和时间
            <textarea
              disabled={busy}
              className={field}
              value={description}
              onChange={(e) => {
                setDescription(e.target.value);
                clear();
              }}
              placeholder="例如：每周一上午九点整理本周计划"
            />
          </label>
          <label className="block text-sm">
            时区
            <input
              disabled={busy}
              className={field}
              value={timezone}
              onChange={(e) => {
                setTimezone(e.target.value);
                clear();
              }}
            />
          </label>
          <button
            type="button"
            disabled={busy || !selected || !description.trim()}
            onClick={() => void parse()}
            className="rounded border px-3 py-2"
          >
            理解时间安排
          </button>
          {candidate && (
            <div className="space-y-3">
              <p>理解为：{candidate.objective}</p>
              <p className="break-all text-sm">
                时间安排：
                {candidate.schedule.kind === 'cron'
                  ? candidate.schedule.expression
                  : candidate.schedule.kind === 'interval'
                    ? `每 ${candidate.schedule.milliseconds} 毫秒`
                    : candidate.schedule.instant}
              </p>
              <label className="block text-sm">
                完成条件（每行一项）
                <textarea
                  disabled={busy}
                  className={field}
                  value={criteria}
                  onChange={(e) => setCriteria(e.target.value)}
                />
              </label>
              <label className="block text-sm">
                最多执行次数
                <input
                  disabled={busy}
                  className={field}
                  type="number"
                  min="1"
                  max="10000"
                  value={budget}
                  onChange={(e) => setBudget(Number(e.target.value))}
                />
              </label>
              <button
                type="button"
                disabled={busy || !criteria.trim()}
                onClick={() => void preview()}
                className="rounded border px-3 py-2"
              >
                预览
              </button>
            </div>
          )}
        </>
      ) : (
        <div className="space-y-4">
          <p>请核对每个待确认的预览。</p>
          {pending.map((item) => {
            const target = workspaces.find(
              (value) => value.jid === item.draft.workspaceJid,
            );
            return (
              <article
                key={item.previewId}
                className="space-y-2 rounded border p-3"
                aria-label={`待确认：${item.draft.objective}`}
              >
                <p>目标：{item.draft.objective}</p>
                <p>
                  工作区：{target?.name ?? item.draft.workspaceJid} · Dot：
                  {target?.profileName ?? item.draft.targetDotId}
                </p>
                <p>
                  时区：{item.draft.timezone}；最多执行{' '}
                  {item.draft.budget.maxRuns} 次
                </p>
                <p>完成条件：{item.draft.completionCriteria.join('；')}</p>
                <p>
                  使用当前工作区权限，不新增授权；结果进入此目标的会话及工作区。
                </p>
                <p>预计执行时间：</p>
                <ul className="list-disc pl-5">
                  {item.preview.occurrences.map((occurrence) => (
                    <li key={occurrence.utc}>
                      {occurrence.local} ({occurrence.utc})
                    </li>
                  ))}
                </ul>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void confirm(item)}
                  className="rounded border px-3 py-2"
                >
                  确认创建
                </button>{' '}
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void resolve(item)}
                  className="rounded border px-3 py-2"
                >
                  核对原提交或关闭未提交的预览
                </button>
              </article>
            );
          })}
        </div>
      )}
      {error && <p role="alert">{error}</p>}
      {done && <p role="status">例行已创建，将按预览时间执行。</p>}
    </section>
  );
}
