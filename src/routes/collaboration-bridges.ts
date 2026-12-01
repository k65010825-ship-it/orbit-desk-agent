import { Hono } from 'hono';
import { z } from 'zod';
import { authMiddleware } from '../middleware/auth.js';
import type { Variables } from '../web-context.js';
import type { collaborationBridgeAdmission } from '../personal-agent/collaboration/bridge-admission.js';

type Service = ReturnType<typeof collaborationBridgeAdmission>;
const groupInput = z.strictObject({
  childSessionId: z.string().min(1).max(256),
  groupId: z.string().min(1).max(256),
  profileId: z.string().min(1).max(256),
});
const goalInput = z.strictObject({
  childSessionId: z.string().min(1).max(256),
  goalId: z.string().min(1).max(256),
});
/** Host supplies current tree epoch and authority; no agent-provided epoch or grant. */
export function collaborationBridgeRoutes(
  getService: () => Service,
  treeEpoch: (root: string, owner: string) => number,
) {
  const router = new Hono<{ Variables: Variables }>();
  router.use('*', authMiddleware);
  router.use('*', async (c, next) => {
    c.header('Cache-Control', 'private, no-store');
    await next();
  });
  router.get('/:root/bridges', (c) => {
    const owner = c.get('user').id,
      root = c.req.param('root');
    try {
      treeEpoch(root, owner);
      return c.json({
        bindings: getService()
          .list(root, owner)
          .map((b) => ({
            id: b.id,
            kind: b.kind,
            childSessionId: b.child_session_id,
            targetId: b.target_id,
            memberId: b.target_member_id,
            ...(b.kind === 'goal'
              ? {
                  responsibility: {
                    execution: 'evidence-and-cancel-only',
                    goalBudget: 'scheduler-runs',
                    childBudget: 'tree',
                    historicalChildUsage: 'not-retroactive',
                    approvals: 'not-inherited',
                  },
                }
              : {}),
          })),
      });
    } catch {
      return c.json({ error: 'Tree not found' }, 404);
    }
  });
  router.post('/:root/bridges/group', async (c) => {
    const ownerId = c.get('user').id,
      rootSessionId = c.req.param('root');
    const parsed = groupInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Invalid mapping' }, 400);
    try {
      const epoch = treeEpoch(rootSessionId, ownerId);
      const id = getService().bindGroup({
        ownerId,
        rootSessionId,
        epoch,
        ...parsed.data,
      });
      return c.json({ id }, 201);
    } catch {
      return c.json({ error: 'Mapping unavailable' }, 404);
    }
  });
  router.post('/:root/bridges/goal', async (c) => {
    const ownerId = c.get('user').id,
      rootSessionId = c.req.param('root');
    const parsed = goalInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Invalid mapping' }, 400);
    try {
      const epoch = treeEpoch(rootSessionId, ownerId);
      const id = getService().bindGoal({
        ownerId,
        rootSessionId,
        epoch,
        ...parsed.data,
      });
      return c.json({ id }, 201);
    } catch {
      return c.json({ error: 'Mapping unavailable' }, 404);
    }
  });
  router.get('/:root/bridges/:id/receipts/:requestId', async (c) => {
    const owner = c.get('user').id,
      root = c.req.param('root'),
      id = c.req.param('id');
    try {
      treeEpoch(root, owner);
      const binding = getService().load(id, owner);
      if (binding.kind !== 'goal' || binding.root_session_id !== root)
        throw Error('mapping unavailable');
      const receipt = await getService().committedGoalReceipt(
        id,
        owner,
        c.req.param('requestId'),
      );
      return c.json({ receipt });
    } catch (error) {
      if (
        error instanceof Error &&
        error.message === 'Collaboration native owner unavailable'
      )
        return c.json(
          {
            error:
              'Native execution owner unavailable; retry after runtime recovery',
          },
          503,
        );
      return c.json({ error: 'Receipt unavailable' }, 404);
    }
  });
  router.delete('/:root/bridges/:id', (c) => {
    const owner = c.get('user').id,
      root = c.req.param('root');
    // Revocation is allowed even after target authority is lost, but must be
    // bound to the authenticated owner and the exact route root.
    if (!getService().revoke(c.req.param('id'), owner, root))
      return c.json({ error: 'Mapping not found' }, 404);
    return c.body(null, 204);
  });
  return router;
}
