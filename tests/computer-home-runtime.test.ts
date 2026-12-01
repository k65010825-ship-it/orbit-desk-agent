import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { Hono } from 'hono';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'computer-home-runtime-'));
const fakeBin = path.join(root, 'fake-bin');
const fakeDockerState = path.join(root, 'fake-docker-state');
const faultFile = path.join(fakeDockerState, 'fault.json');
fs.mkdirSync(fakeBin, { recursive: true });
fs.mkdirSync(path.join(fakeDockerState, 'volumes'), { recursive: true });
fs.mkdirSync(path.join(fakeDockerState, 'containers'), { recursive: true });

const FAKE_IMAGE_ID = `sha256:${'a'.repeat(64)}`;
const FAKE_CONTEXT = 'fake-home-context';

const fakeDockerScript = `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const stateDir = ${JSON.stringify(fakeDockerState)};
const faultPath = ${JSON.stringify(faultFile)};
const readFault = () => {
  try {
    return JSON.parse(fs.readFileSync(faultPath, 'utf8'));
  } catch {
    return {};
  }
};
const args = process.argv.slice(2);
let idx = 0;
if (args[idx] === '--context') idx += 2;
const cmd = args[idx++];
const fault = readFault();

function parseUstar(buf) {
  const files = [];
  let off = 0;
  while (off + 512 <= buf.length) {
    const hdr = buf.subarray(off, off + 512);
    off += 512;
    if (hdr.every((b) => b === 0)) break;
    const rawName = hdr.subarray(0, 100).toString('utf8').replace(/\\0.*$/, '');
    const rawPrefix = hdr.subarray(345, 500).toString('utf8').replace(/\\0.*$/, '');
    const fullName = rawPrefix ? rawPrefix + '/' + rawName : rawName;
    const typeFlag = String.fromCharCode(hdr[156] || 48);
    const sizeStr = hdr.subarray(124, 136).toString('ascii').replace(/\\0.*$/, '').trim();
    const size = sizeStr ? parseInt(sizeStr, 8) : 0;
    const data = buf.subarray(off, off + size);
    const blocks = Math.ceil(size / 512) * 512;
    off += blocks;
    if (typeFlag === '0' || typeFlag === '\\0') {
      files.push({ path: fullName, data: Buffer.from(data) });
    }
  }
  return files;
}

function encodeUstar(rootDir, rootPrefix) {
  const blocks = [];
  const octal = (n, width) => n.toString(8).padStart(width - 1, '0');
  const addHeader = (name, size, isDir) => {
    const h = Buffer.alloc(512);
    let prefix = '', base = name;
    if (Buffer.byteLength(name) > 100) {
      const cut = name.lastIndexOf('/');
      prefix = name.slice(0, cut);
      base = name.slice(cut + 1);
    }
    h.write(base, 0, 100, 'utf8');
    h.write(prefix, 345, 155, 'utf8');
    h.write(octal(isDir ? 0o700 : 0o600, 8), 100, 7, 'ascii');
    h.write(octal(1000, 8), 108, 7, 'ascii');
    h.write(octal(1000, 8), 116, 7, 'ascii');
    h.write(octal(size, 12), 124, 11, 'ascii');
    h.write(octal(0, 12), 136, 11, 'ascii');
    h.fill(0x20, 148, 156);
    h[156] = isDir ? 0x35 : 0x30;
    h.write('ustar\\0', 257, 6, 'ascii');
    h.write('00', 263, 2, 'ascii');
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += h[i];
    h.write(octal(sum, 7), 148, 6, 'ascii');
    h[154] = 0;
    blocks.push(h);
  };
  addHeader(rootPrefix, 0, true);
  if (fs.existsSync(rootDir)) {
    const walk = (dir, rel) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const full = path.join(dir, entry.name);
        const childRel = rel + '/' + entry.name;
        if (entry.isDirectory()) {
          addHeader(childRel, 0, true);
          walk(full, childRel);
        } else if (entry.isFile()) {
          const data = fs.readFileSync(full);
          addHeader(childRel, data.length, false);
          if (data.length > 0) {
            const pad = Math.ceil(data.length / 512) * 512;
            const padded = Buffer.alloc(pad);
            data.copy(padded);
            blocks.push(padded);
          }
        }
      }
    };
    walk(rootDir, rootPrefix);
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}

function loadContainers() {
  const dir = path.join(stateDir, 'containers');
  const out = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    try {
      out.push(JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')));
    } catch {}
  }
  return out;
}

function findContainer(ref) {
  for (const c of loadContainers()) {
    if (c.Id === ref || c.Name === '/' + ref || c.Name === ref) return c;
  }
  return null;
}

function saveContainer(c) {
  fs.writeFileSync(path.join(stateDir, 'containers', c.Id + '.json'), JSON.stringify(c));
}

if (cmd === 'info') {
  process.stdout.write((fault.daemonId ?? 'fake-daemon-1') + '\\n');
  process.exit(0);
}

if (cmd === 'image') {
  const sub = args[idx++];
  if (sub === 'inspect') {
    const img = args[args.length - 1];
    process.stdout.write(img + '\\n');
    process.exit(0);
  }
}

if (cmd === 'volume') {
  const sub = args[idx++];
  if (sub === 'create') {
    const labels = {};
    while (idx < args.length - 1) {
      if (args[idx] === '--label') {
        const kv = args[idx + 1];
        const eq = kv.indexOf('=');
        labels[kv.slice(0, eq)] = kv.slice(eq + 1);
        idx += 2;
      } else {
        idx++;
      }
    }
    const name = args[args.length - 1];
    const vdir = path.join(stateDir, 'volumes', name);
    fs.mkdirSync(path.join(vdir, 'target', 'home'), { recursive: true });
    fs.writeFileSync(path.join(vdir, 'meta.json'), JSON.stringify({ name, Labels: labels }));
    process.stdout.write(name + '\\n');
    process.exit(0);
  }
  if (sub === 'inspect') {
    let format = '';
    if (args[idx] === '--format') {
      format = args[idx + 1];
      idx += 2;
    }
    const name = args[idx];
    const metaPath = path.join(stateDir, 'volumes', name, 'meta.json');
    if (!fs.existsSync(metaPath)) process.exit(1);
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    const match = format.match(/\\.Labels\\s+"([^"]+)"/);
    if (match) {
      process.stdout.write((meta.Labels?.[match[1]] ?? '') + '\\n');
    }
    process.exit(0);
  }
  if (sub === 'ls') {
    let filterLabel;
    for (let i = idx; i < args.length; i++) {
      if (args[i] === '--filter' && args[i + 1]?.startsWith('label=')) {
        filterLabel = args[i + 1].slice('label='.length);
      }
    }
    for (const v of fs.readdirSync(path.join(stateDir, 'volumes'))) {
      const metaPath = path.join(stateDir, 'volumes', v, 'meta.json');
      if (!fs.existsSync(metaPath)) continue;
      if (filterLabel) {
        const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
        const eq = filterLabel.indexOf('=');
        if (meta.Labels?.[filterLabel.slice(0, eq)] !== filterLabel.slice(eq + 1)) continue;
      }
      process.stdout.write(v + '\\n');
    }
    process.exit(0);
  }
  if (sub === 'rm') {
    const name = args[args.length - 1];
    fs.rmSync(path.join(stateDir, 'volumes', name), { recursive: true, force: true });
    process.exit(0);
  }
}

if (cmd === 'create') {
  let name = '';
  const labels = {};
  const mounts = [];
  let command = [];
  while (idx < args.length) {
    const a = args[idx++];
    if (a === '--name') name = args[idx++];
    else if (a === '--label') {
      const kv = args[idx++];
      const eq = kv.indexOf('=');
      labels[kv.slice(0, eq)] = kv.slice(eq + 1);
    } else if (a === '--mount') {
      const spec = args[idx++];
      const parts = Object.fromEntries(spec.split(',').map((p) => {
        const eq = p.indexOf('=');
        return eq >= 0 ? [p.slice(0, eq), p.slice(eq + 1)] : [p, 'true'];
      }));
      mounts.push({
        Type: parts.type || 'volume',
        Name: parts.src,
        Destination: parts.dst,
        RW: parts.readonly !== 'true',
      });
    } else if (a === '--network' || a === '--log-driver' || a === '--cap-drop' || a === '--security-opt' || a === '--pids-limit' || a === '--memory' || a === '--cpus' || a === '--pull' || a === '--user') {
      idx++;
    } else if (a === '--read-only') {
      // flag
    } else if (!a.startsWith('-')) {
      // image followed by command
      command = args.slice(idx);
      break;
    }
  }
  const id = crypto.randomBytes(32).toString('hex');
  saveContainer({
    Id: id,
    Name: '/' + name,
    Config: { Labels: labels },
    Mounts: mounts,
    command,
    state: 'created',
    exitCode: 0,
  });
  if (fault.failCreateAfterCreate) process.exit(1);
  process.stdout.write(id + '\\n');
  process.exit(0);
}

if (cmd === 'start') {
  const ref = args[idx];
  const c = findContainer(ref);
  if (!c) process.exit(1);
  const wsMount = c.Mounts.find((m) => m.Destination === '/workspace' && m.RW);
  const cmdStr = (c.command || []).join(' ');
  if (wsMount && cmdStr.includes('/workspace/stage/')) {
    const targetDir = path.join(stateDir, 'volumes', wsMount.Name, 'target');
    const stageDir = path.join(targetDir, 'stage');
    const homeDir = path.join(targetDir, 'home');
    fs.mkdirSync(homeDir, { recursive: true });
    if (fs.existsSync(stageDir)) {
      fs.cpSync(stageDir, homeDir, { recursive: true, force: true });
    }
  }
  c.state = fault.blockWait ? 'running' : 'exited';
  saveContainer(c);
  process.stdout.write(c.Id + '\\n');
  process.exit(0);
}

if (cmd === 'wait') {
  const ref = args[idx];
  while (true) {
    const c = findContainer(ref);
    if (!c) process.exit(1);
    const f = readFault();
    if (c.state === 'exited' || !f.blockWait) {
      process.stdout.write(String(c.exitCode ?? 0) + '\\n');
      process.exit(0);
    }
    await new Promise((r) => setTimeout(r, 25));
  }
}

if (cmd === 'inspect') {
  if (fault.failInspect) process.exit(1);
  let format = '';
  if (args[idx] === '--format') {
    format = args[idx + 1];
    idx += 2;
  }
  const ref = args[idx];
  const c = findContainer(ref);
  if (!c) process.exit(1);
  if (format === '{{json .}}') {
    process.stdout.write(JSON.stringify(c) + '\\n');
    process.exit(0);
  }
  if (format.includes('{{.Id}}') && format.includes('opendot.home.writer')) {
    process.stdout.write(c.Id + ' ' + (c.Config?.Labels?.['opendot.home.writer'] ?? '') + '\\n');
    process.exit(0);
  }
  const match = format.match(/\\.Config\\.Labels\\s+"([^"]+)"/);
  if (match) {
    process.stdout.write((c.Config?.Labels?.[match[1]] ?? '') + '\\n');
    process.exit(0);
  }
  process.stdout.write(JSON.stringify(c) + '\\n');
  process.exit(0);
}

if (cmd === 'cp') {
  const filtered = args.slice(idx).filter((a) => a !== '-a');
  const src = filtered[0];
  const dst = filtered[1];
  if (src === '-') {
    const [ref, containerPath] = dst.split(':');
    const c = findContainer(ref);
    if (!c) process.exit(1);
    const mount = c.Mounts.find((m) => m.Destination === containerPath && m.RW);
    if (!mount) process.exit(1);
    const stdinBuf = fs.readFileSync(0);
    const entries = parseUstar(stdinBuf);
    const targetDir = path.join(stateDir, 'volumes', mount.Name, 'target');
    for (const entry of entries) {
      const outPath = path.join(targetDir, entry.path);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, entry.data);
    }
    process.exit(0);
  } else if (dst === '-') {
    const [ref, containerPath] = src.split(':');
    const c = findContainer(ref);
    if (!c) process.exit(1);
    const mount = c.Mounts[0];
    if (!mount) process.exit(1);
    const rel = containerPath.replace(/^\\/target\\/?/, '').replace(/^\\/workspace\\/?/, '');
    const srcDir = path.join(stateDir, 'volumes', mount.Name, 'target', rel);
    const tar = encodeUstar(srcDir, rel);
    process.stdout.write(tar);
    process.exit(0);
  }
}

if (cmd === 'rm') {
  if (fault.failRm) process.exit(1);
  const refs = args.slice(idx).filter((a) => !a.startsWith('-'));
  for (const ref of refs) {
    const c = findContainer(ref);
    if (c) fs.rmSync(path.join(stateDir, 'containers', c.Id + '.json'), { force: true });
  }
  process.exit(0);
}

if (cmd === 'ps') {
  let volumeFilter;
  for (let i = idx; i < args.length; i++) {
    if (args[i] === '--filter' && args[i + 1]?.startsWith('volume=')) {
      volumeFilter = args[i + 1].slice('volume='.length);
    }
  }
  if (fault.stillAttachedVolume && (!volumeFilter || fault.stillAttachedVolume === volumeFilter)) {
    process.stdout.write('fake-attached-container\\n');
    process.exit(0);
  }
  for (const c of loadContainers()) {
    if (volumeFilter && !c.Mounts?.some((m) => m.Name === volumeFilter)) continue;
    process.stdout.write(c.Id + '\\n');
  }
  process.exit(0);
}

process.exit(1);
`;

