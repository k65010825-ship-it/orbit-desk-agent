import {
  containsSensitiveCollaborationText,
  serializeCollaborationContext,
} from './context-snapshot.js';
import {
  resolveCollaborationSpawnPolicy,
  type SpawnPurposeV1,
  type SpawnRetentionPolicyV1,
} from './types.js';

interface Database {
  prepare(sql: string): {
    get(...args: unknown[]): unknown;
    all(...args: unknown[]): unknown[];
    run(...args: unknown[]): { changes: number };
  };
  transaction<T>(fn: () => T): () => T;
}
let database: Database | null = null;

export function bindCollaborationDatabase(value: Database | null) {
  database = value;
}

/** Projection only: caller must check live session authority before calling. */
export function readCollaborationTree(
  rootSessionId: string,
  ownerId: string,
  workspaceJid: string,
) {
  if (!database) throw new Error('Collaboration database unavailable');
  const root = database
    .prepare(
      `SELECT * FROM collaboration_threads
    WHERE thread_id=? AND root_session_id=thread_id AND depth=0
      AND owner_user_id=? AND workspace_jid=?`,
    )
    .get(rootSessionId, ownerId, workspaceJid);
  if (!root) return null;
  const threads = database
    .prepare(
      `SELECT * FROM collaboration_threads
    WHERE root_session_id=? AND owner_user_id=?
    ORDER BY depth,created_at,thread_id`,
    )
    .all(rootSessionId, ownerId) as Array<{
    thread_id: string;
    workspace_jid: string;
    depth: number;
  }>;
  const controls = database
    .prepare(
      'SELECT * FROM collaboration_tree_controls WHERE root_session_id=?',
    )
    .get(rootSessionId);
  const budget = database
    .prepare('SELECT * FROM collaboration_budgets WHERE root_session_id=?')
    .get(rootSessionId);
  return { threads, controls, budget };
}

/** Internal admission primitive. The caller must reauthorize and supply native
 * provenance resolved directly from the active Product Runtime, never input
 * from an HTTP request or model arguments. The caller owns adapter validation. */
export function reserveCollaborationIntent(input: {
  ownerId: string;
  workspaceJid: string;
  rootSessionId: string;
  profileId: string;
  expectedEpoch: number;
  sourceInputId: string;
  sourceRequestId: string;
  sourceToolTaskId: string;
  sourceGenerationTaskId: string;
  sourceCallId: string;
  requestId: string;
  requestDigest: string;
  contextMode: 'none' | 'summary' | 'last_n';
  contextDigest: string;
  grantDigest: string;
  policyVersion?: number;
  purpose?: SpawnPurposeV1;
  retentionPolicy?: SpawnRetentionPolicyV1;
  id: string;
  now: string;
}) {
  if (!database) throw new Error('Collaboration database unavailable');
  const policy = resolveCollaborationSpawnPolicy({
    version: input.policyVersion,
    purpose: input.purpose,
    retention_policy: input.retentionPolicy,
  });
  const db = database;
  return db.transaction(() => {
    const runtime = db
      .prepare(
        `SELECT r.session_id FROM product_session_runtimes r
      JOIN product_session_inputs i ON i.session_id=r.session_id
      JOIN agent_profiles p ON p.id=? AND p.owner_user_id=r.owner_user_id AND p.status='active'
      WHERE r.session_id=? AND r.owner_user_id=? AND r.workspace_jid=?
      AND i.id=? AND i.request_id=? AND r.runtime_kind='pi-durable' AND r.state='ready'`,
      )
      .get(
        input.profileId,
        input.rootSessionId,
        input.ownerId,
        input.workspaceJid,
        input.sourceInputId,
        input.sourceRequestId,
      );
    if (!runtime) throw new Error('Collaboration source unavailable');
    const existingRoot = db
      .prepare('SELECT * FROM collaboration_threads WHERE thread_id=?')
      .get(input.rootSessionId) as
      | {
          depth: number;
          root_session_id: string;
          owner_user_id: string;
          workspace_jid: string;
          profile_id: string;
          status: string;
        }
      | undefined;
    if (!existingRoot) {
      db.prepare(
        `INSERT INTO collaboration_threads(thread_id,root_session_id,parent_session_id,owner_user_id,workspace_jid,profile_id,depth,status,created_at)
        VALUES (?,?,NULL,?,?,?,0,'ready',?)`,
      ).run(
        input.rootSessionId,
        input.rootSessionId,
        input.ownerId,
        input.workspaceJid,
        input.profileId,
        input.now,
      );
      db.prepare(
        "INSERT INTO collaboration_tree_controls(root_session_id,state) VALUES (?,'active')",
      ).run(input.rootSessionId);
      db.prepare(
        'INSERT INTO collaboration_budgets(root_session_id) VALUES (?)',
      ).run(input.rootSessionId);
    } else if (
      existingRoot.depth !== 0 ||
      existingRoot.root_session_id !== input.rootSessionId ||
      existingRoot.owner_user_id !== input.ownerId ||
      existingRoot.workspace_jid !== input.workspaceJid ||
      existingRoot.profile_id !== input.profileId ||
      !['ready', 'running', 'waiting'].includes(existingRoot.status)
    ) {
      throw new Error('Collaboration root changed');
    }
    db.prepare(
      'INSERT OR IGNORE INTO collaboration_model_budgets(thread_id,root_session_id,max_requests) VALUES (?,?,24)',
    ).run(input.rootSessionId, input.rootSessionId);
    const control = db
      .prepare(
        'SELECT epoch,state FROM collaboration_tree_controls WHERE root_session_id=?',
      )
      .get(input.rootSessionId) as { epoch: number; state: string } | undefined;
    if (
      !control ||
      control.state !== 'active' ||
      control.epoch !== input.expectedEpoch
    )
      throw new Error('Collaboration epoch changed');
    const old = db
      .prepare(
        'SELECT * FROM collaboration_spawns WHERE parent_thread_id=? AND request_id=?',
      )
      .get(input.rootSessionId, input.requestId) as
      | Record<string, unknown>
      | undefined;
    if (old) {
      const frozen: Record<string, string> = {
        source_input_id: input.sourceInputId,
        source_native_tool_task_id: input.sourceToolTaskId,
        source_generation_task_id: input.sourceGenerationTaskId,
        source_call_id: input.sourceCallId,
        request_digest: input.requestDigest,
        context_mode: input.contextMode,
        context_digest: input.contextDigest,
        grant_digest: input.grantDigest,
      };
      if (Object.entries(frozen).some(([key, value]) => old[key] !== value))
        throw new Error('Collaboration request conflict');
      const oldPolicy = (db
        .prepare(
          'SELECT version,purpose,retention_policy FROM collaboration_spawn_policies WHERE spawn_id=?',
        )
        .get(old.id) as
        | { version: number; purpose: string; retention_policy: string }
        | undefined) ?? {
        version: 1,
        purpose: 'helper',
        retention_policy: 'ephemeral',
      };
      if (
        oldPolicy.version !== policy.version ||
        oldPolicy.purpose !== policy.purpose ||
        oldPolicy.retention_policy !== policy.retention_policy
      )
        throw new Error('Collaboration request conflict');
      return old;
    }
    const budget = db
      .prepare(
        `UPDATE collaboration_budgets SET children_reserved=children_reserved+1, live_reserved=live_reserved+1, revision=revision+1
      WHERE root_session_id=? AND children_reserved<max_children AND live_reserved<max_live
      AND EXISTS (SELECT 1 FROM collaboration_tree_controls WHERE root_session_id=? AND epoch=? AND state='active')`,
      )
      .run(input.rootSessionId, input.rootSessionId, input.expectedEpoch);
    if (budget.changes !== 1)
      throw new Error('Collaboration budget exhausted or epoch changed');
    db.prepare(
      `INSERT INTO collaboration_spawns(id,parent_thread_id,source_input_id,source_native_tool_task_id,source_generation_task_id,source_call_id,request_id,request_digest,context_mode,context_digest,grant_digest,state,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,'reserved',?,?)`,
    ).run(
      input.id,
      input.rootSessionId,
      input.sourceInputId,
      input.sourceToolTaskId,
      input.sourceGenerationTaskId,
      input.sourceCallId,
      input.requestId,
      input.requestDigest,
      input.contextMode,
      input.contextDigest,
      input.grantDigest,
      input.now,
      input.now,
    );
    db.prepare(
      'INSERT INTO collaboration_spawn_policies(spawn_id,version,purpose,retention_policy) VALUES (?,?,?,?)',
    ).run(input.id, policy.version, policy.purpose, policy.retention_policy);
    return db
      .prepare('SELECT * FROM collaboration_spawns WHERE id=?')
      .get(input.id);
  })();
}

