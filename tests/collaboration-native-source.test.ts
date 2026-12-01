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
import { Type } from 'typebox';
import { expect, test } from 'vitest';
import { PiDurableRuntimeAdapter } from '../src/personal-agent/durable-runtime.js';

test('spawn proof binds the active native ToolTask, call ID and exact arguments', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spawn-native-'));
  const faux = fauxProvider(),
    models = createModels(),
    registry = createRegistry();
  models.setProvider(faux.provider);
  let adapter!: PiDurableRuntimeAdapter;
  let proven = false;
  const tool = defineTool({
    name: 'spawn_agent',
    description: 'Native source proof fixture.',
    parameters: Type.Object({ task: Type.String() }),
    replay: 'safe',
    async execute(args, api) {
      const source = await adapter.verifyCollaborationToolCall(
        api.conversationId,
        api.taskId,
        api.callId,
        JSON.stringify(args),
      );
      expect(source.toolTaskId).toBe(api.taskId);
      expect(source.inputs.map((input) => input.requestId)).toEqual([
        'original',
      ]);
      await expect(
        adapter.verifyCollaborationToolCall(
          api.conversationId,
          api.taskId,
          api.callId,
          JSON.stringify({ task: 'changed' }),
        ),
      ).rejects.toThrow();
      await expect(
        adapter.verifyCollaborationToolCall(
          api.conversationId,
          api.taskId,
          'wrong-call',
          JSON.stringify(args),
        ),
      ).rejects.toThrow();
      proven = true;
      return { output: [{ type: 'text' as const, text: 'accepted' }] };
    },
  });
  const extension = defineExtension({ name: 'spawn-proof', tools: [tool] });
  registry.install(extension);
  const model = faux.getModel();
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall('spawn_agent', { task: 'fixture' }), {
      stopReason: 'toolUse',
    }),
    fauxAssistantMessage('done'),
  ]);
  adapter = await PiDurableRuntimeAdapter.open({
    databasePath: path.join(root, 'runtime.sqlite'),
    models,
    registry,
    authorizeConversationCreation: () => undefined,
    authorizeConversation: () => undefined,
    recordInputRequest: () => undefined,
  });
  try {
    const conversation = await adapter.initializeProductRoot({
      model: { provider: model.provider, modelId: model.id },
      extensions: [extension],
      tools: [tool],
    });
    await adapter.activate(() => undefined);
    const input = await adapter.submitInput(
      conversation,
      'original',
      'start',
      'followUp',
    );
    const result = await input.submission.wait(BACKGROUND_CONTEXT);
    expect(result.status).toBe('done');
    expect(proven).toBe(true);
  } finally {
    await adapter.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
