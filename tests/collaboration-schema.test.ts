import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, expect, test, vi } from 'vitest';
import { createCollaborationSchema } from '../src/personal-agent/collaboration/schema.js';
import {
  SpawnIntentV1,
  ThreadEdgeV1,
} from '../src/personal-agent/collaboration/types.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'collaboration-schema-'));
vi.mock('../src/config.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  DATA_DIR: root,
  STORE_DIR: path.join(root, 'db'),
  GROUPS_DIR: path.join(root, 'groups'),
}));
const db = await import('../src/db.js');
afterAll(() => {
  db.closeDatabase();
  fs.rmSync(root, { recursive: true, force: true });
});

test('upgrades v109 with backup, no adoption, and is idempotent on restart', () => {
  db.initDatabase();
  db.closeDatabase();
  const filename = path.join(root, 'db/messages.db');
  const old = new DatabaseSync(filename);
  old.exec(
    "INSERT INTO router_state(key,value) VALUES ('collaboration-test-sentinel','preserved')",
  );
  old.exec(`DROP TABLE collaboration_goal_cancel_intents; DROP TABLE collaboration_bridge_bindings; DROP TABLE collaboration_read_cursors; DROP TABLE collaboration_consumption_attempts; DROP TABLE collaboration_wait_subscriptions; DROP TABLE collaboration_message_events; DROP TABLE collaboration_delivery_receipts; DROP TABLE collaboration_messages; DROP TABLE collaboration_final_reservations; DROP TABLE collaboration_user_followups; DROP TABLE collaboration_stop_requests; DROP TABLE collaboration_child_turns; DROP TABLE collaboration_model_budgets; DROP TABLE collaboration_spawn_payloads; DROP TABLE collaboration_usage_cancellations; DROP TABLE collaboration_usage_charges; DROP TABLE collaboration_usage_limits; DROP TABLE collaboration_spawns; DROP TABLE collaboration_budgets;
    DROP TABLE collaboration_tree_controls; DROP TABLE collaboration_threads;
    UPDATE router_state SET value='109' WHERE key='schema_version'`);
  old.close();
  db.initDatabase();
  db.closeDatabase();
  const upgraded = new DatabaseSync(filename);
  expect(
    upgraded
      .prepare("SELECT value FROM router_state WHERE key='schema_version'")
      .get(),
  ).toMatchObject({ value: String(db.CURRENT_SCHEMA_VERSION) });
  expect(
    upgraded.prepare('SELECT count(*) AS n FROM collaboration_threads').get(),
  ).toMatchObject({ n: 0 });
  expect(
    upgraded
      .prepare(
        "SELECT value FROM router_state WHERE key='collaboration-test-sentinel'",
      )
      .get(),
  ).toMatchObject({ value: 'preserved' });
  expect(upgraded.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  upgraded.close();
  const backups = fs
    .readdirSync(path.join(root, 'db/migration-backups'))
    .filter((x) =>
      x.startsWith(`messages-v109-to-v${db.CURRENT_SCHEMA_VERSION}-`),
    );
  expect(backups).toHaveLength(1);
  db.initDatabase();
  db.closeDatabase();
  const reopened = new DatabaseSync(filename);
  expect(
    reopened
      .prepare(
        "SELECT value FROM router_state WHERE key='collaboration-test-sentinel'",
      )
      .get(),
  ).toMatchObject({ value: 'preserved' });
  reopened.close();
  expect(
    fs
      .readdirSync(path.join(root, 'db/migration-backups'))
      .filter((x) =>
        x.startsWith(`messages-v109-to-v${db.CURRENT_SCHEMA_VERSION}-`),
      ),
  ).toHaveLength(1);
});

test('upgrades a v110 database with no child adoption and creates one backup', () => {
  db.initDatabase();
  db.closeDatabase();
  const filename = path.join(root, 'db/messages.db');
  const old = new DatabaseSync(filename);
  old.exec(
    "DROP TABLE collaboration_consumption_attempts; DROP TABLE collaboration_wait_subscriptions; DROP TABLE collaboration_message_events; DROP TABLE collaboration_delivery_receipts; DROP TABLE collaboration_messages; DROP TABLE collaboration_final_reservations; DROP TABLE collaboration_user_followups; DROP TABLE collaboration_stop_requests; DROP TABLE collaboration_child_turns; DROP TABLE collaboration_model_budgets; DROP TABLE collaboration_spawn_payloads; UPDATE router_state SET value='110' WHERE key='schema_version'",
  );
  old.close();
  db.initDatabase();
  db.closeDatabase();
  const upgraded = new DatabaseSync(filename);
  expect(
    upgraded
      .prepare('SELECT count(*) AS n FROM collaboration_spawn_payloads')
      .get(),
  ).toMatchObject({ n: 0 });
  expect(upgraded.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  upgraded.close();
  expect(
    fs
      .readdirSync(path.join(root, 'db/migration-backups'))
      .filter((x) =>
        x.startsWith(`messages-v110-to-v${db.CURRENT_SCHEMA_VERSION}-`),
      ),
  ).toHaveLength(1);
  db.initDatabase();
  db.closeDatabase();
  expect(
    fs
      .readdirSync(path.join(root, 'db/migration-backups'))
      .filter((x) =>
        x.startsWith(`messages-v110-to-v${db.CURRENT_SCHEMA_VERSION}-`),
      ),
  ).toHaveLength(1);
});

test('upgrades v111 with mailbox storage and binds it across restart', async () => {
  db.initDatabase();
  db.closeDatabase();
  const filename = path.join(root, 'db/messages.db');
  const old = new DatabaseSync(filename);
  old.exec(
    "DROP TABLE collaboration_consumption_attempts; DROP TABLE collaboration_wait_subscriptions; DROP TABLE collaboration_message_events; DROP TABLE collaboration_delivery_receipts; DROP TABLE collaboration_messages; UPDATE router_state SET value='111' WHERE key='schema_version'",
  );
  old.close();
  db.initDatabase();
  const mailbox =
    await import('../src/personal-agent/collaboration/mailbox-store.js');
  expect(mailbox.readMailboxDeliveryQueue('missing', 'missing')).toEqual([]);
  db.closeDatabase();
  expect(() =>
    mailbox.readMailboxDeliveryQueue('missing', 'missing'),
  ).toThrow();
  db.initDatabase();
  expect(mailbox.readMailboxDeliveryQueue('missing', 'missing')).toEqual([]);
  db.closeDatabase();
  const upgraded = new DatabaseSync(filename);
  expect(upgraded.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  upgraded.close();
  expect(
    fs
      .readdirSync(path.join(root, 'db/migration-backups'))
      .filter((x) =>
        x.startsWith(`messages-v111-to-v${db.CURRENT_SCHEMA_VERSION}-`),
      ),
  ).toHaveLength(1);
});

test('upgrades v113 to the child turn ledger with backup and no adoption', () => {
  db.initDatabase();
  db.closeDatabase();
  const filename = path.join(root, 'db/messages.db');
  const old = new DatabaseSync(filename);
  old.exec(
    "DROP TABLE collaboration_consumption_attempts; DROP TABLE collaboration_wait_subscriptions; DROP TRIGGER collaboration_delivery_consumption_immutable; ALTER TABLE collaboration_delivery_receipts DROP COLUMN consumed_generation_id; ALTER TABLE collaboration_delivery_receipts DROP COLUMN consumed_attempt; DROP TABLE collaboration_final_reservations; DROP TABLE collaboration_user_followups; DROP TABLE collaboration_stop_requests; DROP TABLE collaboration_child_turns; UPDATE router_state SET value='113' WHERE key='schema_version'",
  );
  old.close();
  db.initDatabase();
  db.closeDatabase();
  const upgraded = new DatabaseSync(filename);
  expect(
    upgraded
      .prepare('SELECT count(*) AS n FROM collaboration_child_turns')
      .get(),
  ).toMatchObject({ n: 0 });
  expect(upgraded.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  expect(
    upgraded
      .prepare('PRAGMA table_info(collaboration_delivery_receipts)')
      .all(),
  ).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ name: 'consumed_generation_id' }),
      expect.objectContaining({ name: 'consumed_attempt' }),
    ]),
  );
  expect(
    upgraded
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='collaboration_wait_subscriptions'",
      )
      .get(),
  ).toMatchObject({ name: 'collaboration_wait_subscriptions' });
  upgraded.close();
  expect(
    fs
      .readdirSync(path.join(root, 'db/migration-backups'))
      .filter((x) =>
        x.startsWith(`messages-v113-to-v${db.CURRENT_SCHEMA_VERSION}-`),
      ),
  ).toHaveLength(1);
  db.initDatabase();
  db.closeDatabase();
  expect(
    fs
      .readdirSync(path.join(root, 'db/migration-backups'))
      .filter((x) =>
        x.startsWith(`messages-v113-to-v${db.CURRENT_SCHEMA_VERSION}-`),
      ),
  ).toHaveLength(1);
});

