import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { beforeAll, afterAll, expect, test, vi } from 'vitest';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'home-writer-'));
vi.mock('../src/config.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  DATA_DIR: root,
  STORE_DIR: path.join(root, 'db'),
  GROUPS_DIR: path.join(root, 'groups'),
}));
let db: typeof import('../src/db.js');
let homes: typeof import('../src/personal-agent/computer-resources/home-store.js');
let dockerHome: typeof import('../src/personal-agent/computer-resources/home-docker.js');
let stopPendingComputerHomeWriter: typeof import('../src/personal-agent/computer-resources/home-writer.js').stopPendingComputerHomeWriter;
let HomeWriter: typeof import('../src/personal-agent/computer-resources/home-writer.js').HomeWriter;
const originalCwd = process.cwd();
const owner = randomUUID(),
  session = randomUUID();
const now = new Date().toISOString();
const volumes: string[] = [];
const context = process.env.OPENDOT_DOCKER_CONTEXT ?? '';
const imageId = process.env.HOME_HELPER_IMAGE_ID ?? '';
const enabled = process.env.RUN_HOME_WRITER_DOCKER === 'true';
function docker(args: string[]) {
  return execFileSync('docker', ['--context', context, ...args], {
    encoding: 'utf8',
    timeout: 30000,
  }).trim();
}
const config = { context, imageId, uid: 1000, gid: 1000 };
beforeAll(async () => {
  if (!enabled) return;
  process.chdir(root);
  db = await import('../src/db.js');
  homes =
    await import('../src/personal-agent/computer-resources/home-store.js');
  dockerHome =
    await import('../src/personal-agent/computer-resources/home-docker.js');
  ({ HomeWriter, stopPendingComputerHomeWriter } =
    await import('../src/personal-agent/computer-resources/home-writer.js'));
  if (!context || !/^sha256:[a-f0-9]{64}$/.test(imageId))
    throw new Error('Dedicated Docker context and image ID required');
  db.initDatabase();
  db.createUser({
    id: owner,
    username: owner,
    display_name: owner,
    password_hash: 'fixture',
    role: 'admin',
    status: 'active',
    must_change_password: false,
    created_at: now,
    updated_at: now,
  });
  db.setRegisteredGroup(`web:${owner}`, {
    name: owner,
    folder: owner,
    created_by: owner,
    executionMode: 'container',
    added_at: now,
  });
  const dot = db.getOrCreateDefaultAgentProfile(owner);
  db.assignWorkspaceAgentProfile(owner, dot.id);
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
    { kind: 'pi-coding-agent' },
  );
});
afterAll(() => {
  if (enabled) {
    for (const volume of volumes) {
      for (const id of docker(['ps', '-aq', '--filter', `volume=${volume}`])
        .split('\n')
        .filter(Boolean))
        docker(['rm', '-f', id]);
      docker(['volume', 'rm', volume]);
    }
    db.closeDatabase();
    process.chdir(originalCwd);
  }
  fs.rmSync(root, { recursive: true, force: true });
});
async function fixture() {
  const home = homes.createComputerHome(session, owner, randomUUID(), true);
  homes.checkpointComputerHome(session, owner, home.id, 0, randomUUID(), [
    { path: 'probe.txt', data: Buffer.from('before') },
  ]);
  const fence = homes.claimComputerHomeFence(session, owner, home.id);
  const restored = dockerHome.restoreComputerHomeDocker(fence, 1, config);
  volumes.push(restored.volumeId);
  return { home, fence, volume: restored.volumeId };
}
test.skipIf(!enabled)(
  'writer mounts the fenced Home and only checkpoints after Docker detach',
  async () => {
    const { fence, volume } = await fixture();
    const writer = await HomeWriter.start(fence, {
      ...config,
      command: [
        'sh',
        '-c',
        'printf changed > /workspace/home/probe.txt; sleep 600',
      ],
    });
    await new Promise((r) => setTimeout(r, 500));
    expect(() =>
      dockerHome.checkpointComputerHomeDocker(fence, 1, randomUUID(), config),
    ).toThrow();
    const result = await writer.checkpoint(1, randomUUID());
    expect(writer.state).toBe('stopped');
    expect(docker(['ps', '-aq', '--filter', `volume=${volume}`])).toBe('');
    expect(result.revision).toBe(2);
    expect(
      homes
        .readComputerHomeCheckpoint(session, owner, fence.homeId, 2)
        .files[0].data.toString(),
    ).toBe('changed');
    dockerHome.releaseComputerHomeDockerFence(fence, config);
  },
  30000,
);
test.skipIf(!enabled)(
  'revocation stops a writer without retaining stdout or stderr',
  async () => {
    const { home, fence, volume } = await fixture();
    const writer = await HomeWriter.start(fence, {
      ...config,
      command: [
        'sh',
        '-c',
        'printf private-stdout; printf private-stderr >&2; sleep 600',
      ],
    });
    const container = docker(['ps', '-aq', '--filter', `volume=${volume}`]);
    expect(container).toBeTruthy();
    expect(
      docker([
        'inspect',
        '--format',
        '{{.HostConfig.LogConfig.Type}}',
        container,
      ]),
    ).toBe('none');
    expect(() => docker(['logs', container])).toThrow();
    homes.revokeComputerHome(owner, home.id);
    for (
      let i = 0;
      i < 100 && writer.state !== 'stopped' && writer.state !== 'uncertain';
      i++
    )
      await new Promise((r) => setTimeout(r, 50));
    expect(writer.state).toBe('stopped');
    expect(docker(['ps', '-aq', '--filter', `volume=${volume}`])).toBe('');
    await expect(writer.checkpoint(1, randomUUID())).rejects.toThrow();
  },
  30000,
);

