import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  CheckCircle2,
  Home,
  Link2,
  Plus,
  RefreshCw,
  ShieldAlert,
  Trash2,
  XCircle,
} from 'lucide-react';
import { Link } from 'react-router-dom';
import { toast } from 'sonner';
import { api } from '../api/client';
import type { WorkspaceSummary } from '../features/workspace-memory/model';
import { PageHeader } from '@/components/common/PageHeader';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';

type ProviderKind = 'mock' | 'mcp' | 'home_assistant' | 'xiaomi';
type GrantMode = 'read' | 'control';
type ApprovalMode = 'auto' | 'confirm' | 'deny';

interface Provider {
  id: string;
  name: string;
  provider_type: ProviderKind;
  enabled: boolean;
  config: Record<string, unknown>;
  has_secret: boolean;
  connection?: {
    authState: 'configured' | 'not_configured';
    deviceCount: number;
    lastSyncedAt: string | null;
  };
}

interface Device {
  id: string;
  name: string;
  room: string | null;
  device_type: string;
  capabilities: string[];
  state: Record<string, unknown>;
  online: boolean;
  risk_level: string;
  provider_id: string;
}

interface Grant {
  id: string;
  workspace_jid: string;
  mode: GrantMode;
  approval_mode: ApprovalMode;
  device_ids: string[];
}

interface Command {
  id: string;
  device_id: string;
  capability: string;
  requested_value: unknown;
  status: string;
  created_at: string;
  error: string | null;
}

interface SmartHomeStatus {
  providers: Provider[];
  devices: Device[];
  grants: Grant[];
  recentCommands: Command[];
  pendingApprovals: number;
}

interface XiaomiLoginState {
  status: 'idle' | 'pending' | 'success' | 'error';
  message: string;
  qrUrl: string | null;
}

const EMPTY_XIAOMI_LOGIN: XiaomiLoginState = {
  status: 'idle',
  message: '',
  qrUrl: null,
};

const EMPTY_STATUS: SmartHomeStatus = {
  providers: [],
  devices: [],
  grants: [],
  recentCommands: [],
  pendingApprovals: 0,
};

function errorMessage(error: unknown): string {
  if (error && typeof error === 'object' && 'message' in error)
    return String((error as { message?: unknown }).message ?? '请求失败');
  return error instanceof Error ? error.message : '请求失败';
}

function providerLabel(provider: Provider) {
  if (provider.config.adapter === 'xiaomi') return '米家';
  if (provider.provider_type === 'mock') return '模拟设备';
  if (provider.provider_type === 'mcp') return 'MCP';
  return 'Home Assistant';
}

function isXiaomiProvider(provider: Provider) {
  return provider.config.adapter === 'xiaomi';
}

function formatSyncTime(value: string | null | undefined) {
  if (!value) return '尚未同步';
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? '尚未同步'
    : date.toLocaleString('zh-CN');
}

function XiaomiLoginPanel({
  login,
  busy,
  onStart,
}: {
  login: XiaomiLoginState;
  busy: boolean;
  onStart: () => void;
}) {
  return (
    <div className="space-y-3 rounded-lg border border-border p-3">
      <p className="text-sm text-muted-foreground">
        通过内部米家 MIoT
        适配器同步设备。设备类型和能力由米家规格动态决定，不绑定特定型号。
      </p>
      <Button type="button" variant="outline" onClick={onStart} disabled={busy}>
        {busy
          ? '正在生成二维码…'
          : login.status === 'pending'
            ? '重新生成二维码'
            : login.status === 'success'
              ? '重新登录米家'
              : '登录米家'}
      </Button>
      {login.qrUrl && (
        <a
          href={login.qrUrl}
          target="_blank"
          rel="noreferrer"
          className="block"
        >
          <img
            src={login.qrUrl}
            alt="米家登录二维码"
            className="mx-auto h-56 w-56 rounded-md bg-white p-2"
          />
        </a>
      )}
      {login.message && (
        <p
          className={
            login.status === 'success'
              ? 'text-sm text-emerald-600'
              : login.status === 'error'
                ? 'text-sm text-destructive'
                : 'text-sm text-muted-foreground'
          }
        >
          {login.message}
        </p>
      )}
      {login.status === 'pending' && (
        <p className="text-xs text-muted-foreground">
          请使用米家 App 扫描二维码，登录成功后即可同步设备。
        </p>
      )}
    </div>
  );
}

