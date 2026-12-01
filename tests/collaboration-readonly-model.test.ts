import { expect, test, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ read: vi.fn(), write: vi.fn() }));
vi.mock('../src/db.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  getRegisteredGroup: () => ({
    folder: 'folder',
    created_by: 'owner',
    executionMode: 'host',
  }),
  getUserById: () => ({ id: 'owner', role: 'admin', status: 'active' }),
  peekAgentProfileForWorkspace: mocks.read,
  getAgentProfileForWorkspace: mocks.write,
}));
import { productModelConfiguration } from '../src/personal-agent/product-model.js';
test('read-only model authority chooses the non-mutating profile lookup', () => {
  mocks.read.mockImplementation(() => {
    throw new Error('peek');
  });
  mocks.write.mockImplementation(() => {
    throw new Error('write');
  });
  expect(() =>
    productModelConfiguration('web:owner', null, { readOnly: true }),
  ).toThrow('peek');
  expect(mocks.read).toHaveBeenCalledWith('folder', 'owner');
  expect(mocks.write).not.toHaveBeenCalled();
  expect(() => productModelConfiguration('web:owner')).toThrow('write');
});
