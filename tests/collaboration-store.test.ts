import Database from 'better-sqlite3';
import { afterEach, expect, test } from 'vitest';
import { createCollaborationSchema } from '../src/personal-agent/collaboration/schema.js';
import {
  bindCollaborationDatabase,
  chargeCollaborationUsage,
  cancelUndispatchedCollaborationUsage,
  configureCollaborationUsage,
  fenceCollaborationTree,
  freezeCollaborationSpawnPayload,
  provisionCollaborationChild,
  chargeCollaborationModelRequest,
  beginCollaborationSubmission,
  markCollaborationSubmitted,
  getCollaborationChild,
  finishCollaborationChild,
  failUnprovisionedReservation,
  readCollaborationTree,
  reserveCollaborationIntent,
  reserveCollaborationSpawn,
} from '../src/personal-agent/collaboration/store.js';

import { serializeCollaborationContext } from '../src/personal-agent/collaboration/context-snapshot.js';

const db = new Database(':memory:');
db.pragma('foreign_keys = ON');
db.exec(`CREATE TABLE users(id TEXT PRIMARY KEY);
CREATE TABLE registered_groups(jid TEXT PRIMARY KEY);
CREATE TABLE agent_profiles(id TEXT PRIMARY KEY,owner_user_id TEXT,status TEXT);
CREATE TABLE product_session_runtimes(session_id TEXT PRIMARY KEY,owner_user_id TEXT,workspace_jid TEXT,runtime_kind TEXT,state TEXT);
CREATE TABLE product_session_inputs(id TEXT PRIMARY KEY,session_id TEXT,request_id TEXT,submission_id INTEGER);
INSERT INTO users VALUES('owner'); INSERT INTO registered_groups VALUES('workspace'),('child-workspace');
INSERT INTO agent_profiles VALUES('profile','owner','active');
INSERT INTO product_session_runtimes VALUES('root','owner','workspace','pi-durable','ready');
INSERT INTO product_session_inputs VALUES('input','root','input-request',1);`);
createCollaborationSchema(db);
bindCollaborationDatabase(db);
afterEach(() => {
  db.exec(
    'DELETE FROM collaboration_usage_cancellations; DELETE FROM collaboration_usage_charges; DELETE FROM collaboration_usage_limits; DELETE FROM collaboration_spawns; DELETE FROM collaboration_budgets; DELETE FROM collaboration_tree_controls; DELETE FROM collaboration_threads',
  );
});
const intent = {
  ownerId: 'owner',
  workspaceJid: 'workspace',
  rootSessionId: 'root',
  profileId: 'profile',
  expectedEpoch: 0,
  sourceInputId: 'input',
  sourceRequestId: 'input-request',
  sourceToolTaskId: '1',
  sourceGenerationTaskId: '2',
  sourceCallId: 'call',
  requestId: 'request',
  requestDigest: 'a'.repeat(64),
  contextMode: 'none' as const,
  contextDigest: 'b'.repeat(64),
  grantDigest: 'c'.repeat(64),
  id: 'spawn',
  now: 'now',
};
test('read is side effect free; reservation deduplicates and detects conflicts', () => {
  expect(readCollaborationTree('root', 'owner', 'workspace')).toBeNull();
  expect(reserveCollaborationIntent(intent)).toMatchObject({
    id: 'spawn',
    state: 'reserved',
  });
  expect(
    reserveCollaborationIntent({ ...intent, id: 'another' }),
  ).toMatchObject({ id: 'spawn' });
  expect(() =>
    reserveCollaborationIntent({ ...intent, requestDigest: 'd'.repeat(64) }),
  ).toThrow();
  expect(
    db
      .prepare(
        'SELECT children_reserved,live_reserved FROM collaboration_budgets',
      )
      .get(),
  ).toEqual({ children_reserved: 1, live_reserved: 1 });
});
test('rejects wrong input owner, bounds seats and fences stale epochs', () => {
  expect(() =>
    reserveCollaborationIntent({ ...intent, ownerId: 'other' }),
  ).toThrow();
  expect(() =>
    reserveCollaborationIntent({ ...intent, sourceRequestId: 'wrong' }),
  ).toThrow();
  for (let i = 0; i < 3; i++)
    reserveCollaborationIntent({
      ...intent,
      id: `spawn${i}`,
      requestId: `request${i}`,
    });
  expect(() =>
    reserveCollaborationIntent({
      ...intent,
      id: 'overflow',
      requestId: 'overflow',
    }),
  ).toThrow();
  fenceCollaborationTree('root', 1, 0);
  expect(() =>
    reserveCollaborationIntent({ ...intent, id: 'stale', requestId: 'stale' }),
  ).toThrow();
  expect(() => fenceCollaborationTree('root', 1, 0)).toThrow();
});