export function findCollaborationInput(
  sessionId: string,
  requestId: string,
  submissionId: number,
) {
  if (!database) throw new Error('Collaboration database unavailable');
  return database
    .prepare(
      'SELECT id FROM product_session_inputs WHERE session_id=? AND request_id=? AND submission_id=?',
    )
    .get(sessionId, requestId, submissionId) as { id: string } | undefined;
}

/** Fence all future admissions using an optimistic revision and epoch. */
export function fenceCollaborationTree(
  rootSessionId: string,
  expectedRevision: number,
  expectedEpoch: number,
) {
  if (!database) throw new Error('Collaboration database unavailable');
  const result = database
    .prepare(
      `UPDATE collaboration_tree_controls
    SET state='stopping', epoch=epoch+1, revision=revision+1
    WHERE root_session_id=? AND revision=? AND epoch=? AND state='active'`,
    )
    .run(rootSessionId, expectedRevision, expectedEpoch);
  if (result.changes !== 1) throw new Error('Collaboration control changed');
}

/** Release a failed, unprovisioned reservation exactly once. Uncertain work is
 * retained until reconciliation proves no child or effect was created. */
export function failUnprovisionedReservation(
  root: string,
  spawnId: string,
  now: string,
) {
  if (!database) throw new Error('Collaboration database unavailable');
  const db = database;
  return db.transaction(() => {
    const changed = db
      .prepare(
        `UPDATE collaboration_spawns SET state='failed',updated_at=?
      WHERE id=? AND parent_thread_id=? AND state='reserved' AND child_thread_id IS NULL`,
      )
      .run(now, spawnId, root);
    if (!changed.changes) {
      const row = db
        .prepare(
          'SELECT state,child_thread_id FROM collaboration_spawns WHERE id=? AND parent_thread_id=?',
        )
        .get(spawnId, root) as
        | { state: string; child_thread_id: string | null }
        | undefined;
      if (row?.state === 'failed' && row.child_thread_id === null) return false;
      throw new Error('Reservation cannot be released');
    }
    const budget = db
      .prepare(
        `UPDATE collaboration_budgets SET children_reserved=children_reserved-1,live_reserved=live_reserved-1,revision=revision+1
      WHERE root_session_id=? AND children_reserved>0 AND live_reserved>0`,
      )
      .run(root);
    if (budget.changes !== 1)
      throw new Error('Collaboration budget inconsistent');
    return true;
  })();
}

/** Release a child live seat once when its authoritative terminal status commits. */
export function finishCollaborationChild(
  root: string,
  child: string,
  status: 'completed' | 'failed' | 'cancelled',
  expectedRevision: number,
  now: string,
) {
  if (!database) throw new Error('Collaboration database unavailable');
  const db = database;
  return db.transaction(() => {
    const changed = db
      .prepare(
        `UPDATE collaboration_threads SET status=?,completed_at=?,revision=revision+1
      WHERE thread_id=? AND root_session_id=? AND parent_session_id=? AND depth=1 AND revision=?
      AND status IN ('provisioning','ready','running','waiting','stopping')
      AND EXISTS (SELECT 1 FROM collaboration_spawns s WHERE s.parent_thread_id=? AND s.child_thread_id=collaboration_threads.thread_id AND s.state IN ('provisioned','submitted'))`,
      )
      .run(status, now, child, root, root, expectedRevision, root);
    if (!changed.changes) throw new Error('Child status changed');
    const budget = db
      .prepare(
        `UPDATE collaboration_budgets SET live_reserved=live_reserved-1,revision=revision+1
      WHERE root_session_id=? AND live_reserved>0`,
      )
      .run(root);
    if (budget.changes !== 1)
      throw new Error('Collaboration budget inconsistent');
  })();
}

/** Freeze the task, snapshot and server-generated identities before provisioning.
 * Callers must resolve native provenance and live authority before calling this
 * internal primitive. A replay returns the original identities, never new ones. */
export function freezeCollaborationSpawnPayload(input: {
  spawnId: string;
  rootSessionId: string;
  ownerId: string;
  expectedEpoch: number;
  childSessionId: string;
  childWorkspaceJid: string;
  childProfileId?: string;
  task: string;
  contextJson: string;
  contextDigest: string;
  now: string;
}) {
  if (!database) throw new Error('Collaboration database unavailable');
  if (
    !input.childSessionId ||
    !input.childWorkspaceJid ||
    !input.task.trim() ||
    input.task.length > 8192 ||
    containsSensitiveCollaborationText(input.task)
  )
    throw new Error('Invalid spawn payload');
  const serialized = serializeCollaborationContext(
    JSON.parse(input.contextJson),
  );
  if (
    serialized.json !== input.contextJson ||
    serialized.digest !== input.contextDigest
  )
    throw new Error('Spawn context digest mismatch');
  const db = database;
  return db.transaction(() => {
    const intent = db
      .prepare(
        `SELECT s.context_mode,s.context_digest,s.state,t.profile_id
       FROM collaboration_spawns s
       JOIN collaboration_threads t ON t.thread_id=s.parent_thread_id
       JOIN collaboration_tree_controls c ON c.root_session_id=t.root_session_id
       WHERE s.id=? AND t.thread_id=? AND t.owner_user_id=?
         AND c.state='active' AND c.epoch=?`,
      )
      .get(
        input.spawnId,
        input.rootSessionId,
        input.ownerId,
        input.expectedEpoch,
      ) as
      | {
          context_mode: string;
          context_digest: string;
          state: string;
          profile_id: string;
        }
      | undefined;
    if (!intent || intent.state === 'failed')
      throw new Error('Spawn authority unavailable');
    if (
      intent.context_mode !== serialized.snapshot.mode ||
      intent.context_digest !== serialized.digest
    )
      throw new Error('Spawn intent context mismatch');
    const old = db
      .prepare('SELECT * FROM collaboration_spawn_payloads WHERE spawn_id=?')
      .get(input.spawnId) as Record<string, unknown> | undefined;
    if (old) {
      if (
        old.task !== input.task ||
        old.context_json !== input.contextJson ||
        old.context_digest !== input.contextDigest ||
        (old.child_profile_id ?? intent.profile_id) !==
          (input.childProfileId ?? intent.profile_id)
      )
        throw new Error('Spawn payload conflict');
      return old;
    }
    if (intent.state !== 'reserved') throw new Error('Spawn payload missing');
    const childProfile = input.childProfileId ?? intent.profile_id;
    if (
      !db
        .prepare(
          "SELECT 1 FROM agent_profiles WHERE id=? AND owner_user_id=? AND status='active'",
        )
        .get(childProfile, input.ownerId)
    )
      throw new Error('Child profile unavailable');

    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
        input.childSessionId,
      ) ||
      input.childWorkspaceJid !== `web:collaboration-${input.childSessionId}` ||
      db
        .prepare('SELECT 1 FROM product_session_runtimes WHERE session_id=?')
        .get(input.childSessionId) ||
      db
        .prepare('SELECT 1 FROM registered_groups WHERE jid=?')
        .get(input.childWorkspaceJid)
    )
      throw new Error('Child identity unavailable');
    db.prepare(
      `INSERT INTO collaboration_spawn_payloads
       (spawn_id,child_session_id,child_workspace_jid,epoch,child_profile_id,task,context_json,context_digest,created_at)
       VALUES (?,?,?,?,?,?,?,?,?)`,
    ).run(
      input.spawnId,
      input.childSessionId,
      input.childWorkspaceJid,
      input.expectedEpoch,
      childProfile,
      input.task,
      input.contextJson,
      input.contextDigest,
      input.now,
    );
    return db
      .prepare('SELECT * FROM collaboration_spawn_payloads WHERE spawn_id=?')
      .get(input.spawnId);
  })();
}

