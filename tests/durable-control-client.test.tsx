// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { DurableSnapshot } from '../web/src/features/pocket/useDurableControl';

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  owner: 'alice',
  handlers: new Map<string, (event?: unknown) => void>(),
  broadcasts: [] as {
    revision: number;
    progress: { queueDigest?: string } | undefined;
  }[],
}));
vi.mock('../web/src/api/client', () => ({ api: { get: mocks.get } }));
vi.mock('../web/src/api/ws', () => ({
  wsManager: {
    on: (name: string, callback: (event?: unknown) => void) => {
      mocks.handlers.set(name, callback);
      return () => mocks.handlers.delete(name);
    },
  },
}));
vi.mock('../src/web.js', () => ({
  broadcastDurableSessionUpdate: (
    chatJid: string,
    agentId: string,
    epoch: string,
    revision: number,
    progress: { queueDigest?: string } | undefined,
  ) => {
    mocks.broadcasts.push({ revision, progress });
    mocks.handlers.get('durable_session_update')?.({
      chatJid,
      agentId,
      epoch,
      revision,
      progress,
    });
  },
}));
vi.mock('../web/src/stores/auth', () => ({
  useAuthStore: Object.assign(
    (select: (value: unknown) => unknown) =>
      select({ user: { id: mocks.owner } }),
    { getState: () => ({ user: { id: mocks.owner } }) },
  ),
}));
const { useDurableControl } =
  await import('../web/src/features/pocket/useDurableControl');
let root: Root;
let host: HTMLDivElement;
let current: ReturnType<typeof useDurableControl>;
const pending: {
  resolve: (value: DurableSnapshot) => void;
  reject: (error: Error) => void;
}[] = [];
const snapshot = (revision: number, epoch = 'one'): DurableSnapshot => ({
  epoch,
  revision,
  runtime: { session_id: 'session', revision },
  goal: null,
  executionState: 'active',
  approvals: [],
  live: {
    busy: true,
    taskId: 1,
    queue: [],
    queueDigest: 'a'.repeat(64),
    partialText: '',
    retrying: false,
    tools: [],
  },
});
function Probe({ session = 'session' }: { session?: string }) {
  current = useDurableControl('web:project', session, true);
  return null;
}
beforeEach(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  mocks.owner = 'alice';
  mocks.get.mockReset();
  mocks.handlers.clear();
  mocks.broadcasts.length = 0;
  pending.length = 0;
  mocks.get.mockImplementation(
    () => new Promise((resolve, reject) => pending.push({ resolve, reject })),
  );
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root.render(createElement(Probe));
  });
});
afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  host.remove();
  vi.useRealTimers();
});
test('ordered invalidations and a gap reconcile with full snapshots, never accept an older HTTP fence', async () => {
  vi.useFakeTimers();
  await act(async () => {
    mocks.handlers.get('durable_session_update')?.({
      chatJid: 'web:project',
      agentId: 'session',
      epoch: 'one',
      revision: 8,
    });
    pending[0].resolve(snapshot(2));
  });
  expect(current.snapshot).toBeNull();
  expect(pending).toHaveLength(1);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(500);
  });
  expect(pending).toHaveLength(2);
  await act(async () => {
    pending[1].resolve(snapshot(8));
  });
  expect(current.snapshot?.revision).toBe(8);
  await act(async () => {
    mocks.handlers.get('durable_session_update')?.({
      chatJid: 'web:project',
      agentId: 'session',
      epoch: 'one',
      revision: 3,
    });
  });
  expect(pending).toHaveLength(2);
  expect(current.snapshot?.revision).toBe(8);
  await act(async () => {
    mocks.handlers.get('durable_session_update')?.({
      chatJid: 'web:project',
      agentId: 'session',
      epoch: 'one',
      revision: 9,
    });
    pending[2].resolve(snapshot(9));
  });
  expect(current.snapshot?.revision).toBe(9);
  expect(
    mocks.get.mock.calls.every(([url]) => String(url).endsWith('/runtime')),
  ).toBe(true);
});
test('disconnect and process epoch change discard a response already in flight', async () => {
  await act(async () => {
    mocks.handlers.get('disconnected')?.();
    mocks.handlers.get('connected')?.();
    pending[0].resolve(snapshot(99, 'old'));
  });
  expect(current.snapshot).toBeNull();
  await act(async () => {
    pending[1].resolve(snapshot(1, 'new'));
  });
  expect(current.snapshot?.epoch).toBe('new');
});
test('session and account changes discard private stale responses', async () => {
  await act(async () => {
    root.render(createElement(Probe, { session: 'other' }));
    pending[0].resolve(snapshot(9));
  });
  expect(current.snapshot).toBeNull();
  await act(async () => {
    mocks.owner = 'bob';
    root.render(createElement(Probe, { session: 'other' }));
    pending[1].resolve(snapshot(10));
  });
  expect(current.snapshot).toBeNull();
  await act(async () => {
    pending[2].reject(new Error('Denied'));
  });
  expect(current.snapshot).toBeNull();
  expect(current.error).toContain('不可用');
});

