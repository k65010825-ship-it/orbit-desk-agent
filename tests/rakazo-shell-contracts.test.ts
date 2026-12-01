import { describe, expect, it } from 'vitest';
import {
  adaptMessage,
  adaptThreadChild,
} from '../web/src/features/rakazo-shell/contracts';

describe('shell projections', () => {
  it('keeps child identity, revision, status and the full authorized source', () => {
    const source = {
      thread_id: 'child',
      parent_session_id: 'parent',
      workspace_jid: 'workspace',
      revision: 7,
      status: 'accepted',
      unread_count: 2,
      acl: { canStop: false },
    };
    const result = adaptThreadChild(source);
    expect(result).toEqual({
      id: 'child',
      parentSessionId: 'parent',
      workspaceJid: 'workspace',
      revision: 7,
      status: 'accepted',
      unreadCount: 2,
      source,
    });
    expect(result.source).toBe(source);
  });
  it('keeps conversation binding and delivery facts without treating acceptance as completion', () => {
    const source = {
      id: 'm',
      chat_jid: 'group',
      content: 'hello',
      delivery_status: 'queued',
      finalization_reason: null,
    };
    expect(adaptMessage(source)).toEqual({
      id: 'm',
      conversationId: 'group',
      content: 'hello',
      source,
    });
  });
});

import { resolveShellVariant } from '../web/src/features/rakazo-shell/flag';
import {
  SHELL_DESKTOP_MEDIA_QUERY,
  SHELL_DESKTOP_MIN_WIDTH_PX,
} from '../web/src/features/rakazo-shell/layout';

describe('shell selection', () => {
  it('opts in only for the explicit value and rolls back without state', () => {
    expect(resolveShellVariant(undefined)).toBe('legacy');
    expect(resolveShellVariant('false')).toBe('legacy');
    expect(resolveShellVariant('TRUE')).toBe('legacy');
    expect(resolveShellVariant('true')).toBe('rakazo');
    expect(resolveShellVariant(undefined)).toBe('legacy');
  });
  it('uses the existing desktop boundary', () => {
    expect(SHELL_DESKTOP_MEDIA_QUERY).toBe(
      `(min-width: ${SHELL_DESKTOP_MIN_WIDTH_PX}px)`,
    );
    expect(SHELL_DESKTOP_MIN_WIDTH_PX).toBe(768);
  });
});
