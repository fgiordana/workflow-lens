import type { AgentRef, SessionView, StandaloneAgentView } from '../../shared/protocol';
import { fmtDuration, fmtTokens } from '../../shared/format';
import type { UiState } from '../vscode';
import { AGENT_STATUS } from './common';
import { CostBadge } from './Cost';
import { ListControls, SessionHead, bySession } from './Sidebar';

const isRunning = (a: StandaloneAgentView): boolean => a.status === 'running' || (a.children ?? []).some((c) => isRunning(c as StandaloneAgentView));
export const sameAgent = (a: StandaloneAgentView, r?: AgentRef | null) => !!r && r.scope === 'session' && r.sessionId === a.sessionId && r.agentId === a.agentId;

const flatten = (list: StandaloneAgentView[], depth = 0): Array<{ agent: StandaloneAgentView; depth: number }> =>
  list.flatMap((agent) => [{ agent, depth }, ...flatten((agent.children ?? []) as StandaloneAgentView[], depth + 1)]);

export function filterAgents(agents: StandaloneAgentView[], ui: UiState) {
  const q = ui.search.trim().toLowerCase();
  const match = (a: StandaloneAgentView): boolean =>
    !q || a.label.toLowerCase().includes(q) || a.agentType.toLowerCase().includes(q) || a.agentId.includes(q) || ((a.children ?? []) as StandaloneAgentView[]).some(match);
  return agents.filter((a) => (ui.filter === 'all' || (ui.filter === 'active' ? isRunning(a) : !isRunning(a))) && match(a));
}

export function AgentList(props: {
  agents: StandaloneAgentView[];
  sessions: SessionView[];
  ui: UiState;
  now: number;
  onUi: (p: Partial<UiState>) => void;
  onSelect: (ref: AgentRef) => void;
}) {
  const { agents, ui, now } = props;
  const shown = filterAgents(agents, ui);
  const running = agents.filter(isRunning).length;
  const counts = { active: running, finished: agents.length - running, all: agents.length };
  const select = (a: StandaloneAgentView) => props.onSelect({ scope: 'session', sessionId: a.sessionId, agentId: a.agentId });
  const flat = flatten(shown);
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const i = flat.findIndex((x) => sameAgent(x.agent, ui.agentRef));
    const next = flat[Math.max(0, Math.min(flat.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1)))];
    if (next) select(next.agent);
  };
  const cards = (list: StandaloneAgentView[]) =>
    flatten(list).map(({ agent, depth }) => <AgentCard agent={agent} depth={depth} now={now} selected={sameAgent(agent, ui.agentRef)} onClick={() => select(agent)} />);
  const groups = bySession(shown, props.sessions);
  return (
    <>
      <ListControls ui={ui} counts={counts} placeholder="Filter agents" onUi={props.onUi} />
      <div class="run-list" tabIndex={0} onKeyDown={onKey} role="listbox">
        {groups
          ? groups.map((g) => (
              <>
                <SessionHead session={g.session} sessionId={g.sessionId} />
                {cards(g.items)}
              </>
            ))
          : cards(shown)}
        {!shown.length && <div class="muted pad">{agents.length ? 'No agents match.' : 'No agents outside workflows yet.'}</div>}
      </div>
    </>
  );
}

function AgentCard({ agent: a, depth, now, selected, onClick }: { agent: StandaloneAgentView; depth: number; now: number; selected: boolean; onClick: () => void }) {
  const s = AGENT_STATUS[a.status];
  const end = a.endedAt ?? (a.status === 'running' ? now : a.lastActivity);
  const elapsed = a.startedAt && end ? fmtDuration(end - a.startedAt) : '';
  return (
    <div
      class={`run-card ${selected ? 'selected' : ''} ${depth ? 'nested' : ''}`}
      style={depth ? { marginLeft: `${Math.min(depth, 4) * 14}px` } : undefined}
      onClick={onClick}
      role="option"
      aria-selected={selected}
      title={`${a.label}\n${a.agentType}${a.background ? ' · background' : ''}${a.lastAction ? `\nLast: ${a.lastAction}` : ''}`}
    >
      <div class="run-card-top">
        <span class={`dot tone-${s.tone} ${a.status === 'running' ? 'pulse' : ''}`} title={s.label} />
        <span class="run-card-name">{a.label}</span>
        <span class="run-card-time">{elapsed}</span>
      </div>
      <div class="run-card-meta">
        <span class="ellipsis">{a.agentType}</span>
        {a.background && <span>background</span>}
        <span>{s.label}</span>
        {a.toolCalls > 0 && <span>{a.toolCalls} tools</span>}
        {!a.toolCalls && a.tokens.output > 0 && <span>{fmtTokens(a.tokens.output)} out</span>}
        <CostBadge cost={a.cost} />
      </div>
    </div>
  );
}
