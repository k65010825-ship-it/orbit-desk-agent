import fs from 'node:fs';
import {
  McpClient,
  StdioTransport,
  StreamableHttpTransport,
  type McpTransport,
} from '@earendil-works/pi-mcp';
import { readStoredUserMcpServers } from '../mcp-utils.js';
import { SmartHomeError } from './service.js';
import {
  ensureXiaomiMcpBinding,
  xiaomiAuthFilePath,
} from './xiaomi-binding.js';

const LOGIN_TTL_MS = 3 * 60 * 1000;

interface LoginSession {
  client: McpClient;
  timer: NodeJS.Timeout;
}

const sessions = new Map<string, LoginSession>();

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function parseToolResult(result: unknown) {
  const record = asRecord(result);
  const structured = asRecord(record.structuredContent);
  const content = Array.isArray(record.content) ? record.content : [];
  const text = content
    .map((item) =>
      asRecord(item).type === 'text' ? asString(asRecord(item).text) : '',
    )
    .filter(Boolean)
    .join('\n');
  let message = asString(structured.result || structured.message || text);
  try {
    const nested = asRecord(JSON.parse(message));
    message = asString(nested.result || nested.message, message);
  } catch {
    // Plain-text tool results are expected from several MCP servers.
  }
  const qrUrl =
    asString(
      structured.qr_url ||
        structured.qrUrl ||
        structured.qrcode_url ||
        structured.qrcodeUrl,
    ) ||
    message.match(
      /https:\/\/account\.xiaomi\.com\/pass\/qr\/login[^\s\"'}\]]+/,
    )?.[0] ||
    null;
  const lowered = message.toLowerCase();
  const status =
    lowered.includes('success') || message.includes('登录成功')
      ? 'success'
      : lowered.includes('error') || message.includes('失败')
        ? 'error'
        : 'pending';
  return { status, message, qrUrl };
}

function parseJsonToolResult(result: unknown): unknown {
  const record = asRecord(result);
  const structured = asRecord(record.structuredContent);
  const raw = structured.result ?? structured;
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      return raw;
    }
  }
  if (raw && typeof raw === 'object' && Object.keys(raw).length > 0) return raw;
  const content = Array.isArray(record.content) ? record.content : [];
  const text = content
    .map((item) =>
      asRecord(item).type === 'text' ? asString(asRecord(item).text) : '',
    )
    .filter(Boolean)
    .join('\\n');
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function resultArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') {
    try {
      return resultArray(JSON.parse(value) as unknown);
    } catch {
      return [];
    }
  }
  const record = asRecord(value);
  for (const key of ['devices', 'homes', 'result']) {
    const nested = record[key];
    if (nested === undefined) continue;
    const array = resultArray(nested);
    if (array.length > 0) return array;
    if (Array.isArray(nested)) return nested;
  }
  return [];
}

async function closeSession(ownerUserId: string) {
  const session = sessions.get(ownerUserId);
  if (!session) return;
  sessions.delete(ownerUserId);
  clearTimeout(session.timer);
  await session.client.close().catch(() => undefined);
}

async function connect(ownerUserId: string): Promise<McpClient> {
  const binding = await ensureXiaomiMcpBinding(ownerUserId);
  if (!binding) {
    throw new SmartHomeError(
      'xiaomi_mcp_not_configured',
      'Xiaomi MCP is not configured on this host',
    );
  }
  const { definitions, secrets } = readStoredUserMcpServers(ownerUserId);
  const definition = definitions.servers[binding.id];
  if (!definition?.enabled) {
    throw new SmartHomeError(
      'xiaomi_mcp_not_configured',
      'Xiaomi MCP is not enabled',
    );
  }
  const secret = secrets.servers[binding.id];
  const client = new McpClient({
    name: 'opendot-xiaomi-login',
    version: '1',
    capabilities: {},
    requestTimeoutMs: 30000,
  });
  let transport: McpTransport;
  if (definition.type === 'http') {
    transport = new StreamableHttpTransport({
      url: new URL(definition.url ?? '').href,
      headers: secret?.headers,
      openGetStream: false,
      reconnect: { maxRetries: 0 },
      maxMessageBytes: 1024 * 1024,
    });
  } else {
    if (!definition.command) {
      throw new SmartHomeError(
        'xiaomi_mcp_not_configured',
        'Xiaomi MCP command is missing',
      );
    }
    transport = new StdioTransport({
      command: definition.command,
      args: definition.args,
      cwd: process.cwd(),
      inheritEnv: false,
      env: secret?.env ?? {},
      stderr: 'pipe',
      maxMessageBytes: 1024 * 1024,
      maxStderrBytes: 8192,
      closeTimeoutMs: 2000,
    });
  }
  try {
    await client.connect(transport);
    return client;
  } catch (error) {
    await client.close().catch(() => undefined);
    throw error;
  }
}

