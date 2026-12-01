import { expect, test } from 'vitest';
import { assertCollaborationToolName } from '../src/personal-agent/collaboration/native-call.js';

test('only the host-selected native collaboration tool name is accepted', () => {
  for (const name of ['spawn_agent', 'send_message', 'followup_task'] as const)
    expect(() => assertCollaborationToolName(name, name)).not.toThrow();
  expect(() =>
    assertCollaborationToolName('list_agents', 'list_agents'),
  ).not.toThrow();
  expect(() =>
    assertCollaborationToolName('send_message', 'spawn_agent'),
  ).toThrow();
  expect(() =>
    assertCollaborationToolName('spawn_agent', 'followup_task'),
  ).toThrow();
  expect(() =>
    assertCollaborationToolName('send_message', 'list_agents'),
  ).toThrow();
  expect(() =>
    assertCollaborationToolName('arbitrary', 'arbitrary' as 'spawn_agent'),
  ).toThrow();
});

test('native verifier rejects a different registered tool name', async () => {
  const { PiDurableRuntimeAdapter } =
    await import('../src/personal-agent/durable-runtime.js');
  const source = {
    conversationId: 1,
    toolTaskId: 2,
    generationTaskId: 3,
    inputs: [],
  };
  const adapter = Object.assign(
    Object.create(PiDurableRuntimeAdapter.prototype),
    {
      productToolSource: async () => source,
      authorizeConversation: async () => undefined,
      harness: {
        getTask: async () => ({
          conversationId: 1,
          state: {
            status: 'running',
            checkpoint: { phase: 'execute', arguments: {} },
          },
          input: { kind: 'model', callId: 'call', assistant: 4 },
        }),
      },
      storage: {
        entry: async () => ({
          entry: {
            kind: 'pi.assistant',
            byTaskId: 3,
            model: [
              {
                role: 'assistant',
                content: [
                  { type: 'toolCall', id: 'call', name: 'send_message' },
                ],
              },
            ],
          },
        }),
      },
    },
  ) as PiDurableRuntimeAdapter;
  const conversationId = 1 as Parameters<
    PiDurableRuntimeAdapter['productToolSource']
  >[0];
  await expect(
    adapter.verifyCollaborationToolCall(
      conversationId,
      2,
      'call',
      '{}',
      'send_message',
    ),
  ).resolves.toEqual(source);
  await expect(
    adapter.verifyCollaborationToolCall(
      conversationId,
      2,
      'call',
      '{}',
      'spawn_agent',
    ),
  ).rejects.toThrow('native call unavailable');
  await expect(
    adapter.verifyCollaborationToolCall(
      conversationId,
      2,
      'wrong',
      '{}',
      'send_message',
    ),
  ).rejects.toThrow();
});
