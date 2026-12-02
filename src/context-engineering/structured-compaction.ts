import {
  estimateMessageArrayTokens,
  type ContextContentBlock,
  type ContextMessageLike,
} from './micro-compaction.js';
import {
  parseOffloadTag,
  READ_TOOL_OUTPUT_TOOL_NAME,
} from './tool-output-offload.js';

export type CompactionReason = 'manual' | 'threshold' | 'overflow';

export interface CompactionOffloadRef {
  id: string;
  tool?: string;
  bytes?: number;
  lines?: number;
}

export interface CompactionAnchors {
  offloadRefs: CompactionOffloadRef[];
  readFiles: string[];
  modifiedFiles: string[];
  unresolvedErrors: string[];
  userGoals: string[];
  previousSummary?: string;
}

export interface CompactionReceipt {
  reason: CompactionReason;
  mode: 'llm_structured' | 'extractive_fallback';
  tokensBefore: number;
  estimatedTokensAfter: number;
  compressionRatio: number;
  tokensSaved: number;
  anchorCount: number;
  anchorsPreservedBeforeRepair: number;
  anchorsRepaired: number;
  anchorRecallRate: number;
  offloadRefsCount: number;
  modifiedFilesCount: number;
  durationMs: number;
}

export const STRUCTURED_SUMMARIZATION_SYSTEM_PROMPT =
  'You are a context summarization assistant. Produce a high-density, factually faithful checkpoint summary so the next agent turn can continue seamlessly without losing file paths, offload IDs, constraints, or unresolved errors. Do NOT continue the conversation or answer user questions.';

const READ_FILE_TOOLS = new Set([
  'read',
  'read_workspace_file',
  'read_device_file',
  'read_effective_skill',
  'read_home_file',
  'grep',
  'find',
  'ls',
]);

const WRITE_FILE_TOOLS = new Set([
  'write',
  'edit',
  'write_home_file',
  'create_approved_artifact',
]);

const MAX_READ_FILES = 32;
const MAX_MODIFIED_FILES = 32;
const MAX_OFFLOAD_REFS = 24;
const MAX_ERRORS = 6;
const TOOL_RESULT_SERIALIZE_MAX_CHARS = 1_200;

function readTextFromMessage(message: ContextMessageLike): string {
  if (typeof message.content === 'string') return message.content;
  if (!Array.isArray(message.content)) return '';
  return message.content
    .filter(
      (block): block is ContextContentBlock & { text: string } =>
        !!block && block.type === 'text' && typeof block.text === 'string',
    )
    .map((block) => block.text)
    .join('\n');
}

function stripInjectedBlocks(raw: string): string {
  return raw
    .replace(/<workspace_memory_snapshot(?:\s[^>]*)?>[\s\S]*?<\/workspace_memory_snapshot>/g, '')
    .replace(/<mem0_private_recall(?:\s[^>]*)?>[\s\S]*?<\/mem0_private_recall>/g, '')
    .replace(/<effective_skills_index(?:\s[^>]*)?>[\s\S]*?<\/effective_skills_index>/g, '')
    .trim();
}

function extractFileArg(args: unknown): string | undefined {
  if (!args || typeof args !== 'object') return undefined;
  const rec = args as Record<string, unknown>;
  for (const key of ['path', 'file_path', 'target_path', 'skill_id', 'file']) {
    const val = rec[key];
    if (typeof val === 'string' && val.trim()) {
      return val.trim().slice(0, 260);
    }
  }
  return undefined;
}

function extractInlineMicroCompactedOffload(
  text: string,
): CompactionOffloadRef | null {
  const m = text.match(
    /^\[Micro-compacted tool_result \(([^)]+)\): (\d+)B \/ (\d+) lines offloaded as offload_id="([a-z0-9_-]{8,64})"/,
  );
  if (!m) return null;
  return {
    id: m[4]!,
    tool: m[1],
    bytes: Number(m[2]),
    lines: Number(m[3]),
  };
}

