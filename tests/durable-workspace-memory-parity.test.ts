import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

const root = fs.mkdtempSync(
  path.join(os.tmpdir(), 'durable-workspace-memory-parity-'),
);
const dataDir = path.join(root, 'data');
const storeDir = path.join(dataDir, 'db');
const groupsDir = path.join(dataDir, 'groups');
const externalDir = path.join(root, 'external-claude');
const projectRoot = path.join(root, 'project-root');

for (const dir of [dataDir, storeDir, groupsDir, externalDir, projectRoot]) {
  fs.mkdirSync(dir, { recursive: true });
}

vi.mock('../src/config.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  DATA_DIR: dataDir,
  STORE_DIR: storeDir,
  GROUPS_DIR: groupsDir,
}));
vi.mock('../src/runtime-config.js', async (original) => {
  const actual = await original<Record<string, unknown>>();
  return {
    ...actual,
    getEffectiveExternalDir: () => externalDir,
    getDefaultProviderId: () => 'provider-1',
    resolveProviderById: () => ({
      config: {
        anthropicBaseUrl: 'http://127.0.0.1:19999/v1',
        anthropicModel: 'fixture-model',
        anthropicApiKey: 'sk-fixture-key',
      },
      customEnv: {
        MINICLAW_MODEL_API: 'openai-completions',
      },
    }),
  };
});
vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const db = await import('../src/db.js');
const { renderWorkspaceMemorySnapshotBlock } =
  await import('../container/agent-runner/src/workspace-memory-context.js');
const { getWorkspaceMemorySnapshot } =
  await import('../src/memory-service.js');
const {
  attachUntrustedTurnBlocks,
  extractLatestUserQueryText,
  rekeyGenerationFrames,
} = await import('../src/personal-agent/turn-context.js');
const {
  buildDurableWorkspaceMemorySnapshotBlock,
  createDurableWorkspaceMemoryTools,
  renderDurableWorkspaceMemorySnapshotBlock,
} = await import('../src/personal-agent/durable-workspace-memory.js');
const { productModelConfiguration } =
  await import('../src/personal-agent/product-model.js');

const OWNER_ID = 'wm-owner-1';
const OTHER_USER_ID = 'wm-other-2';
const WORKSPACE_A = 'web:wm-alpha';
const WORKSPACE_B = 'web:wm-beta';

function createFakeToolApi(
  taskId: number,
  callId: string,
  memoStore: Map<string, unknown>,
) {
  return {
    conversationId: 1 as any,
    taskId,
    callId,
    async memo(key: string, valueOrContext?: unknown, maybeContext?: unknown) {
      // Matches Pi Durable ToolAPI: api.memo(key, context) reads existing;
      // api.memo(key, candidate, context) writes-if-absent and returns memo.
      if (maybeContext === undefined) {
        return memoStore.get(key);
      }
      if (!memoStore.has(key)) {
        memoStore.set(key, valueOrContext);
      }
      return memoStore.get(key);
    },
  } as any;
}

beforeAll(() => {
  db.initDatabase();
  const now = new Date().toISOString();
  db.createUser({
    id: OWNER_ID,
    username: 'wm_alice',
    password_hash: 'fixture',
    display_name: 'Alice',
    role: 'admin',
    status: 'active',
    must_change_password: false,
    created_at: now,
    updated_at: now,
  });
  db.createUser({
    id: OTHER_USER_ID,
    username: 'wm_bob',
    password_hash: 'fixture',
    display_name: 'Bob',
    role: 'member',
    status: 'active',
    must_change_password: false,
    created_at: now,
    updated_at: now,
  });
  db.setRegisteredGroup(WORKSPACE_A, {
    name: 'Alpha Workspace',
    folder: 'wm-alpha',
    created_by: OWNER_ID,
    executionMode: 'host',
    added_at: now,
    is_home: false,
  });
  db.setRegisteredGroup(WORKSPACE_B, {
    name: 'Beta Workspace',
    folder: 'wm-beta',
    created_by: OTHER_USER_ID,
    executionMode: 'host',
    added_at: now,
    is_home: false,
  });
});

