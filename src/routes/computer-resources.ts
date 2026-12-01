import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import { authMiddleware } from '../middleware/auth.js';
import {
  getAgent,
  getRegisteredGroup,
  getSessionChannelOwner,
  listChannelMountsBySession,
  listImContextBindingsByAgent,
} from '../db.js';
import { canAccessGroup, type Variables } from '../web-context.js';
import { groupSessionOrigin } from '../bot-groups/discussion-store.js';
import { getBotHandoffAssociationBySession } from '../bot-groups/handoff-store.js';
import { getCollaborationChild } from '../personal-agent/collaboration/store.js';
import {
  getCloudPlacement,
  requireProductRuntime,
} from '../personal-agent/product-runtime-store.js';
import { readLocalComputer } from '../personal-agent/computer-resources/local-device.js';
import type {
  ComputerReadProjection,
  ComputerSessionReadResponse,
} from '../personal-agent/computer-resources/contract.js';
import { resolveComputerExecutionBinding } from '../personal-agent/computer-resources/authority.js';
import { listSessionMcpConsents } from '../personal-agent/mcp-session-store.js';
import {
  ackScreenControlCommand,
  acquireScreenControlLease,
  acquireScreenViewLease,
  beginScreenControlCommand,
  closeScreenViewLease,
  readScreenLeaseSummary,
  revokeScreenControlLease,
  ScreenControlActionSchema,
  ScreenLeaseError,
} from '../personal-agent/computer-resources/screen-lease.js';

const routes = new Hono<{ Variables: Variables }>();

const leaseBodyLimit = bodyLimit({
  maxSize: 16 * 1024,
  onError: (c) => c.json({ error: 'Request too large' }, 413),
});

function forbidTokenInUrl(c: Context<{ Variables: Variables }>) {
  if (
    c.req.query('token') !== undefined ||
    c.req.query('leaseToken') !== undefined ||
    c.req.query('lease_token') !== undefined
  ) {
    return c.json(
      {
        error: 'Lease tokens must not be placed in URLs',
        code: 'TOKEN_IN_URL_FORBIDDEN',
      },
      400,
    );
  }
  return null;
}

function resolveOwnedPrivateSession(c: Context<{ Variables: Variables }>): {
  userId: string;
  sessionId: string;
  computer: ComputerReadProjection | null;
} | null {
  const user = c.get('user');
  const jid = c.req.param('jid');
  const sessionId = c.req.param('sessionId');
  if (!jid || !sessionId) return null;
  const group = getRegisteredGroup(jid);
  if (!group || !canAccessGroup(user, { ...group, jid })) return null;
  try {
    const runtime = requireProductRuntime(sessionId, user.id);
    const agent = getAgent(sessionId);
    if (
      runtime.workspace_jid !== jid ||
      runtime.state !== 'ready' ||
      runtime.goal_id ||
      !['pi-durable', 'pi-coding-agent'].includes(runtime.runtime_kind) ||
      getCloudPlacement(sessionId) ||
      groupSessionOrigin(sessionId) ||
      getBotHandoffAssociationBySession(sessionId) ||
      getCollaborationChild(sessionId) ||
      !agent ||
      (agent.source_kind && agent.source_kind !== 'manual') ||
      getSessionChannelOwner(runtime.group_folder, sessionId) ||
      listChannelMountsBySession(sessionId).length ||
      listImContextBindingsByAgent(sessionId).length
    )
      return null;
    const computer = readLocalComputer(sessionId, user.id) ?? null;
    return { userId: user.id, sessionId, computer };
  } catch {
    return null;
  }
}

function extractToken(
  c: Context<{ Variables: Variables }>,
  bodyToken?: string,
): string | undefined {
  const headerToken = c.req.header('X-Screen-Lease-Token');
  if (
    headerToken !== undefined &&
    bodyToken !== undefined &&
    headerToken !== bodyToken
  ) {
    throw new ScreenLeaseError(
      'INVALID_REQUEST',
      400,
      'Conflicting lease token',
    );
  }
  return headerToken ?? bodyToken;
}