test('releases only proven unprovisioned failure and is idempotent', () => {
  reserveCollaborationIntent(intent);
  expect(failUnprovisionedReservation('root', 'spawn', 'later')).toBe(true);
  expect(failUnprovisionedReservation('root', 'spawn', 'later')).toBe(false);
  expect(
    db
      .prepare(
        'SELECT children_reserved,live_reserved FROM collaboration_budgets',
      )
      .get(),
  ).toEqual({ children_reserved: 0, live_reserved: 0 });
  expect(() =>
    failUnprovisionedReservation('root', 'missing', 'later'),
  ).toThrow();
});

test('terminal child releases live capacity exactly once', () => {
  reserveCollaborationIntent(intent);
  db.prepare(
    "INSERT INTO product_session_runtimes VALUES ('child','owner','workspace','pi-durable','ready')",
  ).run();
  db.prepare(
    "INSERT INTO collaboration_threads(thread_id,root_session_id,parent_session_id,owner_user_id,workspace_jid,profile_id,depth,status,created_at) VALUES ('child','root','root','owner','workspace','profile',1,'running','now')",
  ).run();
  db.prepare(
    "UPDATE collaboration_spawns SET child_thread_id='child', state='provisioned' WHERE id='spawn'",
  ).run();
  finishCollaborationChild('root', 'child', 'completed', 1, 'later');
  expect(
    db
      .prepare(
        'SELECT children_reserved,live_reserved FROM collaboration_budgets',
      )
      .get(),
  ).toEqual({ children_reserved: 1, live_reserved: 0 });
  expect(() =>
    finishCollaborationChild('root', 'child', 'completed', 1, 'later'),
  ).toThrow();
  db.prepare("DELETE FROM collaboration_spawns WHERE id='spawn'").run();
  db.prepare("DELETE FROM collaboration_threads WHERE thread_id='child'").run();
  db.prepare(
    "DELETE FROM product_session_runtimes WHERE session_id='child'",
  ).run();
});

test('freezes the approved context and stable identities across replay', () => {
  const context = serializeCollaborationContext({ mode: 'none' });
  reserveCollaborationIntent({ ...intent, contextDigest: context.digest });
  const payload = {
    spawnId: 'spawn',
    rootSessionId: 'root',
    ownerId: 'owner',
    expectedEpoch: 0,
    childSessionId: '11111111-1111-4111-8111-111111111111',
    childWorkspaceJid: 'web:collaboration-11111111-1111-4111-8111-111111111111',
    task: 'Investigate',
    contextJson: context.json,
    contextDigest: context.digest,
    now: 'now',
  };
  expect(freezeCollaborationSpawnPayload(payload)).toMatchObject({
    child_session_id: '11111111-1111-4111-8111-111111111111',
    child_workspace_jid:
      'web:collaboration-11111111-1111-4111-8111-111111111111',
  });
  expect(
    freezeCollaborationSpawnPayload({
      ...payload,
      childSessionId: 'child-2',
      childWorkspaceJid: 'workspace-2',
    }),
  ).toMatchObject({ child_session_id: '11111111-1111-4111-8111-111111111111' });
  expect(() =>
    freezeCollaborationSpawnPayload({ ...payload, task: 'Different' }),
  ).toThrow();
  expect(() =>
    db.prepare("UPDATE collaboration_spawn_payloads SET task='changed'").run(),
  ).toThrow();
  fenceCollaborationTree('root', 1, 0);
  expect(() => freezeCollaborationSpawnPayload(payload)).toThrow();
});

