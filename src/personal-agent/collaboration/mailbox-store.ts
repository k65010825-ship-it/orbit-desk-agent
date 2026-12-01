import { createHash, randomUUID } from 'node:crypto';

interface Database {
  prepare(sql: string): {
    get(...args: unknown[]): unknown;
    all(...args: unknown[]): unknown[];
    run(...args: unknown[]): { changes: number };
  };
  transaction<T>(fn: () => T): () => T;
}
let database: Database | null = null;
export function bindCollaborationMailboxDatabase(value: Database | null) {
  database = value;
}
function db(): Database {
  if (!database) throw new Error('Mailbox database unavailable');
  return database;
}

type Message = {
  id: string;
  sequence: number;
  sender_session_id: string;
  receiver_session_id: string;
  source_input_id: string;
  source_generation_id: string;
  kind: string;
  payload_digest: string;
  in_reply_to: string | null;
  state: string;
  deadline_at: number;
  final_answer_entry_id: number | null;
  final_result_digest: string | null;
  final_truncated: number;
};
export type MailboxAdmission = {
  rootSessionId: string;
  senderSessionId: string;
  receiverSessionId: string;
  ownerId: string;
  sourceInputId: string;
  sourceRequestId: string;
  sourceSubmissionId: number;
  sourceToolTaskId: string;
  sourceGenerationId: string;
  sourceCallId: string;
  kind: 'MESSAGE' | 'FOLLOWUP' | 'FINAL';
  content: string;
  replyTo?: string;
  epoch: number;
  now: number;
  finalProof?: {
    answerEntryId: number;
    resultDigest: string;
    truncated: boolean;
  };
};

/** Internal primitive: all identities must already be verified at the native
 * tool boundary. Live authority must be checked immediately before this call. */
export function admitCollaborationMessage(input: MailboxAdmission): Message {
  const bytes = Buffer.byteLength(input.content, 'utf8');
  if (
    !bytes ||
    bytes > 4096 ||
    input.senderSessionId === input.receiverSessionId
  )
    throw new Error('Invalid mailbox payload or target');
  const digest = createHash('sha256').update(input.content).digest('hex');
  if ((input.kind === 'FINAL') !== !!input.finalProof)
    throw new Error('Final proof required');
  const conn = db();
  return conn.transaction(() => {
    const allowed = conn
      .prepare(
        `SELECT s.thread_id FROM collaboration_threads s
      JOIN collaboration_threads r ON r.thread_id=?
      JOIN collaboration_tree_controls c ON c.root_session_id=s.root_session_id
      JOIN collaboration_spawns p ON p.parent_thread_id=s.root_session_id
        AND p.child_thread_id=CASE WHEN s.depth=1 THEN s.thread_id ELSE r.thread_id END
        AND p.state IN ('provisioned','submitted')
      JOIN product_session_inputs i ON i.id=? AND i.session_id=s.thread_id AND i.request_id=? AND i.submission_id=?
      WHERE s.thread_id=? AND s.root_session_id=? AND r.root_session_id=s.root_session_id
        AND s.owner_user_id=? AND r.owner_user_id=s.owner_user_id
        AND ((s.depth=0 AND r.depth=1 AND r.parent_session_id=s.thread_id)
          OR (s.depth=1 AND r.depth=0 AND s.parent_session_id=r.thread_id))
        AND (s.status IN ('ready','running','waiting') OR (?='FINAL' AND s.depth=1 AND s.status='completed'))
        AND (r.status IN ('ready','running','waiting') OR (? IN ('MESSAGE','FOLLOWUP') AND r.depth=1 AND r.status='completed'))
        AND c.state='active' AND c.epoch=? AND (?!='FINAL' OR s.depth=1)
        AND (?!='FOLLOWUP' OR (s.depth=0 AND r.depth=1))`,
      )
      .get(
        input.receiverSessionId,
        input.sourceInputId,
        input.sourceRequestId,
        input.sourceSubmissionId,
        input.senderSessionId,
        input.rootSessionId,
        input.ownerId,
        input.kind,
        input.kind,
        input.epoch,
        input.kind,
        input.kind,
      );
    if (!allowed) throw new Error('Mailbox authority unavailable');
    if (input.kind === 'FINAL') {
      const proof = conn
        .prepare(
          `SELECT x.input_id FROM product_input_task_sources x
        JOIN product_session_inputs i ON i.id=x.input_id AND i.session_id=x.session_id
        WHERE x.input_id=? AND x.session_id=? AND x.task_id=? AND x.answer_entry_id=? AND x.result_digest=? AND i.state='completed'`,
        )
        .get(
          input.sourceInputId,
          input.senderSessionId,
          Number(input.sourceGenerationId),
          input.finalProof!.answerEntryId,
          input.finalProof!.resultDigest,
        );
      if (!proof) throw new Error('Committed final unavailable');
    }
    const old = conn
      .prepare(
        `SELECT * FROM collaboration_messages WHERE sender_session_id=? AND source_tool_task_id=? AND source_call_id=?`,
      )
      .get(
        input.senderSessionId,
        input.sourceToolTaskId,
        input.sourceCallId,
      ) as Message | undefined;
    if (old) {
      if (
        old.receiver_session_id !== input.receiverSessionId ||
        old.source_input_id !== input.sourceInputId ||
        old.source_generation_id !== input.sourceGenerationId ||
        old.kind !== input.kind ||
        old.payload_digest !== digest ||
        old.in_reply_to !== (input.replyTo ?? null) ||
        old.final_answer_entry_id !==
          (input.finalProof?.answerEntryId ?? null) ||
        old.final_result_digest !== (input.finalProof?.resultDigest ?? null) ||
        old.final_truncated !== (input.finalProof?.truncated ? 1 : 0)
      )
        throw new Error('Mailbox request conflict');
      return old;
    }
    if (input.replyTo) {
      const reply = conn
        .prepare(
          `SELECT id FROM collaboration_messages WHERE id=? AND root_session_id=?
        AND sender_session_id=? AND receiver_session_id=? AND in_reply_to IS NULL`,
        )
        .get(
          input.replyTo,
          input.rootSessionId,
          input.receiverSessionId,
          input.senderSessionId,
        );
      if (!reply) throw new Error('Mailbox reply target unavailable');
    }
    const usage = conn
      .prepare(
        `SELECT COUNT(*) AS rate, COALESCE(SUM(payload_bytes),0) AS bytes
      FROM collaboration_messages WHERE root_session_id=?`,
      )
      .get(input.rootSessionId) as { rate: number; bytes: number };
    const threadUsage = conn
      .prepare(
        `SELECT COALESCE(SUM(payload_bytes),0) AS bytes FROM collaboration_messages
      WHERE sender_session_id=? OR receiver_session_id=?`,
      )
      .get(input.senderSessionId, input.senderSessionId) as { bytes: number };
    const recipientUsage = conn
      .prepare(
        `SELECT COALESCE(SUM(payload_bytes),0) AS bytes FROM collaboration_messages
        WHERE sender_session_id=? OR receiver_session_id=?`,
      )
      .get(input.receiverSessionId, input.receiverSessionId) as {
      bytes: number;
    };
    const rate = conn
      .prepare(
        `SELECT COUNT(*) AS n FROM collaboration_messages WHERE root_session_id=? AND created_at>?`,
      )
      .get(input.rootSessionId, input.now - 1000) as { n: number };
    const reserved = conn
      .prepare(
        `SELECT
      SUM(CASE WHEN root_session_id=? THEN 1 ELSE 0 END) AS tree_count,
      SUM(CASE WHEN root_session_id=? OR child_session_id=? THEN 1 ELSE 0 END) AS sender_count,
      SUM(CASE WHEN root_session_id=? OR child_session_id=? THEN 1 ELSE 0 END) AS receiver_count
      FROM collaboration_final_reservations WHERE state='reserved' AND (? != 'FINAL' OR input_id != ?)`,
      )
      .get(
        input.rootSessionId,
        input.senderSessionId,
        input.senderSessionId,
        input.receiverSessionId,
        input.receiverSessionId,
        input.kind,
        input.sourceInputId,
      ) as {
      tree_count: number | null;
      sender_count: number | null;
      receiver_count: number | null;
    };
    if (
      input.kind === 'FINAL' &&
      !conn
        .prepare(
          `SELECT 1 FROM collaboration_final_reservations
      WHERE input_id=? AND root_session_id=? AND child_session_id=? AND state='reserved'`,
        )
        .get(input.sourceInputId, input.rootSessionId, input.senderSessionId)
    )
      throw new Error('Final capacity reservation unavailable');
    if (
      (input.kind !== 'FINAL' && rate.n >= 10) ||
      usage.bytes + bytes + (reserved.tree_count ?? 0) * 4096 > 1024 * 1024 ||
      threadUsage.bytes + bytes + (reserved.sender_count ?? 0) * 4096 >
        256 * 1024 ||
      recipientUsage.bytes + bytes + (reserved.receiver_count ?? 0) * 4096 >
        256 * 1024
    )
      throw new Error('Mailbox budget exhausted');
    const id = randomUUID();
    conn
      .prepare(
        `INSERT INTO collaboration_messages(id,root_session_id,sender_session_id,receiver_session_id,
      source_input_id,source_tool_task_id,source_generation_id,source_call_id,in_reply_to,kind,payload,payload_digest,
      payload_bytes,final_answer_entry_id,final_result_digest,final_truncated,delivery_policy,state,delivery_request_id,created_at,deadline_at,cancel_epoch)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'admitted',?,?,?,?)`,
      )
      .run(
        id,
        input.rootSessionId,
        input.senderSessionId,
        input.receiverSessionId,
        input.sourceInputId,
        input.sourceToolTaskId,
        input.sourceGenerationId,
        input.sourceCallId,
        input.replyTo ?? null,
        input.kind,
        input.content,
        digest,
        bytes,
        input.finalProof?.answerEntryId ?? null,
        input.finalProof?.resultDigest ?? null,
        input.finalProof?.truncated ? 1 : 0,
        input.kind === 'MESSAGE'
          ? 'passive'
          : input.kind === 'FINAL'
            ? 'final_notice'
            : 'wake_if_idle',
        `collaboration:${id}`,
        input.now,
        input.now + 120000,
        input.epoch,
      );
    if (input.kind === 'FINAL')
      conn
        .prepare(
          "UPDATE collaboration_final_reservations SET state='redeemed' WHERE input_id=? AND state='reserved'",
        )
        .run(input.sourceInputId);
    conn
      .prepare(
        "INSERT INTO collaboration_message_events(message_id,from_state,to_state,occurred_at) VALUES (?,NULL,'admitted',?)",
      )
      .run(id, input.now);
    return conn
      .prepare('SELECT * FROM collaboration_messages WHERE id=?')
      .get(id) as Message;
  })();
}

