import type { AgentRef, BackgroundTaskView, RunView, StandaloneAgentView, TaskRef } from '../../shared/protocol';
import type { LiveSessionView, SessionState, SessionsView } from '../../shared/sessions';
import { STATE_LABEL, resumeCommand, waitText } from '../../shared/sessions';
import { fmtAgo, fmtCost, fmtCount, fmtDuration, fmtTokens, runLabel } from '../../shared/format';
import { optionId } from '../a11y';
import { useListbox } from '../hooks';
import { post, type UiState } from '../vscode';
import { AGENT_STATUS, Dot, Empty, Icon, RUN_LABEL, Stat, TaskPill } from './common';
import { useShowCost } from './Cost';
import { PrChips } from './PrChips';
import type { FilteredSection } from '../sessionFilter';
import { WorktreeActions } from './WorktreeActions';

/** A session's pull requests (from the tracked history), for its chips. */
type PrsOf = (sessionId: string) => string[] | undefined;

const STATE_TONE: Record<SessionState, string> = { waiting: 'warn', busy: 'run', shell: 'run', idle: 'ok', unknown: 'muted', closed: 'muted' };
const STATE_ICON: Record<SessionState, string> = {
  waiting: 'bell-dot',
  busy: 'loading~spin',
  shell: 'terminal',
  idle: 'circle-filled',
  unknown: 'circle-outline',
  closed: 'circle-slash',
};
const COST_HELP = 'Estimate at Anthropic API list prices (the pricing table, with workflowLens.pricing overrides): the main conversation plus its workflows and agents. Not your plan or invoice.';
const CONTEXT_HELP =
  'Prompt size of the latest main-conversation response (input + cache read + cache write) against the model’s context window. The window is an estimate from the model id (a [1m] suffix means 1M).';

const stateText = (s: LiveSessionView) => (s.state === 'waiting' && s.waiting ? `Waiting for ${waitText(s.waiting)}` : STATE_LABEL[s.state]);
const sinceOf = (s: LiveSessionView) => s.waiting?.since ?? s.stateSince ?? s.lastActivity;
const usd = (c?: { usd: number; unpricedTokens: number }) => (c ? fmtCost(c) : '…');
const contextPct = (s: LiveSessionView) => (s.contextTokens && s.contextWindow ? Math.min(100, Math.round((s.contextTokens / s.contextWindow) * 100)) : undefined);

export function filterLiveSessions(list: LiveSessionView[], q: string): LiveSessionView[] {
  const t = q.trim().toLowerCase();
  if (!t) return list;
  return list.filter(
    (s) =>
      s.title.toLowerCase().includes(t) ||
      s.projectLabel.toLowerCase().includes(t) ||
      (s.cwd ?? '').toLowerCase().includes(t) ||
      s.sessionId.startsWith(t) ||
      stateText(s).toLowerCase().includes(t),
  );
}

/** Finds the selected session among the open and closed ones. */
export const findLiveSession = (v: SessionsView | null, id?: string | null) => (id && v ? (v.live.find((s) => s.sessionId === id) ?? v.closed?.find((s) => s.sessionId === id)) : undefined);

// ---------------------------------------------------------------- sidebar list

const GROUPS: Array<{ id: string; label: string; match: (s: LiveSessionView) => boolean }> = [
  { id: 'waiting', label: 'Waiting for you', match: (s) => s.state === 'waiting' },
  { id: 'busy', label: 'Busy', match: (s) => s.state === 'busy' || s.state === 'shell' },
  { id: 'open', label: 'Idle', match: (s) => s.state === 'idle' || s.state === 'unknown' },
];

