import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { z } from 'zod';
import {
  getAgent,
  getAgentProfileForWorkspace,
  peekAgentProfileForWorkspace,
  getRegisteredGroup,
  getSessionChannelOwner,
  getUserById,
  listChannelMountsBySession,
  listImContextBindingsByAgent,
} from '../../db.js';
import { productModelConfiguration } from '../product-model.js';
import { resolveEffectiveAgentProfile } from '../../agent-profile-runtime.js';
import {
  openHostPrivateJson,
  sealHostPrivateJson,
} from '../../runtime-config.js';
import type { ApprovalDatabase } from '../approval-store.js';
import { DevicePathSchema } from '../device-protocol.js';
import { decodeHomeArchive, encodeHomeArchive } from './home-archive.js';
import { groupSessionOrigin } from '../../bot-groups/discussion-store.js';
import { getBotHandoffAssociationBySession } from '../../bot-groups/handoff-store.js';
import { getCollaborationChild } from '../collaboration/store.js';
import {
  getCloudPlacement,
  requireProductRuntime,
} from '../product-runtime-store.js';

let connection: ApprovalDatabase | null = null;
export function bindComputerHomeDatabase(db: ApprovalDatabase | null) {
  connection = db;
}
function db() {
  if (!connection) throw new Error('Computer Home storage unavailable');
  return connection;
}

