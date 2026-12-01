import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  encodeHomeArchive,
  decodeHomeArchive,
} from '../src/personal-agent/computer-resources/home-archive.ts';

function mutateHeader(archive, offset, mutate) {
  const copy = Buffer.from(archive);
  const header = copy.subarray(offset, offset + 512);
  mutate(header);
  header.fill(0x20, 148, 156);
  const sum = header.reduce((a, b) => a + b, 0);
  header.write(sum.toString(8).padStart(6, '0'), 148, 6, 'ascii');
  header[154] = 0;
  header[155] = 0x20;
  return copy;
}

test('ustar round trip preserves bounded regular files and empty content', () => {
  const files = [
    { path: 'profile/settings.txt', data: Buffer.from('synthetic') },
    { path: 'empty', data: Buffer.alloc(0) },
  ];
  assert.deepEqual(decodeHomeArchive(encodeHomeArchive(files)), [
    files[1],
    files[0],
  ]);
  assert.deepEqual(decodeHomeArchive(encodeHomeArchive([])), []);
});
test('bounds directory count and requires valid trusted ownership', () => {
  const file = { path: 'nested/probe', data: Buffer.from('x') };
  assert.deepEqual(
    decodeHomeArchive(
      encodeHomeArchive([file], 'home', { uid: 1000, gid: 1000 }),
    ),
    [file],
  );
  for (const ownership of [
    { uid: -1, gid: 0 },
    { uid: 1.5, gid: 0 },
    { uid: 0, gid: 0o10000000 },
  ])
    assert.throws(() => encodeHomeArchive([file], 'home', ownership));
  assert.throws(() =>
    encodeHomeArchive([
      { path: `${Array(130).fill('a').join('/')}/file`, data: Buffer.alloc(0) },
    ]),
  );
  assert.throws(() =>
    encodeHomeArchive([
      { path: 'A/x', data: Buffer.alloc(0) },
      { path: 'a/y', data: Buffer.alloc(0) },
    ]),
  );
});
test('rejects traversal, case collisions, file-directory conflicts and byte quota', () => {
  const f = (path, size = 1) => ({ path, data: Buffer.alloc(size) });
  for (const entries of [
    [f('../escape')],
    [f('/absolute')],
    [f('A'), f('a')],
    [f('A'), f('a/child')],
    [f('huge', 128 * 1024 + 1)],
  ])
    assert.throws(() => encodeHomeArchive(entries));
});
test('rejects links, special metadata, escape, corrupt checksum and trailing data', () => {
  const good = encodeHomeArchive([{ path: 'ok', data: Buffer.from('x') }]);
  for (const type of ['1', '2', '3', '4', '6', 'x', 'g', 'L', 'K']) {
    assert.throws(
      () =>
        decodeHomeArchive(
          mutateHeader(good, 512, (h) => {
            h[156] = type.charCodeAt(0);
          }),
        ),
      /Unsupported Home archive entry/,
    );
  }
  assert.throws(() =>
    decodeHomeArchive(
      mutateHeader(good, 512, (h) => {
        h.fill(0, 0, 100);
        h.write('home/../escape');
      }),
    ),
  );
  assert.throws(
    () =>
      decodeHomeArchive(
        mutateHeader(good, 512, (h) => {
          h[124] = 0xb0;
        }),
      ),
    /Invalid Home archive number/,
  );
  assert.throws(
    () =>
      decodeHomeArchive(
        mutateHeader(good, 512, (h) => {
          h[257] |= 0x80;
        }),
      ),
    /Unsupported Home archive format/,
  );
  const damaged = Buffer.from(good);
  damaged[512] ^= 1;
  assert.throws(() => decodeHomeArchive(damaged));
  assert.throws(() =>
    decodeHomeArchive(Buffer.concat([good, Buffer.alloc(512, 1)])),
  );
  assert.throws(() => decodeHomeArchive(Buffer.alloc(512 * 1025)));
});
test('rejects regular file sharing a path with a directory subtree', () => {
  const good = encodeHomeArchive([
    { path: 'parent', data: Buffer.from('x') },
    { path: 'zother', data: Buffer.from('y') },
  ]);
  // Turn the second file header into an empty directory beneath the first file.
  const bad = mutateHeader(good, 1536, (h) => {
    h.fill(0, 0, 100);
    h.write('home/parent/child/');
    h[156] = 0x35;
    h.fill(0, 124, 136);
    h.write('00000000000', 124);
  });
  const validFraming = Buffer.concat([
    bad.subarray(0, 2048),
    bad.subarray(2560),
  ]);
  assert.throws(
    () => decodeHomeArchive(validFraming),
    /Home archive path conflict/,
  );
});

function assemble(parts) {
  const root = encodeHomeArchive([]).subarray(0, 512);
  return Buffer.concat([root, ...parts, Buffer.alloc(1024)]);
}
function entry(file, includeDirectory = true) {
  const archive = encodeHomeArchive([file]);
  const skip = file.path.includes('/') && !includeDirectory ? 1024 : 512;
  return archive.subarray(skip, archive.length - 1024);
}