fs.writeFileSync(path.join(fakeBin, 'docker'), fakeDockerScript, {
  mode: 0o755,
});

const originalPath = process.env.PATH ?? '';
process.env.PATH = `${fakeBin}:${originalPath}`;

vi.mock('../src/config.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  DATA_DIR: root,
  STORE_DIR: path.join(root, 'db'),
  GROUPS_DIR: path.join(root, 'groups'),
}));
vi.mock('../src/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../src/web.js', async (original) => {
  const actual = await original<Record<string, unknown>>();
  return {
    ...actual,
    broadcastAgentStatus: vi.fn(),
    broadcastAgentRemoved: vi.fn(),
    broadcastNewMessage: vi.fn(),
  };
});

const db = await import('../src/db.js');
const auth = await import('../src/auth.js');
const runtimeConfig = await import('../src/runtime-config.js');
const homes =
  await import('../src/personal-agent/computer-resources/home-store.js');
const product = await import('../src/personal-agent/product-runtime-store.js');
const runtimeModule = await import('../src/personal-agent/product-runtime.js');
const agentRoutes = (await import('../src/routes/agents.js')).default;
const homeRoutes = (await import('../src/routes/computer-homes.js')).default;

type TurnAction =
  | { kind: 'tool'; name: string; arguments: Record<string, unknown> }
  | { kind: 'text'; text: string };

