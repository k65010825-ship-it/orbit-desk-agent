import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import { z } from 'zod';
import { serial, withDeviceResourceLock } from '../browser-target-policy.js';
import {
  pauseRunningComputerTasksForResourceInTx,
  wakeComputerTaskExecution,
} from '../computer-tasks/execution-store.js';
import type {
  ComputerScreenLeaseControlState,
  ComputerScreenLeaseSummary,
} from './contract.js';

export interface ScreenLeaseDatabase {
  exec(sql: string): void;
  prepare(sql: string): {
    get(...args: unknown[]): unknown;
    all(...args: unknown[]): unknown[];
    run(...args: unknown[]): { changes: number | bigint };
  };
}

export const DEFAULT_VIEW_LEASE_TTL_SECONDS = 300;
export const MAX_VIEW_LEASE_TTL_SECONDS = 900;
export const DEFAULT_CONTROL_LEASE_TTL_SECONDS = 60;
export const MAX_CONTROL_LEASE_TTL_SECONDS = 300;

export const ScreenControlActionSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('click'),
      x: z.number().finite(),
      y: z.number().finite(),
      button: z.enum(['left', 'right', 'middle']).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('move'),
      x: z.number().finite(),
      y: z.number().finite(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('scroll'),
      deltaX: z.number().finite(),
      deltaY: z.number().finite(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('key'),
      key: z.string().min(1).max(64),
      modifiers: z
        .array(z.enum(['ctrl', 'alt', 'shift', 'meta']))
        .max(4)
        .optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('type'),
      text: z.string().min(1).max(4096),
    })
    .strict(),
]);

export type ScreenControlAction = z.infer<typeof ScreenControlActionSchema>;

export type ScreenLeaseErrorCode =
  | 'NOT_FOUND'
  | 'INVALID_REQUEST'
  | 'VIEW_ONLY_NOT_AUTHORIZED'
  | 'LEASE_TOKEN_INVALID'
  | 'LEASE_REVOKED'
  | 'CONTROL_LEASE_HELD'
  | 'STALE_FENCING_EPOCH'
  | 'LEASE_EXPIRED'
  | 'LEASE_UNCERTAIN'
  | 'IN_FLIGHT_COMMAND_ACTIVE'
  | 'COMMAND_ALREADY_DISPATCHED'
  | 'COMMAND_UNCERTAIN_NO_REPLAY'
  | 'SCREEN_RESOURCE_UNAVAILABLE';

/** Typed screen lease domain error; never includes secret tokens in message. */
export class ScreenLeaseError extends Error {
  constructor(
    readonly code: ScreenLeaseErrorCode,
    readonly status: 400 | 403 | 404 | 409,
    message: string,
  ) {
    super(message);
    this.name = 'ScreenLeaseError';
  }
}

export type ScreenViewLeaseGrant = {
  leaseId: string;
  scope: 'view';
  resourceId: string;
  sessionId: string;
  dotId: string;
  token: string;
  expiresAt: number;
};

export type ScreenControlLeaseGrant = {
  leaseId: string;
  scope: 'control';
  resourceId: string;
  sessionId: string;
  dotId: string;
  fencingEpoch: number;
  token: string;
  expiresAt: number;
};

export type ScreenCommandState =
  | 'dispatched'
  | 'completed'
  | 'failed'
  | 'uncertain'
  | 'rejected';

export type ScreenCommandReceipt = {
  commandId: string;
  resourceId: string;
  sessionId: string;
  dotId: string;
  leaseId: string;
  fencingEpoch: number;
  requestId: string;
  paramsDigest: string;
  state: ScreenCommandState;
  outcomeReason: string | null;
  createdAt: number;
  updatedAt: number;
};

export type ScreenControlHolderKind = 'human' | 'agent';

type ResourceRow = {
  resource_id: string;
  owner_id: string;
  fencing_epoch: number;
  control_lease_id: string | null;
  control_session_id: string | null;
  control_dot_id: string | null;
  control_holder_kind: ScreenControlHolderKind;
  control_token_hash: string | null;
  control_state: ComputerScreenLeaseControlState;
  control_expires_at: number | null;
  control_created_at: number | null;
  control_updated_at: number;
  fence_reason: string | null;
};

type ViewLeaseRow = {
  lease_id: string;
  resource_id: string;
  owner_id: string;
  session_id: string;
  dot_id: string;
  token_hash: string | null;
  state: 'active' | 'closed' | 'revoked' | 'expired';
  expires_at: number;
  created_at: number;
  updated_at: number;
  close_reason: string | null;
};

type CommandRow = {
  id: string;
  resource_id: string;
  owner_id: string;
  session_id: string;
  dot_id: string;
  lease_id: string;
  fencing_epoch: number;
  request_id: string;
  params_digest: string;
  state: ScreenCommandState;
  outcome_reason: string | null;
  created_at: number;
  updated_at: number;
};

let connection: ScreenLeaseDatabase | null = null;

/** Bind the SQLite handle for screen lease persistence (null on shutdown). */
export function bindComputerScreenLeaseDatabase(
  db: ScreenLeaseDatabase | null,
) {
  connection = db;
}

function db(): ScreenLeaseDatabase {
  if (!connection) throw new Error('Computer screen lease storage unavailable');
  return connection;
}

