// Actual Product HTTP + Node Pi Durable; provider below is a local synthetic fixture.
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

async function until(check: () => Promise<boolean> | boolean, timeout = 60000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await check()) return;
    await delay(100);
  }
  throw new Error('collaboration fixture timed out');
}

test('passive write after restart does not wake a completed child and reaches user followup', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'collaboration-http-'));
  const repo = process.cwd();
  let parentId = '';
  let followupChildId = '';
  let releaseChildren!: () => void;
  const childGate = new Promise<void>((resolve) => {
    releaseChildren = resolve;
  });
  const requests: Array<{
    messages: Array<{ role: string; content?: unknown }>;
    tools?: unknown[];
  }> = [];
  const provider = createServer(async (request, response) => {
    let bytes = '';
    for await (const chunk of request) bytes += chunk;
    const body = JSON.parse(bytes) as (typeof requests)[number];
    requests.push(body);
    const user = JSON.stringify(
      body.messages.filter((message) => message.role === 'user'),
    );
    const child =
      user.includes('child task alpha') || user.includes('child task beta');
    const hasToolResult = body.messages.some(
      (message) => message.role === 'tool',
    );
    if (child && !hasToolResult) await childGate;
    const explicitPassive =
      !child &&
      user.includes('Continue explicitly.') &&
      !JSON.stringify(body.messages).includes('call-passive');
    const explicitFollowup = false;
    const delta = explicitPassive
      ? {
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: 'call-passive',
              type: 'function',
              function: {
                name: 'send_message',
                arguments: JSON.stringify({
                  target_session_id: followupChildId,
                  content: 'ordered passive evidence',
                }),
              },
            },
          ],
        }
      : explicitFollowup
        ? {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: 'call-peer-followup',
                type: 'function',
                function: {
                  name: 'followup_task',
                  arguments: JSON.stringify({
                    target_session_id: followupChildId,
                    task: 'Please continue the same task',
                  }),
                },
              },
            ],
          }
        : child && !hasToolResult
          ? {
              role: 'assistant',
              tool_calls: [
                {
                  index: 0,
                  id: 'peer-call',
                  type: 'function',
                  function: {
                    name: 'send_message',
                    arguments: JSON.stringify({
                      target_session_id: parentId,
                      content: 'peer working update',
                    }),
                  },
                },
              ],
            }
          : child || hasToolResult
            ? {
                role: 'assistant',
                content: child ? 'CHILD_DONE' : 'PARENT_DONE',
              }
            : {
                role: 'assistant',
                tool_calls: [
                  {
                    index: 0,
                    id: 'call-alpha',
                    type: 'function',
                    function: {
                      name: 'spawn_agent',
                      arguments: JSON.stringify({
                        task: 'child task alpha',
                        context: { mode: 'none' },
                      }),
                    },
                  },
                  {
                    index: 1,
                    id: 'call-beta',
                    type: 'function',
                    function: {
                      name: 'spawn_agent',
                      arguments: JSON.stringify({
                        task: 'child task beta',
                        context: { mode: 'last_n', last_n: 1 },
                      }),
                    },
                  },
                ],
              };
    const packet = (value: unknown, finish: string | null) =>
      `data: ${JSON.stringify({
        id: 'fixture',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'fixture-model',
        choices: [{ index: 0, delta: value, finish_reason: finish }],
      })}\n\n`;
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(
      packet(delta, null) +
        packet({}, 'tool_calls' in delta ? 'tool_calls' : 'stop') +
        'data: [DONE]\n\n',
    );
  });
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  const providerPort = (provider.address() as net.AddressInfo).port;
  let processOwner: ChildProcess | undefined;
  let origin = '',
    cookie = '';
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
    const start = async () => {
      origin = '';
      processOwner = spawn(
        process.execPath,
        [
          '--import',
          path.join(repo, 'tests/helpers/collaboration-control.mjs'),
          path.join(repo, 'dist/index.js'),
        ],
        {
          cwd: root,
          env: {
            PATH: process.env.PATH,
            HOME: path.join(root, 'home'),
            WEB_PORT: '0',
            MINICLAW_DURABLE_RUNTIME: 'true',
            COLLABORATION_THREADS_V1: 'true',
            PLUGIN_AUTO_SCAN: 'false',
          },
          stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
        },
      );
      let log = '';
      processOwner.stderr?.on('data', (chunk) => {
        log += String(chunk).slice(0, 10000);
      });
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
          value.port
        )
          origin = `http://127.0.0.1:${value.port}`;
      });
      await until(async () => {
        if (processOwner?.exitCode != null)
          throw new Error(`backend exited: ${log}`);
        if (!origin) return false;
        try {
          return (await request('/api/health')).status === 200;
        } catch {
          return false;
        }
      }, 120000);
    };
    await start();
    const setup = await request('/api/auth/setup', 'POST', {
      username: 'collaboration_fixture',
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
    const groups = (await request('/api/groups')).body.groups as Record<
      string,
      unknown
    >;
    const jid = Object.keys(groups).find((item) => item.startsWith('web:'))!;
    const created = await request(
      `/api/groups/${encodeURIComponent(jid)}/sessions`,
      'POST',
      { name: 'parent' },
    );
    expect(created.status).toBe(200);
    const parent = created.body.session.id as string;
    parentId = parent;
    const original = {
      chatJid: jid,
      agentId: parent,
      requestId: randomUUID(),
      content: 'Delegate the two tasks.',
      followUpBehavior: 'queue',
    };
    expect((await request('/api/messages', 'POST', original)).status).toBe(200);
    const replays = await Promise.all(
      Array.from({ length: 30 }, () =>
        request('/api/messages', 'POST', original),
      ),
    );
    expect(replays.every((item) => item.status === 200)).toBe(true);
    expect(new Set(replays.map((item) => item.body.messageId)).size).toBe(1);
    const filename = path.join(root, 'data/db/messages.db');
    let rows: Array<Record<string, unknown>> = [];
    await until(() => {
      const sql = new DatabaseSync(filename, { readOnly: true });
      try {
        rows = sql
          .prepare(
            "SELECT * FROM collaboration_spawns WHERE parent_thread_id=? AND state='submitted'",
          )
          .all(parent) as Array<Record<string, unknown>>;
        return rows.length === 2;
      } finally {
        sql.close();
      }
    });
    expect(new Set(rows.map((row) => row.child_thread_id)).size).toBe(2);
    followupChildId = rows[0].child_thread_id as string;
    expect(
      new Set(rows.map((row) => row.source_native_tool_task_id)).size,
    ).toBe(2);
    expect(
      rows.every(
        (row) =>
          row.source_input_id &&
          row.source_generation_task_id &&
          row.source_call_id,
      ),
    ).toBe(true);
    const sql = new DatabaseSync(filename, { readOnly: true });
    try {
      const snapshots = rows.map(
        (row) =>
          sql
            .prepare(
              'SELECT task,context_json FROM collaboration_spawn_payloads WHERE spawn_id=?',
            )
            .get(row.id as string) as { task: string; context_json: string },
      );
      expect(
        JSON.parse(
          snapshots.find((item) => item.task === 'child task alpha')!
            .context_json,
        ),
      ).toEqual({ mode: 'none' });
      expect(
        JSON.parse(
          snapshots.find((item) => item.task === 'child task beta')!
            .context_json,
        ),
      ).toMatchObject({
        mode: 'last_n',
        entries: [{ role: 'user', text: 'Delegate the two tasks.' }],
      });
      const children = rows.map(
        (row) =>
          sql
            .prepare(
              'SELECT * FROM product_session_runtimes WHERE session_id=?',
            )
            .get(row.child_thread_id as string) as Record<string, unknown>,
      );
      expect(
        children.every(
          (row) => row.conversation_id !== null && row.workspace_jid !== jid,
        ),
      ).toBe(true);
      expect(new Set(children.map((row) => row.workspace_jid)).size).toBe(2);
      for (const row of children) {
        expect(['running', 'completed']).toContain(
          (
            sql
              .prepare(
                'SELECT status FROM collaboration_threads WHERE thread_id=?',
              )
              .get(row.session_id as string) as { status: string }
          ).status,
        );
        expect(
          fs.existsSync(
            path.join(
              root,
              'data/db/durable-sessions',
              `${row.session_id}.sqlite`,
            ),
          ),
        ).toBe(true);
        const inputs = sql
          .prepare('SELECT * FROM product_session_inputs WHERE session_id=?')
          .all(row.session_id as string) as Array<Record<string, unknown>>;
        expect(inputs).toHaveLength(1);
        expect(inputs[0].submission_id).not.toBeNull();
      }
    } finally {
      sql.close();
    }
    await until(() => {
      const check = new DatabaseSync(filename, { readOnly: true });
      try {
        return !!check
          .prepare(
            "SELECT 1 FROM product_session_inputs WHERE session_id=? AND state='completed'",
          )
          .get(parent);
      } finally {
        check.close();
      }
    });
    const beforePassive = requests.length;
    releaseChildren();
    await until(() => {
      const check = new DatabaseSync(filename, { readOnly: true });
      try {
        return (
          (
            check
              .prepare(
                "SELECT count(*) AS n FROM collaboration_delivery_receipts d JOIN collaboration_messages m ON m.id=d.message_id WHERE d.state='placed' AND m.kind='MESSAGE'",
              )
              .get() as { n: number }
          ).n === 2
        );
      } finally {
        check.close();
      }
    });
    expect(
      requests
        .slice(beforePassive)
        .every((entry) =>
          JSON.stringify(entry.messages).includes('child task'),
        ),
    ).toBe(true);
    await until(() => {
      const check = new DatabaseSync(filename, { readOnly: true });
      try {
        return (
          (
            check
              .prepare(
                "SELECT count(*) AS n FROM collaboration_threads WHERE depth=1 AND status='completed'",
              )
              .get() as { n: number }
          ).n === 2
        );
      } finally {
        check.close();
      }
    });
    const crashed = processOwner!;
    const closed = once(crashed, 'close');
    crashed.kill('SIGKILL');
    await closed;
    processOwner = undefined;
    await start();
    const childCalls = () =>
      requests.filter((entry) =>
        JSON.stringify(
          entry.messages.filter((message) => message.role === 'user'),
        ).includes('child task'),
      ).length;
    const beforeChildCalls = childCalls();
    const wake = await request('/api/messages', 'POST', {
      ...original,
      requestId: randomUUID(),
      content: 'Continue explicitly.',
    });
    expect(wake.status).toBe(200);
    await until(() => {
      const check = new DatabaseSync(filename, { readOnly: true });
      try {
        return !!check
          .prepare(
            `SELECT 1 FROM collaboration_messages m JOIN collaboration_delivery_receipts d ON d.message_id=m.id
        WHERE m.receiver_session_id=? AND m.kind='MESSAGE' AND d.state='placed'`,
          )
          .get(followupChildId);
      } finally {
        check.close();
      }
    }, 15000);
    expect(childCalls()).toBe(beforeChildCalls);
    const check = new DatabaseSync(filename, { readOnly: true });
    const ownerId = (
      check
        .prepare(
          'SELECT owner_user_id FROM product_session_runtimes WHERE session_id=?',
        )
        .get(parent) as { owner_user_id: string }
    ).owner_user_id;
    check.close();
    const followup = new Promise<Record<string, any>>((resolve, reject) => {
      const key = randomUUID();
      const timer = setTimeout(
        () => reject(new Error('followup timeout')),
        20000,
      );
      const handler = (raw: unknown) => {
        const value = raw as {
          type?: string;
          key?: string;
          result?: Record<string, any>;
          error?: string;
        };
        if (value.type !== 'collaboration-stop-result' || value.key !== key)
          return;
        clearTimeout(timer);
        processOwner!.off('message', handler);
        if (value.error) reject(new Error(value.error));
        else resolve(value.result!);
      };
      processOwner!.on('message', handler);
      processOwner!.send!({
        type: 'collaboration-followup-fixture',
        key,
        input: {
          ownerId,
          parentSessionId: parent,
          childSessionId: followupChildId,
          requestId: 'user-after-restart',
          userIntent: 'followup',
          content: 'User continues after restart',
        },
      });
    });
    expect(['submitted', 'completed']).toContain((await followup).state);
    await until(
      () =>
        requests.some((entry) => {
          const data = JSON.stringify(entry.messages);
          return (
            data.includes('child task') &&
            data.includes('ordered passive evidence') &&
            data.includes('User continues after restart')
          );
        }),
      15000,
    );
  } finally {
    releaseChildren();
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
