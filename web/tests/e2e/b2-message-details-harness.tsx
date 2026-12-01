import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { MessageBubble } from '../../src/components/chat/MessageBubble';
import type { Message } from '../../src/stores/chat';
import '../../src/styles/globals.css';
import '../../src/styles/product.css';

const message: Message = {
  id: 'synthetic-message',
  chat_jid: 'web:fixture',
  sender: 'dot',
  sender_name: '自定义 Dot',
  content: '这是已提交的回复',
  timestamp: '2026-01-01T00:00:00Z',
  is_from_me: true,
  workflow_runs: [
    {
      taskId: 'completed',
      summary: '已完成过程',
      status: 'completed',
      phases: [],
      agents: [],
    },
    {
      taskId: 'failed',
      summary: '需要留意的失败',
      status: 'failed',
      phases: [],
      agents: [],
    },
    {
      taskId: 'unknown',
      summary: '不确定过程',
      status: 'unknown',
      phases: [],
      agents: [],
    },
  ],
};
createRoot(document.getElementById('root')!).render(
  <MemoryRouter>
    <MessageBubble
      message={message}
      showTime={false}
      agentName="自定义 Dot"
      thinkingContent="合成思考内容"
    />
  </MemoryRouter>,
);