test.skipIf(!enabled)(
  'lost Docker create acknowledgement leaves the operation pending',
  async () => {
    const { fence } = await fixture();
    const wrapper = path.join(root, 'lost-ack');
    fs.mkdirSync(wrapper);
    const real = fs.realpathSync(
      execFileSync('which', ['docker'], { encoding: 'utf8' }).trim(),
    );
    fs.writeFileSync(
      path.join(wrapper, 'docker'),
      `#!/bin/sh\n${real} "$@"\nstatus=$?\nif [ "$status" -eq 0 ] && [ "$1" = --context ] && [ "$3" = create ]; then exit 1; fi\nexit "$status"\n`,
      { mode: 0o755 },
    );
    const previous = process.env.PATH;
    try {
      process.env.PATH = `${wrapper}:${previous}`;
      await expect(
        HomeWriter.start(fence, { ...config, command: ['sleep', '600'] }),
      ).rejects.toThrow('launch uncertain');
      await new Promise((r) => setTimeout(r, 500));
    } finally {
      process.env.PATH = previous;
    }
    const reader = new Database(path.join(root, 'db/messages.db'), {
      readonly: true,
    });
    try {
      expect(
        (
          reader
            .prepare(
              'SELECT pending_operation FROM computer_home_resources WHERE home_id=?',
            )
            .get(fence.homeId) as { pending_operation: string | null }
        ).pending_operation,
      ).toBeTruthy();
    } finally {
      reader.close();
    }
    expect(() =>
      dockerHome.releaseComputerHomeDockerFence(fence, config),
    ).toThrow('uncertain');
  },
  30000,
);
test.skipIf(!enabled)(
  'task abort signal stops the silent writer before checkpoint',
  async () => {
    const { fence, volume } = await fixture();
    const controller = new AbortController();
    const writer = await HomeWriter.start(
      fence,
      { ...config, command: ['sleep', '600'] },
      controller.signal,
    );
    controller.abort();
    await writer.stop();
    expect(writer.state).toBe('stopped');
    expect(docker(['ps', '-aq', '--filter', `volume=${volume}`])).toBe('');
    const result = await writer.checkpoint(1, randomUUID());
    expect(result.revision).toBe(2);
    dockerHome.releaseComputerHomeDockerFence(fence, config);
  },
  30000,
);
test.skipIf(!enabled)(
  'lost Docker stop acknowledgement prevents checkpoint and retains pending',
  async () => {
    const { fence } = await fixture();
    const writer = await HomeWriter.start(fence, {
      ...config,
      command: ['sleep', '600'],
    });
    const wrapper = path.join(root, 'lost-stop-ack');
    fs.mkdirSync(wrapper);
    const real = fs.realpathSync(
      execFileSync('which', ['docker'], { encoding: 'utf8' }).trim(),
    );
    fs.writeFileSync(
      path.join(wrapper, 'docker'),
      `#!/bin/sh\n${real} "$@"\nstatus=$?\nif [ "$status" -eq 0 ] && [ "$1" = --context ] && [ "$3" = rm ]; then exit 1; fi\nexit "$status"\n`,
      { mode: 0o755 },
    );
    const previous = process.env.PATH;
    try {
      process.env.PATH = `${wrapper}:${previous}`;
      await expect(writer.stop()).rejects.toThrow('uncertain');
    } finally {
      process.env.PATH = previous;
    }
    expect(writer.state).toBe('uncertain');
    await expect(writer.checkpoint(1, randomUUID())).rejects.toThrow(
      'uncertain',
    );
    const reader = new Database(path.join(root, 'db/messages.db'), {
      readonly: true,
    });
    try {
      expect(
        (
          reader
            .prepare(
              'SELECT pending_operation FROM computer_home_resources WHERE home_id=?',
            )
            .get(fence.homeId) as { pending_operation: string | null }
        ).pending_operation,
      ).toBeTruthy();
    } finally {
      reader.close();
    }
    expect(() =>
      dockerHome.releaseComputerHomeDockerFence(fence, config),
    ).toThrow('uncertain');
  },
  30000,
);
test.skipIf(!enabled)(
  'independent stop verifies persisted target after holder SIGKILL',
  async () => {
    const { home, fence, volume } = await fixture();
    dockerHome.releaseComputerHomeDockerFence(fence, config);
    const childRoot = path.join(root, 'killed-holder');
    fs.mkdirSync(childRoot);
    fs.symlinkSync(root, path.join(childRoot, 'data'));
    const project = fileURLToPath(new URL('..', import.meta.url));
    const dbUrl = pathToFileURL(path.join(project, 'src/db.ts')).href;
    const storeUrl = pathToFileURL(
      path.join(project, 'src/personal-agent/computer-resources/home-store.ts'),
    ).href;
    const writerUrl = pathToFileURL(
      path.join(
        project,
        'src/personal-agent/computer-resources/home-writer.ts',
      ),
    ).href;
    const childScript = `const fs=await import('node:fs'); process.on('uncaughtException',e=>{fs.writeFileSync('child-error',String(e.stack||e));process.exit(1)}); const db=await import(${JSON.stringify(dbUrl)}); const h=await import(${JSON.stringify(storeUrl)}); const w=await import(${JSON.stringify(writerUrl)}); db.initDatabase(); const f=h.claimComputerHomeFence(${JSON.stringify(session)},${JSON.stringify(owner)},${JSON.stringify(home.id)}); await w.HomeWriter.start(f,${JSON.stringify({ ...config, command: ['sleep', '600'] })}); process.stdout.write('WRITER_READY\\n'); setInterval(()=>{},1000);`;
    fs.writeFileSync(path.join(childRoot, 'writer.mjs'), childScript);
    const child = spawn(
      process.execPath,
      [
        '--import',
        path.join(project, 'node_modules/tsx/dist/loader.mjs'),
        path.join(childRoot, 'writer.mjs'),
      ],
      { cwd: childRoot, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let output = '',
      errors = '';
    child.stderr.on('data', (data) => {
      errors += data.toString();
    });
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`writer did not start: ${errors}`)),
          15000,
        );
        child.stdout.on('data', (data) => {
          output += data.toString();
          if (output.includes('WRITER_READY')) {
            clearTimeout(timer);
            resolve();
          }
        });
        child.once('close', (code, signal) => {
          clearTimeout(timer);
          reject(
            new Error(
              `writer exited: ${code}/${signal} ${errors} / ${output} / ${fs.existsSync(path.join(childRoot, 'child-error')) ? fs.readFileSync(path.join(childRoot, 'child-error'), 'utf8') : 'no error file'}`,
            ),
          );
        });
      });
      child.kill('SIGKILL');
      await new Promise<void>((resolve) => child.once('exit', () => resolve()));
      expect(docker(['ps', '-q', '--filter', `volume=${volume}`])).toBeTruthy();
      homes.revokeComputerHome(owner, home.id);
      const sqlite = new Database(path.join(root, 'db/messages.db'));
      const row = sqlite
        .prepare(
          'SELECT pending_operation FROM computer_home_resources WHERE home_id=?',
        )
        .get(home.id) as { pending_operation: string };
      const changed = {
        ...JSON.parse(row.pending_operation),
        marker: randomUUID(),
      };
      sqlite
        .prepare(
          'UPDATE computer_home_resources SET pending_operation=? WHERE home_id=?',
        )
        .run(JSON.stringify(changed), home.id);
      await expect(stopPendingComputerHomeWriter(home.id)).rejects.toThrow(
        'identity mismatch',
      );
      expect(docker(['ps', '-q', '--filter', `volume=${volume}`])).toBeTruthy();
      sqlite
        .prepare(
          'UPDATE computer_home_resources SET pending_operation=? WHERE home_id=?',
        )
        .run(row.pending_operation, home.id);
      sqlite.close();
      await stopPendingComputerHomeWriter(home.id);
      expect(docker(['ps', '-aq', '--filter', `volume=${volume}`])).toBe('');
      expect(homes.readPendingComputerHomeWriter(home.id)).toBeTruthy();
    } finally {
      if (child.exitCode === null && child.signalCode === null)
        child.kill('SIGKILL');
    }
  },
  30000,
);
test.skipIf(!enabled)(
  'Session deletion trigger stops a silent writer',
  async () => {
    const { fence, volume } = await fixture();
    const writer = await HomeWriter.start(fence, {
      ...config,
      command: ['sleep', '600'],
    });
    db.deleteAgent(session);
    for (
      let i = 0;
      i < 100 && writer.state !== 'stopped' && writer.state !== 'uncertain';
      i++
    )
      await new Promise((r) => setTimeout(r, 50));
    expect(writer.state).toBe('stopped');
    expect(docker(['ps', '-aq', '--filter', `volume=${volume}`])).toBe('');
    await expect(writer.checkpoint(1, randomUUID())).rejects.toThrow();
  },
  30000,
);
