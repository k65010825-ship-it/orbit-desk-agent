import { useCallback, useEffect, useRef, useState } from 'react';
import {
  collaborationApi,
  type CollaborationProjection,
} from '../../api/collaboration';
import { wsManager } from '../../api/ws';
import { useAuthStore } from '../../stores/auth';
import { createLatestProjectionReader } from './latest-projection';
import {
  durableReadinessKey,
  observeDurableReadiness,
} from './durable-readiness';

/** WebSocket events only invalidate the view; HTTP is the authority. */
export function useCollaboration(jid: string, sessionId: string | null) {
  const owner = useAuthStore((state) => state.user?.id);
  const key = `${owner ?? ''}:${jid}:${sessionId ?? ''}`;
  const [snapshot, setSnapshot] = useState<{
    key: string;
    value: CollaborationProjection;
  } | null>(null);
  const readerRef = useRef<{
    key: string;
    refresh: () => Promise<CollaborationProjection | null>;
  } | null>(null);
  const refresh = useCallback(
    () =>
      readerRef.current?.key === key
        ? readerRef.current.refresh()
        : Promise.resolve(null),
    [key],
  );
  useEffect(() => {
    if (!owner || !sessionId) return;
    let enabled = false;
    let ready = false;
    let attempted = false;
    let denied = false;
    let timer: ReturnType<typeof setInterval> | undefined;
    const reader = createLatestProjectionReader({
      read: () => collaborationApi.read(jid, sessionId),
      isCurrent: () => ready && useAuthStore.getState().user?.id === owner,
      publish: (value) => {
        enabled = value.capabilities.foundation !== 'disabled';
        setSnapshot({ key, value });
        if (enabled && !timer)
          timer = setInterval(() => void reader.refresh(), 5000);
        if (!enabled && timer) {
          clearInterval(timer);
          timer = undefined;
        }
      },
      fail: (error) => {
        // A failed authority check must never leave old private content visible.
        setSnapshot(null);
        const status = (error as { status?: number }).status;
        if (status === 403 || status === 404) {
          denied = true;
          enabled = false;
          if (timer) clearInterval(timer);
          timer = undefined;
        }
      },
    });
    const guardedRefresh = () => {
      if (!ready || denied) return Promise.resolve(null);
      attempted = true;
      return reader.refresh();
    };
    readerRef.current = { key, refresh: guardedRefresh };
    const offReadiness = observeDurableReadiness(
      durableReadinessKey(owner, jid, sessionId),
      (next) => {
        if (ready === next) return;
        ready = next;
        if (!ready) {
          reader.invalidate();
          setSnapshot(null);
          enabled = false;
          if (timer) clearInterval(timer);
          timer = undefined;
          if (!denied) attempted = false;
        } else if (!attempted && !denied) {
          void guardedRefresh();
        }
      },
    );
    const onChange = () => {
      if (enabled) void reader.refresh();
    };
    const connected = wsManager.on('connected', () => {
      if (!ready && !denied) attempted = false;
      void guardedRefresh();
    });
    const message = wsManager.on(
      'new_message',
      (data: { chatJid?: string }) => {
        if (data.chatJid === jid) onChange();
      },
    );
    const status = wsManager.on(
      'agent_status',
      (data: { chatJid?: string }) => {
        if (data.chatJid === jid) onChange();
      },
    );
    const event = wsManager.on(
      'collaboration_update',
      (data: { rootSessionId?: string }) => {
        if (data.rootSessionId === sessionId) onChange();
      },
    );
    return () => {
      offReadiness();
      reader.dispose();
      if (readerRef.current?.key === key) readerRef.current = null;
      if (timer) clearInterval(timer);
      connected();
      message();
      status();
      event();
    };
  }, [jid, sessionId, owner, key]);
  return { value: snapshot?.key === key ? snapshot.value : null, refresh };
}
