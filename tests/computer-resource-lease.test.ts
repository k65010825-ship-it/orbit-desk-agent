import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { serve } from '@hono/node-server';
import { once } from 'node:events';
import type { Server } from 'node:http';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'computer-screen-lease-'));
vi.mock('../src/config.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  DATA_DIR: root,
  STORE_DIR: path.join(root, 'db'),
  GROUPS_DIR: path.join(root, 'groups'),
  WEB_SESSION_SECRET: 'fixture-screen-lease-key',
}));

const db = await import('../src/db.js');
const device = await import('../src/personal-agent/device-store.js');
const protocol = await import('../src/personal-agent/device-protocol.js');
const settings =
  await import('../src/personal-agent/computer-capability-settings.js');
const lease =
  await import('../src/personal-agent/computer-resources/screen-lease.js');
const auth = await import('../src/auth.js');
const web = await import('../src/web.js');

const routes = web.createAppForTest(
  {} as Parameters<typeof web.createAppForTest>[0],
);

let httpServer: Server;
let origin: string;
const cookies = new Map<string, string>();
const owner = randomUUID();
const other = randomUUID();
const sessionA = randomUUID();
const sessionB = randomUUID();
const workspaceA = `web:${owner}`;
const workspaceB = `web:${randomUUID()}`;
const folderA = owner;
const folderB = randomUUID();
const serverId = `opendot_computer_${randomUUID().replaceAll('-', '')}`;
const tools = [
  'list_windows',
  'open_application',
  'observe_window',
  'act_on_window',
];

let nodeId: string;
let manifestHash: string;
let dotAId: string;
let dotBId: string;

function markSessionReady(sessionId: string) {
  const readyDb = new Database(path.join(root, 'db/messages.db'));
  readyDb
    .prepare(
      "UPDATE product_session_runtimes SET state='ready' WHERE session_id=?",
    )
    .run(sessionId);
  readyDb.close();
}

function createReadySession(
  userId: string,
  jid: string,
  folder: string,
  sessionId: string,
  name: string,
) {
  const now = new Date().toISOString();
  db.createAgent(
    {
      id: sessionId,
      chat_jid: jid,
      group_folder: folder,
      name,
      kind: 'conversation',
      prompt: '',
      status: 'idle',
      created_by: userId,
      created_at: now,
      completed_at: null,
      result_summary: null,
      last_im_jid: null,
      spawned_from_jid: null,
    },
    { kind: 'pi-durable', providerId: 'fixture', configFingerprint: 'frozen' },
  );
  markSessionReady(sessionId);
}

