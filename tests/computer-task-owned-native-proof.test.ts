// Real Pi Durable task ownership and abort; both model providers are synthetic.
// This proves SDK behavior only, not Product admission or device execution.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createModels } from '@earendil-works/pi-ai/models';
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from '@earendil-works/pi-ai/providers/faux';
import {
  configure,
  createRegistry,
  defineExtension,
  defineTool,
} from '@earendil-works/pi-durable';
import { Type } from 'typebox';
import { expect, test, vi } from 'vitest';
import { PiDurableRuntimeAdapter } from '../src/personal-agent/durable-runtime.js';
import {
  assertOwnedComputerRegistryVersion,
  prepareOwnedComputerConversation,
} from '../src/personal-agent/computer-tasks/owned-conversation.js';

test('a task-owned Pi conversation resumes its frozen identity and is aborted with its native parent', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'computer-owned-native-'));
  const parentProvider = fauxProvider({
    provider: 'parent-fixture',
    api: 'parent-fixture-api',
  });
  const visionProvider = fauxProvider({
    provider: 'vision-fixture',
    api: 'vision-fixture-api',
  });
  const models = createModels();
  models.setProvider(parentProvider.provider);
  models.setProvider(visionProvider.provider);
  const registry = createRegistry();
  let adapter!: PiDurableRuntimeAdapter;
  let parentTask = 0,
    generationTask = 0,
    childId = 0,
    childOwner = 0;
  let ownedRegistryVersion = '';
  let observedChild = '',
    childAbort = false;
  let signalStarted!: () => void;
  const childStarted = new Promise<void>((resolve) => {
    signalStarted = resolve;
  });
  let holdStarts = 0,
    signalResumed!: () => void;
  const childResumed = new Promise<void>((resolve) => {
    signalResumed = resolve;
  });
  const hold = defineTool({
    name: 'hold_fixture',
    description: 'Wait for native Stop',
    parameters: Type.Object({}),
    replay: 'safe',
    async execute(_args, _api, context) {
      if (!context.abortSignal) throw new Error('Abort signal unavailable');
      if (++holdStarts === 1) signalStarted();
      else signalResumed();
      await new Promise<void>((resolve) => {
        if (context.abortSignal!.aborted) {
          childAbort = true;
          resolve();
        } else
          context.abortSignal!.addEventListener(
            'abort',
            () => {
              childAbort = true;
              resolve();
            },
            { once: true },
          );
      });
      return { output: [{ type: 'text' as const, text: 'stopped' }] };
    },
  });
  let extension: ReturnType<typeof defineExtension>;
  const tool = defineTool({
    name: 'computer_task',
    description: 'Owned conversation fixture',
    parameters: Type.Object({ goal: Type.String() }),
    replay: 'safe',
    async execute(args, api, context) {
      const proof = await adapter.productToolSource(
        api.conversationId,
        api.taskId,
      );
      parentTask = proof.toolTaskId;
      generationTask = proof.generationTaskId;
      const selected = visionProvider.getModel();
      const frozen = {
        requestId: 'request',
        productSessionId: 'product-session',
        consentScopeDigest: 'a'.repeat(64),
        connectionRevision: 'revision',
        model: { provider: selected.provider, modelId: selected.id },
        cwd: dir,
        instructions: 'Only the isolated fixture task.',
        extensions: [extension],
        tools: [hold],
      };
      const first = await prepareOwnedComputerConversation(
        api,
        context,
        frozen,
        registry,
        () => undefined,
      );
      ownedRegistryVersion = first.registryVersion;
      assertOwnedComputerRegistryVersion(registry, ownedRegistryVersion);
      const description = Object.getOwnPropertyDescriptor(hold, 'description')!;
      Object.defineProperty(hold, 'description', {
        ...description,
        value: 'same-name changed description',
      });
      await expect(
        prepareOwnedComputerConversation(
          api,
          context,
          frozen,
          registry,
          () => undefined,
        ),
      ).rejects.toThrow('scope changed');
      Object.defineProperty(hold, 'description', description);
      const parameters = hold.parameters as any;
      parameters.properties.changed = { type: 'string' };
      await expect(
        prepareOwnedComputerConversation(
          api,
          context,
          frozen,
          registry,
          () => undefined,
        ),
      ).rejects.toThrow('scope changed');
      delete parameters.properties.changed;
      const implementation = Object.getOwnPropertyDescriptor(hold, 'execute')!;
      Object.defineProperty(hold, 'execute', {
        ...implementation,
        value: async () => ({ output: [] }),
      });
      await expect(
        prepareOwnedComputerConversation(
          api,
          context,
          frozen,
          registry,
          () => undefined,
        ),
      ).rejects.toThrow('scope changed');
      Object.defineProperty(hold, 'execute', implementation);
      const sections = Object.getOwnPropertyDescriptor(extension, 'sections');
      Object.defineProperty(extension, 'sections', {
        configurable: true,
        enumerable: true,
        value: [{ key: 'changed', render: () => 'changed' }],
      });
      await expect(
        prepareOwnedComputerConversation(
          api,
          context,
          frozen,
          registry,
          () => undefined,
        ),
      ).rejects.toThrow('scope changed');
      if (sections) Object.defineProperty(extension, 'sections', sections);
      else delete (extension as any).sections;
      const alternate = createRegistry();
      alternate.install(
        defineExtension({ name: extension.name, tools: [tool, hold] }),
      );
      await expect(
        prepareOwnedComputerConversation(
          api,
          context,
          frozen,
          alternate,
          () => undefined,
        ),
      ).rejects.toThrow('registry changed');
      // A fresh module epoch models a different process: no stored registry
      // identity is accepted merely because the names and objects look alike.
      vi.resetModules();
      const fresh =
        await import('../src/personal-agent/computer-tasks/owned-conversation.js');
      await expect(
        fresh.prepareOwnedComputerConversation(
          api,
          context,
          frozen,
          registry,
          () => undefined,
        ),
      ).rejects.toThrow('scope changed');
      const retry = await prepareOwnedComputerConversation(
        api,
        context,
        frozen,
        registry,
        () => undefined,
      );
      expect(retry).toEqual(first);
      await expect(
        prepareOwnedComputerConversation(
          api,
          context,
          { ...frozen, consentScopeDigest: 'b'.repeat(64) },
          registry,
          () => undefined,
        ),
      ).rejects.toThrow('scope changed');
      await expect(
        prepareOwnedComputerConversation(api, context, frozen, registry, () => {
          throw new Error('fixture authority revoked');
        }),
      ).rejects.toThrow('authority revoked');
      const parentModel = parentProvider.getModel();
      await api.commit(
        (tx) =>
          configure(tx, first.childId, {
            model: { provider: parentModel.provider, modelId: parentModel.id },
          }),
        context,
      );
      await expect(
        prepareOwnedComputerConversation(
          api,
          context,
          frozen,
          registry,
          () => undefined,
        ),
      ).rejects.toThrow('configuration changed');
      await api.commit(
        (tx) => configure(tx, first.childId, { model: frozen.model }),
        context,
      );
      childId = Number(first.childId);
      childOwner = Number(
        (await api.commit((tx) => tx.conversation(first.childId), context))
          ?.owner?.taskId,
      );
      const child = await api.conversation(first.childId, context);
      if (!child) throw new Error('Owned conversation unavailable');
      const submission = await child.submit(
        { type: 'input', content: args.goal, requestId: 'fixture-task-input' },
        context,
      );
      await submission.wait(context);
      return { output: [{ type: 'text' as const, text: 'done' }] };
    },
  });
  extension = defineExtension({
    name: 'computer-owned-fixture',
    tools: [tool, hold],
  });
  registry.install(extension);
  parentProvider.setResponses([
    fauxAssistantMessage(
      fauxToolCall('computer_task', {
        goal: 'Inspect only synthetic fixture.',
      }),
      { stopReason: 'toolUse' },
    ),
  ]);
  visionProvider.setResponses([
    (context) => {
      observedChild = JSON.stringify(context.messages);
      return fauxAssistantMessage(fauxToolCall('hold_fixture', {}), {
        stopReason: 'toolUse',
      });
    },
  ]);
  const selected = parentProvider.getModel();
  adapter = await PiDurableRuntimeAdapter.open({
    databasePath: path.join(dir, 'session.sqlite'),
    models,
    registry,
    authorizeConversationCreation: () => undefined,
    authorizeConversation: () => undefined,
    recordInputRequest: () => undefined,
  });
  try {
    const root = await adapter.initializeProductRoot({
      model: { provider: selected.provider, modelId: selected.id },
      extensions: [extension],
      tools: [tool, hold],
    });
    await adapter.activate(() => undefined);
    const input = await adapter.submitInput(
      root,
      'owner-input',
      'Private-parent-canary',
      'followUp',
    );
    await childStarted;
    expect(childId).not.toBe(Number(root));
    expect(childOwner).toBe(parentTask);
    expect(parentTask).not.toBe(generationTask);
    expect(parentProvider.state.callCount).toBe(1);
    expect(visionProvider.state.callCount).toBe(1);
    expect(observedChild).toContain('Inspect only synthetic fixture.');
    expect(observedChild).not.toContain('Private-parent-canary');
    const originalChild = childId,
      originalTool = parentTask,
      originalGeneration = generationTask;
    await adapter.close();
    childAbort = false;
    adapter = await PiDurableRuntimeAdapter.open({
      databasePath: path.join(dir, 'session.sqlite'),
      models,
      registry,
      authorizeConversationCreation: () => undefined,
      authorizeConversation: () => undefined,
      recordInputRequest: () => undefined,
    });
    await adapter.activate(() => undefined);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        childResumed,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('Owned child did not resume')),
            5000,
          );
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    expect(childId).toBe(originalChild);
    expect(parentTask).toBe(originalTool);
    expect(generationTask).toBe(originalGeneration);
    registry.install(
      defineExtension({
        name: extension.name,
        tools: [tool, hold],
        sections: [{ key: 'changed', render: () => 'new' }],
      }),
    );
    expect(() =>
      assertOwnedComputerRegistryVersion(registry, ownedRegistryVersion),
    ).toThrow('registry changed');
    await adapter.abortProductTask(root, generationTask);
    const result = await adapter.waitForInputResult(root, input.id);
    expect(result.completed).toBe(false);
    expect(childAbort).toBe(true);
  } finally {
    await adapter.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 45000);
