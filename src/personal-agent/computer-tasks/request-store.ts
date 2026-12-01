import { createHash } from 'node:crypto';
import { containsSensitiveCollaborationText } from '../collaboration/context-snapshot.js';
import {
  bindComputerTaskExecutionDatabase,
  createComputerTaskExecutionSchema,
  fenceComputerTaskExecution,
  fenceComputerTaskExecutionsOnRestart,
} from './execution-store.js';

interface Database {
  exec(sql: string): void;
  prepare(sql: string): {
    get(...args: any[]): unknown;
    all(...args: any[]): unknown[];
    run(...args: any[]): { changes: number | bigint };
  };
}
export type ComputerTaskRequest = {
  id: string;
  owner_id: string;
  parent_session_id: string;
  source_input_id: string;
  native_source_id: string;
  native_task_id: number;
  call_id: string;
  epoch: number;
  goal: string;
  state: 'awaiting_owner' | 'stopped';
  created_at: number;
  expires_at: number;
};
let database: Database | null = null;
export function bindComputerTaskRequestDatabase(value: Database | null) {
  database = value;
  bindComputerTaskExecutionDatabase(value);
}
export function createComputerTaskRequestSchema(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS computer_task_requests (
    id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, parent_session_id TEXT NOT NULL,
    source_input_id TEXT NOT NULL, native_source_id TEXT NOT NULL,
    native_task_id INTEGER NOT NULL CHECK(native_task_id>0), call_id TEXT NOT NULL,
    epoch INTEGER NOT NULL CHECK(epoch>=0), goal TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('awaiting_owner','stopped')),
    created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
    UNIQUE(parent_session_id,native_task_id,call_id)
  );
  CREATE TABLE IF NOT EXISTS computer_task_request_generations (
    request_id TEXT PRIMARY KEY REFERENCES computer_task_requests(id),
    generation_task_id INTEGER NOT NULL CHECK(generation_task_id>0)
  );
  CREATE TRIGGER IF NOT EXISTS computer_task_request_generation_immutable
    BEFORE UPDATE ON computer_task_request_generations
    BEGIN SELECT RAISE(ABORT,'ComputerTask generation is immutable'); END;
  CREATE TRIGGER IF NOT EXISTS computer_task_request_generation_no_delete
    BEFORE DELETE ON computer_task_request_generations
    BEGIN SELECT RAISE(ABORT,'ComputerTask generation is immutable'); END;
  CREATE TABLE IF NOT EXISTS computer_task_image_consents (
    request_id TEXT PRIMARY KEY REFERENCES computer_task_requests(id),
    scope_json TEXT NOT NULL CHECK(json_valid(scope_json)),
    scope_digest TEXT NOT NULL,
    decision TEXT NOT NULL CHECK(decision IN ('allow','deny')),
    decided_at INTEGER NOT NULL
  );
  CREATE TRIGGER IF NOT EXISTS computer_task_image_consent_immutable
    BEFORE UPDATE ON computer_task_image_consents
    BEGIN SELECT RAISE(ABORT,'ComputerTask image consent is immutable'); END;
  CREATE TRIGGER IF NOT EXISTS computer_task_image_consent_no_delete
    BEFORE DELETE ON computer_task_image_consents
    BEGIN SELECT RAISE(ABORT,'ComputerTask image consent is immutable'); END;
  CREATE TABLE IF NOT EXISTS computer_task_image_revocations (
    request_id TEXT PRIMARY KEY REFERENCES computer_task_requests(id),
    owner_id TEXT NOT NULL,
    revoked_at INTEGER NOT NULL
  );
  CREATE TRIGGER IF NOT EXISTS computer_task_image_revocation_immutable
    BEFORE UPDATE ON computer_task_image_revocations
    BEGIN SELECT RAISE(ABORT,'ComputerTask image revocation is immutable'); END;
  CREATE TRIGGER IF NOT EXISTS computer_task_image_revocation_no_delete
    BEFORE DELETE ON computer_task_image_revocations
    BEGIN SELECT RAISE(ABORT,'ComputerTask image revocation is immutable'); END;
  CREATE TABLE IF NOT EXISTS computer_task_sessions (
    request_id TEXT PRIMARY KEY REFERENCES computer_task_requests(id),
    owner_id TEXT NOT NULL, session_id TEXT NOT NULL UNIQUE,
    workspace_jid TEXT NOT NULL UNIQUE, model_fingerprint TEXT NOT NULL,
    consent_scope_digest TEXT NOT NULL, created_at INTEGER NOT NULL
  );
  CREATE TRIGGER IF NOT EXISTS computer_task_session_immutable
    BEFORE UPDATE ON computer_task_sessions
    BEGIN SELECT RAISE(ABORT,'ComputerTask Session binding is immutable'); END;
  CREATE TRIGGER IF NOT EXISTS computer_task_session_no_delete
    BEFORE DELETE ON computer_task_sessions
    BEGIN SELECT RAISE(ABORT,'ComputerTask Session binding is immutable'); END;
  CREATE TABLE IF NOT EXISTS computer_task_starts (
    request_id TEXT PRIMARY KEY REFERENCES computer_task_requests(id), owner_id TEXT NOT NULL,
    parent_session_id TEXT NOT NULL, task_session_id TEXT NOT NULL,
    device_consent_id TEXT NOT NULL, consent_digest TEXT NOT NULL,
    native_input_request_id TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL
  );
  CREATE TRIGGER IF NOT EXISTS computer_task_start_immutable BEFORE UPDATE ON computer_task_starts
    BEGIN SELECT RAISE(ABORT,'ComputerTask start is immutable'); END;
  CREATE TRIGGER IF NOT EXISTS computer_task_start_no_delete BEFORE DELETE ON computer_task_starts
    BEGIN SELECT RAISE(ABORT,'ComputerTask start is immutable'); END;
  CREATE TABLE IF NOT EXISTS computer_task_native_leases (
    request_id TEXT PRIMARY KEY REFERENCES computer_task_requests(id), owner_id TEXT NOT NULL,
    parent_session_id TEXT NOT NULL, task_session_id TEXT NOT NULL,
    source_input_id TEXT NOT NULL, source_id TEXT NOT NULL,
    native_tool_task_id INTEGER NOT NULL, generation_task_id INTEGER NOT NULL, call_id TEXT NOT NULL, epoch INTEGER NOT NULL,
    native_conversation_id INTEGER NOT NULL, scope_digest TEXT NOT NULL, registry_version TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('active','stopped','expired','uncertain')),
    created_at INTEGER NOT NULL
  );
  CREATE TRIGGER IF NOT EXISTS computer_task_native_lease_immutable
    BEFORE UPDATE OF request_id,owner_id,parent_session_id,task_session_id,source_input_id,source_id,native_tool_task_id,generation_task_id,call_id,epoch,native_conversation_id,scope_digest,registry_version,created_at ON computer_task_native_leases
    BEGIN SELECT RAISE(ABORT,'ComputerTask native lease is immutable'); END;
  CREATE TRIGGER IF NOT EXISTS computer_task_native_lease_terminal
    BEFORE UPDATE OF state ON computer_task_native_leases WHEN OLD.state!='active' AND NEW.state!=OLD.state
    BEGIN SELECT RAISE(ABORT,'ComputerTask native lease is terminal'); END;
  CREATE TRIGGER IF NOT EXISTS computer_task_native_lease_no_delete BEFORE DELETE ON computer_task_native_leases
    BEGIN SELECT RAISE(ABORT,'ComputerTask native lease is immutable'); END;
  CREATE TABLE IF NOT EXISTS computer_task_native_abort_receipts (
    request_id TEXT PRIMARY KEY REFERENCES computer_task_native_leases(request_id),
    owner_id TEXT NOT NULL, outcome TEXT NOT NULL CHECK(outcome IN ('marked','terminal')),
    created_at INTEGER NOT NULL
  );
  CREATE TRIGGER IF NOT EXISTS computer_task_native_abort_receipt_immutable BEFORE UPDATE ON computer_task_native_abort_receipts
    BEGIN SELECT RAISE(ABORT,'ComputerTask native abort receipt is immutable'); END;
  CREATE TRIGGER IF NOT EXISTS computer_task_native_abort_receipt_no_delete BEFORE DELETE ON computer_task_native_abort_receipts
    BEGIN SELECT RAISE(ABORT,'ComputerTask native abort receipt is immutable'); END;
  CREATE TABLE IF NOT EXISTS computer_task_model_bindings (
    request_id TEXT PRIMARY KEY REFERENCES computer_task_requests(id),
    profile_id TEXT NOT NULL, profile_identity_hash TEXT NOT NULL,
    provider_id TEXT NOT NULL, model_id TEXT NOT NULL,
    connection_revision TEXT NOT NULL, configuration_digest TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TRIGGER IF NOT EXISTS computer_task_model_binding_immutable
    BEFORE UPDATE ON computer_task_model_bindings
    BEGIN SELECT RAISE(ABORT,'ComputerTask model binding is immutable'); END;
  CREATE TRIGGER IF NOT EXISTS computer_task_model_binding_no_delete
    BEFORE DELETE ON computer_task_model_bindings
    BEGIN SELECT RAISE(ABORT,'ComputerTask model binding is immutable'); END;
  CREATE TRIGGER IF NOT EXISTS computer_task_request_identity_immutable
    BEFORE UPDATE OF id,owner_id,parent_session_id,source_input_id,native_source_id,native_task_id,call_id,epoch,goal,created_at,expires_at
    ON computer_task_requests BEGIN SELECT RAISE(ABORT,'ComputerTask request is immutable'); END;
  CREATE TRIGGER IF NOT EXISTS computer_task_request_stop_terminal
    BEFORE UPDATE OF state ON computer_task_requests WHEN OLD.state='stopped' AND NEW.state!='stopped'
    BEGIN SELECT RAISE(ABORT,'ComputerTask request is stopped'); END;`);
  createComputerTaskExecutionSchema(db);
}
function db() {
  if (!database) throw new Error('ComputerTask request storage unavailable');
  return database;
}
let savepointSeq = 0;
function tx<T>(value: Database, operation: () => T): T {
  const conn = value as Database & {
    inTransaction?: boolean;
    isTransaction?: boolean;
  };
  if (conn.inTransaction === true || conn.isTransaction === true) {
    const sp = `ct_sp_${++savepointSeq}`;
    value.exec(`SAVEPOINT ${sp}`);
    try {
      const result = operation();
      value.exec(`RELEASE SAVEPOINT ${sp}`);
      return result;
    } catch (error) {
      value.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
      value.exec(`RELEASE SAVEPOINT ${sp}`);
      throw error;
    }
  }
  value.exec('BEGIN IMMEDIATE');
  try {
    const result = operation();
    value.exec('COMMIT');
    return result;
  } catch (error) {
    value.exec('ROLLBACK');
    throw error;
  }
}
/** Host-only reservation of an inert user request, not execution authority.
 * All identity/provenance values come from the active verified Pi callback. */
export function reserveComputerTaskRequest(input: {
  id: string;
  ownerId: string;
  parentSessionId: string;
  inputId: string;
  submissionId: number;
  nativeSourceId: string;
  nativeTaskId: number;
  generationTaskId: number;
  callId: string;
  epoch: number;
  goal: string;
  now: number;
  checkedAt: number;
  expiresAt: number;
}): ComputerTaskRequest {
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      input.id,
    ) ||
    !/^[a-f0-9]{64}$/.test(input.nativeSourceId) ||
    !input.goal.trim() ||
    input.goal.length > 4096 ||
    containsSensitiveCollaborationText(input.goal) ||
    !Number.isSafeInteger(input.nativeTaskId) ||
    input.nativeTaskId <= 0 ||
    !Number.isSafeInteger(input.generationTaskId) ||
    input.generationTaskId <= 0 ||
    !Number.isSafeInteger(input.submissionId) ||
    input.submissionId <= 0 ||
    !Number.isSafeInteger(input.now) ||
    input.now < 0 ||
    !Number.isSafeInteger(input.checkedAt) ||
    input.checkedAt < input.now ||
    !Number.isSafeInteger(input.expiresAt) ||
    input.expiresAt <= input.checkedAt ||
    input.expiresAt - input.now > 15 * 60_000 ||
    !Number.isSafeInteger(input.epoch) ||
    input.epoch < 0 ||
    !input.callId ||
    input.callId.length > 256
  )
    throw new Error('ComputerTask request unavailable');
  const conn = db();
  return tx(conn, () => {
    const source = conn
      .prepare(
        `SELECT i.id FROM product_session_inputs i
      JOIN product_session_runtimes r ON r.session_id=i.session_id
      JOIN agents a ON a.id=r.session_id AND a.kind='conversation' AND a.chat_jid=r.workspace_jid AND a.group_folder=r.group_folder
      JOIN registered_groups w ON w.jid=r.workspace_jid AND w.folder=r.group_folder AND w.created_by=r.owner_user_id
      JOIN users u ON u.id=r.owner_user_id AND u.status='active' AND u.deleted_at IS NULL
      WHERE i.id=? AND i.session_id=? AND i.submission_id=? AND i.state='submitted'
      AND r.owner_user_id=? AND (a.created_by=r.owner_user_id OR a.created_by IS NULL)
      AND r.runtime_kind='pi-durable' AND r.state='ready' AND r.goal_id IS NULL
      AND (a.source_kind IS NULL OR a.source_kind='manual')
      AND NOT EXISTS (SELECT 1 FROM product_cloud_sessions cloud WHERE cloud.session_id=r.session_id)
      AND NOT EXISTS (SELECT 1 FROM bot_group_dot_sessions origin WHERE origin.session_id=r.session_id)
      AND NOT EXISTS (SELECT 1 FROM bot_handoff_associations handoff WHERE handoff.session_id=r.session_id)
      AND NOT EXISTS (SELECT 1 FROM channel_mounts mount WHERE mount.session_id=r.session_id)
      AND NOT EXISTS (SELECT 1 FROM im_context_bindings binding WHERE binding.agent_id=r.session_id)
      AND NOT EXISTS (SELECT 1 FROM router_state channel WHERE channel.key=('channel_session_owner:' || r.group_folder || ':' || r.session_id))
      AND NOT EXISTS (SELECT 1 FROM collaboration_threads child WHERE child.thread_id=r.session_id AND child.depth=1)
      AND NOT EXISTS (SELECT 1 FROM collaboration_spawn_payloads child WHERE child.child_session_id=r.session_id)
      AND json_extract(i.payload,'$.sender')=? AND json_extract(i.payload,'$.origin') IS NULL
      AND json_extract(i.payload,'$.execution') IS NULL
      AND NOT EXISTS (SELECT 1 FROM product_queue_controls q WHERE q.session_id=i.session_id AND q.state IN ('pending','applied')
        AND json_extract(q.payload,'$.command.action')='cancel' AND json_extract(q.payload,'$.command.submissionId')=i.submission_id)
      AND NOT EXISTS (SELECT 1 FROM product_queue_controls q WHERE q.session_id=i.session_id AND q.state IN ('pending','applied')
        AND json_extract(q.payload,'$.command.action')='abort' AND (json_extract(q.payload,'$.command.taskId')=? OR q.state='pending'))
      AND ((?=0 AND NOT EXISTS (SELECT 1 FROM collaboration_tree_controls c WHERE c.root_session_id=r.session_id))
        OR EXISTS (SELECT 1 FROM collaboration_tree_controls c WHERE c.root_session_id=r.session_id AND c.state='active' AND c.epoch=?))`,
      )
      .get(
        input.inputId,
        input.parentSessionId,
        input.submissionId,
        input.ownerId,
        input.ownerId,
        input.generationTaskId,
        input.epoch,
        input.epoch,
      );
    if (!source) throw new Error('ComputerTask source unavailable');
    const existing = conn
      .prepare(
        'SELECT * FROM computer_task_requests WHERE parent_session_id=? AND native_task_id=? AND call_id=?',
      )
      .get(input.parentSessionId, input.nativeTaskId, input.callId) as
      | ComputerTaskRequest
      | undefined;
    if (existing) {
      const generation = conn
        .prepare(
          'SELECT generation_task_id FROM computer_task_request_generations WHERE request_id=?',
        )
        .get(existing.id) as { generation_task_id: number } | undefined;
      if (
        generation?.generation_task_id !== input.generationTaskId ||
        existing.id !== input.id ||
        existing.owner_id !== input.ownerId ||
        existing.source_input_id !== input.inputId ||
        existing.native_source_id !== input.nativeSourceId ||
        existing.epoch !== input.epoch ||
        existing.goal !== input.goal ||
        existing.created_at !== input.now ||
        existing.expires_at !== input.expiresAt
      )
        throw new Error('ComputerTask request conflict');
      return existing;
    }
    const count = conn
      .prepare(
        `SELECT count(*) AS count FROM computer_task_requests t
        JOIN product_session_inputs i ON i.id=t.source_input_id AND i.session_id=t.parent_session_id
        JOIN computer_task_request_generations g ON g.request_id=t.id
        WHERE t.parent_session_id=? AND t.state='awaiting_owner' AND t.expires_at>? AND i.state!='failed'
        AND NOT EXISTS (SELECT 1 FROM product_queue_controls q WHERE q.session_id=i.session_id AND q.state IN ('pending','applied')
          AND ((json_extract(q.payload,'$.command.action')='cancel' AND json_extract(q.payload,'$.command.submissionId')=i.submission_id)
            OR (json_extract(q.payload,'$.command.action')='abort' AND (json_extract(q.payload,'$.command.taskId')=g.generation_task_id OR i.state!='completed' OR q.state='pending'))))
        AND ((t.epoch=0 AND NOT EXISTS (SELECT 1 FROM collaboration_tree_controls c WHERE c.root_session_id=t.parent_session_id))
          OR EXISTS (SELECT 1 FROM collaboration_tree_controls c WHERE c.root_session_id=t.parent_session_id AND c.state='active' AND c.epoch=t.epoch))`,
      )
      .get(input.parentSessionId, input.checkedAt) as { count: number };
    if (count.count >= 3) throw new Error('ComputerTask request limit reached');
    conn
      .prepare(
        `INSERT INTO computer_task_requests(id,owner_id,parent_session_id,source_input_id,native_source_id,native_task_id,call_id,epoch,goal,state,created_at,expires_at)
      VALUES(?,?,?,?,?,?,?,?,?,'awaiting_owner',?,?)`,
      )
      .run(
        input.id,
        input.ownerId,
        input.parentSessionId,
        input.inputId,
        input.nativeSourceId,
        input.nativeTaskId,
        input.callId,
        input.epoch,
        input.goal,
        input.now,
        input.expiresAt,
      );
    conn
      .prepare(
        'INSERT INTO computer_task_request_generations(request_id,generation_task_id) VALUES(?,?)',
      )
      .run(input.id, input.generationTaskId);
    return conn
      .prepare('SELECT * FROM computer_task_requests WHERE id=?')
      .get(input.id) as ComputerTaskRequest;
  });
}
export function listComputerTaskRequests(
  ownerId: string,
  sessionId: string,
  now: number,
) {
  return db()
    .prepare(
      `SELECT t.id,t.goal,t.state,t.created_at,t.expires_at FROM computer_task_requests t
      JOIN product_session_inputs i ON i.id=t.source_input_id AND i.session_id=t.parent_session_id
      JOIN computer_task_request_generations g ON g.request_id=t.id
      WHERE t.owner_id=? AND t.parent_session_id=? AND t.state='awaiting_owner' AND t.expires_at>? AND i.state!='failed'
      AND NOT EXISTS (SELECT 1 FROM product_queue_controls q WHERE q.session_id=i.session_id AND q.state IN ('pending','applied')
        AND ((json_extract(q.payload,'$.command.action')='cancel' AND json_extract(q.payload,'$.command.submissionId')=i.submission_id)
          OR (json_extract(q.payload,'$.command.action')='abort' AND (json_extract(q.payload,'$.command.taskId')=g.generation_task_id OR i.state!='completed' OR q.state='pending'))))
      AND ((t.epoch=0 AND NOT EXISTS (SELECT 1 FROM collaboration_tree_controls c WHERE c.root_session_id=t.parent_session_id))
        OR EXISTS (SELECT 1 FROM collaboration_tree_controls c WHERE c.root_session_id=t.parent_session_id AND c.state='active' AND c.epoch=t.epoch))
      ORDER BY t.created_at,t.id LIMIT 3`,
    )
    .all(ownerId, sessionId, now);
}
export function stopComputerTaskRequest(
  ownerId: string,
  sessionId: string,
  id: string,
) {
  const conn = db();
  return tx(conn, () => {
    const row = conn
      .prepare(
        'SELECT * FROM computer_task_requests WHERE owner_id=? AND parent_session_id=? AND id=?',
      )
      .get(ownerId, sessionId, id) as ComputerTaskRequest | undefined;
    if (!row) throw new Error('ComputerTask request unavailable');
    if (row.state === 'awaiting_owner')
      conn
        .prepare(
          "UPDATE computer_task_requests SET state='stopped' WHERE id=? AND owner_id=? AND parent_session_id=? AND state='awaiting_owner'",
        )
        .run(id, ownerId, sessionId);
    conn
      .prepare(
        "UPDATE computer_task_native_leases SET state='stopped' WHERE request_id=? AND owner_id=? AND state='active'",
      )
      .run(id, ownerId);
    fenceComputerTaskExecution(id, ownerId, 'stopped', 'owner_stopped');
    return {
      id: row.id,
      state: 'stopped' as const,
      scope: 'pending_request' as const,
    };
  });
}

/** Freeze a server-resolved model selection while the request is still live.
 * This receipt grants neither image access nor execution authority. */
export function bindComputerTaskRequestModel(
  ownerId: string,
  sessionId: string,
  requestId: string,
  resolve: () => {
    profileId: string;
    profileIdentityHash: string;
    providerId: string;
    modelId: string;
    connectionRevision: string;
    configurationDigest: string;
  },
) {
  const conn = db();
  return tx(conn, () => {
    const live = listComputerTaskRequests(
      ownerId,
      sessionId,
      Date.now(),
    ) as ComputerTaskRequest[];
    if (!live.some((r) => r.id === requestId))
      throw new Error('ComputerTask request unavailable');
    const selection = resolve();
    const existing = conn
      .prepare('SELECT * FROM computer_task_model_bindings WHERE request_id=?')
      .get(requestId) as Record<string, unknown> | undefined;
    if (existing) {
      if (
        existing.profile_id !== selection.profileId ||
        existing.profile_identity_hash !== selection.profileIdentityHash ||
        existing.provider_id !== selection.providerId ||
        existing.model_id !== selection.modelId ||
        existing.connection_revision !== selection.connectionRevision ||
        existing.configuration_digest !== selection.configurationDigest
      )
        throw new Error('ComputerTask model selection conflict');
    } else {
      conn
        .prepare(
          `INSERT INTO computer_task_model_bindings
        (request_id,profile_id,profile_identity_hash,provider_id,model_id,connection_revision,configuration_digest,created_at)
        VALUES(?,?,?,?,?,?,?,?)`,
        )
        .run(
          requestId,
          selection.profileId,
          selection.profileIdentityHash,
          selection.providerId,
          selection.modelId,
          selection.connectionRevision,
          selection.configurationDigest,
          Date.now(),
        );
    }
    return {
      requestId,
      profileId: selection.profileId,
      providerId: selection.providerId,
      modelId: selection.modelId,
      imageSupport: 'unverified' as const,
      scope: 'model_selection' as const,
    };
  });
}

/** Read-only projection of a previously selected model. The stored revision is
 * intentionally not exposed and this historical receipt is not proof that the
 * connection, source, or device is valid for future dispatch. */
export function readComputerTaskRequestModel(
  ownerId: string,
  sessionId: string,
  requestId: string,
) {
  const conn = db();
  return tx(conn, () => {
    const live = listComputerTaskRequests(
      ownerId,
      sessionId,
      Date.now(),
    ) as ComputerTaskRequest[];
    if (!live.some((r) => r.id === requestId))
      throw new Error('ComputerTask request unavailable');
    const row = conn
      .prepare(
        'SELECT profile_id,provider_id,model_id FROM computer_task_model_bindings WHERE request_id=?',
      )
      .get(requestId) as
      | { profile_id: string; provider_id: string; model_id: string }
      | undefined;
    return row
      ? {
          requestId,
          profileId: row.profile_id,
          providerId: row.provider_id,
          modelId: row.model_id,
          imageSupport: 'unverified' as const,
          scope: 'model_selection' as const,
          connectionStatus: 'not_checked' as const,
        }
      : null;
  });
}

export type ImageConsentModel = {
  profile_id: string;
  profile_identity_hash: string;
  provider_id: string;
  model_id: string;
  connection_revision: string;
  configuration_digest: string;
};
export type ImageConsentScope = {
  version: 1;
  purpose: 'send_computer_images_to_selected_model';
  request: ComputerTaskRequest;
  model: ImageConsentModel;
  computer: {
    version: 1;
    kind: 'local-device';
    sessionId: string;
    dotId: string;
    resourceId: string;
    consentId: string;
    deviceGrantId: string;
    expiresAt: number;
    observe: boolean;
    act: boolean;
    images: boolean;
    authorityDigest: string;
  };
};
/** The callback is trusted server code and revalidates the current owner,
 * frozen model connection, and existing device grant. The result is a scoped
 * owner decision only; no new device grant or execution permission is created. */
export function computerTaskImageConsent(input: {
  ownerId: string;
  sessionId: string;
  requestId: string;
  resolve: (
    request: ComputerTaskRequest,
    model: ImageConsentModel,
  ) => ImageConsentScope;
  response?: { digest: string; decision: 'allow' | 'deny' };
}) {
  const conn = db();
  return tx(conn, () => {
    const now = Date.now();
    const live = listComputerTaskRequests(
      input.ownerId,
      input.sessionId,
      now,
    ) as ComputerTaskRequest[];
    if (!live.some((item) => item.id === input.requestId))
      throw new Error('ComputerTask unavailable');
    const request = conn
      .prepare(
        'SELECT * FROM computer_task_requests WHERE id=? AND owner_id=? AND parent_session_id=?',
      )
      .get(input.requestId, input.ownerId, input.sessionId) as
      | ComputerTaskRequest
      | undefined;
    const model = conn
      .prepare(
        'SELECT profile_id,profile_identity_hash,provider_id,model_id,connection_revision,configuration_digest FROM computer_task_model_bindings WHERE request_id=?',
      )
      .get(input.requestId) as ImageConsentModel | undefined;
    if (!request || !model) throw new Error('ComputerTask model unavailable');
    const scope = input.resolve(request, model);
    if (
      scope.request.id !== input.requestId ||
      scope.request.owner_id !== input.ownerId ||
      scope.request.parent_session_id !== input.sessionId ||
      scope.computer.sessionId !== input.sessionId ||
      !scope.computer.images ||
      !scope.computer.observe ||
      scope.computer.expiresAt <= now
    )
      throw new Error('ComputerTask image authority unavailable');
    const scopeJson = JSON.stringify(scope);
    const checkedAt = Date.now();
    if (
      checkedAt >= request.expires_at ||
      checkedAt >= scope.computer.expiresAt ||
      JSON.stringify(input.resolve(request, model)) !== scopeJson
    )
      throw new Error('ComputerTask image scope changed');
    const digest = createHash('sha256').update(scopeJson).digest('hex');
    const prior = conn
      .prepare(
        'SELECT scope_json,scope_digest,decision FROM computer_task_image_consents WHERE request_id=?',
      )
      .get(input.requestId) as
      | { scope_json: string; scope_digest: string; decision: 'allow' | 'deny' }
      | undefined;
    if (
      prior &&
      (prior.scope_json !== scopeJson || prior.scope_digest !== digest)
    )
      throw new Error('ComputerTask image scope changed');
    const revoked = !!conn
      .prepare(
        'SELECT 1 FROM computer_task_image_revocations WHERE request_id=? AND owner_id=?',
      )
      .get(input.requestId, input.ownerId);
    if (input.response) {
      if (revoked) throw new Error('ComputerTask image consent revoked');
      if (
        input.response.digest !== digest ||
        (prior && prior.decision !== input.response.decision)
      )
        throw new Error('ComputerTask image decision conflict');
      if (!prior)
        conn
          .prepare(
            'INSERT INTO computer_task_image_consents(request_id,scope_json,scope_digest,decision,decided_at) VALUES(?,?,?,?,?)',
          )
          .run(
            input.requestId,
            scopeJson,
            digest,
            input.response.decision,
            now,
          );
    }
    return {
      requestId: input.requestId,
      goal: request.goal,
      profileId: model.profile_id,
      providerId: model.provider_id,
      modelId: model.model_id,
      computerId: scope.computer.resourceId,
      deviceConsentId: scope.computer.consentId,
      expiresAt: Math.min(request.expires_at, scope.computer.expiresAt),
      purpose: scope.purpose,
      digest,
      decision: revoked
        ? ('revoked' as const)
        : (input.response?.decision ?? prior?.decision ?? null),
      imageSupport: 'unverified' as const,
      scope: 'image_consent_only' as const,
      execution: 'not_started' as const,
    };
  });
}

/** Revocation is an independent terminal owner fence. It may be recorded even
 * before a decision arrives, so a concurrent or late allow cannot overtake it.
 * This does not revoke the existing device grant or stop native/device work. */
export function revokeComputerTaskImageConsent(
  ownerId: string,
  sessionId: string,
  requestId: string,
) {
  const conn = db();
  return tx(conn, () => {
    const request = conn
      .prepare(
        'SELECT id FROM computer_task_requests WHERE id=? AND owner_id=? AND parent_session_id=?',
      )
      .get(requestId, ownerId, sessionId);
    if (!request) throw new Error('ComputerTask request unavailable');
    conn
      .prepare(
        'INSERT OR IGNORE INTO computer_task_image_revocations(request_id,owner_id,revoked_at) VALUES(?,?,?)',
      )
      .run(requestId, ownerId, Date.now());
    conn
      .prepare(
        "UPDATE computer_task_native_leases SET state='stopped' WHERE request_id=? AND owner_id=? AND state='active'",
      )
      .run(requestId, ownerId);
    fenceComputerTaskExecution(
      requestId,
      ownerId,
      'revoked',
      'image_consent_revoked',
    );
    return {
      requestId,
      decision: 'revoked' as const,
      scope: 'image_consent_only' as const,
    };
  });
}

/** Atomically bind the first isolated Product Session to the exact approved
 * image proposal. The callback creates a blocked Product runtime; no Pi input,
 * native lease or device permission is granted by this reservation. */
export function provisionComputerTaskSession(input: {
  ownerId: string;
  parentSessionId: string;
  requestId: string;
  digest: string;
  resolve: (
    request: ComputerTaskRequest,
    model: ImageConsentModel,
  ) => ImageConsentScope;
  create: (model: ImageConsentModel) => {
    sessionId: string;
    workspaceJid: string;
    modelFingerprint: string;
  };
}) {
  const conn = db();
  return tx(conn, () => {
    const now = Date.now();
    if (
      !(
        listComputerTaskRequests(
          input.ownerId,
          input.parentSessionId,
          now,
        ) as ComputerTaskRequest[]
      ).some((r) => r.id === input.requestId)
    )
      throw new Error('ComputerTask unavailable');
    const request = conn
      .prepare(
        'SELECT * FROM computer_task_requests WHERE id=? AND owner_id=? AND parent_session_id=?',
      )
      .get(input.requestId, input.ownerId, input.parentSessionId) as
      | ComputerTaskRequest
      | undefined;
    const model = conn
      .prepare(
        'SELECT profile_id,profile_identity_hash,provider_id,model_id,connection_revision,configuration_digest FROM computer_task_model_bindings WHERE request_id=?',
      )
      .get(input.requestId) as ImageConsentModel | undefined;
    const receipt = conn
      .prepare(
        'SELECT scope_json,scope_digest,decision FROM computer_task_image_consents WHERE request_id=?',
      )
      .get(input.requestId) as
      | { scope_json: string; scope_digest: string; decision: string }
      | undefined;
    const revoked = conn
      .prepare(
        'SELECT 1 FROM computer_task_image_revocations WHERE request_id=?',
      )
      .get(input.requestId);
    if (
      !request ||
      !model ||
      !receipt ||
      revoked ||
      receipt.decision !== 'allow' ||
      receipt.scope_digest !== input.digest
    )
      throw new Error('Image consent unavailable');
    const scope = input.resolve(request, model);
    if (
      JSON.stringify(scope) !== receipt.scope_json ||
      createHash('sha256').update(receipt.scope_json).digest('hex') !==
        receipt.scope_digest ||
      !scope.computer.images ||
      !scope.computer.observe ||
      now >= request.expires_at ||
      now >= scope.computer.expiresAt
    )
      throw new Error('ComputerTask authority changed');
    const existing = conn
      .prepare(
        'SELECT * FROM computer_task_sessions WHERE request_id=? AND owner_id=?',
      )
      .get(input.requestId, input.ownerId) as
      | {
          session_id: string;
          workspace_jid: string;
          model_fingerprint: string;
          consent_scope_digest: string;
        }
      | undefined;
    if (existing) {
      const runtime = conn
        .prepare(
          "SELECT session_id FROM product_session_runtimes WHERE session_id=? AND owner_user_id=? AND workspace_jid=? AND runtime_kind='pi-durable' AND state='blocked' AND provider_id=? AND config_fingerprint=?",
        )
        .get(
          existing.session_id,
          input.ownerId,
          existing.workspace_jid,
          model.provider_id,
          existing.model_fingerprint,
        );
      if (!runtime || existing.consent_scope_digest !== receipt.scope_digest)
        throw new Error('ComputerTask Session changed');
      return {
        requestId: input.requestId,
        sessionId: existing.session_id,
        workspaceId: existing.workspace_jid,
        state: 'awaiting_native_lease' as const,
        execution: 'not_started' as const,
      };
    }
    const created = input.create(model);
    const runtime = conn
      .prepare(
        "SELECT session_id FROM product_session_runtimes WHERE session_id=? AND owner_user_id=? AND workspace_jid=? AND runtime_kind='pi-durable' AND state='blocked' AND provider_id=? AND config_fingerprint=?",
      )
      .get(
        created.sessionId,
        input.ownerId,
        created.workspaceJid,
        model.provider_id,
        created.modelFingerprint,
      );
    if (
      !runtime ||
      Date.now() >= request.expires_at ||
      Date.now() >= scope.computer.expiresAt ||
      JSON.stringify(input.resolve(request, model)) !== receipt.scope_json
    )
      throw new Error('ComputerTask Session authority changed');
    conn
      .prepare(
        'INSERT INTO computer_task_sessions(request_id,owner_id,session_id,workspace_jid,model_fingerprint,consent_scope_digest,created_at) VALUES(?,?,?,?,?,?,?)',
      )
      .run(
        input.requestId,
        input.ownerId,
        created.sessionId,
        created.workspaceJid,
        created.modelFingerprint,
        receipt.scope_digest,
        now,
      );
    return {
      requestId: input.requestId,
      sessionId: created.sessionId,
      workspaceId: created.workspaceJid,
      state: 'awaiting_native_lease' as const,
      execution: 'not_started' as const,
    };
  });
}

export type ComputerTaskStart = {
  request_id: string;
  owner_id: string;
  parent_session_id: string;
  task_session_id: string;
  device_consent_id: string;
  consent_digest: string;
  native_input_request_id: string;
  created_at: number;
};
export type ComputerTaskNativeLease = {
  request_id: string;
  owner_id: string;
  parent_session_id: string;
  task_session_id: string;
  source_input_id: string;
  source_id: string;
  native_tool_task_id: number;
  generation_task_id: number;
  call_id: string;
  epoch: number;
  native_conversation_id: number;
  scope_digest: string;
  registry_version: string;
  state: 'active' | 'stopped' | 'expired' | 'uncertain';
  created_at: number;
};
/** Owner start is an explicit intent, not an execution or device grant. */
export function reserveComputerTaskStart(input: {
  ownerId: string;
  parentSessionId: string;
  requestId: string;
  deviceConsentId: string;
  digest: string;
  resolve: (
    request: ComputerTaskRequest,
    model: ImageConsentModel,
  ) => ImageConsentScope;
}) {
  const conn = db();
  return tx(conn, () => {
    const now = Date.now();
    if (
      !(
        listComputerTaskRequests(
          input.ownerId,
          input.parentSessionId,
          now,
        ) as ComputerTaskRequest[]
      ).some((r) => r.id === input.requestId)
    )
      throw new Error('ComputerTask unavailable');
    const request = conn
      .prepare(
        'SELECT * FROM computer_task_requests WHERE id=? AND owner_id=? AND parent_session_id=?',
      )
      .get(input.requestId, input.ownerId, input.parentSessionId) as
      | ComputerTaskRequest
      | undefined;
    const model = conn
      .prepare(
        'SELECT profile_id,profile_identity_hash,provider_id,model_id,connection_revision,configuration_digest FROM computer_task_model_bindings WHERE request_id=?',
      )
      .get(input.requestId) as ImageConsentModel | undefined;
    const consent = conn
      .prepare(
        'SELECT scope_json,scope_digest,decision FROM computer_task_image_consents WHERE request_id=?',
      )
      .get(input.requestId) as
      | { scope_json: string; scope_digest: string; decision: string }
      | undefined;
    const revoked = conn
      .prepare(
        'SELECT 1 FROM computer_task_image_revocations WHERE request_id=?',
      )
      .get(input.requestId);
    const session = conn
      .prepare(
        'SELECT session_id FROM computer_task_sessions WHERE request_id=? AND owner_id=? AND consent_scope_digest=?',
      )
      .get(input.requestId, input.ownerId, input.digest) as
      | { session_id: string }
      | undefined;
    if (
      !request ||
      !model ||
      !consent ||
      revoked ||
      consent.decision !== 'allow' ||
      consent.scope_digest !== input.digest ||
      !session
    )
      throw new Error('ComputerTask start unavailable');
    const scope = input.resolve(request, model);
    if (
      scope.computer.consentId !== input.deviceConsentId ||
      !scope.computer.images ||
      !scope.computer.observe ||
      JSON.stringify(scope) !== consent.scope_json ||
      createHash('sha256').update(consent.scope_json).digest('hex') !==
        input.digest ||
      Date.now() >= request.expires_at ||
      Date.now() >= scope.computer.expiresAt
    )
      throw new Error('ComputerTask start authority changed');
    const existing = conn
      .prepare('SELECT * FROM computer_task_starts WHERE request_id=?')
      .get(input.requestId) as ComputerTaskStart | undefined;
    if (existing) {
      const lease = conn
        .prepare(
          'SELECT state FROM computer_task_native_leases WHERE request_id=?',
        )
        .get(input.requestId) as { state: string } | undefined;
      if (lease && lease.state !== 'active')
        throw new Error('ComputerTask native lease is terminal');
      if (
        existing.owner_id !== input.ownerId ||
        existing.parent_session_id !== input.parentSessionId ||
        existing.task_session_id !== session.session_id ||
        existing.device_consent_id !== input.deviceConsentId ||
        existing.consent_digest !== input.digest
      )
        throw new Error('ComputerTask start conflict');
      return existing;
    }
    const nativeRequestId = `computer-task-start:${input.requestId}`;
    conn
      .prepare(
        'INSERT INTO computer_task_starts(request_id,owner_id,parent_session_id,task_session_id,device_consent_id,consent_digest,native_input_request_id,created_at) VALUES(?,?,?,?,?,?,?,?)',
      )
      .run(
        input.requestId,
        input.ownerId,
        input.parentSessionId,
        session.session_id,
        input.deviceConsentId,
        input.digest,
        nativeRequestId,
        now,
      );
    return conn
      .prepare('SELECT * FROM computer_task_starts WHERE request_id=?')
      .get(input.requestId) as ComputerTaskStart;
  });
}
export function readComputerTaskStart(
  ownerId: string,
  parentSessionId: string,
  requestId: string,
) {
  return db()
    .prepare(
      'SELECT * FROM computer_task_starts WHERE owner_id=? AND parent_session_id=? AND request_id=?',
    )
    .get(ownerId, parentSessionId, requestId) as ComputerTaskStart | undefined;
}
export function readComputerTaskNativeLease(
  ownerId: string,
  parentSessionId: string,
  requestId: string,
) {
  return db()
    .prepare(
      'SELECT * FROM computer_task_native_leases WHERE owner_id=? AND parent_session_id=? AND request_id=?',
    )
    .get(ownerId, parentSessionId, requestId) as
    | ComputerTaskNativeLease
    | undefined;
}
export function registerComputerTaskNativeLease(input: {
  start: ComputerTaskStart;
  sourceInputId: string;
  sourceSubmissionId: number;
  sourceId: string;
  nativeToolTaskId: number;
  generationTaskId: number;
  callId: string;
  epoch: number;
  nativeConversationId: number;
  scopeDigest: string;
  registryVersion: string;
  resolve: (
    request: ComputerTaskRequest,
    model: ImageConsentModel,
  ) => ImageConsentScope;
}) {
  const conn = db();
  return tx(conn, () => {
    const start = conn
      .prepare('SELECT * FROM computer_task_starts WHERE request_id=?')
      .get(input.start.request_id) as ComputerTaskStart | undefined;
    if (
      !start ||
      JSON.stringify(start) !== JSON.stringify(input.start) ||
      !(
        listComputerTaskRequests(
          start.owner_id,
          start.parent_session_id,
          Date.now(),
        ) as ComputerTaskRequest[]
      ).some((r) => r.id === start.request_id)
    )
      throw new Error('ComputerTask lease unavailable');
    const request = conn
      .prepare('SELECT * FROM computer_task_requests WHERE id=?')
      .get(start.request_id) as ComputerTaskRequest;
    const model = conn
      .prepare(
        'SELECT profile_id,profile_identity_hash,provider_id,model_id,connection_revision,configuration_digest FROM computer_task_model_bindings WHERE request_id=?',
      )
      .get(start.request_id) as ImageConsentModel;
    const consent = conn
      .prepare(
        'SELECT scope_json,scope_digest,decision FROM computer_task_image_consents WHERE request_id=?',
      )
      .get(start.request_id) as
      | { scope_json: string; scope_digest: string; decision: string }
      | undefined;
    if (
      !consent ||
      consent.decision !== 'allow' ||
      consent.scope_digest !== start.consent_digest ||
      conn
        .prepare(
          'SELECT 1 FROM computer_task_image_revocations WHERE request_id=?',
        )
        .get(start.request_id)
    )
      throw new Error('ComputerTask consent unavailable');
    const scope = input.resolve(request, model);
    if (
      JSON.stringify(scope) !== consent.scope_json ||
      Date.now() >= request.expires_at ||
      Date.now() >= scope.computer.expiresAt ||
      !scope.computer.images
    )
      throw new Error('ComputerTask lease authority changed');
    const source = conn
      .prepare(
        `SELECT id FROM product_session_inputs i WHERE i.id=? AND i.session_id=? AND i.request_id=? AND i.submission_id=? AND i.state='submitted'
      AND json_extract(i.payload,'$.sender')=? AND json_extract(i.payload,'$.origin') IS NULL
      AND NOT EXISTS (SELECT 1 FROM product_queue_controls q WHERE q.session_id=i.session_id AND q.state IN ('pending','applied') AND ((json_extract(q.payload,'$.command.action')='cancel' AND json_extract(q.payload,'$.command.submissionId')=i.submission_id) OR (json_extract(q.payload,'$.command.action')='abort' AND (q.state='pending' OR json_extract(q.payload,'$.command.taskId')=?))))`,
      )
      .get(
        input.sourceInputId,
        start.parent_session_id,
        start.native_input_request_id,
        input.sourceSubmissionId,
        start.owner_id,
        input.generationTaskId,
      );
    if (
      !source ||
      !/^[a-f0-9]{64}$/.test(input.sourceId) ||
      !/^[a-f0-9]{64}$/.test(input.scopeDigest) ||
      !/^[a-f0-9]{64}$/.test(input.registryVersion) ||
      !input.callId ||
      input.callId.length > 256 ||
      !Number.isSafeInteger(input.epoch) ||
      input.epoch < 0 ||
      !Number.isSafeInteger(input.sourceSubmissionId) ||
      input.sourceSubmissionId <= 0 ||
      ![
        input.nativeToolTaskId,
        input.generationTaskId,
        input.nativeConversationId,
      ].every((n) => Number.isSafeInteger(n) && n > 0)
    )
      throw new Error('ComputerTask native source unavailable');
    const old = conn
      .prepare('SELECT * FROM computer_task_native_leases WHERE request_id=?')
      .get(start.request_id) as ComputerTaskNativeLease | undefined;
    if (old) {
      if (
        old.owner_id !== start.owner_id ||
        old.parent_session_id !== start.parent_session_id ||
        old.task_session_id !== start.task_session_id ||
        old.source_input_id !== input.sourceInputId ||
        old.source_id !== input.sourceId ||
        old.native_tool_task_id !== input.nativeToolTaskId ||
        old.generation_task_id !== input.generationTaskId ||
        old.call_id !== input.callId ||
        old.epoch !== input.epoch ||
        old.native_conversation_id !== input.nativeConversationId ||
        old.scope_digest !== input.scopeDigest ||
        old.registry_version !== input.registryVersion ||
        old.state !== 'active'
      )
        throw new Error('ComputerTask native lease changed');
      return old;
    }
    conn
      .prepare(
        `INSERT INTO computer_task_native_leases(request_id,owner_id,parent_session_id,task_session_id,source_input_id,source_id,native_tool_task_id,generation_task_id,call_id,epoch,native_conversation_id,scope_digest,registry_version,state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,'active',?)`,
      )
      .run(
        start.request_id,
        start.owner_id,
        start.parent_session_id,
        start.task_session_id,
        input.sourceInputId,
        input.sourceId,
        input.nativeToolTaskId,
        input.generationTaskId,
        input.callId,
        input.epoch,
        input.nativeConversationId,
        input.scopeDigest,
        input.registryVersion,
        Date.now(),
      );
    return conn
      .prepare('SELECT * FROM computer_task_native_leases WHERE request_id=?')
      .get(start.request_id) as ComputerTaskNativeLease;
  });
}
export function settleComputerTaskNativeLease(
  ownerId: string,
  parentSessionId: string,
  requestId: string,
  state: 'stopped' | 'expired' | 'uncertain',
) {
  db()
    .prepare(
      "UPDATE computer_task_native_leases SET state=? WHERE owner_id=? AND parent_session_id=? AND request_id=? AND state='active'",
    )
    .run(state, ownerId, parentSessionId, requestId);
}

export function readComputerTaskSessionForStart(start: ComputerTaskStart) {
  return db()
    .prepare(
      `SELECT s.session_id,s.workspace_jid,s.model_fingerprint,s.consent_scope_digest,w.custom_cwd,m.provider_id,m.model_id,m.connection_revision
    FROM computer_task_sessions s JOIN registered_groups w ON w.jid=s.workspace_jid AND w.created_by=s.owner_id
    JOIN computer_task_model_bindings m ON m.request_id=s.request_id JOIN product_session_runtimes r ON r.session_id=s.session_id AND r.owner_user_id=s.owner_id AND r.workspace_jid=s.workspace_jid
    WHERE s.request_id=? AND s.owner_id=? AND s.session_id=? AND s.consent_scope_digest=? AND r.state='blocked' AND r.runtime_kind='pi-durable' AND r.provider_id=m.provider_id AND r.config_fingerprint=s.model_fingerprint`,
    )
    .get(
      start.request_id,
      start.owner_id,
      start.task_session_id,
      start.consent_digest,
    ) as
    | {
        session_id: string;
        workspace_jid: string;
        model_fingerprint: string;
        consent_scope_digest: string;
        custom_cwd: string;
        provider_id: string;
        model_id: string;
        connection_revision: string;
      }
    | undefined;
}

/** No in-memory native owner survives process startup. Do not replay a held
 * lease or claim its owned conversation stopped after a crash. */
export function fenceComputerTaskNativeLeasesOnRestart() {
  const conn = db();
  tx(conn, () => {
    conn
      .prepare(
        "UPDATE computer_task_native_leases SET state='uncertain' WHERE state='active'",
      )
      .run();
    fenceComputerTaskExecutionsOnRestart();
  });
}

export function readComputerTaskRequestById(
  ownerId: string,
  parentSessionId: string,
  requestId: string,
): ComputerTaskRequest | undefined {
  return db()
    .prepare(
      'SELECT * FROM computer_task_requests WHERE id=? AND owner_id=? AND parent_session_id=?',
    )
    .get(requestId, ownerId, parentSessionId) as
    | ComputerTaskRequest
    | undefined;
}

export function readComputerTaskModelBinding(
  requestId: string,
): ImageConsentModel | undefined {
  return db()
    .prepare(
      'SELECT profile_id,profile_identity_hash,provider_id,model_id,connection_revision,configuration_digest FROM computer_task_model_bindings WHERE request_id=?',
    )
    .get(requestId) as ImageConsentModel | undefined;
}

export function readComputerTaskNativeLeaseByConversation(
  parentSessionId: string,
  ownerId: string,
  nativeConversationId: number,
): ComputerTaskNativeLease | undefined {
  return db()
    .prepare(
      'SELECT * FROM computer_task_native_leases WHERE parent_session_id=? AND owner_id=? AND native_conversation_id=?',
    )
    .get(parentSessionId, ownerId, nativeConversationId) as
    | ComputerTaskNativeLease
    | undefined;
}

export function listOwnedComputerChildConversations(
  parentSessionId: string,
  ownerId: string,
): {
  native_conversation_id: number;
  state: ComputerTaskNativeLease['state'];
  request_id: string;
}[] {
  return db()
    .prepare(
      'SELECT native_conversation_id,state,request_id FROM computer_task_native_leases WHERE parent_session_id=? AND owner_id=?',
    )
    .all(parentSessionId, ownerId) as {
    native_conversation_id: number;
    state: ComputerTaskNativeLease['state'];
    request_id: string;
  }[];
}

export function isComputerTaskOwnedConversation(
  parentSessionId: string,
  ownerId: string,
  nativeConversationId: number,
): boolean {
  if (!database) return false;
  return !!readComputerTaskNativeLeaseByConversation(
    parentSessionId,
    ownerId,
    nativeConversationId,
  );
}

export function readComputerTaskNativeAbort(
  ownerId: string,
  parentSessionId: string,
  requestId: string,
) {
  return db()
    .prepare(
      `SELECT a.outcome FROM computer_task_native_abort_receipts a JOIN computer_task_native_leases l ON l.request_id=a.request_id AND l.owner_id=a.owner_id WHERE a.owner_id=? AND l.parent_session_id=? AND a.request_id=?`,
    )
    .get(ownerId, parentSessionId, requestId) as
    | { outcome: 'marked' | 'terminal' }
    | undefined;
}
/** Call only after the exact Pi harness abort returned its durable result. */
export function recordComputerTaskNativeAbort(
  ownerId: string,
  parentSessionId: string,
  requestId: string,
  outcome: 'marked' | 'terminal',
) {
  const conn = db();
  return tx(conn, () => {
    const lease = conn
      .prepare(
        "SELECT request_id FROM computer_task_native_leases WHERE request_id=? AND owner_id=? AND parent_session_id=? AND state='stopped'",
      )
      .get(requestId, ownerId, parentSessionId);
    if (!lease) throw new Error('ComputerTask native abort unavailable');
    conn
      .prepare(
        'INSERT OR IGNORE INTO computer_task_native_abort_receipts(request_id,owner_id,outcome,created_at) VALUES(?,?,?,?)',
      )
      .run(requestId, ownerId, outcome, Date.now());
    return conn
      .prepare(
        'SELECT outcome FROM computer_task_native_abort_receipts WHERE request_id=? AND owner_id=?',
      )
      .get(requestId, ownerId) as { outcome: 'marked' | 'terminal' };
  });
}

/** Called inside the existing Product input admission transaction. It fences a
 * user Stop or image revocation that wins before the new input is committed. */
export function assertComputerTaskStartAdmission(start: ComputerTaskStart) {
  const current = readComputerTaskStart(
    start.owner_id,
    start.parent_session_id,
    start.request_id,
  );
  if (
    !current ||
    JSON.stringify(current) !== JSON.stringify(start) ||
    !(
      listComputerTaskRequests(
        start.owner_id,
        start.parent_session_id,
        Date.now(),
      ) as ComputerTaskRequest[]
    ).some((r) => r.id === start.request_id) ||
    db()
      .prepare(
        'SELECT 1 FROM computer_task_image_revocations WHERE request_id=?',
      )
      .get(start.request_id)
  )
    throw new Error('ComputerTask start is no longer authorized');
}