function handleLeaseError(
  c: Context<{ Variables: Variables }>,
  error: unknown,
) {
  if (error instanceof ScreenLeaseError) {
    return c.json({ error: error.message, code: error.code }, error.status);
  }
  return c.json({ error: 'Screen lease unavailable' }, 409);
}

/** Versioned read projection only. No provisioning, connection or dispatch. */
routes.get('/:jid/sessions/:sessionId/computer', authMiddleware, (c) => {
  c.header('Cache-Control', 'private, no-store');
  const resolved = resolveOwnedPrivateSession(c);
  if (!resolved) return c.json({ error: 'Session not found' }, 404);
  const { userId, sessionId, computer } = resolved;
  let authorization: ComputerSessionReadResponse['authorization'] = null;
  if (computer) {
    for (const consent of listSessionMcpConsents(sessionId, userId).reverse()) {
      if (consent.state !== 'active') continue;
      try {
        const binding = resolveComputerExecutionBinding(
          sessionId,
          userId,
          consent.id,
        );
        if (
          binding.resourceId !== computer.resource.id ||
          binding.dotId !== computer.binding.dotId
        )
          continue;
        authorization = {
          state: 'active',
          observe: binding.observe,
          act: binding.act,
          images: binding.images,
          expiresAt: binding.expiresAt,
        };
        break;
      } catch {
        /* Missing, expired, revoked or changed grant is not authority. */
      }
    }
  }
  const response: ComputerSessionReadResponse = {
    version: 1,
    computer,
    authorization,
    screenLease: computer?.screenLease ?? null,
  };
  return c.json(response);
});

routes.use(
  '/:jid/sessions/:sessionId/computer/screen-lease/*',
  authMiddleware,
  leaseBodyLimit,
  async (c, next) => {
    c.header('Cache-Control', 'private, no-store');
    const urlTokenError = forbidTokenInUrl(c);
    if (urlTokenError) return urlTokenError;
    await next();
  },
);

const ViewAcquireSchema = z
  .object({
    ttlSeconds: z.number().int().min(1).max(900).optional(),
  })
  .strict();

routes.post(
  '/:jid/sessions/:sessionId/computer/screen-lease/view',
  async (c) => {
    const resolved = resolveOwnedPrivateSession(c);
    if (!resolved || !resolved.computer)
      return c.json({ error: 'Session not found' }, 404);
    const { userId, sessionId, computer } = resolved;
    if (computer.resource.state !== 'online') {
      return c.json(
        {
          error: 'Computer resource is offline or unavailable',
          code: 'SCREEN_RESOURCE_UNAVAILABLE',
        },
        409,
      );
    }
    const raw = await c.req.json().catch(() => ({}));
    const parsed = ViewAcquireSchema.safeParse(raw ?? {});
    if (!parsed.success)
      return c.json(
        { error: 'Invalid view lease request', code: 'INVALID_REQUEST' },
        400,
      );
    try {
      const lease = acquireScreenViewLease({
        resourceId: computer.resource.id,
        ownerId: userId,
        sessionId,
        dotId: computer.binding.dotId,
        ttlSeconds: parsed.data.ttlSeconds,
      });
      const summary = readScreenLeaseSummary({
        resourceId: computer.resource.id,
        ownerId: userId,
        sessionId,
        available: true,
      });
      return c.json({ version: 1, lease, summary }, 201);
    } catch (error) {
      return handleLeaseError(c, error);
    }
  },
);

const ViewCloseSchema = z
  .object({
    leaseId: z.uuid(),
    token: z.string().min(16).max(256).optional(),
  })
  .strict();

