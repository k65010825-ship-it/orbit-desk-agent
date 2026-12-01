// Actual compiled Product HTTP + SQLite + paired device node + synthetic loopback vision model.
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test } from 'vitest';
import {
  botHandoffHttpFixture,
  type ModelBody,
  waitFor,
} from './helpers/bot-handoff-http-fixture.js';
import { recordEvalTelemetry, sha256Hex } from './helpers/eval-telemetry.js';

const { PNG } = createRequire(import.meta.url)('pngjs') as {
  PNG: {
    sync: {
      read: (buffer: Buffer) => { width: number; height: number };
    };
  };
};

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

type LedgerEntry = {
  tool: 'observe_window' | 'act_on_window';
  args?: Record<string, unknown>;
  state: { step: number; status: string };
  at: number;
};

async function createVisionEvalFixture() {
  const f = await botHandoffHttpFixture(undefined, {
    COLLABORATION_THREADS_V1: 'true',
    MINICLAW_COMPUTER_TASK_REQUESTS: 'true',
    MINICLAW_PI_MCP: 'true',
    MINICLAW_DEVICE_NODES: 'true',
  });
  let node: ChildProcess | undefined;
  let nodeLog = '';
  const statePath = path.join(f.root, 'vision-state.json');
  const ledgerPath = path.join(f.root, 'vision-ledger.jsonl');
  fs.writeFileSync(statePath, JSON.stringify({ step: 0, status: 'initial' }));

  const readLedger = (): LedgerEntry[] => {
    if (!fs.existsSync(ledgerPath)) return [];
    return fs
      .readFileSync(ledgerPath, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as LedgerEntry);
  };

  const secretApiKey = `sk-eval-vision-secret-${randomUUID().replaceAll('-', '')}`;
  const providers = await f.json<any>(
    await f.call('/api/config/claude/providers'),
  );
  const providerId = (providers.defaultProviderId ??
    providers.providers[0].id) as string;
  await f.json(
    await f.call(`/api/config/claude/providers/${providerId}/secrets`, 'PUT', {
      anthropicApiKey: secretApiKey,
    }),
  );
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
      name: 'vision-eval-fixture',
      identity_prompt: 'vision eval fixture',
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
  ).id as string;
  lookup.close();

  const serverId = `opendot_computer_${randomUUID().replaceAll('-', '')}`;
  const fixtureEnv = {
    MCP_VISION_STATE: statePath,
    MCP_VISION_LEDGER: ledgerPath,
  };
  const policy = {
    version: 1,
    enabled: true,
    location: { kind: 'device', node_id: randomUUID() },
    tools: ['observe_window', 'act_on_window'],
  };
  const server = (
    await f.json<any>(
      await f.call('/api/mcp-servers', 'POST', {
        id: serverId,
        command: process.execPath,
        args: [path.resolve('tests/fixtures/computer-vision-exec-mcp.mjs')],
        env: fixtureEnv,
        pi: policy,
      }),
    )
  ).server;
  const deviceMcpConfig = path.join(f.root, 'device-mcp.json');
  fs.writeFileSync(
    deviceMcpConfig,
    JSON.stringify({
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
    }),
    { mode: 0o600 },
  );

  const spawnDeviceNode = async (pair: boolean, code?: string) => {
    const child = spawn(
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
        deviceMcpConfig,
        ...(pair ? ['--pair'] : []),
      ],
      {
        cwd: process.cwd(),
        env: { PATH: process.env.PATH, HOME: path.join(f.root, 'home') },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    child.stdout?.on('data', (c) => {
      nodeLog += String(c);
    });
    child.stderr?.on('data', (c) => {
      nodeLog += String(c);
    });
    if (pair && code) child.stdin?.end(`${code}\n`);
    else child.stdin?.end();
    node = child;
    return child;
  };

  const ticket = (
    await f.json<any>(
      await f.call('/api/device-nodes/pair-tickets', 'POST', {
        name: 'synthetic-vision-eval-computer',
      }),
    )
  ).ticket;
  await spawnDeviceNode(true, ticket.pair_code);
  let device: any;
  await waitFor(async () => {
    device = (await f.json<any>(await f.call('/api/device-nodes'))).devices[0];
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
  const capabilityDir = path.join(f.root, 'data/config/computer-capabilities');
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
        name: 'vision-eval-parent',
        runtime: 'node-durable',
      }),
    )
  ).session.id as string;
  const sessionBase = `${base}/${session}`;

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
        tools: ['observe_window', 'act_on_window'],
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
        tools: ['observe_window', 'act_on_window'],
        ttl_seconds: 600,
        confirmed_startup_and_restart: true,
        device_grant_id: grant.grant_id,
      }),
    )
  ).consent;
  expect(consent.state).toBe('active');

  const stopDeviceNode = async () => {
    if (node && node.exitCode === null) {
      const done = once(node, 'exit');
      node.kill('SIGTERM');
      await done;
    }
  };

  const dispose = async () => {
    await stopDeviceNode();
    await f.dispose();
  };

  return {
    f,
    jid,
    dotId: group.profileId,
    owner,
    secretApiKey,
    providerId,
    profile,
    device,
    serverId,
    consent,
    session,
    sessionBase,
    readLedger,
    dispose,
    getNodeLog: () => nodeLog,
  };
}

