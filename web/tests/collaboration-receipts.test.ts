import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearPendingControl,
  controlDigest,
  readPendingControl,
  savePendingControl,
} from '../src/features/pocket/collaboration-receipts';
const values = new Map<string, string>();
beforeEach(() => {
  values.clear();
  vi.stubGlobal('sessionStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  });
});
describe('pending collaboration operations', () => {
  it('keeps a request across reload with only a digest and owner scope', async () => {
    const digest = await controlDigest('private instruction');
    savePendingControl('owner', 'parent', 'child', 'followup', {
      id: 'request',
      digest,
    });
    expect(readPendingControl('owner', 'parent', 'child', 'followup')).toEqual({
      id: 'request',
      digest,
    });
    expect(
      readPendingControl('other', 'parent', 'child', 'followup'),
    ).toBeNull();
    expect([...values.values()].join()).not.toContain('private instruction');
    clearPendingControl('owner', 'parent', 'child', 'followup', 'older');
    expect(readPendingControl('owner', 'parent', 'child', 'followup')?.id).toBe(
      'request',
    );
    clearPendingControl('owner', 'parent', 'child', 'followup', 'request');
    expect(
      readPendingControl('owner', 'parent', 'child', 'followup'),
    ).toBeNull();
  });
});
