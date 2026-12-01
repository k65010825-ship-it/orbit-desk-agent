import { createHash } from 'node:crypto';

/** Separate additive schema; the host migration must register this before use. */
export function createCollaborationBridgeSchema(db: {
  exec(sql: string): void;
}) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS collaboration_bridge_bindings (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK(kind IN ('group','goal')),
      owner_user_id TEXT NOT NULL REFERENCES users(id),
      root_session_id TEXT NOT NULL REFERENCES collaboration_threads(thread_id),
      child_session_id TEXT NOT NULL REFERENCES collaboration_threads(thread_id),
      target_id TEXT NOT NULL,
      target_member_id TEXT,
      target_profile_id TEXT,
      grant_id TEXT,
      goal_run_id TEXT,
      goal_session_id TEXT,
      goal_lease_owner TEXT,
      goal_lease_token INTEGER,
      epoch INTEGER NOT NULL CHECK(epoch >= 0),
      state TEXT NOT NULL CHECK(state IN ('active','revoked')),
      created_at TEXT NOT NULL,
      CHECK ((kind='group' AND target_member_id IS NOT NULL AND target_profile_id IS NOT NULL AND grant_id IS NOT NULL AND goal_run_id IS NULL AND goal_session_id IS NULL AND goal_lease_owner IS NULL AND goal_lease_token IS NULL)
        OR (kind='goal' AND target_member_id IS NULL AND target_profile_id IS NULL AND grant_id IS NULL AND goal_run_id IS NOT NULL AND goal_session_id IS NOT NULL AND goal_lease_owner IS NOT NULL AND goal_lease_token IS NOT NULL)),
      UNIQUE(id, owner_user_id)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS collaboration_bridge_active_unique
    ON collaboration_bridge_bindings(kind,root_session_id,child_session_id,target_id) WHERE state='active';
    CREATE TRIGGER IF NOT EXISTS collaboration_bridge_goal_tree_owner
    BEFORE INSERT ON collaboration_bridge_bindings WHEN NEW.kind='goal' AND NEW.state='active' AND EXISTS (
      SELECT 1 FROM collaboration_bridge_bindings b WHERE b.kind='goal' AND b.state='active'
      AND ((b.root_session_id=NEW.root_session_id AND (b.target_id!=NEW.target_id OR b.goal_run_id!=NEW.goal_run_id))
        OR (b.target_id=NEW.target_id AND b.root_session_id!=NEW.root_session_id)))
    BEGIN SELECT RAISE(ABORT,'Goal tree association conflict'); END;
    CREATE TABLE IF NOT EXISTS collaboration_goal_cancel_intents (
      request_id TEXT PRIMARY KEY,
      owner_user_id TEXT NOT NULL REFERENCES users(id),
      goal_id TEXT NOT NULL REFERENCES personal_goals(id),
      root_session_id TEXT NOT NULL REFERENCES collaboration_threads(thread_id),
      epoch INTEGER NOT NULL CHECK(epoch>=0),
      original_goal_revision INTEGER NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('pending','uncertain','stopped')),
      goal_stop_state TEXT NOT NULL DEFAULT 'pending' CHECK(goal_stop_state IN ('pending','uncertain','stopped')),
      stop_id TEXT,
      UNIQUE(goal_id,root_session_id,epoch)
    );
    CREATE TRIGGER IF NOT EXISTS collaboration_goal_cancel_identity_immutable
    BEFORE UPDATE OF request_id,owner_user_id,goal_id,root_session_id,epoch,original_goal_revision ON collaboration_goal_cancel_intents
    BEGIN SELECT RAISE(ABORT,'Goal cancellation intent is immutable'); END;
    CREATE TRIGGER IF NOT EXISTS collaboration_goal_cancel_no_reopen
    BEFORE UPDATE OF state ON collaboration_goal_cancel_intents WHEN OLD.state='stopped' AND NEW.state!='stopped'
    BEGIN SELECT RAISE(ABORT,'Stopped Goal cancellation cannot reopen'); END;
    CREATE TRIGGER IF NOT EXISTS collaboration_bridge_binding_immutable
    BEFORE UPDATE OF kind,owner_user_id,root_session_id,child_session_id,target_id,target_member_id,target_profile_id,grant_id,goal_run_id,goal_session_id,goal_lease_owner,goal_lease_token,epoch,created_at ON collaboration_bridge_bindings
    BEGIN SELECT RAISE(ABORT,'Bridge binding is immutable'); END;
    CREATE TRIGGER IF NOT EXISTS collaboration_bridge_binding_no_reactivate
    BEFORE UPDATE OF state ON collaboration_bridge_bindings WHEN OLD.state='revoked' AND NEW.state!='revoked'
    BEGIN SELECT RAISE(ABORT,'Bridge binding cannot be reactivated'); END;
  `);
}
interface Database {
  prepare(sql: string): {
    get(...args: unknown[]): unknown;
    all(...args: unknown[]): unknown[];
    run(...args: unknown[]): { changes: number };
  };
}
let boundDatabase: Database | null = null;
export function bindCollaborationBridgeDatabase(db: Database | null) {
  boundDatabase = db;
}
export function collaborationBridgeDatabase() {
  if (!boundDatabase) throw Error('Bridge database unavailable');
  return boundDatabase;
}
export type BridgeBinding = {
  id: string;
  kind: 'group' | 'goal';
  owner_user_id: string;
  root_session_id: string;
  child_session_id: string;
  target_id: string;
  target_member_id: string | null;
  target_profile_id: string | null;
  grant_id: string | null;
  goal_run_id: string | null;
  goal_session_id: string | null;
  goal_lease_owner: string | null;
  goal_lease_token: number | null;
  epoch: number;
  state: 'active' | 'revoked';
  created_at: string;
};
export function insertBridgeBinding(db: Database, b: BridgeBinding) {
  db.prepare(
    `INSERT INTO collaboration_bridge_bindings
    (id,kind,owner_user_id,root_session_id,child_session_id,target_id,target_member_id,target_profile_id,grant_id,goal_run_id,goal_session_id,goal_lease_owner,goal_lease_token,epoch,state,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    b.id,
    b.kind,
    b.owner_user_id,
    b.root_session_id,
    b.child_session_id,
    b.target_id,
    b.target_member_id,
    b.target_profile_id,
    b.grant_id,
    b.goal_run_id,
    b.goal_session_id,
    b.goal_lease_owner,
    b.goal_lease_token,
    b.epoch,
    b.state,
    b.created_at,
  );
}
export function readBridgeBinding(db: Database, id: string, ownerId: string) {
  return db
    .prepare(
      "SELECT * FROM collaboration_bridge_bindings WHERE id=? AND owner_user_id=? AND state='active'",
    )
    .get(id, ownerId) as BridgeBinding | undefined;
}
export function revokeBridgeBinding(db: Database, id: string, ownerId: string) {
  return (
    db
      .prepare(
        "UPDATE collaboration_bridge_bindings SET state='revoked' WHERE id=? AND owner_user_id=? AND state='active'",
      )
      .run(id, ownerId).changes === 1
  );
}

