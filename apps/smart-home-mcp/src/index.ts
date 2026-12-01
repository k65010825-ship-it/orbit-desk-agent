import { randomUUID } from 'node:crypto';
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { initDatabase } from '../../../src/db.js';
import {
  collectSmartHomeEvents,
  getSmartHomeDeviceState,
  getSmartHomeGrant,
  listSmartHomeDevices,
  listSmartHomeEvents,
  resolveSmartHomeDevices,
  runSmartHomeScene,
  setSmartHomeDeviceState,
} from '../../../src/smart-home/service.js';
import {
  verifySmartHomeConnectorToken,
  type SmartHomeConnectorIdentity,
} from '../../../src/smart-home/store.js';

const PORT = Number(process.env.SMART_HOME_MCP_PORT || 8790);
const HOST = process.env.SMART_HOME_MCP_HOST || '127.0.0.1';
const MAX_BODY_BYTES = 1024 * 1024;

type Session = {
  identity: SmartHomeConnectorIdentity;
  server: McpServer;
  transport: StreamableHTTPServerTransport;
};

const sessions = new Map<string, Session>();

function json(res: ServerResponse, status: number, body: unknown) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  });
  res.end(payload);
}

function authorized(req: IncomingMessage): SmartHomeConnectorIdentity | null {
  const header = req.headers.authorization;
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header);
  if (!match) return null;
  return verifySmartHomeConnectorToken(match[1]!.trim());
}

function requireGrant(identity: SmartHomeConnectorIdentity, control = false) {
  const grant = getSmartHomeGrant(
    identity.owner_user_id,
    identity.workspace_jid,
    identity.agent_profile_id,
  );
  if (!grant) throw new Error('Smart home workspace grant is required');
  if (control && grant.mode !== 'control')
    throw new Error('Smart home workspace grant is read-only');
  return grant;
}

function result(value: unknown) {
  const structuredContent =
    value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : { value };
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }],
    structuredContent,
  };
}

function toolError(error: unknown) {
  return {
    content: [
      {
        type: 'text' as const,
        text:
          error instanceof Error ? error.message : 'Smart home request failed',
      },
    ],
    isError: true,
  };
}

