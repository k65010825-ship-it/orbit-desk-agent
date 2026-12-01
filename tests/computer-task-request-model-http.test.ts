// Real Product HTTP/Pi and SQLite; the model is a local synthetic fixture.
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { expect, test } from 'vitest';
import {
  botHandoffHttpFixture,
  waitFor,
} from './helpers/bot-handoff-http-fixture.js';

test('owner freezes an explicit vision-declared model without granting execution', async () => {
  const f = await botHandoffHttpFixture(undefined, {
    COLLABORATION_THREADS_V1: 'true',
    MINICLAW_COMPUTER_TASK_REQUESTS: 'true',
  });
  try {
    const providers = await f.json<any>(
      await f.call('/api/config/claude/providers'),
    );
    const providerId = providers.defaultProviderId ?? providers.providers[0].id;
    await f.json(
      await f.call(`/api/config/claude/providers/${providerId}`, 'PATCH', {
        customEnv: {
          MINICLAW_MODEL_API: 'openai-completions',
          MINICLAW_MODEL_VISION_INPUT: 'true',
        },
      }),
    );
    const profile = await f.json<any>(
      await f.call('/api/agent-profiles', 'POST', {
        name: 'vision selection',
        identity_prompt: 'fixture',
        model_config_id: providerId,
      }),
    );
    const other = await f.json<any>(
      await f.call('/api/agent-profiles', 'POST', {
        name: 'other selection',
        identity_prompt: 'fixture',
        model_config_id: providerId,
      }),
    );
    f.setModel((_body, index) =>
      index === 1
        ? {
            tool: {
              name: 'computer_task',
              arguments: { goal: 'Inspect fixture' },
            },
          }
        : { text: 'Awaiting owner.' },
    );
    const { workspaceJid } = await f.createGroup();
    const base = `/api/groups/${encodeURIComponent(workspaceJid)}/sessions`;
    const session = (
      await f.json<any>(await f.call(base, 'POST', { name: 'private' }))
    ).session.id;
    expect(
      (
        await f.call('/api/messages', 'POST', {
          chatJid: workspaceJid,
          agentId: session,
          requestId: randomUUID(),
          content: 'Inspect fixture.',
          followUpBehavior: 'queue',
        })
      ).status,
    ).toBe(200);
    const requestsUrl = `${base}/${session}/computer-task-requests`;
    let requestId = '';
    await waitFor(async () => {
      const r = await f.call(requestsUrl);
      if (!r.ok) return false;
      const data = (await r.json()) as any;
      requestId = data.requests[0]?.id;
      return !!requestId;
    }, 60000);
    const url = `${requestsUrl}/${requestId}/model`;
    expect(await f.json(await f.call(url))).toEqual({ model: null });
    const beforeDb = new DatabaseSync(
      path.join(f.root, 'data/db/messages.db'),
      { readOnly: true },
    );
    const beforeRuntime = beforeDb
      .prepare(
        'SELECT provider_id, config_fingerprint FROM product_session_runtimes WHERE session_id=?',
      )
      .get(session);
    beforeDb.close();
    const otherPassword = `Fixture9!${randomUUID()}Aa`;
    expect(
      (
        await f.call('/api/admin/users', 'POST', {
          username: 'other_model_owner',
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
        username: 'other_model_owner',
        password: otherPassword,
      }),
    });
    const cookie = login.headers.get('set-cookie')!.split(';')[0];
    expect(
      (
        await fetch(f.origin + url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie },
          body: JSON.stringify({ profileId: profile.profile.id }),
        })
      ).status,
    ).toBe(404);
    expect(
      (await f.call(url, 'POST', { profileId: profile.profile.id, providerId }))
        .status,
    ).toBe(400);
    expect(
      (
        await fetch(f.origin + url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ profileId: profile.profile.id }),
        })
      ).status,
    ).toBe(401);
    expect((await fetch(f.origin + url, { headers: { cookie } })).status).toBe(
      404,
    );
    const first = await f.call(url, 'POST', { profileId: profile.profile.id });
    expect(first.status).toBe(200);
    expect(await f.json(await f.call(url))).toEqual({
      model: {
        requestId,
        profileId: profile.profile.id,
        providerId,
        modelId: 'fixture-model',
        imageSupport: 'unverified',
        scope: 'model_selection',
        connectionStatus: 'not_checked',
      },
    });
    expect(await first.json()).toMatchObject({
      requestId,
      profileId: profile.profile.id,
      providerId,
      modelId: 'fixture-model',
      imageSupport: 'unverified',
      scope: 'model_selection',
    });
    expect(
      (await f.call(url, 'POST', { profileId: profile.profile.id })).status,
    ).toBe(200);
    expect(
      (await f.call(url, 'POST', { profileId: other.profile.id })).status,
    ).toBe(409);
    const db = new DatabaseSync(path.join(f.root, 'data/db/messages.db'), {
      readOnly: true,
    });
    expect(
      db
        .prepare(
          'SELECT provider_id, config_fingerprint FROM product_session_runtimes WHERE session_id=?',
        )
        .get(session),
    ).toEqual(beforeRuntime);
    expect(
      db
        .prepare('SELECT count(*) AS n FROM computer_task_model_bindings')
        .get(),
    ).toEqual({ n: 1 });
    expect(
      db.prepare('SELECT count(*) AS n FROM computer_task_intents').get(),
    ).toEqual({ n: 0 });
    expect(
      db.prepare('SELECT count(*) AS n FROM device_commands').get(),
    ).toEqual({ n: 0 });
    db.close();
    await f.json(
      await f.call(`/api/config/claude/providers/${providerId}`, 'PATCH', {
        name: 'changed connection revision',
      }),
    );
    expect(
      (await f.call(url, 'POST', { profileId: profile.profile.id })).status,
    ).toBe(409);
    expect(await f.json(await f.call(url))).toMatchObject({
      model: { modelId: 'fixture-model', connectionStatus: 'not_checked' },
    });
    expect(
      (
        await f.call(`${requestsUrl}/${requestId}/stop`, 'POST', {
          userIntent: 'stop',
        })
      ).status,
    ).toBe(200);
    expect(
      (await f.call(url, 'POST', { profileId: profile.profile.id })).status,
    ).toBe(409);
    expect((await f.call(url)).status).toBe(404);
  } finally {
    await f.dispose();
  }
}, 120000);

