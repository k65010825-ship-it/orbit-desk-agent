import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { serve } from '@hono/node-server';
import { once } from 'node:events';
import type { Server } from 'node:http';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'computer-home-'));
vi.mock('../src/config.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  DATA_DIR: root,
  STORE_DIR: path.join(root, 'db'),
  GROUPS_DIR: path.join(root, 'groups'),
}));
const db = await import('../src/db.js');
const auth = await import('../src/auth.js');
const routes = (await import('../src/routes/computer-homes.js')).default;
const homes =
  await import('../src/personal-agent/computer-resources/home-store.js');
const owner = randomUUID(),
  other = randomUUID(),
  session = randomUUID(),
  otherSession = randomUUID(),
  sibling = randomUUID();
const now = new Date().toISOString();
const cookies = new Map<string, string>();
let httpServer: Server;
let httpOrigin: string;
function setupSession(id: string, actor: string) {
  db.createUser({
    id: actor,
    username: actor,
    display_name: actor,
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
    user_id: actor,
    created_at: now,
    last_active_at: now,
    expires_at: new Date(Date.now() + 3600000).toISOString(),
    ip_address: null,
    user_agent: null,
  });
  cookies.set(actor, `miniclaw_session=${auth.signSessionToken(token)}`);
  db.setRegisteredGroup(`web:${actor}`, {
    name: actor,
    folder: actor,
    created_by: actor,
    executionMode: 'container',
    added_at: now,
  });
  const dot = db.getOrCreateDefaultAgentProfile(actor);
  db.assignWorkspaceAgentProfile(actor, dot.id);
  db.createAgent(
    {
      id,
      chat_jid: `web:${actor}`,
      group_folder: actor,
      name: 'fixture',
      kind: 'conversation',
      prompt: '',
      status: 'idle',
      created_by: actor,
      created_at: now,
      completed_at: null,
      result_summary: null,
      last_im_jid: null,
      spawned_from_jid: null,
    },
    { kind: 'pi-coding-agent' },
  );
}
beforeAll(async () => {
  db.initDatabase();
  setupSession(session, owner);
  setupSession(otherSession, other);
  db.createAgent(
    {
      id: sibling,
      chat_jid: `web:${owner}`,
      group_folder: owner,
      name: 'sibling',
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
    { kind: 'pi-coding-agent' },
  );
  httpServer = serve({ fetch: routes.fetch, hostname: '127.0.0.1', port: 0 });
  await once(httpServer, 'listening');
  const address = httpServer.address();
  if (!address || typeof address === 'string')
    throw new Error('HTTP fixture unavailable');
  httpOrigin = `http://127.0.0.1:${address.port}`;
});
afterAll(async () => {
  await new Promise<void>((resolve, reject) =>
    httpServer.close((error) => (error ? reject(error) : resolve())),
  );
  db.closeDatabase();
  fs.rmSync(root, { recursive: true, force: true });
});
test('v117 upgrades with a backup and no Home adoption', () => {
  db.closeDatabase();
  const filename = path.join(root, 'db/messages.db');
  const old = new Database(filename);
  old.exec(
    "DROP TABLE computer_home_resources; DROP TABLE computer_home_checkpoints; DROP TABLE computer_homes; UPDATE router_state SET value='117' WHERE key='schema_version'",
  );
  old.close();
  db.initDatabase();
  const current = new Database(filename, { readonly: true });
  expect(
    current.prepare('SELECT COUNT(*) AS n FROM computer_homes').get(),
  ).toEqual({ n: 0 });
  expect(current.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  current.close();
  expect(
    fs
      .readdirSync(path.join(root, 'db/migration-backups'))
      .some((name) =>
        name.startsWith(`messages-v117-to-v${db.CURRENT_SCHEMA_VERSION}-`),
      ),
  ).toBe(true);
});
test('v118 upgrade preserves Home ciphertext and installs resource fencing', () => {
  const home = homes.createComputerHome(session, owner, randomUUID(), true);
  homes.checkpointComputerHome(session, owner, home.id, 0, randomUUID(), [
    { path: 'before.txt', data: Buffer.from('before-upgrade') },
  ]);
  db.closeDatabase();
  const old = new Database(path.join(root, 'db/messages.db'));
  old.exec(
    "DROP TABLE computer_home_resources; UPDATE router_state SET value='118' WHERE key='schema_version'",
  );
  old.close();
  db.initDatabase();
  expect(
    homes
      .readComputerHomeCheckpoint(session, owner, home.id, 1)
      .files[0].data.toString(),
  ).toBe('before-upgrade');
  const fence = homes.claimComputerHomeFence(session, owner, home.id);
  homes.releaseComputerHomeFence(fence);
  expect(
    fs
      .readdirSync(path.join(root, 'db/migration-backups'))
      .some((name) =>
        name.startsWith(`messages-v118-to-v${db.CURRENT_SCHEMA_VERSION}-`),
      ),
  ).toBe(true);
  db.closeDatabase();
  const v119 = new Database(path.join(root, 'db/messages.db'));
  v119
    .prepare(
      'INSERT INTO routine_confirmation_receipts(owner_user_id,request_id,preview_id,preview_digest,goal_id,task_id,created_at) VALUES(?,?,?,?,?,?,?)',
    )
    .run(
      owner,
      'request-fixture',
      'a'.repeat(32),
      'b'.repeat(64),
      'goal-fixture',
      'task-fixture',
      now,
    );
  v119.exec(
    "DROP TABLE computer_home_resources; UPDATE router_state SET value='119' WHERE key='schema_version'",
  );
  v119.close();
  db.initDatabase();
  expect(
    homes
      .readComputerHomeCheckpoint(session, owner, home.id, 1)
      .files[0].data.toString(),
  ).toBe('before-upgrade');
  const current = new Database(path.join(root, 'db/messages.db'), {
    readonly: true,
  });
  expect(
    current
      .prepare(
        'SELECT goal_id,task_id FROM routine_confirmation_receipts WHERE owner_user_id=?',
      )
      .get(owner),
  ).toEqual({ goal_id: 'goal-fixture', task_id: 'task-fixture' });
  expect(current.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  current.close();
  const backups = fs
    .readdirSync(path.join(root, 'db/migration-backups'))
    .filter((name) =>
      name.startsWith(`messages-v119-to-v${db.CURRENT_SCHEMA_VERSION}-`),
    );
  expect(backups).toHaveLength(1);
  const backup = new Database(
    path.join(root, 'db/migration-backups', backups[0]),
    { readonly: true },
  );
  expect(
    backup
      .prepare("SELECT value FROM router_state WHERE key='schema_version'")
      .get(),
  ).toEqual({ value: '119' });
  expect(
    backup
      .prepare(
        'SELECT goal_id FROM routine_confirmation_receipts WHERE owner_user_id=?',
      )
      .get(owner),
  ).toEqual({ goal_id: 'goal-fixture' });
  expect(
    backup
      .prepare(
        'SELECT COUNT(*) AS n FROM computer_home_checkpoints WHERE home_id=?',
      )
      .get(home.id),
  ).toEqual({ n: 1 });
  backup.close();
});

test('a key sync failure prevents the first checkpoint commit', () => {
  const home = homes.createComputerHome(session, owner, randomUUID(), true);
  const failure = vi.spyOn(fs, 'fsyncSync').mockImplementation(() => {
    throw new Error('fixture sync failure');
  });
  try {
    expect(() =>
      homes.checkpointComputerHome(session, owner, home.id, 0, randomUUID(), [
        { path: 'file', data: Buffer.from('x') },
      ]),
    ).toThrow();
  } finally {
    failure.mockRestore();
  }
  const sqlite = new Database(path.join(root, 'db/messages.db'), {
    readonly: true,
  });
  expect(
    sqlite
      .prepare('SELECT revision FROM computer_homes WHERE id=?')
      .get(home.id),
  ).toEqual({ revision: 0 });
  expect(
    sqlite
      .prepare(
        'SELECT COUNT(*) AS n FROM computer_home_checkpoints WHERE home_id=?',
      )
      .get(home.id),
  ).toEqual({ n: 0 });
  sqlite.close();
});

test('confirmed private Home preserves encrypted revisions, scope and idempotent receipts across restart', () => {
  const createId = randomUUID();
  expect(() =>
    homes.createComputerHome(session, owner, createId, false),
  ).toThrow();
  const home = homes.createComputerHome(session, owner, createId, true);
  expect(homes.createComputerHome(session, owner, createId, true)).toEqual(
    home,
  );
  const request = randomUUID();
  const files = [
    {
      path: 'profile/settings.txt',
      data: Buffer.from('private-cookie-fixture'),
    },
  ];
  const first = homes.checkpointComputerHome(
    session,
    owner,
    home.id,
    0,
    request,
    files,
  );
  expect(homes.createComputerHome(session, owner, createId, true)).toEqual(
    home,
  );
  expect(
    homes.checkpointComputerHome(session, owner, home.id, 0, request, files),
  ).toEqual(first);
  expect(() =>
    homes.checkpointComputerHome(session, owner, home.id, 0, request, [
      { path: 'x', data: Buffer.from('changed') },
    ]),
  ).toThrow();
  expect(() =>
    homes.checkpointComputerHome(
      session,
      owner,
      home.id,
      0,
      randomUUID(),
      files,
    ),
  ).toThrow();
  expect(() =>
    homes.checkpointComputerHome(session, owner, home.id, 1, randomUUID(), [
      { path: '../escape', data: Buffer.from('x') },
    ]),
  ).toThrow();
  expect(() =>
    homes.checkpointComputerHome(session, owner, home.id, 1, randomUUID(), [
      { path: 'x', data: Buffer.alloc(128 * 1024 + 1) },
    ]),
  ).toThrow();
  expect(() =>
    homes.checkpointComputerHome(session, owner, home.id, 1, randomUUID(), [
      { path: 'Folder', data: Buffer.from('x') },
      { path: 'folder/child', data: Buffer.from('y') },
    ]),
  ).toThrow();
  expect(() =>
    homes.checkpointComputerHome(session, owner, home.id, 1, randomUUID(), [
      { path: 'Name', data: Buffer.from('x') },
      { path: 'name', data: Buffer.from('y') },
    ]),
  ).toThrow();
  expect(() =>
    homes.readComputerHomeCheckpoint(otherSession, other, home.id, 1),
  ).toThrow();
  expect(() =>
    homes.readComputerHomeCheckpoint(sibling, owner, home.id, 1),
  ).toThrow();
  db.updateAgentContextInfo(session, { source_kind: 'feishu_thread' });
  expect(() =>
    homes.readComputerHomeCheckpoint(session, owner, home.id, 1),
  ).toThrow();
  db.updateAgentContextInfo(session, { source_kind: 'manual' });
  const otherDot = db.createAgentProfile({
    ownerUserId: owner,
    name: 'Other Dot',
  });
  db.assignWorkspaceAgentProfile(owner, otherDot.id);
  expect(() =>
    homes.readComputerHomeCheckpoint(session, owner, home.id, 1),
  ).toThrow();
  db.assignWorkspaceAgentProfile(
    owner,
    db.getOrCreateDefaultAgentProfile(owner).id,
  );
  expect(() =>
    homes.createComputerHome(sibling, owner, createId, true),
  ).toThrow();
  expect(() =>
    homes.readComputerHomeCheckpoint(session, other, home.id, 1),
  ).toThrow();
  const otherHome = homes.createComputerHome(
    otherSession,
    other,
    randomUUID(),
    true,
  );
  const sqlite = new Database(path.join(root, 'db/messages.db'));
  const row = sqlite
    .prepare(
      'SELECT sealed,digest FROM computer_home_checkpoints WHERE home_id=?',
    )
    .get(home.id) as { sealed: string; digest: string };
  expect(row.sealed).not.toContain('private-cookie-fixture');
  expect(row.digest).toBe(
    createHash('sha256').update(row.sealed).digest('hex'),
  );
  const plaintext = JSON.stringify({
    version: 1,
    files: [
      {
        path: files[0].path,
        data: files[0].data.toString('base64'),
        size: files[0].data.length,
        digest: createHash('sha256').update(files[0].data).digest('hex'),
      },
    ],
  });
  expect(row.digest).not.toBe(
    createHash('sha256').update(plaintext).digest('hex'),
  );

  sqlite
    .prepare(
      'INSERT INTO computer_home_checkpoints(home_id,revision,request_id,digest,sealed,created_at) VALUES(?,?,?,?,?,?)',
    )
    .run(otherHome.id, 1, randomUUID(), row.digest, row.sealed, Date.now());
  sqlite
    .prepare('UPDATE computer_homes SET revision=1 WHERE id=?')
    .run(otherHome.id);
  expect(() =>
    homes.readComputerHomeCheckpoint(otherSession, other, otherHome.id, 1),
  ).toThrow();
  expect(() =>
    sqlite
      .prepare(
        "UPDATE computer_home_checkpoints SET sealed='bad' WHERE home_id=?",
      )
      .run(home.id),
  ).toThrow();
  sqlite.close();
  const keyPath = path.join(root, 'config/claude-provider.key');
  const key = fs.readFileSync(keyPath);
  try {
    fs.unlinkSync(keyPath);
    expect(() =>
      homes.readComputerHomeCheckpoint(session, owner, home.id, 1),
    ).toThrow();
    expect(() =>
      homes.checkpointComputerHome(
        session,
        owner,
        home.id,
        1,
        randomUUID(),
        files,
      ),
    ).toThrow();
    expect(fs.existsSync(keyPath)).toBe(false);
    fs.writeFileSync(keyPath, Buffer.alloc(32, 42).toString('hex') + '\n', {
      mode: 0o600,
    });
    expect(() =>
      homes.readComputerHomeCheckpoint(session, owner, home.id, 1),
    ).toThrow();
    expect(() =>
      homes.checkpointComputerHome(
        session,
        owner,
        home.id,
        1,
        randomUUID(),
        files,
      ),
    ).toThrow();
  } finally {
    fs.writeFileSync(keyPath, key, { mode: 0o600 });
  }
  db.closeDatabase();
  db.initDatabase();
  expect(
    homes.readComputerHomeCheckpoint(session, owner, home.id, 1).files,
  ).toEqual(files);
  const keyFile = path.join(root, 'config/claude-provider.key');
  const exists = fs.existsSync;
  const race = vi
    .spyOn(fs, 'existsSync')
    .mockImplementation((file) => (file === keyFile ? false : exists(file)));
  expect(
    homes.checkpointComputerHome(session, owner, home.id, 1, randomUUID(), [
      { path: 'next.txt', data: Buffer.from('next') },
    ]).revision,
  ).toBe(2);
  race.mockRestore();
  expect(
    homes.readComputerHomeCheckpoint(session, owner, home.id, 1).files,
  ).toEqual(files);
  expect(() => homes.revokeComputerHome(other, home.id)).toThrow();
  db.assignWorkspaceAgentProfile(owner, otherDot.id);
  expect(homes.revokeComputerHome(owner, home.id)).toEqual({
    id: home.id,
    state: 'revoked',
  });
  expect(homes.revokeComputerHome(owner, home.id)).toEqual({
    id: home.id,
    state: 'revoked',
  });
  db.assignWorkspaceAgentProfile(
    owner,
    db.getOrCreateDefaultAgentProfile(owner).id,
  );
  expect(() =>
    homes.readComputerHomeCheckpoint(session, owner, home.id, 1),
  ).toThrow();
  expect(() =>
    homes.checkpointComputerHome(
      session,
      owner,
      home.id,
      2,
      randomUUID(),
      files,
    ),
  ).toThrow();
});

test('authenticated Home API is opt-in, enforces real Session ownership and terminal revoke', async () => {
  const request = (url: string, actor?: string, body?: unknown) =>
    fetch(httpOrigin + url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(actor ? { cookie: cookies.get(actor)! } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  const body = { request_id: randomUUID(), confirmed: true };
  try {
    delete process.env.MINICLAW_EXPERIMENTAL_COMPUTER_HOME;
    expect((await request(`/sessions/${session}`, owner, body)).status).toBe(
      404,
    );
    process.env.MINICLAW_EXPERIMENTAL_COMPUTER_HOME = 'true';
    expect(
      (await request(`/sessions/${session}`, undefined, body)).status,
    ).toBe(401);
    expect((await request(`/sessions/${session}`, other, body)).status).toBe(
      409,
    );
    expect(
      (
        await request(`/sessions/${session}`, owner, {
          ...body,
          confirmed: false,
        })
      ).status,
    ).toBe(400);
    const created = await request(`/sessions/${session}`, owner, body);
    expect(created.status).toBe(201);
    const home = ((await created.json()) as { home: { id: string } }).home;
    expect((await request(`/${home.id}/revoke`, other)).status).toBe(404);
    expect((await request(`/${home.id}/revoke`, owner)).status).toBe(200);
    expect((await request(`/sessions/${session}`, owner, body)).status).toBe(
      409,
    );
  } finally {
    delete process.env.MINICLAW_EXPERIMENTAL_COMPUTER_HOME;
  }
});

test('deleting the original Session retains encrypted Home data and owner can revoke it', async () => {
  const home = homes.createComputerHome(sibling, owner, randomUUID(), true);
  homes.checkpointComputerHome(sibling, owner, home.id, 0, randomUUID(), [
    { path: 'private.txt', data: Buffer.from('synthetic') },
  ]);
  const fence = homes.claimComputerHomeFence(sibling, owner, home.id);
  db.deleteAgent(sibling);
  expect(() => homes.assertComputerHomeFence(fence)).toThrow();
  const afterDelete = new Database(path.join(root, 'db/messages.db'), {
    readonly: true,
  });
  expect(
    afterDelete
      .prepare('SELECT state FROM computer_homes WHERE id=?')
      .get(home.id),
  ).toEqual({ state: 'revoked' });
  expect(
    afterDelete
      .prepare('SELECT state FROM computer_home_resources WHERE home_id=?')
      .get(home.id),
  ).toEqual({ state: 'revoked' });
  afterDelete.close();
  expect(() =>
    homes.readComputerHomeCheckpoint(sibling, owner, home.id, 1),
  ).toThrow();
  process.env.MINICLAW_EXPERIMENTAL_COMPUTER_HOME = 'true';
  try {
    const post = (url: string, actor: string, body?: unknown) =>
      fetch(httpOrigin + url, {
        method: 'POST',
        headers: {
          cookie: cookies.get(actor)!,
          'content-type': 'application/json',
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    expect(
      (
        await post(`/sessions/${sibling}`, owner, {
          request_id: randomUUID(),
          confirmed: true,
        })
      ).status,
    ).toBe(409);
    expect((await post(`/${home.id}/revoke`, other)).status).toBe(404);
    expect((await post(`/${home.id}/revoke`, owner)).status).toBe(200);
  } finally {
    delete process.env.MINICLAW_EXPERIMENTAL_COMPUTER_HOME;
  }
  expect(homes.revokeComputerHome(owner, home.id)).toEqual({
    id: home.id,
    state: 'revoked',
  });
  const sqlite = new Database(path.join(root, 'db/messages.db'), {
    readonly: true,
  });
  expect(
    sqlite
      .prepare(
        'SELECT COUNT(*) AS n FROM computer_home_checkpoints WHERE home_id=?',
      )
      .get(home.id),
  ).toEqual({ n: 1 });
  sqlite.close();
});

test('Home fences serialize access and terminal revoke invalidates the old epoch', () => {
  const home = homes.createComputerHome(session, owner, randomUUID(), true);
  expect(() => homes.claimComputerHomeFence(session, other, home.id)).toThrow();
  const fence = homes.claimComputerHomeFence(session, owner, home.id);
  expect(() => homes.claimComputerHomeFence(session, owner, home.id)).toThrow();
  expect(() =>
    homes.assertComputerHomeFence({ ...fence, token: randomUUID() }),
  ).toThrow();
  homes.releaseComputerHomeFence(fence);
  expect(() => homes.assertComputerHomeFence(fence)).toThrow();
  const next = homes.claimComputerHomeFence(session, owner, home.id);
  expect(next.epoch).toBeGreaterThan(fence.epoch);
  homes.revokeComputerHome(owner, home.id);
  expect(() => homes.assertComputerHomeFence(next)).toThrow();
  expect(() => homes.releaseComputerHomeFence(next)).toThrow();
  expect(() => homes.claimComputerHomeFence(session, owner, home.id)).toThrow();
});

test('a crashed holder with a dispatched operation cannot be recovered by an empty scan', async () => {
  const { spawnSync } = await import('node:child_process');
  const { pathToFileURL } = await import('node:url');
  const home = homes.createComputerHome(session, owner, randomUUID(), true);
  const childRoot = path.join(root, 'uncertain-holder');
  fs.mkdirSync(childRoot);
  fs.symlinkSync(root, path.join(childRoot, 'data'));
  const dbUrl = pathToFileURL(path.join(process.cwd(), 'src/db.ts')).href;
  const homeUrl = pathToFileURL(
    path.join(
      process.cwd(),
      'src/personal-agent/computer-resources/home-store.ts',
    ),
  ).href;
  const script = `const db = await import(${JSON.stringify(dbUrl)}); const h = await import(${JSON.stringify(homeUrl)}); db.initDatabase(); const f=h.claimComputerHomeFence(${JSON.stringify(session)}, ${JSON.stringify(owner)}, ${JSON.stringify(home.id)}); h.beginComputerHomeOperation(f); process.kill(process.pid, 'SIGKILL');`;
  const child = spawnSync(
    process.execPath,
    [
      '--import',
      path.join(process.cwd(), 'node_modules/tsx/dist/loader.mjs'),
      '--input-type=module',
      '-e',
      script,
    ],
    { cwd: childRoot, timeout: 30000, encoding: 'utf8' },
  );
  expect(child.signal).toBe('SIGKILL');
  const reader = new Database(path.join(root, 'db/messages.db'), {
    readonly: true,
  });
  const row = reader
    .prepare(
      'SELECT epoch,pending_operation FROM computer_home_resources WHERE home_id=?',
    )
    .get(home.id) as { epoch: number; pending_operation: string };
  reader.close();
  expect(row.pending_operation).toBeTruthy();
  const verify = vi.fn();
  expect(() =>
    homes.recoverComputerHomeFenceAfterStop(
      session,
      owner,
      home.id,
      row.epoch,
      verify,
    ),
  ).toThrow();
  expect(verify).not.toHaveBeenCalled();
}, 30000);

test.skipIf(process.env.RUN_HOME_DOCKER_ADAPTER !== 'true')(
  'managed Docker restore publishes a fresh verified volume and revocation fences future restore',
  async () => {
    const { execFileSync } = await import('node:child_process');
    const {
      restoreComputerHomeDocker,
      checkpointComputerHomeDocker,
      releaseComputerHomeDockerFence,
      recoverComputerHomeDockerFence,
    } = await import('../src/personal-agent/computer-resources/home-docker.js');
    const imageId = process.env.HOME_HELPER_IMAGE_ID!;
    const context = process.env.OPENDOT_DOCKER_CONTEXT;
    if (!context || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(context))
      throw new Error('Explicit OPENDOT_DOCKER_CONTEXT is required');
    const realDocker = fs.realpathSync(
      execFileSync('which', ['docker'], { encoding: 'utf8' }).trim(),
    );
    const run = (args: string[]) =>
      execFileSync(
        'docker',
        [...(context ? ['--context', context] : []), ...args],
        { encoding: 'utf8', timeout: 30000 },
      );
    const home = homes.createComputerHome(session, owner, randomUUID(), true);
    homes.checkpointComputerHome(session, owner, home.id, 0, randomUUID(), [
      { path: 'nested/check.txt', data: Buffer.from('synthetic-docker-home') },
    ]);
    const fence = homes.claimComputerHomeFence(session, owner, home.id);
    const volumes: string[] = [];
    try {
      const first = restoreComputerHomeDocker(fence, 1, {
        imageId,
        uid: 1000,
        gid: 1000,
        context,
      });
      volumes.push(first.volumeId);
      expect(() =>
        recoverComputerHomeDockerFence(session, owner, home.id, fence.epoch, {
          imageId,
          uid: 1000,
          gid: 1000,
          context,
        }),
      ).toThrow('holder still active');
      expect(
        run([
          'run',
          '--rm',
          '--network',
          'none',
          '--pull',
          'never',
          '--user',
          '1000:1000',
          '--mount',
          `type=volume,src=${first.volumeId},dst=/target`,
          imageId,
          'cat',
          '/target/home/nested/check.txt',
        ]),
      ).toBe('synthetic-docker-home');
      const active = run([
        'run',
        '-d',
        '--network',
        'none',
        '--pull',
        'never',
        '--user',
        '1000:1000',
        '--mount',
        `type=volume,src=${first.volumeId},dst=/target`,
        imageId,
        'sleep',
        '30',
      ]).trim();
      try {
        expect(() =>
          checkpointComputerHomeDocker(fence, 1, randomUUID(), {
            imageId,
            uid: 1000,
            gid: 1000,
            context,
          }),
        ).toThrow('container still attached');
        expect(() =>
          restoreComputerHomeDocker(fence, 1, {
            imageId,
            uid: 1000,
            gid: 1000,
            context,
          }),
        ).toThrow('container still attached');
        expect(() => homes.releaseComputerHomeFence(fence)).toThrow(
          'stop verification required',
        );
        expect(() =>
          releaseComputerHomeDockerFence(fence, {
            imageId,
            uid: 1000,
            gid: 1000,
            context,
          }),
        ).toThrow('container still attached');
        run(['stop', active]);
        expect(() =>
          releaseComputerHomeDockerFence(fence, {
            imageId,
            uid: 1000,
            gid: 1000,
            context,
          }),
        ).toThrow('container still attached');
        expect(() =>
          checkpointComputerHomeDocker(fence, 1, randomUUID(), {
            imageId,
            uid: 1000,
            gid: 1000,
            context,
          }),
        ).toThrow('container still attached');
        expect(
          homes
            .readComputerHomeCheckpoint(session, owner, home.id, 1)
            .files[0].data.toString(),
        ).toBe('synthetic-docker-home');
      } finally {
        run(['rm', '-f', active]);
      }
      run([
        'run',
        '--rm',
        '--network',
        'none',
        '--pull',
        'never',
        '--user',
        '1000:1000',
        '--mount',
        `type=volume,src=${first.volumeId},dst=/target`,
        imageId,
        'sh',
        '-c',
        'printf changed-docker-home > /target/home/nested/check.txt',
      ]);
      const captured = checkpointComputerHomeDocker(fence, 1, randomUUID(), {
        imageId,
        uid: 1000,
        gid: 1000,
        context,
      });
      expect(captured.revision).toBe(2);
      expect(
        homes
          .readComputerHomeCheckpoint(session, owner, home.id, 2)
          .files[0].data.toString(),
      ).toBe('changed-docker-home');
      run([
        'run',
        '--rm',
        '--network',
        'none',
        '--pull',
        'never',
        '--user',
        '1000:1000',
        '--mount',
        `type=volume,src=${first.volumeId},dst=/target`,
        imageId,
        'ln',
        '-s',
        '/etc/passwd',
        '/target/home/nested/invalid-link',
      ]);
      expect(() =>
        checkpointComputerHomeDocker(fence, 2, randomUUID(), {
          imageId,
          uid: 1000,
          gid: 1000,
          context,
        }),
      ).toThrow();
      expect(
        homes
          .readComputerHomeCheckpoint(session, owner, home.id, 2)
          .files[0].data.toString(),
      ).toBe('changed-docker-home');
      run([
        'run',
        '--rm',
        '--network',
        'none',
        '--pull',
        'never',
        '--user',
        '1000:1000',
        '--mount',
        `type=volume,src=${first.volumeId},dst=/target`,
        imageId,
        'rm',
        '/target/home/nested/invalid-link',
      ]);
      expect(() =>
        restoreComputerHomeDocker(fence, 99, {
          imageId,
          uid: 1000,
          gid: 1000,
          context,
        }),
      ).toThrow();
      expect(homes.assertComputerHomeFence(fence).volumeId).toBe(
        first.volumeId,
      );
      const second = restoreComputerHomeDocker(fence, 2, {
        imageId,
        uid: 1000,
        gid: 1000,
        context,
      });
      volumes.push(second.volumeId);
      expect(second.volumeId).not.toBe(first.volumeId);
      expect(run(['volume', 'inspect', first.volumeId])).toContain(
        first.volumeId,
      );
      releaseComputerHomeDockerFence(fence, {
        imageId,
        uid: 1000,
        gid: 1000,
        context,
      });
      expect(() => homes.assertComputerHomeFence(fence)).toThrow();
      const { spawnSync } = await import('node:child_process');
      const { pathToFileURL } = await import('node:url');
      const childRoot = path.join(root, 'crashed-holder');
      fs.mkdirSync(childRoot);
      fs.symlinkSync(root, path.join(childRoot, 'data'));
      const dbUrl = pathToFileURL(path.join(process.cwd(), 'src/db.ts')).href;
      const homeUrl = pathToFileURL(
        path.join(
          process.cwd(),
          'src/personal-agent/computer-resources/home-store.ts',
        ),
      ).href;
      const script = `const db = await import(${JSON.stringify(dbUrl)}); const h = await import(${JSON.stringify(homeUrl)}); db.initDatabase(); h.claimComputerHomeFence(${JSON.stringify(session)}, ${JSON.stringify(owner)}, ${JSON.stringify(home.id)}); process.kill(process.pid, 'SIGKILL');`;
      const child = spawnSync(
        process.execPath,
        [
          '--import',
          path.join(process.cwd(), 'node_modules/tsx/dist/loader.mjs'),
          '--input-type=module',
          '-e',
          script,
        ],
        { cwd: childRoot, timeout: 30000, encoding: 'utf8' },
      );
      expect(child.signal).toBe('SIGKILL');
      const dbReader = new Database(path.join(root, 'db/messages.db'), {
        readonly: true,
      });
      const crashed = dbReader
        .prepare(
          'SELECT epoch,holder_pid FROM computer_home_resources WHERE home_id=?',
        )
        .get(home.id) as { epoch: number; holder_pid: number };
      dbReader.close();
      expect(crashed.epoch).toBeGreaterThan(fence.epoch);
      const activeAfterCrash = run([
        'run',
        '-d',
        '--network',
        'none',
        '--pull',
        'never',
        '--user',
        '1000:1000',
        '--mount',
        `type=volume,src=${second.volumeId},dst=/target`,
        imageId,
        'sleep',
        '30',
      ]).trim();
      try {
        expect(() =>
          recoverComputerHomeDockerFence(
            session,
            other,
            home.id,
            crashed.epoch,
            { imageId, uid: 1000, gid: 1000, context },
          ),
        ).toThrow();
        expect(() =>
          recoverComputerHomeDockerFence(
            session,
            owner,
            home.id,
            crashed.epoch,
            { imageId, uid: 1000, gid: 1000, context },
          ),
        ).toThrow('container still attached');
      } finally {
        run(['rm', '-f', activeAfterCrash]);
      }
      expect(() =>
        recoverComputerHomeDockerFence(
          session,
          owner,
          home.id,
          crashed.epoch - 1,
          { imageId, uid: 1000, gid: 1000, context },
        ),
      ).toThrow();
      const replacement = recoverComputerHomeDockerFence(
        session,
        owner,
        home.id,
        crashed.epoch,
        { imageId, uid: 1000, gid: 1000, context },
      );
      expect(replacement.epoch).toBe(crashed.epoch + 1);
      expect(() => homes.assertComputerHomeFence(fence)).toThrow();
      const wrapperDir = path.join(root, 'docker-revocation-wrapper');
      fs.mkdirSync(wrapperDir);
      const revokeScript = path.join(wrapperDir, 'revoke.mjs');
      fs.writeFileSync(
        revokeScript,
        `const db = await import(${JSON.stringify(dbUrl)}); const h = await import(${JSON.stringify(homeUrl)}); db.initDatabase(); h.revokeComputerHome(${JSON.stringify(owner)}, ${JSON.stringify(home.id)}); db.closeDatabase();`,
      );
      const quote = (value: string) =>
        "'" + value.replaceAll("'", "'\\''") + "'";
      const loader = path.join(
        process.cwd(),
        'node_modules/tsx/dist/loader.mjs',
      );
      fs.writeFileSync(
        path.join(wrapperDir, 'docker'),
        `#!/bin/sh\n${quote(realDocker)} "$@"\nstatus=$?\nif [ "$status" -eq 0 ] && [ "$3" = cp ] && [ "$4" = -a ]; then\n  cd ${quote(childRoot)}\n  ${quote(process.execPath)} --import ${quote(loader)} ${quote(revokeScript)}\nfi\nexit "$status"\n`,
        { mode: 0o700 },
      );
      const originalPath = process.env.PATH;
      try {
        process.env.PATH = `${wrapperDir}:${originalPath}`;
        expect(() =>
          restoreComputerHomeDocker(replacement, 1, {
            imageId,
            uid: 1000,
            gid: 1000,
            context,
          }),
        ).toThrow();
      } finally {
        process.env.PATH = originalPath;
      }
      expect(() => homes.assertComputerHomeFence(replacement)).toThrow();
      const afterRevoke = new Database(path.join(root, 'db/messages.db'), {
        readonly: true,
      });
      expect(
        afterRevoke
          .prepare(
            'SELECT state,volume_id FROM computer_home_resources WHERE home_id=?',
          )
          .get(home.id),
      ).toEqual({ state: 'revoked', volume_id: second.volumeId });
      afterRevoke.close();
      const remaining = run([
        'volume',
        'ls',
        '--quiet',
        '--filter',
        `label=opendot.home.id=${home.id}`,
      ])
        .trim()
        .split('\n')
        .filter(Boolean)
        .sort();
      expect(remaining).toEqual([first.volumeId, second.volumeId].sort());
      expect(() =>
        restoreComputerHomeDocker(replacement, 1, {
          imageId,
          uid: 1000,
          gid: 1000,
          context,
        }),
      ).toThrow();
      expect(run(['volume', 'inspect', second.volumeId])).toContain(
        second.volumeId,
      );
    } finally {
      for (const volume of volumes) {
        const label = run([
          'volume',
          'inspect',
          '--format',
          '{{ index .Labels "opendot.home.stage" }}',
          volume,
        ]).trim();
        if (!/^[0-9a-f-]{36}$/.test(label))
          throw new Error('Refusing cleanup of unverified volume');
        run(['volume', 'rm', volume]);
      }
    }
  },
);

test.skipIf(process.env.RUN_HOME_DOCKER_ADAPTER !== 'true')(
  'a lost Docker volume-create response retains an uncertain fence and does not publish',
  async () => {
    const { execFileSync } = await import('node:child_process');
    const { restoreComputerHomeDocker, recoverComputerHomeDockerFence } =
      await import('../src/personal-agent/computer-resources/home-docker.js');
    const imageId = process.env.HOME_HELPER_IMAGE_ID!;
    const context = process.env.OPENDOT_DOCKER_CONTEXT;
    if (!context || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(context))
      throw new Error('Explicit OPENDOT_DOCKER_CONTEXT is required');
    const realDocker = fs.realpathSync(
      execFileSync('which', ['docker'], { encoding: 'utf8' }).trim(),
    );
    const run = (args: string[]) =>
      execFileSync(
        'docker',
        [...(context ? ['--context', context] : []), ...args],
        { encoding: 'utf8', timeout: 30000 },
      );
    const home = homes.createComputerHome(
      otherSession,
      other,
      randomUUID(),
      true,
    );
    homes.checkpointComputerHome(
      otherSession,
      other,
      home.id,
      0,
      randomUUID(),
      [{ path: 'safe.txt', data: Buffer.from('unchanged') }],
    );
    const fence = homes.claimComputerHomeFence(otherSession, other, home.id);
    const wrapper = path.join(root, 'docker-lost-ack');
    fs.mkdirSync(wrapper);
    const injected = path.join(wrapper, 'injected');
    const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
    fs.writeFileSync(
      path.join(wrapper, 'docker'),
      `#!/bin/sh\n${quote(realDocker)} "$@"\nstatus=$?\nif [ "$status" -eq 0 ] && [ "$1" = --context ] && [ "$3" = volume ] && [ "$4" = create ]; then : > ${quote(injected)}; exit 1; fi\nexit "$status"\n`,
      { mode: 0o700 },
    );
    const originalPath = process.env.PATH;
    try {
      process.env.PATH = `${wrapper}:${originalPath}`;
      expect(() =>
        restoreComputerHomeDocker(fence, 1, {
          imageId,
          uid: 1000,
          gid: 1000,
          context,
        }),
      ).toThrow('Docker Home operation failed');
    } finally {
      process.env.PATH = originalPath;
    }
    try {
      expect(fs.existsSync(injected)).toBe(true);
      const created = run([
        'volume',
        'ls',
        '--quiet',
        '--filter',
        `label=opendot.home.id=${home.id}`,
      ])
        .trim()
        .split('\n')
        .filter(Boolean);
      expect(created).toHaveLength(1);
      expect(created[0]).toMatch(/^opendot-home-[0-9a-f-]{36}$/);
      expect(
        run([
          'volume',
          'inspect',
          '--format',
          '{{ index .Labels "opendot.home.stage" }}',
          created[0],
        ]).trim(),
      ).toMatch(/^[0-9a-f-]{36}$/);
      const evidence = new Database(path.join(root, 'db/messages.db'), {
        readonly: true,
      });
      const row = evidence
        .prepare(
          'SELECT pending_operation,volume_id FROM computer_home_resources WHERE home_id=?',
        )
        .get(home.id) as {
        pending_operation: string | null;
        volume_id: string | null;
      };
      evidence.close();
      expect(row.pending_operation).toBeTruthy();
      expect(row.volume_id).toBeNull();
      expect(homes.assertComputerHomeFence(fence).volumeId).toBeNull();
      expect(() => homes.releaseComputerHomeFence(fence)).toThrow(
        'operation uncertain',
      );
      expect(() =>
        recoverComputerHomeDockerFence(
          otherSession,
          other,
          home.id,
          fence.epoch,
          { imageId, uid: 1000, gid: 1000, context },
        ),
      ).toThrow();
      expect(
        homes
          .readComputerHomeCheckpoint(otherSession, other, home.id, 1)
          .files[0].data.toString(),
      ).toBe('unchanged');
    } finally {
      const volumes = run([
        'volume',
        'ls',
        '--quiet',
        '--filter',
        `label=opendot.home.id=${home.id}`,
      ])
        .trim()
        .split('\n')
        .filter(Boolean);
      for (const volume of volumes) {
        const id = run([
          'volume',
          'inspect',
          '--format',
          '{{ index .Labels "opendot.home.id" }}',
          volume,
        ]).trim();
        const marker = run([
          'volume',
          'inspect',
          '--format',
          '{{ index .Labels "opendot.home.stage" }}',
          volume,
        ]).trim();
        if (
          id !== home.id ||
          !/^opendot-home-[0-9a-f-]{36}$/.test(volume) ||
          !/^[0-9a-f-]{36}$/.test(marker)
        )
          throw new Error('Refusing cleanup of unverified volume');
        run(['volume', 'rm', volume]);
      }
      homes.revokeComputerHome(other, home.id);
    }
  },
);

// Explicit opt-in: disposable Docker resources and synthetic data. The test
// harness bridges the archive/store APIs; this is not a production runner adapter.
test.skipIf(process.env.RUN_COMPUTER_HOME_DOCKER !== 'true')(
  'real Docker Home archive survives container and volume destruction',
  async () => {
    const { execFileSync } = await import('node:child_process');
    const context = process.env.OPENDOT_DOCKER_CONTEXT;
    if (!context || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(context))
      throw new Error('Explicit OPENDOT_DOCKER_CONTEXT is required');
    const suffix = randomUUID();
    const source = `opendot-home-test-${suffix}-source`;
    const destination = `opendot-home-test-${suffix}-destination`;
    const sourceContainerName = `${source}-container`,
      destinationContainerName = `${destination}-container`;
    let sourceContainer = '',
      destinationContainer = '';
    const containers = new Set<string>(),
      volumes = new Set<string>();
    const docker = (args: string[], input?: Buffer) =>
      execFileSync('docker', ['--context', context, ...args], {
        input,
        encoding: 'buffer',
        timeout: 30000,
        maxBuffer: 512 * 1024 + 1,
      });
    const volumeLabel = (name: string) =>
      docker([
        'volume',
        'inspect',
        '--format',
        '{{ index .Labels "opendot.fixture.id" }}',
        name,
      ])
        .toString()
        .trim();
    const createVolume = (name: string) => {
      const existing = docker(['volume', 'ls', '--quiet'])
        .toString()
        .split('\n');
      if (existing.includes(name))
        throw new Error('Fixture volume name already exists');
      docker([
        'volume',
        'create',
        '--label',
        `opendot.fixture.id=${suffix}`,
        name,
      ]);
      if (volumeLabel(name) !== suffix)
        throw new Error(`Cannot verify fixture volume ${name}`);
      volumes.add(name);
    };
    const createContainer = (args: string[]) => {
      const id = docker(args).toString().trim();
      if (!/^[a-f0-9]{64}$/.test(id))
        throw new Error('Invalid fixture container identity');
      containers.add(id);
      return id;
    };
    try {
      createVolume(source);
      sourceContainer = createContainer([
        'create',
        '--name',
        sourceContainerName,
        '--pull',
        'never',
        '--network',
        'none',
        '--mount',
        `type=volume,src=${source},dst=/workspace/home`,
        'alpine:latest',
        'sh',
        '-c',
        "umask 077; printf 'synthetic-home-fixture' > /workspace/home/probe.txt",
      ]);
      docker(['start', '-a', sourceContainer]);
      const original = docker([
        'cp',
        `${sourceContainer}:/workspace/home`,
        '-',
      ]);
      const home = homes.createComputerHome(session, owner, randomUUID(), true);
      const saved = homes.checkpointComputerHomeArchive(
        session,
        owner,
        home.id,
        0,
        randomUUID(),
        original,
      );
      docker(['rm', sourceContainer]);
      containers.delete(sourceContainer);
      if (volumeLabel(source) !== suffix)
        throw new Error('Fixture volume identity changed');
      docker(['volume', 'rm', source]);
      volumes.delete(source);
      createVolume(destination);
      destinationContainer = createContainer([
        'create',
        '--name',
        destinationContainerName,
        '--pull',
        'never',
        '--network',
        'none',
        '--user',
        '1000:1000',
        '--mount',
        `type=volume,src=${destination},dst=/workspace`,
        'alpine:latest',
        'sh',
        '-c',
        'cat /workspace/home/probe.txt',
      ]);
      const restored = homes.readComputerHomeArchive(
        session,
        owner,
        home.id,
        saved.revision,
        { uid: 1000, gid: 1000 },
      );
      docker(
        ['cp', '-a', '-', `${destinationContainer}:/workspace`],
        restored.archive,
      );
      expect(docker(['start', '-a', destinationContainer]).toString()).toBe(
        'synthetic-home-fixture',
      );
      expect(() =>
        homes.readComputerHomeArchive(
          otherSession,
          other,
          home.id,
          saved.revision,
          { uid: 1000, gid: 1000 },
        ),
      ).toThrow();
    } finally {
      const failures: string[] = [];
      for (const container of containers) {
        try {
          docker(['rm', '-f', container]);
        } catch {
          failures.push(`container ${container}`);
        }
      }
      for (const volume of volumes) {
        try {
          if (volumeLabel(volume) !== suffix)
            throw new Error('Fixture volume identity changed');
          docker(['volume', 'rm', volume]);
        } catch {
          failures.push(`volume ${volume}`);
        }
      }
      if (failures.length)
        throw new Error(`Fixture cleanup failed: ${failures.join(', ')}`);
    }
  },
);

test('real Home revocation fences both output streams and final result', async () => {
  const { PassThrough } = await import('node:stream');
  const { homeOutputAdmission } =
    await import('../src/personal-agent/computer-resources/home-output-admission.js');
  const parser = await import('../src/agent-output-parser.js');
  const home = homes.createComputerHome(
    otherSession,
    other,
    randomUUID(),
    true,
  );
  const fence = homes.claimComputerHomeFence(otherSession, other, home.id);
  let stops = 0;
  const admission = homeOutputAdmission(fence, () => {
    stops++;
  });
  const stdout = new PassThrough(),
    stderr = new PassThrough();
  const out = parser.createStdoutParserState(),
    err = parser.createStderrState();
  const seen: string[] = [];
  parser.attachStdoutHandler(stdout, out, {
    groupName: 'fixture',
    label: 'Container',
    admission,
    resetTimeout: () => {},
    onOutput: async (value) => {
      seen.push(String(value.result));
    },
  });
  parser.attachStderrHandler(
    stderr,
    err,
    'fixture',
    { container: 'fixture' },
    out,
  );
  const frame = (value: string) =>
    `---MINICLAW_OUTPUT_START---${JSON.stringify({ status: 'success', result: value })}---MINICLAW_OUTPUT_END---`;
  stdout.write(frame('before-revoke'));
  await out.outputChain;
  homes.revokeComputerHome(other, home.id);
  stderr.write('after-revoke-secret');
  stdout.write(frame('after-revoke-secret'));
  await out.outputChain;
  expect(seen).toEqual(['before-revoke']);
  expect(out.stdout).toBe('');
  expect(err.stderr).toBe('');
  expect(stops).toBe(1);
  const results: unknown[] = [];
  const ctx = {
    groupName: 'fixture',
    label: 'Container',
    filePrefix: 'container',
    identifier: 'fixture',
    logsDir: root,
    input: { prompt: 'fixture', isMain: false },
    stdoutState: out,
    stderrState: err,
    onOutput: async () => {},
    resolvePromise: (value: unknown) => {
      results.push(value);
    },
    startTime: Date.now(),
    timeoutMs: 1000,
  };
  expect(parser.handleTimeoutClose(ctx, 0, 1, false)).toBe(true);
  expect(results).toEqual([
    {
      status: 'error',
      result: null,
      error: 'Runner output authority unavailable',
    },
  ]);
  stdout.end();
  stderr.end();
});