export async function startXiaomiLogin(ownerUserId: string) {
  await closeSession(ownerUserId);
  const client = await connect(ownerUserId);
  const timer = setTimeout(() => {
    void closeSession(ownerUserId);
  }, LOGIN_TTL_MS);
  timer.unref?.();
  sessions.set(ownerUserId, { client, timer });
  try {
    const result = await client.callTool(
      'login',
      {},
      {
        signal: AbortSignal.timeout(30000),
      },
    );
    if (asRecord(result).isError) {
      await closeSession(ownerUserId);
      throw new SmartHomeError(
        'xiaomi_login_failed',
        'Unable to start Xiaomi login',
      );
    }
    return parseToolResult(result);
  } catch (error) {
    await closeSession(ownerUserId);
    if (error instanceof SmartHomeError) throw error;
    throw new SmartHomeError(
      'xiaomi_login_failed',
      error instanceof Error ? error.message : 'Unable to start Xiaomi login',
    );
  }
}

export async function getXiaomiLoginStatus(ownerUserId: string) {
  const session = sessions.get(ownerUserId);
  if (!session) {
    throw new SmartHomeError(
      'xiaomi_login_not_started',
      'Xiaomi login has not been started or has expired',
    );
  }
  try {
    const result = await session.client.callTool(
      'login_status',
      {},
      {
        signal: AbortSignal.timeout(15000),
      },
    );
    if (asRecord(result).isError) {
      throw new SmartHomeError('xiaomi_login_failed', 'Xiaomi login failed');
    }
    const parsed = parseToolResult(result);
    if (parsed.status === 'success' || parsed.status === 'error') {
      await closeSession(ownerUserId);
    }
    return parsed;
  } catch (error) {
    if (error instanceof SmartHomeError) throw error;
    await closeSession(ownerUserId);
    throw new SmartHomeError(
      'xiaomi_login_failed',
      error instanceof Error ? error.message : 'Xiaomi login failed',
    );
  }
}

export async function testXiaomiConnection(ownerUserId: string) {
  const binding = await ensureXiaomiMcpBinding(ownerUserId);
  if (!binding) {
    return {
      status: 'not_configured',
      connected: false,
      homeCount: 0,
      deviceCount: 0,
      error: 'Xiaomi MCP is not configured on this host',
    } as const;
  }
  if (!fs.existsSync(xiaomiAuthFilePath(ownerUserId))) {
    return {
      status: 'not_authenticated',
      connected: false,
      homeCount: 0,
      deviceCount: 0,
      error: 'Xiaomi account has not been authorized',
    } as const;
  }

  let client: McpClient | null = null;
  try {
    client = await connect(ownerUserId);
    const [homesResult, devicesResult] = await Promise.all([
      client.callTool(
        'list_homes',
        {},
        {
          signal: AbortSignal.timeout(20000),
        },
      ),
      client.callTool(
        'list_devices',
        {},
        {
          signal: AbortSignal.timeout(20000),
        },
      ),
    ]);
    if (asRecord(homesResult).isError || asRecord(devicesResult).isError) {
      throw new Error('Xiaomi connection test failed');
    }
    const homeCount = resultArray(parseJsonToolResult(homesResult)).length;
    const deviceCount = resultArray(parseJsonToolResult(devicesResult)).length;
    return {
      status:
        deviceCount > 0 ? 'connected_with_devices' : 'connected_no_devices',
      connected: true,
      homeCount,
      deviceCount,
    } as const;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const authExpired = /auth|token|login|unauthor|401|登录|授权/i.test(
      message,
    );
    return {
      status: authExpired ? 'auth_expired' : 'network_error',
      connected: false,
      homeCount: 0,
      deviceCount: 0,
      error: message,
    } as const;
  } finally {
    await client?.close().catch(() => undefined);
  }
}