export function createComputerHomeSchema(db: ApprovalDatabase) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS computer_homes (
      id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      dot_id TEXT NOT NULL, workspace_jid TEXT NOT NULL,
      session_id TEXT NOT NULL,
      request_id TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'active' CHECK(state IN ('active','revoked')),
      revision INTEGER NOT NULL DEFAULT 0 CHECK(revision>=0),
      created_at INTEGER NOT NULL, UNIQUE(owner_id,request_id)
    );
    CREATE TABLE IF NOT EXISTS computer_home_checkpoints (
      home_id TEXT NOT NULL REFERENCES computer_homes(id) ON DELETE CASCADE,
      revision INTEGER NOT NULL CHECK(revision>0), request_id TEXT NOT NULL,
      digest TEXT NOT NULL, sealed TEXT NOT NULL, created_at INTEGER NOT NULL,
      PRIMARY KEY(home_id,revision), UNIQUE(home_id,request_id)
    );
    CREATE TABLE IF NOT EXISTS computer_home_resources (
      home_id TEXT PRIMARY KEY REFERENCES computer_homes(id) ON DELETE CASCADE,
      epoch INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL DEFAULT 'idle' CHECK(state IN ('idle','held','revoked')),
      lease_hash TEXT, holder_pid INTEGER, holder_scope TEXT, pending_operation TEXT, volume_id TEXT, checkpoint_revision INTEGER,
      CHECK((state='held' AND lease_hash IS NOT NULL AND holder_pid IS NOT NULL) OR (state!='held' AND lease_hash IS NULL AND holder_pid IS NULL))
    );
    CREATE TRIGGER IF NOT EXISTS computer_home_session_delete_revoke
      AFTER DELETE ON agents
      BEGIN UPDATE computer_homes SET state='revoked' WHERE session_id=OLD.id AND state='active'; END;
    CREATE TRIGGER IF NOT EXISTS computer_home_resource_revoke
      AFTER UPDATE OF state ON computer_homes WHEN NEW.state='revoked'
      BEGIN UPDATE computer_home_resources SET state='revoked',epoch=epoch+1,lease_hash=NULL,holder_pid=NULL,holder_scope=NULL WHERE home_id=NEW.id AND state!='revoked'; END;
    CREATE TRIGGER IF NOT EXISTS computer_home_identity_immutable
      BEFORE UPDATE OF id,owner_id,dot_id,workspace_jid,session_id,request_id,created_at ON computer_homes
      BEGIN SELECT RAISE(ABORT,'Computer Home identity immutable'); END;
    CREATE TRIGGER IF NOT EXISTS computer_home_revocation_terminal
      BEFORE UPDATE OF state ON computer_homes WHEN OLD.state='revoked' AND NEW.state!='revoked'
      BEGIN SELECT RAISE(ABORT,'Computer Home revocation terminal'); END;
    CREATE TRIGGER IF NOT EXISTS computer_home_checkpoint_immutable
      BEFORE UPDATE ON computer_home_checkpoints
      BEGIN SELECT RAISE(ABORT,'Computer Home checkpoint immutable'); END;
    CREATE TABLE IF NOT EXISTS computer_home_executions (
      home_id TEXT PRIMARY KEY REFERENCES computer_homes(id) ON DELETE CASCADE,
      owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      dot_id TEXT NOT NULL,
      workspace_jid TEXT NOT NULL,
      session_id TEXT NOT NULL UNIQUE,
      request_id TEXT NOT NULL,
      config_fingerprint TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'active' CHECK(state IN ('active','revoked')),
      created_at INTEGER NOT NULL,
      UNIQUE(owner_id,request_id)
    );
    CREATE TRIGGER IF NOT EXISTS computer_home_execution_identity_immutable
      BEFORE UPDATE OF home_id,owner_id,dot_id,workspace_jid,session_id,request_id,config_fingerprint,created_at ON computer_home_executions
      BEGIN SELECT RAISE(ABORT,'Computer Home execution identity immutable'); END;
    CREATE TRIGGER IF NOT EXISTS computer_home_execution_revocation_terminal
      BEFORE UPDATE OF state ON computer_home_executions WHEN OLD.state='revoked' AND NEW.state!='revoked'
      BEGIN SELECT RAISE(ABORT,'Computer Home execution revocation terminal'); END;
    CREATE TRIGGER IF NOT EXISTS computer_home_execution_revoke
      AFTER UPDATE OF state ON computer_homes WHEN NEW.state='revoked'
      BEGIN UPDATE computer_home_executions SET state='revoked' WHERE home_id=NEW.id AND state!='revoked'; END;
    CREATE TABLE IF NOT EXISTS computer_home_stop_receipts (
      id TEXT PRIMARY KEY,
      home_id TEXT NOT NULL REFERENCES computer_homes(id) ON DELETE CASCADE,
      session_id TEXT NOT NULL,
      trigger TEXT NOT NULL CHECK(trigger IN ('apply_control','abort','stop_session','revoke','session_delete','shutdown','auth_timer','recover')),
      state TEXT NOT NULL CHECK(state IN ('stopped','uncertain')),
      operation_id TEXT,
      container_id TEXT,
      volume_id TEXT,
      daemon_id TEXT,
      reason TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_computer_home_stop_receipts_home ON computer_home_stop_receipts(home_id,created_at);
    CREATE TRIGGER IF NOT EXISTS computer_home_stop_receipt_immutable
      BEFORE UPDATE ON computer_home_stop_receipts
      BEGIN SELECT RAISE(ABORT,'Computer Home stop receipt immutable'); END;
  `);
}

type Home = {
  id: string;
  owner_id: string;
  dot_id: string;
  workspace_jid: string;
  session_id: string;
  state: 'active' | 'revoked';
  request_id: string;
  revision: number;
};
type Checkpoint = {
  revision: number;
  request_id: string;
  digest: string;
  sealed: string;
};
const idSchema = z.uuid();
const maxFiles = 64,
  maxBytes = 128 * 1024,
  maxRevisions = 16;
const digest = (value: string) =>
  createHash('sha256').update(value).digest('hex');

/** Internal caller supplies authenticated owner, not a model-selected identity.
 * This scope is deliberately limited to a private, owned container workspace. */
function currentScope(sessionId: string, ownerId: string, readOnly = false) {
  const runtime = requireProductRuntime(sessionId, ownerId);
  const group = getRegisteredGroup(runtime.workspace_jid);
  const agent = getAgent(sessionId);
  const validRuntime =
    (runtime.runtime_kind === 'pi-coding-agent' && runtime.state === 'ready') ||
    (runtime.runtime_kind === 'pi-durable' &&
      (runtime.state === 'ready' || runtime.state === 'provisioning'));
  if (
    !validRuntime ||
    runtime.goal_id ||
    groupSessionOrigin(sessionId) ||
    getCollaborationChild(sessionId) ||
    getBotHandoffAssociationBySession(sessionId) ||
    !agent ||
    (agent.source_kind && agent.source_kind !== 'manual') ||
    getSessionChannelOwner(runtime.group_folder, sessionId) ||
    listChannelMountsBySession(sessionId).length ||
    listImContextBindingsByAgent(sessionId).length ||
    !runtime.workspace_jid.startsWith('web:') ||
    getCloudPlacement(sessionId) ||
    !group ||
    group.created_by !== ownerId ||
    (group.executionMode || 'container') !== 'container'
  )
    throw new Error('Computer Home scope unavailable');
  const profile = resolveEffectiveAgentProfile(
    (readOnly ? peekAgentProfileForWorkspace : getAgentProfileForWorkspace)(
      group.folder,
      ownerId,
    ),
  );
  if (
    !profile ||
    profile.status !== 'active' ||
    profile.owner_user_id !== ownerId
  )
    throw new Error('Computer Home scope unavailable');
  return { workspace: runtime.workspace_jid, dot: profile.id };
}
function requireHome(
  sessionId: string,
  ownerId: string,
  homeId: string,
  readOnly = false,
) {
  idSchema.parse(homeId);
  const scope = currentScope(sessionId, ownerId, readOnly);
  const home = db()
    .prepare('SELECT * FROM computer_homes WHERE id=? AND owner_id=?')
    .get(homeId, ownerId) as Home | undefined;
  if (
    !home ||
    home.dot_id !== scope.dot ||
    home.workspace_jid !== scope.workspace ||
    home.session_id !== sessionId ||
    home.state !== 'active'
  )
    throw new Error('Computer Home unavailable');
  return home;
}

/** Only a confirmed owner action may call this; retrying the same request is
 * idempotent, and cannot change its server-derived Dot/workspace scope. */
export function createComputerHome(
  sessionId: string,
  ownerId: string,
  requestId: string,
  confirmed: boolean,
) {
  idSchema.parse(requestId);
  if (confirmed !== true)
    throw new Error('Computer Home confirmation required');
  const scope = currentScope(sessionId, ownerId);
  return db().transaction(() => {
    const live = currentScope(sessionId, ownerId);
    if (live.dot !== scope.dot || live.workspace !== scope.workspace)
      throw new Error('Computer Home scope changed');
    const prior = db()
      .prepare('SELECT * FROM computer_homes WHERE owner_id=? AND request_id=?')
      .get(ownerId, requestId) as Home | undefined;
    if (prior) {
      if (
        prior.dot_id !== scope.dot ||
        prior.workspace_jid !== scope.workspace ||
        prior.session_id !== sessionId ||
        prior.state !== 'active'
      )
        throw new Error('Computer Home request conflict');
      return { id: prior.id, revision: 0 };
    }
    const total = db()
      .prepare('SELECT COUNT(*) AS n FROM computer_homes WHERE owner_id=?')
      .get(ownerId) as { n: number };
    if (total.n >= 8) throw new Error('Computer Home count quota exceeded');
    const id = randomUUID();
    db()
      .prepare(
        'INSERT INTO computer_homes(id,owner_id,dot_id,workspace_jid,session_id,request_id,created_at) VALUES(?,?,?,?,?,?,?)',
      )
      .run(
        id,
        ownerId,
        scope.dot,
        scope.workspace,
        sessionId,
        requestId,
        Date.now(),
      );
    return { id, revision: 0 };
  })();
}

const revocationListeners = new Set<(homeId: string) => void>();
export function registerHomeRevocationListener(
  listener: (homeId: string) => void,
): () => void {
  revocationListeners.add(listener);
  return () => {
    revocationListeners.delete(listener);
  };
}
let homeStopHandler:
  | ((
      homeId: string,
      trigger: HomeStopTrigger,
    ) => Promise<{ state: string; [key: string]: unknown }>)
  | undefined;
export function registerHomeStopHandler(
  handler:
    | ((
        homeId: string,
        trigger: HomeStopTrigger,
      ) => Promise<{ state: string; [key: string]: unknown }>)
    | undefined,
): () => void {
  homeStopHandler = handler;
  return () => {
    if (homeStopHandler === handler) homeStopHandler = undefined;
  };
}
export function registeredHomeStopHandler() {
  return homeStopHandler;
}

/** An authenticated owner can revoke even after the original Session or Dot
 * is unavailable. This fences access without deleting retained data. */
export function revokeComputerHome(ownerId: string, homeId: string) {
  idSchema.parse(homeId);
  const result = db().transaction(() => {
    const owner = getUserById(ownerId);
    if (!owner || owner.status !== 'active' || owner.deleted_at)
      throw new Error('Computer Home unavailable');
    const home = db()
      .prepare('SELECT id FROM computer_homes WHERE id=? AND owner_id=?')
      .get(homeId, ownerId);
    if (!home) throw new Error('Computer Home unavailable');
    db()
      .prepare(
        "UPDATE computer_homes SET state='revoked' WHERE id=? AND owner_id=? AND state='active'",
      )
      .run(homeId, ownerId);
    return { id: homeId, state: 'revoked' as const };
  })();
  for (const listener of revocationListeners) {
    try {
      listener(homeId);
    } catch {
      /* Revocation remains committed even if an in-process listener fails. */
    }
  }
  return result;
}

type HomeExecutionRow = {
  home_id: string;
  owner_id: string;
  dot_id: string;
  workspace_jid: string;
  session_id: string;
  request_id: string;
  config_fingerprint: string;
  state: 'active' | 'revoked';
  created_at: number;
};
export type ComputerHomeExecutionContract = {
  homeId: string;
  sessionId: string;
  ownerId: string;
  dotId: string;
  workspaceJid: string;
  configFingerprint: string;
  state: 'active';
};
/** Explicit owner-confirmed execution contract binding a private container
 * durable Session to one active Computer Home, Dot and Workspace. */
export function authorizeComputerHomeExecution(
  ownerId: string,
  homeId: string,
  requestId: string,
  confirmed: boolean,
): ComputerHomeExecutionContract {
  idSchema.parse(homeId);
  idSchema.parse(requestId);
  if (confirmed !== true)
    throw new Error('Computer Home execution confirmation required');
  if (
    process.env.MINICLAW_EXPERIMENTAL_COMPUTER_HOME?.trim().toLowerCase() !==
    'true'
  )
    throw new Error('Computer Home execution is disabled');
  return db().transaction(() => {
    const owner = getUserById(ownerId);
    if (!owner || owner.status !== 'active' || owner.deleted_at)
      throw new Error('Computer Home unavailable');
    const home = db()
      .prepare('SELECT * FROM computer_homes WHERE id=? AND owner_id=?')
      .get(homeId, ownerId) as Home | undefined;
    if (!home || home.state !== 'active')
      throw new Error('Computer Home unavailable');
    const runtime = requireProductRuntime(home.session_id, ownerId);
    if (runtime.runtime_kind !== 'pi-durable' || runtime.state === 'blocked')
      throw new Error(
        'Computer Home execution requires an active durable Session',
      );
    const scope = currentScope(home.session_id, ownerId);
    if (
      home.dot_id !== scope.dot ||
      home.workspace_jid !== scope.workspace ||
      home.session_id !== runtime.session_id
    )
      throw new Error('Computer Home scope changed');
    const model = productModelConfiguration(
      runtime.workspace_jid,
      runtime.provider_id,
      { allowPrivateContainerHome: true },
    );
    if (model.fingerprint !== runtime.config_fingerprint)
      throw new Error('Computer Home runtime configuration changed');
    const prior = db()
      .prepare(
        'SELECT * FROM computer_home_executions WHERE owner_id=? AND request_id=?',
      )
      .get(ownerId, requestId) as HomeExecutionRow | undefined;
    if (prior) {
      if (
        prior.home_id !== home.id ||
        prior.dot_id !== scope.dot ||
        prior.workspace_jid !== scope.workspace ||
        prior.session_id !== home.session_id ||
        prior.config_fingerprint !== runtime.config_fingerprint ||
        prior.state !== 'active'
      )
        throw new Error('Computer Home execution conflict');
      return {
        homeId: prior.home_id,
        sessionId: prior.session_id,
        ownerId: prior.owner_id,
        dotId: prior.dot_id,
        workspaceJid: prior.workspace_jid,
        configFingerprint: prior.config_fingerprint,
        state: 'active' as const,
      };
    }
    const existing = db()
      .prepare(
        'SELECT * FROM computer_home_executions WHERE home_id=? OR session_id=?',
      )
      .get(home.id, home.session_id) as HomeExecutionRow | undefined;
    if (existing) throw new Error('Computer Home execution conflict');
    db()
      .prepare(
        'INSERT INTO computer_home_executions(home_id,owner_id,dot_id,workspace_jid,session_id,request_id,config_fingerprint,created_at) VALUES(?,?,?,?,?,?,?,?)',
      )
      .run(
        home.id,
        ownerId,
        scope.dot,
        scope.workspace,
        home.session_id,
        requestId,
        runtime.config_fingerprint,
        Date.now(),
      );
    return {
      homeId: home.id,
      sessionId: home.session_id,
      ownerId,
      dotId: scope.dot,
      workspaceJid: scope.workspace,
      configFingerprint: runtime.config_fingerprint,
      state: 'active' as const,
    };
  })();
}
export function assertComputerHomeExecution(
  sessionId: string,
  ownerId: string,
  workspaceJid: string,
  configFingerprint: string,
  readOnly = false,
): ComputerHomeExecutionContract {
  if (
    process.env.MINICLAW_EXPERIMENTAL_COMPUTER_HOME?.trim().toLowerCase() !==
    'true'
  )
    throw new Error('Computer Home execution is disabled');
  const row = db()
    .prepare('SELECT * FROM computer_home_executions WHERE session_id=?')
    .get(sessionId) as HomeExecutionRow | undefined;
  if (
    !row ||
    row.state !== 'active' ||
    row.owner_id !== ownerId ||
    row.workspace_jid !== workspaceJid ||
    row.config_fingerprint !== configFingerprint
  )
    throw new Error('Computer Home execution unavailable');
  const home = requireHome(sessionId, ownerId, row.home_id, readOnly);
  if (
    home.dot_id !== row.dot_id ||
    home.workspace_jid !== row.workspace_jid ||
    home.session_id !== sessionId
  )
    throw new Error('Computer Home execution conflict');
  return {
    homeId: row.home_id,
    sessionId: row.session_id,
    ownerId: row.owner_id,
    dotId: row.dot_id,
    workspaceJid: row.workspace_jid,
    configFingerprint: row.config_fingerprint,
    state: 'active',
  };
}
export function hasComputerHomeExecutionRecord(sessionId: string): boolean {
  const row = db()
    .prepare('SELECT 1 FROM computer_home_executions WHERE session_id=?')
    .get(sessionId);
  return Boolean(row);
}

/** Non-expiring exclusive fence. A lost holder is not automatically replaced:
 * the integration must verify that its writer has stopped before releasing it. */
export type ComputerHomeFence = {
  sessionId: string;
  ownerId: string;
  homeId: string;
  epoch: number;
  token: string;
};
type ResourceRow = {
  epoch: number;
  state: 'idle' | 'held' | 'revoked';
  lease_hash: string | null;
  holder_pid: number | null;
  holder_scope: string | null;
  pending_operation: string | null;
  volume_id: string | null;
  checkpoint_revision: number | null;
};
function resource(homeId: string): ResourceRow | undefined {
  return db()
    .prepare('SELECT * FROM computer_home_resources WHERE home_id=?')
    .get(homeId) as ResourceRow | undefined;
}
function localProcessScope(): string | null {
  try {
    if (process.platform !== 'linux') return null;
    return `${fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()}:${fs.readlinkSync('/proc/self/ns/pid')}`;
  } catch {
    return null;
  }
}
export function claimComputerHomeFence(
  sessionId: string,
  ownerId: string,
  homeId: string,
): ComputerHomeFence {
  return db().transaction(() => {
    requireHome(sessionId, ownerId, homeId);
    db()
      .prepare(
        'INSERT OR IGNORE INTO computer_home_resources(home_id) VALUES(?)',
      )
      .run(homeId);
    const current = resource(homeId);
    if (!current || current.state !== 'idle')
      throw new Error('Computer Home resource busy');
    const token = randomUUID() + randomUUID();
    const changed = db()
      .prepare(
        "UPDATE computer_home_resources SET state='held', epoch=epoch+1, lease_hash=?, holder_pid=?, holder_scope=? WHERE home_id=? AND state='idle' AND epoch=?",
      )
      .run(
        digest(token),
        process.pid,
        localProcessScope(),
        homeId,
        current.epoch,
      ).changes;
    if (changed !== 1) throw new Error('Computer Home fence conflict');
    return { sessionId, ownerId, homeId, epoch: current.epoch + 1, token };
  })();
}
export function assertComputerHomeFence(fence: ComputerHomeFence) {
  requireHome(fence.sessionId, fence.ownerId, fence.homeId);
  const current = resource(fence.homeId);
  if (
    !current ||
    current.state !== 'held' ||
    current.epoch !== fence.epoch ||
    (current.holder_scope !== null &&
      current.holder_scope !== localProcessScope()) ||
    current.holder_pid !== process.pid ||
    current.lease_hash !== digest(fence.token)
  )
    throw new Error('Computer Home fence unavailable');
  return { volumeId: current.volume_id, revision: current.checkpoint_revision };
}
/** Call only after verified quiescence, never on lost or uncertain stop. */
export function releaseComputerHomeFence(
  fence: ComputerHomeFence,
  verifyQuiescent?: (volumeId: string) => void,
) {
  return db().transaction(() => {
    const live = assertComputerHomeFence(fence);
    if (resource(fence.homeId)?.pending_operation)
      throw new Error('Computer Home operation uncertain');
    if (live.volumeId) {
      if (!verifyQuiescent)
        throw new Error('Computer Home stop verification required');
      verifyQuiescent(live.volumeId);
      assertComputerHomeFence(fence);
    }
    if (
      db()
        .prepare(
          "UPDATE computer_home_resources SET state='idle',lease_hash=NULL,holder_pid=NULL,holder_scope=NULL WHERE home_id=? AND state='held' AND epoch=? AND lease_hash=?",
        )
        .run(fence.homeId, fence.epoch, digest(fence.token)).changes !== 1
    )
      throw new Error('Computer Home fence unavailable');
  })();
}
/** Recover only after the original local process has exited and the Docker
 * integration proves all managed volumes detached. A live or PID-reused
 * process, uncertainty, and a changed epoch all fail closed. */
export function recoverComputerHomeFenceAfterStop(
  sessionId: string,
  ownerId: string,
  homeId: string,
  expectedEpoch: number,
  verifyStopped: (homeId: string, volumeId: string | null) => void,
): ComputerHomeFence {
  return db().transaction(() => {
    requireHome(sessionId, ownerId, homeId);
    const current = resource(homeId);
    if (
      !current ||
      current.state !== 'held' ||
      current.pending_operation !== null ||
      current.epoch !== expectedEpoch ||
      !Number.isSafeInteger(current.holder_pid) ||
      !current.holder_pid ||
      current.holder_pid < 1 ||
      !current.holder_scope ||
      current.holder_scope !== localProcessScope()
    )
      throw new Error('Computer Home recovery unavailable');
    try {
      process.kill(current.holder_pid, 0);
      throw new Error('Computer Home holder still active');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
    verifyStopped(homeId, current.volume_id);
    requireHome(sessionId, ownerId, homeId);
    const token = randomUUID() + randomUUID();
    if (
      db()
        .prepare(
          "UPDATE computer_home_resources SET epoch=epoch+1,lease_hash=?,holder_pid=?,holder_scope=? WHERE home_id=? AND state='held' AND epoch=? AND holder_pid=?",
        )
        .run(
          digest(token),
          process.pid,
          localProcessScope(),
          homeId,
          expectedEpoch,
          current.holder_pid,
        ).changes !== 1
    )
      throw new Error('Computer Home recovery conflict');
    return { sessionId, ownerId, homeId, epoch: expectedEpoch + 1, token };
  })();
}

/** Record before dispatching any Docker mutation. A crash with a pending
 * operation requires explicit reconciliation and cannot be stolen by recovery. */
export function beginComputerHomeOperation(fence: ComputerHomeFence): string {
  return db().transaction(() => {
    assertComputerHomeFence(fence);
    const operation = randomUUID();
    if (
      db()
        .prepare(
          "UPDATE computer_home_resources SET pending_operation=? WHERE home_id=? AND state='held' AND epoch=? AND lease_hash=? AND pending_operation IS NULL",
        )
        .run(operation, fence.homeId, fence.epoch, digest(fence.token))
        .changes !== 1
    )
      throw new Error('Computer Home operation uncertain');
    return operation;
  })();
}
/** Persist the server-selected writer target before dispatch. This is not a
 * grant to start a writer and an unbound/unknown operation cannot be cleared. */
export type ComputerHomeWriterOperation = {
  kind: 'writer-v1';
  operation: string;
  name: string;
  marker: string;
  context: string;
  daemonId: string;
  volumeId: string;
  containerId: string | null;
};
function validWriterOperation(
  value: unknown,
): value is ComputerHomeWriterOperation {
  if (!value || typeof value !== 'object') return false;
  const v = value as ComputerHomeWriterOperation;
  return (
    v.kind === 'writer-v1' &&
    z.uuid().safeParse(v.operation).success &&
    /^opendot-home-writer-[0-9a-f-]{36}$/.test(v.name) &&
    z.uuid().safeParse(v.marker).success &&
    /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(v.context) &&
    /^[A-Za-z0-9:_.-]{1,128}$/.test(v.daemonId) &&
    /^opendot-home-[0-9a-f-]{36}$/.test(v.volumeId) &&
    (v.containerId === null || /^[a-f0-9]{64}$/.test(v.containerId))
  );
}
export function beginComputerHomeWriterOperation(
  fence: ComputerHomeFence,
  target: Omit<
    ComputerHomeWriterOperation,
    'kind' | 'operation' | 'containerId'
  >,
): string {
  return db().transaction(() => {
    const live = assertComputerHomeFence(fence);
    const value: ComputerHomeWriterOperation = {
      kind: 'writer-v1',
      operation: randomUUID(),
      ...target,
      containerId: null,
    };
    if (!validWriterOperation(value) || live.volumeId !== value.volumeId)
      throw new Error('Invalid Home writer target');
    const encoded = JSON.stringify(value);
    if (
      db()
        .prepare(
          "UPDATE computer_home_resources SET pending_operation=? WHERE home_id=? AND state='held' AND epoch=? AND lease_hash=? AND pending_operation IS NULL",
        )
        .run(encoded, fence.homeId, fence.epoch, digest(fence.token))
        .changes !== 1
    )
      throw new Error('Computer Home operation uncertain');
    return encoded;
  })();
}
export function bindComputerHomeWriterContainer(
  fence: ComputerHomeFence,
  previous: string,
  containerId: string,
): string {
  return db().transaction(() => {
    assertComputerHomeFence(fence);
    let value: unknown;
    try {
      value = JSON.parse(previous);
    } catch {
      throw new Error('Invalid Home writer operation');
    }
    if (
      !validWriterOperation(value) ||
      value.containerId !== null ||
      !/^[a-f0-9]{64}$/.test(containerId)
    )
      throw new Error('Invalid Home writer container');
    const encoded = JSON.stringify({ ...value, containerId });
    if (
      db()
        .prepare(
          "UPDATE computer_home_resources SET pending_operation=? WHERE home_id=? AND state='held' AND epoch=? AND lease_hash=? AND pending_operation=?",
        )
        .run(encoded, fence.homeId, fence.epoch, digest(fence.token), previous)
        .changes !== 1
    )
      throw new Error('Computer Home operation uncertain');
    return encoded;
  })();
}
export function getComputerHomeSessionId(homeId: string): string | null {
  idSchema.parse(homeId);
  const row = db()
    .prepare('SELECT session_id FROM computer_homes WHERE id=?')
    .get(homeId) as { session_id: string } | undefined;
  return row?.session_id ?? null;
}
export function listComputerHomeIdsForSession(sessionId: string): string[] {
  return (
    db()
      .prepare('SELECT id FROM computer_homes WHERE session_id=?')
      .all(sessionId) as Array<{ id: string }>
  ).map((row) => row.id);
}
export function listPendingComputerHomeResources(): Array<{
  homeId: string;
  sessionId: string;
}> {
  return db()
    .prepare(
      `SELECT r.home_id AS homeId, h.session_id AS sessionId
       FROM computer_home_resources r
       JOIN computer_homes h ON h.id=r.home_id
       WHERE r.pending_operation IS NOT NULL`,
    )
    .all() as Array<{ homeId: string; sessionId: string }>;
}
export function hasPendingComputerHomeOperation(homeId: string): boolean {
  idSchema.parse(homeId);
  return resource(homeId)?.pending_operation != null;
}
export function readComputerHomeResourceState(homeId: string): {
  state: 'idle' | 'held' | 'revoked';
  pendingOperation: string | null;
  volumeId: string | null;
  checkpointRevision: number | null;
} | null {
  idSchema.parse(homeId);
  const row = resource(homeId);
  if (!row) return null;
  return {
    state: row.state,
    pendingOperation: row.pending_operation,
    volumeId: row.volume_id,
    checkpointRevision: row.checkpoint_revision,
  };
}
export function getComputerHomeRevision(
  sessionId: string,
  ownerId: string,
  homeId: string,
  readOnly = false,
): number {
  return requireHome(sessionId, ownerId, homeId, readOnly).revision;
}
export function readComputerHomeCheckpointRequestId(
  sessionId: string,
  ownerId: string,
  homeId: string,
  revision: number,
): string | null {
  requireHome(sessionId, ownerId, homeId);
  if (!Number.isSafeInteger(revision) || revision < 1) return null;
  const row = db()
    .prepare(
      'SELECT request_id FROM computer_home_checkpoints WHERE home_id=? AND revision=?',
    )
    .get(homeId, revision) as { request_id: string } | undefined;
  return row?.request_id ?? null;
}
export type HomeStopTrigger =
  | 'apply_control'
  | 'abort'
  | 'stop_session'
  | 'revoke'
  | 'session_delete'
  | 'shutdown'
  | 'auth_timer'
  | 'recover';
export type StoredHomeStopReceipt = {
  id: string;
  home_id: string;
  session_id: string;
  trigger: HomeStopTrigger;
  state: 'stopped' | 'uncertain';
  operation_id: string | null;
  container_id: string | null;
  volume_id: string | null;
  daemon_id: string | null;
  reason: string | null;
  created_at: number;
};
export function recordComputerHomeStopReceipt(receipt: {
  homeId: string;
  sessionId?: string;
  trigger: HomeStopTrigger;
  state: 'stopped' | 'uncertain';
  operationId?: string | null;
  containerId?: string | null;
  volumeId?: string | null;
  daemonId?: string | null;
  reason?: string | null;
}): StoredHomeStopReceipt {
  idSchema.parse(receipt.homeId);
  const sessionId =
    receipt.sessionId ?? getComputerHomeSessionId(receipt.homeId) ?? '';
  const row: StoredHomeStopReceipt = {
    id: randomUUID(),
    home_id: receipt.homeId,
    session_id: sessionId,
    trigger: receipt.trigger,
    state: receipt.state,
    operation_id: receipt.operationId ?? null,
    container_id: receipt.containerId ?? null,
    volume_id: receipt.volumeId ?? null,
    daemon_id: receipt.daemonId ?? null,
    reason: receipt.reason ?? null,
    created_at: Date.now(),
  };
  db()
    .prepare(
      `INSERT INTO computer_home_stop_receipts(id,home_id,session_id,trigger,state,operation_id,container_id,volume_id,daemon_id,reason,created_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      row.id,
      row.home_id,
      row.session_id,
      row.trigger,
      row.state,
      row.operation_id,
      row.container_id,
      row.volume_id,
      row.daemon_id,
      row.reason,
      row.created_at,
    );
  return row;
}
export function listComputerHomeStopReceipts(
  homeId: string,
): StoredHomeStopReceipt[] {
  idSchema.parse(homeId);
  return db()
    .prepare(
      'SELECT * FROM computer_home_stop_receipts WHERE home_id=? ORDER BY created_at ASC, id ASC',
    )
    .all(homeId) as StoredHomeStopReceipt[];
}
export function hasStoppedComputerHomeOperationReceipt(
  homeId: string,
  operationId: string,
  containerId: string,
): boolean {
  idSchema.parse(homeId);
  const row = db()
    .prepare(
      "SELECT 1 FROM computer_home_stop_receipts WHERE home_id=? AND operation_id=? AND container_id=? AND state='stopped' LIMIT 1",
    )
    .get(homeId, operationId, containerId);
  return Boolean(row);
}
/** Stop-only lookup survives revocation. It does not grant Home access or clear
 * pending work. The caller must verify daemon and immutable container labels. */