let queuedTurns: TurnAction[] = [];
const observedRequests: Array<{ tools: string[]; messages: unknown[] }> = [];
let modelServer: Server;
let modelBaseUrl = '';
let httpServer: Server;
let httpOrigin = '';
let providerId = '';
const cookies = new Map<string, string>();
let runtimeService: ReturnType<typeof runtimeModule.startProductRuntimeService>;

const owner = randomUUID();
const other = randomUUID();
const workspaceJid = `web:${owner}`;
const now = new Date().toISOString();

function setFault(fault: Record<string, unknown>) {
  fs.writeFileSync(faultFile, JSON.stringify(fault));
}

function clearFault() {
  fs.rmSync(faultFile, { force: true });
}

function ssePacket(delta: unknown, finishReason: string | null) {
  return `data: ${JSON.stringify({
    id: 'home-runtime-fixture',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'home-fixture-model',
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  })}\n\n`;
}

async function waitFor<T>(
  probe: () => Promise<T | null | undefined | false> | T | null | undefined | false,
  timeoutMs = 15000,
  label = 'condition',
): Promise<T> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const val = await probe();
    if (val) return val;
    await delay(25);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function api(
  url: string,
  actor: string,
  method = 'GET',
  body?: unknown,
) {
  const res = await fetch(httpOrigin + url, {
    method,
    headers: {
      cookie: cookies.get(actor)!,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return res;
}

function createAuthCookie(userId: string) {
  const token = auth.generateSessionToken();
  db.createUserSession({
    id: token,
    user_id: userId,
    created_at: now,
    last_active_at: now,
    expires_at: new Date(Date.now() + 3600_000).toISOString(),
    ip_address: null,
    user_agent: null,
  });
  cookies.set(userId, `miniclaw_session=${auth.signSessionToken(token)}`);
}

async function createAuthorizedHomeSession(
  name = 'home-session',
  actor = owner,
) {
  const actorWorkspace = `web:${actor}`;
  const createdSession = await api(
    `/api/groups/${encodeURIComponent(actorWorkspace)}/sessions`,
    actor,
    'POST',
    {
      name,
      runtime: 'node-durable',
      computerHome: true,
      requestId: randomUUID(),
    },
  );
  expect(createdSession.status).toBe(200);
  const { session } = (await createdSession.json()) as {
    session: { id: string };
  };

  const createdHome = await api(
    `/api/computer-homes/sessions/${session.id}`,
    actor,
    'POST',
    { request_id: randomUUID(), confirmed: true },
  );
  expect(createdHome.status).toBe(201);
  const { home } = (await createdHome.json()) as { home: { id: string } };

  const authorized = await api(
    `/api/computer-homes/${home.id}/authorize`,
    actor,
    'POST',
    { request_id: randomUUID(), confirmed: true },
  );
  expect(authorized.status).toBe(201);
  return { sessionId: session.id, homeId: home.id };
}

beforeAll(async () => {
  vi.stubEnv('MINICLAW_DURABLE_RUNTIME', 'true');
  vi.stubEnv('MINICLAW_EXPERIMENTAL_COMPUTER_HOME', 'true');
  vi.stubEnv('OPENDOT_DOCKER_CONTEXT', FAKE_CONTEXT);
  vi.stubEnv('MINICLAW_HOME_HELPER_IMAGE_ID', FAKE_IMAGE_ID);
  vi.stubEnv('MINICLAW_HOME_UID', '1000');
  vi.stubEnv('MINICLAW_HOME_GID', '1000');

  modelServer = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw) as {
      tools?: Array<{ function?: { name?: string } }>;
      messages?: unknown[];
    };
    observedRequests.push({
      tools: (body.tools ?? [])
        .map((t) => t.function?.name ?? '')
        .filter(Boolean)
        .sort(),
      messages: body.messages ?? [],
    });
    const next = queuedTurns.shift() ?? { kind: 'text', text: 'DONE' };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (next.kind === 'tool') {
      const callId = `call_${randomUUID().slice(0, 8)}`;
      res.end(
        ssePacket(
          {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: callId,
                type: 'function',
                function: {
                  name: next.name,
                  arguments: JSON.stringify(next.arguments),
                },
              },
            ],
          },
          null,
        ) +
          ssePacket({}, 'tool_calls') +
          'data: [DONE]\n\n',
      );
      return;
    }
    res.end(
      ssePacket({ role: 'assistant', content: next.text }, null) +
        ssePacket({}, 'stop') +
        'data: [DONE]\n\n',
    );
  });
  modelServer.listen(0, '127.0.0.1');
  await once(modelServer, 'listening');
  const modelAddr = modelServer.address();
  if (!modelAddr || typeof modelAddr === 'string')
    throw new Error('Model server failed');
  modelBaseUrl = `http://127.0.0.1:${modelAddr.port}/v1`;

  db.initDatabase();
  for (const id of [owner, other]) {
    db.createUser({
      id,
      username: id,
      display_name: id,
      password_hash: 'fixture',
      role: 'member',
      status: 'active',
      must_change_password: false,
      created_at: now,
      updated_at: now,
    });
    createAuthCookie(id);
  }
  db.setRegisteredGroup(workspaceJid, {
    name: 'Owner Container',
    folder: owner,
    created_by: owner,
    executionMode: 'container',
    added_at: now,
  });
  const dot = db.getOrCreateDefaultAgentProfile(owner);
  db.assignWorkspaceAgentProfile(owner, dot.id);

  db.setRegisteredGroup(`web:${other}`, {
    name: 'Other Container',
    folder: other,
    created_by: other,
    executionMode: 'container',
    added_at: now,
  });
  const otherDot = db.getOrCreateDefaultAgentProfile(other);
  db.assignWorkspaceAgentProfile(other, otherDot.id);

  providerId = runtimeConfig.createProvider({
    name: 'Home Fixture Provider',
    type: 'third_party',
    anthropicBaseUrl: modelBaseUrl,
    anthropicApiKey: 'synthetic-home-key',
    anthropicModel: 'home-fixture-model',
    customEnv: { MINICLAW_MODEL_API: 'openai-completions' },
  }).id;
  runtimeConfig.setDefaultProvider(providerId);

  const app = new Hono();
  app.route('/api/groups', agentRoutes);
  app.route('/api/computer-homes', homeRoutes);
  httpServer = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', httpOrigin || 'http://127.0.0.1');
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (typeof v === 'string') headers.set(k, v);
      else if (Array.isArray(v)) headers.set(k, v.join(', '));
    }
    const response = await app.fetch(
      new Request(url, {
        method: req.method,
        headers,
        body:
          req.method && !['GET', 'HEAD'].includes(req.method) && chunks.length
            ? Buffer.concat(chunks)
            : undefined,
      }),
    );
    res.statusCode = response.status;
    response.headers.forEach((value, key) => res.setHeader(key, value));
    const buf = Buffer.from(await response.arrayBuffer());
    res.end(buf);
  });
  httpServer.listen(0, '127.0.0.1');
  await once(httpServer, 'listening');
  const httpAddr = httpServer.address();
  if (!httpAddr || typeof httpAddr === 'string')
    throw new Error('HTTP server failed');
  httpOrigin = `http://127.0.0.1:${httpAddr.port}`;

  runtimeService = runtimeModule.startProductRuntimeService();
});

