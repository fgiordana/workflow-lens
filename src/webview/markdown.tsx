import DOMPurify from 'dompurify';
import { marked } from 'marked';
import { useMemo, useState } from 'preact/hooks';
import { post } from './vscode';

marked.setOptions({ gfm: true, breaks: false });

/** Sanitized markdown. Links never navigate; absolute file paths open in the editor. */
export function Markdown({ text, className }: { text: string; className?: string }) {
  const html = useMemo(() => {
    try {
      const raw = marked.parse(text, { async: false }) as string;
      return DOMPurify.sanitize(raw, { USE_PROFILES: { html: true }, FORBID_TAGS: ['style', 'img', 'iframe', 'form', 'input'], FORBID_ATTR: ['style'] });
    } catch {
      return DOMPurify.sanitize(text.replace(/</g, '&lt;'));
    }
  }, [text]);
  const onClick = (e: MouseEvent) => {
    const a = (e.target as HTMLElement).closest('a');
    if (!a) return;
    e.preventDefault();
    const href = a.getAttribute('href') ?? '';
    if (href.startsWith('/')) post({ type: 'openFile', path: decodeURI(href.split('#')[0]) });
  };
  return <div class={`md ${className ?? ''}`} onClick={onClick} dangerouslySetInnerHTML={{ __html: html }} />;
}

export function JsonTree({ value, depth = 0, name }: { value: unknown; depth?: number; name?: string }) {
  const [open, setOpen] = useState(depth < 2);
  const label = name !== undefined ? <span class="jt-key">{name}: </span> : null;
  if (value === null || typeof value !== 'object') {
    const cls = value === null ? 'jt-null' : typeof value === 'string' ? 'jt-str' : typeof value === 'number' ? 'jt-num' : 'jt-bool';
    const shown = typeof value === 'string' ? JSON.stringify(value.length > 2000 ? value.slice(0, 2000) + '…' : value) : String(value);
    return (
      <div class="jt-row">
        {label}
        <span class={cls}>{shown}</span>
      </div>
    );
  }
  const entries = Array.isArray(value) ? value.map((v, i) => [String(i), v] as const) : Object.entries(value as Record<string, unknown>);
  const brackets = Array.isArray(value) ? ['[', ']'] : ['{', '}'];
  return (
    <div class="jt-node">
      <div class="jt-row jt-toggle" onClick={() => setOpen(!open)}>
        <i class={`codicon codicon-chevron-${open ? 'down' : 'right'}`} />
        {label}
        <span class="jt-punct">{brackets[0]}</span>
        {!open && <span class="jt-meta"> {entries.length} {Array.isArray(value) ? 'items' : 'keys'} </span>}
        {!open && <span class="jt-punct">{brackets[1]}</span>}
      </div>
      {open && (
        <div class="jt-children">
          {entries.slice(0, 500).map(([k, v]) => (
            <JsonTree key={k} name={k} value={v} depth={depth + 1} />
          ))}
          {entries.length > 500 && <div class="jt-meta">… {entries.length - 500} more</div>}
        </div>
      )}
      {open && <div class="jt-row jt-punct">{brackets[1]}</div>}
    </div>
  );
}

/** Renders a value as markdown when it is text, otherwise as a JSON tree. */
export function ResultView({ value }: { value: unknown }) {
  if (value === undefined) return null;
  if (typeof value === 'string') return <Markdown text={value} />;
  return (
    <div class="jt">
      <JsonTree value={value} />
    </div>
  );
}