export function readPendingComputerHomeWriter(
  homeId: string,
): ComputerHomeWriterOperation | null {
  idSchema.parse(homeId);
  const current = resource(homeId);
  if (!current?.pending_operation) return null;
  let value: unknown;
  try {
    value = JSON.parse(current.pending_operation);
  } catch {
    throw new Error('Home writer outcome unknown');
  }
  if (!validWriterOperation(value) || value.volumeId !== current.volume_id)
    throw new Error('Home writer outcome unknown');
  return value;
}

export function finishComputerHomeOperation(
  fence: ComputerHomeFence,
  operation: string,
) {
  return db().transaction(() => {
    assertComputerHomeFence(fence);
    if (
      db()
        .prepare(
          "UPDATE computer_home_resources SET pending_operation=NULL WHERE home_id=? AND state='held' AND epoch=? AND lease_hash=? AND pending_operation=?",
        )
        .run(fence.homeId, fence.epoch, digest(fence.token), operation)
        .changes !== 1
    )
      throw new Error('Computer Home operation uncertain');
  })();
}

/** Publication is atomic and rechecks Product Session authority and fence. */
export function publishComputerHomeVolume(
  fence: ComputerHomeFence,
  expectedVolume: string | null,
  volumeId: string,
  revision: number,
) {
  if (
    !/^opendot-home-[0-9a-f-]{36}$/.test(volumeId) ||
    !Number.isSafeInteger(revision) ||
    revision < 0
  )
    throw new Error('Invalid Computer Home volume');
  return db().transaction(() => {
    const live = assertComputerHomeFence(fence);
    if (live.volumeId !== expectedVolume)
      throw new Error('Computer Home volume conflict');
    if (revision === 0) {
      const home = requireHome(fence.sessionId, fence.ownerId, fence.homeId);
      if (home.revision !== 0)
        throw new Error('Computer Home revision unavailable');
    } else {
      // Ensure the referenced checkpoint remains accessible under this Session.
      readComputerHomeCheckpoint(
        fence.sessionId,
        fence.ownerId,
        fence.homeId,
        revision,
      );
    }
    if (
      db()
        .prepare(
          "UPDATE computer_home_resources SET volume_id=?,checkpoint_revision=? WHERE home_id=? AND state='held' AND epoch=? AND lease_hash=? AND volume_id IS ?",
        )
        .run(
          volumeId,
          revision,
          fence.homeId,
          fence.epoch,
          digest(fence.token),
          expectedVolume,
        ).changes !== 1
    )
      throw new Error('Computer Home volume conflict');
    return { volumeId, revision };
  })();
}