export function mailboxThreadContext(sessionId: string, ownerId: string) {
  return db()
    .prepare(
      `SELECT t.root_session_id,c.epoch,c.state FROM collaboration_threads t
    JOIN collaboration_tree_controls c ON c.root_session_id=t.root_session_id
    WHERE t.thread_id=? AND t.owner_user_id=?`,
    )
    .get(sessionId, ownerId) as
    | { root_session_id: string; epoch: number; state: string }
    | undefined;
}

/** Projection for the already authorized tree. No payloads are returned. */
export function listMailboxThreads(root: string, owner: string) {
  return db()
    .prepare(
      `SELECT t.thread_id AS session_id,t.parent_session_id,t.status,
    COALESCE((SELECT strftime('%Y-%m-%dT%H:%M:%fZ',MAX(m.created_at)/1000.0,'unixepoch')
      FROM collaboration_messages m WHERE m.sender_session_id=t.thread_id OR m.receiver_session_id=t.thread_id),t.created_at) AS last_activity_at
    FROM collaboration_threads t WHERE t.root_session_id=? AND t.owner_user_id=?
    ORDER BY depth,created_at,thread_id`,
    )
    .all(root, owner);
}

/** CAS only: D must serialize delivery per recipient and reauthorize at the
 * external effect boundary. A lost acknowledgement stays uncertain until a
 * matching Product Input is recovered; this function does not submit input. */
