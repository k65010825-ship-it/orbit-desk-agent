import fs from 'node:fs';
import path from 'node:path';
import { McpClient, StreamableHttpTransport } from '@earendil-works/pi-mcp';
import { initDatabase, getAllUsers } from '../src/db.js';
import {
  getUserMcpSecretsFilePath,
  getUserMcpServersFilePath,
} from '../src/mcp-utils.js';

initDatabase();
const explicitOwner = process.env.SMART_HOME_SMOKE_OWNER_ID?.trim();
const owner = explicitOwner || getAllUsers().find((user) => user.role === 'admin')?.id;
if (!owner) throw new Error('No admin owner available for smart-home smoke test');
const definition = JSON.parse(
  fs.readFileSync(getUserMcpServersFilePath(owner), 'utf8'),
).servers?.['smart-home'];
const secrets = JSON.parse(
  fs.readFileSync(getUserMcpSecretsFilePath(owner), 'utf8'),
).servers?.['smart-home'];
const authorization = secrets?.headers?.Authorization;
if (!definition || !authorization)
  throw new Error('Managed smart-home MCP binding is missing');
const client = new McpClient({
  name: 'opendot-smart-home-smoke',
  version: '1',
  capabilities: {},
  requestTimeoutMs: 10000,
});
const transport = new StreamableHttpTransport({
  url: definition.url,
  headers: { Authorization: authorization },
  openGetStream: false,
  reconnect: { maxRetries: 0 },
  maxMessageBytes: 262144,
});
try {
  await client.connect(transport);
  const tools = await client.listTools();
  const expected = [
    'home_list_devices',
    'home_resolve_device',
    'home_get_state',
    'home_set_state',
    'home_run_scene',
    'home_get_events',
  ];
  for (const name of expected)
    if (!tools.some((tool) => tool.name === name))
      throw new Error(`Missing smart-home tool: ${name}`);
  const result = await client.callTool('home_list_devices', {});
  if (result.isError) throw new Error('home_list_devices returned an error');
  const devices = result.structuredContent?.devices;
  console.log(
    JSON.stringify(
      {
        ok: true,
        tools: tools.map((tool) => tool.name),
        deviceCount: Array.isArray(devices) ? devices.length : null,
      },
      null,
      2,
    ),
  );
} finally {
  await client.close();
}
