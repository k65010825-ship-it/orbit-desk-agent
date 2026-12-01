import fs from 'node:fs/promises';
import path from 'node:path';
import { getGroupsByOwner } from '../db.js';
import {
  getUserMcpSecretsFilePath,
  getUserMcpServersDir,
  getUserMcpServersFilePath,
  readStoredUserMcpServers,
} from '../mcp-utils.js';
import {
  createSmartHomeConnectorToken,
  verifySmartHomeConnectorToken,
} from './store.js';

const SERVER_ID = 'smart-home';
const TOOLS = [
  'home_list_devices',
  'home_resolve_device',
  'home_get_state',
  'home_set_state',
  'home_run_scene',
  'home_get_events',
];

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

export function smartHomeMcpUrl(): string | null {
  if (process.env.SMART_HOME_MCP_DISABLED === 'true') return null;
  const configured =
    process.env.SMART_HOME_MCP_URL?.trim() || 'http://127.0.0.1:8790';
  return configured.replace(/\/+$/, '');
}

export async function ensureSmartHomeMcpBinding(ownerUserId: string) {
  const baseUrl = smartHomeMcpUrl();
  if (!baseUrl) return null;
  const workspace = getGroupsByOwner(ownerUserId)
    .filter((group) => group.jid.startsWith('web:'))
    .sort((left, right) => Number(right.is_home) - Number(left.is_home))[0];
  if (!workspace) return null;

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
  const previousSecret = secrets[SERVER_ID] ?? {};
  const previousHeaders = (previousSecret.headers ?? {}) as Record<
    string,
    string
  >;
  const previousToken = previousHeaders.Authorization?.replace(
    /^Bearer\s+/i,
    '',
  );
  const previousIdentity = previousToken
    ? verifySmartHomeConnectorToken(previousToken)
    : null;
  const token =
    previousIdentity &&
    previousIdentity.owner_user_id === ownerUserId &&
    previousIdentity.workspace_jid === workspace.jid
      ? previousToken!
      : createSmartHomeConnectorToken({
          ownerUserId,
          workspaceJid: workspace.jid,
        }).token;

  definitions[SERVER_ID] = {
    type: 'http',
    url: `${baseUrl}/mcp`,
    enabled: true,
    description: 'Managed Smart Home MCP',
    managedBy: 'smart-home',
    addedAt:
      typeof previous?.addedAt === 'string'
        ? previous.addedAt
        : new Date().toISOString(),
    pi: {
      version: 1,
      enabled: true,
      location: { kind: 'host' },
      tools: TOOLS,
    },
  };
  secrets[SERVER_ID] = {
    ...previousSecret,
    headers: {
      ...previousHeaders,
      Authorization: `Bearer ${token}`,
    },
  };

  await writeStore(
    ownerUserId,
    definitions as Record<string, unknown>,
    secrets as Record<string, unknown>,
  );
  return { id: SERVER_ID, url: `${baseUrl}/mcp`, workspaceJid: workspace.jid };
}
