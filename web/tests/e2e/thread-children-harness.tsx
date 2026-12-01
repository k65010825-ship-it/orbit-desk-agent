import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  ThreadChildrenPanel,
  ThreadBreadcrumb,
  type ChildThread,
  type ThreadNotice,
} from '../../src/components/chat/ThreadChildrenPanel';
import '../../src/styles/globals.css';
import '../../src/styles/product.css';

const child = (id: string, status: string): ChildThread => ({
  thread_id: id,
  parent_session_id: 'parent',
  workspace_jid: `web:${id}`,
  status,
  unread_count: 1,
  last_safe_summary: `摘要 ${id}`,
  revision: 1,
  read_revision: 1,
  name: `子任务 ${id}`,
});
const threads = [child('甲', 'running'), child('乙', 'completed')];
const notices: ThreadNotice[] = [
  {
    message_id: '1',
    child_session_id: '甲',
    kind: 'MESSAGE',
    content: '主动消息',
    created_at: '2026-01-01',
    revision: 1,
  },
  {
    message_id: '1',
    child_session_id: '甲',
    kind: 'MESSAGE',
    content: '主动消息',
    created_at: '2026-01-01',
    revision: 1,
  },
  {
    message_id: '2',
    child_session_id: '乙',
    kind: 'FINAL',
    content: '最终结果',
    created_at: '2026-01-01',
    revision: 2,
  },
];
function Harness() {
  const [selected, setSelected] = useState<ChildThread | null>(null);
  return (
    <main>
      <div hidden={!!selected}>
        <ThreadChildrenPanel
          threads={threads}
          notices={notices}
          onOpen={setSelected}
        />
        <label>
          父会话草稿
          <input aria-label="父会话草稿" />
        </label>
      </div>
      {selected && (
        <ThreadBreadcrumb
          parentName="父对话"
          childName={selected.name || '子对话'}
          onParent={() => setSelected(null)}
        />
      )}
    </main>
  );
}
createRoot(document.getElementById('root')!).render(<Harness />);
