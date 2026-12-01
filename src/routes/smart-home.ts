import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import type { Variables } from '../web-context.js';
import { authMiddleware } from '../middleware/auth.js';
import type { AuthUser } from '../types.js';
import {
  SmartHomeError,
  approveSmartHomeCommand,
  collectSmartHomeEvents,
  createSmartHomeProvider,
  denySmartHomeCommand,
  findXiaomiSmartHomeProvider,
  getSmartHomeDeviceState,
  listSmartHomeCommands,
  listSmartHomeDevices,
  listSmartHomeEvents,
  listSmartHomeGrants,
  listSmartHomeProviders,
  removeSmartHomeGrant,
  removeSmartHomeProvider,
  resolveSmartHomeDevices,
  runSmartHomeScene,
  saveSmartHomeGrant,
  setSmartHomeDeviceState,
  setSmartHomeProviderEnabled,
  syncSmartHomeProvider,
} from '../smart-home/service.js';
import { ensureSmartHomeMcpBinding } from '../smart-home/mcp-binding.js';
import { ensureXiaomiMcpBinding } from '../smart-home/xiaomi-binding.js';
import {
  getXiaomiLoginStatus,
  startXiaomiLogin,
  testXiaomiConnection,
} from '../smart-home/xiaomi-login.js';

const routes = new Hono<{ Variables: Variables }>();
routes.use('*', authMiddleware);
routes.use(
  '*',
  bodyLimit({
    maxSize: 128 * 1024,
    onError: (c) => c.json({ error: 'Smart home request is too large' }, 413),
  }),
);

const ProviderCreate = z.object({
  kind: z.enum(['mock', 'mcp', 'home_assistant', 'xiaomi']),
  name: z.string().trim().min(1).max(120),
  config: z.record(z.string(), z.unknown()).optional(),
  secret: z.record(z.string(), z.unknown()).optional(),
});

const GrantInput = z.object({
  workspaceJid: z.string().trim().min(1).max(512),
  agentProfileId: z.string().trim().max(256).optional(),
  mode: z.enum(['read', 'control']),
  deviceIds: z.array(z.string().uuid()).max(1000).optional(),
  approvalMode: z.enum(['auto', 'confirm', 'deny']),
});

const DeviceSetInput = z.object({
  workspaceJid: z.string().trim().min(1).max(512),
  agentProfileId: z.string().trim().max(256).optional(),
  capability: z.string().trim().min(1).max(120),
  value: z.unknown(),
  requestId: z.string().trim().min(1).max(256).optional(),
});

function error(c: any, error: unknown) {
  if (error instanceof SmartHomeError) {
    const status =
      error.code === 'device_not_found' ||
      error.code === 'provider_not_found' ||
      error.code === 'grant_not_found' ||
      error.code === 'command_not_found' ||
      error.code === 'scene_not_found'
        ? 404
        : error.code === 'grant_required' ||
            error.code === 'read_only' ||
            error.code === 'approval_denied'
          ? 403
          : error.code === 'command_not_pending' ||
              error.code === 'device_offline' ||
              error.code === 'provider_disabled' ||
              error.code === 'xiaomi_mcp_not_configured' ||
              error.code === 'xiaomi_login_not_started'
            ? 409
            : 400;
    return c.json({ error: error.code, message: error.message }, status);
  }
  return c.json(
    {
      error: 'smart_home_failed',
      message:
        error instanceof Error ? error.message : 'Smart home request failed',
    },
    500,
  );
}

routes.get('/status', async (c) => {
  const user = c.get('user') as AuthUser;
  try {
    await ensureSmartHomeMcpBinding(user.id);
  } catch {
    // The Smart Home UI remains usable while an external MCP is unavailable.
  }
  const providers = listSmartHomeProviders(user.id);
  const devices = listSmartHomeDevices(user.id);
  const commands = listSmartHomeCommands(user.id, 10);
  return c.json({
    enabled: true,
    providers,
    devices,
    grants: listSmartHomeGrants(user.id),
    recentCommands: commands,
    pendingApprovals: commands.filter(
      (command) => command.status === 'pending_approval',
    ).length,
  });
});

