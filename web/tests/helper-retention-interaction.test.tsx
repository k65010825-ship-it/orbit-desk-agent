// @vitest-environment happy-dom
import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChildThread } from '../src/components/chat/ThreadChildrenPanel';
import type { CollaborationProjection } from '../src/api/collaboration';
import { createLatestProjectionReader } from '../src/features/pocket/latest-projection';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const m = vi.hoisted(() => ({ post: vi.fn(), owner: 'owner' }));
vi.mock('../src/api/collaboration', () => ({
  collaborationApi: { setRetention: m.post },
}));
vi.mock('../src/stores/auth', () => {
  const useAuthStore = Object.assign(
    (select: (state: { user: { id: string } }) => unknown) =>
      select({ user: { id: m.owner } }),
    { getState: () => ({ user: { id: m.owner } }) },
  );
  return { useAuthStore };
});
import { HelperRetentionControls } from '../src/features/pocket/HelperRetentionControls';
const child: ChildThread = {
  thread_id: 'child',
  parent_session_id: 'parent',
  workspace_jid: 'private',
  status: 'completed',
  unread_count: 0,
  last_safe_summary: null,
  revision: 1,
  read_revision: 0,
  helper: {
    version: 1,
    purpose: 'task',
    retention: 'default',
    revision: 0,
    archived: false,
  },
};
const archived: ChildThread = {
  ...child,
  helper: {
    ...child.helper!,
    retention: 'archived',
    revision: 1,
    archived: true,
  },
};
const pending: ChildThread = {
  ...archived,
  helper: { ...archived.helper!, archived: false },
};
const projection = (thread: ChildThread): CollaborationProjection => ({
  capabilities: { foundation: 'opt-in' },
  tree: { threads: [thread] },
});
const hosts: HTMLElement[] = [];
afterEach(() => {
  for (const host of hosts.splice(0)) host.remove();
  vi.clearAllMocks();
  m.owner = 'owner';
});
function setup(read: () => Promise<CollaborationProjection>) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  hosts.push(host);
  let publish!: (thread: ChildThread | null) => void;
  const reader = createLatestProjectionReader({
    read,
    isCurrent: () => m.owner === 'owner',
    publish: (value) => publish(value.tree?.threads[0] ?? null),
    fail: () => publish(null),
  });
  function Harness() {
    const [thread, setThread] = useState<ChildThread | null>(child);
    publish = setThread;
    return (
      thread && (
        <HelperRetentionControls
          jid="web:home"
          parentId="parent"
          thread={thread}
          refreshCollaboration={reader.refresh}
          onUnavailable={() => publish(null)}
        />
      )
    );
  }
  return { host, root: createRoot(host), reader, Harness };
}
const archiveButton = (host: HTMLElement) =>
  [...host.querySelectorAll('button')].find(
    (item) => item.textContent === '归档对话',
  )!;
const keepButton = (host: HTMLElement) =>
  [...host.querySelectorAll('button')].find(
    (item) => item.textContent === '保留对话',
  )!;

