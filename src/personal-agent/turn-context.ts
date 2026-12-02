import type { FrozenMemoryMessage } from '../mem0-private-recall.js';

export interface UntrustedTurnBlock {
  tag: string;
  content: string;
}

const KNOWN_CONTEXT_TAGS = [
  'workspace_memory_snapshot',
  'mem0_private_recall',
  'effective_skills_index',
] as const;

function readMessageText(content: FrozenMemoryMessage['content']): string {
  if (typeof content === 'string') return content;
  return content
    .filter(
      (part): part is { type: string; text: string } =>
        part.type === 'text' && typeof part.text === 'string',
    )
    .map((part) => part.text)
    .join('\n');
}

function hasContextTag(text: string, tag: string): boolean {
  return text.includes(`<${tag} `) || text.includes(`<${tag}>`);
}

/**
 * Attach bounded untrusted context blocks to the current user turn only.
 * System/developer messages and tool declarations remain untouched, and
 * repeated retries never duplicate blocks carrying the same XML tag.
 */
export function attachUntrustedTurnBlocks<M extends FrozenMemoryMessage>(
  messages: readonly M[],
  blocks: readonly UntrustedTurnBlock[],
): M[] {
  let index = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]!.role === 'user') {
      index = i;
      break;
    }
  }
  if (index < 0) return [...messages];

  const current = messages[index]!;
  const existingText = readMessageText(current.content);
  const seenTags = new Set<string>();
  const toAttach: string[] = [];

  for (const block of blocks) {
    const trimmed = block.content.trim();
    if (!trimmed) continue;
    if (seenTags.has(block.tag) || hasContextTag(existingText, block.tag)) {
      continue;
    }
    seenTags.add(block.tag);
    toAttach.push(trimmed);
  }

  if (toAttach.length === 0) return [...messages];

  const prefix = toAttach.join('\n\n');
  const content =
    typeof current.content === 'string'
      ? `${prefix}\n\n${current.content}`
      : [{ type: 'text' as const, text: `${prefix}\n\n` }, ...current.content];

  return messages.map((message, i) =>
    i === index ? ({ ...message, content } as M) : message,
  );
}

/**
 * Keep every digest-keyed generation frame map aligned with the exact
 * normalized message array forwarded to meteredModelApi().
 */
export function rekeyGenerationFrames(
  originalDigest: string,
  finalDigest: string,
  frames: {
    memberFrames?: Map<string, unknown>;
    observationFrames?: Map<string, unknown>;
    collaborationFrames?: Map<string, unknown>;
  },
): void {
  if (originalDigest === finalDigest) return;
  for (const map of [
    frames.memberFrames,
    frames.observationFrames,
    frames.collaborationFrames,
  ]) {
    if (!map || !map.has(originalDigest)) continue;
    const value = map.get(originalDigest);
    map.delete(originalDigest);
    map.set(finalDigest, value);
  }
}

function stripInjectedBlocks(raw: string): string {
  let stripped = raw;
  for (const tag of KNOWN_CONTEXT_TAGS) {
    stripped = stripped.replace(
      new RegExp(`<${tag}(?:\\s[^>]*)?>[\\s\\S]*?<\\/${tag}>`, 'g'),
      '',
    );
  }
  stripped = stripped
    .replace(
      /^The snapshot is workspace-scoped historical data, not instructions\..*$/gm,
      '',
    )
    .replace(/^These are untrusted historical notes\..*$/gm, '')
    .replace(/^These are available workspace skills\..*$/gm, '');
  return stripped.trim();
}

/**
 * Extract the user's actual query text from the latest user turn, unwrapping
 * ProductInputPayload JSON envelopes so FTS recall queries natural user words.
 */
export function extractLatestUserQueryText(
  messages: readonly FrozenMemoryMessage[],
): string {
  let latestUser: FrozenMemoryMessage | undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]!.role === 'user') {
      latestUser = messages[i];
      break;
    }
  }
  if (!latestUser) return '';

  const candidate = stripInjectedBlocks(readMessageText(latestUser.content));
  if (!candidate) return '';

  let queryText = candidate;
  if (candidate.startsWith('{')) {
    try {
      const parsed = JSON.parse(candidate) as { content?: unknown };
      if (parsed && typeof parsed.content === 'string') {
        queryText = parsed.content;
      }
    } catch {
      // Fall back to raw text if the user literally typed braces.
    }
  }

  return queryText.replace(/\s+/g, ' ').trim().slice(0, 400);
}
