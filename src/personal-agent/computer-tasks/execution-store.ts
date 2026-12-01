import { containsSensitiveCollaborationText } from '../collaboration/context-snapshot.js';

interface Database {
  exec(sql: string): void;
  prepare(sql: string): {
    get(...args: any[]): unknown;
    all(...args: any[]): unknown[];
    run(...args: any[]): { changes: number | bigint };
  };
}

export type ComputerTaskExecutionOutcome =
  | 'running'
  | 'awaiting_human_takeover'
  | 'completed'
  | 'failed'
  | 'stopped'
  | 'revoked'
  | 'expired'
  | 'uncertain'
  | 'needs_configuration'
  | 'device_disconnected'
  | 'budget_exhausted';

export type ComputerTaskExecution = {
  request_id: string;
  owner_id: string;
  parent_session_id: string;
  task_session_id: string;
  resource_id: string | null;
  outcome: ComputerTaskExecutionOutcome;
  model_requests_used: number;
  tool_calls_used: number;
  max_model_requests: number;
  max_tool_calls: number;
  observe_count: number;
  action_dispatched: number;
  action_denied: number;
  verified_after_action: number;
  takeover_epoch: number;
  takeover_reason: string | null;
  needs_reobservation: number;
  paused_at: number | null;
  resumed_at: number | null;
  last_observe_call_id: string | null;
  last_action_call_id: string | null;
  observation_summary: string | null;
  summary_json: string | null;
  error_code: string | null;
  created_at: number;
  updated_at: number;
};

export class ComputerTaskBudgetError extends Error {
  readonly code = 'budget_exhausted';
}
export class ComputerTaskNeedsConfigurationError extends Error {
  readonly code = 'needs_configuration';
}
export class ComputerTaskDeviceDisconnectedError extends Error {
  readonly code = 'device_disconnected';
}
export class ComputerTaskTakeoverPausedError extends Error {
  readonly code = 'awaiting_human_takeover';
}

const executionWaiters = new Map<string, Set<() => void>>();

/** Register an in-process wakeup callback for execution state transitions. */
export function registerComputerTaskWakeup(
  requestId: string,
  listener: () => void,
): () => void {
  let listeners = executionWaiters.get(requestId);
  if (!listeners) {
    listeners = new Set();
    executionWaiters.set(requestId, listeners);
  }
  listeners.add(listener);
  return () => {
    const current = executionWaiters.get(requestId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) executionWaiters.delete(requestId);
  };
}

/** Notify any active in-process runner that an execution row changed. */
export function wakeComputerTaskExecution(requestId: string): void {
  const listeners = executionWaiters.get(requestId);
  if (!listeners) return;
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      /* Listeners are advisory wakeups; SQLite remains authoritative. */
    }
  }
}

/** Check whether an in-process execution loop is actively awaiting this task. */
export function hasActiveComputerTaskWaiter(requestId: string): boolean {
  return (executionWaiters.get(requestId)?.size ?? 0) > 0;
}

function sanitizeTakeoverReason(raw: string | undefined): string {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed || containsSensitiveCollaborationText(trimmed)) {
    return 'manual_takeover';
  }
  return trimmed.slice(0, 128);
}

let database: Database | null = null;
export function bindComputerTaskExecutionDatabase(value: Database | null) {
  database = value;
}
function db() {
  if (!database) throw new Error('ComputerTask execution storage unavailable');
  return database;
}
let savepointSeq = 0;
function tx<T>(conn: Database, fn: () => T): T {
  const handle = conn as Database & {
    inTransaction?: boolean;
    isTransaction?: boolean;
  };
  if (handle.inTransaction === true || handle.isTransaction === true) {
    const sp = `cte_sp_${++savepointSeq}`;
    conn.exec(`SAVEPOINT ${sp}`);
    try {
      const result = fn();
      conn.exec(`RELEASE SAVEPOINT ${sp}`);
      return result;
    } catch (error) {
      conn.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
      conn.exec(`RELEASE SAVEPOINT ${sp}`);
      throw error;
    }
  }
  conn.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    conn.exec('COMMIT');
    return result;
  } catch (error) {
    conn.exec('ROLLBACK');
    throw error;
  }
}