export function transitionMailboxMessage(input: {
  id: string;
  from: 'admitted' | 'submitted' | 'uncertain' | 'consumed';
  to:
    | 'submitted'
    | 'consumed'
    | 'completed'
    | 'uncertain'
    | 'cancelled'
    | 'expired';
  now: number;
  submissionId?: number;
  reason?: 'lost_ack' | 'reconciled' | 'stop' | 'deadline';
}) {
  const allowed: Record<string, readonly string[]> = {
    admitted: ['submitted', 'uncertain', 'cancelled', 'expired'],
    submitted: ['consumed', 'uncertain', 'cancelled'],
    uncertain: ['submitted', 'cancelled'],
    consumed: ['completed'],
  };
  if (!allowed[input.from].includes(input.to))
    throw new Error('Invalid mailbox transition');
  const conn = db();
  return conn.transaction(() => {
    const row = conn
      .prepare('SELECT * FROM collaboration_messages WHERE id=?')
      .get(input.id) as
      | (Message & {
          root_session_id: string;
          delivery_request_id: string;
          deadline_at: number;
          cancel_epoch: number;
          recipient_submission_id: number | null;
        })
      | undefined;
    if (!row || row.state !== input.from)
      throw new Error('Mailbox state changed');
    if (input.to === 'expired' && input.now < row.deadline_at)
      throw new Error('Mailbox deadline not reached');
    if (input.to === 'submitted') {
      if (input.from === 'admitted' && input.now >= row.deadline_at)
        throw new Error('Mailbox expired');
      const control = conn
        .prepare(
          `SELECT 1 FROM collaboration_tree_controls WHERE root_session_id=? AND state='active' AND epoch=?`,
        )
        .get(row.root_session_id, row.cancel_epoch);
      const earlier = conn
        .prepare(
          `SELECT 1 FROM collaboration_messages m
        LEFT JOIN collaboration_delivery_receipts d ON d.message_id=m.id
        WHERE m.receiver_session_id=? AND m.sequence<?
        AND (m.state IN ('admitted','uncertain') OR (m.state='submitted'
          AND COALESCE(d.state,'') NOT IN ('placed','consumed','completed'))) LIMIT 1`,
        )
        .get(row.receiver_session_id, row.sequence);
      if (!control || earlier)
        throw new Error('Mailbox delivery fenced or out of order');
      if (!input.submissionId || !Number.isSafeInteger(input.submissionId))
        throw new Error('Native receipt required');
      const receipt = conn
        .prepare(
          `SELECT id FROM product_session_inputs WHERE session_id=? AND request_id=? AND submission_id=?`,
        )
        .get(
          row.receiver_session_id,
          row.delivery_request_id,
          input.submissionId,
        );
      if (
        !receipt ||
        (row.recipient_submission_id !== null &&
          row.recipient_submission_id !== input.submissionId)
      )
        throw new Error('Native receipt mismatch');
    }
    const change = conn
      .prepare(
        `UPDATE collaboration_messages SET state=?,recipient_submission_id=COALESCE(recipient_submission_id,?),retry_count=retry_count+?
      WHERE id=? AND state=?`,
      )
      .run(
        input.to,
        input.to === 'submitted' ? input.submissionId : null,
        input.to === 'uncertain' ? 1 : 0,
        input.id,
        input.from,
      );
    if (change.changes !== 1) throw new Error('Mailbox state changed');
    conn
      .prepare(
        'INSERT INTO collaboration_message_events(message_id,from_state,to_state,occurred_at,submission_id,reason) VALUES (?,?,?,?,?,?)',
      )
      .run(
        input.id,
        input.from,
        input.to,
        input.now,
        input.submissionId ?? null,
        input.reason ?? null,
      );
  })();
}

/** Host-only queue read; caller must reauthorize the recipient and sender and
 * serialize delivery. Includes blocked/uncertain rows so they cannot be
 * skipped when choosing the next effect. */
export function readMailboxDeliveryQueue(
  receiverSessionId: string,
  ownerId: string,
) {
  return db()
    .prepare(
      `SELECT m.*, CASE WHEN d.state IN ('placed','consumed','completed') THEN 1 ELSE 0 END AS nativePlaced
    FROM collaboration_messages m
    JOIN collaboration_threads r ON r.thread_id=m.receiver_session_id
    LEFT JOIN collaboration_delivery_receipts d ON d.message_id=m.id
    WHERE m.receiver_session_id=? AND r.owner_user_id=?
      AND m.state IN ('admitted','submitted','uncertain','consumed')
    ORDER BY m.sequence`,
    )
    .all(receiverSessionId, ownerId);
}

/** Freeze a passive native write before crossing the SQLite/Pi boundary. The
 * caller rechecks both live session authorities immediately before submission. */
export function prepareCollaborationWrite(input: {
  messageId: string;
  ownerId: string;
  now: number;
}) {
  const conn = db();
  return conn.transaction(() => {
    const row = conn
      .prepare(
        `
      SELECT m.*, c.state AS control_state, c.epoch AS current_epoch
      FROM collaboration_messages m
      JOIN collaboration_threads r ON r.thread_id=m.receiver_session_id AND r.owner_user_id=?
      JOIN collaboration_threads s ON s.thread_id=m.sender_session_id AND s.owner_user_id=r.owner_user_id
      JOIN collaboration_tree_controls c ON c.root_session_id=m.root_session_id
      WHERE m.id=? AND s.status IN ('ready','running','waiting','completed')
        AND r.status IN ('ready','running','waiting','completed')`,
      )
      .get(input.ownerId, input.messageId) as
      | {
          id: string;
          sequence: number;
          kind: 'MESSAGE' | 'FINAL';
          sender_session_id: string;
          receiver_session_id: string;
          payload: string;
          created_at: number;
          deadline_at: number;
          delivery_request_id: string;
          cancel_epoch: number;
          current_epoch: number;
          control_state: string;
          state: string;
        }
      | undefined;
    if (
      !row ||
      !['MESSAGE', 'FINAL'].includes(row.kind) ||
      row.control_state !== 'active' ||
      row.current_epoch !== row.cancel_epoch ||
      !['admitted', 'uncertain', 'submitted'].includes(row.state)
    )
      throw new Error('Delivery authority unavailable');
    const existing = conn
      .prepare(
        'SELECT * FROM collaboration_delivery_receipts WHERE message_id=?',
      )
      .get(row.id) as
      | {
          request_id: string;
          binding: string;
          state: string;
          native_submission_id: number | null;
        }
      | undefined;
    if (existing)
      return { ...existing, receiver_session_id: row.receiver_session_id };
    if (row.state !== 'admitted' || input.now >= row.deadline_at)
      throw new Error('Delivery intent unavailable');
    const earlier = conn
      .prepare(
        `
      SELECT 1 FROM collaboration_messages m
      LEFT JOIN collaboration_delivery_receipts d ON d.message_id=m.id
      WHERE m.receiver_session_id=? AND m.sequence<? AND
        (m.state IN ('admitted','uncertain') OR
         (m.state='submitted' AND COALESCE(d.state,'') NOT IN ('placed','consumed','completed')))
      LIMIT 1`,
      )
      .get(row.receiver_session_id, row.sequence);
    if (earlier) throw new Error('Delivery order changed');
    const peer = {
      messageId: row.id,
      senderSessionId: row.sender_session_id,
      kind: row.kind,
      content: row.payload,
      createdAt: row.created_at,
    };
    const binding = JSON.stringify({ type: 'collaboration-write', peer });
    conn
      .prepare(
        `INSERT INTO collaboration_delivery_receipts
      (message_id,receiver_session_id,request_id,binding,state,created_at)
      VALUES (?,?,?,?,'intent',?)`,
      )
      .run(
        row.id,
        row.receiver_session_id,
        row.delivery_request_id,
        binding,
        input.now,
      );
    const updated = conn
      .prepare(
        "UPDATE collaboration_messages SET state='uncertain',retry_count=retry_count+1 WHERE id=? AND state='admitted'",
      )
      .run(row.id);
    if (updated.changes !== 1) throw new Error('Delivery state changed');
    conn
      .prepare(
        `INSERT INTO collaboration_message_events(message_id,from_state,to_state,occurred_at,reason)
      VALUES (?,'admitted','uncertain',?,'lost_ack')`,
      )
      .run(row.id, input.now);
    return {
      request_id: row.delivery_request_id,
      binding,
      state: 'intent',
      native_submission_id: null,
      receiver_session_id: row.receiver_session_id,
    };
  })();
}

