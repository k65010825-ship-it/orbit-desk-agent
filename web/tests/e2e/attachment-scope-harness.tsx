import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { MessageInput } from '../../src/components/chat/MessageInput';
import { useAuthStore, type UserPublic } from '../../src/stores/auth';
import '../../src/styles/globals.css';
import '../../src/styles/product.css';
const user = (id: string) => ({ id, username: id, role: 'admin', status: 'active' }) as UserPublic;
useAuthStore.setState({ authenticated: true, initialized: true, user: user('a') });
function App() {
  const [conversation, setConversation] = useState('first');
  const [workspace, setWorkspace] = useState('workspace-a');
  return <main style={{height:'100dvh'}}>
    <button onClick={() => useAuthStore.setState({user:user('b')})}>切账号</button>
    <button onClick={() => setConversation('second')}>切会话</button>
    <button onClick={() => setWorkspace('workspace-b')}>切工作区</button>
    <MessageInput groupJid={workspace} draftConversationId={conversation} onSend={() => true} />
  </main>;
}
createRoot(document.getElementById('root')!).render(<App />);
