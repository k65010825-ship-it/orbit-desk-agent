// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { partitionArchivedHelpers } from '../src/components/chat/archive-partition';
import {
  ThreadChildrenPanel,
  type ChildThread,
} from '../src/components/chat/ThreadChildrenPanel';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const child = (id: string, status: string, archived: boolean): ChildThread => ({
  thread_id: id,
  parent_session_id: 'parent',
  workspace_jid: `web:${id}`,
  status,
  unread_count: 1,
  last_safe_summary: null,
  revision: 1,
  read_revision: 0,
  name: `Child ${id}`,
  helper: {
    version: 1,
    purpose: 'task',
    retention: 'archived',
    revision: 2,
    archived,
  },
});
const hosts: HTMLElement[] = [];
afterEach(() => {
  for (const host of hosts.splice(0)) host.remove();
});

describe('archived Helpers', () => {
  it('folds only server-confirmed terminal threads and keeps uncertain work visible', () => {
    const threads = [
      child('a', 'completed', true),
      child('b', 'running', true),
      child('c', 'waiting', true),
      child('d', 'uncertain', true),
      child('e', 'completed', false),
    ];
    const result = partitionArchivedHelpers(threads);
    expect(result.archived.map((t) => t.thread_id)).toEqual(['a']);
    expect(result.visible.map((t) => t.thread_id)).toEqual([
      'b',
      'c',
      'd',
      'e',
    ]);
    expect(
      partitionArchivedHelpers([{ ...threads[0], helper: undefined }]).visible,
    ).toHaveLength(1);
  });
  it('opens archived children and returns new pending work to the main list at the same revision', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    hosts.push(host);
    const root = createRoot(host);
    const onOpen = vi.fn();
    const archived = child('archived', 'completed', true);
    await act(async () =>
      root.render(
        <ThreadChildrenPanel
          threads={[archived]}
          notices={[]}
          onOpen={onOpen}
        />,
      ),
    );
    expect(host.textContent).toContain('已归档（1） · 1 条未读');
    expect(host.textContent).not.toContain('Child archived');
    const toggle = [...host.querySelectorAll('button')].find((item) =>
      item.textContent?.includes('已归档'),
    )!;
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    await act(async () => toggle.click());
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    const open = [...host.querySelectorAll('button')].find((item) =>
      item.textContent?.includes('Child archived'),
    )!;
    await act(async () => open.click());
    expect(onOpen).toHaveBeenCalledWith(archived);
    const pending = {
      ...archived,
      helper: { ...archived.helper!, archived: false },
    };
    await act(async () =>
      root.render(
        <ThreadChildrenPanel
          threads={[pending]}
          notices={[]}
          onOpen={onOpen}
        />,
      ),
    );
    expect(host.textContent).not.toContain('已归档（1）');
    expect(host.textContent).toContain('Child archived');
    expect(
      [...host.querySelectorAll('button')].filter((item) =>
        item.textContent?.includes('Child archived'),
      ),
    ).toHaveLength(1);
    await act(async () => root.unmount());
  });
});