/** Only the host adapter may supply these IDs after native identity checks.
 * Native placement is deliberately distinct from model consumption. */
export function recordCollaborationWrite(input: {
  messageId: string;
  submissionId: number;
  entryId?: number;
  now: number;
}) {
  if (
    !Number.isSafeInteger(input.submissionId) ||
    input.submissionId <= 0 ||
    (input.entryId !== undefined &&
      (!Number.isSafeInteger(input.entryId) || input.entryId <= 0))
  )
    throw new Error('Invalid native delivery receipt');
  const conn = db();
  return conn.transaction(() => {
    const row = conn
      .prepare(
        `SELECT d.*,m.state AS message_state FROM collaboration_delivery_receipts d
      JOIN collaboration_messages m ON m.id=d.message_id WHERE d.message_id=?`,
      )
      .get(input.messageId) as
      | {
          native_submission_id: number | null;
          native_entry_id: number | null;
          state: string;
          message_state: string;
        }
      | undefined;
    if (
      !row ||
      !['intent', 'uncertain', 'accepted', 'placed'].includes(row.state) ||
      (row.native_submission_id !== null &&
        row.native_submission_id !== input.submissionId) ||
      (row.native_entry_id !== null &&
        input.entryId !== undefined &&
        row.native_entry_id !== input.entryId)
    )
      throw new Error('Delivery receipt mismatch');
    conn
      .prepare(
        `UPDATE collaboration_delivery_receipts SET
      native_submission_id=COALESCE(native_submission_id,?),native_entry_id=COALESCE(native_entry_id,?),
      state=CASE WHEN ? IS NOT NULL OR state='placed' THEN 'placed' ELSE 'accepted' END
      WHERE message_id=?`,
      )
      .run(
        input.submissionId,
        input.entryId ?? null,
        input.entryId ?? null,
        input.messageId,
      );
    if (row.message_state === 'uncertain') {
      conn
        .prepare(
          "UPDATE collaboration_messages SET state='submitted',recipient_submission_id=? WHERE id=? AND state='uncertain'",
        )
        .run(input.submissionId, input.messageId);
      conn
        .prepare(
          `INSERT INTO collaboration_message_events(message_id,from_state,to_state,occurred_at,submission_id,reason)
        VALUES (?,'uncertain','submitted',?,?,'reconciled')`,
        )
        .run(input.messageId, input.now, input.submissionId);
    } else if (row.message_state !== 'submitted')
      throw new Error('Delivery message state changed');
  })();
}

export function collaborationDeliveryIntent(
  receiverSessionId: string,
  requestId: string,
) {
  return db()
    .prepare(
      `SELECT * FROM collaboration_delivery_receipts WHERE receiver_session_id=? AND request_id=?`,
    )
    .get(receiverSessionId, requestId) as
    | { binding: string; state: string }
    | undefined;
}

/** Internal lookup of a frozen peer followup, never an identity supplied by a client. */
export function collaborationFollowupForRequest(
  sessionId: string,
  requestId: string,
) {
  return db()
    .prepare(
      `SELECT m.* FROM collaboration_messages m
    JOIN collaboration_threads r ON r.thread_id=m.receiver_session_id AND r.depth=1
    JOIN collaboration_threads s ON s.thread_id=m.sender_session_id AND s.depth=0 AND r.parent_session_id=s.thread_id
    JOIN collaboration_tree_controls c ON c.root_session_id=m.root_session_id
    WHERE m.receiver_session_id=? AND m.delivery_request_id=? AND m.kind='FOLLOWUP'
      AND m.state IN ('admitted','uncertain','submitted','consumed','completed')
      AND c.state='active' AND c.epoch=m.cancel_epoch`,
    )
    .get(sessionId, requestId) as
    | {
        id: string;
        sender_session_id: string;
        receiver_session_id: string;
        delivery_request_id: string;
        payload: string;
        state:
          | 'admitted'
          | 'uncertain'
          | 'submitted'
          | 'consumed'
          | 'completed';
      }
    | undefined;
}

/** Freeze the oldest passive entries and one explicit followup as one native
 * input. This is used when the child is idle: no passive entry wakes it, and
 * all content remains ordered ahead of the explicit followup. */
export function prepareCollaborationWakeBatch(input: {
  receiverSessionId: string;
  ownerId: string;
  messageIds: string[];
  now: number;
}) {
  if (!input.messageIds.length) throw new Error('Empty delivery batch');
  const conn = db();
  return conn.transaction(() => {
    const rows = conn
      .prepare(
        `SELECT m.* FROM collaboration_messages m
      JOIN collaboration_threads r ON r.thread_id=m.receiver_session_id AND r.owner_user_id=?
      JOIN collaboration_tree_controls c ON c.root_session_id=m.root_session_id AND c.state='active' AND c.epoch=m.cancel_epoch
      JOIN collaboration_threads s ON s.thread_id=m.sender_session_id AND s.owner_user_id=r.owner_user_id
        AND s.status IN ('ready','running','waiting','completed')
      LEFT JOIN collaboration_delivery_receipts d ON d.message_id=m.id
      WHERE m.receiver_session_id=? AND (m.state IN ('admitted','uncertain') OR
        (m.state='submitted' AND COALESCE(d.state,'') NOT IN ('placed','consumed','completed')))
      ORDER BY m.sequence`,
      )
      .all(input.ownerId, input.receiverSessionId) as Array<{
      id: string;
      kind: string;
      state: string;
      sender_session_id: string;
      payload: string;
      created_at: number;
      deadline_at: number;
      delivery_request_id: string;
    }>;
    const chosen = rows.slice(0, input.messageIds.length);
    if (
      chosen.length !== input.messageIds.length ||
      chosen.some((row, index) => row.id !== input.messageIds[index]) ||
      chosen.at(-1)?.kind !== 'FOLLOWUP' ||
      chosen.slice(0, -1).some((row) => row.kind !== 'MESSAGE')
    )
      throw new Error('Delivery batch order changed');
    const last = chosen[chosen.length - 1];
    const prior = conn
      .prepare(
        'SELECT binding FROM collaboration_delivery_receipts WHERE message_id=?',
      )
      .get(last.id) as { binding: string } | undefined;
    if (prior) {
      const parsed = JSON.parse(prior.binding) as {
        type: string;
        messageIds: string[];
      };
      if (
        parsed.type !== 'collaboration-followup-batch' ||
        JSON.stringify(parsed.messageIds) !== JSON.stringify(input.messageIds)
      )
        throw new Error('Delivery batch identity changed');
      return { binding: prior.binding, requestId: last.delivery_request_id };
    }
    if (
      chosen.some(
        (row) => row.state !== 'admitted' || row.deadline_at <= input.now,
      )
    )
      throw new Error('Delivery batch unavailable');
    const binding = JSON.stringify({
      type: 'collaboration-followup-batch',
      nativeRequestId: last.delivery_request_id,
      messageIds: chosen.map((row) => row.id),
      messages: chosen.map((row) => ({
        messageId: row.id,
        senderSessionId: row.sender_session_id,
        kind: row.kind,
        content: row.payload,
        createdAt: row.created_at,
      })),
    });
    for (const row of chosen) {
      conn
        .prepare(
          `INSERT INTO collaboration_delivery_receipts(message_id,receiver_session_id,request_id,binding,state,created_at)
        VALUES (?,?,?,?,'intent',?)`,
        )
        .run(
          row.id,
          input.receiverSessionId,
          row.delivery_request_id,
          binding,
          input.now,
        );
      if (
        conn
          .prepare(
            "UPDATE collaboration_messages SET state='uncertain',retry_count=retry_count+1 WHERE id=? AND state='admitted'",
          )
          .run(row.id).changes !== 1
      )
        throw new Error('Delivery batch state changed');
      conn
        .prepare(
          `INSERT INTO collaboration_message_events(message_id,from_state,to_state,occurred_at,reason)
        VALUES (?,'admitted','uncertain',?,'lost_ack')`,
        )
        .run(row.id, input.now);
    }
    return { binding, requestId: last.delivery_request_id };
  })();
}