/**
 * Deterministically extract runtime hard anchors (offload refs, read/written paths,
 * unresolved error signatures, prior summary, user goals) before summarization.
 */
export function extractCompactionAnchors(
  messages: readonly ContextMessageLike[],
  seed?: {
    readFiles?: readonly string[];
    modifiedFiles?: readonly string[];
    previousSummary?: string;
  },
): CompactionAnchors {
  const offloadMap = new Map<string, CompactionOffloadRef>();
  const readSet = new Set<string>(seed?.readFiles ?? []);
  const modifiedSet = new Set<string>(seed?.modifiedFiles ?? []);
  const errors: string[] = [];
  const rawUserGoals: string[] = [];
  let previousSummary = seed?.previousSummary?.trim() || undefined;

  for (const message of messages) {
    const text = readTextFromMessage(message);

    if (message.role === 'user' && text) {
      const summaryMatch = text.match(/<summary>\s*([\s\S]*?)\s*<\/summary>/);
      if (summaryMatch?.[1]) {
        previousSummary = summaryMatch[1].trim();
        continue;
      }
      const clean = stripInjectedBlocks(text);
      if (clean) {
        let userText = clean;
        if (clean.startsWith('{')) {
          try {
            const parsed = JSON.parse(clean) as { content?: unknown };
            if (typeof parsed.content === 'string') userText = parsed.content;
          } catch {
            // Keep original text when braces are literal user input.
          }
        }
        const normalized = userText.replace(/\s+/g, ' ').trim();
        if (normalized) {
          rawUserGoals.push(normalized.slice(0, 220));
        }
      }
      continue;
    }

    if (message.role === 'assistant' && Array.isArray(message.content)) {
      for (const block of message.content) {
        if (!block || block.type !== 'toolCall') continue;
        const name = typeof block.name === 'string' ? block.name : '';
        const target = extractFileArg(block.arguments);
        if (!target) continue;
        if (WRITE_FILE_TOOLS.has(name) && modifiedSet.size < MAX_MODIFIED_FILES) {
          modifiedSet.add(target);
        } else if (READ_FILE_TOOLS.has(name) && readSet.size < MAX_READ_FILES) {
          readSet.add(target);
        }
      }
      continue;
    }

    if (message.role === 'toolResult' && text) {
      const offload = parseOffloadTag(text) ?? extractInlineMicroCompactedOffload(text);
      if (offload && !offloadMap.has(offload.id) && offloadMap.size < MAX_OFFLOAD_REFS) {
        offloadMap.set(offload.id, offload);
      }
      if (message.isError === true) {
        const compactErr = text.replace(/\s+/g, ' ').trim().slice(0, 160);
        if (compactErr && !errors.includes(compactErr)) {
          errors.push(compactErr);
          if (errors.length > MAX_ERRORS) errors.shift();
        }
      }
    }
  }

  const userGoals: string[] = [];
  if (rawUserGoals.length > 0) {
    userGoals.push(rawUserGoals[0]!);
    if (rawUserGoals.length > 2) {
      const mid = rawUserGoals[Math.floor(rawUserGoals.length / 2)]!;
      if (!userGoals.includes(mid)) userGoals.push(mid);
    }
    const last = rawUserGoals[rawUserGoals.length - 1]!;
    if (!userGoals.includes(last)) userGoals.push(last);
  }

  return {
    offloadRefs: [...offloadMap.values()],
    readFiles: [...readSet].slice(0, MAX_READ_FILES),
    modifiedFiles: [...modifiedSet].slice(0, MAX_MODIFIED_FILES),
    unresolvedErrors: errors,
    userGoals,
    ...(previousSummary ? { previousSummary } : {}),
  };
}

/**
 * Serialize messages for summarization while capping per-tool-result text and
 * bounding total transcript length (preserving head 30% + tail 68%).
 */
