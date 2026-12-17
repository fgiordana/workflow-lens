import { Fragment, type ComponentChildren } from 'preact';
import type { BudgetStatus, SpendDay, SpendItemRow, SpendKind, SpendRange, SpendRow, SpendView } from '../../shared/spend';
import { KIND_LABEL, SPEND_RANGES } from '../../shared/spend';
import { fmtBytes, fmtCost, fmtTokens, fmtUsd, plural } from '../../shared/format';
import { onTablistKey } from '../hooks';
import type { UiState } from '../vscode';
import { Empty, Icon, Stat } from './common';
import { useShowCost } from './Cost';

const KINDS: SpendKind[] = ['main', 'workflow', 'agent'];
const ESTIMATE =
  'Estimates at Anthropic API list prices from the pricing table (with your workflowLens.pricing overrides), computed from the token usage in the transcripts of every project under the Claude projects folder. Not your plan, invoice or rate limits.';
const usdOf = (r: { usd: number; unpricedTokens: number }) => fmtCost(r);
const unpricedNote = (n: number) => (n > 0 ? `${fmtTokens(n)} tokens from models without a known price are not included (workflowLens.pricing).` : '');

/** "Mon 8 Dec" for a YYYY-MM-DD local date. */
function dayLabel(day: string, long = false): string {
  const [y, m, d] = day.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  return dt.toLocaleDateString(undefined, long ? { weekday: 'short', day: 'numeric', month: 'short' } : { day: 'numeric', month: 'short' });
}

function RangePicker({ range, onRange }: { range: SpendRange; onRange: (r: SpendRange) => void }) {
  return (
    <div class="segmented" role="tablist" aria-label="Range" onKeyDown={onTablistKey}>
      {SPEND_RANGES.map((r) => (
        <button role="tab" aria-selected={range === r} class={range === r ? 'on' : ''} onClick={() => onRange(r)}>
          {r} days
        </button>
      ))}
    </div>
  );
}

function BudgetBar({ b }: { b: BudgetStatus }) {
  const pct = b.limit > 0 ? (b.spent / b.limit) * 100 : 0;
  const tone = pct >= 100 ? 'err' : pct >= 80 ? 'warn' : 'ok';
  return (
    <div class="budget">
      <div class="budget-top">
        <span>{b.label}</span>
        <span class="grow" />
        <span class="num">
          {fmtUsd(b.spent)} <span class="muted">of {fmtUsd(b.limit)}</span>
        </span>
      </div>
      <div
        class="budget-bar"
        role="meter"
        aria-label={`${b.label}: ${b.period} budget`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.min(100, Math.round(pct))}
        aria-valuetext={`${fmtUsd(b.spent)} of ${fmtUsd(b.limit)} (${Math.round(pct)}%)`}
      >
        <div class={`budget-fill tone-bg-${tone}`} style={{ width: `${Math.min(100, pct)}%` }} />
      </div>
    </div>
  );
}

function Progress({ v }: { v: SpendView }) {
  if (!v.loading) return null;
  const pct = v.totalBytes ? Math.round((v.readBytes / v.totalBytes) * 100) : 0;
  return (
    <div class="banner" role="status">
      <Icon name="loading~spin" />
      <span>
        Reading transcripts: {pct}% of {fmtBytes(v.totalBytes)} ({plural(v.files, 'file')}). Figures are partial until this finishes.
      </span>
    </div>
  );
}

// ---------------------------------------------------------------- sidebar

