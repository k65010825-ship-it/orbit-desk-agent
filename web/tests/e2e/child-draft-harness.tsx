import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { ChildThreadView } from '../../src/components/chat/ChildThreadView';
import { useAuthStore, type UserPublic } from '../../src/stores/auth';
import '../../src/styles/globals.css';
import '../../src/styles/product.css';
function user(id: string) {
  return { id, username: id, role: 'admin', status: 'active' } as UserPublic;
}
useAuthStore.setState({
  authenticated: true,
  initialized: true,
  user: user('a'),
});
let resolveSend: ((ok: boolean) => void) | undefined;
function App() {
  const [id, setId] = useState('one');
  const [count, setCount] = useState(0);
  const thread = {
    thread_id: id,
    parent_session_id: 'parent',
    workspace_jid: 'workspace',
    status: 'waiting',
    unread_count: 0,
    last_safe_summary: null,
    revision: 1,
    read_revision: 1,
    name: id,
  };
  return (
    <MemoryRouter>
      <main
        style={{ height: '100dvh', display: 'flex', flexDirection: 'column' }}
      >
        <div>
          <button onClick={() => useAuthStore.setState({ user: user('a') })}>
            账户 A
          </button>
          <button onClick={() => useAuthStore.setState({ user: user('b') })}>
            账户 B
          </button>
          <button onClick={() => setId('one')}>子一</button>
          <button onClick={() => setId('two')}>子二</button>
          <button onClick={() => resolveSend?.(true)}>确认追加</button>
          <button onClick={() => resolveSend?.(false)}>拒绝追加</button>
          <output aria-label="追加次数">{count}</output>
        </div>
        <ChildThreadView
          thread={thread}
          parentName="父对话"
          messages={[]}
          toolReceipts={{ availability: 'unavailable', receipts: [] }}
          toolOffset={0}
          onToolPage={() => {}}
          loading={false}
          hasMore={false}
          onLoadMore={() => {}}
          onParent={() => {}}
          onFollowup={() => {
            setCount((n) => n + 1);
            return new Promise<boolean>((resolve) => {
              resolveSend = resolve;
            });
          }}
          onStop={async () => {}}
          stopPending={false}
          receipt={null}
          error={null}
        />
      </main>
    </MemoryRouter>
  );
}
createRoot(document.getElementById('root')!).render(<App />);