const progress = {
  executionState: 'active',
  busy: true,
  partialText: '',
  currentTool: null,
  toolStatus: null,
  retrying: false,
  pendingApprovals: 0,
};
const update = (
  revision: number,
  digest?: string,
  changes: Partial<typeof progress> & {
    failure?: {
      kind: 'provider';
      status: number;
      message: string;
      retryable: boolean;
      hint: string;
    };
  } = {},
) =>
  mocks.handlers.get('durable_session_update')?.({
    chatJid: 'web:project',
    agentId: 'session',
    epoch: 'one',
    revision,
    progress: {
      ...progress,
      ...changes,
      ...(digest ? { queueDigest: digest } : {}),
    },
  });
const queued = (
  revision: number,
  content: string,
  digest = 'b'.repeat(64),
): DurableSnapshot => {
  const value = snapshot(revision);
  value.live!.queueDigest = digest;
  value.live!.queue = [
    {
      submissionId: 13,
      inputId: 'input',
      mode: 'queue',
      content,
      requestId: 'request',
    },
  ];
  return value;
};

test('progress bursts coalesce snapshot reads and reconcile enqueue, same-size edit and cancellation', async () => {
  vi.useFakeTimers();
  await act(async () => {
    pending[0].resolve(snapshot(1));
  });
  await act(async () => {
    update(2);
    update(3);
    update(4);
  });
  expect(pending).toHaveLength(1);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(500);
  });
  expect(pending).toHaveLength(2);
  await act(async () => {
    pending[1].resolve(queued(4, 'original'));
  });
  expect(current.snapshot?.live?.queue[0].content).toBe('original');
  await act(async () => {
    update(5);
    await vi.advanceTimersByTimeAsync(500);
  });
  expect(pending).toHaveLength(3);
  await act(async () => {
    pending[2].resolve(queued(5, 'edited'));
  });
  expect(current.snapshot?.live?.queue[0].content).toBe('edited');
  await act(async () => {
    update(6);
    await vi.advanceTimersByTimeAsync(500);
  });
  expect(pending).toHaveLength(4);
  await act(async () => {
    pending[3].resolve(snapshot(6));
  });
  expect(current.snapshot?.live?.queue).toEqual([]);
});

test('a session switch drops an in-flight scheduled snapshot', async () => {
  vi.useFakeTimers();
  await act(async () => {
    pending[0].resolve(snapshot(1));
  });
  await act(async () => {
    update(2);
    await vi.advanceTimersByTimeAsync(500);
  });
  expect(pending).toHaveLength(2);
  await act(async () => {
    root.render(createElement(Probe, { session: 'other' }));
  });
  expect(pending).toHaveLength(3);
  await act(async () => {
    pending[1].resolve(queued(2, 'private old session'));
  });
  expect(current.snapshot).toBeNull();
  await act(async () => {
    pending[2].resolve(snapshot(1));
  });
  expect(current.snapshot?.live?.queue).toEqual([]);
});

test('continuous progress and a slow snapshot converge without overlapping or tight-looping requests', async () => {
  vi.useFakeTimers();
  await act(async () => {
    pending[0].resolve(snapshot(1));
  });
  const digest = 'b'.repeat(64);
  await act(async () => {
    update(2, digest);
    await vi.advanceTimersByTimeAsync(500);
  });
  expect(pending).toHaveLength(2);
  for (let revision = 3; revision <= 12; revision++) {
    await act(async () => {
      update(revision, digest);
      await vi.advanceTimersByTimeAsync(100);
    });
  }
  // The 500 ms timer must not start another GET while the first is slow.
  expect(pending).toHaveLength(2);
  await act(async () => {
    pending[1].resolve(queued(2, 'original', digest));
  });
  // A newer progress-only revision is not a queue barrier when the digest matches.
  expect(current.snapshot?.live?.queue[0].content).toBe('original');
  expect(current.snapshot?.revision).toBe(1);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(500);
  });
  expect(pending).toHaveLength(3);
  await act(async () => {
    pending[2].resolve(queued(12, 'original', digest));
  });
});

