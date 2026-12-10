// The Workflows section's Library: workflow scripts grouped by file name (saved workflows of the
// project and the user, and the run scripts Claude Code keeps per session), with each run and the
// args it used. Actions go to the host by script id; it resolves them again and confirms runs.
import type { ControlRequestState, RunView } from '../../shared/protocol';
import { groupRunTarget, type LibraryGroup, type LibraryRun, type LibraryScript, type LibraryView } from '../../shared/library';
import { fmtAgo, fmtClock, fmtDuration } from '../../shared/format';
import { optionId } from '../a11y';
import { onTablistKey, useListbox } from '../hooks';
import { post, type UiState } from '../vscode';
import { Empty, Icon, Stat, StatusPill } from './common';
import { RequestBanner } from './RunPanel';

const SOURCE: Record<LibraryScript['source'], { label: string; icon: string; title: string }> = {
  project: { label: 'Project', icon: 'repo', title: 'A saved workflow of this workspace folder (.claude/workflows/)' },
  user: { label: 'User', icon: 'account', title: 'One of your saved workflows (workflows/ in the Claude config folder), for every project' },
  session: { label: 'Run copy', icon: 'history', title: "The copy of the script Claude Code kept for a run (in the session's folder)" },
};

export function filterLibrary(view: LibraryView | null, search: string): LibraryGroup[] {
  const q = search.trim().toLowerCase();
  const groups = view?.groups ?? [];
  return q
    ? groups.filter((g) => g.name.toLowerCase().includes(q) || (g.description ?? '').toLowerCase().includes(q) || g.scripts.some((s) => s.metaName?.toLowerCase().includes(q)))
    : groups;
}

/** Runs / Library switch at the top of the Workflows sidebar. */
export function RunsViewTabs({ view, onView }: { view: 'runs' | 'library'; onView: (v: 'runs' | 'library') => void }) {
  return (
    <div class="segmented lib-switch" role="tablist" aria-label="Workflows view" onKeyDown={onTablistKey}>
      {(['runs', 'library'] as const).map((v) => (
        <button
          role="tab"
          aria-selected={view === v}
          class={view === v ? 'on' : ''}
          onClick={() => onView(v)}
          title={v === 'runs' ? 'Workflow runs' : 'Saved workflows and run scripts, by workflow name, with the args each run used'}
        >
          <Icon name={v === 'runs' ? 'type-hierarchy' : 'library'} /> {v === 'runs' ? 'Runs' : 'Library'}
        </button>
      ))}
    </div>
  );
}

