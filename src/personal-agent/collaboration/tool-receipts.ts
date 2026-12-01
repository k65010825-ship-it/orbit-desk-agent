import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { STORE_DIR } from '../../config.js';
import { listProductInputReceiptIdentities } from '../product-runtime-store.js';
import { assertPrivateCollaborationAuthority } from './bridge-authority.js';
import { mailboxThreadContext } from './mailbox-store.js';
import { readCollaborationTree } from './store.js';

type ToolName =
  | 'spawn_agent'
  | 'send_message'
  | 'followup_task'
  | 'list_agents'
  | 'other_tool';
type ToolState =
  | 'admitted'
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'uncertain';
export type SafeToolReceipt = {
  id: string;
  name: ToolName;
  source: 'native';
  state: ToolState;
  taskId: string;
  callId: string;
  entryId: string;
  resultEntryId?: string;
  occurredAt?: string;
};
export type SafeToolReceipts =
  | {
      availability: 'available';
      receipts: SafeToolReceipt[];
      partial: boolean;
      total: number;
      nextOffset?: number;
    }
  | { availability: 'unavailable'; receipts: SafeToolReceipt[] };
const unavailable = (): SafeToolReceipts => ({
  availability: 'unavailable',
  receipts: [],
});
const names = new Set<string>([
  'spawn_agent',
  'send_message',
  'followup_task',
  'list_agents',
]);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const decimal = /^[1-9][0-9]{0,18}$/;

type NativeRow = {
  task_id: string;
  generation_id: string;
  assistant_id: string;
  call_id: string;
  name: string;
  status: string;
  record_status: string;
  outcome: string | null;
  result_entry_id: string | null;
  started_at: number | null;
  ended_at: number | null;
};

/** SQLite projection reads only scalar identity/status fields; neither task
 * arguments nor result content leave the native database. No Harness is opened. */
