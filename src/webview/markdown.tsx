import DOMPurify from 'dompurify';
import { useMemo, useState } from 'preact/hooks';
import { escapeHtml, fileHrefPath, renderMarkdown } from './mdrender';
import { post } from './vscode';

const PURIFY = { USE_PROFILES: { html: true }, FORBID_TAGS: ['style', 'img', 'iframe', 'form', 'input'], FORBID_ATTR: ['style'] };

/**
 * Sanitized markdown. Raw HTML in the text shows as text (tags verbatim); links to absolute
 * file paths open in the editor; other links are plain text (their target is in the tooltip).
 */
export function Markdown({ text, className }: { text: string; className?: string }) {
  const html = useMemo(() => {
    try {
      return DOMPurify.sanitize(renderMarkdown(text), PURIFY);
    } catch {
      return `<p class="md-html">${escapeHtml(text ?? '')}</p>`;
    }
  }, [text]);
  const onClick = (e: MouseEvent) => {
    const a = (e.target as Element | null)?.closest?.('a');
    if (!a) return;
    e.preventDefault();
    const path = a.getAttribute('data-path') ?? fileHrefPath(a.getAttribute('href') ?? '');
    if (path) post({ type: 'openFile', path });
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
      <button type="button" class="jt-row jt-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
        <i class={`codicon codicon-chevron-${open ? 'down' : 'right'}`} aria-hidden="true" />
        {label}
        <span class="jt-punct">{brackets[0]}</span>
        {!open && <span class="jt-meta"> {entries.length} {Array.isArray(value) ? 'items' : 'keys'} </span>}
        {!open && <span class="jt-punct">{brackets[1]}</span>}
      </button>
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
