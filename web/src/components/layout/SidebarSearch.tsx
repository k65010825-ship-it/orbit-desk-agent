import { Search, X } from 'lucide-react';

/** Filters only the already-authorized rows supplied to the existing sidebar. */
export function SidebarSearch({
  value,
  onChange,
}: {
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <div className="rakazo-sidebar-search">
      <Search size={16} aria-hidden="true" />
      <input
        aria-label="搜索 Dot 和对话"
        placeholder="搜索 Dot 和对话"
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
      {value && (
        <button
          type="button"
          aria-label="清除搜索"
          onClick={() => onChange('')}
        >
          <X size={16} aria-hidden="true" />
        </button>
      )}
    </div>
  );
}
