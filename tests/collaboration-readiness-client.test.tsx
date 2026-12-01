// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
const m = vi.hoisted(() => ({
  owner: 'alice',
  get: vi.fn(),
  handlers: new Map<string, Set<(event: any) => void>>(),
}));
vi.mock('../web/src/api/client', () => ({ api: { get: m.get } }));
vi.mock('../web/src/stores/auth', () => {
  const useAuthStore = Object.assign(
    (select: (s: any) => unknown) => select({ user: { id: m.owner } }),
    { getState: () => ({ user: { id: m.owner } }) },
  );
  return { useAuthStore };
});
vi.mock('../web/src/api/ws', () => ({
  wsManager: {
    isConnected: () => true,
    on: (name: string, fn: (event: any) => void) => {
      const listeners = m.handlers.get(name) ?? new Set();
      m.handlers.set(name, listeners);
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  },
}));
vi.mock('../web/src/features/pocket/notifications', () => ({
  notifyPocketIfHidden: vi.fn(),
}));
const { useCollaboration } =
  await import('../web/src/features/pocket/useCollaboration');
const { useDurableControl } =
  await import('../web/src/features/pocket/useDurableControl');
let current: ReturnType<typeof useCollaboration>;
let runtime: ReturnType<typeof useDurableControl>;
function View({ session }: { session: string }) {
  current = useCollaboration('web:project', session);
  runtime = useDurableControl('web:project', session, true);
  return null;
}
let root: Root, host: HTMLDivElement;
let resolveRuntime: (value: any) => void;
const ready = (session = 'session') => ({
  epoch: 'epoch',
  revision: 1,
  runtime: { session_id: session, revision: 1, state: 'ready' },
  executionState: 'idle',
  goal: null,
  approvals: [],
  live: {
    busy: false,
    taskId: null,
    queue: [],
    queueDigest: '',
    partialText: '',
    retrying: false,
    tools: [],
  },
});
const value = (foundation: string) => ({
  capabilities: { foundation },
  tree: null,
});
beforeEach(() => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  m.owner = 'alice';
  m.get.mockReset();
  m.handlers.clear();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});
async function mount() {
  await act(async () => {
    root.render(createElement(View, { session: 'session' }));
  });
}
for (const foundation of ['disabled', 'opt-in'])
  test(
    'waits for the existing runtime snapshot with ' +
      foundation +
      ' collaboration',
    async () => {
      m.get.mockImplementation((url: string) =>
        url.endsWith('/runtime')
          ? new Promise((resolve) => {
              resolveRuntime = resolve;
            })
          : Promise.resolve(value(foundation)),
      );
      await mount();
      expect(m.get.mock.calls.map(([url]) => url)).toEqual([
        '/api/groups/web%3Aproject/sessions/session/runtime',
      ]);
      expect(current.value).toBeNull();
      await act(async () => {
        resolveRuntime(ready());
      });
      expect(m.get.mock.calls.map(([url]) => url)).toEqual([
        '/api/groups/web%3Aproject/sessions/session/runtime',
        '/api/groups/web%3Aproject/sessions/session/collaboration',
      ]);
      expect(current.value).toEqual(value(foundation));
    },
  );
for (const status of [403, 404])
  test(
    'a real ' +
      status +
      ' clears content and later runtime refreshes do not silently retry',
    async () => {
      let collabCalls = 0;
      m.get.mockImplementation((url: string) =>
        url.endsWith('/runtime')
          ? Promise.resolve(ready())
          : ++collabCalls === 1
            ? Promise.resolve(value('opt-in'))
            : Promise.reject({ status }),
      );
      await mount();
      expect(current.value).toEqual(value('opt-in'));
      await act(async () => {
        await current.refresh();
      });
      expect(current.value).toBeNull();
      expect(collabCalls).toBe(2);
      await act(async () => {
        await runtime.refresh();
      });
      expect(collabCalls).toBe(2);
      await act(async () => {
        await current.refresh();
        for (const fn of m.handlers.get('connected') ?? []) fn({});
      });
      expect(collabCalls).toBe(2);
    },
  );
test('a stale snapshot for another owner or session cannot unlock collaboration', async () => {
  m.get.mockImplementation((url: string) =>
    url.endsWith('/runtime')
      ? new Promise((resolve) => {
          resolveRuntime = resolve;
        })
      : Promise.resolve(value('opt-in')),
  );
  await mount();
  m.owner = 'bob';
  await act(async () => {
    resolveRuntime(ready());
  });
  expect(
    m.get.mock.calls.filter(([url]) => url.endsWith('/collaboration')),
  ).toHaveLength(0);
});

test('a late old-session snapshot cannot unlock the new session', async () => {
  const resolvers = new Map<string, (value: any) => void>();
  m.get.mockImplementation((url: string) =>
    url.endsWith('/runtime')
      ? new Promise((resolve) =>
          resolvers.set(url.includes('/other/') ? 'other' : 'session', resolve),
        )
      : Promise.resolve(value('opt-in')),
  );
  await mount();
  await act(async () => {
    root.render(createElement(View, { session: 'other' }));
  });
  await act(async () => {
    resolvers.get('session')!(ready('session'));
  });
  expect(
    m.get.mock.calls.filter(([url]) => url.endsWith('/collaboration')),
  ).toHaveLength(0);
  await act(async () => {
    resolvers.get('other')!(ready('other'));
  });
  expect(
    m.get.mock.calls
      .filter(([url]) => url.endsWith('/collaboration'))
      .map(([url]) => url),
  ).toEqual(['/api/groups/web%3Aproject/sessions/other/collaboration']);
});