function projectNativeReceipts(
  filename: string,
  sessionId: string,
  conversationId: number,
  bindings: Array<{ request_id: string; submission_id: number }>,
  offset: number,
  limit: number,
): SafeToolReceipts {
  const stat = fs.lstatSync(filename);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1)
    return unavailable();
  const wal = `${filename}-wal`;
  const shm = `${filename}-shm`;
  const hasWal = fs.existsSync(wal);
  const hasShm = fs.existsSync(shm);
  // Never create SQLite sidecars. A closed, checkpointed database can be
  // opened immutable; an active WAL requires both existing sidecars.
  if (hasWal !== hasShm) return unavailable();
  if (hasWal) {
    for (const sidecar of [wal, shm]) {
      const info = fs.lstatSync(sidecar);
      if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1)
        return unavailable();
    }
  }
  const immutable = !hasWal;
  const target = immutable
    ? `${pathToFileURL(filename).href}?mode=ro&immutable=1`
    : filename;
  const db = new DatabaseSync(target, { readOnly: true });
  try {
    db.exec('PRAGMA query_only = ON');
    db.exec('BEGIN');
    const projected = (() => {
      const version = db
        .prepare('SELECT version FROM durable_schema WHERE singleton=1')
        .get() as { version: number } | undefined;
      const root = db
        .prepare(
          'SELECT id FROM conversations WHERE id=? AND owner_conversation_id IS NULL AND owner_task_id IS NULL',
        )
        .get(conversationId);
      if (!version || version.version !== 1 || !root || !bindings.length)
        return unavailable();
      const matched = bindings.some(
        (binding) =>
          Number.isSafeInteger(binding.submission_id) &&
          binding.submission_id > 0 &&
          !!db
            .prepare(
              `SELECT s.id FROM submissions s WHERE s.id=? AND s.conversation_id=?
                AND s.request_id=json_quote(?) AND json_extract(s.record,'$.requestId')=?
                AND json_extract(s.record,'$.type')='input' AND json_extract(s.record,'$.id')=s.id
                AND json_extract(s.record,'$.conversationId')=s.conversation_id
                AND s.status IN ('placed','done','unanswered') AND json_extract(s.record,'$.status')=s.status
                AND EXISTS (SELECT 1 FROM entries e WHERE e.id=json_extract(s.record,'$.entry')
                  AND e.conversation_id=s.conversation_id AND json_extract(e.record,'$.kind')='pi.user')`,
            )
            .get(
              binding.submission_id,
              conversationId,
              binding.request_id,
              binding.request_id,
            ),
      );
      if (!matched) return unavailable();
      // Do not turn a broken ToolTask/assistant association into an apparently
      // empty history. Check every tool before filtering the UI whitelist.
      const total = db
        .prepare(
          `SELECT count(*) AS n FROM tasks t WHERE t.conversation_id=?
        AND (t.kind=json_quote('pi.tool') OR json_extract(t.record,'$.kind')='pi.tool')`,
        )
        .get(conversationId) as { n: number };
      if (total.n > 10000) return unavailable();
      const invalid = db
        .prepare(
          `SELECT count(*) AS n FROM tasks t WHERE t.conversation_id=?
        AND (t.kind=json_quote('pi.tool') OR json_extract(t.record,'$.kind')='pi.tool')
        AND (t.kind<>json_quote('pi.tool') OR COALESCE(json_extract(t.record,'$.kind'),'')<>'pi.tool'
          OR COALESCE(json_extract(t.record,'$.id'),-1)<>t.id OR COALESCE(json_extract(t.record,'$.conversationId'),-1)<>t.conversation_id
          OR COALESCE(json_extract(t.record,'$.state.status'),'')<>t.status
          OR COALESCE(json_extract(t.record,'$.input.kind'),'')<>'model'
          OR (SELECT count(*) FROM tasks g JOIN entries e
              ON e.id=json_extract(t.record,'$.input.assistant') AND e.conversation_id=t.conversation_id
              AND json_extract(e.record,'$.kind')='pi.assistant' AND json_extract(e.record,'$.byTaskId')=g.id
              JOIN json_each(e.record,'$.model') m ON json_extract(m.value,'$.role')='assistant'
              JOIN json_each(m.value,'$.content') b ON json_extract(b.value,'$.type')='toolCall'
                AND json_extract(b.value,'$.id')=json_extract(t.record,'$.input.callId')
              WHERE g.id=json_extract(t.record,'$.owner') AND g.conversation_id=t.conversation_id
                AND g.kind=json_quote('pi.generation') AND json_extract(g.record,'$.kind')='pi.generation')<>1)`,
        )
        .get(conversationId) as { n: number };
      if (invalid.n !== 0) return unavailable();
      const rows = db
        .prepare(
          `SELECT CAST(t.id AS TEXT) AS task_id, CAST(g.id AS TEXT) AS generation_id,
        CAST(e.id AS TEXT) AS assistant_id, json_extract(t.record,'$.input.callId') AS call_id,
        json_extract(block.value,'$.name') AS name, t.status AS status,
        json_extract(t.record,'$.state.status') AS record_status,
        json_extract(t.record,'$.state.outcome.status') AS outcome,
        CAST(json_extract(t.record,'$.state.outcome.result.entryId') AS TEXT) AS result_entry_id,
        json_extract(t.record,'$.startedAt') AS started_at, json_extract(t.record,'$.endedAt') AS ended_at
        FROM tasks t
        JOIN tasks g ON g.id=json_extract(t.record,'$.owner') AND g.conversation_id=t.conversation_id AND json_extract(g.record,'$.kind')='pi.generation'
        JOIN entries e ON e.id=json_extract(t.record,'$.input.assistant') AND e.conversation_id=t.conversation_id
          AND json_extract(e.record,'$.kind')='pi.assistant' AND json_extract(e.record,'$.byTaskId')=g.id
        JOIN json_each(e.record,'$.model') model ON json_extract(model.value,'$.role')='assistant'
        JOIN json_each(model.value,'$.content') block ON json_extract(block.value,'$.type')='toolCall'
          AND json_extract(block.value,'$.id')=json_extract(t.record,'$.input.callId')
        WHERE t.conversation_id=? AND json_extract(t.record,'$.kind')='pi.tool'
          AND json_extract(t.record,'$.input.kind')='model'
        ORDER BY t.id LIMIT ? OFFSET ?`,
        )
        .all(conversationId, limit, offset) as NativeRow[];
      if (rows.length !== Math.min(limit, Math.max(0, total.n - offset)))
        return unavailable();
      const seen = new Set<string>();
      const receipts: SafeToolReceipt[] = [];
      for (const row of rows) {
        if (
          !decimal.test(row.task_id) ||
          !decimal.test(row.generation_id) ||
          !decimal.test(row.assistant_id) ||
          typeof row.call_id !== 'string' ||
          row.call_id.length === 0 ||
          row.call_id.length > 1024 ||
          typeof row.name !== 'string' ||
          row.name.length === 0 ||
          row.name.length > 512 ||
          seen.has(row.task_id) ||
          row.status !== row.record_status
        )
          return unavailable();
        seen.add(row.task_id);
        let state: ToolState;
        let resultEntry: string | null = null;
        // A durable nonterminal checkpoint alone cannot prove a live owner.
        if (
          ['pending', 'running', 'waiting', 'completing'].includes(row.status)
        )
          state = 'uncertain';
        else if (row.status === 'terminal') {
          if (row.outcome === 'completed') {
            if (!row.result_entry_id || !decimal.test(row.result_entry_id))
              return unavailable();
            const result = db
              .prepare(
                `SELECT json_type(part.value,'$.isError') AS error_type FROM entries e
              JOIN json_each(e.record,'$.model') part ON json_extract(part.value,'$.role')='toolResult'
              WHERE e.id=? AND e.conversation_id=? AND json_extract(e.record,'$.kind')='pi.tool-result'
              AND CAST(json_extract(e.record,'$.byTaskId') AS TEXT)=? AND json_extract(part.value,'$.toolCallId')=? AND json_extract(part.value,'$.toolName')=?`,
              )
              .all(
                row.result_entry_id,
                conversationId,
                row.task_id,
                row.call_id,
                row.name,
              ) as Array<{ error_type: string }>;
            if (
              result.length !== 1 ||
              !['true', 'false'].includes(result[0].error_type)
            )
              return unavailable();
            state = result[0].error_type === 'true' ? 'failed' : 'completed';
            resultEntry = row.result_entry_id;
          } else if (row.outcome === 'aborted') state = 'cancelled';
          else if (row.outcome === 'failed' || row.outcome === 'faulted')
            state = 'uncertain';
          else if (row.outcome === 'orphaned') state = 'uncertain';
          else return unavailable();
        } else return unavailable();
        // Hash the provider-supplied call ID: arbitrary provider strings are not safe UI text.
        const callHash = createHash('sha256')
          .update(sessionId)
          .update('\0')
          .update(row.call_id)
          .digest('hex');
        const time =
          state === 'completed' || state === 'failed' || state === 'cancelled'
            ? row.ended_at
            : row.started_at;
        const occurredAt =
          Number.isSafeInteger(time) &&
          time! >= 946684800000 &&
          time! <= 4102444800000
            ? new Date(time!).toISOString()
            : undefined;
        receipts.push({
          id: `tool:${sessionId}:${row.task_id}:${callHash.slice(0, 16)}`,
          name: names.has(row.name) ? (row.name as ToolName) : 'other_tool',
          source: 'native',
          state,
          taskId: row.task_id,
          callId: callHash,
          entryId: row.assistant_id,
          ...(resultEntry ? { resultEntryId: resultEntry } : {}),
          ...(occurredAt ? { occurredAt } : {}),
        });
      }
      return {
        availability: 'available' as const,
        receipts,
        partial: offset > 0 || offset + rows.length < total.n,
        total: total.n,
        ...(offset + rows.length < total.n
          ? { nextOffset: offset + rows.length }
          : {}),
      };
    })();
    db.exec('ROLLBACK');
    if (immutable) {
      const after = fs.statSync(filename);
      if (
        fs.existsSync(wal) ||
        fs.existsSync(shm) ||
        after.ino !== stat.ino ||
        after.size !== stat.size ||
        after.mtimeMs !== stat.mtimeMs
      )
        return unavailable();
    }
    return projected;
  } finally {
    db.close();
  }
}

