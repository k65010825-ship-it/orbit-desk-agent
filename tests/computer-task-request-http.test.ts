// Real Product HTTP and Pi Durable with a local synthetic OpenAI-compatible model.
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { expect, test } from 'vitest';
import {
  botHandoffHttpFixture,
  waitFor,
} from './helpers/bot-handoff-http-fixture.js';

test('native ComputerTask request is owner-scoped, inert, idempotently stoppable and survives restart', async () => {
  const f = await botHandoffHttpFixture(undefined, {
    COLLABORATION_THREADS_V1: 'true',
    MINICLAW_COMPUTER_TASK_REQUESTS: 'true',
  });
  try {
    f.setModel((_body, index) =>
      index === 1
        ? {
            tool: {
              name: 'computer_task',
              arguments: { goal: 'Inspect the synthetic page' },
            },
          }
        : { text: 'Owner configuration is needed.' },
    );
    const { workspaceJid } = await f.createGroup();
    const base = `/api/groups/${encodeURIComponent(workspaceJid)}/sessions`;
    const created = await f.json<{ session: { id: string } }>(
      await f.call(base, 'POST', { name: 'private' }),
    );
    const session = created.session.id;
    const url = `${base}/${session}/computer-task-requests`;
    const message = {
      chatJid: workspaceJid,
      agentId: session,
      requestId: randomUUID(),
      content: 'Inspect the fixture page.',
      followUpBehavior: 'queue',
    };
    const msg = await f.call('/api/messages', 'POST', message);
    expect(msg.status).toBe(200);
    let requests: { id: string; goal: string; state: string }[] = [];
    await waitFor(async () => {
      const response = await f.call(url);
      if (!response.ok) return false;
      requests = ((await response.json()) as { requests: typeof requests })
        .requests;
      return requests.length === 1;
    }, 60000);
    const replays = await Promise.all(
      Array.from({ length: 5 }, () => f.call('/api/messages', 'POST', message)),
    );
    expect(replays.every((response) => response.status === 200)).toBe(true);
    expect(requests[0]).toMatchObject({
      goal: 'Inspect the synthetic page',
      state: 'awaiting_owner',
    });
    expect(
      f.requests[0].tools?.some(
        (item) => item.function.name === 'computer_task',
      ),
    ).toBe(true);
    const db = new DatabaseSync(path.join(f.root, 'data/db/messages.db'), {
      readOnly: true,
    });
    const row = db
      .prepare('SELECT * FROM computer_task_requests WHERE id=?')
      .get(requests[0].id) as Record<string, unknown>;
    expect(row.parent_session_id).toBe(session);
    expect(String(row.native_source_id)).toMatch(/^[a-f0-9]{64}$/);
    expect(
      db.prepare('SELECT count(*) AS n FROM computer_task_intents').get(),
    ).toEqual({ n: 0 });
    expect(
      db.prepare('SELECT count(*) AS n FROM computer_task_requests').get(),
    ).toEqual({ n: 1 });
    expect(
      db.prepare('SELECT count(*) AS n FROM device_commands').get(),
    ).toEqual({ n: 0 });
    db.close();
    expect((await fetch(f.origin + url)).status).toBe(401);
    const otherPassword = `Fixture9!${randomUUID()}Aa`;
    expect(
      (
        await f.call('/api/admin/users', 'POST', {
          username: 'other_fixture',
          password: otherPassword,
          role: 'member',
          must_change_password: false,
        })
      ).status,
    ).toBe(201);
    const login = await fetch(f.origin + '/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        username: 'other_fixture',
        password: otherPassword,
      }),
    });
    expect(login.status).toBe(200);
    const otherCookie = login.headers.get('set-cookie')!.split(';')[0];
    expect(
      (await fetch(f.origin + url, { headers: { cookie: otherCookie } }))
        .status,
    ).toBe(404);
    const otherStop = await fetch(f.origin + `${url}/${requests[0].id}/stop`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: otherCookie },
      body: JSON.stringify({ userIntent: 'stop' }),
    });
    expect(otherStop.status).toBe(404);
    const stopUrl = `${url}/${requests[0].id}/stop`;
    await waitFor(() => {
      const probe = new DatabaseSync(path.join(f.root, 'data/db/messages.db'), {
        readOnly: true,
      });
      try {
        return !!probe
          .prepare(
            "SELECT id FROM product_session_inputs WHERE session_id=? AND state='completed'",
          )
          .get(session);
      } finally {
        probe.close();
      }
    }, 60000);
    const blocked = new DatabaseSync(path.join(f.root, 'data/db/messages.db'));
    blocked
      .prepare(
        "UPDATE product_session_runtimes SET state='blocked' WHERE session_id=?",
      )
      .run(session);
    blocked.close();
    const results = await Promise.all(
      Array.from({ length: 5 }, async () =>
        f.json(await f.call(stopUrl, 'POST', { userIntent: 'stop' })),
      ),
    );
    for (const result of results)
      expect(result).toEqual({
        id: requests[0].id,
        state: 'stopped',
        scope: 'pending_request',
      });
    expect((await f.call(url)).status).toBe(404);
    await f.stop();
    await f.start();
    expect(
      await f.json(await f.call(stopUrl, 'POST', { userIntent: 'stop' })),
    ).toEqual(results[0]);
  } finally {
    await f.dispose();
  }
}, 120000);