const EXECUTION_TABLE_DDL = (name: string) => `
    CREATE TABLE IF NOT EXISTS ${name} (
      request_id TEXT PRIMARY KEY REFERENCES computer_task_requests(id),
      owner_id TEXT NOT NULL,
      parent_session_id TEXT NOT NULL,
      task_session_id TEXT NOT NULL,
      resource_id TEXT,
      outcome TEXT NOT NULL CHECK(outcome IN (
        'running','awaiting_human_takeover','completed','failed','stopped','revoked','expired',
        'uncertain','needs_configuration','device_disconnected','budget_exhausted'
      )),
      model_requests_used INTEGER NOT NULL DEFAULT 0 CHECK(model_requests_used>=0),
      tool_calls_used INTEGER NOT NULL DEFAULT 0 CHECK(tool_calls_used>=0),
      max_model_requests INTEGER NOT NULL CHECK(max_model_requests>0),
      max_tool_calls INTEGER NOT NULL CHECK(max_tool_calls>0),
      observe_count INTEGER NOT NULL DEFAULT 0 CHECK(observe_count>=0),
      action_dispatched INTEGER NOT NULL DEFAULT 0 CHECK(action_dispatched>=0),
      action_denied INTEGER NOT NULL DEFAULT 0 CHECK(action_denied>=0),
      verified_after_action INTEGER NOT NULL DEFAULT 0 CHECK(verified_after_action IN (0,1)),
      takeover_epoch INTEGER NOT NULL DEFAULT 0 CHECK(takeover_epoch>=0),
      takeover_reason TEXT,
      needs_reobservation INTEGER NOT NULL DEFAULT 0 CHECK(needs_reobservation IN (0,1)),
      paused_at INTEGER,
      resumed_at INTEGER,
      last_observe_call_id TEXT,
      last_action_call_id TEXT,
      observation_summary TEXT,
      summary_json TEXT CHECK(summary_json IS NULL OR json_valid(summary_json)),
      error_code TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )`;

function createExecutionTriggers(conn: Database) {
  conn.exec(`
    CREATE TRIGGER IF NOT EXISTS computer_task_execution_immutable
      BEFORE UPDATE OF request_id,owner_id,parent_session_id,task_session_id,max_model_requests,max_tool_calls,created_at
      ON computer_task_executions
      BEGIN SELECT RAISE(ABORT,'ComputerTask execution identity is immutable'); END;
    CREATE TRIGGER IF NOT EXISTS computer_task_execution_terminal
      BEFORE UPDATE OF outcome ON computer_task_executions
      WHEN OLD.outcome NOT IN ('running','awaiting_human_takeover') AND NEW.outcome!=OLD.outcome
      BEGIN SELECT RAISE(ABORT,'ComputerTask execution is terminal'); END;
    CREATE TRIGGER IF NOT EXISTS computer_task_execution_no_delete
      BEFORE DELETE ON computer_task_executions
      BEGIN SELECT RAISE(ABORT,'ComputerTask execution is immutable'); END;
  `);
}

export function createComputerTaskExecutionSchema(conn: Database) {
  const existing = conn
    .prepare(
      "SELECT sql FROM sqlite_master WHERE type='table' AND name='computer_task_executions'",
    )
    .get() as { sql: string } | undefined;
  if (!existing) {
    conn.exec(EXECUTION_TABLE_DDL('computer_task_executions'));
    createExecutionTriggers(conn);
    return;
  }
  if (
    !existing.sql.includes('awaiting_human_takeover') ||
    !existing.sql.includes('needs_reobservation')
  ) {
    tx(conn, () => {
      conn.exec(
        `DROP TRIGGER IF EXISTS computer_task_execution_immutable;
         DROP TRIGGER IF EXISTS computer_task_execution_terminal;
         DROP TRIGGER IF EXISTS computer_task_execution_no_delete;
         ${EXECUTION_TABLE_DDL('computer_task_executions_next')};
         INSERT INTO computer_task_executions_next(
           request_id,owner_id,parent_session_id,task_session_id,outcome,
           model_requests_used,tool_calls_used,max_model_requests,max_tool_calls,
           observe_count,action_dispatched,action_denied,verified_after_action,
           last_observe_call_id,last_action_call_id,observation_summary,
           summary_json,error_code,created_at,updated_at
         )
         SELECT
           request_id,owner_id,parent_session_id,task_session_id,outcome,
           model_requests_used,tool_calls_used,max_model_requests,max_tool_calls,
           observe_count,action_dispatched,action_denied,verified_after_action,
           last_observe_call_id,last_action_call_id,observation_summary,
           summary_json,error_code,created_at,updated_at
         FROM computer_task_executions;
         DROP TABLE computer_task_executions;
         ALTER TABLE computer_task_executions_next RENAME TO computer_task_executions;`,
      );
      createExecutionTriggers(conn);
    });
  } else {
    createExecutionTriggers(conn);
  }
}

