import { Type } from 'typebox';
import { defineTool } from '@earendil-works/pi-durable';
import type { PiDurableRuntimeAdapter } from '../durable-runtime.js';
import {
  listNativeMailboxAgents,
  sendNativeMailbox,
  subscribeNativeChildren,
} from './mailbox-service.js';

/** Build only for an explicitly enabled, authorized Node product session.
 * Registration and lifecycle are owned by ProductRuntime integration. */
export function createCollaborationMailboxTools(options: {
  sessionId: string;
  ownerId: string;
  adapter(): PiDurableRuntimeAdapter;
  onAdmitted?(targetSessionId: string): void;
}) {
  const common = {
    target_session_id: Type.String({ minLength: 1, maxLength: 256 }),
    reply_to: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
  };
  const send = defineTool({
    name: 'send_message',
    description:
      'Admit a private message to an adjacent collaboration thread. Admission does not mean delivery or a response.',
    parameters: Type.Object(
      { ...common, content: Type.String({ minLength: 1 }) },
      { additionalProperties: false },
    ),
    replay: 'safe',
    async execute(args, api) {
      const result = await sendNativeMailbox(
        {
          adapter: options.adapter(),
          sessionId: options.sessionId,
          ownerId: options.ownerId,
          conversationId: api.conversationId,
          taskId: api.taskId,
          callId: api.callId,
        },
        'send_message',
        args,
      );
      options.onAdmitted?.(args.target_session_id);
      return {
        output: [{ type: 'text' as const, text: JSON.stringify(result) }],
      };
    },
  });
  const followup = defineTool({
    name: 'followup_task',
    description:
      'Admit a follow-up to an adjacent collaboration thread and request wake; admission is not completion.',
    parameters: Type.Object(
      { ...common, task: Type.String({ minLength: 1 }) },
      { additionalProperties: false },
    ),
    replay: 'safe',
    async execute(args, api) {
      const result = await sendNativeMailbox(
        {
          adapter: options.adapter(),
          sessionId: options.sessionId,
          ownerId: options.ownerId,
          conversationId: api.conversationId,
          taskId: api.taskId,
          callId: api.callId,
        },
        'followup_task',
        args,
      );
      options.onAdmitted?.(args.target_session_id);
      return {
        output: [{ type: 'text' as const, text: JSON.stringify(result) }],
      };
    },
  });
  const list = defineTool({
    name: 'list_agents',
    description: 'List authorized threads in this private collaboration tree.',
    parameters: Type.Object({}, { additionalProperties: false }),
    replay: 'safe',
    async execute(args, api) {
      const result = await listNativeMailboxAgents(
        {
          adapter: options.adapter(),
          sessionId: options.sessionId,
          ownerId: options.ownerId,
          conversationId: api.conversationId,
          taskId: api.taskId,
          callId: api.callId,
        },
        args,
      );
      return {
        output: [{ type: 'text' as const, text: JSON.stringify(result) }],
      };
    },
  });
  const wait = defineTool({
    name: 'wait_agent',
    description:
      'Subscribe to one child completion and return immediately; this never waits while holding the parent tool task.',
    parameters: Type.Object({}, { additionalProperties: false }),
    replay: 'safe',
    async execute(args, api) {
      const result = await subscribeNativeChildren(
        {
          adapter: options.adapter(),
          sessionId: options.sessionId,
          ownerId: options.ownerId,
          conversationId: api.conversationId,
          taskId: api.taskId,
          callId: api.callId,
        },
        args,
      );
      options.onAdmitted?.(options.sessionId);
      return {
        output: [{ type: 'text' as const, text: JSON.stringify(result) }],
      };
    },
  });
  return [send, followup, list, wait];
}
