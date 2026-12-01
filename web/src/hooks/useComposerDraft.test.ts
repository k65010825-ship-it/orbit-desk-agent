import { describe, expect, it } from 'vitest';
import { draftKey, type DraftScope } from './useComposerDraft';

describe('draft scope', () => {
  const scope: DraftScope = {
    server: 'https://server.example/app/',
    accountId: 'account',
    kind: 'direct',
    conversationId: 'thread',
  };
  it('separates server, account, conversation and conversation kind', () => {
    const keys = [
      scope,
      { ...scope, server: 'https://other.example/app/' },
      { ...scope, accountId: 'other' },
      { ...scope, conversationId: 'other' },
      { ...scope, kind: 'group' as const },
      { ...scope, kind: 'child' as const },
    ].map(draftKey);
    expect(new Set(keys).size).toBe(keys.length);
    expect(draftKey(null)).toBeNull();
    expect(draftKey({ ...scope, accountId: '' })).toBeNull();
    expect(draftKey({ ...scope, server: '' })).toBeNull();
  });
  it('does not collide when identifiers contain delimiters', () => {
    expect(
      draftKey({ ...scope, accountId: 'a:b', conversationId: 'c' }),
    ).not.toBe(draftKey({ ...scope, accountId: 'a', conversationId: 'b:c' }));
  });
});
