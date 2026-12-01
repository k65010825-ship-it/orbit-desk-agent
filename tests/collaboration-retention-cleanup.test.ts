import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, expect, test, vi } from 'vitest';
const root = fs.mkdtempSync(
  path.join(os.tmpdir(), 'collab-retention-cleanup-'),
);
vi.mock('../src/config.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  DATA_DIR: root,
  STORE_DIR: path.join(root, 'db'),
  GROUPS_DIR: path.join(root, 'groups'),
}));
vi.mock('../src/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
const db = await import('../src/db.js');
const { logger } = await import('../src/logger.js');
afterAll(() => {
  db.closeDatabase();
  fs.rmSync(root, { recursive: true, force: true });
});
test('general cleanup preserves collaboration sessions and dependent source identities, including with legacy foreign-key violations', () => {
  db.initDatabase();
  const old = '2020-01-01T00:00:00.000Z';
  db.createUser({
    id: 'owner',
    username: 'owner',
    display_name: 'Owner',
    password_hash: 'fixture',
    role: 'admin',
    status: 'active',
    must_change_password: false,
    created_at: old,
    updated_at: old,
  });
  db.setRegisteredGroup('web:owner', {
    name: 'Owner',
    folder: 'owner',
    created_by: 'owner',
    executionMode: 'host',
    added_at: old,
  });
  const profile = db.getOrCreateDefaultAgentProfile('owner');
  function agent(
    id: string,
    kind: 'conversation' | 'spawn' | 'task',
    status: 'idle' | 'completed',
  ) {
    db.createAgent({
      id,
      group_folder: 'owner',
      chat_jid: 'web:owner',
      name: id,
      prompt: '',
      status,
      kind,
      created_by: 'owner',
      created_at: old,
      completed_at: status === 'completed' ? old : null,
      result_summary: null,
      spawned_from_jid: null,
      last_im_jid: null,
    });
  }
  agent('root', 'conversation', 'idle');
  agent('waiting-child', 'conversation', 'idle');
  agent('ordinary-conversation', 'conversation', 'idle');
  agent('ordinary-spawn', 'spawn', 'completed');
  agent('runtime-source', 'spawn', 'completed');
  agent('artifact-source', 'spawn', 'completed');
  agent('computer-request-source', 'spawn', 'completed');
  agent('computer-session-source', 'spawn', 'completed');
  agent('frozen-spawn-payload-source', 'spawn', 'completed');
  const filename = path.join(root, 'db/messages.db');
  const raw = new Database(filename);
  raw.pragma('foreign_keys=ON');
  raw
    .prepare(
      `INSERT INTO collaboration_threads(thread_id,root_session_id,parent_session_id,owner_user_id,workspace_jid,profile_id,depth,status,created_at) VALUES (?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      'root',
      'root',
      null,
      'owner',
      'web:owner',
      profile.id,
      0,
      'running',
      old,
    );
  raw
    .prepare(
      `INSERT INTO collaboration_threads(thread_id,root_session_id,parent_session_id,owner_user_id,workspace_jid,profile_id,depth,status,created_at) VALUES (?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      'waiting-child',
      'root',
      'root',
      'owner',
      'web:owner',
      profile.id,
      1,
      'waiting',
      old,
    );
  // A legacy spawn row carrying a runtime is preserved even when historical data is inconsistent.
  raw
    .prepare(
      `INSERT INTO product_session_runtimes(session_id,owner_user_id,workspace_jid,group_folder,runtime_kind,state,config_fingerprint,created_at) VALUES (?,?,?,?,?,?,?,?)`,
    )
    .run(
      'runtime-source',
      'owner',
      'web:owner',
      'owner',
      'pi-coding-agent',
      'ready',
      '',
      old,
    );
  // Exercise the no-FK fallback against a retained result source whose original approval is absent.
  raw.pragma('foreign_keys=OFF');
  raw
    .prepare(
      `INSERT INTO structured_result_heads(artifact_id,owner_id,workspace_jid,session_id,goal_id,task_id,run_id,revision) VALUES (?,?,?,?,?,?,?,?)`,
    )
    .run(
      'missing-approval',
      'owner',
      'web:owner',
      'artifact-source',
      'goal',
      'task',
      'run',
      1,
    );
  raw
    .prepare(
      `INSERT INTO computer_task_requests(id,owner_id,parent_session_id,source_input_id,native_source_id,native_task_id,call_id,epoch,goal,state,created_at,expires_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      'request',
      'owner',
      'computer-request-source',
      'input',
      'native',
      1,
      'call',
      0,
      'fixture',
      'stopped',
      1,
      2,
    );
  raw
    .prepare(
      `INSERT INTO computer_task_sessions(request_id,owner_id,session_id,workspace_jid,model_fingerprint,consent_scope_digest,created_at) VALUES (?,?,?,?,?,?,?)`,
    )
    .run(
      'request',
      'owner',
      'computer-session-source',
      'web:fixture',
      'model',
      'scope',
      1,
    );
  raw
    .prepare(
      `INSERT INTO collaboration_spawn_payloads(spawn_id,child_session_id,child_workspace_jid,epoch,task,context_json,context_digest,created_at) VALUES (?,?,?,?,?,?,?,?)`,
    )
    .run(
      'unprovisioned-spawn',
      'frozen-spawn-payload-source',
      'web:collaboration-frozen-spawn-payload-source',
      0,
      'frozen task',
      '{"mode":"none"}',
      'a'.repeat(64),
      old,
    );
  raw.close();
  expect(db.archiveInactiveConversationAgents('2021-01-01T00:00:00.000Z')).toBe(
    1,
  );
  expect(db.getAgent('root')?.status).toBe('idle');
  expect(db.getAgent('waiting-child')?.status).toBe('idle');
  expect(db.getAgent('ordinary-conversation')?.status).toBe('completed');
  expect(db.deleteCompletedAgents('2021-01-01T00:00:00.000Z')).toBe(1);
  expect(db.getAgent('ordinary-spawn')).toBeUndefined();
  expect(db.getAgent('runtime-source')).toBeDefined();
  expect(db.getAgent('artifact-source')).toBeDefined();
  expect(db.getAgent('computer-request-source')).toBeDefined();
  expect(db.getAgent('computer-session-source')).toBeDefined();
  db.closeDatabase();
  db.initDatabase(); // Existing orphan makes the production connection disable FK enforcement.
  expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(
    expect.objectContaining({ violationCount: expect.any(Number) }),
    expect.stringContaining('disabling enforcement'),
  );
  expect(db.deleteCompletedAgents('2021-01-01T00:00:00.000Z')).toBe(0);
  expect(db.getAgent('runtime-source')).toBeDefined();
  expect(db.getAgent('artifact-source')).toBeDefined();
  expect(db.getAgent('computer-request-source')).toBeDefined();
  expect(db.getAgent('computer-session-source')).toBeDefined();
  expect(db.getAgent('frozen-spawn-payload-source')).toBeDefined();
  expect(db.getAgent('waiting-child')?.status).toBe('idle');
});
