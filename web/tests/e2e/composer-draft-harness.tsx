import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { MessageInput } from '../../src/components/chat/MessageInput';
import { useAuthStore, type UserPublic } from '../../src/stores/auth';
import '../../src/styles/globals.css';
import '../../src/styles/product.css';

function user(id: string) {
  return { id, username: id, role: 'admin', status: 'active' } as UserPublic;
}
useAuthStore.setState({
  authenticated: true,
  initialized: true,
  user: user('account-a'),
});
let resolveSend: ((result: boolean) => void) | undefined;
function App() {
  const [conversation, setConversation] = useState('first');
  const [sent, setSent] = useState(0);
  return (
    <main style={{ height: '100dvh' }}>
      <div>
        <button
          onClick={() => useAuthStore.setState({ user: user('account-a') })}
        >
          账户 A
        </button>
        <button
          onClick={() => useAuthStore.setState({ user: user('account-b') })}
        >
          账户 B
        </button>
        <button onClick={() => setConversation('first')}>会话一</button>
        <button onClick={() => setConversation('second')}>会话二</button>
        <button onClick={() => resolveSend?.(true)}>确认发送</button>
        <button onClick={() => resolveSend?.(false)}>拒绝发送</button>
        <output aria-label="发送次数">{sent}</output>
      </div>
      <MessageInput
        groupJid={conversation}
        onSend={() => {
          setSent((n) => n + 1);
          return new Promise<boolean>((resolve) => {
            resolveSend = resolve;
          });
        }}
      />
    </main>
  );
}
createRoot(document.getElementById('root')!).render(<App />);
