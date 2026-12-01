import { useRef, useState } from 'react';
import type { DraftSnapshot } from '../../src/hooks/useComposerDraft';
import { createRoot } from 'react-dom/client';
import { MentionComposer } from '../../src/features/bot-groups/MentionComposer';
import { useGroupComposerDraft } from '../../src/features/bot-groups/useGroupComposerDraft';
import { retryGroupCommandWithDraft } from '../../src/features/bot-groups/retryGroupCommandWithDraft';
import '../../src/styles/globals.css';
import '../../src/styles/product.css';

function App() {
  const [account, setAccount] = useState('a');
  const [group, setGroup] = useState('one');
  const [retries, setRetries] = useState(0);
  const pending = useRef<DraftSnapshot | null>(null);
  const draft = useGroupComposerDraft({
    server: window.location.origin,
    accountId: account,
    kind: 'group',
    conversationId: group,
  });
  return (
    <main>
      <button onClick={() => setAccount('a')}>账户 A</button>
      <button onClick={() => setAccount('b')}>账户 B</button>
      <button onClick={() => setGroup('one')}>群一</button>
      <button onClick={() => setGroup('two')}>群二</button>
      <button
        onClick={() => {
          pending.current = draft.snapshot();
          draft.beginSubmission(pending.current);
        }}
      >
        模拟发送
      </button>
      <button
        onClick={() => {
          if (pending.current) draft.clearCommitted(pending.current);
        }}
      >
        模拟确认
      </button>
      <button
        onClick={() =>
          void retryGroupCommandWithDraft({
            pendingMessage: false,
            matchesDraft: false,
            snapshot: draft.snapshot,
            beginSubmission: draft.beginSubmission,
            isCurrent: draft.isCurrent,
            clearCommitted: draft.clearCommitted,
            retry: async () => {
              setRetries((n) => n + 1);
              return { ok: true };
            },
          })
        }
      >
        重试群设置
      </button>
      <button
        onClick={() =>
          void retryGroupCommandWithDraft({
            pendingMessage: true,
            matchesDraft: false,
            snapshot: draft.snapshot,
            beginSubmission: draft.beginSubmission,
            isCurrent: draft.isCurrent,
            clearCommitted: draft.clearCommitted,
            retry: async () => {
              setRetries((n) => n + 1);
              return { ok: true };
            },
          })
        }
      >
        重试不同消息
      </button>
      <output aria-label="重试次数">{retries}</output>
      <MentionComposer
        value={draft.draft}
        onChange={draft.setDraft}
        mentions={draft.mentions}
        onMentions={draft.setMentions}
        bots={[{ id: 'dot-1', name: '研究员' }]}
        disabled={false}
        onSend={() => {}}
      />
      <output aria-label="显式提及">{JSON.stringify(draft.mentions)}</output>
    </main>
  );
}
createRoot(document.getElementById('root')!).render(<App />);