describe('Helper retention interaction', () => {
  it('reconciles a lost response and clears success on a newer pending projection', async () => {
    m.post.mockRejectedValueOnce(new Error('lost response'));
    const read = vi
      .fn()
      .mockResolvedValueOnce(projection(archived))
      .mockResolvedValueOnce(projection(pending));
    const { host, root, reader, Harness } = setup(read);
    await act(async () => root.render(<Harness />));
    await act(async () => archiveButton(host).click());
    expect(m.post).toHaveBeenCalledWith(
      'web:home',
      'parent',
      'child',
      'archived',
      0,
    );
    expect(host.textContent).toContain('已归档对话。');
    await act(async () => {
      await reader.refresh();
    });
    expect(host.textContent).not.toContain('已归档对话。');
    expect(host.textContent).not.toContain('已归档');
    await act(async () => root.unmount());
    reader.dispose();
  });
  it('discards a late archive response after newer same-revision pending work', async () => {
    let resolveA!: (value: CollaborationProjection) => void;
    const read = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<CollaborationProjection>((resolve) => {
            resolveA = resolve;
          }),
      )
      .mockResolvedValueOnce(projection(pending));
    m.post.mockResolvedValueOnce({ retention: 'archived', revision: 1 });
    const { host, root, reader, Harness } = setup(read);
    await act(async () => root.render(<Harness />));
    await act(async () => {
      archiveButton(host).click();
      await Promise.resolve();
    });
    await act(async () => {
      await reader.refresh();
    });
    expect(host.textContent).not.toContain('已归档');
    await act(async () => {
      resolveA(projection(archived));
      await Promise.resolve();
    });
    expect(host.textContent).not.toContain('已归档');
    expect(host.textContent).not.toContain('已归档对话。');
    await act(async () => root.unmount());
    reader.dispose();
  });
  it('clears the view when the current projection is revoked', async () => {
    m.post.mockRejectedValueOnce({ status: 404 });
    const { host, root, reader, Harness } = setup(async () => {
      throw { status: 404 };
    });
    await act(async () => root.render(<Harness />));
    await act(async () => archiveButton(host).click());
    expect(host.textContent).not.toContain('已归档对话。');
    expect(host.textContent).not.toContain('归档对话');
    await act(async () => root.unmount());
    reader.dispose();
  });
  it('allows manually archiving an auto-archived helper that became visible for unread results', async () => {
    const autoUnread: ChildThread = {
      ...child,
      unread_count: 1,
      helper: {
        ...child.helper!,
        retention: 'archived',
        revision: 1,
        archived: false,
      },
    };
    const manualArchived: ChildThread = {
      ...autoUnread,
      helper: {
        ...autoUnread.helper!,
        retention: 'archived',
        revision: 2,
        archived: true,
      },
    };
    m.post.mockResolvedValueOnce({ retention: 'archived', revision: 2 });
    const read = vi.fn().mockResolvedValueOnce(projection(manualArchived));
    const { host, root, reader } = setup(read);
    function UnreadHarness() {
      const [thread, setThread] = useState<ChildThread | null>(autoUnread);
      const unreadReader = createLatestProjectionReader({
        read,
        isCurrent: () => m.owner === 'owner',
        publish: (value) => setThread(value.tree?.threads[0] ?? null),
        fail: () => setThread(null),
      });
      return (
        thread && (
          <HelperRetentionControls
            jid="web:home"
            parentId="parent"
            thread={thread}
            refreshCollaboration={unreadReader.refresh}
            onUnavailable={() => setThread(null)}
          />
        )
      );
    }
    await act(async () => root.render(<UnreadHarness />));
    expect(archiveButton(host)).toBeDefined();
    expect(keepButton(host)).toBeDefined();
    await act(async () => archiveButton(host).click());
    expect(m.post).toHaveBeenCalledWith(
      'web:home',
      'parent',
      'child',
      'archived',
      1,
    );
    expect(host.textContent).toContain('已归档对话。');
    expect(host.textContent).toContain('已归档');
    await act(async () => root.unmount());
    reader.dispose();
  });
  it('recovers expectedRevision after background auto-archive 409 conflict', async () => {
    const kept: ChildThread = {
      ...child,
      helper: {
        ...child.helper!,
        retention: 'kept',
        revision: 2,
        archived: false,
      },
    };
    m.post
      .mockRejectedValueOnce({ status: 409 })
      .mockResolvedValueOnce({ retention: 'kept', revision: 2 });
    const read = vi
      .fn()
      .mockResolvedValueOnce(projection(archived))
      .mockResolvedValueOnce(projection(kept));
    const { host, root, reader, Harness } = setup(read);
    await act(async () => root.render(<Harness />));
    await act(async () => keepButton(host).click());
    expect(m.post).toHaveBeenNthCalledWith(
      1,
      'web:home',
      'parent',
      'child',
      'kept',
      0,
    );
    expect(host.textContent).toContain('状态已变化，请检查后重试。');
    expect(host.textContent).toContain('已归档');
    await act(async () => keepButton(host).click());
    expect(m.post).toHaveBeenNthCalledWith(
      2,
      'web:home',
      'parent',
      'child',
      'kept',
      1,
    );
    expect(host.textContent).toContain('已保留对话。');
    expect(host.textContent).toContain('已保留');
    await act(async () => root.unmount());
    reader.dispose();
  });
});
