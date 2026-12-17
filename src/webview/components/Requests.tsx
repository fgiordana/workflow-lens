import { useState } from 'preact/hooks';
import type { RequestBlock, RequestMessage, RequestRow, RequestShape, RequestsView } from '../../shared/protocol';
import { fmtBytes, fmtClock, fmtCount, fmtDuration, fmtTokens, fmtUsd, plural } from '../../shared/format';
import { Markdown } from '../markdown';
import { Empty, Icon, Stat } from './common';
import { useShowCost } from './Cost';

/** Rendering of what the transcript says about each API call of an agent. Everything here is untrusted text. */
export function Requests(props: { view: RequestsView | null | undefined; onMore: () => void }) {
  const { view } = props;
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set());
  if (view === undefined) return <Empty icon="loading~spin" title="Reading the transcript…">The API requests are read from the agent's transcript only while this tab is open.</Empty>;
  if (view === null) return <Empty icon="history" title="No transcript">This agent's transcript file was not found, so its API requests cannot be listed.</Empty>;
  const toggle = (id: string) =>
    setOpen((s) => {
      const n = new Set(s);
      if (!n.delete(id)) n.add(id);
      return n;
    });
  const listed = view.rows.length;
  const canMore = listed < Math.min(view.maxRows, view.total - view.olderUnlisted);
  return (
    <div class="requests">
      <Summary view={view} />
      {view.error && <div class="banner" role="alert">{view.error}</div>}
      {view.skippedBytes > 0 && (
        <p class="muted req-note" role="note">
          This transcript is {fmtBytes(view.fileBytes)}: only its last {fmtBytes(view.fileBytes - view.skippedBytes)} were read, so earlier calls are not listed or counted.
        </p>
      )}
      {!listed && !view.loading ? (
        <Empty icon="history" title="No API requests recorded">
          This transcript has no api-request records (older Claude Code versions do not write them, or the agent has not made a call yet).
        </Empty>
      ) : (
        <div class="req-scroll">
          <table class="req-table">
            <caption class="sr-only">API calls of this agent, newest first. Select a call to see its settings, the messages it added and the response.</caption>
            <thead>
              <tr>
                <th scope="col">Call</th>
                <th scope="col">Time</th>
                <th scope="col">Model</th>
                <th scope="col" title="Effort, thinking">Effort</th>
                <th scope="col" class="num" title="Uncached input tokens">In</th>
                <th scope="col" class="num" title="Tokens read from the prompt cache">Cache read</th>
                <th scope="col" class="num" title="Tokens written to the prompt cache">Cache write</th>
                <th scope="col" class="num">Out</th>
                <CostHead />
                <th scope="col" class="num" title="From the request to the last record of its response">Time taken</th>
                <th scope="col">Stop</th>
                <th scope="col">Source</th>
                <th scope="col">Flags</th>
              </tr>
            </thead>
            {view.rows.map((r) => (
              <RequestRowView key={r.id} row={r} open={open.has(r.id)} onToggle={() => toggle(r.id)} shape={view.shapes.find((s) => s.hash === r.settings.shapeHash)} />
            ))}
          </table>
        </div>
      )}
      <div class="output-foot">
        <span class="muted">
          Showing {fmtCount(listed)} of {plural(view.total, 'call')}
          {view.loading ? ' (still reading…)' : ''}
        </span>
        {canMore && (
          <button class="btn small" onClick={props.onMore}>
            <Icon name="arrow-down" /> Show older
          </button>
        )}
        {view.olderUnlisted > 0 && (
          <span class="muted" role="note">
            The list keeps the newest {fmtCount(view.maxRows)} calls: {fmtCount(view.olderUnlisted)} older {view.olderUnlisted === 1 ? 'call is' : 'calls are'} counted in the summary only.
          </span>
        )}
        {!canMore && listed >= view.maxRows && view.olderUnlisted === 0 && (
          <span class="muted" role="note">
            At most {fmtCount(view.maxRows)} calls are listed.
          </span>
        )}
      </div>
      <p class="muted req-note">Rebuilt from Claude Code's internal request records in the transcript; the format may change.</p>
    </div>
  );
}