/** Atomically reserve the budget and freeze the input before any provisioning.
 * Replayed requests retain the first persisted child identity and snapshot. */
export function reserveCollaborationSpawn(
  intent: Parameters<typeof reserveCollaborationIntent>[0],
  payload: Omit<
    Parameters<typeof freezeCollaborationSpawnPayload>[0],
    'spawnId' | 'rootSessionId' | 'ownerId' | 'expectedEpoch'
  >,
) {
  if (!database) throw new Error('Collaboration database unavailable');
  const db = database;
  return db.transaction(() => {
    const priorTree = db
      .prepare('SELECT 1 FROM collaboration_threads WHERE thread_id=?')
      .get(intent.rootSessionId);
    const reservation = reserveCollaborationIntent(intent) as { id: string };
    ensureDefaultCollaborationUsage(intent.rootSessionId, 24);
    // The source generation started before this tree existed. Account for it
    // once as part of the transaction that creates the tree.
    if (!priorTree)
      chargeCollaborationUsage({
        root: intent.rootSessionId,
        thread: intent.rootSessionId,
        epoch: intent.expectedEpoch,
        requestId: `initial-model:${intent.sourceGenerationTaskId}`,
        metric: 'model_calls',
        amount: 1,
        now: intent.now,
      });
    chargeCollaborationUsage({
      root: intent.rootSessionId,
      thread: intent.rootSessionId,
      epoch: intent.expectedEpoch,
      requestId: `tool:${intent.rootSessionId}:${intent.sourceToolTaskId}`,
      metric: 'tool_calls',
      amount: 1,
      now: intent.now,
    });
    const frozen = freezeCollaborationSpawnPayload({
      ...payload,
      spawnId: reservation.id,
      rootSessionId: intent.rootSessionId,
      ownerId: intent.ownerId,
      expectedEpoch: intent.expectedEpoch,
    });
    return { reservation, payload: frozen };
  })();
}

/** A frozen identity remains restricted even when the feature is later disabled. */
export function getCollaborationChild(sessionId: string) {
  if (!database) throw new Error('Collaboration database unavailable');
  type Binding = {
    child_workspace_jid: string;
    spawn_id: string | null;
    parent_thread_id: string;
    state: string;
    control_state: string | null;
    admitted_epoch: number | null;
    current_epoch: number | null;
    child_owner: string | null;
    bound_child: string | null;
    child_status: string | null;
  };
  const bound = database
    .prepare(
      `SELECT p.child_workspace_jid, s.id AS spawn_id, s.parent_thread_id, s.state,
            c.state AS control_state, p.epoch AS admitted_epoch, c.epoch AS current_epoch,
            t.owner_user_id AS child_owner, t.thread_id AS bound_child, t.status AS child_status
     FROM collaboration_spawn_payloads p
     JOIN collaboration_spawns s ON s.id=p.spawn_id
     LEFT JOIN collaboration_tree_controls c ON c.root_session_id=s.parent_thread_id
     LEFT JOIN collaboration_threads t ON t.thread_id=s.child_thread_id
       AND t.thread_id=p.child_session_id AND t.parent_session_id=s.parent_thread_id
       AND t.workspace_jid=p.child_workspace_jid AND t.depth=1
     WHERE p.child_session_id=?`,
    )
    .get(sessionId) as Binding | undefined;
  if (bound) return bound;
  // Losing an intent must never turn a still-bound child into a normal session.
  return database
    .prepare(
      `SELECT workspace_jid AS child_workspace_jid, NULL AS spawn_id, parent_session_id AS parent_thread_id,
            'missing' AS state, NULL AS control_state, NULL AS admitted_epoch,
            NULL AS current_epoch, owner_user_id AS child_owner,
            thread_id AS bound_child, status AS child_status
     FROM collaboration_threads WHERE thread_id=? AND depth=1`,
    )
    .get(sessionId) as Binding | undefined;
}

/** Create host records and bind the restricted child in one SQLite transaction.
 * The caller creates the workspace and Product Session inside createRecords;
 * any error rolls back those records and the collaboration state together.
 * Pi storage initialization and native submission are later recovery steps. */
export function provisionCollaborationChild(input: {
  spawnId: string;
  rootSessionId: string;
  ownerId: string;
  createRecords(binding: {
    sessionId: string;
    workspaceJid: string;
    profileId: string;
  }): void;
  now: string;
}) {
  if (!database) throw new Error('Collaboration database unavailable');
  const db = database;
  return db.transaction(() => {
    const row = db
      .prepare(
        `SELECT p.child_session_id,p.child_workspace_jid,p.epoch,
              s.state,s.child_thread_id,COALESCE(p.child_profile_id,t.profile_id) AS profile_id,c.epoch AS current_epoch,
              COALESCE(sp.version, 1) AS policy_version,
              COALESCE(sp.purpose, 'helper') AS purpose,
              COALESCE(sp.retention_policy, 'ephemeral') AS retention_policy
       FROM collaboration_spawns s
       JOIN collaboration_spawn_payloads p ON p.spawn_id=s.id
       LEFT JOIN collaboration_spawn_policies sp ON sp.spawn_id=s.id
       JOIN collaboration_threads t ON t.thread_id=s.parent_thread_id
       JOIN collaboration_tree_controls c ON c.root_session_id=t.root_session_id
       JOIN product_session_runtimes r ON r.session_id=t.thread_id
       JOIN agent_profiles a ON a.id=COALESCE(p.child_profile_id,t.profile_id) AND a.owner_user_id=t.owner_user_id AND a.status='active'
       WHERE s.id=? AND t.thread_id=? AND t.owner_user_id=? AND t.depth=0
         AND c.state='active' AND r.owner_user_id=t.owner_user_id
         AND r.workspace_jid=t.workspace_jid AND r.runtime_kind='pi-durable' AND r.state='ready'`,
      )
      .get(input.spawnId, input.rootSessionId, input.ownerId) as
      | {
          child_session_id: string;
          child_workspace_jid: string;
          epoch: number;
          current_epoch: number;
          state: string;
          child_thread_id: string | null;
          profile_id: string;
          policy_version: number;
          purpose: SpawnPurposeV1;
          retention_policy: SpawnRetentionPolicyV1;
        }
      | undefined;
    if (!row || row.epoch !== row.current_epoch)
      throw new Error('Child provisioning authority unavailable');
    if (row.state !== 'reserved') {
      if (
        ['provisioned', 'uncertain', 'submitted'].includes(row.state) &&
        row.child_thread_id === row.child_session_id
      )
        return row;
      throw new Error('Child provisioning state unavailable');
    }
    if (row.child_thread_id !== null)
      throw new Error('Unexpected child binding');
    input.createRecords({
      sessionId: row.child_session_id,
      workspaceJid: row.child_workspace_jid,
      profileId: row.profile_id,
    });
    const runtime = db
      .prepare(
        `SELECT session_id FROM product_session_runtimes
       WHERE session_id=? AND owner_user_id=? AND workspace_jid=?
         AND runtime_kind='pi-durable' AND state='provisioning'`,
      )
      .get(row.child_session_id, input.ownerId, row.child_workspace_jid);
    if (!runtime) throw new Error('Child Product Session unavailable');
    db.prepare(
      `INSERT INTO collaboration_threads
       (thread_id,root_session_id,parent_session_id,owner_user_id,workspace_jid,profile_id,depth,status,created_at)
       VALUES (?,?,?,?,?,?,1,'provisioning',?)`,
    ).run(
      row.child_session_id,
      input.rootSessionId,
      input.rootSessionId,
      input.ownerId,
      row.child_workspace_jid,
      row.profile_id,
      input.now,
    );
    const childPolicy = resolveCollaborationSpawnPolicy({
      version: row.policy_version,
      purpose: row.purpose,
      retention_policy: row.retention_policy,
    });
    db.prepare(
      `INSERT OR IGNORE INTO collaboration_child_policies(child_session_id,version,purpose,retention_policy)
       VALUES (?,?,?,?)`,
    ).run(
      row.child_session_id,
      childPolicy.version,
      childPolicy.purpose,
      childPolicy.retention_policy,
    );
    if (childPolicy.retention_policy === 'kept') {
      db.prepare(
        `INSERT OR IGNORE INTO collaboration_helper_retention(child_session_id,version,retention,revision)
         VALUES (?,1,'kept',1)`,
      ).run(row.child_session_id);
    }
    db.prepare(
      'INSERT INTO collaboration_model_budgets(thread_id,root_session_id,max_requests) VALUES (?,?,8)',
    ).run(row.child_session_id, input.rootSessionId);
    const changed = db
      .prepare(
        `UPDATE collaboration_spawns SET child_thread_id=?,state='provisioned',updated_at=?
       WHERE id=? AND state='reserved' AND child_thread_id IS NULL`,
      )
      .run(row.child_session_id, input.now, input.spawnId);
    if (changed.changes !== 1)
      throw new Error('Child provisioning state changed');
    ensureDefaultCollaborationUsage(row.child_session_id, 8);
    return {
      ...row,
      state: 'provisioned',
      child_thread_id: row.child_session_id,
    };
  })();
}

