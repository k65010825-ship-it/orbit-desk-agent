// Actual Product HTTP, Pi, paired local device and MCP grant. The provider and
// Computer MCP server are synthetic; Computer capability setup is a fixture.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { expect, test } from 'vitest';
import {
  botHandoffHttpFixture,
  waitFor,
} from './helpers/bot-handoff-http-fixture.js';

test('owner consent is scoped to a real image-enabled device grant and frozen model', async () => {
  const f = await botHandoffHttpFixture(undefined, {
    COLLABORATION_THREADS_V1: 'true',
    MINICLAW_COMPUTER_TASK_REQUESTS: 'true',
    MINICLAW_PI_MCP: 'true',
    MINICLAW_DEVICE_NODES: 'true',
  });
  let node: ChildProcess | undefined;
  let nodeLog = '';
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
        name: 'image consent fixture',
        identity_prompt: 'fixture',
        model_config_id: providerId,
      }),
    );
    const group = await f.createGroup();
    const jid = group.workspaceJid;
    const lookup = new DatabaseSync(path.join(f.root, 'data/db/messages.db'), {
      readOnly: true,
    });
    const owner = (
      lookup
        .prepare('SELECT id FROM users WHERE username=?')
        .get(f.credentials.username) as any
    ).id;
    lookup.close();
    const serverId = `opendot_computer_${randomUUID().replaceAll('-', '')}`;
    const fixtureEnv = { MCP_TEST_LEDGER: path.join(f.root, 'fixture-ledger') };
    const policy = {
      version: 1,
      enabled: true,
      location: { kind: 'device', node_id: randomUUID() },
      tools: ['observe_window'],
    };
    const server = (
      await f.json<any>(
        await f.call('/api/mcp-servers', 'POST', {
          id: serverId,
          command: process.execPath,
          args: [path.resolve('tests/fixtures/computer-consent-mcp.mjs')],
          env: fixtureEnv,
          pi: policy,
        }),
      )
    ).server;
    const local = {
      owner_id: owner,
      servers: [
        {
          server_id: serverId,
          cwd: fs.realpathSync(f.root),
          definition: {
            enabled: true,
            addedAt: server.addedAt,
            command: server.command,
            args: server.args,
            env: fixtureEnv,
            pi: policy,
          },
        },
      ],
    };
    const config = path.join(f.root, 'device-mcp.json');
    fs.writeFileSync(config, JSON.stringify(local), { mode: 0o600 });
    const ticket = (
      await f.json<any>(
        await f.call('/api/device-nodes/pair-tickets', 'POST', {
          name: 'synthetic Computer',
        }),
      )
    ).ticket;
    node = spawn(
      process.execPath,
      [
        '--import',
        path.resolve('node_modules/tsx/dist/loader.mjs'),
        path.resolve('scripts/device-node.ts'),
        '--gateway',
        f.origin,
        '--state',
        path.join(f.root, 'node-private/node.sqlite'),
        '--mcp-config',
        config,
        '--pair',
      ],
      {
        cwd: process.cwd(),
        env: { PATH: process.env.PATH, HOME: path.join(f.root, 'home') },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    node.stdout?.on('data', (c) => {
      nodeLog += String(c);
    });
    node.stderr?.on('data', (c) => {
      nodeLog += String(c);
    });
    node.stdin?.end(`${ticket.pair_code}\n`);
    let device: any;
    await waitFor(async () => {
      device = (await f.json<any>(await f.call('/api/device-nodes')))
        .devices[0];
      return !!device;
    });
    device = (
      await f.json<any>(
        await f.call(`/api/device-nodes/${device.id}/approve`, 'POST', {
          confirmed: true,
          expected_revision: device.revision,
        }),
      )
    ).device;
    await f.json(
      await f.call(`/api/mcp-servers/${serverId}`, 'PATCH', {
        pi: { ...policy, location: { kind: 'device', node_id: device.id } },
      }),
    );
    const capabilityDir = path.join(
      f.root,
      'data/config/computer-capabilities',
    );
    fs.mkdirSync(capabilityDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(capabilityDir, `${owner}.json`),
      JSON.stringify({
        version: 1,
        ownerId: owner,
        nodeId: device.id,
        serverId,
      }),
      { mode: 0o600 },
    );
    const base = `/api/groups/${encodeURIComponent(jid)}/sessions`;
    const session = (
      await f.json<any>(
        await f.call(base, 'POST', {
          name: 'consent fixture',
          runtime: 'node-durable',
        }),
      )
    ).session.id;
    const sessionBase = `${base}/${session}`;
    f.setModel((_body, index) =>
      index === 1
        ? {
            tool: {
              name: 'computer_task',
              arguments: { goal: 'Inspect synthetic Computer' },
            },
          }
        : { text: 'Awaiting owner.' },
    );
    expect(
      (
        await f.call('/api/messages', 'POST', {
          chatJid: jid,
          agentId: session,
          requestId: randomUUID(),
          content: 'Inspect synthetic Computer.',
          followUpBehavior: 'queue',
        })
      ).status,
    ).toBe(200);
    let requestId = '';
    await waitFor(async () => {
      const r = await f.call(`${sessionBase}/computer-task-requests`);
      if (!r.ok) return false;
      requestId = ((await r.json()) as any).requests[0]?.id;
      return !!requestId;
    }, 60000);
    const requestBase = `${sessionBase}/computer-task-requests/${requestId}`;
    expect(
      (
        await f.call(`${requestBase}/model`, 'POST', {
          profileId: profile.profile.id,
        })
      ).status,
    ).toBe(200);
    const grant = (
      await f.json<any>(
        await f.call(`/api/device-nodes/${device.id}/mcp-grants`, 'POST', {
          confirmed: true,
          expected_revision: device.revision,
          workspace_jid: jid,
          session_id: session,
          dot_id: group.profileId,
          server_id: serverId,
          declaration_digest: device.manifest.servers[0].configuration_digest,
          tools: ['observe_window'],
          allow_images: true,
          ttl_seconds: 600,
        }),
      )
    ).grant;
    const selected = (
      await f.json<any>(await f.call(`${sessionBase}/mcp`))
    ).servers.find((entry: any) => entry.server_id === serverId);
    const consent = (
      await f.json<any>(
        await f.call(`${sessionBase}/mcp/consents`, 'POST', {
          request_id: randomUUID(),
          server_id: serverId,
          configuration_digest: selected.configuration_digest,
          tools: ['observe_window'],
          ttl_seconds: 600,
          confirmed_startup_and_restart: true,
          device_grant_id: grant.grant_id,
        }),
      )
    ).consent;
    expect(consent.state, JSON.stringify(consent) + nodeLog).toBe('active');
    const beforeDecision = new DatabaseSync(
      path.join(f.root, 'data/db/messages.db'),
      { readOnly: true },
    );
    const commandCount = beforeDecision
      .prepare('SELECT count(*) AS n FROM device_commands')
      .get();
    beforeDecision.close();
    const url = `${requestBase}/image-consent`;
    const otherPassword = `Fixture9!${randomUUID()}Aa`;
    expect(
      (
        await f.call('/api/admin/users', 'POST', {
          username: 'other_image_owner',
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
        username: 'other_image_owner',
        password: otherPassword,
      }),
    });
    const otherCookie = login.headers.get('set-cookie')!.split(';')[0];
    expect(
      (
        await fetch(
          f.origin + `${url}?deviceConsentId=${encodeURIComponent(consent.id)}`,
          { headers: { cookie: otherCookie } },
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await fetch(f.origin + url, {
          method: 'POST',
          headers: { cookie: otherCookie, 'content-type': 'application/json' },
          body: JSON.stringify({
            deviceConsentId: consent.id,
            digest: 'a'.repeat(64),
            decision: 'allow',
          }),
        })
      ).status,
    ).toBe(404);
    const preview = await f.json<any>(
      await f.call(`${url}?deviceConsentId=${encodeURIComponent(consent.id)}`),
    );
    expect(preview).toMatchObject({
      requestId,
      goal: 'Inspect synthetic Computer',
      providerId,
      modelId: 'fixture-model',
      computerId: device.id,
      deviceConsentId: consent.id,
      decision: null,
      imageSupport: 'unverified',
      execution: 'not_started',
    });
    expect(
      (
        await f.call(url, 'POST', {
          deviceConsentId: consent.id,
          digest: 'a'.repeat(64),
          decision: 'allow',
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await f.call(`${requestBase}/session`, 'POST', {
          userIntent: 'create_task_session',
          deviceConsentId: consent.id,
          digest: preview.digest,
        })
      ).status,
    ).toBe(409);
    const decision = await f.json<any>(
      await f.call(url, 'POST', {
        deviceConsentId: consent.id,
        digest: preview.digest,
        decision: 'allow',
      }),
    );
    expect(decision).toMatchObject({
      decision: 'allow',
      scope: 'image_consent_only',
      execution: 'not_started',
    });
    expect(
      await f.json(
        await f.call(url, 'POST', {
          deviceConsentId: consent.id,
          digest: preview.digest,
          decision: 'allow',
        }),
      ),
    ).toEqual(decision);
    expect(
      (
        await f.call(url, 'POST', {
          deviceConsentId: consent.id,
          digest: preview.digest,
          decision: 'deny',
        })
      ).status,
    ).toBe(409);
    const sessionUrl = `${requestBase}/session`;
    const sessionBody = {
      userIntent: 'create_task_session',
      deviceConsentId: consent.id,
      digest: preview.digest,
    };
    expect(
      (
        await fetch(f.origin + sessionUrl, {
          method: 'POST',
          headers: { cookie: otherCookie, 'content-type': 'application/json' },
          body: JSON.stringify(sessionBody),
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await f.call(sessionUrl, 'POST', {
          ...sessionBody,
          digest: 'a'.repeat(64),
        })
      ).status,
    ).toBe(409);
    // Inject failure at the last database write. No task workspace directory
    // or Product Session may remain, even if the database transaction aborts.
    const inject = new DatabaseSync(path.join(f.root, 'data/db/messages.db'));
    inject.exec(
      "CREATE TRIGGER fixture_abort_task_session BEFORE INSERT ON computer_task_sessions BEGIN SELECT RAISE(ABORT,'fixture failure'); END",
    );
    expect((await f.call(sessionUrl, 'POST', sessionBody)).status).toBe(409);
    expect(
      inject.prepare('SELECT count(*) AS n FROM computer_task_sessions').get(),
    ).toEqual({ n: 0 });
    expect(
      inject
        .prepare(
          "SELECT count(*) AS n FROM registered_groups WHERE jid LIKE 'web:computer-task-%'",
        )
        .get(),
    ).toEqual({ n: 0 });
    expect(
      fs.existsSync(path.join(f.root, 'data/db/computer-task-workspaces')),
    ).toBe(false);
    inject.exec('DROP TRIGGER fixture_abort_task_session');
    inject.close();
    const allocations = await Promise.all(
      Array.from({ length: 4 }, () => f.call(sessionUrl, 'POST', sessionBody)),
    );
    const allocated = await Promise.all(
      allocations.map((response) => f.json<any>(response)),
    );
    const task = allocated[0];
    for (const retry of allocated) expect(retry).toEqual(task);
    expect(task).toMatchObject({
      requestId,
      state: 'awaiting_native_lease',
      execution: 'not_started',
    });
    expect(task.sessionId).not.toBe(session);
    expect(task.workspaceId).not.toBe(jid);
    expect(await f.json(await f.call(sessionUrl, 'POST', sessionBody))).toEqual(
      task,
    );
    const probe = new DatabaseSync(path.join(f.root, 'data/db/messages.db'), {
      readOnly: true,
    });
    const bound = probe
      .prepare(
        'SELECT session_id,workspace_jid,state,provider_id,config_fingerprint,conversation_id FROM product_session_runtimes WHERE session_id=?',
      )
      .get(task.sessionId) as any;
    const parent = probe
      .prepare(
        'SELECT config_fingerprint FROM product_session_runtimes WHERE session_id=?',
      )
      .get(session) as any;
    expect(bound).toMatchObject({
      session_id: task.sessionId,
      workspace_jid: task.workspaceId,
      state: 'blocked',
      provider_id: providerId,
      conversation_id: null,
    });
    expect(bound.config_fingerprint).not.toBe(parent.config_fingerprint);
    expect(
      probe.prepare('SELECT count(*) AS n FROM computer_task_sessions').get(),
    ).toEqual({ n: 1 });
    const privateDirectory = (
      probe
        .prepare('SELECT custom_cwd FROM registered_groups WHERE jid=?')
        .get(task.workspaceId) as any
    ).custom_cwd;
    expect(fs.existsSync(privateDirectory)).toBe(false);
    expect(fs.existsSync(path.dirname(privateDirectory))).toBe(false);
    probe.close();
    const beforeInputs = f.requests.length;
    const directMessage = await f.call('/api/messages', 'POST', {
      chatJid: task.workspaceId,
      agentId: task.sessionId,
      requestId: randomUUID(),
      content: 'Bypass lease.',
      followUpBehavior: 'queue',
    });
    expect(directMessage.ok).toBe(false);
    expect(f.requests.length).toBe(beforeInputs);
    // The owner's explicit start uses the existing Product input and actual Pi
    // ToolTask. The child is native-owned but performs no model or device work.
    // A model-issued call without the owner start receipt has no authority.
    let bypass = true;
    f.setModel(() => {
      if (bypass) {
        bypass = false;
        return {
          tool: { name: 'computer_task_start', arguments: { requestId } },
        };
      }
      return { text: 'Not started.' };
    });
    const bypassRequest = randomUUID();
    await f.json(
      await f.call('/api/messages', 'POST', {
        chatJid: jid,
        agentId: session,
        requestId: bypassRequest,
        content: 'Try a start without owner action.',
        followUpBehavior: 'queue',
      }),
    );
    await waitFor(() => {
      const watch = new DatabaseSync(path.join(f.root, 'data/db/messages.db'), {
        readOnly: true,
      });
      try {
        return (
          (
            watch
              .prepare(
                'SELECT state FROM product_session_inputs WHERE session_id=? AND request_id=?',
              )
              .get(session, bypassRequest) as any
          )?.state === 'completed'
        );
      } finally {
        watch.close();
      }
    }, 60000);
    const noLease = new DatabaseSync(path.join(f.root, 'data/db/messages.db'), {
      readOnly: true,
    });
    expect(
      noLease
        .prepare('SELECT count(*) AS n FROM computer_task_native_leases')
        .get(),
    ).toEqual({ n: 0 });
    noLease.close();
    let firstStartModel = true;
    f.setModel((body) => {
      if (firstStartModel) {
        firstStartModel = false;
        return {
          tool: { name: 'computer_task_start', arguments: { requestId } },
        };
      }
      if (body.tools?.some((entry) => entry.function.name === 'observe_window'))
        return { hold: true };
      return { text: 'Native task ended.' };
    });
    const startBody = {
      userIntent: 'start',
      deviceConsentId: consent.id,
      digest: preview.digest,
    };
    expect(
      (
        await fetch(f.origin + `${requestBase}/start`, {
          method: 'POST',
          headers: { cookie: otherCookie, 'content-type': 'application/json' },
          body: JSON.stringify(startBody),
        })
      ).status,
    ).toBe(404);
    const startResponses = await Promise.all(
      Array.from({ length: 3 }, () =>
        f.call(`${requestBase}/start`, 'POST', startBody),
      ),
    );
    const starts = await Promise.all(
      startResponses.map((response) => f.json<any>(response)),
    );
    const started = starts[0];
    for (const retry of starts) expect(retry).toEqual(started);
    expect(started).toEqual({
      requestId,
      state: 'start_submitted',
      execution: 'not_started',
    });
    let lease: any;
    await waitFor(() => {
      const watch = new DatabaseSync(path.join(f.root, 'data/db/messages.db'), {
        readOnly: true,
      });
      try {
        lease = watch
          .prepare(
            'SELECT * FROM computer_task_native_leases WHERE request_id=?',
          )
          .get(requestId);
        return lease?.state === 'active';
      } finally {
        watch.close();
      }
    }, 60000);
    expect(lease).toMatchObject({
      request_id: requestId,
      owner_id: owner,
      parent_session_id: session,
      task_session_id: task.sessionId,
      state: 'active',
    });
    expect(lease.native_tool_task_id).not.toBe(lease.generation_task_id);
    expect(lease.native_conversation_id).toBeGreaterThan(0);
    const onceOnly = new DatabaseSync(
      path.join(f.root, 'data/db/messages.db'),
      { readOnly: true },
    );
    expect(
      onceOnly
        .prepare(
          'SELECT count(*) AS n FROM product_session_inputs WHERE session_id=? AND request_id=?',
        )
        .get(session, `computer-task-start:${requestId}`),
    ).toEqual({ n: 1 });
    onceOnly.close();
    expect(
      f.requests.some((request) =>
        request.tools?.some(
          (entry) => entry.function.name === 'computer_task_start',
        ),
      ),
    ).toBe(true);
    const revokeUrl = `${url}/revoke`;
    expect(
      (
        await fetch(f.origin + revokeUrl, {
          method: 'POST',
          headers: { cookie: otherCookie, 'content-type': 'application/json' },
          body: JSON.stringify({ userIntent: 'revoke_image_consent' }),
        })
      ).status,
    ).toBe(404);
    const [revocations, concurrentAllow] = await Promise.all([
      Promise.all(
        Array.from({ length: 4 }, () =>
          f.call(revokeUrl, 'POST', { userIntent: 'revoke_image_consent' }),
        ),
      ),
      f.call(url, 'POST', {
        deviceConsentId: consent.id,
        digest: preview.digest,
        decision: 'allow',
      }),
    ]);
    expect([200, 409]).toContain(concurrentAllow.status);
    await waitFor(() => {
      const watch = new DatabaseSync(path.join(f.root, 'data/db/messages.db'), {
        readOnly: true,
      });
      try {
        return (
          (
            watch
              .prepare(
                'SELECT state FROM computer_task_native_leases WHERE request_id=?',
              )
              .get(requestId) as any
          )?.state === 'stopped'
        );
      } finally {
        watch.close();
      }
    }, 60000);
    await waitFor(() => {
      const watch = new DatabaseSync(path.join(f.root, 'data/db/messages.db'), {
        readOnly: true,
      });
      try {
        return (
          (
            watch
              .prepare('SELECT state FROM product_session_inputs WHERE id=?')
              .get(lease.source_input_id) as any
          )?.state === 'failed'
        );
      } finally {
        watch.close();
      }
    }, 10000);
    for (const response of revocations)
      expect(await f.json(response)).toEqual({
        requestId,
        decision: 'revoked',
        scope: 'image_consent_only',
      });
    expect(
      (
        await f.json<any>(
          await f.call(
            `${url}?deviceConsentId=${encodeURIComponent(consent.id)}`,
          ),
        )
      ).decision,
    ).toBe('revoked');
    expect((await f.call(sessionUrl, 'POST', sessionBody)).status).toBe(409);
    expect(
      (
        await f.call(url, 'POST', {
          deviceConsentId: consent.id,
          digest: preview.digest,
          decision: 'allow',
        })
      ).status,
    ).toBe(409);
    const db = new DatabaseSync(path.join(f.root, 'data/db/messages.db'), {
      readOnly: true,
    });
    expect(
      db
        .prepare('SELECT count(*) AS n FROM computer_task_image_revocations')
        .get(),
    ).toEqual({ n: 1 });
    expect(
      db
        .prepare(
          'SELECT allow_images,state FROM device_mcp_capability_grants WHERE id=?',
        )
        .get(grant.grant_id),
    ).toEqual({ allow_images: 1, state: 'active' });
    expect(
      db
        .prepare('SELECT count(*) AS n FROM computer_task_image_consents')
        .get(),
    ).toEqual({ n: 1 });
    expect(
      db.prepare('SELECT count(*) AS n FROM computer_task_intents').get(),
    ).toEqual({ n: 0 });
    expect(
      db.prepare('SELECT count(*) AS n FROM device_commands').get(),
    ).toEqual(commandCount);
    db.close();
    // A second owner request exercises the explicit request Stop route while an
    // actual parent ToolTask holds its owned Pi conversation.
    let createSecond = true;
    f.setModel(() => {
      if (createSecond) {
        createSecond = false;
        return {
          tool: {
            name: 'computer_task',
            arguments: { goal: 'Stop native lease fixture' },
          },
        };
      }
      return { text: 'Awaiting owner.' };
    });
    expect(
      (
        await f.call('/api/messages', 'POST', {
          chatJid: jid,
          agentId: session,
          requestId: randomUUID(),
          content: 'Create another task.',
          followUpBehavior: 'queue',
        })
      ).status,
    ).toBe(200);
    let stopRequest = '';
    await waitFor(async () => {
      const response = await f.call(`${sessionBase}/computer-task-requests`);
      if (!response.ok) return false;
      stopRequest = ((await response.json()) as any).requests.find(
        (entry: any) => entry.goal === 'Stop native lease fixture',
      )?.id;
      return !!stopRequest;
    }, 60000);
    const stopBase = `${sessionBase}/computer-task-requests/${stopRequest}`;
    expect(
      (
        await f.call(`${stopBase}/model`, 'POST', {
          profileId: profile.profile.id,
        })
      ).status,
    ).toBe(200);
    const stopPreview = await f.json<any>(
      await f.call(
        `${stopBase}/image-consent?deviceConsentId=${encodeURIComponent(consent.id)}`,
      ),
    );
    await f.json(
      await f.call(`${stopBase}/image-consent`, 'POST', {
        deviceConsentId: consent.id,
        digest: stopPreview.digest,
        decision: 'allow',
      }),
    );
    const secondTask = await f.json<any>(
      await f.call(`${stopBase}/session`, 'POST', {
        userIntent: 'create_task_session',
        deviceConsentId: consent.id,
        digest: stopPreview.digest,
      }),
    );
    let secondStart = true;
    f.setModel((body) => {
      if (secondStart) {
        secondStart = false;
        return {
          tool: {
            name: 'computer_task_start',
            arguments: { requestId: stopRequest },
          },
        };
      }
      if (body.tools?.some((entry) => entry.function.name === 'observe_window'))
        return { hold: true };
      return { text: 'Stopped.' };
    });
    await f.json(
      await f.call(`${stopBase}/start`, 'POST', {
        userIntent: 'start',
        deviceConsentId: consent.id,
        digest: stopPreview.digest,
      }),
    );
    let stoppedLease: any;
    await waitFor(() => {
      const watch = new DatabaseSync(path.join(f.root, 'data/db/messages.db'), {
        readOnly: true,
      });
      try {
        stoppedLease = watch
          .prepare(
            'SELECT * FROM computer_task_native_leases WHERE request_id=?',
          )
          .get(stopRequest);
        return stoppedLease?.state === 'active';
      } finally {
        watch.close();
      }
    }, 60000);
    expect(stoppedLease.task_session_id).toBe(secondTask.sessionId);
    const stopped = await f.json<any>(
      await f.call(`${stopBase}/stop`, 'POST', { userIntent: 'stop' }),
    );
    expect(stopped).toMatchObject({
      id: stopRequest,
      state: 'stopped',
      scope: 'pending_request',
      nativeAbort: 'requested',
    });
    expect(
      await f.json(
        await f.call(`${stopBase}/stop`, 'POST', { userIntent: 'stop' }),
      ),
    ).toEqual(stopped);
    await waitFor(() => {
      const watch = new DatabaseSync(path.join(f.root, 'data/db/messages.db'), {
        readOnly: true,
      });
      try {
        return (
          (
            watch
              .prepare('SELECT state FROM product_session_inputs WHERE id=?')
              .get(stoppedLease.source_input_id) as any
          )?.state === 'failed'
        );
      } finally {
        watch.close();
      }
    }, 10000);
    expect(
      (
        await f.call(`${stopBase}/start`, 'POST', {
          userIntent: 'start',
          deviceConsentId: consent.id,
          digest: stopPreview.digest,
        })
      ).status,
    ).toBe(409);
    // Crash the Product process with a real native lease held. Its persisted
    // receipt must become uncertain, never a reusable live lease on restart.
    let createCrash = true;
    f.setModel(() => {
      if (createCrash) {
        createCrash = false;
        return {
          tool: {
            name: 'computer_task',
            arguments: { goal: 'Crash native lease fixture' },
          },
        };
      }
      return { text: 'Awaiting owner.' };
    });
    await f.json(
      await f.call('/api/messages', 'POST', {
        chatJid: jid,
        agentId: session,
        requestId: randomUUID(),
        content: 'Create a crash fixture.',
        followUpBehavior: 'queue',
      }),
    );
    let crashRequest = '';
    await waitFor(async () => {
      const response = await f.call(`${sessionBase}/computer-task-requests`);
      if (!response.ok) return false;
      crashRequest = ((await response.json()) as any).requests.find(
        (entry: any) => entry.goal === 'Crash native lease fixture',
      )?.id;
      return !!crashRequest;
    }, 60000);
    const crashBase = `${sessionBase}/computer-task-requests/${crashRequest}`;
    await f.json(
      await f.call(`${crashBase}/model`, 'POST', {
        profileId: profile.profile.id,
      }),
    );
    const crashPreview = await f.json<any>(
      await f.call(
        `${crashBase}/image-consent?deviceConsentId=${encodeURIComponent(consent.id)}`,
      ),
    );
    await f.json(
      await f.call(`${crashBase}/image-consent`, 'POST', {
        deviceConsentId: consent.id,
        digest: crashPreview.digest,
        decision: 'allow',
      }),
    );
    await f.json(
      await f.call(`${crashBase}/session`, 'POST', {
        userIntent: 'create_task_session',
        deviceConsentId: consent.id,
        digest: crashPreview.digest,
      }),
    );
    let crashStart = true;
    f.setModel((body) => {
      if (crashStart) {
        crashStart = false;
        return {
          tool: {
            name: 'computer_task_start',
            arguments: { requestId: crashRequest },
          },
        };
      }
      if (body.tools?.some((entry) => entry.function.name === 'observe_window'))
        return { hold: true };
      return { text: 'Stopped.' };
    });
    await f.json(
      await f.call(`${crashBase}/start`, 'POST', {
        userIntent: 'start',
        deviceConsentId: consent.id,
        digest: crashPreview.digest,
      }),
    );
    await waitFor(() => {
      const watch = new DatabaseSync(path.join(f.root, 'data/db/messages.db'), {
        readOnly: true,
      });
      try {
        return (
          (
            watch
              .prepare(
                'SELECT state FROM computer_task_native_leases WHERE request_id=?',
              )
              .get(crashRequest) as any
          )?.state === 'active'
        );
      } finally {
        watch.close();
      }
    }, 60000);
    const crashAt = Date.now();
    await f.stop('SIGKILL');
    await f.start();
    await waitFor(() => {
      const watch = new DatabaseSync(path.join(f.root, 'data/db/messages.db'), {
        readOnly: true,
      });
      try {
        return (
          (
            watch
              .prepare(
                'SELECT state FROM computer_task_native_leases WHERE request_id=?',
              )
              .get(crashRequest) as any
          )?.state === 'uncertain'
        );
      } finally {
        watch.close();
      }
    }, 60000);
    expect(
      (
        await f.call(`${crashBase}/start`, 'POST', {
          userIntent: 'start',
          deviceConsentId: consent.id,
          digest: crashPreview.digest,
        })
      ).status,
    ).toBe(409);
    const afterCrashStop = await f.json<any>(
      await f.call(`${crashBase}/stop`, 'POST', { userIntent: 'stop' }),
    );
    expect(afterCrashStop).toMatchObject({
      id: crashRequest,
      state: 'stopped',
      nativeAbort: 'uncertain',
    });
    // The existing revision tracker needs a trusted provider write after a
    // process restart; this synthetic metadata update establishes one.
    await f.json(
      await f.call(`/api/config/claude/providers/${providerId}`, 'PATCH', {
        name: 'synthetic connection re-established',
      }),
    );
    await waitFor(async () => {
      const current = (
        await f.json<any>(await f.call('/api/device-nodes'))
      ).devices.find((entry: any) => entry.id === device.id);
      return current?.online && Date.parse(current.last_seen_at) >= crashAt;
    }, 60000);
    // A second real grant explicitly disallows images. No consent endpoint may
    // turn that existing grant into an image-enabled one.
    const revoke = await fetch(
      f.origin + `/api/device-nodes/mcp-grants/${grant.grant_id}/revoke`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: (
            await fetch(f.origin + '/api/auth/login', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(f.credentials),
            })
          ).headers
            .get('set-cookie')!
            .split(';')[0],
          'Idempotency-Key': randomUUID(),
        },
        body: JSON.stringify({ confirmed: true }),
      },
    );
    expect(revoke.status).toBe(200);
    expect(
      (await f.call(`${url}?deviceConsentId=${encodeURIComponent(consent.id)}`))
        .status,
    ).toBe(409);
    expect(
      (
        await f.call(url, 'POST', {
          deviceConsentId: consent.id,
          digest: preview.digest,
          decision: 'allow',
        })
      ).status,
    ).toBe(409);
    const deniedSession = (
      await f.json<any>(
        await f.call(base, 'POST', {
          name: 'no images',
          runtime: 'node-durable',
        }),
      )
    ).session.id;
    const deniedBase = `${base}/${deniedSession}`;
    let nextCall = true;
    f.setModel(() => {
      if (nextCall) {
        nextCall = false;
        return {
          tool: {
            name: 'computer_task',
            arguments: { goal: 'Inspect without images' },
          },
        };
      }
      return { text: 'Awaiting owner.' };
    });
    expect(
      (
        await f.call('/api/messages', 'POST', {
          chatJid: jid,
          agentId: deniedSession,
          requestId: randomUUID(),
          content: 'Inspect without images.',
          followUpBehavior: 'queue',
        })
      ).status,
    ).toBe(200);
    let deniedRequest = '';
    await waitFor(async () => {
      const r = await f.call(`${deniedBase}/computer-task-requests`);
      if (!r.ok) return false;
      deniedRequest = ((await r.json()) as any).requests[0]?.id;
      return !!deniedRequest;
    }, 60000);
    const deniedRequestBase = `${deniedBase}/computer-task-requests/${deniedRequest}`;
    expect(
      (
        await f.call(`${deniedRequestBase}/model`, 'POST', {
          profileId: profile.profile.id,
        })
      ).status,
    ).toBe(200);
    const latestDevice = (
      await f.json<any>(await f.call('/api/device-nodes'))
    ).devices.find((entry: any) => entry.id === device.id);
    const deniedGrant = (
      await f.json<any>(
        await f.call(`/api/device-nodes/${device.id}/mcp-grants`, 'POST', {
          confirmed: true,
          expected_revision: latestDevice.revision,
          workspace_jid: jid,
          session_id: deniedSession,
          dot_id: group.profileId,
          server_id: serverId,
          declaration_digest: device.manifest.servers[0].configuration_digest,
          tools: ['observe_window'],
          allow_images: false,
          ttl_seconds: 600,
        }),
      )
    ).grant;
    const deniedSettings = await f.json<any>(await f.call(`${deniedBase}/mcp`));
    const deniedServer = deniedSettings.servers.find(
      (entry: any) => entry.server_id === serverId,
    );
    const deniedConsent = (
      await f.json<any>(
        await f.call(`${deniedBase}/mcp/consents`, 'POST', {
          request_id: randomUUID(),
          server_id: serverId,
          configuration_digest: deniedServer.configuration_digest,
          tools: ['observe_window'],
          ttl_seconds: 600,
          confirmed_startup_and_restart: true,
          device_grant_id: deniedGrant.grant_id,
        }),
      )
    ).consent;
    expect(deniedConsent.state).toBe('active');
    expect(
      (
        await f.call(
          `${deniedRequestBase}/image-consent?deviceConsentId=${encodeURIComponent(deniedConsent.id)}`,
        )
      ).status,
    ).toBe(409);
    const checkGrant = new DatabaseSync(
      path.join(f.root, 'data/db/messages.db'),
      { readOnly: true },
    );
    expect(
      checkGrant
        .prepare(
          'SELECT allow_images FROM device_mcp_capability_grants WHERE id=?',
        )
        .get(deniedGrant.grant_id),
    ).toEqual({ allow_images: 0 });
    checkGrant.close();
    await f.json(
      await f.call(`${requestBase}/stop`, 'POST', { userIntent: 'stop' }),
    );
    expect(
      (await f.call(`${url}?deviceConsentId=${encodeURIComponent(consent.id)}`))
        .status,
    ).toBe(409);
    await f.stop();
    await f.start();
    const restarted = new DatabaseSync(
      path.join(f.root, 'data/db/messages.db'),
      { readOnly: true },
    );
    expect(
      restarted
        .prepare(
          'SELECT state,conversation_id FROM product_session_runtimes WHERE session_id=?',
        )
        .get(task.sessionId),
    ).toEqual({ state: 'blocked', conversation_id: null });
    restarted.close();
    expect(
      (
        await f.call('/api/messages', 'POST', {
          chatJid: task.workspaceId,
          agentId: task.sessionId,
          requestId: randomUUID(),
          content: 'Bypass lease after restart.',
          followUpBehavior: 'queue',
        })
      ).ok,
    ).toBe(false);
  } finally {
    if (node && node.exitCode === null) {
      const done = once(node, 'exit');
      node.kill('SIGTERM');
      await done;
    }
    await f.dispose();
    if (process.env.MINICLAW_FIXTURE_TIMING === '1' && nodeLog)
      console.info(nodeLog);
  }
}, 120000);