function buildServer(identity: SmartHomeConnectorIdentity): McpServer {
  const server = new McpServer({ name: 'smart-home', version: '1.0.0' });

  server.registerTool(
    'home_list_devices',
    {
      title: 'List smart home devices',
      description:
        'List the current connector owner’s authorized smart-home devices across all connected providers.',
      inputSchema: {
        room: z.string().min(1).max(120).optional(),
        type: z
          .enum([
            'light',
            'switch',
            'climate',
            'fan',
            'cover',
            'camera',
            'sensor',
            'scene',
            'other',
          ])
          .optional(),
        query: z.string().min(1).max(200).optional(),
      },
    },
    async (args) => {
      try {
        requireGrant(identity);
        return result({
          devices: listSmartHomeDevices(identity.owner_user_id, {
            room: args.room,
            type: args.type,
            query: args.query,
          }),
        });
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    'home_resolve_device',
    {
      title: 'Resolve a smart home device',
      description:
        'Resolve a natural-language device reference to authorized smart-home devices. Ask for clarification if several devices match.',
      inputSchema: {
        query: z.string().trim().min(1).max(200),
        room: z.string().min(1).max(120).optional(),
        type: z
          .enum([
            'light',
            'switch',
            'climate',
            'fan',
            'cover',
            'camera',
            'sensor',
            'scene',
            'other',
          ])
          .optional(),
      },
    },
    async (args) => {
      try {
        requireGrant(identity);
        return result({
          devices: resolveSmartHomeDevices(identity.owner_user_id, args.query, {
            room: args.room,
            type: args.type,
          }),
        });
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    'home_get_state',
    {
      title: 'Get smart home device state',
      description: 'Read the live state of one authorized smart-home device.',
      inputSchema: { device_id: z.string().uuid() },
    },
    async (args) => {
      try {
        requireGrant(identity);
        return result({
          device: await getSmartHomeDeviceState(
            identity.owner_user_id,
            args.device_id,
          ),
        });
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    'home_set_state',
    {
      title: 'Set smart home device state',
      description:
        'Control one authorized smart-home device. High-risk operations may return pending_approval; do not retry them automatically.',
      inputSchema: {
        device_id: z.string().uuid(),
        capability: z.string().trim().min(1).max(120),
        value: z.unknown(),
        request_id: z.string().trim().min(1).max(256).optional(),
      },
    },
    async (args) => {
      try {
        requireGrant(identity, true);
        return result(
          await setSmartHomeDeviceState({
            ownerUserId: identity.owner_user_id,
            workspaceJid: identity.workspace_jid,
            agentProfileId: identity.agent_profile_id,
            deviceId: args.device_id,
            capability: args.capability,
            value: args.value,
            requestId: args.request_id,
          }),
        );
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    'home_run_scene',
    {
      title: 'Run smart home scene',
      description: 'Run one authorized smart-home scene.',
      inputSchema: {
        scene_id: z.string().uuid(),
        request_id: z.string().trim().min(1).max(256).optional(),
      },
    },
    async (args) => {
      try {
        requireGrant(identity, true);
        return result(
          await runSmartHomeScene({
            ownerUserId: identity.owner_user_id,
            workspaceJid: identity.workspace_jid,
            agentProfileId: identity.agent_profile_id,
            sceneId: args.scene_id,
            requestId: args.request_id,
          }),
        );
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    'home_get_events',
    {
      title: 'Get smart home events',
      description:
        'Read recent smart-home events such as motion, person detection, offline state or state changes.',
      inputSchema: {
        limit: z.number().int().min(1).max(100).default(20),
      },
    },
    async (args) => {
      try {
        requireGrant(identity);
        await collectSmartHomeEvents(identity.owner_user_id);
        return result({
          events: listSmartHomeEvents(identity.owner_user_id, args.limit),
        });
      } catch (error) {
        return toolError(error);
      }
    },
  );

  return server;
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.byteLength;
    if (total > MAX_BODY_BYTES) throw new Error('Request body too large');
    chunks.push(buffer);
  }
  if (total === 0) return undefined;
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function handleMcp(req: IncomingMessage, res: ServerResponse) {
  const identity = authorized(req);
  if (!identity) return json(res, 401, { error: 'Unauthorized' });

  const sessionIdHeader = req.headers['mcp-session-id'];
  const sessionId = Array.isArray(sessionIdHeader)
    ? sessionIdHeader[0]
    : sessionIdHeader;
  let session = sessionId ? sessions.get(sessionId) : undefined;

  if (sessionId && !session)
    return json(res, 404, { error: 'Session not found' });
  if (
    session &&
    (session.identity.owner_user_id !== identity.owner_user_id ||
      session.identity.workspace_jid !== identity.workspace_jid)
  ) {
    return json(res, 403, { error: 'Session identity mismatch' });
  }

  let created = false;
  if (!session) {
    const server = buildServer(identity);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
    });
    transport.onclose = () => {
      const sid = transport.sessionId;
      if (sid) sessions.delete(sid);
    };
    await server.connect(transport);
    session = { identity, server, transport };
    created = true;
  }

  const body = req.method === 'POST' ? await readBody(req) : undefined;
  await session.transport.handleRequest(req, res, body);
  if (created) {
    const sid = session.transport.sessionId;
    if (sid) sessions.set(sid, session);
  }
}

initDatabase();

const httpServer = createServer((req, res) => {
  const url = new URL(
    req.url || '/',
    `http://${req.headers.host || 'localhost'}`,
  );
  if (url.pathname === '/health') {
    return json(res, 200, { status: 'healthy', service: 'smart-home-mcp' });
  }
  if (url.pathname === '/mcp') {
    void handleMcp(req, res).catch((error) => {
      if (!res.headersSent) {
        json(res, 500, {
          error:
            error instanceof Error ? error.message : 'Smart home MCP failure',
        });
      } else {
        res.end();
      }
    });
    return;
  }
  return json(res, 404, { error: 'Not found' });
});

httpServer.listen(PORT, HOST, () => {
  console.log(`smart-home-mcp listening on http://${HOST}:${PORT}/mcp`);
});

async function shutdown() {
  await Promise.all(
    [...sessions.values()].map((session) => session.server.close()),
  );
  httpServer.close(() => process.exit(0));
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
