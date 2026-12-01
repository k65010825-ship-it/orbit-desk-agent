import { useRef, useState } from 'react';
import { api } from '../../api/client';
import { withBasePath } from '../../utils/url';

type Component =
  | { type: 'text'; text: string }
  | { type: 'table'; columns: string[]; rows: string[][] }
  | {
      type: 'chart';
      title: string;
      labels: string[];
      series: Array<{ name: string; values: number[] }>;
    }
  | { type: 'reference'; label: string; excerpt: string; artifactId?: string }
  | { type: 'attachment'; label: string; artifactId: string };
type Document = {
  version: 1;
  title: string;
  audience: 'private';
  components: Component[];
};
type Result = { revision: number; latestRevision: number; document: Document };
type Response = { sourceText: string; result: Result | null };

function Chart({
  labels,
  series,
  title,
}: {
  labels: string[];
  series: Array<{ name: string; values: number[] }>;
  title: string;
}) {
  const max = Math.max(1, ...series.flatMap((s) => s.values.map(Math.abs)));
  const width = Math.max(320, labels.length * series.length * 16 + 40);
  return (
    <div className="overflow-x-auto">
      <svg
        role="img"
        aria-label={title}
        viewBox={`0 0 ${width} 180`}
        style={{ minWidth: width, width: '100%', height: 180 }}
      >
        <line x1="20" y1="90" x2={width - 10} y2="90" stroke="currentColor" />
        {labels.flatMap((label, i) =>
          series.map((s, j) => {
            const value = s.values[i];
            const height = (Math.abs(value) / max) * 70;
            return (
              <rect
                key={`${i}:${j}`}
                x={25 + (i * series.length + j) * 16}
                y={value >= 0 ? 90 - height : 90}
                width="12"
                height={height}
                fill={`hsl(${(j * 67 + 210) % 360} 60% 48%)`}
              >
                <title>{`${label} · ${s.name}: ${value}`}</title>
              </rect>
            );
          }),
        )}
      </svg>
    </div>
  );
}

