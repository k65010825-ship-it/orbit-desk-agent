import { parseOffloadTag } from './tool-output-offload.js';

export interface ContextContentBlock {
  type: string;
  text?: string;
  id?: string;
  name?: string;
  arguments?: unknown;
}

export interface ContextMessageLike {
  role: string;
  content: string | readonly ContextContentBlock[];
  toolName?: string;
  toolCallId?: string;
  isError?: boolean;
}

export interface MicroCompactionOptions {
  /** Soft trigger threshold in estimated tokens. Below this, returns untouched messages. */
  triggerTokens: number;
  /** Number of newest tool results to keep verbatim (default: 4). */
  keepRecentToolResults?: number;
  /** Minimum UTF-8 byte length before a stale non-error tool result is pruned (default: 1024). */
  minResultBytesToPrune?: number;
  /** Minimum UTF-8 byte length before a stale error tool result is pruned (default: 2048). */
  minErrorBytesToPrune?: number;
  /** Force pruning regardless of triggerTokens (mainly for tests/overflow recovery). */
  force?: boolean;
}

export interface MicroCompactionStats {
  estimatedTokensBefore: number;
  estimatedTokensAfter: number;
  prunedCount: number;
  bytesSaved: number;
  preservedRecentCount: number;
}

export interface MicroCompactionResult<M extends ContextMessageLike> {
  messages: M[];
  applied: boolean;
  stats: MicroCompactionStats;
}

const DEFAULT_KEEP_RECENT_TOOL_RESULTS = 4;
const DEFAULT_MIN_RESULT_BYTES_TO_PRUNE = 1_024;
const DEFAULT_MIN_ERROR_BYTES_TO_PRUNE = 2_048;
const TOMBSTONE_HEAD_CHARS = 240;

function extractMessageText(content: ContextMessageLike['content']): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter(
      (block): block is ContextContentBlock & { text: string } =>
        !!block && block.type === 'text' && typeof block.text === 'string',
    )
    .map((block) => block.text)
    .join('\n');
}

function estimateSingleMessageTokens(message: ContextMessageLike): number {
  let chars = 0;
  let imageCount = 0;
  if (typeof message.content === 'string') {
    chars += Buffer.byteLength(message.content, 'utf8');
  } else if (Array.isArray(message.content)) {
    for (const block of message.content) {
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'image') {
        imageCount++;
      } else if (block.type === 'text' && typeof block.text === 'string') {
        chars += Buffer.byteLength(block.text, 'utf8');
      } else if (block.type === 'toolCall') {
        chars += Buffer.byteLength(
          `${block.name ?? ''}${JSON.stringify(block.arguments ?? {})}`,
          'utf8',
        );
      } else {
        chars += Buffer.byteLength(JSON.stringify(block), 'utf8');
      }
    }
  }
  return 16 + Math.ceil(chars / 4) + imageCount * 1_000;
}

/** Conservative chars/4 + per-message overhead token estimator for pre-flight budgets. */
export function estimateMessageArrayTokens(
  messages: readonly ContextMessageLike[],
): number {
  let total = 0;
  for (const message of messages) {
    total += estimateSingleMessageTokens(message);
  }
  return total;
}

function countLines(text: string): number {
  if (!text) return 0;
  let count = 1;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) count++;
  }
  return count;
}

function buildTombstoneText(
  message: ContextMessageLike,
  rawText: string,
): string {
  const toolName =
    typeof message.toolName === 'string' && message.toolName.trim()
      ? message.toolName.trim()
      : 'tool';
  const offload = parseOffloadTag(rawText);
  if (offload) {
    const bytes = offload.bytes ?? Buffer.byteLength(rawText, 'utf8');
    const lines = offload.lines ?? countLines(rawText);
    return `[Micro-compacted tool_result (${toolName}): ${bytes}B / ${lines} lines offloaded as offload_id="${offload.id}". Call read_tool_output(offload_id="${offload.id}") to re-read.]`;
  }
  const bytes = Buffer.byteLength(rawText, 'utf8');
  const lines = countLines(rawText);
  const compactHead = rawText
    .slice(0, TOMBSTONE_HEAD_CHARS)
    .replace(/\s+/g, ' ')
    .trim();
  return `[Micro-compacted tool_result (${toolName}): ${bytes}B / ${lines} lines collapsed to save context. Head preview: "${compactHead}"${rawText.length > TOMBSTONE_HEAD_CHARS ? '...' : ''}]`;
}

