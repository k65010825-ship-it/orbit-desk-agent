// Real isolated Product HTTP, SQLite, loopback synthetic vision model,
// and paired local fixture device node for ComputerTask E3 pause / takeover / resume.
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

async function createTakeoverFixture(extraEnv: Record<string, string> = {}) {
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
      name: 'vision-takeover-fixture',
      identity_prompt: 'vision takeover fixture',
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
        name: 'synthetic-takeover-computer',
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
        name: 'vision-takeover-parent',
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
    statePath,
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

describe('ComputerTask E3 pause, human takeover, resume, and screen-lease mutual exclusion', () => {
  test('view-only lease does not pause; human control pauses pending act_on_window, keeps secrets out, and resume requires fresh observe_window', async () => {
    const fx = await createTakeoverFixture();
    try {
      const { requestId, requestBase, preview } = await fx.createAndApproveTask(
        'Submit order after human review',
      );
      let startParent = true;
      let childStep = 0;
      let sawPrematureActRejection = false;
      let sawYieldReobserveChallenge = false;
      let postTakeoverImageObserved = false;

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
            return {
              tool: {
                id: 'call_act_pending',
                name: 'act_on_window',
                arguments: {
                  action: 'click',
                  target: 'stale_pre_takeover_btn',
                },
              },
            };
          }
          // Resumed turn #1: try acting BEFORE re-observing -> host must reject!
          if (childStep === 3) {
            return {
              tool: {
                id: 'call_act_stale',
                name: 'act_on_window',
                arguments: { action: 'click', target: 'should_be_rejected' },
              },
            };
          }
          // Try yielding prose without re-observing -> onYield must force observe_window!
          if (childStep === 4) {
            sawPrematureActRejection = body.messages.some(
              (m) =>
                m.role === 'tool' &&
                typeof m.content === 'string' &&
                m.content.includes('Re-observation required'),
            );
            return { text: 'Pretending I finished without re-observing.' };
          }
          if (childStep === 5) {
            sawYieldReobserveChallenge = body.messages.some(
              (m) =>
                m.role === 'user' &&
                typeof m.content === 'string' &&
                m.content.includes('observe_window'),
            );
            return {
              tool: {
                id: 'call_obs_post_takeover',
                name: 'observe_window',
                arguments: {},
              },
            };
          }
          if (childStep === 6) {
            if (requestHasPngImagePart(body)) postTakeoverImageObserved = true;
            return {
              tool: {
                id: 'call_act_fresh',
                name: 'act_on_window',
                arguments: { action: 'click', target: 'post_takeover_submit' },
              },
            };
          }
          if (childStep === 7) {
            return {
              tool: {
                id: 'call_obs_verify',
                name: 'observe_window',
                arguments: {},
              },
            };
          }
          return { text: 'Completed after post-takeover re-observation.' };
        }
        if (startParent) {
          startParent = false;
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
          text: `Parent summary: ${String(toolMsg?.content ?? '')}`,
        };
      });

      await fx.f.json(
        await fx.f.call(`${requestBase}/start`, 'POST', {
          userIntent: 'start',
          deviceConsentId: fx.consent.id,
          digest: preview.digest,
        }),
      );

      // Wait for act_on_window exact-call approval to become pending.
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

      // 1. Acquire a read-only view lease: must NOT pause execution or grant control.
      const viewRes = await fx.f.call(
        `${fx.sessionBase}/computer/screen-lease/view`,
        'POST',
        { ttlSeconds: 120 },
      );
      expect(viewRes.status).toBe(201);
      const viewGrant = (await viewRes.json()) as any;
      const viewCmdAttempt = await fx.f.call(
        `${fx.sessionBase}/computer/screen-lease/control/commands`,
        'POST',
        {
          leaseId: viewGrant.lease.leaseId,
          fencingEpoch: viewGrant.summary.fencingEpoch,
          requestId: randomUUID(),
          action: { kind: 'click', x: 1, y: 2 },
          token: viewGrant.lease.token,
        },
      );
      expect(viewCmdAttempt.status).toBe(403);
      expect(((await viewCmdAttempt.json()) as any).code).toBe(
        'VIEW_ONLY_NOT_AUTHORIZED',
      );
      const execDuringView = await fx.f.json<any>(
        await fx.f.call(`${requestBase}/execution`),
      );
      expect(execDuringView.execution.outcome).toBe('running');

      // 2. Acquire human control lease on the Computer resource -> immediately pauses ComputerTask!
      const controlRes = await fx.f.call(
        `${fx.sessionBase}/computer/screen-lease/control`,
        'POST',
        { ttlSeconds: 120 },
      );
      expect(controlRes.status).toBe(201);
      const controlData = (await controlRes.json()) as any;
      const humanEpoch = controlData.lease.fencingEpoch as number;
      expect(humanEpoch).toBeGreaterThanOrEqual(1);

      let pausedExec: any;
      await waitFor(async () => {
        const res = await fx.f.call(`${requestBase}/execution`);
        if (!res.ok) return false;
        pausedExec = ((await res.json()) as any).execution;
        return pausedExec?.outcome === 'awaiting_human_takeover';
      }, 60000);
      expect(pausedExec.needsReobservation).toBe(true);
      expect(pausedExec.takeoverEpoch).toBe(1);

      // Pending pre-takeover act_on_window approval is cancelled and never hit the device!
      await waitFor(async () => {
        const runtime = await fx.f.json<any>(
          await fx.f.call(`${fx.sessionBase}/runtime`),
        );
        const approval = runtime.mcp_approvals?.find(
          (item: any) => item.id === pendingApproval.id,
        );
        return approval?.state === 'cancelled';
      }, 60000);
      expect(
        fx.readLedger().filter((e) => e.tool === 'act_on_window'),
      ).toHaveLength(0);

      // 3. Human enters secret text via screen-lease control command & updates screen state.
      const secretText = 'human-secret-password-987!';
      const cmdRes = await fx.f.call(
        `${fx.sessionBase}/computer/screen-lease/control/commands`,
        'POST',
        {
          leaseId: controlData.lease.leaseId,
          fencingEpoch: humanEpoch,
          requestId: randomUUID(),
          action: { kind: 'type', text: secretText },
          token: controlData.lease.token,
        },
      );
      expect(cmdRes.status).toBe(202);
      const cmdJson = (await cmdRes.json()) as any;
      const ackRes = await fx.f.call(
        `${fx.sessionBase}/computer/screen-lease/control/commands/${cmdJson.receipt.commandId}/ack`,
        'POST',
        {
          leaseId: controlData.lease.leaseId,
          fencingEpoch: humanEpoch,
          outcome: 'completed',
          token: controlData.lease.token,
        },
      );
      expect(ackRes.status).toBe(200);
      fs.writeFileSync(
        fx.statePath,
        JSON.stringify({ step: 1, status: 'human_logged_in' }),
      );

      // 4. Closing viewer and refreshing projections MUST NOT auto-resume Agent!
      const closeViewRes = await fx.f.call(
        `${fx.sessionBase}/computer/screen-lease/view/close`,
        'POST',
        { leaseId: viewGrant.lease.leaseId, token: viewGrant.lease.token },
      );
      expect(closeViewRes.status).toBe(200);
      await fx.f.call(`${fx.sessionBase}/computer`);
      const afterCloseExec = await fx.f.json<any>(
        await fx.f.call(`${requestBase}/execution`),
      );
      expect(afterCloseExec.execution.outcome).toBe('awaiting_human_takeover');

      // 5. Explicit owner resume revalidates authority, revokes human control (bumping epoch), and resumes!
      const resumeRes = await fx.f.call(`${requestBase}/resume`, 'POST', {
        userIntent: 'resume',
      });
      expect(resumeRes.status).toBe(200);
      const resumeJson = (await resumeRes.json()) as any;
      expect(resumeJson.outcome).toBe('running');
      expect(resumeJson.needsReobservation).toBe(true);
      expect(resumeJson.fencingEpoch).toBeGreaterThan(humanEpoch);

      // Stale human control token/epoch can no longer dispatch after resume.
      const staleHumanCmd = await fx.f.call(
        `${fx.sessionBase}/computer/screen-lease/control/commands`,
        'POST',
        {
          leaseId: controlData.lease.leaseId,
          fencingEpoch: humanEpoch,
          requestId: randomUUID(),
          action: { kind: 'click', x: 5, y: 5 },
          token: controlData.lease.token,
        },
      );
      expect([403, 409]).toContain(staleHumanCmd.status);

      // Wait for post-takeover act_on_window approval (after mandatory observe_window).
      let freshApproval: any;
      await waitFor(async () => {
        const runtime = await fx.f.json<any>(
          await fx.f.call(`${fx.sessionBase}/runtime`),
        );
        freshApproval = runtime.mcp_approvals?.find(
          (item: any) =>
            item.state === 'pending' &&
            item.intent?.original_name === 'act_on_window',
        );
        return !!freshApproval;
      }, 60000);

      const inspected = await fx.f.json<any>(
        await fx.f.call(
          `${fx.sessionBase}/mcp/approvals/${freshApproval.id}/arguments`,
        ),
      );
      expect(inspected.arguments).toEqual({
        action: 'click',
        target: 'post_takeover_submit',
      });

      const approveFresh = await fx.f.call(
        `${fx.sessionBase}/mcp/approvals/${freshApproval.id}`,
        'POST',
        {
          parametersDigest: freshApproval.parameters_digest,
          decision: 'approve',
          requestId: randomUUID(),
        },
      );
      expect(approveFresh.status).toBe(200);

      let finalExec: any;
      await waitFor(async () => {
        const res = await fx.f.call(`${requestBase}/execution`);
        if (!res.ok) return false;
        finalExec = ((await res.json()) as any).execution;
        return finalExec?.outcome !== 'running';
      }, 60000);

      expect(finalExec).toMatchObject({
        requestId,
        outcome: 'completed',
        needsReobservation: false,
        verifiedAfterAction: true,
        observeCount: 3,
        actionsDispatched: 1,
        takeoverEpoch: 1,
      });
      expect(finalExec.summary).toMatchObject({
        state: 'completed',
        verified: true,
        observeCount: 3,
        actionsDispatched: 1,
      });
      expect(sawPrematureActRejection).toBe(true);
      expect(sawYieldReobserveChallenge).toBe(true);
      expect(postTakeoverImageObserved).toBe(true);
      expect(
        fx.readLedger().filter((e) => e.tool === 'act_on_window'),
      ).toHaveLength(1);
      expect(
        fx.readLedger().filter((e) => e.tool === 'observe_window'),
      ).toHaveLength(3);

      // Secret entered during human takeover NEVER appears in model requests or DBs.
      expect(JSON.stringify(fx.f.requests)).not.toContain(secretText);
      const messagesDbBytes = fs.readFileSync(
        path.join(fx.f.root, 'data/db/messages.db'),
      );
      expect(messagesDbBytes.includes(Buffer.from(secretText))).toBe(false);
      const durableDbBytes = fs.readFileSync(
        path.join(
          fx.f.root,
          'data/db/durable-sessions',
          `${fx.session}.sqlite`,
        ),
      );
      expect(durableDbBytes.includes(Buffer.from(secretText))).toBe(false);

      // Wait for parent session completion.
      await waitFor(async () => {
        const runtime = await fx.f.json<any>(
          await fx.f.call(`${fx.sessionBase}/runtime`),
        );
        return (
          runtime.inputs?.find(
            (i: any) => i.request_id === `computer-task-start:${requestId}`,
          )?.state === 'completed'
        );
      }, 60000);
    } finally {
      await fx.dispose();
    }
  }, 120000);

  test('model-requested login takeover rejects secrets, keeps paused across device disconnect/reconnect, and resumes only on explicit owner action', async () => {
    const fx = await createTakeoverFixture();
    try {
      const { requestId, requestBase, preview } = await fx.createAndApproveTask(
        'Log in and check dashboard status',
      );
      let startParent = true;
      let childStep = 0;
      let rejectedSecretTakeover = false;

      fx.f.setModel((body) => {
        if (isChildVisionRequest(body)) {
          childStep++;
          if (childStep === 1) {
            return {
              tool: {
                id: 'call_obs_login_1',
                name: 'observe_window',
                arguments: {},
              },
            };
          }
          if (childStep === 2) {
            // Try passing a secret inside summary -> must be rejected without persisting!
            return {
              tool: {
                id: 'call_takeover_secret',
                name: 'request_human_takeover',
                arguments: {
                  reason: 'login',
                  summary: 'password=do-not-store-secret-xyz',
                },
              },
            };
          }
          if (childStep === 3) {
            rejectedSecretTakeover = body.messages.some(
              (m) =>
                m.role === 'tool' &&
                typeof m.content === 'string' &&
                m.content.includes('Refused'),
            );
            return {
              tool: {
                id: 'call_takeover_clean',
                name: 'request_human_takeover',
                arguments: {
                  reason: 'login',
                  summary: 'Please sign in on the browser login prompt.',
                },
              },
            };
          }
          if (childStep === 4) {
            return {
              tool: {
                id: 'call_obs_login_2',
                name: 'observe_window',
                arguments: {},
              },
            };
          }
          return { text: 'Dashboard status verified after login takeover.' };
        }
        if (startParent) {
          startParent = false;
          return {
            tool: {
              id: 'call_start_login',
              name: 'computer_task_start',
              arguments: { requestId },
            },
          };
        }
        return { text: 'Parent finished login workflow.' };
      });

      await fx.f.json(
        await fx.f.call(`${requestBase}/start`, 'POST', {
          userIntent: 'start',
          deviceConsentId: fx.consent.id,
          digest: preview.digest,
        }),
      );

      let pausedExec: any;
      await waitFor(async () => {
        const res = await fx.f.call(`${requestBase}/execution`);
        if (!res.ok) return false;
        pausedExec = ((await res.json()) as any).execution;
        return pausedExec?.outcome === 'awaiting_human_takeover';
      }, 60000);
      expect(rejectedSecretTakeover).toBe(true);
      expect(pausedExec.takeoverReason).toBe('model_takeover:login');
      const modelRequestsWhilePaused = pausedExec.modelRequestsUsed as number;

      // Simulate transient device disconnect via real device transport heartbeat (ready: false);
      // resume while offline must fail without resuming.
      const nodeDb = new DatabaseSync(
        path.join(fx.f.root, 'node-private/node.sqlite'),
        { readOnly: true },
      );
      const nodeIdentity = nodeDb
        .prepare('SELECT token FROM identity WHERE id=1')
        .get() as { token: string };
      nodeDb.close();

      const offlineHb = await fetch(
        `${fx.f.origin}/api/device-nodes/transport/heartbeat`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${nodeIdentity.token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            manifest_hash: fx.device.manifest_hash,
            ready: false,
          }),
        },
      );
      expect(offlineHb.status).toBe(200);

      const offlineResumeRes = await fx.f.call(
        `${requestBase}/resume`,
        'POST',
        {
          userIntent: 'resume',
        },
      );
      expect(offlineResumeRes.status).toBe(409);
      const offlineResumeJson = (await offlineResumeRes.json()) as any;
      expect(offlineResumeJson.code).toBe('device_disconnected');
      expect(offlineResumeJson.outcome).toBe('awaiting_human_takeover');

      // Wait for device node's next live heartbeat to restore online=true -> MUST NOT auto-resume!
      await waitFor(async () => {
        const d = (await fx.f.json<any>(await fx.f.call('/api/device-nodes')))
          .devices[0];
        return d?.online === true;
      }, 60000);
      const afterReconnectExec = await fx.f.json<any>(
        await fx.f.call(`${requestBase}/execution`),
      );
      expect(afterReconnectExec.execution.outcome).toBe(
        'awaiting_human_takeover',
      );
      expect(afterReconnectExec.execution.modelRequestsUsed).toBe(
        modelRequestsWhilePaused,
      );

      // Explicit owner resume succeeds and completes after fresh post-takeover observe_window.
      const resumeRes = await fx.f.call(`${requestBase}/resume`, 'POST', {
        userIntent: 'resume',
      });
      expect(resumeRes.status).toBe(200);

      let finalExec: any;
      await waitFor(async () => {
        const res = await fx.f.call(`${requestBase}/execution`);
        if (!res.ok) return false;
        finalExec = ((await res.json()) as any).execution;
        return finalExec?.outcome !== 'running';
      }, 60000);
      expect(finalExec).toMatchObject({
        outcome: 'completed',
        errorCode: null,
        observeCount: 2,
        summary: { verified: true },
      });

      // Secret string never persisted in SQLite.
      const messagesDbBytes = fs.readFileSync(
        path.join(fx.f.root, 'data/db/messages.db'),
      );
      expect(
        messagesDbBytes.includes(Buffer.from('do-not-store-secret-xyz')),
      ).toBe(false);
    } finally {
      await fx.dispose();
    }
  }, 120000);

  test('resume fails needs_configuration without switching provider when model changes while paused, and Stop/revocation while paused fences without replaying dispatched effects', async () => {
    const fx = await createTakeoverFixture();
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
      await fx.f.json(
        await fx.f.call('/api/config/claude/providers', 'POST', {
          name: 'Decoy Vision E3',
          type: 'third_party',
          anthropicBaseUrl: `http://127.0.0.1:${decoyPort}/v1`,
          anthropicApiKey: 'sk-decoy-e3-key-123456',
          anthropicModel: 'decoy-vision-model',
          customEnv: {
            MINICLAW_MODEL_API: 'openai-completions',
            MINICLAW_MODEL_VISION_INPUT: 'true',
          },
        }),
      );

      // Part A: Image consent revocation while paused fences cleanly without replaying dispatched action.
      const taskB = await fx.createAndApproveTask('Task B revoke while paused');
      let startB = true;
      let childB = 0;
      fx.f.setModel((body) => {
        if (isChildVisionRequest(body)) {
          childB++;
          if (childB === 1) {
            return {
              tool: { id: 'obs_b1', name: 'observe_window', arguments: {} },
            };
          }
          if (childB === 2) {
            return {
              tool: {
                id: 'act_b1',
                name: 'act_on_window',
                arguments: { action: 'click', target: 'dispatched_b' },
              },
            };
          }
          if (childB === 3) {
            return {
              tool: {
                id: 'takeover_b1',
                name: 'request_human_takeover',
                arguments: { reason: 'manual_step' },
              },
            };
          }
          return { text: 'Unexpected' };
        }
        if (startB) {
          startB = false;
          return {
            tool: {
              id: 'start_b',
              name: 'computer_task_start',
              arguments: { requestId: taskB.requestId },
            },
          };
        }
        return { text: 'Parent B revoked.' };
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
      await fx.f.json(
        await fx.f.call(
          `${fx.sessionBase}/mcp/approvals/${pendingB.id}`,
          'POST',
          {
            parametersDigest: pendingB.parameters_digest,
            decision: 'approve',
            requestId: randomUUID(),
          },
        ),
      );
      await waitFor(async () => {
        const res = await fx.f.call(`${taskB.requestBase}/execution`);
        if (!res.ok) return false;
        return (
          ((await res.json()) as any).execution?.outcome ===
          'awaiting_human_takeover'
        );
      }, 60000);
      expect(
        fx.readLedger().filter((e) => e.tool === 'act_on_window'),
      ).toHaveLength(1);

      const revokeRes = await fx.f.call(
        `${taskB.requestBase}/image-consent/revoke`,
        'POST',
        { userIntent: 'revoke_image_consent' },
      );
      expect(revokeRes.status).toBe(200);
      await waitFor(async () => {
        const res = await fx.f.call(`${taskB.requestBase}/execution`);
        if (!res.ok) return false;
        return ((await res.json()) as any).execution?.outcome === 'revoked';
      }, 60000);
      const resumeAfterRevoke = await fx.f.call(
        `${taskB.requestBase}/resume`,
        'POST',
        { userIntent: 'resume' },
      );
      expect(resumeAfterRevoke.status).toBe(409);
      expect(
        fx.readLedger().filter((e) => e.tool === 'act_on_window'),
      ).toHaveLength(1);

      await waitFor(async () => {
        const runtime = await fx.f.json<any>(
          await fx.f.call(`${fx.sessionBase}/runtime`),
        );
        return (
          runtime.inputs?.find(
            (i: any) =>
              i.request_id === `computer-task-start:${taskB.requestId}`,
          )?.state === 'completed'
        );
      }, 60000);

      // Part B: Explicit POST .../takeover followed by POST .../stop while paused fences to stopped.
      const taskC = await fx.createAndApproveTask('Task C stop while paused');
      let startC = true;
      let childC = 0;
      fx.f.setModel((body) => {
        if (isChildVisionRequest(body)) {
          childC++;
          if (childC === 1) {
            return {
              tool: { id: 'obs_c1', name: 'observe_window', arguments: {} },
            };
          }
          return {
            tool: {
              id: 'act_c1',
              name: 'act_on_window',
              arguments: { action: 'click', target: 'should_never_dispatch' },
            },
          };
        }
        if (startC) {
          startC = false;
          return {
            tool: {
              id: 'start_c',
              name: 'computer_task_start',
              arguments: { requestId: taskC.requestId },
            },
          };
        }
        return { text: 'Parent C stopped.' };
      });
      await fx.f.json(
        await fx.f.call(`${taskC.requestBase}/start`, 'POST', {
          userIntent: 'start',
          deviceConsentId: fx.consent.id,
          digest: taskC.preview.digest,
        }),
      );
      await waitFor(async () => {
        const runtime = await fx.f.json<any>(
          await fx.f.call(`${fx.sessionBase}/runtime`),
        );
        return runtime.mcp_approvals?.some(
          (item: any) =>
            item.state === 'pending' &&
            item.intent?.original_name === 'act_on_window',
        );
      }, 60000);

      const takeoverRes = await fx.f.call(
        `${taskC.requestBase}/takeover`,
        'POST',
        { userIntent: 'takeover', reason: 'captcha' },
      );
      expect(takeoverRes.status).toBe(200);
      const takeoverJson = (await takeoverRes.json()) as any;
      expect(takeoverJson.outcome).toBe('awaiting_human_takeover');
      expect(takeoverJson.takeoverReason).toBe('captcha');
      expect(takeoverJson.controlLease).toBeTruthy();

      const stopRes = await fx.f.call(`${taskC.requestBase}/stop`, 'POST', {
        userIntent: 'stop',
      });
      expect(stopRes.status).toBe(200);
      await waitFor(async () => {
        const res = await fx.f.call(`${taskC.requestBase}/execution`);
        if (!res.ok) return false;
        return ((await res.json()) as any).execution?.outcome === 'stopped';
      }, 60000);
      const resumeAfterStop = await fx.f.call(
        `${taskC.requestBase}/resume`,
        'POST',
        { userIntent: 'resume' },
      );
      expect(resumeAfterStop.status).toBe(409);
      expect(
        fx.readLedger().filter((e) => e.tool === 'act_on_window'),
      ).toHaveLength(1);

      // Release human control lease acquired during Task C before starting Task A,
      // and wait for Task C's aborted parent input to settle.
      expect(
        (
          await fx.f.call(
            `${fx.sessionBase}/computer/screen-lease/control/revoke`,
            'POST',
            { reason: 'task_c_cleanup' },
          )
        ).status,
      ).toBe(200);
      await waitFor(async () => {
        const runtime = await fx.f.json<any>(
          await fx.f.call(`${fx.sessionBase}/runtime`),
        );
        const startInput = runtime.inputs?.find(
          (i: any) => i.request_id === `computer-task-start:${taskC.requestId}`,
        );
        return startInput && startInput.state !== 'submitted';
      }, 60000);

      // Part C: Provider changed while paused -> resume fails needs_configuration without switching to decoy provider.
      const taskA = await fx.createAndApproveTask(
        'Task A config change on resume',
      );
      let startA = true;
      let childA = 0;
      fx.f.setModel((body) => {
        if (isChildVisionRequest(body)) {
          childA++;
          if (childA === 1) {
            return {
              tool: { id: 'obs_a1', name: 'observe_window', arguments: {} },
            };
          }
          if (childA === 2) {
            return {
              tool: {
                id: 'act_a1',
                name: 'act_on_window',
                arguments: {
                  action: 'click',
                  target: 'dispatched_before_pause',
                },
              },
            };
          }
          if (childA === 3) {
            return {
              tool: {
                id: 'takeover_a1',
                name: 'request_human_takeover',
                arguments: { reason: 'mfa' },
              },
            };
          }
          return { text: 'Unexpected post-config-change turn.' };
        }
        if (startA) {
          startA = false;
          return {
            tool: {
              id: 'start_a',
              name: 'computer_task_start',
              arguments: { requestId: taskA.requestId },
            },
          };
        }
        return { text: 'Parent A settled.' };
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
      await waitFor(async () => {
        const res = await fx.f.call(`${taskA.requestBase}/execution`);
        if (!res.ok) return false;
        return (
          ((await res.json()) as any).execution?.outcome ===
          'awaiting_human_takeover'
        );
      }, 60000);
      expect(
        fx.readLedger().filter((e) => e.tool === 'act_on_window'),
      ).toHaveLength(2);

      // Mutate frozen provider while paused.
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

      const resumeA = await fx.f.call(`${taskA.requestBase}/resume`, 'POST', {
        userIntent: 'resume',
      });
      expect(resumeA.status).toBe(409);
      const resumeAJson = (await resumeA.json()) as any;
      expect(resumeAJson.code).toBe('needs_configuration');
      expect(resumeAJson.outcome).toBe('needs_configuration');

      let execA: any;
      await waitFor(async () => {
        const res = await fx.f.call(`${taskA.requestBase}/execution`);
        if (!res.ok) return false;
        execA = ((await res.json()) as any).execution;
        return execA?.outcome === 'needs_configuration';
      }, 60000);
      expect(decoyRequests).toHaveLength(0);
      expect(
        fx.readLedger().filter((e) => e.tool === 'act_on_window'),
      ).toHaveLength(2);
    } finally {
      await new Promise<void>((resolve) => decoyServer.close(() => resolve()));
      await fx.dispose();
    }
  }, 180000);
});
