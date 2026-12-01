// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { DurableSnapshot } from '../web/src/features/pocket/useDurableControl';

const mocks = vi.hoisted(() => ({ owner: 'alice', post: vi.fn() }));
vi.mock('../web/src/api/client', () => ({ api: { post: mocks.post } }));
vi.mock('../web/src/stores/auth', () => {
  const useAuthStore = Object.assign(
    (selector: (state: { user: { id: string } }) => unknown) =>
      selector({ user: { id: mocks.owner } }),
    { getState: () => ({ user: { id: mocks.owner } }) },
  );
  return { useAuthStore };
});
const { DurableQueue } =
  await import('../web/src/features/pocket/DurableQueue');
const receipts = await import('../web/src/utils/session-control-receipts');
const operation = {
  requestId: 'original-control-id',
  command: {
    action: 'abort' as const,
    taskId: 42,
    expectedQueueDigest: 'a'.repeat(64),
  },
};
const snapshot = {
  executionState: 'failed',
  live: { busy: false, taskId: null, queue: [], queueDigest: 'b'.repeat(64) },
} as unknown as DurableSnapshot;
let root: Root;
let host: HTMLDivElement;
const refresh = vi.fn();
beforeEach(() => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  sessionStorage.clear();
  mocks.owner = 'alice';
  mocks.post.mockReset();
  refresh.mockReset();
  refresh.mockResolvedValue(undefined);
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});
function render(value: DurableSnapshot | null = snapshot) {
  act(() =>
    root.render(
      createElement(DurableQueue, {
        jid: 'web:project',
        sessionId: 'session',
        snapshot: value,
        refresh,
      }),
    ),
  );
  return host.querySelector('button')!;
}

test('a lost abort acknowledgement can be checked after the execution has failed', async () => {
  receipts.saveSessionControl('alice', 'session', operation);
  const button = render();
  expect(button.textContent).toContain('使用原回执核对队列操作');
  expect(button.disabled).toBe(false);
  mocks.post.mockRejectedValueOnce(new Error('unauthorized'));
  await act(async () => {
    button.click();
  });
  expect(mocks.post).toHaveBeenCalledWith(
    '/api/groups/web%3Aproject/sessions/session/controls',
    operation,
  );
  expect(receipts.readSessionControl('alice', 'session')).toEqual(operation);
  expect(host.textContent).toContain('未确认操作结果');
  mocks.post.mockResolvedValueOnce({ control: { state: 'applied' } });
  await act(async () => {
    button.click();
  });
  expect(mocks.post.mock.calls[1][1]).toEqual(operation);
  expect(receipts.readSessionControl('alice', 'session')).toBeNull();
  expect(refresh).toHaveBeenCalledOnce();
});

test('receipt replay waits for a snapshot and checks the current account', async () => {
  receipts.saveSessionControl('alice', 'session', operation);
  expect(render(null).disabled).toBe(true);
  const button = render();
  mocks.owner = 'bob';
  await act(async () => {
    button.click();
  });
  expect(mocks.post).not.toHaveBeenCalled();
  expect(receipts.readSessionControl('alice', 'session')).toEqual(operation);
});

test('a lost response keeps the original abort identity when the view settles', async () => {
  const running = {
    executionState: 'active',
    live: { busy: true, taskId: 42, queue: [], queueDigest: 'a'.repeat(64) },
  } as unknown as DurableSnapshot;
  const abort = render(running);
  mocks.post.mockRejectedValueOnce(new Error('response lost'));
  await act(async () => {
    abort.click();
  });
  const original = receipts.readSessionControl('alice', 'session');
  expect(original?.command).toEqual(operation.command);
  expect(original?.requestId).toBeTruthy();
  const retry = render(snapshot);
  expect(retry.disabled).toBe(false);
  mocks.post.mockResolvedValueOnce({ control: { state: 'rejected' } });
  await act(async () => {
    retry.click();
  });
  expect(mocks.post.mock.calls[1][1]).toEqual(original);
  expect(receipts.readSessionControl('alice', 'session')).toBeNull();
  expect(host.textContent).toContain('队列已变化');
});
