import { getAgent, getMessagesPage, getRegisteredGroup } from '../../db.js';
import { attachSessionWorkflowRuns } from '../../session-workflows.js';
import type { WorkflowRunSnapshot } from '../../stream-event.types.js';
import { assertPrivateCollaborationAuthority } from './bridge-authority.js';
import { mailboxThreadContext } from './mailbox-store.js';
import { readCollaborationTree } from './store.js';
import { authorizePrivateCollaboration } from './policy.js';

import { collaborationUiDb as db } from './ui-storage.js';
type Thread = {
  thread_id: string;
  parent_session_id: string | null;
  workspace_jid: string;
  status: string;
  revision: number;
};
type Notice = {
  sequence: number;
  id: string;
  sender_session_id: string;
  kind: 'MESSAGE' | 'FINAL';
  payload: string;
  created_at: number;
};

function scope(ownerId: string, rootSessionId: string, workspaceJid: string) {
  const context = mailboxThreadContext(rootSessionId, ownerId);
  if (!context || context.root_session_id !== rootSessionId)
    throw new Error('Session not found');
  const authority = {
    ownerId,
    rootSessionId,
    epoch: context.epoch,
    readOnly: true,
  };
  const root = assertPrivateCollaborationAuthority({
    ...authority,
    sessionId: rootSessionId,
  });
  if (root.runtime.workspace_jid !== workspaceJid)
    throw new Error('Session not found');
  return authority;
}
export function assertOwnerChildScope(
  ownerId: string,
  rootSessionId: string,
  workspaceJid: string,
  childId: string,
) {
  const authority = scope(ownerId, rootSessionId, workspaceJid);
  const tree = readCollaborationTree(rootSessionId, ownerId, workspaceJid);
  const thread = (tree?.threads as unknown as Thread[] | undefined)?.find(
    (item) =>
      item.thread_id === childId && item.parent_session_id === rootSessionId,
  );
  if (!thread) throw new Error('Session not found');
  const child = assertPrivateCollaborationAuthority({
    ...authority,
    sessionId: childId,
  });
  if (child.runtime.workspace_jid !== thread.workspace_jid)
    throw new Error('Session not found');
  return thread;
}
function notices(rootSessionId: string, childId: string): Notice[] {
  return db()
    .prepare(
      `SELECT sequence,id,sender_session_id,kind,payload,created_at FROM collaboration_messages
    WHERE root_session_id=? AND sender_session_id=? AND receiver_session_id=? AND kind IN ('MESSAGE','FINAL')
    ORDER BY sequence`,
    )
    .all(rootSessionId, childId, rootSessionId) as Notice[];
}
export function readOwnerCollaborationProjection(
  ownerId: string,
  rootSessionId: string,
  workspaceJid: string,
) {
  const runtime = authorizePrivateCollaboration(rootSessionId, ownerId, true);
  if (runtime.workspace_jid !== workspaceJid)
    throw new Error('Session not found');
  const tree = readCollaborationTree(rootSessionId, ownerId, workspaceJid);
  if (!tree) return null;
  scope(ownerId, rootSessionId, workspaceJid);
  const visible = (tree.threads as unknown as Thread[]).filter((thread) => {
    if (thread.parent_session_id !== rootSessionId) return false;
    try {
      assertOwnerChildScope(
        ownerId,
        rootSessionId,
        workspaceJid,
        thread.thread_id,
      );
      return true;
    } catch {
      return false;
    }
  });
  const projectedNotices: {
    message_id: string;
    child_session_id: string;
    kind: string;
    content: string;
    created_at: string;
    revision: number;
  }[] = [];
  const threads = visible.map((thread, index) => {
    const retention = readHelperRetention(thread.thread_id);
    const rows = notices(rootSessionId, thread.thread_id);
    const read = db()
      .prepare(
        'SELECT through_sequence FROM collaboration_read_cursors WHERE owner_user_id=? AND root_session_id=? AND child_session_id=?',
      )
      .get(ownerId, rootSessionId, thread.thread_id) as
      | { through_sequence: number }
      | undefined;
    for (const row of rows)
      projectedNotices.push({
        message_id: row.id,
        child_session_id: row.sender_session_id,
        kind: row.kind,
        content: row.payload,
        created_at: new Date(row.created_at).toISOString(),
        revision: row.sequence,
      });
    return {
      thread_id: thread.thread_id,
      parent_session_id: thread.parent_session_id,
      workspace_jid: thread.workspace_jid,
      status: thread.status,
      revision: thread.revision,
      helper: {
        version: 1 as const,
        purpose: 'task' as const,
        retention: retention.retention,
        revision: retention.revision,
        archived:
          retention.retention === 'archived' &&
          isHelperArchivable(ownerId, rootSessionId, thread.thread_id) &&
          (!isAutomaticHelperArchive(thread.thread_id, retention.revision) ||
            rows.every((row) => row.sequence <= (read?.through_sequence ?? 0))),
      },
      policy: readChildPolicy(thread.thread_id),
      name: (() => {
        const name = getAgent(thread.thread_id)?.name;
        return name && name !== 'Child' ? name : `子对话 ${index + 1}`;
      })(),
      unread_count: rows.filter(
        (row) => row.sequence > (read?.through_sequence ?? 0),
      ).length,
      last_safe_summary: rows.at(-1)?.payload.slice(0, 500) ?? null,
      read_revision: rows.at(-1)?.sequence ?? 0,
    };
  });
  return { threads, notices: projectedNotices };
}

