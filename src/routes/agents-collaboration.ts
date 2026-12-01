import { readSafeChildToolReceipts } from '../personal-agent/collaboration/tool-receipts.js';
import { Hono } from 'hono';
import { z } from 'zod';
import { authMiddleware } from '../middleware/auth.js';
import { canAccessGroup, type Variables } from '../web-context.js';
import { getRegisteredGroup } from '../db.js';
import { getProductRuntimeService } from '../personal-agent/product-runtime.js';
import { getCollaborationChild } from '../personal-agent/collaboration/store.js';
import {
  authorizePrivateCollaboration,
  collaborationCapabilities,
} from '../personal-agent/collaboration/policy.js';
import {
  assertOwnerChildScope,
  markOwnerCollaborationRead,
  readOwnerChildMessages,
  readOwnerCollaborationProjection,
  setOwnerHelperRetention,
} from '../personal-agent/collaboration/ui-projection.js';

const router = new Hono<{ Variables: Variables }>();
const base = '/:jid/sessions/:sessionId/collaboration';
const child = `${base}/children/:childId`;
const readBody = z
  .object({ throughRevision: z.number().int().nonnegative().safe() })
  .strict();
/** Stop-only scope remains available for an already-created child when the
 * feature flag is off. It still checks both live authorities and the exact edge. */
function assertOwnerChildStopScope(
  ownerId: string,
  root: string,
  jid: string,
  childId: string,
) {
  const parent = authorizePrivateCollaboration(root, ownerId, true);
  const childRuntime = authorizePrivateCollaboration(childId, ownerId, true);
  const edge = getCollaborationChild(childId);
  if (
    parent.workspace_jid !== jid ||
    !edge ||
    edge.parent_thread_id !== root ||
    edge.bound_child !== childId ||
    edge.child_owner !== ownerId ||
    edge.child_workspace_jid !== childRuntime.workspace_jid
  )
    throw Error('Session not found');
}
function hasWorkspace(user: Variables['user'], jid: string) {
  const group = getRegisteredGroup(jid);
  return !!group && canAccessGroup(user, { ...group, jid });
}
router.get(base, authMiddleware, (c) => {
  c.header('Cache-Control', 'private, no-store');
  const jid = c.req.param('jid');
  const user = c.get('user');
  if (!hasWorkspace(user, jid))
    return c.json({ error: 'Session not found' }, 404);
  const capabilities = collaborationCapabilities();
  try {
    const runtime = authorizePrivateCollaboration(
      c.req.param('sessionId'),
      user.id,
      true,
    );
    if (runtime.workspace_jid !== jid)
      return c.json({ error: 'Session not found' }, 404);
    if (capabilities.foundation === 'disabled')
      return c.json({ capabilities, tree: null });
    const tree = readOwnerCollaborationProjection(
      user.id,
      c.req.param('sessionId'),
      jid,
    );
    return c.json({ capabilities, tree });
  } catch {
    return c.json({ error: 'Session not found' }, 404);
  }
});
router.get(child, authMiddleware, (c) => {
  c.header('Cache-Control', 'private, no-store');
  const jid = c.req.param('jid');
  const user = c.get('user');
  if (!hasWorkspace(user, jid))
    return c.json({ error: 'Session not found' }, 404);
  const offset = z.coerce
    .number()
    .int()
    .nonnegative()
    .max(10000)
    .safeParse(c.req.query('toolOffset') ?? '0');
  if (!offset.success)
    return c.json({ error: 'Invalid tool receipt offset' }, 400);
  try {
    const parent = c.req.param('sessionId');
    const childId = c.req.param('childId');
    const page = readOwnerChildMessages(
      user.id,
      parent,
      jid,
      childId,
      c.req.query('before'),
    );
    const toolReceipts = readSafeChildToolReceipts({
      ownerId: user.id,
      parentSessionId: parent,
      childSessionId: childId,
      offset: offset.data,
      limit: 50,
    });
    assertOwnerChildScope(user.id, parent, jid, childId);
    return c.json({ ...page, toolReceipts });
  } catch {
    return c.json({ error: 'Session not found' }, 404);
  }
});
router.post(`${child}/read`, authMiddleware, async (c) => {
  c.header('Cache-Control', 'private, no-store');
  const user = c.get('user');
  const jid = c.req.param('jid');
  if (!hasWorkspace(user, jid))
    return c.json({ error: 'Session not found' }, 404);
  const body = readBody.safeParse(await c.req.json().catch(() => null));
  if (!body.success) return c.json({ error: 'Invalid read revision' }, 400);
  try {
    return c.json(
      markOwnerCollaborationRead(
        user.id,
        c.req.param('sessionId'),
        jid,
        c.req.param('childId'),
        body.data.throughRevision,
      ),
    );
  } catch {
    return c.json({ error: 'Session not found' }, 404);
  }
});
const retentionBody = z
  .object({
    retention: z.enum(['kept', 'archived']),
    expectedRevision: z.number().int().nonnegative().safe(),
  })
  .strict();
