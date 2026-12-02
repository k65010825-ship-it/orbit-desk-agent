import { describe, expect, test, vi } from 'vitest';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type {
  AssistantMessage,
  Model,
  ProviderStreams,
} from '@earendil-works/pi-ai';
import { Type } from '@earendil-works/pi-ai';
import { createModels, createProvider } from '@earendil-works/pi-ai/models';
import { AssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream';
import { createEventBus } from '@earendil-works/pi-coding-agent';
import {
  GenerationTask,
  Harness,
  MemoryStorage,
  ToolTask,
  createRegistry,
  defineExtension,
  defineTool,
  hook,
} from '@earendil-works/pi-durable';
import { createDurableToolMiddleware } from '../src/personal-agent/durable-tool-middleware.js';
import { createPiToolMiddlewareExtension } from '../container/agent-runner/src/tool-middleware/pi-tool-middleware-extension.js';

function makeAssistantMessage(
  model: Model<'openai-completions'>,
  content: AssistantMessage['content'],
  stopReason: AssistantMessage['stopReason'] = 'stop',
): AssistantMessage {
  return {
    role: 'assistant',
    content,
    api: model.api,
    provider: model.provider,
    model: model.id,
    stopReason,
    usage: {
      input: 100,
      output: 24,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 124,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    timestamp: Date.now(),
  };
}

describe('Phase 4 end-to-end: Pi Durable ToolTask & Pi Coding Agent inline middleware', () => {
  test('Pi Durable warns on 2nd identical repeat, blocks 3rd via beforeTool, blocks disallowed mutations, and resets on new turn', async () => {
    let restrictedMode = false;
    const middleware = createDurableToolMiddleware({
      sessionId: 'durable-mw-sess',
      isChild: false,
      isRestrictedReadOnly: () => restrictedMode,
    });

    const readSpy = vi.fn(() => 'file-content');
    const writeSpy = vi.fn(() => 'written');

    const testModel: Model<'openai-completions'> = {
      id: 'mw-eval-model',
      name: 'mw-eval-model',
      api: 'openai-completions',
      provider: 'mw-provider',
      baseUrl: 'http://127.0.0.1:1/v1',
      reasoning: false,
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128_000,
      maxTokens: 4096,
    };

    let step = 0;
    let thirdAttemptResultText = '';
    let blockedWriteText = '';

    const models = createModels();
    const streams: ProviderStreams = {
      streamSimple(_model, context) {
        const s = new AssistantMessageEventStream();
        queueMicrotask(() => {
          step++;
          if (step === 1) {
            s.push({
              type: 'done',
              reason: 'toolUse',
              message: makeAssistantMessage(
                testModel,
                [
                  {
                    type: 'toolCall',
                    id: 'call-1',
                    name: 'read_workspace_file',
                    arguments: { path: 'README.md' },
                  },
                ],
                'toolUse',
              ),
            });
            return;
          }
          if (step === 2) {
            s.push({
              type: 'done',
              reason: 'toolUse',
              message: makeAssistantMessage(
                testModel,
                [
                  {
                    type: 'toolCall',
                    id: 'call-2',
                    name: 'read_workspace_file',
                    arguments: { path: 'README.md' },
                  },
                ],
                'toolUse',
              ),
            });
            return;
          }
          if (step === 3) {
            s.push({
              type: 'done',
              reason: 'toolUse',
              message: makeAssistantMessage(
                testModel,
                [
                  {
                    type: 'toolCall',
                    id: 'call-3',
                    name: 'read_workspace_file',
                    arguments: { path: 'README.md' },
                  },
                ],
                'toolUse',
              ),
            });
            return;
          }
          if (step === 4) {
            const lastTool = context.messages
              .filter((m) => m.role === 'toolResult')
              .at(-1);
            thirdAttemptResultText = JSON.stringify(lastTool?.content ?? '');
            s.push({
              type: 'done',
              reason: 'stop',
              message: makeAssistantMessage(
                testModel,
                [{ type: 'text', text: 'Pivoted after loop block.' }],
                'stop',
              ),
            });
            return;
          }
          if (step === 5) {
            // Turn 2 (restricted read-only): try write tool -> should be blocked by side-effect policy,
            // while identical read_workspace_file works again due to resetTurn().
            restrictedMode = true;
            s.push({
              type: 'done',
              reason: 'toolUse',
              message: makeAssistantMessage(
                testModel,
                [
                  {
                    type: 'toolCall',
                    id: 'call-write',
                    name: 'write',
                    arguments: { path: 'out.txt', content: 'x' },
                  },
                  {
                    type: 'toolCall',
                    id: 'call-read-turn2',
                    name: 'read_workspace_file',
                    arguments: { path: 'README.md' },
                  },
                ],
                'toolUse',
              ),
            });
            return;
          }

          const writeResultMsg = context.messages.find(
            (m) => m.role === 'toolResult' && (m as { toolCallId?: string }).toolCallId === 'call-write',
          );
          blockedWriteText = JSON.stringify(writeResultMsg?.content ?? '');
          s.push({
            type: 'done',
            reason: 'stop',
            message: makeAssistantMessage(
              testModel,
              [{ type: 'text', text: 'Completed Turn 2 cleanly.' }],
              'stop',
            ),
          });
        });
        return s;
      },
      stream(model, context, options) {
        return this.streamSimple(model, context, options);
      },
    };

    models.setProvider(
      createProvider({
        id: 'mw-provider',
        baseUrl: 'http://127.0.0.1:1/v1',
        auth: {
          apiKey: {
            name: 'eval',
            resolve: async () => ({ auth: { apiKey: 'test-key' } }),
          },
        },
        models: [testModel],
        api: streams,
      }),
    );

    const readTool = defineTool({
      name: 'read_workspace_file',
      description: 'Read a file.',
      parameters: Type.Object({ path: Type.String() }),
      replay: 'safe',
      async execute() {
        return { output: [{ type: 'text' as const, text: readSpy() }] };
      },
    });
    const writeTool = defineTool({
      name: 'write',
      description: 'Write a file.',
      parameters: Type.Object({ path: Type.String(), content: Type.String() }),
      replay: 'unsafe',
      async execute() {
        return { output: [{ type: 'text' as const, text: writeSpy() }] };
      },
    });

    const extension = defineExtension({
      name: 'durable-mw-eval',
      tools: [readTool, writeTool],
      hooks: [
        hook(ToolTask, {
          beforeTool: middleware.beforeTool,
          afterTool: middleware.afterTool,
        }),
        hook(GenerationTask, {
          beforeRequest: (request) => {
            middleware.observeGenerationMessages(request.messages);
            return undefined;
          },
        }),
      ],
    });

    const registry = createRegistry();
    registry.install(extension);

    const harness = await Harness.open(
      new MemoryStorage(),
      { models, registry },
      BACKGROUND_CONTEXT,
    );

    try {
      const conv = await harness.root(BACKGROUND_CONTEXT, {
        agent: { model: { provider: 'mw-provider', modelId: 'mw-eval-model' } },
      });

      const sub1 = await conv.submit(
        { type: 'input', content: 'Turn 1: read README repeatedly' },
        BACKGROUND_CONTEXT,
      );
      expect((await sub1.wait(BACKGROUND_CONTEXT)).status).toBe('done');

      // 3rd identical call was blocked by beforeTool -> readSpy only ran twice
      expect(readSpy).toHaveBeenCalledTimes(2);
      expect(thirdAttemptResultText).toContain('LOOP_DETECTED:EXACT_REPEAT');

      // Verify 2nd call carried [LOOP_WARNING] diagnostic
      const view1 = await conv.context(BACKGROUND_CONTEXT);
      const allEntriesText = JSON.stringify(view1.entries);
      expect(allEntriesText).toContain('LOOP_REPEAT_WARNING');

      // Turn 2: resets loop guard & enforces restricted read-only tier
      const sub2 = await conv.submit(
        { type: 'input', content: 'Turn 2: attempt write and read' },
        BACKGROUND_CONTEXT,
      );
      expect((await sub2.wait(BACKGROUND_CONTEXT)).status).toBe('done');

      expect(writeSpy).not.toHaveBeenCalled();
      expect(blockedWriteText).toContain('SIDE_EFFECT_BLOCKED:T1_LOCAL_MUTATE');
      // New turn reset loop counter so call-read-turn2 succeeded (total 3 executions)
      expect(readSpy).toHaveBeenCalledTimes(3);

      const metrics = middleware.getMetrics();
      expect(metrics.totalCalls).toBe(5);
      expect(metrics.warnedCalls).toBe(1);
      expect(metrics.blockedByLoop).toBe(1);
      expect(metrics.blockedBySideEffect).toBe(1);
    } finally {
      await harness.close(BACKGROUND_CONTEXT);
    }
  });

  test('Pi Coding Agent inline extension blocks destructive bash, injects loop warnings, and tracks background subagents via eventBus', async () => {
    const eventBus = createEventBus();
    const { extension, middleware } = createPiToolMiddlewareExtension({
      sessionId: 'coding-mw-sess',
      eventBus,
      currentDepth: 0,
    });

    const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
    const mockPi = {
      on(event: string, fn: (event: unknown, ctx: unknown) => unknown) {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
    };
    if (typeof extension === 'function') {
      await extension(mockPi as never);
    } else {
      await extension.factory(mockPi as never);
    }

    const toolCall = handlers.get('tool_call')![0]!;
    const toolResult = handlers.get('tool_result')![0]!;
    const agentStart = handlers.get('agent_start')![0]!;
    const shutdown = handlers.get('session_shutdown')![0]!;

    // 1) Destructive bash blocked
    const rmBlocked = await toolCall(
      {
        type: 'tool_call',
        toolCallId: 'tc-rm',
        toolName: 'bash',
        input: { command: 'rm -rf /' },
      },
      {},
    ) as { block?: boolean; reason?: string };
    expect(rmBlocked.block).toBe(true);
    expect(rmBlocked.reason).toContain('T3_DESTRUCTIVE');

    // 2) Background Agent budget + eventBus terminal release
    for (let i = 1; i <= 3; i++) {
      const startRes = await toolCall(
        {
          type: 'tool_call',
          toolCallId: `tc-agent-${i}`,
          toolName: 'Agent',
          input: { type: 'explore', prompt: `subtask-${i}`, run_in_background: true },
        },
        {},
      );
      expect(startRes).toBeUndefined();
      await toolResult(
        {
          type: 'tool_result',
          toolCallId: `tc-agent-${i}`,
          toolName: 'Agent',
          input: {},
          content: [{ type: 'text', text: 'started' }],
          details: { id: `agent-bg-${i}` },
          isError: false,
        },
        {},
      );
    }
    const fourthAgent = (await toolCall(
      {
        type: 'tool_call',
        toolCallId: 'tc-agent-4',
        toolName: 'Agent',
        input: { type: 'explore', prompt: 'subtask-4', run_in_background: true },
      },
      {},
    )) as { block?: boolean; reason?: string };
    expect(fourthAgent.block).toBe(true);
    expect(fourthAgent.reason).toContain('SUBAGENT_CONCURRENCY_LIMIT');

    eventBus.emit('subagents:completed', { id: 'agent-bg-1', result: 'ok' });
    expect(middleware.getMetrics().subagent.activeCount).toBe(2);

    // 3) Loop warning appended to 2nd repeat's tool_result
    await agentStart({}, {});
    await toolCall(
      {
        type: 'tool_call',
        toolCallId: 'tc-ls-1',
        toolName: 'ls',
        input: { path: 'src' },
      },
      {},
    );
    await toolResult(
      {
        type: 'tool_result',
        toolCallId: 'tc-ls-1',
        toolName: 'ls',
        input: { path: 'src' },
        content: [{ type: 'text', text: 'a.ts' }],
        isError: false,
      },
      {},
    );
    await toolCall(
      {
        type: 'tool_call',
        toolCallId: 'tc-ls-2',
        toolName: 'ls',
        input: { path: 'src' },
      },
      {},
    );
    const secondResult = (await toolResult(
      {
        type: 'tool_result',
        toolCallId: 'tc-ls-2',
        toolName: 'ls',
        input: { path: 'src' },
        content: [{ type: 'text', text: 'a.ts' }],
        isError: false,
      },
      {},
    )) as { content: Array<{ text: string }> };
    expect(secondResult.content.map((c) => c.text).join('\n')).toContain(
      '[LOOP_WARNING]',
    );

    await shutdown({}, {});
  });
});