export function LibraryList(props: { view: LibraryView | null; ui: UiState; now: number; onUi: (p: Partial<UiState>) => void; onSelect: (name: string) => void }) {
  const { view, ui, now } = props;
  const shown = filterLibrary(view, ui.search);
  const listbox = useListbox({
    prefix: 'lib',
    label: 'Workflows in the library',
    keys: shown.map((g) => g.name),
    active: ui.libraryName ?? undefined,
    onSelect: (i) => props.onSelect(shown[i].name),
  });
  return (
    <>
      <label class="search">
        <Icon name="search" />
        <input placeholder="Filter workflows" aria-label="Filter workflows" value={ui.search} onInput={(e) => props.onUi({ search: (e.target as HTMLInputElement).value })} />
      </label>
      {!view ? (
        <div class="run-list">
          <div class="muted pad">Loading…</div>
        </div>
      ) : shown.length ? (
        <div class="run-list" {...listbox}>
          {shown.map((g) => {
            const saved = g.scripts.filter((s) => s.source !== 'session');
            const selected = g.name === ui.libraryName;
            return (
              <div id={optionId('lib', g.name)} key={g.name} class={`run-card ${selected ? 'selected' : ''}`} role="option" aria-selected={selected} onClick={() => props.onSelect(g.name)}>
                <div class="run-card-top">
                  <Icon name={saved.length ? 'bookmark' : 'file-code'} />
                  <span class="run-card-name">{g.name}</span>
                  <span class="run-card-time">{g.lastAt ? fmtAgo(now - g.lastAt) : ''}</span>
                </div>
                <div class="run-card-meta">
                  {saved.map((s) => (
                    <span class="chip" title={SOURCE[s.source].title}>
                      {SOURCE[s.source].label}
                    </span>
                  ))}
                  <span>
                    {g.runs.length} run{g.runs.length === 1 ? '' : 's'}
                  </span>
                  <span>
                    {g.scripts.length} script{g.scripts.length === 1 ? '' : 's'}
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        <div class="run-list">
          <div class="muted pad">{view.groups.length ? 'No workflows match.' : 'No workflow scripts found.'}</div>
        </div>
      )}
    </>
  );
}

/** Where the Library reads from, when no workflow is selected. */
export function LibraryOverview({ view }: { view: LibraryView | null }) {
  if (!view) return <Empty icon="loading~spin" title="Reading workflow scripts…" />;
  const saved = view.groups.reduce((n, g) => n + g.scripts.filter((s) => s.source !== 'session').length, 0);
  return (
    <Empty icon="library" title={view.groups.length ? 'Select a workflow' : 'No workflow scripts yet'}>
      <p>
        {saved} saved workflow{saved === 1 ? '' : 's'} and the scripts of past runs, grouped by workflow name. Saved workflows are read from{' '}
        {view.folders.map((f, i) => (
          <>
            {i ? (i === view.folders.length - 1 ? ' and ' : ', ') : ''}
            <code>{f}</code>
          </>
        ))}
        .
      </p>
      {view.truncated && <p>Only the newest sessions' scripts are listed.</p>}
    </Empty>
  );
}

const argsText = (r: LibraryRun) =>
  r.argsTooLarge ? 'too large to show' : r.args === undefined ? (r.tracked ? 'unknown' : 'unknown (run not tracked)') : r.args === '' ? 'none' : r.args;

export function LibraryPanel(props: { group: LibraryGroup; requests: ControlRequestState[]; runs: RunView[]; now: number; onRun: (runId: string) => void; onBack: () => void }) {
  const { group: g, now } = props;
  const paths = new Set(g.scripts.map((s) => s.path));
  const runIds = new Set(g.runs.map((r) => r.runId));
  const reqs = props.requests.filter((q) => now - q.updatedAt < 120_000 && ((q.action === 'run' && q.scriptPath && paths.has(q.scriptPath)) || (q.runId && runIds.has(q.runId))));
  const saved = g.scripts.filter((s) => s.source !== 'session');
  const target = groupRunTarget(g);
  const runnable = target && !target.blocked ? target : undefined;
  const runTitle = runnable
    ? `Start a new run of ${runnable.display} (${SOURCE[runnable.source].label.toLowerCase()} workflow), with args you give (asks, then confirms)`
    : target?.blocked
      ? `Cannot be run from here: ${target.blocked}`
      : saved.length
        ? 'Several saved workflows have this name: use the Run button of the one you want under Scripts'
        : 'Only saved workflows can be started as new runs; use "Run again" on a run';
  const byScript = new Map(g.scripts.map((s) => [s.id, s]));
  const tracked = new Map(props.runs.map((r) => [r.runId, r]));
  return (
    <section class="run">
      <header class="run-header">
        <div class="run-title-row">
          <h1>{g.name}</h1>
          {saved.map((s) => (
            <span class="chip" title={SOURCE[s.source].title}>
              <Icon name={SOURCE[s.source].icon} /> {SOURCE[s.source].label}
            </span>
          ))}
        </div>
        {g.description && <p class="run-desc">{g.description}</p>}
        <div class="run-ids">
          <button class="link" onClick={props.onBack}>
            <Icon name="arrow-left" /> All workflows
          </button>
        </div>
        <div class="stats">
          <Stat label="Runs" value={String(g.runs.length)} sub={g.runs.some((r) => r.status === 'running') ? 'running' : undefined} />
          <Stat label="Scripts" value={String(g.scripts.length)} sub={saved.length ? `${saved.length} saved` : undefined} />
          <Stat label="Last" value={g.lastAt ? fmtAgo(now - g.lastAt) : '–'} />
        </div>
        <div class="actions">
          <button
            class="btn primary"
            disabled={!runnable}
            title={runTitle}
            onClick={() => runnable && post({ type: 'libraryAction', action: 'run', scriptId: runnable.id })}
          >
            <Icon name="play" /> Run with args…
          </button>
          {runnable && (
            <button class="btn ghost" onClick={() => post({ type: 'libraryAction', action: 'open', scriptId: runnable.id })}>
              <Icon name="go-to-file" /> <span class="btn-label">Open script</span>
            </button>
          )}
        </div>
        {reqs.map((q) => (
          <RequestBanner req={q} />
        ))}
      </header>
      <div class="tab-body lib-body">
        <div class="act-label">Scripts</div>
        <table class="token-table lib-table">
          <thead>
            <tr>
              <th>Kind</th>
              <th>File</th>
              <th>Modified</th>
              <th>
                <span class="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {g.scripts.map((s) => (
              <tr key={s.id}>
                <td>
                  <span class="chip" title={SOURCE[s.source].title}>
                    {SOURCE[s.source].label}
                  </span>
                  {s.blocked && (
                    <span class="chip tone-warn" title={`Cannot be run from here: ${s.blocked}`}>
                      <Icon name="warning" />
                    </span>
                  )}
                </td>
                <td class="ellipsis mono" title={s.metaName ? `${s.path}\nmeta name: ${s.metaName}` : s.path}>
                  {s.display}
                  {s.metaName && <span class="muted"> · meta name “{s.metaName}”</span>}
                </td>
                <td class="muted">{s.mtime ? fmtAgo(now - s.mtime) : '–'}</td>
                <td class="row-actions">
                  <button class="icon-btn" title="Open the script" aria-label={`Open ${s.display}`} onClick={() => post({ type: 'libraryAction', action: 'open', scriptId: s.id })}>
                    <Icon name="go-to-file" />
                  </button>
                  <button class="icon-btn" title="Compare with another version of the script (diff editor)" aria-label={`Diff ${s.display} with…`} onClick={() => post({ type: 'libraryAction', action: 'diff', scriptId: s.id })}>
                    <Icon name="diff" />
                  </button>
                  {s.source !== 'session' && (
                    <button
                      class="icon-btn"
                      disabled={!!s.blocked}
                      title={s.blocked ? `Cannot be run from here: ${s.blocked}` : 'Run with args… (asks for the args, then confirms)'}
                      aria-label={`Run ${s.display} with args`}
                      onClick={() => post({ type: 'libraryAction', action: 'run', scriptId: s.id })}
                    >
                      <Icon name="play" />
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <div class="act-label">Runs</div>
        {g.runs.length ? (
          <table class="token-table lib-table lib-runs">
            <thead>
              <tr>
                <th>Status</th>
                <th>Started</th>
                <th>Took</th>
                <th>Args</th>
                <th>
                  <span class="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {g.runs.map((r) => {
                const script = r.scriptId ? byScript.get(r.scriptId) : undefined;
                const run = tracked.get(r.runId);
                const args = argsText(r);
                return (
                  <tr key={r.runId}>
                    <td>{r.status ? <StatusPill status={r.status} /> : <span class="muted">not tracked</span>}</td>
                    <td title={r.runId}>
                      {r.startedAt ? fmtClock(r.startedAt) : '–'} <span class="muted mono">{r.runId.slice(-8)}</span>
                    </td>
                    <td class="muted">{r.startedAt && r.endedAt ? fmtDuration(r.endedAt - r.startedAt) : r.status === 'running' && r.startedAt ? fmtDuration(now - r.startedAt) : '–'}</td>
                    <td class={`ellipsis ${r.args ? 'mono' : 'muted'}`} title={r.argsTruncated ? `${args} (clipped)` : args}>
                      {args}
                    </td>
                    <td class="row-actions">
                      {run && (
                        <button class="icon-btn" title="Show the run" aria-label={`Show run ${r.runId}`} onClick={() => props.onRun(r.runId)}>
                          <Icon name="eye" />
                        </button>
                      )}
                      <button
                        class="icon-btn"
                        disabled={!script || r.status === 'running' || r.status === 'stalled'}
                        title={!script ? "The run's script is gone" : r.status === 'running' || r.status === 'stalled' ? 'Still running' : 'Run again: restart this run from scratch with the args it used (confirms first)'}
                        aria-label={`Run ${r.runId} again`}
                        onClick={() => script && post({ type: 'libraryAction', action: 'rerun', scriptId: script.id })}
                      >
                        <Icon name="debug-restart" />
                      </button>
                      <button
                        class="icon-btn"
                        disabled={!script || r.status === 'running' || r.status === 'stalled'}
                        title={!script ? "The run's script is gone" : 'Run again with other args… (asks for the args, then confirms)'}
                        aria-label={`Run ${r.runId} again with other args`}
                        onClick={() => script && post({ type: 'libraryAction', action: 'run', scriptId: script.id })}
                      >
                        <Icon name="edit" />
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        ) : (
          <p class="muted pad">No runs of this workflow in the tracked sessions.</p>
        )}
      </div>
    </section>
  );
}
