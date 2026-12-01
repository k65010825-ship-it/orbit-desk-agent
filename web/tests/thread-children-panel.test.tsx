import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  ThreadChildrenPanel,
  uniqueThreadNotices,
  type ChildThread,
  type ThreadNotice,
} from '../src/components/chat/ThreadChildrenPanel';

const child = (id: string, status: string): ChildThread => ({
  thread_id: id,
  parent_session_id: 'parent',
  workspace_jid: `web:${id}`,
  status,
  unread_count: 1,
  last_safe_summary: null,
  revision: 1,
  read_revision: 1,
  name: `Child ${id}`,
});
const notice = (
  id: string,
  revision: number,
  content: string,
): ThreadNotice => ({
  message_id: id,
  child_session_id: 'a',
  kind: 'MESSAGE',
  content,
  created_at: '2026-11-14T00:00:00Z',
  revision,
});

describe('thread projection', () => {
  it('deduplicates message IDs, retaining the newest revision', () => {
    expect(
      uniqueThreadNotices([
        notice('one', 1, 'old'),
        notice('one', 2, 'new'),
        notice('two', 1, 'other'),
      ]).map((m) => m.content),
    ).toEqual(['new', 'other']);
  });
  it('renders independent states and accessible controls for two children', () => {
    const html = renderToStaticMarkup(
      <ThreadChildrenPanel
        threads={[child('a', 'running'), child('b', 'completed')]}
        notices={[]}
        onOpen={() => {}}
      />,
    );
    expect(html).toContain('Child a');
    expect(html).toContain('Child b');
    expect(html).toContain('进行中');
    expect(html).toContain('已完成');
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain('1 条未读');
  });
  it('renders nothing for an empty tree', () => {
    expect(
      renderToStaticMarkup(
        <ThreadChildrenPanel threads={[]} notices={[]} onOpen={() => {}} />,
      ),
    ).toBe('');
  });
});

it('does not render unopened notice text and escapes a summary', () => {
  const thread = {
    ...child('a', 'waiting'),
    last_safe_summary: '<script>unsafe</script>',
  };
  const html = renderToStaticMarkup(
    <ThreadChildrenPanel
      threads={[thread]}
      notices={[notice('secret', 1, 'notice body')]}
      onOpen={() => {}}
    />,
  );
  expect(html).not.toContain('<script>');
  expect(html).toContain('&lt;script&gt;');
  expect(html).not.toContain('notice body');
  expect(html).toContain('aria-expanded="false"');
});
