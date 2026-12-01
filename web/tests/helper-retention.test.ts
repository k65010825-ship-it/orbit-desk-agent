import { describe, expect, it, vi } from 'vitest';
import { changeHelperRetention } from '../src/features/pocket/helper-retention';
import type { ChildThread } from '../src/components/chat/ThreadChildrenPanel';

const child: ChildThread = {
  thread_id: 'child',
  parent_session_id: 'parent',
  workspace_jid: 'private',
  status: 'completed',
  unread_count: 0,
  last_safe_summary: null,
  revision: 4,
  read_revision: 0,
  helper: {
    version: 1,
    purpose: 'task',
    retention: 'default',
    revision: 0,
    archived: false,
  },
};
const projection = (thread: ChildThread = child) => ({
  capabilities: { foundation: 'opt-in' },
  tree: { threads: [thread] },
});
const base = {
  jid: 'web:home',
  parentId: 'parent',
  childId: 'child',
  ownerId: 'owner',
  currentOwner: () => 'owner',
  choice: 'kept' as const,
  revision: 0,
};

describe('Helper retention client', () => {
  it('resolves a lost write response only from a fresh authorized projection', async () => {
    const kept: ChildThread = {
      ...child,
      helper: { ...child.helper!, retention: 'kept', revision: 1 },
    };
    const client = {
      setRetention: vi.fn().mockRejectedValue(new Error('lost')),
      read: vi.fn().mockResolvedValue(projection(kept)),
    };
    expect(
      await changeHelperRetention({ ...base, client, refresh: client.read }),
    ).toEqual({
      thread: kept,
      confirmed: true,
    });
    expect(client.setRetention).toHaveBeenCalledWith(
      'web:home',
      'parent',
      'child',
      'kept',
      0,
    );
    expect(client.read).toHaveBeenCalledOnce();
  });
  it('does not report success when a stale write conflicts or the re-read fails', async () => {
    const client = {
      setRetention: vi.fn().mockRejectedValue({ status: 409 }),
      read: vi.fn().mockResolvedValue(projection()),
    };
    expect(
      (await changeHelperRetention({ ...base, client, refresh: client.read }))
        .confirmed,
    ).toBe(false);
    client.read.mockRejectedValueOnce({ status: 404 });
    await expect(
      changeHelperRetention({ ...base, client, refresh: client.read }),
    ).rejects.toEqual({
      status: 404,
    });
  });
  it('does not report archival while a prior archived marker is made visible by pending work', async () => {
    const pending: ChildThread = {
      ...child,
      helper: {
        ...child.helper!,
        retention: 'archived',
        revision: 2,
        archived: false,
      },
    };
    const client = {
      setRetention: vi.fn().mockRejectedValue({ status: 409 }),
      read: vi.fn().mockResolvedValue(projection(pending)),
    };
    expect(
      (
        await changeHelperRetention({
          ...base,
          client,
          refresh: client.read,
          choice: 'archived',
          revision: 2,
        })
      ).confirmed,
    ).toBe(false);
  });
  it('refuses a changed owner and a projection for a different child', async () => {
    let owner = 'owner';
    const client = {
      setRetention: vi.fn().mockImplementation(async () => {
        owner = 'other';
      }),
      read: vi.fn().mockResolvedValue(projection()),
    };
    await expect(
      changeHelperRetention({
        ...base,
        client,
        refresh: client.read,
        currentOwner: () => owner,
      }),
    ).rejects.toThrow('Owner changed');
    expect(client.read).not.toHaveBeenCalled();
    owner = 'owner';
    client.setRetention.mockResolvedValueOnce(undefined);
    client.read.mockResolvedValueOnce(
      projection({ ...child, thread_id: 'other' }),
    );
    await expect(
      changeHelperRetention({
        ...base,
        client,
        refresh: client.read,
        currentOwner: () => owner,
      }),
    ).rejects.toThrow('Helper unavailable');
  });
});
