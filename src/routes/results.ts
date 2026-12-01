import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import { authMiddleware } from '../middleware/auth.js';
import {
  getRegisteredGroup,
  getTaskById,
  getTaskRunById,
  getUserById,
} from '../db.js';
import { canAccessGroup, type Variables } from '../web-context.js';
import { getProductApproval } from '../personal-agent/approval-store.js';
import { readApprovedArtifact } from '../personal-agent/artifact-effect.js';
import {
  getPersonalGoal,
  listPersonalGoalTaskIds,
} from '../personal-agent/goal-store.js';
import { getProductRuntime } from '../personal-agent/product-runtime-store.js';
import {
  parseStructuredResult,
  referencedArtifacts,
  type StructuredResult,
} from '../personal-agent/results/schema.js';
import {
  readResult,
  writeResult,
  type ResultSource,
} from '../personal-agent/results/store.js';

const routes = new Hono<{ Variables: Variables }>();
routes.use(
  '*',
  authMiddleware,
  bodyLimit({
    maxSize: 70_000,
    onError: (c) => c.json({ error: 'Request too large' }, 413),
  }),
  async (c, next) => {
    c.header('Cache-Control', 'private, no-store');
    if (process.env.MINICLAW_PERSONAL_GOALS?.trim().toLowerCase() !== 'true')
      return c.json({ error: 'Not found' }, 404);
    await next();
  },
);
function authorizedSource(
  user: Variables['user'],
  artifactId: string,
): { source: ResultSource; sourceText: string } {
  z.uuid().parse(artifactId);
  const owner = getUserById(user.id);
  if (!owner || owner.status !== 'active' || owner.deleted_at)
    throw new Error('Unavailable');
  const approval = getProductApproval(artifactId, user.id);
  if (
    approval.state !== 'completed' ||
    !approval.goal_id ||
    !approval.task_id ||
    !approval.run_id
  )
    throw new Error('Unavailable');
  const goal = getPersonalGoal(user.id, approval.goal_id);
  const task = getTaskById(approval.task_id);
  const run = getTaskRunById(approval.run_id);
  const runtime = getProductRuntime(approval.session_id);
  if (
    !goal ||
    !task ||
    task.deleted_at ||
    !run ||
    !runtime ||
    goal.session_id !== approval.session_id ||
    task.created_by !== user.id ||
    task.chat_jid !== goal.workspace_jid ||
    run.task_id !== task.id ||
    !listPersonalGoalTaskIds(user.id, goal.id).includes(task.id) ||
    run.definition_snapshot.personal_goal?.goal_id !== goal.id ||
    run.definition_snapshot.personal_goal?.owner_user_id !== user.id ||
    run.definition_snapshot.personal_goal?.session_id !== approval.session_id ||
    runtime.owner_user_id !== user.id ||
    runtime.workspace_jid !== goal.workspace_jid ||
    runtime.goal_id !== goal.id
  )
    throw new Error('Unavailable');
  const group = getRegisteredGroup(goal.workspace_jid);
  if (
    !group ||
    group.created_by !== user.id ||
    !canAccessGroup(user, { ...group, jid: goal.workspace_jid })
  )
    throw new Error('Unavailable');
  const sourceText = readApprovedArtifact(artifactId, user.id);
  return {
    source: {
      artifactId,
      ownerId: user.id,
      workspaceJid: goal.workspace_jid,
      sessionId: approval.session_id,
      goalId: goal.id,
      taskId: task.id,
      runId: run.id,
    },
    sourceText,
  };
}
function authorizeReferences(
  user: Variables['user'],
  source: ResultSource,
  document: StructuredResult,
) {
  for (const id of referencedArtifacts(document)) {
    const other = authorizedSource(user, id).source;
    if (
      other.sessionId !== source.sessionId ||
      other.goalId !== source.goalId ||
      other.workspaceJid !== source.workspaceJid
    )
      throw new Error('Reference unavailable');
  }
}
routes.get('/:artifactId', (c) => {
  try {
    const user = c.get('user'),
      { source, sourceText } = authorizedSource(
        user,
        c.req.param('artifactId'),
      );
    const rawRevision = c.req.query('revision');
    const revision =
      rawRevision === undefined ? undefined : Number(rawRevision);
    const result = readResult(source, revision);
    if (result) authorizeReferences(user, source, result.document);
    return c.json({
      source: {
        artifactId: source.artifactId,
        goalId: source.goalId,
        taskId: source.taskId,
        runId: source.runId,
        audience: 'private',
      },
      sourceText,
      result,
    });
  } catch {
    return c.json({ error: 'Result unavailable' }, 404);
  }
});
routes.put('/:artifactId', async (c) => {
  const payload = await c.req.json().catch(() => null);
  try {
    const request = z
      .object({
        expectedRevision: z.number().int().min(0),
        requestId: z.string().min(1).max(128),
        document: z.unknown(),
      })
      .strict()
      .parse(payload);
    const user = c.get('user'),
      { source } = authorizedSource(user, c.req.param('artifactId'));
    const document = parseStructuredResult(request.document);
    const result = writeResult({
      source,
      ...request,
      document,
      authorize: (current) => {
        const live = authorizedSource(user, source.artifactId).source;
        if (JSON.stringify(live) !== JSON.stringify(source))
          throw new Error('Source changed');
        authorizeReferences(user, source, current);
      },
    });
    return c.json({ result }, result.replayed ? 200 : 201);
  } catch {
    return c.json({ error: 'Result update unavailable or conflict' }, 409);
  }
});
routes.get('/:artifactId/attachments/:attachmentId', (c) => {
  try {
    const user = c.get('user'),
      { source } = authorizedSource(user, c.req.param('artifactId'));
    const revision = Number(c.req.query('revision'));
    const result = readResult(source, revision);
    const attachmentId = z.uuid().parse(c.req.param('attachmentId'));
    if (!result || !referencedArtifacts(result.document).includes(attachmentId))
      throw new Error('Unavailable');
    authorizeReferences(user, source, result.document);
    const content = readApprovedArtifact(attachmentId, user.id);
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Content-Security-Policy', "default-src 'none'; sandbox");
    return c.text(content, 200, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Disposition': 'attachment; filename="artifact.txt"',
    });
  } catch {
    return c.json({ error: 'Attachment unavailable' }, 404);
  }
});
export default routes;