test('context snapshot excludes unsupported roles and fields', () => {
  expect(() =>
    serializeCollaborationContext({
      mode: 'last_n',
      entries: [{ source_id: '1', role: 'tool', text: 'secret' }],
    }),
  ).toThrow();
  expect(() =>
    serializeCollaborationContext({
      mode: 'last_n',
      entries: [
        { source_id: '1', role: 'user', text: 'hello', receipt: 'secret' },
      ],
    }),
  ).toThrow();
  expect(() =>
    serializeCollaborationContext({
      mode: 'last_n',
      entries: Array.from({ length: 7 }, (_, i) => ({
        source_id: String(i),
        role: 'user',
        text: 'hello',
      })),
    }),
  ).toThrow();
});

test('reservation and payload freeze roll back together on invalid snapshot', () => {
  const context = serializeCollaborationContext({ mode: 'none' });
  const payload = {
    childSessionId: '22222222-2222-4222-8222-222222222222',
    childWorkspaceJid: 'web:collaboration-22222222-2222-4222-8222-222222222222',
    task: 'task',
    contextJson: context.json,
    contextDigest: 'bad',
    now: 'now',
  };
  expect(() =>
    reserveCollaborationSpawn(
      { ...intent, contextDigest: context.digest },
      payload,
    ),
  ).toThrow();
  expect(
    db.prepare('SELECT count(*) AS n FROM collaboration_spawns').get(),
  ).toEqual({ n: 0 });
  expect(
    db.prepare('SELECT count(*) AS n FROM collaboration_threads').get(),
  ).toEqual({ n: 0 });
  expect(
    reserveCollaborationSpawn(
      { ...intent, contextDigest: context.digest },
      { ...payload, contextDigest: context.digest },
    ).payload,
  ).toMatchObject({ child_session_id: '22222222-2222-4222-8222-222222222222' });
});

test('provisions and binds child records atomically, then replays the same child', () => {
  const context = serializeCollaborationContext({ mode: 'none' });
  const id = '33333333-3333-4333-8333-333333333333';
  const workspace = `web:collaboration-${id}`;
  reserveCollaborationSpawn(
    { ...intent, contextDigest: context.digest },
    {
      childSessionId: id,
      childWorkspaceJid: workspace,
      task: 'task',
      contextJson: context.json,
      contextDigest: context.digest,
      now: 'now',
    },
  );
  const provision = {
    spawnId: 'spawn',
    rootSessionId: 'root',
    ownerId: 'owner',
    now: 'later',
    createRecords(binding: {
      sessionId: string;
      workspaceJid: string;
      profileId: string;
    }) {
      db.prepare('INSERT INTO registered_groups VALUES (?)').run(
        binding.workspaceJid,
      );
      db.prepare(
        "INSERT INTO product_session_runtimes VALUES (?,?,?,'pi-durable','provisioning')",
      ).run(binding.sessionId, 'owner', binding.workspaceJid);
    },
  };
  expect(() =>
    provisionCollaborationChild({
      ...provision,
      createRecords: () => {
        db.prepare('INSERT INTO registered_groups VALUES (?)').run(workspace);
        throw new Error('failed provisioning');
      },
    }),
  ).toThrow('failed provisioning');
  expect(
    db.prepare('SELECT * FROM registered_groups WHERE jid=?').get(workspace),
  ).toBeUndefined();
  expect(provisionCollaborationChild(provision)).toMatchObject({
    state: 'provisioned',
    child_thread_id: id,
  });
  expect(getCollaborationChild(id)).toMatchObject({
    bound_child: id,
    child_owner: 'owner',
    admitted_epoch: 0,
    current_epoch: 0,
  });
  for (let i = 0; i < 30; i++) {
    expect(beginCollaborationSubmission('spawn', 'owner')).toMatchObject({
      child_session_id: id,
    });
  }
  expect(getCollaborationChild(id)).toMatchObject({ state: 'uncertain' });
  markCollaborationSubmitted('spawn', 'owner');
  markCollaborationSubmitted('spawn', 'owner');
  expect(getCollaborationChild(id)).toMatchObject({ state: 'submitted' });
  for (let i = 0; i < 8; i++) chargeCollaborationModelRequest(id);
  expect(() => chargeCollaborationModelRequest(id)).toThrow('budget exhausted');
  expect(
    db
      .prepare(
        'SELECT requests_used FROM collaboration_model_budgets WHERE thread_id=?',
      )
      .get('root'),
  ).toEqual({ requests_used: 8 });
  expect(
    provisionCollaborationChild({
      ...provision,
      createRecords: () => {
        throw new Error('must not repeat');
      },
    }),
  ).toMatchObject({ child_thread_id: id });
  fenceCollaborationTree('root', 1, 0);
  expect(() => beginCollaborationSubmission('spawn', 'owner')).toThrow(
    'authority unavailable',
  );
  expect(() => markCollaborationSubmitted('spawn', 'owner')).toThrow('fenced');
  db.prepare("DELETE FROM collaboration_spawns WHERE id='spawn'").run();
  expect(getCollaborationChild(id)).toMatchObject({ state: 'missing' });
  db.prepare('DELETE FROM collaboration_threads WHERE thread_id=?').run(id);
  db.prepare('DELETE FROM product_session_runtimes WHERE session_id=?').run(id);
  db.prepare('DELETE FROM registered_groups WHERE jid=?').run(workspace);
});

