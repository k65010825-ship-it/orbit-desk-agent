import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import {
  bindCollaborationUiDatabase,
  createCollaborationUiSchema,
  isCollaborationWorkspace,
} from '../src/personal-agent/collaboration/ui-storage.js';

afterEach(() => bindCollaborationUiDatabase(null));
describe('collaboration UI storage', () => {
  it('reserves the internal workspace namespace even before database binding', () => {
    expect(isCollaborationWorkspace('web:collaboration-child')).toBe(true);
    expect(isCollaborationWorkspace('web:normal')).toBe(false);
  });
  it('hides persisted child workspace identities and creates durable read cursors', () => {
    const db = new Database(':memory:');
    db.exec(
      'CREATE TABLE users(id TEXT PRIMARY KEY); CREATE TABLE collaboration_threads(thread_id TEXT PRIMARY KEY, workspace_jid TEXT, depth INTEGER);',
    );
    createCollaborationUiSchema(db);
    bindCollaborationUiDatabase(db);
    db.prepare('INSERT INTO collaboration_threads VALUES (?,?,?)').run(
      'child',
      'web:child-other',
      1,
    );
    expect(isCollaborationWorkspace('web:child-other')).toBe(true);
    expect(isCollaborationWorkspace('web:normal')).toBe(false);
    expect(
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE name='collaboration_read_cursors'",
        )
        .get(),
    ).toBeTruthy();
    bindCollaborationUiDatabase(null);
    db.close();
  });
});
