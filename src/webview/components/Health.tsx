// The Health section: Problems (what went wrong in recent sessions), Hooks (every configured hook
// and its recent runs) and MCP (configured servers and how they fared). Everything shown comes
// from transcripts and settings files and is rendered as text; actions send back only the ids the
// host handed out.
import { useEffect } from 'preact/hooks';
import type {
  ConfiguredHook,
  FixSuggestion,
  HealthTab,
  HealthUi,
  HealthView,
  HookRun,
  HookRunStats,
  HookRunStatus,
  McpServerView,
  McpStatus,
  ProblemExample,
  ProblemGroup,
  ProblemKind,
  UnmatchedHookRuns,
} from '../../shared/health';
import { HEALTH_RANGES, HOOK_SOURCE_LABEL, MCP_SCOPE_LABEL, PROBLEM_KINDS, PROBLEM_KIND_LABEL, defaultHealthUi, healthUiOf, problemLabel } from '../../shared/health';
import { fmtAgo, fmtBytes, fmtCount, fmtDuration, plural } from '../../shared/format';
import { optionId } from '../a11y';
import { onTablistKey, useListbox } from '../hooks';
import { post, type UiState } from '../vscode';
import { Empty, Icon, Stat } from './common';

type OnUi = (p: Partial<UiState>) => void;

const TAB_LABEL: Record<HealthTab, string> = { problems: 'Problems', hooks: 'Hooks', mcp: 'MCP' };
const TAB_ICON: Record<HealthTab, string> = { problems: 'warning', hooks: 'symbol-event', mcp: 'plug' };
const KIND_ICON: Record<ProblemKind, string> = { denied: 'shield', sandbox: 'lock', hook: 'symbol-event', mcp: 'plug', tool: 'error', api: 'cloud' };
const KIND_HELP: Record<ProblemKind, string> = {
  denied: 'Tool calls that were not allowed: rejected by you, blocked by a permission rule, the auto mode classifier or a safety check, or interrupted.',
  sandbox: 'Commands the sandbox (or the operating system) did not let through: network hosts, files outside the allowed folders, system services.',
  hook: 'Hooks that failed, timed out, were cancelled or blocked a step.',
  mcp: 'MCP servers that failed to connect, and errors returned by MCP tools.',
  tool: 'Other tool calls that returned an error (a failing command, a missing file, …).',
  api: 'Requests to the model that failed or were retried.',
};
const RUN_STATUS: Record<HookRunStatus, { label: string; icon: string; tone: string }> = {
  ok: { label: 'OK', icon: 'pass', tone: 'ok' },
  failed: { label: 'Failed', icon: 'error', tone: 'err' },
  blocked: { label: 'Blocked', icon: 'circle-slash', tone: 'warn' },
  cancelled: { label: 'Cancelled', icon: 'circle-slash', tone: 'muted' },
  timeout: { label: 'Timed out', icon: 'watch', tone: 'err' },
};
const MCP_STATUS: Record<McpStatus, { label: string; icon: string; tone: string; help: string }> = {
  failed: { label: 'Failed', icon: 'error', tone: 'err', help: 'The most recent record of this server is a connection failure.' },
  'needs-auth': { label: 'Needs sign-in', icon: 'key', tone: 'warn', help: 'Claude Code reported that this server needs authentication (run /mcp in Claude Code to sign in).' },
  connected: { label: 'Connected', icon: 'pass', tone: 'ok', help: 'Its tools were offered to a session in the range.' },
  pending: { label: 'Pending', icon: 'clock', tone: 'muted', help: 'It was still connecting when last recorded.' },
  unknown: { label: 'Not seen', icon: 'circle-outline', tone: 'muted', help: 'No session in the range recorded this server.' },
};
const MCP_ORDER: McpStatus[] = ['failed', 'needs-auth', 'connected', 'pending', 'unknown'];
const rangeLabel = (d: number) => (d === 1 ? '24 h' : `${d} days`);
const rangeText = (d: number) => (d === 1 ? 'the last 24 hours' : `the last ${d} days`);
const shortId = (id?: string) => (id ? id.slice(0, 8) : '');
const stamp = (t?: number) => (t ? new Date(t).toLocaleString() : '');
/** Servers seen only in transcripts have no known transport. */
const typeText = (t: string) => (t === '?' ? '–' : t);
const MAX_SCOPES_SHOWN = 12;

function When({ at, now }: { at?: number; now: number }) {
  return at ? <span title={stamp(at)}>{fmtAgo(now - at)}</span> : <span class="muted">–</span>;
}

/** The section's UI state (persisted with the dashboard's). */
export const healthUi = (ui: UiState): HealthUi => (ui.health ? healthUiOf(ui.health) : defaultHealthUi());
const setH = (ui: UiState, onUi: OnUi, p: Partial<HealthUi>) => onUi({ health: { ...healthUi(ui), ...p } });

/**
 * Tells the host what the section shows while it is mounted (it scans transcripts only then) and
 * that it closed when it unmounts.
 */
export function useHealthFeed(h: HealthUi) {
  useEffect(() => {
    post({ type: 'healthView', visible: true, days: h.days, allProjects: h.all });
    return () => post({ type: 'healthView', visible: false });
  }, [h.days, h.all]);
}

// ---------------------------------------------------------------- filtering

const q = (ui: UiState) => ui.search.trim().toLowerCase();

export function filterProblems(groups: ProblemGroup[], ui: UiState): ProblemGroup[] {
  const s = q(ui);
  if (!s) return groups;
  return groups.filter((g) => [g.title, g.tool, g.cls, g.server, PROBLEM_KIND_LABEL[g.kind], ...g.projects].some((x) => x?.toLowerCase().includes(s)));
}

export function filterHooks(hooks: ConfiguredHook[], ui: UiState): ConfiguredHook[] {
  const s = q(ui);
  if (!s) return hooks;
  if (s === 'failing') return hooks.filter((h) => h.runs?.failures);
  return hooks.filter((h) => [h.event, h.matcher, h.command, h.url, h.prompt, h.plugin, h.display, HOOK_SOURCE_LABEL[h.source]].some((x) => x?.toLowerCase().includes(s)));
}

function filterUnmatched(u: UnmatchedHookRuns[], ui: UiState): UnmatchedHookRuns[] {
  const s = q(ui);
  if (!s) return u;
  if (s === 'failing') return u.filter((x) => x.stats.failures);
  return u.filter((x) => x.event.toLowerCase().includes(s) || x.command.toLowerCase().includes(s));
}

