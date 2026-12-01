import fs from 'node:fs/promises';
import path from 'node:path';
import { DATA_DIR } from '../config.js';
import {
  getUserMcpSecretsFilePath,
  getUserMcpServersDir,
  getUserMcpServersFilePath,
  readStoredUserMcpServers,
} from '../mcp-utils.js';

const SERVER_ID = 'opendot-xiaomi';

function safeOwnerSegment(ownerUserId: string) {
  return ownerUserId.replace(/[^a-zA-Z0-9_-]/g, '_');
}

export function xiaomiAuthFilePath(ownerUserId: string) {
  return path.join(
    DATA_DIR,
    'xiaomi',
    safeOwnerSegment(ownerUserId),
    'auth.json',
  );
}

async function ensureXiaomiAuthDirectory(ownerUserId: string) {
  const authFile = xiaomiAuthFilePath(ownerUserId);
  await fs.mkdir(path.dirname(authFile), { recursive: true, mode: 0o700 });
  await fs.chmod(path.dirname(authFile), 0o700).catch(() => undefined);
  await fs.chmod(authFile, 0o600).catch(() => undefined);
  return authFile;
}

function jsonStringRecord(value: string | undefined, envName: string) {
  if (!value?.trim()) return {};
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('expected an object');
    }
    return Object.fromEntries(
      Object.entries(parsed).map(([key, item]) => [key, String(item)]),
    );
  } catch (error) {
    throw new Error(`${envName} must be a JSON object`, { cause: error });
  }
}

function jsonStringArray(value: string | undefined, envName: string) {
  if (!value?.trim()) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    if (
      !Array.isArray(parsed) ||
      parsed.some((item) => typeof item !== 'string')
    ) {
      throw new Error('expected a string array');
    }
    return parsed as string[];
  } catch (error) {
    throw new Error(`${envName} must be a JSON string array`, { cause: error });
  }
}

async function writeStore(
  ownerUserId: string,
  definitions: Record<string, unknown>,
  secrets: Record<string, unknown>,
): Promise<void> {
  const dir = getUserMcpServersDir(ownerUserId);
  const definitionPath = getUserMcpServersFilePath(ownerUserId);
  const secretPath = getUserMcpSecretsFilePath(ownerUserId);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  await fs.chmod(dir, 0o700).catch(() => undefined);
  const suffix = `${process.pid}.${Date.now()}.tmp`;
  const definitionTmp = `${definitionPath}.${suffix}`;
  const secretTmp = `${secretPath}.${suffix}`;
  try {
    await fs.writeFile(
      definitionTmp,
      `${JSON.stringify({ servers: definitions }, null, 2)}\n`,
      { mode: 0o600 },
    );
    await fs.writeFile(
      secretTmp,
      `${JSON.stringify({ servers: secrets }, null, 2)}\n`,
      { mode: 0o600 },
    );
    await fs.rename(secretTmp, secretPath);
    await fs.rename(definitionTmp, definitionPath);
  } finally {
    await fs.rm(definitionTmp, { force: true });
    await fs.rm(secretTmp, { force: true });
  }
}

/** Create the hidden MCP binding used by XiaomiProvider. It is intentionally
 * excluded from the ordinary MCP runtime and management UI. */
export async function ensureXiaomiMcpBinding(ownerUserId: string) {
  const url = process.env.XIAOMI_MCP_URL?.trim();
  const command = process.env.XIAOMI_MCP_COMMAND?.trim();
  if (!url && !command) return null;

  const args = jsonStringArray(
    process.env.XIAOMI_MCP_ARGS_JSON,
    'XIAOMI_MCP_ARGS_JSON',
  );
  const authFile = await ensureXiaomiAuthDirectory(ownerUserId);
  const runtimeArgs = args.map((arg) => arg.replaceAll('{authFile}', authFile));
  const env = jsonStringRecord(
    process.env.XIAOMI_MCP_ENV_JSON,
    'XIAOMI_MCP_ENV_JSON',
  );
  const authorization = process.env.XIAOMI_MCP_AUTHORIZATION?.trim();

  const store = await readStoredUserMcpServers(ownerUserId);
  const definitions = store.definitions.servers as unknown as Record<
    string,
    Record<string, unknown>
  >;
  const secrets = store.secrets.servers as unknown as Record<
    string,
    Record<string, unknown>
  >;
  const previous = definitions[SERVER_ID];
  const base = {
    enabled: true,
    description: 'Managed Xiaomi MIoT MCP',
    managedBy: 'xiaomi',
    addedAt:
      typeof previous?.addedAt === 'string'
        ? previous.addedAt
        : new Date().toISOString(),
  };
  definitions[SERVER_ID] = url
    ? { ...base, type: 'http', url }
    : {
        ...base,
        command,
        ...(runtimeArgs.length > 0 ? { args: runtimeArgs } : {}),
      };
  secrets[SERVER_ID] = {
    ...(Object.keys(env).length > 0 ? { env } : {}),
    ...(authorization ? { headers: { Authorization: authorization } } : {}),
  };
  await writeStore(
    ownerUserId,
    definitions as Record<string, unknown>,
    secrets as Record<string, unknown>,
  );
  return {
    id: SERVER_ID,
    transport: url ? 'http' : 'stdio',
    authFile,
  } as const;
}