/** Additive schema for single-resource screen leases, fencing epochs, and command receipts. */
export function createComputerScreenLeaseSchema(database: ScreenLeaseDatabase) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS computer_screen_resources (
      resource_id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      fencing_epoch INTEGER NOT NULL DEFAULT 0 CHECK(fencing_epoch >= 0),
      control_lease_id TEXT,
      control_session_id TEXT,
      control_dot_id TEXT,
      control_holder_kind TEXT NOT NULL DEFAULT 'human'
        CHECK(control_holder_kind IN ('human', 'agent')),
      control_token_hash TEXT,
      control_state TEXT NOT NULL DEFAULT 'idle'
        CHECK(control_state IN ('idle', 'active', 'revoked', 'expired', 'uncertain')),
      control_expires_at INTEGER,
      control_created_at INTEGER,
      control_updated_at INTEGER NOT NULL,
      fence_reason TEXT,
      CHECK(
        (control_state = 'active'
          AND control_lease_id IS NOT NULL
          AND control_session_id IS NOT NULL
          AND control_dot_id IS NOT NULL
          AND control_token_hash IS NOT NULL
          AND control_expires_at IS NOT NULL)
        OR (control_state != 'active' AND control_token_hash IS NULL)
      )
    );
    CREATE TABLE IF NOT EXISTS computer_screen_view_leases (
      lease_id TEXT PRIMARY KEY,
      resource_id TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      dot_id TEXT NOT NULL,
      token_hash TEXT,
      state TEXT NOT NULL CHECK(state IN ('active', 'closed', 'revoked', 'expired')),
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      close_reason TEXT,
      CHECK(
        (state = 'active' AND token_hash IS NOT NULL)
        OR (state != 'active' AND token_hash IS NULL)
      )
    );
    CREATE INDEX IF NOT EXISTS idx_computer_screen_view_resource
      ON computer_screen_view_leases(resource_id, state, expires_at);
    CREATE INDEX IF NOT EXISTS idx_computer_screen_view_session
      ON computer_screen_view_leases(session_id, state);
    CREATE TABLE IF NOT EXISTS computer_screen_command_receipts (
      id TEXT PRIMARY KEY,
      resource_id TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      dot_id TEXT NOT NULL,
      lease_id TEXT NOT NULL,
      fencing_epoch INTEGER NOT NULL CHECK(fencing_epoch > 0),
      request_id TEXT NOT NULL,
      params_digest TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('dispatched', 'completed', 'failed', 'uncertain', 'rejected')),
      outcome_reason TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(resource_id, request_id)
    );
    CREATE INDEX IF NOT EXISTS idx_computer_screen_commands_lease
      ON computer_screen_command_receipts(lease_id, state);
    CREATE TRIGGER IF NOT EXISTS computer_screen_command_identity_immutable
      BEFORE UPDATE OF id, resource_id, owner_id, session_id, dot_id, lease_id, fencing_epoch, request_id, params_digest, created_at
      ON computer_screen_command_receipts
      BEGIN SELECT RAISE(ABORT, 'Screen command receipt identity immutable'); END;
    CREATE TRIGGER IF NOT EXISTS computer_screen_command_terminal
      BEFORE UPDATE OF state ON computer_screen_command_receipts
      WHEN OLD.state IN ('completed', 'failed', 'uncertain', 'rejected')
        AND NEW.state != OLD.state
      BEGIN SELECT RAISE(ABORT, 'Screen command terminal state is immutable'); END;
  `);

  const resourceColumns = database
    .prepare('PRAGMA table_info(computer_screen_resources)')
    .all() as Array<{ name: string }>;
  if (
    resourceColumns.length > 0 &&
    !resourceColumns.some((col) => col.name === 'control_holder_kind')
  ) {
    database.exec(
      "ALTER TABLE computer_screen_resources ADD COLUMN control_holder_kind TEXT NOT NULL DEFAULT 'human' CHECK(control_holder_kind IN ('human', 'agent'))",
    );
  }

  const hasAgents = database
    .prepare(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='agents' LIMIT 1",
    )
    .get();
  if (hasAgents) {
    database.exec(`
      CREATE TRIGGER IF NOT EXISTS computer_screen_session_delete_fence
        AFTER DELETE ON agents
        BEGIN
          UPDATE computer_screen_command_receipts
            SET state = 'uncertain',
                outcome_reason = 'session_delete',
                updated_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
            WHERE session_id = OLD.id AND state = 'dispatched';
          UPDATE computer_screen_resources
            SET fencing_epoch = fencing_epoch + 1,
                control_token_hash = NULL,
                control_state = CASE
                  WHEN EXISTS(
                    SELECT 1 FROM computer_screen_command_receipts
                    WHERE lease_id = computer_screen_resources.control_lease_id
                      AND outcome_reason = 'session_delete'
                  ) THEN 'uncertain'
                  ELSE 'revoked'
                END,
                fence_reason = 'session_delete',
                control_updated_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
            WHERE control_session_id = OLD.id AND control_state = 'active';
          UPDATE computer_screen_view_leases
            SET state = 'revoked',
                token_hash = NULL,
                close_reason = 'session_delete',
                updated_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
            WHERE session_id = OLD.id AND state = 'active';
        END;
    `);
  }
}

let savepointSeq = 0;

function transaction<T>(database: ScreenLeaseDatabase, work: () => T): T {
  const handle = database as ScreenLeaseDatabase & {
    inTransaction?: boolean;
    isTransaction?: boolean;
  };
  if (handle.inTransaction === true || handle.isTransaction === true) {
    const sp = `csl_sp_${++savepointSeq}`;
    database.exec(`SAVEPOINT ${sp}`);
    try {
      const result = work();
      database.exec(`RELEASE SAVEPOINT ${sp}`);
      return result;
    } catch (error) {
      database.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
      database.exec(`RELEASE SAVEPOINT ${sp}`);
      throw error;
    }
  }
  database.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    database.exec('COMMIT');
    return result;
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}

function hashSecret(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function generateSecretToken(): string {
  return randomBytes(32).toString('base64url');
}

function tokensEqual(
  storedHex: string | null,
  presentedToken: string,
): boolean {
  if (!storedHex) return false;
  const expected = Buffer.from(storedHex, 'hex');
  const actual = Buffer.from(hashSecret(presentedToken), 'hex');
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

function requireNonEmptyId(value: string, label: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 256) {
    throw new ScreenLeaseError('INVALID_REQUEST', 400, `Invalid ${label}`);
  }
  return value;
}

function normalizeTtlMs(
  ttlSeconds: number | undefined,
  defaultSeconds: number,
  maxSeconds: number,
): number {
  const effective = ttlSeconds ?? defaultSeconds;
  if (
    !Number.isSafeInteger(effective) ||
    effective < 1 ||
    effective > maxSeconds
  ) {
    throw new ScreenLeaseError(
      'INVALID_REQUEST',
      400,
      'Invalid screen lease lifetime',
    );
  }
  return effective * 1000;
}

function resolveNow(now?: number): number {
  const value = now ?? Date.now();
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new ScreenLeaseError('INVALID_REQUEST', 400, 'Invalid timestamp');
  }
  return value;
}

function hasInFlightCommand(
  database: ScreenLeaseDatabase,
  leaseId: string | null,
): boolean {
  if (!leaseId) return false;
  return Boolean(
    database
      .prepare(
        "SELECT 1 FROM computer_screen_command_receipts WHERE lease_id = ? AND state = 'dispatched' LIMIT 1",
      )
      .get(leaseId),
  );
}

function markLeaseInFlightUncertain(
  database: ScreenLeaseDatabase,
  leaseId: string | null,
  reason: string,
  now: number,
): boolean {
  if (!leaseId) return false;
  const res = database
    .prepare(
      "UPDATE computer_screen_command_receipts SET state = 'uncertain', outcome_reason = ?, updated_at = ? WHERE lease_id = ? AND state = 'dispatched'",
    )
    .run(reason, now, leaseId);
  return Number(res.changes) > 0;
}

function readResourceRow(
  database: ScreenLeaseDatabase,
  resourceId: string,
): ResourceRow | undefined {
  return database
    .prepare('SELECT * FROM computer_screen_resources WHERE resource_id = ?')
    .get(resourceId) as ResourceRow | undefined;
}

function ensureOwnedResourceRow(
  database: ScreenLeaseDatabase,
  resourceId: string,
  ownerId: string,
  now: number,
): ResourceRow {
  const existing = readResourceRow(database, resourceId);
  if (existing) {
    if (existing.owner_id !== ownerId) {
      throw new ScreenLeaseError('NOT_FOUND', 404, 'Screen resource not found');
    }
    return existing;
  }
  database
    .prepare(
      "INSERT INTO computer_screen_resources(resource_id, owner_id, fencing_epoch, control_state, control_updated_at) VALUES (?, ?, 0, 'idle', ?)",
    )
    .run(resourceId, ownerId, now);
  return readResourceRow(database, resourceId)!;
}

function isActiveViewToken(
  database: ScreenLeaseDatabase,
  resourceId: string,
  presentedToken: string,
): boolean {
  const row = database
    .prepare(
      "SELECT 1 FROM computer_screen_view_leases WHERE resource_id = ? AND token_hash = ? AND state = 'active' LIMIT 1",
    )
    .get(resourceId, hashSecret(presentedToken));
  return Boolean(row);
}

function toCommandReceipt(row: CommandRow): ScreenCommandReceipt {
  return {
    commandId: row.id,
    resourceId: row.resource_id,
    sessionId: row.session_id,
    dotId: row.dot_id,
    leaseId: row.lease_id,
    fencingEpoch: row.fencing_epoch,
    requestId: row.request_id,
    paramsDigest: row.params_digest,
    state: row.state,
    outcomeReason: row.outcome_reason,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapFailureError(code: ScreenLeaseErrorCode): ScreenLeaseError {
  switch (code) {
    case 'NOT_FOUND':
      return new ScreenLeaseError(code, 404, 'Screen resource not found');
    case 'VIEW_ONLY_NOT_AUTHORIZED':
      return new ScreenLeaseError(
        code,
        403,
        'View lease does not authorize input control',
      );
    case 'LEASE_REVOKED':
      return new ScreenLeaseError(code, 403, 'Screen control lease revoked');
    case 'LEASE_TOKEN_INVALID':
      return new ScreenLeaseError(
        code,
        403,
        'Invalid screen control lease credential',
      );
    case 'CONTROL_LEASE_HELD':
      return new ScreenLeaseError(
        code,
        409,
        'Screen control lease is held by another session',
      );
    case 'STALE_FENCING_EPOCH':
      return new ScreenLeaseError(code, 409, 'Stale screen fencing epoch');
    case 'LEASE_EXPIRED':
      return new ScreenLeaseError(code, 409, 'Screen control lease expired');
    case 'LEASE_UNCERTAIN':
      return new ScreenLeaseError(
        code,
        409,
        'Screen control lease is fenced in uncertain state',
      );
    case 'IN_FLIGHT_COMMAND_ACTIVE':
      return new ScreenLeaseError(
        code,
        409,
        'In-flight screen control command is still running',
      );
    case 'COMMAND_UNCERTAIN_NO_REPLAY':
      return new ScreenLeaseError(
        code,
        409,
        'Uncertain screen command cannot be replayed',
      );
    case 'COMMAND_ALREADY_DISPATCHED':
      return new ScreenLeaseError(
        code,
        409,
        'Screen command request has already been dispatched',
      );
    default:
      return new ScreenLeaseError(code, 409, 'Screen control unavailable');
  }
}

/** Side-effect-free read summary for projections; never returns tokens or hashes. */
export function readScreenLeaseSummary(input: {
  resourceId: string;
  ownerId: string;
  sessionId: string;
  available: boolean;
  now?: number;
}): ComputerScreenLeaseSummary {
  const resourceId = requireNonEmptyId(input.resourceId, 'resourceId');
  const ownerId = requireNonEmptyId(input.ownerId, 'ownerId');
  const sessionId = requireNonEmptyId(input.sessionId, 'sessionId');
  const now = resolveNow(input.now);

  if (!connection) {
    return {
      version: 1,
      resourceId,
      fencingEpoch: 0,
      view: {
        available: input.available,
        activeCount: 0,
        heldBySession: false,
      },
      control: {
        available: input.available,
        state: 'idle',
        heldBySession: false,
        holderSessionId: null,
        holderDotId: null,
        expiresAt: null,
        fenceReason: null,
      },
    };
  }

  const database = db();
  const row = readResourceRow(database, resourceId);
  if (row && row.owner_id !== ownerId) {
    throw new ScreenLeaseError('NOT_FOUND', 404, 'Screen resource not found');
  }

  const viewRows = database
    .prepare(
      "SELECT session_id FROM computer_screen_view_leases WHERE resource_id = ? AND owner_id = ? AND state = 'active' AND expires_at > ?",
    )
    .all(resourceId, ownerId, now) as Array<{ session_id: string }>;

  let controlState: ComputerScreenLeaseControlState =
    row?.control_state ?? 'idle';
  let holderSessionId =
    row?.control_state === 'active' ? row.control_session_id : null;
  let holderDotId = row?.control_state === 'active' ? row.control_dot_id : null;
  let expiresAt =
    row?.control_state === 'active' ? row.control_expires_at : null;
  let fenceReason = row?.fence_reason ?? null;

  if (
    row &&
    row.control_state === 'active' &&
    row.control_expires_at !== null &&
    row.control_expires_at <= now &&
    !hasInFlightCommand(database, row.control_lease_id)
  ) {
    controlState = 'expired';
    holderSessionId = null;
    holderDotId = null;
    expiresAt = null;
    fenceReason = 'expired';
  }

  return {
    version: 1,
    resourceId,
    fencingEpoch: row?.fencing_epoch ?? 0,
    view: {
      available: input.available,
      activeCount: viewRows.length,
      heldBySession: viewRows.some((entry) => entry.session_id === sessionId),
    },
    control: {
      available: input.available,
      state: controlState,
      heldBySession:
        controlState === 'active' &&
        holderSessionId === sessionId &&
        (row?.control_holder_kind ?? 'human') === 'human',
      holderSessionId,
      holderDotId,
      expiresAt,
      fenceReason,
    },
  };
}

/** Acquire a read-only screen observation lease; never grants input control. */
export function acquireScreenViewLease(input: {
  resourceId: string;
  ownerId: string;
  sessionId: string;
  dotId: string;
  ttlSeconds?: number;
  now?: number;
}): ScreenViewLeaseGrant {
  const resourceId = requireNonEmptyId(input.resourceId, 'resourceId');
  const ownerId = requireNonEmptyId(input.ownerId, 'ownerId');
  const sessionId = requireNonEmptyId(input.sessionId, 'sessionId');
  const dotId = requireNonEmptyId(input.dotId, 'dotId');
  const now = resolveNow(input.now);
  const ttlMs = normalizeTtlMs(
    input.ttlSeconds,
    DEFAULT_VIEW_LEASE_TTL_SECONDS,
    MAX_VIEW_LEASE_TTL_SECONDS,
  );
  const database = db();

  return transaction(database, () => {
    const resource = readResourceRow(database, resourceId);
    if (resource && resource.owner_id !== ownerId) {
      throw new ScreenLeaseError('NOT_FOUND', 404, 'Screen resource not found');
    }
    const leaseId = randomUUID();
    const token = generateSecretToken();
    const expiresAt = now + ttlMs;
    database
      .prepare(
        "INSERT INTO computer_screen_view_leases(lease_id, resource_id, owner_id, session_id, dot_id, token_hash, state, expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)",
      )
      .run(
        leaseId,
        resourceId,
        ownerId,
        sessionId,
        dotId,
        hashSecret(token),
        expiresAt,
        now,
        now,
      );
    return {
      leaseId,
      scope: 'view',
      resourceId,
      sessionId,
      dotId,
      token,
      expiresAt,
    };
  });
}

/** Verify an active read-only view lease; persists expiry if past deadline. */
export function assertScreenViewLease(input: {
  resourceId: string;
  ownerId: string;
  sessionId: string;
  leaseId: string;
  token: string;
  now?: number;
}): { leaseId: string; expiresAt: number } {
  const resourceId = requireNonEmptyId(input.resourceId, 'resourceId');
  const ownerId = requireNonEmptyId(input.ownerId, 'ownerId');
  const sessionId = requireNonEmptyId(input.sessionId, 'sessionId');
  const leaseId = requireNonEmptyId(input.leaseId, 'leaseId');
  const token = requireNonEmptyId(input.token, 'token');
  const now = resolveNow(input.now);
  const database = db();

  const outcome = transaction(database, () => {
    const row = database
      .prepare('SELECT * FROM computer_screen_view_leases WHERE lease_id = ?')
      .get(leaseId) as ViewLeaseRow | undefined;
    if (
      !row ||
      row.resource_id !== resourceId ||
      row.owner_id !== ownerId ||
      row.session_id !== sessionId
    ) {
      return { ok: false as const, code: 'LEASE_TOKEN_INVALID' as const };
    }
    if (row.state === 'revoked') {
      return { ok: false as const, code: 'LEASE_REVOKED' as const };
    }
    if (row.state === 'expired') {
      return { ok: false as const, code: 'LEASE_EXPIRED' as const };
    }
    if (row.state !== 'active' || !tokensEqual(row.token_hash, token)) {
      return { ok: false as const, code: 'LEASE_TOKEN_INVALID' as const };
    }
    if (now >= row.expires_at) {
      database
        .prepare(
          "UPDATE computer_screen_view_leases SET state = 'expired', token_hash = NULL, close_reason = 'expired', updated_at = ? WHERE lease_id = ?",
        )
        .run(now, leaseId);
      return { ok: false as const, code: 'LEASE_EXPIRED' as const };
    }
    return {
      ok: true as const,
      leaseId: row.lease_id,
      expiresAt: row.expires_at,
    };
  });

  if (!outcome.ok) throw mapFailureError(outcome.code);
  return { leaseId: outcome.leaseId, expiresAt: outcome.expiresAt };
}

/** Close a read-only view lease. Does not stop the Agent or revoke control leases. */
export function closeScreenViewLease(input: {
  resourceId: string;
  ownerId: string;
  sessionId: string;
  leaseId: string;
  token: string;
  now?: number;
}): { closed: true; leaseId: string } {
  const resourceId = requireNonEmptyId(input.resourceId, 'resourceId');
  const ownerId = requireNonEmptyId(input.ownerId, 'ownerId');
  const sessionId = requireNonEmptyId(input.sessionId, 'sessionId');
  const leaseId = requireNonEmptyId(input.leaseId, 'leaseId');
  const token = requireNonEmptyId(input.token, 'token');
  const now = resolveNow(input.now);
  const database = db();

  return transaction(database, () => {
    const row = database
      .prepare('SELECT * FROM computer_screen_view_leases WHERE lease_id = ?')
      .get(leaseId) as ViewLeaseRow | undefined;
    if (
      !row ||
      row.resource_id !== resourceId ||
      row.owner_id !== ownerId ||
      row.session_id !== sessionId
    ) {
      throw new ScreenLeaseError('NOT_FOUND', 404, 'View lease not found');
    }
    if (row.state === 'closed') {
      return { closed: true as const, leaseId };
    }
    if (row.state !== 'active' || !tokensEqual(row.token_hash, token)) {
      throw new ScreenLeaseError(
        'LEASE_TOKEN_INVALID',
        403,
        'Invalid view lease credential',
      );
    }
    database
      .prepare(
        "UPDATE computer_screen_view_leases SET state = 'closed', token_hash = NULL, close_reason = 'viewer_closed', updated_at = ? WHERE lease_id = ?",
      )
      .run(now, leaseId);
    return { closed: true as const, leaseId };
  });
}

/** Acquire or preempt the exclusive single-resource input control lease. */
export function acquireScreenControlLease(input: {
  resourceId: string;
  ownerId: string;
  sessionId: string;
  dotId: string;
  preempt?: boolean;
  holderKind?: ScreenControlHolderKind;
  takeoverReason?: string;
  ttlSeconds?: number;
  now?: number;
}): ScreenControlLeaseGrant {
  const resourceId = requireNonEmptyId(input.resourceId, 'resourceId');
  const ownerId = requireNonEmptyId(input.ownerId, 'ownerId');
  const sessionId = requireNonEmptyId(input.sessionId, 'sessionId');
  const dotId = requireNonEmptyId(input.dotId, 'dotId');
  const now = resolveNow(input.now);
  const ttlMs = normalizeTtlMs(
    input.ttlSeconds,
    DEFAULT_CONTROL_LEASE_TTL_SECONDS,
    MAX_CONTROL_LEASE_TTL_SECONDS,
  );
  const preempt = Boolean(input.preempt);
  const holderKind: ScreenControlHolderKind = input.holderKind ?? 'human';
  const database = db();

  const outcome = transaction(database, () => {
    const row = ensureOwnedResourceRow(database, resourceId, ownerId, now);
    if (row.control_state === 'active') {
      const inFlight = hasInFlightCommand(database, row.control_lease_id);
      const activeNotExpired =
        row.control_expires_at !== null && row.control_expires_at > now;
      const existingKind: ScreenControlHolderKind =
        row.control_holder_kind ?? 'human';

      if (holderKind === 'agent') {
        if (activeNotExpired && existingKind === 'human') {
          return { ok: false as const, code: 'CONTROL_LEASE_HELD' as const };
        }
        if (
          activeNotExpired &&
          existingKind === 'agent' &&
          row.control_session_id !== sessionId
        ) {
          return { ok: false as const, code: 'CONTROL_LEASE_HELD' as const };
        }
        if (inFlight && row.control_session_id !== sessionId) {
          return {
            ok: false as const,
            code: 'IN_FLIGHT_COMMAND_ACTIVE' as const,
          };
        }
      } else if (existingKind === 'human') {
        if (activeNotExpired && !preempt) {
          return { ok: false as const, code: 'CONTROL_LEASE_HELD' as const };
        }
        if (!activeNotExpired && inFlight && !preempt) {
          return {
            ok: false as const,
            code: 'IN_FLIGHT_COMMAND_ACTIVE' as const,
          };
        }
      }
      if (inFlight) {
        markLeaseInFlightUncertain(
          database,
          row.control_lease_id,
          existingKind === 'agent' && holderKind === 'human'
            ? 'human_takeover'
            : 'preempted',
          now,
        );
      }
    }

    const nextEpoch = row.fencing_epoch + 1;
    const leaseId = randomUUID();
    const token = generateSecretToken();
    const expiresAt = now + ttlMs;
    database
      .prepare(
        `UPDATE computer_screen_resources
         SET fencing_epoch = ?,
             control_lease_id = ?,
             control_session_id = ?,
             control_dot_id = ?,
             control_holder_kind = ?,
             control_token_hash = ?,
             control_state = 'active',
             control_expires_at = ?,
             control_created_at = ?,
             control_updated_at = ?,
             fence_reason = NULL
         WHERE resource_id = ?`,
      )
      .run(
        nextEpoch,
        leaseId,
        sessionId,
        dotId,
        holderKind,
        hashSecret(token),
        expiresAt,
        now,
        now,
        resourceId,
      );

    const pausedTasks =
      holderKind === 'human'
        ? pauseRunningComputerTasksForResourceInTx(
            database,
            ownerId,
            resourceId,
            input.takeoverReason ?? 'human_control_acquired',
            now,
          )
        : [];

    return {
      ok: true as const,
      pausedTasks,
      grant: {
        leaseId,
        scope: 'control' as const,
        resourceId,
        sessionId,
        dotId,
        fencingEpoch: nextEpoch,
        token,
        expiresAt,
      },
    };
  });

  if (!outcome.ok) throw mapFailureError(outcome.code);
  for (const paused of outcome.pausedTasks) {
    wakeComputerTaskExecution(paused.requestId);
  }
  return outcome.grant;
}

/** Reject Agent input if the human owner currently holds an active screen control lease. */
export function assertHumanScreenControlAbsent(
  resourceId: string,
  ownerId: string,
  now?: number,
): void {
  if (!connection) return;
  const resolvedResourceId = requireNonEmptyId(resourceId, 'resourceId');
  const resolvedOwnerId = requireNonEmptyId(ownerId, 'ownerId');
  const currentNow = resolveNow(now);
  const row = readResourceRow(connection, resolvedResourceId);
  if (!row || row.owner_id !== resolvedOwnerId) return;
  if (
    row.control_state === 'active' &&
    (row.control_holder_kind ?? 'human') === 'human' &&
    (row.control_expires_at === null || row.control_expires_at > currentNow)
  ) {
    throw mapFailureError('CONTROL_LEASE_HELD');
  }
}

/** Revoke any active human control lease on resume, bumping fencing_epoch to fence stale tokens. */
export function revokeHumanScreenControlOnResume(input: {
  resourceId: string;
  ownerId: string;
  reason?: string;
  now?: number;
}): { revoked: boolean; fencingEpoch: number } {
  const resourceId = requireNonEmptyId(input.resourceId, 'resourceId');
  const ownerId = requireNonEmptyId(input.ownerId, 'ownerId');
  const now = resolveNow(input.now);
  const reason = input.reason?.trim() || 'computer_task_resumed';
  if (!connection) return { revoked: false, fencingEpoch: 0 };
  const database = db();

  return transaction(database, () => {
    const row = readResourceRow(database, resourceId);
    if (!row) return { revoked: false, fencingEpoch: 0 };
    if (row.owner_id !== ownerId) {
      throw mapFailureError('NOT_FOUND');
    }
    if (
      row.control_state === 'active' &&
      (row.control_holder_kind ?? 'human') === 'human'
    ) {
      const hadInFlight = markLeaseInFlightUncertain(
        database,
        row.control_lease_id,
        reason,
        now,
      );
      const nextState: ComputerScreenLeaseControlState = hadInFlight
        ? 'uncertain'
        : 'revoked';
      const nextEpoch = row.fencing_epoch + 1;
      database
        .prepare(
          'UPDATE computer_screen_resources SET fencing_epoch = ?, control_token_hash = NULL, control_state = ?, control_updated_at = ?, fence_reason = ? WHERE resource_id = ?',
        )
        .run(nextEpoch, nextState, now, reason, resourceId);
      return { revoked: true, fencingEpoch: nextEpoch };
    }
    return { revoked: false, fencingEpoch: row.fencing_epoch };
  });
}

/** Serialize an Agent action against human screen control using screen-lease fencing. */
export async function withAgentScreenControl<T>(
  input: {
    resourceId: string;
    ownerId: string;
    sessionId: string;
    dotId: string;
    lockDirectory?: string;
    ttlSeconds?: number;
  },
  work: (lease: ScreenControlLeaseGrant | null) => Promise<T>,
): Promise<T> {
  const run = async () => {
    if (!connection) {
      return work(null);
    }
    const lease = acquireScreenControlLease({
      resourceId: input.resourceId,
      ownerId: input.ownerId,
      sessionId: input.sessionId,
      dotId: input.dotId,
      holderKind: 'agent',
      ttlSeconds: input.ttlSeconds ?? 60,
    });
    try {
      return await work(lease);
    } finally {
      try {
        revokeScreenControlLease({
          resourceId: input.resourceId,
          ownerId: input.ownerId,
          leaseId: lease.leaseId,
          expectedEpoch: lease.fencingEpoch,
          reason: 'agent_action_settled',
        });
      } catch {
        /* Lease may already have been preempted by human takeover or expired. */
      }
    }
  };

  return serial(input.resourceId, () =>
    input.lockDirectory
      ? withDeviceResourceLock(input.lockDirectory, input.resourceId, run)
      : run(),
  );
}

function validateActiveControlInTx(
  database: ScreenLeaseDatabase,
  input: {
    resourceId: string;
    ownerId: string;
    sessionId: string;
    dotId: string;
    leaseId: string;
    token: string;
    fencingEpoch: number;
    now: number;
  },
): { ok: true; row: ResourceRow } | { ok: false; code: ScreenLeaseErrorCode } {
  const row = readResourceRow(database, input.resourceId);
  if (row && row.owner_id !== input.ownerId) {
    return { ok: false, code: 'NOT_FOUND' };
  }
  if (isActiveViewToken(database, input.resourceId, input.token)) {
    return { ok: false, code: 'VIEW_ONLY_NOT_AUTHORIZED' };
  }
  if (!row) {
    return { ok: false, code: 'NOT_FOUND' };
  }
  if (input.fencingEpoch !== row.fencing_epoch) {
    if (
      row.control_state === 'revoked' &&
      row.control_lease_id === input.leaseId
    ) {
      return { ok: false, code: 'LEASE_REVOKED' };
    }
    if (
      row.control_state === 'uncertain' &&
      row.control_lease_id === input.leaseId
    ) {
      return { ok: false, code: 'LEASE_UNCERTAIN' };
    }
    if (
      row.control_state === 'expired' &&
      row.control_lease_id === input.leaseId
    ) {
      return { ok: false, code: 'LEASE_EXPIRED' };
    }
    return { ok: false, code: 'STALE_FENCING_EPOCH' };
  }
  if (row.control_state === 'revoked') {
    return { ok: false, code: 'LEASE_REVOKED' };
  }
  if (row.control_state === 'uncertain') {
    return { ok: false, code: 'LEASE_UNCERTAIN' };
  }
  if (row.control_state === 'expired') {
    return { ok: false, code: 'LEASE_EXPIRED' };
  }
  if (row.control_state !== 'active') {
    return { ok: false, code: 'LEASE_TOKEN_INVALID' };
  }
  if (
    row.control_lease_id !== input.leaseId ||
    row.control_session_id !== input.sessionId ||
    row.control_dot_id !== input.dotId ||
    !tokensEqual(row.control_token_hash, input.token)
  ) {
    return { ok: false, code: 'LEASE_TOKEN_INVALID' };
  }
  if (row.control_expires_at !== null && input.now >= row.control_expires_at) {
    if (hasInFlightCommand(database, row.control_lease_id)) {
      return { ok: false, code: 'IN_FLIGHT_COMMAND_ACTIVE' };
    }
    database
      .prepare(
        "UPDATE computer_screen_resources SET fencing_epoch = fencing_epoch + 1, control_token_hash = NULL, control_state = 'expired', control_updated_at = ?, fence_reason = 'expired' WHERE resource_id = ?",
      )
      .run(input.now, input.resourceId);
    return { ok: false, code: 'LEASE_EXPIRED' };
  }
  return { ok: true, row };
}

/** Verify an active exclusive control lease, token, and fencing epoch. */
export function assertScreenControlLease(input: {
  resourceId: string;
  ownerId: string;
  sessionId: string;
  dotId: string;
  leaseId: string;
  token: string;
  fencingEpoch: number;
  now?: number;
}): { leaseId: string; fencingEpoch: number; expiresAt: number } {
  const resourceId = requireNonEmptyId(input.resourceId, 'resourceId');
  const ownerId = requireNonEmptyId(input.ownerId, 'ownerId');
  const sessionId = requireNonEmptyId(input.sessionId, 'sessionId');
  const dotId = requireNonEmptyId(input.dotId, 'dotId');
  const leaseId = requireNonEmptyId(input.leaseId, 'leaseId');
  const token = requireNonEmptyId(input.token, 'token');
  if (!Number.isSafeInteger(input.fencingEpoch) || input.fencingEpoch < 0) {
    throw new ScreenLeaseError('INVALID_REQUEST', 400, 'Invalid fencing epoch');
  }
  const now = resolveNow(input.now);
  const database = db();

  const outcome = transaction(database, () =>
    validateActiveControlInTx(database, {
      resourceId,
      ownerId,
      sessionId,
      dotId,
      leaseId,
      token,
      fencingEpoch: input.fencingEpoch,
      now,
    }),
  );

  if (!outcome.ok) throw mapFailureError(outcome.code);
  return {
    leaseId: outcome.row.control_lease_id!,
    fencingEpoch: outcome.row.fencing_epoch,
    expiresAt: outcome.row.control_expires_at!,
  };
}

/** Explicitly revoke and fence the active control lease without stopping the Agent. */
export function revokeScreenControlLease(input: {
  resourceId: string;
  ownerId: string;
  expectedEpoch?: number;
  leaseId?: string;
  token?: string;
  reason?: string;
  now?: number;
}): {
  fenced: boolean;
  fencingEpoch: number;
  state: ComputerScreenLeaseControlState;
} {
  const resourceId = requireNonEmptyId(input.resourceId, 'resourceId');
  const ownerId = requireNonEmptyId(input.ownerId, 'ownerId');
  const now = resolveNow(input.now);
  const reason = input.reason?.trim() || 'revoked';
  const database = db();

  const outcome = transaction(database, () => {
    const row = readResourceRow(database, resourceId);
    if (!row) {
      return {
        ok: true as const,
        fenced: false,
        fencingEpoch: 0,
        state: 'idle' as const,
      };
    }
    if (row.owner_id !== ownerId) {
      return { ok: false as const, code: 'NOT_FOUND' as const };
    }
    if (
      input.token !== undefined &&
      isActiveViewToken(database, resourceId, input.token)
    ) {
      return { ok: false as const, code: 'VIEW_ONLY_NOT_AUTHORIZED' as const };
    }
    if (
      input.expectedEpoch !== undefined &&
      row.fencing_epoch !== input.expectedEpoch
    ) {
      return { ok: false as const, code: 'STALE_FENCING_EPOCH' as const };
    }
    if (input.leaseId !== undefined && row.control_lease_id !== input.leaseId) {
      return { ok: false as const, code: 'LEASE_TOKEN_INVALID' as const };
    }
    if (row.control_state !== 'active') {
      return {
        ok: true as const,
        fenced: false,
        fencingEpoch: row.fencing_epoch,
        state: row.control_state,
      };
    }
    if (
      input.token !== undefined &&
      !tokensEqual(row.control_token_hash, input.token)
    ) {
      return { ok: false as const, code: 'LEASE_TOKEN_INVALID' as const };
    }

    const hadInFlight = markLeaseInFlightUncertain(
      database,
      row.control_lease_id,
      reason,
      now,
    );
    const nextState: ComputerScreenLeaseControlState = hadInFlight
      ? 'uncertain'
      : 'revoked';
    const nextEpoch = row.fencing_epoch + 1;
    database
      .prepare(
        'UPDATE computer_screen_resources SET fencing_epoch = ?, control_token_hash = NULL, control_state = ?, control_updated_at = ?, fence_reason = ? WHERE resource_id = ?',
      )
      .run(nextEpoch, nextState, now, reason, resourceId);

    return {
      ok: true as const,
      fenced: true,
      fencingEpoch: nextEpoch,
      state: nextState,
    };
  });

  if (!outcome.ok) throw mapFailureError(outcome.code);
  return {
    fenced: outcome.fenced,
    fencingEpoch: outcome.fencingEpoch,
    state: outcome.state,
  };
}

/** Fence active control and view leases when a Product Session stops or aborts. */
export function fenceScreenLeasesForSessionStop(
  sessionId: string,
  reason = 'stop',
  now?: number,
): {
  fencedControlCount: number;
  revokedViewCount: number;
  uncertainCommands: number;
} {
  if (!connection || !sessionId) {
    return { fencedControlCount: 0, revokedViewCount: 0, uncertainCommands: 0 };
  }
  const timestamp = resolveNow(now);
  const database = db();

  return transaction(database, () => {
    const activeResources = database
      .prepare(
        "SELECT * FROM computer_screen_resources WHERE control_session_id = ? AND control_state = 'active'",
      )
      .all(sessionId) as ResourceRow[];
    let uncertainCommands = 0;
    for (const row of activeResources) {
      const hadInFlight = markLeaseInFlightUncertain(
        database,
        row.control_lease_id,
        reason,
        timestamp,
      );
      if (hadInFlight) uncertainCommands++;
      const nextState: ComputerScreenLeaseControlState = hadInFlight
        ? 'uncertain'
        : 'revoked';
      database
        .prepare(
          'UPDATE computer_screen_resources SET fencing_epoch = fencing_epoch + 1, control_token_hash = NULL, control_state = ?, control_updated_at = ?, fence_reason = ? WHERE resource_id = ?',
        )
        .run(nextState, timestamp, reason, row.resource_id);
    }
    const viewResult = database
      .prepare(
        "UPDATE computer_screen_view_leases SET state = 'revoked', token_hash = NULL, close_reason = ?, updated_at = ? WHERE session_id = ? AND state = 'active'",
      )
      .run(reason, timestamp, sessionId);
    return {
      fencedControlCount: activeResources.length,
      revokedViewCount: Number(viewResult.changes),
      uncertainCommands,
    };
  });
}

/** Fence active control and view leases when a device disconnects or is revoked. */
export function fenceScreenLeasesForResource(
  resourceId: string,
  reason = 'disconnect',
  now?: number,
): {
  fencedControl: boolean;
  revokedViewCount: number;
  uncertainCommands: number;
} {
  if (!connection || !resourceId) {
    return { fencedControl: false, revokedViewCount: 0, uncertainCommands: 0 };
  }
  const timestamp = resolveNow(now);
  const database = db();

  return transaction(database, () => {
    const row = readResourceRow(database, resourceId);
    let fencedControl = false;
    let uncertainCommands = 0;
    if (row && row.control_state === 'active') {
      const hadInFlight = markLeaseInFlightUncertain(
        database,
        row.control_lease_id,
        reason,
        timestamp,
      );
      if (hadInFlight) uncertainCommands++;
      const nextState: ComputerScreenLeaseControlState =
        hadInFlight || reason === 'disconnect' || reason === 'lost_ack'
          ? 'uncertain'
          : 'revoked';
      database
        .prepare(
          'UPDATE computer_screen_resources SET fencing_epoch = fencing_epoch + 1, control_token_hash = NULL, control_state = ?, control_updated_at = ?, fence_reason = ? WHERE resource_id = ?',
        )
        .run(nextState, timestamp, reason, resourceId);
      fencedControl = true;
    }
    const viewResult = database
      .prepare(
        "UPDATE computer_screen_view_leases SET state = 'revoked', token_hash = NULL, close_reason = ?, updated_at = ? WHERE resource_id = ? AND state = 'active'",
      )
      .run(reason, timestamp, resourceId);
    return {
      fencedControl,
      revokedViewCount: Number(viewResult.changes),
      uncertainCommands,
    };
  });
}

export type BeginScreenCommandInput = {
  resourceId: string;
  ownerId: string;
  sessionId: string;
  dotId: string;
  leaseId: string;
  token: string;
  fencingEpoch: number;
  requestId: string;
  action: ScreenControlAction;
  now?: number;
};

/** Atomically verify control lease + epoch + requestId uniqueness and record dispatch. */
export function beginScreenControlCommand(
  input: BeginScreenCommandInput,
): ScreenCommandReceipt {
  const resourceId = requireNonEmptyId(input.resourceId, 'resourceId');
  const ownerId = requireNonEmptyId(input.ownerId, 'ownerId');
  const sessionId = requireNonEmptyId(input.sessionId, 'sessionId');
  const dotId = requireNonEmptyId(input.dotId, 'dotId');
  const leaseId = requireNonEmptyId(input.leaseId, 'leaseId');
  const token = requireNonEmptyId(input.token, 'token');
  const requestId = requireNonEmptyId(input.requestId, 'requestId');
  if (!Number.isSafeInteger(input.fencingEpoch) || input.fencingEpoch < 0) {
    throw new ScreenLeaseError('INVALID_REQUEST', 400, 'Invalid fencing epoch');
  }
  const action = ScreenControlActionSchema.parse(input.action);
  const now = resolveNow(input.now);
  const paramsDigest = createHash('sha256')
    .update(JSON.stringify(action))
    .digest('hex');
  const database = db();

  const outcome = transaction(database, () => {
    const existing = database
      .prepare(
        'SELECT * FROM computer_screen_command_receipts WHERE resource_id = ? AND request_id = ?',
      )
      .get(resourceId, requestId) as CommandRow | undefined;

    if (existing) {
      if (existing.owner_id !== ownerId) {
        return { ok: false as const, code: 'NOT_FOUND' as const };
      }
      if (existing.state === 'dispatched') {
        // Re-submitting an already dispatched command (e.g. lost ACK / reconnect)
        // must mark it uncertain and never replay external input effects.
        database
          .prepare(
            "UPDATE computer_screen_command_receipts SET state = 'uncertain', outcome_reason = 'duplicate_dispatch_after_lost_ack', updated_at = ? WHERE id = ? AND state = 'dispatched'",
          )
          .run(now, existing.id);
        return {
          ok: false as const,
          code: 'COMMAND_UNCERTAIN_NO_REPLAY' as const,
        };
      }
      if (existing.state === 'uncertain') {
        return {
          ok: false as const,
          code: 'COMMAND_UNCERTAIN_NO_REPLAY' as const,
        };
      }
      return {
        ok: false as const,
        code: 'COMMAND_ALREADY_DISPATCHED' as const,
      };
    }

    const valid = validateActiveControlInTx(database, {
      resourceId,
      ownerId,
      sessionId,
      dotId,
      leaseId,
      token,
      fencingEpoch: input.fencingEpoch,
      now,
    });
    if (!valid.ok) {
      return { ok: false as const, code: valid.code };
    }

    const commandId = randomUUID();
    database
      .prepare(
        "INSERT INTO computer_screen_command_receipts(id, resource_id, owner_id, session_id, dot_id, lease_id, fencing_epoch, request_id, params_digest, state, outcome_reason, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'dispatched', NULL, ?, ?)",
      )
      .run(
        commandId,
        resourceId,
        ownerId,
        sessionId,
        dotId,
        leaseId,
        valid.row.fencing_epoch,
        requestId,
        paramsDigest,
        now,
        now,
      );

    const inserted = database
      .prepare('SELECT * FROM computer_screen_command_receipts WHERE id = ?')
      .get(commandId) as CommandRow;
    return { ok: true as const, receipt: toCommandReceipt(inserted) };
  });

  if (!outcome.ok) throw mapFailureError(outcome.code);
  return outcome.receipt;
}

/** Commit completion, failure, or lost-ACK uncertainty for a dispatched command. */
export function ackScreenControlCommand(input: {
  resourceId: string;
  ownerId: string;
  sessionId: string;
  dotId: string;
  leaseId: string;
  token: string;
  fencingEpoch: number;
  commandId: string;
  outcome: 'completed' | 'failed' | 'lost_ack';
  reason?: string;
  now?: number;
}): { receipt: ScreenCommandReceipt; fencingEpoch: number } {
  const resourceId = requireNonEmptyId(input.resourceId, 'resourceId');
  const ownerId = requireNonEmptyId(input.ownerId, 'ownerId');
  const sessionId = requireNonEmptyId(input.sessionId, 'sessionId');
  const dotId = requireNonEmptyId(input.dotId, 'dotId');
  const leaseId = requireNonEmptyId(input.leaseId, 'leaseId');
  const token = requireNonEmptyId(input.token, 'token');
  const commandId = requireNonEmptyId(input.commandId, 'commandId');
  if (!Number.isSafeInteger(input.fencingEpoch) || input.fencingEpoch < 0) {
    throw new ScreenLeaseError('INVALID_REQUEST', 400, 'Invalid fencing epoch');
  }
  const now = resolveNow(input.now);
  const database = db();

  const result = transaction(database, () => {
    const command = database
      .prepare('SELECT * FROM computer_screen_command_receipts WHERE id = ?')
      .get(commandId) as CommandRow | undefined;
    if (
      !command ||
      command.resource_id !== resourceId ||
      command.owner_id !== ownerId
    ) {
      return { ok: false as const, code: 'NOT_FOUND' as const };
    }

    const valid = validateActiveControlInTx(database, {
      resourceId,
      ownerId,
      sessionId,
      dotId,
      leaseId,
      token,
      fencingEpoch: input.fencingEpoch,
      now,
    });
    if (!valid.ok) {
      return { ok: false as const, code: valid.code };
    }
    if (
      command.lease_id !== leaseId ||
      command.fencing_epoch !== input.fencingEpoch
    ) {
      return { ok: false as const, code: 'STALE_FENCING_EPOCH' as const };
    }
    if (command.state === 'uncertain') {
      return {
        ok: false as const,
        code: 'COMMAND_UNCERTAIN_NO_REPLAY' as const,
      };
    }
    if (command.state !== 'dispatched') {
      return {
        ok: false as const,
        code: 'COMMAND_ALREADY_DISPATCHED' as const,
      };
    }

    if (input.outcome === 'lost_ack') {
      const reason = input.reason?.trim() || 'lost_ack';
      database
        .prepare(
          "UPDATE computer_screen_command_receipts SET state = 'uncertain', outcome_reason = ?, updated_at = ? WHERE id = ? AND state = 'dispatched'",
        )
        .run(reason, now, commandId);
      const nextEpoch = valid.row.fencing_epoch + 1;
      database
        .prepare(
          "UPDATE computer_screen_resources SET fencing_epoch = ?, control_token_hash = NULL, control_state = 'uncertain', control_updated_at = ?, fence_reason = ? WHERE resource_id = ?",
        )
        .run(nextEpoch, now, reason, resourceId);
      const updated = database
        .prepare('SELECT * FROM computer_screen_command_receipts WHERE id = ?')
        .get(commandId) as CommandRow;
      return {
        ok: true as const,
        receipt: toCommandReceipt(updated),
        fencingEpoch: nextEpoch,
      };
    }

    database
      .prepare(
        'UPDATE computer_screen_command_receipts SET state = ?, outcome_reason = ?, updated_at = ? WHERE id = ? AND state = ?',
      )
      .run(
        input.outcome,
        input.reason?.trim() || null,
        now,
        commandId,
        'dispatched',
      );
    const updated = database
      .prepare('SELECT * FROM computer_screen_command_receipts WHERE id = ?')
      .get(commandId) as CommandRow;
    return {
      ok: true as const,
      receipt: toCommandReceipt(updated),
      fencingEpoch: valid.row.fencing_epoch,
    };
  });

  if (!result.ok) throw mapFailureError(result.code);
  return { receipt: result.receipt, fencingEpoch: result.fencingEpoch };
}

/** Read a single command receipt for the authenticated owner. */
export function getScreenCommandReceipt(
  resourceId: string,
  ownerId: string,
  commandId: string,
): ScreenCommandReceipt | null {
  const row = db()
    .prepare(
      'SELECT * FROM computer_screen_command_receipts WHERE id = ? AND resource_id = ? AND owner_id = ?',
    )
    .get(commandId, resourceId, ownerId) as CommandRow | undefined;
  return row ? toCommandReceipt(row) : null;
}

/** Execute a control command under resource serialization and fencing; never replays uncertain effects. */
export async function executeFencedScreenControlCommand<T>(
  input: BeginScreenCommandInput & {
    lockDirectory?: string;
    dispatch: (context: {
      commandId: string;
      fencingEpoch: number;
      leaseId: string;
    }) => Promise<T>;
  },
): Promise<{ commandId: string; fencingEpoch: number; result: T }> {
  const run = async () => {
    const started = beginScreenControlCommand(input);
    let result: T;
    try {
      result = await input.dispatch({
        commandId: started.commandId,
        fencingEpoch: started.fencingEpoch,
        leaseId: started.leaseId,
      });
    } catch (error) {
      try {
        ackScreenControlCommand({
          resourceId: input.resourceId,
          ownerId: input.ownerId,
          sessionId: input.sessionId,
          dotId: input.dotId,
          leaseId: input.leaseId,
          token: input.token,
          fencingEpoch: input.fencingEpoch,
          commandId: started.commandId,
          outcome: 'lost_ack',
          reason: 'dispatch_error',
          now: input.now,
        });
      } catch {
        /* Lease may already be fenced/revoked concurrently; receipt remains uncertain. */
      }
      throw error;
    }

    ackScreenControlCommand({
      resourceId: input.resourceId,
      ownerId: input.ownerId,
      sessionId: input.sessionId,
      dotId: input.dotId,
      leaseId: input.leaseId,
      token: input.token,
      fencingEpoch: input.fencingEpoch,
      commandId: started.commandId,
      outcome: 'completed',
      now: input.now,
    });
    return {
      commandId: started.commandId,
      fencingEpoch: started.fencingEpoch,
      result,
    };
  };

  return serial(input.resourceId, () =>
    input.lockDirectory
      ? withDeviceResourceLock(input.lockDirectory, input.resourceId, run)
      : run(),
  );
}
