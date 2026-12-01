import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../../api/client';
import { useAuthStore } from '../../stores/auth';

import type {
  ComputerScreenLeaseControlState,
  ComputerScreenLeaseSummary,
  ComputerSessionReadResponse as ComputerResponse,
} from '../../../../src/personal-agent/computer-resources/contract';

type View = {
  key: string;
  loading: boolean;
  value: ComputerResponse | null;
  error: boolean;
};

function validScreenLeaseSummary(
  value: unknown,
  resourceId?: string,
): value is ComputerScreenLeaseSummary {
  if (!value || typeof value !== 'object') return false;
  const lease = value as Record<string, unknown>;
  if (
    lease.version !== 1 ||
    typeof lease.resourceId !== 'string' ||
    !lease.resourceId ||
    (resourceId !== undefined && lease.resourceId !== resourceId) ||
    typeof lease.fencingEpoch !== 'number' ||
    !Number.isSafeInteger(lease.fencingEpoch) ||
    lease.fencingEpoch < 0 ||
    !lease.view ||
    typeof lease.view !== 'object' ||
    !lease.control ||
    typeof lease.control !== 'object'
  )
    return false;
  const view = lease.view as Record<string, unknown>;
  const control = lease.control as Record<string, unknown>;
  if (
    typeof view.available !== 'boolean' ||
    typeof view.activeCount !== 'number' ||
    !Number.isSafeInteger(view.activeCount) ||
    view.activeCount < 0 ||
    typeof view.heldBySession !== 'boolean'
  )
    return false;
  if (
    typeof control.available !== 'boolean' ||
    typeof control.state !== 'string' ||
    !['idle', 'active', 'revoked', 'expired', 'uncertain'].includes(
      control.state,
    ) ||
    typeof control.heldBySession !== 'boolean' ||
    (control.holderSessionId !== null &&
      typeof control.holderSessionId !== 'string') ||
    (control.holderDotId !== null && typeof control.holderDotId !== 'string') ||
    (control.expiresAt !== null &&
      (typeof control.expiresAt !== 'number' ||
        !Number.isFinite(control.expiresAt))) ||
    (control.fenceReason !== null && typeof control.fenceReason !== 'string')
  )
    return false;
  return true;
}

function validProjection(
  value: unknown,
  sessionId: string,
): value is ComputerResponse {
  if (!value || typeof value !== 'object') return false;
  const root = value as Record<string, unknown>;
  if (root.version !== 1) return false;
  let resourceId: string | undefined;
  if (root.computer !== null) {
    if (!root.computer || typeof root.computer !== 'object') return false;
    const computer = root.computer as Record<string, unknown>;
    if (
      computer.version !== 1 ||
      !computer.resource ||
      typeof computer.resource !== 'object' ||
      !computer.binding ||
      typeof computer.binding !== 'object'
    )
      return false;
    const resource = computer.resource as Record<string, unknown>;
    const binding = computer.binding as Record<string, unknown>;
    if (!resource.capabilities || typeof resource.capabilities !== 'object')
      return false;
    const capabilities = resource.capabilities as Record<string, unknown>;
    if (
      !['observe', 'act', 'view', 'control'].every((name) =>
        ['supported', 'pending', 'unsupported'].includes(
          String(capabilities[name]),
        ),
      )
    )
      return false;
    if (
      !['local-device', 'managed-docker', 'future-provider'].includes(
        String(resource.kind),
      ) ||
      !['online', 'offline', 'unavailable'].includes(String(resource.state)) ||
      typeof resource.id !== 'string' ||
      !resource.id ||
      binding.resourceId !== resource.id ||
      typeof binding.dotId !== 'string' ||
      !binding.dotId ||
      binding.sessionId !== sessionId
    )
      return false;
    resourceId = resource.id;
    if (
      computer.screenLease !== undefined &&
      !validScreenLeaseSummary(computer.screenLease, resourceId)
    )
      return false;
  }
  if (root.authorization !== null) {
    if (!root.authorization || typeof root.authorization !== 'object')
      return false;
    const auth = root.authorization as Record<string, unknown>;
    if (
      auth.state !== 'active' ||
      typeof auth.observe !== 'boolean' ||
      typeof auth.act !== 'boolean' ||
      typeof auth.images !== 'boolean' ||
      typeof auth.expiresAt !== 'number' ||
      !Number.isFinite(auth.expiresAt)
    )
      return false;
  }
  if (root.screenLease !== undefined && root.screenLease !== null) {
    if (
      !root.computer ||
      !validScreenLeaseSummary(root.screenLease, resourceId)
    )
      return false;
  }
  return true;
}

