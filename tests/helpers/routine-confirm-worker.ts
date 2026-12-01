import Database from 'better-sqlite3';
import { confirmRoutine } from '../../src/personal-agent/routines/routine-confirm-store.js';
const [filename, requestId] = process.argv.slice(2);
const db = new Database(filename);
db.pragma('busy_timeout = 5000');
const pause = (milliseconds: number) =>
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
try {
  for (let attempt = 0; attempt < 30; attempt++) {
    try {
      const result = confirmRoutine({
        db,
        ownerId: 'owner',
        requestId,
        previewId: 'a'.repeat(32),
        previewDigest: 'b'.repeat(64),
        now: new Date().toISOString(),
        authorize: () => {},
        validateFreshPreview: () => {},
        validateReplay: () => {},
        validateReceipt: () => {},
        createExistingGoalAndTask: () => {
          db.prepare('INSERT INTO tasks VALUES (?)').run('task');
          pause(50);
          return { goalId: 'goal', taskId: 'task' };
        },
      });
      process.stdout.write(JSON.stringify(result));
      break;
    } catch (error) {
      if ((error as { code?: string }).code !== 'SQLITE_BUSY' || attempt === 29)
        throw error;
      pause(20);
    }
  }
} finally {
  db.close();
}
