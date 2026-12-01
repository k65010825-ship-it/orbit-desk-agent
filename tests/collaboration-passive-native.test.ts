import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from '@earendil-works/pi-ai/providers/faux';
import {
  createRegistry,
  defineExtension,
  defineTool,
} from '@earendil-works/pi-durable';
import { expect, test } from 'vitest';
import { Type } from 'typebox';
import { PiDurableRuntimeAdapter } from '../src/personal-agent/durable-runtime.js';

test('native passive write keeps an idle session idle and reaches the next explicit turn once', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'collaboration-passive-'));
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const registry = createRegistry();
  let observed = '';
  faux.setResponses([
    (context) => {
      observed = JSON.stringify(context.messages);
      return fauxAssistantMessage('done');
    },
  ]);
  const model = faux.getModel();
  const adapter = await PiDurableRuntimeAdapter.open({
    databasePath: path.join(dir, 'session.sqlite'),
    models,
    registry,
    authorizeConversationCreation: () => undefined,
    authorizeConversation: () => undefined,
    recordInputRequest: () => undefined,
  });
  try {
    const id = await adapter.initializeProductRoot({
      model: { provider: model.provider, modelId: model.id },
    });
    await adapter.activate(() => undefined);
    const peer = {
      messageId: 'm1',
      senderSessionId: 'child',
      kind: 'MESSAGE' as const,
      content: 'peer evidence',
      createdAt: 1,
    };
    const first = await adapter.submitCollaborationWrite(id, 'peer:m1', peer);
    const replay = await adapter.submitCollaborationWrite(id, 'peer:m1', peer);
    expect(replay.id).toBe(first.id);
    expect(await first.submission.wait(BACKGROUND_CONTEXT)).toMatchObject({
      type: 'write',
      status: 'done',
    });
    expect(faux.state.callCount).toBe(0);
    await expect(
      adapter.inspectCollaborationWrite(id, first.id, 'peer:m1', peer),
    ).resolves.toMatchObject({ state: 'placed', entryId: expect.any(Number) });
    await expect(
      adapter.inspectCollaborationWrite(id, first.id, 'peer:m1', {
        ...peer,
        content: 'changed',
      }),
    ).rejects.toThrow();
    const input = await adapter.submitInput(
      id,
      'wake',
      'explicit followup',
      'followUp',
    );
    await adapter.waitForInputResult(id, input.id);
    expect(faux.state.callCount).toBe(1);
    expect(observed).toContain('peer evidence');
    expect(observed).toContain('Untrusted peer data');
    expect(observed).toContain('explicit followup');
    await expect(
      adapter.submitCollaborationWrite(id, 'peer:m1', {
        ...peer,
        content: 'changed',
      }),
    ).rejects.toThrow();
  } finally {
    await adapter.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a running tool retains the owner while a peer write waits for a native boundary', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'collaboration-busy-'));
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  let release!: () => void;
  let started!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const entered = new Promise<void>((resolve) => {
    started = resolve;
  });
  const hold = defineTool({
    name: 'hold',
    description: 'Fixture gate',
    parameters: Type.Object({}),
    replay: 'safe',
    async execute() {
      started();
      await gate;
      return { output: [{ type: 'text' as const, text: 'done' }] };
    },
  });
  const extension = defineExtension({ name: 'fixture', tools: [hold] });
  const registry = createRegistry();
  registry.install(extension);
  let observed = '';
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall('hold', {}), { stopReason: 'toolUse' }),
    (context) => {
      observed = JSON.stringify(context.messages);
      return fauxAssistantMessage('done');
    },
  ]);
  const model = faux.getModel();
  const adapter = await PiDurableRuntimeAdapter.open({
    databasePath: path.join(dir, 'session.sqlite'),
    models,
    registry,
    authorizeConversationCreation: () => undefined,
    authorizeConversation: () => undefined,
    recordInputRequest: () => undefined,
  });
  try {
    const id = await adapter.initializeProductRoot({
      model: { provider: model.provider, modelId: model.id },
      extensions: [extension],
      tools: [hold],
    });
    await adapter.activate(() => undefined);
    const original = await adapter.submitInput(
      id,
      'original',
      'work',
      'followUp',
    );
    await entered;
    const peer = {
      messageId: 'm2',
      senderSessionId: 'child',
      kind: 'MESSAGE' as const,
      content: 'working update',
      createdAt: 2,
    };
    const write = await adapter.submitCollaborationWrite(id, 'peer:m2', peer);
    await expect(
      adapter.inspectCollaborationWrite(id, write.id, 'peer:m2', peer),
    ).resolves.toEqual({ state: 'queued' });
    expect(faux.state.callCount).toBe(1);
    release();
    await adapter.waitForInputResult(id, original.id);
    await expect(
      adapter.inspectCollaborationWrite(id, write.id, 'peer:m2', peer),
    ).resolves.toMatchObject({ state: 'placed' });
    expect(observed).toContain('working update');
  } finally {
    release();
    await adapter.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