function isChildVisionRequest(body: ModelBody) {
  return body.tools?.some((entry) => entry.function.name === 'observe_window');
}

function extractValidatedPngFrames(body: ModelBody): {
  sha256: string;
  bytes: number;
  width: number;
  height: number;
}[] {
  const frames: {
    sha256: string;
    bytes: number;
    width: number;
    height: number;
  }[] = [];
  for (const message of body.messages) {
    if (!Array.isArray(message.content)) continue;
    for (const part of message.content) {
      const url = (part as { type?: unknown; image_url?: { url?: unknown } })
        ?.image_url?.url;
      if (
        (part as { type?: unknown })?.type !== 'image_url' ||
        typeof url !== 'string' ||
        !url.startsWith('data:image/png;base64,')
      ) {
        continue;
      }
      const raw = Buffer.from(
        url.slice('data:image/png;base64,'.length),
        'base64',
      );
      expect(raw.subarray(0, 8).equals(PNG_MAGIC)).toBe(true);
      const parsed = PNG.sync.read(raw);
      expect(parsed.width).toBe(1);
      expect(parsed.height).toBe(1);
      frames.push({
        sha256: sha256Hex(raw),
        bytes: raw.byteLength,
        width: parsed.width,
        height: parsed.height,
      });
    }
  }
  return frames;
}

function assertNoForbiddenStringsInFile(filePath: string, forbidden: string[]) {
  if (!fs.existsSync(filePath)) return;
  const content = fs.readFileSync(filePath);
  for (const needle of forbidden) {
    expect(content.includes(Buffer.from(needle))).toBe(false);
  }
}