export function serializeMessagesBounded(
  messages: readonly ContextMessageLike[],
  maxChars: number,
): string {
  const parts: string[] = [];
  for (const message of messages) {
    if (message.role === 'user') {
      const text = stripInjectedBlocks(readTextFromMessage(message));
      if (text) parts.push(`[User]: ${text}`);
    } else if (message.role === 'assistant') {
      if (typeof message.content === 'string') {
        if (message.content.trim()) parts.push(`[Assistant]: ${message.content.trim()}`);
        continue;
      }
      if (!Array.isArray(message.content)) continue;
      const texts = message.content
        .filter((b): b is ContextContentBlock & { text: string } => b?.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text.trim())
        .filter(Boolean);
      const calls = message.content
        .filter((b) => b?.type === 'toolCall')
        .map((b) => `${b.name ?? 'tool'}(${JSON.stringify(b.arguments ?? {})})`);
      if (texts.length > 0) parts.push(`[Assistant]: ${texts.join('\n')}`);
      if (calls.length > 0) parts.push(`[Assistant tool calls]: ${calls.join('; ')}`);
    } else if (message.role === 'toolResult') {
      const text = readTextFromMessage(message);
      if (!text) continue;
      const offload = parseOffloadTag(text);
      const toolLabel = typeof message.toolName === 'string' ? ` (${message.toolName})` : '';
      if (text.length <= TOOL_RESULT_SERIALIZE_MAX_CHARS) {
        parts.push(`[Tool result${toolLabel}]: ${text}`);
      } else {
        const header = offload
          ? `[Offload ref: offload_id="${offload.id}" tool="${offload.tool ?? ''}" bytes=${offload.bytes ?? 0}]\n`
          : '';
        const keep = Math.max(200, TOOL_RESULT_SERIALIZE_MAX_CHARS - header.length);
        parts.push(
          `[Tool result${toolLabel}]: ${header}${text.slice(0, keep)}\n[... ${text.length - keep} more chars truncated]`,
        );
      }
    }
  }

  const joined = parts.join('\n\n');
  if (joined.length <= maxChars) return joined;

  const headChars = Math.max(500, Math.floor(maxChars * 0.3));
  const tailChars = Math.max(500, Math.floor(maxChars * 0.68));
  const omitted = joined.length - headChars - tailChars;
  return `${joined.slice(0, headChars)}\n\n[... ${omitted} middle transcript characters omitted to fit summarizer budget ...]\n\n${joined.slice(-tailChars)}`;
}

export function buildStructuredSummarizationPrompt(input: {
  messages: readonly ContextMessageLike[];
  anchors: CompactionAnchors;
  maxTranscriptChars: number;
  instructions?: string;
}): { systemPrompt: string; userPrompt: string } {
  const transcript = serializeMessagesBounded(input.messages, input.maxTranscriptChars);
  const anchorLines: string[] = [];
  if (input.anchors.modifiedFiles.length > 0) {
    anchorLines.push(`- Modified files: ${input.anchors.modifiedFiles.join(', ')}`);
  }
  if (input.anchors.readFiles.length > 0) {
    anchorLines.push(`- Read/inspected files: ${input.anchors.readFiles.join(', ')}`);
  }
  if (input.anchors.offloadRefs.length > 0) {
    anchorLines.push(
      `- Offloaded tool outputs (MUST preserve offload_id values verbatim): ${input.anchors.offloadRefs
        .map((r) => `${r.id}${r.tool ? `(${r.tool})` : ''}`)
        .join(', ')}`,
    );
  }
  if (input.anchors.unresolvedErrors.length > 0) {
    anchorLines.push(
      `- Recent tool errors: ${input.anchors.unresolvedErrors.join(' | ')}`,
    );
  }

  const anchorBlock =
    anchorLines.length > 0
      ? `\n\n<critical_runtime_anchors>\n${anchorLines.join('\n')}\n</critical_runtime_anchors>`
      : '';
  const focus = input.instructions?.trim()
    ? `\n\nAdditional focus instructions: ${input.instructions.trim()}`
    : '';

  const userPrompt = `<conversation>
${transcript}
</conversation>${anchorBlock}

Produce a structured context checkpoint summary using this EXACT format:

## Goal
[User's objective(s) and deliverable criteria.]

## Constraints & Decisions
- [Key requirements, architectural choices, and user constraints]

## Progress
### Done
- [x] [Completed changes/checks]

### In Progress
- [ ] [Active work]

## Active State & Next Steps
1. [Exact next concrete steps]

## File Operations
- Modified: [exact file paths, or "(none)"]
- Read: [exact file paths, or "(none)"]

## Offloaded Tool Outputs
- [Exact offload_id values and what each contains so ${READ_TOOL_OUTPUT_TOOL_NAME}(offload_id=...) can retrieve them, or "(none)"]

## Unresolved Errors & Blockers
- [Exact error signatures / open blockers, or "(none)"]${focus}`;

  return {
    systemPrompt: STRUCTURED_SUMMARIZATION_SYSTEM_PROMPT,
    userPrompt,
  };
}