test('enforces lineage shape, foreign keys, unique intents, immutable identity and budgets', () => {
  const sql = new DatabaseSync(':memory:');
  sql.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE product_session_runtimes(session_id TEXT PRIMARY KEY);
    CREATE TABLE users(id TEXT PRIMARY KEY);
    CREATE TABLE registered_groups(jid TEXT PRIMARY KEY);
    CREATE TABLE agent_profiles(id TEXT PRIMARY KEY);
    CREATE TABLE product_session_inputs(id TEXT PRIMARY KEY);
    INSERT INTO product_session_runtimes VALUES ('root'),('child'),('other');
    INSERT INTO users VALUES ('owner'); INSERT INTO registered_groups VALUES ('workspace');
    INSERT INTO agent_profiles VALUES ('profile'); INSERT INTO product_session_inputs VALUES ('input');`);
  createCollaborationSchema(sql);
  createCollaborationSchema(sql);
  const thread = sql.prepare(
    'INSERT INTO collaboration_threads VALUES (?,?,?,?,?,?,?,?,?,?,?)',
  );
  thread.run(
    'root',
    'root',
    null,
    'owner',
    'workspace',
    'profile',
    0,
    'ready',
    1,
    'now',
    null,
  );
  thread.run(
    'child',
    'root',
    'root',
    'owner',
    'workspace',
    'profile',
    1,
    'ready',
    1,
    'now',
    null,
  );
  expect(() =>
    thread.run(
      'other',
      'root',
      'root',
      'owner',
      'workspace',
      'profile',
      2,
      'ready',
      1,
      'now',
      null,
    ),
  ).toThrow();
  expect(() =>
    thread.run(
      'other',
      'root',
      'root',
      'missing',
      'workspace',
      'profile',
      1,
      'ready',
      1,
      'now',
      null,
    ),
  ).toThrow();
  expect(() =>
    thread.run(
      'other',
      'root',
      'root',
      'owner',
      'workspace',
      'profile',
      1,
      'invalid',
      1,
      'now',
      null,
    ),
  ).toThrow();
  expect(() =>
    sql.exec(
      "UPDATE collaboration_threads SET owner_user_id='other' WHERE thread_id='root'",
    ),
  ).toThrow();
  sql.exec(
    "INSERT INTO collaboration_budgets(root_session_id) VALUES ('root')",
  );
  expect(() =>
    sql.exec(
      "UPDATE collaboration_budgets SET live_reserved=4 WHERE root_session_id='root'",
    ),
  ).toThrow();
  const values = [
    'id',
    'root',
    'child',
    'input',
    'tool',
    'generation',
    'call',
    'request',
    'digest',
    'none',
    'context',
    'grant',
    'reserved',
    'now',
    'now',
  ];
  // Explicit column list also verifies the unique parent/request constraint.
  const insert = sql.prepare(
    `INSERT INTO collaboration_spawns(id,parent_thread_id,child_thread_id,source_input_id,source_native_tool_task_id,source_generation_task_id,source_call_id,request_id,request_digest,context_mode,context_digest,grant_digest,state,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  );
  insert.run(...values);
  expect(() =>
    insert.run(
      'id2',
      'root',
      null,
      'input',
      'tool',
      'generation',
      'call',
      'request',
      'digest',
      'none',
      'context',
      'grant',
      'reserved',
      'now',
      'now',
    ),
  ).toThrow();
  expect(() =>
    sql.exec(
      "UPDATE collaboration_spawns SET request_digest='changed' WHERE id='id'",
    ),
  ).toThrow();
  sql.close();
});