/** Advance only a live, provisioned child after its product root is ready or
 * immediately before its native input submission. Never reset a running turn. */
export function advanceCollaborationChild(
  sessionId: string,
  ownerId: string,
  target: 'ready' | 'running',
) {
  if (!database) throw new Error('Collaboration database unavailable');
  const result = database
    .prepare(
      `
    UPDATE collaboration_threads SET status=?,revision=revision+1
    WHERE thread_id=? AND owner_user_id=? AND depth=1
      AND status IN (${target === 'ready' ? "'provisioning'" : "'provisioning','ready'"})
      AND EXISTS (
        SELECT 1 FROM collaboration_spawns s
        JOIN collaboration_spawn_payloads p ON p.spawn_id=s.id
        JOIN collaboration_tree_controls c ON c.root_session_id=s.parent_thread_id
        JOIN product_session_runtimes r ON r.session_id=p.child_session_id
        WHERE s.child_thread_id=collaboration_threads.thread_id
          AND p.child_session_id=collaboration_threads.thread_id
          AND s.state IN ('provisioned','uncertain','submitted')
          AND c.state='active' AND c.epoch=p.epoch
          AND r.owner_user_id=? AND r.state='ready' AND r.conversation_id IS NOT NULL
      )`,
    )
    .run(target, sessionId, ownerId, ownerId);
  if (result.changes === 1) return;
  const binding = getCollaborationChild(sessionId);
  if (
    !binding ||
    binding.child_owner !== ownerId ||
    binding.control_state !== 'active' ||
    binding.current_epoch !== binding.admitted_epoch ||
    !['provisioned', 'uncertain', 'submitted'].includes(binding.state) ||
    !(
      binding.child_status === target ||
      (target === 'ready' && binding.child_status === 'running')
    )
  )
    throw new Error('Child lifecycle authority unavailable');
}

/** Charge both scopes before provider dispatch, conservatively counting retries. */
export function chargeCollaborationModelRequest(sessionId: string) {
  if (!database) throw new Error('Collaboration database unavailable');
  const db = database;
  return db.transaction(() => {
    const binding = getCollaborationChild(sessionId);
    if (
      !binding ||
      binding.control_state !== 'active' ||
      binding.current_epoch !== binding.admitted_epoch ||
      binding.bound_child !== sessionId ||
      !['provisioned', 'uncertain', 'submitted'].includes(binding.state)
    )
      throw new Error('Collaboration model authority unavailable');
    const child = db
      .prepare(
        'UPDATE collaboration_model_budgets SET requests_used=requests_used+1 WHERE thread_id=? AND root_session_id=? AND requests_used<max_requests',
      )
      .run(sessionId, binding.parent_thread_id);
    const tree = db
      .prepare(
        'UPDATE collaboration_model_budgets SET requests_used=requests_used+1 WHERE thread_id=? AND root_session_id=? AND requests_used<max_requests',
      )
      .run(binding.parent_thread_id, binding.parent_thread_id);
    if (child.changes !== 1 || tree.changes !== 1)
      throw new Error('Collaboration model budget exhausted');
  })();
}

/** Read current epoch without creating a tree; reservation still checks it. */
export function collaborationEpoch(rootSessionId: string) {
  if (!database) throw new Error('Collaboration database unavailable');
  const row = database
    .prepare(
      'SELECT epoch,state FROM collaboration_tree_controls WHERE root_session_id=?',
    )
    .get(rootSessionId) as { epoch: number; state: string } | undefined;
  if (row && row.state !== 'active')
    throw new Error('Collaboration tree stopped');
  return row?.epoch ?? 0;
}

/** Transition to uncertain before crossing into Pi. The durable input ledger
 * reconciles a lost acknowledgement with the original request ID. */
export function beginCollaborationSubmission(spawnId: string, ownerId: string) {
  if (!database) throw new Error('Collaboration database unavailable');
  const db = database;
  return db.transaction(() => {
    const row = db
      .prepare(
        `SELECT p.child_session_id,p.task,p.context_json,p.epoch,s.parent_thread_id,s.state,c.epoch AS current_epoch
       FROM collaboration_spawn_payloads p JOIN collaboration_spawns s ON s.id=p.spawn_id
       JOIN collaboration_threads t ON t.thread_id=p.child_session_id AND t.thread_id=s.child_thread_id
       JOIN collaboration_tree_controls c ON c.root_session_id=s.parent_thread_id
       WHERE s.id=? AND t.owner_user_id=? AND c.state='active'`,
      )
      .get(spawnId, ownerId) as
      | {
          child_session_id: string;
          task: string;
          context_json: string;
          epoch: number;
          current_epoch: number;
          parent_thread_id: string;
          state: string;
        }
      | undefined;
    if (
      !row ||
      row.epoch !== row.current_epoch ||
      !['provisioned', 'uncertain', 'submitted'].includes(row.state)
    )
      throw new Error('Collaboration submission authority unavailable');
    if (row.state === 'provisioned')
      db.prepare(
        "UPDATE collaboration_spawns SET state='uncertain',updated_at=? WHERE id=? AND state='provisioned'",
      ).run(new Date().toISOString(), spawnId);
    return row;
  })();
}

export function markCollaborationSubmitted(spawnId: string, ownerId: string) {
  if (!database) throw new Error('Collaboration database unavailable');
  const changed = database
    .prepare(
      `UPDATE collaboration_spawns SET state='submitted',updated_at=?
     WHERE id=? AND state IN ('uncertain','submitted')
       AND EXISTS (SELECT 1 FROM collaboration_spawn_payloads p
         JOIN collaboration_threads t ON t.thread_id=p.child_session_id
         JOIN collaboration_tree_controls c ON c.root_session_id=collaboration_spawns.parent_thread_id
         WHERE p.spawn_id=collaboration_spawns.id AND t.owner_user_id=?
           AND c.state='active' AND c.epoch=p.epoch)`,
    )
    .run(new Date().toISOString(), spawnId, ownerId);
  if (changed.changes !== 1) throw new Error('Collaboration submission fenced');
}
/** Initialize only missing limits; pre-existing policy values remain authoritative. */
function ensureDefaultCollaborationUsage(threadId: string, modelCalls: number) {
  if (!database) throw new Error('Collaboration database unavailable');
  const limits = {
    messages: 128,
    model_calls: modelCalls,
    tool_calls: 256,
    elapsed_ms: 3600000,
  };
  for (const [metric, ceiling] of Object.entries(limits))
    database
      .prepare(
        'INSERT OR IGNORE INTO collaboration_usage_limits(thread_id,metric,ceiling) VALUES (?,?,?)',
      )
      .run(threadId, metric, ceiling);
}

export const COLLABORATION_USAGE_METRICS = [
  'messages',
  'model_calls',
  'tool_calls',
  'elapsed_ms',
] as const;
export type CollaborationUsageMetric =
  (typeof COLLABORATION_USAGE_METRICS)[number];
export type CollaborationUsageLimits = Record<CollaborationUsageMetric, number>;