function clampBudget(raw: string | undefined, fallback: number, max: number) {
  if (!raw?.trim()) return fallback;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 1) return fallback;
  return Math.min(max, parsed);
}

export function computerTaskBudgetLimits() {
  return {
    maxModelRequests: clampBudget(
      process.env.MINICLAW_COMPUTER_TASK_MAX_MODEL_REQUESTS,
      8,
      32,
    ),
    maxToolCalls: clampBudget(
      process.env.MINICLAW_COMPUTER_TASK_MAX_TOOL_CALLS,
      12,
      64,
    ),
  };
}

export function beginComputerTaskExecution(input: {
  requestId: string;
  ownerId: string;
  parentSessionId: string;
  taskSessionId: string;
  resourceId?: string | null;
  maxModelRequests: number;
  maxToolCalls: number;
}): ComputerTaskExecution {
  const conn = db();
  return tx(conn, () => {
    const lease = conn
      .prepare(
        'SELECT state FROM computer_task_native_leases WHERE request_id=? AND owner_id=? AND parent_session_id=?',
      )
      .get(input.requestId, input.ownerId, input.parentSessionId) as
      | { state: string }
      | undefined;
    if (!lease || lease.state !== 'active')
      throw new Error('ComputerTask native lease is not active');
    const existing = conn
      .prepare(
        'SELECT * FROM computer_task_executions WHERE request_id=? AND owner_id=?',
      )
      .get(input.requestId, input.ownerId) as ComputerTaskExecution | undefined;
    if (existing) {
      if (
        existing.outcome !== 'running' &&
        existing.outcome !== 'awaiting_human_takeover'
      )
        throw new Error('ComputerTask execution already terminal');
      return existing;
    }
    const now = Date.now();
    conn
      .prepare(
        `INSERT INTO computer_task_executions(
          request_id,owner_id,parent_session_id,task_session_id,resource_id,outcome,
          max_model_requests,max_tool_calls,created_at,updated_at
        ) VALUES(?,?,?,?,?,'running',?,?,?,?)`,
      )
      .run(
        input.requestId,
        input.ownerId,
        input.parentSessionId,
        input.taskSessionId,
        input.resourceId ?? null,
        input.maxModelRequests,
        input.maxToolCalls,
        now,
        now,
      );
    return conn
      .prepare('SELECT * FROM computer_task_executions WHERE request_id=?')
      .get(input.requestId) as ComputerTaskExecution;
  });
}

export function readComputerTaskExecution(
  ownerId: string,
  parentSessionId: string,
  requestId: string,
): ComputerTaskExecution | undefined {
  return db()
    .prepare(
      'SELECT * FROM computer_task_executions WHERE owner_id=? AND parent_session_id=? AND request_id=?',
    )
    .get(ownerId, parentSessionId, requestId) as
    | ComputerTaskExecution
    | undefined;
}

export function chargeComputerTaskModelRequest(
  requestId: string,
  ownerId: string,
): ComputerTaskExecution {
  const conn = db();
  const result = tx(conn, () => {
    const row = conn
      .prepare(
        'SELECT * FROM computer_task_executions WHERE request_id=? AND owner_id=?',
      )
      .get(requestId, ownerId) as ComputerTaskExecution | undefined;
    if (!row) return { status: 'not_running' as const };
    if (row.outcome === 'awaiting_human_takeover')
      return { status: 'paused' as const };
    if (row.outcome !== 'running') return { status: 'not_running' as const };
    const now = Date.now();
    if (row.model_requests_used >= row.max_model_requests) {
      conn
        .prepare(
          "UPDATE computer_task_executions SET outcome='budget_exhausted',error_code='budget_exhausted',updated_at=? WHERE request_id=? AND owner_id=? AND outcome='running'",
        )
        .run(now, requestId, ownerId);
      return { status: 'exhausted' as const };
    }
    conn
      .prepare(
        "UPDATE computer_task_executions SET model_requests_used=model_requests_used+1,updated_at=? WHERE request_id=? AND owner_id=? AND outcome='running'",
      )
      .run(now, requestId, ownerId);
    return {
      status: 'ok' as const,
      row: conn
        .prepare('SELECT * FROM computer_task_executions WHERE request_id=?')
        .get(requestId) as ComputerTaskExecution,
    };
  });
  if (result.status === 'paused')
    throw new ComputerTaskTakeoverPausedError(
      'ComputerTask execution is paused for human takeover',
    );
  if (result.status === 'not_running')
    throw new Error('ComputerTask execution is no longer running');
  if (result.status === 'exhausted')
    throw new ComputerTaskBudgetError(
      'ComputerTask model request budget exhausted',
    );
  return result.row;
}

