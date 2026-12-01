import { freezeComputerTask } from './contract.js';

interface Database {
  exec(sql: string): void;
  prepare(sql: string): {
    get(...args: any[]): unknown;
    run(...args: any[]): { changes: number | bigint };
  };
}

export type IntentRow = {
  task_id: string;
  owner_id: string;
  parent_session_id: string;
  request_id: string;
  intent_json: string;
  intent_digest: string;
  state: 'awaiting_consent' | 'stopped';
  revision: number;
};

let productDatabase: Database | null = null;
export function bindComputerTaskIntentDatabase(value: Database | null) {
  productDatabase = value;
}
export function stopOwnedComputerTaskIntent(
  ownerId: string,
  parentSessionId: string,
  taskId: string,
) {
  if (!productDatabase) throw new Error('ComputerTask storage unavailable');
  return stopComputerTaskIntent(
    productDatabase,
    ownerId,
    taskId,
    parentSessionId,
  );
}

/** A storage primitive only: no Session, grant, consent or execution is created.
 * Its caller must authenticate the actor and validate native provenance before
 * reserving; reading this receipt never replaces live authorization. */
export function createComputerTaskIntentSchema(db: Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS computer_task_intents (
      task_id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      parent_session_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      intent_json TEXT NOT NULL CHECK(json_valid(intent_json)),
      intent_digest TEXT NOT NULL,
      deadline_at INTEGER NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('awaiting_consent','stopped')),
      revision INTEGER NOT NULL DEFAULT 1 CHECK(revision > 0),
      created_at INTEGER NOT NULL,
      UNIQUE(parent_session_id, request_id)
    );
    CREATE TRIGGER IF NOT EXISTS computer_task_intent_immutable
      BEFORE UPDATE OF task_id,owner_id,parent_session_id,request_id,intent_json,intent_digest,deadline_at,created_at
      ON computer_task_intents BEGIN SELECT RAISE(ABORT,'ComputerTask intent is immutable'); END;
    CREATE TRIGGER IF NOT EXISTS computer_task_intent_terminal
      BEFORE UPDATE OF state ON computer_task_intents
      WHEN OLD.state='stopped' AND NEW.state!='stopped'
      BEGIN SELECT RAISE(ABORT,'Stopped ComputerTask cannot resume'); END;
  `);
}

function transaction<T>(db: Database, operation: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = operation();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/** Persist the exact authorized intent once. `actorId` and `now` must come from
 * the server, not a model argument; this function does not establish authority. */
export function reserveComputerTaskIntent(
  db: Database,
  actorId: string,
  requestId: string,
  intent: unknown,
  now: number,
): IntentRow {
  const frozen = freezeComputerTask(intent);
  if (
    !actorId ||
    actorId !== frozen.task.owner_id ||
    !requestId ||
    requestId.length > 256
  )
    throw new Error('ComputerTask intent unavailable');
  if (!Number.isSafeInteger(now) || now < 0 || now >= frozen.task.deadline_at)
    throw new Error('ComputerTask intent expired');
  return transaction(db, () => {
    const existing = db
      .prepare(
        `SELECT * FROM computer_task_intents
      WHERE parent_session_id=? AND request_id=?`,
      )
      .get(frozen.task.parent_session_id, requestId) as IntentRow | undefined;
    if (existing) {
      if (
        existing.owner_id !== actorId ||
        existing.task_id !== frozen.task.task_id ||
        existing.intent_digest !== frozen.digest ||
        existing.intent_json !== frozen.json
      )
        throw new Error('ComputerTask request conflict');
      return existing;
    }
    db.prepare(
      `INSERT INTO computer_task_intents
      (task_id,owner_id,parent_session_id,request_id,intent_json,intent_digest,deadline_at,state,created_at)
      VALUES (?,?,?,?,?,?,?,'awaiting_consent',?)`,
    ).run(
      frozen.task.task_id,
      actorId,
      frozen.task.parent_session_id,
      requestId,
      frozen.json,
      frozen.digest,
      frozen.task.deadline_at,
      now,
    );
    return db
      .prepare(
        'SELECT * FROM computer_task_intents WHERE task_id=? AND owner_id=?',
      )
      .get(frozen.task.task_id, actorId) as IntentRow;
  });
}

/** Stop is idempotent and irreversible here. It does not claim to stop a native
 * task or device effect; those fences must be integrated before execution. */
export function stopComputerTaskIntent(
  db: Database,
  actorId: string,
  taskId: string,
  expectedParentSessionId?: string,
): IntentRow {
  return transaction(db, () => {
    const row = db
      .prepare(
        'SELECT * FROM computer_task_intents WHERE task_id=? AND owner_id=?',
      )
      .get(taskId, actorId) as IntentRow | undefined;
    if (
      !row ||
      (expectedParentSessionId !== undefined &&
        row.parent_session_id !== expectedParentSessionId)
    )
      throw new Error('ComputerTask intent unavailable');
    if (row.state === 'awaiting_consent')
      db.prepare(
        "UPDATE computer_task_intents SET state='stopped',revision=revision+1 WHERE task_id=? AND owner_id=? AND state='awaiting_consent'",
      ).run(taskId, actorId);
    return db
      .prepare(
        'SELECT * FROM computer_task_intents WHERE task_id=? AND owner_id=?',
      )
      .get(taskId, actorId) as IntentRow;
  });
}
