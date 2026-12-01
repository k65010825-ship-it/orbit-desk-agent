import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createRegistry, Harness } from '@earendil-works/pi-durable';
import { createModels } from '@earendil-works/pi-ai/models';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { expect, test } from 'vitest';
import { PiDurableRuntimeAdapter } from '../src/personal-agent/durable-runtime.js';

test('one native submission survives a lost acknowledgement, 30 concurrent replays, and reopen', async () => {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), 'collaboration-native-replay-'),
  );
  const databasePath = path.join(root, 'child.sqlite');
  const harness = await Harness.open(
    await openNodeSqliteStorage(databasePath),
    {
      models: createModels(),
      registry: createRegistry(),
    },
    BACKGROUND_CONTEXT,
  );
  const conversation = await harness.root(BACKGROUND_CONTEXT);
  await harness.close(BACKGROUND_CONTEXT);
  const open = async () => {
    const adapter = await PiDurableRuntimeAdapter.open({
      databasePath,
      registry: createRegistry(),
      authorizeConversation: () => undefined,
      recordInputRequest: () => undefined,
    });
    await adapter.activate(() => undefined);
    return adapter;
  };
  let adapter = await open();
  try {
    // Discard the acknowledgement as a lost response, retaining only native state.
    await adapter.submitInput(
      conversation.id,
      'collaboration:stable',
      'frozen payload',
      'followUp',
    );
    await adapter.close();
    adapter = await open();
    const results = await Promise.all(
      Array.from({ length: 30 }, () =>
        adapter.submitInput(
          conversation.id,
          'collaboration:stable',
          'frozen payload',
          'followUp',
        ),
      ),
    );
    expect(new Set(results.map((result) => Number(result.id))).size).toBe(1);
    await expect(
      adapter.submitInput(
        conversation.id,
        'collaboration:stable',
        'changed payload',
        'followUp',
      ),
    ).rejects.toMatchObject({ code: 'DURABLE_INPUT_CONFLICT' });
    await adapter.close();
    adapter = await open();
    const afterRestart = await adapter.submitInput(
      conversation.id,
      'collaboration:stable',
      'frozen payload',
      'followUp',
    );
    expect(Number(afterRestart.id)).toBe(Number(results[0].id));
  } finally {
    await adapter.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
