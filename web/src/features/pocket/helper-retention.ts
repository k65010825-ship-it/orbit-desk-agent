import type { ChildThread } from '../../components/chat/ThreadChildrenPanel';
import type { CollaborationProjection } from '../../api/collaboration';

type Choice = 'kept' | 'archived';
type Client = {
  setRetention: (
    jid: string,
    parent: string,
    child: string,
    choice: Choice,
    revision: number,
  ) => Promise<unknown>;
};

/** A lost response is resolved only by a fresh owner-scoped projection. */
export async function changeHelperRetention(input: {
  client: Client;
  jid: string;
  parentId: string;
  childId: string;
  ownerId: string;
  currentOwner: () => string | undefined;
  choice: Choice;
  revision: number;
  refresh: () => Promise<CollaborationProjection | null>;
}): Promise<{ thread: ChildThread; confirmed: boolean }> {
  if (input.currentOwner() !== input.ownerId) throw new Error('Owner changed');
  try {
    await input.client.setRetention(
      input.jid,
      input.parentId,
      input.childId,
      input.choice,
      input.revision,
    );
  } catch {
    // The request may have committed even when its response was lost.
  }
  if (input.currentOwner() !== input.ownerId) throw new Error('Owner changed');
  const projection = await input.refresh();
  if (input.currentOwner() !== input.ownerId) throw new Error('Owner changed');
  if (!projection) throw new Error('Projection unavailable');
  const thread =
    projection.capabilities.foundation === 'disabled'
      ? undefined
      : projection.tree?.threads.find(
          (item) =>
            item.thread_id === input.childId &&
            item.parent_session_id === input.parentId,
        );
  if (!thread?.helper || thread.helper.version !== 1)
    throw new Error('Helper unavailable');
  return {
    thread,
    confirmed:
      thread.helper.retention === input.choice &&
      (input.choice !== 'archived' || thread.helper.archived),
  };
}
