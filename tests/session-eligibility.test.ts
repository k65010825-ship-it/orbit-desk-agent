import { describe, expect, test } from 'vitest';
import {
  isPrivateCollaborationSession,
  isPrivateComputerSession,
} from '../web/src/features/pocket/session-eligibility';
import type { AgentInfo } from '../web/src/types';

function makeAgent(overrides: Partial<AgentInfo> = {}): AgentInfo {
  return {
    id: 'session-1',
    name: 'Test',
    prompt: '',
    status: 'idle',
    kind: 'conversation',
    runtime_kind: 'pi-durable',
    runtime_router: 'node-durable',
    source_kind: 'manual',
    created_at: '2026-11-16T00:00:00.000Z',
    ...overrides,
  };
}

describe('private session eligibility for Computer and Collaboration reads', () => {
  test('allows manual private Node durable and coding sessions for Computer read', () => {
    expect(isPrivateComputerSession(makeAgent())).toBe(true);
    expect(
      isPrivateComputerSession(
        makeAgent({
          runtime_kind: 'pi-coding-agent',
          runtime_router: 'local-pi',
        }),
      ),
    ).toBe(true);
    expect(isPrivateCollaborationSession(makeAgent())).toBe(true);
    expect(
      isPrivateCollaborationSession(
        makeAgent({
          runtime_kind: 'pi-coding-agent',
          runtime_router: 'local-pi',
        }),
      ),
    ).toBe(false);
  });

  test('excludes Cloud, thread, IM-bound, and non-conversation sessions to prevent 404 reads', () => {
    for (const ineligible of [
      null,
      undefined,
      makeAgent({ kind: 'task' }),
      makeAgent({ runtime_router: 'cloudflare-durable' }),
      makeAgent({ source_kind: 'native_thread' }),
      makeAgent({ source_kind: 'feishu_thread' }),
      makeAgent({ source_kind: 'auto_im' }),
      makeAgent({ linked_im_groups: [{ jid: 'feishu:1', name: 'Group' }] }),
    ]) {
      expect(isPrivateComputerSession(ineligible)).toBe(false);
      expect(isPrivateCollaborationSession(ineligible)).toBe(false);
    }
  });
});