/** Immutable ceilings are configured before work. Replays must match exactly. */
export function configureCollaborationUsage(
  root: string,
  thread: string,
  limits: CollaborationUsageLimits,
) {
  if (!database) throw new Error('Collaboration database unavailable');
  if (Object.keys(limits).length !== COLLABORATION_USAGE_METRICS.length)
    throw new Error('Invalid collaboration usage ceilings');
  for (const metric of COLLABORATION_USAGE_METRICS) {
    if (!Number.isSafeInteger(limits[metric]) || limits[metric] < 0)
      throw new Error('Invalid collaboration usage ceiling');
  }
  const db = database;
  db.transaction(() => {
    const binding = db
      .prepare(
        `SELECT t.thread_id FROM collaboration_threads t
      JOIN collaboration_threads r ON r.thread_id=t.root_session_id AND r.depth=0 AND r.owner_user_id=t.owner_user_id
      WHERE t.thread_id=? AND t.root_session_id=? AND (t.thread_id=t.root_session_id OR
        (t.depth=1 AND t.parent_session_id=t.root_session_id AND EXISTS (SELECT 1 FROM collaboration_spawns s WHERE s.parent_thread_id=t.root_session_id AND s.child_thread_id=t.thread_id AND s.state IN ('provisioned','uncertain','submitted'))))`,
      )
      .get(thread, root);
    if (!binding) throw new Error('Collaboration scope unavailable');
    for (const metric of COLLABORATION_USAGE_METRICS) {
      db.prepare(
        'INSERT OR IGNORE INTO collaboration_usage_limits(thread_id,metric,ceiling) VALUES (?,?,?)',
      ).run(thread, metric, limits[metric]);
      const row = db
        .prepare(
          'SELECT ceiling FROM collaboration_usage_limits WHERE thread_id=? AND metric=?',
        )
        .get(thread, metric) as { ceiling: number } | undefined;
      if (!row || row.ceiling !== limits[metric])
        throw new Error('Collaboration usage ceiling changed');
    }
  })();
}

/** Charge both tree and child atomically. Repeated request IDs never double
 * charge; failed admission rolls back both scopes and its receipt. */
export function chargeCollaborationUsage(input: {
  root: string;
  thread: string;
  epoch: number;
  requestId: string;
  metric: CollaborationUsageMetric;
  amount: number;
  now: string;
}) {
  if (!database) throw new Error('Collaboration database unavailable');
  if (
    !input.requestId ||
    input.requestId.length > 256 ||
    !COLLABORATION_USAGE_METRICS.includes(input.metric) ||
    !Number.isSafeInteger(input.amount) ||
    input.amount <= 0
  )
    throw new Error('Invalid collaboration usage charge');
  const db = database;
  return db.transaction(() => {
    const binding = db
      .prepare(
        `SELECT t.thread_id FROM collaboration_threads t
      JOIN collaboration_tree_controls c ON c.root_session_id=t.root_session_id
      JOIN collaboration_threads r ON r.thread_id=t.root_session_id AND r.depth=0 AND r.owner_user_id=t.owner_user_id
      WHERE t.thread_id=? AND t.root_session_id=? AND (t.thread_id=t.root_session_id OR
        (t.depth=1 AND t.parent_session_id=t.root_session_id AND EXISTS (SELECT 1 FROM collaboration_spawns s WHERE s.parent_thread_id=t.root_session_id AND s.child_thread_id=t.thread_id AND s.state IN ('provisioned','uncertain','submitted'))))
      AND t.status IN ('ready','running','waiting') AND c.state='active' AND c.epoch=?`,
      )
      .get(input.thread, input.root, input.epoch);
    if (!binding) throw new Error('Collaboration scope or epoch changed');
    const receipt = db
      .prepare(
        'SELECT thread_id,metric,amount FROM collaboration_usage_charges WHERE root_session_id=? AND request_id=?',
      )
      .get(input.root, input.requestId) as
      | { thread_id: string; metric: string; amount: number }
      | undefined;
    if (receipt) {
      if (
        receipt.thread_id !== input.thread ||
        receipt.metric !== input.metric ||
        receipt.amount !== input.amount
      )
        throw new Error('Collaboration usage request conflict');
      return false;
    }
    for (const scope of input.thread === input.root
      ? [input.root]
      : [input.root, input.thread]) {
      const result = db
        .prepare(
          `UPDATE collaboration_usage_limits SET used=used+?
        WHERE thread_id=? AND metric=? AND ?<=ceiling-used`,
        )
        .run(input.amount, scope, input.metric, input.amount);
      if (result.changes !== 1)
        throw new Error('Collaboration usage budget unavailable or exhausted');
    }
    db.prepare(
      `INSERT INTO collaboration_usage_charges(root_session_id,request_id,thread_id,metric,amount,created_at) VALUES (?,?,?,?,?,?)`,
    ).run(
      input.root,
      input.requestId,
      input.thread,
      input.metric,
      input.amount,
      input.now,
    );
    return true;
  })();
}

export class CollaborationLiveCapacityUnavailable extends Error {
  constructor() {
    super('Collaboration live capacity unavailable');
  }
}

/** Freeze each child input as a distinct live turn. A completed child must
 * atomically reacquire a tree seat before any new native submission. */
export function beginCollaborationChildTurn(input: {
  sessionId: string;
  ownerId: string;
  inputId: string;
  requestId: string;
  now: string;
}) {
  if (!database) throw new Error('Collaboration database unavailable');
  const conn = database;
  return conn.transaction(() => {
    const binding = getCollaborationChild(input.sessionId);
    if (
      !binding ||
      binding.child_owner !== input.ownerId ||
      binding.bound_child !== input.sessionId ||
      binding.control_state !== 'active' ||
      binding.current_epoch !== binding.admitted_epoch ||
      !['provisioned', 'uncertain', 'submitted'].includes(binding.state)
    )
      throw new Error('Child turn authority unavailable');
    const product = conn
      .prepare(
        `SELECT state FROM product_session_inputs WHERE id=? AND session_id=? AND request_id=?`,
      )
      .get(input.inputId, input.sessionId, input.requestId) as
      | { state: string }
      | undefined;
    if (!product) throw new Error('Child turn input unavailable');
    const prior = conn
      .prepare('SELECT * FROM collaboration_child_turns WHERE input_id=?')
      .get(input.inputId) as
      | {
          child_session_id: string;
          request_id: string;
          epoch: number;
          state: string;
        }
      | undefined;
    if (prior) {
      if (
        prior.child_session_id !== input.sessionId ||
        prior.request_id !== input.requestId ||
        prior.epoch !== binding.current_epoch
      )
        throw new Error('Child turn identity changed');
      return prior;
    }
    if (!['admitted', 'submitted'].includes(product.state))
      throw new Error('Child turn input is terminal');
    const capacity = conn
      .prepare(
        `SELECT
      (SELECT COALESCE(SUM(payload_bytes),0) FROM collaboration_messages WHERE root_session_id=?) AS tree_bytes,
      (SELECT COALESCE(SUM(payload_bytes),0) FROM collaboration_messages WHERE sender_session_id=? OR receiver_session_id=?) AS child_bytes,
      (SELECT COALESCE(SUM(payload_bytes),0) FROM collaboration_messages WHERE sender_session_id=? OR receiver_session_id=?) AS root_bytes,
      (SELECT COUNT(*) FROM collaboration_final_reservations WHERE root_session_id=? AND state='reserved') AS tree_reserved,
      (SELECT COUNT(*) FROM collaboration_final_reservations WHERE child_session_id=? AND state='reserved') AS child_reserved`,
      )
      .get(
        binding.parent_thread_id,
        input.sessionId,
        input.sessionId,
        binding.parent_thread_id,
        binding.parent_thread_id,
        binding.parent_thread_id,
        input.sessionId,
      ) as {
      tree_bytes: number;
      child_bytes: number;
      root_bytes: number;
      tree_reserved: number;
      child_reserved: number;
    };
    if (
      capacity.tree_bytes + (capacity.tree_reserved + 1) * 4096 > 1024 * 1024 ||
      capacity.root_bytes + (capacity.tree_reserved + 1) * 4096 > 256 * 1024 ||
      capacity.child_bytes + (capacity.child_reserved + 1) * 4096 > 256 * 1024
    )
      throw new Error('Collaboration final capacity unavailable');
    conn
      .prepare(
        `INSERT INTO collaboration_final_reservations(input_id,root_session_id,child_session_id,state)
      VALUES (?,?,?,'reserved')`,
      )
      .run(input.inputId, binding.parent_thread_id, input.sessionId);
    if (binding.child_status === 'completed') {
      const seat = conn
        .prepare(
          `UPDATE collaboration_budgets SET live_reserved=live_reserved+1,revision=revision+1
        WHERE root_session_id=? AND live_reserved<max_live`,
        )
        .run(binding.parent_thread_id);
      if (seat.changes !== 1) throw new CollaborationLiveCapacityUnavailable();
    } else if (
      !['provisioning', 'ready', 'running', 'waiting'].includes(
        binding.child_status ?? '',
      )
    )
      throw new Error('Child turn state unavailable');
    const changed = conn
      .prepare(
        `UPDATE collaboration_threads SET status='running',completed_at=NULL,revision=revision+1
      WHERE thread_id=? AND owner_user_id=? AND status IN ('provisioning','ready','running','waiting','completed')`,
      )
      .run(input.sessionId, input.ownerId);
    if (changed.changes !== 1) throw new Error('Child turn state changed');
    conn
      .prepare(
        `INSERT INTO collaboration_child_turns
      (input_id,child_session_id,root_session_id,request_id,epoch,state,created_at)
      VALUES (?,?,?,?,?,'active',?)`,
      )
      .run(
        input.inputId,
        input.sessionId,
        binding.parent_thread_id,
        input.requestId,
        binding.current_epoch,
        input.now,
      );
    return {
      child_session_id: input.sessionId,
      request_id: input.requestId,
      epoch: binding.current_epoch,
      state: 'active',
    };
  })();
}

