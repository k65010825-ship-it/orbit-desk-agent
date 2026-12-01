import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { afterEach, expect, test } from 'vitest';
import {
  assertComputerTaskStartAdmission,
  bindComputerTaskRequestDatabase,
  bindComputerTaskRequestModel,
  computerTaskImageConsent,
  revokeComputerTaskImageConsent,
  createComputerTaskRequestSchema,
  listComputerTaskRequests,
  reserveComputerTaskRequest,
  readComputerTaskStart,
  stopComputerTaskRequest,
} from '../src/personal-agent/computer-tasks/request-store.js';

function setup() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE product_session_runtimes(session_id TEXT PRIMARY KEY, owner_user_id TEXT, workspace_jid TEXT, group_folder TEXT, runtime_kind TEXT, state TEXT, goal_id TEXT);
    CREATE TABLE agents(id TEXT, kind TEXT, chat_jid TEXT, group_folder TEXT, created_by TEXT, source_kind TEXT);
    CREATE TABLE registered_groups(jid TEXT, folder TEXT, created_by TEXT);
    CREATE TABLE users(id TEXT, status TEXT, deleted_at TEXT);
    CREATE TABLE product_cloud_sessions(session_id TEXT);
    CREATE TABLE bot_group_dot_sessions(session_id TEXT);
    CREATE TABLE bot_handoff_associations(session_id TEXT);
    CREATE TABLE channel_mounts(session_id TEXT);
    CREATE TABLE im_context_bindings(agent_id TEXT);
    CREATE TABLE router_state(key TEXT);
    CREATE TABLE collaboration_threads(thread_id TEXT, depth INTEGER);
    CREATE TABLE collaboration_spawn_payloads(child_session_id TEXT);
    CREATE TABLE product_session_inputs(id TEXT PRIMARY KEY, session_id TEXT, submission_id INTEGER, state TEXT, payload TEXT, created_at TEXT);
    CREATE TABLE product_queue_controls(session_id TEXT, state TEXT, payload TEXT, created_at TEXT);
    CREATE TABLE collaboration_tree_controls(root_session_id TEXT, state TEXT, epoch INTEGER);
    INSERT INTO product_session_runtimes VALUES('root','owner','workspace','folder','pi-durable','ready',NULL);
    INSERT INTO agents VALUES('root','conversation','workspace','folder','owner','manual');
    INSERT INTO registered_groups VALUES('workspace','folder','owner');
    INSERT INTO users VALUES('owner','active',NULL);
    INSERT INTO product_session_inputs VALUES('input','root',1,'submitted','{"sender":"owner"}','2026-01-01T00:00:00.000Z');`);
  createComputerTaskRequestSchema(db);
  bindComputerTaskRequestDatabase(db);
  return db;
}
const candidate = () => ({
  id: randomUUID(),
  ownerId: 'owner',
  parentSessionId: 'root',
  inputId: 'input',
  submissionId: 1,
  nativeSourceId: 'a'.repeat(64),
  nativeTaskId: 1,
  generationTaskId: 2,
  callId: 'call',
  epoch: 0,
  goal: 'Inspect fixture',
  now: 1000,
  checkedAt: 1000,
  expiresAt: 2000,
});
afterEach(() => bindComputerTaskRequestDatabase(null));

test('exact retries stay idempotent, conflicts and cross-owner Stop fail closed', () => {
  const db = setup();
  const input = candidate();
  const first = reserveComputerTaskRequest(input);
  expect(reserveComputerTaskRequest(input)).toEqual(first);
  expect(() =>
    reserveComputerTaskRequest({ ...input, goal: 'changed' }),
  ).toThrow('conflict');
  expect(() =>
    reserveComputerTaskRequest({ ...input, nativeSourceId: 'b'.repeat(64) }),
  ).toThrow('conflict');
  expect(() => stopComputerTaskRequest('other', 'root', first.id)).toThrow();
  expect(() => stopComputerTaskRequest('owner', 'other', first.id)).toThrow();
  expect(stopComputerTaskRequest('owner', 'root', first.id).state).toBe(
    'stopped',
  );
  expect(reserveComputerTaskRequest(input).state).toBe('stopped');
  expect(listComputerTaskRequests('owner', 'root', 1001)).toEqual([]);
  db.close();
});
test('cancelled or wrong native input, stopped epoch and sensitive goals cannot reserve', () => {
  const db = setup();
  const input = candidate();
  expect(() =>
    reserveComputerTaskRequest({ ...input, ownerId: 'other' }),
  ).toThrow();
  expect(() =>
    reserveComputerTaskRequest({ ...input, submissionId: 2 }),
  ).toThrow();
  expect(() =>
    reserveComputerTaskRequest({ ...input, goal: 'password: test-secret' }),
  ).toThrow();
  expect(() =>
    reserveComputerTaskRequest({ ...input, expiresAt: input.now }),
  ).toThrow();
  expect(() =>
    reserveComputerTaskRequest({ ...input, checkedAt: input.expiresAt }),
  ).toThrow();
  db.exec(
    `INSERT INTO product_queue_controls VALUES('root','applied','{"command":{"action":"cancel","submissionId":1}}','2026-01-02T00:00:00.000Z')`,
  );
  expect(() => reserveComputerTaskRequest(input)).toThrow();
  db.exec('DELETE FROM product_queue_controls');
  db.exec(
    "INSERT INTO collaboration_tree_controls VALUES('root','stopping',1)",
  );
  expect(() => reserveComputerTaskRequest(input)).toThrow();
  expect(
    db.prepare('SELECT count(*) AS n FROM computer_task_requests').get(),
  ).toEqual({ n: 0 });
  db.close();
});
test('an accepted request becomes invisible after cancellation or a tree fence', () => {
  const db = setup();
  const input = candidate();
  reserveComputerTaskRequest(input);
  expect(listComputerTaskRequests('owner', 'root', 1001)).toHaveLength(1);
  db.exec(
    `INSERT INTO product_queue_controls VALUES('root','applied','{"command":{"action":"cancel","submissionId":1}}','2026-01-02T00:00:00.000Z')`,
  );
  expect(listComputerTaskRequests('owner', 'root', 1001)).toHaveLength(0);
  db.exec('DELETE FROM product_queue_controls');
  db.exec(
    "INSERT INTO collaboration_tree_controls VALUES('root','stopping',1)",
  );
  expect(listComputerTaskRequests('owner', 'root', 1001)).toHaveLength(0);
  db.close();
});

test('live owner, private origin and root/Child restrictions are rechecked in the reservation transaction', () => {
  const db = setup();
  const input = candidate();
  db.exec("UPDATE users SET status='disabled' WHERE id='owner'");
  expect(() => reserveComputerTaskRequest(input)).toThrow();
  db.exec("UPDATE users SET status='active' WHERE id='owner'");
  db.exec("INSERT INTO collaboration_threads VALUES('root',1)");
  expect(() => reserveComputerTaskRequest(input)).toThrow();
  db.exec('DELETE FROM collaboration_threads');
  db.exec("INSERT INTO bot_group_dot_sessions VALUES('root')");
  expect(() => reserveComputerTaskRequest(input)).toThrow();
  db.exec('DELETE FROM bot_group_dot_sessions');
  db.exec("INSERT INTO im_context_bindings VALUES('root')");
  expect(() => reserveComputerTaskRequest(input)).toThrow();
  expect(
    db.prepare('SELECT count(*) AS n FROM computer_task_requests').get(),
  ).toEqual({ n: 0 });
  db.close();
});

test('model selection is immutable, owner scoped, and fenced by request Stop', () => {
  const db = setup();
  const now = Date.now();
  const task = reserveComputerTaskRequest({
    ...candidate(),
    now,
    checkedAt: now,
    expiresAt: now + 60_000,
  });
  const selection = {
    profileId: 'profile',
    profileIdentityHash: 'identity',
    providerId: 'provider',
    modelId: 'vision',
    connectionRevision: 'revision',
    configurationDigest: 'digest',
  };
  const bind = () =>
    bindComputerTaskRequestModel('owner', 'root', task.id, () => selection);
  expect(bind()).toMatchObject({
    modelId: 'vision',
    imageSupport: 'unverified',
  });
  expect(bind()).toEqual(bind());
  expect(() =>
    bindComputerTaskRequestModel('other', 'root', task.id, () => selection),
  ).toThrow();
  expect(() =>
    bindComputerTaskRequestModel('owner', 'root', task.id, () => ({
      ...selection,
      connectionRevision: 'changed',
    })),
  ).toThrow('conflict');
  expect(() =>
    db.exec("UPDATE computer_task_model_bindings SET model_id='changed'"),
  ).toThrow();
  expect(() => db.exec('DELETE FROM computer_task_model_bindings')).toThrow();
  stopComputerTaskRequest('owner', 'root', task.id);
  expect(bind).toThrow();
  db.close();
});

test('only a pending or applied native generation Stop fences the mapped request', () => {
  const db = setup();
  const now = Date.now();
  const input = {
    ...candidate(),
    now,
    checkedAt: now,
    expiresAt: now + 60_000,
  };
  reserveComputerTaskRequest(input);
  const selection = {
    profileId: 'p',
    profileIdentityHash: 'i',
    providerId: 'provider',
    modelId: 'm',
    connectionRevision: 'r',
    configurationDigest: 'd',
  };
  const bind = () =>
    bindComputerTaskRequestModel('owner', 'root', input.id, () => selection);
  const control = db.prepare(
    'INSERT INTO product_queue_controls VALUES(?,?,?,?)',
  );
  control.run(
    'root',
    'applied',
    JSON.stringify({
      command: { action: 'abort', taskId: input.nativeTaskId },
    }),
    '2025-01-01T00:00:00.000Z',
  );
  expect(listComputerTaskRequests('owner', 'root', now)).toEqual([]);
  db.exec(
    "UPDATE product_session_inputs SET state='completed' WHERE id='input'",
  );
  expect(listComputerTaskRequests('owner', 'root', now)).toHaveLength(1);
  db.exec(
    "UPDATE product_session_inputs SET state='submitted' WHERE id='input'",
  );
  db.exec('DELETE FROM product_queue_controls');
  control.run(
    'root',
    'pending',
    JSON.stringify({
      command: { action: 'abort', taskId: input.generationTaskId },
    }),
    '2026-01-02T00:00:00.000Z',
  );
  expect(() => reserveComputerTaskRequest(input)).toThrow();
  expect(bind).toThrow();
  expect(listComputerTaskRequests('owner', 'root', now)).toEqual([]);
  db.exec("UPDATE product_queue_controls SET state='rejected'");
  expect(bind()).toMatchObject({ modelId: 'm' });
  db.exec("UPDATE product_queue_controls SET state='applied'");
  expect(bind).toThrow();
  db.close();
});

test('explicit image decisions bind the displayed scope and never upgrade a device grant', () => {
  const db = setup();
  const now = Date.now();
  const input = {
    ...candidate(),
    now,
    checkedAt: now,
    expiresAt: now + 60_000,
  };
  reserveComputerTaskRequest(input);
  const selection = {
    profileId: 'p',
    profileIdentityHash: 'i',
    providerId: 'provider',
    modelId: 'm',
    connectionRevision: 'r',
    configurationDigest: 'd',
  };
  bindComputerTaskRequestModel('owner', 'root', input.id, () => selection);
  const computer = {
    version: 1 as const,
    kind: 'local-device' as const,
    sessionId: 'root',
    dotId: 'dot',
    resourceId: 'computer',
    consentId: 'existing',
    deviceGrantId: 'existing-grant',
    expiresAt: now + 60_000,
    observe: true,
    act: false,
    images: true,
    authorityDigest: 'fixture-authority',
  };
  const resolve = (request: any, model: any) => ({
    version: 1 as const,
    purpose: 'send_computer_images_to_selected_model' as const,
    request,
    model,
    computer,
  });
  const base = {
    ownerId: 'owner',
    sessionId: 'root',
    requestId: input.id,
    resolve,
  };
  const preview = computerTaskImageConsent(base);
  expect(preview).toMatchObject({
    decision: null,
    goal: input.goal,
    imageSupport: 'unverified',
    execution: 'not_started',
  });
  expect(() =>
    computerTaskImageConsent({ ...base, ownerId: 'other' }),
  ).toThrow();
  expect(() =>
    computerTaskImageConsent({
      ...base,
      response: { digest: 'wrong', decision: 'allow' },
    }),
  ).toThrow();
  computer.images = false;
  expect(() => computerTaskImageConsent(base)).toThrow();
  computer.images = true;
  const allowed = computerTaskImageConsent({
    ...base,
    response: { digest: preview.digest, decision: 'allow' },
  });
  expect(allowed.decision).toBe('allow');
  expect(
    computerTaskImageConsent({
      ...base,
      response: { digest: preview.digest, decision: 'allow' },
    }),
  ).toEqual(allowed);
  expect(() =>
    computerTaskImageConsent({
      ...base,
      response: { digest: preview.digest, decision: 'deny' },
    }),
  ).toThrow();
  const deniedInput = {
    ...input,
    id: randomUUID(),
    nativeTaskId: 3,
    callId: 'second-call',
  };
  reserveComputerTaskRequest(deniedInput);
  bindComputerTaskRequestModel(
    'owner',
    'root',
    deniedInput.id,
    () => selection,
  );
  const deniedBase = { ...base, requestId: deniedInput.id };
  const deniedPreview = computerTaskImageConsent(deniedBase);
  expect(
    computerTaskImageConsent({
      ...deniedBase,
      response: { digest: deniedPreview.digest, decision: 'deny' },
    }).decision,
  ).toBe('deny');
  expect(() =>
    computerTaskImageConsent({
      ...deniedBase,
      response: { digest: deniedPreview.digest, decision: 'allow' },
    }),
  ).toThrow();
  const revoked = revokeComputerTaskImageConsent('owner', 'root', input.id);
  expect(revoked).toEqual({
    requestId: input.id,
    decision: 'revoked',
    scope: 'image_consent_only',
  });
  expect(revokeComputerTaskImageConsent('owner', 'root', input.id)).toEqual(
    revoked,
  );
  expect(() =>
    revokeComputerTaskImageConsent('other', 'root', input.id),
  ).toThrow();
  expect(computerTaskImageConsent(base).decision).toBe('revoked');
  expect(() =>
    computerTaskImageConsent({
      ...base,
      response: { digest: preview.digest, decision: 'allow' },
    }),
  ).toThrow();
  expect(() =>
    db.exec('DELETE FROM computer_task_image_revocations'),
  ).toThrow();
  const early = {
    ...input,
    id: randomUUID(),
    nativeTaskId: 4,
    callId: 'third-call',
  };
  reserveComputerTaskRequest(early);
  bindComputerTaskRequestModel('owner', 'root', early.id, () => selection);
  const earlyBase = { ...base, requestId: early.id };
  const earlyPreview = computerTaskImageConsent(earlyBase);
  revokeComputerTaskImageConsent('owner', 'root', early.id);
  expect(() =>
    computerTaskImageConsent({
      ...earlyBase,
      response: { digest: earlyPreview.digest, decision: 'allow' },
    }),
  ).toThrow();
  computer.authorityDigest = 'changed';
  expect(() => computerTaskImageConsent(base)).toThrow();
  expect(() =>
    db.exec("UPDATE computer_task_image_consents SET decision='deny'"),
  ).toThrow();
  stopComputerTaskRequest('owner', 'root', input.id);
  expect(() => computerTaskImageConsent(base)).toThrow();
  db.close();
});

test('consent schema initializes on an existing request database without changing existing receipts', () => {
  const db = setup();
  const input = candidate();
  reserveComputerTaskRequest(input);
  db.exec('DROP TABLE computer_task_image_consents');
  createComputerTaskRequestSchema(db);
  createComputerTaskRequestSchema(db);
  expect(
    db.prepare('SELECT id,state FROM computer_task_requests').get(),
  ).toEqual({ id: input.id, state: 'awaiting_owner' });
  expect(
    db.prepare('SELECT count(*) AS n FROM computer_task_image_consents').get(),
  ).toEqual({ n: 0 });
  db.close();
});

test.each(['stop', 'revoke'])(
  'a %s committed before Product input admission fences the start',
  (fence) => {
    const db = setup();
    const now = Date.now();
    const input = {
      ...candidate(),
      now,
      checkedAt: now,
      expiresAt: now + 60_000,
    };
    reserveComputerTaskRequest(input);
    db.prepare(
      'INSERT INTO computer_task_starts(request_id,owner_id,parent_session_id,task_session_id,device_consent_id,consent_digest,native_input_request_id,created_at) VALUES(?,?,?,?,?,?,?,?)',
    ).run(
      input.id,
      'owner',
      'root',
      'fixture-task',
      'fixture-consent',
      'a'.repeat(64),
      `computer-task-start:${input.id}`,
      now,
    );
    const start = readComputerTaskStart('owner', 'root', input.id)!;
    assertComputerTaskStartAdmission(start);
    if (fence === 'stop') stopComputerTaskRequest('owner', 'root', input.id);
    else revokeComputerTaskImageConsent('owner', 'root', input.id);
    expect(() => assertComputerTaskStartAdmission(start)).toThrow();
    expect(
      db.prepare('SELECT count(*) AS n FROM product_session_inputs').get(),
    ).toEqual({ n: 1 });
    db.close();
  },
);
