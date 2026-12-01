import { createHash } from 'node:crypto';
import { z } from 'zod';

// A proposed consent exchange is not a grant, a receipt, or an admission API.
const id = z.string().min(1).max(256);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const time = z.number().int().positive().safe();
const request = z.strictObject({
  version: z.literal(1),
  request_id: id,
  owner_id: id,
  task_id: id,
  task_digest: digest,
  expires_at: time,
  purpose: z.literal('send_authorized_computer_images_to_frozen_model'),
});
const response = z.strictObject({
  request_digest: digest,
  owner_id: id,
  decision: z.enum(['allow', 'deny']),
});

/** Freeze a minimal prompt identity. This contains no screenshot or secret. */
export function freezeImageConsentRequest(value: unknown) {
  const parsed = request.parse(value);
  const json = JSON.stringify(parsed);
  return {
    request: parsed,
    digest: createHash('sha256').update(json).digest('hex'),
  };
}

/** Match an explicit response to the original request, without granting access.
 * Authentication, replay protection, persistence and live authority are future
 * integration responsibilities. The caller must supply authoritative time. */
export function matchImageConsentResponse(
  original: unknown,
  reply: unknown,
  now: number,
) {
  const frozen = freezeImageConsentRequest(original);
  const parsed = response.parse(reply);
  if (!Number.isSafeInteger(now) || now < 0 || now >= frozen.request.expires_at)
    throw new Error('Image consent request expired or time unavailable');
  if (
    parsed.owner_id !== frozen.request.owner_id ||
    parsed.request_digest !== frozen.digest
  )
    throw new Error('Image consent response does not match request');
  return parsed.decision;
}
