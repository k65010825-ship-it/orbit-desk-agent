export interface Database {
  exec(sql: string): void;
  prepare(sql: string): {
    get(...args: unknown[]): unknown;
    all(...args: unknown[]): unknown[];
    run(...args: unknown[]): unknown;
  };
  transaction<T>(fn: () => T): () => T;
}
let database: Database | null = null;
export function bindCollaborationUiDatabase(value: Database | null) {
  database = value;
}
export function createCollaborationUiSchema(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS collaboration_read_cursors (
    owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    root_session_id TEXT NOT NULL REFERENCES collaboration_threads(thread_id) ON DELETE CASCADE,
    child_session_id TEXT NOT NULL REFERENCES collaboration_threads(thread_id) ON DELETE CASCADE,
    through_sequence INTEGER NOT NULL DEFAULT 0 CHECK(through_sequence >= 0),
    PRIMARY KEY(owner_user_id, root_session_id, child_session_id)
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS collaboration_helper_retention (
    child_session_id TEXT PRIMARY KEY REFERENCES collaboration_threads(thread_id),
    version INTEGER NOT NULL CHECK(version = 1),
    retention TEXT NOT NULL CHECK(retention IN ('default','kept','archived')),
    revision INTEGER NOT NULL CHECK(revision > 0)
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS collaboration_auto_archives (
    child_session_id TEXT PRIMARY KEY REFERENCES collaboration_helper_retention(child_session_id) ON DELETE CASCADE,
    retention_revision INTEGER NOT NULL CHECK(retention_revision > 0)
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS collaboration_child_policies (
    child_session_id TEXT PRIMARY KEY REFERENCES collaboration_threads(thread_id) ON DELETE CASCADE,
    version INTEGER NOT NULL CHECK(version = 1),
    purpose TEXT NOT NULL CHECK(purpose IN ('helper','persistent_thread')),
    retention_policy TEXT NOT NULL CHECK(retention_policy IN ('ephemeral','kept')),
    CHECK(NOT (purpose = 'persistent_thread' AND retention_policy = 'ephemeral'))
  )`);
  db.exec(`CREATE TRIGGER IF NOT EXISTS collaboration_child_policy_immutable
    BEFORE UPDATE ON collaboration_child_policies
    BEGIN SELECT RAISE(ABORT,'Child policy is immutable'); END`);
}
export function collaborationUiDb() {
  if (!database) throw new Error('Collaboration UI database unavailable');
  return database;
}

export function isCollaborationWorkspace(jid: string): boolean {
  // During startup and upgrade, fail closed for the reserved internal namespace.
  if (jid.startsWith('web:collaboration-')) return true;
  if (!database) return false;
  return !!database
    .prepare(
      'SELECT 1 FROM collaboration_threads WHERE workspace_jid=? AND depth=1 LIMIT 1',
    )
    .get(jid);
}
