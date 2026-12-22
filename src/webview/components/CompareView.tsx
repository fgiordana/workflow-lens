// Two runs side by side: totals, then phases and agents aligned by label (the n-th agent with a
// label against the n-th in the other run), with the differences (B − A). Results and logs open
// in VS Code's diff editor.
import type { RunView } from '../../shared/protocol';
import { compareRuns, delta, fmtDelta, ratio, type AgentFigures, type PhaseFigures } from '../../shared/compare';
import { fmtClock, fmtCount, fmtDuration, fmtTokens, fmtUsd, runLabel } from '../../shared/format';
import { post } from '../vscode';
import { AGENT_STATUS, Icon, StatusPill } from './common';
import { useShowCost } from './Cost';

const dur = (n: number) => fmtDuration(n);
const tok = (n: number) => fmtTokens(n);
const usd = (n: number) => fmtUsd(n);
const int = (n: number) => fmtCount(n);

/** A difference cell: signed value, a percentage, and a tone (more time / tokens / cost is "up"). */
function Delta({ a, b, fmt, pct = true }: { a?: number; b?: number; fmt: (n: number) => string; pct?: boolean }) {
  const d = delta(a, b);
  const text = fmtDelta(d, fmt);
  if (!text) return <td class="num muted">–</td>;
  const r = pct ? ratio(a, b) : undefined;
  const tone = !d ? '' : d > 0 ? 'delta-up' : 'delta-down';
  return (
    <td class={`num ${tone}`}>
      {text}
      {r !== undefined && Math.abs(r) >= 0.005 && <span class="muted"> ({`${r > 0 ? '+' : '−'}${Math.round(Math.abs(r) * 100)}%`})</span>}
    </td>
  );
}

const cell = (v: number | undefined, fmt: (n: number) => string) => <td class="num">{v === undefined ? <span class="muted">–</span> : fmt(v)}</td>;

function Side({ run, tag, onRun }: { run: RunView; tag: string; onRun: (id: string) => void }) {
  return (
    <div class="cmp-side">
      <span class="cmp-tag" aria-hidden="true">
        {tag}
      </span>
      <div class="cmp-side-body">
        <button class="link cmp-name" title="Show this run" onClick={() => onRun(run.runId)}>
          {run.name}
        </button>
        <div class="run-ids">
          <StatusPill status={runLabel(run)} />
          <span class="mono muted">{run.runId}</span>
          {run.startedAt && <span class="muted">started {fmtClock(run.startedAt)}</span>}
        </div>
      </div>
    </div>
  );
}