afterAll(async () => {
  clearFault();
  await runtimeService?.close().catch(() => {});
  await new Promise<void>((resolve) =>
    httpServer?.close(() => resolve()) ?? resolve(),
  );
  await new Promise<void>((resolve) =>
    modelServer?.close(() => resolve()) ?? resolve(),
  );
  db.closeDatabase();
  vi.unstubAllEnvs();
  process.env.PATH = originalPath;
  fs.rmSync(root, { recursive: true, force: true });
});

test('v122 database upgrades cleanly to v123 with pre-migration backup and new Home execution/receipt tables', async () => {
  await runtimeService.close();
  db.closeDatabase();
  const dbPath = path.join(root, 'db/messages.db');
  const legacy = new Database(dbPath);
  legacy.exec(
    "DROP TABLE computer_home_stop_receipts; DROP TABLE computer_home_executions; UPDATE router_state SET value='122' WHERE key='schema_version'",
  );
  legacy.close();

  db.initDatabase();
  expect(db.getRouterState('schema_version')).toBe(
    String(db.CURRENT_SCHEMA_VERSION),
  );
  const backups = fs
    .readdirSync(path.join(root, 'db/migration-backups'))
    .filter((name) =>
      name.startsWith(`messages-v122-to-v${db.CURRENT_SCHEMA_VERSION}-`),
    );
  expect(backups).toHaveLength(1);
  const upgraded = new Database(dbPath, { readonly: true });
  expect(
    upgraded
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('computer_home_executions','computer_home_stop_receipts') ORDER BY name",
      )
      .all(),
  ).toEqual([
    { name: 'computer_home_executions' },
    { name: 'computer_home_stop_receipts' },
  ]);
  expect(upgraded.pragma('foreign_key_check')).toEqual([]);
  upgraded.close();
  runtimeService = runtimeModule.startProductRuntimeService();
});

