import type { AgentSummary, BridgeInfo, ControlRequestState, RunOutput, RunView, SkillDefinition, SkillRef, SkillUse } from '../../shared/protocol';
import { NESTED_KEY_PREFIX, totalTokens } from '../../shared/protocol';
import { bridgeBadge } from '../../shared/bridge';
import { fmtClock, fmtCost, fmtCount, fmtDuration, fmtTokens, isPaused, runLabel } from '../../shared/format';
import { sumCosts } from '../../shared/pricing';
import { buttonProps } from '../a11y';
import { onTablistKey } from '../hooks';
import { ResultView } from '../markdown';
import { post, type UiState } from '../vscode';
import { AGENT_STATUS, AgentIcon, Empty, Icon, Stat, StatusPill } from './common';
import { costTitle, useShowCost } from './Cost';
import { PrChips } from './PrChips';
import { SkillChips } from './Skills';
import { RunWorktrees } from './WorktreeActions';
import { PausingBanner, SavedProgress } from './SavedProgress';

const isActive = (r: RunView) => r.status === 'running' || r.status === 'stalled';

export function RunPanel(props: {
  run: RunView;
  now: number;
  ui: UiState;
  requests: ControlRequestState[];
  bridge: BridgeInfo;
  onUi: (p: Partial<UiState>) => void;
  onSelectAgent: (key: string | null) => void;
  /** The run's logs and result, which the host sends apart from the state (see RunView.logs). */
  output?: RunOutput | null;
  /** The known skills, and how to show one (links from the skills the run's agents loaded). */
  skills?: SkillDefinition[];
  onSkill?: (r: SkillRef) => void;
}) {
  const { run: r, now, ui } = props;
  // A host that still sends logs and result inline (the preview) works too.
  const logs = props.output?.logs ?? r.logs;
  const result = props.output ? props.output.result : r.result;
  const logCount = r.logCount ?? logs.length;
  const outputPending = !props.output && (logCount > logs.length || (!!r.hasResult && r.result === undefined));
  const end = r.endedAt ?? (isActive(r) ? now : r.lastActivity ?? now);
  const elapsed = r.startedAt ? fmtDuration(end - r.startedAt) : '–';
  const tok = r.totals.tokens;
  const runningAgents = r.agents.filter((a) => a.status === 'running').length;
  // Active and stoppable (a stalled run whose session is closed cannot be running: Resume and Save apply).
  const running = isActive(r) && !r.ownerClosed;
  const reqs = props.requests.filter((q) => q.runId === r.runId && now - q.updatedAt < 120_000);
  const hasResult = !!r.hasResult || result !== undefined || !!r.error;
  const showCost = useShowCost();
  const skillUses = runSkillUses(r);
  return (
    <section class="run">
      <header class="run-header">
        <div class="run-title-row">
          <h1>{r.name}</h1>
          <StatusPill status={runLabel(r)} />
          {r.launches > 1 && <span class="chip" title="The run was relaunched (resumed) this many times">{fmtCount(r.launches)} launches</span>}
        </div>
        {r.description && <p class="run-desc">{r.description}</p>}
        <div class="run-ids">
          <button class="link mono" title="Copy run ID" onClick={() => post({ type: 'copy', text: r.runId })}>
            <Icon name="copy" /> {r.runId}
          </button>
          <span class="muted">session {r.sessionId.slice(0, 8)}</span>
          {r.startedAt && <span class="muted">started {fmtClock(r.startedAt)}</span>}
          {r.status === 'stalled' && r.lastActivity && <span class="tone-warn">no activity for {fmtDuration(now - r.lastActivity)}</span>}
          {skillUses.length > 0 && (
            <span class="run-skills" aria-label="Skills the run's agents loaded">
              <span class="muted">skills</span> <SkillChips uses={skillUses} skills={props.skills} onSkill={props.onSkill} max={8} />
            </span>
          )}
          {!!r.prs?.length && (
            <span class="run-prs">
              <span class="muted">pull requests</span> <PrChips urls={r.prs} max={8} label="Pull requests the run's agents created" />
            </span>
          )}
          <RunWorktrees runId={r.runId} />
        </div>
        <div class="stats">
          <Stat label="Elapsed" value={elapsed} sub={r.endedAt ? 'final' : undefined} />
          <Stat label="Agents" value={`${fmtCount(r.totals.agentsDone)}/${fmtCount(r.totals.agentsTotal)}`} sub={runningAgents ? `${fmtCount(runningAgents)} running` : undefined} />
          <Stat label="Tool calls" value={fmtCount(r.totals.toolCalls)} />
          <Stat label="Output tokens" value={fmtTokens(tok.output)} sub={tok.thinking ? `${fmtTokens(tok.thinking)} thinking` : undefined} />
          <Stat label="Total tokens" value={fmtTokens(totalTokens(tok))} sub={`${fmtTokens(tok.cacheRead)} cached`} title="input + cache read + cache write + output" />
          {showCost && (
            <Stat
              label="Est. cost"
              value={fmtCost(r.totals.cost)}
              sub={r.totals.cost?.unpricedTokens ? 'partial' : undefined}
              title={`${costTitle(r.totals.cost)}\nSum of the run's agents, including agents they spawned (the main session is not included).`}
            />
          )}
        </div>
        <div class="actions">
          <button
            class={`btn ${running ? 'primary' : ''}`}
            disabled={!running || !!r.pausing}
            onClick={() => post({ type: 'action', runId: r.runId, action: 'pause' })}
            title="Stop this workflow now and save what the running agents had done: a private git snapshot of the working tree and a summary (your files are not changed)"
          >
            <Icon name="debug-pause" /> Pause
          </button>
          <button
            class="btn danger"
            disabled={!running}
            onClick={() => post({ type: 'action', runId: r.runId, action: 'stop' })}
            title="Ask Claude to stop this workflow (TaskStop). The interrupted agents' edits stay in your files; Pause also saves them now"
          >
            <Icon name="debug-stop" /> Stop
          </button>
          <button
            class={`btn ${running ? '' : 'primary'}`}
            disabled={running || !r.scriptPath || !!r.pausing}
            onClick={() => post({ type: 'action', runId: r.runId, action: 'resume' })}
            title={r.pausing ? 'Saving progress…' : resumeTitle(r)}
          >
            <Icon name="debug-continue" /> Resume
          </button>
          <button class="btn" disabled={!r.scriptPath || !!r.pausing} onClick={() => post({ type: 'action', runId: r.runId, action: 'restart' })} title={r.pausing ? 'Saving progress…' : 'Relaunch from scratch'}>
            <Icon name="debug-restart" /> Restart
          </button>
          <span class="sep" />
          <button class="btn ghost" disabled={!r.scriptPath} onClick={() => post({ type: 'openScript', runId: r.runId })}>
            <Icon name="file-code" /> <span class="btn-label">Script</span>
          </button>
          <button class="btn ghost" onClick={() => post({ type: 'openJournal', runId: r.runId })}>
            <Icon name="list-flat" /> <span class="btn-label">Journal</span>
          </button>
          <button class="btn ghost" onClick={() => post({ type: 'revealRun', runId: r.runId })}>
            <Icon name="folder-opened" /> <span class="btn-label">Folder</span>
          </button>
          <button class="btn ghost" onClick={() => post({ type: 'compareRuns', runId: r.runId })} title="Compare this run with another (the same workflow's runs first)">
            <Icon name="diff" /> <span class="btn-label">Compare with…</span>
          </button>
          <span class="grow" />
          <BridgeBadge bridge={props.bridge} />
        </div>
        <PausingBanner run={r} now={now} req={reqs.find((q) => q.purpose === 'pause')} />
        {/* A Pause shows its own banner, with its stop request's state folded in. */}
        {reqs
          .filter((q) => !(q.purpose === 'pause' && r.pausing))
          .map((q) => (
            <RequestBanner req={q} />
          ))}
        <SavedProgress run={r} now={now} />
      </header>

      <nav class="tabs" role="tablist" aria-label="Run views" onKeyDown={onTablistKey}>
        <button role="tab" aria-selected={ui.tab === 'timeline'} class={ui.tab === 'timeline' ? 'on' : ''} onClick={() => props.onUi({ tab: 'timeline' })}>
          <Icon name="graph-line" /> Timeline
        </button>
        <button role="tab" aria-selected={ui.tab === 'logs'} class={ui.tab === 'logs' ? 'on' : ''} onClick={() => props.onUi({ tab: 'logs' })}>
          <Icon name="output" /> Logs <span class="count">{logCount}</span>
        </button>
        <button role="tab" aria-selected={ui.tab === 'result'} class={ui.tab === 'result' ? 'on' : ''} onClick={() => props.onUi({ tab: 'result' })}>
          <Icon name={r.error ? 'error' : 'output'} /> Result {hasResult && <span class={`count ${r.error ? 'tone-bg-err' : ''}`}>{r.error ? '!' : '1'}</span>}
        </button>
      </nav>

      <div class="tab-body">
        {ui.tab === 'timeline' && <Timeline run={r} now={now} selected={ui.agentKey ?? null} onSelect={props.onSelectAgent} />}
        {ui.tab === 'logs' &&
          (logs.length ? (
            <ol class="logs">
              {logs.map((l) => (
                <li>{l}</li>
              ))}
            </ol>
          ) : outputPending ? (
            <Empty icon="loading~spin" title="Loading logs…" />
          ) : (
            <Empty icon="output" title="No log messages yet">
              Messages from the script's <code>log()</code> calls appear here when Claude Code writes the run's final state.
            </Empty>
          ))}
        {ui.tab === 'result' &&
          (hasResult ? (
            <div class="result">
              {r.error && <pre class="error-block">{r.error}</pre>}
              {result !== undefined && result !== null && <ResultView value={result} />}
              {outputPending && <Empty icon="loading~spin" title="Loading the result…" />}
              {props.output?.truncated && <p class="muted">Very long values are cut where marked "truncated".</p>}
            </div>
          ) : (
            <Empty icon="hourglass" title={isActive(r) ? 'Still running' : 'No result'}>
              The workflow's return value is shown here once it finishes.
            </Empty>
          ))}
      </div>
    </section>
  );
}