export function SpendSide(props: { view: SpendView | null; ui: UiState; onUi: (p: Partial<UiState>) => void }) {
  const { view: v } = props;
  const showCost = useShowCost();
  const range = props.ui.spendRange ?? 30;
  return (
    <>
      <RangePicker range={range} onRange={(r) => props.onUi({ spendRange: r })} />
      <div class="run-list spend-side">
        {!showCost ? (
          <div class="muted pad">Cost display is off (workflowLens.showCost).</div>
        ) : !v ? (
          <div class="muted pad">
            <Icon name="loading~spin" /> Reading transcripts…
          </div>
        ) : (
          <>
            <div class="group-head">
              <span>All projects</span>
              {v.loading && <Icon name="loading~spin" title="Still reading transcripts: figures are partial" />}
            </div>
            <dl class="facts spend-facts">
              <dt>Today</dt>
              <dd class="num">{fmtUsd(v.today)}</dd>
              <dt>This week</dt>
              <dd class="num">{fmtUsd(v.week)}</dd>
              <dt>This month</dt>
              <dd class="num">{fmtUsd(v.month)}</dd>
              <dt>Last {v.range} days</dt>
              <dd class="num">{usdOf(v.total)}</dd>
              {v.avg7 !== undefined && (
                <>
                  <dt>Per day (7 d)</dt>
                  <dd class="num">{fmtUsd(v.avg7)}</dd>
                </>
              )}
            </dl>
            {v.budgets.length > 0 && (
              <>
                <div class="group-head">Budgets</div>
                <div class="pad-x">
                  {v.budgets.map((b) => (
                    <BudgetBar key={b.period} b={b} />
                  ))}
                </div>
              </>
            )}
            {v.byKind.length > 0 && (
              <>
                <div class="group-head">By kind</div>
                <dl class="facts spend-facts">
                  {v.byKind.map((k) => (
                    <Fragment key={k.key}>
                      <dt>
                        <span class={`swatch kind-${k.key}`} aria-hidden="true" />
                        {k.label}
                      </dt>
                      <dd class="num">{usdOf(k)}</dd>
                    </Fragment>
                  ))}
                </dl>
              </>
            )}
            <p class="muted pad spend-note">{ESTIMATE}</p>
          </>
        )}
      </div>
    </>
  );
}

// ---------------------------------------------------------------- main panel

