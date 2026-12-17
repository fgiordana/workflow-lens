import { useState } from 'preact/hooks';
import type { ActivityItem, AgentDetail, AgentRef, ControlRequestState, RequestsView, SkillDefinition, SkillRef } from '../../shared/protocol';
import { stopAgentProblem } from '../../shared/remote';
import { RequestBanner } from './RunPanel';
import { totalTokens } from '../../shared/protocol';
import { fmtAgo, fmtClock, fmtCost, fmtCount, fmtDuration, fmtTokens, plural } from '../../shared/format';
import { activitySignal, optionId, uniqueKeys } from '../a11y';
import { onTablistKey, useFollow } from '../hooks';
import { Markdown, ResultView } from '../markdown';
import { post, type UiState } from '../vscode';
import { AGENT_STATUS, AgentIcon, Empty, Icon, toolIcon } from './common';
import { CostBadge, CostTable, costTitle, useShowCost } from './Cost';
import { PrChips } from './PrChips';
import { Requests } from './Requests';
import { SkillChips, skillRefFor } from './Skills';

type Tab = UiState['inspectorTab'];

export function Inspector(props: {
  detail: AgentDetail | null;
  /** No reply yet for the wanted agent (false: the host answered without details, or gave up waiting). */
  loading: boolean;
  now: number;
  tab: Tab;
  onTab: (t: Tab) => void;
  onClose: () => void;
  full?: boolean;
  /** Opens the subagent definition of an agent type, when there is one. */
  onAgentType?: (type: string) => void;
  /** The known skills, and how to show one (links from the skills the agent loaded). */
  skills?: SkillDefinition[];
  onSkill?: (r: SkillRef) => void;
  /** The Requests tab: what the host sent for the shown agent (view: null = no transcript; absent = no reply yet), and how to ask for more rows. */
  requests?: { ref: AgentRef; view: RequestsView | null };
  onMoreRequests?: () => void;
  /** Requests sent from the UI (Stop's are shown for a background agent). */
  stopRequests?: ControlRequestState[];
}) {
  const { detail: d, now, tab } = props;
  const cls = `inspector ${props.full ? 'full' : ''}`;
  if (!d) {
    return (
      <aside class={cls} aria-label="Agent" aria-busy={props.loading}>
        <div class="insp-head">
          <span class="grow" />
          <button class="icon-btn" title="Close (Esc)" aria-label="Close" onClick={props.onClose}>
            <Icon name="close" />
          </button>
        </div>
        {props.loading ? (
          <Empty icon="loading~spin" title="Loading agent…" />
        ) : (
          <Empty icon="person" title="Agent not found">
            No details are available for this agent: its transcript may be gone, or its session is no longer tracked (see the historyDays and maxSessions
            settings).
          </Empty>
        )}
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
    ['requests', 'Requests', 'arrow-swap'],
  ];
  // Per-agent view state (follow, expanded rows) must not carry over to another agent.
  const agentKey = JSON.stringify(d.ref);
  // Background agents started with the Agent tool can be stopped (TaskStop, through the hook bridge).
  const sref = d.ref.scope === 'session' ? d.ref : null;
  const canStop = !!sref && d.background === true && d.status === 'running';
  const stopProblem = canStop ? stopAgentProblem({ agentId: sref!.agentId, status: d.status, background: true }) : '';
  const stopReqs = sref ? (props.stopRequests ?? []).filter((q) => q.action === 'stop-task' && q.taskId === sref.agentId && q.sessionId === sref.sessionId && now - q.updatedAt < 120_000) : [];
  return (
    <aside class={cls} aria-label={`Agent ${d.label}`}>
      <div class="insp-head">
        <AgentIcon status={d.status} />
        <div class="insp-title">
          <div class="insp-name">{d.label}</div>
          <div class="insp-meta">
            {d.phase && <span class="chip">{d.phase}</span>}
            {d.agentType &&
              (props.onAgentType ? (
                <button class="chip chip-link" title="Show this subagent's definition" onClick={() => props.onAgentType!(d.agentType!)}>
                  {d.agentType}
                </button>
              ) : (
                <span class="chip">{d.agentType}</span>
              ))}
            {d.background && <span class="chip" title="Started with run_in_background">background</span>}
            <span>{AGENT_STATUS[d.status].label}</span>
            {d.startedAt && <span>{fmtDuration(end - d.startedAt)}</span>}
            {d.model && <span class="mono">{d.model}</span>}
            <CostBadge cost={d.cost} />
            {d.status === 'running' && d.lastActivity && <span>active {fmtAgo(now - d.lastActivity)}</span>}
            <SkillChips uses={d.skills} skills={props.skills} onSkill={props.onSkill} max={6} />
            <PrChips urls={d.prs} max={6} label="Pull requests the agent created" />
          </div>
        </div>
        {canStop && sref && (
          <button
            class="icon-btn danger"
            disabled={!!stopProblem}
            title={stopProblem ? `Cannot stop it from here: ${stopProblem}` : d.parentAgentId ? 'Stop this background agent (another agent of the session started it): asks the session to call TaskStop (confirms first)' : 'Stop this background agent: asks the session that started it to call TaskStop (confirms first)'}
            aria-label="Stop this background agent"
            onClick={() => post({ type: 'stopAgent', sessionId: sref.sessionId, agentId: sref.agentId })}
          >
            <Icon name="debug-stop" />
          </button>
        )}
        <button class="icon-btn" title="Open raw transcript" aria-label="Open raw transcript" onClick={() => post({ type: 'openTranscript', ref: d.ref })}>
          <Icon name="go-to-file" />
        </button>
        <button class="icon-btn" title="Close (Esc)" aria-label="Close" onClick={props.onClose}>
          <Icon name="close" />
        </button>
      </div>
      {stopReqs.length > 0 && (
        <div class="insp-banners">
          {stopReqs.map((q) => (
            <RequestBanner req={q} />
          ))}
        </div>
      )}
      <nav class="tabs small" role="tablist" aria-label="Agent details" onKeyDown={onTablistKey}>
        {tabs.map(([id, label, icon, n]) => (
          <button
            key={id}
            id={`insp-tab-${id}`}
            role="tab"
            aria-selected={tab === id}
            aria-controls="insp-panel"
            class={tab === id ? 'on' : ''}
            onClick={() => props.onTab(id)}
          >
            <Icon name={icon} /> {label}
            {n ? <span class="count">{n}</span> : null}
          </button>
        ))}
      </nav>
      <div class="insp-body" id="insp-panel" role="tabpanel" aria-labelledby={`insp-tab-${tab}`}>
        {tab === 'activity' && <Activity key={agentKey} detail={d} now={now} skills={props.skills} onSkill={props.onSkill} />}
        {tab === 'prompt' &&
          (d.prompt.length ? (
            d.prompt.map((p, i) => <PromptPart key={`${agentKey}:${i}`} label={p.label} text={p.text} initiallyOpen={i === d.prompt.length - 1} />)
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
        {tab === 'requests' && <Requests key={agentKey} view={props.requests?.view} onMore={props.onMoreRequests ?? (() => {})} />}
      </div>
    </aside>
  );
}

function PromptPart({ label, text, initiallyOpen }: { label: string; text: string; initiallyOpen: boolean }) {
  const [open, setOpen] = useState(initiallyOpen);
  return (
    <div class={`fold ${open ? 'open' : ''}`}>
      <div class="fold-head">
        <button type="button" class="fold-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
          <Icon name={open ? 'chevron-down' : 'chevron-right'} />
          <span>{label}</span>
          <span class="muted">{fmtCount(text.length)} chars</span>
        </button>
        <button type="button" class="icon-btn" title="Copy" aria-label={`Copy ${label}`} onClick={() => post({ type: 'copy', text })}>
          <Icon name="copy" />
        </button>
      </div>
      {open && <Markdown text={text} className="fold-body" />}
    </div>
  );
}

function LatestMessage({ detail: d }: { detail: AgentDetail }) {
  const last = [...d.activity].reverse().find((a) => a.kind === 'text');
  if (!last) return <Empty icon="hourglass" title="No output yet">The agent's result appears here when it finishes.</Empty>;
  return (
    <div class="result">
      <div class="muted small-caps">{d.status === 'running' ? 'Latest message (agent still working)' : 'Latest message'}</div>
      <Markdown text={last.output ?? last.title} />
    </div>
  );
}

function Activity({ detail: d, now, skills, onSkill }: { detail: AgentDetail; now: number; skills?: SkillDefinition[]; onSkill?: (r: SkillRef) => void }) {
  const [showThinking, setShowThinking] = useState(false);
  // Expanded rows, by stable item key: they stay with their item as the window slides.
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const { ref, follow, setFollow, onScroll, onWheel } = useFollow<HTMLDivElement>(activitySignal(d, showThinking));
  const keys = uniqueKeys(d.activity);
  const rows = d.activity.map((item, i) => ({ item, key: keys[i] })).filter(({ item }) => showThinking || item.kind !== 'thinking');
  const toggle = (key: string) =>
    setExpanded((s) => {
      const next = new Set(s);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  return (
    <div class="activity-wrap">
      <div class="activity-tools">
        <span class="muted">
          {d.activityTotal > d.activity.length ? `last ${fmtCount(d.activity.length)} of ${plural(d.activityTotal, 'event')}` : plural(d.activityTotal, 'event')}
        </span>
        <span class="grow" />
        <label class="toggle">
          <input type="checkbox" checked={showThinking} onChange={(e) => setShowThinking((e.target as HTMLInputElement).checked)} /> thinking
        </label>
        <label class="toggle">
          <input type="checkbox" checked={follow} onChange={(e) => setFollow((e.target as HTMLInputElement).checked)} /> follow
        </label>
      </div>
      <div class="activity" ref={ref} onScroll={onScroll} onWheel={onWheel}>
        {!rows.length &&
          (d.status === 'running' || d.status === 'queued' ? (
            <Empty icon="loading~spin" title="Waiting for activity…" />
          ) : (
            <Empty icon="history" title={d.activity.length ? 'Only thinking was recorded' : 'No activity was recorded'} />
          ))}
        {rows.map(({ item, key }) => (
          <ActivityRow
            key={key}
            item={item}
            bodyId={optionId('act', key)}
            open={expanded.has(key)}
            onToggle={() => toggle(key)}
            now={now}
            skill={item.skill && onSkill && skills ? skillRefFor(skills, item.skill.name) : undefined}
            onSkill={onSkill}
          />
        ))}
      </div>
    </div>
  );
}

const KIND_LABEL: Record<ActivityItem['kind'], string> = { tool: 'Tool call', text: 'Message', thinking: 'Thinking' };

function ActivityRow(props: { item: ActivityItem; bodyId: string; open: boolean; onToggle: () => void; now: number; skill?: SkillRef; onSkill?: (r: SkillRef) => void }) {
  const { item: a, bodyId, open, onToggle, now } = props;
  const icon = a.kind === 'text' ? 'comment' : a.kind === 'thinking' ? 'lightbulb' : toolIcon(a.tool);
  const sk = a.kind === 'tool' ? a.skill : undefined;
  const expandable = !!(a.input || a.output);
  const shown = open && expandable;
  const head = (
    <>
      <Icon
        name={a.pending ? 'loading~spin' : icon}
        class={a.isError ? 'tone-err' : a.kind === 'tool' ? 'tone-accent' : 'muted'}
        title={a.pending ? `${a.tool ?? 'Tool'}: running` : a.kind === 'tool' ? (a.tool ?? KIND_LABEL.tool) : KIND_LABEL[a.kind]}
      />
      <span class="act-title">{a.kind === 'text' ? <em>{a.title}</em> : a.title}</span>
      {sk?.args && (
        <span class="muted ellipsis act-args" title={sk.args}>
          {sk.args}
        </span>
      )}
      {sk?.tokens !== undefined && (
        <span class="muted num" title="Approximate size of the skill body that was loaded (characters / 4)">
          ~{fmtTokens(sk.tokens)} tok
        </span>
      )}
      {a.isError && <span class="chip tone-err">error</span>}
      {a.durationMs !== undefined && a.durationMs > 1500 && <span class="muted num">{fmtDuration(a.durationMs)}</span>}
      <span class="muted num act-time" title={fmtClock(a.at)}>
        {a.at ? fmtAgo(now - a.at) : ''}
      </span>
    </>
  );
  return (
    <div class={`act act-${a.kind} ${sk ? 'act-skill' : ''} ${a.isError ? 'act-error' : ''} ${shown ? 'open' : ''}`}>
      {expandable ? (
        <button type="button" class="act-head" aria-expanded={shown} aria-controls={shown ? bodyId : undefined} onClick={onToggle}>
          {head}
        </button>
      ) : (
        <div class="act-head static">{head}</div>
      )}
      {shown && (
        <div class="act-body" id={bodyId}>
          {sk && props.skill && props.onSkill && (
            <button type="button" class="link" onClick={() => props.onSkill!(props.skill!)}>
              <Icon name="mortar-board" /> Show the skill {sk.name}
            </button>
          )}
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
    <ul class="file-list" aria-label="Files changed">
      {d.files.map((f) => (
        <li key={f.path}>
          <button type="button" class="row-btn" onClick={() => post({ type: 'openFile', path: f.path })} title={`Open ${f.path}`}>
            <Icon name={f.ops.includes('write') ? 'new-file' : 'edit'} class="tone-accent" />
            <span class="ellipsis">{f.display}</span>
            <span class="grow" />
            {f.ops.map((o) => (
              <span key={o} class="chip">
                {o}
              </span>
            ))}
            <span class="muted num">
              <span aria-hidden="true">×{fmtCount(f.count)}</span>
              <span class="sr-only">{`, ${plural(f.count, 'time')}`}</span>
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}

function Images({ detail: d }: { detail: AgentDetail }) {
  if (!d.images.length) return <Empty icon="file-media" title="No images">Images the agent looked at (for example rendered screenshots) appear here.</Empty>;
  return (
    <ul class="image-grid" aria-label="Images">
      {d.images.map((img) => (
        <li key={img.path}>
          <button type="button" class="img-tile" onClick={() => post({ type: 'openFile', path: img.path })} title={`Open ${img.path}`}>
            {img.uri ? (
              <img src={img.uri} alt="" loading="lazy" />
            ) : (
              <span class="img-missing">
                <Icon name="file-media" />
              </span>
            )}
            <span class="img-caption">
              <Icon name={img.op === 'read' ? 'eye' : 'new-file'} title={img.op === 'read' ? 'Viewed' : 'Written'} /> <span class="ellipsis">{img.display}</span>
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}

function Tokens({ detail: d }: { detail: AgentDetail }) {
  const t = d.tokens;
  const total = totalTokens(t) || 1;
  const showCost = useShowCost() && !!d.cost;
  const p = d.cost?.parts;
  const usd = (v?: number) => (v ? fmtCost({ usd: v, unpricedTokens: 0 }) : '–');
  const rows: Array<[string, number, string, string, number | undefined]> = [
    ['Cache read', t.cacheRead, 'tone-bg-ok', 'Prompt tokens served from the prompt cache', p?.cacheRead],
    ['Cache write', t.cacheWrite, 'tone-bg-warn', 'Prompt tokens written to the cache (5-minute and 1-hour writes are priced separately)', p?.cacheWrite],
    ['Input', t.input, 'tone-bg-muted', 'Uncached prompt tokens', p?.input],
    ['Output', t.output, 'tone-bg-run', 'Generated tokens (includes thinking)', p?.output],
  ];
  return (
    <div class="tokens">
      <div class="token-total">
        <span class="stat-value">{fmtTokens(totalTokens(t))}</span>
        <span class="muted">total tokens across {plural(d.toolCalls, 'tool call')}</span>
        {showCost && (
          <>
            <span class="grow" />
            <span class="stat-value" title={costTitle(d.cost)}>
              {fmtCost(d.cost)}
            </span>
            <span class="muted">est.</span>
          </>
        )}
      </div>
      <div class="token-stack" aria-hidden="true">
        {rows.map(([, v, cls, tip]) => (
          <span class={`seg ${cls}`} style={{ width: `${(v / total) * 100}%` }} title={tip} />
        ))}
      </div>
      <table class="token-table">
        {rows.map(([label, v, cls, tip, cost]) => (
          <tr title={tip}>
            <td>
              <span class={`swatch ${cls}`} /> {label}
            </td>
            <td class="num">{fmtCount(v)}</td>
            <td class="num muted">{((v / total) * 100).toFixed(1)}%</td>
            {showCost && <td class="num">{usd(cost)}</td>}
          </tr>
        ))}
        {showCost && !!p?.webSearch && (
          <tr title="Web search tool: $10 per 1,000 searches">
            <td>Web search</td>
            <td />
            <td />
            <td class="num">{usd(p.webSearch)}</td>
          </tr>
        )}
        <tr>
          <td class="muted">of which thinking</td>
          <td class="num">{fmtCount(t.thinking)}</td>
          <td />
          {showCost && <td />}
        </tr>
      </table>
      {showCost && d.cost.byModel.length > 0 && (
        <>
          <div class="muted small-caps cost-head">By model</div>
          <CostTable cost={d.cost} />
          <p class="muted cost-note">
            Estimate at Anthropic API list prices, including fast mode and US-only inference premiums when the transcript reports them. Not your plan, invoice or
            negotiated rates; override prices with the <code>workflowLens.pricing</code> setting.
          </p>
        </>
      )}
    </div>
  );
}
