interface Statement {
  run(...args: unknown[]): unknown;
  get(...args: unknown[]): unknown;
}
export interface ConfirmationDatabase {
  exec(sql: string): void;
  prepare(sql: string): Statement;
  transaction<T>(fn: () => T): () => T;
}
export interface RoutineReceipt {
  goalId: string;
  taskId: string;
}
let database: ConfirmationDatabase | null = null;
export function bindRoutineDatabase(db: ConfirmationDatabase | null): void {
  database = db;
}
export function getRoutineDatabase(): ConfirmationDatabase {
  if (!database) throw new Error('Routine database is not initialized');
  return database;
}
export function createRoutineConfirmationSchema(db: ConfirmationDatabase) {
  db.exec(`CREATE TABLE IF NOT EXISTS routine_confirmation_receipts (
    owner_user_id TEXT NOT NULL, request_id TEXT NOT NULL, preview_id TEXT NOT NULL,
    preview_digest TEXT NOT NULL, goal_id TEXT NOT NULL, task_id TEXT NOT NULL, created_at TEXT NOT NULL,
    PRIMARY KEY(owner_user_id,request_id), UNIQUE(owner_user_id,preview_id)
  ); CREATE INDEX IF NOT EXISTS routine_confirmation_task_idx ON routine_confirmation_receipts(task_id,goal_id);
  CREATE TABLE IF NOT EXISTS routine_preview_cancellations (
    owner_user_id TEXT NOT NULL, preview_id TEXT NOT NULL, preview_digest TEXT NOT NULL, created_at TEXT NOT NULL,
    PRIMARY KEY(owner_user_id,preview_id)
  )`);
}
type Row = {
  request_id: string;
  preview_id: string;
  preview_digest: string;
  goal_id: string;
  task_id: string;
};
export function confirmRoutine(input: {
  db: ConfirmationDatabase;
  ownerId: string;
  requestId: string;
  previewId: string;
  previewDigest: string;
  now: string;
  authorize: () => void;
  validateFreshPreview: () => void;
  validateReplay: () => void;
  createExistingGoalAndTask: () => RoutineReceipt;
  validateReceipt: (receipt: RoutineReceipt) => void;
}): { receipt: RoutineReceipt; replayed: boolean } {
  if (
    !input.ownerId ||
    Buffer.byteLength(input.ownerId) > 256 ||
    !input.requestId ||
    Buffer.byteLength(input.requestId) > 128 ||
    !/^[a-f0-9]{32}$/.test(input.previewId) ||
    !/^[a-f0-9]{64}$/.test(input.previewDigest) ||
    !Number.isFinite(Date.parse(input.now))
  )
    throw new Error('Invalid confirmation');
  return input.db.transaction(() => {
    if ((input.authorize as () => unknown)() !== undefined)
      throw new Error('Authority check must be synchronous');
    // Check both identities separately: two existing rows may each match one side.
    const byRequest = input.db
      .prepare(
        'SELECT * FROM routine_confirmation_receipts WHERE owner_user_id=? AND request_id=?',
      )
      .get(input.ownerId, input.requestId) as Row | undefined;
    const byPreview = input.db
      .prepare(
        'SELECT * FROM routine_confirmation_receipts WHERE owner_user_id=? AND preview_id=?',
      )
      .get(input.ownerId, input.previewId) as Row | undefined;
    if (
      (byRequest && byRequest.preview_id !== input.previewId) ||
      (byPreview && byRequest && byPreview.request_id !== byRequest.request_id)
    )
      throw new Error('Confirmation request conflict');
    const old = byRequest ?? byPreview;
    if (old) {
      if (old.preview_digest !== input.previewDigest)
        throw new Error('Confirmation request conflict');
      if ((input.validateReplay as () => unknown)() !== undefined)
        throw new Error('Replay check must be synchronous');
      const receipt = { goalId: old.goal_id, taskId: old.task_id };
      if (
        (input.validateReceipt as (value: RoutineReceipt) => unknown)(
          receipt,
        ) !== undefined
      )
        throw new Error('Receipt check must be synchronous');
      return { receipt, replayed: true };
    }
    if (
      input.db
        .prepare(
          'SELECT 1 FROM routine_preview_cancellations WHERE owner_user_id=? AND preview_id=?',
        )
        .get(input.ownerId, input.previewId)
    )
      throw new Error('Preview closed');
    if ((input.validateFreshPreview as () => unknown)() !== undefined)
      throw new Error('Preview check must be synchronous');
    const receipt = input.createExistingGoalAndTask();
    if (
      !receipt ||
      typeof receipt.goalId !== 'string' ||
      !receipt.goalId ||
      typeof receipt.taskId !== 'string' ||
      !receipt.taskId
    )
      throw new Error('Invalid task receipt');
    if (
      (input.validateReceipt as (value: RoutineReceipt) => unknown)(receipt) !==
      undefined
    )
      throw new Error('Receipt check must be synchronous');
    input.db
      .prepare(
        'INSERT INTO routine_confirmation_receipts(owner_user_id,request_id,preview_id,preview_digest,goal_id,task_id,created_at) VALUES (?,?,?,?,?,?,?)',
      )
      .run(
        input.ownerId,
        input.requestId,
        input.previewId,
        input.previewDigest,
        receipt.goalId,
        receipt.taskId,
        input.now,
      );
    return { receipt, replayed: false };
  })();
}
/** Resolving a missing receipt closes that preview in the same transaction, preventing a late confirmation. */
export function resolveRoutinePreview(input: {
  db: ConfirmationDatabase;
  ownerId: string;
  previewId: string;
  previewDigest: string;
  now: string;
  authorize: () => void;
  validateReceipt: (receipt: RoutineReceipt) => void;
}): { state: 'committed'; receipt: RoutineReceipt } | { state: 'closed' } {
  return input.db.transaction(() => {
    input.authorize();
    const row = input.db
      .prepare(
        'SELECT * FROM routine_confirmation_receipts WHERE owner_user_id=? AND preview_id=?',
      )
      .get(input.ownerId, input.previewId) as Row | undefined;
    if (row) {
      if (row.preview_digest !== input.previewDigest)
        throw new Error('Preview conflict');
      const receipt = { goalId: row.goal_id, taskId: row.task_id };
      input.validateReceipt(receipt);
      return { state: 'committed' as const, receipt };
    }
    const closed = input.db
      .prepare(
        'SELECT preview_digest FROM routine_preview_cancellations WHERE owner_user_id=? AND preview_id=?',
      )
      .get(input.ownerId, input.previewId) as
      | { preview_digest: string }
      | undefined;
    if (closed && closed.preview_digest !== input.previewDigest)
      throw new Error('Preview conflict');
    if (!closed)
      input.db
        .prepare(
          'INSERT INTO routine_preview_cancellations(owner_user_id,preview_id,preview_digest,created_at) VALUES (?,?,?,?)',
        )
        .run(input.ownerId, input.previewId, input.previewDigest, input.now);
    return { state: 'closed' as const };
  })();
}

/** Managed Routine Tasks resume on their Scheduler cursor, not an immediate Goal run. */
export function isRoutineTask(taskId: string): boolean {
  return Boolean(
    getRoutineDatabase()
      .prepare('SELECT 1 FROM routine_confirmation_receipts WHERE task_id=?')
      .get(taskId),
  );
}