export function SpendPanel(props: {
  view: SpendView | null;
  ui: UiState;
  onUi: (p: Partial<UiState>) => void;
  onSession: (sessionId: string) => void;
  /** The run is in this workspace's history (it can be shown in the Workflows section). */
  knownRun: (runId: string) => boolean;
  onRun: (runId: string) => void;
  /** Shows a session's workflows (or agents, or tasks) as a filtered list: undefined when it has none in this workspace. */
  sessionItems?: (sessionId: string) => (() => void) | undefined;
}) {
  const { view: v, ui } = props;
  const showCost = useShowCost();
  if (!showCost) {
    return (
      <Empty icon="graph" title="Cost display is off">
        Turn on workflowLens.showCost to see estimated spend. Budgets set in workflowLens.budget.* still notify.
      </Empty>
    );
  }
  if (!v) return <Empty icon="loading~spin" title="Reading transcripts…" />;
  const asTable = !!ui.spendTable;
  return (
    <section class="run">
      <header class="run-header">
        <div class="run-title-row">
          <h1>Spend</h1>
          <span class="chip">All projects</span>
          <span class="chip" title={ESTIMATE}>
            Estimate
          </span>
        </div>
        <p class="run-desc">{ESTIMATE}</p>
        <Progress v={v} />
        {v.anomaly && (
          <div class="banner tone-warn" role="status">
            <Icon name="warning" />
            <span>
              Today ({fmtUsd(v.anomaly.today)}) is more than twice the average of the previous 14 days ({fmtUsd(v.anomaly.average)} a day).
            </span>
          </div>
        )}
        {v.total.unpricedTokens > 0 && (
          <div class="banner">
            <Icon name="info" />
            <span>{unpricedNote(v.total.unpricedTokens)}</span>
          </div>
        )}
        <div class="stats">
          <Stat label={`Last ${v.range} days`} value={usdOf(v.total)} sub={`${fmtTokens(v.total.tokens)} tokens`} />
          <Stat label="Today" value={fmtUsd(v.today)} />
          <Stat label="This week" value={fmtUsd(v.week)} title="Since Monday" />
          <Stat label="This month" value={fmtUsd(v.month)} />
          <Stat label="Per day (7 d)" value={v.avg7 !== undefined ? fmtUsd(v.avg7) : '–'} title="Average over the last 7 complete days (from the first day with data)" />
          <Stat label="Per day (30 d)" value={v.avg30 !== undefined ? fmtUsd(v.avg30) : '–'} title="Average over the last 30 complete days (from the first day with data)" />
        </div>
        <div class="actions">
          <RangePicker range={v.range} onRange={(r) => props.onUi({ spendRange: r })} />
        </div>
      </header>
      <div class="tab-body def-body">
        {(v.budgets.length > 0 || v.perRun) && (
          <>
            <div class="act-label">Budgets</div>
            <div class="budgets">
              {v.budgets.map((b) => (
                <BudgetBar key={b.period} b={b} />
              ))}
            </div>
            {v.perRun && (
              <p class="muted">
                Per-run budget {fmtUsd(v.perRun.limit)}: {v.perRun.over.length ? `${plural(v.perRun.over.length, 'run or agent', 'runs or agents')} over it in this range.` : 'none over it in this range.'}
              </p>
            )}
          </>
        )}
        <div class="act-label spend-chart-head">
          <span>Daily spend</span>
          <span class="grow" />
          <button class="btn ghost small" aria-pressed={asTable} onClick={() => props.onUi({ spendTable: !asTable })}>
            <Icon name={asTable ? 'graph' : 'table'} /> {asTable ? 'Show chart' : 'Show table'}
          </button>
        </div>
        {asTable ? <DayTable days={v.days} /> : <DayChart days={v.days} />}
        <div class="spend-grid">
          <div>
            <div class="act-label">By project</div>
            <RowTable rows={v.byProject} label="Project" total={v.total.usd} />
          </div>
          <div>
            <div class="act-label">By model</div>
            <RowTable rows={v.byModel} label="Model" total={v.total.usd} mono />
          </div>
          <div>
            <div class="act-label">By kind</div>
            <RowTable rows={v.byKind} label="Kind" total={v.total.usd} />
          </div>
        </div>
        <div class="act-label">Top workflow runs</div>
        <ItemTable rows={v.topRuns} empty="No workflow run spent anything in this range." onOpen={(r) => (r.runId && props.knownRun(r.runId) ? () => props.onRun(r.runId!) : undefined)} />
        <div class="act-label">Top sessions</div>
        <p class="muted spend-help">A session’s main conversation plus every workflow run and agent it started.</p>
        <ItemTable
          rows={v.topSessions}
          empty="No session spent anything in this range."
          onOpen={(r) => () => props.onSession(r.sessionId)}
          extra={(r) => {
            const show = props.sessionItems?.(r.sessionId);
            return show ? (
              <button type="button" class="icon-btn inline-btn" title="Show this session's workflows, agents and tasks (filtered lists)" aria-label={`Show the workflows, agents and tasks of ${r.label}`} onClick={show}>
                <Icon name="filter" />
              </button>
            ) : null;
          }}
        />
        {v.perRun && v.perRun.over.length > 0 && (
          <>
            <div class="act-label">Over the per-run budget ({fmtUsd(v.perRun.limit)})</div>
            <ItemTable rows={v.perRun.over} empty="" onOpen={(r) => (r.runId && props.knownRun(r.runId) ? () => props.onRun(r.runId!) : undefined)} />
          </>
        )}
        {v.firstDay && <p class="muted spend-help">Data from {dayLabel(v.firstDay, true)} (transcripts older than about 3 months are not read).</p>}
      </div>
    </section>
  );
}

