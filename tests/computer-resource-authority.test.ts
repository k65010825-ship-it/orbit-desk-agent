import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { serve } from '@hono/node-server';
import { once } from 'node:events';
import type { Server } from 'node:http';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'computer-authority-'));
vi.mock('../src/config.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  DATA_DIR: root,
  STORE_DIR: path.join(root, 'db'),
  GROUPS_DIR: path.join(root, 'groups'),
  WEB_SESSION_SECRET: 'fixture-computer-read-key',
}));
const db = await import('../src/db.js');
const device = await import('../src/personal-agent/device-store.js');
const protocol = await import('../src/personal-agent/device-protocol.js');
const settings =
  await import('../src/personal-agent/computer-capability-settings.js');
const sessions = await import('../src/personal-agent/mcp-session-store.js');
const authority =
  await import('../src/personal-agent/computer-resources/authority.js');
const auth = await import('../src/auth.js');
const web = await import('../src/web.js');
const routes = web.createAppForTest(
  {} as Parameters<typeof web.createAppForTest>[0],
);
let httpServer: Server;
let origin: string;
const cookies = new Map<string, string>();
const owner = randomUUID(),
  other = randomUUID(),
  session = randomUUID();
const server = `opendot_computer_${randomUUID().replaceAll('-', '')}`;
const tools = [
  'list_windows',
  'open_application',
  'observe_window',
  'act_on_window',
];
let grantId: string, consentId: string, nodeId: string;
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
    const token = auth.generateSessionToken();
    db.createUserSession({
      id: token,
      user_id: id,
      created_at: now,
      last_active_at: now,
      expires_at: new Date(Date.now() + 3600000).toISOString(),
      ip_address: null,
      user_agent: null,
    });
    cookies.set(id, `miniclaw_session=${auth.signSessionToken(token)}`);
    db.setRegisteredGroup(`web:${id}`, {
      name: id,
      folder: id,
      created_by: id,
      executionMode: 'host',
      added_at: now,
    });
    const profile = db.getOrCreateDefaultAgentProfile(id);
    db.assignWorkspaceAgentProfile(id, profile.id);
    fs.mkdirSync(path.join(root, 'groups', id), { recursive: true });
  }
  const dot = db.getOrCreateDefaultAgentProfile(owner);
  db.createAgent(
    {
      id: session,
      chat_jid: `web:${owner}`,
      group_folder: owner,
      name: 'fixture',
      kind: 'conversation',
      prompt: '',
      status: 'idle',
      created_by: owner,
      created_at: now,
      completed_at: null,
      result_summary: null,
      last_im_jid: null,
      spawned_from_jid: null,
    },
    { kind: 'pi-durable', providerId: 'fixture', configFingerprint: 'frozen' },
  );
  const readyDb = new Database(path.join(root, 'db/messages.db'));
  readyDb
    .prepare(
      "UPDATE product_session_runtimes SET state='ready' WHERE session_id=?",
    )
    .run(session);
  readyDb.close();
  const ticket = device.createDevicePairTicket(owner, randomUUID(), {
    name: 'fixture',
  });
  const declaration = 'a'.repeat(64);
  const joined = device.joinPersonalDevice({
    pair_code: ticket.pair_code,
    claim_request_id: randomUUID(),
    token_hash: protocol.deviceTextDigest(randomUUID()),
    manifest: {
      version: 2,
      capability: 'mcp',
      servers: [{ server_id: server, configuration_digest: declaration }],
    },
  });
  const approved = device.approvePersonalDevice(
    owner,
    joined.id,
    1,
    randomUUID(),
  );
  nodeId = approved.id;
  const folder = path.join(root, 'mcp-servers', owner);
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(
    path.join(folder, 'servers.json'),
    JSON.stringify({
      servers: {
        [server]: {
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
  settings.saveComputerCapability({
    version: 1,
    ownerId: owner,
    nodeId,
    serverId: server,
  });
  grantId = device.grantPersonalDeviceMcp(owner, nodeId, randomUUID(), {
    confirmed: true,
    expected_revision: approved.revision,
    workspace_jid: `web:${owner}`,
    session_id: session,
    dot_id: dot.id,
    server_id: server,
    declaration_digest: declaration,
    tools,
    ttl_seconds: 600,
    allow_images: false,
  }).grant_id;
  const selected = sessions
    .sessionMcpOptions(session, owner)
    .servers.find((entry) => entry.server_id === server)!;
  consentId = sessions.requestSessionMcpConsent(session, owner, {
    request_id: randomUUID(),
    server_id: server,
    configuration_digest: selected.configuration_digest,
    tools,
    ttl_seconds: 600,
    confirmed_startup_and_restart: true,
    device_grant_id: grantId,
  }).row.id;
  httpServer = serve({ fetch: routes.fetch, hostname: '127.0.0.1', port: 0 });
  await once(httpServer, 'listening');
  const address = httpServer.address();
  if (!address || typeof address === 'string')
    throw new Error('HTTP fixture unavailable');
  origin = `http://127.0.0.1:${address.port}`;
});
afterAll(async () => {
  if (httpServer)
    await new Promise<void>((resolve, reject) =>
      httpServer.close((error) => (error ? reject(error) : resolve())),
    );
  db.closeDatabase();
  fs.rmSync(root, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

async function read(
  actor?: string,
  selectedSession = session,
  jid = `web:${owner}`,
) {
  return fetch(
    `${origin}/api/groups/${encodeURIComponent(jid)}/sessions/${selectedSession}/computer`,
    { headers: actor ? { cookie: cookies.get(actor)! } : {} },
  );
}
test('HTTP projection authenticates owner, stays inert when disabled, and refuses collaboration Child', async () => {
  expect((await read()).status).toBe(401);
  expect((await read(other)).status).toBe(404);
  const evidence = new Database(path.join(root, 'db/messages.db'), {
    readonly: true,
  });
  const counts = () => ({
    commands: evidence
      .prepare('SELECT COUNT(*) AS n FROM device_commands')
      .get(),
    grants: evidence
      .prepare('SELECT COUNT(*) AS n FROM device_mcp_capability_grants')
      .get(),
    consents: evidence
      .prepare('SELECT COUNT(*) AS n FROM product_mcp_session_consents')
      .get(),
  });
  const before = counts();
  process.env.MINICLAW_DEVICE_NODES = 'false';
  try {
    const disabled = await read(owner);
    expect(disabled.status).toBe(200);
    expect(await disabled.json()).toEqual({
      version: 1,
      computer: null,
      authorization: null,
      screenLease: null,
    });
  } finally {
    process.env.MINICLAW_DEVICE_NODES = 'true';
  }
  expect(counts()).toEqual(before);
  evidence.close();
  const starting = await read(owner);
  expect(starting.status).toBe(200);
  expect(await starting.json()).toMatchObject({
    version: 1,
    computer: {
      binding: { sessionId: session },
      resource: {
        capabilities: {
          view: 'unsupported',
          control: 'unsupported',
          suspend: 'unsupported',
          destroy: 'unsupported',
        },
      },
    },
    authorization: null,
  });
  const child = randomUUID();
  const now = new Date().toISOString();
  const childJid = `web:${randomUUID()}`;
  const childFolder = randomUUID();
  db.setRegisteredGroup(childJid, {
    name: 'child',
    folder: childFolder,
    created_by: owner,
    executionMode: 'host',
    added_at: now,
  });
  db.createAgent(
    {
      id: child,
      chat_jid: childJid,
      group_folder: childFolder,
      name: 'child',
      kind: 'conversation',
      prompt: '',
      status: 'idle',
      created_by: owner,
      created_at: now,
      completed_at: null,
      result_summary: null,
      last_im_jid: null,
      spawned_from_jid: null,
    },
    { kind: 'pi-durable', providerId: 'fixture', configFingerprint: 'frozen' },
  );
  const sqlite = new Database(path.join(root, 'db/messages.db'));
  sqlite
    .prepare(
      "UPDATE product_session_runtimes SET state='ready' WHERE session_id=?",
    )
    .run(child);
  sqlite
    .prepare(
      "INSERT INTO collaboration_threads(thread_id,root_session_id,parent_session_id,owner_user_id,workspace_jid,profile_id,depth,status,created_at) VALUES(?,?,?,?,?,?,1,'ready',?)",
    )
    .run(
      child,
      session,
      session,
      owner,
      childJid,
      db.getOrCreateDefaultAgentProfile(owner).id,
      now,
    );
  sqlite.close();
  expect((await read(owner, child, childJid)).status).toBe(404);
});

test('live stored owner, Dot, consent and grant determine binding and revoke fences the snapshot', async () => {
  expect(() =>
    authority.resolveComputerExecutionBinding(session, owner, consentId),
  ).toThrow(); // starting is not active
  const sqlite = new Database(path.join(root, 'db/messages.db'));
  sqlite
    .prepare(
      "UPDATE product_mcp_session_consents SET state='active',catalog_json='[]' WHERE id=?",
    )
    .run(consentId);
  sqlite.close();
  const binding = authority.resolveComputerExecutionBinding(
    session,
    owner,
    consentId,
  );
  expect(binding).toMatchObject({
    sessionId: session,
    resourceId: nodeId,
    consentId,
    deviceGrantId: grantId,
    observe: true,
    act: true,
    images: false,
  });
  expect(() =>
    authority.resolveComputerExecutionBinding(session, other, consentId),
  ).toThrow();
  expect(() =>
    authority.assertComputerExecutionBinding(owner, {
      ...binding,
      images: true,
    }),
  ).toThrow();
  authority.assertComputerExecutionBinding(owner, binding);
  const response = await read(owner);
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('private, no-store');
  const projection = (await response.json()) as any;
  expect(projection.authorization).toMatchObject({
    state: 'active',
    observe: true,
    act: true,
    images: false,
  });
  expect(JSON.stringify(projection)).not.toContain(consentId);
  expect(JSON.stringify(projection)).not.toContain(grantId);
  const otherDot = db.createAgentProfile({
    ownerUserId: owner,
    name: 'another Dot',
  });
  db.assignWorkspaceAgentProfile(owner, otherDot.id);
  const changedDot = await read(owner);
  expect(changedDot.status).toBe(200);
  expect(((await changedDot.json()) as any).authorization).toBeNull();
  db.assignWorkspaceAgentProfile(
    owner,
    db.getOrCreateDefaultAgentProfile(owner).id,
  );
  settings.saveComputerCapability({
    version: 1,
    ownerId: owner,
    nodeId: randomUUID(),
    serverId: server,
  });
  expect(() =>
    authority.assertComputerExecutionBinding(owner, binding),
  ).toThrow();
  settings.saveComputerCapability({
    version: 1,
    ownerId: owner,
    nodeId,
    serverId: server,
  });
  authority.assertComputerExecutionBinding(owner, binding);
  device.revokePersonalDeviceMcpGrant(owner, grantId, randomUUID());
  expect(((await (await read(owner)).json()) as any).authorization).toBeNull();
  expect(() =>
    authority.assertComputerExecutionBinding(owner, binding),
  ).toThrow();
});