router.post(`${child}/retention`, authMiddleware, async (c) => {
  c.header('Cache-Control', 'private, no-store');
  const user = c.get('user');
  const jid = c.req.param('jid');
  const parent = c.req.param('sessionId');
  const target = c.req.param('childId');
  if (!hasWorkspace(user, jid))
    return c.json({ error: 'Session not found' }, 404);
  const body = retentionBody.safeParse(await c.req.json().catch(() => null));
  if (!body.success) return c.json({ error: 'Invalid retention request' }, 400);
  try {
    assertOwnerChildScope(user.id, parent, jid, target);
  } catch {
    return c.json({ error: 'Session not found' }, 404);
  }
  try {
    return c.json(
      setOwnerHelperRetention(
        user.id,
        parent,
        jid,
        target,
        body.data.retention,
        body.data.expectedRevision,
      ),
    );
  } catch {
    try {
      assertOwnerChildScope(user.id, parent, jid, target);
    } catch {
      return c.json({ error: 'Session not found' }, 404);
    }
    return c.json({ error: 'Retention unavailable or revision conflict' }, 409);
  }
});
const followupBody = z
  .object({
    requestId: z.string().min(1).max(256),
    userIntent: z.literal('followup'),
    content: z.string().min(1).max(4096),
  })
  .strict();
const stopBody = z
  .object({
    requestId: z.string().min(1).max(256),
    userIntent: z.literal('stop'),
  })
  .strict();
router.post(`${child}/followup`, authMiddleware, async (c) => {
  c.header('Cache-Control', 'private, no-store');
  const user = c.get('user');
  const jid = c.req.param('jid');
  const parent = c.req.param('sessionId');
  const target = c.req.param('childId');
  if (!hasWorkspace(user, jid))
    return c.json({ error: 'Session not found' }, 404);
  const body = followupBody.safeParse(await c.req.json().catch(() => null));
  if (!body.success || Buffer.byteLength(body.data.content, 'utf8') > 4096)
    return c.json({ error: 'Invalid followup' }, 400);
  try {
    assertOwnerChildScope(user.id, parent, jid, target);
  } catch {
    return c.json({ error: 'Session not found' }, 404);
  }
  try {
    const result = await getProductRuntimeService().followupCollaborationChild({
      ownerId: user.id,
      parentSessionId: parent,
      childSessionId: target,
      ...body.data,
    });
    assertOwnerChildScope(user.id, parent, jid, target);
    return c.json(result);
  } catch {
    try {
      assertOwnerChildScope(user.id, parent, jid, target);
    } catch {
      return c.json({ error: 'Session not found' }, 404);
    }
    return c.json({ error: 'Followup unavailable or request conflict' }, 409);
  }
});
router.post(`${child}/stop`, authMiddleware, async (c) => {
  c.header('Cache-Control', 'private, no-store');
  const user = c.get('user');
  const jid = c.req.param('jid');
  const parent = c.req.param('sessionId');
  const target = c.req.param('childId');
  if (!hasWorkspace(user, jid))
    return c.json({ error: 'Session not found' }, 404);
  const body = stopBody.safeParse(await c.req.json().catch(() => null));
  if (!body.success) return c.json({ error: 'Invalid stop request' }, 400);
  try {
    assertOwnerChildStopScope(user.id, parent, jid, target);
  } catch {
    return c.json({ error: 'Session not found' }, 404);
  }
  try {
    const result = await getProductRuntimeService().stopCollaborationChild({
      ownerId: user.id,
      parentSessionId: parent,
      childSessionId: target,
      ...body.data,
    });
    assertOwnerChildStopScope(user.id, parent, jid, target);
    return c.json(result);
  } catch {
    try {
      assertOwnerChildStopScope(user.id, parent, jid, target);
    } catch {
      return c.json({ error: 'Session not found' }, 404);
    }
    return c.json({ error: 'Stop unavailable or request conflict' }, 409);
  }
});
export default router;
