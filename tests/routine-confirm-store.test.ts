import Database from 'better-sqlite3';
import { expect, test } from 'vitest';
import {
  confirmRoutine,
  createRoutineConfirmationSchema,
  resolveRoutinePreview,
} from '../src/personal-agent/routines/routine-confirm-store.js';

test('a preview has one receipt independent of request identity, and resolution seals an unused preview', () => {
  const db = new Database(':memory:');
  try {
    createRoutineConfirmationSchema(db);
    db.exec('CREATE TABLE tasks(id TEXT PRIMARY KEY)');
    const base = {
      db,
      ownerId: 'owner',
      previewId: 'a'.repeat(32),
      previewDigest: 'b'.repeat(64),
      now: new Date().toISOString(),
      authorize: () => {},
      validateFreshPreview: () => {},
      validateReplay: () => {},
      createExistingGoalAndTask: () => {
        db.prepare('INSERT INTO tasks VALUES (?)').run('task');
        return { goalId: 'goal', taskId: 'task' };
      },
      validateReceipt: () => {},
    };
    expect(confirmRoutine({ ...base, requestId: 'request-1' }).replayed).toBe(
      false,
    );
    expect(confirmRoutine({ ...base, requestId: 'request-2' })).toEqual({
      receipt: { goalId: 'goal', taskId: 'task' },
      replayed: true,
    });
    expect(
      (db.prepare('SELECT count(*) AS n FROM tasks').get() as { n: number }).n,
    ).toBe(1);
    expect(resolveRoutinePreview(base)).toEqual({
      state: 'committed',
      receipt: { goalId: 'goal', taskId: 'task' },
    });
    const fresh = { ...base, previewId: 'c'.repeat(32) };
    expect(resolveRoutinePreview(fresh)).toEqual({ state: 'closed' });
    expect(() => confirmRoutine({ ...fresh, requestId: 'request-3' })).toThrow(
      /closed/,
    );
    expect(
      (db.prepare('SELECT count(*) AS n FROM tasks').get() as { n: number }).n,
    ).toBe(1);
  } finally {
    db.close();
  }
});

test('two processes with different request IDs commit one receipt for the same preview', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { spawn } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const root = mkdtempSync(join(tmpdir(), 'routine-confirm-race-'));
  const filename = join(root, 'db.sqlite');
  const db = new Database(filename);
  try {
    db.pragma('journal_mode = WAL');
    createRoutineConfirmationSchema(db);
    db.exec('CREATE TABLE tasks(id TEXT PRIMARY KEY)');
    db.close();
    const worker = fileURLToPath(
      new URL('./helpers/routine-confirm-worker.ts', import.meta.url),
    );
    const loader = fileURLToPath(
      new URL('../node_modules/tsx/dist/loader.mjs', import.meta.url),
    );
    const run = (id: string) =>
      new Promise<{
        receipt: { goalId: string; taskId: string };
        replayed: boolean;
      }>((resolve, reject) => {
        const child = spawn(
          process.execPath,
          ['--import', loader, worker, filename, id],
          { stdio: ['ignore', 'pipe', 'pipe'] },
        );
        let out = '',
          error = '';
        child.stdout.on('data', (chunk) => {
          out += chunk;
        });
        child.stderr.on('data', (chunk) => {
          error += chunk;
        });
        child.on('error', reject);
        child.on('close', (code) => {
          if (code !== 0) reject(new Error(error));
          else {
            try {
              resolve(JSON.parse(out));
            } catch (e) {
              reject(e);
            }
          }
        });
      });
    const results = await Promise.all([run('one'), run('two')]);
    expect(results.map((result) => result.replayed).sort()).toEqual([
      false,
      true,
    ]);
    expect(results[0].receipt).toEqual(results[1].receipt);
    const verify = new Database(filename, { readonly: true });
    try {
      expect(verify.prepare('SELECT count(*) AS n FROM tasks').get()).toEqual({
        n: 1,
      });
      expect(
        verify
          .prepare('SELECT count(*) AS n FROM routine_confirmation_receipts')
          .get(),
      ).toEqual({ n: 1 });
    } finally {
      verify.close();
    }
  } finally {
    if (db.open) db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
