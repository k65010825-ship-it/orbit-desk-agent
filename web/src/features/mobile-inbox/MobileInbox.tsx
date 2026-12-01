import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Plus, Search } from 'lucide-react';
import type { ConversationRow } from '../rakazo-shell/contracts';

/** Already-authorized data; this component does not fetch or grant access. */
export type MobileInboxRow<T> = ConversationRow<T> & { avatar?: ReactNode };
interface Props<T> {
  rows: readonly MobileInboxRow<T>[];
  selected?: { kind: MobileInboxRow<T>['kind']; id: string } | null;
  hidden?: boolean;
  loading?: boolean;
  error?: string | null;
  onRetry?: () => void;
  onSelect: (row: MobileInboxRow<T>) => void;
  onCreate: () => void;
}
/** Keep mounted when hidden so browser scroll position and search survive navigation. */
export function MobileInbox<T>({
  rows,
  selected,
  hidden = false,
  loading = false,
  error,
  onRetry,
  onSelect,
  onCreate,
}: Props<T>) {
  const [query, setQuery] = useState('');
  const scrollRef = useRef<HTMLDivElement>(null);
  const savedScrollTop = useRef(0);
  const wasHidden = useRef(hidden);

  useLayoutEffect(() => {
    if (wasHidden.current && !hidden && scrollRef.current) {
      scrollRef.current.scrollTop = savedScrollTop.current;
    }
    wasHidden.current = hidden;
  }, [hidden]);
  const visible = useMemo(() => {
    const term = query.trim().toLocaleLowerCase();
    return rows.filter(
      (row) =>
        row.kind !== 'child' &&
        (!term || row.title.toLocaleLowerCase().includes(term)),
    );
  }, [rows, query]);
  return (
    <section
      hidden={hidden}
      style={hidden ? { display: 'none' } : undefined}
      aria-label="会话列表"
      className="flex h-full min-h-0 flex-col bg-background text-foreground"
    >
      <header className="flex items-center justify-between gap-3 px-4 pt-4">
        <h1 className="text-xl font-medium">对话</h1>
        <button
          type="button"
          aria-label="新建对话"
          onClick={onCreate}
          className="flex min-h-11 min-w-11 items-center justify-center rounded-lg focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring"
        >
          <Plus size={20} aria-hidden="true" />
        </button>
      </header>
      <label className="mx-4 my-3 flex min-h-11 items-center gap-2 rounded-lg border border-border px-3 text-muted-foreground focus-within:outline focus-within:outline-2 focus-within:outline-ring">
        <Search size={18} aria-hidden="true" />
        <span className="sr-only">搜索对话</span>
        <input
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="搜索对话"
          className="min-w-0 flex-1 bg-transparent text-foreground outline-none"
        />
      </label>
      <div
        ref={scrollRef}
        onScroll={(event) => {
          if (!hidden) {
            savedScrollTop.current = event.currentTarget.scrollTop;
          }
        }}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain"
        data-mobile-inbox-scroll
      >
        {loading && (
          <p role="status" className="px-4 py-3 text-sm text-muted-foreground">
            正在加载对话…
          </p>
        )}
        {error && (
          <div role="alert" className="px-4 py-3 text-sm">
            <p>{error}</p>
            {onRetry && (
              <button
                type="button"
                onClick={onRetry}
                className="min-h-11 text-primary"
              >
                重试
              </button>
            )}
          </div>
        )}
        {!loading && !error && visible.length === 0 && (
          <p className="px-4 py-3 text-sm text-muted-foreground">
            {query.trim() ? '没有找到对话' : '暂无对话，创建一个开始聊天。'}
          </p>
        )}
        <ul>
          {!loading &&
            !error &&
            visible.map((row) => {
              const active =
                selected?.kind === row.kind && selected.id === row.id;
              return (
                <li key={`${row.kind}:${row.id}`}>
                  <button
                    type="button"
                    onClick={() => onSelect(row)}
                    aria-current={active ? 'true' : undefined}
                    className="flex min-h-16 w-full items-center gap-3 px-4 py-2 text-left hover:bg-muted focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring"
                  >
                    <span
                      className="flex size-10 shrink-0 items-center justify-center overflow-hidden rounded-full bg-muted text-sm"
                      aria-hidden="true"
                    >
                      {row.avatar ?? Array.from(row.title.trim())[0] ?? '?'}
                    </span>
                    <span className="min-w-0 flex-1 truncate">{row.title}</span>
                    {row.unreadCount !== null && row.unreadCount > 0 && (
                      <span
                        aria-label={`${row.unreadCount} 条未读`}
                        className="rounded-full bg-primary px-2 py-1 text-xs text-primary-foreground"
                      >
                        {row.unreadCount > 99 ? '99+' : row.unreadCount}
                      </span>
                    )}
                  </button>
                </li>
              );
            })}
        </ul>
      </div>
    </section>
  );
}