export function collaborationFollowupEntry(
  sessionId: string,
  requestId: string,
) {
  const peer = collaborationFollowupForRequest(sessionId, requestId);
  if (!peer) return undefined;
  const receipt = collaborationDeliveryIntent(sessionId, requestId);
  const parsed = receipt
    ? (JSON.parse(receipt.binding) as { type: string; messageIds?: string[] })
    : undefined;
  const messageIds =
    parsed?.type === 'collaboration-followup-batch'
      ? parsed.messageIds
      : [peer.id];
  if (!messageIds?.length || messageIds.at(-1) !== peer.id)
    throw new Error('Followup delivery identity changed');
  return {
    kind: 'opendot.collaboration',
    data: {
      messageId: peer.id,
      senderSessionId: peer.sender_session_id,
      kind: 'FOLLOWUP',
      messageIds,
    },
  };
}

/** Pending passive writes affected by a frozen stop, including lost ACKs. */
export function collaborationStopPendingWrites(
  root: string,
  ownerId: string,
  child?: string,
) {
  return db()
    .prepare(
      `SELECT d.message_id,d.receiver_session_id,d.request_id,d.binding,d.native_submission_id
    FROM collaboration_delivery_receipts d JOIN collaboration_messages m ON m.id=d.message_id
    JOIN collaboration_threads r ON r.thread_id=m.receiver_session_id AND r.owner_user_id=?
    WHERE m.root_session_id=? AND (? IS NULL OR m.sender_session_id=? OR m.receiver_session_id=?)
      AND d.state IN ('intent','accepted','uncertain')`,
    )
    .all(ownerId, root, child ?? null, child ?? null, child ?? null) as Array<{
    message_id: string;
    receiver_session_id: string;
    request_id: string;
    binding: string;
    native_submission_id: number | null;
  }>;
}
export function cancelCollaborationWriteReceipt(
  messageId: string,
  now: number,
) {
  const conn = db();
  return conn.transaction(() => {
    const row = conn
      .prepare(
        `SELECT m.state AS message_state,d.state AS receipt_state FROM collaboration_messages m
      JOIN collaboration_delivery_receipts d ON d.message_id=m.id WHERE m.id=?`,
      )
      .get(messageId) as
      | { message_state: string; receipt_state: string }
      | undefined;
    if (
      !row ||
      !['intent', 'accepted', 'uncertain'].includes(row.receipt_state) ||
      !['uncertain', 'submitted'].includes(row.message_state)
    )
      throw new Error('Write cancellation state changed');
    conn
      .prepare(
        "UPDATE collaboration_delivery_receipts SET state='cancelled' WHERE message_id=?",
      )
      .run(messageId);
    conn
      .prepare("UPDATE collaboration_messages SET state='cancelled' WHERE id=?")
      .run(messageId);
    conn
      .prepare(
        `INSERT INTO collaboration_message_events(message_id,from_state,to_state,occurred_at,reason)
      VALUES (?,?,'cancelled',?,'stop')`,
      )
      .run(messageId, row.message_state, now);
  })();
}

/** Freeze the passive prefix into one user-requested native input. Returns null
 * while an earlier unresolved or peer wake prevents ordered admission. */