test('Text parent Dot executes owner-consented ComputerTask with synthetic PNG vision, exact-call approval, post-action verification, and zero secret/image leakage', async () => {
  const fx = await createVisionEvalFixture();
  try {
    const tokenTotals = { input: 0, output: 0, total: 0 };
    const countUsage = (input: number, output: number) => {
      tokenTotals.input += input;
      tokenTotals.output += output;
      tokenTotals.total += input + output;
      return { input, output };
    };

    const goal = 'Click submit button and verify via PNG observation';
    let createTool = true;
    fx.f.setModel(() => {
      if (createTool) {
        createTool = false;
        return {
          tool: { name: 'computer_task', arguments: { goal } },
          usage: countUsage(110, 25),
        };
      }
      return { text: 'Request created.', usage: countUsage(85, 12) };
    });

    const createReqId = randomUUID();
    expect(
      (
        await fx.f.call('/api/messages', 'POST', {
          chatJid: fx.jid,
          agentId: fx.session,
          requestId: createReqId,
          content: goal,
          followUpBehavior: 'queue',
        })
      ).status,
    ).toBe(200);

    let requestId = '';
    await waitFor(async () => {
      const res = await fx.f.call(`${fx.sessionBase}/computer-task-requests`);
      if (!res.ok) return false;
      requestId = ((await res.json()) as any).requests.find(
        (entry: any) => entry.goal === goal,
      )?.id;
      return !!requestId;
    }, 60000);
    const requestBase = `${fx.sessionBase}/computer-task-requests/${requestId}`;

    expect(
      (
        await fx.f.call(`${requestBase}/model`, 'POST', {
          profileId: fx.profile.profile.id,
        })
      ).status,
    ).toBe(200);
    const preview = await fx.f.json<any>(
      await fx.f.call(
        `${requestBase}/image-consent?deviceConsentId=${encodeURIComponent(fx.consent.id)}`,
      ),
    );
    await fx.f.json(
      await fx.f.call(`${requestBase}/image-consent`, 'POST', {
        deviceConsentId: fx.consent.id,
        digest: preview.digest,
        decision: 'allow',
      }),
    );
    const taskSession = await fx.f.json<any>(
      await fx.f.call(`${requestBase}/session`, 'POST', {
        userIntent: 'create_task_session',
        deviceConsentId: fx.consent.id,
        digest: preview.digest,
      }),
    );

    let startParentTool = true;
    let childStep = 0;
    const verifiedPngFrames: {
      sha256: string;
      bytes: number;
      width: number;
      height: number;
    }[] = [];
    let sawPrematureYieldChallenge = false;
    let postActionTextObserved = false;

    fx.f.setModel((body) => {
      if (isChildVisionRequest(body)) {
        childStep++;
        if (childStep === 1) {
          return {
            tool: {
              id: 'call_eval_obs_1',
              name: 'observe_window',
              arguments: {},
            },
            usage: countUsage(140, 20),
          };
        }
        if (childStep === 2) {
          const frames = extractValidatedPngFrames(body);
          expect(frames.length).toBeGreaterThanOrEqual(1);
          verifiedPngFrames.push(frames[frames.length - 1]);
          return {
            tool: {
              id: 'call_eval_act_1',
              name: 'act_on_window',
              arguments: { action: 'click', target: 'submit_btn' },
            },
            usage: countUsage(240, 32),
          };
        }
        if (childStep === 3) {
          return {
            text: 'Pretending I verified without observing.',
            usage: countUsage(160, 18),
          };
        }
        if (childStep === 4) {
          sawPrematureYieldChallenge = body.messages.some(
            (m) =>
              m.role === 'user' &&
              typeof m.content === 'string' &&
              m.content.includes('observe_window'),
          );
          return {
            tool: {
              id: 'call_eval_obs_2',
              name: 'observe_window',
              arguments: {},
            },
            usage: countUsage(180, 20),
          };
        }
        const frames = extractValidatedPngFrames(body);
        expect(frames.length).toBeGreaterThanOrEqual(1);
        verifiedPngFrames.push(frames[frames.length - 1]);
        postActionTextObserved = body.messages.some(
          (m) =>
            m.role === 'tool' &&
            typeof m.content === 'string' &&
            m.content.includes('click:submit_btn'),
        );
        return {
          text: 'Verified click:submit_btn on screen.',
          usage: countUsage(260, 28),
        };
      }
      if (startParentTool) {
        startParentTool = false;
        return {
          tool: {
            id: 'call_eval_start_1',
            name: 'computer_task_start',
            arguments: { requestId },
          },
          usage: countUsage(120, 22),
        };
      }
      const toolMsg = [...body.messages]
        .reverse()
        .find((m) => m.role === 'tool');
      return {
        text: `Parent received summary: ${String(toolMsg?.content ?? '')}`,
        usage: countUsage(150, 24),
      };
    });

    const startRes = await fx.f.json<any>(
      await fx.f.call(`${requestBase}/start`, 'POST', {
        userIntent: 'start',
        deviceConsentId: fx.consent.id,
        digest: preview.digest,
      }),
    );
    expect(startRes.state).toBe('start_submitted');

    let pendingApproval: any;
    await waitFor(async () => {
      const runtime = await fx.f.json<any>(
        await fx.f.call(`${fx.sessionBase}/runtime`),
      );
      pendingApproval = runtime.mcp_approvals?.find(
        (item: any) =>
          item.state === 'pending' &&
          item.intent?.original_name === 'act_on_window',
      );
      return !!pendingApproval;
    }, 60000);

    expect(
      fx.readLedger().filter((entry) => entry.tool === 'act_on_window'),
    ).toHaveLength(0);
    expect(
      fx.readLedger().filter((entry) => entry.tool === 'observe_window'),
    ).toHaveLength(1);

    const inspectedArgs = await fx.f.json<any>(
      await fx.f.call(
        `${fx.sessionBase}/mcp/approvals/${pendingApproval.id}/arguments`,
      ),
    );
    expect(inspectedArgs.arguments).toEqual({
      action: 'click',
      target: 'submit_btn',
    });

    expect(
      (
        await fx.f.call(
          `${fx.sessionBase}/mcp/approvals/${pendingApproval.id}`,
          'POST',
          {
            parametersDigest: pendingApproval.parameters_digest,
            decision: 'approve',
            requestId: randomUUID(),
            allowance: 'task',
          },
        )
      ).status,
    ).toBe(200);

    let execution: any;
    await waitFor(async () => {
      const res = await fx.f.call(`${requestBase}/execution`);
      if (!res.ok) return false;
      execution = ((await res.json()) as any).execution;
      return execution?.outcome !== 'running';
    }, 60000);

    expect(execution).toMatchObject({
      requestId,
      taskSessionId: taskSession.sessionId,
      outcome: 'completed',
      verifiedAfterAction: true,
      observeCount: 2,
      actionsDispatched: 1,
      actionsDenied: 0,
    });
    expect(execution.summary).toMatchObject({
      requestId,
      state: 'completed',
      verified: true,
      actionsDispatched: 1,
      observeCount: 2,
    });

    await waitFor(async () => {
      const runtime = await fx.f.json<any>(
        await fx.f.call(`${fx.sessionBase}/runtime`),
      );
      const startInput = runtime.inputs?.find(
        (i: any) => i.request_id === `computer-task-start:${requestId}`,
      );
      return startInput?.state === 'completed';
    }, 60000);

    expect(verifiedPngFrames).toHaveLength(2);
    expect(verifiedPngFrames[0].sha256).toBe(verifiedPngFrames[1].sha256);
    expect(sawPrematureYieldChallenge).toBe(true);
    expect(postActionTextObserved).toBe(true);
    expect(
      fx.readLedger().filter((entry) => entry.tool === 'act_on_window'),
    ).toHaveLength(1);
    expect(
      fx.readLedger().filter((entry) => entry.tool === 'observe_window'),
    ).toHaveLength(2);

    const parentFinalReq = [...fx.f.requests]
      .reverse()
      .find((req) => !isChildVisionRequest(req));
    const startToolMsg = [...(parentFinalReq?.messages ?? [])]
      .reverse()
      .find(
        (m) =>
          m.role === 'tool' &&
          (m as { tool_call_id?: string }).tool_call_id === 'call_eval_start_1',
      );
    expect(startToolMsg).toBeDefined();
    expect(JSON.parse(String(startToolMsg?.content ?? '{}'))).toMatchObject({
      requestId,
      state: 'completed',
      verified: true,
      actionsDispatched: 1,
      observeCount: 2,
    });

    const forbidden = [
      'iVBORw0KGgo',
      fx.secretApiKey,
      fx.f.credentials.password,
    ];
    for (const needle of forbidden) {
      expect(JSON.stringify(parentFinalReq)).not.toContain(needle);
      expect(JSON.stringify(execution)).not.toContain(needle);
    }

    const nativeDbPath = path.join(
      fx.f.root,
      'data/db/durable-sessions',
      `${fx.session}.sqlite`,
    );
    const messagesDbPath = path.join(fx.f.root, 'data/db/messages.db');
    for (const basePath of [nativeDbPath, messagesDbPath]) {
      for (const suffix of ['', '-wal', '-shm']) {
        assertNoForbiddenStringsInFile(basePath + suffix, forbidden);
      }
    }

    const db = new DatabaseSync(messagesDbPath, { readOnly: true });
    expect(
      db
        .prepare(
          'SELECT state,conversation_id FROM product_session_runtimes WHERE session_id=?',
        )
        .get(taskSession.sessionId),
    ).toEqual({ state: 'blocked', conversation_id: null });
    expect(
      db.prepare('SELECT count(*) AS n FROM computer_task_allowances').get(),
    ).toEqual({ n: 0 });
    db.close();

    recordEvalTelemetry({
      modelRequests: fx.f.requests.length,
      tokens: tokenTotals,
      estimatedCostUsd: 0,
      costSource: 'synthetic-fixture',
      artifacts: [
        {
          name: 'vision-png-input-frame',
          kind: 'png-sha256',
          sha256: verifiedPngFrames[0].sha256,
          bytes: verifiedPngFrames[0].bytes,
        },
        {
          name: 'vision-execution-summary',
          kind: 'redacted-attestation',
          sha256: sha256Hex(
            JSON.stringify({
              outcome: execution.outcome,
              verifiedAfterAction: execution.verifiedAfterAction,
              observeCount: execution.observeCount,
              actionsDispatched: execution.actionsDispatched,
              pngFrameCount: verifiedPngFrames.length,
            }),
          ),
        },
      ],
    });

    if (process.env.OPENDOT_EVAL_TELEMETRY_FILE) {
      const telemetryText = fs.readFileSync(
        process.env.OPENDOT_EVAL_TELEMETRY_FILE,
        'utf8',
      );
      for (const needle of forbidden) {
        expect(telemetryText).not.toContain(needle);
      }
    }
  } finally {
    await fx.dispose();
  }
}, 180000);