export function filterServers(servers: McpServerView[], ui: UiState): McpServerView[] {
  const s = q(ui);
  if (!s) return servers;
  return servers.filter((x) => [x.name, x.type, x.target, MCP_STATUS[x.status].label, ...x.scopes.map((sc) => MCP_SCOPE_LABEL[sc.scope])].some((v) => v?.toLowerCase().includes(s)));
}

const hookName = (h: ConfiguredHook) => (h.command ? [h.command, ...(h.args ?? [])].join(' ') : h.url ?? (h.server ? `${h.server} · ${h.tool ?? ''}` : h.prompt) ?? h.type);
const hookIcon = (type: string) => (type === 'http' ? 'globe' : type === 'prompt' ? 'comment' : type === 'agent' ? 'hubot' : type === 'mcp_tool' ? 'plug' : 'terminal');

// ---------------------------------------------------------------- sidebar

export function HealthList(props: { view: HealthView | null; ui: UiState; onUi: OnUi; now: number }) {
  const { view, ui, onUi, now } = props;
  const h = healthUi(ui);
  // Without a workspace folder every project is shown.
  const ws = view?.workspace !== false;
  const mine = !h.all && ws;
  return (
    <>
      <div class="segmented" role="tablist" aria-label="Projects" onKeyDown={onTablistKey}>
        <button
          role="tab"
          aria-selected={mine}
          class={mine ? 'on' : ''}
          disabled={!ws}
          title={ws ? 'Sessions of the projects in this workspace' : 'Open a folder to limit this to its projects'}
          onClick={() => setH(ui, onUi, { all: false })}
        >
          This workspace
        </button>
        <button role="tab" aria-selected={!mine} class={!mine ? 'on' : ''} title="Sessions of every project" onClick={() => setH(ui, onUi, { all: true })}>
          All projects
        </button>
      </div>
      <div class="segmented" role="tablist" aria-label="Time range" onKeyDown={onTablistKey}>
        {HEALTH_RANGES.map((d) => (
          <button role="tab" aria-selected={h.days === d} class={h.days === d ? 'on' : ''} title={`Sessions active in ${rangeText(d)}`} onClick={() => setH(ui, onUi, { days: d })}>
            {rangeLabel(d)}
          </button>
        ))}
      </div>
      <label class="search">
        <Icon name="search" />
        <input
          placeholder={h.tab === 'hooks' ? 'Filter hooks (or “failing”)' : h.tab === 'mcp' ? 'Filter servers' : 'Filter problems'}
          aria-label={h.tab === 'hooks' ? 'Filter hooks; type failing for the hooks with failed runs' : h.tab === 'mcp' ? 'Filter MCP servers' : 'Filter problems'}
          value={ui.search}
          onInput={(e) => onUi({ search: (e.target as HTMLInputElement).value })}
        />
      </label>
      {!view ? (
        <div class="run-list">
          <div class="muted pad">Reading transcripts…</div>
        </div>
      ) : h.tab === 'hooks' ? (
        <HookListBody view={view} ui={ui} onUi={onUi} now={now} />
      ) : h.tab === 'mcp' ? (
        <McpListBody view={view} ui={ui} onUi={onUi} now={now} />
      ) : (
        <ProblemListBody view={view} ui={ui} onUi={onUi} now={now} />
      )}
    </>
  );
}