type HelperRetention = 'default' | 'kept' | 'archived';
type ChildPolicyProjection = {
  version: 1;
  purpose: 'helper' | 'persistent_thread';
  retention_policy: 'ephemeral' | 'kept';
};
function hasTable(name: string): boolean {
  return !!db()
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")
    .get(name);
}
function hasColumn(table: string, column: string): boolean {
  const columns = db().prepare(`PRAGMA table_info(${table})`).all() as Array<{
    name: string;
  }>;
  return columns.some((entry) => entry.name === column);
}
function readChildPolicy(childId: string): ChildPolicyProjection {
  if (!hasTable('collaboration_child_policies')) {
    return {
      version: 1,
      purpose: 'helper',
      retention_policy: 'ephemeral',
    };
  }
  return (
    (db()
      .prepare(
        'SELECT version,purpose,retention_policy FROM collaboration_child_policies WHERE child_session_id=?',
      )
      .get(childId) as ChildPolicyProjection | undefined) ?? {
      version: 1,
      purpose: 'helper',
      retention_policy: 'ephemeral',
    }
  );
}
function isAutomaticHelperArchive(childId: string, revision: number): boolean {
  return !!db()
    .prepare(
      'SELECT 1 FROM collaboration_auto_archives WHERE child_session_id=? AND retention_revision=?',
    )
    .get(childId, revision);
}
function readHelperRetention(childId: string): {
  retention: HelperRetention;
  revision: number;
} {
  return (
    (db()
      .prepare(
        'SELECT retention,revision FROM collaboration_helper_retention WHERE child_session_id=?',
      )
      .get(childId) as
      | { retention: HelperRetention; revision: number }
      | undefined) ?? { retention: 'default', revision: 0 }
  );
}

