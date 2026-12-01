import { useCallback, useMemo, useRef } from 'react';
import {
  useComposerDraft,
  type DraftScope,
} from '../../hooks/useComposerDraft';

type GroupDraft = { text: string; mentions: string[] };
const empty = (): GroupDraft => ({ text: '', mentions: [] });
function parse(value: string): GroupDraft {
  if (!value) return empty();
  try {
    const parsed: unknown = JSON.parse(value);
    if (!parsed || typeof parsed !== 'object') return empty();
    const item = parsed as Record<string, unknown>;
    if (typeof item.text !== 'string' || !Array.isArray(item.mentions))
      return empty();
    return {
      text: item.text,
      mentions: item.mentions
        .filter((id): id is string => typeof id === 'string')
        .slice(0, 2),
    };
  } catch {
    return empty();
  }
}

/** Mention IDs are only those explicitly selected by the user, never inferred from text. */
export function useGroupComposerDraft(scope: DraftScope | null) {
  const stored = useComposerDraft(scope);
  const value = useMemo(() => parse(stored.text), [stored.text]);
  const current = useRef(value);
  current.current = value;
  const update = useCallback(
    (next: GroupDraft) => {
      current.current = next;
      stored.setText(
        next.text || next.mentions.length ? JSON.stringify(next) : '',
      );
    },
    [stored.setText],
  );
  const setDraft = useCallback(
    (text: string) => update({ ...current.current, text }),
    [update],
  );
  const setMentions = useCallback(
    (mentions: string[]) => update({ ...current.current, mentions }),
    [update],
  );
  return {
    draft: value.text,
    mentions: value.mentions,
    setDraft,
    setMentions,
    snapshot: stored.snapshot,
    clearCommitted: stored.clearCommitted,
    beginSubmission: stored.beginSubmission,
    discardPending: stored.discardPending,
    allowRetry: stored.allowRetry,
    pendingNeedsReview: stored.pendingNeedsReview,
    restoredDraft: stored.restoredDraft,
    acknowledgeRestored: stored.acknowledgeRestored,
    pendingSubmission: stored.pendingSubmission,
    isCurrent: stored.isCurrent,
    storageAvailable: stored.storageAvailable,
  };
}
