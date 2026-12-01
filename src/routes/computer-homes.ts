import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import { authMiddleware } from '../middleware/auth.js';
import type { Variables } from '../web-context.js';
import {
  authorizeComputerHomeExecution,
  createComputerHome,
  registeredHomeStopHandler,
  revokeComputerHome,
} from '../personal-agent/computer-resources/home-store.js';
import {
  stopPendingComputerHomeWriterWithReceipt,
  type HomeWriterStopReceipt,
} from '../personal-agent/computer-resources/home-writer.js';

// Experimental metadata-only owner API plus explicit execution authorization.
const routes = new Hono<{ Variables: Variables }>();
routes.use('*', authMiddleware);
routes.use(
  '*',
  bodyLimit({
    maxSize: 4096,
    onError: (c) => c.json({ error: 'Request too large' }, 413),
  }),
);
routes.use('*', async (c, next) => {
  c.header('Cache-Control', 'no-store');
  if (process.env.MINICLAW_EXPERIMENTAL_COMPUTER_HOME !== 'true')
    return c.json({ error: 'Computer Home unavailable' }, 404);
  await next();
});

routes.post('/sessions/:sessionId', async (c) => {
  const input = z
    .strictObject({ request_id: z.uuid(), confirmed: z.literal(true) })
    .safeParse(await c.req.json().catch(() => null));
  const session = z.uuid().safeParse(c.req.param('sessionId'));
  if (!input.success || !session.success)
    return c.json({ error: 'Invalid Computer Home request' }, 400);
  try {
    return c.json(
      {
        home: createComputerHome(
          session.data,
          c.get('user').id,
          input.data.request_id,
          input.data.confirmed,
        ),
      },
      201,
    );
  } catch {
    return c.json({ error: 'Computer Home unavailable' }, 409);
  }
});
routes.post('/:homeId/authorize', async (c) => {
  const input = z
    .strictObject({ request_id: z.uuid(), confirmed: z.literal(true) })
    .safeParse(await c.req.json().catch(() => null));
  const home = z.uuid().safeParse(c.req.param('homeId'));
  if (!input.success || !home.success)
    return c.json({ error: 'Invalid Computer Home request' }, 400);
  try {
    return c.json(
      {
        execution: authorizeComputerHomeExecution(
          c.get('user').id,
          home.data,
          input.data.request_id,
          input.data.confirmed,
        ),
      },
      201,
    );
  } catch {
    return c.json({ error: 'Computer Home unavailable' }, 409);
  }
});
routes.post('/:homeId/revoke', async (c) => {
  const home = z.uuid().safeParse(c.req.param('homeId'));
  if (!home.success)
    return c.json({ error: 'Invalid Computer Home request' }, 400);
  let revoked: { id: string; state: 'revoked' };
  try {
    revoked = revokeComputerHome(c.get('user').id, home.data);
  } catch {
    return c.json({ error: 'Computer Home unavailable' }, 404);
  }
  const handler = registeredHomeStopHandler();
  const stop = (
    handler
      ? await handler(home.data, 'revoke')
      : await stopPendingComputerHomeWriterWithReceipt(home.data, 'revoke')
  ) as HomeWriterStopReceipt;
  return c.json({ home: revoked, stop });
});
export default routes;