export function freezeUserFollowupBatch(
  id: string,
  ownerId: string,
  now: number,
) {
  const conn = db();
  return conn.transaction(() => {
    const f = conn
      .prepare(
        `SELECT f.* FROM collaboration_user_followups f
      JOIN collaboration_tree_controls c ON c.root_session_id=f.root_session_id AND c.state='active' AND c.epoch=f.epoch
      JOIN collaboration_threads ch ON ch.thread_id=f.child_session_id AND ch.owner_user_id=f.owner_user_id
        AND ch.status IN ('ready','running','waiting','completed')
      WHERE f.id=? AND f.owner_user_id=? AND f.state IN ('queued','uncertain','submitted')`,
      )
      .get(id, ownerId) as
      | {
          id: string;
          child_session_id: string;
          native_request_id: string;
          batch_json: string | null;
          state: string;
        }
      | undefined;
    if (!f) throw new Error('User followup authority unavailable');
    if (f.batch_json !== null) return f.batch_json;
    const rows = conn
      .prepare(
        `SELECT m.* FROM collaboration_messages m
      LEFT JOIN collaboration_delivery_receipts d ON d.message_id=m.id
      WHERE m.receiver_session_id=? AND (m.state IN ('admitted','uncertain') OR
        (m.state='submitted' AND COALESCE(d.state,'') NOT IN ('placed','consumed','completed')))
      ORDER BY m.sequence`,
      )
      .all(f.child_session_id) as Array<{
      id: string;
      kind: string;
      state: string;
      sender_session_id: string;
      payload: string;
      created_at: number;
      deadline_at: number;
      delivery_request_id: string;
    }>;
    // Expire passive entries before deciding whether the explicit user
    // followup can proceed; an expired head must never pin the queue.
    for (const row of rows) {
      if (
        row.state === 'admitted' &&
        row.kind === 'MESSAGE' &&
        row.deadline_at <= now
      ) {
        conn
          .prepare(
            "UPDATE collaboration_messages SET state='expired' WHERE id=? AND state='admitted'",
          )
          .run(row.id);
        conn
          .prepare(
            `INSERT INTO collaboration_message_events(message_id,from_state,to_state,occurred_at,reason)
          VALUES (?,'admitted','expired',?,'deadline')`,
          )
          .run(row.id, now);
      }
    }
    const remaining = rows.filter(
      (row) =>
        !(
          row.state === 'admitted' &&
          row.kind === 'MESSAGE' &&
          row.deadline_at <= now
        ),
    );
    if (remaining.length) return null;
    const messages = remaining.map((row) => ({
      messageId: row.id,
      senderSessionId: row.sender_session_id,
      kind: row.kind,
      content: row.payload,
      createdAt: row.created_at,
    }));
    const batch = JSON.stringify({
      type: 'collaboration-user-batch',
      nativeRequestId: f.native_request_id,
      messageIds: remaining.map((row) => row.id),
      messages,
    });
    for (const row of remaining) {
      conn
        .prepare(
          `INSERT INTO collaboration_delivery_receipts(message_id,receiver_session_id,request_id,binding,state,created_at)
        VALUES (?,?,?,?,'intent',?)`,
        )
        .run(row.id, f.child_session_id, row.delivery_request_id, batch, now);
      if (
        conn
          .prepare(
            "UPDATE collaboration_messages SET state='uncertain',retry_count=retry_count+1 WHERE id=? AND state='admitted'",
          )
          .run(row.id).changes !== 1
      )
        throw new Error('User followup batch changed');
      conn
        .prepare(
          `INSERT INTO collaboration_message_events(message_id,from_state,to_state,occurred_at,reason)
        VALUES (?,'admitted','uncertain',?,'lost_ack')`,
        )
        .run(row.id, now);
    }
    conn
      .prepare(
        "UPDATE collaboration_user_followups SET batch_json=?,state='uncertain' WHERE id=? AND state='queued'",
      )
      .run(batch, id);
    return batch;
  })();
}
export function markUserFollowupSubmitted(id: string, ownerId: string) {
  const changed = db()
    .prepare(
      `UPDATE collaboration_user_followups SET state='submitted' WHERE id=? AND owner_user_id=?
    AND state IN ('uncertain','submitted')`,
    )
    .run(id, ownerId);
  if (changed.changes !== 1) throw new Error('User followup state changed');
}
export function finishUserFollowup(
  id: string,
  ownerId: string,
  inputId: string,
) {
  const conn = db();
  const changed = conn
    .prepare(
      `UPDATE collaboration_user_followups SET state='completed' WHERE id=? AND owner_user_id=?
    AND state IN ('uncertain','submitted') AND EXISTS (
      SELECT 1 FROM product_session_inputs i JOIN product_input_task_sources s ON s.input_id=i.id AND s.session_id=i.session_id
      WHERE i.id=? AND i.session_id=collaboration_user_followups.child_session_id
        AND i.request_id=collaboration_user_followups.native_request_id AND i.state='completed')`,
    )
    .run(id, ownerId, inputId);
  if (changed.changes !== 1)
    throw new Error('User followup completion unavailable');
}

/** Host-only placed writes awaiting a generation context proof. */
export function readPlacedCollaborationWrites(
  sessionId: string,
  ownerId: string,
) {
  return db()
    .prepare(
      `SELECT d.message_id,d.request_id,d.binding,d.native_submission_id,d.native_entry_id,m.sender_session_id
    FROM collaboration_delivery_receipts d
    JOIN collaboration_messages m ON m.id=d.message_id
    JOIN collaboration_threads t ON t.thread_id=d.receiver_session_id AND t.owner_user_id=?
    WHERE d.receiver_session_id=? AND d.state='placed' AND m.state='submitted'`,
    )
    .all(ownerId, sessionId) as Array<{
    message_id: string;
    request_id: string;
    binding: string;
    native_submission_id: number;
    native_entry_id: number;
    sender_session_id: string;
  }>;
}
/** A request context is evidence of visibility, not proof that the
 * generation completed. Retain every attempt; failures may bind a later one. */
export function recordCollaborationConsumption(input: {
  messageId: string;
  ownerId: string;
  generationId: number;
  attempt: number;
  now: number;
}) {
  if (
    !Number.isSafeInteger(input.generationId) ||
    input.generationId <= 0 ||
    !Number.isSafeInteger(input.attempt) ||
    input.attempt <= 0
  )
    throw new Error('Invalid consumption proof');
  const conn = db();
  return conn.transaction(() => {
    const row = conn
      .prepare(
        `SELECT 1 FROM collaboration_delivery_receipts d
      JOIN collaboration_messages m ON m.id=d.message_id
      JOIN collaboration_threads r ON r.thread_id=m.receiver_session_id AND r.owner_user_id=?
      JOIN collaboration_tree_controls c ON c.root_session_id=m.root_session_id AND c.state='active' AND c.epoch=m.cancel_epoch
      WHERE d.message_id=? AND d.state='placed' AND m.state='submitted'`,
      )
      .get(input.ownerId, input.messageId);
    if (!row) throw new Error('Consumption authority changed');
    conn
      .prepare(
        `INSERT OR IGNORE INTO collaboration_consumption_attempts(message_id,generation_id,attempt,observed_at)
      VALUES (?,?,?,?)`,
      )
      .run(input.messageId, input.generationId, input.attempt, input.now);
  })();
}
/** Only a completed native Product Input source settles a matching generation. */
export function completeCollaborationConsumption(
  sessionId: string,
  generationId: number,
  now: number,
) {
  const conn = db();
  return conn.transaction(() => {
    const rows = conn
      .prepare(
        `SELECT d.message_id,MAX(a.attempt) AS attempt FROM collaboration_delivery_receipts d
      JOIN collaboration_messages m ON m.id=d.message_id
      JOIN collaboration_consumption_attempts a ON a.message_id=d.message_id AND a.generation_id=?
      WHERE d.receiver_session_id=? AND d.state='placed' AND m.state='submitted'
      GROUP BY d.message_id`,
      )
      .all(generationId, sessionId) as Array<{
      message_id: string;
      attempt: number;
    }>;
    for (const row of rows) {
      conn
        .prepare(
          `UPDATE collaboration_delivery_receipts SET state='completed',consumed_generation_id=?,consumed_attempt=?
        WHERE message_id=? AND state='placed'`,
        )
        .run(generationId, row.attempt, row.message_id);
      conn
        .prepare(
          "UPDATE collaboration_messages SET state='completed' WHERE id=? AND state='submitted'",
        )
        .run(row.message_id);
      conn
        .prepare(
          `INSERT INTO collaboration_message_events(message_id,from_state,to_state,occurred_at)
        VALUES (?,'submitted','consumed',?),(?,'consumed','completed',?)`,
        )
        .run(row.message_id, now, row.message_id, now);
    }
    return rows.length;
  })();
}

/** Link every item of a frozen input batch only after the original Product
 * Input and its native answer source both prove completion. */