test('fork snapshots bound the selected user data and omit likely credentials', async () => {
  const { snapshotCollaborationInputs } =
    await import('../src/personal-agent/collaboration/context-snapshot.js');
  const inputs = [
    { sourceId: '1', content: 'Earlier authorized request' },
    { sourceId: '2', content: 'api_key=sk-sensitive-value-12345' },
    { sourceId: '3', content: 'Latest authorized request' },
  ];
  expect(
    snapshotCollaborationInputs('none', undefined, inputs).snapshot,
  ).toEqual({ mode: 'none' });
  expect(
    snapshotCollaborationInputs('last_n', 2, inputs).snapshot,
  ).toMatchObject({
    mode: 'last_n',
    entries: [{ source_id: '3' }],
  });
  expect(
    JSON.stringify(
      snapshotCollaborationInputs('summary', undefined, inputs).snapshot,
    ),
  ).not.toContain('sk-sensitive');
  expect(
    snapshotCollaborationInputs('last_n', undefined, inputs).snapshot,
  ).toMatchObject({
    mode: 'last_n',
    entries: [{ source_id: '1' }, { source_id: '3' }],
  });
  expect(() => snapshotCollaborationInputs('last_n', 7, inputs)).toThrow();
});

test('child profile must be active and owned by the parent owner', () => {
  db.prepare(
    "INSERT INTO agent_profiles VALUES ('other-profile','another-owner','active')",
  ).run();
  db.prepare(
    "INSERT INTO agent_profiles VALUES ('owned-profile','owner','active')",
  ).run();
  const context = serializeCollaborationContext({ mode: 'none' });
  const id = '44444444-4444-4444-8444-444444444444';
  const payload = {
    childSessionId: id,
    childWorkspaceJid: `web:collaboration-${id}`,
    childProfileId: 'other-profile',
    task: 'task',
    contextJson: context.json,
    contextDigest: context.digest,
    now: 'now',
  };
  expect(() =>
    reserveCollaborationSpawn(
      { ...intent, contextDigest: context.digest },
      payload,
    ),
  ).toThrow('Child profile unavailable');
  expect(
    reserveCollaborationSpawn(
      { ...intent, contextDigest: context.digest },
      {
        ...payload,
        childProfileId: 'owned-profile',
      },
    ).payload,
  ).toMatchObject({ child_profile_id: 'owned-profile' });
  db.prepare("DELETE FROM collaboration_spawns WHERE id='spawn'").run();
  db.prepare(
    "DELETE FROM agent_profiles WHERE id IN ('other-profile','owned-profile')",
  ).run();
});

