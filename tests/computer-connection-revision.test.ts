import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { createDecipheriv } from 'node:crypto';
import { afterAll, expect, test, vi } from 'vitest';
import { createConnectionRevisionTracker } from '../src/personal-agent/computer-tasks/connection-revision.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'computer-revision-'));
vi.mock('../src/config.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  DATA_DIR: root,
}));
vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
const config = await import('../src/runtime-config.js');
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

test('real provider and secret writes rotate opaque revisions, deletion and unknown provider fail closed', () => {
  const first = config.createProvider({
    name: 'first',
    type: 'third_party',
    anthropicModel: 'model',
    anthropicApiKey: 'secret-one',
    enabled: true,
  });
  const initial = config.computerConnectionRevision(first.id);
  expect(initial).not.toContain('secret');
  config.updateProvider(first.id, { anthropicModel: 'new-model' });
  const changed = config.computerConnectionRevision(first.id);
  expect(changed).not.toBe(initial);
  config.updateProviderSecrets(first.id, { anthropicApiKey: 'secret-two' });
  expect(config.computerConnectionRevision(first.id)).not.toBe(changed);
  const other = config.createProvider({
    name: 'other',
    type: 'third_party',
    anthropicModel: 'model',
    enabled: true,
  });
  config.setDefaultProvider(other.id);
  config.deleteProvider(first.id);
  expect(() => config.computerConnectionRevision(first.id)).toThrow();
  expect(() => config.computerConnectionRevision('missing')).toThrow();
});

test('unknown startup, replacement, restore and key mutation fail closed', () => {
  const dir = fs.mkdtempSync(path.join(root, 'tracker-'));
  const file = path.join(dir, 'config');
  const key = path.join(dir, 'key');
  fs.writeFileSync(file, 'one');
  fs.writeFileSync(key, 'ab'.repeat(32));
  const tracker = createConnectionRevisionTracker(file, key);
  expect(() => tracker.read()).toThrow();
  tracker.record('wrong', Buffer.from('ab'.repeat(32), 'hex'));
  expect(() => tracker.read()).toThrow();
  tracker.record('one', Buffer.from('ab'.repeat(32), 'hex'));
  const revision = tracker.read();
  expect(createConnectionRevisionTracker(file, key).read).toThrow();
  fs.writeFileSync(file, 'two');
  expect(() => tracker.read()).toThrow();
  fs.writeFileSync(file, 'one');
  expect(() => tracker.read()).toThrow();
  tracker.record('one', Buffer.from('ab'.repeat(32), 'hex'));
  expect(tracker.read()).not.toBe(revision);
  fs.writeFileSync(key, 'changed');
  expect(() => tracker.read()).toThrow();
});

test('another process replacing the configuration invalidates the observed revision', () => {
  const dir = fs.mkdtempSync(path.join(root, 'race-'));
  const file = path.join(dir, 'config');
  const key = path.join(dir, 'key');
  fs.writeFileSync(file, 'original');
  fs.writeFileSync(key, 'ab'.repeat(32));
  const tracker = createConnectionRevisionTracker(file, key);
  tracker.record('original', Buffer.from('ab'.repeat(32), 'hex'));
  tracker.read();
  const result = spawnSync(process.execPath, [
    '-e',
    'const fs = require("node:fs"); fs.writeFileSync(process.argv[1] + ".new", "original"); fs.renameSync(process.argv[1] + ".new", process.argv[1]);',
    file,
  ]);
  expect(result.status).toBe(0);
  expect(() => tracker.read()).toThrow();
});

test('failed provider write invalidates the prior revision', () => {
  const provider = config.getProviders().find((item) => item.enabled)!;
  config.updateProvider(provider.id, { anthropicModel: 'before-failure' });
  config.computerConnectionRevision(provider.id);
  const rename = vi.spyOn(fs, 'renameSync').mockImplementation(() => {
    throw new Error('injected failure');
  });
  try {
    expect(() =>
      config.updateProvider(provider.id, { anthropicModel: 'failed-update' }),
    ).toThrow();
  } finally {
    rename.mockRestore();
  }
  expect(() => config.computerConnectionRevision(provider.id)).toThrow();
});

test('legacy write invalidates before a fresh V5 migration creates a new revision', () => {
  const provider = config.getProviders().find((item) => item.enabled)!;
  config.updateProvider(provider.id, { anthropicModel: 'before-legacy' });
  const previous = config.computerConnectionRevision(provider.id);
  config.saveClaudeOfficialProviderSecrets({
    anthropicApiKey: 'legacy-secret',
    claudeCodeOauthToken: '',
    claudeOAuthCredentials: null,
  });
  expect(() => config.computerConnectionRevision(provider.id)).toThrow();
  const migrated = config.getProviders().find((item) => item.enabled)!;
  expect(config.computerConnectionRevision(migrated.id)).not.toBe(previous);
});