routes.post(
  '/:jid/sessions/:sessionId/computer/screen-lease/view/close',
  async (c) => {
    const resolved = resolveOwnedPrivateSession(c);
    if (!resolved || !resolved.computer)
      return c.json({ error: 'Session not found' }, 404);
    const { userId, sessionId, computer } = resolved;
    const parsed = ViewCloseSchema.safeParse(
      await c.req.json().catch(() => null),
    );
    if (!parsed.success)
      return c.json(
        { error: 'Invalid view close request', code: 'INVALID_REQUEST' },
        400,
      );
    try {
      const token = extractToken(c, parsed.data.token);
      if (!token) {
        throw new ScreenLeaseError(
          'LEASE_TOKEN_INVALID',
          403,
          'View lease token required',
        );
      }
      const closed = closeScreenViewLease({
        resourceId: computer.resource.id,
        ownerId: userId,
        sessionId,
        leaseId: parsed.data.leaseId,
        token,
      });
      const summary = readScreenLeaseSummary({
        resourceId: computer.resource.id,
        ownerId: userId,
        sessionId,
        available: computer.resource.state === 'online',
      });
      return c.json({ version: 1, ...closed, summary });
    } catch (error) {
      return handleLeaseError(c, error);
    }
  },
);

const ControlAcquireSchema = z
  .object({
    preempt: z.boolean().optional(),
    ttlSeconds: z.number().int().min(1).max(300).optional(),
  })
  .strict();

routes.post(
  '/:jid/sessions/:sessionId/computer/screen-lease/control',
  async (c) => {
    const resolved = resolveOwnedPrivateSession(c);
    if (!resolved || !resolved.computer)
      return c.json({ error: 'Session not found' }, 404);
    const { userId, sessionId, computer } = resolved;
    if (computer.resource.state !== 'online') {
      return c.json(
        {
          error: 'Computer resource is offline or unavailable',
          code: 'SCREEN_RESOURCE_UNAVAILABLE',
        },
        409,
      );
    }
    const raw = await c.req.json().catch(() => ({}));
    const parsed = ControlAcquireSchema.safeParse(raw ?? {});
    if (!parsed.success)
      return c.json(
        { error: 'Invalid control lease request', code: 'INVALID_REQUEST' },
        400,
      );
    try {
      const lease = acquireScreenControlLease({
        resourceId: computer.resource.id,
        ownerId: userId,
        sessionId,
        dotId: computer.binding.dotId,
        preempt: parsed.data.preempt,
        ttlSeconds: parsed.data.ttlSeconds,
      });
      const summary = readScreenLeaseSummary({
        resourceId: computer.resource.id,
        ownerId: userId,
        sessionId,
        available: true,
      });
      return c.json({ version: 1, lease, summary }, 201);
    } catch (error) {
      return handleLeaseError(c, error);
    }
  },
);

const ControlRevokeSchema = z
  .object({
    leaseId: z.uuid().optional(),
    expectedEpoch: z.number().int().nonnegative().optional(),
    token: z.string().min(16).max(256).optional(),
    reason: z.string().min(1).max(128).optional(),
  })
  .strict();

routes.post(
  '/:jid/sessions/:sessionId/computer/screen-lease/control/revoke',
  async (c) => {
    const resolved = resolveOwnedPrivateSession(c);
    if (!resolved || !resolved.computer)
      return c.json({ error: 'Session not found' }, 404);
    const { userId, sessionId, computer } = resolved;
    const raw = await c.req.json().catch(() => ({}));
    const parsed = ControlRevokeSchema.safeParse(raw ?? {});
    if (!parsed.success)
      return c.json(
        { error: 'Invalid revoke request', code: 'INVALID_REQUEST' },
        400,
      );
    try {
      const token = extractToken(c, parsed.data.token);
      const revoked = revokeScreenControlLease({
        resourceId: computer.resource.id,
        ownerId: userId,
        expectedEpoch: parsed.data.expectedEpoch,
        leaseId: parsed.data.leaseId,
        token,
        reason: parsed.data.reason,
      });
      const summary = readScreenLeaseSummary({
        resourceId: computer.resource.id,
        ownerId: userId,
        sessionId,
        available: computer.resource.state === 'online',
      });
      return c.json({ version: 1, ...revoked, summary });
    } catch (error) {
      return handleLeaseError(c, error);
    }
  },
);