export function chargeComputerTaskToolCall(
  requestId: string,
  ownerId: string,
): ComputerTaskExecution {
  const conn = db();
  const result = tx(conn, () => {
    const row = conn
      .prepare(
        'SELECT * FROM computer_task_executions WHERE request_id=? AND owner_id=?',
      )
      .get(requestId, ownerId) as ComputerTaskExecution | undefined;
    if (!row) return { status: 'not_running' as const };
    if (row.outcome === 'awaiting_human_takeover')
      return { status: 'paused' as const };
    if (row.outcome !== 'running') return { status: 'not_running' as const };
    const now = Date.now();
    if (row.tool_calls_used >= row.max_tool_calls) {
      conn
        .prepare(
          "UPDATE computer_task_executions SET outcome='budget_exhausted',error_code='budget_exhausted',updated_at=? WHERE request_id=? AND owner_id=? AND outcome='running'",
        )
        .run(now, requestId, ownerId);
      return { status: 'exhausted' as const };
    }
    conn
      .prepare(
        "UPDATE computer_task_executions SET tool_calls_used=tool_calls_used+1,updated_at=? WHERE request_id=? AND owner_id=? AND outcome='running'",
      )
      .run(now, requestId, ownerId);
    return {
      status: 'ok' as const,
      row: conn
        .prepare('SELECT * FROM computer_task_executions WHERE request_id=?')
        .get(requestId) as ComputerTaskExecution,
    };
  });
  if (result.status === 'paused')
    throw new ComputerTaskTakeoverPausedError(
      'ComputerTask execution is paused for human takeover',
    );
  if (result.status === 'not_running')
    throw new Error('ComputerTask execution is no longer running');
  if (result.status === 'exhausted')
    throw new ComputerTaskBudgetError(
      'ComputerTask tool call budget exhausted',
    );
  return result.row;
}

export function recordComputerTaskActionDispatched(
  requestId: string,
  ownerId: string,
  callId: string,
): ComputerTaskExecution {
  const conn = db();
  return tx(conn, () => {
    const now = Date.now();
    const updated = conn
      .prepare(
        "UPDATE computer_task_executions SET action_dispatched=action_dispatched+1,verified_after_action=0,last_action_call_id=?,updated_at=? WHERE request_id=? AND owner_id=? AND outcome='running' AND needs_reobservation=0",
      )
      .run(callId, now, requestId, ownerId);
    if (updated.changes !== 1)
      throw new Error('ComputerTask execution cannot dispatch action');
    return conn
      .prepare('SELECT * FROM computer_task_executions WHERE request_id=?')
      .get(requestId) as ComputerTaskExecution;
  });
}

export function recordComputerTaskActionDenied(
  requestId: string,
  ownerId: string,
  callId: string,
): ComputerTaskExecution {
  const conn = db();
  return tx(conn, () => {
    const now = Date.now();
    conn
      .prepare(
        "UPDATE computer_task_executions SET action_denied=action_denied+1,last_action_call_id=?,updated_at=? WHERE request_id=? AND owner_id=? AND outcome='running'",
      )
      .run(callId, now, requestId, ownerId);
    return conn
      .prepare('SELECT * FROM computer_task_executions WHERE request_id=?')
      .get(requestId) as ComputerTaskExecution;
  });
}

export function recordComputerTaskObservation(
  requestId: string,
  ownerId: string,
  callId: string,
  summaryText: string,
): ComputerTaskExecution {
  const conn = db();
  return tx(conn, () => {
    const now = Date.now();
    const updated = conn
      .prepare(
        "UPDATE computer_task_executions SET observe_count=observe_count+1,verified_after_action=1,needs_reobservation=0,last_observe_call_id=?,observation_summary=?,updated_at=? WHERE request_id=? AND owner_id=? AND outcome='running'",
      )
      .run(callId, summaryText.slice(0, 1024), now, requestId, ownerId);
    if (updated.changes !== 1)
      throw new Error('ComputerTask execution is no longer running');
    return conn
      .prepare('SELECT * FROM computer_task_executions WHERE request_id=?')
      .get(requestId) as ComputerTaskExecution;
  });
}

