import type { RunView } from '../../shared/protocol';
import { fmtCount, fmtDuration, fmtTokens, isPaused, runLabel } from '../../shared/format';
import { optionId } from '../a11y';
import { useListbox } from '../hooks';
import { inSession, type SessionFilterInfo } from '../sessionFilter';
import type { UiState } from '../vscode';
import { Dot, RUN_LABEL } from './common';
import { CostBadge } from './Cost';
import { SessionFilterChip, SessionFilterEmpty } from './SessionFilter';
import { ListControls } from './Sidebar';

const isActive = (r: RunView) => r.status === 'running' || r.status === 'stalled';
/** The Active filter also lists paused runs (saved progress waiting for Resume) and Pauses in progress. */
const isCurrent = (r: RunView) => isActive(r) || isPaused(r) || !!r.pausing;

export function filterRuns(runs: RunView[], ui: UiState) {
  const q = ui.search.trim().toLowerCase();
  return runs.filter(
    (r) =>
      inSession(ui.sessionFilter, r.sessionId) &&
      (ui.filter === 'all' || (ui.filter === 'active' ? isCurrent(r) : !isCurrent(r))) &&
      (!q || r.name.toLowerCase().includes(q) || r.runId.includes(q) || (r.description ?? '').toLowerCase().includes(q)),
  );
}

export function RunList(props: {
  runs: RunView[];
  ui: UiState;
  now: number;
  onUi: (p: Partial<UiState>) => void;
  onSelect: (id: string) => void;
  /** Ctrl/Cmd+click on a card: compare it with the selected run; `compare` marks the run compared with. */
  onCompare?: (id: string) => void;
  compare?: string;
  /** The session the list is filtered to (ui.sessionFilter), resolved. */
  sessionFilter?: SessionFilterInfo | null;
}) {
  const { ui, now } = props;
  const runs = props.runs.filter((r) => inSession(ui.sessionFilter, r.sessionId));
  const shown = filterRuns(runs, ui);
  const counts = { active: runs.filter(isCurrent).length, finished: runs.filter((r) => !isCurrent(r)).length, all: runs.length };
  const clear = () => props.onUi({ sessionFilter: null });
  const listbox = useListbox({
    prefix: 'run',
    label: 'Workflow runs',
    keys: shown.map((r) => r.runId),
    active: ui.runId,
    onSelect: (i) => props.onSelect(shown[i].runId),
  });
  return (
    <>
      <ListControls ui={ui} counts={counts} placeholder="Filter runs" onUi={props.onUi} />
      <SessionFilterChip f={props.sessionFilter} onClear={clear} />
      {shown.length ? (
        <div class="run-list" {...listbox}>
          {shown.map((r) => (
            <RunCard
              key={r.runId}
              run={r}
              now={now}
              selected={r.runId === ui.runId}
              onClick={(e) => (props.onCompare && (e.ctrlKey || e.metaKey) && r.runId !== ui.runId ? props.onCompare(r.runId) : props.onSelect(r.runId))}
              tag={props.compare === undefined ? undefined : r.runId === ui.runId ? 'A' : props.compare === r.runId ? 'B' : undefined}
              hint={!!props.onCompare && r.runId !== ui.runId}
            />
          ))}
        </div>
      ) : (
        <div class="run-list">
          {props.sessionFilter && !runs.length ? (
            <SessionFilterEmpty f={props.sessionFilter} what="runs" onClear={clear} />
          ) : (
            <div class="muted pad">{runs.length ? 'No runs match.' : 'No workflow runs yet.'}</div>
          )}
        </div>
      )}
    </>
  );
}

function RunCard({ run: r, now, selected, onClick, tag, hint }: { run: RunView; now: number; selected: boolean; onClick: (e: MouseEvent) => void; tag?: 'A' | 'B'; hint?: boolean }) {
  const s = RUN_LABEL[runLabel(r)];
  const elapsed = r.startedAt ? fmtDuration((r.endedAt ?? (isActive(r) ? now : r.lastActivity ?? now)) - r.startedAt) : '';
  const total = Math.max(1, r.totals.agentsTotal);
  const seg = (st: string[]) => r.agents.filter((a) => st.includes(a.status)).length / total;
  return (
    <div
      id={optionId('run', r.runId)}
      class={`run-card ${selected ? 'selected' : ''} ${tag === 'B' ? 'compare-partner' : ''}`}
      onClick={onClick}
      role="option"
      aria-selected={selected}
      title={hint && !tag ? 'Ctrl/Cmd+click to compare with the selected run' : undefined}
    >
      <div class="run-card-top">
        <Dot class={`tone-${s.tone} ${r.status === 'running' ? 'pulse' : ''}`} title={s.label} decorative />
        <span class="run-card-name">{r.name}</span>
        {tag && (
          <span class="chip compare-chip" title={tag === 'A' ? 'Compared: A' : 'Compared: B'}>
            {tag}
          </span>
        )}
        <span class="run-card-time">{elapsed}</span>
      </div>
      <div class="run-card-meta">
        <span>{s.label}</span>
        <span>
          {fmtCount(r.totals.agentsDone)}/{fmtCount(r.totals.agentsTotal)} {r.totals.agentsTotal === 1 ? 'agent' : 'agents'}
        </span>
        <span>{fmtTokens(r.totals.tokens.output)} out</span>
        <CostBadge cost={r.totals.cost} />
      </div>
      <div class="mini-progress" title={`${fmtCount(r.totals.agentsDone)}/${fmtCount(r.totals.agentsTotal)} ${r.totals.agentsTotal === 1 ? 'agent' : 'agents'} done`} aria-hidden="true">
        <span class="seg tone-bg-ok" style={{ width: `${seg(['done', 'cached']) * 100}%` }} />
        <span class="seg tone-bg-run" style={{ width: `${seg(['running']) * 100}%` }} />
        <span class="seg tone-bg-err" style={{ width: `${seg(['failed']) * 100}%` }} />
        <span class="seg tone-bg-muted" style={{ width: `${seg(['stopped']) * 100}%` }} />
      </div>
    </div>
  );
}