export type HomeFile = { path: string; data: Buffer };
type StoredFile = { path: string; data: string; size: number; digest: string };
function normalize(files: readonly HomeFile[]): StoredFile[] {
  if (!Array.isArray(files) || files.length > maxFiles)
    throw new Error('Computer Home file limit exceeded');
  let total = 0;
  const seen = new Set<string>();
  const result = files
    .map((file) => {
      const name = DevicePathSchema.parse(file.path);
      if (
        name !== name.normalize('NFC') ||
        seen.has(name.toLowerCase()) ||
        !Buffer.isBuffer(file.data)
      )
        throw new Error('Invalid Computer Home file');
      seen.add(name.toLowerCase());
      total += file.data.length;
      if (total > maxBytes)
        throw new Error('Computer Home byte limit exceeded');
      const bytes = Buffer.from(file.data);
      return {
        path: name,
        data: bytes.toString('base64'),
        size: bytes.length,
        digest: createHash('sha256').update(bytes).digest('hex'),
      };
    })
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  // A file cannot also be a parent directory of another file.
  for (const file of result) {
    const parts = file.path.split('/');
    for (let i = 1; i < parts.length; i++)
      if (seen.has(parts.slice(0, i).join('/').toLowerCase()))
        throw new Error('Computer Home path conflict');
  }
  return result;
}
function scopeFor(ownerId: string, homeId: string, revision: number) {
  return {
    ownerId,
    recordId: `${homeId}:${revision}`,
    purpose: 'computer.home.checkpoint' as const,
  };
}