async function postJson(
  actor: string,
  pathname: string,
  body?: unknown,
  headers?: Record<string, string>,
) {
  return fetch(`${origin}${pathname}`, {
    method: 'POST',
    headers: {
      cookie: cookies.get(actor)!,
      'content-type': 'application/json',
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function getProjection(actor: string, jid: string, sessionId: string) {
  return fetch(
    `${origin}/api/groups/${encodeURIComponent(jid)}/sessions/${sessionId}/computer`,
    { headers: { cookie: cookies.get(actor)! } },
  );
}

beforeAll(async () => {
  process.env.MINICLAW_PI_MCP = 'true';
  process.env.MINICLAW_DEVICE_NODES = 'true';
  db.initDatabase();
  const now = new Date().toISOString();

  for (const id of [owner, other]) {
    db.createUser({
      id,
      username: id,
      display_name: id,
      password_hash: 'fixture',
      role: 'admin',
      status: 'active',
      must_change_password: false,
      created_at: now,
      updated_at: now,
    });
    const sessionToken = auth.generateSessionToken();
    db.createUserSession({
      id: sessionToken,
      user_id: id,
      created_at: now,
      last_active_at: now,
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      ip_address: null,
      user_agent: null,
    });
    cookies.set(id, `miniclaw_session=${auth.signSessionToken(sessionToken)}`);
  }

  db.setRegisteredGroup(workspaceA, {
    name: 'workspaceA',
    folder: folderA,
    created_by: owner,
    executionMode: 'host',
    added_at: now,
  });
  db.setRegisteredGroup(workspaceB, {
    name: 'workspaceB',
    folder: folderB,
    created_by: owner,
    executionMode: 'host',
    added_at: now,
  });
  fs.mkdirSync(path.join(root, 'groups', folderA), { recursive: true });
  fs.mkdirSync(path.join(root, 'groups', folderB), { recursive: true });

  const dotA = db.getOrCreateDefaultAgentProfile(owner);
  const dotB = db.createAgentProfile({
    ownerUserId: owner,
    name: 'Second Dot',
  });
  dotAId = dotA.id;
  dotBId = dotB.id;
  db.assignWorkspaceAgentProfile(folderA, dotAId);
  db.assignWorkspaceAgentProfile(folderB, dotBId);

  createReadySession(owner, workspaceA, folderA, sessionA, 'dot-a-session');
  createReadySession(owner, workspaceB, folderB, sessionB, 'dot-b-session');

  const ticket = device.createDevicePairTicket(owner, randomUUID(), {
    name: 'fixture-mac',
  });
  const declaration = 'a'.repeat(64);
  const joined = device.joinPersonalDevice({
    pair_code: ticket.pair_code,
    claim_request_id: randomUUID(),
    token_hash: protocol.deviceTextDigest(randomUUID()),
    manifest: {
      version: 2,
      capability: 'mcp',
      servers: [{ server_id: serverId, configuration_digest: declaration }],
    },
  });
  const approved = device.approvePersonalDevice(
    owner,
    joined.id,
    1,
    randomUUID(),
  );
  nodeId = approved.id;
  manifestHash = approved.manifest_hash;
  device.heartbeatPersonalDevice(nodeId, manifestHash, true);

  for (const folder of [folderA, folderB]) {
    const mcpDir = path.join(root, 'mcp-servers', folder);
    fs.mkdirSync(mcpDir, { recursive: true });
    fs.writeFileSync(
      path.join(mcpDir, 'servers.json'),
      JSON.stringify({
        servers: {
          [serverId]: {
            enabled: true,
            addedAt: '',
            command: process.execPath,
            pi: {
              version: 1,
              enabled: true,
              location: { kind: 'device', node_id: nodeId },
              tools,
            },
          },
        },
      }),
    );
  }

  settings.saveComputerCapability({
    version: 1,
    ownerId: owner,
    nodeId,
    serverId,
  });

  httpServer = serve({ fetch: routes.fetch, hostname: '127.0.0.1', port: 0 });
  await once(httpServer, 'listening');
  const address = httpServer.address();
  if (!address || typeof address === 'string') {
    throw new Error('HTTP fixture unavailable');
  }
  origin = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  if (httpServer) {
    await new Promise<void>((resolve, reject) =>
      httpServer.close((error) => (error ? reject(error) : resolve())),
    );
  }
  db.closeDatabase();
  fs.rmSync(root, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

test('two Dots contending for control on the same resource bump epoch monotonically without interleaving or token leaks', async () => {
  // Cross-owner access fails closed with 404.
  const crossOwnerAcquire = await postJson(
    other,
    `/api/groups/${encodeURIComponent(workspaceA)}/sessions/${sessionA}/computer/screen-lease/control`,
    {},
  );
  expect(crossOwnerAcquire.status).toBe(404);

  // URL query tokens are rejected.
  const urlTokenAttempt = await postJson(
    owner,
    `/api/groups/${encodeURIComponent(workspaceA)}/sessions/${sessionA}/computer/screen-lease/control?token=leak`,
    {},
  );
  expect(urlTokenAttempt.status).toBe(400);

  // Dot A acquires exclusive control at epoch 1.
  const acquireARes = await postJson(
    owner,
    `/api/groups/${encodeURIComponent(workspaceA)}/sessions/${sessionA}/computer/screen-lease/control`,
    { ttlSeconds: 60 },
  );
  expect(acquireARes.status).toBe(201);
  expect(acquireARes.headers.get('cache-control')).toBe('private, no-store');
  const acquireA = (await acquireARes.json()) as any;
  const tokenA: string = acquireA.lease.token;
  expect(tokenA).toBeTruthy();
  expect(acquireA.lease.fencingEpoch).toBe(1);
  expect(acquireA.lease.dotId).toBe(dotAId);

  // Projection surfaces holder/epoch without leaking secret token or hash.
  const projARes = await getProjection(owner, workspaceA, sessionA);
  expect(projARes.status).toBe(200);
  const projAText = await projARes.text();
  expect(projAText).not.toContain(tokenA);
  const projA = JSON.parse(projAText);
  expect(projA.screenLease).toMatchObject({
    version: 1,
    resourceId: nodeId,
    fencingEpoch: 1,
    control: {
      available: true,
      state: 'active',
      heldBySession: true,
      holderSessionId: sessionA,
      holderDotId: dotAId,
    },
  });

  // Dot B cannot acquire without explicit preemption -> 409 without leaking tokenA.
  const contendBRes = await postJson(
    owner,
    `/api/groups/${encodeURIComponent(workspaceB)}/sessions/${sessionB}/computer/screen-lease/control`,
    {},
  );
  expect(contendBRes.status).toBe(409);
  expect(await contendBRes.text()).not.toContain(tokenA);

  // Dot B explicitly preempts -> epoch bumps to 2, Dot A's token/epoch are invalidated.
  const preemptBRes = await postJson(
    owner,
    `/api/groups/${encodeURIComponent(workspaceB)}/sessions/${sessionB}/computer/screen-lease/control`,
    { preempt: true, ttlSeconds: 60 },
  );
  expect(preemptBRes.status).toBe(201);
  const preemptB = (await preemptBRes.json()) as any;
  const tokenB: string = preemptB.lease.token;
  expect(tokenB).toBeTruthy();
  expect(tokenB).not.toBe(tokenA);
  expect(preemptB.lease.fencingEpoch).toBe(2);
  expect(preemptB.lease.dotId).toBe(dotBId);

  // Late command from Dot A with old token & old epoch is rejected (409/403).
  const staleCmdA = await postJson(
    owner,
    `/api/groups/${encodeURIComponent(workspaceA)}/sessions/${sessionA}/computer/screen-lease/control/commands`,
    {
      leaseId: acquireA.lease.leaseId,
      fencingEpoch: 1,
      requestId: randomUUID(),
      action: { kind: 'click', x: 10, y: 20 },
    },
    { 'X-Screen-Lease-Token': tokenA },
  );
  expect([403, 409]).toContain(staleCmdA.status);
  const staleCmdAText = await staleCmdA.text();
  expect(staleCmdAText).not.toContain(tokenA);
  expect(staleCmdAText).not.toContain(tokenB);

  // Dot A even trying with new epoch 2 and old tokenA is rejected (403).
  const wrongTokenA = await postJson(
    owner,
    `/api/groups/${encodeURIComponent(workspaceA)}/sessions/${sessionA}/computer/screen-lease/control/commands`,
    {
      leaseId: acquireA.lease.leaseId,
      fencingEpoch: 2,
      requestId: randomUUID(),
      action: { kind: 'click', x: 10, y: 20 },
    },
    { 'X-Screen-Lease-Token': tokenA },
  );
  expect(wrongTokenA.status).toBe(403);

  // Dot B dispatches and completes a command cleanly at epoch 2.
  const cmdBRes = await postJson(
    owner,
    `/api/groups/${encodeURIComponent(workspaceB)}/sessions/${sessionB}/computer/screen-lease/control/commands`,
    {
      leaseId: preemptB.lease.leaseId,
      fencingEpoch: 2,
      requestId: randomUUID(),
      action: { kind: 'click', x: 42, y: 84 },
    },
    { 'X-Screen-Lease-Token': tokenB },
  );
  expect(cmdBRes.status).toBe(202);
  const cmdB = (await cmdBRes.json()) as any;
  const ackBRes = await postJson(
    owner,
    `/api/groups/${encodeURIComponent(workspaceB)}/sessions/${sessionB}/computer/screen-lease/control/commands/${cmdB.receipt.commandId}/ack`,
    {
      leaseId: preemptB.lease.leaseId,
      fencingEpoch: 2,
      outcome: 'completed',
    },
    { 'X-Screen-Lease-Token': tokenB },
  );
  expect(ackBRes.status).toBe(200);
  expect(((await ackBRes.json()) as any).receipt.state).toBe('completed');
});

test('view authorization never grants control, closing viewer keeps agent & control running, and revoking control fences without stopping agent', async () => {
  // Acquire read-only view on Session A while Session B holds control from prior test (or re-acquire control on B).
  const viewRes = await postJson(
    owner,
    `/api/groups/${encodeURIComponent(workspaceA)}/sessions/${sessionA}/computer/screen-lease/view`,
    { ttlSeconds: 120 },
  );
  expect(viewRes.status).toBe(201);
  const viewGrant = (await viewRes.json()) as any;
  const viewToken: string = viewGrant.lease.token;
  expect(viewGrant.lease.scope).toBe('view');

  // Presenting the view token to a control command endpoint is rejected with 403.
  const viewAsControl = await postJson(
    owner,
    `/api/groups/${encodeURIComponent(workspaceA)}/sessions/${sessionA}/computer/screen-lease/control/commands`,
    {
      leaseId: viewGrant.lease.leaseId,
      fencingEpoch: viewGrant.summary.fencingEpoch,
      requestId: randomUUID(),
      action: { kind: 'key', key: 'Enter' },
    },
    { 'X-Screen-Lease-Token': viewToken },
  );
  expect(viewAsControl.status).toBe(403);
  const viewAsControlJson = (await viewAsControl.json()) as any;
  expect(viewAsControlJson.code).toBe('VIEW_ONLY_NOT_AUTHORIZED');
  expect(JSON.stringify(viewAsControlJson)).not.toContain(viewToken);

  // Closing the viewer closes only the view lease; agent session stays idle/ready and control lease on B remains intact.
  const closeView = await postJson(
    owner,
    `/api/groups/${encodeURIComponent(workspaceA)}/sessions/${sessionA}/computer/screen-lease/view/close`,
    { leaseId: viewGrant.lease.leaseId },
    { 'X-Screen-Lease-Token': viewToken },
  );
  expect(closeView.status).toBe(200);
  const closeViewJson = (await closeView.json()) as any;
  expect(closeViewJson.closed).toBe(true);
  expect(closeViewJson.summary.view.activeCount).toBe(0);
  expect(closeViewJson.summary.control.state).toBe('active');
  expect(closeViewJson.summary.control.holderSessionId).toBe(sessionB);
  expect(db.getAgent(sessionA)?.status).toBe('idle');
  expect(db.getAgent(sessionB)?.status).toBe('idle');

  // Revoking control fences the control lease and rejects subsequent control commands while leaving Agent running.
  const revokeRes = await postJson(
    owner,
    `/api/groups/${encodeURIComponent(workspaceB)}/sessions/${sessionB}/computer/screen-lease/control/revoke`,
    { reason: 'owner_revoked' },
  );
  expect(revokeRes.status).toBe(200);
  const revoked = (await revokeRes.json()) as any;
  expect(revoked.fenced).toBe(true);
  expect(revoked.state).toBe('revoked');
  expect(revoked.fencingEpoch).toBe(3);
  expect(db.getAgent(sessionB)?.status).toBe('idle');

  // Projection shows revoked control and zero leaked tokens.
  const afterRevokeProj = await (
    await getProjection(owner, workspaceB, sessionB)
  ).json();
  expect((afterRevokeProj as any).screenLease).toMatchObject({
    fencingEpoch: 3,
    control: {
      state: 'revoked',
      heldBySession: false,
      holderSessionId: null,
      holderDotId: null,
      fenceReason: 'owner_revoked',
    },
  });
});

test('dispatched and uncertain commands on lost ACK / reconnect / Stop / disconnect are never replayed', async () => {
  // Acquire control on Session A (epoch becomes 4).
  const grant1Res = await postJson(
    owner,
    `/api/groups/${encodeURIComponent(workspaceA)}/sessions/${sessionA}/computer/screen-lease/control`,
    {},
  );
  expect(grant1Res.status).toBe(201);
  const grant1 = (await grant1Res.json()) as any;
  const reqId = randomUUID();

  // Dispatch a command (records 'dispatched').
  const dispatch1Res = await postJson(
    owner,
    `/api/groups/${encodeURIComponent(workspaceA)}/sessions/${sessionA}/computer/screen-lease/control/commands`,
    {
      leaseId: grant1.lease.leaseId,
      fencingEpoch: grant1.lease.fencingEpoch,
      requestId: reqId,
      action: { kind: 'type', text: 'do-not-replay' },
    },
    { 'X-Screen-Lease-Token': grant1.lease.token },
  );
  expect(dispatch1Res.status).toBe(202);
  const dispatch1 = (await dispatch1Res.json()) as any;

  // Report lost ACK -> transitions command and lease to 'uncertain', bumps epoch to 5.
  const lostAckRes = await postJson(
    owner,
    `/api/groups/${encodeURIComponent(workspaceA)}/sessions/${sessionA}/computer/screen-lease/control/commands/${dispatch1.receipt.commandId}/ack`,
    {
      leaseId: grant1.lease.leaseId,
      fencingEpoch: grant1.lease.fencingEpoch,
      outcome: 'lost_ack',
    },
    { 'X-Screen-Lease-Token': grant1.lease.token },
  );
  expect(lostAckRes.status).toBe(200);
  const lostAck = (await lostAckRes.json()) as any;
  expect(lostAck.fenced).toBe(true);
  expect(lostAck.receipt.state).toBe('uncertain');
  expect(lostAck.fencingEpoch).toBe(5);

  // Old lease cannot dispatch any command after lost ACK.
  const lateAfterLostAck = await postJson(
    owner,
    `/api/groups/${encodeURIComponent(workspaceA)}/sessions/${sessionA}/computer/screen-lease/control/commands`,
    {
      leaseId: grant1.lease.leaseId,
      fencingEpoch: grant1.lease.fencingEpoch,
      requestId: randomUUID(),
      action: { kind: 'click', x: 1, y: 1 },
    },
    { 'X-Screen-Lease-Token': grant1.lease.token },
  );
  expect(lateAfterLostAck.status).toBe(409);

  // Reconnect with a new control lease (epoch 6).
  const grant2Res = await postJson(
    owner,
    `/api/groups/${encodeURIComponent(workspaceA)}/sessions/${sessionA}/computer/screen-lease/control`,
    {},
  );
  expect(grant2Res.status).toBe(201);
  const grant2 = (await grant2Res.json()) as any;
  expect(grant2.lease.fencingEpoch).toBe(6);

  // Retrying the same requestId on the new lease is REJECTED (409) and never replayed!
  const replayAttempt = await postJson(
    owner,
    `/api/groups/${encodeURIComponent(workspaceA)}/sessions/${sessionA}/computer/screen-lease/control/commands`,
    {
      leaseId: grant2.lease.leaseId,
      fencingEpoch: grant2.lease.fencingEpoch,
      requestId: reqId,
      action: { kind: 'type', text: 'do-not-replay' },
    },
    { 'X-Screen-Lease-Token': grant2.lease.token },
  );
  expect(replayAttempt.status).toBe(409);
  expect(((await replayAttempt.json()) as any).code).toBe(
    'COMMAND_UNCERTAIN_NO_REPLAY',
  );

  // Unit-level executeFencedScreenControlCommand also guarantees no replay on lost ACK / disconnect.
  const driverCalls: string[] = [];
  const driverReqId = randomUUID();
  await expect(
    lease.executeFencedScreenControlCommand({
      resourceId: nodeId,
      ownerId: owner,
      sessionId: sessionA,
      dotId: dotAId,
      leaseId: grant2.lease.leaseId,
      token: grant2.lease.token,
      fencingEpoch: grant2.lease.fencingEpoch,
      requestId: driverReqId,
      action: { kind: 'click', x: 50, y: 60 },
      dispatch: async ({ commandId }) => {
        driverCalls.push(commandId);
        throw new Error('transport lost ACK');
      },
    }),
  ).rejects.toThrow('transport lost ACK');
  expect(driverCalls).toHaveLength(1);
  expect(
    lease.getScreenCommandReceipt(nodeId, owner, driverCalls[0])?.state,
  ).toBe('uncertain');

  // Reconnect and retry the same requestId: dispatch callback MUST NOT run a second time.
  const grant3 = lease.acquireScreenControlLease({
    resourceId: nodeId,
    ownerId: owner,
    sessionId: sessionA,
    dotId: dotAId,
  });
  await expect(
    lease.executeFencedScreenControlCommand({
      resourceId: nodeId,
      ownerId: owner,
      sessionId: sessionA,
      dotId: dotAId,
      leaseId: grant3.leaseId,
      token: grant3.token,
      fencingEpoch: grant3.fencingEpoch,
      requestId: driverReqId,
      action: { kind: 'click', x: 50, y: 60 },
      dispatch: async ({ commandId }) => {
        driverCalls.push(commandId);
        return 'should-not-run';
      },
    }),
  ).rejects.toThrow('Uncertain screen command cannot be replayed');
  expect(driverCalls).toHaveLength(1);

  // Expiry: an in-flight command blocks silent lock expiry; once idle, expiry fences the lease.
  const t0 = 1_700_000_000_000;
  const timedLease = lease.acquireScreenControlLease({
    resourceId: nodeId,
    ownerId: owner,
    sessionId: sessionA,
    dotId: dotAId,
    preempt: true,
    ttlSeconds: 5,
    now: t0,
  });
  const inFlight = lease.beginScreenControlCommand({
    resourceId: nodeId,
    ownerId: owner,
    sessionId: sessionA,
    dotId: dotAId,
    leaseId: timedLease.leaseId,
    token: timedLease.token,
    fencingEpoch: timedLease.fencingEpoch,
    requestId: randomUUID(),
    action: { kind: 'move', x: 5, y: 5 },
    now: t0 + 1000,
  });
  // Past TTL while command is still 'dispatched': cannot steal without preempt / cannot silently expire!
  expect(() =>
    lease.acquireScreenControlLease({
      resourceId: nodeId,
      ownerId: owner,
      sessionId: sessionB,
      dotId: dotBId,
      preempt: false,
      now: t0 + 10_000,
    }),
  ).toThrow('In-flight screen control command is still running');
  // Complete the in-flight command before expiry, then advance clock past TTL: lease expires & fences.
  lease.ackScreenControlCommand({
    resourceId: nodeId,
    ownerId: owner,
    sessionId: sessionA,
    dotId: dotAId,
    leaseId: timedLease.leaseId,
    token: timedLease.token,
    fencingEpoch: timedLease.fencingEpoch,
    commandId: inFlight.commandId,
    outcome: 'completed',
    now: t0 + 2000,
  });
  expect(() =>
    lease.assertScreenControlLease({
      resourceId: nodeId,
      ownerId: owner,
      sessionId: sessionA,
      dotId: dotAId,
      leaseId: timedLease.leaseId,
      token: timedLease.token,
      fencingEpoch: timedLease.fencingEpoch,
      now: t0 + 6000,
    }),
  ).toThrow('Screen control lease expired');

  // Stop & device disconnect immediately fence active leases.
  const stopLease = lease.acquireScreenControlLease({
    resourceId: nodeId,
    ownerId: owner,
    sessionId: sessionA,
    dotId: dotAId,
  });
  const stopResult = lease.fenceScreenLeasesForSessionStop(sessionA, 'stop');
  expect(stopResult.fencedControlCount).toBe(1);
  expect(() =>
    lease.assertScreenControlLease({
      resourceId: nodeId,
      ownerId: owner,
      sessionId: sessionA,
      dotId: dotAId,
      leaseId: stopLease.leaseId,
      token: stopLease.token,
      fencingEpoch: stopLease.fencingEpoch,
    }),
  ).toThrow('Screen control lease revoked');

  // Heartbeat ready=false (disconnect) immediately fences active control lease.
  const dcLease = lease.acquireScreenControlLease({
    resourceId: nodeId,
    ownerId: owner,
    sessionId: sessionB,
    dotId: dotBId,
  });
  const dcInFlight = lease.beginScreenControlCommand({
    resourceId: nodeId,
    ownerId: owner,
    sessionId: sessionB,
    dotId: dotBId,
    leaseId: dcLease.leaseId,
    token: dcLease.token,
    fencingEpoch: dcLease.fencingEpoch,
    requestId: randomUUID(),
    action: { kind: 'scroll', deltaX: 0, deltaY: -120 },
  });
  device.heartbeatPersonalDevice(nodeId, manifestHash, false);
  expect(
    lease.getScreenCommandReceipt(nodeId, owner, dcInFlight.commandId)?.state,
  ).toBe('uncertain');
  expect(() =>
    lease.assertScreenControlLease({
      resourceId: nodeId,
      ownerId: owner,
      sessionId: sessionB,
      dotId: dotBId,
      leaseId: dcLease.leaseId,
      token: dcLease.token,
      fencingEpoch: dcLease.fencingEpoch,
    }),
  ).toThrow('Screen control lease is fenced in uncertain state');
});

test('human control lease blocks agent control and preempts active agent lease with monotonic epoch bump', async () => {
  device.heartbeatPersonalDevice(nodeId, manifestHash, true);

  // Human acquires control on sessionA.
  const humanGrant = lease.acquireScreenControlLease({
    resourceId: nodeId,
    ownerId: owner,
    sessionId: sessionA,
    dotId: dotAId,
  });

  // Agent cannot acquire screen control while human holds control.
  await expect(
    lease.withAgentScreenControl(
      {
        resourceId: nodeId,
        ownerId: owner,
        sessionId: sessionA,
        dotId: 'computer-task:req-mutex',
      },
      async () => 'should-not-run',
    ),
  ).rejects.toThrow('Screen control lease is held by another session');

  // Revoke human control; agent can acquire & release cleanly.
  const revoked = lease.revokeHumanScreenControlOnResume({
    resourceId: nodeId,
    ownerId: owner,
    reason: 'test_resume',
  });
  expect(revoked.revoked).toBe(true);
  expect(revoked.fencingEpoch).toBeGreaterThan(humanGrant.fencingEpoch);

  let agentRanEpoch = 0;
  await lease.withAgentScreenControl(
    {
      resourceId: nodeId,
      ownerId: owner,
      sessionId: sessionA,
      dotId: 'computer-task:req-mutex',
    },
    async (agentLease) => {
      expect(agentLease).not.toBeNull();
      agentRanEpoch = agentLease!.fencingEpoch;
      // Human acquiring control preempts the active agent lease immediately and bumps epoch.
      const preemptingHuman = lease.acquireScreenControlLease({
        resourceId: nodeId,
        ownerId: owner,
        sessionId: sessionA,
        dotId: dotAId,
      });
      expect(preemptingHuman.fencingEpoch).toBeGreaterThan(agentRanEpoch);
      // Agent's stale lease epoch is now rejected.
      expect(() =>
        lease.assertScreenControlLease({
          resourceId: nodeId,
          ownerId: owner,
          sessionId: sessionA,
          dotId: 'computer-task:req-mutex',
          leaseId: agentLease!.leaseId,
          token: agentLease!.token,
          fencingEpoch: agentLease!.fencingEpoch,
        }),
      ).toThrow('Stale screen fencing epoch');
    },
  );
});
