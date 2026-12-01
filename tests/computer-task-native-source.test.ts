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
import { expect, test, vi } from 'vitest';
import { PiDurableRuntimeAdapter } from '../src/personal-agent/durable-runtime.js';
const checks = vi.hoisted(() => ({
  authorize: vi.fn(),
  child: vi.fn(),
  epoch: vi.fn(),
  input: vi.fn(),
}));
vi.mock('../src/personal-agent/collaboration/policy.js', () => ({
  authorizePrivateCollaboration: checks.authorize,
}));
vi.mock('../src/personal-agent/collaboration/store.js', () => ({
  getCollaborationChild: checks.child,
  collaborationEpoch: checks.epoch,
  findCollaborationInput: checks.input,
}));
import { verifyNativeComputerTaskSource } from '../src/personal-agent/computer-tasks/native-source.js';

test('ComputerTask proof binds the native ToolTask, tool name, call ID and exact arguments', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'computer-native-'));
  const faux = fauxProvider(),
    models = createModels(),
    registry = createRegistry();
  models.setProvider(faux.provider);
  let adapter!: PiDurableRuntimeAdapter;
  let proven = false;
  const tool = defineTool({
    name: 'computer_task',
    description: 'ComputerTask native source proof fixture.',
    parameters: Type.Object({ task: Type.String() }),
    replay: 'safe',
    async execute(args, api) {
      const source = await adapter.verifyCollaborationToolCall(
        api.conversationId,
        api.taskId,
        api.callId,
        JSON.stringify(args),
        'computer_task',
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
          'computer_task',
        ),
      ).rejects.toThrow();
      await expect(
        adapter.verifyCollaborationToolCall(
          api.conversationId,
          api.taskId,
          'wrong-call',
          JSON.stringify(args),
          'computer_task',
        ),
      ).rejects.toThrow();
      await expect(
        adapter.verifyCollaborationToolCall(
          api.conversationId,
          api.taskId,
          api.callId,
          JSON.stringify(args),
          'spawn_agent',
        ),
      ).rejects.toThrow();
      const runtime = {
        runtime_kind: 'pi-durable',
        session_id: 'root',
        conversation_id: Number(api.conversationId),
        owner_user_id: 'owner',
        workspace_jid: 'workspace',
        config_fingerprint: 'frozen',
      };
      checks.authorize.mockReturnValue(runtime);
      checks.child.mockReturnValue(undefined);
      checks.epoch.mockReturnValue(0);
      checks.input.mockReturnValue({ id: 'product-input' });
      const hostInput = {
        adapter,
        sessionId: 'root',
        ownerId: 'owner',
        conversationId: api.conversationId,
        taskId: api.taskId,
        callId: api.callId,
        sourceRequestId: 'original',
        requestBody: JSON.stringify(args),
        expectedEpoch: 0,
      };
      const proof = await verifyNativeComputerTaskSource(hostInput);
      expect(proof.nativeSourceId).toMatch(/^[a-f0-9]{64}$/);
      expect(
        (await verifyNativeComputerTaskSource(hostInput)).nativeSourceId,
      ).toBe(proof.nativeSourceId);
      const realVerify = adapter.verifyCollaborationToolCall.bind(adapter);
      const changedInputs = vi
        .spyOn(adapter, 'verifyCollaborationToolCall')
        .mockImplementation(async (...params) => {
          const result = await realVerify(...params);
          return {
            ...result,
            inputs: [
              ...result.inputs,
              { requestId: 'additional', submissionId: 987, entryId: 654 },
            ],
          };
        });
      expect(
        (await verifyNativeComputerTaskSource(hostInput)).nativeSourceId,
      ).not.toBe(proof.nativeSourceId);
      changedInputs.mockRestore();

      expect(proof).toMatchObject({
        inputId: 'product-input',
        rootSessionId: 'root',
        ownerId: 'owner',
      });
      const verify = adapter.verifyCollaborationToolCall.bind(adapter);
      const race = vi
        .spyOn(adapter, 'verifyCollaborationToolCall')
        .mockImplementation(async (...args) => {
          const result = await verify(...args);
          checks.epoch.mockReturnValue(1);
          return result;
        });
      await expect(verifyNativeComputerTaskSource(hostInput)).rejects.toThrow();
      race.mockRestore();
      checks.epoch.mockReturnValue(1);
      await expect(verifyNativeComputerTaskSource(hostInput)).rejects.toThrow();
      checks.epoch.mockReturnValue(0);
      checks.child.mockReturnValue({ bound_child: 'root' });
      await expect(verifyNativeComputerTaskSource(hostInput)).rejects.toThrow();
      checks.child.mockReturnValue(undefined);
      checks.input.mockReturnValue(undefined);
      await expect(verifyNativeComputerTaskSource(hostInput)).rejects.toThrow();
      proven = true;
      return { output: [{ type: 'text' as const, text: 'accepted' }] };
    },
  });
  const extension = defineExtension({ name: 'computer-proof', tools: [tool] });
  registry.install(extension);
  const model = faux.getModel();
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall('computer_task', { task: 'fixture' }), {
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