/**
 * Verify that critical anchors (offload_ids and modified file paths) survived
 * LLM summarization. Append a deterministic `## Preserved Runtime Anchors`
 * section for any dropped items so critical recall stays 100%.
 */
export function verifyAndRepairCompactionSummary(
  rawSummary: string,
  anchors: CompactionAnchors,
): {
  summary: string;
  anchorCount: number;
  anchorsPreservedBeforeRepair: number;
  anchorsRepaired: number;
} {
  const totalCritical = anchors.offloadRefs.length + anchors.modifiedFiles.length;
  if (totalCritical === 0) {
    return {
      summary: rawSummary.trim(),
      anchorCount: 0,
      anchorsPreservedBeforeRepair: 0,
      anchorsRepaired: 0,
    };
  }

  const missingOffloads: CompactionOffloadRef[] = [];
  for (const ref of anchors.offloadRefs) {
    if (!rawSummary.includes(ref.id)) {
      missingOffloads.push(ref);
    }
  }
  const missingFiles: string[] = [];
  for (const file of anchors.modifiedFiles) {
    if (!rawSummary.includes(file)) {
      missingFiles.push(file);
    }
  }

  const anchorsRepaired = missingOffloads.length + missingFiles.length;
  const anchorsPreservedBeforeRepair = totalCritical - anchorsRepaired;
  if (anchorsRepaired === 0) {
    return {
      summary: rawSummary.trim(),
      anchorCount: totalCritical,
      anchorsPreservedBeforeRepair,
      anchorsRepaired: 0,
    };
  }

  const repairLines: string[] = ['', '## Preserved Runtime Anchors'];
  for (const ref of missingOffloads) {
    repairLines.push(
      `- offload_id="${ref.id}" tool="${ref.tool ?? 'unknown'}" bytes=${ref.bytes ?? 'unknown'} lines=${ref.lines ?? 'unknown'} (inspect with ${READ_TOOL_OUTPUT_TOOL_NAME}(offload_id="${ref.id}"))`,
    );
  }
  for (const file of missingFiles) {
    repairLines.push(`- modified_file: \`${file}\``);
  }

  return {
    summary: `${rawSummary.trim()}\n${repairLines.join('\n')}`,
    anchorCount: totalCritical,
    anchorsPreservedBeforeRepair,
    anchorsRepaired,
  };
}

/**
 * Deterministic zero-LLM extractive fallback summary used when overflow
 * summarization fails or when a conversation cannot run an out-of-band LLM
 * summarization call (e.g. collaboration threads or missing model auth).
 */
