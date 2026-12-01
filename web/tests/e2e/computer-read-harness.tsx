import { useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, useNavigate } from 'react-router-dom';
import {
  PocketPanel,
  PocketTrigger,
} from '../../src/features/pocket/PocketPanel';
import { useAuthStore, type UserPublic } from '../../src/stores/auth';
import { useChatStore } from '../../src/stores/chat';
import '../../src/styles/globals.css';
import '../../src/styles/product.css';
const user = (id: string) =>
  ({ id, username: id, role: 'admin', status: 'active' }) as UserPublic;
useAuthStore.setState({
  authenticated: true,
  initialized: true,
  user: user('owner-a'),
});
const jid = 'web:workspace';
useChatStore.setState({
  currentGroup: jid,
  groups: {
    [jid]: {
      name: '测试工作区',
      folder: 'test-folder',
      added_at: '',
      interaction_mode: 'assistant',
      kind: 'web',
      is_home: false,
      is_my_home: false,
      can_modify: true,
      execution_mode: 'container',
    },
  },
  agents: {
    [jid]: ['session-a', 'session-b'].map((id) => ({
      id,
      name: id,
      prompt: '',
      status: 'idle',
      kind: 'conversation',
      runtime_kind: 'pi-coding-agent',
      created_at: '',
    })),
  },
});
function App() {
  const navigate = useNavigate();
  useEffect(() => {
    Object.assign(window, {
      setComputerTarget: (id: string) =>
        navigate(`/chat/test-folder${id ? `?agent=${id}` : ''}`),
      setComputerOwner: (id: string) =>
        useAuthStore.setState({ user: user(id) }),
    });
  }, [navigate]);
  return (
    <main>
      <PocketTrigger />
      <PocketPanel />
    </main>
  );
}
createRoot(document.getElementById('root')!).render(
  <MemoryRouter initialEntries={['/chat/test-folder?agent=session-a']}>
    <App />
  </MemoryRouter>,
);