export function LiveSessionList(props: { view: SessionsView | null; ui: UiState; now: number; onUi: (p: Partial<UiState>) => void; onSelect: (id: string) => void; prsOf?: PrsOf; onWorktree?: (id: string) => void }) {
  const { view, ui, now } = props;
  const live = view ? filterLiveSessions(view.live, ui.search) : [];
  const groups = GROUPS.map((g) => ({ ...g, list: live.filter(g.match) })).filter((g) => g.list.length);
  const ordered = groups.flatMap((g) => g.list);
  const closed = view?.closed ? filterLiveSessions(view.closed, ui.search) : null;
  const listbox = useListbox({
    prefix: 'lsess',
    label: 'Open sessions',
    keys: ordered.map((s) => s.sessionId),
    active: ordered.some((s) => s.sessionId === ui.liveSession) ? (ui.liveSession ?? undefined) : undefined,
    onSelect: (i) => props.onSelect(ordered[i].sessionId),
  });
  const closedBox = useListbox({
    prefix: 'csess',
    label: 'Recently closed sessions',
    keys: closed?.map((s) => s.sessionId) ?? [],
    active: closed?.some((s) => s.sessionId === ui.liveSession) ? (ui.liveSession ?? undefined) : undefined,
    onSelect: (i) => closed && props.onSelect(closed[i].sessionId),
  });
  return (
    <>
      <label class="search">
        <Icon name="search" />
        <input
          placeholder="Filter sessions"
          aria-label="Filter sessions by title, project, folder or status"
          value={ui.search}
          onInput={(e) => props.onUi({ search: (e.target as HTMLInputElement).value })}
        />
      </label>
      <div class="run-list">
        {!view ? (
          <div class="muted pad">
            <Icon name="loading~spin" /> Looking for sessions…
          </div>
        ) : ordered.length ? (
          <div {...listbox} class="lsess-box">
            {groups.map((g) => (
              <div key={g.id} role="group" aria-labelledby={`lsess-group-${g.id}`}>
                <div class="group-head" id={`lsess-group-${g.id}`} role="presentation">
                  <span class="ellipsis">{g.label}</span>
                  <span class="grow" />
                  <span class="count-plain">{fmtCount(g.list.length)}</span>
                </div>
                {g.list.map((s) => (
                  <LiveCard key={s.sessionId} s={s} prefix="lsess" now={now} selected={s.sessionId === ui.liveSession} onClick={() => props.onSelect(s.sessionId)} prs={props.prsOf?.(s.sessionId)} onWorktree={props.onWorktree} />
                ))}
              </div>
            ))}
          </div>
        ) : (
          <div class="muted pad">{view.live.length ? 'No open session matches.' : 'No Claude Code session is open.'}</div>
        )}
        <button class="group-head closed-toggle" aria-expanded={!!ui.closedOpen} aria-controls="csess-list" onClick={() => props.onUi({ closedOpen: !ui.closedOpen })}>
          <Icon name={ui.closedOpen ? 'chevron-down' : 'chevron-right'} />
          <span class="ellipsis">Recently closed</span>
          <span class="grow" />
          {closed && <span class="count-plain">{fmtCount(closed.length)}</span>}
        </button>
        {ui.closedOpen && (
          <div id="csess-list">
            {!closed ? (
              <div class="muted pad">
                <Icon name="loading~spin" /> Reading…
              </div>
            ) : closed.length ? (
              <div {...closedBox} class="lsess-box">
                {closed.map((s) => (
                  <LiveCard key={s.sessionId} s={s} prefix="csess" now={now} selected={s.sessionId === ui.liveSession} onClick={() => props.onSelect(s.sessionId)} prs={props.prsOf?.(s.sessionId)} />
                ))}
              </div>
            ) : (
              <div class="muted pad">{view?.closed?.length ? 'No closed session matches.' : 'No session closed in the last 7 days.'}</div>
            )}
          </div>
        )}
      </div>
    </>
  );
}

function LiveCard({ s, prefix, now, selected, onClick, prs, onWorktree }: { s: LiveSessionView; prefix: string; now: number; selected: boolean; onClick: () => void; prs?: string[]; onWorktree?: (id: string) => void }) {
  const showCost = useShowCost();
  const since = sinceOf(s);
  return (
    <div
      id={optionId(prefix, s.sessionId)}
      class={`run-card ${selected ? 'selected' : ''} ${s.state === 'waiting' ? 'lsess-waiting' : ''}`}
      role="option"
      aria-selected={selected}
      onClick={onClick}
      title={`${s.title}\n${s.cwd ?? s.project}\n${stateText(s)}${s.waiting?.detail ? `: ${s.waiting.detail}` : ''}`}
    >
      <div class="run-card-top">
        <Dot class={`tone-${STATE_TONE[s.state]} ${s.state === 'waiting' || s.state === 'busy' ? 'pulse' : ''}`} title={stateText(s)} decorative />
        <span class="run-card-name">{s.title}</span>
        <span class="run-card-time">{since ? fmtAgo(now - since) : ''}</span>
      </div>
      <div class="run-card-meta">
        <span class="ellipsis">{s.projectLabel}</span>
        <span class={`ellipsis ${s.state === 'waiting' ? 'tone-warn' : ''}`}>{s.state === 'closed' ? 'closed' : s.waiting ? waitText(s.waiting) : STATE_LABEL[s.state].toLowerCase()}</span>
        {showCost && s.cost && s.cost.usd > 0 && <span class="cost">{fmtCost(s.cost)}</span>}
        <PrChips urls={prs} max={2} label="Pull requests of the session" />
        <WorktreeChip s={s} onWorktree={onWorktree} short />
      </div>
    </div>
  );
}