test('explicit execution contract enforces opt-in, hides session-runtimes, and fences Dot/IM changes', async () => {
  const runtimesRes = await api(
    `/api/groups/${encodeURIComponent(workspaceJid)}/session-runtimes`,
    owner,
  );
  expect(runtimesRes.status).toBe(200);
  expect((await runtimesRes.json()) as { options: string[] }).toEqual({
    options: ['local-pi'],
  });

  const plainRes = await api(
    `/api/groups/${encodeURIComponent(workspaceJid)}/sessions`,
    owner,
    'POST',
    { name: 'plain-durable', runtime: 'node-durable' },
  );
  expect(plainRes.status).toBe(409);

  const createdSession = await api(
    `/api/groups/${encodeURIComponent(workspaceJid)}/sessions`,
    owner,
    'POST',
    {
      name: 'contract-check',
      runtime: 'node-durable',
      computerHome: true,
      requestId: randomUUID(),
    },
  );
  expect(createdSession.status).toBe(200);
  const { session } = (await createdSession.json()) as {
    session: { id: string };
  };

  // Session creation alone cannot authorize ProductRuntimeService.
  expect(() => runtimeService.authorize(session.id, owner)).toThrow();

  // Home metadata creation alone cannot authorize ProductRuntimeService either.
  const createdHome = await api(
    `/api/computer-homes/sessions/${session.id}`,
    owner,
    'POST',
    { request_id: randomUUID(), confirmed: true },
  );
  expect(createdHome.status).toBe(201);
  const { home } = (await createdHome.json()) as { home: { id: string } };
  expect(() => runtimeService.authorize(session.id, owner)).toThrow();

  // Other user cannot authorize owner's Home.
  const unauthorized = await api(
    `/api/computer-homes/${home.id}/authorize`,
    other,
    'POST',
    { request_id: randomUUID(), confirmed: true },
  );
  expect(unauthorized.status).toBe(409);

  // Confirmed owner authorization enables ProductRuntimeService.authorize().
  const authorized = await api(
    `/api/computer-homes/${home.id}/authorize`,
    owner,
    'POST',
    { request_id: randomUUID(), confirmed: true },
  );
  expect(authorized.status).toBe(201);
  expect(runtimeService.authorize(session.id, owner).session_id).toBe(
    session.id,
  );

  // Switching Dot immediately invalidates execution authority.
  const originalDot = db.getAgentProfileForWorkspace(owner, owner)!;
  const secondDot = db.createAgentProfile({
    ownerUserId: owner,
    name: 'Secondary Dot',
  });
  db.assignWorkspaceAgentProfile(owner, secondDot.id);
  expect(() => runtimeService.authorize(session.id, owner)).toThrow();
  db.assignWorkspaceAgentProfile(owner, originalDot.id);
  expect(runtimeService.authorize(session.id, owner).session_id).toBe(
    session.id,
  );

  // Binding a channel mount immediately invalidates execution authority.
  db.upsertChannelMount({
    channel_jid: 'feishu:oc_test_mount',
    channel_account_id: null,
    channel_type: 'feishu',
    workspace_jid: workspaceJid,
    session_id: session.id,
    routing_mode: 'fixed_session',
    reply_policy: 'explicit',
    activation_mode: 'all',
    audience_mode: 'everyone',
    owner_im_id: null,
  });
  expect(() => runtimeService.authorize(session.id, owner)).toThrow();
  db.deleteChannelMount('feishu:oc_test_mount');
});

