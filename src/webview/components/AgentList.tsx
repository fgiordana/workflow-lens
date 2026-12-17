import type { AgentRef, SessionView, StandaloneAgentView } from '../../shared/protocol';
import { fmtDuration, fmtTokens, plural } from '../../shared/format';
import { optionId } from '../a11y';
import { useListbox } from '../hooks';
import { inSession, type SessionFilterInfo } from '../sessionFilter';
import type { UiState } from '../vscode';
import { AGENT_STATUS, Dot } from './common';
import { CostBadge } from './Cost';
import { SessionFilterChip, SessionFilterEmpty } from './SessionFilter';
import { ListControls, ListGroup, SessionHead, bySession } from './Sidebar';
import { SkillChips } from './Skills';

const isRunning = (a: StandaloneAgentView): boolean => a.status === 'running' || (a.children ?? []).some((c) => isRunning(c as StandaloneAgentView));
export const sameAgent = (a: StandaloneAgentView, r?: AgentRef | null) => !!r && r.scope === 'session' && r.sessionId === a.sessionId && r.agentId === a.agentId;
const agentKey = (a: { sessionId: string; agentId: string }) => `${a.sessionId}/${a.agentId}`;

const flatten = (list: StandaloneAgentView[], depth = 0): Array<{ agent: StandaloneAgentView; depth: number }> =>
  list.flatMap((agent) => [{ agent, depth }, ...flatten((agent.children ?? []) as StandaloneAgentView[], depth + 1)]);

export function filterAgents(agents: StandaloneAgentView[], ui: UiState) {
  const q = ui.search.trim().toLowerCase();
  const match = (a: StandaloneAgentView): boolean =>
    !q || a.label.toLowerCase().includes(q) || a.agentType.toLowerCase().includes(q) || a.agentId.includes(q) || ((a.children ?? []) as StandaloneAgentView[]).some(match);
  return agents.filter((a) => inSession(ui.sessionFilter, a.sessionId) && (ui.filter === 'all' || (ui.filter === 'active' ? isRunning(a) : !isRunning(a))) && match(a));
}

export function AgentList(props: {
  agents: StandaloneAgentView[];
  sessions: SessionView[];
  ui: UiState;
  now: number;
  onUi: (p: Partial<UiState>) => void;
  onSelect: (ref: AgentRef) => void;
  /** The session the list is filtered to (ui.sessionFilter), resolved. */
  sessionFilter?: SessionFilterInfo | null;
}) {
  const { ui, now } = props;
  const agents = props.agents.filter((a) => inSession(ui.sessionFilter, a.sessionId));
  const shown = filterAgents(agents, ui);
  const clear = () => props.onUi({ sessionFilter: null });
  const running = agents.filter(isRunning).length;
  const counts = { active: running, finished: agents.length - running, all: agents.length };
  const select = (a: StandaloneAgentView) => props.onSelect({ scope: 'session', sessionId: a.sessionId, agentId: a.agentId });
  const groups = bySession(shown, props.sessions);
  // Keyboard order is the visual order: session groups, then each agent followed by its children.
  const flat = groups ? groups.flatMap((g) => flatten(g.items)) : flatten(shown);
  const active = ui.agentRef?.scope === 'session' ? agentKey(ui.agentRef) : undefined;
  const listbox = useListbox({ prefix: 'agent', label: 'Agents', keys: flat.map((x) => agentKey(x.agent)), active, onSelect: (i) => select(flat[i].agent) });
  const cards = (list: StandaloneAgentView[]) =>
    flatten(list).map(({ agent, depth }) => (
      <AgentCard key={agentKey(agent)} agent={agent} depth={depth} now={now} selected={sameAgent(agent, ui.agentRef)} onClick={() => select(agent)} />
    ));
  return (
    <>
      <ListControls ui={ui} counts={counts} placeholder="Filter agents" onUi={props.onUi} />
      <SessionFilterChip f={props.sessionFilter} onClear={clear} />
      {shown.length ? (
        <div class="run-list" {...listbox}>
          {groups
            ? groups.map((g) => (
                <ListGroup key={g.sessionId} id={optionId('agent-group', g.sessionId)} head={(id) => <SessionHead id={id} session={g.session} sessionId={g.sessionId} />}>
                  {cards(g.items)}
                </ListGroup>
              ))
            : cards(shown)}
        </div>
      ) : (
        <div class="run-list">
          {props.sessionFilter && !agents.length ? (
            <SessionFilterEmpty f={props.sessionFilter} what="agents" onClear={clear} />
          ) : (
            <div class="muted pad">{agents.length ? 'No agents match.' : 'No agents outside workflows yet.'}</div>
          )}
        </div>
      )}
    </>
  );
}

function AgentCard({ agent: a, depth, now, selected, onClick }: { agent: StandaloneAgentView; depth: number; now: number; selected: boolean; onClick: () => void }) {
  const s = AGENT_STATUS[a.status];
  const end = a.endedAt ?? (a.status === 'running' ? now : a.lastActivity);
  const elapsed = a.startedAt && end ? fmtDuration(end - a.startedAt) : '';
  return (
    <div
      id={optionId('agent', agentKey(a))}
      class={`run-card ${selected ? 'selected' : ''} ${depth ? 'nested' : ''}`}
      style={depth ? { marginLeft: `${Math.min(depth, 4) * 14}px` } : undefined}
      onClick={onClick}
      role="option"
      aria-selected={selected}
      title={`${a.label}\n${a.agentType}${a.background ? ' · background' : ''}${a.lastAction ? `\nLast: ${a.lastAction}` : ''}`}
    >
      <div class="run-card-top">
        <Dot class={`tone-${s.tone} ${a.status === 'running' ? 'pulse' : ''}`} title={s.label} decorative />
        <span class="run-card-name">{a.label}</span>
        <span class="run-card-time">{elapsed}</span>
      </div>
      <div class="run-card-meta">
        <span class="ellipsis">{a.agentType}</span>
        {a.background && <span>background</span>}
        <span>{s.label}</span>
        {a.toolCalls > 0 && <span>{plural(a.toolCalls, 'tool')}</span>}
        {!a.toolCalls && a.tokens.output > 0 && <span>{fmtTokens(a.tokens.output)} out</span>}
        <CostBadge cost={a.cost} />
        <SkillChips uses={a.skills} max={2} />
      </div>
    </div>
  );
}
