import { expect, test } from 'vitest';
import {
  prefixFor,
  readPending,
  type Pending,
} from '../web/src/components/goals/routine-pending.js';

test('independent pending records cannot overwrite each other or leak across backend/base/owner scopes', () => {
  const values = new Map<string, string>();
  const storage = {
    get length() {
      return values.size;
    },
    key: (n: number) => [...values.keys()][n] ?? null,
    getItem: (key: string) => values.get(key) ?? null,
  };
  const prefix = prefixFor('https://server.example/a/', 'owner-a');
  const make = (requestId: string, objective: string): Pending => ({
    requestId,
    previewId: requestId.replace(/-/g, ''),
    token: 'signed-token',
    draft: {
      timezone: 'UTC',
      workspaceJid: 'web:home',
      targetDotId: 'dot',
      objective,
      schedule: { kind: 'interval', milliseconds: 60000 },
      completionCriteria: ['done'],
      budget: { maxRuns: 2 },
      requestedPermissions: [],
      destination: { kind: 'goal-session' },
    },
    preview: {
      referenceTime: '2026-01-01T00:00:00.000Z',
      schedulerTimezone: 'UTC',
      occurrences: [{ utc: '2026-01-01T00:01:00.000Z', local: '00:01 GMT' }],
    },
  });
  const first = make('11111111-1111-4111-8111-111111111111', 'first'),
    second = make('22222222-2222-4222-8222-222222222222', 'second');
  values.set(prefix + first.previewId, JSON.stringify(first));
  values.set(prefix + second.previewId, JSON.stringify(second));
  expect(readPending(prefix, storage)).toEqual([first, second]);
  expect(
    readPending(prefixFor('https://server.example/b/', 'owner-a'), storage),
  ).toEqual([]);
  expect(
    readPending(prefixFor('https://another.example/a/', 'owner-a'), storage),
  ).toEqual([]);
  expect(
    readPending(prefixFor('https://server.example/a/', 'owner-b'), storage),
  ).toEqual([]);
  expect(() => readPending(prefixFor('', 'owner-a'), storage)).toThrow();
  values.delete(prefix + first.previewId);
  expect(readPending(prefix, storage)).toEqual([second]);
  values.set(
    prefix + first.previewId,
    JSON.stringify({ ...first, draft: { ...first.draft, objective: {} } }),
  );
  expect(() => readPending(prefix, storage)).toThrow();
  values.set(prefix + first.previewId, '{invalid');
  expect(() => readPending(prefix, storage)).toThrow();
});