test('contracts reject unknown fields and invalid lineage', () => {
  const intent = {
    request_id: 'x',
    request_digest: 'a'.repeat(64),
    source_input_id: 'i',
    source_native_tool_task_id: 't',
    source_generation_task_id: 'g',
    source_call_id: 'c',
    context_mode: 'none',
    context_digest: 'b'.repeat(64),
    grant_digest: 'c'.repeat(64),
  };
  expect(SpawnIntentV1.safeParse(intent).success).toBe(true);
  expect(SpawnIntentV1.safeParse({ ...intent, extra: true }).success).toBe(
    false,
  );
  expect(
    ThreadEdgeV1.safeParse({
      thread_id: 'a',
      root_session_id: 'a',
      parent_session_id: 'a',
      owner_user_id: 'u',
      workspace_jid: 'w',
      profile_id: 'p',
      depth: 1,
      status: 'ready',
      revision: 1,
      created_at: 'now',
      completed_at: null,
    }).success,
  ).toBe(false);
});

test('registers bridge schema for version markers 109 through 116 with backups and repairs a missing table at the current version', () => {
  const filename = path.join(root, 'db/messages.db');
  const backupRoot = path.join(root, 'bridge-upgrade-backups');
  process.env.MINICLAW_MIGRATION_BACKUP_DIR = backupRoot;
  try {
    for (let version = 109; version <= 116; version++) {
      db.initDatabase();
      db.closeDatabase();
      const previous = new DatabaseSync(filename);
      previous.exec(
        `DROP TABLE collaboration_bridge_bindings; DROP TABLE collaboration_goal_cancel_intents; DROP TABLE collaboration_read_cursors; UPDATE router_state SET value='${version}' WHERE key='schema_version'`,
      );
      previous.close();
      db.initDatabase();
      db.closeDatabase();
      const current = new DatabaseSync(filename);
      expect(
        current
          .prepare("SELECT value FROM router_state WHERE key='schema_version'")
          .get(),
      ).toMatchObject({ value: String(db.CURRENT_SCHEMA_VERSION) });
      expect(
        current
          .prepare(
            "SELECT name FROM sqlite_master WHERE type='table' AND name='collaboration_bridge_bindings'",
          )
          .get(),
      ).toBeTruthy();
      for (const table of [
        'collaboration_goal_cancel_intents',
        'collaboration_read_cursors',
      ]) {
        expect(
          current
            .prepare(
              "SELECT name FROM sqlite_master WHERE type='table' AND name=?",
            )
            .get(table),
        ).toBeTruthy();
      }
      expect(current.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      current.close();
      const backups = fs
        .readdirSync(backupRoot)
        .filter((name) =>
          name.startsWith(
            `messages-v${version}-to-v${db.CURRENT_SCHEMA_VERSION}-`,
          ),
        );
      expect(backups).toHaveLength(1);
      const backup = new DatabaseSync(path.join(backupRoot, backups[0]), {
        readOnly: true,
      });
      expect(
        backup
          .prepare("SELECT value FROM router_state WHERE key='schema_version'")
          .get(),
      ).toMatchObject({ value: String(version) });
      expect(
        backup
          .prepare(
            "SELECT name FROM sqlite_master WHERE type='table' AND name='collaboration_bridge_bindings'",
          )
          .get(),
      ).toBeUndefined();
      backup.close();
    }
    db.initDatabase();
    db.closeDatabase();
    const damaged = new DatabaseSync(filename);
    damaged.exec('DROP TABLE collaboration_bridge_bindings');
    damaged.close();
    db.initDatabase();
    db.closeDatabase();
    const repaired = new DatabaseSync(filename);
    expect(
      repaired
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name='collaboration_bridge_bindings'",
        )
        .get(),
    ).toBeTruthy();
    repaired.close();
  } finally {
    delete process.env.MINICLAW_MIGRATION_BACKUP_DIR;
  }
});
