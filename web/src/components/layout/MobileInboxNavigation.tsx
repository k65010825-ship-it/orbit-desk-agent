import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../../api/client';
import { wsManager } from '../../api/ws';
import { useAuthStore } from '../../stores/auth';
import { useAgentProfilesStore } from '../../stores/agent-profiles';
import {
  MobileInbox,
  type MobileInboxRow,
} from '../../features/mobile-inbox/MobileInbox';
import { useQuickBot } from '../agents/QuickBotDialog';
import { BotIdentityAvatar } from '../common/BotIdentityAvatar';
import { profileIdentity } from '../common/bot-avatar/product-state';

type Source = { kind: 'direct' | 'group'; id: string };
type GroupRow = { id: string; name: string };

/** Only projects owner-scoped profiles and the server's current authorized group list. */
export function MobileInboxNavigation({ hidden }: { hidden: boolean }) {
  const owner = useAuthStore((s) => s.user?.id);
  const profiles = useAgentProfilesStore((s) => s.profiles);
  const profileLoading = useAgentProfilesStore((s) => s.loading);
  const profileError = useAgentProfilesStore((s) => s.profilesError);
  const loadProfiles = useAgentProfilesStore((s) => s.loadProfiles);
  const navigation = useQuickBot();
  const navigate = useNavigate();
  const generation = useRef(0);
  const [selected, setSelected] = useState<Source | null>(null);
  const [state, setState] = useState<{
    owner?: string;
    groups: GroupRow[];
    loading: boolean;
    error: string | null;
  }>({ groups: [], loading: true, error: null });
  const refresh = useCallback(async () => {
    const ticket = ++generation.current;
    if (!owner) return;
    setState({ owner, groups: [], loading: true, error: null });
    try {
      const result = await api.get<{ groups: GroupRow[] }>('/api/bot-groups');
      if (
        generation.current !== ticket ||
        useAuthStore.getState().user?.id !== owner
      )
        return;
      setState({ owner, groups: result.groups, loading: false, error: null });
    } catch {
      if (
        generation.current !== ticket ||
        useAuthStore.getState().user?.id !== owner
      )
        return;
      setState({
        owner,
        groups: [],
        loading: false,
        error: '无法加载群聊，请重试。',
      });
    }
  }, [owner]);
  useEffect(() => {
    void refresh();
    const invalidate = () => {
      generation.current++;
      setState({
        owner,
        groups: [],
        loading: false,
        error: '连接已断开，请重试。',
      });
    };
    const stops = [
      wsManager.on('connected', refresh),
      wsManager.on('disconnected', invalidate),
      wsManager.on('bot_group_update', refresh),
      wsManager.on('bot_group_access_revoked', refresh),
    ];
    return () => {
      generation.current++;
      stops.forEach((stop) => stop());
    };
  }, [owner, refresh]);
  const rows: MobileInboxRow<Source>[] = [
    ...profiles
      .filter((p) => p.owner_user_id === owner && p.status === 'active')
      .map((p) => ({
        kind: 'direct' as const,
        id: p.id,
        title: p.name,
        unreadCount: null,
        source: { kind: 'direct' as const, id: p.id },
        avatar: <BotIdentityAvatar bot={profileIdentity(p)} size="sm" />,
      })),
    ...(state.owner === owner ? state.groups : []).map((g) => ({
      kind: 'group' as const,
      id: g.id,
      title: g.name,
      unreadCount: null,
      source: { kind: 'group' as const, id: g.id },
    })),
  ];
  return (
    <MobileInbox
      rows={rows}
      selected={selected}
      hidden={hidden}
      loading={profileLoading || state.owner !== owner || state.loading}
      error={profileError || (state.owner === owner ? state.error : null)}
      onRetry={() => {
        void loadProfiles();
        void refresh();
      }}
      onCreate={() => navigation?.show()}
      onSelect={(row) => {
        setSelected(row.source);
        navigate(
          row.source.kind === 'group'
            ? `/bot-groups/${encodeURIComponent(row.source.id)}`
            : `/bots?profile=${encodeURIComponent(row.source.id)}`,
        );
      }}
    />
  );
}