test(
  'write_home_file and read_home_file execute staged container writes with isolated tools and separate checkpoints',
  async () => {
  clearFault();
  observedRequests.length = 0;
  const { sessionId, homeId } = await createAuthorizedHomeSession('writer-e2e');

  queuedTurns = [
    {
      kind: 'tool',
      name: 'write_home_file',
      arguments: { path: 'notes/hello.txt', content: 'v1-content' },
    },
    { kind: 'text', text: 'WROTE_V1' },
  ];

  await runtimeService.submit(sessionId, randomUUID(), {
    content: 'Write notes/hello.txt',
    followUpBehavior: 'queue',
    sender: owner,
    senderName: 'Owner',
  });

  const firstInput = await waitFor(
    () =>
      product
        .listProductInputs(sessionId)
        .find((row) => row.state === 'completed'),
    15000,
    'first write completion',
  );
  expect(
    db.getMessageText(
      `${workspaceJid}#agent:${sessionId}`,
      product.productAnswerMessageId(firstInput.id),
    ),
  ).toBe('WROTE_V1');

  // Only Home tools were exposed to the model.
  expect(observedRequests[0].tools).toEqual([
    'read_home_file',
    'write_home_file',
  ]);
  expect(homes.getComputerHomeRevision(sessionId, owner, homeId)).toBe(1);
  expect(homes.hasPendingComputerHomeOperation(homeId)).toBe(false);
  expect(
    homes
      .readComputerHomeCheckpoint(sessionId, owner, homeId, 1)
      .files.map((f) => ({ path: f.path, text: f.data.toString('utf8') })),
  ).toEqual([{ path: 'notes/hello.txt', text: 'v1-content' }]);
  // Pi durable session sqlite is separate from encrypted Home checkpoints.
  expect(
    fs.existsSync(
      path.join(root, 'db', 'durable-sessions', `${sessionId}.sqlite`),
    ),
  ).toBe(true);

  queuedTurns = [
    {
      kind: 'tool',
      name: 'write_home_file',
      arguments: { path: 'notes/second.txt', content: 'v2-content' },
    },
    {
      kind: 'tool',
      name: 'read_home_file',
      arguments: { path: 'notes/hello.txt' },
    },
    { kind: 'text', text: 'READ_V1_AND_WROTE_V2' },
  ];

  await runtimeService.submit(sessionId, randomUUID(), {
    content: 'Write second.txt and read hello.txt',
    followUpBehavior: 'queue',
    sender: owner,
    senderName: 'Owner',
  });

  const secondInput = await waitFor(
    () =>
      product
        .listProductInputs(sessionId)
        .filter((row) => row.state === 'completed')
        .at(1),
    15000,
    'second write completion',
  );
  expect(
    db.getMessageText(
      `${workspaceJid}#agent:${sessionId}`,
      product.productAnswerMessageId(secondInput.id),
    ),
  ).toBe('READ_V1_AND_WROTE_V2');
  expect(
    JSON.stringify(observedRequests.at(-1)?.messages ?? []),
  ).toContain('v1-content');
  expect(homes.getComputerHomeRevision(sessionId, owner, homeId)).toBe(2);
  expect(
    homes
      .readComputerHomeCheckpoint(sessionId, owner, homeId, 2)
      .files.map((f) => ({ path: f.path, text: f.data.toString('utf8') })),
  ).toEqual([
    { path: 'notes/hello.txt', text: 'v1-content' },
    { path: 'notes/second.txt', text: 'v2-content' },
  ]);
}, 30000);

test(
  'abort and applyControl stop an active silent writer, preserve revision, and record stopped receipts',
  async () => {
  const { sessionId, homeId } = await createAuthorizedHomeSession('abort-e2e');
  setFault({ blockWait: true });
  queuedTurns = [
    {
      kind: 'tool',
      name: 'write_home_file',
      arguments: { path: 'aborted.txt', content: 'must-not-commit' },
    },
    { kind: 'text', text: 'SHOULD_NOT_FINISH' },
  ];

  await runtimeService.submit(sessionId, randomUUID(), {
    content: 'Start blocked write',
    followUpBehavior: 'queue',
    sender: owner,
    senderName: 'Owner',
  });

  await waitFor(
    () => homes.readPendingComputerHomeWriter(homeId)?.containerId,
    15000,
    'bound writer container for abort',
  );

  await runtimeService.abort(sessionId, owner);
  clearFault();

  expect(homes.getComputerHomeRevision(sessionId, owner, homeId)).toBe(0);
  const receipts = homes.listComputerHomeStopReceipts(homeId);
  expect(receipts.some((r) => r.trigger === 'abort' && r.state === 'stopped')).toBe(
    true,
  );
  expect(
    fs
      .readdirSync(path.join(fakeDockerState, 'containers'))
      .filter((f) => f.endsWith('.json')),
  ).toHaveLength(0);

  // Also verify applyControl('abort') on a fresh session.
  const second = await createAuthorizedHomeSession('apply-control-e2e');
  setFault({ blockWait: true });
  queuedTurns = [
    {
      kind: 'tool',
      name: 'write_home_file',
      arguments: { path: 'control.txt', content: 'must-not-commit' },
    },
    { kind: 'text', text: 'UNREACHABLE' },
  ];
  await runtimeService.submit(second.sessionId, randomUUID(), {
    content: 'Start blocked write for control abort',
    followUpBehavior: 'queue',
    sender: owner,
    senderName: 'Owner',
  });
  await waitFor(
    () => homes.readPendingComputerHomeWriter(second.homeId)?.containerId,
    15000,
    'bound writer container for apply_control',
  );
  const snap = await runtimeService.snapshot(second.sessionId, owner);
  expect(snap.live?.busy).toBe(true);
  await runtimeService.control(second.sessionId, owner, randomUUID(), {
    action: 'abort',
    taskId: snap.live!.taskId!,
    expectedQueueDigest: snap.live!.queueDigest,
  });
  clearFault();

  expect(
    homes.getComputerHomeRevision(second.sessionId, owner, second.homeId),
  ).toBe(0);
  expect(
    homes
      .listComputerHomeStopReceipts(second.homeId)
      .some((r) => r.trigger === 'apply_control' && r.state === 'stopped'),
  ).toBe(true);
}, 30000);