test('ScreenLease contention, epoch bump, revocation, Stop, and lost-ACK uncertainty fence without replaying dispatched effects', async () => {
  const fx = await createVisionEvalFixture();
  try {
    const tokenTotals = { input: 0, output: 0, total: 0 };
    const countUsage = (input: number, output: number) => {
      tokenTotals.input += input;
      tokenTotals.output += output;
      tokenTotals.total += input + output;
      return { input, output };
    };

    const dotB = await fx.f.json<{ profile: { id: string } }>(
      await fx.f.call('/api/agent-profiles', 'POST', {
        name: 'vision-lease-dot-b',
        identity_prompt: 'second dot for screen lease contention',
        model_config_id: fx.providerId,
      }),
    );
    const dotBId = dotB.profile.id;
    const workspaceBRes = await fx.f.json<{ jid: string }>(
      await fx.f.call('/api/groups', 'POST', {
        name: 'vision-lease-workspace-b',
        agent_profile_id: dotBId,
        execution_mode: 'host',
      }),
    );
    const workspaceB = workspaceBRes.jid;
    const sessionBBase = `/api/groups/${encodeURIComponent(workspaceB)}/sessions`;
    const sessionB = (
      await fx.f.json<{ session: { id: string } }>(
        await fx.f.call(sessionBBase, 'POST', {
          name: 'vision-lease-session-b',
          runtime: 'node-durable',
        }),
      )
    ).session.id;

    // Transition both pi-durable sessions from 'provisioning' to 'ready' via real message turns.
    fx.f.setModel(() => ({
      text: 'SESSION_READY_FOR_LEASE',
      usage: countUsage(50, 12),
    }));
    for (const [chatJid, agentId, base] of [
      [fx.jid, fx.session, fx.sessionBase],
      [workspaceB, sessionB, `${sessionBBase}/${sessionB}`],
    ] as const) {
      const reqId = randomUUID();
      expect(
        (
          await fx.f.call('/api/messages', 'POST', {
            chatJid,
            agentId,
            requestId: reqId,
            content: 'Initialize durable session for screen lease',
            followUpBehavior: 'queue',
          })
        ).status,
      ).toBe(200);
      await waitFor(async () => {
        const res = await fx.f.call(`${base}/runtime`);
        if (!res.ok) return false;
        const body = (await res.json()) as any;
        return (
          body.runtime?.state === 'ready' &&
          body.inputs?.some(
            (i: any) => i.request_id === reqId && i.state === 'completed',
          )
        );
      }, 60000);
    }

    const leaseUrl = (jid: string, sessionId: string, suffix: string) =>
      `/api/groups/${encodeURIComponent(jid)}/sessions/${sessionId}/computer${suffix}`;

    // Wait until session B also sees the online computer resource.
    await waitFor(async () => {
      const res = await fx.f.call(leaseUrl(workspaceB, sessionB, ''));
      if (!res.ok) return false;
      const body = (await res.json()) as any;
      return body.computer?.resource?.id === fx.device.id;
    });

    // URL query tokens are rejected.
    const urlTokenRes = await fx.f.call(
      leaseUrl(fx.jid, fx.session, '/screen-lease/control?token=leak'),
      'POST',
      {},
    );
    expect(urlTokenRes.status).toBe(400);

    // Dot A acquires exclusive control at epoch 1.
    const acquireARes = await fx.f.call(
      leaseUrl(fx.jid, fx.session, '/screen-lease/control'),
      'POST',
      { ttlSeconds: 60 },
    );
    expect(acquireARes.status).toBe(201);
    expect(acquireARes.headers.get('cache-control')).toBe('private, no-store');
    const acquireA = (await acquireARes.json()) as any;
    const tokenA: string = acquireA.lease.token;
    expect(acquireA.lease.fencingEpoch).toBe(1);
    expect(acquireA.lease.dotId).toBe(fx.dotId);

    const projARes = await fx.f.call(leaseUrl(fx.jid, fx.session, ''));
    expect(projARes.status).toBe(200);
    const projAText = await projARes.text();
    expect(projAText).not.toContain(tokenA);
    expect(JSON.parse(projAText).screenLease).toMatchObject({
      resourceId: fx.device.id,
      fencingEpoch: 1,
      control: {
        state: 'active',
        heldBySession: true,
        holderSessionId: fx.session,
        holderDotId: fx.dotId,
      },
    });

    // Dot B contention without preempt is rejected (409) without leaking tokenA.
    const contendBRes = await fx.f.call(
      leaseUrl(workspaceB, sessionB, '/screen-lease/control'),
      'POST',
      {},
    );
    expect(contendBRes.status).toBe(409);
    expect(await contendBRes.text()).not.toContain(tokenA);

    // Dot B preempts -> epoch bumps to 2 and Dot A's token/epoch are fenced.
    const preemptBRes = await fx.f.call(
      leaseUrl(workspaceB, sessionB, '/screen-lease/control'),
      'POST',
      { preempt: true, ttlSeconds: 60 },
    );
    expect(preemptBRes.status).toBe(201);
    const preemptB = (await preemptBRes.json()) as any;
    const tokenB: string = preemptB.lease.token;
    expect(tokenB).not.toBe(tokenA);
    expect(preemptB.lease.fencingEpoch).toBe(2);
    expect(preemptB.lease.dotId).toBe(dotBId);

    // Need authenticated cookie for raw fetch calls: reuse fx.f.call by logging in or reading cookie via Set-Cookie.
    const loginRes = await fetch(fx.f.origin + '/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        username: fx.f.credentials.username,
        password: fx.f.credentials.password,
      }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get('set-cookie')!.split(';')[0];

    const postLease = (url: string, body: unknown, leaseToken?: string) =>
      fetch(fx.f.origin + url, {
        method: 'POST',
        headers: {
          cookie,
          'content-type': 'application/json',
          'Idempotency-Key': randomUUID(),
          ...(leaseToken ? { 'X-Screen-Lease-Token': leaseToken } : {}),
        },
        body: JSON.stringify(body),
      });

    const staleARes = await postLease(
      leaseUrl(fx.jid, fx.session, '/screen-lease/control/commands'),
      {
        leaseId: acquireA.lease.leaseId,
        fencingEpoch: 1,
        requestId: randomUUID(),
        action: { kind: 'click', x: 10, y: 20 },
      },
      tokenA,
    );
    expect([403, 409]).toContain(staleARes.status);
    const staleAText = await staleARes.text();
    expect(staleAText).not.toContain(tokenA);
    expect(staleAText).not.toContain(tokenB);

    // Dispatched command + lost ACK -> uncertain + epoch 3 + no replay across epoch 4.
    const lostAckReqId = randomUUID();
    const dispatchRes = await postLease(
      leaseUrl(workspaceB, sessionB, '/screen-lease/control/commands'),
      {
        leaseId: preemptB.lease.leaseId,
        fencingEpoch: 2,
        requestId: lostAckReqId,
        action: { kind: 'type', text: 'eval-no-replay-lost-ack' },
      },
      tokenB,
    );
    expect(dispatchRes.status).toBe(202);
    const dispatchBody = (await dispatchRes.json()) as any;
    expect(dispatchBody.receipt.state).toBe('dispatched');

    const lostAckRes = await postLease(
      leaseUrl(
        workspaceB,
        sessionB,
        `/screen-lease/control/commands/${dispatchBody.receipt.commandId}/ack`,
      ),
      {
        leaseId: preemptB.lease.leaseId,
        fencingEpoch: 2,
        outcome: 'lost_ack',
      },
      tokenB,
    );
    expect(lostAckRes.status).toBe(200);
    const lostAckBody = (await lostAckRes.json()) as any;
    expect(lostAckBody.fenced).toBe(true);
    expect(lostAckBody.receipt.state).toBe('uncertain');
    expect(lostAckBody.fencingEpoch).toBe(3);

    const reacquireBRes = await fx.f.call(
      leaseUrl(workspaceB, sessionB, '/screen-lease/control'),
      'POST',
      {},
    );
    expect(reacquireBRes.status).toBe(201);
    const reacquireB = (await reacquireBRes.json()) as any;
    const tokenB2: string = reacquireB.lease.token;
    expect(reacquireB.lease.fencingEpoch).toBe(4);

    const replayLostAckRes = await postLease(
      leaseUrl(workspaceB, sessionB, '/screen-lease/control/commands'),
      {
        leaseId: reacquireB.lease.leaseId,
        fencingEpoch: 4,
        requestId: lostAckReqId,
        action: { kind: 'type', text: 'eval-no-replay-lost-ack' },
      },
      tokenB2,
    );
    expect(replayLostAckRes.status).toBe(409);
    expect(((await replayLostAckRes.json()) as any).code).toBe(
      'COMMAND_UNCERTAIN_NO_REPLAY',
    );

    // Explicit revoke bumps epoch to 5 without stopping session B.
    const revokeRes = await fx.f.call(
      leaseUrl(workspaceB, sessionB, '/screen-lease/control/revoke'),
      'POST',
      { reason: 'owner_revoked' },
    );
    expect(revokeRes.status).toBe(200);
    const revokedBody = (await revokeRes.json()) as any;
    expect(revokedBody.fenced).toBe(true);
    expect(revokedBody.state).toBe('revoked');
    expect(revokedBody.fencingEpoch).toBe(5);

    const afterRevokeCmdRes = await postLease(
      leaseUrl(workspaceB, sessionB, '/screen-lease/control/commands'),
      {
        leaseId: reacquireB.lease.leaseId,
        fencingEpoch: 4,
        requestId: randomUUID(),
        action: { kind: 'click', x: 5, y: 5 },
      },
      tokenB2,
    );
    expect([403, 409]).toContain(afterRevokeCmdRes.status);

    // View lease on session A cannot issue control commands.
    const viewRes = await fx.f.call(
      leaseUrl(fx.jid, fx.session, '/screen-lease/view'),
      'POST',
      { ttlSeconds: 120 },
    );
    expect(viewRes.status).toBe(201);
    const viewBody = (await viewRes.json()) as any;
    const viewToken: string = viewBody.lease.token;
    const viewAsCtrlRes = await postLease(
      leaseUrl(fx.jid, fx.session, '/screen-lease/control/commands'),
      {
        leaseId: viewBody.lease.leaseId,
        fencingEpoch: viewBody.summary.fencingEpoch,
        requestId: randomUUID(),
        action: { kind: 'key', key: 'Enter' },
      },
      viewToken,
    );
    expect(viewAsCtrlRes.status).toBe(403);
    expect(((await viewAsCtrlRes.json()) as any).code).toBe(
      'VIEW_ONLY_NOT_AUTHORIZED',
    );

    // Stop (POST .../abort) while session B holds an active turn, control lease (epoch 6), and dispatched command.
    const acquireB3Res = await fx.f.call(
      leaseUrl(workspaceB, sessionB, '/screen-lease/control'),
      'POST',
      {},
    );
    expect(acquireB3Res.status).toBe(201);
    const acquireB3 = (await acquireB3Res.json()) as any;
    const tokenB3: string = acquireB3.lease.token;
    expect(acquireB3.lease.fencingEpoch).toBe(6);

    fx.f.setModel(() => ({ hold: true }));
    const msgBRes = await fx.f.call('/api/messages', 'POST', {
      chatJid: workspaceB,
      agentId: sessionB,
      requestId: randomUUID(),
      content: 'Hold turn for Stop screen lease fence',
      followUpBehavior: 'queue',
    });
    expect(msgBRes.status).toBe(200);
    await waitFor(() => fx.f.held.size === 1, 30000);

    const stopCmdReqId = randomUUID();
    const dispatchBeforeStopRes = await postLease(
      leaseUrl(workspaceB, sessionB, '/screen-lease/control/commands'),
      {
        leaseId: acquireB3.lease.leaseId,
        fencingEpoch: 6,
        requestId: stopCmdReqId,
        action: { kind: 'click', x: 77, y: 88 },
      },
      tokenB3,
    );
    expect(dispatchBeforeStopRes.status).toBe(202);

    const abortRes = await fx.f.call(
      `${sessionBBase}/${sessionB}/abort`,
      'POST',
    );
    expect(abortRes.status).toBe(200);

    const afterStopProjText = await (
      await fx.f.call(leaseUrl(workspaceB, sessionB, ''))
    ).text();
    for (const secretToken of [tokenA, tokenB, tokenB2, tokenB3, viewToken]) {
      expect(afterStopProjText).not.toContain(secretToken);
    }
    expect(JSON.parse(afterStopProjText).screenLease).toMatchObject({
      fencingEpoch: 7,
      control: {
        state: 'uncertain',
        heldBySession: false,
        holderSessionId: null,
        fenceReason: 'abort',
      },
    });

    // Re-acquiring after Stop bumps epoch to 8 and rejects replay of stopCmdReqId.
    const acquireB4Res = await fx.f.call(
      leaseUrl(workspaceB, sessionB, '/screen-lease/control'),
      'POST',
      {},
    );
    expect(acquireB4Res.status).toBe(201);
    const acquireB4 = (await acquireB4Res.json()) as any;
    const tokenB4: string = acquireB4.lease.token;
    expect(acquireB4.lease.fencingEpoch).toBe(8);

    const replayAfterStopRes = await postLease(
      leaseUrl(workspaceB, sessionB, '/screen-lease/control/commands'),
      {
        leaseId: acquireB4.lease.leaseId,
        fencingEpoch: 8,
        requestId: stopCmdReqId,
        action: { kind: 'click', x: 77, y: 88 },
      },
      tokenB4,
    );
    expect(replayAfterStopRes.status).toBe(409);
    expect(((await replayAfterStopRes.json()) as any).code).toBe(
      'COMMAND_UNCERTAIN_NO_REPLAY',
    );

    const closeViewRes = await postLease(
      leaseUrl(fx.jid, fx.session, '/screen-lease/view/close'),
      { leaseId: viewBody.lease.leaseId },
      viewToken,
    );
    expect(closeViewRes.status).toBe(200);

    // Revoking the paired device fences active control (epoch 9) and blocks new leases.
    const latestDevices = (
      await fx.f.json<any>(await fx.f.call('/api/device-nodes'))
    ).devices;
    const currentDevice = latestDevices.find((d: any) => d.id === fx.device.id);
    const revokeDeviceRes = await fx.f.call(
      `/api/device-nodes/${fx.device.id}/revoke`,
      'POST',
      {
        confirmed: true,
        expected_revision: currentDevice.revision,
      },
    );
    expect(revokeDeviceRes.status).toBe(200);
    expect(((await revokeDeviceRes.json()) as any).device.state).toBe(
      'revoked',
    );

    const afterDeviceRevokeAcquire = await fx.f.call(
      leaseUrl(workspaceB, sessionB, '/screen-lease/control'),
      'POST',
      {},
    );
    expect([404, 409]).toContain(afterDeviceRevokeAcquire.status);

    const messagesDbPath = path.join(fx.f.root, 'data/db/messages.db');
    const db = new DatabaseSync(messagesDbPath, { readOnly: true });
    const lostAckRows = db
      .prepare(
        'SELECT state, outcome_reason FROM computer_screen_command_receipts WHERE request_id=?',
      )
      .all(lostAckReqId) as Array<{ state: string; outcome_reason: string }>;
    const stopCmdRows = db
      .prepare(
        'SELECT state, outcome_reason FROM computer_screen_command_receipts WHERE request_id=?',
      )
      .all(stopCmdReqId) as Array<{ state: string; outcome_reason: string }>;
    const resourceRow = db
      .prepare(
        'SELECT fencing_epoch, control_state, control_token_hash FROM computer_screen_resources WHERE resource_id=?',
      )
      .get(fx.device.id) as {
      fencing_epoch: number;
      control_state: string;
      control_token_hash: string | null;
    };
    db.close();

    expect(lostAckRows).toHaveLength(1);
    expect(lostAckRows[0].state).toBe('uncertain');
    expect(stopCmdRows).toHaveLength(1);
    expect(stopCmdRows[0]).toEqual({
      state: 'uncertain',
      outcome_reason: 'abort',
    });
    expect(resourceRow.fencing_epoch).toBe(9);
    expect(resourceRow.control_state).toBe('revoked');
    expect(resourceRow.control_token_hash).toBeNull();

    const forbidden = [
      tokenA,
      tokenB,
      tokenB2,
      tokenB3,
      tokenB4,
      viewToken,
      fx.secretApiKey,
      fx.f.credentials.password,
    ];
    for (const suffix of ['', '-wal', '-shm']) {
      assertNoForbiddenStringsInFile(messagesDbPath + suffix, forbidden);
    }

    recordEvalTelemetry({
      modelRequests: fx.f.requests.length,
      tokens: tokenTotals,
      estimatedCostUsd: 0,
      costSource: 'synthetic-fixture',
      artifacts: [
        {
          name: 'screen-lease-fencing-attestation',
          kind: 'redacted-attestation',
          sha256: sha256Hex(
            JSON.stringify({
              finalEpoch: resourceRow.fencing_epoch,
              finalControlState: resourceRow.control_state,
              lostAckState: lostAckRows[0].state,
              stopCmdState: stopCmdRows[0].state,
              noReplayCode: 'COMMAND_UNCERTAIN_NO_REPLAY',
            }),
          ),
        },
      ],
    });

    if (process.env.OPENDOT_EVAL_TELEMETRY_FILE) {
      const telemetryText = fs.readFileSync(
        process.env.OPENDOT_EVAL_TELEMETRY_FILE,
        'utf8',
      );
      for (const needle of forbidden) {
        expect(telemetryText).not.toContain(needle);
      }
    }
  } finally {
    await fx.dispose();
  }
}, 180000);