function CostHead() {
  const show = useShowCost();
  return show ? (
    <th scope="col" class="num" title="Estimate at API list prices">
      Cost
    </th>
  ) : null;
}

function Summary({ view }: { view: RequestsView }) {
  const show = useShowCost();
  const s = view.summary;
  const t = s.tokens;
  const total = t.input + t.cacheRead + t.cacheWrite + t.output;
  return (
    <div class="req-summary" aria-label="Summary of the API calls">
      <div class="stats">
        <Stat label="Calls" value={fmtCount(s.calls)} sub={s.noResponse ? `${fmtCount(s.noResponse)} without response` : undefined} />
        <Stat label="Tokens" value={fmtTokens(total)} title={`input ${fmtCount(t.input)}, cache read ${fmtCount(t.cacheRead)}, cache write ${fmtCount(t.cacheWrite)}, output ${fmtCount(t.output)}`} sub={`${fmtTokens(t.output)} out`} />
        {show && <Stat label="Est. cost" value={s.usd > 0 ? `${fmtUsd(s.usd)}${s.unpricedTokens > 0 ? '+' : ''}` : '–'} title="Estimate at Anthropic API list prices (not your plan or invoice)" />}
        <Stat label="Cache hits" value={s.cacheHitRate === undefined ? '–' : `${Math.round(s.cacheHitRate * 100)}%`} title="Tokens read from the prompt cache out of all prompt tokens (input + cache read + cache write)" />
      </div>
      {s.models.length > 0 && (
        <div class="req-models">
          <span class="muted">Models</span>
          {s.models.map((m) => (
            <span key={m.model} class="chip mono" title={plural(m.calls, 'call')}>
              {m.model} ×{fmtCount(m.calls)}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

const WARN_FLAGS = new Set(['cache miss', 'max_tokens', 'refusal', 'no response', 'history rewritten', 'model_context_window_exceeded']);

function RequestRowView({ row: r, open, onToggle, shape }: { row: RequestRow; open: boolean; onToggle: () => void; shape?: RequestShape }) {
  const show = useShowCost();
  const resp = r.response;
  const tk = resp?.tokens;
  const bodyId = `req-${r.id}`;
  return (
    <tbody class={open ? 'open' : ''}>
      <tr>
        <th scope="row">
          <button type="button" class="req-toggle" aria-expanded={open} aria-controls={open ? bodyId : undefined} onClick={onToggle} aria-label={`Call ${r.n}${r.at ? ` at ${fmtClock(r.at)}` : ''}`}>
            <Icon name={open ? 'chevron-down' : 'chevron-right'} /> {r.n}
          </button>
        </th>
        <td class="num" title={r.at ? new Date(r.at).toISOString() : undefined}>
          {fmtClock(r.at)}
        </td>
        <td class="mono ellipsis" title={r.model}>
          {r.model ?? '–'}
        </td>
        <td title={r.thinking ? `thinking: ${r.thinking}` : undefined}>
          {r.effort ?? '–'}
          {r.thinking ? ` · ${r.thinking}` : ''}
        </td>
        <td class="num">{tk ? fmtTokens(tk.input) : '–'}</td>
        <td class="num">{tk ? fmtTokens(tk.cacheRead) : '–'}</td>
        <td class="num">{tk ? fmtTokens(tk.cacheWrite) : '–'}</td>
        <td class="num">{tk ? fmtTokens(tk.output) : '–'}</td>
        {show && <td class="num">{resp?.usd !== undefined ? fmtUsd(resp.usd) : resp ? <span class="muted" title="No price is known for this model (workflowLens.pricing)">no price</span> : '–'}</td>}
        <td class="num">{resp?.durationMs !== undefined ? fmtDuration(resp.durationMs) : '–'}</td>
        <td>{resp?.stopReason ?? '–'}</td>
        <td class="ellipsis" title={r.querySource}>
          {r.querySource ?? '–'}
        </td>
        <td>
          {r.flags.map((f) => (
            <span key={f} class={`chip ${WARN_FLAGS.has(f) ? 'tone-warn' : ''}`}>
              {f}
            </span>
          ))}
        </td>
      </tr>
      {open && (
        <tr class="req-detail">
          <td colSpan={show ? 13 : 12} id={bodyId}>
            <Detail row={r} shape={shape} />
          </td>
        </tr>
      )}
    </tbody>
  );
}

function Detail({ row: r, shape }: { row: RequestRow; shape?: RequestShape }) {
  const st = r.settings;
  const resp = r.response;
  return (
    <div class="req-body">
      <div class="act-label">Request settings</div>
      <dl class="facts" aria-label="Request settings">
        <dt>Model</dt>
        <dd class="mono">{st.model ?? 'not recorded'}</dd>
        <dt>Max tokens</dt>
        <dd>{st.maxTokens !== undefined ? fmtCount(st.maxTokens) : 'not recorded'}</dd>
        <dt>Thinking</dt>
        <dd>{st.thinking ?? 'not recorded'}</dd>
        <dt>Effort</dt>
        <dd>{st.effort ?? 'not recorded'}</dd>
        <dt>Betas</dt>
        <dd>
          {st.betas.length ? st.betas.map((b) => <span key={b} class="chip mono">{b}</span>) : 'none recorded'}
        </dd>
        <dt>Context management</dt>
        <dd>{st.contextEdits.length ? st.contextEdits.map((e, i) => <div key={i} class="mono">{e}</div>) : 'no edits recorded'}</dd>
        <dt>Cache breakpoints</dt>
        <dd>{st.cacheBreakpoints.length ? st.cacheBreakpoints.map((c, i) => <div key={i} class="mono">{c}</div>) : 'none recorded'}</dd>
        <dt>Messages</dt>
        <dd>
          {fmtCount(st.messages)} in the request: {st.keep !== undefined ? fmtCount(st.keep) : '?'} kept from the previous request, {fmtCount(st.added)} added
          {st.rewritten ? ' (fewer than the previous request had: the history was rewritten)' : ''}
        </dd>
        {st.threadType && (
          <>
            <dt>Thread</dt>
            <dd>{st.threadType}</dd>
          </>
        )}
      </dl>
      <Shape shape={shape} hash={st.shapeHash} />
      <div class="act-label">New messages in this request</div>
      {r.addedNote && (
        <p class="req-warn" role="note">
          <Icon name="info" /> Some messages could not be reconstructed: {r.addedNote}.
        </p>
      )}
      {r.added.length === 0 && !r.addedNote && <p class="muted">This request added no messages to the previous one.</p>}
      {r.added.map((m, i) => (
        <Message key={i} m={m} />
      ))}
      {!!r.moreAdded && <p class="muted">… {plural(r.moreAdded, 'more message', 'more messages')} not shown</p>}
      <div class="act-label">Response</div>
      {resp ? (
        <div class="req-msg">
          <div class="req-msg-head">
            <span class="chip">assistant</span>
            {resp.stopReason && <span class={`chip ${WARN_FLAGS.has(resp.stopReason) ? 'tone-warn' : ''}`}>stop: {resp.stopReason}</span>}
            <span class="muted">
              {fmtTokens(resp.tokens.input)} in · {fmtTokens(resp.tokens.cacheRead)} cache read · {fmtTokens(resp.tokens.cacheWrite)} cache write · {fmtTokens(resp.tokens.output)} out
              {resp.tokens.thinking ? ` (${fmtTokens(resp.tokens.thinking)} thinking)` : ''}
            </span>
          </div>
          <Blocks blocks={resp.blocks} more={resp.moreBlocks} />
        </div>
      ) : (
        <p class="muted">No response was recorded for this request (it may have been aborted or retried).</p>
      )}
    </div>
  );
}

function Shape({ shape, hash }: { shape?: RequestShape; hash?: string }) {
  const [open, setOpen] = useState(false);
  if (!hash) return <p class="muted">The record names no system prompt or tool definitions.</p>;
  if (!shape) return <p class="muted">System prompt and tool definitions: not available (the record that holds them, <span class="mono">{hash.slice(0, 8)}</span>, is not in the part of the transcript that was read).</p>;
  const sysChars = shape.system.reduce((n, s) => n + s.chars, 0);
  return (
    <div class={`fold ${open ? 'open' : ''}`}>
      <div class="fold-head">
        <button type="button" class="fold-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
          <Icon name={open ? 'chevron-down' : 'chevron-right'} />
          <span>System prompt and tools</span>
          <span class="muted">
            {plural(shape.system.length, 'block')}, {fmtCount(sysChars)} chars · {fmtCount(shape.tools.length)}
            {shape.moreTools ? '+' : ''} tool{shape.tools.length === 1 ? '' : 's'}
          </span>
        </button>
      </div>
      {open && (
        <div class="fold-body">
          <p class="muted">Shared by the requests with the same shape (<span class="mono">{hash.slice(0, 8)}</span>).</p>
          {shape.system.map((s, i) => (
            <div key={i}>
              <div class="act-label">System block {i + 1}{s.truncated ? ' (truncated)' : ''}</div>
              <Markdown text={s.text} />
            </div>
          ))}
          <div class="act-label">Tools</div>
          <div>
            {shape.tools.map((t, i) => (
              <span key={i} class="chip mono" title={`${fmtCount(t.chars)} characters of definition`}>
                {t.name}
              </span>
            ))}
            {shape.moreTools ? <span class="muted"> … {shape.moreTools} more</span> : null}
          </div>
        </div>
      )}
    </div>
  );
}

function Message({ m }: { m: RequestMessage }) {
  return (
    <div class={`req-msg ${m.source === 'unresolved' ? 'unresolved' : ''}`}>
      <div class="req-msg-head">
        <span class="chip">{m.role}</span>
        <span class="muted">{m.source === 'blob' ? 'stored body' : m.source === 'transcript' ? 'from the transcript records' : 'body not available'}</span>
      </div>
      {m.source === 'unresolved' ? <p class="muted">The request lists this message, but the transcript does not give its body.</p> : <Blocks blocks={m.blocks} more={m.moreBlocks} />}
    </div>
  );
}

function Blocks({ blocks, more }: { blocks: RequestBlock[]; more?: number }) {
  return (
    <>
      {blocks.map((b, i) => (
        <BlockView key={i} b={b} />
      ))}
      {!!more && <p class="muted">… {plural(more, 'more block', 'more blocks')} not shown (truncated)</p>}
    </>
  );
}

function BlockView({ b }: { b: RequestBlock }) {
  const trunc = b.truncated ? <span class="chip tone-warn">truncated</span> : null;
  switch (b.kind) {
    case 'text':
      return (
        <div class="req-block">
          {trunc}
          <Markdown text={b.text ?? ''} />
        </div>
      );
    case 'thinking':
      return (
        <div class="req-block req-thinking">
          <span class="act-label">Thinking</span> {trunc}
          <Markdown text={b.text ?? ''} />
        </div>
      );
    case 'tool_use':
      return (
        <div class="req-block">
          <span class="act-label">Tool call: {b.name}</span> {trunc}
          <pre>{b.text}</pre>
        </div>
      );
    case 'tool_result':
      return (
        <div class="req-block">
          <span class="act-label">{b.isError ? 'Tool error' : 'Tool result'}</span> {trunc}
          <pre class={b.isError ? 'error-block' : ''}>{b.text || '(empty)'}</pre>
        </div>
      );
    default:
      return <div class="req-block muted">{b.text}</div>;
  }
}