// A SQLite trigger holds the Product input in submitted state after the real
// native abort. This deterministically exposes the settlement window.
test('native Stop fences model selection before the input failure settles', async () => {
  const f = await botHandoffHttpFixture(undefined, {
    COLLABORATION_THREADS_V1: 'true',
    MINICLAW_COMPUTER_TASK_REQUESTS: 'true',
  });
  try {
    const providers = await f.json<any>(
      await f.call('/api/config/claude/providers'),
    );
    const providerId = providers.defaultProviderId ?? providers.providers[0].id;
    await f.json(
      await f.call(`/api/config/claude/providers/${providerId}`, 'PATCH', {
        customEnv: {
          MINICLAW_MODEL_API: 'openai-completions',
          MINICLAW_MODEL_VISION_INPUT: 'true',
        },
      }),
    );
    const profile = await f.json<any>(
      await f.call('/api/agent-profiles', 'POST', {
        name: 'stop window',
        identity_prompt: 'fixture',
        model_config_id: providerId,
      }),
    );
    f.setModel((_body, index) =>
      index === 1
        ? {
            tool: {
              name: 'computer_task',
              arguments: { goal: 'Inspect stop fixture' },
            },
          }
        : { hold: true },
    );
    const { workspaceJid } = await f.createGroup();
    const base = `/api/groups/${encodeURIComponent(workspaceJid)}/sessions`;
    const session = (
      await f.json<any>(await f.call(base, 'POST', { name: 'stop window' }))
    ).session.id;
    expect(
      (
        await f.call('/api/messages', 'POST', {
          chatJid: workspaceJid,
          agentId: session,
          requestId: randomUUID(),
          content: 'Inspect stop fixture.',
          followUpBehavior: 'queue',
        })
      ).status,
    ).toBe(200);
    const requestsUrl = `${base}/${session}/computer-task-requests`;
    let requestId = '';
    await waitFor(async () => {
      const r = await f.call(requestsUrl);
      if (!r.ok) return false;
      const data = (await r.json()) as any;
      requestId = data.requests[0]?.id;
      return !!requestId && f.held.size === 1;
    }, 60000);
    const snapshot = await f.json<any>(
      await f.call(`${base}/${session}/runtime`),
    );
    const db = new DatabaseSync(path.join(f.root, 'data/db/messages.db'));
    const source = db
      .prepare(
        `SELECT g.generation_task_id,t.native_task_id,i.id AS input_id,i.state FROM computer_task_requests t JOIN computer_task_request_generations g ON g.request_id=t.id JOIN product_session_inputs i ON i.id=t.source_input_id WHERE t.id=?`,
      )
      .get(requestId) as any;
    expect(source.state).toBe('submitted');
    expect(source.generation_task_id).not.toBe(snapshot.live.taskId);
    expect(source.native_task_id).not.toBe(source.generation_task_id);
    db.exec(
      `CREATE TRIGGER fixture_hold_failed_input BEFORE UPDATE OF state ON product_session_inputs WHEN NEW.state='failed' BEGIN SELECT RAISE(IGNORE); END`,
    );
    const result = await f.json<any>(
      await f.call(`${base}/${session}/controls`, 'POST', {
        requestId: randomUUID(),
        command: {
          action: 'abort',
          taskId: snapshot.live.taskId,
          expectedQueueDigest: snapshot.live.queueDigest,
        },
      }),
    );
    expect(result.control.state).toBe('applied');
    expect(
      db
        .prepare('SELECT state FROM product_session_inputs WHERE id=?')
        .get(source.input_id),
    ).toEqual({ state: 'submitted' });
    expect(
      (
        await f.call(`${requestsUrl}/${requestId}/model`, 'POST', {
          profileId: profile.profile.id,
        })
      ).status,
    ).toBe(409);
    expect((await f.call(`${requestsUrl}/${requestId}/model`)).status).toBe(
      404,
    );
    expect((await f.json<any>(await f.call(requestsUrl))).requests).toEqual([]);
    expect(
      db
        .prepare('SELECT count(*) AS n FROM computer_task_model_bindings')
        .get(),
    ).toEqual({ n: 0 });
    db.exec('DROP TRIGGER fixture_hold_failed_input');
    db.close();
  } finally {
    await f.dispose();
  }
}, 120000);
