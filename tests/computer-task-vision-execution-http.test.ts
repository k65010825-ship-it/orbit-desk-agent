// Real isolated Product HTTP, SQLite, loopback synthetic vision model,
// and paired local fixture device node for ComputerTask E2 execution.
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, test } from 'vitest';
import {
  botHandoffHttpFixture,
  type ModelBody,
  waitFor,
} from './helpers/bot-handoff-http-fixture.js';

type LedgerEntry = {
  tool: 'observe_window' | 'act_on_window';
  args?: Record<string, unknown>;
  state: { step: number; status: string };
  at: number;
};

async function createVisionFixture(extraEnv: Record<string, string> = {}) {
  const f = await botHandoffHttpFixture(undefined, {
    COLLABORATION_THREADS_V1: 'true',
    MINICLAW_COMPUTER_TASK_REQUESTS: 'true',
    MINICLAW_PI_MCP: 'true',
    MINICLAW_DEVICE_NODES: 'true',
    ...extraEnv,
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
      name: 'vision-exec-fixture',
      identity_prompt: 'vision fixture',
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
        name: 'synthetic-vision-computer',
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
        name: 'vision-exec-parent',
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

  const createAndApproveTask = async (
    goal: string,
    selectedProfileId = profile.profile.id as string,
  ) => {
    let created = true;
    f.setModel(() => {
      if (created) {
        created = false;
        return { tool: { name: 'computer_task', arguments: { goal } } };
      }
      return { text: 'Request created.' };
    });
    const reqId = randomUUID();
    expect(
      (
        await f.call('/api/messages', 'POST', {
          chatJid: jid,
          agentId: session,
          requestId: reqId,
          content: goal,
          followUpBehavior: 'queue',
        })
      ).status,
    ).toBe(200);
    let requestId = '';
    await waitFor(async () => {
      const r = await f.call(`${sessionBase}/computer-task-requests`);
      if (!r.ok) return false;
      requestId = ((await r.json()) as any).requests.find(
        (entry: any) => entry.goal === goal,
      )?.id;
      return !!requestId;
    }, 60000);
    const requestBase = `${sessionBase}/computer-task-requests/${requestId}`;
    expect(
      (
        await f.call(`${requestBase}/model`, 'POST', {
          profileId: selectedProfileId,
        })
      ).status,
    ).toBe(200);
    const preview = await f.json<any>(
      await f.call(
        `${requestBase}/image-consent?deviceConsentId=${encodeURIComponent(consent.id)}`,
      ),
    );
    await f.json(
      await f.call(`${requestBase}/image-consent`, 'POST', {
        deviceConsentId: consent.id,
        digest: preview.digest,
        decision: 'allow',
      }),
    );
    const taskSession = await f.json<any>(
      await f.call(`${requestBase}/session`, 'POST', {
        userIntent: 'create_task_session',
        deviceConsentId: consent.id,
        digest: preview.digest,
      }),
    );
    return { requestId, requestBase, preview, taskSession };
  };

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
    owner,
    providerId,
    profile,
    device,
    serverId,
    consent,
    session,
    sessionBase,
    readLedger,
    spawnDeviceNode,
    stopDeviceNode,
    createAndApproveTask,
    dispose,
    getNodeLog: () => nodeLog,
  };
}

function isChildVisionRequest(body: ModelBody) {
  return body.tools?.some((entry) => entry.function.name === 'observe_window');
}

function requestHasPngImagePart(body: ModelBody) {
  return body.messages.some((message) => {
    if (!Array.isArray(message.content)) return false;
    return message.content.some(
      (part: any) =>
        part?.type === 'image_url' &&
        typeof part?.image_url?.url === 'string' &&
        part.image_url.url.startsWith('data:image/png;base64,iVBORw0KGgo'),
    );
  });
}

describe('ComputerTask E2 vision execution and verification', () => {
  test('executes vision observe -> exact-call approval -> act -> independent post-action observe -> verified parent summary', async () => {
    const fx = await createVisionFixture();
    try {
      const { requestId, requestBase, preview, taskSession } =
        await fx.createAndApproveTask('Click submit button and verify');
      let startParentTool = true;
      let childStep = 0;
      let capturedChildImageRequests = 0;
      let sawPrematureYieldChallenge = false;
      let postActionTextObserved = false;

      fx.f.setModel((body) => {
        if (isChildVisionRequest(body)) {
          childStep++;
          if (childStep === 1) {
            return {
              tool: {
                id: 'call_obs_1',
                name: 'observe_window',
                arguments: {},
              },
            };
          }
          if (childStep === 2) {
            if (requestHasPngImagePart(body)) capturedChildImageRequests++;
            return {
              tool: {
                id: 'call_act_1',
                name: 'act_on_window',
                arguments: { action: 'click', target: 'submit_btn' },
              },
            };
          }
          if (childStep === 3) {
            // Try to yield prose prematurely without post-action observe_window.
            return { text: 'Pretending I verified without observing.' };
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
                id: 'call_obs_2',
                name: 'observe_window',
                arguments: {},
              },
            };
          }
          if (requestHasPngImagePart(body)) capturedChildImageRequests++;
          postActionTextObserved = body.messages.some(
            (m) =>
              m.role === 'tool' &&
              typeof m.content === 'string' &&
              m.content.includes('click:submit_btn'),
          );
          return { text: 'Verified click:submit_btn on screen.' };
        }
        if (startParentTool) {
          startParentTool = false;
          return {
            tool: {
              id: 'call_start_1',
              name: 'computer_task_start',
              arguments: { requestId },
            },
          };
        }
        const toolMsg = [...body.messages]
          .reverse()
          .find((m) => m.role === 'tool');
        return {
          text: `Parent received summary: ${String(toolMsg?.content ?? '')}`,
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

      // Wait for act_on_window exact-call approval to become pending.
      let pendingApproval: any;
      try {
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
        }, 25000);
      } catch (err) {
        const execRes = await fx.f.call(`${requestBase}/execution`);
        const runtimeRes = await fx.f.json<any>(
          await fx.f.call(`${fx.sessionBase}/runtime`),
        );
        throw new Error(
          `Timed out waiting for pendingApproval. execution=${execRes.status}:${await execRes.text()} toolMsgs=${JSON.stringify(fx.f.requests.flatMap((r) => r.messages.filter((m) => m.role === 'tool')))} ledger=${JSON.stringify(fx.readLedger())}`,
        );
      }

      // Before owner approves, act_on_window MUST NOT have touched the device.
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

      // Approve exact act_on_window call (even passing allowance must NOT bypass).
      const approveRes = await fx.f.call(
        `${fx.sessionBase}/mcp/approvals/${pendingApproval.id}`,
        'POST',
        {
          parametersDigest: pendingApproval.parameters_digest,
          decision: 'approve',
          requestId: randomUUID(),
          allowance: 'task',
        },
      );
      expect(approveRes.status).toBe(200);

      // Wait for ComputerTask execution to complete and settle.
      let execution: any;
      await waitFor(async () => {
        const res = await fx.f.call(`${requestBase}/execution`);
        if (!res.ok) return false;
        const body = await res.json();
        execution = (body as any).execution;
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

      // Wait for parent input to finish receiving the structured summary.
      await waitFor(async () => {
        const runtime = await fx.f.json<any>(
          await fx.f.call(`${fx.sessionBase}/runtime`),
        );
        const startInput = runtime.inputs?.find(
          (i: any) => i.request_id === `computer-task-start:${requestId}`,
        );
        return startInput?.state === 'completed';
      }, 60000);

      expect(capturedChildImageRequests).toBe(2);
      expect(sawPrematureYieldChallenge).toBe(true);
      expect(postActionTextObserved).toBe(true);
      expect(
        fx.readLedger().filter((entry) => entry.tool === 'act_on_window'),
      ).toHaveLength(1);
      expect(
        fx.readLedger().filter((entry) => entry.tool === 'observe_window'),
      ).toHaveLength(2);

      // Confirm parent Dot actually received the structured summary from tool result.
      const parentFinalReq = [...fx.f.requests]
        .reverse()
        .find((req) => !isChildVisionRequest(req));
      const startToolMsg = [...(parentFinalReq?.messages ?? [])]
        .reverse()
        .find((m) => m.role === 'tool' && m.tool_call_id === 'call_start_1');
      expect(startToolMsg).toBeDefined();
      expect(JSON.parse(String(startToolMsg?.content ?? '{}'))).toMatchObject({
        requestId,
        state: 'completed',
        verified: true,
        actionsDispatched: 1,
        observeCount: 2,
      });
      expect(JSON.stringify(parentFinalReq)).not.toContain('iVBORw0KGgo');
      expect(JSON.stringify(execution)).not.toContain('iVBORw0KGgo');

      // Confirm no raw screenshot bytes leaked into persisted durable sqlite or WAL.
      const nativeDbPath = path.join(
        fx.f.root,
        'data/db/durable-sessions',
        `${fx.session}.sqlite`,
      );
      expect(
        fs.readFileSync(nativeDbPath).includes(Buffer.from('iVBORw0KGgo')),
      ).toBe(false);
      for (const suffix of ['-wal', '-shm']) {
        if (fs.existsSync(nativeDbPath + suffix)) {
          expect(
            fs
              .readFileSync(nativeDbPath + suffix)
              .includes(Buffer.from('iVBORw0KGgo')),
          ).toBe(false);
        }
      }

      // Isolated task session runtime remains blocked (never used directly).
      const db = new DatabaseSync(path.join(fx.f.root, 'data/db/messages.db'), {
        readOnly: true,
      });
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
    } finally {
      await fx.dispose();
    }
  }, 120000);

  test('fails with needs_configuration without switching to a decoy provider when frozen connection changes', async () => {
    const fx = await createVisionFixture();
    const decoyRequests: unknown[] = [];
    const decoyServer = createServer(async (req, res) => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      decoyRequests.push(raw);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: [DONE]\n\n');
    });
    decoyServer.listen(0, '127.0.0.1');
    await once(decoyServer, 'listening');
    try {
      const decoyPort = (decoyServer.address() as any).port;
      // Create a decoy vision provider before binding the ComputerTask model.
      const decoyRes = await fx.f.json<any>(
        await fx.f.call('/api/config/claude/providers', 'POST', {
          name: 'Decoy Vision',
          type: 'third_party',
          anthropicBaseUrl: `http://127.0.0.1:${decoyPort}/v1`,
          anthropicApiKey: 'sk-decoy-key-123456',
          anthropicModel: 'decoy-vision-model',
          customEnv: {
            MINICLAW_MODEL_API: 'openai-completions',
            MINICLAW_MODEL_VISION_INPUT: 'true',
          },
        }),
      );
      expect(decoyRes.id).toBeTruthy();

      const { requestId, requestBase, preview } = await fx.createAndApproveTask(
        'Verify connection freeze',
      );

      let startParent = true;
      let holdAfterObserve = false;
      fx.f.setModel((body) => {
        if (isChildVisionRequest(body)) {
          if (!holdAfterObserve) {
            holdAfterObserve = true;
            return {
              tool: {
                id: 'call_obs_cfg',
                name: 'observe_window',
                arguments: {},
              },
            };
          }
          return { text: 'Should not reach second model dispatch.' };
        }
        if (startParent) {
          startParent = false;
          return {
            tool: {
              id: 'call_start_cfg',
              name: 'computer_task_start',
              arguments: { requestId },
            },
          };
        }
        return { text: 'Parent settled.' };
      });

      // Wait until observe_window completes, or pause on approval? Even simpler:
      // Use a second tool call waiting for owner approval so we mutate the provider
      // deterministically BEFORE the next model dispatch!
      let childTurn = 0;
      fx.f.setModel((body) => {
        if (isChildVisionRequest(body)) {
          childTurn++;
          if (childTurn === 1) {
            return {
              tool: {
                id: 'call_obs_cfg_1',
                name: 'observe_window',
                arguments: {},
              },
            };
          }
          if (childTurn === 2) {
            return {
              tool: {
                id: 'call_act_cfg_1',
                name: 'act_on_window',
                arguments: { action: 'click', target: 'btn' },
              },
            };
          }
          return { text: 'Unexpected post-mutation model call.' };
        }
        if (startParent) {
          startParent = false;
          return {
            tool: {
              id: 'call_start_cfg',
              name: 'computer_task_start',
              arguments: { requestId },
            },
          };
        }
        return { text: 'Parent handled config change.' };
      });

      await fx.f.json(
        await fx.f.call(`${requestBase}/start`, 'POST', {
          userIntent: 'start',
          deviceConsentId: fx.consent.id,
          digest: preview.digest,
        }),
      );

      let pendingAct: any;
      await waitFor(async () => {
        const runtime = await fx.f.json<any>(
          await fx.f.call(`${fx.sessionBase}/runtime`),
        );
        pendingAct = runtime.mcp_approvals?.find(
          (item: any) =>
            item.state === 'pending' &&
            item.intent?.original_name === 'act_on_window',
        );
        return !!pendingAct;
      }, 60000);

      // Mutate the frozen provider's configuration/vision flag mid-task.
      await fx.f.json(
        await fx.f.call(
          `/api/config/claude/providers/${fx.providerId}`,
          'PATCH',
          {
            customEnv: {
              MINICLAW_MODEL_API: 'openai-completions',
              MINICLAW_MODEL_VISION_INPUT: 'false',
            },
          },
        ),
      );

      let execution: any;
      await waitFor(async () => {
        const res = await fx.f.call(`${requestBase}/execution`);
        if (!res.ok) return false;
        execution = ((await res.json()) as any).execution;
        return execution?.outcome !== 'running';
      }, 60000);

      expect(execution.outcome).toBe('needs_configuration');
      expect(execution.summary?.verified).toBe(false);
      expect(decoyRequests).toHaveLength(0);
      expect(
        fx.readLedger().filter((entry) => entry.tool === 'act_on_window'),
      ).toHaveLength(0);
    } finally {
      await new Promise<void>((resolve) => decoyServer.close(() => resolve()));
      await fx.dispose();
    }
  }, 120000);

  test('fences pending execution on device disconnect and enforces budget when post-action observe is omitted', async () => {
    const fx = await createVisionFixture({
      MINICLAW_COMPUTER_TASK_MAX_MODEL_REQUESTS: '3',
    });
    try {
      // Part A: Budget exhaustion without post-action observe_window never trusts prose.
      const taskA = await fx.createAndApproveTask('Omit post-action observe');
      let startA = true;
      let childTurnA = 0;
      fx.f.setModel((body) => {
        if (isChildVisionRequest(body)) {
          childTurnA++;
          if (childTurnA === 1) {
            return {
              tool: {
                id: 'call_obs_a1',
                name: 'observe_window',
                arguments: {},
              },
            };
          }
          if (childTurnA === 2) {
            return {
              tool: {
                id: 'call_act_a1',
                name: 'act_on_window',
                arguments: { action: 'click', target: 'ok' },
              },
            };
          }
          // Refuses to call observe_window even after onYield continuation prompt.
          return { text: 'I clicked ok, all done!' };
        }
        if (startA) {
          startA = false;
          return {
            tool: {
              id: 'call_start_a',
              name: 'computer_task_start',
              arguments: { requestId: taskA.requestId },
            },
          };
        }
        return { text: 'Task A failed verification as expected.' };
      });

      await fx.f.json(
        await fx.f.call(`${taskA.requestBase}/start`, 'POST', {
          userIntent: 'start',
          deviceConsentId: fx.consent.id,
          digest: taskA.preview.digest,
        }),
      );
      let pendingA: any;
      await waitFor(async () => {
        const runtime = await fx.f.json<any>(
          await fx.f.call(`${fx.sessionBase}/runtime`),
        );
        pendingA = runtime.mcp_approvals?.find(
          (item: any) =>
            item.state === 'pending' &&
            item.intent?.original_name === 'act_on_window',
        );
        return !!pendingA;
      }, 60000);
      await fx.f.json(
        await fx.f.call(
          `${fx.sessionBase}/mcp/approvals/${pendingA.id}`,
          'POST',
          {
            parametersDigest: pendingA.parameters_digest,
            decision: 'approve',
            requestId: randomUUID(),
          },
        ),
      );
      let execA: any;
      await waitFor(async () => {
        const res = await fx.f.call(`${taskA.requestBase}/execution`);
        if (!res.ok) return false;
        execA = ((await res.json()) as any).execution;
        return execA?.outcome !== 'running';
      }, 60000);
      expect(['budget_exhausted', 'failed']).toContain(execA.outcome);
      expect(execA.verifiedAfterAction).toBe(false);
      expect(execA.summary?.verified).toBe(false);
      await waitFor(async () => {
        const runtime = await fx.f.json<any>(
          await fx.f.call(`${fx.sessionBase}/runtime`),
        );
        return (
          runtime.inputs?.find(
            (i: any) =>
              i.request_id === `computer-task-start:${taskA.requestId}`,
          )?.state === 'completed'
        );
      }, 60000);

      // Part B: Device disconnect while pending action approval cancels & fences permanently.
      const taskB = await fx.createAndApproveTask('Fence on device disconnect');
      let startB = true;
      let childTurnB = 0;
      fx.f.setModel((body) => {
        if (isChildVisionRequest(body)) {
          childTurnB++;
          if (childTurnB === 1) {
            return {
              tool: {
                id: 'call_obs_b1',
                name: 'observe_window',
                arguments: {},
              },
            };
          }
          if (childTurnB === 2) {
            return {
              tool: {
                id: 'call_act_b1',
                name: 'act_on_window',
                arguments: { action: 'click', target: 'disconnect_target' },
              },
            };
          }
          return { text: 'Unexpected' };
        }
        if (startB) {
          startB = false;
          return {
            tool: {
              id: 'call_start_b',
              name: 'computer_task_start',
              arguments: { requestId: taskB.requestId },
            },
          };
        }
        return { text: 'Task B disconnected.' };
      });
      await fx.f.json(
        await fx.f.call(`${taskB.requestBase}/start`, 'POST', {
          userIntent: 'start',
          deviceConsentId: fx.consent.id,
          digest: taskB.preview.digest,
        }),
      );
      let pendingB: any;
      await waitFor(async () => {
        const runtime = await fx.f.json<any>(
          await fx.f.call(`${fx.sessionBase}/runtime`),
        );
        pendingB = runtime.mcp_approvals?.find(
          (item: any) =>
            item.state === 'pending' &&
            item.intent?.original_name === 'act_on_window',
        );
        return !!pendingB;
      }, 60000);

      // Disconnect the paired device-node cleanly (sends ready: false).
      await fx.stopDeviceNode();

      let execB: any;
      await waitFor(async () => {
        const res = await fx.f.call(`${taskB.requestBase}/execution`);
        if (!res.ok) return false;
        execB = ((await res.json()) as any).execution;
        return execB?.outcome !== 'running';
      }, 60000);
      expect(execB.outcome).toBe('device_disconnected');
      expect(execB.summary?.verified).toBe(false);

      // Reconnecting the device node must NOT auto-resume the fenced task.
      await fx.spawnDeviceNode(false);
      await waitFor(async () => {
        const d = (await fx.f.json<any>(await fx.f.call('/api/device-nodes')))
          .devices[0];
        return d?.online === true;
      }, 60000);
      const afterReconnect = await fx.f.json<any>(
        await fx.f.call(`${taskB.requestBase}/execution`),
      );
      expect(afterReconnect.execution.outcome).toBe('device_disconnected');
      expect(
        fx
          .readLedger()
          .filter(
            (entry) =>
              entry.tool === 'act_on_window' &&
              entry.args?.target === 'disconnect_target',
          ),
      ).toHaveLength(0);
    } finally {
      await fx.dispose();
    }
  }, 120000);

  test('does not replay dispatched act_on_window across SIGKILL restart and keeps parent session healthy', async () => {
    const fx = await createVisionFixture();
    try {
      const { requestId, requestBase, preview } = await fx.createAndApproveTask(
        'Crash after action dispatch',
      );
      let startParent = true;
      let childTurn = 0;
      fx.f.setModel((body) => {
        if (isChildVisionRequest(body)) {
          childTurn++;
          if (childTurn === 1) {
            return {
              tool: {
                id: 'call_obs_c1',
                name: 'observe_window',
                arguments: {},
              },
            };
          }
          if (childTurn === 2) {
            return {
              tool: {
                id: 'call_act_c1',
                name: 'act_on_window',
                arguments: { action: 'click', target: 'crash_btn' },
              },
            };
          }
          // Hold after act_on_window completes so we can SIGKILL mid-lease.
          return { hold: true };
        }
        if (startParent) {
          startParent = false;
          return {
            tool: {
              id: 'call_start_c',
              name: 'computer_task_start',
              arguments: { requestId },
            },
          };
        }
        return { text: 'Recovered parent response.' };
      });

      await fx.f.json(
        await fx.f.call(`${requestBase}/start`, 'POST', {
          userIntent: 'start',
          deviceConsentId: fx.consent.id,
          digest: preview.digest,
        }),
      );
      let pending: any;
      await waitFor(async () => {
        const runtime = await fx.f.json<any>(
          await fx.f.call(`${fx.sessionBase}/runtime`),
        );
        pending = runtime.mcp_approvals?.find(
          (item: any) =>
            item.state === 'pending' &&
            item.intent?.original_name === 'act_on_window',
        );
        return !!pending;
      }, 60000);
      await fx.f.json(
        await fx.f.call(
          `${fx.sessionBase}/mcp/approvals/${pending.id}`,
          'POST',
          {
            parametersDigest: pending.parameters_digest,
            decision: 'approve',
            requestId: randomUUID(),
          },
        ),
      );

      // Wait for act_on_window to execute on the device AND the child's next model turn to be held.
      await waitFor(
        () =>
          fx.readLedger().filter((entry) => entry.tool === 'act_on_window')
            .length === 1 && fx.f.held.size === 1,
        60000,
      );

      // Crash the Product process hard while lease & child are active.
      await fx.f.stop('SIGKILL');
      await fx.f.start();

      // Verify lease and execution are fenced as uncertain and NOT replayed.
      const db = new DatabaseSync(path.join(fx.f.root, 'data/db/messages.db'), {
        readOnly: true,
      });
      const lease = db
        .prepare(
          'SELECT state FROM computer_task_native_leases WHERE request_id=?',
        )
        .get(requestId) as any;
      const exec = db
        .prepare(
          'SELECT outcome FROM computer_task_executions WHERE request_id=?',
        )
        .get(requestId) as any;
      const parentRuntime = db
        .prepare(
          'SELECT state FROM product_session_runtimes WHERE session_id=?',
        )
        .get(fx.session) as any;
      db.close();

      expect(lease?.state).toBe('uncertain');
      expect(exec?.outcome).toBe('uncertain');
      expect(parentRuntime?.state).not.toBe('blocked');
      expect(
        fx.readLedger().filter((entry) => entry.tool === 'act_on_window'),
      ).toHaveLength(1);

      // Parent session still functions cleanly after restart!
      fx.f.setModel(() => ({ text: 'Parent healthy after restart.' }));
      const postRestartMsgId = randomUUID();
      expect(
        (
          await fx.f.call('/api/messages', 'POST', {
            chatJid: fx.jid,
            agentId: fx.session,
            requestId: postRestartMsgId,
            content: 'Hello after restart',
            followUpBehavior: 'queue',
          })
        ).status,
      ).toBe(200);
      await waitFor(async () => {
        const runtime = await fx.f.json<any>(
          await fx.f.call(`${fx.sessionBase}/runtime`),
        );
        return (
          runtime.inputs?.find((i: any) => i.request_id === postRestartMsgId)
            ?.state === 'completed'
        );
      }, 60000);
      expect(
        fx.readLedger().filter((entry) => entry.tool === 'act_on_window'),
      ).toHaveLength(1);
    } finally {
      await fx.dispose();
    }
  }, 180000);
});
