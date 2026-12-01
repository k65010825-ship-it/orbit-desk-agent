// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const apiMocks = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  put: vi.fn(),
}));

vi.mock('../src/api/client', () => ({
  api: {
    get: apiMocks.get,
    post: apiMocks.post,
    put: apiMocks.put,
  },
}));

vi.mock('../src/utils/url', () => ({
  withBasePath: (value: string) => value,
}));

import { StructuredResult } from '../src/components/goals/StructuredResult';
import { ImportantNotifications } from '../src/components/goals/ImportantNotifications';

const hosts: HTMLElement[] = [];

function mount(node: React.ReactNode) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  hosts.push(host);
  const root = createRoot(host);
  return { host, root, render: () => act(async () => root.render(node)) };
}

afterEach(() => {
  for (const host of hosts.splice(0)) host.remove();
  vi.clearAllMocks();
});

describe('StructuredResult and ImportantNotifications UI safety', () => {
  it('renders structured result components as inert data with zero HTML/JS execution', async () => {
    const artifactId = '11111111-1111-4111-8111-111111111111';
    const attachmentId = '22222222-2222-4222-8222-222222222222';
    apiMocks.get.mockResolvedValueOnce({
      sourceText: 'raw source',
      result: {
        revision: 1,
        latestRevision: 1,
        document: {
          version: 1,
          title: '<script>window.__xss=1</script>Result Title',
          audience: 'private',
          components: [
            {
              type: 'text',
              text: '<img src=x onerror=alert(1)><script>alert(2)</script>',
            },
            {
              type: 'table',
              columns: ['Item', 'Score'],
              rows: [['<b onclick=alert(3)>Alpha</b>', '99']],
            },
            {
              type: 'chart',
              title: 'Metrics',
              labels: ['Q1'],
              series: [{ name: 'Count', values: [5] }],
            },
            {
              type: 'reference',
              label: 'Ref',
              excerpt: 'Safe excerpt',
              artifactId: attachmentId,
            },
            {
              type: 'attachment',
              label: 'Download CSV',
              artifactId: attachmentId,
            },
          ],
        },
      },
    });

    const { host, root, render } = mount(
      <StructuredResult artifactId={artifactId} />,
    );
    await render();
    const viewButton = [...host.querySelectorAll('button')].find(
      (b) => b.textContent === '查看成果',
    )!;
    await act(async () => viewButton.click());

    expect(
      host.querySelectorAll('script, img, [onerror], [onclick]'),
    ).toHaveLength(0);
    expect((globalThis as { __xss?: unknown }).__xss).toBeUndefined();
    expect(host.innerHTML).toContain('&lt;script&gt;');
    expect(host.innerHTML).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(host.textContent).toContain('<img src=x onerror=alert(1)>');
    expect(host.textContent).toContain('Alpha');
    expect(host.querySelectorAll('svg')).toHaveLength(1);
    const links = [...host.querySelectorAll('a')].map((a) =>
      a.getAttribute('href'),
    );
    expect(links).toEqual([
      `/api/results/${artifactId}/attachments/${attachmentId}?revision=1`,
      `/api/results/${artifactId}/attachments/${attachmentId}?revision=1`,
    ]);
    await act(async () => root.unmount());
  });

  it('displays server notifications and invokes seen and task/dot mute controls', async () => {
    const baseInbox = {
      notifications: [
        {
          id: 'goal:g1:completed:2',
          kind: 'goal_completed',
          task_id: 'task-1',
          dot_id: 'dot-1',
          created_at: '2026-11-16T00:00:00.000Z',
          seen_at: null,
          source_goal_id: 'g1',
          source_session_id: null,
          goal_title: 'Daily brief',
          task_title: 'Brief task',
          dot_name: 'Planner',
          workspace_folder: 'alice',
        },
      ],
      mutes: [{ scope_kind: 'dot', scope_id: 'dot-muted' }],
    };
    apiMocks.get.mockResolvedValue(baseInbox);
    apiMocks.post.mockResolvedValue({ ok: true });
    apiMocks.put.mockResolvedValue({ ok: true });

    const { host, root, render } = mount(
      <MemoryRouter>
        <ImportantNotifications />
      </MemoryRouter>,
    );
    await render();

    expect(host.textContent).toContain('目标已完成');
    expect(host.textContent).toContain('Daily brief');
    expect(host.textContent).toContain('Planner');

    const seenBtn = [...host.querySelectorAll('button')].find(
      (b) => b.textContent === '标记已读',
    )!;
    await act(async () => seenBtn.click());
    expect(apiMocks.post).toHaveBeenCalledWith(
      '/api/important-notifications/goal%3Ag1%3Acompleted%3A2/seen',
    );

    const muteDotBtn = [...host.querySelectorAll('button')].find(
      (b) => b.textContent === '静音此 Dot',
    )!;
    await act(async () => muteDotBtn.click());
    expect(apiMocks.put).toHaveBeenCalledWith(
      '/api/important-notifications/mutes/dot/dot-1',
      { muted: true },
    );

    const unmuteBtn = [...host.querySelectorAll('button')].find(
      (b) => b.textContent === '取消静音',
    )!;
    await act(async () => unmuteBtn.click());
    expect(apiMocks.put).toHaveBeenCalledWith(
      '/api/important-notifications/mutes/dot/dot-muted',
      { muted: false },
    );

    await act(async () => root.unmount());
  });
});
