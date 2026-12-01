import Database from 'better-sqlite3';
import { expect, test } from 'vitest';
import { createCollaborationSchema } from '../src/personal-agent/collaboration/schema.js';
import { createCollaborationMailboxSchema } from '../src/personal-agent/collaboration/mailbox-schema.js';
import {
  beginCollaborationStop,
  bindCollaborationDatabase,
  finishCollaborationStop,
} from '../src/personal-agent/collaboration/store.js';

test('child stop fences only the selected child; tree stop freezes its epoch and preserves uncertain evidence', () => {
  const db = new Database(':memory:');
  db.pragma('foreign_keys=ON');
  db.exec(`CREATE TABLE users(id TEXT PRIMARY KEY); CREATE TABLE registered_groups(jid TEXT PRIMARY KEY);
    CREATE TABLE agent_profiles(id TEXT PRIMARY KEY); CREATE TABLE product_session_runtimes(session_id TEXT PRIMARY KEY);
    CREATE TABLE product_session_inputs(id TEXT PRIMARY KEY,session_id TEXT,request_id TEXT,submission_id INTEGER,state TEXT);
    INSERT INTO users VALUES('owner'); INSERT INTO registered_groups VALUES('w'); INSERT INTO agent_profiles VALUES('p');
    INSERT INTO product_session_runtimes VALUES('root'),('a'),('b'); INSERT INTO product_session_inputs VALUES('i','root','r',1,'submitted');`);
  createCollaborationSchema(db);
  createCollaborationMailboxSchema(db);
  db.exec(`INSERT INTO collaboration_threads(thread_id,root_session_id,parent_session_id,owner_user_id,workspace_jid,profile_id,depth,status,created_at)
    VALUES('root','root',NULL,'owner','w','p',0,'running','now'),('a','root','root','owner','w','p',1,'running','now'),
    ('b','root','root','owner','w','p',1,'running','now');
    INSERT INTO collaboration_tree_controls(root_session_id,state) VALUES('root','active');
    INSERT INTO collaboration_budgets(root_session_id,children_reserved,live_reserved) VALUES('root',2,2);`);
  bindCollaborationDatabase(db);
  try {
    const base = {
      ownerId: 'owner',
      rootSessionId: 'root',
      requestId: 'one',
      requestDigest: 'digest',
      now: new Date(1000).toISOString(),
    };
    const child = beginCollaborationStop({
      ...base,
      id: 'stop-a',
      childSessionId: 'a',
    }) as { state: string };
    expect(child.state).toBe('fenced');
    expect(
      beginCollaborationStop({ ...base, id: 'different', childSessionId: 'a' }),
    ).toMatchObject({ id: 'stop-a' });
    expect(() =>
      beginCollaborationStop({ ...base, id: 'conflict', childSessionId: 'b' }),
    ).toThrow('conflict');
    expect(
      db.prepare('SELECT state,epoch FROM collaboration_tree_controls').get(),
    ).toEqual({ state: 'active', epoch: 0 });
    expect(
      finishCollaborationStop('stop-a', 'owner', false, base.now),
    ).toMatchObject({ state: 'uncertain' });
    expect(
      finishCollaborationStop('stop-a', 'owner', true, base.now),
    ).toMatchObject({ state: 'stopped' });
    expect(
      db
        .prepare("SELECT status FROM collaboration_threads WHERE thread_id='b'")
        .get(),
    ).toEqual({ status: 'running' });
    expect(
      db.prepare('SELECT live_reserved FROM collaboration_budgets').get(),
    ).toEqual({ live_reserved: 1 });
    const tree = beginCollaborationStop({
      ...base,
      id: 'stop-tree',
      requestId: 'two',
    }) as { state: string };
    expect(tree.state).toBe('fenced');
    expect(
      db.prepare('SELECT state,epoch FROM collaboration_tree_controls').get(),
    ).toEqual({ state: 'stopping', epoch: 1 });
    expect(
      finishCollaborationStop('stop-tree', 'owner', true, base.now),
    ).toMatchObject({ state: 'stopped' });
    expect(
      db.prepare('SELECT state,epoch FROM collaboration_tree_controls').get(),
    ).toEqual({ state: 'stopped', epoch: 1 });
    expect(
      db.prepare('SELECT live_reserved FROM collaboration_budgets').get(),
    ).toEqual({ live_reserved: 0 });
  } finally {
    bindCollaborationDatabase(null);
    db.close();
  }
});
