import { createHash } from 'node:crypto';
import { z } from 'zod';
import { CollaborationContextSnapshot } from '../collaboration/context-snapshot.js';

// E1 describes an intent only. Parsing it does not authorize, persist, or run it.
const id = z.string().min(1).max(256);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const positive = z.number().int().positive().safe();
const nonnegative = z.number().int().nonnegative().safe();

export const ComputerTaskContract = z.strictObject({
  version: z.literal(1),
  task_id: id,
  owner_id: id,
  workspace_id: id,
  root_session_id: id,
  parent_session_id: id,
  parent_input_id: id,
  native_source_id: id,
  computer_id: id,
  // Opaque reference interpreted only by the future authorized facade.
  target_scope_ref: id,
  goal: z.string().min(1).max(4096),
  grant_id: id,
  grant_version: positive,
  cancellation_epoch: nonnegative,
  deadline_at: positive,
  model: z.strictObject({
    role: z.literal('computer_vision'),
    provider_id: id,
    model_id: id,
    connection_id: id,
    connection_revision: id,
    configuration_fingerprint: digest,
    parameters_digest: digest,
    // Evidence is a reference, not proof of support or permission by itself.
    image_support_evidence_ref: id,
  }),
  budget: z.strictObject({
    max_model_requests: positive,
    max_tool_calls: positive,
  }),
  context: CollaborationContextSnapshot,
});
export type ComputerTaskContract = z.infer<typeof ComputerTaskContract>;

/** Produce a stable intent digest; the selected context is still the caller's
 * authorization and redaction responsibility. This function handles no images. */
export function freezeComputerTask(value: unknown) {
  const task = ComputerTaskContract.parse(value);
  const json = JSON.stringify(task);
  return {
    task,
    json,
    digest: createHash('sha256').update(json).digest('hex'),
  };
}

/** Compare the complete original intent on resume. This is not a live authority
 * check: grant, epoch, deadline, binding and connection must also be rechecked. */
export function assertSameComputerTask(
  originalDigest: string,
  candidate: unknown,
) {
  if (
    !digest.safeParse(originalDigest).success ||
    freezeComputerTask(candidate).digest !== originalDigest
  )
    throw new Error('ComputerTask identity changed; resume is blocked');
}
