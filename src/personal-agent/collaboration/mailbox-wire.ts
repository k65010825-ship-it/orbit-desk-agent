import { z } from 'zod';

const id = z.string().min(1).max(256);
export const SendMessageArguments = z.strictObject({
  target_session_id: id,
  content: z.string().min(1),
  reply_to: id.optional(),
});
export const FollowupTaskArguments = z.strictObject({
  target_session_id: id,
  task: z.string().min(1),
  reply_to: id.optional(),
});
export const ListAgentsArguments = z.strictObject({});