test(
  'POST /api/computer-homes/:homeId/revoke stops an active silent writer and returns stopped receipt',
  async () => {
  const { sessionId, homeId } = await createAuthorizedHomeSession('revoke-e2e');
  setFault({ blockWait: true });
  queuedTurns = [
    {
      kind: 'tool',
      name: 'write_home_file',
      arguments: { path: 'revoked.txt', content: 'secret' },
    },
    { kind: 'text', text: 'UNREACHABLE' },
  ];

  await runtimeService.submit(sessionId, randomUUID(), {
    content: 'Write before revoke',
    followUpBehavior: 'queue',
    sender: owner,
    senderName: 'Owner',
  });

  await waitFor(
    () => homes.readPendingComputerHomeWriter(homeId)?.containerId,
    15000,
    'bound writer container for revoke',
  );

  const revokeRes = await api(
    `/api/computer-homes/${homeId}/revoke`,
    owner,
    'POST',
  );
  clearFault();
  expect(revokeRes.status).toBe(200);
  const revokeBody = (await revokeRes.json()) as {
    home: { id: string; state: string };
    stop: { trigger: string; state: string };
  };
  expect(revokeBody.home).toEqual({ id: homeId, state: 'revoked' });
  expect(revokeBody.stop.trigger).toBe('revoke');
  expect(revokeBody.stop.state).toBe('stopped');
  expect(
    fs
      .readdirSync(path.join(fakeDockerState, 'containers'))
      .filter((f) => f.endsWith('.json')),
  ).toHaveLength(0);
  expect(() => runtimeService.authorize(sessionId, owner)).toThrow();
}, 30000);

test(
  'DELETE /api/groups/:jid/sessions/:sessionId records session_delete receipt and fails closed 409 on uncertain stop',
  async () => {
  const uncertain = await createAuthorizedHomeSession('delete-uncertain');
  setFault({ blockWait: true });
  queuedTurns = [
    {
      kind: 'tool',
      name: 'write_home_file',
      arguments: { path: 'uncertain.txt', content: 'x' },
    },
  ];
  await runtimeService.submit(uncertain.sessionId, randomUUID(), {
    content: 'Start writer before uncertain delete',
    followUpBehavior: 'queue',
    sender: owner,
    senderName: 'Owner',
  });
  await waitFor(
    () => homes.readPendingComputerHomeWriter(uncertain.homeId)?.containerId,
    15000,
    'bound writer container for uncertain delete',
  );

  // Force docker rm to fail so stop is uncertain.
  setFault({ blockWait: true, failRm: true });
  const failedDelete = await api(
    `/api/groups/${encodeURIComponent(workspaceJid)}/sessions/${uncertain.sessionId}`,
    owner,
    'DELETE',
  );
  expect(failedDelete.status).toBe(409);
  // Session row was NOT deleted!
  expect(db.getAgent(uncertain.sessionId)).toBeTruthy();
  expect(
    homes
      .listComputerHomeStopReceipts(uncertain.homeId)
      .some((r) => r.trigger === 'session_delete' && r.state === 'uncertain'),
  ).toBe(true);

  // Clean up containers on disk and test a clean session deletion.
  clearFault();
  for (const f of fs.readdirSync(path.join(fakeDockerState, 'containers'))) {
    fs.rmSync(path.join(fakeDockerState, 'containers', f), { force: true });
  }

  const clean = await createAuthorizedHomeSession('delete-clean');
  const cleanDelete = await api(
    `/api/groups/${encodeURIComponent(workspaceJid)}/sessions/${clean.sessionId}`,
    owner,
    'DELETE',
  );
  expect(cleanDelete.status).toBe(200);
  expect(db.getAgent(clean.sessionId)).toBeUndefined();
  expect(
    homes
      .listComputerHomeStopReceipts(clean.homeId)
      .some((r) => r.trigger === 'session_delete' && r.state === 'stopped'),
  ).toBe(true);
}, 30000);

