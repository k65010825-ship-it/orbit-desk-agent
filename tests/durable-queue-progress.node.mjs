import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import {
  durableProgressFromLive,
  fenceDurableQueueDigest,
} from '../src/personal-agent/durable-progress.ts';

test('progress exposes only the optional opaque native queue digest', () => {
  const live = {
    busy: true,
    partialText: '',
    retrying: false,
    tools: [],
    queueLength: 1,
  };
  const digest = 'b'.repeat(64);
  const withDigest = durableProgressFromLive(
    { ...live, queueDigest: digest },
    0,
  );
  assert.equal(withDigest.queueDigest, digest);
  assert.equal(withDigest.executionState, 'active');
  assert.equal(Object.hasOwn(withDigest, 'queue'), false);
  const legacy = durableProgressFromLive(live, 0);
  assert.equal(Object.hasOwn(legacy, 'queueDigest'), false);
});

test('cached hints cannot claim queue evidence for a different product revision', () => {
  const live = {
    busy: true,
    partialText: '',
    retrying: false,
    tools: [],
    queueLength: 1,
    queueDigest: 'b'.repeat(64),
  };
  const progress = durableProgressFromLive(live, 0);
  assert.equal(
    fenceDurableQueueDigest(progress, 7, 7).queueDigest,
    live.queueDigest,
  );
  assert.equal(
    Object.hasOwn(fenceDurableQueueDigest(progress, 7, 8), 'queueDigest'),
    false,
  );
  assert.equal(
    Object.hasOwn(
      fenceDurableQueueDigest(progress, undefined, 8),
      'queueDigest',
    ),
    false,
  );
});