/** Release the seat only when this exact input has finished and no later
 * admitted child turn remains. Old monitors cannot complete a newer turn. */
export function finishCollaborationChildTurn(input: {
  sessionId: string;
  inputId: string;
  success: boolean;
  now: string;
}) {
  if (!database) throw new Error('Collaboration database unavailable');
  const conn = database;
  return conn.transaction(() => {
    const turn = conn
      .prepare(
        'SELECT * FROM collaboration_child_turns WHERE input_id=? AND child_session_id=?',
      )
      .get(input.inputId, input.sessionId) as
      | { root_session_id: string; state: string }
      | undefined;
    if (!turn) throw new Error('Child turn unavailable');
    const target = input.success ? 'completed' : 'failed';
    if (turn.state !== 'active') {
      if (turn.state === target) return false;
      throw new Error('Child turn state changed');
    }
    const product = conn
      .prepare(
        'SELECT state FROM product_session_inputs WHERE id=? AND session_id=?',
      )
      .get(input.inputId, input.sessionId) as { state: string } | undefined;
    if (product?.state !== target)
      throw new Error('Child turn completion unavailable');
    if (
      input.success &&
      !conn
        .prepare(
          "SELECT 1 FROM collaboration_final_reservations WHERE input_id=? AND state='redeemed'",
        )
        .get(input.inputId)
    )
      throw new Error('Child final admission pending');
    if (
      input.success &&
      !conn
        .prepare(
          'SELECT 1 FROM product_input_task_sources WHERE input_id=? AND session_id=?',
        )
        .get(input.inputId, input.sessionId)
    )
      throw new Error('Child native completion source unavailable');
    conn
      .prepare(
        "UPDATE collaboration_child_turns SET state=? WHERE input_id=? AND state='active'",
      )
      .run(target, input.inputId);
    if (!input.success)
      conn
        .prepare(
          "UPDATE collaboration_final_reservations SET state='released' WHERE input_id=? AND state='reserved'",
        )
        .run(input.inputId);
    const active = conn
      .prepare(
        "SELECT 1 FROM collaboration_child_turns WHERE child_session_id=? AND state='active' LIMIT 1",
      )
      .get(input.sessionId);
    if (active) return false;
    const changed = conn
      .prepare(
        `UPDATE collaboration_threads SET status=?,completed_at=?,revision=revision+1
      WHERE thread_id=? AND root_session_id=? AND status IN ('provisioning','ready','running','waiting')`,
      )
      .run(target, input.now, input.sessionId, turn.root_session_id);
    if (changed.changes !== 1) throw new Error('Child completion fenced');
    const seat = conn
      .prepare(
        `UPDATE collaboration_budgets SET live_reserved=live_reserved-1,revision=revision+1
      WHERE root_session_id=? AND live_reserved>0`,
      )
      .run(turn.root_session_id);
    if (seat.changes !== 1)
      throw new Error('Collaboration live capacity inconsistent');
    return true;
  })();
}

/** Durable user stop intent. Freezing authority and cancelling unsubmitted
 * mailbox entries happen in the same host transaction; uncertain effects stay
 * recorded for reconciliation. */
export function beginCollaborationStop(input: {
  id: string;
  ownerId: string;
  rootSessionId: string;
  childSessionId?: string;
  requestId: string;
  requestDigest: string;
  now: string;
}) {
  if (!database) throw new Error('Collaboration database unavailable');
  if (!input.requestId || Buffer.byteLength(input.requestId) > 128)
    throw new Error('Invalid stop request');
  const conn = database;
  return conn.transaction(() => {
    const root = conn
      .prepare(
        `SELECT t.thread_id,c.state,c.epoch FROM collaboration_threads t
      JOIN collaboration_tree_controls c ON c.root_session_id=t.thread_id
      WHERE t.thread_id=? AND t.owner_user_id=? AND t.depth=0 AND t.parent_session_id IS NULL`,
      )
      .get(input.rootSessionId, input.ownerId) as
      | { state: string; epoch: number }
      | undefined;
    if (!root) throw new Error('Stop authority unavailable');
    const old = conn
      .prepare(
        'SELECT * FROM collaboration_stop_requests WHERE root_session_id=? AND request_id=?',
      )
      .get(input.rootSessionId, input.requestId) as
      | {
          id: string;
          owner_user_id: string;
          child_session_id: string | null;
          request_digest: string;
          state: string;
        }
      | undefined;
    if (old) {
      if (
        old.owner_user_id !== input.ownerId ||
        old.child_session_id !== (input.childSessionId ?? null) ||
        old.request_digest !== input.requestDigest
      )
        throw new Error('Stop request conflict');
      return old;
    }
    if (root.state !== 'active') throw new Error('Collaboration tree stopped');
    let terminal = false;
    if (input.childSessionId) {
      const child = conn
        .prepare(
          `SELECT status FROM collaboration_threads WHERE thread_id=? AND parent_session_id=?
        AND root_session_id=? AND owner_user_id=? AND depth=1`,
        )
        .get(
          input.childSessionId,
          input.rootSessionId,
          input.rootSessionId,
          input.ownerId,
        ) as { status: string } | undefined;
      if (!child) throw new Error('Stop child unavailable');
      terminal = ['completed', 'failed', 'cancelled'].includes(child.status);
      if (child.status === 'completed') {
        conn
          .prepare(
            "UPDATE collaboration_threads SET status='cancelled',revision=revision+1 WHERE thread_id=? AND status='completed'",
          )
          .run(input.childSessionId);
      }
      if (!terminal) {
        const changed = conn
          .prepare(
            `UPDATE collaboration_threads SET status='stopping',revision=revision+1
          WHERE thread_id=? AND status IN ('provisioning','ready','running','waiting')`,
          )
          .run(input.childSessionId);
        if (changed.changes !== 1) throw new Error('Stop child state changed');
      }
    } else {
      if (
        conn
          .prepare(
            `UPDATE collaboration_tree_controls SET state='stopping',epoch=epoch+1,revision=revision+1
        WHERE root_session_id=? AND state='active' AND epoch=?`,
          )
          .run(input.rootSessionId, root.epoch).changes !== 1
      )
        throw new Error('Stop tree state changed');
      conn
        .prepare(
          `UPDATE collaboration_threads SET status='stopping',revision=revision+1
        WHERE root_session_id=? AND depth=1 AND status IN ('provisioning','ready','running','waiting')`,
        )
        .run(input.rootSessionId);
      const unprovisioned = conn
        .prepare(
          `SELECT id FROM collaboration_spawns
        WHERE parent_thread_id=? AND state='reserved' AND child_thread_id IS NULL`,
        )
        .all(input.rootSessionId) as Array<{ id: string }>;
      for (const reservation of unprovisioned)
        failUnprovisionedReservation(
          input.rootSessionId,
          reservation.id,
          input.now,
        );
    }
    conn
      .prepare(
        `INSERT INTO collaboration_stop_requests
      (id,root_session_id,child_session_id,owner_user_id,request_id,request_digest,state,created_at)
      VALUES (?,?,?,?,?,?,?,?)`,
      )
      .run(
        input.id,
        input.rootSessionId,
        input.childSessionId ?? null,
        input.ownerId,
        input.requestId,
        input.requestDigest,
        'fenced',
        input.now,
      );
    if (!input.childSessionId)
      conn
        .prepare(
          "UPDATE collaboration_wait_subscriptions SET state='cancelled' WHERE root_session_id=? AND state='waiting'",
        )
        .run(input.rootSessionId);
    conn
      .prepare(
        `UPDATE collaboration_user_followups SET state='cancelled'
      WHERE root_session_id=? AND state='queued' AND (? IS NULL OR child_session_id=?)`,
      )
      .run(
        input.rootSessionId,
        input.childSessionId ?? null,
        input.childSessionId ?? null,
      );
    {
      const filter = input.childSessionId
        ? 'root_session_id=? AND (sender_session_id=? OR receiver_session_id=?)'
        : 'root_session_id=?';
      const params = input.childSessionId
        ? [input.rootSessionId, input.childSessionId, input.childSessionId]
        : [input.rootSessionId];
      conn
        .prepare(
          `INSERT INTO collaboration_message_events(message_id,from_state,to_state,occurred_at,reason)
        SELECT id,'admitted','cancelled',?,'stop' FROM collaboration_messages WHERE state='admitted' AND ${filter}`,
        )
        .run(Date.parse(input.now), ...params);
      conn
        .prepare(
          `UPDATE collaboration_messages SET state='cancelled' WHERE state='admitted' AND ${filter}`,
        )
        .run(...params);
    }
    return conn
      .prepare('SELECT * FROM collaboration_stop_requests WHERE id=?')
      .get(input.id);
  })();
}

