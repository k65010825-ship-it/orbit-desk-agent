import { once } from 'node:events';
import { createServer } from 'node:http';
import type net from 'node:net';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';

const root = fs.mkdtempSync(
  path.join(os.tmpdir(), 'durable-product-runtime-parity-'),
);
const dataDir = path.join(root, 'data');
const storeDir = path.join(dataDir, 'db');
const groupsDir = path.join(dataDir, 'groups');
const externalDir = path.join(root, 'external-claude');
let providerPort = 0;

for (const dir of [dataDir, storeDir, groupsDir, externalDir]) {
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
    getDefaultProviderId: () => 'provider-e2e',
    resolveProviderById: () => ({
      config: {
        anthropicBaseUrl: `http://127.0.0.1:${providerPort}/v1`,
        anthropicModel: 'fixture-model',
        anthropicApiKey: 'sk-fixture-key',
      },
      customEnv: {
        MINICLAW_MODEL_API: 'openai-completions',
      },
    }),
  };
});
vi.mock('../src/web.js', () => ({
  broadcastNewMessage: vi.fn(),
  broadcastAgentStatus: vi.fn(),
  broadcastDurableSessionUpdate: vi.fn(),
}));
vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const db = await import('../src/db.js');
const { createWorkspaceMemory, listWorkspaceMemory } =
  await import('../src/memory-service.js');
const { selectNewProductRuntime } =
  await import('../src/personal-agent/product-model.js');
const { listProductInputs } =
  await import('../src/personal-agent/product-runtime-store.js');
const { ProductRuntimeService } =
  await import('../src/personal-agent/product-runtime.js');

const OWNER_ID = 'e2e-owner-1';
const WORKSPACE_JID = 'web:e2e-parity';
const WORKSPACE_FOLDER = 'e2e-parity';

const capturedRequests: Array<{
  messages: Array<{ role: string; content?: unknown }>;
  tools?: Array<{ function?: { name?: string } }>;
}> = [];

const provider = createServer(async (request, response) => {
  let raw = '';
  for await (const chunk of request) raw += chunk;
  const body = JSON.parse(raw) as (typeof capturedRequests)[number];
  capturedRequests.push(body);

  let lastUser = -1;
  for (let i = body.messages.length - 1; i >= 0; i--) {
    if (body.messages[i]!.role === 'user') {
      lastUser = i;
      break;
    }
  }
  const userMessagesCount = body.messages.filter(
    (m) => m.role === 'user',
  ).length;
  const toolResultsSinceUser = body.messages
    .slice(lastUser + 1)
    .filter((m) => m.role === 'tool');

  let delta: Record<string, unknown>;
  if (userMessagesCount === 1 && toolResultsSinceUser.length === 0) {
    delta = {
      role: 'assistant',
      tool_calls: [
        {
          index: 0,
          id: 'call-wm-remember',
          type: 'function',
          function: {
            name: 'workspace_memory_remember',
            arguments: JSON.stringify({
              kind: 'fact',
              title: 'Canary port',
              content: 'Smoke test canary port is 8081.',
            }),
          },
        },
        {
          index: 1,
          id: 'call-read-skill',
          type: 'function',
          function: {
            name: 'read_effective_skill',
            arguments: JSON.stringify({
              skill_id: 'deploy-check',
            }),
          },
        },
      ],
    };
  } else if (userMessagesCount === 1 && toolResultsSinceUser.length > 0) {
    delta = { role: 'assistant', content: 'E2E_DURABLE_PARITY_OK' };
  } else {
    delta = { role: 'assistant', content: 'RECOVERED_TURN_OK' };
  }

  const packet = (value: unknown, finish_reason: string | null) =>
    `data: ${JSON.stringify({
      id: 'fixture-completion',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'fixture-model',
      choices: [{ index: 0, delta: value, finish_reason }],
    })}\n\n`;

  response.writeHead(200, { 'content-type': 'text/event-stream' });
  response.end(
    packet(delta, null) +
      packet({}, 'tool_calls' in delta ? 'tool_calls' : 'stop') +
      'data: [DONE]\n\n',
  );
});

async function waitFor(
  check: () => Promise<boolean> | boolean,
  timeoutMs = 15_000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(50);
  }
  throw new Error('Timed out waiting for Durable runtime convergence');
}

beforeAll(async () => {
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  providerPort = (provider.address() as net.AddressInfo).port;

  vi.stubEnv('MINICLAW_DURABLE_RUNTIME', 'true');
  vi.stubEnv('MINICLAW_EXPERIMENTAL_COMPUTER', 'false');

  db.initDatabase();
  const now = new Date().toISOString();
  db.createUser({
    id: OWNER_ID,
    username: 'e2e_owner',
    password_hash: 'fixture',
    display_name: 'E2E Owner',
    role: 'admin',
    status: 'active',
    must_change_password: false,
    created_at: now,
    updated_at: now,
  });
  db.setRegisteredGroup(WORKSPACE_JID, {
    name: 'E2E Parity',
    folder: WORKSPACE_FOLDER,
    created_by: OWNER_ID,
    executionMode: 'host',
    added_at: now,
    is_home: false,
  });

  // Seed Workspace Memory v2 item before starting the Durable turn.
  createWorkspaceMemory({
    actor: { id: OWNER_ID, role: 'admin' },
    workspaceJid: WORKSPACE_JID,
    sourceType: 'web_user',
    kind: 'decision',
    title: 'Staging DB',
    content: 'Always use port 5432 for staging DB.',
  });

  // Seed a Workspace Skill before starting the Durable turn.
  const skillDir = path.join(
    groupsDir,
    WORKSPACE_FOLDER,
    '.claude',
    'skills',
    'deploy-check',
  );
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(
    path.join(skillDir, 'SKILL.md'),
    [
      '---',
      'name: deploy-check',
      'description: Pre-flight checks before staging deployment.',
      '---',
      '',
      '# Deploy Checklist',
      'Verify staging database port and canary health.',
    ].join('\n'),
  );
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await new Promise<void>((resolve) => provider.close(() => resolve()));
  db.closeDatabase();
  fs.rmSync(root, { recursive: true, force: true });
});