test('ComputerTask request tool is absent without explicit opt-in', async () => {
  const f = await botHandoffHttpFixture(undefined, {
    COLLABORATION_THREADS_V1: 'true',
  });
  try {
    const { workspaceJid } = await f.createGroup();
    const base = `/api/groups/${encodeURIComponent(workspaceJid)}/sessions`;
    const created = await f.json<{ session: { id: string } }>(
      await f.call(base, 'POST', { name: 'private' }),
    );
    expect(
      (
        await f.call('/api/messages', 'POST', {
          chatJid: workspaceJid,
          agentId: created.session.id,
          requestId: randomUUID(),
          content: 'hello',
          followUpBehavior: 'queue',
        })
      ).status,
    ).toBe(200);
    await waitFor(() => f.requests.length > 0, 60000);
    expect(
      f.requests[0].tools?.some(
        (item) => item.function.name === 'computer_task',
      ) ?? false,
    ).toBe(false);
    const db = new DatabaseSync(path.join(f.root, 'data/db/messages.db'), {
      readOnly: true,
    });
    expect(
      db.prepare('SELECT count(*) AS n FROM computer_task_requests').get(),
    ).toEqual({ n: 0 });
    db.close();
  } finally {
    await f.dispose();
  }
}, 120000);

test('an ordinary spawned Child does not inherit the ComputerTask tool', async () => {
  const f = await botHandoffHttpFixture(undefined, {
    COLLABORATION_THREADS_V1: 'true',
    MINICLAW_COMPUTER_TASK_REQUESTS: 'true',
  });
  try {
    f.setModel((body, index) => {
      const messages = JSON.stringify(body.messages);
      if (messages.includes('restricted child fixture'))
        return { text: 'child done' };
      if (index === 1)
        return {
          tool: {
            name: 'spawn_agent',
            arguments: {
              task: 'restricted child fixture',
              context: { mode: 'none' },
            },
          },
        };
      return { text: 'parent done' };
    });
    const { workspaceJid } = await f.createGroup();
    const base = `/api/groups/${encodeURIComponent(workspaceJid)}/sessions`;
    const created = await f.json<{ session: { id: string } }>(
      await f.call(base, 'POST', { name: 'private' }),
    );
    expect(
      (
        await f.call('/api/messages', 'POST', {
          chatJid: workspaceJid,
          agentId: created.session.id,
          requestId: randomUUID(),
          content: 'Delegate a restricted child.',
          followUpBehavior: 'queue',
        })
      ).status,
    ).toBe(200);
    await waitFor(
      () =>
        f.requests.some((request) =>
          JSON.stringify(request.messages).includes('restricted child fixture'),
        ),
      60000,
    );
    const child = f.requests.find((request) =>
      JSON.stringify(request.messages).includes('restricted child fixture'),
    )!;
    expect(
      child.tools?.some((item) => item.function.name === 'computer_task') ??
        false,
    ).toBe(false);
    const db = new DatabaseSync(path.join(f.root, 'data/db/messages.db'), {
      readOnly: true,
    });
    expect(
      db.prepare('SELECT count(*) AS n FROM computer_task_requests').get(),
    ).toEqual({ n: 0 });
    db.close();
  } finally {
    await f.dispose();
  }
}, 120000);

test('native abort before model response cannot create a late ComputerTask request', async () => {
  const f = await botHandoffHttpFixture(undefined, {
    COLLABORATION_THREADS_V1: 'true',
    MINICLAW_COMPUTER_TASK_REQUESTS: 'true',
  });
  try {
    f.setModel(() => ({ hold: true }));
    const { workspaceJid } = await f.createGroup();
    const base = `/api/groups/${encodeURIComponent(workspaceJid)}/sessions`;
    const created = await f.json<{ session: { id: string } }>(
      await f.call(base, 'POST', { name: 'abort fixture' }),
    );
    const session = created.session.id;
    expect(
      (
        await f.call('/api/messages', 'POST', {
          chatJid: workspaceJid,
          agentId: session,
          requestId: randomUUID(),
          content: 'inspect fixture',
          followUpBehavior: 'queue',
        })
      ).status,
    ).toBe(200);
    await waitFor(() => f.held.size === 1, 60000);
    const runtimeUrl = `${base}/${session}/runtime`;
    const snapshot = await f.json<{
      live: { taskId: number; queueDigest: string };
    }>(await f.call(runtimeUrl));
    const abort = await f.json<{ control: { state: string } }>(
      await f.call(`${base}/${session}/controls`, 'POST', {
        requestId: randomUUID(),
        command: {
          action: 'abort',
          taskId: snapshot.live.taskId,
          expectedQueueDigest: snapshot.live.queueDigest,
        },
      }),
    );
    expect(abort.control.state).toBe('applied');
    f.release({
      tool: { name: 'computer_task', arguments: { goal: 'late fixture' } },
    });
    await waitFor(() => {
      const db = new DatabaseSync(path.join(f.root, 'data/db/messages.db'), {
        readOnly: true,
      });
      try {
        return !!db
          .prepare(
            "SELECT id FROM product_session_inputs WHERE session_id=? AND state='failed'",
          )
          .get(session);
      } finally {
        db.close();
      }
    }, 60000);
    const db = new DatabaseSync(path.join(f.root, 'data/db/messages.db'), {
      readOnly: true,
    });
    expect(
      db.prepare('SELECT count(*) AS n FROM computer_task_requests').get(),
    ).toEqual({ n: 0 });
    expect(
      db.prepare('SELECT count(*) AS n FROM device_commands').get(),
    ).toEqual({ n: 0 });
    db.close();
  } finally {
    await f.dispose();
  }
}, 120000);
