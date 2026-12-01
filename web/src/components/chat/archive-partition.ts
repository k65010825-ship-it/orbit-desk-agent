import type { ChildThread } from './ThreadChildrenPanel';

/** Never infer archival from the stored retention intent alone. */
export function partitionArchivedHelpers(threads: readonly ChildThread[]) {
  const visible: ChildThread[] = [];
  const archived: ChildThread[] = [];
  for (const thread of threads) {
    if (
      thread.helper?.version === 1 &&
      thread.helper.archived &&
      ['completed', 'failed', 'cancelled'].includes(thread.status)
    )
      archived.push(thread);
    else visible.push(thread);
  }
  return { visible, archived };
}