export function completeCollaborationInputBatch(input: {
  sessionId: string;
  ownerId: string;
  inputId: string;
  requestId: string;
  submissionId: number;
  entryId: number;
  generationId: number;
  messageIds: string[];
  now: number;
}) {
  if (
    ![input.submissionId, input.entryId, input.generationId].every(
      (n) => Number.isSafeInteger(n) && n > 0,
    )
  )
    throw new Error('Invalid batch consumption proof');
  const conn = db();
  return conn.transaction(() => {
    const source = conn
      .prepare(
        `SELECT 1 FROM product_session_inputs i
      JOIN product_input_task_sources s ON s.input_id=i.id AND s.session_id=i.session_id
      JOIN collaboration_threads t ON t.thread_id=i.session_id AND t.owner_user_id=?
      WHERE i.id=? AND i.session_id=? AND i.request_id=? AND i.submission_id=? AND i.state='completed' AND s.task_id=?`,
      )
      .get(
        input.ownerId,
        input.inputId,
        input.sessionId,
        input.requestId,
        input.submissionId,
        input.generationId,
      );
    if (!source) throw new Error('Batch native completion unavailable');
    for (const id of input.messageIds) {
      const row = conn
        .prepare(
          `SELECT d.state AS receipt_state,d.native_submission_id,m.state AS message_state
        FROM collaboration_delivery_receipts d JOIN collaboration_messages m ON m.id=d.message_id
        WHERE d.message_id=? AND d.receiver_session_id=?`,
        )
        .get(id, input.sessionId) as
        | {
            receipt_state: string;
            native_submission_id: number | null;
            message_state: string;
          }
        | undefined;
      if (!row) throw new Error('Batch receipt unavailable');
      if (
        row.receipt_state === 'completed' &&
        row.message_state === 'completed'
      )
        continue;
      if (
        row.receipt_state !== 'accepted' ||
        row.message_state !== 'submitted' ||
        row.native_submission_id !== input.submissionId
      )
        return false;
    }
    for (const id of input.messageIds) {
      const row = conn
        .prepare(
          'SELECT state FROM collaboration_delivery_receipts WHERE message_id=?',
        )
        .get(id) as { state: string };
      if (row.state === 'completed') continue;
      conn
        .prepare(
          `UPDATE collaboration_delivery_receipts SET state='completed',native_entry_id=?,consumed_generation_id=?
        WHERE message_id=? AND state='accepted'`,
        )
        .run(input.entryId, input.generationId, id);
      conn
        .prepare(
          "UPDATE collaboration_messages SET state='completed' WHERE id=? AND state='submitted'",
        )
        .run(id);
      conn
        .prepare(
          `INSERT INTO collaboration_message_events(message_id,from_state,to_state,occurred_at)
        VALUES (?,'submitted','consumed',?),(?,'consumed','completed',?)`,
        )
        .run(id, input.now, id, input.now);
    }
    return true;
  })();
}

type WaitSubscription = {
  id: string;
  root_session_id: string;
  owner_user_id: string;
  cancel_epoch: number;
  native_request_id: string;
  message_id: string | null;
  state: 'waiting' | 'uncertain' | 'submitted' | 'completed' | 'cancelled';
  claimed_at: number | null;
};
export function admitWaitingChildren(input: {
  rootSessionId: string;
  ownerId: string;
  sourceInputId: string;
  sourceToolTaskId: string;
  sourceGenerationId: string;
  sourceCallId: string;
  epoch: number;
  now: number;
}) {
  const conn = db();
  return conn.transaction(() => {
    const authority = conn
      .prepare(
        `SELECT 1 FROM collaboration_threads t
      JOIN collaboration_tree_controls c ON c.root_session_id=t.thread_id
      JOIN product_session_inputs i ON i.id=? AND i.session_id=t.thread_id
      WHERE t.thread_id=? AND t.owner_user_id=? AND t.depth=0 AND c.state='active' AND c.epoch=?`,
      )
      .get(
        input.sourceInputId,
        input.rootSessionId,
        input.ownerId,
        input.epoch,
      );
    if (!authority) throw new Error('Waiting authority unavailable');
    const prior = conn
      .prepare(
        `SELECT * FROM collaboration_wait_subscriptions
      WHERE root_session_id=? AND source_tool_task_id=? AND source_call_id=?`,
      )
      .get(input.rootSessionId, input.sourceToolTaskId, input.sourceCallId) as
      | WaitSubscription
      | undefined;
    if (prior) return prior;
    if (
      conn
        .prepare(
          "SELECT 1 FROM collaboration_wait_subscriptions WHERE root_session_id=? AND state IN ('waiting','uncertain','submitted')",
        )
        .get(input.rootSessionId)
    )
      throw new Error('A child wait is already active');
    const active = conn
      .prepare(
        `SELECT 1 FROM collaboration_threads WHERE root_session_id=? AND depth=1
      AND status IN ('provisioning','ready','running','waiting') LIMIT 1`,
      )
      .get(input.rootSessionId);
    const final = conn
      .prepare(
        `SELECT 1 FROM collaboration_messages WHERE receiver_session_id=? AND kind='FINAL'
      AND state IN ('admitted','submitted','uncertain') LIMIT 1`,
      )
      .get(input.rootSessionId);
    if (!active && !final) return null;
    const wakes = conn
      .prepare(
        'SELECT count(*) AS n FROM collaboration_wait_subscriptions WHERE root_session_id=? AND message_id IS NOT NULL',
      )
      .get(input.rootSessionId) as { n: number };
    if (wakes.n >= 8) throw new Error('Collaboration wake budget exhausted');
    const id = randomUUID();
    conn
      .prepare(
        `INSERT INTO collaboration_wait_subscriptions(id,root_session_id,owner_user_id,source_input_id,
      source_tool_task_id,source_generation_id,source_call_id,cancel_epoch,native_request_id,state,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,'waiting',?)`,
      )
      .run(
        id,
        input.rootSessionId,
        input.ownerId,
        input.sourceInputId,
        input.sourceToolTaskId,
        input.sourceGenerationId,
        input.sourceCallId,
        input.epoch,
        `collaboration-wake:${id}`,
        input.now,
      );
    return conn
      .prepare('SELECT * FROM collaboration_wait_subscriptions WHERE id=?')
      .get(id) as WaitSubscription;
  })();
}
export function waitingChildren(root: string, ownerId: string) {
  return db()
    .prepare(
      `SELECT w.* FROM collaboration_wait_subscriptions w
    JOIN collaboration_tree_controls c ON c.root_session_id=w.root_session_id
    WHERE w.root_session_id=? AND w.owner_user_id=? AND w.state IN ('waiting','uncertain','submitted')
      AND c.state='active' AND c.epoch=w.cancel_epoch`,
    )
    .get(root, ownerId) as WaitSubscription | undefined;
}
/** Claim a placed, unread FINAL exactly once. No user/model field supplies identity. */
export function claimWaitingFinal(root: string, ownerId: string, now: number) {
  const conn = db();
  return conn.transaction(() => {
    const wait = waitingChildren(root, ownerId);
    if (!wait) return undefined;
    if (wait.state !== 'waiting') return wait;
    const final = conn
      .prepare(
        `SELECT m.id FROM collaboration_messages m
      JOIN collaboration_delivery_receipts d ON d.message_id=m.id
      WHERE m.receiver_session_id=? AND m.kind='FINAL' AND m.state='submitted' AND d.state='placed'
      ORDER BY m.sequence LIMIT 1`,
      )
      .get(root) as { id: string } | undefined;
    if (!final) return undefined;
    const quota = conn
      .prepare(
        `SELECT count(*) AS n,MAX(claimed_at) AS last FROM collaboration_wait_subscriptions
      WHERE root_session_id=? AND message_id IS NOT NULL`,
      )
      .get(root) as { n: number; last: number | null };
    if (quota.n >= 8) throw new Error('Collaboration wake budget exhausted');
    if (quota.last !== null && now - quota.last < 1000)
      return { retryAt: quota.last + 1000 };
    if (
      conn
        .prepare(
          `UPDATE collaboration_wait_subscriptions SET state='uncertain',message_id=?,claimed_at=?
      WHERE id=? AND state='waiting'`,
        )
        .run(final.id, now, wait.id).changes !== 1
    )
      throw new Error('Wait state changed');
    return conn
      .prepare('SELECT * FROM collaboration_wait_subscriptions WHERE id=?')
      .get(wait.id) as WaitSubscription;
  })();
}
export function waitingFinalForRequest(sessionId: string, requestId: string) {
  return db()
    .prepare(
      `SELECT w.*,m.sender_session_id FROM collaboration_wait_subscriptions w
    JOIN collaboration_messages m ON m.id=w.message_id
    JOIN collaboration_tree_controls c ON c.root_session_id=w.root_session_id
    WHERE w.root_session_id=? AND w.native_request_id=? AND w.state IN ('uncertain','submitted','completed')
      AND c.state='active' AND c.epoch=w.cancel_epoch`,
    )
    .get(sessionId, requestId) as
    | (WaitSubscription & { sender_session_id: string })
    | undefined;
}
export function markWaitingFinalSubmitted(id: string, ownerId: string) {
  if (
    db()
      .prepare(
        "UPDATE collaboration_wait_subscriptions SET state='submitted' WHERE id=? AND owner_user_id=? AND state IN ('uncertain','submitted')",
      )
      .run(id, ownerId).changes !== 1
  )
    throw new Error('Wait receipt changed');
}
export function finishWaitingFinal(
  id: string,
  ownerId: string,
  inputId: string,
) {
  const changed = db()
    .prepare(
      `UPDATE collaboration_wait_subscriptions SET state='completed'
    WHERE id=? AND owner_user_id=? AND state IN ('uncertain','submitted') AND EXISTS (
      SELECT 1 FROM product_session_inputs i JOIN product_input_task_sources s ON s.input_id=i.id AND s.session_id=i.session_id
      WHERE i.id=? AND i.session_id=collaboration_wait_subscriptions.root_session_id
        AND i.request_id=collaboration_wait_subscriptions.native_request_id AND i.state='completed')`,
    )
    .run(id, ownerId, inputId);
  if (changed.changes !== 1) throw new Error('Wait completion unavailable');
}