/** Terminal receipt is recorded only after the caller proves native cancellation.
 * An unproved stop remains uncertain and keeps the frozen authority. */
export function finishCollaborationStop(
  id: string,
  ownerId: string,
  success: boolean,
  now: string,
) {
  if (!database) throw new Error('Collaboration database unavailable');
  const conn = database;
  return conn.transaction(() => {
    const row = conn
      .prepare(
        'SELECT * FROM collaboration_stop_requests WHERE id=? AND owner_user_id=?',
      )
      .get(id, ownerId) as
      | {
          root_session_id: string;
          child_session_id: string | null;
          state: string;
        }
      | undefined;
    if (!row) throw new Error('Stop request unavailable');
    if (row.state === 'stopped') return row;
    if (!success) {
      conn
        .prepare(
          "UPDATE collaboration_stop_requests SET state='uncertain' WHERE id=? AND state IN ('fenced','uncertain')",
        )
        .run(id);
      return { ...row, state: 'uncertain' };
    }
    const children = row.child_session_id
      ? conn
          .prepare(
            "SELECT thread_id FROM collaboration_threads WHERE thread_id=? AND status='stopping'",
          )
          .all(row.child_session_id)
      : conn
          .prepare(
            "SELECT thread_id FROM collaboration_threads WHERE root_session_id=? AND depth=1 AND status='stopping'",
          )
          .all(row.root_session_id);
    for (const child of children as Array<{ thread_id: string }>) {
      conn
        .prepare(
          "UPDATE collaboration_child_turns SET state='cancelled' WHERE child_session_id=? AND state='active'",
        )
        .run(child.thread_id);
      conn
        .prepare(
          "UPDATE collaboration_final_reservations SET state='released' WHERE child_session_id=? AND state='reserved'",
        )
        .run(child.thread_id);
      conn
        .prepare(
          "UPDATE collaboration_threads SET status='cancelled',completed_at=?,revision=revision+1 WHERE thread_id=? AND status='stopping'",
        )
        .run(now, child.thread_id);
      if (
        conn
          .prepare(
            `UPDATE collaboration_budgets SET live_reserved=live_reserved-1,revision=revision+1
        WHERE root_session_id=? AND live_reserved>0`,
          )
          .run(row.root_session_id).changes !== 1
      )
        throw new Error('Stop live capacity inconsistent');
    }
    if (!row.child_session_id)
      conn
        .prepare(
          "UPDATE collaboration_tree_controls SET state='stopped',revision=revision+1 WHERE root_session_id=? AND state='stopping'",
        )
        .run(row.root_session_id);
    conn
      .prepare(
        "UPDATE collaboration_stop_requests SET state='stopped' WHERE id=? AND state IN ('fenced','uncertain')",
      )
      .run(id);
    return { ...row, state: 'stopped' };
  })();
}

export function collaborationStopTargets(id: string, ownerId: string) {
  if (!database) throw new Error('Collaboration database unavailable');
  const row = database
    .prepare(
      'SELECT root_session_id,child_session_id,state FROM collaboration_stop_requests WHERE id=? AND owner_user_id=?',
    )
    .get(id, ownerId) as
    | {
        root_session_id: string;
        child_session_id: string | null;
        state: string;
      }
    | undefined;
  if (!row) throw new Error('Stop request unavailable');
  if (row.state === 'stopped') return [];
  if (row.child_session_id) return [row.child_session_id];
  const children = database
    .prepare(
      "SELECT thread_id FROM collaboration_threads WHERE root_session_id=? AND depth=1 AND status='stopping'",
    )
    .all(row.root_session_id) as Array<{ thread_id: string }>;
  return [row.root_session_id, ...children.map((child) => child.thread_id)];
}

export function listPendingCollaborationStops() {
  if (!database) throw new Error('Collaboration database unavailable');
  return database
    .prepare(
      `SELECT id,owner_user_id,root_session_id,child_session_id FROM collaboration_stop_requests
    WHERE state IN ('fenced','uncertain') ORDER BY created_at,id`,
    )
    .all() as Array<{
    id: string;
    owner_user_id: string;
    root_session_id: string;
    child_session_id: string | null;
  }>;
}

