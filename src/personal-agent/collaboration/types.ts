import { z } from 'zod';

const id = z.string().min(1).max(256);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const ThreadStatusV1 = z.enum([
  'provisioning',
  'ready',
  'running',
  'waiting',
  'stopping',
  'completed',
  'failed',
  'cancelled',
]);
export const ThreadEdgeV1 = z
  .strictObject({
    thread_id: id,
    root_session_id: id,
    parent_session_id: id.nullable(),
    owner_user_id: id,
    workspace_jid: id,
    profile_id: id,
    depth: z.union([z.literal(0), z.literal(1)]),
    status: ThreadStatusV1,
    revision: z.number().int().positive(),
    created_at: z.string(),
    completed_at: z.string().nullable(),
  })
  .refine((v) =>
    v.depth === 0
      ? v.thread_id === v.root_session_id && v.parent_session_id === null
      : v.parent_session_id === v.root_session_id &&
        v.thread_id !== v.root_session_id,
  );
export const SpawnPurposeV1 = z.enum(['helper', 'persistent_thread']);
export type SpawnPurposeV1 = z.infer<typeof SpawnPurposeV1>;

export const SpawnRetentionPolicyV1 = z.enum(['ephemeral', 'kept']);
export type SpawnRetentionPolicyV1 = z.infer<typeof SpawnRetentionPolicyV1>;

export const SpawnPolicyV1 = z
  .strictObject({
    version: z.literal(1),
    purpose: SpawnPurposeV1,
    retention_policy: SpawnRetentionPolicyV1,
  })
  .refine(
    (v) =>
      !(
        v.purpose === 'persistent_thread' && v.retention_policy === 'ephemeral'
      ),
    {
      message: 'persistent_thread requires kept retention_policy',
    },
  );
export type SpawnPolicyV1 = z.infer<typeof SpawnPolicyV1>;

/** Normalize and validate versioned spawn purpose and retention policy.
 * Defaults preserve existing ephemeral helper behavior. */
export function resolveCollaborationSpawnPolicy(input?: {
  version?: unknown;
  purpose?: unknown;
  retention_policy?: unknown;
}): SpawnPolicyV1 {
  const version = input?.version === undefined ? 1 : input.version;
  const purpose = input?.purpose === undefined ? 'helper' : input.purpose;
  const retention_policy =
    input?.retention_policy === undefined
      ? purpose === 'persistent_thread'
        ? 'kept'
        : 'ephemeral'
      : input.retention_policy;
  return SpawnPolicyV1.parse({ version, purpose, retention_policy });
}

export const SpawnIntentV1 = z
  .strictObject({
    request_id: id,
    request_digest: digest,
    source_input_id: id,
    source_native_tool_task_id: id,
    source_generation_task_id: id,
    source_call_id: id,
    context_mode: z.enum(['none', 'summary', 'last_n']),
    context_digest: digest,
    grant_digest: digest,
    policy_version: z.literal(1).optional(),
    purpose: SpawnPurposeV1.optional(),
    retention_policy: SpawnRetentionPolicyV1.optional(),
  })
  .refine(
    (v) =>
      !(
        v.purpose === 'persistent_thread' && v.retention_policy === 'ephemeral'
      ),
    {
      message: 'persistent_thread requires kept retention_policy',
    },
  );
export type SpawnIntentV1 = z.infer<typeof SpawnIntentV1>;
