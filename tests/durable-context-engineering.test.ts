import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, test, vi } from 'vitest';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type {
  AssistantMessage,
  Message,
  Model,
  ProviderStreams,
} from '@earendil-works/pi-ai';
import { createModels, createProvider } from '@earendil-works/pi-ai/models';
import { AssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream';
import {
  CompactionTask,
  GenerationTask,
  Harness,
  MemoryStorage,
  ROOT_CONVERSATION_ID,
  ToolTask,
  createRegistry,
  defineExtension,
  defineTool,
  hook,
} from '@earendil-works/pi-durable';
import { Type } from '@earendil-works/pi-ai';
import { resolveCompactionPolicy } from '../src/context-engineering/compaction-policy.js';
import { applyMicroCompaction } from '../src/context-engineering/micro-compaction.js';
import {
  parseOffloadTag,
  SessionToolOutputStore,
} from '../src/context-engineering/tool-output-offload.js';
import type { CompactionReceipt } from '../src/context-engineering/structured-compaction.js';
import {
  createDurableAfterToolOffloader,
  createDurableBeforeCompactHandler,
  createDurableReadToolOutputTool,
} from '../src/personal-agent/durable-context-engineering.js';
import { rekeyGenerationFrames } from '../src/personal-agent/turn-context.js';
import {
  createPiContextEngineeringExtension,
  createPiReadToolOutputTool,
} from '../container/agent-runner/src/context-engineering/pi-context-extension.js';
import { SessionToolOutputStore as ContainerStore } from '../container/agent-runner/src/context-engineering/tool-output-offload.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'durable-context-eng-'));
afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function okUsage(input = 100) {
  return {
    input,
    output: 32,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: input + 32,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function makeAssistantMessage(
  model: Model<'openai-completions'>,
  content: AssistantMessage['content'],
  stopReason: AssistantMessage['stopReason'] = 'stop',
  inputTokens = 100,
): AssistantMessage {
  return {
    role: 'assistant',
    content,
    api: model.api,
    provider: model.provider,
    model: model.id,
    stopReason,
    usage: okUsage(inputTokens),
    timestamp: Date.now(),
  };
}

describe('Phase 3 end-to-end: Pi Durable & Pi Coding Agent context engineering', () => {
  test('Pi Durable offloads large tool output, serves read_tool_output, runs L1 micro-compaction + frame rekey, and runs memoized L2 anchor-repairing compaction', async () => {
    const store = new SessionToolOutputStore({
      storeDir: path.join(root, 'durable-offloads'),
      sessionId: 'durable-eval-sess',
    });

    const observedContexts: Array<{ turn: number; messages: Message[] }> = [];
    const frames = {
      memberFrames: new Map<string, string>(),
      observationFrames: new Map<string, string>(),
      collaborationFrames: new Map<string, string>(),
    };
    const compactionReceipts: CompactionReceipt[] = [];
    let modelTurn = 0;
    let capturedOffloadId = '';
    let readOutputSliceText = '';

    const testModel: Model<'openai-completions'> = {
      id: 'durable-eval-model',
      name: 'durable-eval-model',
      api: 'openai-completions',
      provider: 'eval-provider',
      baseUrl: 'http://127.0.0.1:1/v1',
      reasoning: false,
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128_000,
      maxTokens: 4096,
    };

    const models = createModels();
    const streams: ProviderStreams = {
      streamSimple(model, context) {
        const s = new AssistantMessageEventStream();
        queueMicrotask(() => {
          // If this is a summarization request (system prompt mentions summarization assistant),
          // intentionally omit the offload_id so verifyAndRepairCompactionSummary repairs it.
          const isSummarizer = context.messages.some(
            (m) =>
              m.role === 'system' &&
              typeof m.content === 'string' &&
              m.content.includes('summarization assistant'),
          );
          if (isSummarizer) {
            const msg = makeAssistantMessage(
              testModel,
              [{ type: 'text', text: '## Goal\nInspected big log file.' }],
              'stop',
              500,
            );
            s.push({ type: 'done', reason: 'stop', message: msg });
            return;
          }

          modelTurn++;
          observedContexts.push({
            turn: modelTurn,
            messages: [...context.messages] as Message[],
          });

          if (modelTurn === 1) {
            // Turn 1: call big_log_dump (will be offloaded by afterTool)
            const msg = makeAssistantMessage(
              testModel,
              [
                {
                  type: 'toolCall',
                  id: 'call-dump-1',
                  name: 'big_log_dump',
                  arguments: { path: 'app.log' },
                },
              ],
              'toolUse',
            );
            s.push({ type: 'done', reason: 'toolUse', message: msg });
            return;
          }

          if (modelTurn === 2) {
            // Turn 2: find offload_id from preview and call read_tool_output
            const toolResultMsg = context.messages.find(
              (m) => m.role === 'toolResult',
            );
            const rawText = Array.isArray(toolResultMsg?.content)
              ? toolResultMsg.content
                  .map((c) => (c.type === 'text' ? c.text : ''))
                  .join('\n')
              : '';
            const parsed = parseOffloadTag(rawText);
            capturedOffloadId = parsed?.id ?? '';
            const msg = makeAssistantMessage(
              testModel,
              [
                {
                  type: 'toolCall',
                  id: 'call-read-offload',
                  name: 'read_tool_output',
                  arguments: {
                    offload_id: capturedOffloadId,
                    offset_lines: 180,
                    limit_lines: 5,
                  },
                },
              ],
              'toolUse',
            );
            s.push({ type: 'done', reason: 'toolUse', message: msg });
            return;
          }

          const readResult = context.messages
            .filter((m) => m.role === 'toolResult')
            .at(-1);
          readOutputSliceText = Array.isArray(readResult?.content)
            ? readResult.content
                .map((c) => (c.type === 'text' ? c.text : ''))
                .join('\n')
            : '';

          const msg = makeAssistantMessage(
            testModel,
            [{ type: 'text', text: `Verified middle slice: ${capturedOffloadId}` }],
            'stop',
          );
          s.push({ type: 'done', reason: 'stop', message: msg });
        });
        return s;
      },
      stream(model, context, options) {
        return this.streamSimple(model, context, options);
      },
    };

    models.setProvider(
      createProvider({
        id: 'eval-provider',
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

    const authorizeTool = async () => () => undefined;
    const readToolOutput = createDurableReadToolOutputTool({
      store,
      authorizeTool,
    });
    const bigLogDump = defineTool({
      name: 'big_log_dump',
      description: 'Dump a large log file.',
      parameters: Type.Object({ path: Type.String() }),
      replay: 'safe',
      async execute() {
        const lines = Array.from({ length: 340 }, (_, i) =>
          i === 181
            ? `line-${i + 1}: NEEDLE_IN_MIDDLE_TOKEN_987 ${'q'.repeat(40)}`
            : `line-${i + 1}: standard log line ${'m'.repeat(55)}`,
        );
        return {
          output: [{ type: 'text' as const, text: lines.join('\n') }],
        };
      },
    });
    const nestedChild = defineTool({
      name: 'nested_big',
      description: 'Nested caller check',
      parameters: Type.Object({}),
      replay: 'safe',
      async execute(_args, api) {
        return api.executeTool('big_log_dump', { path: 'inner.log' }, BACKGROUND_CONTEXT)
          .then((res) => ({
            output: [{ type: 'text' as const, text: String(res.structuredOutput ?? '') }],
          }));
      },
    });

    const beforeCompact = createDurableBeforeCompactHandler({
      sessionId: 'durable-eval-sess',
      modelRef: { provider: 'eval-provider', modelId: 'durable-eval-model' },
      contextWindow: 128_000,
      isCollaborationTree: () => false,
      onReceipt: (r) => compactionReceipts.push(r),
    });

    const extension = defineExtension({
      name: 'durable-context-eval',
      tools: [bigLogDump, nestedChild, readToolOutput],
      hooks: [
        hook(ToolTask, {
          afterTool: createDurableAfterToolOffloader({
            store,
            canOfferReadTool: () => true,
          }),
        }),
        hook(CompactionTask, {
          beforeCompact,
        }),
        hook(GenerationTask, {
          beforeRequest: (request) => {
            const origKey = `digest:${request.messages.length}`;
            frames.observationFrames.set(origKey, 'obs-bound');
            const micro = applyMicroCompaction(request.messages, {
              // On turn 3, force a low budget to verify micro-compaction + frame rekeying.
              triggerTokens: modelTurn >= 2 ? 100 : 999_999,
              keepRecentToolResults: 1,
              minResultBytesToPrune: 400,
            });
            if (!micro.applied) return undefined;
            const nextKey = `digest:${micro.messages.length}:pruned`;
            rekeyGenerationFrames(origKey, nextKey, frames);
            return { messages: micro.messages };
          },
        }),
      ],
    });

    const registry = createRegistry();
    registry.install(extension);

    const policy = resolveCompactionPolicy({
      contextWindow: 128_000,
      autoCompactPercentage: 80,
    });
    const harness = await Harness.open(
      new MemoryStorage(),
      {
        models,
        registry,
        settings: {
          compaction: {
            enabled: true,
            reserveTokens: policy.reserveTokens,
            keepRecentTokens: 1,
            backgroundTokens: 0,
          },
        },
      },
      BACKGROUND_CONTEXT,
    );

    try {
      const conv = await harness.root(BACKGROUND_CONTEXT, {
        agent: {
          model: { provider: 'eval-provider', modelId: 'durable-eval-model' },
        },
      });
      const sub = await conv.submit(
        { type: 'input', content: 'Inspect app.log for middle token' },
        BACKGROUND_CONTEXT,
      );
      const settled = await sub.wait(BACKGROUND_CONTEXT);
      expect(settled.status).toBe('done');

      // 1) Large output was offloaded on turn 1 before entering transcript
      expect(capturedOffloadId).toMatch(/^off_[a-f0-9]{16}$/);
      // 2) Model retrieved middle slice on turn 2 via read_tool_output
      expect(readOutputSliceText).toContain('NEEDLE_IN_MIDDLE_TOKEN_987');
      // 3) Frame map was rekeyed when micro-compaction fired on turn 3 (system + user + asst + tool + asst + tool = 6)
      expect(frames.observationFrames.has('digest:6:pruned')).toBe(true);
      expect(frames.observationFrames.has('digest:6')).toBe(false);
      const compactedDumpInTurn3 = observedContexts[2]!.messages.find(
        (m) => m.role === 'toolResult',
      )!;
      const turn3Text = Array.isArray(compactedDumpInTurn3.content)
        ? compactedDumpInTurn3.content
            .map((c) => (c.type === 'text' ? c.text : ''))
            .join('\n')
        : '';
      expect(turn3Text).toContain('[Micro-compacted tool_result (big_log_dump)');
      expect(turn3Text).toContain(capturedOffloadId);

      // 4) Run manual compaction and verify anchor repair + receipt
      const compTaskId = await conv.compact('Keep offload refs', BACKGROUND_CONTEXT);
      const compSettled = await harness.waitForTask(compTaskId, BACKGROUND_CONTEXT);
      expect(compSettled.state.status).toBe('terminal');
      expect(compactionReceipts).toHaveLength(1);
      expect(compactionReceipts[0]!.mode).toBe('llm_structured');
      expect(compactionReceipts[0]!.anchorRecallRate).toBe(1);
      expect(compactionReceipts[0]!.offloadRefsCount).toBeGreaterThanOrEqual(1);

      // Verify summary entry in transcript retains the offload_id anchor
      const view = await conv.context(BACKGROUND_CONTEXT);
      const headText = JSON.stringify(view.head?.model ?? []);
      expect(headText).toContain(capturedOffloadId);
      expect(headText).toContain('Preserved Runtime Anchors');

      // 5) Crash-replay idempotency check for beforeCompact memoization
      const replayMemo = new Map<string, unknown>([
        [
          'miniclaw.compaction.structured.v1',
          { summary: 'cached summary', receipt: compactionReceipts[0]! },
        ],
      ]);
      const spyComplete = vi.fn();
      const replayRes = await beforeCompact(
        {
          reason: 'manual',
          entries: [],
          messages: [],
          firstKept: 1 as never,
        },
        {
          taskId: 99 as never,
          conversationId: ROOT_CONVERSATION_ID,
          models: { completeSimple: spyComplete, getModel: () => testModel } as never,
          memo: (async (key: string, val?: unknown) =>
            replayMemo.get(key) ?? val) as never,
          snapshot: async () => undefined,
        } as never,
        BACKGROUND_CONTEXT,
      );
      expect(replayRes).toEqual({ summary: 'cached summary' });
      expect(spyComplete).not.toHaveBeenCalled();
    } finally {
      await harness.close(BACKGROUND_CONTEXT);
    }
  });

  test('Pi Coding Agent inline extension offloads large tool_result, applies context micro-compaction, and runs overflow extractive fallback', async () => {
    const store = new ContainerStore({
      storeDir: path.join(root, 'coding-offloads'),
      sessionId: 'coding-sess',
    });
    const receipts: CompactionReceipt[] = [];
    const policy = resolveCompactionPolicy({
      contextWindow: 200_000,
      autoCompactPercentage: 80,
    });
    const inlineExt = createPiContextEngineeringExtension({
      store,
      policy: { ...policy, microCompactTriggerTokens: 500 },
      onCompactionReceipt: (r) => receipts.push(r),
    });

    const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
    const mockPi = {
      on(event: string, fn: (event: unknown, ctx: unknown) => unknown) {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
    };
    if (typeof inlineExt === 'function') {
      await inlineExt(mockPi as never);
    } else {
      await inlineExt.factory(mockPi as never);
    }

    // 1) tool_result offloading + read_tool_output tool roundtrip
    const bigLines = Array.from({ length: 300 }, (_, i) => `coding-row-${i + 1}: val=${i}`).join('\n');
    const toolResultHandler = handlers.get('tool_result')![0]!;
    const offloadedEvent = (await toolResultHandler(
      {
        type: 'tool_result',
        toolName: 'bash',
        toolCallId: 'tc-1',
        content: [{ type: 'text', text: bigLines }],
        isError: false,
      },
      {},
    )) as { content: Array<{ type: string; text: string }> };
    const parsedTag = parseOffloadTag(offloadedEvent.content[0]!.text);
    expect(parsedTag?.id).toMatch(/^off_[a-f0-9]{16}$/);

    const readTool = createPiReadToolOutputTool(store);
    const readRes = await readTool.execute(
      'tc-read',
      { offload_id: parsedTag!.id, offset_lines: 200, limit_lines: 3 },
      new AbortController().signal,
      undefined,
      {} as never,
    );
    expect((readRes.content[0] as { text: string }).text).toContain(
      '201: coding-row-201: val=200',
    );

    // 2) context event micro-compaction above 500-token threshold
    const contextHandler = handlers.get('context')![0]!;
    const contextMessages = [
      { role: 'user', content: 'Run tests' },
      {
        role: 'toolResult',
        toolName: 'bash',
        toolCallId: 'tc-1',
        content: [{ type: 'text', text: offloadedEvent.content[0]!.text }],
      },
      // 4 newer tool results so index 1 gets micro-compacted
      ...Array.from({ length: 4 }, (_, i) => ({
        role: 'toolResult',
        toolName: 'read',
        toolCallId: `tc-recent-${i}`,
        content: [{ type: 'text', text: 'recent' }],
      })),
    ];
    const ctxRes = (await contextHandler(
      { type: 'context', messages: contextMessages },
      {},
    )) as { messages: typeof contextMessages };
    expect(ctxRes.messages[1]!.content[0]!.text).toContain(
      `offload_id="${parsedTag!.id}"`,
    );

    // 3) session_before_compact overflow fallback when model call fails
    const compactHandler = handlers.get('session_before_compact')![0]!;
    const compactRes = (await compactHandler(
      {
        type: 'session_before_compact',
        reason: 'overflow',
        willRetry: true,
        signal: new AbortController().signal,
        preparation: {
          firstKeptEntryId: 'entry-keep-1',
          tokensBefore: 190_000,
          isSplitTurn: false,
          turnPrefixMessages: [],
          messagesToSummarize: [
            { role: 'user', content: 'Check logs', timestamp: Date.now() },
            {
              role: 'toolResult',
              toolCallId: 'tc-1',
              toolName: 'bash',
              isError: false,
              content: [{ type: 'text', text: offloadedEvent.content[0]!.text }],
              timestamp: Date.now(),
            },
          ],
          fileOps: {
            read: new Set(['src/main.ts']),
            edited: new Set(['src/main.ts']),
            written: new Set<string>(),
          },
        },
      },
      {
        model: { maxTokens: 4096 },
        modelRegistry: {
          complete: vi.fn().mockRejectedValue(new Error('summarizer unavailable')),
        },
      },
    )) as { compaction: { summary: string; details: { offloadIds: string[] } } };

    expect(compactRes.compaction.summary).toContain(parsedTag!.id);
    expect(compactRes.compaction.summary).toContain('src/main.ts');
    expect(compactRes.compaction.details.offloadIds).toContain(parsedTag!.id);
    expect(receipts[0]!.mode).toBe('extractive_fallback');
    expect(receipts[0]!.anchorRecallRate).toBe(1);
  });
});
