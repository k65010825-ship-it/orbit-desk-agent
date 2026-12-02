import path from 'node:path';
import type { Context as ChordContext, JsonValue } from '@earendil-works/chord';
import { Type } from '@earendil-works/pi-ai';
import {
  AgentDoc,
  defineTool,
  type CompactionHooks,
  type ConversationId,
  type ToolHooks,
} from '@earendil-works/pi-durable';
import { STORE_DIR } from '../config.js';
import { logger } from '../logger.js';
import {
  READ_TOOL_OUTPUT_TOOL_NAME,
  SessionToolOutputStore,
  sanitizeSessionStoreKey,
} from '../context-engineering/tool-output-offload.js';
import {
  estimateMessageArrayTokens,
  type ContextMessageLike,
} from '../context-engineering/micro-compaction.js';
import {
  buildCompactionReceipt,
  buildExtractiveFallbackSummary,
  buildStructuredSummarizationPrompt,
  extractCompactionAnchors,
  verifyAndRepairCompactionSummary,
  type CompactionReceipt,
} from '../context-engineering/structured-compaction.js';

export const DURABLE_CONTEXT_ENGINEERING_TOOLS = [
  READ_TOOL_OUTPUT_TOOL_NAME,
] as const;

const COMPACTION_MEMO_KEY = 'miniclaw.compaction.structured.v1';

interface CompactionMemoPayload {
  [key: string]: JsonValue;
  summary: string;
  receipt: CompactionReceipt & Record<string, JsonValue>;
}

export type DurableAuthorizeTool = (
  tool: string,
  api: { conversationId: ConversationId; taskId: number },
) => Promise<() => void>;

export function createDurableToolOutputStore(
  sessionId: string,
  baseDir = path.join(STORE_DIR, 'durable-sessions'),
): SessionToolOutputStore {
  return new SessionToolOutputStore({
    storeDir: path.join(
      baseDir,
      `${sanitizeSessionStoreKey(sessionId)}.offloads`,
    ),
    sessionId,
  });
}

export function createDurableReadToolOutputTool(deps: {
  store: SessionToolOutputStore;
  authorizeTool: DurableAuthorizeTool;
}) {
  return defineTool({
    name: READ_TOOL_OUTPUT_TOOL_NAME,
    description:
      'Read a bounded line slice or keyword search match from a large offloaded tool output referenced by offload_id.',
    parameters: Type.Object(
      {
        offload_id: Type.String({
          minLength: 8,
          maxLength: 64,
          pattern: '^[a-z0-9_-]{8,64}$',
        }),
        offset_lines: Type.Optional(Type.Integer({ minimum: 1 })),
        limit_lines: Type.Optional(Type.Integer({ minimum: 1, maximum: 300 })),
        query: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
      },
      { additionalProperties: false },
    ),
    replay: 'safe',
    async execute(args, api) {
      const verify = await deps.authorizeTool(READ_TOOL_OUTPUT_TOOL_NAME, api);
      const slice = deps.store.readOffload({
        offloadId: args.offload_id,
        offsetLines: args.offset_lines,
        limitLines: args.limit_lines,
        query: args.query,
      });
      verify();
      const header = slice.matchCount !== undefined
        ? `[offload_id=${slice.offloadId} tool=${slice.toolName} query_matches=${slice.matchCount} showing=${slice.startLine}-${slice.endLine} hasMore=${slice.hasMore}]`
        : `[offload_id=${slice.offloadId} tool=${slice.toolName} lines=${slice.startLine}-${slice.endLine}/${slice.totalLines} bytes=${slice.totalBytes} hasMore=${slice.hasMore}]`;
      const text = slice.content ? `${header}\n${slice.content}` : `${header}\n(empty)`;
      return {
        output: [{ type: 'text' as const, text }],
      };
    },
  });
}

export function createDurableAfterToolOffloader(deps: {
  store: SessionToolOutputStore;
  canOfferReadTool: () => boolean;
  onOffloaded?: (event: {
    toolName: string;
    offloadId: string;
    totalBytes: number;
    previewBytes: number;
  }) => void;
}): NonNullable<ToolHooks['afterTool']> {
  return (call, result) => {
    // Nested calls feed structuredOutput to parent programs, not transcript context.
    if (call.parent !== undefined) return undefined;
    if (!deps.canOfferReadTool()) return undefined;
    if (call.name === READ_TOOL_OUTPUT_TOOL_NAME) return undefined;
    if (!Array.isArray(result.output) || result.output.length === 0) {
      return undefined;
    }

    const textParts: string[] = [];
    const nonTextParts: typeof result.output[number][] = [];
    for (const part of result.output) {
      if (part.type === 'text' && typeof part.text === 'string') {
        textParts.push(part.text);
      } else {
        nonTextParts.push(part);
      }
    }
    if (textParts.length === 0) return undefined;

    const joined = textParts.join('\n');
    const offloaded = deps.store.maybeOffloadText({
      toolName: call.name,
      callId: call.id,
      text: joined,
      isError: result.isError === true,
    });
    if (!offloaded.offloaded) return undefined;

    deps.onOffloaded?.({
      toolName: call.name,
      offloadId: offloaded.offloadId,
      totalBytes: offloaded.metadata.totalBytes,
      previewBytes: Buffer.byteLength(offloaded.previewText, 'utf8'),
    });

    return {
      ...result,
      output: [
        { type: 'text' as const, text: offloaded.previewText },
        ...nonTextParts,
      ],
    };
  };
}

