import Database from 'better-sqlite3';
import { expect, test } from 'vitest';
import { createCollaborationSchema } from '../src/personal-agent/collaboration/schema.js';
import { createCollaborationMailboxSchema } from '../src/personal-agent/collaboration/mailbox-schema.js';
import {
  beginCollaborationChildTurn,
  bindCollaborationDatabase,
  finishCollaborationChildTurn,
} from '../src/personal-agent/collaboration/store.js';

test('old input completion cannot release a newer turn seat', () => {
  const db = new Database(':memory:');
  db.pragma('foreign_keys=ON');
  db.exec(`CREATE TABLE users(id TEXT PRIMARY KEY);
    CREATE TABLE registered_groups(jid TEXT PRIMARY KEY);
    CREATE TABLE agent_profiles(id TEXT PRIMARY KEY);
    CREATE TABLE product_session_runtimes(session_id TEXT PRIMARY KEY);
    CREATE TABLE product_session_inputs(id TEXT PRIMARY KEY,session_id TEXT,request_id TEXT,state TEXT);
    CREATE TABLE product_input_task_sources(input_id TEXT,session_id TEXT);
    INSERT INTO users VALUES('owner'); INSERT INTO registered_groups VALUES('w'),('child-w'); INSERT INTO agent_profiles VALUES('p');
    INSERT INTO product_session_runtimes VALUES('root'),('child');
    INSERT INTO product_session_inputs VALUES('root-input','root','root-request','completed'),('old','child','old-request','submitted'),('new','child','new-request','admitted');`);
  createCollaborationSchema(db);
  createCollaborationMailboxSchema(db);
  db.exec(`INSERT INTO collaboration_threads(thread_id,root_session_id,parent_session_id,owner_user_id,workspace_jid,profile_id,depth,status,created_at)
    VALUES ('root','root',NULL,'owner','w','p',0,'running','now'),('child','root','root','owner','child-w','p',1,'running','now');
    INSERT INTO collaboration_tree_controls(root_session_id,state) VALUES('root','active');
    INSERT INTO collaboration_budgets(root_session_id,children_reserved,live_reserved) VALUES('root',1,1);
    INSERT INTO collaboration_spawns(id,parent_thread_id,child_thread_id,source_input_id,source_native_tool_task_id,source_generation_task_id,source_call_id,request_id,request_digest,context_mode,context_digest,grant_digest,state,created_at,updated_at)
    VALUES('spawn','root','child','root-input','1','2','call','spawn','digest','none','digest','digest','submitted','now','now');
    INSERT INTO collaboration_spawn_payloads(spawn_id,child_session_id,child_workspace_jid,epoch,task,context_json,context_digest,created_at)
    VALUES('spawn','child','child-w',0,'task','{}','digest','now');`);
  bindCollaborationDatabase(db);
  try {
    const turn = (id: string) => ({
      sessionId: 'child',
      ownerId: 'owner',
      inputId: id,
      requestId: id + '-request',
      now: 'now',
    });
    beginCollaborationChildTurn(turn('old'));
    beginCollaborationChildTurn(turn('new'));
    db.exec(
      "UPDATE collaboration_final_reservations SET state='redeemed' WHERE input_id='old'; UPDATE product_session_inputs SET state='completed' WHERE id='old'; INSERT INTO product_input_task_sources VALUES('old','child')",
    );
    expect(
      finishCollaborationChildTurn({
        sessionId: 'child',
        inputId: 'old',
        success: true,
        now: 'later',
      }),
    ).toBe(false);
    expect(
      db
        .prepare(
          "SELECT status FROM collaboration_threads WHERE thread_id='child'",
        )
        .get(),
    ).toEqual({ status: 'running' });
    expect(
      db
        .prepare(
          "SELECT live_reserved FROM collaboration_budgets WHERE root_session_id='root'",
        )
        .get(),
    ).toEqual({ live_reserved: 1 });
    db.exec(
      "UPDATE collaboration_final_reservations SET state='redeemed' WHERE input_id='new'; UPDATE product_session_inputs SET state='completed' WHERE id='new'; INSERT INTO product_input_task_sources VALUES('new','child')",
    );
    expect(
      finishCollaborationChildTurn({
        sessionId: 'child',
        inputId: 'new',
        success: true,
        now: 'later',
      }),
    ).toBe(true);
    expect(
      finishCollaborationChildTurn({
        sessionId: 'child',
        inputId: 'new',
        success: true,
        now: 'later',
      }),
    ).toBe(false);
    expect(
      db
        .prepare(
          "SELECT live_reserved FROM collaboration_budgets WHERE root_session_id='root'",
        )
        .get(),
    ).toEqual({ live_reserved: 0 });
    db.exec(
      "INSERT INTO product_session_inputs VALUES('third','child','third-request','admitted')",
    );
    beginCollaborationChildTurn(turn('third'));
    expect(
      db
        .prepare(
          "SELECT live_reserved FROM collaboration_budgets WHERE root_session_id='root'",
        )
        .get(),
    ).toEqual({ live_reserved: 1 });
    expect(
      db
        .prepare(
          "SELECT status FROM collaboration_threads WHERE thread_id='child'",
        )
        .get(),
    ).toEqual({ status: 'running' });
  } finally {
    bindCollaborationDatabase(null);
    db.close();
  }
});