function ProblemListBody({ view, ui, onUi, now }: { view: HealthView; ui: UiState; onUi: OnUi; now: number }) {
  const h = healthUi(ui);
  const shown = filterProblems(view.problems, ui);
  const groups = PROBLEM_KINDS.map((kind) => ({ kind, list: shown.filter((g) => g.kind === kind) })).filter((g) => g.list.length);
  const ordered = groups.flatMap((g) => g.list);
  const active = ordered.find((g) => g.id === h.problem);
  const listbox = useListbox({ prefix: 'hp', label: 'Problems', keys: ordered.map((g) => g.id), active: active?.id, onSelect: (i) => setH(ui, onUi, { problem: ordered[i].id }) });
  if (!ordered.length) {
    return (
      <div class="run-list">
        <div class="muted pad">{view.problems.length ? 'No problems match.' : view.progress.loading ? 'Reading transcripts…' : `No problems in ${rangeText(view.days)}.`}</div>
      </div>
    );
  }
  return (
    <div class="run-list" {...listbox}>
      {groups.map(({ kind, list }) => (
        <div key={kind} role="group" aria-labelledby={`hp-group-${kind}`}>
          <div class="group-head" id={`hp-group-${kind}`} role="presentation" title={KIND_HELP[kind]}>
            <span class="ellipsis">{PROBLEM_KIND_LABEL[kind]}</span>
            <span class="grow" />
            <span class="count-plain">{fmtCount(list.reduce((n, g) => n + g.count, 0))}</span>
          </div>
          {list.map((g) => (
            <div
              key={g.id}
              id={optionId('hp', g.id)}
              class={`run-card ${g === active ? 'selected' : ''}`}
              role="option"
              aria-selected={g === active}
              title={g.title}
              onClick={() => setH(ui, onUi, { problem: g.id })}
            >
              <div class="run-card-top">
                <Icon name={KIND_ICON[g.kind]} class={g.kind === 'api' || g.kind === 'tool' ? 'tone-err' : 'tone-warn'} />
                <span class="run-card-name">{problemLabel(g)}</span>
                <span class="run-card-time">
                  <When at={g.lastAt} now={now} />
                </span>
              </div>
              <div class="run-card-meta">
                <span>{fmtCount(g.count)}×</span>
                {g.sessions > 1 && <span>{plural(g.sessions, 'session')}</span>}
                <span class="ellipsis">{g.title}</span>
              </div>
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

function HookListBody({ view, ui, onUi, now }: { view: HealthView; ui: UiState; onUi: OnUi; now: number }) {
  const h = healthUi(ui);
  const hooks = filterHooks(view.hooks.hooks, ui);
  const unmatched = filterUnmatched(view.hooks.unmatched, ui);
  const events = [...new Set(hooks.map((x) => x.event))];
  const groups = events.map((event) => ({ event, list: hooks.filter((x) => x.event === event) }));
  const keys = [...groups.flatMap((g) => g.list.map((x) => x.id)), ...unmatched.map((u) => u.key)];
  const listbox = useListbox({
    prefix: 'hh',
    label: 'Hooks',
    keys,
    active: h.hook && keys.includes(h.hook) ? h.hook : undefined,
    onSelect: (i) => setH(ui, onUi, { hook: keys[i] }),
  });
  if (!keys.length) {
    return (
      <div class="run-list">
        <div class="muted pad">{view.hooks.hooks.length || view.hooks.unmatched.length ? 'No hooks match.' : 'No hooks configured in the settings files read here.'}</div>
      </div>
    );
  }
  const card = (key: string, name: string, icon: string, runs: HookRunStats | undefined, meta: preact.ComponentChildren, title: string) => (
    <div
      key={key}
      id={optionId('hh', key)}
      class={`run-card ${h.hook === key ? 'selected' : ''}`}
      role="option"
      aria-selected={h.hook === key}
      title={title}
      onClick={() => setH(ui, onUi, { hook: key })}
    >
      <div class="run-card-top">
        <Icon name={icon} class={runs?.failures ? 'tone-err' : runs?.count ? 'tone-ok' : 'muted'} />
        <span class="run-card-name mono">{name}</span>
        <span class="run-card-time">{runs?.lastAt ? <When at={runs.lastAt} now={now} /> : ''}</span>
      </div>
      <div class="run-card-meta">
        {meta}
        {runs ? <span>{runs.failures ? `${fmtCount(runs.failures)}/${fmtCount(runs.count)} failed` : plural(runs.count, 'run')}</span> : <span>no runs recorded</span>}
      </div>
    </div>
  );
  return (
    <div class="run-list" {...listbox}>
      {groups.map(({ event, list }) => (
        <div key={event} role="group" aria-labelledby={`hh-group-${event}`}>
          <div class="group-head" id={`hh-group-${event}`} role="presentation">
            <span class="ellipsis">{event}</span>
            <span class="grow" />
            <span class="count-plain">{fmtCount(list.length)}</span>
          </div>
          {list.map((x) =>
            card(
              x.id,
              hookName(x),
              hookIcon(x.type),
              x.runs,
              <>
                <span>{x.plugin ? `Plugin ${x.plugin}` : HOOK_SOURCE_LABEL[x.source]}</span>
                {x.matcher && <span class="ellipsis mono">{x.matcher}</span>}
              </>,
              `${x.event}${x.matcher ? ` (${x.matcher})` : ''}: ${hookName(x)}`,
            ),
          )}
        </div>
      ))}
      {unmatched.length > 0 && (
        <div role="group" aria-labelledby="hh-group-unmatched">
          <div class="group-head" id="hh-group-unmatched" role="presentation" title="Runs recorded in transcripts that no hook in the settings files read here matches">
            <span class="ellipsis">Runs of other hooks</span>
            <span class="grow" />
            <span class="count-plain">{fmtCount(unmatched.length)}</span>
          </div>
          {unmatched.map((u) => card(u.key, u.command || '(no command recorded)', 'question', u.stats, <span>{u.event}</span>, `${u.event}: ${u.command}`))}
        </div>
      )}
    </div>
  );
}

function McpListBody({ view, ui, onUi, now }: { view: HealthView; ui: UiState; onUi: OnUi; now: number }) {
  const h = healthUi(ui);
  const shown = filterServers(view.mcp.servers, ui);
  const groups = MCP_ORDER.map((status) => ({ status, list: shown.filter((s) => s.status === status) })).filter((g) => g.list.length);
  const ordered = groups.flatMap((g) => g.list);
  const active = ordered.find((s) => s.id === h.server);
  const listbox = useListbox({ prefix: 'hm', label: 'MCP servers', keys: ordered.map((s) => s.id), active: active?.id, onSelect: (i) => setH(ui, onUi, { server: ordered[i].id }) });
  if (!ordered.length) {
    return (
      <div class="run-list">
        <div class="muted pad">{view.mcp.servers.length ? 'No servers match.' : 'No MCP servers configured or seen.'}</div>
      </div>
    );
  }
  return (
    <div class="run-list" {...listbox}>
      {groups.map(({ status, list }) => (
        <div key={status} role="group" aria-labelledby={`hm-group-${status}`}>
          <div class="group-head" id={`hm-group-${status}`} role="presentation" title={MCP_STATUS[status].help}>
            <span class="ellipsis">{MCP_STATUS[status].label}</span>
            <span class="grow" />
            <span class="count-plain">{fmtCount(list.length)}</span>
          </div>
          {list.map((s) => (
            <div
              key={s.id}
              id={optionId('hm', s.id)}
              class={`run-card ${s === active ? 'selected' : ''} ${s.status === 'unknown' ? 'dim' : ''}`}
              role="option"
              aria-selected={s === active}
              title={s.target ? `${s.name}: ${s.target}` : s.name}
              onClick={() => setH(ui, onUi, { server: s.id })}
            >
              <div class="run-card-top">
                <Icon name={MCP_STATUS[s.status].icon} class={`tone-${MCP_STATUS[s.status].tone}`} />
                <span class="run-card-name">{s.name}</span>
                <span class="run-card-time">{s.lastConnectedAt ? <When at={s.lastConnectedAt} now={now} /> : ''}</span>
              </div>
              <div class="run-card-meta">
                <span>{typeText(s.type)}</span>
                {s.tools !== undefined && <span>{plural(s.tools, 'tool')}</span>}
                <span class="ellipsis">{s.configured ? [...new Set(s.scopes.map((sc) => MCP_SCOPE_LABEL[sc.scope]))].join(', ') : 'not configured here'}</span>
              </div>
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------- main area

export function HealthMain(props: { view: HealthView | null; ui: UiState; onUi: OnUi; now: number }) {
  const { view, ui, onUi, now } = props;
  const h = healthUi(ui);
  useHealthFeed(h);
  if (!view) return <Empty icon="loading~spin" title="Reading transcripts…" />;
  const problem = h.tab === 'problems' ? view.problems.find((g) => g.id === h.problem) : undefined;
  const hook = h.tab === 'hooks' ? view.hooks.hooks.find((x) => x.id === h.hook) : undefined;
  const unmatched = h.tab === 'hooks' && !hook ? view.hooks.unmatched.find((x) => x.key === h.hook) : undefined;
  const server = h.tab === 'mcp' ? view.mcp.servers.find((s) => s.id === h.server) : undefined;
  const counts: Record<HealthTab, number> = { problems: view.totals.groups, hooks: view.hooks.hooks.length, mcp: view.mcp.servers.length };
  const alert: Record<HealthTab, boolean> = {
    problems: view.totals.last24h > 0,
    hooks: view.hooks.hooks.some((x) => x.runs?.failures) || view.hooks.unmatched.some((u) => u.stats.failures),
    mcp: view.mcp.servers.some((s) => s.status === 'failed' || s.status === 'needs-auth'),
  };
  const back = (p: Partial<HealthUi>) => setH(ui, onUi, p);
  let body;
  if (problem) body = <ProblemDetail g={problem} view={view} now={now} onBack={() => back({ problem: null })} onTab={(p) => back(p)} />;
  else if (hook) body = <HookDetail hook={hook} now={now} onBack={() => back({ hook: null })} />;
  else if (unmatched) body = <UnmatchedDetail u={unmatched} now={now} onBack={() => back({ hook: null })} />;
  else if (server) body = <McpDetail s={server} now={now} onBack={() => back({ server: null })} />;
  else if (h.tab === 'hooks') body = <HooksOverview view={view} now={now} onSelect={(id) => back({ hook: id })} />;
  else if (h.tab === 'mcp') body = <McpOverview view={view} now={now} onSelect={(id) => back({ server: id })} />;
  else body = <ProblemsOverview view={view} now={now} onSelect={(id) => back({ problem: id })} />;
  const p = view.progress;
  return (
    <section class="run health">
      <header class="run-header">
        <div class="run-title-row">
          <Icon name="pulse" class="tone-accent" />
          <h1>Health</h1>
          <span class="chip" title={view.allProjects || !view.projects.length ? 'Every project in the Claude projects folder' : view.projects.join(', ')}>
            {view.allProjects || !view.projects.length ? 'All projects' : 'This workspace'} · {rangeText(view.days)}
          </span>
          <span class="grow" />
          <button class="btn ghost" title="Read the settings files and transcripts again" onClick={() => post({ type: 'healthAction', action: 'refresh' })}>
            <Icon name="refresh" /> <span class="btn-label">Refresh</span>
          </button>
        </div>
        {p.loading && (
          <div class="banner" role="status">
            <Icon name="loading~spin" />
            <span>
              Reading transcripts… {p.bytesTotal ? `${Math.floor((p.bytesDone / p.bytesTotal) * 100)}%` : ''} <span class="muted">({fmtBytes(p.bytesDone)} of {fmtBytes(p.bytesTotal)} in {plural(p.files, 'file')})</span>
            </span>
          </div>
        )}
        {p.capped && (
          <div class="banner tone-warn">
            <Icon name="warning" />
            <span>Some transcripts have more records than are kept in memory: their oldest problems and hook runs are left out.</span>
          </div>
        )}
      </header>
      <nav class="tabs" role="tablist" aria-label="Health views" onKeyDown={onTablistKey}>
        {(['problems', 'hooks', 'mcp'] as const).map((t) => (
          <button role="tab" aria-selected={h.tab === t} class={h.tab === t ? 'on' : ''} onClick={() => setH(ui, onUi, { tab: t })}>
            <Icon name={TAB_ICON[t]} /> {TAB_LABEL[t]}{' '}
            <span class={`count ${alert[t] ? 'tone-bg-err' : ''}`} title={alert[t] ? (t === 'problems' ? `${fmtCount(view.totals.last24h)} in the last 24 hours` : 'Some have failures') : undefined}>
              {counts[t]}
            </span>
          </button>
        ))}
      </nav>
      <div class="tab-body health-body">{body}</div>
    </section>
  );
}

// ---------------------------------------------------------------- problems

function ProblemsOverview({ view, now, onSelect }: { view: HealthView; now: number; onSelect: (id: string) => void }) {
  const byKind = (k: ProblemKind) => view.problems.filter((g) => g.kind === k).reduce((n, g) => n + g.count, 0);
  return (
    <div class="health-pad">
      <p class="run-desc">
        Tool errors, permission denials, sandbox blocks, hook failures, MCP and API errors in the transcripts of {view.allProjects || !view.projects.length ? 'all projects' : 'this workspace’s projects'} from{' '}
        {rangeText(view.days)}, grouped by what went wrong (paths, numbers and ids left out). Suggested fixes are only applied when you choose them and confirm the change.
      </p>
      <div class="stats">
        <Stat label="Occurrences" value={fmtCount(view.totals.occurrences)} sub={plural(view.totals.groups, 'kind')} />
        <Stat label="Last 24 hours" value={fmtCount(view.totals.last24h)} />
        <Stat label="Sessions" value={fmtCount(view.totals.sessions)} title="Sessions with at least one problem" />
        {PROBLEM_KINDS.filter((k) => byKind(k) > 0).map((k) => (
          <Stat label={PROBLEM_KIND_LABEL[k]} value={fmtCount(byKind(k))} title={KIND_HELP[k]} />
        ))}
      </div>
      {!view.problems.length ? (
        <Empty icon={view.progress.loading ? 'loading~spin' : 'pass'} title={view.progress.loading ? 'Reading transcripts…' : 'No problems found'}>
          {view.progress.loading ? 'Large transcripts are read a slice at a time.' : `Nothing went wrong in the ${plural(view.progress.files, 'transcript')} from ${rangeText(view.days)}.`}
        </Empty>
      ) : (
        <table class="token-table health-table">
          <thead>
            <tr>
              <th>Problem</th>
              <th class="num">Count</th>
              <th class="num">Sessions</th>
              <th>Last seen</th>
              <th>Fix</th>
            </tr>
          </thead>
          <tbody>
            {view.problems.map((g) => (
              <tr key={g.id} onClick={() => onSelect(g.id)} title={g.title}>
                <td class="ellipsis">
                  <Icon name={KIND_ICON[g.kind]} class="muted" />{' '}
                  <button
                    type="button"
                    class="row-link"
                    onClick={(e) => {
                      e.stopPropagation();
                      onSelect(g.id);
                    }}
                  >
                    {problemLabel(g)}
                  </button>{' '}
                  <span class="muted">{g.title}</span>
                </td>
                <td class="num">{fmtCount(g.count)}</td>
                <td class="num">{fmtCount(g.sessions)}</td>
                <td>
                  <When at={g.lastAt} now={now} />
                </td>
                <td class="ellipsis muted">{fixLabel(g.fix)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

function fixLabel(f?: FixSuggestion): string {
  if (!f) return '';
  switch (f.kind) {
    case 'allowRule':
      return `Allow ${f.rules.join(', ')}`;
    case 'copyRule':
      return `Rule to review: ${f.rules.join(', ')}`;
    case 'sandboxNetwork':
      return `Sandbox: allow ${f.host}`;
    case 'sandboxFs':
      return 'Sandbox settings';
    case 'hook':
      return 'Open the hook';
    case 'mcp':
      return 'See the server';
    case 'hint':
      return f.text;
  }
}

function ProblemDetail({ g, view, now, onBack, onTab }: { g: ProblemGroup; view: HealthView; now: number; onBack: () => void; onTab: (p: Partial<HealthUi>) => void }) {
  return (
    <div class="health-pad">
      <div class="run-title-row">
        <Icon name={KIND_ICON[g.kind]} class={g.kind === 'api' || g.kind === 'tool' ? 'tone-err' : 'tone-warn'} />
        <h2 class="health-h2">{problemLabel(g)}</h2>
        <span class="chip" title={KIND_HELP[g.kind]}>
          {PROBLEM_KIND_LABEL[g.kind]}
        </span>
        <span class="grow" />
        <button class="link" onClick={onBack}>
          <Icon name="list-flat" /> All problems
        </button>
      </div>
      <p class="run-desc mono health-title">{g.title}</p>
      <div class="stats">
        <Stat label="Occurrences" value={fmtCount(g.count)} />
        <Stat label="Sessions" value={fmtCount(g.sessions)} />
        <Stat label="Last seen" value={g.lastAt ? fmtAgo(now - g.lastAt) : '–'} title={stamp(g.lastAt)} />
        <Stat label="First seen" value={g.firstAt ? fmtAgo(now - g.firstAt) : '–'} title={stamp(g.firstAt)} />
      </div>
      {g.projects.length > 0 && (
        <dl class="facts">
          <dt>{g.projects.length === 1 ? 'Project' : 'Projects'}</dt>
          <dd class="mono">{g.projects.join(', ')}</dd>
        </dl>
      )}
      <FixBox g={g} view={view} onTab={onTab} />
      <div class="act-label">{g.examples.length < g.count ? `Most recent ${fmtCount(g.examples.length)} of ${fmtCount(g.count)}` : g.count === 1 ? 'Occurrence' : 'Occurrences'}</div>
      <ul class="health-examples">
        {g.examples.map((ex) => (
          <Example key={ex.id} ex={ex} now={now} />
        ))}
      </ul>
    </div>
  );
}

function Example({ ex, now }: { ex: ProblemExample; now: number }) {
  return (
    <li class="health-example">
      <div class="health-example-head">
        <When at={ex.at} now={now} />
        {ex.sessionId && <span class="mono muted">session {shortId(ex.sessionId)}</span>}
        {ex.agentId && <span class="mono muted">agent {shortId(ex.agentId)}</span>}
        <span class="grow" />
        <button class="link" title={`Open the transcript at line ${ex.line}`} onClick={() => post({ type: 'healthAction', action: 'openExample', id: ex.id })}>
          <Icon name="go-to-file" /> Open transcript
        </button>
      </div>
      {ex.input && <pre class="cmd">{ex.input}</pre>}
      <pre class="error-block">{ex.message}</pre>
    </li>
  );
}

function FixBox({ g, view, onTab }: { g: ProblemGroup; view: HealthView; onTab: (p: Partial<HealthUi>) => void }) {
  const f = g.fix;
  const docs = (doc: 'sandbox' | 'permissions' | 'hooks' | 'mcp', label: string) => (
    <button class="btn ghost" onClick={() => post({ type: 'healthAction', action: 'openDocs', doc })}>
      <Icon name="link-external" /> {label}
    </button>
  );
  const settings = (
    <>
      {view.workspace && (
        <button class="btn" onClick={() => post({ type: 'healthAction', action: 'openSettings', scope: 'local' })} title=".claude/settings.local.json in this workspace (not committed)">
          <Icon name="go-to-file" /> Project local settings
        </button>
      )}
      {view.workspace && (
        <button class="btn ghost" onClick={() => post({ type: 'healthAction', action: 'openSettings', scope: 'project' })} title=".claude/settings.json in this workspace (shared)">
          <Icon name="go-to-file" /> Project settings
        </button>
      )}
      <button class="btn ghost" onClick={() => post({ type: 'healthAction', action: 'openSettings', scope: 'user' })} title="Your user settings">
        <Icon name="go-to-file" /> User settings
      </button>
    </>
  );
  let content;
  if (!f) {
    content = g.noFix ? (
      <p>
        <Icon name="info" /> No allow rule is suggested: {g.noFix}.
      </p>
    ) : (
      <p class="muted">No fix to suggest: open an occurrence to see what happened.</p>
    );
  } else if (f.kind === 'allowRule') {
    content = (
      <>
        <p>
          {f.rules.length === 1 ? 'This rule lets' : 'These rules let'} Claude Code run matching {f.tool} calls without asking:
        </p>
        <pre class="cmd">{f.rules.join('\n')}</pre>
        <div class="actions">
          <button class="btn primary" onClick={() => post({ type: 'healthAction', action: 'allowRule', group: g.id })}>
            <Icon name="check" /> Add allow rule…
          </button>
          {docs('permissions', 'Permission rules')}
        </div>
        <p class="muted health-note">You pick the settings file (project local by default) and confirm the exact change; the file is backed up first.</p>
      </>
    );
  } else if (f.kind === 'copyRule') {
    const text = f.rules.join('\n');
    content = (
      <>
        <p>
          <Icon name="warning" class="tone-warn" /> {f.warning}.
        </p>
        <pre class="cmd">{text}</pre>
        <div class="actions">
          <button class="btn" onClick={() => post({ type: 'copy', text })}>
            <Icon name="copy" /> Copy {f.rules.length === 1 ? 'rule' : 'rules'}
          </button>
          {settings}
          {docs('permissions', 'Permission rules')}
        </div>
        <p class="muted health-note">Allow rules go in the "allow" list under "permissions" in a settings file.</p>
      </>
    );
  } else if (f.kind === 'sandboxNetwork') {
    content = (
      <>
        <p>
          The sandbox blocked network access to <code>{f.host}</code>. If that host should be reachable, add it to <code>sandbox.network.allowedDomains</code> in a settings file.
        </p>
        <div class="actions">
          {settings}
          {docs('sandbox', 'Sandbox docs')}
        </div>
      </>
    );
  } else if (f.kind === 'sandboxFs') {
    content = (
      <>
        <p>
          The sandbox or the operating system refused {f.path ? <code>{f.path}</code> : 'a file or system operation'}. Sandboxed commands can write only inside the working folder (and the folders the
          sandbox settings allow); other operations need the sandbox settings, or the command run outside the sandbox.
        </p>
        <div class="actions">
          {settings}
          {docs('sandbox', 'Sandbox docs')}
        </div>
      </>
    );
  } else if (f.kind === 'hook') {
    content = (
      <>
        <p>A hook{f.event ? ` on ${f.event}` : ''} failed or blocked this step. Its output is in the occurrences below.</p>
        <div class="actions">
          {f.hookId ? (
            <button class="btn primary" onClick={() => post({ type: 'healthAction', action: 'openHook', id: f.hookId! })}>
              <Icon name="go-to-file" /> Open the hook’s configuration
            </button>
          ) : (
            <span class="muted">Its configuration was not found in the settings files read here (a plugin hook, or one removed since).</span>
          )}
          {f.hookId && view.hooks.hooks.find((x) => x.id === f.hookId)?.script && (
            <button class="btn" onClick={() => post({ type: 'healthAction', action: 'openHookScript', id: f.hookId! })}>
              <Icon name="file-code" /> Open its script
            </button>
          )}
          {f.hookId && (
            <button class="btn ghost" onClick={() => onTab({ tab: 'hooks', hook: f.hookId })}>
              <Icon name="symbol-event" /> Show in Hooks
            </button>
          )}
          {docs('hooks', 'Hooks docs')}
        </div>
      </>
    );
  } else if (f.kind === 'mcp') {
    const s = view.mcp.servers.find((x) => x.name === f.server);
    content = (
      <>
        <p>
          The MCP server <code>{f.server}</code>
          {g.cls === 'connection failed' ? ' failed to connect.' : ' returned an error.'}
          {s?.status === 'needs-auth' ? ' It needs authentication: run /mcp in Claude Code to sign in.' : ''}
        </p>
        <div class="actions">
          {s && (
            <button class="btn" onClick={() => onTab({ tab: 'mcp', server: s.id })}>
              <Icon name="plug" /> Show in MCP
            </button>
          )}
          {docs('mcp', 'MCP docs')}
        </div>
      </>
    );
  } else {
    content = <p>{f.text}</p>;
  }
  return (
    <div class="health-fix" role="region" aria-label="Suggested fix">
      <div class="act-label">Suggested fix</div>
      {content}
    </div>
  );
}

// ---------------------------------------------------------------- hooks

function HooksOverview({ view, now, onSelect }: { view: HealthView; now: number; onSelect: (id: string) => void }) {
  const hv = view.hooks;
  const runs = hv.hooks.reduce((n, x) => n + (x.runs?.count ?? 0), 0) + hv.unmatched.reduce((n, u) => n + u.stats.count, 0);
  const failures = hv.hooks.reduce((n, x) => n + (x.runs?.failures ?? 0), 0) + hv.unmatched.reduce((n, u) => n + u.stats.failures, 0);
  return (
    <div class="health-pad">
      <p class="run-desc">
        Every hook in the settings files Claude Code reads (managed, user, this workspace’s project and local settings, enabled plugins), with the runs recorded in {rangeText(view.days)}. Claude Code
        records every run of Stop hooks, but other hooks only when they print something, fail or are cancelled, so their quiet successful runs are not counted. Read-only:
        open the file to change a hook.
      </p>
      {hv.disabledBy && (
        <div class="banner tone-warn">
          <Icon name="circle-slash" />
          <span>disableAllHooks is set in {hv.disabledBy}: no hook runs.</span>
        </div>
      )}
      {hv.managedOnly && (
        <div class="banner tone-warn">
          <Icon name="shield" />
          <span>Managed settings set allowManagedHooksOnly: only managed hooks run.</span>
        </div>
      )}
      <div class="stats">
        <Stat label="Configured" value={fmtCount(hv.hooks.length)} />
        <Stat label="Runs recorded" value={fmtCount(runs)} />
        <Stat label="Failures" value={fmtCount(failures)} />
        <Stat label="Other hooks" value={fmtCount(hv.unmatched.length)} title="Hooks seen running in transcripts that no file read here configures (plugins, removed hooks)" />
      </div>
      {hv.hooks.length > 0 && (
        <table class="token-table health-table">
          <thead>
            <tr>
              <th>Event</th>
              <th>Hook</th>
              <th>Source</th>
              <th class="num">Runs</th>
              <th class="num">Failed</th>
              <th class="num">Avg</th>
              <th>Last run</th>
            </tr>
          </thead>
          <tbody>
            {hv.hooks.map((x) => (
              <tr key={x.id} onClick={() => onSelect(x.id)} title={hookName(x)}>
                <td>
                  {x.event}
                  {x.matcher && <span class="muted mono"> {x.matcher}</span>}
                </td>
                <td class="ellipsis">
                  <button
                    type="button"
                    class="row-link mono"
                    onClick={(e) => {
                      e.stopPropagation();
                      onSelect(x.id);
                    }}
                  >
                    {hookName(x)}
                  </button>
                </td>
                <td class="ellipsis">{x.plugin ? `Plugin ${x.plugin}` : HOOK_SOURCE_LABEL[x.source]}</td>
                <td class="num">{fmtCount(x.runs?.count ?? 0)}</td>
                <td class={`num ${x.runs?.failures ? 'tone-err' : ''}`}>{fmtCount(x.runs?.failures ?? 0)}</td>
                <td class="num">{x.runs?.avgMs !== undefined ? fmtMs(x.runs.avgMs) : '–'}</td>
                <td>
                  <When at={x.runs?.lastAt} now={now} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <div class="act-label">Settings files</div>
      <table class="token-table health-table">
        <tbody>
          {hv.sources.map((s) => (
            <tr>
              <td>{s.label}</td>
              <td class="ellipsis mono" title={s.file}>
                {s.display}
              </td>
              <td>{s.error ? <span class="tone-warn">{s.error}</span> : !s.exists ? <span class="muted">not present</span> : plural(s.hooks, 'hook')}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {!hv.hooks.length && !hv.unmatched.length && (
        <Empty icon="symbol-event" title="No hooks">
          Hooks are commands Claude Code runs on events (before a tool call, when a session starts, …), configured under "hooks" in a settings file.
        </Empty>
      )}
    </div>
  );
}

const fmtMs = (ms: number) => (ms < 1000 ? `${Math.round(ms)} ms` : fmtDuration(ms) || `${(ms / 1000).toFixed(1)} s`);

function HookDetail({ hook: x, now, onBack }: { hook: ConfiguredHook; now: number; onBack: () => void }) {
  return (
    <div class="health-pad">
      <div class="run-title-row">
        <Icon name={hookIcon(x.type)} class="tone-accent" />
        <h2 class="health-h2">{x.event}</h2>
        {x.matcher && <span class="chip mono">{x.matcher}</span>}
        <span class="chip">{x.plugin ? `Plugin ${x.plugin}` : HOOK_SOURCE_LABEL[x.source]}</span>
        <span class="grow" />
        <button class="link" onClick={onBack}>
          <Icon name="list-flat" /> All hooks
        </button>
      </div>
      <dl class="facts">
        <dt>Type</dt>
        <dd>{x.type}</dd>
        {x.command !== undefined && (
          <>
            <dt>{x.args ? 'Executable' : 'Command'}</dt>
            <dd>
              <pre class="cmd">{x.command}</pre>
            </dd>
          </>
        )}
        {x.args && (
          <>
            <dt>Arguments</dt>
            <dd>
              <pre class="cmd">{x.args.join('\n')}</pre>
            </dd>
          </>
        )}
        {x.url && (
          <>
            <dt>URL</dt>
            <dd class="mono">{x.url}</dd>
          </>
        )}
        {x.headerNames?.length ? (
          <>
            <dt>Headers</dt>
            <dd>
              {x.headerNames.map((n) => (
                <span class="chip mono">{n}</span>
              ))}{' '}
              <span class="muted">(values hidden)</span>
            </dd>
          </>
        ) : null}
        {x.server && (
          <>
            <dt>MCP tool</dt>
            <dd class="mono">
              {x.server} · {x.tool}
            </dd>
          </>
        )}
        {x.prompt && (
          <>
            <dt>Prompt</dt>
            <dd>
              <pre class="cmd">{x.prompt}</pre>
            </dd>
          </>
        )}
        {x.if && (
          <>
            <dt>Only if</dt>
            <dd class="mono">{x.if}</dd>
          </>
        )}
        <dt>Timeout</dt>
        <dd>{x.timeout !== undefined ? `${x.timeout} s` : <span class="muted">default</span>}</dd>
        {(x.async || x.asyncRewake || x.once) && (
          <>
            <dt>Flags</dt>
            <dd>
              {x.async && <span class="chip">async</span>} {x.asyncRewake && <span class="chip">asyncRewake</span>} {x.once && <span class="chip">once</span>}
            </dd>
          </>
        )}
        {x.script && (
          <>
            <dt>Script</dt>
            <dd>
              <button class="link mono" onClick={() => post({ type: 'healthAction', action: 'openHookScript', id: x.id })}>
                <Icon name="file-code" /> {x.script}
              </button>
            </dd>
          </>
        )}
        <dt>Defined in</dt>
        <dd>
          <button class="link mono" title={x.file} onClick={() => post({ type: 'healthAction', action: 'openHook', id: x.id })}>
            <Icon name="go-to-file" /> {x.display}
            {x.line ? `:${x.line}` : ''}
          </button>
        </dd>
      </dl>
      <RunsBlock stats={x.runs} now={now} />
    </div>
  );
}

function UnmatchedDetail({ u, now, onBack }: { u: UnmatchedHookRuns; now: number; onBack: () => void }) {
  return (
    <div class="health-pad">
      <div class="run-title-row">
        <Icon name="question" class="muted" />
        <h2 class="health-h2">{u.event}</h2>
        <span class="chip">not in the files read here</span>
        <span class="grow" />
        <button class="link" onClick={onBack}>
          <Icon name="list-flat" /> All hooks
        </button>
      </div>
      <p class="run-desc">
        Transcripts recorded these runs, but no hook in the settings files read here has the same event and command: a plugin hook whose plugin folder is not readable from here, a hook removed or
        changed since, or one configured for another folder.
      </p>
      <div class="act-label">Command</div>
      <pre class="cmd">{u.command || '(not recorded)'}</pre>
      <RunsBlock stats={u.stats} now={now} />
    </div>
  );
}

function RunsBlock({ stats, now }: { stats?: HookRunStats; now: number }) {
  if (!stats) return <p class="muted">No runs recorded in the range (Claude Code does not record quiet successful runs of most hooks).</p>;
  return (
    <>
      <div class="stats">
        <Stat label="Runs" value={fmtCount(stats.count)} />
        <Stat label="Failed" value={fmtCount(stats.failures)} />
        <Stat label="Average" value={stats.avgMs !== undefined ? fmtMs(stats.avgMs) : '–'} />
        <Stat label="Slowest" value={stats.maxMs !== undefined ? fmtMs(stats.maxMs) : '–'} />
        <Stat label="Last run" value={stats.lastAt ? fmtAgo(now - stats.lastAt) : '–'} title={stamp(stats.lastAt)} />
      </div>
      <div class="act-label">Recent runs</div>
      <ul class="health-examples">
        {stats.recent.map((r, i) => (
          <RunItem key={`${r.exampleId}-${i}`} r={r} now={now} />
        ))}
      </ul>
    </>
  );
}

function RunItem({ r, now }: { r: HookRun; now: number }) {
  const s = RUN_STATUS[r.status];
  return (
    <li class="health-example">
      <div class="health-example-head">
        <span class={`pill tone-${s.tone}`}>
          <Icon name={s.icon} />
          {s.label}
        </span>
        <When at={r.at} now={now} />
        {r.hookName && <span class="mono muted">{r.hookName}</span>}
        {r.exitCode !== undefined && <span class="muted">exit {r.exitCode}</span>}
        {r.durationMs !== undefined && <span class="muted">{fmtMs(r.durationMs)}</span>}
        {r.sessionId && <span class="mono muted">session {shortId(r.sessionId)}</span>}
        <span class="grow" />
        <button class="link" onClick={() => post({ type: 'healthAction', action: 'openExample', id: r.exampleId })}>
          <Icon name="go-to-file" /> Open transcript
        </button>
      </div>
      {r.output && <pre class={r.status === 'ok' ? 'cmd' : 'error-block'}>{r.output}</pre>}
    </li>
  );
}

// ---------------------------------------------------------------- MCP

function McpOverview({ view, now, onSelect }: { view: HealthView; now: number; onSelect: (id: string) => void }) {
  const m = view.mcp;
  const by = (s: McpStatus) => m.servers.filter((x) => x.status === s).length;
  return (
    <div class="health-pad">
      <p class="run-desc">
        MCP servers configured in ~/.claude.json (user and per-project), the workspace’s .mcp.json, enabled plugins and managed settings, and how they fared in the sessions of {rangeText(view.days)}.
        Environment values, header values and tokens are never shown. Read-only.
      </p>
      <div class="stats">
        <Stat label="Servers" value={fmtCount(m.servers.length)} />
        <Stat label="Connected" value={fmtCount(by('connected'))} />
        <Stat label="Failed" value={fmtCount(by('failed'))} />
        <Stat label="Needs sign-in" value={fmtCount(by('needs-auth'))} />
        <Stat label="Tool calls" value={fmtCount(m.servers.reduce((n, s) => n + s.calls, 0))} sub={plural(m.servers.reduce((n, s) => n + s.callErrors, 0), 'error')} />
      </div>
      {m.servers.length > 0 && (
        <table class="token-table health-table">
          <thead>
            <tr>
              <th>Server</th>
              <th>Status</th>
              <th>Type</th>
              <th class="num">Tools</th>
              <th class="num">Calls</th>
              <th>Last connected</th>
            </tr>
          </thead>
          <tbody>
            {m.servers.map((s) => (
              <tr key={s.id} onClick={() => onSelect(s.id)} title={s.target}>
                <td class="ellipsis">
                  <button
                    type="button"
                    class="row-link"
                    onClick={(e) => {
                      e.stopPropagation();
                      onSelect(s.id);
                    }}
                  >
                    {s.name}
                  </button>
                </td>
                <td class={`tone-${MCP_STATUS[s.status].tone}`}>
                  <Icon name={MCP_STATUS[s.status].icon} /> {MCP_STATUS[s.status].label}
                </td>
                <td>{typeText(s.type)}</td>
                <td class="num">{s.tools !== undefined ? fmtCount(s.tools) : '–'}</td>
                <td class="num">
                  {fmtCount(s.calls)}
                  {s.callErrors ? <span class="tone-err"> ({fmtCount(s.callErrors)} failed)</span> : ''}
                </td>
                <td>
                  <When at={s.lastConnectedAt} now={now} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <div class="act-label">Configuration files</div>
      <table class="token-table health-table">
        <tbody>
          {m.sources.map((s) => (
            <tr>
              <td>{s.label}</td>
              <td class="ellipsis mono" title={s.file}>
                {s.display}
              </td>
              <td>{s.error ? <span class="tone-warn">{s.error}</span> : !s.exists ? <span class="muted">not present</span> : plural(s.servers, 'server')}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function McpDetail({ s, now, onBack }: { s: McpServerView; now: number; onBack: () => void }) {
  const st = MCP_STATUS[s.status];
  return (
    <div class="health-pad">
      <div class="run-title-row">
        <Icon name="plug" class="tone-accent" />
        <h2 class="health-h2">{s.name}</h2>
        <span class={`pill tone-${st.tone}`} title={st.help}>
          <Icon name={st.icon} />
          {st.label}
        </span>
        {s.type !== '?' && <span class="chip">{s.type}</span>}
        <span class="grow" />
        <button class="link" onClick={onBack}>
          <Icon name="list-flat" /> All servers
        </button>
      </div>
      {s.needsAuth && (
        <div class="banner tone-warn">
          <Icon name="key" />
          <span>
            Needs authentication {s.needsAuth.from === 'cache' ? '(Claude Code’s sign-in cache)' : '(reported by a session)'}
            {s.needsAuth.at ? `, ${fmtAgo(now - s.needsAuth.at)}` : ''}: run /mcp in Claude Code to sign in.
          </span>
        </div>
      )}
      <div class="stats">
        <Stat label="Last connected" value={s.lastConnectedAt ? fmtAgo(now - s.lastConnectedAt) : '–'} title={stamp(s.lastConnectedAt)} />
        <Stat label="Tools" value={s.tools !== undefined ? fmtCount(s.tools) : '–'} title="Tools it offered in the most recent session that listed them" />
        <Stat label="Calls" value={fmtCount(s.calls)} sub={s.callErrors ? `${fmtCount(s.callErrors)} failed` : undefined} />
      </div>
      <dl class="facts">
        {s.target && (
          <>
            <dt>{s.type === 'stdio' ? 'Command' : 'URL'}</dt>
            <dd>
              <pre class="cmd">{s.target}</pre>
            </dd>
          </>
        )}
        {s.envNames?.length ? (
          <>
            <dt>Environment</dt>
            <dd>
              {s.envNames.map((n) => (
                <span class="chip mono">{n}</span>
              ))}{' '}
              <span class="muted">(values hidden)</span>
            </dd>
          </>
        ) : null}
        {s.headerNames?.length ? (
          <>
            <dt>Headers</dt>
            <dd>
              {s.headerNames.map((n) => (
                <span class="chip mono">{n}</span>
              ))}{' '}
              <span class="muted">(values hidden)</span>
            </dd>
          </>
        ) : null}
        <dt>Configured in</dt>
        <dd>
          {s.scopes.length ? (
            <ul class="health-scopes">
              {s.scopes.slice(0, MAX_SCOPES_SHOWN).map((sc, index) => (
                <li>
                  <span class="chip">{MCP_SCOPE_LABEL[sc.scope]}</span>{' '}
                  <button class="link mono" title={sc.file} onClick={() => post({ type: 'healthAction', action: 'openMcpSource', id: s.id, index })}>
                    <Icon name="go-to-file" /> {sc.display}
                    {sc.line ? `:${sc.line}` : ''}
                  </button>
                  {sc.project && <span class="muted mono"> for {sc.project}</span>}
                </li>
              ))}
              {s.scopes.length > MAX_SCOPES_SHOWN && <li class="muted">… and {s.scopes.length - MAX_SCOPES_SHOWN} more</li>}
            </ul>
          ) : (
            <span class="muted">No file read here: seen only in transcripts (another tool, a plugin whose folder is not readable, or a removed server).</span>
          )}
        </dd>
        {s.lastConnectedSession && (
          <>
            <dt>Last session</dt>
            <dd class="mono">{s.lastConnectedSession}</dd>
          </>
        )}
        {s.projects.length > 0 && (
          <>
            <dt>Used in</dt>
            <dd class="mono">{s.projects.join(', ')}</dd>
          </>
        )}
      </dl>
      {s.lastError && (
        <>
          <div class="act-label">
            Last error{s.lastError.at ? ` · ${fmtAgo(now - s.lastError.at)}` : ''}
            {s.lastError.code ? ` · ${s.lastError.code}` : ''}
          </div>
          <pre class="error-block">{s.lastError.message}</pre>
        </>
      )}
      <div class="actions">
        <button class="btn ghost" onClick={() => post({ type: 'healthAction', action: 'openDocs', doc: 'mcp' })}>
          <Icon name="link-external" /> MCP docs
        </button>
      </div>
    </div>
  );
}