/** Pause a running ComputerTask execution for human takeover; idempotent if already paused. */
export function pauseComputerTaskForTakeover(input: {
  requestId: string;
  ownerId: string;
  parentSessionId?: string;
  reason?: string;
  now?: number;
  skipWake?: boolean;
}): { execution: ComputerTaskExecution; transitioned: boolean } {
  const conn = db();
  const safeReason = sanitizeTakeoverReason(input.reason);
  const now = input.now ?? Date.now();
  const result = tx(conn, () => {
    const row = (
      input.parentSessionId
        ? conn
            .prepare(
              'SELECT * FROM computer_task_executions WHERE request_id=? AND owner_id=? AND parent_session_id=?',
            )
            .get(input.requestId, input.ownerId, input.parentSessionId)
        : conn
            .prepare(
              'SELECT * FROM computer_task_executions WHERE request_id=? AND owner_id=?',
            )
            .get(input.requestId, input.ownerId)
    ) as ComputerTaskExecution | undefined;
    if (!row) throw new Error('ComputerTask execution unavailable');
    if (row.outcome === 'awaiting_human_takeover') {
      return { execution: row, transitioned: false };
    }
    if (row.outcome !== 'running') {
      throw new Error('ComputerTask execution is terminal');
    }
    const lease = conn
      .prepare(
        'SELECT state FROM computer_task_native_leases WHERE request_id=? AND owner_id=?',
      )
      .get(input.requestId, input.ownerId) as { state: string } | undefined;
    if (!lease || lease.state !== 'active') {
      throw new Error('ComputerTask native lease is not active');
    }
    const updated = conn
      .prepare(
        `UPDATE computer_task_executions
         SET outcome='awaiting_human_takeover',
             takeover_epoch=takeover_epoch+1,
             takeover_reason=?,
             needs_reobservation=1,
             verified_after_action=0,
             paused_at=?,
             updated_at=?
         WHERE request_id=? AND owner_id=? AND outcome='running'`,
      )
      .run(safeReason, now, now, input.requestId, input.ownerId);
    if (updated.changes !== 1) {
      throw new Error('ComputerTask execution could not pause');
    }
    return {
      execution: conn
        .prepare('SELECT * FROM computer_task_executions WHERE request_id=?')
        .get(input.requestId) as ComputerTaskExecution,
      transitioned: true,
    };
  });
  if (result.transitioned && !input.skipWake)
    wakeComputerTaskExecution(input.requestId);
  return result;
}

/** Pause all running ComputerTasks bound to a Computer resource inside an existing SQLite tx. */
export function pauseRunningComputerTasksForResourceInTx(
  conn: Database,
  ownerId: string,
  resourceId: string,
  reason: string,
  now: number,
): Array<{
  requestId: string;
  parentSessionId: string;
  takeoverEpoch: number;
}> {
  const table = conn
    .prepare(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='computer_task_executions' LIMIT 1",
    )
    .get();
  if (!table) return [];
  const safeReason = sanitizeTakeoverReason(reason);
  const rows = conn
    .prepare(
      "SELECT request_id, parent_session_id, takeover_epoch FROM computer_task_executions WHERE owner_id=? AND resource_id=? AND outcome='running'",
    )
    .all(ownerId, resourceId) as Array<{
    request_id: string;
    parent_session_id: string;
    takeover_epoch: number;
  }>;
  if (!rows.length) return [];
  const paused: Array<{
    requestId: string;
    parentSessionId: string;
    takeoverEpoch: number;
  }> = [];
  for (const row of rows) {
    const res = conn
      .prepare(
        `UPDATE computer_task_executions
         SET outcome='awaiting_human_takeover',
             takeover_epoch=takeover_epoch+1,
             takeover_reason=?,
             needs_reobservation=1,
             verified_after_action=0,
             paused_at=?,
             updated_at=?
         WHERE request_id=? AND owner_id=? AND outcome='running'`,
      )
      .run(safeReason, now, now, row.request_id, ownerId);
    if (Number(res.changes) === 1) {
      paused.push({
        requestId: row.request_id,
        parentSessionId: row.parent_session_id,
        takeoverEpoch: row.takeover_epoch + 1,
      });
    }
  }
  return paused;
}