afterAll(() => {
  db.closeDatabase();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('Durable Workspace Memory v2 parity, crash replay, and turn context', () => {
  test('turn-context attaches only to latest user turn, deduplicates retries, unwraps JSON queries, and rekeys all 3 frame maps', () => {
    const rawMessages = [
      { role: 'system', content: 'System rules stay clean.' },
      {
        role: 'user',
        content: JSON.stringify({
          content: 'Check deployment database decision',
          followUpBehavior: 'queue',
          sender: OWNER_ID,
          senderName: 'Alice',
        }),
      },
    ];
    expect(extractLatestUserQueryText(rawMessages)).toBe(
      'Check deployment database decision',
    );

    const blocks = [
      {
        tag: 'workspace_memory_snapshot',
        content:
          '<workspace_memory_snapshot trust="historical_data">{"test":1}</workspace_memory_snapshot>',
      },
      {
        tag: 'effective_skills_index',
        content:
          '<effective_skills_index trust="catalog_metadata">{"skills":[]}</effective_skills_index>',
      },
    ];
    const once = attachUntrustedTurnBlocks(rawMessages, blocks);
    expect(once[0]!.content).toBe('System rules stay clean.');
    expect(once[1]!.content).toContain('<workspace_memory_snapshot');
    expect(once[1]!.content).toContain('<effective_skills_index');
    expect(extractLatestUserQueryText(once)).toBe(
      'Check deployment database decision',
    );

    // Retrying with the same tags does not duplicate blocks.
    const twice = attachUntrustedTurnBlocks(once, blocks);
    expect(twice[1]!.content).toBe(once[1]!.content);

    // Frame digest rekey keeps all 3 maps synchronized.
    const memberFrames = new Map<string, unknown>([['orig', { run_id: 'r1' }]]);
    const observationFrames = new Map<string, unknown>([
      ['orig', { trace: 't1' }],
    ]);
    const collaborationFrames = new Map<string, unknown>([
      ['orig', { root: 's1' }],
    ]);
    rekeyGenerationFrames('orig', 'final', {
      memberFrames,
      observationFrames,
      collaborationFrames,
    });
    expect(memberFrames.get('final')).toEqual({ run_id: 'r1' });
    expect(observationFrames.get('final')).toEqual({ trace: 't1' });
    expect(collaborationFrames.get('final')).toEqual({ root: 's1' });
    expect(memberFrames.has('orig')).toBe(false);
    expect(observationFrames.has('orig')).toBe(false);
    expect(collaborationFrames.has('orig')).toBe(false);
  });

  test('executes full CRUD, CAS conflict, crash-before-checkpoint replay idempotency, and ACL enforcement', async () => {
    let allowWrite = true;
    const sessionId = randomUUID();
    const { readTools, writeTools } = createDurableWorkspaceMemoryTools({
      sessionId,
      ownerUserId: OWNER_ID,
      workspaceJid: WORKSPACE_A,
      authorizeTool: async () => () => {},
      allowWrite: () => allowWrite,
    });
    const [searchTool, getTool] = readTools;
    const [rememberTool, updateTool, forgetTool] = writeTools;

    // 1. Remember + crash replay (same taskId & callId & memo -> zero duplicate writes)
    const memoCreate = new Map<string, unknown>();
    const createArgs = {
      kind: 'decision' as const,
      title: 'Canonical store',
      content: 'Use SQLite WAL & <escaped> tokens.',
      canonical_key: 'storage.engine',
    };
    const createRes1 = JSON.parse(
      (
        (
          await rememberTool.execute(
            createArgs,
            createFakeToolApi(101, 'call-create-1', memoCreate),
            {} as any,
          )
        ).output[0] as { text: string }
      ).text,
    );
    expect(createRes1.replayed).toBe(false);
    expect(createRes1.item.revision).toBe(1);

    // Simulate crash before Pi Durable saved tool checkpoint: replay executes again with same memo & ids.
    const createResReplay = JSON.parse(
      (
        (
          await rememberTool.execute(
            createArgs,
            createFakeToolApi(101, 'call-create-1', memoCreate),
            {} as any,
          )
        ).output[0] as { text: string }
      ).text,
    );
    expect(createResReplay.replayed).toBe(true);
    expect(createResReplay.item.id).toBe(createRes1.item.id);
    expect(createResReplay.item.revision).toBe(1);

    // Tampered replay with same memo but mutated args is rejected.
    await expect(
      rememberTool.execute(
        { ...createArgs, content: 'Tampered content' },
        createFakeToolApi(101, 'call-create-1', memoCreate),
        {} as any,
      ),
    ).rejects.toThrow('Workspace memory memo binding conflict');

    // 2. Snapshot rendering parity with container/agent-runner
    const snapshot = getWorkspaceMemorySnapshot({
      actor: { id: OWNER_ID, role: 'admin' },
      workspaceJid: WORKSPACE_A,
      query: 'Canonical',
    });
    const containerBlock = renderWorkspaceMemorySnapshotBlock(snapshot);
    const durableBlock = renderDurableWorkspaceMemorySnapshotBlock(snapshot);
    const builtBlock = buildDurableWorkspaceMemorySnapshotBlock({
      ownerUserId: OWNER_ID,
      workspaceJid: WORKSPACE_A,
      query: 'Canonical',
    });
    expect(durableBlock).toBe(containerBlock);
    expect(builtBlock).toBe(containerBlock);
    expect(builtBlock).toContain('\\u003cworkspace_memory');
    expect(builtBlock).toContain('\\u0026lt;escaped\\u0026gt;');

    // 3. Search & Get
    const searchRes = JSON.parse(
      (
        (
          await searchTool.execute(
            { query: 'SQLite WAL' },
            createFakeToolApi(102, 'call-search-1', new Map()),
            {} as any,
          )
        ).output[0] as { text: string }
      ).text,
    );
    expect(searchRes.hits).toHaveLength(1);
    expect(searchRes.hits[0].item.id).toBe(createRes1.item.id);

    const getRes = JSON.parse(
      (
        (
          await getTool.execute(
            { item_id: createRes1.item.id },
            createFakeToolApi(103, 'call-get-1', new Map()),
            {} as any,
          )
        ).output[0] as { text: string }
      ).text,
    );
    expect(getRes.item.content).toBe('Use SQLite WAL & <escaped> tokens.');

    // 4. Update rev 1 -> 2 + crash replay (idempotency runs BEFORE CAS so replay does not hit revision_conflict)
    const memoUpdate = new Map<string, unknown>();
    const updateArgs = {
      item_id: createRes1.item.id,
      expected_revision: 1,
      content: 'Use SQLite WAL with checkpointing.',
    };
    const updateRes1 = JSON.parse(
      (
        (
          await updateTool.execute(
            updateArgs,
            createFakeToolApi(104, 'call-update-1', memoUpdate),
            {} as any,
          )
        ).output[0] as { text: string }
      ).text,
    );
    expect(updateRes1.replayed).toBe(false);
    expect(updateRes1.item.revision).toBe(2);

    const updateResReplay = JSON.parse(
      (
        (
          await updateTool.execute(
            updateArgs,
            createFakeToolApi(104, 'call-update-1', memoUpdate),
            {} as any,
          )
        ).output[0] as { text: string }
      ).text,
    );
    expect(updateResReplay.replayed).toBe(true);
    expect(updateResReplay.item.revision).toBe(2);

    // Distinct new call with stale expected_revision: 1 fails with revision_conflict
    await expect(
      updateTool.execute(
        {
          item_id: createRes1.item.id,
          expected_revision: 1,
          content: 'Stale write',
        },
        createFakeToolApi(105, 'call-update-stale', new Map()),
        {} as any,
      ),
    ).rejects.toThrow(/revision_conflict/);

    // 5. Reserved canonical key & cross-workspace access rejections
    await expect(
      rememberTool.execute(
        {
          kind: 'fact',
          content: 'Fake owner',
          canonical_key: 'miniclaw.owner.preferred_address',
        },
        createFakeToolApi(106, 'call-reserved', new Map()),
        {} as any,
      ),
    ).rejects.toThrow(/reserved_canonical_key/);

    const foreignCreate = rememberTool;
    const otherTools = createDurableWorkspaceMemoryTools({
      sessionId: randomUUID(),
      ownerUserId: OTHER_USER_ID,
      workspaceJid: WORKSPACE_B,
      authorizeTool: async () => () => {},
      allowWrite: () => true,
    });
    const betaCreated = JSON.parse(
      (
        (
          await otherTools.writeTools[0].execute(
            { kind: 'fact', content: 'Beta secret' },
            createFakeToolApi(1, 'beta-1', new Map()),
            {} as any,
          )
        ).output[0] as { text: string }
      ).text,
    );
    expect(foreignCreate).toBeDefined();
    await expect(
      getTool.execute(
        { item_id: betaCreated.item.id },
        createFakeToolApi(107, 'call-cross', new Map()),
        {} as any,
      ),
    ).rejects.toThrow(/not_found/);

    // 6. Automated Goal / Routine read-only enforcement
    allowWrite = false;
    await expect(
      rememberTool.execute(
        { kind: 'fact', content: 'Should block in routine' },
        createFakeToolApi(108, 'call-ro-1', new Map()),
        {} as any,
      ),
    ).rejects.toThrow('disabled');
    await expect(
      updateTool.execute(
        {
          item_id: createRes1.item.id,
          expected_revision: 2,
          content: 'Blocked',
        },
        createFakeToolApi(109, 'call-ro-2', new Map()),
        {} as any,
      ),
    ).rejects.toThrow('disabled');
    await expect(
      forgetTool.execute(
        { item_id: createRes1.item.id, expected_revision: 2 },
        createFakeToolApi(110, 'call-ro-3', new Map()),
        {} as any,
      ),
    ).rejects.toThrow('disabled');
    // Reads remain allowed
    const roRead = await getTool.execute(
      { item_id: createRes1.item.id },
      createFakeToolApi(111, 'call-ro-read', new Map()),
      {} as any,
    );
    expect(roRead.output[0]).toBeTruthy();

    // 7. Forget + crash replay
    allowWrite = true;
    const memoForget = new Map<string, unknown>();
    const forgetRes1 = JSON.parse(
      (
        (
          await forgetTool.execute(
            {
              item_id: createRes1.item.id,
              expected_revision: 2,
              reason: 'obsolete',
            },
            createFakeToolApi(112, 'call-forget-1', memoForget),
            {} as any,
          )
        ).output[0] as { text: string }
      ).text,
    );
    expect(forgetRes1.replayed).toBe(false);
    expect(forgetRes1.item.status).toBe('deleted');

    const forgetResReplay = JSON.parse(
      (
        (
          await forgetTool.execute(
            {
              item_id: createRes1.item.id,
              expected_revision: 2,
              reason: 'obsolete',
            },
            createFakeToolApi(112, 'call-forget-1', memoForget),
            {} as any,
          )
        ).output[0] as { text: string }
      ).text,
    );
    expect(forgetResReplay.replayed).toBe(true);
    expect(forgetResReplay.item.status).toBe('deleted');
  });

  test('preserves historical Durable config_fingerprint so existing checkpoints recover without mismatch', () => {
    const config = productModelConfiguration(WORKSPACE_A, 'provider-1');
    const legacyFingerprint = createHash('sha256')
      .update(
        JSON.stringify({
          id: 'provider-1',
          api: 'openai-completions',
          baseUrl: 'http://127.0.0.1:19999/v1',
          modelId: 'fixture-model',
          folder: 'wm-alpha',
          root: null,
          profile: config.profile?.identity_hash,
        }),
      )
      .digest('hex');
    expect(config.fingerprint).toBe(legacyFingerprint);
  });
});
