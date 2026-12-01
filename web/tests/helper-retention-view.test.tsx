import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { ChildThread } from '../src/components/chat/ThreadChildrenPanel';

vi.mock('../src/stores/auth', () => ({
  useAuthStore: (select: (state: { user: { id: string } }) => unknown) =>
    select({ user: { id: 'owner' } }),
}));
import { HelperRetentionControls } from '../src/features/pocket/HelperRetentionControls';

const child: ChildThread = {
  thread_id: 'child',
  parent_session_id: 'parent',
  workspace_jid: 'private',
  status: 'completed',
  unread_count: 0,
  last_safe_summary: null,
  revision: 4,
  read_revision: 0,
  helper: {
    version: 1,
    purpose: 'task',
    retention: 'default',
    revision: 0,
    archived: false,
  },
};
const render = (thread: ChildThread) =>
  renderToStaticMarkup(
    <HelperRetentionControls
      jid="web:home"
      parentId="parent"
      thread={thread}
      refreshCollaboration={async () => null}
      onUnavailable={() => {}}
    />,
  );
describe('Helper retention controls', () => {
  it('offers archive only for a terminal child and always permits explicit keeping', () => {
    expect(render(child)).toContain('归档对话');
    expect(render(child)).toContain('保留对话');
    expect(render({ ...child, status: 'running' })).not.toContain('归档对话');
    expect(render({ ...child, status: 'waiting' })).not.toContain('归档对话');
  });
  it('does not offer controls when the server did not project the contract', () => {
    expect(render({ ...child, helper: undefined })).toBe('');
  });
});