routes.post('/xiaomi/login/start', async (c) => {
  const user = c.get('user') as AuthUser;
  try {
    return c.json(await startXiaomiLogin(user.id));
  } catch (err) {
    return error(c, err);
  }
});

routes.get('/xiaomi/login/status', async (c) => {
  const user = c.get('user') as AuthUser;
  try {
    return c.json(await getXiaomiLoginStatus(user.id));
  } catch (err) {
    return error(c, err);
  }
});

routes.post('/xiaomi/test', async (c) => {
  const user = c.get('user') as AuthUser;
  return c.json(await testXiaomiConnection(user.id));
});

routes.get('/providers', (c) => {
  const user = c.get('user') as AuthUser;
  return c.json({ providers: listSmartHomeProviders(user.id) });
});

routes.post('/providers', async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = ProviderCreate.safeParse(body);
  if (!parsed.success)
    return c.json(
      { error: 'invalid_request', details: parsed.error.format() },
      400,
    );
  const user = c.get('user') as AuthUser;
  try {
    let input = parsed.data;
    if (parsed.data.kind === 'xiaomi') {
      const binding = await ensureXiaomiMcpBinding(user.id);
      if (!binding) {
        throw new SmartHomeError(
          'xiaomi_mcp_not_configured',
          'Xiaomi MCP is not configured on this host',
        );
      }
      const existing = findXiaomiSmartHomeProvider(user.id);
      if (existing) {
        if (!existing.enabled) {
          setSmartHomeProviderEnabled(user.id, existing.id, true);
        }
        try {
          const synced = await syncSmartHomeProvider(user.id, existing.id);
          return c.json({ ...synced, reused: true });
        } catch (error) {
          return c.json(
            {
              provider: existing,
              reused: true,
              syncError:
                error instanceof Error ? error.message : 'Initial sync failed',
            },
            200,
          );
        }
      }
      input = {
        ...parsed.data,
        config: { ...(parsed.data.config ?? {}), serverId: binding.id },
      };
    }
    const provider = createSmartHomeProvider(user.id, input);
    let syncError: string | null = null;
    if (parsed.data.kind === 'mock' || parsed.data.kind === 'xiaomi') {
      try {
        await syncSmartHomeProvider(user.id, provider.id);
      } catch (error) {
        syncError =
          error instanceof Error ? error.message : 'Initial sync failed';
        if (parsed.data.kind === 'mock') {
          // The mock provider remains usable even if its first sync needs a retry.
          syncError = null;
        }
      }
    }
    return c.json(
      { provider, reused: false, ...(syncError ? { syncError } : {}) },
      201,
    );
  } catch (err) {
    return error(c, err);
  }
});

routes.patch('/providers/:id', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  if (typeof body.enabled !== 'boolean')
    return c.json({ error: 'invalid_request' }, 400);
  const user = c.get('user') as AuthUser;
  try {
    return c.json({
      provider: setSmartHomeProviderEnabled(
        user.id,
        c.req.param('id'),
        body.enabled,
      ),
    });
  } catch (err) {
    return error(c, err);
  }
});

routes.delete('/providers/:id', (c) => {
  const user = c.get('user') as AuthUser;
  try {
    removeSmartHomeProvider(user.id, c.req.param('id'));
    return c.body(null, 204);
  } catch (err) {
    return error(c, err);
  }
});

routes.post('/providers/:id/sync', async (c) => {
  const user = c.get('user') as AuthUser;
  try {
    return c.json(await syncSmartHomeProvider(user.id, c.req.param('id')));
  } catch (err) {
    return error(c, err);
  }
});

routes.get('/devices', (c) => {
  const user = c.get('user') as AuthUser;
  return c.json({
    devices: listSmartHomeDevices(user.id, {
      providerId: c.req.query('providerId') || undefined,
      room: c.req.query('room') || undefined,
      type: c.req.query('type') || undefined,
      query: c.req.query('q') || undefined,
    }),
  });
});

