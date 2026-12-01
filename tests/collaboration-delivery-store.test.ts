import Database from 'better-sqlite3';
import { expect, test } from 'vitest';
import { createCollaborationSchema } from '../src/personal-agent/collaboration/schema.js';
import { createCollaborationMailboxSchema } from '../src/personal-agent/collaboration/mailbox-schema.js';
import {
  admitCollaborationMessage,
  bindCollaborationMailboxDatabase,
  prepareCollaborationWrite,
  recordCollaborationWrite,
  recordCollaborationConsumption,
  completeCollaborationConsumption,
  freezeUserFollowupBatch,
  prepareCollaborationWakeBatch,
  expireAbsentDeliveryBatch,
} from '../src/personal-agent/collaboration/mailbox-store.js';

test('freezes ordered intents and distinguishes native placement from consumption', () => {
  const db = new Database(':memory:');
  db.pragma('foreign_keys=ON');
  db.exec(`CREATE TABLE users(id TEXT PRIMARY KEY); CREATE TABLE registered_groups(jid TEXT PRIMARY KEY);
    CREATE TABLE agent_profiles(id TEXT PRIMARY KEY); CREATE TABLE product_session_runtimes(session_id TEXT PRIMARY KEY);
    CREATE TABLE product_session_inputs(id TEXT PRIMARY KEY,session_id TEXT,request_id TEXT,submission_id INTEGER,state TEXT DEFAULT 'submitted');
    INSERT INTO users VALUES('owner'); INSERT INTO registered_groups VALUES('w'); INSERT INTO agent_profiles VALUES('p');
    INSERT INTO product_session_runtimes VALUES('root'),('child');
    INSERT INTO product_session_inputs(id,session_id,request_id,submission_id) VALUES('i','child','req',1);`);
  createCollaborationSchema(db);
  createCollaborationMailboxSchema(db);
  db.exec(`INSERT INTO collaboration_threads(thread_id,root_session_id,parent_session_id,owner_user_id,workspace_jid,profile_id,depth,status,created_at)
    VALUES ('root','root',NULL,'owner','w','p',0,'running','now'),('child','root','root','owner','w','p',1,'running','now');
    INSERT INTO collaboration_tree_controls(root_session_id,state) VALUES('root','active');
    INSERT INTO collaboration_spawns(id,parent_thread_id,child_thread_id,source_input_id,source_native_tool_task_id,source_generation_task_id,source_call_id,request_id,request_digest,context_mode,context_digest,grant_digest,state,created_at,updated_at)
    VALUES('spawn','root','child','i','1','2','call','spawn','digest','none','digest','digest','submitted','now','now');`);
  bindCollaborationMailboxDatabase(db);
  try {
    const args = {
      rootSessionId: 'root',
      senderSessionId: 'child',
      receiverSessionId: 'root',
      ownerId: 'owner',
      sourceInputId: 'i',
      sourceRequestId: 'req',
      sourceSubmissionId: 1,
      sourceToolTaskId: '3',
      sourceGenerationId: '4',
      sourceCallId: 'one',
      kind: 'MESSAGE' as const,
      content: 'working',
      epoch: 0,
      now: 1000,
    };
    const first = admitCollaborationMessage(args);
    const second = admitCollaborationMessage({ ...args, sourceCallId: 'two' });
    const intent = prepareCollaborationWrite({
      messageId: first.id,
      ownerId: 'owner',
      now: 1001,
    });
    expect(
      prepareCollaborationWrite({
        messageId: first.id,
        ownerId: 'owner',
        now: 1001,
      }).binding,
    ).toBe(intent.binding);
    expect(() =>
      prepareCollaborationWrite({
        messageId: second.id,
        ownerId: 'owner',
        now: 1001,
      }),
    ).toThrow('order');
    recordCollaborationWrite({
      messageId: first.id,
      submissionId: 77,
      now: 1001,
    });
    expect(
      db
        .prepare(
          'SELECT state FROM collaboration_delivery_receipts WHERE message_id=?',
        )
        .get(first.id),
    ).toEqual({ state: 'accepted' });
    expect(
      db
        .prepare('SELECT state FROM collaboration_messages WHERE id=?')
        .get(first.id),
    ).toEqual({ state: 'submitted' });
    expect(() =>
      prepareCollaborationWrite({
        messageId: second.id,
        ownerId: 'owner',
        now: 1001,
      }),
    ).toThrow('order');
    recordCollaborationWrite({
      messageId: first.id,
      submissionId: 77,
      entryId: 88,
      now: 1001,
    });
    expect(
      db
        .prepare(
          'SELECT state FROM collaboration_delivery_receipts WHERE message_id=?',
        )
        .get(first.id),
    ).toEqual({ state: 'placed' });
    expect(
      db
        .prepare('SELECT state FROM collaboration_messages WHERE id=?')
        .get(first.id),
    ).toEqual({ state: 'submitted' });
    expect(() =>
      recordCollaborationWrite({
        messageId: first.id,
        submissionId: 78,
        now: 1001,
      }),
    ).toThrow('mismatch');
    expect(
      prepareCollaborationWrite({
        messageId: second.id,
        ownerId: 'owner',
        now: 1001,
      }).state,
    ).toBe('intent');
    recordCollaborationConsumption({
      messageId: first.id,
      ownerId: 'owner',
      generationId: 10,
      attempt: 1,
      now: 1002,
    });
    expect(
      db
        .prepare(
          'SELECT state FROM collaboration_delivery_receipts WHERE message_id=?',
        )
        .get(first.id),
    ).toEqual({ state: 'placed' });
    recordCollaborationConsumption({
      messageId: first.id,
      ownerId: 'owner',
      generationId: 11,
      attempt: 1,
      now: 1003,
    });
    expect(completeCollaborationConsumption('root', 11, 1004)).toBe(1);
    expect(
      db
        .prepare(
          'SELECT state,consumed_generation_id FROM collaboration_delivery_receipts WHERE message_id=?',
        )
        .get(first.id),
    ).toEqual({ state: 'completed', consumed_generation_id: 11 });

    db.prepare(
      "INSERT INTO product_session_inputs(id,session_id,request_id,submission_id) VALUES ('root-input','root','root-request',2)",
    ).run();
    const expired = admitCollaborationMessage({
      ...args,
      senderSessionId: 'root',
      receiverSessionId: 'child',
      sourceInputId: 'root-input',
      sourceRequestId: 'root-request',
      sourceSubmissionId: 2,
      sourceCallId: 'expired-passive',
      now: 1000,
    });
    db.prepare(
      `INSERT INTO collaboration_user_followups(id,root_session_id,child_session_id,owner_user_id,
      request_id,native_request_id,content,digest,epoch,state,created_at)
      VALUES('user','root','child','owner','request-user','native-user','continue','digest',0,'queued','now')`,
    ).run();
    // A live passive message blocks freezing: it is placed independently,
    // never captured in a new user-followup batch.
    expect(freezeUserFollowupBatch('user', 'owner', 1001)).toBeNull();
    expect(
      db
        .prepare(
          "SELECT batch_json FROM collaboration_user_followups WHERE id='user'",
        )
        .get(),
    ).toEqual({ batch_json: null });
    const batch = freezeUserFollowupBatch('user', 'owner', 121001);
    expect(JSON.parse(batch!).messageIds).toEqual([]);
    expect(
      db
        .prepare('SELECT state FROM collaboration_messages WHERE id=?')
        .get(expired.id),
    ).toEqual({ state: 'expired' });
    const basePeer = {
      ...args,
      senderSessionId: 'root',
      receiverSessionId: 'child',
      sourceInputId: 'root-input',
      sourceRequestId: 'root-request',
      sourceSubmissionId: 2,
    };
    const stale = admitCollaborationMessage({
      ...basePeer,
      sourceCallId: 'batch-stale',
      content: 'retained stale',
      now: 2000,
    });
    const valid = admitCollaborationMessage({
      ...basePeer,
      kind: 'FOLLOWUP',
      sourceCallId: 'batch-followup',
      content: 'retained followup',
      now: 3000,
    });
    prepareCollaborationWakeBatch({
      receiverSessionId: 'child',
      ownerId: 'owner',
      messageIds: [stale.id, valid.id],
      now: 3001,
    });
    // Host calls this only after native read proves the original request absent.
    expireAbsentDeliveryBatch([stale.id, valid.id], 'owner', 122500);
    expect(
      db
        .prepare('SELECT state,payload FROM collaboration_messages WHERE id=?')
        .get(stale.id),
    ).toEqual({ state: 'expired', payload: 'retained stale' });
    expect(
      db
        .prepare('SELECT state,payload FROM collaboration_messages WHERE id=?')
        .get(valid.id),
    ).toEqual({ state: 'cancelled', payload: 'retained followup' });
    expect(
      db
        .prepare(
          'SELECT reason FROM collaboration_message_events WHERE message_id=? ORDER BY sequence DESC LIMIT 1',
        )
        .get(valid.id),
    ).toEqual({ reason: 'deadline' });
    db.exec(
      "UPDATE collaboration_tree_controls SET state='stopping',epoch=1 WHERE root_session_id='root'",
    );
    expect(() =>
      prepareCollaborationWrite({
        messageId: second.id,
        ownerId: 'owner',
        now: 1001,
      }),
    ).toThrow('authority');
  } finally {
    bindCollaborationMailboxDatabase(null);
    db.close();
  }
});
