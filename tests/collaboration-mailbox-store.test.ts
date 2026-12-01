import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { expect, test } from 'vitest';
import { createCollaborationSchema } from '../src/personal-agent/collaboration/schema.js';
import { createCollaborationMailboxSchema } from '../src/personal-agent/collaboration/mailbox-schema.js';
import {
  admitCollaborationMessage,
  bindCollaborationMailboxDatabase,
  transitionMailboxMessage,
} from '../src/personal-agent/collaboration/mailbox-store.js';

test('mailbox admission freezes payload, deduplicates calls, enforces lineage, budgets and stop', () => {
  const db = new Database(':memory:');
  db.pragma('foreign_keys=ON');
  db.exec(`CREATE TABLE users(id TEXT PRIMARY KEY); CREATE TABLE registered_groups(jid TEXT PRIMARY KEY);
    CREATE TABLE agent_profiles(id TEXT PRIMARY KEY); CREATE TABLE product_session_runtimes(session_id TEXT PRIMARY KEY);
    CREATE TABLE product_session_inputs(id TEXT PRIMARY KEY, session_id TEXT, request_id TEXT, submission_id INTEGER, state TEXT DEFAULT 'submitted');
    CREATE TABLE product_input_task_sources(input_id TEXT,session_id TEXT,task_id INTEGER,answer_entry_id INTEGER,result_digest TEXT);
    INSERT INTO users VALUES('owner'),('other'); INSERT INTO registered_groups VALUES('w'); INSERT INTO agent_profiles VALUES('p');
    INSERT INTO product_session_runtimes VALUES('root'),('child'),('sibling');
    INSERT INTO product_session_inputs(id,session_id,request_id,submission_id) VALUES('i','child','req',1);`);
  createCollaborationSchema(db);
  createCollaborationMailboxSchema(db);
  db.exec(`INSERT INTO collaboration_threads(thread_id,root_session_id,parent_session_id,owner_user_id,workspace_jid,profile_id,depth,status,created_at)
    VALUES ('root','root',NULL,'owner','w','p',0,'running','now'),('child','root','root','owner','w','p',1,'running','now'),
    ('sibling','root','root','owner','w','p',1,'running','now');
    INSERT INTO collaboration_tree_controls(root_session_id,state) VALUES('root','active');
    INSERT INTO collaboration_spawns(id,parent_thread_id,child_thread_id,source_input_id,source_native_tool_task_id,source_generation_task_id,source_call_id,request_id,request_digest,context_mode,context_digest,grant_digest,state,created_at,updated_at)
    VALUES('spawn','root','child','i','1','2','call','spawn','digest','none','digest','digest','submitted','now','now');`);
  bindCollaborationMailboxDatabase(db);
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
    sourceCallId: 'call',
    kind: 'MESSAGE' as const,
    content: 'working',
    epoch: 0,
    now: 10000,
  };
  try {
    const first = admitCollaborationMessage(args);
    expect(first.state).toBe('admitted');
    expect(admitCollaborationMessage(args).id).toBe(first.id);
    expect(() =>
      admitCollaborationMessage({ ...args, content: 'different' }),
    ).toThrow('conflict');
    expect(() =>
      admitCollaborationMessage({ ...args, receiverSessionId: 'sibling' }),
    ).toThrow();
    expect(() =>
      admitCollaborationMessage({ ...args, receiverSessionId: 'child' }),
    ).toThrow();
    expect(() =>
      admitCollaborationMessage({ ...args, ownerId: 'other' }),
    ).toThrow();
    expect(() =>
      admitCollaborationMessage({ ...args, sourceSubmissionId: 2 }),
    ).toThrow();
    expect(() =>
      admitCollaborationMessage({
        ...args,
        sourceCallId: 'large',
        content: '🚀'.repeat(1025),
      }),
    ).toThrow();
    expect(() =>
      db
        .prepare('UPDATE collaboration_messages SET payload=? WHERE id=?')
        .run('altered', first.id),
    ).toThrow();
    for (let i = 0; i < 9; i++)
      admitCollaborationMessage({ ...args, sourceCallId: `call${i}` });
    expect(() =>
      admitCollaborationMessage({ ...args, sourceCallId: 'overflow' }),
    ).toThrow('budget');
    const later = admitCollaborationMessage({
      ...args,
      sourceCallId: 'later',
      now: 11001,
    });
    expect(later.sequence).toBeGreaterThan(first.sequence);
    const firstRow = db
      .prepare(
        'SELECT delivery_request_id FROM collaboration_messages WHERE id=?',
      )
      .get(first.id) as { delivery_request_id: string };
    expect(() =>
      transitionMailboxMessage({
        id: first.id,
        from: 'admitted',
        to: 'submitted',
        submissionId: 77,
        now: 11001,
      }),
    ).toThrow('receipt');
    db.prepare(
      `INSERT INTO product_session_inputs(id,session_id,request_id,submission_id) VALUES ('recipient','root',?,77)`,
    ).run(firstRow.delivery_request_id);
    expect(() =>
      transitionMailboxMessage({
        id: later.id,
        from: 'admitted',
        to: 'submitted',
        submissionId: 77,
        now: 11001,
      }),
    ).toThrow('order');
    transitionMailboxMessage({
      id: first.id,
      from: 'admitted',
      to: 'submitted',
      submissionId: 77,
      now: 11001,
    });
    transitionMailboxMessage({
      id: first.id,
      from: 'submitted',
      to: 'uncertain',
      now: 11001,
    });
    expect(() =>
      transitionMailboxMessage({
        id: first.id,
        from: 'uncertain',
        to: 'submitted',
        submissionId: 78,
        now: 11001,
      }),
    ).toThrow('receipt');
    transitionMailboxMessage({
      id: first.id,
      from: 'uncertain',
      to: 'submitted',
      submissionId: 77,
      now: 11001,
    });
    expect(() =>
      db
        .prepare(
          'UPDATE collaboration_messages SET recipient_submission_id=78 WHERE id=?',
        )
        .run(first.id),
    ).toThrow();
    transitionMailboxMessage({
      id: first.id,
      from: 'submitted',
      to: 'consumed',
      now: 11001,
    });
    transitionMailboxMessage({
      id: first.id,
      from: 'consumed',
      to: 'completed',
      now: 11001,
    });
    expect(
      db
        .prepare('SELECT retry_count FROM collaboration_messages WHERE id=?')
        .get(first.id),
    ).toEqual({ retry_count: 1 });
    expect(
      db
        .prepare(
          'SELECT to_state FROM collaboration_message_events WHERE message_id=? ORDER BY sequence',
        )
        .all(first.id),
    ).toEqual(
      [
        'admitted',
        'submitted',
        'uncertain',
        'submitted',
        'consumed',
        'completed',
      ].map((to_state) => ({ to_state })),
    );
    expect(() =>
      db
        .prepare('DELETE FROM collaboration_message_events WHERE message_id=?')
        .run(first.id),
    ).toThrow('immutable');
    expect(() =>
      transitionMailboxMessage({
        id: first.id,
        from: 'submitted',
        to: 'consumed',
        now: 11001,
      }),
    ).toThrow('state');
    expect(() =>
      transitionMailboxMessage({
        id: later.id,
        from: 'admitted',
        to: 'expired',
        now: 11001,
      }),
    ).toThrow('deadline');
    transitionMailboxMessage({
      id: later.id,
      from: 'admitted',
      to: 'expired',
      now: 140000,
    });
    expect(() =>
      admitCollaborationMessage({
        ...args,
        sourceCallId: 'final',
        kind: 'FINAL',
      }),
    ).toThrow('Final proof');

    db.exec(`INSERT INTO product_session_inputs(id,session_id,request_id,submission_id) VALUES('root-input','root','root-request',2);
      INSERT INTO collaboration_spawns(id,parent_thread_id,child_thread_id,source_input_id,source_native_tool_task_id,source_generation_task_id,source_call_id,request_id,request_digest,context_mode,context_digest,grant_digest,state,created_at,updated_at)
      VALUES('spawn2','root','sibling','root-input','5','6','spawn2','spawn2','digest','none','digest','digest','submitted','now','now')`);
    const rootArgs = {
      ...args,
      senderSessionId: 'root',
      receiverSessionId: 'child',
      sourceInputId: 'root-input',
      sourceRequestId: 'root-request',
      sourceSubmissionId: 2,
      sourceToolTaskId: '5',
      sourceGenerationId: '6',
      sourceCallId: 'reply',
      replyTo: first.id,
      now: 13000,
    };
    const reply = admitCollaborationMessage(rootArgs);
    const sibling = admitCollaborationMessage({
      ...rootArgs,
      receiverSessionId: 'sibling',
      sourceCallId: 'to-sibling',
      replyTo: undefined,
      now: 14001,
    });
    expect(sibling.sequence).toBeGreaterThan(reply.sequence);
    expect(() =>
      admitCollaborationMessage({
        ...args,
        sourceCallId: 'second-hop',
        replyTo: reply.id,
        now: 15002,
      }),
    ).toThrow('reply');
    db.exec(
      "UPDATE collaboration_threads SET status='completed' WHERE thread_id='child'",
    );
    expect(
      admitCollaborationMessage({
        ...rootArgs,
        kind: 'FOLLOWUP',
        sourceCallId: 'resume',
        replyTo: undefined,
        now: 16003,
      }).state,
    ).toBe('admitted');
    expect(
      admitCollaborationMessage({
        ...rootArgs,
        kind: 'MESSAGE',
        sourceCallId: 'completed-message',
        replyTo: undefined,
        now: 17004,
      }).state,
    ).toBe('admitted');
    db.exec(
      "UPDATE collaboration_threads SET status='cancelled' WHERE thread_id='child'",
    );
    expect(() =>
      admitCollaborationMessage({
        ...rootArgs,
        kind: 'FOLLOWUP',
        sourceCallId: 'cancelled-followup',
        replyTo: undefined,
        now: 18005,
      }),
    ).toThrow('authority');
    db.exec(
      "UPDATE collaboration_threads SET status='running' WHERE thread_id='child'",
    );
    let admittedCount = 0;
    for (let i = 0; i < 100; i++) {
      try {
        admitCollaborationMessage({
          ...args,
          sourceCallId: `fill${i}`,
          content: 'x'.repeat(4096),
          now: 20000 + i * 1001,
        });
        admittedCount++;
      } catch (error) {
        expect(String(error)).toContain('budget');
        break;
      }
    }
    expect(admittedCount).toBeGreaterThan(1);
    db.prepare(
      "INSERT INTO collaboration_final_reservations VALUES ('i','root','child','reserved')",
    ).run();
    const finalText = 'done';
    const digest = createHash('sha256').update(finalText).digest('hex');
    db.exec(
      "UPDATE product_session_inputs SET state='completed' WHERE id='i'; UPDATE collaboration_threads SET status='running' WHERE thread_id='child'",
    );
    db.prepare('INSERT INTO product_input_task_sources VALUES (?,?,?,?,?)').run(
      'i',
      'child',
      8,
      9,
      digest,
    );
    const final = admitCollaborationMessage({
      ...args,
      kind: 'FINAL',
      sourceToolTaskId: 'final:i',
      sourceCallId: 'final:i',
      sourceGenerationId: '8',
      content: finalText,
      finalProof: { answerEntryId: 9, resultDigest: digest, truncated: false },
      now: 200000,
    });
    expect(final.state).toBe('admitted');
    expect(
      admitCollaborationMessage({
        ...args,
        kind: 'FINAL',
        sourceToolTaskId: 'final:i',
        sourceCallId: 'final:i',
        sourceGenerationId: '8',
        content: finalText,
        finalProof: {
          answerEntryId: 9,
          resultDigest: digest,
          truncated: false,
        },
        now: 200001,
      }).id,
    ).toBe(final.id);
    db.prepare(
      "INSERT INTO product_session_inputs(id,session_id,request_id,submission_id,state) VALUES('i2','child','req2',3,'completed')",
    ).run();
    db.prepare('INSERT INTO product_input_task_sources VALUES (?,?,?,?,?)').run(
      'i2',
      'child',
      10,
      11,
      digest,
    );
    db.prepare(
      "INSERT INTO collaboration_final_reservations VALUES ('i2','root','child','reserved')",
    ).run();
    const nextFinal = admitCollaborationMessage({
      ...args,
      sourceInputId: 'i2',
      sourceRequestId: 'req2',
      sourceSubmissionId: 3,
      kind: 'FINAL',
      sourceToolTaskId: 'final:i2',
      sourceCallId: 'final:i2',
      sourceGenerationId: '10',
      content: finalText,
      finalProof: { answerEntryId: 11, resultDigest: digest, truncated: false },
      now: 200002,
    });
    expect(nextFinal.id).not.toBe(final.id);
    db.exec("UPDATE collaboration_tree_controls SET state='stopping',epoch=1");
    expect(() =>
      admitCollaborationMessage({
        ...args,
        sourceCallId: 'stopped',
        now: 12000,
      }),
    ).toThrow();
  } finally {
    bindCollaborationMailboxDatabase(null);
    db.close();
  }
});