test('30 concurrent retries reserve one child and reject changed request parameters', async () => {
  const context = serializeCollaborationContext({ mode: 'none' });
  const input = { ...intent, contextDigest: context.digest };
  const payload = {
    childSessionId: '55555555-5555-4555-8555-555555555555',
    childWorkspaceJid: 'web:collaboration-55555555-5555-4555-8555-555555555555',
    task: 'same task',
    contextJson: context.json,
    contextDigest: context.digest,
    now: 'now',
  };
  const attempts = await Promise.all(
    Array.from({ length: 30 }, (_, index) =>
      Promise.resolve().then(() =>
        reserveCollaborationSpawn(
          { ...input, id: `attempt-${index}` },
          payload,
        ),
      ),
    ),
  );
  expect(new Set(attempts.map((result) => result.reservation.id)).size).toBe(1);
  expect(
    db.prepare('SELECT count(*) AS n FROM collaboration_spawns').get(),
  ).toEqual({ n: 1 });
  expect(
    db.prepare('SELECT count(*) AS n FROM collaboration_spawn_payloads').get(),
  ).toEqual({ n: 1 });
  expect(() =>
    reserveCollaborationSpawn(
      { ...input, requestDigest: 'd'.repeat(64) },
      payload,
    ),
  ).toThrow('conflict');
  expect(() =>
    reserveCollaborationSpawn(input, { ...payload, task: 'different task' }),
  ).toThrow('conflict');
});

test('usage charges atomically debit both scopes, deduplicate and respect fences', () => {
  reserveCollaborationIntent(intent);
  db.prepare(
    "INSERT INTO product_session_runtimes VALUES ('child','owner','child-workspace','pi-durable','ready')",
  ).run();
  db.prepare(
    "INSERT INTO collaboration_threads(thread_id,root_session_id,parent_session_id,owner_user_id,workspace_jid,profile_id,depth,status,created_at) VALUES ('child','root','root','owner','child-workspace','profile',1,'running','now')",
  ).run();
  const unlinkedLimits = {
    messages: 2,
    model_calls: 3,
    tool_calls: 4,
    elapsed_ms: 1000,
  };
  expect(() =>
    configureCollaborationUsage('root', 'child', unlinkedLimits),
  ).toThrow();
  db.prepare(
    "UPDATE collaboration_spawns SET child_thread_id='child', state='provisioned' WHERE id='spawn'",
  ).run();
  const limits = {
    messages: 2,
    model_calls: 3,
    tool_calls: 4,
    elapsed_ms: 1000,
  };
  configureCollaborationUsage('root', 'root', limits);
  configureCollaborationUsage('root', 'child', { ...limits, messages: 1 });
  expect(() =>
    configureCollaborationUsage('root', 'root', { ...limits, messages: 3 }),
  ).toThrow();
  const charge = {
    root: 'root',
    thread: 'child',
    epoch: 0,
    requestId: 'one',
    metric: 'messages' as const,
    amount: 1,
    now: 'now',
  };
  expect(chargeCollaborationUsage(charge)).toBe(true);
  expect(chargeCollaborationUsage(charge)).toBe(false);
  expect(() => chargeCollaborationUsage({ ...charge, amount: 2 })).toThrow();
  expect(() =>
    chargeCollaborationUsage({ ...charge, requestId: 'two' }),
  ).toThrow();
  expect(
    db
      .prepare(
        "SELECT thread_id,used FROM collaboration_usage_limits WHERE metric='messages' ORDER BY thread_id",
      )
      .all(),
  ).toEqual([
    { thread_id: 'child', used: 1 },
    { thread_id: 'root', used: 1 },
  ]);
  const modelCharge = {
    ...charge,
    requestId: 'model-cancel',
    metric: 'model_calls' as const,
  };
  expect(chargeCollaborationUsage(modelCharge)).toBe(true);
  expect(
    cancelUndispatchedCollaborationUsage('root', 'model-cancel', 'now'),
  ).toBe(true);
  expect(
    cancelUndispatchedCollaborationUsage('root', 'model-cancel', 'now'),
  ).toBe(false);
  expect(
    db
      .prepare(
        "SELECT used FROM collaboration_usage_limits WHERE thread_id='root' AND metric='model_calls'",
      )
      .get(),
  ).toEqual({ used: 0 });
  fenceCollaborationTree('root', 1, 0);
  expect(() =>
    chargeCollaborationUsage({ ...charge, requestId: 'three' }),
  ).toThrow();
  db.exec(
    "DELETE FROM collaboration_usage_cancellations; DELETE FROM collaboration_usage_charges; DELETE FROM collaboration_usage_limits; DELETE FROM collaboration_spawns; DELETE FROM collaboration_threads WHERE thread_id='child'; DELETE FROM product_session_runtimes WHERE session_id='child'",
  );
});

