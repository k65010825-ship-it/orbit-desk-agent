import { createHash } from 'node:crypto';
import { z } from 'zod';

// This is a serialization boundary, not an authorization or redaction API.
// Only caller-selected, approved public conversation text may enter this shape.
const entry = z.strictObject({
  source_id: z.string().min(1).max(256),
  role: z.enum(['user', 'assistant']),
  text: z.string().min(1).max(4096),
});
export const CollaborationContextSnapshot = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('none') }),
  z.strictObject({
    mode: z.literal('summary'),
    text: z.string().max(8192),
    source_ids: z.array(z.string().min(1).max(256)).max(6),
  }),
  z.strictObject({
    mode: z.literal('last_n'),
    entries: z.array(entry).max(6),
  }),
]);
export type CollaborationContextSnapshot = z.infer<
  typeof CollaborationContextSnapshot
>;

/** Return a canonical frozen representation for both the intent and payload. */
export function serializeCollaborationContext(value: unknown) {
  const snapshot = CollaborationContextSnapshot.parse(value);
  const json = JSON.stringify(snapshot);
  return {
    snapshot,
    json,
    digest: createHash('sha256').update(json).digest('hex'),
  };
}

/** Only owner-authored, native-consumed product inputs are eligible. Tool
 * results, system messages, derived recall and external-origin payloads never
 * enter this function. Inputs resembling credentials are omitted altogether. */
export function snapshotCollaborationInputs(
  mode: 'none' | 'summary' | 'last_n',
  lastN: number | undefined,
  inputs: Array<{ sourceId: string; content: string }>,
) {
  if (mode === 'none') return serializeCollaborationContext({ mode });
  const count = lastN ?? 3;
  if (mode === 'last_n' && (!Number.isInteger(count) || count < 1 || count > 6))
    throw new Error('last_n must be between 1 and 6');
  const safe = inputs
    .slice(-(mode === 'last_n' ? count : 6))
    .filter((item) => !containsSensitiveCollaborationText(item.content))
    .map((item) => ({
      source_id: item.sourceId,
      role: 'user' as const,
      text: item.content.slice(0, 4096),
    }))
    .filter((item) => item.text.length > 0);
  if (mode === 'last_n')
    return serializeCollaborationContext({ mode, entries: safe });
  return serializeCollaborationContext({
    mode,
    source_ids: safe.map((item) => item.source_id),
    text: safe
      .map((item) => item.text.slice(0, 1200))
      .join('\n')
      .slice(0, 8192),
  });
}

/** Conservative screening; callers still must only select authorized data. */
export function containsSensitiveCollaborationText(value: string) {
  return /(?:(?:\b(?:password|passwd|secret|credential|token|api[_ -]?key|authorization)\s*[:=]\s*\S+|\bbearer\s+\S+)|-----BEGIN [A-Z ]*PRIVATE KEY-----|\bsk-[A-Za-z0-9_-]{12,}|\beyJ[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|https?:\/\/[^\s/@]+:[^\s/@]+@|\b[A-Za-z0-9+/=_-]{48,}\b)/i.test(
    value,
  );
}
