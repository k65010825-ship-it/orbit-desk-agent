import { expect, test } from 'vitest';
import { collaborationRuntimeCapabilities } from '../src/personal-agent/collaboration/runtime-capabilities.js';

test('native release stays pending and adapters remain unsupported with the flag enabled', () => {
  const disabled = collaborationRuntimeCapabilities(false);
  const enabled = collaborationRuntimeCapabilities(true);
  expect(disabled.nodeDurable.spawn).toBe('disabled');
  expect(disabled.nodeDurable.stop).toBe('available-for-existing-tree');
  expect(enabled.nodeDurable).toEqual({
    spawn: 'opt-in',
    message: 'opt-in',
    followup: 'opt-in',
    final: 'opt-in',
    recovery: 'pending',
    stop: 'available-for-existing-tree',
    history: 'opt-in',
    release: 'pending',
  });
  for (const adapter of [enabled.coding, enabled.cloudDurable]) {
    expect(
      Object.values(adapter).every((value) => value === 'unsupported'),
    ).toBe(true);
  }
  expect(enabled.groupBridge).toBe('unsupported');
  expect(enabled.goalBridge).toBe('unsupported');
});