routes.get('/devices/resolve', (c) => {
  const user = c.get('user') as AuthUser;
  const query = (c.req.query('q') || '').trim();
  if (!query) return c.json({ devices: [] });
  return c.json({
    devices: resolveSmartHomeDevices(user.id, query, {
      room: c.req.query('room') || undefined,
      type: c.req.query('type') || undefined,
    }),
  });
});

routes.get('/devices/:id/state', async (c) => {
  const user = c.get('user') as AuthUser;
  try {
    return c.json({
      device: await getSmartHomeDeviceState(user.id, c.req.param('id')),
    });
  } catch (err) {
    return error(c, err);
  }
});

routes.post('/devices/:id/set', async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = DeviceSetInput.safeParse(body);
  if (!parsed.success)
    return c.json(
      { error: 'invalid_request', details: parsed.error.format() },
      400,
    );
  const user = c.get('user') as AuthUser;
  try {
    return c.json(
      await setSmartHomeDeviceState({
        ownerUserId: user.id,
        workspaceJid: parsed.data.workspaceJid,
        agentProfileId: parsed.data.agentProfileId,
        deviceId: c.req.param('id'),
        capability: parsed.data.capability,
        value: parsed.data.value,
        requestId: parsed.data.requestId,
      }),
    );
  } catch (err) {
    return error(c, err);
  }
});

routes.post('/scenes/:id/run', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const user = c.get('user') as AuthUser;
  const workspaceJid =
    typeof body.workspaceJid === 'string' ? body.workspaceJid : '';
  if (!workspaceJid) return c.json({ error: 'invalid_request' }, 400);
  try {
    return c.json(
      await runSmartHomeScene({
        ownerUserId: user.id,
        workspaceJid,
        agentProfileId:
          typeof body.agentProfileId === 'string'
            ? body.agentProfileId
            : undefined,
        sceneId: c.req.param('id'),
        requestId:
          typeof body.requestId === 'string' ? body.requestId : undefined,
      }),
    );
  } catch (err) {
    return error(c, err);
  }
});

routes.get('/grants', (c) => {
  const user = c.get('user') as AuthUser;
  return c.json({ grants: listSmartHomeGrants(user.id) });
});

routes.put('/grants', async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = GrantInput.safeParse(body);
  if (!parsed.success)
    return c.json(
      { error: 'invalid_request', details: parsed.error.format() },
      400,
    );
  const user = c.get('user') as AuthUser;
  try {
    return c.json({
      grant: saveSmartHomeGrant({
        ownerUserId: user.id,
        workspaceJid: parsed.data.workspaceJid,
        agentProfileId: parsed.data.agentProfileId,
        mode: parsed.data.mode,
        deviceIds: parsed.data.deviceIds,
        approvalMode: parsed.data.approvalMode,
      }),
    });
  } catch (err) {
    return error(c, err);
  }
});

routes.delete('/grants/:id', (c) => {
  const user = c.get('user') as AuthUser;
  try {
    removeSmartHomeGrant(user.id, c.req.param('id'));
    return c.body(null, 204);
  } catch (err) {
    return error(c, err);
  }
});

routes.get('/commands', (c) => {
  const user = c.get('user') as AuthUser;
  const limit = Number(c.req.query('limit') || 50);
  return c.json({
    commands: listSmartHomeCommands(
      user.id,
      Number.isFinite(limit) ? limit : 50,
    ),
  });
});

routes.post('/commands/:id/approve', async (c) => {
  const user = c.get('user') as AuthUser;
  try {
    return c.json(await approveSmartHomeCommand(user.id, c.req.param('id')));
  } catch (err) {
    return error(c, err);
  }
});

routes.post('/commands/:id/deny', (c) => {
  const user = c.get('user') as AuthUser;
  try {
    return c.json(denySmartHomeCommand(user.id, c.req.param('id')));
  } catch (err) {
    return error(c, err);
  }
});

routes.get('/events', (c) => {
  const user = c.get('user') as AuthUser;
  return c.json({ events: listSmartHomeEvents(user.id) });
});

routes.post('/events/collect', async (c) => {
  const user = c.get('user') as AuthUser;
  try {
    return c.json({ events: await collectSmartHomeEvents(user.id) });
  } catch (err) {
    return error(c, err);
  }
});

export default routes;