test('Pi Durable injects Workspace Memory v2 + 6-layer Skills index into user turn, executes tools durably, and recovers cleanly across restart', async () => {
  const selection = selectNewProductRuntime(WORKSPACE_JID, 'node-durable');
  expect(selection.kind).toBe('pi-durable');

  const sessionId = randomUUID();
  const now = new Date().toISOString();
  db.createAgent(
    {
      id: sessionId,
      chat_jid: WORKSPACE_JID,
      group_folder: WORKSPACE_FOLDER,
      name: 'Durable E2E',
      kind: 'conversation',
      prompt: 'Be concise.',
      status: 'idle',
      created_by: OWNER_ID,
      created_at: now,
      completed_at: null,
      result_summary: null,
      last_im_jid: null,
      spawned_from_jid: null,
    },
    selection,
  );
  db.storeChatMetadata(`${WORKSPACE_JID}#agent:${sessionId}`, now);

  const service1 = new ProductRuntimeService();
  try {
    await service1.submit(sessionId, 'req-turn-1', {
      content: 'Check staging deployment and deploy-check skill',
      followUpBehavior: 'queue',
      sender: OWNER_ID,
      senderName: 'E2E Owner',
    });

    await waitFor(() => {
      const row = listProductInputs(sessionId).find(
        (r) => r.request_id === 'req-turn-1',
      );
      if (row?.state === 'failed') {
        throw new Error(
          `Durable turn 1 failed: ${row.failure_json ?? 'unknown'} (captured=${capturedRequests.length})`,
        );
      }
      return row?.state === 'completed';
    });
  } finally {
    await service1.close();
  }

  expect(capturedRequests.length).toBeGreaterThanOrEqual(2);
  const firstReq = capturedRequests[0]!;
  const toolNames = (firstReq.tools ?? []).map((t) => t.function?.name);
  expect(toolNames).toEqual(
    expect.arrayContaining([
      'workspace_memory_search',
      'workspace_memory_get',
      'workspace_memory_remember',
      'workspace_memory_update',
      'workspace_memory_forget',
      'read_effective_skill',
    ]),
  );

  const systemMessages = firstReq.messages
    .filter((m) => m.role === 'system' || m.role === 'developer')
    .map((m) => JSON.stringify(m.content ?? ''))
    .join('\n');
  expect(systemMessages).not.toContain('<workspace_memory_snapshot');
  expect(systemMessages).not.toContain('<effective_skills_index');

  const firstUserText = JSON.stringify(
    firstReq.messages.find((m) => m.role === 'user')?.content ?? '',
  );
  expect(firstUserText).toContain('workspace_memory_snapshot');
  expect(firstUserText).toContain('5432');
  expect(firstUserText).toContain('effective_skills_index');
  expect(firstUserText).toContain('deploy-check');

  // Verify the tool results returned to the model included the skill body and persisted the new memory.
  const secondReqToolResults = capturedRequests[1]!.messages
    .filter((m) => m.role === 'tool')
    .map((m) => JSON.stringify(m.content ?? ''))
    .join('\n');
  expect(secondReqToolResults).toContain('Deploy Checklist');
  expect(secondReqToolResults).toContain('8081');

  const memories = listWorkspaceMemory({
    actor: { id: OWNER_ID, role: 'admin' },
    workspaceJid: WORKSPACE_JID,
  });
  expect(memories.items.map((item) => item.content)).toEqual(
    expect.arrayContaining([
      'Always use port 5432 for staging DB.',
      'Smoke test canary port is 8081.',
    ]),
  );

  // Restart service & recover checkpoint, then submit Turn 2.
  const service2 = new ProductRuntimeService();
  try {
    await service2.recover();
    await service2.submit(sessionId, 'req-turn-2', {
      content: 'Confirm canary port 8081',
      followUpBehavior: 'queue',
      sender: OWNER_ID,
      senderName: 'E2E Owner',
    });
    await waitFor(() => {
      const row = listProductInputs(sessionId).find(
        (r) => r.request_id === 'req-turn-2',
      );
      if (row?.state === 'failed') {
        throw new Error(
          `Durable turn 2 failed: ${row.failure_json ?? 'unknown'}`,
        );
      }
      return row?.state === 'completed';
    });
  } finally {
    await service2.close();
  }

  const lastReq = capturedRequests.at(-1)!;
  const userTurnContents = lastReq.messages
    .filter((m) => m.role === 'user')
    .map((m) => JSON.stringify(m.content ?? ''))
    .at(-1)!;
  expect(userTurnContents).toContain('8081');
}, 30_000);