function deviceTypeLabel(type: string) {
  return (
    {
      light: '灯',
      switch: '开关',
      climate: '空调',
      fan: '风扇',
      cover: '窗帘',
      camera: '摄像头',
      sensor: '传感器',
      scene: '场景',
      other: '其他',
    }[type] ?? type
  );
}

export function SmartHomePage() {
  const [status, setStatus] = useState<SmartHomeStatus>(EMPTY_STATUS);
  const [workspaces, setWorkspaces] = useState<WorkspaceSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [kind, setKind] = useState<ProviderKind>('mock');
  const [name, setName] = useState('米家');
  const [serverId, setServerId] = useState('xiaomi-home');
  const [dialect, setDialect] = useState('xiaomi_home_mcp');
  const [baseUrl, setBaseUrl] = useState('http://localhost:8123');
  const [accessToken, setAccessToken] = useState('');
  const [domains, setDomains] = useState(
    'light,switch,climate,fan,cover,camera,sensor,scene',
  );
  const [grantWorkspace, setGrantWorkspace] = useState('');
  const [grantMode, setGrantMode] = useState<GrantMode>('control');
  const [grantApproval, setGrantApproval] = useState<ApprovalMode>('confirm');
  const [xiaomiLogin, setXiaomiLogin] =
    useState<XiaomiLoginState>(EMPTY_XIAOMI_LOGIN);
  const [xiaomiLoginBusy, setXiaomiLoginBusy] = useState(false);
  const [xiaomiReloginOpen, setXiaomiReloginOpen] = useState(false);
  const [xiaomiReloginProvider, setXiaomiReloginProvider] =
    useState<Provider | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [remoteStatus, workspaceResponse] = await Promise.all([
        api.get<SmartHomeStatus>('/api/smart-home/status'),
        api.get<{ workspaces: WorkspaceSummary[] }>('/api/workspaces'),
      ]);
      setStatus(remoteStatus);
      const active = workspaceResponse.workspaces.filter(
        (workspace) => workspace.status === 'active',
      );
      setWorkspaces(active);
      setGrantWorkspace((current) => {
        if (current && active.some((workspace) => workspace.jid === current))
          return current;
        return (
          active.find((workspace) => workspace.is_home)?.jid ??
          active[0]?.jid ??
          ''
        );
      });
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    const loginVisible = (dialogOpen && kind === 'xiaomi') || xiaomiReloginOpen;
    if (!loginVisible || xiaomiLogin.status !== 'pending') return;
    let cancelled = false;
    const timer = window.setInterval(() => {
      void api
        .get<XiaomiLoginState>('/api/smart-home/xiaomi/login/status')
        .then((next) => {
          if (!cancelled) {
            setXiaomiLogin((current) => ({
              ...current,
              ...next,
              qrUrl:
                next.status === 'success' || next.status === 'error'
                  ? null
                  : (next.qrUrl ?? current.qrUrl),
            }));
          }
        })
        .catch((error) => {
          if (!cancelled) {
            setXiaomiLogin((current) => ({
              ...current,
              status: 'error',
              message: errorMessage(error),
            }));
          }
        });
    }, 2000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [dialogOpen, kind, xiaomiLogin.status, xiaomiReloginOpen]);

  const startXiaomiLogin = async () => {
    setXiaomiLoginBusy(true);
    try {
      const next = await api.post<XiaomiLoginState>(
        '/api/smart-home/xiaomi/login/start',
        {},
        40_000,
      );
      setXiaomiLogin(next);
    } catch (error) {
      setXiaomiLogin({
        status: 'error',
        message: errorMessage(error),
        qrUrl: null,
      });
    } finally {
      setXiaomiLoginBusy(false);
    }
  };

  const openXiaomiRelogin = (provider: Provider) => {
    setXiaomiReloginProvider(provider);
    setXiaomiLogin(EMPTY_XIAOMI_LOGIN);
    setXiaomiReloginOpen(true);
  };

  const testXiaomiProvider = async (provider: Provider) => {
    setBusy(`test:${provider.id}`);
    try {
      const result = await api.post<{
        status: string;
        connected: boolean;
        homeCount: number;
        deviceCount: number;
        error?: string;
      }>('/api/smart-home/xiaomi/test', {}, 40_000);
      if (result.status === 'connected_with_devices') {
        toast.success(
          `米家连接正常：${result.homeCount} 个家庭，${result.deviceCount} 台设备`,
        );
      } else if (result.status === 'connected_no_devices') {
        toast.info('米家账号已连接，当前账号下未发现可同步设备');
      } else if (result.status === 'not_authenticated') {
        toast.error('米家尚未登录，请点击“重新登录”');
      } else if (result.status === 'not_configured') {
        toast.error('当前环境未配置米家 MCP');
      } else {
        toast.error(result.error || '米家连接测试失败');
      }
      await load();
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setBusy(null);
    }
  };

  const providerNames = useMemo(
    () =>
      new Map(status.providers.map((provider) => [provider.id, provider.name])),
    [status.providers],
  );
  const workspaceNames = useMemo(
    () =>
      new Map(workspaces.map((workspace) => [workspace.jid, workspace.name])),
    [workspaces],
  );

  const createProvider = async () => {
    if (!name.trim()) {
      toast.error('请输入名称');
      return;
    }
    setBusy('create');
    try {
      const config: Record<string, unknown> =
        kind === 'mcp'
          ? {
              serverId: serverId.trim(),
              dialect,
              tools: {
                list:
                  dialect === 'xiaomi_home_mcp'
                    ? 'get_devices'
                    : 'home_list_devices',
                get:
                  dialect === 'xiaomi_home_mcp'
                    ? 'get_device_status'
                    : 'home_get_state',
                set:
                  dialect === 'xiaomi_home_mcp'
                    ? 'control_device'
                    : 'home_set_state',
                scene: 'home_run_scene',
                events: 'home_get_events',
              },
            }
          : kind === 'home_assistant'
            ? {
                baseUrl: baseUrl.trim(),
                domains: domains
                  .split(',')
                  .map((item) => item.trim())
                  .filter(Boolean),
              }
            : {};
      const secret =
        kind === 'home_assistant' && accessToken.trim()
          ? { accessToken: accessToken.trim() }
          : {};
      const result = await api.post<{
        provider: Provider;
        reused?: boolean;
        syncError?: string;
      }>('/api/smart-home/providers', {
        kind,
        name: name.trim(),
        config,
        secret,
      });
      if (result.syncError) {
        toast.warning(
          `${result.reused ? '连接已更新' : '连接已创建'}，但同步失败：${result.syncError}`,
        );
      } else {
        toast.success(
          result.reused ? '米家连接已更新并同步' : '智能家居连接已创建',
        );
      }
      setDialogOpen(false);
      setAccessToken('');
      await load();
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setBusy(null);
    }
  };

  const syncProvider = async (provider: Provider) => {
    setBusy(`sync:${provider.id}`);
    try {
      const result = await api.post<{ devices: Device[] }>(
        `/api/smart-home/providers/${encodeURIComponent(provider.id)}/sync`,
        {},
        60_000,
      );
      toast.success(`同步完成，共 ${result.devices.length} 台设备`);
      await load();
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setBusy(null);
    }
  };

  const toggleProvider = async (provider: Provider, enabled: boolean) => {
    setBusy(`toggle:${provider.id}`);
    try {
      await api.patch(
        `/api/smart-home/providers/${encodeURIComponent(provider.id)}`,
        {
          enabled,
        },
      );
      await load();
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setBusy(null);
    }
  };

  const deleteProvider = async (provider: Provider) => {
    if (!window.confirm(`删除“${provider.name}”及其设备？`)) return;
    setBusy(`delete:${provider.id}`);
    try {
      await api.delete(
        `/api/smart-home/providers/${encodeURIComponent(provider.id)}`,
      );
      toast.success('连接已删除');
      await load();
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setBusy(null);
    }
  };

  const saveGrant = async () => {
    if (!grantWorkspace) {
      toast.error('请选择工作区');
      return;
    }
    setBusy('grant');
    try {
      await api.put('/api/smart-home/grants', {
        workspaceJid: grantWorkspace,
        mode: grantMode,
        approvalMode: grantApproval,
      });
      toast.success('工作区授权已保存');
      await load();
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setBusy(null);
    }
  };

  const deleteGrant = async (grant: Grant) => {
    setBusy(`grant:${grant.id}`);
    try {
      await api.delete(
        `/api/smart-home/grants/${encodeURIComponent(grant.id)}`,
      );
      toast.success('授权已撤销');
      await load();
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setBusy(null);
    }
  };

  const decide = async (command: Command, action: 'approve' | 'deny') => {
    setBusy(`${action}:${command.id}`);
    try {
      await api.post(
        `/api/smart-home/commands/${encodeURIComponent(command.id)}/${action}`,
        {},
      );
      toast.success(action === 'approve' ? '操作已批准' : '操作已拒绝');
      await load();
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="min-h-full bg-background">
      <div className="mx-auto max-w-7xl">
        <div className="border-b border-border bg-background px-6 py-4">
          <PageHeader
            title="智能家居"
            subtitle={`${status.providers.length} 个连接 · ${status.devices.length} 台设备 · ${status.pendingApprovals} 个待处理操作`}
            actions={
              <div className="flex items-center gap-2">
                <Button
                  variant="outline"
                  onClick={() => void load()}
                  disabled={loading}
                >
                  <RefreshCw
                    size={17}
                    className={loading ? 'animate-spin' : ''}
                  />
                  刷新
                </Button>
                <Button onClick={() => setDialogOpen(true)}>
                  <Plus size={17} />
                  添加连接
                </Button>
              </div>
            }
          />
        </div>

        <div className="space-y-6 p-4 sm:p-6">
          <div className="rounded-xl border border-brand-100 bg-brand-50/60 p-4 text-sm leading-6 text-muted-foreground">
            <p className="font-medium text-foreground">
              米家：直接点击“添加连接 → 米家”，扫码登录即可。
            </p>
            <p className="mt-2">
              其他品牌如果提供 MCP：先到{' '}
              <Link
                className="font-medium text-primary underline"
                to="/capabilities/mcp"
              >
                能力库 → MCP
              </Link>{' '}
              添加并启用，再回到这里选择“添加连接 → MCP”。
            </p>
            <p className="mt-2">
              更多接入方式请看{' '}
              <Link
                className="font-medium text-primary underline"
                to="/capabilities/smart-home/help"
              >
                Home Assistant 和自定义 Provider 接入说明
              </Link>
              。
            </p>
            <p className="mt-2 text-xs">
              只想验证对话控制时，可直接使用已有的“演示智能家居”和三台模拟设备。
            </p>
          </div>
          {status.pendingApprovals > 0 && (
            <Card className="border-warning/30">
              <CardContent className="space-y-3 p-5">
                <div className="flex items-center gap-2 font-medium">
                  <ShieldAlert className="size-5 text-warning" />
                  待处理操作
                </div>
                {status.recentCommands
                  .filter((command) => command.status === 'pending_approval')
                  .map((command) => (
                    <div
                      key={command.id}
                      className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-card p-3"
                    >
                      <div className="min-w-0">
                        <p className="font-medium">
                          {status.devices.find(
                            (device) => device.id === command.device_id,
                          )?.name ?? command.device_id}
                          {' · '}
                          {command.capability}
                        </p>
                        <p className="text-xs text-muted-foreground">
                          请求值：{JSON.stringify(command.requested_value)}
                        </p>
                      </div>
                      <div className="flex gap-2">
                        <Button
                          size="sm"
                          onClick={() => void decide(command, 'approve')}
                          disabled={busy !== null}
                        >
                          <CheckCircle2 size={15} /> 批准
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => void decide(command, 'deny')}
                          disabled={busy !== null}
                        >
                          <XCircle size={15} /> 拒绝
                        </Button>
                      </div>
                    </div>
                  ))}
              </CardContent>
            </Card>
          )}

          <section className="space-y-3">
            <h2 className="text-base font-semibold">连接</h2>
            {status.providers.length === 0 ? (
              <Card>
                <CardContent className="flex flex-col items-center gap-3 p-10 text-center">
                  <Home className="size-10 text-muted-foreground" />
                  <p className="font-medium">还没有智能家居连接</p>
                  <p className="max-w-md text-sm text-muted-foreground">
                    先添加模拟设备验证对话控制，或连接米家 / Home Assistant。
                  </p>
                  <Button onClick={() => setDialogOpen(true)}>
                    <Plus size={16} /> 添加第一个连接
                  </Button>
                </CardContent>
              </Card>
            ) : (
              <div className="grid gap-3 lg:grid-cols-2">
                {status.providers.map((provider) => (
                  <Card key={provider.id}>
                    <CardContent className="space-y-4 p-5">
                      <div className="flex items-start justify-between gap-3">
                        <div>
                          <div className="flex items-center gap-2">
                            <Link2 className="size-4 text-primary" />
                            <p className="font-medium">{provider.name}</p>
                          </div>
                          <p className="mt-1 text-xs text-muted-foreground">
                            {providerLabel(provider)}
                            {isXiaomiProvider(provider) && provider.connection
                              ? ` · ${
                                  provider.connection.authState === 'configured'
                                    ? '授权已保存'
                                    : '尚未登录'
                                } · ${provider.connection.deviceCount} 台设备 · ${formatSyncTime(
                                  provider.connection.lastSyncedAt,
                                )}`
                              : provider.has_secret
                                ? ' · 凭据已加密保存'
                                : ''}
                          </p>
                        </div>
                        <Switch
                          checked={provider.enabled}
                          disabled={busy !== null}
                          onCheckedChange={(enabled) =>
                            void toggleProvider(provider, enabled)
                          }
                        />
                      </div>
                      {isXiaomiProvider(provider) &&
                        provider.connection?.deviceCount === 0 && (
                          <div className="rounded-lg border border-dashed border-border bg-muted/30 p-3 text-sm">
                            <p className="font-medium">
                              {provider.connection.authState === 'configured'
                                ? '米家账号已连接'
                                : '米家尚未登录'}
                            </p>
                            <p className="mt-1 text-muted-foreground">
                              {provider.connection.authState === 'configured'
                                ? '当前账号下未发现可同步设备。'
                                : '请先登录米家账号，再同步设备。'}
                            </p>
                            {provider.connection.authState === 'configured' && (
                              <p className="mt-1 text-xs text-muted-foreground">
                                设备需要先添加到当前米家账号；其他账号的设备可通过米家
                                App 共享。
                              </p>
                            )}
                          </div>
                        )}
                      <div className="flex flex-wrap gap-2">
                        {isXiaomiProvider(provider) && (
                          <>
                            <Button
                              size="sm"
                              variant="outline"
                              onClick={() => void testXiaomiProvider(provider)}
                              disabled={busy !== null || !provider.enabled}
                            >
                              <Link2 size={15} />
                              {busy === `test:${provider.id}`
                                ? '测试中…'
                                : '测试连接'}
                            </Button>
                            <Button
                              size="sm"
                              variant="outline"
                              onClick={() => openXiaomiRelogin(provider)}
                              disabled={busy !== null}
                            >
                              重新登录
                            </Button>
                          </>
                        )}
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => void syncProvider(provider)}
                          disabled={busy !== null || !provider.enabled}
                        >
                          <RefreshCw
                            size={15}
                            className={
                              busy === `sync:${provider.id}`
                                ? 'animate-spin'
                                : ''
                            }
                          />
                          {isXiaomiProvider(provider) &&
                          provider.connection?.deviceCount === 0
                            ? '重新同步'
                            : '同步设备'}
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => void deleteProvider(provider)}
                          disabled={busy !== null}
                        >
                          <Trash2 size={15} /> 删除
                        </Button>
                      </div>
                    </CardContent>
                  </Card>
                ))}
              </div>
            )}
          </section>

          <section className="space-y-3">
            <h2 className="text-base font-semibold">设备</h2>
            <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
              {status.devices.map((device) => (
                <Card key={device.id}>
                  <CardContent className="space-y-3 p-4">
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <p className="font-medium">{device.name}</p>
                        <p className="text-xs text-muted-foreground">
                          {device.room ?? '未分配房间'} ·{' '}
                          {deviceTypeLabel(device.device_type)} ·{' '}
                          {providerNames.get(device.provider_id) ?? '未知连接'}
                        </p>
                      </div>
                      <span
                        className={`rounded-full px-2 py-0.5 text-xs ${
                          device.online
                            ? 'bg-success-bg text-success'
                            : 'bg-muted text-muted-foreground'
                        }`}
                      >
                        {device.online ? '在线' : '离线'}
                      </span>
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {device.capabilities.map((capability) => (
                        <span
                          key={capability}
                          className="rounded-md bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground"
                        >
                          {capability}
                        </span>
                      ))}
                    </div>
                    <pre className="max-h-28 overflow-auto rounded-lg bg-muted/60 p-2 text-[11px] leading-5 text-muted-foreground">
                      {JSON.stringify(device.state, null, 2)}
                    </pre>
                    <p className="text-xs text-muted-foreground">
                      ID：{device.id}
                    </p>
                  </CardContent>
                </Card>
              ))}
            </div>
            {status.devices.length === 0 && (
              <p className="rounded-xl border border-dashed border-border p-6 text-center text-sm text-muted-foreground">
                暂无可显示的设备。添加连接后点击“同步设备”。
              </p>
            )}
          </section>

          <section className="space-y-3">
            <h2 className="text-base font-semibold">工作区授权</h2>
            <Card>
              <CardContent className="grid gap-4 p-5 md:grid-cols-4">
                <label className="space-y-1.5 md:col-span-2">
                  <Label>工作区</Label>
                  <select
                    className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm"
                    value={grantWorkspace}
                    onChange={(event) => setGrantWorkspace(event.target.value)}
                  >
                    <option value="">选择工作区</option>
                    {workspaces.map((workspace) => (
                      <option key={workspace.jid} value={workspace.jid}>
                        {workspace.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="space-y-1.5">
                  <Label>权限</Label>
                  <select
                    className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm"
                    value={grantMode}
                    onChange={(event) =>
                      setGrantMode(event.target.value as GrantMode)
                    }
                  >
                    <option value="read">只读</option>
                    <option value="control">查询与控制</option>
                  </select>
                </label>
                <label className="space-y-1.5">
                  <Label>审批</Label>
                  <select
                    className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm"
                    value={grantApproval}
                    onChange={(event) =>
                      setGrantApproval(event.target.value as ApprovalMode)
                    }
                  >
                    <option value="auto">自动执行</option>
                    <option value="confirm">高风险/控制前确认</option>
                    <option value="deny">禁止控制</option>
                  </select>
                </label>
                <div className="md:col-span-4">
                  <Button
                    onClick={() => void saveGrant()}
                    disabled={busy !== null}
                  >
                    保存工作区授权
                  </Button>
                </div>
              </CardContent>
            </Card>
            <div className="space-y-2">
              {status.grants.map((grant) => (
                <div
                  key={grant.id}
                  className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-card p-3 text-sm"
                >
                  <div>
                    <p className="font-medium">
                      {workspaceNames.get(grant.workspace_jid) ??
                        grant.workspace_jid}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      {grant.mode === 'control' ? '查询与控制' : '只读'} ·
                      审批策略：
                      {grant.approval_mode === 'auto'
                        ? '自动'
                        : grant.approval_mode === 'confirm'
                          ? '确认'
                          : '禁止'}
                    </p>
                  </div>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => void deleteGrant(grant)}
                    disabled={busy !== null}
                  >
                    撤销
                  </Button>
                </div>
              ))}
            </div>
          </section>

          <section className="space-y-3">
            <h2 className="text-base font-semibold">最近操作</h2>
            <div className="overflow-hidden rounded-xl border border-border bg-card">
              {status.recentCommands.length === 0 ? (
                <p className="p-5 text-sm text-muted-foreground">
                  暂无操作记录。
                </p>
              ) : (
                status.recentCommands.map((command) => (
                  <div
                    key={command.id}
                    className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3 text-sm last:border-b-0"
                  >
                    <span>
                      {status.devices.find(
                        (device) => device.id === command.device_id,
                      )?.name ?? command.device_id}
                      {' · '}
                      {command.capability}
                      {' · '}
                      {JSON.stringify(command.requested_value)}
                    </span>
                    <span className="text-xs text-muted-foreground">
                      {command.status}
                      {command.error ? ` · ${command.error}` : ''}
                    </span>
                  </div>
                ))
              )}
            </div>
          </section>
        </div>
      </div>

      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent className="max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>添加智能家居连接</DialogTitle>
            <DialogDescription>
              米家可直接扫码登录；其他外部 Provider 使用 MCP，Home Assistant
              可使用长期访问令牌。
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <label className="space-y-1.5">
              <Label>类型</Label>
              <select
                className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm"
                value={kind}
                onChange={(event) => {
                  const next = event.target.value as ProviderKind;
                  setKind(next);
                  setXiaomiLogin(EMPTY_XIAOMI_LOGIN);
                  setName(
                    next === 'mock'
                      ? '模拟设备'
                      : next === 'mcp'
                        ? 'MCP'
                        : next === 'xiaomi'
                          ? '米家'
                          : 'Home Assistant',
                  );
                }}
              >
                <option value="mock">模拟设备（用于验证对话控制）</option>
                <option value="xiaomi">米家（通用 MIoT）</option>
                <option value="mcp">MCP（其他外部 Provider）</option>
                <option value="home_assistant">Home Assistant</option>
              </select>
            </label>
            <label className="space-y-1.5">
              <Label>名称</Label>
              <Input
                value={name}
                onChange={(event) => setName(event.target.value)}
              />
            </label>

            {kind === 'mcp' && (
              <>
                <label className="space-y-1.5">
                  <Label>MCP Server ID</Label>
                  <Input
                    value={serverId}
                    onChange={(event) => setServerId(event.target.value)}
                    placeholder="xiaomi-home"
                  />
                  <p className="text-xs text-muted-foreground">
                    这是「能力库 → MCP」中的用户 MCP ID。
                  </p>
                </label>
                <label className="space-y-1.5">
                  <Label>协议</Label>
                  <select
                    className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm"
                    value={dialect}
                    onChange={(event) => setDialect(event.target.value)}
                  >
                    <option value="xiaomi_home_mcp">xiaomi-home-mcp</option>
                    <option value="generic">通用 home.* MCP</option>
                  </select>
                </label>
              </>
            )}

            {kind === 'home_assistant' && (
              <>
                <label className="space-y-1.5">
                  <Label>Home Assistant 地址</Label>
                  <Input
                    value={baseUrl}
                    onChange={(event) => setBaseUrl(event.target.value)}
                    placeholder="http://localhost:8123"
                  />
                </label>
                <label className="space-y-1.5">
                  <Label>长期访问令牌</Label>
                  <Input
                    type="password"
                    autoComplete="new-password"
                    value={accessToken}
                    onChange={(event) => setAccessToken(event.target.value)}
                  />
                </label>
                <label className="space-y-1.5">
                  <Label>实体域</Label>
                  <Input
                    value={domains}
                    onChange={(event) => setDomains(event.target.value)}
                  />
                </label>
              </>
            )}

            {kind === 'xiaomi' && (
              <XiaomiLoginPanel
                login={xiaomiLogin}
                busy={xiaomiLoginBusy}
                onStart={() => void startXiaomiLogin()}
              />
            )}

            {kind === 'mock' && (
              <p className="rounded-lg bg-muted p-3 text-sm text-muted-foreground">
                会创建测试灯、测试空调和测试开关，用于验证 Dot
                的查询、控制、审批和状态回读。
              </p>
            )}
          </div>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => setDialogOpen(false)}
              disabled={busy !== null}
            >
              取消
            </Button>
            <Button
              onClick={() => void createProvider()}
              disabled={busy !== null}
            >
              {busy === 'create' ? '创建中…' : '创建连接'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={xiaomiReloginOpen}
        onOpenChange={(open) => {
          setXiaomiReloginOpen(open);
          if (!open) setXiaomiReloginProvider(null);
        }}
      >
        <DialogContent className="max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>重新登录米家</DialogTitle>
            <DialogDescription>
              为“{xiaomiReloginProvider?.name ?? '米家'}
              ”更新米家授权。现有设备和工作区授权不会被删除。
            </DialogDescription>
          </DialogHeader>
          <XiaomiLoginPanel
            login={xiaomiLogin}
            busy={xiaomiLoginBusy}
            onStart={() => void startXiaomiLogin()}
          />
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => setXiaomiReloginOpen(false)}
            >
              关闭
            </Button>
            <Button
              onClick={() => {
                setXiaomiReloginOpen(false);
                if (xiaomiReloginProvider)
                  void syncProvider(xiaomiReloginProvider);
              }}
              disabled={xiaomiLogin.status !== 'success' || busy !== null}
            >
              登录成功并同步
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
