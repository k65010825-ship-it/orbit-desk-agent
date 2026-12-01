import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  MobileInbox,
  type MobileInboxRow,
} from '../../src/features/mobile-inbox/MobileInbox';
import '../../src/styles/globals.css';
import '../../src/styles/product.css';

const rows: MobileInboxRow<string>[] = Array.from({ length: 40 }, (_, i) => ({
  kind: i === 0 ? 'group' : 'direct',
  id: String(i),
  title: '会话 ' + i,
  unreadCount: i === 0 ? 3 : null,
  source: String(i),
}));
rows.push({
  kind: 'child',
  id: 'child',
  title: '临时 Child',
  unreadCount: 2,
  source: 'child',
});
function App() {
  const [selected, setSelected] = useState<MobileInboxRow<string> | null>(null);
  const [available, setAvailable] = useState(rows);
  const [error, setError] = useState(false);
  return (
    <main style={{ height: '100dvh' }}>
      <MobileInbox
        rows={available}
        error={error ? '无法加载' : null}
        onRetry={() => setError(false)}
        hidden={!!selected}
        selected={selected}
        onSelect={setSelected}
        onCreate={() => {}}
      />
      {selected && (
        <div>
          <button onClick={() => setSelected(null)}>返回</button>
          <p>{selected.title}</p>
        </div>
      )}
      <button onClick={() => setError(true)}>模拟加载失败</button>
      <button
        onClick={() => {
          setAvailable((current) => current.filter((r) => r.id !== '0'));
          setSelected(null);
        }}
      >
        模拟撤销
      </button>
    </main>
  );
}
createRoot(document.getElementById('root')!).render(<App />);