export function collaborationNativeEntry(sessionId: string, requestId: string) {
  const peer = collaborationFollowupEntry(sessionId, requestId);
  if (peer) return peer;
  const wait = waitingFinalForRequest(sessionId, requestId);
  if (!wait || !wait.message_id) return undefined;
  return {
    kind: 'opendot.collaboration',
    data: {
      messageId: wait.message_id,
      senderSessionId: wait.sender_session_id,
      kind: 'FINAL',
    },
  };
}

export function listPendingMailboxRecipients(root: string, ownerId: string) {
  return db()
    .prepare(
      `SELECT DISTINCT m.receiver_session_id FROM collaboration_messages m
    JOIN collaboration_threads r ON r.thread_id=m.receiver_session_id AND r.owner_user_id=?
    LEFT JOIN collaboration_delivery_receipts d ON d.message_id=m.id
    WHERE m.root_session_id=? AND (m.state IN ('admitted','uncertain') OR
      (m.state='submitted' AND COALESCE(d.state,'') NOT IN ('placed','consumed','completed')))
    ORDER BY m.receiver_session_id`,
    )
    .all(ownerId, root) as Array<{ receiver_session_id: string }>;
}

/** Only after a serialized native read proves the frozen request absent. */
export function expireAbsentDeliveryBatch(
  messageIds: string[],
  ownerId: string,
  now: number,
) {
  const conn = db();
  return conn.transaction(() => {
    for (const id of messageIds) {
      const row = conn
        .prepare(
          `SELECT m.state,m.deadline_at,d.state AS receipt_state FROM collaboration_messages m
        JOIN collaboration_delivery_receipts d ON d.message_id=m.id
        JOIN collaboration_threads r ON r.thread_id=m.receiver_session_id AND r.owner_user_id=?
        WHERE m.id=?`,
        )
        .get(ownerId, id) as
        | { state: string; deadline_at: number; receipt_state: string }
        | undefined;
      if (!row || row.state !== 'uncertain' || row.receipt_state !== 'intent')
        throw new Error('Absent delivery state changed');
      const terminal = row.deadline_at <= now ? 'expired' : 'cancelled';
      conn
        .prepare(
          "UPDATE collaboration_delivery_receipts SET state='cancelled' WHERE message_id=?",
        )
        .run(id);
      conn
        .prepare(
          "UPDATE collaboration_messages SET state=? WHERE id=? AND state='uncertain'",
        )
        .run(terminal, id);
      conn
        .prepare(
          `INSERT INTO collaboration_message_events(message_id,from_state,to_state,occurred_at,reason)
        VALUES (?,'uncertain',?,?,'deadline')`,
        )
        .run(id, terminal, now);
    }
  })();
}

/** Only after native seat admission failed before submission. */
export function deferUserFollowupCapacity(id: string, ownerId: string) {
  const changed = db()
    .prepare(
      `UPDATE collaboration_user_followups SET state='queued' WHERE id=? AND owner_user_id=? AND state='uncertain'
    AND NOT EXISTS (SELECT 1 FROM product_session_inputs i WHERE i.session_id=collaboration_user_followups.child_session_id
      AND i.request_id=collaboration_user_followups.native_request_id AND i.submission_id IS NOT NULL)`,
    )
    .run(id, ownerId);
  if (changed.changes !== 1)
    throw new Error('User followup capacity state changed');
}
export function markUserFollowupAttempt(id: string, ownerId: string) {
  return (
    db()
      .prepare(
        `UPDATE collaboration_user_followups SET state='uncertain'
    WHERE id=? AND owner_user_id=? AND state='queued' AND batch_json IS NOT NULL`,
      )
      .run(id, ownerId).changes === 1
  );
}
