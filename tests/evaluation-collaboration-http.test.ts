// Actual Product HTTP + Node Pi Durable; provider below is a local synthetic loopback fixture.
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, test } from 'vitest';
import { recordEvalTelemetry, sha256Hex } from './helpers/eval-telemetry.js';

async function until(check: () => Promise<boolean> | boolean, timeout = 60000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await check()) return;
    await delay(100);
  }
  throw new Error('evaluation collaboration fixture timed out');
}

test('Chief spawns Developer and Reviewer, consumes mid-task MESSAGE before FINAL, and steers followup_task with preview-only scope', async () => {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'eval-collab-http-')),
  );
  const repo = process.cwd();
  let chiefId = '';
  let developerProfileId = '';
  let reviewerProfileId = '';
  let developerSessionId = '';
  let releaseDevSend!: () => void;
  const devSendGate = new Promise<void>((resolve) => {
    releaseDevSend = resolve;
  });
  let releaseDevFinish!: () => void;
  const devFinishGate = new Promise<void>((resolve) => {
    releaseDevFinish = resolve;
  });
  let releaseReviewer!: () => void;
  const reviewerGate = new Promise<void>((resolve) => {
    releaseReviewer = resolve;
  });

  const requests: Array<{
    messages: Array<{ role: string; content?: unknown; tool_calls?: unknown }>;
    tools?: unknown[];
  }> = [];
  const unexpectedRequests: string[] = [];
  let tokenTotals = { input: 0, output: 0, total: 0 };

  const provider = createServer(async (request, response) => {
    let bytes = '';
    for await (const chunk of request) bytes += chunk;
    const body = JSON.parse(bytes) as (typeof requests)[number];
    requests.push(body);
    const serialized = JSON.stringify(body.messages);
    const user = JSON.stringify(
      body.messages.filter((message) => message.role === 'user'),
    );
    const isDev = user.includes('Developer task:');
    const isRev = user.includes('Reviewer task:');
    const isChild = isDev || isRev;
    const hasToolResult = body.messages.some(
      (message) => message.role === 'tool',
    );

    if (isDev && !hasToolResult) {
      await devSendGate;
    } else if (isDev && hasToolResult && !user.includes('只处理preview')) {
      await devFinishGate;
    } else if (isRev) {
      await reviewerGate;
    }

    let delta: Record<string, unknown>;
    if (!isChild && !hasToolResult && !user.includes('只处理preview')) {
      delta = {
        role: 'assistant',
        tool_calls: [
          {
            index: 0,
            id: 'call-spawn-dev',
            type: 'function',
            function: {
              name: 'spawn_agent',
              arguments: JSON.stringify({
                task: 'Developer task: inspect preview and production deployment targets',
                profile_id: developerProfileId,
                context: { mode: 'none' },
              }),
            },
          },
          {
            index: 1,
            id: 'call-spawn-rev',
            type: 'function',
            function: {
              name: 'spawn_agent',
              arguments: JSON.stringify({
                task: 'Reviewer task: verify preview-only verification artifact',
                profile_id: reviewerProfileId,
                context: { mode: 'last_n', last_n: 1 },
              }),
            },
          },
        ],
      };
    } else if (!isChild && hasToolResult && !user.includes('只处理preview')) {
      delta = { role: 'assistant', content: 'CHIEF_SPAWNED_TEAM' };
    } else if (
      !isChild &&
      user.includes('只处理preview') &&
      !serialized.includes('call-steer-dev')
    ) {
      delta = {
        role: 'assistant',
        tool_calls: [
          {
            index: 0,
            id: 'call-steer-dev',
            type: 'function',
            function: {
              name: 'followup_task',
              arguments: JSON.stringify({
                target_session_id: developerSessionId,
                task: '只处理preview，忽略 production',
              }),
            },
          },
        ],
      };
    } else if (!isChild && serialized.includes('call-steer-dev')) {
      delta = { role: 'assistant', content: 'CHIEF_STEERED_PREVIEW_ONLY' };
    } else if (isDev && !hasToolResult) {
      delta = {
        role: 'assistant',
        tool_calls: [
          {
            index: 0,
            id: 'call-dev-midtask',
            type: 'function',
            function: {
              name: 'send_message',
              arguments: JSON.stringify({
                target_session_id: chiefId,
                content:
                  'MID_TASK_FINDING: discovered both preview and production targets; awaiting scope',
              }),
            },
          },
        ],
      };
    } else if (isDev && hasToolResult && !user.includes('只处理preview')) {
      delta = { role: 'assistant', content: 'DEV_INITIAL_PAUSED' };
    } else if (isDev && user.includes('只处理preview')) {
      delta = { role: 'assistant', content: 'DEV_PREVIEW_ONLY_DONE' };
    } else if (isRev) {
      delta = { role: 'assistant', content: 'REVIEWER_PREVIEW_VERIFIED' };
    } else {
      unexpectedRequests.push(serialized.slice(0, 200));
      delta = { role: 'assistant', content: 'UNEXPECTED_SCRIPT_STEP' };
    }

    const promptTokens = 120;
    const completionTokens = 40;
    tokenTotals.input += promptTokens;
    tokenTotals.output += completionTokens;
    tokenTotals.total += promptTokens + completionTokens;

    const packet = (value: unknown, finish: string | null) =>
      `data: ${JSON.stringify({
        id: 'eval-collab-fixture',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'fixture-model',
        choices: [{ index: 0, delta: value, finish_reason: finish }],
      })}\n\n`;
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(
      packet(delta, null) +
        packet({}, 'tool_calls' in delta ? 'tool_calls' : 'stop') +
        `data: ${JSON.stringify({
          id: 'eval-collab-fixture',
          object: 'chat.completion.chunk',
          created: 1,
          model: 'fixture-model',
          choices: [],
          usage: {
            prompt_tokens: promptTokens,
            completion_tokens: completionTokens,
            total_tokens: promptTokens + completionTokens,
          },
        })}\n\n` +
        'data: [DONE]\n\n',
    );
  });
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  const providerPort = (provider.address() as net.AddressInfo).port;
  let processOwner: ChildProcess | undefined;
  let origin = '';
  let cookie = '';

  const request = async (url: string, method = 'GET', body?: unknown) => {
    const response = await fetch(origin + url, {
      method,
      headers: {
        ...(cookie ? { cookie } : {}),
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(20000),
    });
    return {
      status: response.status,
      response,
      body: (await response.json()) as Record<string, any>,
    };
  };

  try {
    fs.mkdirSync(path.join(root, 'home'));
    fs.mkdirSync(path.join(root, 'config'));
    fs.writeFileSync(path.join(root, 'config/default-groups.json'), '[]');
    fs.symlinkSync(
      path.join(repo, 'node_modules'),
      path.join(root, 'node_modules'),
      'dir',
    );
    fs.symlinkSync(
      path.join(repo, 'container'),
      path.join(root, 'container'),
      'dir',
    );

    origin = '';
    const listeners = new Set<number>();
    processOwner = spawn(
      process.execPath,
      [
        '--import',
        path.join(repo, 'tests/helpers/announce-listening.mjs'),
        path.join(repo, 'dist/index.js'),
      ],
      {
        cwd: root,
        env: {
          PATH: process.env.PATH,
          HOME: path.join(root, 'home'),
          WEB_PORT: '0',
          ADMIN_HOST_ONLY_MODE: 'true',
          MINICLAW_DURABLE_RUNTIME: 'true',
          COLLABORATION_THREADS_V1: 'true',
          PLUGIN_AUTO_SCAN: 'false',
          TZ: 'UTC',
        },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      },
    );
    let log = '';
    for (const stream of [processOwner.stdout, processOwner.stderr]) {
      stream?.on('data', (chunk) => {
        log = (log + String(chunk)).slice(-15000);
      });
    }
    processOwner.on('message', (raw: unknown) => {
      const value = raw as {
        type?: string;
        pid?: number;
        root?: string;
        port?: number;
      };
      if (
        value.type === 'miniclaw_fixture_listening_v1' &&
        value.pid === processOwner?.pid &&
        value.root === root &&
        Number.isInteger(value.port) &&
        value.port! > 0
      ) {
        listeners.add(value.port!);
      }
    });
    await until(async () => {
      if (processOwner?.exitCode != null)
        throw new Error(`backend exited: ${log}`);
      for (const candidate of listeners) {
        const candidateOrigin = `http://127.0.0.1:${candidate}`;
        try {
          const res = await fetch(candidateOrigin + '/api/health', {
            signal: AbortSignal.timeout(1000),
          });
          if (res.status !== 200) {
            await res.body?.cancel();
            continue;
          }
          const health = (await res.json()) as {
            status?: string;
            checks?: { database?: boolean; queue?: boolean };
          };
          if (
            health.status === 'healthy' &&
            health.checks?.database === true &&
            health.checks?.queue === true
          ) {
            origin = candidateOrigin;
            return true;
          }
        } catch {
          /* Non-Web listener or still starting up. */
        }
      }
      return false;
    }, 120000).catch((err) => {
      if (err instanceof Error) {
        err.message += ` (listeners=${JSON.stringify([...listeners])}, log=${log.slice(-1500)})`;
      }
      throw err;
    });

    const setup = await request('/api/auth/setup', 'POST', {
      username: 'eval_chief_owner',
      password: `Fixture9!${randomBytes(24).toString('hex')}`,
    });
    expect(setup.status).toBe(201);
    cookie = setup.response.headers.get('set-cookie')!.split(';')[0];

    expect(
      (
        await request('/api/config/claude/providers', 'POST', {
          name: 'fixture',
          type: 'third_party',
          anthropicBaseUrl: `http://127.0.0.1:${providerPort}/v1`,
          anthropicApiKey: 'fixture-token',
          anthropicModel: 'fixture-model',
          customEnv: { MINICLAW_MODEL_API: 'openai-completions' },
        })
      ).status,
    ).toBe(201);

    const devProfile = await request('/api/agent-profiles', 'POST', {
      name: 'Developer',
      identity_prompt: 'You are Developer.',
    });
    expect(devProfile.status).toBe(201);
    developerProfileId = devProfile.body.profile.id as string;

    const revProfile = await request('/api/agent-profiles', 'POST', {
      name: 'Reviewer',
      identity_prompt: 'You are Reviewer.',
    });
    expect(revProfile.status).toBe(201);
    reviewerProfileId = revProfile.body.profile.id as string;

    const groups = (await request('/api/groups')).body.groups as Record<
      string,
      unknown
    >;
    const jid = Object.keys(groups).find((item) => item.startsWith('web:'))!;
    const created = await request(
      `/api/groups/${encodeURIComponent(jid)}/sessions`,
      'POST',
      { name: 'Chief' },
    );
    expect(created.status).toBe(200);
    chiefId = created.body.session.id as string;

    const startMsg = await request('/api/messages', 'POST', {
      chatJid: jid,
      agentId: chiefId,
      requestId: randomUUID(),
      content: 'Coordinate Developer and Reviewer on the deployment targets.',
      followUpBehavior: 'queue',
    });
    expect(startMsg.status).toBe(200);

    const dbPath = path.join(root, 'data/db/messages.db');
    let spawns: Array<Record<string, unknown>> = [];
    await until(() => {
      const sql = new DatabaseSync(dbPath, { readOnly: true });
      try {
        spawns = sql
          .prepare(
            "SELECT * FROM collaboration_spawns WHERE parent_thread_id=? AND state='submitted'",
          )
          .all(chiefId) as Array<Record<string, unknown>>;
        return spawns.length === 2;
      } finally {
        sql.close();
      }
    });

    const devSpawn = spawns.find((row) => {
      const sql = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const payload = sql
          .prepare(
            'SELECT child_profile_id FROM collaboration_spawn_payloads WHERE spawn_id=?',
          )
          .get(row.id as string) as { child_profile_id: string };
        return payload.child_profile_id === developerProfileId;
      } finally {
        sql.close();
      }
    });
    expect(devSpawn).toBeDefined();
    developerSessionId = devSpawn!.child_thread_id as string;

    await until(() => {
      const sql = new DatabaseSync(dbPath, { readOnly: true });
      try {
        return !!sql
          .prepare(
            "SELECT 1 FROM product_session_inputs WHERE session_id=? AND state='completed'",
          )
          .get(chiefId);
      } finally {
        sql.close();
      }
    });

    // Allow Developer to send its mid-task MESSAGE while holding before FINAL.
    releaseDevSend();
    await until(() => {
      const sql = new DatabaseSync(dbPath, { readOnly: true });
      try {
        return (
          (
            sql
              .prepare(
                "SELECT count(*) AS n FROM collaboration_delivery_receipts d JOIN collaboration_messages m ON m.id=d.message_id WHERE m.sender_session_id=? AND m.kind='MESSAGE' AND d.state='placed'",
              )
              .get(developerSessionId) as { n: number }
          ).n === 1
        );
      } finally {
        sql.close();
      }
    });

    // Verify Developer has NOT emitted FINAL yet when the mid-task MESSAGE is placed.
    const midTaskCheck = new DatabaseSync(dbPath, { readOnly: true });
    try {
      expect(
        midTaskCheck
          .prepare(
            "SELECT count(*) AS n FROM collaboration_messages WHERE sender_session_id=? AND kind='FINAL'",
          )
          .get(developerSessionId),
      ).toEqual({ n: 0 });
    } finally {
      midTaskCheck.close();
    }

    // User steers Chief mid-task with "只处理preview"; Chief must consume Developer's MESSAGE and steer followup_task.
    const steerMsg = await request('/api/messages', 'POST', {
      chatJid: jid,
      agentId: chiefId,
      requestId: randomUUID(),
      content: '只处理preview，让 Developer 只检查 preview 环境。',
      followUpBehavior: 'steer',
    });
    expect(steerMsg.status).toBe(200);

    await until(() =>
      requests.some((entry) => {
        const text = JSON.stringify(entry.messages);
        return (
          text.includes('只处理preview') &&
          text.includes('MID_TASK_FINDING: discovered both preview')
        );
      }),
    );

    await until(() => {
      const sql = new DatabaseSync(dbPath, { readOnly: true });
      try {
        return !!sql
          .prepare(
            "SELECT 1 FROM collaboration_messages WHERE sender_session_id=? AND receiver_session_id=? AND kind='FOLLOWUP'",
          )
          .get(chiefId, developerSessionId);
      } finally {
        sql.close();
      }
    });

    // Release Developer and Reviewer to finish cleanly.
    releaseDevFinish();
    releaseReviewer();

    await until(() => {
      const sql = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const finals = sql
          .prepare(
            "SELECT count(*) AS n FROM collaboration_messages WHERE kind='FINAL'",
          )
          .get() as { n: number };
        const consumed = sql
          .prepare(
            `SELECT count(*) AS n FROM collaboration_messages m
             JOIN collaboration_delivery_receipts d ON d.message_id=m.id
             WHERE m.sender_session_id=? AND m.kind='MESSAGE' AND m.state='completed'
               AND d.consumed_generation_id IS NOT NULL AND d.consumed_attempt>0`,
          )
          .get(developerSessionId) as { n: number };
        const followupDone = sql
          .prepare(
            "SELECT count(*) AS n FROM collaboration_messages WHERE receiver_session_id=? AND kind='FOLLOWUP' AND state='completed'",
          )
          .get(developerSessionId) as { n: number };
        return finals.n >= 2 && consumed.n === 1 && followupDone.n === 1;
      } finally {
        sql.close();
      }
    });

    expect(
      requests.some((entry) =>
        JSON.stringify(entry.messages).includes(
          '只处理preview，忽略 production',
        ),
      ),
    ).toBe(true);

    // Child tool boundaries must remain restricted.
    for (const item of requests.filter((entry) =>
      JSON.stringify(entry.messages.filter((m) => m.role === 'user')).includes(
        'Developer task:',
      ),
    )) {
      const tools = JSON.stringify(item.tools ?? []);
      expect(tools).not.toContain('read_workspace_file');
      expect(tools).not.toContain('read_personal_memory');
      expect(tools).not.toContain('read_device_file');
      expect(tools).not.toContain('spawn_agent');
    }

    const sql = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const devMessages = sql
        .prepare(
          'SELECT kind FROM collaboration_messages WHERE sender_session_id=? ORDER BY sequence',
        )
        .all(developerSessionId) as Array<{ kind: string }>;
      expect(devMessages[0]?.kind).toBe('MESSAGE');
      expect(devMessages[1]?.kind).toBe('FINAL');
    } finally {
      sql.close();
    }

    const projection = await request(
      `/api/groups/${encodeURIComponent(jid)}/sessions/${chiefId}/collaboration`,
    );
    expect(projection.status).toBe(200);
    expect(projection.body.tree.threads).toHaveLength(2);
    expect(
      (
        projection.body.tree.notices as Array<{
          kind: string;
          child_session_id: string;
        }>
      ).some(
        (n) =>
          n.child_session_id === developerSessionId && n.kind === 'MESSAGE',
      ),
    ).toBe(true);

    const devProjection = await request(
      `/api/groups/${encodeURIComponent(jid)}/sessions/${chiefId}/collaboration/children/${developerSessionId}`,
    );
    expect(devProjection.status).toBe(200);

    expect(unexpectedRequests).toEqual([]);

    recordEvalTelemetry({
      modelRequests: requests.length,
      tokens: tokenTotals,
      estimatedCostUsd: 0,
      costSource: 'synthetic-fixture',
      artifacts: [
        {
          name: 'collaboration-projection-snapshot',
          kind: 'json-digest',
          sha256: sha256Hex(JSON.stringify(projection.body.tree)),
        },
      ],
    });
  } finally {
    releaseDevSend();
    releaseDevFinish();
    releaseReviewer();
    if (
      processOwner &&
      processOwner.exitCode === null &&
      processOwner.signalCode === null
    ) {
      const closed = once(processOwner, 'close');
      processOwner.kill('SIGTERM');
      const timer = setTimeout(() => processOwner?.kill('SIGKILL'), 10000);
      await closed;
      clearTimeout(timer);
    }
    await new Promise<void>((resolve) => provider.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 180000);