export function CompareView(props: { a: RunView; b: RunView; now: number; onClose: () => void; onSwap: () => void; onRun: (runId: string) => void }) {
  const { a, b, now } = props;
  const showCost = useShowCost();
  const c = compareRuns(a, b, now);
  const rows: Array<[string, number | undefined, number | undefined, (n: number) => string, string?]> = [
    ['Duration', c.a.durationMs, c.b.durationMs, dur, 'Wall time, start to end (to now while running)'],
    ...(showCost ? [['Est. cost', c.a.usd, c.b.usd, usd, 'Estimate at Anthropic API list prices'] as [string, number, number, (n: number) => string, string]] : []),
    ['Total tokens', c.a.tokens, c.b.tokens, tok, 'input + cache read + cache write + output, every launch'],
    ['Output tokens', c.a.outputTokens, c.b.outputTokens, tok],
    ['Tool calls', c.a.toolCalls, c.b.toolCalls, int],
    ['Agents', c.a.agents, c.b.agents, int, "The current launch's agent calls"],
    ['Launches', c.a.launches, c.b.launches, int, 'The first launch and each resume'],
  ];
  const ids: [string, string] = [a.runId, b.runId];
  return (
    <section class="run compare" aria-label="Compare runs">
      <header class="run-header">
        <div class="run-title-row">
          <h1>Compare runs</h1>
          {a.name !== b.name && <span class="chip tone-warn">different workflows</span>}
          <span class="grow" />
          <button class="icon-btn" title="Swap A and B" aria-label="Swap A and B" onClick={props.onSwap}>
            <Icon name="arrow-swap" />
          </button>
          <button class="icon-btn" title="Close the comparison (Esc)" aria-label="Close the comparison" onClick={props.onClose}>
            <Icon name="close" />
          </button>
        </div>
        <div class="cmp-sides">
          <Side run={a} tag="A" onRun={props.onRun} />
          <Side run={b} tag="B" onRun={props.onRun} />
        </div>
        <div class="actions">
          <button class="btn" onClick={() => post({ type: 'diffRuns', runIds: ids, what: 'result' })} title="Open the two results (pretty JSON) in the diff editor">
            <Icon name="diff" /> Diff results
          </button>
          <button class="btn" onClick={() => post({ type: 'diffRuns', runIds: ids, what: 'logs' })} title="Open the two runs' log() messages in the diff editor">
            <Icon name="diff" /> Diff logs
          </button>
        </div>
      </header>
      <div class="tab-body cmp-body">
        <table class="token-table cmp-table">
          <caption class="act-label">Totals</caption>
          <thead>
            <tr>
              <th scope="col">Metric</th>
              <th scope="col" class="num">A</th>
              <th scope="col" class="num">B</th>
              <th scope="col" class="num">B − A</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <th scope="row">Status</th>
              <td class="num">{a.status}</td>
              <td class="num">{b.status}</td>
              <td class="num muted">{a.status === b.status ? 'same' : 'differs'}</td>
            </tr>
            {rows.map(([label, va, vb, fmt, title]) => (
              <tr title={title}>
                <th scope="row">{label}</th>
                {cell(va, fmt)}
                {cell(vb, fmt)}
                <Delta a={va} b={vb} fmt={fmt} />
              </tr>
            ))}
          </tbody>
        </table>

        {c.phases.length > 0 && (
          <table class="token-table cmp-table">
            <caption class="act-label">Phases</caption>
            <thead>
              <tr>
                <th scope="col">Phase</th>
                <th scope="col" class="num">Agents A / B</th>
                <th scope="col" class="num">Time A</th>
                <th scope="col" class="num">Time B</th>
                <th scope="col" class="num">Δ time</th>
                <th scope="col" class="num">Δ tokens</th>
                {showCost && <th scope="col" class="num">Δ cost</th>}
              </tr>
            </thead>
            <tbody>
              {c.phases.map((p) => (
                <tr>
                  <th scope="row" class="ellipsis" title={p.phase}>
                    {p.phase || <span class="muted">(no phase)</span>}
                  </th>
                  <td class="num">
                    {phaseCount(p.a)} / {phaseCount(p.b)}
                  </td>
                  {cell(p.a?.durationMs, dur)}
                  {cell(p.b?.durationMs, dur)}
                  <Delta a={p.a?.durationMs} b={p.b?.durationMs} fmt={dur} />
                  <Delta a={p.a?.tokens} b={p.b?.tokens} fmt={tok} />
                  {showCost && <Delta a={p.a?.usd} b={p.b?.usd} fmt={usd} />}
                </tr>
              ))}
            </tbody>
          </table>
        )}

        <table class="token-table cmp-table cmp-agents">
          <caption class="act-label">Agents (aligned by label)</caption>
          <thead>
            <tr>
              <th scope="col">Agent</th>
              <th scope="col">A</th>
              <th scope="col">B</th>
              <th scope="col" class="num">Time A</th>
              <th scope="col" class="num">Time B</th>
              <th scope="col" class="num">Δ time</th>
              <th scope="col" class="num">Δ tokens</th>
              {showCost && <th scope="col" class="num">Δ cost</th>}
            </tr>
          </thead>
          <tbody>
            {c.agents.length ? (
              c.agents.map((r) => (
                <tr class={!r.a || !r.b ? 'cmp-only' : ''}>
                  <th scope="row" class="ellipsis" title={`${r.label}${r.phase ? ` (${r.phase})` : ''}`}>
                    {r.label}
                    {r.phase && <span class="muted"> · {r.phase}</span>}
                  </th>
                  <AgentStatusCell f={r.a} />
                  <AgentStatusCell f={r.b} />
                  {cell(r.a?.durationMs, dur)}
                  {cell(r.b?.durationMs, dur)}
                  <Delta a={r.a?.durationMs} b={r.b?.durationMs} fmt={dur} />
                  <Delta a={r.a?.tokens} b={r.b?.tokens} fmt={tok} />
                  {showCost && <Delta a={r.a?.usd} b={r.b?.usd} fmt={usd} />}
                </tr>
              ))
            ) : (
              <tr>
                <td colSpan={showCost ? 8 : 7} class="muted">
                  Neither run has agents yet.
                </td>
              </tr>
            )}
          </tbody>
        </table>
        <p class="muted cmp-note">
          Agents are matched by label: the n-th agent with a label in A against the n-th with the same label in B. Totals include every launch; the agent table shows the
          current launch's calls.
        </p>
      </div>
    </section>
  );
}

const phaseCount = (f?: PhaseFigures) => (f ? `${fmtCount(f.agents)}${f.failed ? ` (${fmtCount(f.failed)} failed)` : ''}` : '–');

function AgentStatusCell({ f }: { f?: AgentFigures }) {
  if (!f) return <td class="muted">absent</td>;
  const s = AGENT_STATUS[f.status];
  return (
    <td class={`tone-${s.tone}`} title={f.model}>
      {s.label}
    </td>
  );
}
