import { Hono } from 'hono';
import { z } from 'zod';
import { authMiddleware } from '../middleware/auth.js';
import {
  getAgentProfileForUser,
  getRegisteredGroup,
  getTaskById,
  getUserById,
} from '../db.js';
import { canAccessGroup, type Variables } from '../web-context.js';
import { getPersonalGoal } from '../personal-agent/goal-store.js';
import {
  listImportantNotifications,
  listImportantNotificationMutes,
  markImportantNotificationSeen,
  setImportantNotificationMute,
} from '../personal-agent/results/notifications.js';

const routes = new Hono<{ Variables: Variables }>();
routes.use('*', authMiddleware, async (c, next) => {
  c.header('Cache-Control', 'private, no-store');
  const user = getUserById(c.get('user').id);
  if (
    process.env.MINICLAW_PERSONAL_GOALS?.trim().toLowerCase() !== 'true' ||
    !user ||
    user.status !== 'active' ||
    user.deleted_at
  )
    return c.json({ error: 'Not found' }, 404);
  await next();
});
function visible(user: Variables['user'], workspaceJid: string) {
  const group = getRegisteredGroup(workspaceJid);
  return (
    !!group &&
    group.created_by === user.id &&
    canAccessGroup(user, { ...group, jid: workspaceJid })
  );
}
function visibleEvent(
  user: Variables['user'],
  event: {
    workspace_jid: string;
    task_id: string | null;
    source_goal_id: string | null;
    kind: string;
  },
) {
  if (!visible(user, event.workspace_jid)) return false;
  if (event.kind.startsWith('goal_') && !event.source_goal_id) return false;
  if (event.task_id && !event.kind.startsWith('goal_')) {
    const task = getTaskById(event.task_id);
    if (
      !task ||
      task.deleted_at ||
      task.created_by !== user.id ||
      task.chat_jid !== event.workspace_jid
    )
      return false;
  }
  if (event.source_goal_id) {
    const goal = getPersonalGoal(user.id, event.source_goal_id);
    if (!goal || goal.workspace_jid !== event.workspace_jid) return false;
  }
  return true;
}
routes.get('/', (c) => {
  const user = c.get('user');
  return c.json({
    notifications: listImportantNotifications(user.id, (n) =>
      visibleEvent(user, n),
    ).map((n) => {
      const group = getRegisteredGroup(n.workspace_jid)!;
      const task = n.task_id ? getTaskById(n.task_id) : undefined;
      const validTask =
        task &&
        !task.deleted_at &&
        task.created_by === user.id &&
        task.chat_jid === n.workspace_jid
          ? task
          : undefined;
      const goal = n.source_goal_id
        ? getPersonalGoal(user.id, n.source_goal_id)
        : undefined;
      const validGoal =
        goal && goal.workspace_jid === n.workspace_jid ? goal : undefined;
      const dot = n.dot_id
        ? getAgentProfileForUser(n.dot_id, user.id)
        : undefined;
      return {
        ...n,
        task_id: validTask?.id ?? null,
        dot_id: dot?.id ?? null,
        source_goal_id: validGoal?.id ?? null,
        goal_title: validGoal?.objective.slice(0, 160) ?? null,
        task_title: validTask?.prompt.slice(0, 160) ?? null,
        dot_name: dot?.name ?? null,
        workspace_folder: group.folder,
      };
    }),
    mutes: listImportantNotificationMutes(user.id).filter((m) => {
      if (m.scope_kind === 'dot')
        return !!getAgentProfileForUser(m.scope_id, user.id);
      const task = getTaskById(m.scope_id);
      return (
        !!task &&
        !task.deleted_at &&
        task.created_by === user.id &&
        visible(user, task.chat_jid)
      );
    }),
  });
});
routes.post('/:id/seen', (c) => {
  const user = c.get('user');
  const notification = listImportantNotifications(user.id, (n) =>
    visibleEvent(user, n),
  ).find((n) => n.id === c.req.param('id'));
  if (!notification || !visible(user, notification.workspace_jid))
    return c.json({ error: 'Not found' }, 404);
  markImportantNotificationSeen(user.id, notification.id);
  return c.json({ ok: true });
});
routes.put('/mutes/:kind/:id', async (c) => {
  const user = c.get('user');
  const parsed = z
    .object({ muted: z.boolean() })
    .strict()
    .safeParse(await c.req.json().catch(() => null));
  const kind = c.req.param('kind'),
    id = c.req.param('id');
  if (
    !parsed.success ||
    (kind !== 'task' && kind !== 'dot') ||
    !id ||
    id.length > 200
  )
    return c.json({ error: 'Invalid request' }, 400);
  if (kind === 'dot') {
    if (!getAgentProfileForUser(id, user.id))
      return c.json({ error: 'Not found' }, 404);
  } else {
    const task = getTaskById(id);
    if (
      !task ||
      task.deleted_at ||
      task.created_by !== user.id ||
      !visible(user, task.chat_jid)
    )
      return c.json({ error: 'Not found' }, 404);
  }
  setImportantNotificationMute(user.id, kind, id, parsed.data.muted);
  return c.json({ ok: true });
});
export default routes;
