import {
  convertToLlm,
  defineTool,
  type InlineExtension,
  type ToolDefinition,
} from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import type { ResolvedCompactionPolicy } from './compaction-policy.js';
import {
  applyMicroCompaction,
  estimateMessageArrayTokens,
  type ContextMessageLike,
} from './micro-compaction.js';
import {
  buildCompactionReceipt,
  buildExtractiveFallbackSummary,
  buildStructuredSummarizationPrompt,
  extractCompactionAnchors,
  verifyAndRepairCompactionSummary,
  type CompactionReceipt,
} from './structured-compaction.js';
import {
  READ_TOOL_OUTPUT_TOOL_NAME,
  type SessionToolOutputStore,
} from './tool-output-offload.js';

export function createPiReadToolOutputTool(
  store: SessionToolOutputStore,
): ToolDefinition<any> {
  return defineTool({
    name: READ_TOOL_OUTPUT_TOOL_NAME,
    label: 'Read Tool Output',
    description:
      'Read a bounded line slice or keyword search match from a large offloaded tool output referenced by offload_id.',
    parameters: Type.Object({
      offload_id: Type.String({
        minLength: 8,
        maxLength: 64,
        pattern: '^[a-z0-9_-]{8,64}$',
      }),
      offset_lines: Type.Optional(Type.Integer({ minimum: 1 })),
      limit_lines: Type.Optional(Type.Integer({ minimum: 1, maximum: 300 })),
      query: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
    }),
    execute: async (_toolCallId, rawParams) => {
      const params = rawParams as {
        offload_id: string;
        offset_lines?: number;
        limit_lines?: number;
        query?: string;
      };
      const slice = store.readOffload({
        offloadId: params.offload_id,
        offsetLines: params.offset_lines,
        limitLines: params.limit_lines,
        query: params.query,
      });
      const header =
        slice.matchCount !== undefined
          ? `[offload_id=${slice.offloadId} tool=${slice.toolName} query_matches=${slice.matchCount} showing=${slice.startLine}-${slice.endLine} hasMore=${slice.hasMore}]`
          : `[offload_id=${slice.offloadId} tool=${slice.toolName} lines=${slice.startLine}-${slice.endLine}/${slice.totalLines} bytes=${slice.totalBytes} hasMore=${slice.hasMore}]`;
      const text = slice.content ? `${header}\n${slice.content}` : `${header}\n(empty)`;
      return {
        content: [{ type: 'text', text }],
        details: {
          offloadId: slice.offloadId,
          totalLines: slice.totalLines,
          totalBytes: slice.totalBytes,
          startLine: slice.startLine,
          endLine: slice.endLine,
          hasMore: slice.hasMore,
        },
      };
    },
  });
}

