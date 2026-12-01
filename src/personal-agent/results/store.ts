import { createHash } from 'node:crypto';
import { parseStructuredResult, type StructuredResult } from './schema.js';

interface Statement {
  run(...args: unknown[]): { changes: number };
  get(...args: unknown[]): unknown;
  all(...args: unknown[]): unknown[];
}
interface ResultDatabase {
  exec(sql: string): void;
  prepare(sql: string): Statement;
  transaction<T>(fn: () => T): () => T;
}
let connection: ResultDatabase | null = null;
export function bindResultDatabase(value: ResultDatabase | null) {
  connection = value;
}
function db() {
  if (!connection) throw new Error('Result storage unavailable');
  return connection;
}
export interface ResultSource {
  artifactId: string;
  ownerId: string;
  workspaceJid: string;
  sessionId: string;
  goalId: string;
  taskId: string;
  runId: string;
}
type Head = {
  artifact_id: string;
  owner_id: string;
  workspace_jid: string;
  session_id: string;
  goal_id: string;
  task_id: string;
  run_id: string;
  revision: number;
};
type Revision = {
  revision: number;
  document_json: string;
  content_digest: string;
  created_at: string;
};
export function createResultSchema(value: ResultDatabase) {
  value.exec(`CREATE TABLE IF NOT EXISTS structured_result_heads (
    artifact_id TEXT PRIMARY KEY REFERENCES product_approvals(id) ON DELETE CASCADE,
    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, workspace_jid TEXT NOT NULL, session_id TEXT NOT NULL,
    goal_id TEXT NOT NULL, task_id TEXT NOT NULL, run_id TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision > 0)
  );
  CREATE TABLE IF NOT EXISTS structured_result_revisions (
    artifact_id TEXT NOT NULL REFERENCES structured_result_heads(artifact_id) ON DELETE CASCADE,
    revision INTEGER NOT NULL CHECK(revision > 0), document_json TEXT NOT NULL, content_digest TEXT NOT NULL,
    created_at TEXT NOT NULL, PRIMARY KEY(artifact_id,revision)
  );
  CREATE TABLE IF NOT EXISTS structured_result_requests (
    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, request_id TEXT NOT NULL,
    artifact_id TEXT NOT NULL REFERENCES structured_result_heads(artifact_id) ON DELETE CASCADE,
    request_digest TEXT NOT NULL, revision INTEGER NOT NULL, PRIMARY KEY(owner_id,request_id)
  );
  CREATE TRIGGER IF NOT EXISTS structured_result_source_immutable BEFORE UPDATE OF artifact_id,owner_id,workspace_jid,session_id,goal_id,task_id,run_id ON structured_result_heads
  BEGIN SELECT RAISE(ABORT,'Result source identity immutable'); END;
  CREATE TRIGGER IF NOT EXISTS structured_result_revision_immutable BEFORE UPDATE ON structured_result_revisions
  BEGIN SELECT RAISE(ABORT,'Result revisions immutable'); END;`);
}
function headFor(source: ResultSource): Head | undefined {
  const row = db()
    .prepare(
      'SELECT * FROM structured_result_heads WHERE artifact_id=? AND owner_id=?',
    )
    .get(source.artifactId, source.ownerId) as Head | undefined;
  if (
    row &&
    (row.workspace_jid !== source.workspaceJid ||
      row.session_id !== source.sessionId ||
      row.goal_id !== source.goalId ||
      row.task_id !== source.taskId ||
      row.run_id !== source.runId)
  )
    throw new Error('Result source changed');
  return row;
}
function decode(row: Revision) {
  if (
    createHash('sha256').update(row.document_json).digest('hex') !==
    row.content_digest
  )
    throw new Error('Result revision corrupt');
  return {
    revision: row.revision,
    document: parseStructuredResult(JSON.parse(row.document_json)),
    contentDigest: row.content_digest,
    createdAt: row.created_at,
  };
}
export function readResult(source: ResultSource, revision?: number) {
  const head = headFor(source);
  if (!head) {
    if (revision !== undefined) throw new Error('Result revision unavailable');
    return null;
  }
  const selected = revision ?? head.revision;
  if (
    !Number.isSafeInteger(selected) ||
    selected < 1 ||
    selected > head.revision
  )
    throw new Error('Result revision unavailable');
  const row = db()
    .prepare(
      'SELECT revision,document_json,content_digest,created_at FROM structured_result_revisions WHERE artifact_id=? AND revision=?',
    )
    .get(source.artifactId, selected) as Revision | undefined;
  if (!row) throw new Error('Result revision unavailable');
  return { ...decode(row), latestRevision: head.revision };
}
/** Authorization and artifact checks run again inside the same transaction as CAS and receipt. */
export function writeResult(input: {
  source: ResultSource;
  expectedRevision: number;
  requestId: string;
  document: unknown;
  authorize: (document: StructuredResult) => void;
}) {
  const document = parseStructuredResult(input.document);
  if (
    !Number.isSafeInteger(input.expectedRevision) ||
    input.expectedRevision < 0 ||
    input.expectedRevision >= 100 ||
    typeof input.requestId !== 'string' ||
    !input.requestId.trim() ||
    Buffer.byteLength(input.requestId) > 128
  )
    throw new Error('Invalid result request');
  const json = JSON.stringify(document),
    digest = createHash('sha256').update(json).digest('hex');
  const requestDigest = createHash('sha256')
    .update(
      JSON.stringify({
        artifactId: input.source.artifactId,
        expectedRevision: input.expectedRevision,
        digest,
      }),
    )
    .digest('hex');
  return db().transaction(() => {
    const authorization = input.authorize(document);
    if (authorization !== undefined)
      throw new Error('Authorization must be synchronous');
    const old = db()
      .prepare(
        'SELECT artifact_id,request_digest,revision FROM structured_result_requests WHERE owner_id=? AND request_id=?',
      )
      .get(input.source.ownerId, input.requestId) as
      | { artifact_id: string; request_digest: string; revision: number }
      | undefined;
    if (old) {
      if (
        old.artifact_id !== input.source.artifactId ||
        old.request_digest !== requestDigest
      )
        throw new Error('Result request conflict');
      const existing = readResult(input.source, old.revision);
      if (!existing) throw new Error('Result receipt unavailable');
      return { ...existing, replayed: true };
    }
    const head = headFor(input.source);
    if ((head?.revision ?? 0) !== input.expectedRevision)
      throw new Error('Result revision conflict');
    const next = input.expectedRevision + 1;
    if (head) {
      const updated = db()
        .prepare(
          'UPDATE structured_result_heads SET revision=? WHERE artifact_id=? AND owner_id=? AND revision=?',
        )
        .run(
          next,
          input.source.artifactId,
          input.source.ownerId,
          input.expectedRevision,
        );
      if (updated.changes !== 1) throw new Error('Result revision conflict');
    } else
      db()
        .prepare(
          'INSERT INTO structured_result_heads(artifact_id,owner_id,workspace_jid,session_id,goal_id,task_id,run_id,revision) VALUES (?,?,?,?,?,?,?,?)',
        )
        .run(
          input.source.artifactId,
          input.source.ownerId,
          input.source.workspaceJid,
          input.source.sessionId,
          input.source.goalId,
          input.source.taskId,
          input.source.runId,
          next,
        );
    db()
      .prepare(
        'INSERT INTO structured_result_revisions(artifact_id,revision,document_json,content_digest,created_at) VALUES (?,?,?,?,?)',
      )
      .run(
        input.source.artifactId,
        next,
        json,
        digest,
        new Date().toISOString(),
      );
    db()
      .prepare(
        'INSERT INTO structured_result_requests(owner_id,request_id,artifact_id,request_digest,revision) VALUES (?,?,?,?,?)',
      )
      .run(
        input.source.ownerId,
        input.requestId,
        input.source.artifactId,
        requestDigest,
        next,
      );
    return { ...readResult(input.source, next)!, replayed: false };
  })();
}