function cleanAssistantSummary(message: {
  stopReason: string;
  content: ReadonlyArray<{ type: string; text?: string }>;
}): string | undefined {
  if (
    message.stopReason !== 'stop' ||
    message.content.some((block) => block.type === 'toolCall')
  ) {
    return undefined;
  }
  const text = message.content
    .filter(
      (block): block is { type: 'text'; text: string } =>
        block.type === 'text' && typeof block.text === 'string',
    )
    .map((block) => block.text)
    .join('\n')
    .trim();
  return text.length > 0 ? text : undefined;
}

export function createDurableBeforeCompactHandler(deps: {
  sessionId: string;
  modelRef: { provider: string; modelId: string };
  contextWindow: number;
  isCollaborationTree: () => boolean;
  onReceipt?: (receipt: CompactionReceipt) => void;
}): NonNullable<CompactionHooks['beforeCompact']> {
  return async (compaction, api, context: ChordContext) => {
    const cached = await api.memo<CompactionMemoPayload>(
      COMPACTION_MEMO_KEY,
      context,
    );
    if (cached && typeof cached.summary === 'string' && cached.summary) {
      return { summary: cached.summary };
    }

    const startedAt = Date.now();
    const messages = compaction.messages as unknown as readonly ContextMessageLike[];
    const anchors = extractCompactionAnchors(messages);
    const tokensBefore = estimateMessageArrayTokens(messages);

    const finalizeAndMemo = async (
      summary: string,
      receipt: CompactionReceipt,
    ): Promise<{ summary: string }> => {
      const payload: CompactionMemoPayload = {
        summary,
        receipt: receipt as CompactionReceipt & Record<string, JsonValue>,
      };
      const pinned = await api.memo<CompactionMemoPayload>(
        COMPACTION_MEMO_KEY,
        payload,
        context,
      );
      deps.onReceipt?.(receipt);
      return { summary: pinned.summary };
    };

    const agentState = await api.snapshot(AgentDoc, api.conversationId, context);
    const ref = agentState?.model ?? deps.modelRef;
    const resolvedModel = api.models.getModel(ref.provider, ref.modelId);

    // Collaboration threads carry frame proofs built only inside GenerationTask.beforeRequest.
    // CompactionTask must never invoke an out-of-band LLM call in that mode.
    if (deps.isCollaborationTree() || !resolvedModel) {
      const summary = buildExtractiveFallbackSummary({
        messages,
        anchors,
        reason: compaction.reason,
        instructions: compaction.instructions,
      });
      const receipt = buildCompactionReceipt({
        reason: compaction.reason,
        mode: 'extractive_fallback',
        tokensBefore,
        summaryText: summary,
        anchors,
        anchorsPreservedBeforeRepair: anchors.offloadRefs.length + anchors.modifiedFiles.length,
        anchorsRepaired: 0,
        durationMs: Date.now() - startedAt,
      });
      return finalizeAndMemo(summary, receipt);
    }

    const maxTranscriptChars = Math.max(
      12_000,
      Math.floor(deps.contextWindow * 0.65) * 4,
    );
    const { systemPrompt, userPrompt } = buildStructuredSummarizationPrompt({
      messages,
      anchors,
      maxTranscriptChars,
      instructions: compaction.instructions,
    });
    const now = Date.now();
    const maxTokens = Math.min(
      4_096,
      resolvedModel.maxTokens > 0 ? resolvedModel.maxTokens : 4_096,
    );

    try {
      const response = await api.models.completeSimple(
        resolvedModel,
        {
          messages: [
            { role: 'system', content: systemPrompt, timestamp: now },
            {
              role: 'user',
              content: [{ type: 'text', text: userPrompt }],
              timestamp: now,
            },
          ],
        },
        {
          cacheRetention: 'none',
          maxTokens,
          signal: context.abortSignal,
        },
      );

      if (context.abortSignal?.aborted) {
        throw new Error('Compaction aborted');
      }

      const rawSummary = cleanAssistantSummary(response);
      if (rawSummary) {
        const repaired = verifyAndRepairCompactionSummary(rawSummary, anchors);
        const receipt = buildCompactionReceipt({
          reason: compaction.reason,
          mode: 'llm_structured',
          tokensBefore,
          summaryText: repaired.summary,
          anchors,
          anchorsPreservedBeforeRepair: repaired.anchorsPreservedBeforeRepair,
          anchorsRepaired: repaired.anchorsRepaired,
          durationMs: Date.now() - startedAt,
        });
        return finalizeAndMemo(repaired.summary, receipt);
      }
    } catch (error) {
      if (context.abortSignal?.aborted) {
        throw error;
      }
      logger.warn(
        { sessionId: deps.sessionId, reason: compaction.reason, err: error },
        'Structured LLM compaction call failed',
      );
    }

    // L3 recovery: overflow must never deadlock behind a failing summarizer.
    if (compaction.reason === 'overflow') {
      const summary = buildExtractiveFallbackSummary({
        messages,
        anchors,
        reason: compaction.reason,
        instructions: compaction.instructions,
      });
      const receipt = buildCompactionReceipt({
        reason: compaction.reason,
        mode: 'extractive_fallback',
        tokensBefore,
        summaryText: summary,
        anchors,
        anchorsPreservedBeforeRepair: anchors.offloadRefs.length + anchors.modifiedFiles.length,
        anchorsRepaired: 0,
        durationMs: Date.now() - startedAt,
      });
      return finalizeAndMemo(summary, receipt);
    }

    // Let Pi Durable's native CompactionTask summarize/retry phases handle transient
    // threshold or manual summarization failures.
    return undefined;
  };
}