export function StructuredResult({ artifactId }: { artifactId: string }) {
  const [data, setData] = useState<Response | null>(null);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState('');
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const pending = useRef<{ fingerprint: string; id: string } | null>(null);
  const path = `/api/results/${encodeURIComponent(artifactId)}`;
  async function load(revision?: number) {
    setBusy(true);
    setError('');
    try {
      setData(
        await api.get<Response>(
          `${path}${revision ? `?revision=${revision}` : ''}`,
        ),
      );
    } catch {
      setData(null);
      setError('成果不可访问，请检查权限后重试。');
    } finally {
      setBusy(false);
    }
  }
  function edit() {
    setTitle(data?.result?.document.title ?? '成果');
    setText(
      data?.result?.document.components.find((c) => c.type === 'text')?.text ??
        data?.sourceText ??
        '',
    );
    setEditing(true);
  }
  async function save() {
    if (!data || !title.trim() || !text.trim()) return;
    const previous = data.result?.document;
    const components: Component[] = previous ? [...previous.components] : [];
    const index = components.findIndex((c) => c.type === 'text');
    if (index < 0) components.unshift({ type: 'text', text });
    else components[index] = { type: 'text', text };
    const document: Document = {
      version: 1,
      title,
      audience: 'private',
      components,
    };
    const expectedRevision = data.result?.revision ?? 0;
    const fingerprint = JSON.stringify({ expectedRevision, document });
    if (!pending.current || pending.current.fingerprint !== fingerprint)
      pending.current = { fingerprint, id: crypto.randomUUID() };
    setBusy(true);
    setError('');
    try {
      await api.put(path, {
        expectedRevision,
        requestId: pending.current.id,
        document,
      });
      pending.current = null;
      setEditing(false);
      await load();
    } catch {
      setError('保存未确认。可重试；如果成果已被修改，请重新加载后编辑。');
    } finally {
      setBusy(false);
    }
  }
  const revision = data?.result?.revision;
  return (
    <div className="rounded-lg border p-3 text-sm space-y-3">
      <button
        type="button"
        className="min-h-11 underline"
        disabled={busy}
        onClick={() => void load()}
      >
        查看成果
      </button>
      {error && <p role="alert">{error}</p>}
      {data && (
        <>
          {data.result ? (
            <>
              <h4 className="font-medium break-words">
                {data.result.document.title}
              </h4>
              <p className="text-muted-foreground">
                私有 · 版本 {revision} / {data.result.latestRevision}
              </p>
              {data.result.document.components.map((component, i) => (
                <div key={i} className="min-w-0 break-words">
                  {component.type === 'text' && (
                    <p className="whitespace-pre-wrap">{component.text}</p>
                  )}
                  {component.type === 'table' && (
                    <div className="overflow-x-auto">
                      <table>
                        <thead>
                          <tr>
                            {component.columns.map((column, j) => (
                              <th className="border p-2 text-left" key={j}>
                                {column}
                              </th>
                            ))}
                          </tr>
                        </thead>
                        <tbody>
                          {component.rows.map((row, j) => (
                            <tr key={j}>
                              {row.map((cell, k) => (
                                <td className="border p-2" key={k}>
                                  {cell}
                                </td>
                              ))}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                  {component.type === 'chart' && (
                    <div className="overflow-x-auto">
                      <p className="font-medium">{component.title}</p>
                      <Chart
                        title={component.title}
                        labels={component.labels}
                        series={component.series}
                      />
                      <table>
                        <thead>
                          <tr>
                            <th className="border p-2">项目</th>
                            {component.series.map((s, j) => (
                              <th className="border p-2" key={j}>
                                {s.name}
                              </th>
                            ))}
                          </tr>
                        </thead>
                        <tbody>
                          {component.labels.map((label, j) => (
                            <tr key={j}>
                              <th className="border p-2">{label}</th>
                              {component.series.map((s, k) => (
                                <td className="border p-2" key={k}>
                                  {s.values[j]}
                                </td>
                              ))}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                  {component.type === 'reference' && (
                    <blockquote className="border-l-2 pl-3">
                      <strong>{component.label}</strong>
                      <p className="whitespace-pre-wrap">{component.excerpt}</p>
                      {component.artifactId && (
                        <a
                          className="underline"
                          href={withBasePath(
                            `${path}/attachments/${encodeURIComponent(component.artifactId)}?revision=${revision}`,
                          )}
                        >
                          下载来源
                        </a>
                      )}
                    </blockquote>
                  )}
                  {component.type === 'attachment' && (
                    <a
                      className="underline"
                      href={withBasePath(
                        `${path}/attachments/${encodeURIComponent(component.artifactId)}?revision=${revision}`,
                      )}
                    >
                      {component.label}
                    </a>
                  )}
                </div>
              ))}
              <div className="flex flex-wrap gap-3">
                {revision && revision > 1 && (
                  <button
                    className="min-h-11 underline"
                    disabled={busy}
                    onClick={() => void load(revision - 1)}
                  >
                    上一版本
                  </button>
                )}
                {revision && revision < data.result.latestRevision && (
                  <button
                    className="min-h-11 underline"
                    disabled={busy}
                    onClick={() => void load(revision + 1)}
                  >
                    下一版本
                  </button>
                )}
              </div>
            </>
          ) : (
            <div>
              <p>原始成果</p>
              <p className="whitespace-pre-wrap break-words">
                {data.sourceText}
              </p>
            </div>
          )}
          {!editing &&
            (!data.result ||
              data.result.revision === data.result.latestRevision) && (
              <button className="min-h-11 underline" onClick={edit}>
                编辑成果
              </button>
            )}
          {editing && (
            <div className="space-y-2">
              <label className="block">
                标题
                <input
                  className="block w-full rounded border bg-background p-2"
                  maxLength={200}
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                />
              </label>
              <label className="block">
                正文
                <textarea
                  className="block min-h-32 w-full rounded border bg-background p-2"
                  maxLength={16000}
                  value={text}
                  onChange={(e) => setText(e.target.value)}
                />
              </label>
              <div className="flex gap-4">
                <button
                  className="min-h-11 underline"
                  disabled={busy}
                  onClick={() => void save()}
                >
                  保存
                </button>
                <button
                  className="min-h-11 underline"
                  disabled={busy}
                  onClick={() => setEditing(false)}
                >
                  取消
                </button>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
