// Real Product HTTP and SQLite; the pending intent is inserted as a test fixture.
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { expect, test } from 'vitest';
import { reserveComputerTaskIntent } from '../src/personal-agent/computer-tasks/intent-store.js';
import {
  botHandoffHttpFixture,
  waitFor,
} from './helpers/bot-handoff-http-fixture.js';

test('owner can stop only the exact private session intent and retry after restart', async () => {
  const f = await botHandoffHttpFixture(undefined, {
    COLLABORATION_THREADS_V1: 'true',
  });
  try {
    const { workspaceJid } = await f.createGroup();
    const pathBase = `/api/groups/${encodeURIComponent(workspaceJid)}/sessions`;
    const first = await f.json<{ session: { id: string } }>(
      await f.call(pathBase, 'POST', { name: 'first' }),
    );
    const second = await f.json<{ session: { id: string } }>(
      await f.call(pathBase, 'POST', { name: 'second' }),
    );
    const session = first.session.id;
    const childProfile = await f.json<{ profile: { id: string } }>(
      await f.call('/api/agent-profiles', 'POST', {
        name: 'child fixture',
        identity_prompt: 'fixture',
      }),
    );
    const childWorkspace = await f.json<{ jid: string }>(
      await f.call('/api/groups', 'POST', {
        name: 'child workspace',
        agent_profile_id: childProfile.profile.id,
        execution_mode: 'host',
      }),
    );
    const childBase = `/api/groups/${encodeURIComponent(childWorkspace.jid)}/sessions`;
    const childSession = await f.json<{ session: { id: string } }>(
      await f.call(childBase, 'POST', { name: 'child' }),
    );
    const message = await f.call('/api/messages', 'POST', {
      chatJid: workspaceJid,
      agentId: session,
      requestId: randomUUID(),
      content: 'fixture',
      followUpBehavior: 'queue',
    });
    expect(message.status).toBe(200);
    await waitFor(() => {
      const probe = new DatabaseSync(path.join(f.root, 'data/db/messages.db'), {
        readOnly: true,
      });
      try {
        return (
          (
            probe
              .prepare(
                'SELECT state FROM product_session_runtimes WHERE session_id=?',
              )
              .get(session) as { state: string }
          ).state === 'ready' &&
          f.requests.length > 0 &&
          !!probe
            .prepare(
              "SELECT id FROM product_session_inputs WHERE session_id=? AND state='completed'",
            )
            .get(session)
        );
      } finally {
        probe.close();
      }
    }, 60000);
    const requestCount = f.requests.length;
    const db = new DatabaseSync(path.join(f.root, 'data/db/messages.db'));
    const runtime = db
      .prepare(
        'SELECT owner_user_id FROM product_session_runtimes WHERE session_id=?',
      )
      .get(session) as { owner_user_id: string };
    const owner = runtime.owner_user_id;
    const task = randomUUID();
    reserveComputerTaskIntent(
      db,
      owner,
      'fixture-request',
      {
        version: 1,
        task_id: task,
        owner_id: owner,
        workspace_id: workspaceJid,
        root_session_id: session,
        parent_session_id: session,
        parent_input_id: 'fixture-input',
        native_source_id: 'fixture-native',
        computer_id: 'fixture-computer',
        target_scope_ref: 'fixture-scope',
        goal: 'fixture',
        grant_id: 'fixture-grant',
        grant_version: 1,
        cancellation_epoch: 0,
        deadline_at: Date.now() + 600000,
        model: {
          role: 'computer_vision',
          provider_id: 'provider',
          model_id: 'model',
          connection_id: 'connection',
          connection_revision: 'revision',
          configuration_fingerprint: 'a'.repeat(64),
          parameters_digest: 'b'.repeat(64),
          image_support_evidence_ref: 'fixture',
        },
        budget: { max_model_requests: 2, max_tool_calls: 2 },
        context: { mode: 'none' },
      },
      Date.now(),
    );
    const profile = db
      .prepare('SELECT id FROM agent_profiles WHERE owner_user_id=? LIMIT 1')
      .get(owner) as { id: string };
    const createdAt = new Date().toISOString();
    db.prepare(
      "INSERT INTO collaboration_threads(thread_id,root_session_id,parent_session_id,owner_user_id,workspace_jid,profile_id,depth,status,created_at) VALUES (?,?,NULL,?,?,?,0,'ready',?)",
    ).run(session, session, owner, workspaceJid, profile.id, createdAt);
    db.prepare(
      "INSERT INTO collaboration_threads(thread_id,root_session_id,parent_session_id,owner_user_id,workspace_jid,profile_id,depth,status,created_at) VALUES (?,?,?,?,?,?,1,'ready',?)",
    ).run(
      childSession.session.id,
      session,
      session,
      owner,
      childWorkspace.jid,
      childProfile.profile.id,
      createdAt,
    );
    const childTask = randomUUID();
    const childSource = db
      .prepare('SELECT intent_json FROM computer_task_intents WHERE task_id=?')
      .get(task) as { intent_json: string };
    reserveComputerTaskIntent(
      db,
      owner,
      'fixture-child',
      {
        ...JSON.parse(childSource.intent_json),
        task_id: childTask,
        parent_session_id: childSession.session.id,
      },
      Date.now(),
    );
    const afterBlockTask = randomUUID();
    const stored = db
      .prepare('SELECT intent_json FROM computer_task_intents WHERE task_id=?')
      .get(task) as { intent_json: string };
    reserveComputerTaskIntent(
      db,
      owner,
      'fixture-after-block',
      { ...JSON.parse(stored.intent_json), task_id: afterBlockTask },
      Date.now(),
    );
    db.close();
    const url = (id: string, taskId = task) =>
      `${pathBase}/${id}/computer-tasks/${taskId}/stop`;
    expect(
      (
        await fetch(f.origin + url(session), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ userIntent: 'stop' }),
        })
      ).status,
    ).toBe(401);
    expect(
      (await f.call(url(second.session.id), 'POST', { userIntent: 'stop' }))
        .status,
    ).toBe(404);
    const otherPassword = `Fixture9!${randomUUID()}Aa`;
    const createdUser = await f.call('/api/admin/users', 'POST', {
      username: 'other_fixture',
      password: otherPassword,
      role: 'member',
      must_change_password: false,
    });
    expect(
      (
        await f.call(
          `${childBase}/${childSession.session.id}/computer-tasks/${childTask}/stop`,
          'POST',
          {
            userIntent: 'stop',
          },
        )
      ).status,
    ).toBe(404);
    const childCheck = new DatabaseSync(
      path.join(f.root, 'data/db/messages.db'),
      { readOnly: true },
    );
    expect(
      childCheck
        .prepare('SELECT state FROM computer_task_intents WHERE task_id=?')
        .get(childTask),
    ).toEqual({ state: 'awaiting_consent' });
    childCheck.close();
    expect(createdUser.status).toBe(201);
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
    const crossUser = await fetch(f.origin + url(session), {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: otherCookie },
      body: JSON.stringify({ userIntent: 'stop' }),
    });
    expect(crossUser.status).toBe(404);

    expect(
      (await f.call(url(session), 'POST', { userIntent: 'wrong' })).status,
    ).toBe(400);
    const stops = await Promise.all(
      Array.from({ length: 8 }, () =>
        f.call(url(session), 'POST', { userIntent: 'stop' }),
      ),
    );
    expect(stops.every((response) => response.status === 200)).toBe(true);
    const results = await Promise.all(stops.map((response) => response.json()));
    const firstStop = results[0];
    expect(firstStop).toMatchObject({
      state: 'stopped',
      revision: 2,
      scope: 'pending_intent',
    });
    for (const result of results) expect(result).toEqual(firstStop);
    const revoked = new DatabaseSync(path.join(f.root, 'data/db/messages.db'));
    revoked
      .prepare(
        "UPDATE product_session_runtimes SET state='blocked' WHERE session_id=?",
      )
      .run(session);
    revoked.close();
    const afterBlock = await f.json<{ state: string; scope: string }>(
      await f.call(url(session, afterBlockTask), 'POST', {
        userIntent: 'stop',
      }),
    );
    expect(afterBlock).toMatchObject({
      state: 'stopped',
      scope: 'pending_intent',
    });
    await f.stop();
    await f.start();
    expect(
      await f.json(await f.call(url(session), 'POST', { userIntent: 'stop' })),
    ).toEqual(firstStop);
    expect(f.requests).toHaveLength(requestCount);
  } finally {
    await f.dispose();
  }
}, 120000);
