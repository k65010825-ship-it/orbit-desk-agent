import { useEffect, useRef, useState } from 'react';
import { api } from '../../api/client';
import {
  durableReadinessKey,
  publishDurableReadiness,
} from './durable-readiness';
import { wsManager } from '../../api/ws';
import { useAuthStore } from '../../stores/auth';
import type { McpApprovalView } from './SessionMcpTools';
import { notifyPocketIfHidden } from './notifications';
import {
  applyDurableProgress,
  retainDurableView,
  type DurableFailure,
  type DurableProgress,
} from './durable-progress-client';

export type DurableApproval = {
  id: string;
  session_id: string;
  content: string;
  parameters_digest: string;
  content_digest: string;
  state: string;
};
export type DurableSnapshot = {
  epoch: string;
  revision: number;
  runtime: { session_id: string; revision: number; state?: string };
  goal: { status: string } | null;
  executionState: string;
  failure?: DurableFailure | null;
  inputs?: {
    state: string;
    disposition?: string;
    failure?: DurableFailure | null;
  }[];
  deliveryReceipts?: {
    id: string;
    state: 'pending' | 'delivered' | 'blocked';
    attempts: number;
  }[];
  approvals: DurableApproval[];
  mcp_approvals?: McpApprovalView[];
  device_commands?: {
    id: string;
    node_id: string;
    state: string;
    path: string;
  }[];
  live: null | {
    busy: boolean;
    taskId: number | null;
    partialText: string;
    retrying: boolean;
    tools: { callId: string; name: string; status: string }[];
    queueDigest: string;
    queue: {
      submissionId: number;
      inputId: string | null;
      mode: string;
      content: string;
      requestId: string | null;
    }[];
  };
};

export type { DurableProgress };

const seenActivity = new Map<string, string>();

function noteActivity(sessionId: string, progress: DurableProgress) {
  const signature = `${progress.pendingApprovals}|${progress.busy ? 1 : 0}|${progress.executionState}`;
  const previous = seenActivity.get(sessionId);
  seenActivity.set(sessionId, signature);
  if (!previous || previous === signature) return;
  const [pending, busy] = previous.split('|');
  if (Number(pending) === 0 && progress.pendingApprovals > 0)
    void notifyPocketIfHidden(false, '有一项操作需要你确认');
  else if (busy === '1' && !progress.busy && progress.pendingApprovals === 0)
    void notifyPocketIfHidden(false, '工作有了新结果，打开会话查看');
}

function readFailure(value: unknown): DurableFailure | null {
  if (!value || typeof value !== 'object') return null;
  const failure = value as Partial<DurableFailure>;
  if (
    typeof failure.message !== 'string' ||
    typeof failure.retryable !== 'boolean' ||
    typeof failure.kind !== 'string' ||
    typeof failure.hint !== 'string'
  )
    return null;
  return {
    kind: failure.kind as DurableFailure['kind'],
    status: typeof failure.status === 'number' ? failure.status : null,
    message: failure.message,
    retryable: failure.retryable,
    hint: failure.hint,
  };
}

function readProgress(event: { progress?: unknown }): DurableProgress | null {
  const value = event.progress;
  if (!value || typeof value !== 'object') return null;
  const progress = value as Partial<DurableProgress>;
  if (typeof progress.executionState !== 'string') return null;
  if (typeof progress.busy !== 'boolean') return null;
  return {
    executionState: progress.executionState,
    busy: progress.busy,
    partialText:
      typeof progress.partialText === 'string' ? progress.partialText : '',
    currentTool:
      typeof progress.currentTool === 'string' ? progress.currentTool : null,
    toolStatus:
      typeof progress.toolStatus === 'string' ? progress.toolStatus : null,
    retrying: progress.retrying === true,
    queueDigest:
      typeof progress.queueDigest === 'string' &&
      /^[a-f0-9]{64}$/.test(progress.queueDigest)
        ? progress.queueDigest
        : undefined,
    pendingApprovals: Number.isFinite(progress.pendingApprovals)
      ? Number(progress.pendingApprovals)
      : 0,
    failure: readFailure(progress.failure),
  };
}

