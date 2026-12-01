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

test('three children use distinct native roots and deliver without waking an idle parent', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'collaboration-http-'));
  const repo = process.cwd();
  let parentId = '';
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
      user.includes('child task alpha') ||
      user.includes('child task beta') ||
      user.includes('child task gamma');
    const hasToolResult = body.messages.some(
      (message) => message.role === 'tool',
    );
    if (child && !hasToolResult) await childGate;
    const delta =
      child && !hasToolResult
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
          ? { role: 'assistant', content: child ? 'CHILD_DONE' : 'PARENT_DONE' }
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
                {
                  index: 2,
                  id: 'call-gamma',
                  type: 'function',
                  function: {
                    name: 'spawn_agent',
                    arguments: JSON.stringify({
                      task: 'child task gamma',
                      context: { mode: 'none' },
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
          path.join(repo, 'tests/helpers/announce-listening.mjs'),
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
        return rows.length === 3;
      } finally {
        sql.close();
      }
    });
    expect(new Set(rows.map((row) => row.child_thread_id)).size).toBe(3);
    const childId = rows[0].child_thread_id as string;
    const base = `/api/groups/${encodeURIComponent(jid)}/sessions/${parent}/collaboration`;
    const retentionUrl = `${base}/children/${childId}/retention`;
    expect(
      (
        await fetch(origin + retentionUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ retention: 'kept', expectedRevision: 0 }),
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await request(
          `/api/groups/${encodeURIComponent(jid)}/sessions/other/collaboration/children/${childId}/retention`,
          'POST',
          { retention: 'kept', expectedRevision: 0 },
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await request(retentionUrl, 'POST', {
          retention: 'archived',
          expectedRevision: 0,
        })
      ).status,
    ).toBe(409);
    expect(
      new Set(rows.map((row) => row.source_native_tool_task_id)).size,
    ).toBe(3);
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
      expect(new Set(children.map((row) => row.workspace_jid)).size).toBe(3);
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
          ).n === 3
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
                "SELECT count(*) AS n FROM collaboration_messages WHERE kind='FINAL'",
              )
              .get() as { n: number }
          ).n === 3
        );
      } finally {
        check.close();
      }
    });
    const verify = new DatabaseSync(filename, { readOnly: true });
    try {
      expect(
        verify
          .prepare(
            "SELECT count(DISTINCT sender_session_id) AS n FROM collaboration_messages WHERE kind='MESSAGE'",
          )
          .get(),
      ).toMatchObject({ n: 3 });
      expect(
        verify
          .prepare(
            "SELECT count(*) AS n FROM collaboration_final_reservations WHERE state='redeemed'",
          )
          .get(),
      ).toMatchObject({ n: 3 });
    } finally {
      verify.close();
    }
    await until(async () => {
      const tree = await request(base);
      return (
        tree.body.tree?.threads?.find((t: any) => t.thread_id === childId)
          ?.status === 'completed'
      );
    });
    // A terminal child with undelivered output must remain visible until
    // the owner explicitly wakes the parent and native consumption settles.
    expect(
      (
        await request(retentionUrl, 'POST', {
          retention: 'archived',
          expectedRevision: 0,
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await request('/api/messages', 'POST', {
          chatJid: jid,
          agentId: parent,
          requestId: randomUUID(),
          content: 'Review the child results.',
          followUpBehavior: 'queue',
        })
      ).status,
    ).toBe(200);
    await until(() => {
      const probe = new DatabaseSync(filename, { readOnly: true });
      try {
        return !probe
          .prepare(
            `SELECT 1 FROM collaboration_messages m LEFT JOIN collaboration_delivery_receipts d ON d.message_id=m.id WHERE m.sender_session_id=? AND (m.state IN ('admitted','submitted','consumed','uncertain') OR d.state IN ('intent','accepted','placed','consumed','uncertain')) LIMIT 1`,
          )
          .get(childId);
      } finally {
        probe.close();
      }
    });
    const concurrent = await Promise.all([
      request(retentionUrl, 'POST', {
        retention: 'archived',
        expectedRevision: 0,
      }),
      request(retentionUrl, 'POST', { retention: 'kept', expectedRevision: 0 }),
    ]);
    expect(concurrent.map((x) => x.status).sort()).toEqual([200, 409]);
    let current = (await request(base)).body.tree.threads.find(
      (t: any) => t.thread_id === childId,
    ).helper;
    expect(current).toMatchObject({ version: 1, purpose: 'task', revision: 1 });
    if (current.retention !== 'archived') {
      expect(
        (
          await request(retentionUrl, 'POST', {
            retention: 'archived',
            expectedRevision: 1,
          })
        ).status,
      ).toBe(200);
      current = (await request(base)).body.tree.threads.find(
        (t: any) => t.thread_id === childId,
      ).helper;
    }
    expect(current.archived).toBe(true);
    // Simulate a crash after durable admission and before native placement.
    // This writes the real mailbox schema; no fixture row is dispatched.
    const insertPending = (kind: 'MESSAGE' | 'FOLLOWUP') => {
      const db = new DatabaseSync(filename);
      const source = db
        .prepare(
          'SELECT id FROM product_session_inputs WHERE session_id=? LIMIT 1',
        )
        .get(parent) as { id: string };
      const id = randomUUID();
      db.prepare(
        `INSERT INTO collaboration_messages
        (id,root_session_id,sender_session_id,receiver_session_id,source_input_id,source_tool_task_id,source_generation_id,source_call_id,kind,payload,payload_digest,payload_bytes,delivery_policy,state,delivery_request_id,created_at,deadline_at,cancel_epoch)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,? ,?,'admitted',?,?,?,0)`,
      ).run(
        id,
        parent,
        parent,
        childId,
        source.id,
        `fixture-${id}`,
        `fixture-${id}`,
        `fixture-${id}`,
        kind,
        'pending',
        'a'.repeat(64),
        7,
        kind === 'MESSAGE' ? 'passive' : 'wake_if_idle',
        `fixture-${id}`,
        Date.now(),
        Date.now() + 60000,
      );
      db.close();
      return id;
    };
    for (const kind of ['MESSAGE', 'FOLLOWUP'] as const) {
      const id = insertPending(kind);
      expect(
        (await request(base)).body.tree.threads.find(
          (t: any) => t.thread_id === childId,
        ).helper.archived,
      ).toBe(false);
      expect(
        (
          await request(retentionUrl, 'POST', {
            retention: 'archived',
            expectedRevision: current.revision,
          })
        ).status,
      ).toBe(409);
      const db = new DatabaseSync(filename);
      db.prepare(
        "UPDATE collaboration_messages SET state='cancelled' WHERE id=?",
      ).run(id);
      db.close();
      expect(
        (await request(base)).body.tree.threads.find(
          (t: any) => t.thread_id === childId,
        ).helper.archived,
      ).toBe(true);
    }
    // A crash can leave an owner followup queued or uncertain before the
    // native task changes the child's terminal status.
    const followupFixtureId = randomUUID();
    const pendingDb = new DatabaseSync(filename);
    const owner = pendingDb
      .prepare(
        'SELECT owner_user_id FROM collaboration_threads WHERE thread_id=?',
      )
      .get(childId) as { owner_user_id: string };
    pendingDb
      .prepare(
        `INSERT INTO collaboration_user_followups
      (id,root_session_id,child_session_id,owner_user_id,request_id,native_request_id,content,digest,epoch,state,created_at)
      VALUES (?,?,?,?,?,?,?,?,0,'queued',?)`,
      )
      .run(
        followupFixtureId,
        parent,
        childId,
        owner.owner_user_id,
        `fixture-${followupFixtureId}`,
        `fixture-${followupFixtureId}`,
        'pending',
        'b'.repeat(64),
        new Date().toISOString(),
      );
    pendingDb.close();
    for (const state of ['queued', 'uncertain'] as const) {
      const db = new DatabaseSync(filename);
      db.prepare(
        'UPDATE collaboration_user_followups SET state=? WHERE id=?',
      ).run(state, followupFixtureId);
      db.close();
      expect(
        (await request(base)).body.tree.threads.find(
          (t: any) => t.thread_id === childId,
        ).helper.archived,
      ).toBe(false);
      expect(
        (
          await request(retentionUrl, 'POST', {
            retention: 'archived',
            expectedRevision: current.revision,
          })
        ).status,
      ).toBe(409);
    }
    const settleFixture = new DatabaseSync(filename);
    settleFixture
      .prepare(
        "UPDATE collaboration_user_followups SET state='cancelled' WHERE id=?",
      )
      .run(followupFixtureId);
    settleFixture.close();
    expect(
      (await request(base)).body.tree.threads.find(
        (t: any) => t.thread_id === childId,
      ).helper.archived,
    ).toBe(true);
    expect((await request(`${base}/children/${childId}`)).status).toBe(200);
    const closed = once(processOwner!, 'close');
    processOwner!.kill('SIGTERM');
    await closed;
    await start();
    const restarted = await request(base);
    expect(
      restarted.body.tree.threads.find((t: any) => t.thread_id === childId)
        .helper,
    ).toEqual(current);
    expect((await request(`${base}/children/${childId}`)).status).toBe(200);
    const followup = await request(
      `${base}/children/${childId}/followup`,
      'POST',
      {
        requestId: 'retention-followup',
        userIntent: 'followup',
        content: 'Continue this task.',
      },
    );
    expect(followup.status).toBe(200);
    expect(
      (await request(base)).body.tree.threads.find(
        (t: any) => t.thread_id === childId,
      ).helper,
    ).toMatchObject({ retention: 'kept', archived: false });
    await until(() => {
      const db = new DatabaseSync(filename, { readOnly: true });
      try {
        return !!db
          .prepare(
            `SELECT 1 FROM collaboration_user_followups f JOIN collaboration_threads t ON t.thread_id=f.child_session_id
             WHERE f.request_id='retention-followup' AND f.state='completed' AND t.status='completed'
             AND NOT EXISTS (SELECT 1 FROM collaboration_child_turns c WHERE c.child_session_id=t.thread_id AND c.state='active')`,
          )
          .get();
      } finally {
        db.close();
      }
    });
    const kept = (await request(base)).body.tree.threads.find(
      (t: any) => t.thread_id === childId,
    ).helper;
    expect(
      (
        await request(retentionUrl, 'POST', {
          retention: 'archived',
          expectedRevision: kept.revision,
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await request('/api/messages', 'POST', {
          chatJid: jid,
          agentId: parent,
          requestId: randomUUID(),
          content: 'Review the continued result.',
          followUpBehavior: 'queue',
        })
      ).status,
    ).toBe(200);
    await until(() => {
      const probe = new DatabaseSync(filename, { readOnly: true });
      try {
        return !probe
          .prepare(
            `SELECT 1 FROM collaboration_messages m LEFT JOIN collaboration_delivery_receipts d ON d.message_id=m.id WHERE m.sender_session_id=? AND (m.state IN ('admitted','submitted','consumed','uncertain') OR d.state IN ('intent','accepted','placed','consumed','uncertain')) LIMIT 1`,
          )
          .get(childId);
      } finally {
        probe.close();
      }
    });
    expect(
      (
        await request(retentionUrl, 'POST', {
          retention: 'archived',
          expectedRevision: kept.revision,
        })
      ).status,
    ).toBe(200);
    const replay = await request(
      `${base}/children/${childId}/followup`,
      'POST',
      {
        requestId: 'retention-followup',
        userIntent: 'followup',
        content: 'Continue this task.',
      },
    );
    expect(replay.status).toBe(200);
    expect(
      (await request(base)).body.tree.threads.find(
        (t: any) => t.thread_id === childId,
      ).helper,
    ).toMatchObject({ retention: 'archived', archived: true });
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