/** The adapter must supply a quiesced, verified set of regular file bytes; no
 * archive, path lookup, links or device nodes are interpreted by this store. */
export function checkpointComputerHome(
  sessionId: string,
  ownerId: string,
  homeId: string,
  expectedRevision: number,
  requestId: string,
  files: readonly HomeFile[],
) {
  idSchema.parse(requestId);
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0)
    throw new Error('Invalid Computer Home revision');
  requireHome(sessionId, ownerId, homeId);
  const entries = normalize(files);
  // Never commit a revision that this bounded restore format cannot encode.
  encodeHomeArchive(
    entries.map((file) => ({
      path: file.path,
      data: Buffer.from(file.data, 'base64'),
    })),
  );
  const payload = JSON.stringify({ version: 1, files: entries });
  const next = expectedRevision + 1;
  return db().transaction(() => {
    // A prior record is a key sentinel for every Home sharing this host key.
    // Authenticate it before sealing anything, including the first revision
    // of a different Home, so key loss or replacement cannot be hidden.
    const sentinel = db()
      .prepare(
        `SELECT c.*, h.owner_id FROM computer_home_checkpoints c
      JOIN computer_homes h ON h.id=c.home_id ORDER BY c.created_at, c.home_id, c.revision LIMIT 1`,
      )
      .get() as
      | (Checkpoint & { home_id: string; owner_id: string })
      | undefined;
    if (sentinel)
      openHostPrivateJson(
        scopeFor(sentinel.owner_id, sentinel.home_id, sentinel.revision),
        sentinel.sealed,
      );
    const sealed = sealHostPrivateJson(
      scopeFor(ownerId, homeId, next),
      JSON.parse(payload),
      { requireExistingHomeKey: !!sentinel },
    );
    // Detect key changes between sentinel verification and sealing.
    if (sentinel)
      openHostPrivateJson(
        scopeFor(sentinel.owner_id, sentinel.home_id, sentinel.revision),
        sentinel.sealed,
      );
    openHostPrivateJson(scopeFor(ownerId, homeId, next), sealed);
    const sealedDigest = digest(sealed);
    const home = requireHome(sessionId, ownerId, homeId);
    const prior = db()
      .prepare(
        'SELECT * FROM computer_home_checkpoints WHERE home_id=? AND request_id=?',
      )
      .get(homeId, requestId) as Checkpoint | undefined;
    if (prior) {
      if (
        prior.revision !== next ||
        digest(prior.sealed) !== prior.digest ||
        JSON.stringify(
          openHostPrivateJson(scopeFor(ownerId, homeId, next), prior.sealed),
        ) !== payload
      )
        throw new Error('Computer Home request conflict');
      return { revision: prior.revision, digest: prior.digest };
    }
    if (home.revision !== expectedRevision)
      throw new Error('Computer Home revision conflict');
    if (home.revision >= maxRevisions)
      throw new Error('Computer Home checkpoint quota exceeded');
    db()
      .prepare(
        'INSERT INTO computer_home_checkpoints(home_id,revision,request_id,digest,sealed,created_at) VALUES(?,?,?,?,?,?)',
      )
      .run(homeId, next, requestId, sealedDigest, sealed, Date.now());
    if (
      db()
        .prepare(
          'UPDATE computer_homes SET revision=? WHERE id=? AND revision=?',
        )
        .run(next, homeId, expectedRevision).changes !== 1
    )
      throw new Error('Computer Home revision conflict');
    return { revision: next, digest: sealedDigest };
  })();
}