/** Stacked bars (one per day, by kind); the same numbers are in the table view. */
function DayChart({ days }: { days: SpendDay[] }) {
  const max = Math.max(...days.map((d) => d.usd), 0);
  const total = days.reduce((n, d) => n + d.usd, 0);
  const top = days.reduce<SpendDay | undefined>((a, d) => (!a || d.usd > a.usd ? d : a), undefined);
  const summary = `Daily spend over ${plural(days.length, 'day')}: ${fmtUsd(total)} in total${top && top.usd > 0 ? `, highest ${fmtUsd(top.usd)} on ${dayLabel(top.day, true)}` : ''}. Use “Show table” for every day.`;
  const step = days.length <= 7 ? 1 : days.length <= 30 ? 5 : 15;
  return (
    <figure class="spend-chart-wrap">
      <div class="spend-chart" role="img" aria-label={summary}>
        <div class="spend-axis" aria-hidden="true">
          <span>{fmtUsd(max)}</span>
          <span>{fmtUsd(max / 2)}</span>
          <span>$0</span>
        </div>
        <div class="spend-bars">
          {days.map((d) => (
            <div class="spend-col" title={`${dayLabel(d.day, true)}: ${fmtUsd(d.usd)}${d.usd > 0 ? `\n${KINDS.filter((k) => d[k] > 0).map((k) => `${KIND_LABEL[k]}: ${fmtUsd(d[k])}`).join('\n')}` : ''}`}>
              <div class="spend-stack" style={{ height: max > 0 ? `${(d.usd / max) * 100}%` : '0%' }}>
                {KINDS.map((k) => (d[k] > 0 ? <div class={`spend-seg kind-${k}`} style={{ flexGrow: d[k] }} /> : null))}
              </div>
            </div>
          ))}
        </div>
      </div>
      <div class="spend-xlabels" aria-hidden="true">
        {days.map((d, i) => (
          <span>{i % step === 0 || i === days.length - 1 ? dayLabel(d.day) : ''}</span>
        ))}
      </div>
      <figcaption class="spend-legend">
        {KINDS.map((k) => (
          <span>
            <span class={`swatch kind-${k}`} aria-hidden="true" />
            {KIND_LABEL[k]}
          </span>
        ))}
      </figcaption>
    </figure>
  );
}

function DayTable({ days }: { days: SpendDay[] }) {
  return (
    <table class="token-table spend-days">
      <caption class="sr-only">Daily spend by kind</caption>
      <thead>
        <tr>
          <th>Day</th>
          {KINDS.map((k) => (
            <th class="num">{KIND_LABEL[k]}</th>
          ))}
          <th class="num">Total</th>
        </tr>
      </thead>
      <tbody>
        {[...days].reverse().map((d) => (
          <tr title={d.unpricedTokens ? unpricedNote(d.unpricedTokens) : undefined}>
            <td>{dayLabel(d.day, true)}</td>
            {KINDS.map((k) => (
              <td class="num">{d[k] > 0 ? fmtUsd(d[k]) : <span class="muted">–</span>}</td>
            ))}
            <td class="num">
              <strong>{d.usd > 0 ? fmtUsd(d.usd) : '–'}</strong>
              {d.unpricedTokens > 0 ? '+' : ''}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function RowTable({ rows, label, total, mono }: { rows: SpendRow[]; label: string; total: number; mono?: boolean }) {
  if (!rows.length) return <p class="muted">Nothing in this range.</p>;
  return (
    <table class="token-table spend-table">
      <thead>
        <tr>
          <th>{label}</th>
          <th class="num">Tokens</th>
          <th class="num">Est. cost</th>
          <th class="num">Share</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr title={[r.detail, unpricedNote(r.unpricedTokens)].filter(Boolean).join('\n') || undefined}>
            <td class={`ellipsis ${mono ? 'mono' : ''}`}>{r.label}</td>
            <td class="num muted">{fmtTokens(r.tokens)}</td>
            <td class="num">{usdOf(r)}</td>
            <td class="num muted">{total > 0 ? `${Math.round((r.usd / total) * 100)}%` : '–'}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function ItemTable({ rows, empty, onOpen, extra }: { rows: SpendItemRow[]; empty: string; onOpen: (r: SpendItemRow) => (() => void) | undefined; extra?: (r: SpendItemRow) => ComponentChildren }) {
  if (!rows.length) return empty ? <p class="muted">{empty}</p> : null;
  return (
    <table class="token-table spend-table">
      <thead>
        <tr>
          <th>Name</th>
          <th>Project</th>
          <th class="num">Tokens</th>
          <th class="num">Est. cost</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => {
          const open = onOpen(r);
          return (
            <tr title={[r.detail, r.runId ? `Run ${r.runId}` : `Session ${r.sessionId}`, unpricedNote(r.unpricedTokens)].filter(Boolean).join('\n')}>
              <td class="ellipsis">
                {open ? (
                  <button type="button" class="row-link" onClick={open}>
                    {r.label}
                  </button>
                ) : (
                  r.label
                )}
                {extra?.(r)}
              </td>
              <td class="ellipsis muted" title={r.project}>
                {r.projectLabel ?? r.project}
              </td>
              <td class="num muted">{fmtTokens(r.tokens)}</td>
              <td class="num">{usdOf(r)}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
