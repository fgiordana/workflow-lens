import type { RunView } from '../../shared/protocol';
import { fmtDuration, fmtTokens } from '../../shared/format';
import type { UiState } from '../vscode';
import { Icon, RUN_STATUS } from './common';
import { CostBadge } from './Cost';

const isActive = (r: RunView) => r.status === 'running' || r.status === 'stalled';

export function filterRuns(runs: RunView[], ui: UiState) {
  const q = ui.search.trim().toLowerCase();
  return runs.filter(
    (r) =>
      (ui.filter === 'all' || (ui.filter === 'active' ? isActive(r) : !isActive(r))) &&
      (!q || r.name.toLowerCase().includes(q) || r.runId.includes(q) || (r.description ?? '').toLowerCase().includes(q)),
  );
}

export function RunList(props: { runs: RunView[]; ui: UiState; now: number; onUi: (p: Partial<UiState>) => void; onSelect: (id: string) => void }) {
  const { runs, ui, now } = props;
  const shown = filterRuns(runs, ui);
  const counts = { active: runs.filter(isActive).length, finished: runs.filter((r) => !isActive(r)).length, all: runs.length };
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const i = shown.findIndex((r) => r.runId === ui.runId);
    const next = shown[Math.max(0, Math.min(shown.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1)))];
    if (next) props.onSelect(next.runId);
  };
  return (
    <aside class="sidebar">
      <div class="brand">
        <Icon name="type-hierarchy" class="brand-icon" />
        <span>Workflow Lens</span>
      </div>
      <div class="segmented" role="tablist">
        {(['active', 'finished', 'all'] as const).map((f) => (
          <button role="tab" aria-selected={ui.filter === f} class={ui.filter === f ? 'on' : ''} onClick={() => props.onUi({ filter: f })}>
            {f[0].toUpperCase() + f.slice(1)} <span class="count">{counts[f]}</span>
          </button>
        ))}
      </div>
      <label class="search">
        <Icon name="search" />
        <input placeholder="Filter runs" value={ui.search} onInput={(e) => props.onUi({ search: (e.target as HTMLInputElement).value })} />
      </label>
      <div class="run-list" tabIndex={0} onKeyDown={onKey} role="listbox">
        {shown.map((r) => (
          <RunCard run={r} now={now} selected={r.runId === ui.runId} onClick={() => props.onSelect(r.runId)} />
        ))}
        {!shown.length && <div class="muted pad">No runs match.</div>}
      </div>
    </aside>
  );
}

function RunCard({ run: r, now, selected, onClick }: { run: RunView; now: number; selected: boolean; onClick: () => void }) {
  const s = RUN_STATUS[r.status];
  const elapsed = r.startedAt ? fmtDuration((r.endedAt ?? (isActive(r) ? now : r.lastActivity ?? now)) - r.startedAt) : '';
  const total = Math.max(1, r.totals.agentsTotal);
  const seg = (st: string[]) => r.agents.filter((a) => st.includes(a.status)).length / total;
  return (
    <div class={`run-card ${selected ? 'selected' : ''}`} onClick={onClick} role="option" aria-selected={selected}>
      <div class="run-card-top">
        <span class={`dot tone-${s.tone} ${r.status === 'running' ? 'pulse' : ''}`} title={s.label} />
        <span class="run-card-name">{r.name}</span>
        <span class="run-card-time">{elapsed}</span>
      </div>
      <div class="run-card-meta">
        <span>{s.label}</span>
        <span>
          {r.totals.agentsDone}/{r.totals.agentsTotal} agents
        </span>
        <span>{fmtTokens(r.totals.tokens.output)} out</span>
        <CostBadge cost={r.totals.cost} />
      </div>
      <div class="mini-progress" title={`${r.totals.agentsDone}/${r.totals.agentsTotal} agents done`}>
        <span class="seg tone-bg-ok" style={{ width: `${seg(['done', 'cached']) * 100}%` }} />
        <span class="seg tone-bg-run" style={{ width: `${seg(['running']) * 100}%` }} />
        <span class="seg tone-bg-err" style={{ width: `${seg(['failed']) * 100}%` }} />
        <span class="seg tone-bg-muted" style={{ width: `${seg(['stopped']) * 100}%` }} />
      </div>
    </div>
  );
}