export function listBridgeBindingIds(
  db: Database,
  rootSessionId: string,
  ownerId: string,
) {
  return db
    .prepare(
      "SELECT id FROM collaboration_bridge_bindings WHERE root_session_id=? AND owner_user_id=? AND state='active' ORDER BY created_at,id",
    )
    .all(rootSessionId, ownerId) as Array<{ id: string }>;
}

/** Caller must already authorize the Goal owner and explicit cancellation. */
export function goalBridgeRoots(db: Database, goalId: string, ownerId: string) {
  return db
    .prepare(
      "SELECT DISTINCT root_session_id,epoch FROM collaboration_bridge_bindings WHERE kind='goal' AND target_id=? AND owner_user_id=? AND state='active' ORDER BY root_session_id,epoch",
    )
    .all(goalId, ownerId) as Array<{ root_session_id: string; epoch: number }>;
}
export function revokeGoalBridgeBindings(
  db: Database,
  goalId: string,
  ownerId: string,
) {
  return db
    .prepare(
      "UPDATE collaboration_bridge_bindings SET state='revoked' WHERE kind='goal' AND target_id=? AND owner_user_id=? AND state='active'",
    )
    .run(goalId, ownerId).changes;
}

export type GoalCancelIntent = {
  request_id: string;
  owner_user_id: string;
  goal_id: string;
  root_session_id: string;
  epoch: number;
  original_goal_revision: number;
  state: 'pending' | 'uncertain' | 'stopped';
  goal_stop_state: 'pending' | 'uncertain' | 'stopped';
  stop_id: string | null;
};
/** Called inside the existing Goal update transaction. */
export function reserveGoalCancelIntents(
  db: Database,
  goalId: string,
  ownerId: string,
  revision: number,
) {
  for (const root of goalBridgeRoots(db, goalId, ownerId)) {
    const digest = createHash('sha256')
      .update(JSON.stringify([goalId, root.root_session_id, root.epoch]))
      .digest('hex');
    db.prepare(
      "INSERT OR IGNORE INTO collaboration_goal_cancel_intents(request_id,owner_user_id,goal_id,root_session_id,epoch,original_goal_revision,state) VALUES (?,?,?,?,?,?,'pending')",
    ).run(
      'goal-cancel:' + digest,
      ownerId,
      goalId,
      root.root_session_id,
      root.epoch,
      revision,
    );
  }
}
export function goalCancelIntents(
  db: Database,
  goalId: string,
  ownerId: string,
) {
  return db
    .prepare(
      'SELECT * FROM collaboration_goal_cancel_intents WHERE goal_id=? AND owner_user_id=? ORDER BY root_session_id,epoch',
    )
    .all(goalId, ownerId) as GoalCancelIntent[];
}
export function updateGoalCancelIntent(
  db: Database,
  requestId: string,
  ownerId: string,
  state: 'uncertain' | 'stopped',
  stopId: string | null,
) {
  db.prepare(
    "UPDATE collaboration_goal_cancel_intents SET state=?,stop_id=COALESCE(stop_id,?) WHERE request_id=? AND owner_user_id=? AND state!='stopped'",
  ).run(state, stopId, requestId, ownerId);
}

export function updateGoalSessionStopState(
  db: Database,
  goalId: string,
  ownerId: string,
  state: 'uncertain' | 'stopped',
) {
  db.prepare(
    "UPDATE collaboration_goal_cancel_intents SET goal_stop_state=? WHERE goal_id=? AND owner_user_id=? AND goal_stop_state!='stopped'",
  ).run(state, goalId, ownerId);
}
