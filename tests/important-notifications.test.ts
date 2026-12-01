import { afterEach, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import {
  bindImportantNotificationDatabase,
  createImportantNotificationSchema,
  listImportantNotifications,
  markImportantNotificationSeen,
  setImportantNotificationMute,
} from '../src/personal-agent/results/notifications.js';
afterEach(() => bindImportantNotificationDatabase(null));
it('persists only terminal and approval events, deduplicates, rolls back, and honors owner-scoped mutes', () => {
  const db = new Database(':memory:');
  db.pragma('foreign_keys=ON');
  db.exec(`CREATE TABLE users(id TEXT PRIMARY KEY);
    CREATE TABLE registered_groups(jid TEXT,folder TEXT);
    CREATE TABLE workspace_agent_profiles(group_folder TEXT,agent_profile_id TEXT);
    CREATE TABLE personal_goals(id TEXT,owner_user_id TEXT,workspace_jid TEXT,status TEXT,updated_at TEXT,revision INTEGER);
    CREATE TABLE personal_goal_tasks(goal_id TEXT,task_id TEXT,linked_at TEXT);
    CREATE TABLE scheduled_tasks(id TEXT,created_by TEXT,chat_jid TEXT,group_folder TEXT,deleted_at TEXT);
    CREATE TABLE task_runs(id TEXT,task_id TEXT,status TEXT,updated_at TEXT);
    CREATE TABLE product_session_runtimes(session_id TEXT,owner_user_id TEXT,workspace_jid TEXT,group_folder TEXT,runtime_kind TEXT,state TEXT);
    CREATE TABLE product_approvals(id TEXT,owner_user_id TEXT,session_id TEXT,task_id TEXT,state TEXT,created_at TEXT,expires_at TEXT,goal_id TEXT);
    INSERT INTO users VALUES ('u'),('v');
    INSERT INTO registered_groups VALUES ('w','folder');
    INSERT INTO workspace_agent_profiles VALUES ('folder','dot');
    INSERT INTO personal_goals VALUES ('g','u','w','running','1',1);
    INSERT INTO personal_goal_tasks VALUES ('g','goal-task','1');
    INSERT INTO scheduled_tasks VALUES ('goal-task','u','w','folder',NULL),('task','u','w','folder',NULL);
    INSERT INTO task_runs VALUES ('run1','goal-task','running','1'),('run2','task','running','1');
    INSERT INTO product_session_runtimes VALUES ('s','u','w','folder','pi-durable','ready');`);
  createImportantNotificationSchema(db);
  bindImportantNotificationDatabase(db);
  db.exec("UPDATE task_runs SET status='success' WHERE id='run1'");
  expect(listImportantNotifications('u')).toHaveLength(0);
  expect(() =>
    db.transaction(() => {
      db.exec(
        "UPDATE personal_goals SET status='completed',updated_at='2' WHERE id='g'",
      );
      throw new Error('rollback');
    })(),
  ).toThrow('rollback');
  expect(listImportantNotifications('u')).toHaveLength(0);
  db.exec(
    "UPDATE personal_goals SET status='completed',updated_at='2' WHERE id='g'; UPDATE task_runs SET status='success',updated_at='3' WHERE id='run2'; INSERT INTO product_approvals VALUES ('a','u','s','goal-task','pending','4',NULL,'g');",
  );
  expect(listImportantNotifications('u').map((n) => n.id)).toEqual([
    'approval:a',
    'run:run2:success',
    'goal:g:completed:1',
  ]);
  expect(listImportantNotifications('v')).toEqual([]);
  db.exec(
    "UPDATE personal_goals SET status='running' WHERE id='g'; UPDATE personal_goals SET status='completed' WHERE id='g'",
  );
  expect(listImportantNotifications('u')).toHaveLength(3);
  expect(markImportantNotificationSeen('v', 'approval:a')).toBe(0);
  expect(markImportantNotificationSeen('u', 'approval:a')).toBe(1);
  expect(
    listImportantNotifications('u').find((n) => n.id === 'approval:a')?.seen_at,
  ).toBeTruthy();
  // Expiry is checked without reading or changing the approval itself.
  db.exec(
    "UPDATE product_approvals SET expires_at='2000-01-01T00:00:00.000Z' WHERE id='a'",
  );
  expect(
    listImportantNotifications('u').some((n) => n.id === 'approval:a'),
  ).toBe(false);
  expect(
    db.prepare("SELECT state FROM product_approvals WHERE id='a'").get(),
  ).toEqual({ state: 'pending' });
  db.exec("UPDATE product_approvals SET expires_at=NULL WHERE id='a'");
  setImportantNotificationMute('u', 'task', 'goal-task', true);
  expect(listImportantNotifications('u').map((n) => n.id)).toEqual([
    'run:run2:success',
  ]);
  setImportantNotificationMute('u', 'dot', 'dot', true);
  expect(listImportantNotifications('u')).toEqual([]);
  setImportantNotificationMute('u', 'task', 'goal-task', false);
  setImportantNotificationMute('u', 'dot', 'dot', false);
  expect(listImportantNotifications('u')).toHaveLength(3);
  db.exec(
    "UPDATE personal_goals SET status='running',revision=revision+1 WHERE id='g'; UPDATE personal_goals SET status='failed',revision=revision+1 WHERE id='g'",
  );
  const first = listImportantNotifications('u').find(
    (n) => n.kind === 'goal_failed',
  )!;
  markImportantNotificationSeen('u', first.id);
  db.exec(
    "UPDATE personal_goals SET status='running',revision=revision+1 WHERE id='g'; UPDATE personal_goals SET status='failed',revision=revision+1 WHERE id='g'",
  );
  const failures = listImportantNotifications('u').filter(
    (n) => n.kind === 'goal_failed',
  );
  expect(failures).toHaveLength(2);
  expect(failures[0].id).not.toBe(failures[1].id);
  expect(failures.filter((n) => n.seen_at === null)).toHaveLength(1);
  const add = db.prepare(
    'INSERT INTO important_notifications(id,owner_id,workspace_jid,kind,created_at,seen_at) VALUES (?,?,?,?,?,?)',
  );
  for (let i = 0; i < 250; i++)
    add.run(
      `hidden:${i}`,
      'u',
      'revoked',
      'task_failed',
      `9${String(i).padStart(4, '0')}`,
      null,
    );
  for (let i = 0; i < 220; i++)
    add.run(
      `seen:${i}`,
      'u',
      'w',
      'task_failed',
      `8${String(i).padStart(4, '0')}`,
      'seen',
    );
  add.run('visible-old-unread', 'u', 'w', 'task_failed', '0', null);
  const filtered = listImportantNotifications(
    'u',
    (event) => event.workspace_jid === 'w',
  );
  expect(filtered).toHaveLength(200);
  expect(filtered.some((n) => n.id === 'visible-old-unread')).toBe(true);
  expect(filtered.every((n) => n.workspace_jid === 'w')).toBe(true);
  db.close();
});