function BridgeBadge({ bridge }: { bridge: BridgeInfo }) {
  const b = bridgeBadge(bridge);
  return b.state === 'installed' ? (
    <span class="bridge ok" title={b.title}>
      <Icon name={b.icon} /> {b.label}
    </span>
  ) : (
    <button class={`bridge off ${b.state}`} title={b.title} onClick={() => post({ type: 'installBridge' })}>
      <Icon name={b.icon} /> {b.label}
    </button>
  );
}

const REQ_TEXT: Record<ControlRequestState['state'], string> = {
  queued: 'sent, waiting for the hook bridge…',
  delivered: 'delivered — Claude is handling it…',
  done: 'done',
  failed: 'failed',
  timeout: 'no response',
  fallback: 'opened in the Claude chat — press Enter there to send',
};

/** How a request's action is named on its banner. */
const REQ_ACTION: Record<ControlRequestState['action'], string> = { stop: 'Stop', resume: 'Resume', restart: 'Restart', 'stop-task': 'Stop', run: 'Run' };

export function RequestBanner({ req }: { req: ControlRequestState }) {
  const tone = req.state === 'done' ? 'ok' : req.state === 'failed' ? 'err' : req.state === 'fallback' ? 'warn' : 'run';
  const icon = req.state === 'done' ? 'pass' : req.state === 'failed' ? 'error' : req.state === 'fallback' ? 'comment-discussion' : 'loading~spin';
  return (
    <div class={`banner tone-${tone}`}>
      <Icon name={icon} />
      <strong>{req.purpose === 'pause' ? 'Pause' : (REQ_ACTION[req.action] ?? req.action)}</strong>
      <span>{REQ_TEXT[req.state]}</span>
      {req.note && <span class="muted">— {req.note}</span>}
    </div>
  );
}

