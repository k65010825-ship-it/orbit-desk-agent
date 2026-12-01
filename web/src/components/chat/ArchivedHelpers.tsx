import { useState, type ReactNode } from 'react';

export function ArchivedHelpers({
  count,
  unread,
  children,
}: {
  count: number;
  unread: number;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  if (!count) return null;
  return (
    <div>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="min-h-11 rounded-md px-2 text-sm text-muted-foreground hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        已归档（{count}）{unread > 0 ? ` · ${unread} 条未读` : ''}
      </button>
      {open && children}
    </div>
  );
}