test('persists immutable spawn purpose/retention policy, rejects replay policy conflict, and initializes kept retention on provision', () => {
  const context = serializeCollaborationContext({ mode: 'none' });
  expect(() =>
    reserveCollaborationIntent({
      ...intent,
      contextDigest: context.digest,
      purpose: 'persistent_thread',
      retentionPolicy: 'ephemeral',
    }),
  ).toThrow();

  reserveCollaborationIntent({
    ...intent,
    contextDigest: context.digest,
    purpose: 'persistent_thread',
    retentionPolicy: 'kept',
  });
  expect(() =>
    reserveCollaborationIntent({
      ...intent,
      contextDigest: context.digest,
      purpose: 'helper',
      retentionPolicy: 'ephemeral',
    }),
  ).toThrow('Collaboration request conflict');
  expect(
    db
      .prepare(
        'SELECT version,purpose,retention_policy FROM collaboration_spawn_policies WHERE spawn_id=?',
      )
      .get('spawn'),
  ).toEqual({
    version: 1,
    purpose: 'persistent_thread',
    retention_policy: 'kept',
  });
  expect(() =>
    db
      .prepare(
        "UPDATE collaboration_spawn_policies SET purpose='helper' WHERE spawn_id='spawn'",
      )
      .run(),
  ).toThrow('Spawn policy is immutable');

  const childId = '22222222-2222-4222-8222-222222222222';
  const childJid = `web:collaboration-${childId}`;
  freezeCollaborationSpawnPayload({
    spawnId: 'spawn',
    rootSessionId: 'root',
    ownerId: 'owner',
    expectedEpoch: 0,
    childSessionId: childId,
    childWorkspaceJid: childJid,
    task: 'Persist this thread',
    contextJson: context.json,
    contextDigest: context.digest,
    now: 'now',
  });
  provisionCollaborationChild({
    spawnId: 'spawn',
    rootSessionId: 'root',
    ownerId: 'owner',
    now: 'now',
    createRecords(binding) {
      db.prepare('INSERT INTO registered_groups VALUES (?)').run(
        binding.workspaceJid,
      );
      db.prepare(
        "INSERT INTO product_session_runtimes VALUES (?,'owner',?,'pi-durable','provisioning')",
      ).run(binding.sessionId, binding.workspaceJid);
    },
  });
  expect(
    db
      .prepare(
        'SELECT version,purpose,retention_policy FROM collaboration_child_policies WHERE child_session_id=?',
      )
      .get(childId),
  ).toEqual({
    version: 1,
    purpose: 'persistent_thread',
    retention_policy: 'kept',
  });
  expect(
    db
      .prepare(
        'SELECT retention,revision FROM collaboration_helper_retention WHERE child_session_id=?',
      )
      .get(childId),
  ).toEqual({ retention: 'kept', revision: 1 });
  expect(() =>
    db
      .prepare(
        "UPDATE collaboration_child_policies SET retention_policy='ephemeral' WHERE child_session_id=?",
      )
      .run(childId),
  ).toThrow('Child policy is immutable');

  db.exec(
    `DELETE FROM collaboration_helper_retention WHERE child_session_id='${childId}';
     DELETE FROM collaboration_model_budgets;
     DELETE FROM collaboration_usage_limits;
     DELETE FROM collaboration_spawns;
     DELETE FROM collaboration_threads WHERE thread_id='${childId}';
     DELETE FROM product_session_runtimes WHERE session_id='${childId}';
     DELETE FROM registered_groups WHERE jid='${childJid}'`,
  );
});