/** The linked worktree an open session works in (not shown for the main checkout); a click shows its row in the Worktrees tab. */
export function WorktreeChip({ s, onWorktree, short }: { s: LiveSessionView; onWorktree?: (id: string) => void; short?: boolean }) {
  const w = s.worktree;
  if (!w) return null;
  const text = `${w.name}${w.branch ? ` · ${w.branch}` : w.head ? ` · ${w.head.slice(0, 8)}` : ''}`;
  const title = `Working in the worktree ${w.path}${w.branch ? ` (branch ${w.branch})` : w.head ? ` (detached at ${w.head})` : ''}`;
  if (!w.id || !onWorktree)
    return (
      <span class="chip wt-chip" title={title}>
        <Icon name="worktree" /> {short ? w.name : text}
      </span>
    );
  return (
    <button
      type="button"
      class="chip chip-link wt-chip"
      title={`${title}. Show it in the Worktrees tab.`}
      onClick={(e) => {
        e.stopPropagation();
        onWorktree(w.id!);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') e.stopPropagation();
      }}
    >
      <Icon name="worktree" /> {short ? w.name : text}
    </button>
  );
}

// ---------------------------------------------------------------- overview

export function LiveSessionsOverview(props: {
  view: SessionsView | null;
  now: number;
  ui: UiState;
  onUi: (p: Partial<UiState>) => void;
  onSelect: (id: string) => void;
  /** The selected session is neither open nor closed in the last 7 days. */
  missing?: boolean;
  prsOf?: PrsOf;
  onWorktree?: (id: string) => void;
}) {
  const { view, now } = props;
  const showCost = useShowCost();
  if (!view) return <Empty icon="loading~spin" title="Looking for Claude Code sessions…" />;
  const count = (st: SessionState[]) => view.live.filter((s) => st.includes(s.state)).length;
  const openCost = view.live.reduce((n, s) => n + (s.cost?.usd ?? 0), 0);
  return (
    <section class="run">
      <header class="run-header">
        <div class="run-title-row">
          <h1>Sessions</h1>
        </div>
        <p class="run-desc">
          Claude Code sessions of every project: open ones (a Claude Code process has them) and those closed in the last 7 days. A session is “waiting for you” when it needs a
          permission decision, an answer or a plan approval.
          {view.scope === 'workspace' && ' Alerts are limited to this workspace (workflowLens.alerts.scope).'}
        </p>
        {props.missing && (
          <div class="banner">
            <Icon name="info" />
            <span>That session is not open and did not close in the last 7 days, so it is not listed here.</span>
          </div>
        )}
        <div class="stats">
          <Stat label="Open" value={fmtCount(view.live.length)} />
          <Stat label="Waiting for you" value={fmtCount(count(['waiting']))} title="Blocked on a permission prompt, a question or a plan approval" />
          <Stat label="Busy" value={fmtCount(count(['busy', 'shell']))} />
          <Stat label="Idle" value={fmtCount(count(['idle', 'unknown']))} />
          {view.closed && <Stat label="Closed (7 days)" value={fmtCount(view.closed.length)} />}
          {showCost && <Stat label="Open sessions’ cost" value={view.costLoading && !openCost ? '…' : fmtCost({ usd: openCost, unpricedTokens: 0 })} sub={view.costLoading ? 'reading' : undefined} title={COST_HELP} />}
        </div>
      </header>
      <div class="tab-body def-body">
        {view.live.length ? (
          <SessionTable list={view.live} now={now} onSelect={props.onSelect} label="Open sessions" prsOf={props.prsOf} onWorktree={props.onWorktree} />
        ) : (
          <Empty icon="comment-discussion" title="No Claude Code session is open">
            Sessions appear here while Claude Code runs them, in any project.
          </Empty>
        )}
        <button class="act-label closed-toggle" aria-expanded={!!props.ui.closedOpen} onClick={() => props.onUi({ closedOpen: !props.ui.closedOpen })}>
          <Icon name={props.ui.closedOpen ? 'chevron-down' : 'chevron-right'} /> Recently closed{view.closed ? ` (${fmtCount(view.closed.length)})` : ''}
        </button>
        {props.ui.closedOpen &&
          (!view.closed ? (
            <p class="muted">Reading…</p>
          ) : view.closed.length ? (
            <SessionTable list={view.closed} now={now} onSelect={props.onSelect} label="Recently closed sessions" prsOf={props.prsOf} />
          ) : (
            <p class="muted">No session closed in the last 7 days.</p>
          ))}
      </div>
    </section>
  );
}