function cleanSummaryFromAssistant(message: {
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

export function createPiContextEngineeringExtension(options: {
  store: SessionToolOutputStore;
  policy: ResolvedCompactionPolicy;
  canOfferReadTool?: boolean;
  onCompactionReceipt?: (receipt: CompactionReceipt) => void;
}): InlineExtension {
  return {
    name: 'miniclaw-context-engineering',
    factory: (pi) => {
      pi.on('tool_result', (event) => {
        if (options.canOfferReadTool === false) return undefined;
        if (event.toolName === READ_TOOL_OUTPUT_TOOL_NAME) return undefined;
        if (!Array.isArray(event.content) || event.content.length === 0) {
          return undefined;
        }

        const textParts: string[] = [];
        const nonTextParts: typeof event.content = [];
        for (const item of event.content) {
          if (item.type === 'text' && typeof item.text === 'string') {
            textParts.push(item.text);
          } else {
            nonTextParts.push(item);
          }
        }
        if (textParts.length === 0) return undefined;

        const offloaded = options.store.maybeOffloadText({
          toolName: event.toolName,
          callId: event.toolCallId,
          text: textParts.join('\n'),
          isError: event.isError,
        });
        if (!offloaded.offloaded) return undefined;

        return {
          content: [
            { type: 'text', text: offloaded.previewText },
            ...nonTextParts,
          ],
        };
      });

      pi.on('context', (event) => {
        const micro = applyMicroCompaction(
          event.messages as unknown as readonly ContextMessageLike[],
          { triggerTokens: options.policy.microCompactTriggerTokens },
        );
        if (!micro.applied) return undefined;
        return {
          messages: micro.messages as unknown as typeof event.messages,
        };
      });

      pi.on('session_before_compact', async (event, ctx) => {
        const startedAt = Date.now();
        const combined = convertToLlm([
          ...event.preparation.messagesToSummarize,
          ...event.preparation.turnPrefixMessages,
        ]) as unknown as readonly ContextMessageLike[];

        const modifiedSeed = [
          ...new Set([
            ...event.preparation.fileOps.edited,
            ...event.preparation.fileOps.written,
          ]),
        ];
        const anchors = extractCompactionAnchors(combined, {
          readFiles: [...event.preparation.fileOps.read],
          modifiedFiles: modifiedSeed,
          previousSummary: event.preparation.previousSummary,
        });
        const tokensBefore =
          event.preparation.tokensBefore > 0
            ? event.preparation.tokensBefore
            : estimateMessageArrayTokens(combined);

        const maxTranscriptChars = Math.max(
          12_000,
          options.policy.summarizerInputBudgetTokens * 4,
        );
        const { systemPrompt, userPrompt } = buildStructuredSummarizationPrompt({
          messages: combined,
          anchors,
          maxTranscriptChars,
          instructions: event.customInstructions,
        });

        const buildDetails = (receipt: CompactionReceipt) => ({
          readFiles: anchors.readFiles,
          modifiedFiles: anchors.modifiedFiles,
          offloadIds: anchors.offloadRefs.map((ref) => ref.id),
          receipt,
        });

        if (ctx.model && ctx.modelRegistry) {
          const maxTokens = Math.min(
            4_096,
            ctx.model.maxTokens > 0 ? ctx.model.maxTokens : 4_096,
          );
          try {
            const response = await ctx.modelRegistry.complete(
              ctx.model,
              {
                systemPrompt,
                messages: [
                  {
                    role: 'user',
                    content: [{ type: 'text', text: userPrompt }],
                    timestamp: Date.now(),
                  },
                ],
              },
              {
                maxTokens,
                signal: event.signal,
              },
            );
            if (event.signal.aborted) {
              return { cancel: true };
            }
            const rawSummary = cleanSummaryFromAssistant(response);
            if (rawSummary) {
              const repaired = verifyAndRepairCompactionSummary(
                rawSummary,
                anchors,
              );
              const receipt = buildCompactionReceipt({
                reason: event.reason,
                mode: 'llm_structured',
                tokensBefore,
                summaryText: repaired.summary,
                anchors,
                anchorsPreservedBeforeRepair:
                  repaired.anchorsPreservedBeforeRepair,
                anchorsRepaired: repaired.anchorsRepaired,
                durationMs: Date.now() - startedAt,
              });
              options.onCompactionReceipt?.(receipt);
              return {
                compaction: {
                  summary: repaired.summary,
                  firstKeptEntryId: event.preparation.firstKeptEntryId,
                  tokensBefore,
                  estimatedTokensAfter: receipt.estimatedTokensAfter,
                  usage: response.usage,
                  details: buildDetails(receipt),
                },
              };
            }
          } catch {
            if (event.signal.aborted) {
              return { cancel: true };
            }
          }
        }

        if (event.reason === 'overflow') {
          const summary = buildExtractiveFallbackSummary({
            messages: combined,
            anchors,
            reason: event.reason,
            instructions: event.customInstructions,
          });
          const receipt = buildCompactionReceipt({
            reason: event.reason,
            mode: 'extractive_fallback',
            tokensBefore,
            summaryText: summary,
            anchors,
            anchorsPreservedBeforeRepair:
              anchors.offloadRefs.length + anchors.modifiedFiles.length,
            anchorsRepaired: 0,
            durationMs: Date.now() - startedAt,
          });
          options.onCompactionReceipt?.(receipt);
          return {
            compaction: {
              summary,
              firstKeptEntryId: event.preparation.firstKeptEntryId,
              tokensBefore,
              estimatedTokensAfter: receipt.estimatedTokensAfter,
              details: buildDetails(receipt),
            },
          };
        }

        return undefined;
      });
    },
  };
}