test('rejects isolated UTF-16 surrogates without rejecting valid Unicode', () => {
  for (const name of ['\ud800', '\ud801', '\udc00', 'x\ud800/y']) {
    assert.throws(
      () => encodeHomeArchive([{ path: name, data: Buffer.alloc(0) }]),
      /Invalid Home archive path/,
    );
  }
  const file = { path: 'emoji🙂/valid.txt', data: Buffer.from('ok') };
  assert.deepEqual(decodeHomeArchive(encodeHomeArchive([file])), [file]);
});

test('decode rejects inconsistent implicit and mixed directory spellings', () => {
  const upper = { path: 'A/x', data: Buffer.from('x') };
  const lower = { path: 'a/y', data: Buffer.from('y') };
  const implicit = assemble([entry(upper, false), entry(lower, false)]);
  const mixed = assemble([entry(upper, true), entry(lower, false)]);
  assert.throws(
    () => decodeHomeArchive(implicit),
    /Home archive directory collision/,
  );
  assert.throws(
    () => decodeHomeArchive(mixed),
    /Home archive directory collision/,
  );
  const compatible = { path: 'A/y', data: Buffer.from('y') };
  assert.deepEqual(
    decodeHomeArchive(assemble([entry(upper, true), entry(compatible, false)])),
    [upper, compatible],
  );
});

test('decode enforces cumulative file count and bytes at their limits', () => {
  const files = Array.from({ length: 65 }, (_, i) => ({
    path: `f${i}`,
    data: Buffer.alloc(0),
  }));
  assert.equal(
    decodeHomeArchive(assemble(files.slice(0, 64).map((file) => entry(file))))
      .length,
    64,
  );
  assert.throws(
    () => decodeHomeArchive(assemble(files.map((file) => entry(file)))),
    /Home archive file limit/,
  );
  const first = { path: 'first', data: Buffer.alloc(64 * 1024, 1) };
  const second = { path: 'second', data: Buffer.alloc(64 * 1024, 2) };
  assert.equal(
    decodeHomeArchive(assemble([entry(first), entry(second)])).reduce(
      (sum, file) => sum + file.data.length,
      0,
    ),
    128 * 1024,
  );
  const excess = { path: 'second', data: Buffer.alloc(64 * 1024 + 1, 2) };
  assert.throws(
    () => decodeHomeArchive(assemble([entry(first), entry(excess)])),
    /Home archive byte limit/,
  );
});

test('decode enforces cumulative directory limit including explicit headers', () => {
  const directories = Array.from({ length: 129 }, (_, i) =>
    entry({ path: `dir${i}/file`, data: Buffer.alloc(0) }, true).subarray(
      0,
      512,
    ),
  );
  assert.deepEqual(decodeHomeArchive(assemble(directories.slice(0, 128))), []);
  assert.throws(
    () => decodeHomeArchive(assemble(directories)),
    /Home archive directory limit/,
  );
});

test('accepts ordinary completed paths and consistent nested directory names', () => {
  const files = [
    { path: 'completed/result.txt', data: Buffer.from('done') },
    { path: 'completed/summary.txt', data: Buffer.from('summary') },
    { path: 'completed-other.txt', data: Buffer.alloc(0) },
  ];
  assert.deepEqual(decodeHomeArchive(encodeHomeArchive(files)), [
    files[2],
    files[0],
    files[1],
  ]);
});

test(
  'Docker fixture requires an explicit context and passes it to Docker',
  { skip: process.platform === 'win32' },
  () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'home-docker-context-'));
    try {
      const log = path.join(dir, 'calls');
      const executable = path.join(dir, 'docker');
      fs.writeFileSync(
        executable,
        '#!/bin/sh\nprintf "%s\\n" "$@" > "$FAKE_DOCKER_LOG"\nexit 73\n',
        { mode: 0o700 },
      );
      const script = fileURLToPath(
        new URL(
          '../scripts/test-computer-home-archive-docker.mjs',
          import.meta.url,
        ),
      );
      const env = {
        ...process.env,
        PATH: dir + path.delimiter + (process.env.PATH ?? ''),
        FAKE_DOCKER_LOG: log,
      };
      delete env.OPENDOT_DOCKER_CONTEXT;
      const missing = spawnSync(
        process.execPath,
        ['--experimental-strip-types', script],
        { env, encoding: 'utf8' },
      );
      assert.notEqual(missing.status, 0);
      assert.match(
        missing.stderr,
        /Explicit OPENDOT_DOCKER_CONTEXT is required/,
      );
      assert.equal(fs.existsSync(log), false);
      env.OPENDOT_DOCKER_CONTEXT = 'fixture-context';
      const selected = spawnSync(
        process.execPath,
        ['--experimental-strip-types', script],
        { env, encoding: 'utf8' },
      );
      assert.notEqual(selected.status, 0);
      const args = fs.readFileSync(log, 'utf8').trim().split('\n');
      assert.deepEqual(args.slice(0, 3), [
        '--context',
        'fixture-context',
        'create',
      ]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
);