test('concurrent provider writers use separate staging and invalidate the observer', async () => {
  const provider = config.createProvider({
    name: 'concurrent',
    type: 'third_party',
    anthropicModel: 'initial',
    enabled: true,
  });
  const previous = config.computerConnectionRevision(provider.id);
  const source = `
    import { registerHooks } from 'node:module';
    import { existsSync } from 'node:fs';
    import { fileURLToPath } from 'node:url';
    registerHooks({ resolve(specifier, context, next) {
      if (specifier === './config.js' && context.parentURL?.endsWith('/runtime-config.ts'))
        return { url: 'data:text/javascript,export const DATA_DIR=process.env.TEST_CONFIG_ROOT;export const ASSISTANT_NAME="fixture"', shortCircuit: true };
      if (specifier === './logger.js' && context.parentURL?.endsWith('/runtime-config.ts'))
        return { url: 'data:text/javascript,export const logger={debug(){},info(){},warn(){},error(){}}', shortCircuit: true };
      if (specifier.endsWith('.js') && context.parentURL?.endsWith('.ts')) {
        const candidate = new URL(specifier.slice(0, -3) + '.ts', context.parentURL);
        if (existsSync(fileURLToPath(candidate))) return next(candidate.href, context);
      }
      return next(specifier, context);
    }});
    const fs = await import('node:fs');
    const fileSystem = fs.default;
    const originalRead = fileSystem.readFileSync.bind(fileSystem);
    let waiting = true;
    fileSystem.readFileSync = function(file, ...args) {
      const result = originalRead(file, ...args);
      if (waiting && String(file).endsWith('claude-provider.json')) {
        waiting = false;
        fileSystem.writeFileSync(process.env.TEST_BARRIER + '/' + process.env.TEST_MODEL, 'ready');
        const limit = Date.now() + 10000;
        while (!(fileSystem.existsSync(process.env.TEST_BARRIER + '/model') && fileSystem.existsSync(process.env.TEST_BARRIER + '/secret'))) {
          if (Date.now() > limit) throw new Error('barrier timeout');
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
        }
      }
      return result;
    };
    const c = await import(process.env.TEST_RUNTIME_URL);
    if (process.env.TEST_MODEL === 'model') c.updateProvider(process.env.TEST_PROVIDER, { anthropicModel: 'parallel-model' });
    else c.updateProviderSecrets(process.env.TEST_PROVIDER, { anthropicApiKey: 'parallel-secret' });
  `;
  const barrier = fs.mkdtempSync(path.join(root, 'write-barrier-'));
  const run = (model: string) =>
    promisify(execFile)(
      process.execPath,
      ['--input-type=module', '-e', source],
      {
        env: {
          ...process.env,
          TEST_CONFIG_ROOT: root,
          TEST_RUNTIME_URL: new URL('../src/runtime-config.ts', import.meta.url)
            .href,
          TEST_PROVIDER: provider.id,
          TEST_MODEL: model,
          TEST_BARRIER: barrier,
        },
      },
    );
  const results = await Promise.allSettled([run('model'), run('secret')]);
  expect(results.some((result) => result.status === 'fulfilled')).toBe(true);
  for (const result of results)
    if (result.status === 'rejected')
      expect(String(result.reason)).toMatch(/busy; retry|changed; retry/);
  const after = config.getProviders().find((item) => item.id === provider.id)!;
  if (results[0].status === 'fulfilled')
    expect(after.anthropicModel).toBe('parallel-model');
  if (results[1].status === 'fulfilled')
    expect(after.anthropicApiKey).toBe('parallel-secret');
  JSON.parse(
    fs.readFileSync(path.join(root, 'config', 'claude-provider.json'), 'utf8'),
  );
  expect(() => config.computerConnectionRevision(provider.id)).toThrow();
  config.updateProvider(provider.id, { anthropicModel: 'after-concurrency' });
  expect(config.computerConnectionRevision(provider.id)).not.toBe(previous);
});

test('replaced key cannot be associated with ciphertext encrypted under a different key', () => {
  const dir = fs.mkdtempSync(path.join(root, 'key-replacement-'));
  const file = path.join(dir, 'config');
  const key = path.join(dir, 'key');
  const original = Buffer.alloc(32, 0xab);
  fs.writeFileSync(file, 'encrypted-with-original-key');
  fs.writeFileSync(key, Buffer.alloc(32, 0xcd).toString('hex'));
  const tracker = createConnectionRevisionTracker(file, key);
  tracker.record('encrypted-with-original-key', original);
  expect(() => tracker.read()).toThrow();
});

test('key replacement after ciphertext write prevents issuing a revision', () => {
  const provider = config.getProviders().find((item) => item.enabled)!;
  const keyPath = path.join(root, 'config', 'claude-provider.key');
  const originalKey = fs.readFileSync(keyPath);
  const originalRename = fs.renameSync.bind(fs);
  const rename = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    originalRename(from, to);
    if (String(to).endsWith('claude-provider.json'))
      fs.writeFileSync(keyPath, 'cd'.repeat(32) + '\n');
  });
  try {
    config.updateProvider(provider.id, { anthropicModel: 'key-race' });
    expect(() => config.computerConnectionRevision(provider.id)).toThrow();
  } finally {
    rename.mockRestore();
    fs.writeFileSync(keyPath, originalKey);
  }
});

