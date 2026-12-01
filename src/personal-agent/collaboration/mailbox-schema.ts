/** Mailbox storage is separate from the group inbox. Mount on the host database
 * through the versioned migration before enabling any mailbox tools. */
export function createCollaborationMailboxSchema(db: {
  exec(sql: string): void;
  prepare(sql: string): { all(): unknown[] };
}) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS collaboration_messages (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      root_session_id TEXT NOT NULL REFERENCES collaboration_threads(thread_id),
      sender_session_id TEXT NOT NULL REFERENCES collaboration_threads(thread_id),
      receiver_session_id TEXT NOT NULL REFERENCES collaboration_threads(thread_id),
      source_input_id TEXT NOT NULL REFERENCES product_session_inputs(id),
      source_tool_task_id TEXT NOT NULL,
      source_generation_id TEXT NOT NULL,
      source_call_id TEXT NOT NULL,
      in_reply_to TEXT REFERENCES collaboration_messages(id),
      kind TEXT NOT NULL CHECK(kind IN ('MESSAGE','FOLLOWUP','FINAL')),
      payload TEXT NOT NULL,
      payload_digest TEXT NOT NULL,
      payload_bytes INTEGER NOT NULL CHECK(payload_bytes BETWEEN 1 AND 4096),
      final_answer_entry_id INTEGER,
      final_result_digest TEXT,
      final_truncated INTEGER NOT NULL DEFAULT 0 CHECK(final_truncated IN (0,1)),
      delivery_policy TEXT NOT NULL CHECK(delivery_policy IN ('passive','wake_if_idle','final_notice')),
      state TEXT NOT NULL CHECK(state IN ('admitted','submitted','consumed','completed','uncertain','cancelled','expired')),
      delivery_request_id TEXT NOT NULL UNIQUE,
      recipient_submission_id INTEGER,
      retry_count INTEGER NOT NULL DEFAULT 0 CHECK(retry_count>=0),
      created_at INTEGER NOT NULL,
      deadline_at INTEGER NOT NULL,
      cancel_epoch INTEGER NOT NULL,
      CHECK((kind='FINAL' AND final_answer_entry_id IS NOT NULL AND final_answer_entry_id>0 AND final_result_digest IS NOT NULL AND length(final_result_digest)=64)
        OR (kind!='FINAL' AND final_answer_entry_id IS NULL AND final_result_digest IS NULL AND final_truncated=0)),
      UNIQUE(sender_session_id,source_tool_task_id,source_call_id)
    );
    CREATE TABLE IF NOT EXISTS collaboration_consumption_attempts (
      message_id TEXT NOT NULL REFERENCES collaboration_messages(id),
      generation_id INTEGER NOT NULL CHECK(generation_id>0),
      attempt INTEGER NOT NULL CHECK(attempt>0),
      observed_at INTEGER NOT NULL,
      PRIMARY KEY(message_id,generation_id,attempt)
    );
    CREATE TRIGGER IF NOT EXISTS collaboration_consumption_attempt_immutable_update
      BEFORE UPDATE ON collaboration_consumption_attempts BEGIN SELECT RAISE(ABORT,'Consumption attempt is immutable'); END;
    CREATE TRIGGER IF NOT EXISTS collaboration_consumption_attempt_immutable_delete
      BEFORE DELETE ON collaboration_consumption_attempts BEGIN SELECT RAISE(ABORT,'Consumption attempt is immutable'); END;
    CREATE TABLE IF NOT EXISTS collaboration_wait_subscriptions (
      id TEXT PRIMARY KEY,
      root_session_id TEXT NOT NULL REFERENCES collaboration_threads(thread_id),
      owner_user_id TEXT NOT NULL REFERENCES users(id),
      source_input_id TEXT NOT NULL REFERENCES product_session_inputs(id),
      source_tool_task_id TEXT NOT NULL,
      source_generation_id TEXT NOT NULL,
      source_call_id TEXT NOT NULL,
      cancel_epoch INTEGER NOT NULL,
      native_request_id TEXT NOT NULL UNIQUE,
      message_id TEXT REFERENCES collaboration_messages(id),
      state TEXT NOT NULL CHECK(state IN ('waiting','uncertain','submitted','completed','cancelled')),
      created_at INTEGER NOT NULL,
      claimed_at INTEGER,
      UNIQUE(root_session_id,source_tool_task_id,source_call_id)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS collaboration_one_wait
      ON collaboration_wait_subscriptions(root_session_id) WHERE state IN ('waiting','uncertain','submitted');
    CREATE TRIGGER IF NOT EXISTS collaboration_wait_identity_immutable
      BEFORE UPDATE OF id,root_session_id,owner_user_id,source_input_id,source_tool_task_id,
        source_generation_id,source_call_id,cancel_epoch,native_request_id,created_at ON collaboration_wait_subscriptions
      BEGIN SELECT RAISE(ABORT,'Wait subscription identity is immutable'); END;
    CREATE TRIGGER IF NOT EXISTS collaboration_wait_message_immutable
      BEFORE UPDATE OF message_id ON collaboration_wait_subscriptions
      WHEN OLD.message_id IS NOT NULL AND NEW.message_id IS NOT OLD.message_id
      BEGIN SELECT RAISE(ABORT,'Wait final identity is immutable'); END;
    CREATE TABLE IF NOT EXISTS collaboration_delivery_receipts (
      message_id TEXT PRIMARY KEY REFERENCES collaboration_messages(id),
      receiver_session_id TEXT NOT NULL REFERENCES collaboration_threads(thread_id),
      request_id TEXT NOT NULL UNIQUE,
      binding TEXT NOT NULL,
      native_submission_id INTEGER,
      native_entry_id INTEGER,
      consumed_generation_id INTEGER,
      consumed_attempt INTEGER,
      state TEXT NOT NULL CHECK(state IN ('intent','accepted','placed','consumed','completed','uncertain','cancelled')),
      created_at INTEGER NOT NULL,
      CHECK(native_entry_id IS NULL OR native_submission_id IS NOT NULL)
    );
    CREATE TRIGGER IF NOT EXISTS collaboration_delivery_identity_immutable
      BEFORE UPDATE OF message_id,receiver_session_id,request_id,binding,created_at ON collaboration_delivery_receipts
      BEGIN SELECT RAISE(ABORT,'Delivery intent is immutable'); END;
    CREATE TRIGGER IF NOT EXISTS collaboration_delivery_native_identity_immutable
      BEFORE UPDATE OF native_submission_id,native_entry_id ON collaboration_delivery_receipts
      WHEN (OLD.native_submission_id IS NOT NULL AND NEW.native_submission_id IS NOT OLD.native_submission_id)
        OR (OLD.native_entry_id IS NOT NULL AND NEW.native_entry_id IS NOT OLD.native_entry_id)
      BEGIN SELECT RAISE(ABORT,'Delivery receipt is immutable'); END;
    CREATE TABLE IF NOT EXISTS collaboration_message_events (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      message_id TEXT NOT NULL REFERENCES collaboration_messages(id),
      from_state TEXT,
      to_state TEXT NOT NULL,
      occurred_at INTEGER NOT NULL,
      submission_id INTEGER,
      reason TEXT CHECK(reason IS NULL OR reason IN ('lost_ack','reconciled','stop','deadline'))
    );
    CREATE TRIGGER IF NOT EXISTS collaboration_event_immutable_update
      BEFORE UPDATE ON collaboration_message_events BEGIN SELECT RAISE(ABORT,'Mailbox event is immutable'); END;
    CREATE TRIGGER IF NOT EXISTS collaboration_event_immutable_delete
      BEFORE DELETE ON collaboration_message_events BEGIN SELECT RAISE(ABORT,'Mailbox event is immutable'); END;
    CREATE UNIQUE INDEX IF NOT EXISTS collaboration_mailbox_one_final ON collaboration_messages(sender_session_id,source_input_id) WHERE kind='FINAL';
    CREATE INDEX IF NOT EXISTS collaboration_mailbox_recipient_order
      ON collaboration_messages(receiver_session_id,sequence);
    CREATE TRIGGER IF NOT EXISTS collaboration_message_identity_immutable
      BEFORE UPDATE OF id,root_session_id,sender_session_id,receiver_session_id,
      source_input_id,source_tool_task_id,source_generation_id,source_call_id,
      in_reply_to,kind,payload,payload_digest,payload_bytes,final_answer_entry_id,final_result_digest,final_truncated,delivery_policy,
      delivery_request_id,created_at,deadline_at,cancel_epoch ON collaboration_messages
      BEGIN SELECT RAISE(ABORT,'Mailbox identity is immutable'); END;
    CREATE TRIGGER IF NOT EXISTS collaboration_message_receipt_immutable
      BEFORE UPDATE OF recipient_submission_id ON collaboration_messages
      WHEN OLD.recipient_submission_id IS NOT NULL AND NEW.recipient_submission_id IS NOT OLD.recipient_submission_id
      BEGIN SELECT RAISE(ABORT,'Mailbox receipt is immutable'); END;
  `);
  const columns = db
    .prepare('PRAGMA table_info(collaboration_delivery_receipts)')
    .all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === 'consumed_generation_id'))
    db.exec(
      'ALTER TABLE collaboration_delivery_receipts ADD COLUMN consumed_generation_id INTEGER',
    );
  if (!columns.some((column) => column.name === 'consumed_attempt'))
    db.exec(
      'ALTER TABLE collaboration_delivery_receipts ADD COLUMN consumed_attempt INTEGER',
    );
  db.exec(`CREATE TRIGGER IF NOT EXISTS collaboration_delivery_consumption_immutable
    BEFORE UPDATE OF consumed_generation_id,consumed_attempt ON collaboration_delivery_receipts
    WHEN (OLD.consumed_generation_id IS NOT NULL AND NEW.consumed_generation_id IS NOT OLD.consumed_generation_id)
      OR (OLD.consumed_attempt IS NOT NULL AND NEW.consumed_attempt IS NOT OLD.consumed_attempt)
    BEGIN SELECT RAISE(ABORT,'Consumption proof is immutable'); END;`);
}
