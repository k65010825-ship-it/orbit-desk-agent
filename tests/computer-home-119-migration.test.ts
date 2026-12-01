import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { expect, test } from 'vitest';

const source119 = process.env.OPENDOT_HOME_119_SOURCE ?? '';
const source120 = process.env.OPENDOT_HOME_120_SOURCE ?? '';

test.skipIf(!source119 || !source120)(
  'production schema 119 migrates Home and F2 data to 120 with backup',
  async () => {
    const previous = process.cwd();
    const previousBackup = process.env.MINICLAW_MIGRATION_BACKUP_DIR;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'actual-home-119-'));
    const backupDir = path.join(root, 'backups');
    try {
      expect(path.isAbsolute(source119)).toBe(true);
      expect(path.isAbsolute(source120)).toBe(true);
      const sourceBlobs = (source: string) =>
        Object.fromEntries(
          [
            'src/db.ts',
            'src/personal-agent/computer-resources/home-store.ts',
            'src/runtime-config.ts',
          ].map((file) => {
            const bytes = fs.readFileSync(path.join(source, file));
            return [
              file,
              createHash('sha1')
                .update(`blob ${bytes.length}\0`)
                .update(bytes)
                .digest('hex'),
            ];
          }),
        );
      const oldBlobs = sourceBlobs(source119),
        newBlobs = sourceBlobs(source120);
      expect(oldBlobs).toEqual({
        'src/db.ts': '74398b98b4fff718b112490af27da80f867f102a',
        'src/personal-agent/computer-resources/home-store.ts':
          'c8cca66befd3fed16ea27155fccfbce0b1d8ab0c',
        'src/runtime-config.ts': 'bdf3d1b4a9c92f5ed5784200ecc2f16ce54e6470',
      });
      expect(newBlobs).toEqual({
        'src/db.ts': '3b3b03750fd33a14f9cdc902903a686920196dc2',
        'src/personal-agent/computer-resources/home-store.ts':
          '513a11b2cd6a8fe474192a516fe005b823de731e',
        'src/runtime-config.ts': 'bdf3d1b4a9c92f5ed5784200ecc2f16ce54e6470',
      });
      console.info(
        'Verified Home migration source blobs',
        JSON.stringify({ source119, source120, oldBlobs, newBlobs }),
      );
      process.env.MINICLAW_MIGRATION_BACKUP_DIR = backupDir;
      process.chdir(root);
      const oldDb = await import(source119 + '/src/db.ts');
      const oldHome = await import(
        source119 + '/src/personal-agent/computer-resources/home-store.ts'
      );
      expect(oldDb.CURRENT_SCHEMA_VERSION).toBe(119);
      oldDb.initDatabase();
      const owner = randomUUID(),
        session = randomUUID(),
        now = new Date().toISOString();
      oldDb.createUser({
        id: owner,
        username: owner,
        display_name: owner,
        password_hash: 'fixture',
        role: 'admin',
        status: 'active',
        must_change_password: false,
        created_at: now,
        updated_at: now,
      });
      oldDb.setRegisteredGroup(`web:${owner}`, {
        name: 'fixture',
        folder: owner,
        created_by: owner,
        executionMode: 'container',
        added_at: now,
      });
      const dot = oldDb.getOrCreateDefaultAgentProfile(owner);
      oldDb.assignWorkspaceAgentProfile(owner, dot.id);
      oldDb.createAgent(
        {
          id: session,
          chat_jid: `web:${owner}`,
          group_folder: owner,
          name: 'fixture',
          kind: 'conversation',
          prompt: '',
          status: 'idle',
          created_by: owner,
          created_at: now,
          completed_at: null,
          result_summary: null,
          last_im_jid: null,
          spawned_from_jid: null,
        },
        { kind: 'pi-coding-agent' },
      );
      const home = oldHome.createComputerHome(
        session,
        owner,
        randomUUID(),
        true,
      );
      oldHome.checkpointComputerHome(session, owner, home.id, 0, randomUUID(), [
        { path: 'profile/probe.txt', data: Buffer.from('home-v119-evidence') },
      ]);
      const before = new Database(path.join(root, 'data/db/messages.db'));
      before
        .prepare(
          'INSERT INTO routine_confirmation_receipts(owner_user_id,request_id,preview_id,preview_digest,goal_id,task_id,created_at) VALUES(?,?,?,?,?,?,?)',
        )
        .run(
          owner,
          'routine-request',
          'a'.repeat(32),
          'b'.repeat(64),
          'goal-evidence',
          'task-evidence',
          now,
        );
      expect(
        before
          .prepare("SELECT value FROM router_state WHERE key='schema_version'")
          .get(),
      ).toEqual({ value: '119' });
      before.close();
      oldDb.closeDatabase();
      const newDb = await import(source120 + '/src/db.ts');
      const newHome = await import(
        source120 + '/src/personal-agent/computer-resources/home-store.ts'
      );
      expect(newDb.CURRENT_SCHEMA_VERSION).toBe(120);
      newDb.initDatabase();
      expect(
        newHome
          .readComputerHomeCheckpoint(session, owner, home.id, 1)
          .files[0].data.toString(),
      ).toBe('home-v119-evidence');
      const current = new Database(path.join(root, 'data/db/messages.db'), {
        readonly: true,
      });
      expect(
        current
          .prepare(
            'SELECT goal_id,task_id FROM routine_confirmation_receipts WHERE owner_user_id=?',
          )
          .get(owner),
      ).toEqual({ goal_id: 'goal-evidence', task_id: 'task-evidence' });
      expect(current.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      current.close();
      const backups = fs
        .readdirSync(backupDir)
        .filter((n) => n.startsWith('messages-v119-to-v120-'));
      expect(backups).toHaveLength(1);
      const backup = new Database(path.join(backupDir, backups[0]), {
        readonly: true,
      });
      expect(
        backup
          .prepare("SELECT value FROM router_state WHERE key='schema_version'")
          .get(),
      ).toEqual({ value: '119' });
      expect(
        backup
          .prepare(
            'SELECT COUNT(*) AS n FROM computer_home_checkpoints WHERE home_id=?',
          )
          .get(home.id),
      ).toEqual({ n: 1 });
      expect(
        backup
          .prepare(
            'SELECT COUNT(*) AS n FROM routine_confirmation_receipts WHERE owner_user_id=?',
          )
          .get(owner),
      ).toEqual({ n: 1 });
      backup.close();
      const fence = newHome.claimComputerHomeFence(session, owner, home.id);
      newHome.releaseComputerHomeFence(fence);
      newDb.closeDatabase();
    } finally {
      process.chdir(previous);
      if (previousBackup === undefined)
        delete process.env.MINICLAW_MIGRATION_BACKUP_DIR;
      else process.env.MINICLAW_MIGRATION_BACKUP_DIR = previousBackup;
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);
