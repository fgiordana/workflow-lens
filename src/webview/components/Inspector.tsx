import { useEffect, useRef, useState } from 'preact/hooks';
import type { ActivityItem, AgentDetail } from '../../shared/protocol';
import { totalTokens } from '../../shared/protocol';
import { fmtAgo, fmtClock, fmtDuration, fmtTokens } from '../../shared/format';
import { Markdown, ResultView } from '../markdown';
import { post, type UiState } from '../vscode';
import { AGENT_STATUS, AgentIcon, Empty, Icon, toolIcon } from './common';

type Tab = UiState['inspectorTab'];

export function Inspector(props: { detail: AgentDetail | null; loading: boolean; now: number; tab: Tab; onTab: (t: Tab) => void; onClose: () => void }) {
  const { detail: d, now, tab } = props;
  if (!d) {
    return (
      <aside class="inspector">
        <div class="insp-head">
          <span class="grow" />
          <button class="icon-btn" title="Close (Esc)" onClick={props.onClose}>
            <Icon name="close" />
          </button>
        </div>
        <Empty icon={props.loading ? 'loading~spin' : 'person'} title={props.loading ? 'Loading agent…' : 'Agent not found'} />
      </aside>
    );
  }
  const end = d.status === 'running' ? now : d.endedAt ?? d.lastActivity ?? now;
  const tabs: Array<[Tab, string, string, number?]> = [
    ['activity', 'Activity', 'pulse', d.activityTotal],
    ['prompt', 'Prompt', 'comment'],
    ['output', 'Output', 'output'],
    ['files', 'Files', 'files', d.files.length],
    ['images', 'Images', 'file-media', d.images.length],
    ['tokens', 'Tokens', 'dashboard'],
  ];
  return (
    <aside class="inspector">
      <div class="insp-head">
        <AgentIcon status={d.status} />
        <div class="insp-title">
          <div class="insp-name">{d.label}</div>
          <div class="insp-meta">
            {d.phase && <span class="chip">{d.phase}</span>}
            <span>{AGENT_STATUS[d.status].label}</span>
            {d.startedAt && <span>{fmtDuration(end - d.startedAt)}</span>}
            {d.model && <span class="mono">{d.model}</span>}
            {d.status === 'running' && d.lastActivity && <span>active {fmtAgo(now - d.lastActivity)}</span>}
          </div>
        </div>
        <button class="icon-btn" title="Open raw transcript" onClick={() => post({ type: 'openTranscript', runId: d.runId, agentKey: d.key })}>
          <Icon name="go-to-file" />
        </button>
        <button class="icon-btn" title="Close (Esc)" onClick={props.onClose}>
          <Icon name="close" />
        </button>
      </div>
      <nav class="tabs small" role="tablist">
        {tabs.map(([id, label, icon, n]) => (
          <button role="tab" aria-selected={tab === id} class={tab === id ? 'on' : ''} onClick={() => props.onTab(id)}>
            <Icon name={icon} /> {label}
            {n ? <span class="count">{n}</span> : null}
          </button>
        ))}
      </nav>
      <div class="insp-body">
        {tab === 'activity' && <Activity detail={d} now={now} />}
        {tab === 'prompt' &&
          (d.prompt.length ? (
            d.prompt.map((p, i) => <PromptPart label={p.label} text={p.text} initiallyOpen={i === d.prompt.length - 1} />)
          ) : (
            <Empty icon="comment" title="No prompt recorded" />
          ))}
        {tab === 'output' &&
          (d.result !== undefined ? (
            <div class="result">
              <ResultView value={d.result} />
            </div>
          ) : (
            <LatestMessage detail={d} />
          ))}
        {tab === 'files' && <Files detail={d} />}
        {tab === 'images' && <Images detail={d} />}
        {tab === 'tokens' && <Tokens detail={d} />}
      </div>
    </aside>
  );
}

function PromptPart({ label, text, initiallyOpen }: { label: string; text: string; initiallyOpen: boolean }) {
  const [open, setOpen] = useState(initiallyOpen);
  return (
    <div class={`fold ${open ? 'open' : ''}`}>
      <button class="fold-head" onClick={() => setOpen(!open)}>
        <Icon name={open ? 'chevron-down' : 'chevron-right'} />
        <span>{label}</span>
        <span class="muted">{text.length.toLocaleString()} chars</span>
        <span class="grow" />
        <span
          class="icon-btn"
          title="Copy"
          onClick={(e) => {
            e.stopPropagation();
            post({ type: 'copy', text });
          }}
        >
          <Icon name="copy" />
        </span>
      </button>
      {open && <Markdown text={text} className="fold-body" />}
    </div>
  );
}

function LatestMessage({ detail: d }: { detail: AgentDetail }) {
  const last = [...d.activity].reverse().find((a) => a.kind === 'text');
  if (!last) return <Empty icon="hourglass" title="No output yet">The agent's result appears here when it finishes.</Empty>;
  return (
    <div class="result">
      <div class="muted small-caps">Latest message (agent still working)</div>
      <Markdown text={last.output ?? last.title} />
    </div>
  );
}

