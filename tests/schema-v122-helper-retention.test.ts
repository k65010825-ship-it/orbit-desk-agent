import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, expect, test, vi } from 'vitest';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'helper-v122-'));
vi.mock('../src/config.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  DATA_DIR: root,
  STORE_DIR: path.join(root, 'db'),
  GROUPS_DIR: path.join(root, 'groups'),
}));
vi.mock('../src/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
const db = await import('../src/db.js');
afterAll(() => {
  db.closeDatabase();
  fs.rmSync(root, { recursive: true, force: true });
});
test('v121 upgrade preserves owner retention and backs up before adding automatic archive identity', () => {
  db.initDatabase();
  const now = new Date().toISOString();
  db.createUser({
    id: 'owner',
    username: 'owner',
    display_name: 'owner',
    password_hash: 'fixture',
    role: 'admin',
    status: 'active',
    must_change_password: false,
    created_at: now,
    updated_at: now,
  });
  db.setRegisteredGroup('web:owner', {
    name: 'Owner',
    folder: 'owner',
    created_by: 'owner',
    executionMode: 'host',
    added_at: now,
  });
  const profile = db.getOrCreateDefaultAgentProfile('owner');
  for (const id of ['root', 'child'])
    db.createAgent({
      id,
      chat_jid: 'web:owner',
      group_folder: 'owner',
      name: id,
      prompt: '',
      kind: 'conversation',
      status: 'idle',
      created_by: 'owner',
      created_at: now,
      completed_at: null,
      result_summary: null,
      last_im_jid: null,
      spawned_from_jid: null,
    });
  db.closeDatabase();
  const filename = path.join(root, 'db/messages.db');
  const old = new Database(filename);
  old.pragma('foreign_keys=ON');
  old
    .prepare(
      'INSERT INTO collaboration_threads(thread_id,root_session_id,parent_session_id,owner_user_id,workspace_jid,profile_id,depth,status,created_at) VALUES (?,?,?,?,?,?,?,?,?)',
    )
    .run(
      'root',
      'root',
      null,
      'owner',
      'web:owner',
      profile.id,
      0,
      'running',
      now,
    );
  old
    .prepare(
      'INSERT INTO collaboration_threads(thread_id,root_session_id,parent_session_id,owner_user_id,workspace_jid,profile_id,depth,status,created_at) VALUES (?,?,?,?,?,?,?,?,?)',
    )
    .run(
      'child',
      'root',
      'root',
      'owner',
      'web:owner',
      profile.id,
      1,
      'completed',
      now,
    );
  old
    .prepare('INSERT INTO collaboration_helper_retention VALUES (?,?,?,?)')
    .run('child', 1, 'archived', 3);
  old.exec(
    "DROP TABLE collaboration_auto_archives; UPDATE router_state SET value='121' WHERE key='schema_version'",
  );
  old.close();
  db.initDatabase();
  expect(db.getRouterState('schema_version')).toBe(
    String(db.CURRENT_SCHEMA_VERSION),
  );
  db.closeDatabase();
  const upgraded = new Database(filename, { readonly: true });
  expect(
    upgraded
      .prepare(
        'SELECT retention,revision FROM collaboration_helper_retention WHERE child_session_id=?',
      )
      .get('child'),
  ).toEqual({ retention: 'archived', revision: 3 });
  expect(
    upgraded
      .prepare('SELECT count(*) AS n FROM collaboration_auto_archives')
      .get(),
  ).toEqual({ n: 0 });
  expect(upgraded.pragma('foreign_key_check')).toEqual([]);
  upgraded.close();
  const name = fs
    .readdirSync(path.join(root, 'db/migration-backups'))
    .find((n) => n.startsWith(`messages-v121-to-v${db.CURRENT_SCHEMA_VERSION}-`));
  expect(name).toBeTruthy();
  const backup = new Database(path.join(root, 'db/migration-backups', name!), {
    readonly: true,
  });
  expect(backup.pragma('integrity_check', { simple: true })).toBe('ok');
  expect(
    backup
      .prepare(
        'SELECT retention,revision FROM collaboration_helper_retention WHERE child_session_id=?',
      )
      .get('child'),
  ).toEqual({ retention: 'archived', revision: 3 });
  expect(
    backup
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE name='collaboration_auto_archives'",
      )
      .get(),
  ).toBeUndefined();
  backup.close();
});