function SessionTable({ list, now, onSelect, label, prsOf, onWorktree }: { list: LiveSessionView[]; now: number; onSelect: (id: string) => void; label: string; prsOf?: PrsOf; onWorktree?: (id: string) => void }) {
  const showCost = useShowCost();
  return (
    <table class="token-table lsess-table" aria-label={label}>
      <thead>
        <tr>
          <th>Session</th>
          <th>Project</th>
          <th>Status</th>
          <th class="num">Since</th>
          <th>Model</th>
          <th class="num">Context</th>
          {showCost && <th class="num">Est. cost</th>}
        </tr>
      </thead>
      <tbody>
        {list.map((s) => {
          const since = sinceOf(s);
          const pct = contextPct(s);
          return (
            <tr key={s.sessionId} onClick={() => onSelect(s.sessionId)} title={`${s.sessionId}\n${s.cwd ?? s.project}`}>
              <td class="ellipsis">
                <button
                  type="button"
                  class="row-link"
                  onClick={(e) => {
                    e.stopPropagation();
                    onSelect(s.sessionId);
                  }}
                >
                  {s.title}
                </button>
                <PrChips urls={prsOf?.(s.sessionId)} max={3} label="Pull requests of the session" />
              </td>
              <td class="ellipsis" title={s.cwd}>
                {s.projectLabel} <WorktreeChip s={s} onWorktree={onWorktree} />
              </td>
              <td class={`ellipsis tone-${STATE_TONE[s.state]}`}>
                <Icon name={STATE_ICON[s.state]} /> {stateText(s)}
              </td>
              <td class="num muted">{since ? fmtAgo(now - since) : ''}</td>
              <td class="ellipsis mono">{s.model ?? ''}</td>
              <td class="num" title={CONTEXT_HELP}>
                {s.contextTokens ? `${fmtTokens(s.contextTokens)}${pct !== undefined ? ` · ${pct}%` : ''}` : <span class="muted">–</span>}
              </td>
              {showCost && (
                <td class="num" title={COST_HELP}>
                  {usd(s.cost)}
                </td>
              )}
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

// ---------------------------------------------------------------- detail

export function LiveSessionPanel(props: {
  session: LiveSessionView;
  now: number;
  costLoading: boolean;
  runs: RunView[];
  agents: StandaloneAgentView[];
  tasks: BackgroundTaskView[];
  onBack: () => void;
  onRun: (runId: string) => void;
  onAgent: (ref: AgentRef) => void;
  onTask: (ref: TaskRef) => void;
  /** Its pull requests (tracked history), and showing its workflows, agents or tasks as a filtered list. */
  prs?: string[];
  onShow?: (section: FilteredSection) => void;
  /** Show the worktree it works in (its row in the Worktrees tab). */
  onWorktree?: (id: string) => void;
}) {
  const { session: s, now } = props;
  const showCost = useShowCost();
  const since = sinceOf(s);
  const pct = contextPct(s);
  const act = (action: 'openTranscript' | 'copyResume' | 'resume' | 'openInClaude') => post({ type: 'sessionAction', action, sessionId: s.sessionId });
  const runs = props.runs.filter((r) => r.sessionId === s.sessionId);
  const agents = props.agents.filter((a) => a.sessionId === s.sessionId);
  const tasks = props.tasks.filter((t) => t.sessionId === s.sessionId);
  const w = s.waiting;
  return (
    <section class="run">
      <header class="run-header">
        <div class="run-title-row">
          <span class={`pill tone-${STATE_TONE[s.state]}`}>
            <Icon name={STATE_ICON[s.state]} />
            {s.state === 'waiting' ? 'Waiting for you' : STATE_LABEL[s.state]}
          </span>
          <h1>{s.title}</h1>
          {s.kind && s.kind !== 'interactive' && <span class="chip">{s.kind}</span>}
          {s.entrypoint && <span class="chip">{s.entrypoint}</span>}
        </div>
        <p class="run-desc mono" title={s.cwd}>
          {s.cwd ?? s.project}
        </p>
        <div class="run-ids">
          <button class="link mono" title="Copy the session id" onClick={() => post({ type: 'copy', text: s.sessionId })}>
            <Icon name="copy" /> {s.sessionId.slice(0, 8)}
          </button>
          <button class="link" onClick={() => act('openTranscript')}>
            <Icon name="go-to-file" /> Transcript
          </button>
          <button class="link" onClick={props.onBack}>
            <Icon name="list-flat" /> All sessions
          </button>
          <WorktreeChip s={s} onWorktree={props.onWorktree} />
          {s.live && <WorktreeActions id={s.worktree?.id} compact />}
          {!!props.prs?.length && (
            <span class="run-prs">
              <span class="muted">pull requests</span> <PrChips urls={props.prs} max={8} label="Pull requests of the session" />
            </span>
          )}
        </div>
        {w && (
          <div class="banner tone-warn" role="status">
            <Icon name="bell-dot" />
            <span>
              Waiting for {waitText(w)}
              {w.detail ? `: ${w.detail}` : ''} — for {fmtDuration(now - w.since)}.
              {w.inferred && <span class="muted"> (Inferred from the transcript: a tool call has no result yet while Claude Code reports the session idle.)</span>}
            </span>
          </div>
        )}
        <div class="stats">
          <Stat label={s.live ? 'Status since' : 'Last activity'} value={since ? fmtAgo(now - since) : '–'} sub={s.live ? stateText(s).toLowerCase() : undefined} />
          <Stat label="Model" value={s.model ? s.model.replace(/^claude-/, '') : '–'} title={s.requestedModel ? `Requested: ${s.requestedModel}` : undefined} />
          <Stat label="Context" value={s.contextTokens ? fmtTokens(s.contextTokens) : '–'} sub={pct !== undefined ? `${pct}% of ${fmtTokens(s.contextWindow!)}` : undefined} title={CONTEXT_HELP} />
          <Stat
            label="Last compaction"
            value={s.lastCompactAt ? fmtAgo(now - s.lastCompactAt) : s.compactKnown ? 'never' : '–'}
            title={s.lastCompactAt || s.compactKnown ? undefined : 'Not seen in the part of the transcript read so far'}
          />
          {showCost && <Stat label="Est. cost" value={s.cost ? fmtCost(s.cost) : props.costLoading ? '…' : '–'} sub={props.costLoading ? 'reading' : undefined} title={COST_HELP} />}
        </div>
        {pct !== undefined && (
          <div class="ctx-meter" role="meter" aria-label="Context used" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct} aria-valuetext={`${pct}% of the context window`}>
            <div class={`ctx-fill ${pct >= 90 ? 'tone-bg-err' : pct >= 70 ? 'tone-bg-warn' : ''}`} style={{ width: `${pct}%` }} />
          </div>
        )}
        <div class="actions">
          {s.canOpenInClaude && (
            <button class="btn primary" onClick={() => act('openInClaude')} title="Open this session's chat in the Claude Code extension">
              <Icon name="comment-discussion" /> Open in Claude Code
            </button>
          )}
          <button class="btn" onClick={() => act('openTranscript')}>
            <Icon name="go-to-file" /> Open transcript
          </button>
          <button class="btn ghost" onClick={() => act('copyResume')} title={`Copy: ${resumeCommand(s.sessionId)}`}>
            <Icon name="copy" /> <span class="btn-label">Copy resume command</span>
          </button>
          {s.live ? (
            <span class="muted lsess-note">Open in process {s.pid ?? '?'}: switch to its window or terminal (resuming is for closed sessions).</span>
          ) : (
            <button class="btn ghost" onClick={() => act('resume')} title={`Asks first, then runs ${resumeCommand(s.sessionId)} in a new terminal in the session's folder`}>
              <Icon name="terminal" /> <span class="btn-label">Resume in terminal…</span>
            </button>
          )}
        </div>
      </header>
      <div class="tab-body def-body">
        <div class="act-label">Details</div>
        <dl class="facts">
          <dt>Session</dt>
          <dd class="mono">{s.sessionId}</dd>
          <dt>Project</dt>
          <dd class="mono">{s.project}</dd>
          {s.cwd && (
            <>
              <dt>Working folder</dt>
              <dd class="mono">{s.cwd}</dd>
            </>
          )}
          {s.startedAt && (
            <>
              <dt>Started</dt>
              <dd>
                {new Date(s.startedAt).toLocaleString()} ({fmtAgo(now - s.startedAt)})
              </dd>
            </>
          )}
          {s.lastActivity && (
            <>
              <dt>Last activity</dt>
              <dd>{fmtAgo(now - s.lastActivity)}</dd>
            </>
          )}
          {s.requestedModel && s.requestedModel !== s.model && (
            <>
              <dt>Requested model</dt>
              <dd class="mono">{s.requestedModel}</dd>
            </>
          )}
          <dt>Permission mode</dt>
          <dd>{s.permissionMode ?? <span class="muted">not recorded</span>}</dd>
          <dt>Effort</dt>
          <dd>{s.effort ?? <span class="muted">not recorded</span>}</dd>
          {s.version && (
            <>
              <dt>Claude Code</dt>
              <dd>
                {s.version}
                {s.entrypoint ? ` · ${s.entrypoint}` : ''}
              </dd>
            </>
          )}
          {s.live && s.pid && (
            <>
              <dt>Process</dt>
              <dd class="mono">
                {s.pid}
                {s.rawStatus ? ` · status “${s.rawStatus}”` : ''}
              </dd>
            </>
          )}
        </dl>
        <div class="act-label">Workflows, agents and tasks</div>
        {props.onShow && (runs.length || agents.length || tasks.length) ? (
          <div class="run-ids session-show">
            {(
              [
                ['runs', 'workflows', runs.length, 'type-hierarchy'],
                ['agents', 'agents', agents.length, 'organization'],
                ['tasks', 'tasks', tasks.length, 'terminal'],
              ] as const
            ).map(([sec, word, n, icon]) =>
              n ? (
                <button key={sec} class="link" title={`Show the ${word} list filtered to this session`} onClick={() => props.onShow!(sec)}>
                  <Icon name={icon} /> Show {word} of this session ({n})
                </button>
              ) : null,
            )}
          </div>
        ) : null}
        {runs.length || agents.length || tasks.length ? (
          <ul class="file-list def-agents" aria-label="Workflow runs, agents and background tasks of this session">
            {runs.map((r) => (
              <li key={r.runId}>
                <button class="link" onClick={() => props.onRun(r.runId)}>
                  <Icon name="type-hierarchy" class="muted" /> {r.name}
                </button>
                <span class={`muted tone-${RUN_LABEL[runLabel(r)].tone}`}> · {RUN_LABEL[runLabel(r)].label}</span>
              </li>
            ))}
            {agents.map((a) => (
              <li key={a.agentId}>
                <button class="link" onClick={() => props.onAgent({ scope: 'session', sessionId: a.sessionId, agentId: a.agentId })}>
                  <Icon name="organization" class="muted" /> {a.label}
                </button>
                <span class="muted"> · {AGENT_STATUS[a.status].label}</span>
              </li>
            ))}
            {tasks.map((t) => (
              <li key={t.id}>
                <button class="link" onClick={() => props.onTask({ sessionId: t.sessionId, taskId: t.id })}>
                  <Icon name="terminal" class="muted" /> {t.description || t.id}
                </button>{' '}
                <TaskPill status={t.status} />
              </li>
            ))}
          </ul>
        ) : (
          <p class="muted">
            {s.inWorkspace
              ? 'None in the tracked history of this workspace.'
              : 'Listed for sessions of this workspace only (or of every project with workflowLens.showAllProjects).'}
          </p>
        )}
      </div>
    </section>
  );
}
