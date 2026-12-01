/** Additive host-owned collaboration metadata. No existing session is adopted. */
export function createCollaborationSchema(db: {
  exec(sql: string): void;
  prepare(sql: string): { all(): unknown[] };
}) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS collaboration_threads (
      thread_id TEXT PRIMARY KEY REFERENCES product_session_runtimes(session_id) ON DELETE CASCADE,
      root_session_id TEXT NOT NULL REFERENCES product_session_runtimes(session_id),
      parent_session_id TEXT REFERENCES product_session_runtimes(session_id),
      owner_user_id TEXT NOT NULL REFERENCES users(id),
      workspace_jid TEXT NOT NULL REFERENCES registered_groups(jid),
      profile_id TEXT NOT NULL REFERENCES agent_profiles(id),
      depth INTEGER NOT NULL CHECK(depth IN (0,1)),
      status TEXT NOT NULL CHECK(status IN ('provisioning','ready','running','waiting','stopping','completed','failed','cancelled')),
      revision INTEGER NOT NULL DEFAULT 1 CHECK(revision > 0),
      created_at TEXT NOT NULL,
      completed_at TEXT,
      CHECK((depth=0 AND parent_session_id IS NULL AND root_session_id=thread_id) OR
            (depth=1 AND parent_session_id=root_session_id AND thread_id!=root_session_id))
    );
    CREATE TABLE IF NOT EXISTS collaboration_tree_controls (
      root_session_id TEXT PRIMARY KEY REFERENCES collaboration_threads(thread_id) ON DELETE CASCADE,
      epoch INTEGER NOT NULL DEFAULT 0 CHECK(epoch>=0),
      revision INTEGER NOT NULL DEFAULT 1 CHECK(revision>0),
      state TEXT NOT NULL CHECK(state IN ('active','stopping','stopped'))
    );
    CREATE TABLE IF NOT EXISTS collaboration_helper_retention (
      child_session_id TEXT PRIMARY KEY REFERENCES collaboration_threads(thread_id),
      version INTEGER NOT NULL CHECK(version = 1),
      retention TEXT NOT NULL CHECK(retention IN ('default','kept','archived')),
      revision INTEGER NOT NULL CHECK(revision > 0)
    );
    CREATE TABLE IF NOT EXISTS collaboration_budgets (
      root_session_id TEXT PRIMARY KEY REFERENCES collaboration_threads(thread_id) ON DELETE CASCADE,
      max_children INTEGER NOT NULL DEFAULT 3 CHECK(max_children BETWEEN 0 AND 3),
      max_live INTEGER NOT NULL DEFAULT 3 CHECK(max_live BETWEEN 0 AND 3),
      children_reserved INTEGER NOT NULL DEFAULT 0 CHECK(children_reserved>=0 AND children_reserved<=max_children),
      live_reserved INTEGER NOT NULL DEFAULT 0 CHECK(live_reserved>=0 AND live_reserved<=max_live),
      revision INTEGER NOT NULL DEFAULT 1 CHECK(revision>0)
    );
    CREATE TABLE IF NOT EXISTS collaboration_usage_limits (
      thread_id TEXT NOT NULL REFERENCES collaboration_threads(thread_id) ON DELETE CASCADE,
      metric TEXT NOT NULL CHECK(metric IN ('messages','model_calls','tool_calls','elapsed_ms')),
      ceiling INTEGER NOT NULL CHECK(ceiling >= 0),
      used INTEGER NOT NULL DEFAULT 0 CHECK(used >= 0 AND used <= ceiling),
      PRIMARY KEY(thread_id,metric)
    );
    CREATE TABLE IF NOT EXISTS collaboration_usage_charges (
      root_session_id TEXT NOT NULL REFERENCES collaboration_threads(thread_id),
      request_id TEXT NOT NULL,
      thread_id TEXT NOT NULL REFERENCES collaboration_threads(thread_id),
      metric TEXT NOT NULL CHECK(metric IN ('messages','model_calls','tool_calls','elapsed_ms')),
      amount INTEGER NOT NULL CHECK(amount > 0),
      created_at TEXT NOT NULL,
      PRIMARY KEY(root_session_id,request_id)
    );
    CREATE TABLE IF NOT EXISTS collaboration_usage_cancellations (
      root_session_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      reason TEXT NOT NULL CHECK(reason='not_dispatched'),
      created_at TEXT NOT NULL,
      PRIMARY KEY(root_session_id,request_id),
      FOREIGN KEY(root_session_id,request_id) REFERENCES collaboration_usage_charges(root_session_id,request_id)
    );
    CREATE TRIGGER IF NOT EXISTS collaboration_usage_cancel_immutable
      BEFORE UPDATE ON collaboration_usage_cancellations BEGIN SELECT RAISE(ABORT,'Usage cancellation is immutable'); END;
    CREATE TRIGGER IF NOT EXISTS collaboration_usage_charge_immutable
      BEFORE UPDATE ON collaboration_usage_charges
      BEGIN SELECT RAISE(ABORT,'Usage charge is immutable'); END;
    CREATE TABLE IF NOT EXISTS collaboration_spawns (
      id TEXT PRIMARY KEY,
      parent_thread_id TEXT NOT NULL REFERENCES collaboration_threads(thread_id),
      child_thread_id TEXT UNIQUE REFERENCES collaboration_threads(thread_id),
      source_input_id TEXT NOT NULL REFERENCES product_session_inputs(id),
      source_native_tool_task_id TEXT NOT NULL,
      source_generation_task_id TEXT NOT NULL,
      source_call_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      request_digest TEXT NOT NULL,
      context_mode TEXT NOT NULL CHECK(context_mode IN ('none','summary','last_n')),
      context_digest TEXT NOT NULL,
      grant_digest TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('reserved','provisioned','submitted','uncertain','failed')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(parent_thread_id,request_id)
    );
    CREATE TABLE IF NOT EXISTS collaboration_spawn_payloads (
      spawn_id TEXT PRIMARY KEY REFERENCES collaboration_spawns(id) ON DELETE CASCADE,
      child_session_id TEXT NOT NULL UNIQUE,
      child_workspace_jid TEXT NOT NULL UNIQUE,
      epoch INTEGER NOT NULL CHECK(epoch>=0),
      child_profile_id TEXT REFERENCES agent_profiles(id),
      task TEXT NOT NULL CHECK(length(task) BETWEEN 1 AND 8192),
      context_json TEXT NOT NULL,
      context_digest TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS collaboration_final_reservations (
      input_id TEXT PRIMARY KEY REFERENCES product_session_inputs(id),
      root_session_id TEXT NOT NULL REFERENCES collaboration_threads(thread_id),
      child_session_id TEXT NOT NULL REFERENCES collaboration_threads(thread_id),
      state TEXT NOT NULL CHECK(state IN ('reserved','redeemed','released'))
    );
    CREATE TRIGGER IF NOT EXISTS collaboration_final_reservation_identity_immutable
      BEFORE UPDATE OF input_id,root_session_id,child_session_id ON collaboration_final_reservations
      BEGIN SELECT RAISE(ABORT,'Final reservation identity is immutable'); END;
    CREATE TABLE IF NOT EXISTS collaboration_user_followups (
      id TEXT PRIMARY KEY,
      root_session_id TEXT NOT NULL REFERENCES collaboration_threads(thread_id),
      child_session_id TEXT NOT NULL REFERENCES collaboration_threads(thread_id),
      owner_user_id TEXT NOT NULL REFERENCES users(id),
      request_id TEXT NOT NULL,
      native_request_id TEXT NOT NULL UNIQUE,
      content TEXT NOT NULL,
      digest TEXT NOT NULL,
      epoch INTEGER NOT NULL,
      batch_json TEXT,
      state TEXT NOT NULL CHECK(state IN ('queued','uncertain','submitted','completed','cancelled')),
      created_at TEXT NOT NULL,
      UNIQUE(root_session_id,request_id)
    );
    CREATE TRIGGER IF NOT EXISTS collaboration_user_followup_identity_immutable
      BEFORE UPDATE OF id,root_session_id,child_session_id,owner_user_id,request_id,native_request_id,content,digest,epoch,created_at ON collaboration_user_followups
      BEGIN SELECT RAISE(ABORT,'User followup identity is immutable'); END;
    CREATE TRIGGER IF NOT EXISTS collaboration_user_followup_batch_immutable
      BEFORE UPDATE OF batch_json ON collaboration_user_followups
      WHEN OLD.batch_json IS NOT NULL AND NEW.batch_json IS NOT OLD.batch_json
      BEGIN SELECT RAISE(ABORT,'User followup batch is immutable'); END;
    CREATE TABLE IF NOT EXISTS collaboration_stop_requests (
      id TEXT PRIMARY KEY,
      root_session_id TEXT NOT NULL REFERENCES collaboration_threads(thread_id),
      child_session_id TEXT REFERENCES collaboration_threads(thread_id),
      owner_user_id TEXT NOT NULL REFERENCES users(id),
      request_id TEXT NOT NULL,
      request_digest TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('fenced','stopped','uncertain')),
      created_at TEXT NOT NULL,
      UNIQUE(root_session_id,request_id)
    );
    CREATE TRIGGER IF NOT EXISTS collaboration_stop_identity_immutable
      BEFORE UPDATE OF id,root_session_id,child_session_id,owner_user_id,request_id,request_digest,created_at ON collaboration_stop_requests
      BEGIN SELECT RAISE(ABORT,'Stop identity is immutable'); END;
    CREATE TABLE IF NOT EXISTS collaboration_child_turns (
      input_id TEXT PRIMARY KEY REFERENCES product_session_inputs(id),
      child_session_id TEXT NOT NULL REFERENCES collaboration_threads(thread_id),
      root_session_id TEXT NOT NULL REFERENCES collaboration_threads(thread_id),
      request_id TEXT NOT NULL,
      epoch INTEGER NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('active','completed','failed','cancelled')),
      created_at TEXT NOT NULL,
      UNIQUE(child_session_id,request_id)
    );
    CREATE TRIGGER IF NOT EXISTS collaboration_child_turn_identity_immutable
      BEFORE UPDATE OF input_id,child_session_id,root_session_id,request_id,epoch,created_at ON collaboration_child_turns
      BEGIN SELECT RAISE(ABORT,'Child turn identity is immutable'); END;
    CREATE TABLE IF NOT EXISTS collaboration_model_budgets (
      thread_id TEXT PRIMARY KEY REFERENCES collaboration_threads(thread_id) ON DELETE CASCADE,
      root_session_id TEXT NOT NULL REFERENCES collaboration_threads(thread_id) ON DELETE CASCADE,
      max_requests INTEGER NOT NULL CHECK(max_requests > 0),
      requests_used INTEGER NOT NULL DEFAULT 0 CHECK(requests_used >= 0 AND requests_used <= max_requests)
    );
    CREATE TRIGGER IF NOT EXISTS collaboration_spawn_payload_immutable
      BEFORE UPDATE ON collaboration_spawn_payloads
      BEGIN SELECT RAISE(ABORT,'Spawn payload is immutable'); END;
    CREATE TRIGGER IF NOT EXISTS collaboration_thread_identity_immutable
      BEFORE UPDATE OF thread_id,root_session_id,parent_session_id,owner_user_id,workspace_jid,profile_id,depth,created_at ON collaboration_threads
      BEGIN SELECT RAISE(ABORT,'Thread identity is immutable'); END;
    CREATE TRIGGER IF NOT EXISTS collaboration_spawn_identity_immutable
      BEFORE UPDATE OF id,parent_thread_id,source_input_id,source_native_tool_task_id,source_generation_task_id,source_call_id,request_id,request_digest,context_mode,context_digest,grant_digest,created_at ON collaboration_spawns
      BEGIN SELECT RAISE(ABORT,'Spawn intent is immutable'); END;
    CREATE TRIGGER IF NOT EXISTS collaboration_spawn_child_immutable
      BEFORE UPDATE OF child_thread_id ON collaboration_spawns WHEN OLD.child_thread_id IS NOT NULL AND NEW.child_thread_id IS NOT OLD.child_thread_id
      BEGIN SELECT RAISE(ABORT,'Spawn child is immutable'); END;
    CREATE TABLE IF NOT EXISTS collaboration_spawn_policies (
      spawn_id TEXT PRIMARY KEY REFERENCES collaboration_spawns(id) ON DELETE CASCADE,
      version INTEGER NOT NULL CHECK(version = 1),
      purpose TEXT NOT NULL CHECK(purpose IN ('helper','persistent_thread')),
      retention_policy TEXT NOT NULL CHECK(retention_policy IN ('ephemeral','kept')),
      CHECK(NOT (purpose = 'persistent_thread' AND retention_policy = 'ephemeral'))
    );
    CREATE TRIGGER IF NOT EXISTS collaboration_spawn_policy_immutable
      BEFORE UPDATE ON collaboration_spawn_policies
      BEGIN SELECT RAISE(ABORT,'Spawn policy is immutable'); END;
    CREATE TABLE IF NOT EXISTS collaboration_child_policies (
      child_session_id TEXT PRIMARY KEY REFERENCES collaboration_threads(thread_id) ON DELETE CASCADE,
      version INTEGER NOT NULL CHECK(version = 1),
      purpose TEXT NOT NULL CHECK(purpose IN ('helper','persistent_thread')),
      retention_policy TEXT NOT NULL CHECK(retention_policy IN ('ephemeral','kept')),
      CHECK(NOT (purpose = 'persistent_thread' AND retention_policy = 'ephemeral'))
    );
    CREATE TRIGGER IF NOT EXISTS collaboration_child_policy_immutable
      BEFORE UPDATE ON collaboration_child_policies
      BEGIN SELECT RAISE(ABORT,'Child policy is immutable'); END;
  `);
  const columns = db
    .prepare('PRAGMA table_info(collaboration_spawn_payloads)')
    .all() as { name: string }[];
  if (!columns.some((column) => column.name === 'epoch'))
    db.exec(
      'ALTER TABLE collaboration_spawn_payloads ADD COLUMN epoch INTEGER NOT NULL DEFAULT 0 CHECK(epoch>=0)',
    );
  if (!columns.some((column) => column.name === 'child_profile_id'))
    db.exec(
      'ALTER TABLE collaboration_spawn_payloads ADD COLUMN child_profile_id TEXT REFERENCES agent_profiles(id)',
    );
}