function Activity({ detail: d, now }: { detail: AgentDetail; now: number }) {
  const [follow, setFollow] = useState(true);
  const [showThinking, setShowThinking] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const items = d.activity.filter((a) => showThinking || a.kind !== 'thinking');
  useEffect(() => {
    if (follow && ref.current) ref.current.scrollTop = ref.current.scrollHeight;
  }, [d.activity.length, follow]);
  return (
    <div class="activity-wrap">
      <div class="activity-tools">
        <span class="muted">
          {d.activityTotal > d.activity.length ? `last ${d.activity.length} of ${d.activityTotal} events` : `${d.activityTotal} events`}
        </span>
        <span class="grow" />
        <label class="toggle">
          <input type="checkbox" checked={showThinking} onChange={(e) => setShowThinking((e.target as HTMLInputElement).checked)} /> thinking
        </label>
        <label class="toggle">
          <input type="checkbox" checked={follow} onChange={(e) => setFollow((e.target as HTMLInputElement).checked)} /> follow
        </label>
      </div>
      <div class="activity" ref={ref} onWheel={(e) => e.deltaY < 0 && setFollow(false)}>
        {!items.length && <Empty icon="loading~spin" title="Waiting for activity…" />}
        {items.map((a) => (
          <ActivityRow item={a} now={now} />
        ))}
      </div>
    </div>
  );
}

function ActivityRow({ item: a, now }: { item: ActivityItem; now: number }) {
  const [open, setOpen] = useState(false);
  const icon = a.kind === 'text' ? 'comment' : a.kind === 'thinking' ? 'lightbulb' : toolIcon(a.tool);
  const expandable = !!(a.input || a.output);
  return (
    <div class={`act act-${a.kind} ${a.isError ? 'act-error' : ''} ${open ? 'open' : ''}`}>
      <div class="act-head" onClick={() => expandable && setOpen(!open)}>
        <Icon name={a.pending ? 'loading~spin' : icon} class={a.isError ? 'tone-err' : a.kind === 'tool' ? 'tone-accent' : 'muted'} />
        <span class="act-title">{a.kind === 'text' ? <em>{a.title}</em> : a.title}</span>
        {a.isError && <span class="chip tone-err">error</span>}
        {a.durationMs !== undefined && a.durationMs > 1500 && <span class="muted num">{fmtDuration(a.durationMs)}</span>}
        <span class="muted num act-time" title={fmtClock(a.at)}>
          {a.at ? fmtAgo(now - a.at) : ''}
        </span>
      </div>
      {open && (
        <div class="act-body">
          {a.kind !== 'tool' && a.output && <Markdown text={a.output} />}
          {a.kind === 'tool' && a.input && (
            <>
              <div class="act-label">Input</div>
              <pre>{a.input}</pre>
            </>
          )}
          {a.kind === 'tool' && a.output !== undefined && (
            <>
              <div class="act-label">{a.isError ? 'Error' : 'Output'}</div>
              <pre class={a.isError ? 'error-block' : ''}>{a.output || '(empty)'}</pre>
            </>
          )}
        </div>
      )}
    </div>
  );
}

function Files({ detail: d }: { detail: AgentDetail }) {
  if (!d.files.length) return <Empty icon="files" title="No files changed">Files the agent creates or edits with Write/Edit appear here.</Empty>;
  return (
    <ul class="file-list">
      {d.files.map((f) => (
        <li onClick={() => post({ type: 'openFile', path: f.path })} title={f.path}>
          <Icon name={f.ops.includes('write') ? 'new-file' : 'edit'} class="tone-accent" />
          <span class="ellipsis">{f.display}</span>
          <span class="grow" />
          {f.ops.map((o) => (
            <span class="chip">{o}</span>
          ))}
          <span class="muted num">×{f.count}</span>
        </li>
      ))}
    </ul>
  );
}

function Images({ detail: d }: { detail: AgentDetail }) {
  if (!d.images.length) return <Empty icon="file-media" title="No images">Images the agent looked at (for example rendered screenshots) appear here.</Empty>;
  return (
    <div class="image-grid">
      {d.images.map((img) => (
        <figure onClick={() => post({ type: 'openFile', path: img.path })} title={img.path}>
          {img.uri ? <img src={img.uri} alt={img.display} loading="lazy" /> : <div class="img-missing"><Icon name="file-media" /></div>}
          <figcaption>
            <Icon name={img.op === 'read' ? 'eye' : 'new-file'} /> <span class="ellipsis">{img.display}</span>
          </figcaption>
        </figure>
      ))}
    </div>
  );
}

function Tokens({ detail: d }: { detail: AgentDetail }) {
  const t = d.tokens;
  const total = totalTokens(t) || 1;
  const rows: Array<[string, number, string, string]> = [
    ['Cache read', t.cacheRead, 'tone-bg-ok', 'Prompt tokens served from the prompt cache'],
    ['Cache write', t.cacheWrite, 'tone-bg-warn', 'Prompt tokens written to the cache'],
    ['Input', t.input, 'tone-bg-muted', 'Uncached prompt tokens'],
    ['Output', t.output, 'tone-bg-run', 'Generated tokens (includes thinking)'],
  ];
  return (
    <div class="tokens">
      <div class="token-total">
        <span class="stat-value">{fmtTokens(totalTokens(t))}</span>
        <span class="muted">total tokens across {d.toolCalls} tool calls</span>
      </div>
      <div class="token-stack">
        {rows.map(([, v, cls, tip]) => (
          <span class={`seg ${cls}`} style={{ width: `${(v / total) * 100}%` }} title={tip} />
        ))}
      </div>
      <table class="token-table">
        {rows.map(([label, v, cls, tip]) => (
          <tr title={tip}>
            <td>
              <span class={`swatch ${cls}`} /> {label}
            </td>
            <td class="num">{v.toLocaleString()}</td>
            <td class="num muted">{((v / total) * 100).toFixed(1)}%</td>
          </tr>
        ))}
        <tr>
          <td class="muted">of which thinking</td>
          <td class="num">{t.thinking.toLocaleString()}</td>
          <td />
        </tr>
      </table>
    </div>
  );
}