test('concurrent first-time writers publish one complete usable key', async () => {
  const fresh = fs.mkdtempSync(path.join(root, 'first-key-'));
  const source = `
    import { registerHooks } from 'node:module';
    import { existsSync } from 'node:fs';
    import { fileURLToPath } from 'node:url';
    registerHooks({ resolve(specifier, context, next) {
      if (specifier === './config.js' && context.parentURL?.endsWith('/runtime-config.ts'))
        return { url: 'data:text/javascript,export const DATA_DIR=process.env.TEST_CONFIG_ROOT;export const ASSISTANT_NAME="fixture"', shortCircuit: true };
      if (specifier === './logger.js' && context.parentURL?.endsWith('/runtime-config.ts'))
        return { url: 'data:text/javascript,export const logger={debug(){},info(){},warn(){},error(){}}', shortCircuit: true };
      if (specifier.endsWith('.js') && context.parentURL?.endsWith('.ts')) {
        const candidate = new URL(specifier.slice(0, -3) + '.ts', context.parentURL);
        if (existsSync(fileURLToPath(candidate))) return next(candidate.href, context);
      }
      return next(specifier, context);
    }});
    const c = await import(process.env.TEST_RUNTIME_URL);
    c.createProvider({ name: process.env.TEST_NAME, type: 'third_party', anthropicModel: 'fixture', anthropicApiKey: 'dummy', enabled: true });
  `;
  const run = (name: string) =>
    promisify(execFile)(
      process.execPath,
      ['--input-type=module', '-e', source],
      {
        env: {
          ...process.env,
          TEST_CONFIG_ROOT: fresh,
          TEST_RUNTIME_URL: new URL('../src/runtime-config.ts', import.meta.url)
            .href,
          TEST_NAME: name,
        },
      },
    );
  const results = await Promise.allSettled([run('first'), run('second')]);
  expect(results.some((result) => result.status === 'fulfilled')).toBe(true);
  for (const result of results)
    if (result.status === 'rejected')
      expect(String(result.reason)).toMatch(/busy; retry|changed; retry/);
  expect(
    fs.readFileSync(path.join(fresh, 'config', 'claude-provider.key'), 'utf8'),
  ).toMatch(/^[a-f0-9]{64}\n$/);
  const raw = JSON.parse(
    fs.readFileSync(path.join(fresh, 'config', 'claude-provider.json'), 'utf8'),
  );
  const key = Buffer.from(
    fs
      .readFileSync(path.join(fresh, 'config', 'claude-provider.key'), 'utf8')
      .trim(),
    'hex',
  );
  for (const provider of raw.providers) {
    const decipher = createDecipheriv(
      'aes-256-gcm',
      key,
      Buffer.from(provider.secrets.iv, 'base64'),
    );
    decipher.setAuthTag(Buffer.from(provider.secrets.tag, 'base64'));
    const decoded = Buffer.concat([
      decipher.update(Buffer.from(provider.secrets.data, 'base64')),
      decipher.final(),
    ]);
    expect(JSON.parse(decoded.toString('utf8')).anthropicApiKey).toBe('dummy');
  }
  for (const [index, result] of results.entries())
    if (result.status === 'fulfilled')
      expect(
        raw.providers.some(
          (item: { name: string }) => item.name === ['first', 'second'][index],
        ),
      ).toBe(true);
});

test('legacy profile pre-encryption rejects a replaced key before writing', () => {
  const keyPath = path.join(root, 'config', 'claude-provider.key');
  const configPath = path.join(root, 'config', 'claude-provider.json');
  const key = fs.readFileSync(keyPath);
  const originalConfig = fs.readFileSync(configPath);
  const originalMkdir = fs.mkdirSync.bind(fs);
  const mkdir = vi.spyOn(fs, 'mkdirSync').mockImplementation(((
    target: fs.PathLike,
    options?: any,
  ) => {
    const result = originalMkdir(target, options);
    if (String(target).endsWith('.write-lock'))
      fs.writeFileSync(keyPath, 'cd'.repeat(32) + '\n');
    return result;
  }) as typeof fs.mkdirSync);
  try {
    expect(() =>
      config.createClaudeThirdPartyProfile({
        name: 'legacy-race',
        anthropicBaseUrl: 'https://example.test',
        anthropicAuthToken: 'dummy',
        anthropicModel: 'm',
      }),
    ).toThrow(/encryption key changed/);
    expect(fs.readFileSync(configPath).equals(originalConfig)).toBe(true);
  } finally {
    mkdir.mockRestore();
    fs.writeFileSync(keyPath, key);
  }
});