/** Returns a verified revision; callers must materialize into a fresh, isolated
 * staging area and atomically publish only after every file is written. */
export function readComputerHomeCheckpoint(
  sessionId: string,
  ownerId: string,
  homeId: string,
  revision: number,
) {
  const home = requireHome(sessionId, ownerId, homeId);
  if (
    !Number.isSafeInteger(revision) ||
    revision < 1 ||
    revision > home.revision
  )
    throw new Error('Computer Home revision unavailable');
  const row = db()
    .prepare(
      'SELECT * FROM computer_home_checkpoints WHERE home_id=? AND revision=?',
    )
    .get(homeId, revision) as Checkpoint | undefined;
  if (!row) throw new Error('Computer Home revision unavailable');
  if (digest(row.sealed) !== row.digest)
    throw new Error('Computer Home digest mismatch');
  const value = openHostPrivateJson(
    scopeFor(ownerId, homeId, revision),
    row.sealed,
  );
  const schema = z
    .object({
      version: z.literal(1),
      files: z
        .array(
          z
            .object({
              path: DevicePathSchema,
              data: z.string(),
              size: z.number().int().nonnegative(),
              digest: z.string().regex(/^[a-f0-9]{64}$/),
            })
            .strict(),
        )
        .max(maxFiles),
    })
    .strict();
  const decoded = schema.parse(value);
  const files = decoded.files.map((file) => {
    const bytes = Buffer.from(file.data, 'base64');
    if (
      bytes.toString('base64') !== file.data ||
      bytes.length !== file.size ||
      createHash('sha256').update(bytes).digest('hex') !== file.digest
    )
      throw new Error('Computer Home file corrupt');
    return { path: file.path, data: bytes };
  });
  normalize(files);
  encodeHomeArchive(files);
  requireHome(sessionId, ownerId, homeId);
  return { revision, digest: row.digest, files };
}

