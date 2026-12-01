import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { APP_BASE } from '../utils/url';

declare const __OPENDOT_DEV_BACKEND_ID__: string | undefined;

export type DraftScope = {
  accountId: string;
  kind: 'direct' | 'group' | 'child';
  conversationId: string;
  server: string;
};
export type DraftSnapshot = {
  key: string | null;
  token: string | null;
  text: string;
};

export function draftKey(scope: DraftScope | null): string | null {
  if (!scope || !scope.accountId || !scope.conversationId || !scope.server)
    return null;
  return (
    'opendot:composer-draft:v1:' +
    JSON.stringify([
      scope.server,
      scope.accountId,
      scope.kind,
      scope.conversationId,
    ])
  );
}
export function browserServerIdentity(): string {
  if (typeof window === 'undefined') return '';
  // Electron's renderer URL may proxy to a different server than its preload
  // configuration; until that mapping is authoritative, do not persist.
  if ('miniclawDesktop' in window) return '';
  if (import.meta.env.DEV) {
    return typeof __OPENDOT_DEV_BACKEND_ID__ === 'string' &&
      __OPENDOT_DEV_BACKEND_ID__
      ? JSON.stringify([__OPENDOT_DEV_BACKEND_ID__, APP_BASE])
      : '';
  }
  return window.location.origin + APP_BASE;
}
function markerKey(key: string) {
  return key + ':pending';
}
function readPending(key: string | null): string | null {
  if (!key) return null;
  try {
    return window.localStorage.getItem(markerKey(key));
  } catch {
    return null;
  }
}
function read(key: string | null): string {
  if (!key) return '';
  try {
    return window.localStorage.getItem(key) ?? '';
  } catch {
    return '';
  }
}
function write(key: string | null, text: string): boolean {
  if (!key) return false;
  try {
    if (text) window.localStorage.setItem(key, text);
    else window.localStorage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

/** Synchronous writes preserve the latest keystroke through pagehide/unmount. */
export function useComposerDraft(scope: DraftScope | null) {
  const key = useMemo(
    () => draftKey(scope),
    [scope?.server, scope?.accountId, scope?.kind, scope?.conversationId],
  );
  // Even without a trusted persistent server identity, isolate in-memory
  // editors by account and conversation instead of sharing a null key.
  const token = useMemo(
    () =>
      scope && scope.accountId && scope.conversationId
        ? JSON.stringify([
            scope.server,
            scope.accountId,
            scope.kind,
            scope.conversationId,
          ])
        : null,
    [scope?.server, scope?.accountId, scope?.kind, scope?.conversationId],
  );
  const [state, setState] = useState(() => ({ key, token, text: read(key) }));
  const [restored, setRestored] = useState(() => ({
    token,
    visible: !!read(key),
  }));
  const [storageAvailable, setStorageAvailable] = useState(true);
  const [pending, setPending] = useState(() => {
    const text = readPending(key);
    return { key, text, needsReview: text !== null, degraded: false };
  });
  const activeToken = useRef(token);
  activeToken.current = token;
  const ownedSubmission = useRef<DraftSnapshot | null>(null);
  const current = useRef(state);
  current.current = state;
  useLayoutEffect(() => {
    if (current.current.token !== token) {
      const next = { key, token, text: read(key) };
      current.current = next;
      setState(next);
      setStorageAvailable(true);
      setRestored({ token, visible: !!next.text });
    }
    ownedSubmission.current = null;
    const recovered = readPending(key);
    setPending({
      key,
      text: recovered,
      needsReview: recovered !== null,
      degraded: false,
    });
  }, [key, token]);
  const text = state.token === token ? state.text : '';
  const setText = useCallback(
    (value: string) => {
      const next = { key, token, text: value };
      current.current = next;
      setState(next);
      setStorageAvailable(write(key, value));
    },
    [key, token],
  );
  const snapshot = useCallback(
    (): DraftSnapshot => ({
      key,
      token,
      text: current.current.token === token ? current.current.text : '',
    }),
    [key, token],
  );
  // Prefer a durable journal. Storage failures degrade to a visible warning;
  // a restored local draft is always identified as needing user verification.
  const beginSubmission = useCallback(
    (sent: DraftSnapshot): boolean => {
      if (!sent.key) return true;
      if (pending.key === sent.key && pending.needsReview && !pending.degraded)
        return false;
      try {
        const existing = window.localStorage.getItem(markerKey(sent.key));
        const owned = ownedSubmission.current;
        if (
          existing !== null &&
          (existing !== sent.text ||
            owned?.key !== sent.key ||
            owned.text !== sent.text)
        ) {
          if (activeToken.current === sent.token)
            setPending({
              key: sent.key,
              text: existing,
              needsReview: true,
              degraded: false,
            });
          return false;
        }
        if (sent.text) window.localStorage.setItem(sent.key, sent.text);
        else window.localStorage.removeItem(sent.key);
        window.localStorage.setItem(markerKey(sent.key), sent.text);
        ownedSubmission.current = sent;
        if (activeToken.current === sent.token)
          setPending({
            key: sent.key,
            text: sent.text,
            needsReview: false,
            degraded: false,
          });
        return true;
      } catch {
        ownedSubmission.current = null;
        if (activeToken.current === sent.token) {
          setStorageAvailable(false);
          setPending({
            key: sent.key,
            text: sent.text,
            needsReview: false,
            degraded: true,
          });
        }
        return true;
      }
    },
    [pending],
  );
  const clearCommitted = useCallback((sent: DraftSnapshot) => {
    let cleaned = true;
    let remaining: string | null = null;
    if (sent.key) {
      try {
        if (window.localStorage.getItem(sent.key) === sent.text)
          window.localStorage.removeItem(sent.key);
        if (window.localStorage.getItem(markerKey(sent.key)) === sent.text)
          window.localStorage.removeItem(markerKey(sent.key));
        remaining = window.localStorage.getItem(markerKey(sent.key));
      } catch {
        cleaned = false;
        remaining = sent.text;
      }
    }
    const journaled =
      ownedSubmission.current?.key === sent.key &&
      ownedSubmission.current.text === sent.text;
    if (journaled) ownedSubmission.current = null;
    if (activeToken.current === sent.token) {
      setStorageAvailable(cleaned);
      setPending({
        key: sent.key,
        text: remaining,
        needsReview: (!cleaned && journaled) || (cleaned && remaining !== null),
        degraded: !cleaned && !journaled,
      });
      if (cleaned) setRestored({ token: sent.token, visible: false });
    }
    if (
      current.current.token === sent.token &&
      current.current.text === sent.text
    ) {
      const next = { key: sent.key, token: sent.token, text: '' };
      current.current = next;
      setState(next);
    }
  }, []);
  const discardPending = useCallback(() => {
    if (!key) return;
    const recorded =
      readPending(key) ?? (pending.key === key ? pending.text : null);
    if (recorded === null) return;
    try {
      if (window.localStorage.getItem(key) === recorded)
        window.localStorage.removeItem(key);
      window.localStorage.removeItem(markerKey(key));
      setPending({ key, text: null, needsReview: false, degraded: false });
      setRestored({ token, visible: false });
      ownedSubmission.current = null;
      setStorageAvailable(true);
      if (
        current.current.token === token &&
        current.current.text === recorded
      ) {
        const next = { key, token, text: '' };
        current.current = next;
        setState(next);
      }
    } catch {
      setStorageAvailable(false);
    }
  }, [key, token, pending]);
  const allowRetry = useCallback(() => {
    if (pending.key !== key || pending.text === null) return;
    ownedSubmission.current = { key, token, text: pending.text };
    setPending({ ...pending, needsReview: false });
  }, [key, token, pending]);
  const isCurrent = useCallback(
    (sent: DraftSnapshot) => activeToken.current === sent.token,
    [],
  );
  return {
    text,
    setText,
    snapshot,
    beginSubmission,
    clearCommitted,
    discardPending,
    allowRetry,
    pendingSubmission: pending.key === key && pending.text !== null,
    pendingNeedsReview:
      pending.key === key && pending.needsReview && !pending.degraded,
    restoredDraft: restored.token === token && restored.visible,
    acknowledgeRestored: () => setRestored({ token, visible: false }),
    isCurrent,
    storageAvailable,
  };
}