/** Progress events update the visible line. Snapshots reconcile after reconnect. */
export function useDurableControl(
  jid: string | null,
  sessionId: string | null,
  enabled: boolean,
) {
  const owner = useAuthStore((state) => state.user?.id);
  const key = `${owner ?? ''}:${jid ?? ''}:${sessionId ?? ''}:${enabled}`;
  const [state, setState] = useState<{
    key: string;
    snapshot: DurableSnapshot | null;
    progress: DurableProgress | null;
    error: string;
    reconnecting: boolean;
  }>({ key, snapshot: null, progress: null, error: '', reconnecting: false });
  const refreshRef = useRef<() => Promise<void>>(async () => {});
  useEffect(() => {
    let alive = true;
    let inflight: Promise<void> | null = null;
    let dirty = false;
    let connectionGeneration = 0;
    let expected: { epoch: string; revision: number } | null = null;
    let requiredRevision: number | null = null;
    let accepted: { epoch: string; revision: number } | null = null;
    let acceptedQueue: { epoch: string; revision: number } | null = null;
    let queueFence: { epoch: string; revision: number; digest: string } | null =
      null;
    let reconcileTimer: ReturnType<typeof setTimeout> | undefined;
    setState({
      key,
      snapshot: null,
      progress: null,
      error: '',
      reconnecting: false,
    });
    if (!enabled || !jid || !sessionId || !owner) {
      refreshRef.current = async () => {};
      return;
    }
    const readiness = publishDurableReadiness(
      durableReadinessKey(owner, jid, sessionId),
    );
    // Coalesce high-frequency progress events without waiting for a quiet
    // stream: queue content and order are only authoritative in the snapshot.
    const scheduleReconcile = () => {
      if (!alive || reconcileTimer) return;
      reconcileTimer = setTimeout(() => {
        reconcileTimer = undefined;
        if (document.visibilityState === 'hidden') return;
        if (inflight) {
          scheduleReconcile();
          return;
        }
        void refresh();
      }, 500);
    };
    const refresh = (): Promise<void> => {
      if (!alive) return Promise.resolve();
      if (inflight) {
        dirty = true;
        return inflight;
      }
      inflight = (async () => {
        do {
          dirty = false;
          const ticket = connectionGeneration;
          const readinessTicket = readiness.ticket();
          try {
            const snapshot = await api.get<DurableSnapshot>(
              `/api/groups/${encodeURIComponent(jid)}/sessions/${encodeURIComponent(sessionId)}/runtime`,
            );
            if (!snapshot.epoch || !Number.isSafeInteger(snapshot.revision))
              throw new Error('Invalid snapshot');
            if (ticket !== connectionGeneration) continue;
            if (
              (expected && expected.epoch !== snapshot.epoch) ||
              (accepted &&
                accepted.epoch === snapshot.epoch &&
                snapshot.revision < accepted.revision) ||
              (requiredRevision !== null &&
                snapshot.revision < requiredRevision) ||
              (acceptedQueue &&
                acceptedQueue.epoch === snapshot.epoch &&
                snapshot.revision < acceptedQueue.revision) ||
              (queueFence &&
                queueFence.epoch === snapshot.epoch &&
                snapshot.revision < queueFence.revision &&
                snapshot.live?.queueDigest !== queueFence.digest)
            ) {
              // A streaming revision can advance while this request is in
              // flight. Retry on the same bounded cadence, not a tight loop.
              dirty = false;
              scheduleReconcile();
              continue;
            }
            if (alive && useAuthStore.getState().user?.id === owner) {
              if (expected && snapshot.revision < expected.revision) {
                // A matching queue digest proves only queue content. Never
                // replace newer busy, approval, task or failure state with an
                // older snapshot while progress is still advancing.
                if (
                  queueFence &&
                  snapshot.live?.queueDigest === queueFence.digest
                ) {
                  acceptedQueue = {
                    epoch: snapshot.epoch,
                    revision: snapshot.revision,
                  };
                  setState((current) => {
                    if (
                      current.key !== key ||
                      current.snapshot?.epoch !== snapshot.epoch ||
                      !current.snapshot.live ||
                      !snapshot.live
                    )
                      return current;
                    return {
                      ...current,
                      snapshot: {
                        ...current.snapshot,
                        live: {
                          ...current.snapshot.live,
                          queue: snapshot.live.queue,
                          queueDigest: snapshot.live.queueDigest,
                        },
                      },
                    };
                  });
                }
                scheduleReconcile();
                continue;
              }
              if (
                !readiness.update(
                  snapshot.runtime?.session_id === sessionId &&
                    snapshot.runtime?.state === 'ready' &&
                    !snapshot.goal,
                  readinessTicket,
                )
              )
                scheduleReconcile();
              accepted = { epoch: snapshot.epoch, revision: snapshot.revision };
              acceptedQueue = accepted;
              setState((current) => ({
                key,
                snapshot,
                progress:
                  current.progress &&
                  expected &&
                  expected.revision > snapshot.revision
                    ? current.progress
                    : null,
                error: '',
                reconnecting: false,
              }));
            }
          } catch {
            if (alive && ticket === connectionGeneration) {
              readiness.update(false, readinessTicket);
              setState((current) => ({
                ...current,
                key,
                snapshot: retainDurableView(current.snapshot, null),
                error: '执行状态暂不可用；恢复连接后将重新核对。',
                reconnecting: true,
              }));
            }
          }
        } while (dirty && alive);
      })().finally(() => {
        inflight = null;
      });
      return inflight;
    };
    refreshRef.current = refresh;
    const visible = () => {
      if (document.visibilityState !== 'hidden') void refresh();
    };
    const offUpdate = wsManager.on('durable_session_update', (event) => {
      if (
        event.chatJid !== jid ||
        event.agentId !== sessionId ||
        typeof event.epoch !== 'string' ||
        !Number.isSafeInteger(event.revision)
      )
        return;
      if (
        expected &&
        expected.epoch === event.epoch &&
        event.revision < expected.revision
      )
        return;
      if (
        (expected && expected.epoch !== event.epoch) ||
        (accepted && accepted.epoch !== event.epoch)
      )
        readiness.invalidate();
      if (expected && expected.epoch !== event.epoch) {
        requiredRevision = null;
        queueFence = null;
      }
      expected =
        expected && expected.epoch === event.epoch
          ? {
              epoch: event.epoch,
              revision: Math.max(expected.revision, event.revision),
            }
          : { epoch: event.epoch, revision: event.revision };
      const progress = readProgress(event);
      if (progress) {
        if (progress.queueDigest) {
          queueFence = {
            epoch: event.epoch,
            revision: event.revision,
            digest: progress.queueDigest,
          };
        } else {
          // Without queue evidence the whole revision is the safe barrier.
          requiredRevision = event.revision;
          queueFence = null;
        }
        noteActivity(sessionId, progress);
        if (alive)
          setState((current) => ({
            ...current,
            key,
            snapshot: applyDurableProgress(current.snapshot, progress),
            progress,
            error: '',
          }));
        scheduleReconcile();
        return;
      }
      requiredRevision = event.revision;
      visible();
    });
    const offConnected = wsManager.on('connected', () => {
      connectionGeneration++;
      expected = null;
      requiredRevision = null;
      queueFence = null;
      if (alive) setState((current) => ({ ...current, reconnecting: false }));
      visible();
    });
    const offDisconnected = wsManager.on('disconnected', () => {
      connectionGeneration++;
      expected = null;
      requiredRevision = null;
      queueFence = null;
      if (alive)
        setState((current) => ({
          ...current,
          key,
          snapshot: retainDurableView(current.snapshot, null),
          reconnecting: true,
          error: '',
        }));
    });
    // Progress events cover a healthy socket. Reconnect polls faster; a healthy
    // socket only reconciles the full snapshot every 30s.
    const reconnectTimer = setInterval(() => {
      if (!wsManager.isConnected()) visible();
    }, 8000);
    const periodicReconcile = setInterval(visible, 30000);
    document.addEventListener('visibilitychange', visible);
    window.addEventListener('online', visible);
    void refresh();
    return () => {
      alive = false;
      readiness.dispose();
      offUpdate();
      offConnected();
      offDisconnected();
      clearInterval(reconnectTimer);
      clearInterval(periodicReconcile);
      if (reconcileTimer) clearTimeout(reconcileTimer);
      document.removeEventListener('visibilitychange', visible);
      window.removeEventListener('online', visible);
    };
  }, [key, jid, sessionId, enabled, owner]);
  return {
    snapshot: state.key === key ? state.snapshot : null,
    progress: state.key === key ? state.progress : null,
    error: state.key === key ? state.error : '',
    reconnecting: state.key === key ? state.reconnecting : false,
    refresh: () => refreshRef.current(),
  };
}