const ControlCommandSchema = z
  .object({
    leaseId: z.uuid(),
    fencingEpoch: z.number().int().nonnegative(),
    requestId: z.string().min(1).max(256),
    action: ScreenControlActionSchema,
    token: z.string().min(16).max(256).optional(),
  })
  .strict();

routes.post(
  '/:jid/sessions/:sessionId/computer/screen-lease/control/commands',
  async (c) => {
    const resolved = resolveOwnedPrivateSession(c);
    if (!resolved || !resolved.computer)
      return c.json({ error: 'Session not found' }, 404);
    const { userId, sessionId, computer } = resolved;
    if (computer.resource.state !== 'online') {
      return c.json(
        {
          error: 'Computer resource is offline or unavailable',
          code: 'SCREEN_RESOURCE_UNAVAILABLE',
        },
        409,
      );
    }
    const parsed = ControlCommandSchema.safeParse(
      await c.req.json().catch(() => null),
    );
    if (!parsed.success)
      return c.json(
        { error: 'Invalid screen control command', code: 'INVALID_REQUEST' },
        400,
      );
    try {
      const token = extractToken(c, parsed.data.token);
      if (!token) {
        throw new ScreenLeaseError(
          'LEASE_TOKEN_INVALID',
          403,
          'Screen control lease token required',
        );
      }
      const receipt = beginScreenControlCommand({
        resourceId: computer.resource.id,
        ownerId: userId,
        sessionId,
        dotId: computer.binding.dotId,
        leaseId: parsed.data.leaseId,
        token,
        fencingEpoch: parsed.data.fencingEpoch,
        requestId: parsed.data.requestId,
        action: parsed.data.action,
      });
      return c.json({ version: 1, replayed: false, receipt }, 202);
    } catch (error) {
      return handleLeaseError(c, error);
    }
  },
);

const ControlCommandAckSchema = z
  .object({
    leaseId: z.uuid(),
    fencingEpoch: z.number().int().nonnegative(),
    outcome: z.enum(['completed', 'failed', 'lost_ack']),
    reason: z.string().min(1).max(128).optional(),
    token: z.string().min(16).max(256).optional(),
  })
  .strict();

routes.post(
  '/:jid/sessions/:sessionId/computer/screen-lease/control/commands/:commandId/ack',
  async (c) => {
    const resolved = resolveOwnedPrivateSession(c);
    if (!resolved || !resolved.computer)
      return c.json({ error: 'Session not found' }, 404);
    const { userId, sessionId, computer } = resolved;
    const commandId = z.uuid().safeParse(c.req.param('commandId'));
    const parsed = ControlCommandAckSchema.safeParse(
      await c.req.json().catch(() => null),
    );
    if (!commandId.success || !parsed.success)
      return c.json(
        { error: 'Invalid command acknowledgement', code: 'INVALID_REQUEST' },
        400,
      );
    try {
      const token = extractToken(c, parsed.data.token);
      if (!token) {
        throw new ScreenLeaseError(
          'LEASE_TOKEN_INVALID',
          403,
          'Screen control lease token required',
        );
      }
      const ack = ackScreenControlCommand({
        resourceId: computer.resource.id,
        ownerId: userId,
        sessionId,
        dotId: computer.binding.dotId,
        leaseId: parsed.data.leaseId,
        token,
        fencingEpoch: parsed.data.fencingEpoch,
        commandId: commandId.data,
        outcome: parsed.data.outcome,
        reason: parsed.data.reason,
      });
      const summary = readScreenLeaseSummary({
        resourceId: computer.resource.id,
        ownerId: userId,
        sessionId,
        available: computer.resource.state === 'online',
      });
      return c.json({
        version: 1,
        fenced: parsed.data.outcome === 'lost_ack',
        ...ack,
        summary,
      });
    } catch (error) {
      return handleLeaseError(c, error);
    }
  },
);

export default routes;