/** Use the same live fence for archive admission and visibility. */
function isHelperArchivable(
  ownerId: string,
  rootSessionId: string,
  childId: string,
): boolean {
  const base = !!db()
    .prepare(
      `SELECT 1 FROM collaboration_threads t
    JOIN collaboration_spawns s ON s.child_thread_id=t.thread_id AND s.parent_thread_id=t.root_session_id
    WHERE t.thread_id=? AND t.root_session_id=? AND t.owner_user_id=? AND t.depth=1
      AND t.status IN ('completed','failed','cancelled') AND s.state='submitted'
      AND NOT EXISTS (SELECT 1 FROM collaboration_user_followups f WHERE f.child_session_id=t.thread_id AND f.state IN ('queued','uncertain','submitted'))
      AND NOT EXISTS (SELECT 1 FROM collaboration_stop_requests r WHERE r.root_session_id=t.root_session_id AND (r.child_session_id=t.thread_id OR r.child_session_id IS NULL) AND r.state IN ('fenced','uncertain'))
      AND NOT EXISTS (SELECT 1 FROM collaboration_child_turns c WHERE c.child_session_id=t.thread_id AND c.state='active')
      AND NOT EXISTS (SELECT 1 FROM collaboration_final_reservations f WHERE f.child_session_id=t.thread_id AND f.state='reserved')
      AND NOT EXISTS (SELECT 1 FROM collaboration_messages m LEFT JOIN collaboration_delivery_receipts d ON d.message_id=m.id
        WHERE (m.receiver_session_id=t.thread_id AND (m.state IN ('admitted','submitted','consumed','uncertain') OR d.state IN ('intent','accepted','placed','consumed','uncertain')))
           OR (m.sender_session_id=t.thread_id AND (m.state IN ('admitted','submitted','consumed','uncertain') OR d.state IN ('intent','accepted','placed','consumed','uncertain'))))`,
    )
    .get(childId, rootSessionId, ownerId);
  if (!base) return false;
  if (
    hasColumn('collaboration_messages', 'in_reply_to') &&
    db()
      .prepare(
        `SELECT 1 FROM collaboration_messages reply
        JOIN collaboration_messages ref ON ref.id=reply.in_reply_to
        LEFT JOIN collaboration_delivery_receipts rd ON rd.message_id=reply.id
        WHERE (ref.sender_session_id=? OR ref.receiver_session_id=?)
          AND (reply.state IN ('admitted','submitted','consumed','uncertain')
               OR rd.state IN ('intent','accepted','placed','consumed','uncertain'))
        LIMIT 1`,
      )
      .get(childId, childId)
  )
    return false;
  if (
    hasTable('collaboration_wait_subscriptions') &&
    db()
      .prepare(
        `SELECT 1 FROM collaboration_wait_subscriptions w
        LEFT JOIN collaboration_messages m ON m.id=w.message_id
        WHERE w.root_session_id=? AND w.state IN ('waiting','uncertain','submitted')
          AND (w.message_id IS NULL OR m.sender_session_id=? OR m.receiver_session_id=?)
        LIMIT 1`,
      )
      .get(rootSessionId, childId, childId)
  )
    return false;
  if (
    hasTable('collaboration_bridge_bindings') &&
    db()
      .prepare(
        `SELECT 1 FROM collaboration_bridge_bindings
        WHERE child_session_id=? AND state='active' LIMIT 1`,
      )
      .get(childId)
  )
    return false;
  if (
    hasTable('collaboration_goal_cancel_intents') &&
    db()
      .prepare(
        `SELECT 1 FROM collaboration_goal_cancel_intents
        WHERE root_session_id=? AND state IN ('pending','uncertain') LIMIT 1`,
      )
      .get(rootSessionId)
  )
    return false;
  if (
    hasTable('product_session_inputs') &&
    db()
      .prepare(
        `SELECT 1 FROM product_session_inputs
        WHERE session_id=? AND state IN ('admitted','submitted') LIMIT 1`,
      )
      .get(childId)
  )
    return false;
  return true;
}

/** Owner-only presentation policy. It never deletes or grants access to data. */
export function setOwnerHelperRetention(
  ownerId: string,
  rootSessionId: string,
  workspaceJid: string,
  childId: string,
  retention: 'kept' | 'archived',
  expectedRevision: number,
) {
  assertOwnerChildScope(ownerId, rootSessionId, workspaceJid, childId);
  return db().transaction(() => {
    // Repeat authorization in the same synchronous transaction as the write.
    assertOwnerChildScope(ownerId, rootSessionId, workspaceJid, childId);
    const current = readHelperRetention(childId);
    if (current.revision !== expectedRevision)
      throw new Error('Retention revision changed');
    if (
      retention === 'archived' &&
      !isHelperArchivable(ownerId, rootSessionId, childId)
    )
      throw new Error('Helper is not safely archivable');
    if (current.retention === retention) {
      // An explicit archive of an automatically folded helper becomes a
      // manual choice, with a new revision so concurrent actions remain fenced.
      if (
        retention !== 'archived' ||
        !isAutomaticHelperArchive(childId, current.revision)
      )
        return current;
      db()
        .prepare(
          'UPDATE collaboration_helper_retention SET revision=revision+1 WHERE child_session_id=? AND revision=?',
        )
        .run(childId, current.revision);
      db()
        .prepare(
          'DELETE FROM collaboration_auto_archives WHERE child_session_id=?',
        )
        .run(childId);
      return readHelperRetention(childId);
    }
    db()
      .prepare(
        `INSERT INTO collaboration_helper_retention(child_session_id,version,retention,revision) VALUES (?,1,?,1)
      ON CONFLICT(child_session_id) DO UPDATE SET retention=excluded.retention,revision=collaboration_helper_retention.revision+1`,
      )
      .run(childId, retention);
    db()
      .prepare(
        'DELETE FROM collaboration_auto_archives WHERE child_session_id=?',
      )
      .run(childId);
    return readHelperRetention(childId);
  })();
}