test(
  'shutdown and restart recovery stop orphaned writers and fail closed on lost create acknowledgement',
  async () => {
  // Part A: shutdown (close) stops an active writer with 'shutdown' receipt.
  const shut = await createAuthorizedHomeSession('shutdown-e2e', other);
  setFault({ blockWait: true });
  queuedTurns = [
    {
      kind: 'tool',
      name: 'write_home_file',
      arguments: { path: 'shut.txt', content: 'in-flight' },
    },
  ];
  await runtimeService.submit(shut.sessionId, randomUUID(), {
    content: 'Write during shutdown',
    followUpBehavior: 'queue',
    sender: other,
    senderName: 'Other',
  });
  await waitFor(
    () => homes.readPendingComputerHomeWriter(shut.homeId)?.containerId,
    15000,
    'bound writer container for shutdown',
  );
  await runtimeService.close();
  clearFault();
  expect(
    homes
      .listComputerHomeStopReceipts(shut.homeId)
      .some((r) => r.trigger === 'shutdown' && r.state === 'stopped'),
  ).toBe(true);
  expect(
    fs
      .readdirSync(path.join(fakeDockerState, 'containers'))
      .filter((f) => f.endsWith('.json')),
  ).toHaveLength(0);

  // Part B: orphaned pending writer with container on disk -> recover() stops it.
  runtimeService = runtimeModule.startProductRuntimeService();
  const orphan = await createAuthorizedHomeSession('recover-orphan', other);
  const orphanFence = homes.claimComputerHomeFence(
    orphan.sessionId,
    other,
    orphan.homeId,
  );
  const volumeId = `opendot-home-${randomUUID()}`;
  fs.mkdirSync(path.join(fakeDockerState, 'volumes', volumeId, 'target', 'home'), {
    recursive: true,
  });
  fs.writeFileSync(
    path.join(fakeDockerState, 'volumes', volumeId, 'meta.json'),
    JSON.stringify({
      name: volumeId,
      Labels: { 'opendot.home.id': orphan.homeId },
    }),
  );
  const sqlite = new Database(path.join(root, 'db/messages.db'));
  sqlite
    .prepare(
      'UPDATE computer_home_resources SET volume_id=?, checkpoint_revision=0 WHERE home_id=?',
    )
    .run(volumeId, orphan.homeId);
  sqlite.close();
  const writerName = `opendot-home-writer-${randomUUID()}`;
  const writerMarker = randomUUID();
  const containerId = randomBytes(32).toString('hex');
  const pendingOp = homes.beginComputerHomeWriterOperation(orphanFence, {
    name: writerName,
    marker: writerMarker,
    context: FAKE_CONTEXT,
    daemonId: 'fake-daemon-1',
    volumeId,
  });
  homes.bindComputerHomeWriterContainer(orphanFence, pendingOp, containerId);
  fs.writeFileSync(
    path.join(fakeDockerState, 'containers', `${containerId}.json`),
    JSON.stringify({
      Id: containerId,
      Name: `/${writerName}`,
      Config: {
        Labels: {
          'opendot.home.writer': writerMarker,
          'opendot.home.id': orphan.homeId,
        },
      },
      Mounts: [
        { Type: 'volume', Name: volumeId, Destination: '/workspace', RW: true },
      ],
      state: 'running',
    }),
  );
  await runtimeService.close();
  runtimeService = runtimeModule.startProductRuntimeService();
  await runtimeService.recover();
  expect(
    homes
      .listComputerHomeStopReceipts(orphan.homeId)
      .some((r) => r.trigger === 'recover' && r.state === 'stopped'),
  ).toBe(true);
  expect(
    fs
      .readdirSync(path.join(fakeDockerState, 'containers'))
      .filter((f) => f.endsWith('.json')),
  ).toHaveLength(0);

  // Part C: lost create acknowledgement (containerId === null) -> recover() records uncertain & blocks runtime.
  const lostAck = await createAuthorizedHomeSession('recover-lost-ack', other);
  const lostFence = homes.claimComputerHomeFence(
    lostAck.sessionId,
    other,
    lostAck.homeId,
  );
  const lostVolume = `opendot-home-${randomUUID()}`;
  const lostSql = new Database(path.join(root, 'db/messages.db'));
  lostSql
    .prepare(
      'UPDATE computer_home_resources SET volume_id=?, checkpoint_revision=0 WHERE home_id=?',
    )
    .run(lostVolume, lostAck.homeId);
  lostSql.close();
  homes.beginComputerHomeWriterOperation(lostFence, {
    name: `opendot-home-writer-${randomUUID()}`,
    marker: randomUUID(),
    context: FAKE_CONTEXT,
    daemonId: 'fake-daemon-1',
    volumeId: lostVolume,
  });
  await runtimeService.close();
  runtimeService = runtimeModule.startProductRuntimeService();
  await runtimeService.recover();
  expect(
    homes
      .listComputerHomeStopReceipts(lostAck.homeId)
      .some((r) => r.trigger === 'recover' && r.state === 'uncertain'),
  ).toBe(true);
  expect(homes.hasPendingComputerHomeOperation(lostAck.homeId)).toBe(true);
  expect(product.getProductRuntime(lostAck.sessionId)?.state).toBe('blocked');
}, 30000);

test(
  '5-second authorization timer stops an invalidated Home session with auth_timer receipt',
  async () => {
    const timerUser = randomUUID();
    db.createUser({
      id: timerUser,
      username: timerUser,
      display_name: timerUser,
      password_hash: 'fixture',
      role: 'member',
      status: 'active',
      must_change_password: false,
      created_at: now,
      updated_at: now,
    });
    createAuthCookie(timerUser);
    db.setRegisteredGroup(`web:${timerUser}`, {
      name: 'Timer Container',
      folder: timerUser,
      created_by: timerUser,
      executionMode: 'container',
      added_at: now,
    });
    const dot1 = db.getOrCreateDefaultAgentProfile(timerUser);
    db.assignWorkspaceAgentProfile(timerUser, dot1.id);

    const { sessionId, homeId } = await createAuthorizedHomeSession(
      'auth-timer-e2e',
      timerUser,
    );
    queuedTurns = [{ kind: 'text', text: 'INITIAL_READY' }];
    await runtimeService.submit(sessionId, randomUUID(), {
      content: 'Open session owner',
      followUpBehavior: 'queue',
      sender: timerUser,
      senderName: 'TimerUser',
    });
    await waitFor(
      () =>
        product
          .listProductInputs(sessionId)
          .find((row) => row.state === 'completed'),
      15000,
      'initial turn before auth_timer',
    );

    const dot2 = db.createAgentProfile({
      ownerUserId: timerUser,
      name: 'Replacement Dot',
    });
    db.assignWorkspaceAgentProfile(timerUser, dot2.id);

    const receipt = await waitFor(
      () =>
        homes
          .listComputerHomeStopReceipts(homeId)
          .find((r) => r.trigger === 'auth_timer' && r.state === 'stopped'),
      12000,
      'auth_timer stop receipt',
    );
    expect(receipt.trigger).toBe('auth_timer');
    expect(receipt.state).toBe('stopped');
    expect(product.getProductRuntime(sessionId)?.state).toBe('blocked');
  },
  30000,
);
