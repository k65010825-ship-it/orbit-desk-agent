import { describe, expect, test, vi } from 'vitest';
import type { AssistantMessage, ProviderStreams } from '@earendil-works/pi-ai';
import { AssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream';
import { isContextOverflow } from '@earendil-works/pi-ai/utils/overflow';
import {
  resolveCompactionPolicy,
  resolveModelContextWindow,
} from '../src/context-engineering/compaction-policy.js';
import {
  resolveCompactionPolicy as resolveContainerCompactionPolicy,
  resolveModelContextWindow as resolveContainerModelContextWindow,
} from '../container/agent-runner/src/context-engineering/compaction-policy.js';
import {
  applyMicroCompaction,
  type ContextMessageLike,
} from '../src/context-engineering/micro-compaction.js';
import {
  buildCompactionReceipt,
  buildExtractiveFallbackSummary,
  buildStructuredSummarizationPrompt,
  extractCompactionAnchors,
  verifyAndRepairCompactionSummary,
} from '../src/context-engineering/structured-compaction.js';
import { meteredModelApi } from '../src/personal-agent/metered-model-api.js';

describe('Phase 3 L1-L3: policy, micro-compaction, structured anchors, and overflow recovery', () => {
  test('resolves [1m], Claude 200K, Gemini 1M, custom window, and percentage thresholds identically across cores', () => {
    expect(resolveModelContextWindow('claude-sonnet-4[1m]')).toBe(1_000_000);
    expect(resolveModelContextWindow('claude-sonnet-4-20250514')).toBe(200_000);
    expect(resolveModelContextWindow('gemini-2.5-pro')).toBe(1_000_000);
    expect(
      resolveModelContextWindow('custom-model', { customWindow: '262144' }),
    ).toBe(262_144);
    expect(resolveModelContextWindow('custom-model')).toBe(128_000);
    expect(
      resolveContainerModelContextWindow('claude-sonnet-4[1m]', {
        defaultWindow: 200_000,
      }),
    ).toBe(1_000_000);

    const pctPolicy = resolveCompactionPolicy({
      contextWindow: 128_000,
      autoCompactPercentage: 80,
      autoCompactWindow: 200_000,
    });
    expect(pctPolicy).toEqual(
      resolveContainerCompactionPolicy({
        contextWindow: 128_000,
        autoCompactPercentage: 80,
        autoCompactWindow: 200_000,
      }),
    );
    expect(pctPolicy.source).toBe('percentage');
    expect(pctPolicy.blockingTriggerTokens).toBe(102_400);
    expect(pctPolicy.reserveTokens).toBe(25_600);
    expect(pctPolicy.microCompactTriggerTokens).toBe(61_440);

    const winPolicy = resolveCompactionPolicy({
      contextWindow: 200_000,
      autoCompactPercentage: 0,
      autoCompactWindow: 300_000, // clamped to 90% = 180_000
    });
    expect(winPolicy.source).toBe('window');
    expect(winPolicy.blockingTriggerTokens).toBe(180_000);
    expect(winPolicy.reserveTokens).toBe(20_000);
  });

  test('L1 micro-compaction is a no-op below soft threshold (prompt cache stable) and prunes stale tool results above it', () => {
    const messages: ContextMessageLike[] = [
      { role: 'user', content: 'Analyze logs and fix bug in src/app.ts' },
    ];
    for (let i = 0; i < 8; i++) {
      messages.push({
        role: 'assistant',
        content: [
          {
            type: 'toolCall',
            id: `call-${i}`,
            name: 'read_workspace_file',
            arguments: { path: `logs/part-${i}.log` },
          },
        ],
      });
      messages.push({
        role: 'toolResult',
        toolCallId: `call-${i}`,
        toolName: 'read_workspace_file',
        content: [
          {
            type: 'text',
            text:
              i === 1
                ? `<tool_output_offload id="off_abcdef1234567890" tool="read_workspace_file" bytes="24000" lines="500">\npreview line 1\n</tool_output_offload>\n${'p'.repeat(1_400)}`
                : `Chunk ${i}: ` + 'data-'.repeat(450),
          },
        ],
      });
    }

    // Below soft threshold -> zero mutation
    const untouched = applyMicroCompaction(messages, {
      triggerTokens: 50_000,
    });
    expect(untouched.applied).toBe(false);
    expect(untouched.stats.prunedCount).toBe(0);
    expect(untouched.messages).toEqual(messages);

    // Above soft threshold -> older 4 tool results pruned, last 4 preserved verbatim
    const pruned = applyMicroCompaction(messages, {
      triggerTokens: 2_500,
      keepRecentToolResults: 4,
    });
    expect(pruned.applied).toBe(true);
    expect(pruned.stats.prunedCount).toBe(4);
    expect(pruned.stats.bytesSaved).toBeGreaterThan(7_000);
    expect(pruned.stats.estimatedTokensAfter).toBeLessThan(
      pruned.stats.estimatedTokensBefore * 0.65,
    );

    // Preserves offload_id in tombstone for offloaded stale toolResult
    const compactedOffloadText = (
      pruned.messages[4]!.content as Array<{ text: string }>
    )[0]!.text;
    expect(compactedOffloadText).toContain('offload_id="off_abcdef1234567890"');
    expect(compactedOffloadText).toContain('read_tool_output');

    // Last 4 tool results remain untouched
    for (const idx of [10, 12, 14, 16]) {
      expect(pruned.messages[idx]).toEqual(messages[idx]);
    }
  });

  test('L2 structured compaction extracts hard anchors, repairs dropped LLM anchors to 100% recall, and emits receipt', () => {
    const history: ContextMessageLike[] = [
      {
        role: 'user',
        content:
          '<effective_skills_index>{"skills":[]}</effective_skills_index>\n\nImplement auth fix in src/auth.ts',
      },
      {
        role: 'assistant',
        content: [
          {
            type: 'toolCall',
            id: 'c1',
            name: 'read_workspace_file',
            arguments: { path: 'src/auth.ts' },
          },
          {
            type: 'toolCall',
            id: 'c2',
            name: 'edit',
            arguments: { path: 'src/auth.ts' },
          },
        ],
      },
      {
        role: 'toolResult',
        toolCallId: 'c1',
        toolName: 'read_workspace_file',
        content: [
          {
            type: 'text',
            text: '<tool_output_offload id="off_1122334455667788" tool="read_workspace_file" bytes="18000" lines="320">\nhead\n</tool_output_offload>',
          },
        ],
      },
      {
        role: 'toolResult',
        toolCallId: 'c2',
        toolName: 'edit',
        isError: true,
        content: [
          {
            type: 'text',
            text: 'TypeError: target block not found at line 44',
          },
        ],
      },
    ];

    const anchors = extractCompactionAnchors(history);
    expect(anchors.modifiedFiles).toEqual(['src/auth.ts']);
    expect(anchors.offloadRefs.map((r) => r.id)).toEqual([
      'off_1122334455667788',
    ]);
    expect(anchors.unresolvedErrors[0]).toContain('target block not found');
    expect(anchors.userGoals[0]).toContain('Implement auth fix');

    const prompt = buildStructuredSummarizationPrompt({
      messages: history,
      anchors,
      maxTranscriptChars: 8_000,
    });
    expect(prompt.userPrompt).toContain('off_1122334455667788');
    expect(prompt.userPrompt).toContain('src/auth.ts');

    // Simulate a forgetful LLM summary that dropped both offload_id and modified file
    const lazySummary =
      '## Goal\nFix authentication bug.\n\n## Progress\n- Investigated issue.';
    const repaired = verifyAndRepairCompactionSummary(lazySummary, anchors);
    expect(repaired.anchorCount).toBe(2);
    expect(repaired.anchorsPreservedBeforeRepair).toBe(0);
    expect(repaired.anchorsRepaired).toBe(2);
    expect(repaired.summary).toContain('## Preserved Runtime Anchors');
    expect(repaired.summary).toContain('off_1122334455667788');
    expect(repaired.summary).toContain('src/auth.ts');

    const receipt = buildCompactionReceipt({
      reason: 'threshold',
      mode: 'llm_structured',
      tokensBefore: 12_000,
      summaryText: repaired.summary,
      anchors,
      anchorsPreservedBeforeRepair: repaired.anchorsPreservedBeforeRepair,
      anchorsRepaired: repaired.anchorsRepaired,
      durationMs: 42,
    });
    expect(receipt.anchorRecallRate).toBe(1);
    expect(receipt.compressionRatio).toBeLessThan(0.1);
    expect(receipt.tokensSaved).toBeGreaterThan(10_000);
  });

  test('L3 extractive fallback and proxy error normalization keep overflow recovery unblocked', async () => {
    const anchors = extractCompactionAnchors([
      { role: 'user', content: 'Refactor retry loop in src/retry.ts' },
      {
        role: 'assistant',
        content: [
          {
            type: 'toolCall',
            id: 'c-w',
            name: 'write',
            arguments: { path: 'src/retry.ts' },
          },
        ],
      },
      {
        role: 'toolResult',
        toolCallId: 'c-log',
        toolName: 'bash',
        content: [
          {
            type: 'text',
            text: '<tool_output_offload id="off_9988776655443322" tool="bash" bytes="32000" lines="640">\ntrace\n</tool_output_offload>',
          },
        ],
      },
    ]);
    const fallback = buildExtractiveFallbackSummary({
      messages: [{ role: 'user', content: 'Refactor retry loop in src/retry.ts' }],
      anchors,
      reason: 'overflow',
    });
    expect(fallback).toContain('src/retry.ts');
    expect(fallback).toContain('off_9988776655443322');
    expect(fallback).toContain('overflow extractive fallback');

    // Verify meteredModelApi + normalizeErrorMessage bridges Chinese/custom proxy
    // overflow errors to pi-ai's isContextOverflow() detection.
    const failingBase: ProviderStreams = {
      streamSimple() {
        const s = new AssistantMessageEventStream();
        queueMicrotask(() =>
          s.push({
            type: 'error',
            reason: 'error',
            error: {
              role: 'assistant',
              content: [],
              api: 'openai-completions',
              provider: 'custom',
              model: 'proxy-model',
              stopReason: 'error',
              errorMessage: '请求失败：输入上下文长度超出限制，请精简对话历史',
              usage: {
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 0,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
              },
              timestamp: Date.now(),
            } as AssistantMessage,
          }),
        );
        return s;
      },
      stream() {
        return this.streamSimple({} as never, {} as never, {});
      },
    };

    const metered = meteredModelApi(
      failingBase,
      vi.fn(),
      vi.fn(),
      undefined,
      undefined,
      {
        normalizeErrorMessage: (outcome) =>
          outcome.errorMessage?.includes('上下文长度超出限制')
            ? `${outcome.errorMessage} [context_length_exceeded]`
            : null,
      },
    );
    const stream = metered.streamSimple(
      {
        id: 'proxy-model',
        name: 'proxy-model',
        api: 'openai-completions',
        provider: 'custom',
        baseUrl: 'http://127.0.0.1:1/v1',
        reasoning: false,
        input: ['text'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128_000,
        maxTokens: 4096,
      },
      { messages: [] } as never,
      {},
    );
    const result = await stream.result();
    expect(result.stopReason).toBe('error');
    expect(result.errorMessage).toContain('上下文长度超出限制');
    expect(isContextOverflow(result, 128_000)).toBe(true);
  });
});
