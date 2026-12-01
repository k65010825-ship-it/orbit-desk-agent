/** Durable inbox entries come only from committed task, Goal and approval state. */
interface Database {
  exec(sql: string): void;
  prepare(sql: string): {
    run(...args: unknown[]): { changes: number };
    all(...args: unknown[]): unknown[];
    get(...args: unknown[]): unknown;
  };
}
let connection: Database | null = null;
export function bindImportantNotificationDatabase(db: Database | null) {
  connection = db;
}
function db() {
  if (!connection) throw new Error('Notification storage unavailable');
  return connection;
}
export type ImportantNotification = {
  id: string;
  owner_id: string;
  workspace_jid: string;
  task_id: string | null;
  dot_id: string | null;
  kind: string;
  created_at: string;
  seen_at: string | null;
  source_goal_id: string | null;
  source_session_id: string | null;
};
export function createImportantNotificationSchema(db: Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS important_notifications (
      id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      workspace_jid TEXT NOT NULL, task_id TEXT, dot_id TEXT, kind TEXT NOT NULL,
      created_at TEXT NOT NULL, seen_at TEXT
    );
    CREATE INDEX IF NOT EXISTS important_notifications_owner ON important_notifications(owner_id,created_at DESC);
    CREATE TABLE IF NOT EXISTS important_notification_mutes (
      owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      scope_kind TEXT NOT NULL CHECK(scope_kind IN ('task','dot')), scope_id TEXT NOT NULL,
      created_at TEXT NOT NULL, PRIMARY KEY(owner_id,scope_kind,scope_id)
    );
    DROP TRIGGER IF EXISTS important_goal_terminal;
    CREATE TRIGGER important_goal_terminal AFTER UPDATE OF status ON personal_goals
    WHEN NEW.status IN ('completed','failed') AND OLD.status != NEW.status
    BEGIN
      INSERT OR IGNORE INTO important_notifications(id,owner_id,workspace_jid,task_id,dot_id,kind,created_at)
      SELECT 'goal:'||NEW.id||':'||NEW.status||':'||NEW.revision, NEW.owner_user_id, NEW.workspace_jid,
        (SELECT task_id FROM personal_goal_tasks WHERE goal_id=NEW.id ORDER BY linked_at LIMIT 1),
        (SELECT p.agent_profile_id FROM registered_groups g JOIN workspace_agent_profiles p ON p.group_folder=g.folder WHERE g.jid=NEW.workspace_jid),
        'goal_'||NEW.status, NEW.updated_at;
    END;
    CREATE TRIGGER IF NOT EXISTS important_task_terminal AFTER UPDATE OF status ON task_runs
    WHEN NEW.status IN ('success','failed') AND OLD.status != NEW.status
    BEGIN
      INSERT OR IGNORE INTO important_notifications(id,owner_id,workspace_jid,task_id,dot_id,kind,created_at)
      SELECT 'run:'||NEW.id||':'||NEW.status, t.created_by, t.chat_jid, t.id, p.agent_profile_id,
        'task_'||NEW.status, NEW.updated_at FROM scheduled_tasks t
        LEFT JOIN workspace_agent_profiles p ON p.group_folder=t.group_folder
        WHERE t.id=NEW.task_id AND t.created_by IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM personal_goal_tasks WHERE task_id=t.id);
    END;
    CREATE TRIGGER IF NOT EXISTS important_approval_pending AFTER INSERT ON product_approvals
    WHEN NEW.state='pending'
    BEGIN
      INSERT OR IGNORE INTO important_notifications(id,owner_id,workspace_jid,task_id,dot_id,kind,created_at)
      SELECT 'approval:'||NEW.id, NEW.owner_user_id, r.workspace_jid, NEW.task_id, p.agent_profile_id,
        'approval_pending', NEW.created_at FROM product_session_runtimes r
        LEFT JOIN workspace_agent_profiles p ON p.group_folder=r.group_folder
        WHERE r.session_id=NEW.session_id AND r.owner_user_id=NEW.owner_user_id;
    END;
  `);
}
export function listImportantNotifications(
  owner: string,
  canSee: (event: ImportantNotification) => boolean = () => true,
): ImportantNotification[] {
  const statement = db().prepare(`SELECT n.*,
    CASE WHEN n.kind LIKE 'goal_%' THEN g.id ELSE a.goal_id END AS source_goal_id,
    CASE WHEN n.kind='approval_pending' THEN a.session_id ELSE NULL END AS source_session_id
    FROM important_notifications n
    LEFT JOIN product_approvals a ON n.id='approval:'||a.id AND a.owner_user_id=n.owner_id
    LEFT JOIN personal_goals g ON n.kind LIKE 'goal_%' AND n.id LIKE 'goal:'||g.id||':%' AND g.owner_user_id=n.owner_id
    WHERE n.owner_id=?
    AND (n.kind != 'approval_pending' OR (a.state='pending'
      AND (a.expires_at IS NULL OR julianday(a.expires_at)>julianday('now'))
      AND EXISTS (SELECT 1 FROM product_session_runtimes r WHERE r.session_id=a.session_id
        AND r.owner_user_id=n.owner_id AND r.workspace_jid=n.workspace_jid
        AND r.runtime_kind='pi-durable' AND r.state!='blocked')))
    AND NOT EXISTS (SELECT 1 FROM important_notification_mutes m WHERE m.owner_id=n.owner_id AND
      ((m.scope_kind='task' AND m.scope_id=n.task_id AND (n.kind NOT LIKE 'goal_%' OR EXISTS (
        SELECT 1 FROM scheduled_tasks t WHERE t.id=n.task_id AND t.deleted_at IS NULL
          AND t.created_by=n.owner_id AND t.chat_jid=n.workspace_jid)))
       OR (m.scope_kind='dot' AND m.scope_id=n.dot_id)))
    ORDER BY n.seen_at IS NOT NULL, n.created_at DESC, n.id DESC LIMIT 200 OFFSET ?`);
  const visible: ImportantNotification[] = [];
  for (let offset = 0; visible.length < 200; offset += 200) {
    const page = statement.all(owner, offset) as ImportantNotification[];
    for (const item of page)
      if (canSee(item)) {
        visible.push(item);
        if (visible.length === 200) break;
      }
    if (page.length < 200) break;
  }
  return visible;
}
export function markImportantNotificationSeen(owner: string, id: string) {
  return db()
    .prepare(
      'UPDATE important_notifications SET seen_at=COALESCE(seen_at,?) WHERE owner_id=? AND id=?',
    )
    .run(new Date().toISOString(), owner, id).changes;
}
export function setImportantNotificationMute(
  owner: string,
  kind: 'task' | 'dot',
  id: string,
  muted: boolean,
) {
  if (muted)
    db()
      .prepare(
        'INSERT OR IGNORE INTO important_notification_mutes(owner_id,scope_kind,scope_id,created_at) VALUES(?,?,?,?)',
      )
      .run(owner, kind, id, new Date().toISOString());
  else
    db()
      .prepare(
        'DELETE FROM important_notification_mutes WHERE owner_id=? AND scope_kind=? AND scope_id=?',
      )
      .run(owner, kind, id);
}

export function listImportantNotificationMutes(
  owner: string,
): Array<{ scope_kind: 'task' | 'dot'; scope_id: string }> {
  return db()
    .prepare(
      'SELECT scope_kind,scope_id FROM important_notification_mutes WHERE owner_id=?',
    )
    .all(owner) as Array<{ scope_kind: 'task' | 'dot'; scope_id: string }>;
}