/** Host-owned projection: parent must be the tree root and child its direct
 * edge. No client-supplied path, native task ID, or raw content is accepted. */
export function readSafeChildToolReceipts(input: {
  ownerId: string;
  parentSessionId: string;
  childSessionId: string;
  offset?: number;
  limit?: number;
}): SafeToolReceipts {
  try {
    const offset = input.offset ?? 0;
    const limit = input.limit ?? 50;
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      offset > 10000 ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 100
    )
      return unavailable();
    if (
      !uuid.test(input.childSessionId) ||
      input.parentSessionId === input.childSessionId
    )
      return unavailable();
    const parent = mailboxThreadContext(input.parentSessionId, input.ownerId);
    if (!parent || parent.root_session_id !== input.parentSessionId)
      return unavailable();
    const auth = {
      ownerId: input.ownerId,
      rootSessionId: input.parentSessionId,
      epoch: parent.epoch,
      readOnly: true as const,
    };
    const beforeParent = assertPrivateCollaborationAuthority({
      ...auth,
      sessionId: input.parentSessionId,
    });
    const beforeChild = assertPrivateCollaborationAuthority({
      ...auth,
      sessionId: input.childSessionId,
    });
    const tree = readCollaborationTree(
      input.parentSessionId,
      input.ownerId,
      beforeParent.runtime.workspace_jid,
    );
    const edge = tree?.threads.find(
      (t) => t.thread_id === input.childSessionId,
    ) as
      | { parent_session_id?: string; depth: number; workspace_jid: string }
      | undefined;
    if (
      !edge ||
      edge.depth !== 1 ||
      edge.parent_session_id !== input.parentSessionId ||
      edge.workspace_jid !== beforeChild.runtime.workspace_jid
    )
      return unavailable();
    const id = beforeChild.runtime.conversation_id;
    if (!Number.isSafeInteger(id) || !id || id <= 0) return unavailable();
    const folder = path.join(STORE_DIR, 'durable-sessions');
    if (fs.lstatSync(folder).isSymbolicLink()) return unavailable();
    const filename = path.join(folder, `${input.childSessionId}.sqlite`);
    const projected = projectNativeReceipts(
      filename,
      input.childSessionId,
      id,
      listProductInputReceiptIdentities(input.childSessionId),
      offset,
      limit,
    );
    const afterParent = assertPrivateCollaborationAuthority({
      ...auth,
      sessionId: input.parentSessionId,
    });
    const afterChild = assertPrivateCollaborationAuthority({
      ...auth,
      sessionId: input.childSessionId,
    });
    const afterTree = readCollaborationTree(
      input.parentSessionId,
      input.ownerId,
      afterParent.runtime.workspace_jid,
    );
    const afterEdge = afterTree?.threads.find(
      (t) => t.thread_id === input.childSessionId,
    ) as
      | { parent_session_id?: string; depth: number; workspace_jid: string }
      | undefined;
    if (
      !afterEdge ||
      afterEdge.depth !== 1 ||
      afterEdge.parent_session_id !== input.parentSessionId ||
      afterEdge.workspace_jid !== afterChild.runtime.workspace_jid
    )
      return unavailable();
    if (
      afterParent.runtime.workspace_jid !==
        beforeParent.runtime.workspace_jid ||
      afterChild.runtime.workspace_jid !== beforeChild.runtime.workspace_jid ||
      afterChild.runtime.conversation_id !== id ||
      afterChild.runtime.config_fingerprint !==
        beforeChild.runtime.config_fingerprint ||
      afterParent.runtime.config_fingerprint !==
        beforeParent.runtime.config_fingerprint
    )
      return unavailable();
    return projected;
  } catch {
    return unavailable();
  }
}