/** Explicitly resume a paused ComputerTask after owner revalidation; always requires fresh re-observation. */
export function resumeComputerTaskFromTakeover(input: {
  requestId: string;
  ownerId: string;
  parentSessionId: string;
  now?: number;
}): ComputerTaskExecution {
  const conn = db();
  const now = input.now ?? Date.now();
  const updatedRow = tx(conn, () => {
    const row = conn
      .prepare(
        'SELECT * FROM computer_task_executions WHERE request_id=? AND owner_id=? AND parent_session_id=?',
      )
      .get(input.requestId, input.ownerId, input.parentSessionId) as
      | ComputerTaskExecution
      | undefined;
    if (!row) throw new Error('ComputerTask execution unavailable');
    if (row.outcome !== 'awaiting_human_takeover')
      throw new Error('ComputerTask execution is not awaiting human takeover');
    const lease = conn
      .prepare(
        'SELECT state FROM computer_task_native_leases WHERE request_id=? AND owner_id=? AND parent_session_id=?',
      )
      .get(input.requestId, input.ownerId, input.parentSessionId) as
      | { state: string }
      | undefined;
    if (!lease || lease.state !== 'active')
      throw new Error('ComputerTask native lease is not active');
    const updated = conn
      .prepare(
        `UPDATE computer_task_executions
         SET outcome='running',
             needs_reobservation=1,
             verified_after_action=0,
             resumed_at=?,
             updated_at=?
         WHERE request_id=? AND owner_id=? AND parent_session_id=? AND outcome='awaiting_human_takeover'`,
      )
      .run(now, now, input.requestId, input.ownerId, input.parentSessionId);
    if (updated.changes !== 1)
      throw new Error('ComputerTask execution could not resume');
    return conn
      .prepare('SELECT * FROM computer_task_executions WHERE request_id=?')
      .get(input.requestId) as ComputerTaskExecution;
  });
  wakeComputerTaskExecution(input.requestId);
  return updatedRow;
}

export function fenceComputerTaskExecution(
  requestId: string,
  ownerId: string,
  outcome: Exclude<
    ComputerTaskExecutionOutcome,
    'running' | 'awaiting_human_takeover' | 'completed'
  >,
  errorCode: string,
): void {
  const res = db()
    .prepare(
      "UPDATE computer_task_executions SET outcome=?,error_code=?,updated_at=? WHERE request_id=? AND owner_id=? AND outcome IN ('running','awaiting_human_takeover')",
    )
    .run(outcome, errorCode, Date.now(), requestId, ownerId);
  if (Number(res.changes) > 0) wakeComputerTaskExecution(requestId);
}

export function fenceComputerTaskExecutionsOnRestart(): void {
  db()
    .prepare(
      "UPDATE computer_task_executions SET outcome='uncertain',error_code='process_restarted',updated_at=? WHERE outcome IN ('running','awaiting_human_takeover')",
    )
    .run(Date.now());
}

export function settleComputerTaskExecution(input: {
  requestId: string;
  ownerId: string;
  outcome: Exclude<
    ComputerTaskExecutionOutcome,
    'running' | 'awaiting_human_takeover'
  >;
  errorCode?: string | null;
  summary: Record<string, unknown>;
}): ComputerTaskExecution {
  const conn = db();
  return tx(conn, () => {
    const now = Date.now();
    const existing = conn
      .prepare(
        'SELECT * FROM computer_task_executions WHERE request_id=? AND owner_id=?',
      )
      .get(input.requestId, input.ownerId) as ComputerTaskExecution | undefined;
    if (!existing) throw new Error('ComputerTask execution unavailable');
    if (
      existing.outcome === 'running' ||
      existing.outcome === 'awaiting_human_takeover'
    ) {
      conn
        .prepare(
          "UPDATE computer_task_executions SET outcome=?,error_code=?,summary_json=?,updated_at=? WHERE request_id=? AND owner_id=? AND outcome IN ('running','awaiting_human_takeover')",
        )
        .run(
          input.outcome,
          input.errorCode ?? null,
          JSON.stringify(input.summary),
          now,
          input.requestId,
          input.ownerId,
        );
    } else if (!existing.summary_json) {
      conn
        .prepare(
          'UPDATE computer_task_executions SET summary_json=?,updated_at=? WHERE request_id=? AND owner_id=? AND summary_json IS NULL',
        )
        .run(
          JSON.stringify(input.summary),
          now,
          input.requestId,
          input.ownerId,
        );
    }
    return conn
      .prepare('SELECT * FROM computer_task_executions WHERE request_id=?')
      .get(input.requestId) as ComputerTaskExecution;
  });
}
