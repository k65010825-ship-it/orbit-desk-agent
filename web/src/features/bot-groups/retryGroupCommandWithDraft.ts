import type { DraftSnapshot } from '../../hooks/useComposerDraft';

/** Retry the existing command; journal only a message matching this editor. */
export async function retryGroupCommandWithDraft<T>({
  pendingMessage,
  matchesDraft,
  snapshot,
  beginSubmission,
  retry,
  isCurrent,
  clearCommitted,
}: {
  pendingMessage: boolean;
  matchesDraft: boolean;
  snapshot: () => DraftSnapshot;
  beginSubmission: (draft: DraftSnapshot) => boolean;
  retry: () => Promise<T | null>;
  isCurrent: (draft: DraftSnapshot) => boolean;
  clearCommitted: (draft: DraftSnapshot) => void;
}): Promise<T | null> {
  const submitted = pendingMessage && matchesDraft ? snapshot() : null;
  if (submitted && !beginSubmission(submitted)) return null;
  const reply = await retry();
  if (reply && submitted && isCurrent(submitted)) clearCommitted(submitted);
  return reply;
}