/** The Resume button's tooltip: what Resume does with saved progress or interrupted agents. */
function resumeTitle(r: RunView): string {
  if (isPaused(r)) return 'Relaunch reusing cached agent results; Claude Code continues the paused agents where they stopped (files you reverted or set aside are checked first)';
  if (r.interrupted) return 'Relaunch reusing cached agent results; Claude Code continues the interrupted agents where they stopped';
  return 'Relaunch reusing cached agent results';
}

// ------------------------------------------------------------------ timeline

function Timeline({ run: r, now, selected, onSelect }: { run: RunView; now: number; selected: string | null; onSelect: (k: string | null) => void }) {
  const showCost = useShowCost();
  if (!r.agents.length) {
    return r.status === 'running' || r.status === 'stalled' ? <Empty icon="loading~spin" title="Waiting for the first agent…" /> : <Empty icon="organization" title="No agent ran" />;
  }
  const live = r.agents.filter((a) => !a.cached);
  const t0 = r.startedAt ?? Math.min(...live.map((a) => a.startedAt ?? now));
  const t1 = Math.max(r.endedAt ?? 0, isActive(r) ? now : 0, ...live.map((a) => a.endedAt ?? a.lastActivity ?? 0), t0 + 60_000);
  const span = t1 - t0;
  const ticks = makeTicks(span, selected ? 3 : 6);
  const phases = r.phases.length ? r.phases : [{ index: 1, title: '' }];
  const groups = phases
    .map((p) => ({ phase: p, agents: r.agents.filter((a) => a.phase === p.title || (!p.title && !a.phase)) }))
    .concat([{ phase: { index: 99, title: 'Other' }, agents: r.agents.filter((a) => a.phase && !phases.some((p) => p.title === a.phase)) }]);
  return (
    <div class={`timeline ${showCost ? 'with-cost' : ''}`}>
      <div class="tl-head">
        <div class="tl-cols">
          <span>Agent</span>
          <span class="num">Time</span>
          <span class="num">Tools</span>
          <span class="num">Out</span>
          {showCost && (
            <span class="num" title="Estimate at Anthropic API list prices">
              Cost
            </span>
          )}
        </div>
        <div class="tl-axis">
          {ticks.slice(1).map((t) => (
            <span class="tick" style={{ left: `${(t / span) * 100}%` }}>
              {fmtDuration(t)}
            </span>
          ))}
        </div>
      </div>
      {groups.map(({ phase, agents }) => {
        if (!agents.length && phase.index === 99) return null;
        const done = agents.filter((a) => a.status === 'done' || a.status === 'cached').length;
        return (
          <div class="tl-group">
            {phase.title && (
              <div class="tl-phase">
                <span class="tl-phase-title">{phase.title}</span>
                {phase.detail && <span class="muted">{phase.detail}</span>}
                <span class="grow" />
                {showCost && agents.length > 0 && <span class="muted num">{fmtCost(sumCosts(agents.map((a) => a.cost)))}</span>}
                <span class="muted num">
                  {done}/{agents.length || '–'}
                </span>
              </div>
            )}
            {!agents.length && <div class="tl-row pending muted">Not started</div>}
            {agents.map((a) => (
              <>
                <AgentRow agent={a} t0={t0} span={span} now={now} active={isActive(r)} showCost={showCost} selected={selected === a.key} onClick={() => onSelect(selected === a.key ? null : a.key)} />
                {nestedOf(a).map(({ agent: c, depth }) => {
                  const k = `${NESTED_KEY_PREFIX}${c.agentId}`;
                  return (
                    <AgentRow agent={c} depth={depth} t0={t0} span={span} now={now} active={isActive(r)} showCost={showCost} selected={selected === k} onClick={() => onSelect(selected === k ? null : k)} />
                  );
                })}
              </>
            ))}
          </div>
        );
      })}
    </div>
  );
}