/**
 * Layer 1: Zero-LLM, budget-gated micro-compaction.
 * Returns messages untouched below `triggerTokens` to preserve prompt cache prefixes.
 * Above threshold, folds older large `toolResult` bodies into compact tombstones while
 * preserving the last `keepRecentToolResults`, active-turn tool results, images, and offload IDs.
 */
export function applyMicroCompaction<M extends ContextMessageLike>(
  messages: readonly M[],
  options: MicroCompactionOptions,
): MicroCompactionResult<M> {
  const keepRecentToolResults = options.keepRecentToolResults ?? DEFAULT_KEEP_RECENT_TOOL_RESULTS;
  const minResultBytes = options.minResultBytesToPrune ?? DEFAULT_MIN_RESULT_BYTES_TO_PRUNE;
  const minErrorBytes = options.minErrorBytesToPrune ?? DEFAULT_MIN_ERROR_BYTES_TO_PRUNE;

  const estimatedTokensBefore = estimateMessageArrayTokens(messages);
  if (!options.force && estimatedTokensBefore < options.triggerTokens) {
    return {
      messages: [...messages],
      applied: false,
      stats: {
        estimatedTokensBefore,
        estimatedTokensAfter: estimatedTokensBefore,
        prunedCount: 0,
        bytesSaved: 0,
        preservedRecentCount: 0,
      },
    };
  }

  let latestAssistantIndex = -1;
  const toolResultIndices: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!;
    if (msg.role === 'assistant') latestAssistantIndex = i;
    if (msg.role === 'toolResult') toolResultIndices.push(i);
  }

  const protectedIndices = new Set<number>();
  let recentCount = 0;
  for (let i = toolResultIndices.length - 1; i >= 0; i--) {
    const idx = toolResultIndices[i]!;
    if (
      (latestAssistantIndex >= 0 && idx > latestAssistantIndex) ||
      recentCount < keepRecentToolResults
    ) {
      protectedIndices.add(idx);
      recentCount++;
    }
  }

  let prunedCount = 0;
  let bytesSaved = 0;
  const nextMessages = messages.map((msg, idx) => {
    if (msg.role !== 'toolResult' || protectedIndices.has(idx)) {
      return msg;
    }
    const rawText = extractMessageText(msg.content);
    if (!rawText) return msg;
    if (rawText.startsWith('[Micro-compacted tool_result (')) {
      return msg;
    }
    const rawBytes = Buffer.byteLength(rawText, 'utf8');
    const threshold = msg.isError === true ? minErrorBytes : minResultBytes;
    if (rawBytes < threshold) return msg;

    const tombstone = buildTombstoneText(msg, rawText);
    const tombstoneBytes = Buffer.byteLength(tombstone, 'utf8');
    if (tombstoneBytes >= rawBytes) return msg;

    prunedCount++;
    bytesSaved += rawBytes - tombstoneBytes;

    if (typeof msg.content === 'string') {
      return { ...msg, content: tombstone } as M;
    }
    const nonTextBlocks = Array.isArray(msg.content)
      ? msg.content.filter((block) => block && block.type !== 'text')
      : [];
    return {
      ...msg,
      content: [{ type: 'text', text: tombstone }, ...nonTextBlocks],
    } as M;
  });

  if (prunedCount === 0) {
    return {
      messages: [...messages],
      applied: false,
      stats: {
        estimatedTokensBefore,
        estimatedTokensAfter: estimatedTokensBefore,
        prunedCount: 0,
        bytesSaved: 0,
        preservedRecentCount: protectedIndices.size,
      },
    };
  }

  const estimatedTokensAfter = estimateMessageArrayTokens(nextMessages);
  return {
    messages: nextMessages,
    applied: true,
    stats: {
      estimatedTokensBefore,
      estimatedTokensAfter,
      prunedCount,
      bytesSaved,
      preservedRecentCount: protectedIndices.size,
    },
  };
}