export type UserFollowup = {
  id: string;
  root_session_id: string;
  child_session_id: string;
  owner_user_id: string;
  request_id: string;
  native_request_id: string;
  content: string;
  digest: string;
  epoch: number;
  batch_json: string | null;
  state: 'queued' | 'uncertain' | 'submitted' | 'completed' | 'cancelled';
  created_at: string;
};
/** User intent is a separate authority from native peer ToolTask messages. */
export function reserveCollaborationUserFollowup(input: {
  id: string;
  ownerId: string;
  rootSessionId: string;
  childSessionId: string;
  requestId: string;
  content: string;
  digest: string;
  now: string;
}) {
  if (!database) throw new Error('Collaboration database unavailable');
  if (
    !input.requestId ||
    Buffer.byteLength(input.requestId) > 128 ||
    !input.content.trim() ||
    Buffer.byteLength(input.content) > 8192
  )
    throw new Error('Invalid user followup');
  const conn = database;
  return conn.transaction(() => {
    const old = conn
      .prepare(
        'SELECT * FROM collaboration_user_followups WHERE root_session_id=? AND request_id=?',
      )
      .get(input.rootSessionId, input.requestId) as UserFollowup | undefined;
    if (old) {
      if (
        old.owner_user_id !== input.ownerId ||
        old.child_session_id !== input.childSessionId ||
        old.digest !== input.digest
      )
        throw new Error('User followup request conflict');
      return old;
    }
    const row = conn
      .prepare(
        `SELECT c.epoch FROM collaboration_threads p JOIN collaboration_threads ch ON ch.parent_session_id=p.thread_id
      JOIN collaboration_tree_controls c ON c.root_session_id=p.thread_id
      WHERE p.thread_id=? AND p.depth=0 AND p.owner_user_id=? AND ch.thread_id=? AND ch.owner_user_id=p.owner_user_id
      AND ch.depth=1 AND ch.status IN ('ready','running','waiting','completed') AND c.state='active'`,
      )
      .get(input.rootSessionId, input.ownerId, input.childSessionId) as
      | { epoch: number }
      | undefined;
    if (!row) throw new Error('User followup authority unavailable');
    conn
      .prepare(
        `INSERT INTO collaboration_user_followups
      (id,root_session_id,child_session_id,owner_user_id,request_id,native_request_id,content,digest,epoch,state,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,'queued',?)`,
      )
      .run(
        input.id,
        input.rootSessionId,
        input.childSessionId,
        input.ownerId,
        input.requestId,
        `collaboration-user:${input.id}`,
        input.content,
        input.digest,
        row.epoch,
        input.now,
      );
    // An explicit owner continuation keeps this child visible, even after the
    // new turn settles. Preserve idempotent replays and advance the CAS token.
    conn
      .prepare(
        `UPDATE collaboration_helper_retention SET retention='kept', revision=revision+1
      WHERE child_session_id=? AND retention='archived'`,
      )
      .run(input.childSessionId);
    return conn
      .prepare('SELECT * FROM collaboration_user_followups WHERE id=?')
      .get(input.id) as UserFollowup;
  })();
}
export function collaborationUserFollowupForNative(
  sessionId: string,
  requestId: string,
) {
  if (!database) throw new Error('Collaboration database unavailable');
  return database
    .prepare(
      `SELECT f.* FROM collaboration_user_followups f
    JOIN collaboration_tree_controls c ON c.root_session_id=f.root_session_id
    JOIN collaboration_threads ch ON ch.thread_id=f.child_session_id
    WHERE f.child_session_id=? AND f.native_request_id=? AND f.state IN ('queued','uncertain','submitted','completed')
      AND c.state='active' AND c.epoch=f.epoch AND ch.status IN ('ready','running','waiting','completed')`,
    )
    .get(sessionId, requestId) as UserFollowup | undefined;
}
export function listPendingUserFollowups(sessionId: string, ownerId: string) {
  if (!database) throw new Error('Collaboration database unavailable');
  return database
    .prepare(
      `SELECT * FROM collaboration_user_followups WHERE child_session_id=? AND owner_user_id=?
    AND state IN ('queued','uncertain','submitted') ORDER BY created_at,id`,
    )
    .all(sessionId, ownerId) as UserFollowup[];
}

export function listPendingUserFollowupsForRoot(
  rootSessionId: string,
  ownerId: string,
) {
  if (!database) throw new Error('Collaboration database unavailable');
  return database
    .prepare(
      `SELECT * FROM collaboration_user_followups WHERE root_session_id=? AND owner_user_id=?
    AND state IN ('queued','uncertain','submitted') ORDER BY created_at,id`,
    )
    .all(rootSessionId, ownerId) as UserFollowup[];
}

/** Cancel a charge only when the provider request never crossed dispatch. */
export function cancelUndispatchedCollaborationUsage(
  root: string,
  requestId: string,
  now: string,
) {
  if (!database) throw new Error('Collaboration database unavailable');
  const conn = database;
  return conn.transaction(() => {
    const prior = conn
      .prepare(
        'SELECT 1 FROM collaboration_usage_cancellations WHERE root_session_id=? AND request_id=?',
      )
      .get(root, requestId);
    if (prior) return false;
    const charge = conn
      .prepare(
        'SELECT thread_id,metric,amount FROM collaboration_usage_charges WHERE root_session_id=? AND request_id=?',
      )
      .get(root, requestId) as
      | { thread_id: string; metric: string; amount: number }
      | undefined;
    if (!charge) throw new Error('Usage charge unavailable');
    for (const scope of charge.thread_id === root
      ? [root]
      : [root, charge.thread_id]) {
      if (
        conn
          .prepare(
            'UPDATE collaboration_usage_limits SET used=used-? WHERE thread_id=? AND metric=? AND used>=?',
          )
          .run(charge.amount, scope, charge.metric, charge.amount).changes !== 1
      )
        throw new Error('Usage cancellation inconsistent');
    }
    conn
      .prepare(
        "INSERT INTO collaboration_usage_cancellations(root_session_id,request_id,reason,created_at) VALUES (?,?,'not_dispatched',?)",
      )
      .run(root, requestId, now);
    return true;
  })();
}

/** Revision is an invalidation hint; the owner-authorized projection is the
 * source of truth. This never changes control epoch or execution state. */
export function touchCollaborationRevision(root: string, ownerId: string) {
  if (!database) throw new Error('Collaboration database unavailable');
  const conn = database;
  return conn.transaction(() => {
    const changed = conn
      .prepare(
        `UPDATE collaboration_tree_controls SET revision=revision+1 WHERE root_session_id=?
      AND EXISTS (SELECT 1 FROM collaboration_threads t WHERE t.thread_id=collaboration_tree_controls.root_session_id AND t.owner_user_id=? AND t.depth=0)`,
      )
      .run(root, ownerId);
    if (changed.changes !== 1)
      throw new Error('Collaboration tree unavailable');
    return (
      conn
        .prepare(
          'SELECT revision FROM collaboration_tree_controls WHERE root_session_id=?',
        )
        .get(root) as { revision: number }
    ).revision;
  })();
}

export function getUserFollowup(id: string, ownerId: string) {
  if (!database) throw new Error('Collaboration database unavailable');
  return database
    .prepare(
      'SELECT * FROM collaboration_user_followups WHERE id=? AND owner_user_id=?',
    )
    .get(id, ownerId) as UserFollowup | undefined;
}

/** Release only a turn whose original native request was proven absent. */
export function cancelUndispatchedChildTurn(
  sessionId: string,
  inputId: string,
  now: string,
) {
  if (!database) throw new Error('Collaboration database unavailable');
  const conn = database;
  return conn.transaction(() => {
    const turn = conn
      .prepare(
        'SELECT * FROM collaboration_child_turns WHERE input_id=? AND child_session_id=?',
      )
      .get(inputId, sessionId) as
      | { root_session_id: string; state: string }
      | undefined;
    if (!turn || turn.state !== 'active') return;
    conn
      .prepare(
        "UPDATE collaboration_child_turns SET state='cancelled' WHERE input_id=? AND state='active'",
      )
      .run(inputId);
    conn
      .prepare(
        "UPDATE collaboration_final_reservations SET state='released' WHERE input_id=? AND state='reserved'",
      )
      .run(inputId);
    if (
      conn
        .prepare(
          "SELECT 1 FROM collaboration_child_turns WHERE child_session_id=? AND state='active'",
        )
        .get(sessionId)
    )
      return;
    const previous = conn
      .prepare(
        "SELECT 1 FROM collaboration_child_turns WHERE child_session_id=? AND state='completed' LIMIT 1",
      )
      .get(sessionId);
    const changed = conn
      .prepare(
        `UPDATE collaboration_threads SET status=?,completed_at=?,revision=revision+1
      WHERE thread_id=? AND root_session_id=? AND status IN ('running','ready','waiting')`,
      )
      .run(
        previous ? 'completed' : 'ready',
        previous ? now : null,
        sessionId,
        turn.root_session_id,
      );
    if (changed.changes !== 1)
      throw new Error('Undispatched child state changed');
    if (
      conn
        .prepare(
          `UPDATE collaboration_budgets SET live_reserved=live_reserved-1,revision=revision+1
      WHERE root_session_id=? AND live_reserved>0`,
        )
        .run(turn.root_session_id).changes !== 1
    )
      throw new Error('Undispatched child capacity inconsistent');
  })();
}

/** Tree-wide wall deadline is checked before model/tool effects. */
export function assertCollaborationDeadline(
  rootSessionId: string,
  now: number,
) {
  if (!database) throw new Error('Collaboration database unavailable');
  const row = database
    .prepare(
      `SELECT t.created_at,l.ceiling FROM collaboration_threads t
    JOIN collaboration_usage_limits l ON l.thread_id=t.thread_id AND l.metric='elapsed_ms'
    WHERE t.thread_id=? AND t.depth=0`,
    )
    .get(rootSessionId) as { created_at: string; ceiling: number } | undefined;
  const start = row ? Date.parse(row.created_at) : NaN;
  if (!row || !Number.isFinite(start) || now - start >= row.ceiling)
    throw new Error('Collaboration time budget exhausted');
}