export function buildExtractiveFallbackSummary(input: {
  messages: readonly ContextMessageLike[];
  anchors: CompactionAnchors;
  reason: CompactionReason;
  instructions?: string;
}): string {
  const { anchors } = input;
  const sections: string[] = [];

  sections.push('## Goal');
  if (anchors.userGoals.length > 0) {
    for (const goal of anchors.userGoals) {
      sections.push(`- ${goal}`);
    }
  } else {
    sections.push('- Continue active workspace task');
  }

  if (anchors.previousSummary) {
    const carried = anchors.previousSummary.slice(0, 1_800).trim();
    sections.push('', '## Prior Checkpoint Carryover', carried);
  }

  sections.push(
    '',
    '## File Operations',
    `- Modified: ${anchors.modifiedFiles.length > 0 ? anchors.modifiedFiles.join(', ') : '(none)'}`,
    `- Read: ${anchors.readFiles.length > 0 ? anchors.readFiles.join(', ') : '(none)'}`,
  );

  sections.push('', '## Offloaded Tool Outputs');
  if (anchors.offloadRefs.length > 0) {
    for (const ref of anchors.offloadRefs) {
      sections.push(
        `- offload_id="${ref.id}" tool="${ref.tool ?? 'unknown'}" bytes=${ref.bytes ?? 'unknown'} lines=${ref.lines ?? 'unknown'} (call ${READ_TOOL_OUTPUT_TOOL_NAME}(offload_id="${ref.id}"))`,
      );
    }
  } else {
    sections.push('- (none)');
  }

  sections.push('', '## Unresolved Errors & Blockers');
  if (anchors.unresolvedErrors.length > 0) {
    for (const err of anchors.unresolvedErrors) {
      sections.push(`- ${err}`);
    }
  } else {
    sections.push('- (none)');
  }

  const recentHighlights: string[] = [];
  for (let i = input.messages.length - 1; i >= 0 && recentHighlights.length < 4; i--) {
    const msg = input.messages[i]!;
    if (msg.role !== 'assistant' && msg.role !== 'user') continue;
    const text = stripInjectedBlocks(readTextFromMessage(msg)).replace(/\s+/g, ' ').trim();
    if (!text || text.includes('<summary>')) continue;
    recentHighlights.unshift(`- [${msg.role}]: ${text.slice(0, 200)}`);
  }
  if (recentHighlights.length > 0) {
    sections.push(
      '',
      `## Recent Context Snapshot (${input.reason} extractive fallback)`,
      ...recentHighlights,
    );
  }

  if (input.instructions?.trim()) {
    sections.push('', `## Additional Focus`, input.instructions.trim().slice(0, 300));
  }

  return sections.join('\n');
}

export function buildCompactionReceipt(input: {
  reason: CompactionReason;
  mode: CompactionReceipt['mode'];
  tokensBefore: number;
  summaryText: string;
  anchors: CompactionAnchors;
  anchorsPreservedBeforeRepair: number;
  anchorsRepaired: number;
  durationMs: number;
}): CompactionReceipt {
  const estimatedTokensAfter = estimateMessageArrayTokens([
    { role: 'user', content: input.summaryText },
  ]);
  const anchorCount =
    input.anchors.offloadRefs.length + input.anchors.modifiedFiles.length;
  const tokensBefore = Math.max(0, input.tokensBefore);
  const ratio =
    tokensBefore > 0
      ? Number((estimatedTokensAfter / tokensBefore).toFixed(4))
      : 1;
  return {
    reason: input.reason,
    mode: input.mode,
    tokensBefore,
    estimatedTokensAfter,
    compressionRatio: ratio,
    tokensSaved: Math.max(0, tokensBefore - estimatedTokensAfter),
    anchorCount,
    anchorsPreservedBeforeRepair: input.anchorsPreservedBeforeRepair,
    anchorsRepaired: input.anchorsRepaired,
    anchorRecallRate: 1,
    offloadRefsCount: input.anchors.offloadRefs.length,
    modifiedFilesCount: input.anchors.modifiedFiles.length,
    durationMs: Math.max(0, Math.round(input.durationMs)),
  };
}