/** Internal adapter boundary: the caller must hold a live exclusive resource
 * fence, cap the incoming stream before buffering, and quiesce the resource. */
export function checkpointComputerHomeArchive(
  sessionId: string,
  ownerId: string,
  homeId: string,
  expectedRevision: number,
  requestId: string,
  archive: Buffer,
) {
  requireHome(sessionId, ownerId, homeId);
  return checkpointComputerHome(
    sessionId,
    ownerId,
    homeId,
    expectedRevision,
    requestId,
    decodeHomeArchive(archive),
  );
}

/** Recheck the fence inside the same database transaction as publication of the checkpoint. */
export function checkpointFencedComputerHomeArchive(
  fence: ComputerHomeFence,
  expectedRevision: number,
  requestId: string,
  archive: Buffer,
) {
  return db().transaction(() => {
    assertComputerHomeFence(fence);
    return checkpointComputerHomeArchive(
      fence.sessionId,
      fence.ownerId,
      fence.homeId,
      expectedRevision,
      requestId,
      archive,
    );
  })();
}

/** The caller supplies the verified managed-image UID/GID, restores to a fresh
 * isolated target and publishes only after extraction and authority/fence recheck. */
export function readComputerHomeArchive(
  sessionId: string,
  ownerId: string,
  homeId: string,
  revision: number,
  ownership: { uid: number; gid: number },
) {
  const checkpoint = readComputerHomeCheckpoint(
    sessionId,
    ownerId,
    homeId,
    revision,
  );
  const archive = encodeHomeArchive(checkpoint.files, 'home', ownership);
  requireHome(sessionId, ownerId, homeId);
  return { revision: checkpoint.revision, digest: checkpoint.digest, archive };
}
