import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { afterAll, expect, test, vi } from 'vitest';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'routine-v119-'));
const store = path.join(root, 'db');
vi.mock('../src/config.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  DATA_DIR: root,
  STORE_DIR: store,
  GROUPS_DIR: path.join(root, 'groups'),
}));
vi.mock('../src/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
const db = await import('../src/db.js');
const homes =
  await import('../src/personal-agent/computer-resources/home-store.js');
afterAll(() => {
  db.closeDatabase();
  fs.rmSync(root, { recursive: true, force: true });
});
test('v118 upgrade preserves old schedules with the legacy timezone and creates receipt metadata', () => {
  db.initDatabase();
  const now = new Date().toISOString();
  db.createUser({
    id: 'home-owner',
    username: 'home-owner',
    display_name: 'Home owner',
    password_hash: 'fixture',
    role: 'admin',
    status: 'active',
    must_change_password: false,
    created_at: now,
    updated_at: now,
  });
  const session = randomUUID();
  db.setRegisteredGroup('web:home-owner', {
    name: 'Home owner',
    folder: 'home-owner',
    created_by: 'home-owner',
    executionMode: 'container',
    added_at: now,
  });
  const profile = db.getOrCreateDefaultAgentProfile('home-owner');
  db.assignWorkspaceAgentProfile('home-owner', profile.id);
  db.createAgent(
    {
      id: session,
      chat_jid: 'web:home-owner',
      group_folder: 'home-owner',
      name: 'Migration session',
      kind: 'conversation',
      prompt: '',
      status: 'idle',
      created_by: 'home-owner',
      created_at: now,
      completed_at: null,
      result_summary: null,
      last_im_jid: null,
      spawned_from_jid: null,
    },
    { kind: 'pi-coding-agent' },
  );
  const homeId = homes.createComputerHome(
    session,
    'home-owner',
    randomUUID(),
    true,
  ).id;
  homes.checkpointComputerHome(session, 'home-owner', homeId, 0, randomUUID(), [
    { path: 'state.txt', data: Buffer.from('synthetic-private-state') },
  ]);
  db.createTask({
    id: 'legacy',
    group_folder: 'legacy',
    chat_jid: 'web:legacy',
    prompt: 'Legacy',
    script_command: null,
    schedule_type: 'cron',
    schedule_value: '0 9 * * *',
    context_mode: 'isolated',
    execution_type: 'agent',
    next_run: '2027-01-01T01:00:00.000Z',
    status: 'active',
    created_at: new Date().toISOString(),
  });
  db.closeDatabase();
  const filename = path.join(store, 'messages.db');
  const legacy = new Database(filename);
  legacy.exec(
    "DROP TABLE routine_preview_cancellations; DROP TABLE routine_confirmation_receipts; ALTER TABLE scheduled_tasks DROP COLUMN schedule_timezone; UPDATE router_state SET value='118' WHERE key='schema_version'",
  );
  legacy.close();
  db.initDatabase();
  expect(db.getTaskById('legacy')).toMatchObject({
    schedule_value: '0 9 * * *',
    schedule_timezone: null,
    next_run: '2027-01-01T01:00:00.000Z',
    status: 'active',
  });
  expect(db.getRouterState('schema_version')).toBe(String(db.CURRENT_SCHEMA_VERSION));
  expect(
    homes.readComputerHomeCheckpoint(session, 'home-owner', homeId, 1).files,
  ).toEqual([
    { path: 'state.txt', data: Buffer.from('synthetic-private-state') },
  ]);
  const migrated = new Database(filename, { readonly: true });
  try {
    expect(
      migrated
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name='routine_confirmation_receipts'",
        )
        .get(),
    ).toEqual({ name: 'routine_confirmation_receipts' });
    const home = migrated
      .prepare('SELECT * FROM computer_homes WHERE id=?')
      .get(homeId);
    const checkpoint = migrated
      .prepare('SELECT * FROM computer_home_checkpoints WHERE home_id=?')
      .get(homeId);
    expect(home).toMatchObject({
      owner_id: 'home-owner',
      revision: 1,
      session_id: session,
    });
    expect(checkpoint).toMatchObject({
      revision: 1,
    });
    expect(migrated.pragma('foreign_key_check')).toEqual([]);
    const backupName = fs
      .readdirSync(path.join(store, 'migration-backups'))
      .find((name) => name.startsWith(`messages-v118-to-v${db.CURRENT_SCHEMA_VERSION}-`));
    expect(backupName).toBeDefined();
    const backup = new Database(
      path.join(store, 'migration-backups', backupName!),
      { readonly: true },
    );
    try {
      expect(backup.pragma('integrity_check', { simple: true })).toBe('ok');
      expect(
        backup.prepare('SELECT * FROM computer_homes WHERE id=?').get(homeId),
      ).toEqual(home);
      expect(
        backup
          .prepare('SELECT * FROM computer_home_checkpoints WHERE home_id=?')
          .get(homeId),
      ).toEqual(checkpoint);
      expect(
        backup
          .prepare("SELECT value FROM router_state WHERE key='schema_version'")
          .get(),
      ).toEqual({ value: '118' });
      expect(
        backup
          .prepare(
            "SELECT name FROM sqlite_master WHERE name='routine_confirmation_receipts'",
          )
          .get(),
      ).toBeUndefined();
    } finally {
      backup.close();
    }
  } finally {
    migrated.close();
  }
});
