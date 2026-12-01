// Explicit local Docker fixture; no image pull, network, real files or credentials.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import {
  decodeHomeArchive,
  encodeHomeArchive,
} from '../src/personal-agent/computer-resources/home-archive.ts';

const context = process.env.OPENDOT_DOCKER_CONTEXT;
if (!context || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(context))
  throw new Error('Explicit OPENDOT_DOCKER_CONTEXT is required');
const suffix = randomUUID();
const source = `opendot-home-archive-${suffix}-source`;
const target = `opendot-home-archive-${suffix}-target`;
const links = `opendot-home-archive-${suffix}-links`;
const created = new Set();
let cleanupFailed = false;
const docker = (args, input) =>
  execFileSync('docker', ['--context', context, ...args], {
    input,
    encoding: 'buffer',
    timeout: 30000,
    maxBuffer: 512 * 1024 + 1,
  });
function create(name, extra, command) {
  docker([
    'create',
    '--name',
    name,
    '--network',
    'none',
    '--pull',
    'never',
    ...extra,
    'alpine:latest',
    'sh',
    '-c',
    command,
  ]);
  created.add(name);
}
try {
  create(
    source,
    [],
    'mkdir -p /home/fixture/nested; printf docker-home-synthetic > /home/fixture/nested/probe.txt',
  );
  docker(['start', '-a', source]);
  const input = docker(['cp', `${source}:/home/fixture`, '-']);
  const files = decodeHomeArchive(input, 'fixture');
  assert.equal(files.length, 1);
  assert.equal(files[0].path, 'nested/probe.txt');
  assert.equal(files[0].data.toString(), 'docker-home-synthetic');
  docker(['rm', source]);
  created.delete(source);
  create(target, ['--user', '1000:1000'], 'cat /tmp/fixture/nested/probe.txt');
  const restored = encodeHomeArchive(files, 'fixture', {
    uid: 1000,
    gid: 1000,
  });
  docker(['cp', '-a', '-', `${target}:/tmp`], restored);
  assert.equal(
    docker(['start', '-a', target]).toString(),
    'docker-home-synthetic',
  );
  create(
    links,
    [],
    'mkdir -p /home/fixture; printf x > /home/fixture/data; ln /home/fixture/data /home/fixture/hard; ln -s /etc/passwd /home/fixture/link',
  );
  docker(['start', '-a', links]);
  assert.throws(
    () =>
      decodeHomeArchive(
        docker(['cp', `${links}:/home/fixture`, '-']),
        'fixture',
      ),
    /Unsupported Home archive entry/,
  );
} finally {
  for (const name of created) {
    try {
      docker(['rm', '-f', name]);
    } catch {
      cleanupFailed = true;
      process.stderr.write(`Could not remove fixture container ${name}\n`);
    }
  }
}

if (cleanupFailed) throw new Error('Docker fixture cleanup failed');
process.stdout.write(
  'PASS: Docker archive restored to a fresh non-root container; link archive rejected\n',
);