test('a changed queue digest rejects an older slow snapshot and retries on the bounded cadence', async () => {
  vi.useFakeTimers();
  await act(async () => {
    pending[0].resolve(snapshot(1));
  });
  await act(async () => {
    update(2, 'b'.repeat(64));
    await vi.advanceTimersByTimeAsync(500);
  });
  await act(async () => {
    update(3, 'c'.repeat(64));
    pending[1].resolve(queued(2, 'old', 'b'.repeat(64)));
  });
  expect(current.snapshot?.live?.queue).toEqual([]);
  expect(pending).toHaveLength(2);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(499);
  });
  expect(pending).toHaveLength(2);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1);
  });
  expect(pending).toHaveLength(3);
  await act(async () => {
    pending[2].resolve(queued(3, 'edited', 'c'.repeat(64)));
  });
  expect(current.snapshot?.live?.queue[0].content).toBe('edited');
});

test('same-length queue reorder reconciles the new authoritative order', async () => {
  vi.useFakeTimers();
  const before = queued(1, 'first', 'b'.repeat(64));
  before.live!.queue.push({
    submissionId: 14,
    inputId: 'input-2',
    mode: 'queue',
    content: 'second',
    requestId: 'request-2',
  });
  await act(async () => {
    pending[0].resolve(before);
  });
  await act(async () => {
    update(2, 'c'.repeat(64));
    await vi.advanceTimersByTimeAsync(500);
  });
  const after = queued(2, 'first', 'c'.repeat(64));
  after.live!.queue.unshift({
    submissionId: 14,
    inputId: 'input-2',
    mode: 'queue',
    content: 'second',
    requestId: 'request-2',
  });
  await act(async () => {
    pending[1].resolve(after);
  });
  expect(current.snapshot?.live?.queue.map((item) => item.content)).toEqual([
    'second',
    'first',
  ]);
});

test.each([
  ['terminal', { executionState: 'idle', busy: false }, 'idle'],
  [
    'approval',
    {
      executionState: 'waiting_for_approval',
      busy: false,
      pendingApprovals: 1,
    },
    'waiting_for_approval',
  ],
  [
    'failure',
    {
      executionState: 'failed',
      busy: false,
      failure: {
        kind: 'provider' as const,
        status: 503,
        message: 'failed',
        retryable: true,
        hint: 'retry',
      },
    },
    'failed',
  ],
])(
  'a matching digest merges only queue during newer %s progress',
  async (_name, changes, expectedState) => {
    vi.useFakeTimers();
    const initial = snapshot(1);
    initial.approvals = [
      {
        id: 'preserved',
        session_id: 'session',
        content: '',
        parameters_digest: '',
        content_digest: '',
        state: 'pending',
      },
    ];
    await act(async () => {
      pending[0].resolve(initial);
    });
    const digest = 'b'.repeat(64);
    await act(async () => {
      update(2, digest);
      await vi.advanceTimersByTimeAsync(500);
    });
    const stale = queued(2, 'queued', digest);
    stale.approvals = [];
    await act(async () => {
      update(3, digest, changes);
      pending[1].resolve(stale);
    });
    expect(current.snapshot?.executionState).toBe(expectedState);
    expect(current.snapshot?.live?.busy).toBe(false);
    expect(current.snapshot?.live?.queue[0].content).toBe('queued');
    expect(current.snapshot?.approvals[0]?.id).toBe('preserved');
    if (expectedState === 'failed')
      expect(current.snapshot?.failure?.message).toBe('failed');
  },
);

test('missing queue digest restores the strict revision barrier for an in-flight old queue', async () => {
  vi.useFakeTimers();
  await act(async () => {
    pending[0].resolve(snapshot(1));
  });
  await act(async () => {
    update(2, 'b'.repeat(64));
    await vi.advanceTimersByTimeAsync(500);
  });
  await act(async () => {
    update(3, undefined, { executionState: 'idle', busy: false });
    pending[1].resolve(queued(2, 'stale'));
  });
  expect(current.snapshot?.live?.queue).toEqual([]);
  expect(current.snapshot?.executionState).toBe('idle');
  await act(async () => {
    await vi.advanceTimersByTimeAsync(500);
  });
  expect(pending).toHaveLength(3);
  const currentValue = snapshot(3);
  currentValue.executionState = 'idle';
  currentValue.live!.busy = false;
  await act(async () => {
    pending[2].resolve(currentValue);
  });
  expect(current.snapshot?.revision).toBe(3);
  expect(current.snapshot?.live?.queue).toEqual([]);
});