/** Every skill load of a run's agents (superseded attempts and nested agents included). */
const runSkillUses = (r: RunView): SkillUse[] => {
  const all = (a: AgentSummary): SkillUse[] => [...(a.skills ?? []), ...(a.children ?? []).flatMap(all)];
  return [...r.agents, ...(r.superseded ?? [])].flatMap(all);
};

/** Agents spawned by a workflow agent (and by those), with their nesting depth. */
const nestedOf = (a: AgentSummary, depth = 1): Array<{ agent: AgentSummary; depth: number }> =>
  (a.children ?? []).flatMap((c) => [{ agent: c, depth }, ...nestedOf(c, depth + 1)]);

function AgentRow(props: { agent: AgentSummary; depth?: number; t0: number; span: number; now: number; active: boolean; showCost: boolean; selected: boolean; onClick: () => void }) {
  const { agent: a, t0, span, now } = props;
  const indent = props.depth ? { paddingLeft: `${Math.min(props.depth, 4) * 14}px` } : undefined;
  const cost = props.showCost && (
    <span class="num" title={costTitle(a.cost)}>
      {fmtCost(a.cost)}
    </span>
  );
  const s = AGENT_STATUS[a.status];
  if (a.cached) {
    const ran = a.startedAt && a.endedAt ? fmtDuration(a.endedAt - a.startedAt) : '';
    return (
      <div class={`tl-row ${props.selected ? 'selected' : ''}`} {...buttonProps(props.onClick)} aria-pressed={props.selected}>
        <div class="tl-cols">
          <span class="tl-label">
            <AgentIcon status={a.status} />
            <span class="ellipsis">{a.label}</span>
            <SkillChips uses={a.skills} max={2} />
          </span>
          <span class="num muted" title="Run time in the earlier launch">{ran || '–'}</span>
          <span class="num">{a.toolCalls || '–'}</span>
          <span class="num">{a.tokens.output ? fmtTokens(a.tokens.output) : '–'}</span>
          {cost}
        </div>
        <div class="tl-track" title={`${a.label} — result reused from an earlier launch`}>
          <span class="cached-tag"><Icon name="history" /> cached from an earlier launch{ran ? ` · ran ${ran}` : ''}</span>
        </div>
      </div>
    );
  }
  const start = a.startedAt ?? now;
  const end = a.status === 'running' ? now : a.endedAt ?? a.lastActivity ?? start;
  const left = Math.max(0, ((start - t0) / span) * 100);
  const width = Math.max(0.6, ((end - start) / span) * 100);
  const quiet = a.status === 'running' && a.lastActivity ? now - a.lastActivity : 0;
  return (
    <div class={`tl-row ${props.selected ? 'selected' : ''}`} {...buttonProps(props.onClick)} aria-pressed={props.selected}>
      <div class="tl-cols">
        <span class="tl-label" style={indent} title={props.depth ? 'Spawned by the agent above' : undefined}>
          {props.depth ? <Icon name="indent" class="muted" /> : null}
          <AgentIcon status={a.status} />
          <span class="ellipsis">{a.label}</span>
          <SkillChips uses={a.skills} max={2} />
        </span>
        <span class="num">{a.startedAt ? fmtDuration(end - start) : '–'}</span>
        <span class="num">{a.toolCalls || '–'}</span>
        <span class="num">{a.tokens.output ? fmtTokens(a.tokens.output) : '–'}</span>
        {cost}
      </div>
      <div class="tl-track" title={`${a.label} — ${s.label}${a.lastAction ? `\n${a.lastAction}` : ''}`}>
        <span class={`bar tone-bg-${s.tone} ${a.status === 'running' ? 'live' : ''} ${a.cached ? 'cached' : ''}`} style={{ left: `${left}%`, width: `${Math.min(width, 100 - left)}%` }} />
        {a.status === 'running' && (a.lastAction || quiet > 120_000) && (
          <span
            class={`tl-now-label ${left + width > 62 ? 'inside' : ''}`}
            style={left + width > 62 ? { right: `${Math.max(0, 100 - left - Math.min(width, 100 - left))}%` } : { left: `${left + width}%` }}
          >
            {quiet > 120_000 ? `quiet ${fmtDuration(quiet)} · ` : ''}
            {a.lastAction ?? ''}
          </span>
        )}
      </div>
    </div>
  );
}

function makeTicks(span: number, max: number): number[] {
  const steps = [10e3, 30e3, 60e3, 120e3, 300e3, 600e3, 900e3, 1800e3, 3600e3, 7200e3, 14400e3];
  const step = steps.find((s) => span / s <= max) ?? 28800e3;
  const out: number[] = [];
  for (let t = 0; t <= span; t += step) out.push(t);
  return out;
}