/** Read-only projection; it never starts, connects or authorizes a computer. */
export function ComputerReadPanel({
  jid,
  sessionId,
}: {
  jid: string;
  sessionId: string;
}) {
  const owner = useAuthStore((state) => state.user?.id);
  const key = JSON.stringify([owner ?? null, jid, sessionId]);
  const active = useRef({ key, generation: 0 });
  const [view, setView] = useState<View>({
    key,
    loading: true,
    value: null,
    error: false,
  });
  const [clock, setClock] = useState(Date.now);
  const refresh = useCallback(async () => {
    if (!owner) return;
    const generation = ++active.current.generation;
    active.current.key = key;
    setView({ key, loading: true, value: null, error: false });
    try {
      const value = await api.get<unknown>(
        `/api/groups/${encodeURIComponent(jid)}/sessions/${encodeURIComponent(sessionId)}/computer`,
      );
      if (
        active.current.key !== key ||
        active.current.generation !== generation ||
        useAuthStore.getState().user?.id !== owner
      )
        return;
      if (!validProjection(value, sessionId))
        throw new Error('Invalid computer projection');
      setClock(Date.now());
      setView({ key, loading: false, value, error: false });
    } catch {
      if (
        active.current.key === key &&
        active.current.generation === generation &&
        useAuthStore.getState().user?.id === owner
      )
        setView({ key, loading: false, value: null, error: true });
    }
  }, [jid, sessionId, owner, key]);
  useEffect(() => {
    active.current.key = key;
    void refresh();
    const focus = () => {
      if (document.visibilityState === 'visible') void refresh();
    };
    document.addEventListener('visibilitychange', focus);
    window.addEventListener('focus', focus);
    return () => {
      active.current.generation++;
      document.removeEventListener('visibilitychange', focus);
      window.removeEventListener('focus', focus);
    };
  }, [key, refresh]);
  const current = view.key === key ? view : null;
  const expiresAt = current?.value?.authorization?.expiresAt;
  useEffect(() => {
    if (!expiresAt) return;
    let timer: number | undefined;
    const update = () => {
      const now = Date.now();
      setClock(now);
      if (expiresAt > now)
        timer = window.setTimeout(
          update,
          Math.min(expiresAt - now + 1, 2147483647),
        );
    };
    update();
    return () => window.clearTimeout(timer);
  }, [expiresAt]);
  const computer = current?.value?.computer;
  const auth = current?.value?.authorization;
  const screenLease =
    current?.value?.screenLease ?? computer?.screenLease ?? null;
  const authorized =
    auth?.state === 'active' &&
    Number.isFinite(auth.expiresAt) &&
    auth.expiresAt > clock;
  const capability = (value: string) =>
    value === 'supported' ? '支持' : value === 'pending' ? '待实现' : '不支持';
  const controlState = (value: ComputerScreenLeaseControlState) => {
    switch (value) {
      case 'idle':
        return '空闲';
      case 'active':
        return '已占用';
      case 'revoked':
        return '已撤销';
      case 'expired':
        return '已过期';
      case 'uncertain':
        return '状态不确定';
    }
  };
  const kind =
    computer?.resource.kind === 'local-device'
      ? '本机设备'
      : computer?.resource.kind === 'managed-docker'
        ? '托管环境'
        : '其他设备';
  const state =
    computer?.resource.state === 'online'
      ? '在线'
      : computer?.resource.state === 'offline'
        ? '离线'
        : '不可用';
  return (
    <section
      className="space-y-2 rounded-lg border p-3"
      aria-label="当前会话电脑状态"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-medium">电脑状态</h3>
        <button
          type="button"
          className="min-h-11 rounded-lg border px-3 text-sm disabled:opacity-50"
          onClick={() => void refresh()}
          disabled={!owner || !!current?.loading}
        >
          刷新状态
        </button>
      </div>
      {!current || current.loading ? (
        <p role="status" className="text-sm">
          正在核对电脑状态…
        </p>
      ) : current.error ? (
        <p role="status" className="text-sm">
          暂时无法读取此会话的电脑状态，请刷新后核对。
        </p>
      ) : !computer ? (
        <p className="text-sm">当前会话没有可显示的电脑资源。</p>
      ) : (
        <>
          <p className="text-sm">
            {kind} · {state}
          </p>
          <p className="text-sm">
            能力：观察 {capability(computer.resource.capabilities.observe)}
            ；操作 {capability(computer.resource.capabilities.act)}
            ；屏幕查看 {capability(computer.resource.capabilities.view)}
            ；远程控制 {capability(computer.resource.capabilities.control)}
          </p>
          {authorized ? (
            <p className="text-sm">
              当前授权：
              {[
                auth.observe && '观察',
                auth.act && '操作',
                auth.images && '图像',
              ]
                .filter(Boolean)
                .join('、') || '无可用权限'}
              ；有效期至 {new Date(auth.expiresAt).toLocaleString()}
            </p>
          ) : (
            <p className="text-sm">当前没有有效的电脑授权。</p>
          )}
          {screenLease && (
            <>
              <p className="text-sm break-words">
                屏幕查看租约：{screenLease.view.available ? '可用' : '不可用'}
                ；活跃查看 {screenLease.view.activeCount}
                {screenLease.view.heldBySession
                  ? '（当前会话持有，仅查看不授予控制权）'
                  : '（仅查看不授予控制权）'}
              </p>
              <p className="text-sm break-words">
                控制租约：{screenLease.control.available ? '可用' : '不可用'}
                ；状态 {controlState(screenLease.control.state)}
                {screenLease.control.state === 'active'
                  ? screenLease.control.heldBySession
                    ? '（当前会话持有）'
                    : '（其他会话持有）'
                  : ''}
                ；隔离代次 #{screenLease.fencingEpoch}
                {screenLease.control.state === 'active' &&
                screenLease.control.expiresAt !== null
                  ? `；有效期至 ${new Date(screenLease.control.expiresAt).toLocaleString()}`
                  : ''}
                {screenLease.control.fenceReason
                  ? `（原因：${screenLease.control.fenceReason}）`
                  : ''}
              </p>
            </>
          )}
          <p className="text-xs text-muted-foreground">
            此处只显示状态；图像仍需会话同意，具体操作仍需逐次审批。
          </p>
        </>
      )}
    </section>
  );
}