test('coalesced real publisher emits the newest queue hint and a slow streaming client converges', async () => {
  vi.useFakeTimers();
  const { ProductRuntimeService } =
    await import('../src/personal-agent/product-runtime.js');
  const service = new ProductRuntimeService() as unknown as {
    epoch: string;
    authorize: () => { workspace_jid: string; revision: number };
    publishUpdate: (
      id: string,
      live: {
        busy: boolean;
        partialText: string;
        retrying: boolean;
        tools: never[];
        queueLength: number;
        queueDigest: string;
        queueRevision: number;
      },
    ) => void;
    publications: Map<string, Promise<void>>;
  };
  let revision = 1;
  service.authorize = () => ({ workspace_jid: 'web:project', revision });
  await act(async () => {
    pending[0].resolve(snapshot(1, service.epoch));
  });
  let release!: () => void;
  const barrier = new Promise<void>((resolve) => {
    release = resolve;
  });
  service.publications.set('session', barrier);
  const hint = (n: number, digest: string) => ({
    busy: true,
    partialText: '',
    retrying: false,
    tools: [] as never[],
    queueLength: 1,
    queueDigest: digest,
    queueRevision: n,
  });
  revision = 2;
  service.publishUpdate('session', hint(2, 'b'.repeat(64)));
  revision = 3;
  service.publishUpdate('session', hint(3, 'c'.repeat(64)));
  const queuedPublication = service.publications.get('session')!;
  await act(async () => {
    release();
    await queuedPublication;
    await vi.advanceTimersByTimeAsync(500);
  });
  expect(mocks.broadcasts).toHaveLength(1);
  expect(mocks.broadcasts[0]).toMatchObject({
    revision: 3,
    progress: { queueDigest: 'c'.repeat(64) },
  });
  expect(pending).toHaveLength(2);
  for (revision = 4; revision <= 13; revision++) {
    await act(async () => {
      service.publishUpdate('session', hint(revision, 'c'.repeat(64)));
      await service.publications.get('session');
      await vi.advanceTimersByTimeAsync(100);
    });
  }
  expect(pending).toHaveLength(2);
  const oldResponse = queued(3, 'queued by the other client', 'c'.repeat(64));
  oldResponse.epoch = service.epoch;
  await act(async () => {
    pending[1].resolve(oldResponse);
  });
  expect(current.snapshot?.live?.queue[0].content).toBe(
    'queued by the other client',
  );
  expect(current.snapshot?.live?.busy).toBe(true);
  expect(pending).toHaveLength(2);
});

test('coalesced publication never upgrades a cached queue digest to a newer unknown revision', async () => {
  vi.useFakeTimers();
  const { ProductRuntimeService } =
    await import('../src/personal-agent/product-runtime.js');
  const service = new ProductRuntimeService() as unknown as {
    epoch: string;
    authorize: () => { workspace_jid: string; revision: number };
    publishUpdate: (
      id: string,
      live?: {
        busy: boolean;
        partialText: string;
        retrying: boolean;
        tools: never[];
        queueLength: number;
        queueDigest: string;
        queueRevision: number;
      },
    ) => void;
    publications: Map<string, Promise<void>>;
  };
  let revision = 1;
  service.authorize = () => ({ workspace_jid: 'web:project', revision });
  await act(async () => {
    pending[0].resolve(snapshot(1, service.epoch));
  });
  let release!: () => void;
  service.publications.set(
    'session',
    new Promise<void>((resolve) => {
      release = resolve;
    }),
  );
  revision = 2;
  service.publishUpdate('session', {
    busy: true,
    partialText: '',
    retrying: false,
    tools: [],
    queueLength: 1,
    queueDigest: 'b'.repeat(64),
    queueRevision: 2,
  });
  revision = 3;
  service.publishUpdate('session');
  const queuedPublication = service.publications.get('session')!;
  await act(async () => {
    release();
    await queuedPublication;
    await vi.advanceTimersByTimeAsync(500);
  });
  expect(mocks.broadcasts).toHaveLength(1);
  expect(mocks.broadcasts[0].revision).toBe(3);
  expect(mocks.broadcasts[0].progress?.queueDigest).toBeUndefined();
  expect(pending).toHaveLength(2);
  const stale = queued(2, 'stale', 'b'.repeat(64));
  stale.epoch = service.epoch;
  await act(async () => {
    pending[1].resolve(stale);
  });
  expect(current.snapshot?.live?.queue).toEqual([]);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(500);
  });
  const latest = snapshot(3, service.epoch);
  await act(async () => {
    pending[2].resolve(latest);
  });
  expect(current.snapshot?.revision).toBe(3);
});