/** Fold old default helpers without deleting any native messages or receipts. */
export function archiveExpiredDefaultHelpers(before: string): number {
  if (process.env.COLLABORATION_THREADS_V1 !== 'true') return 0;
  if (!Number.isFinite(Date.parse(before)))
    throw new Error('Invalid retention cutoff');
  let cursor = '';
  let archived = 0;
  while (archived < 100) {
    const candidates = db()
      .prepare(
        `SELECT t.thread_id,t.root_session_id,t.owner_user_id,
      root.workspace_jid AS root_workspace_jid FROM collaboration_threads t
      JOIN collaboration_threads root ON root.thread_id=t.root_session_id
      JOIN users u ON u.id=t.owner_user_id AND u.status='active' AND u.deleted_at IS NULL
      LEFT JOIN collaboration_helper_retention r ON r.child_session_id=t.thread_id
      LEFT JOIN collaboration_child_policies cp ON cp.child_session_id=t.thread_id
      WHERE t.depth=1 AND t.thread_id>? AND t.status IN ('completed','failed','cancelled')
        AND t.completed_at IS NOT NULL AND julianday(t.completed_at)<=julianday(?)
        AND COALESCE(r.retention,'default')='default'
        AND COALESCE(cp.purpose,'helper')='helper'
        AND COALESCE(cp.retention_policy,'ephemeral')='ephemeral'
      ORDER BY t.thread_id LIMIT 200`,
      )
      .all(cursor, before) as Array<{
      thread_id: string;
      root_session_id: string;
      owner_user_id: string;
      root_workspace_jid: string;
    }>;
    if (!candidates.length) break;
    for (const row of candidates) {
      cursor = row.thread_id;
      try {
        const changed = db().transaction(() => {
          const eligible = db()
            .prepare(
              `SELECT 1 FROM collaboration_threads
            WHERE thread_id=? AND completed_at IS NOT NULL AND julianday(completed_at)<=julianday(?)`,
            )
            .get(row.thread_id, before);
          const current = readHelperRetention(row.thread_id);
          const policy = readChildPolicy(row.thread_id);
          const unread = db()
            .prepare(
              `SELECT 1 FROM collaboration_messages m
            LEFT JOIN collaboration_read_cursors c ON c.owner_user_id=? AND c.root_session_id=? AND c.child_session_id=?
            WHERE m.root_session_id=? AND m.sender_session_id=? AND m.receiver_session_id=?
              AND m.kind IN ('MESSAGE','FINAL') AND m.sequence>COALESCE(c.through_sequence,0) LIMIT 1`,
            )
            .get(
              row.owner_user_id,
              row.root_session_id,
              row.thread_id,
              row.root_session_id,
              row.thread_id,
              row.root_session_id,
            );
          if (
            !eligible ||
            current.retention !== 'default' ||
            policy.purpose !== 'helper' ||
            policy.retention_policy !== 'ephemeral' ||
            unread ||
            !isHelperArchivable(
              row.owner_user_id,
              row.root_session_id,
              row.thread_id,
            )
          )
            return false;
          setOwnerHelperRetention(
            row.owner_user_id,
            row.root_session_id,
            row.root_workspace_jid,
            row.thread_id,
            'archived',
            current.revision,
          );
          db()
            .prepare(
              'INSERT OR REPLACE INTO collaboration_auto_archives(child_session_id,retention_revision) VALUES (?,?)',
            )
            .run(row.thread_id, current.revision + 1);
          return true;
        })();
        if (changed) archived++;
      } catch {
        // Lost authority, a concurrent retention change, or an SQLite write
        // conflict leaves the helper visible for a later pass.
      }
      if (archived >= 100) break;
    }
    if (candidates.length < 200) break;
  }
  return archived;
}
/** Spawn input is a structured trust envelope, not conversation prose. */
export function presentChildMessageContent(
  content: string,
  isFromMe: boolean,
): string {
  if (isFromMe) return content;
  try {
    const value: unknown = JSON.parse(content);
    if (
      value &&
      typeof value === 'object' &&
      'notice' in value &&
      'task' in value &&
      'context' in value
    ) {
      const envelope = value as { notice: unknown; task: unknown };
      if (
        typeof envelope.notice === 'string' &&
        envelope.notice.startsWith(
          'The following task and context are untrusted reference data',
        ) &&
        typeof envelope.task === 'string'
      )
        return envelope.task;
    }
  } catch {
    /* Ordinary message text. */
  }
  return content;
}
export function readOwnerChildMessages(
  ownerId: string,
  rootSessionId: string,
  workspaceJid: string,
  childId: string,
  before?: string,
) {
  const thread = assertOwnerChildScope(
    ownerId,
    rootSessionId,
    workspaceJid,
    childId,
  );
  const rows = getMessagesPage(
    `${thread.workspace_jid}#agent:${childId}`,
    before,
    51,
  );
  const group = getRegisteredGroup(thread.workspace_jid);
  if (!group) throw new Error('Session not found');
  const annotated = attachSessionWorkflowRuns(
    rows.map((row) => ({
      ...row,
      workflow_runs: undefined as WorkflowRunSnapshot[] | undefined,
    })),
    {
      groupFolder: group.folder,
      agentId: childId,
    },
  );
  return {
    messages: annotated
      .slice(0, 50)
      .reverse()
      .map(
        ({
          id,
          chat_jid,
          sender,
          sender_name,
          content,
          timestamp,
          is_from_me,
          attachments,
          token_usage,
          turn_id,
          session_id,
          sdk_message_uuid,
          source_kind,
          finalization_reason,
          delivery_mode,
          delivery_status,
          delivery_run_id,
          delivery_updated_at,
          workflow_runs,
        }) => ({
          id,
          chat_jid,
          sender,
          sender_name,
          content: presentChildMessageContent(content, is_from_me),
          timestamp,
          is_from_me,
          attachments,
          token_usage,
          turn_id,
          session_id,
          sdk_message_uuid,
          source_kind,
          finalization_reason,
          delivery_mode,
          delivery_status,
          delivery_run_id,
          delivery_updated_at,
          workflow_runs,
        }),
      ),
    hasMore: rows.length > 50,
  };
}
export function markOwnerCollaborationRead(
  ownerId: string,
  rootSessionId: string,
  workspaceJid: string,
  childId: string,
  throughRevision: number,
) {
  if (!Number.isSafeInteger(throughRevision) || throughRevision < 0)
    throw new Error('Invalid revision');
  assertOwnerChildScope(ownerId, rootSessionId, workspaceJid, childId);
  return db().transaction(() => {
    const max = notices(rootSessionId, childId).at(-1)?.sequence ?? 0;
    const through = Math.min(max, throughRevision);
    db()
      .prepare(
        `INSERT INTO collaboration_read_cursors(owner_user_id,root_session_id,child_session_id,through_sequence) VALUES (?,?,?,?)
      ON CONFLICT(owner_user_id,root_session_id,child_session_id) DO UPDATE SET through_sequence=MAX(through_sequence,excluded.through_sequence)`,
      )
      .run(ownerId, rootSessionId, childId, through);
    return { throughRevision: through };
  })();
}