test('a provisioning runtime remains gated until an existing refresh reports ready', async () => {
  m.get.mockImplementation((url: string) =>
    url.endsWith('/runtime')
      ? Promise.resolve({
          ...ready(),
          runtime: { ...ready().runtime, state: 'provisioning' },
        })
      : Promise.resolve(value('opt-in')),
  );
  await mount();
  expect(
    m.get.mock.calls.filter(([url]) => url.endsWith('/collaboration')),
  ).toHaveLength(0);
  m.get.mockImplementation((url: string) =>
    url.endsWith('/runtime')
      ? Promise.resolve(ready())
      : Promise.resolve(value('opt-in')),
  );
  await act(async () => {
    await runtime.refresh();
  });
  expect(
    m.get.mock.calls.filter(([url]) => url.endsWith('/runtime')),
  ).toHaveLength(2);
  expect(
    m.get.mock.calls.filter(([url]) => url.endsWith('/collaboration')),
  ).toHaveLength(1);
});

test('a collaboration response from before runtime invalidation cannot publish', async () => {
  let failRuntime = false;
  let pending: (value: any) => void = () => {};
  let reads = 0;
  m.get.mockImplementation((url: string) => {
    if (url.endsWith('/runtime'))
      return failRuntime
        ? Promise.reject({ status: 403 })
        : Promise.resolve(ready());
    reads++;
    return reads === 1
      ? new Promise((resolve) => {
          pending = resolve;
        })
      : Promise.resolve(value('opt-in'));
  });
  await mount();
  expect(reads).toBe(1);
  failRuntime = true;
  await act(async () => {
    await runtime.refresh();
  });
  failRuntime = false;
  await act(async () => {
    await runtime.refresh();
  });
  expect(reads).toBe(2);
  expect(current.value).toEqual(value('opt-in'));
  await act(async () => {
    pending(value('disabled'));
  });
  expect(current.value).toEqual(value('opt-in'));
});

test('multiple runtime views cannot keep an unmounted or invalidated readiness lease', async () => {
  const { publishDurableReadiness, observeDurableReadiness } =
    await import('../web/src/features/pocket/durable-readiness');
  const key = 'isolated-multiple-sources';
  const values: boolean[] = [];
  const off = observeDurableReadiness(key, (ready) => values.push(ready));
  const a = publishDurableReadiness(key);
  const b = publishDurableReadiness(key);
  a.update(true, a.ticket());
  a.dispose();
  expect(values).toEqual([false, true, false]);
  b.update(true, b.ticket());
  b.update(false, b.ticket());
  expect(values).toEqual([false, true, false, true, false]);
  b.dispose();
  off();
});

let firstRuntime: ReturnType<typeof useDurableControl>;
function TwoViews() {
  current = useCollaboration('web:project', 'session');
  firstRuntime = useDurableControl('web:project', 'session', true);
  useDurableControl('web:project', 'session', true);
  return null;
}
test('a second producer cannot restore readiness with a snapshot begun before revocation', async () => {
  const pending: ((value: any) => void)[] = [];
  let runtimeCalls = 0,
    collabCalls = 0;
  m.get.mockImplementation((url: string) => {
    if (url.endsWith('/collaboration')) {
      collabCalls++;
      return Promise.resolve(value('opt-in'));
    }
    runtimeCalls++;
    if (runtimeCalls <= 2)
      return new Promise((resolve) => pending.push(resolve));
    return Promise.reject({ status: 403 });
  });
  await act(async () => {
    root.render(createElement(TwoViews));
  });
  await act(async () => {
    pending[0](ready());
  });
  expect(collabCalls).toBe(1);
  await act(async () => {
    await firstRuntime.refresh();
  });
  expect(current.value).toBeNull();
  await act(async () => {
    pending[1](ready());
  });
  expect(collabCalls).toBe(1);
  expect(current.value).toBeNull();
});
test('a goal-owned runtime snapshot cannot unlock private collaboration reads', async () => {
  m.get.mockImplementation((url: string) =>
    url.endsWith('/runtime')
      ? Promise.resolve({
          ...ready(),
          goal: { status: 'waiting_for_approval' },
        })
      : Promise.resolve(value('opt-in')),
  );
  await mount();
  expect(
    m.get.mock.calls.filter(([url]) => url.endsWith('/runtime')),
  ).toHaveLength(1);
  expect(
    m.get.mock.calls.filter(([url]) => url.endsWith('/collaboration')),
  ).toHaveLength(0);
  expect(current.value).toBeNull();
});

test('a new runtime epoch immediately invalidates readiness until a fresh snapshot', async () => {
  let resolveNew: (value: any) => void = () => {};
  let runtimeCalls = 0,
    collabCalls = 0;
  m.get.mockImplementation((url: string) => {
    if (url.endsWith('/collaboration')) {
      collabCalls++;
      return Promise.resolve(value('opt-in'));
    }
    runtimeCalls++;
    return runtimeCalls === 1
      ? Promise.resolve(ready())
      : new Promise((resolve) => {
          resolveNew = resolve;
        });
  });
  await mount();
  expect(current.value).toEqual(value('opt-in'));
  await act(async () => {
    for (const fn of m.handlers.get('durable_session_update') ?? [])
      fn({
        chatJid: 'web:project',
        agentId: 'session',
        epoch: 'new-epoch',
        revision: 2,
      });
  });
  expect(current.value).toBeNull();
  expect(collabCalls).toBe(1);
  await act(async () => {
    resolveNew({ ...ready(), epoch: 'new-epoch', revision: 2 });
  });
  expect(collabCalls).toBe(2);
  expect(current.value).toEqual(value('opt-in'));
});
