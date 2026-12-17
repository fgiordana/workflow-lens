// The Code section (block 4): pull requests and commits Claude made, the workspace's git
// worktrees, and the disk usage of Claude Code's files. The host sends `code` messages (kept in a
// small store here, so the sidebar list and the main panel share them); every action goes back
// as a `code` request that the host validates and confirms itself.
import type { RefObject } from 'preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { AgentRef, FileTouch, RunView, SessionView, StandaloneAgentView } from '../../shared/protocol';
import type {
  CleanupList,
  CodeActor,
  CodePrsView,
  CodeTab,
  CodeUi,
  CodeUpdate,
  CommitView,
  PrLink,
  PrStatus,
  SessionCode,
  StorageProject,
  StorageView,
  WorktreeView,
  WorktreesView,
} from '../../shared/code';
import { CLEANUP_DAYS, MAX_CLEANUP_BATCH, STALE_LABEL, checksText, filterCodeSessions, fmtSize, mergeState, prStateLabel } from '../../shared/code';
import { fmtAgo, fmtCount, plural } from '../../shared/format';
import { optionId } from '../a11y';
import { onTablistKey, useListbox } from '../hooks';
import { post, type UiState } from '../vscode';
import { Dot, Empty, Icon, Stat } from './common';
import { WorktreeActions } from './WorktreeActions';

// ---------------------------------------------------------------- state (shared by the list and the panel)

export interface CodeState {
  prs?: CodePrsView;
  statuses: Record<string, PrStatus>;
  worktrees?: WorktreesView;
  storage?: StorageView;
  cleanup?: CleanupList | null;
  /** A tab a command asked to show (n changes every time). */
  focus?: { tab: CodeTab; n: number };
}

let state: CodeState = { statuses: {} };
const subscribers = new Set<() => void>();

/** Applies a host update to a state (pure; exported for tests). */
export function applyCodeUpdate(s: CodeState, u: CodeUpdate): CodeState {
  switch (u.kind) {
    case 'prs':
      return { ...s, prs: u.view };
    case 'status': {
      const statuses = { ...s.statuses };
      for (const st of u.statuses ?? []) if (st && typeof st.url === 'string') statuses[st.url] = st;
      return { ...s, statuses };
    }
    case 'worktrees':
      return { ...s, worktrees: u.view };
    case 'storage':
      return { ...s, storage: u.view };
    case 'cleanup':
      return { ...s, cleanup: u.list };
    case 'focus':
      return { ...s, focus: { tab: u.tab, n: (s.focus?.n ?? 0) + 1 } };
  }
  return s;
}

/** A host update for the Code section (main.tsx routes the 'code' messages here). */
export function receiveCode(u: CodeUpdate): void {
  state = applyCodeUpdate(state, u);
  subscribers.forEach((f) => f());
}

/** The Code section's data; re-renders the caller when the host sends some. */
export function useCodeStore(): CodeState {
  const [, setN] = useState(0);
  useEffect(() => {
    const f = () => setN((n) => n + 1);
    subscribers.add(f);
    return () => {
      subscribers.delete(f);
    };
  }, []);
  return state;
}

/** The sidebar badge: the pull requests found so far. */
export const codeTotal = (s: CodeState) => s.prs?.prs.length ?? 0;

export const codeUiOf = (ui: UiState): CodeUi => ui.code ?? { tab: 'prs' };

const TABS: Array<[CodeTab, string, string]> = [
  ['prs', 'Pull requests', 'git-pull-request'],
  ['worktrees', 'Worktrees', 'worktree'],
  ['storage', 'Storage', 'database'],
];

interface Links {
  runs: RunView[];
  agents: StandaloneAgentView[];
  sessions: SessionView[];
  onRun: (runId: string, agentKey?: string) => void;
  onAgent: (ref: AgentRef) => void;
  /** Show a session in the Sessions section. */
  onSession?: (sessionId: string) => void;
}

// ---------------------------------------------------------------- sidebar

export function CodeList(props: { ui: UiState; onUi: (p: Partial<UiState>) => void; now: number }) {
  const s = useCodeStore();
  const c = codeUiOf(props.ui);
  const setCode = (p: Partial<CodeUi>) => props.onUi({ code: { ...c, ...p } });
  return (
    <>
      <div class="segmented code-tabs" role="tablist" aria-label="Code views" onKeyDown={onTablistKey}>
        {TABS.map(([id, label, icon]) => (
          <button role="tab" aria-selected={c.tab === id} class={c.tab === id ? 'on' : ''} title={label} onClick={() => setCode({ tab: id })}>
            <Icon name={icon} /> <span class="code-tab-label">{label}</span>
          </button>
        ))}
      </div>
      {c.tab === 'prs' ? (
        <PrSidebar s={s} c={c} ui={props.ui} onUi={props.onUi} setCode={setCode} now={props.now} />
      ) : c.tab === 'worktrees' ? (
        <WorktreeSidebar s={s} c={c} ui={props.ui} onUi={props.onUi} setCode={setCode} />
      ) : (
        <StorageSidebar s={s} c={c} setCode={setCode} />
      )}
    </>
  );
}

function Search(props: { ui: UiState; onUi: (p: Partial<UiState>) => void; placeholder: string }) {
  return (
    <label class="search">
      <Icon name="search" />
      <input placeholder={props.placeholder} aria-label={props.placeholder} value={props.ui.search} onInput={(e) => props.onUi({ search: (e.target as HTMLInputElement).value })} />
    </label>
  );
}

function PrSidebar(props: { s: CodeState; c: CodeUi; ui: UiState; onUi: (p: Partial<UiState>) => void; setCode: (p: Partial<CodeUi>) => void; now: number }) {
  const { s, c } = props;
  const view = s.prs;
  const filter = c.filter ?? 'all';
  const shown = view ? filterCodeSessions(view.sessions, view.prs, s.statuses, filter, props.ui.search) : [];
  const listbox = useListbox({
    prefix: 'codesession',
    label: 'Sessions with code changes',
    keys: shown.map((x) => x.sessionId),
    active: c.session ?? undefined,
    onSelect: (i) => props.setCode({ session: shown[i].sessionId }),
  });
  const counts = view
    ? { prs: view.sessions.filter((x) => x.prs.length).length, commits: view.sessions.filter((x) => x.commits.length).length, all: view.sessions.length }
    : { prs: 0, commits: 0, all: 0 };
  return (
    <>
      <div class="segmented" role="tablist" aria-label="Projects" onKeyDown={onTablistKey}>
        <button role="tab" aria-selected={!c.all} class={!c.all ? 'on' : ''} onClick={() => props.setCode({ all: false, session: null })} title="Sessions of this workspace’s projects (and of the worktrees Claude created in them)">
          This workspace
        </button>
        <button role="tab" aria-selected={!!c.all} class={c.all ? 'on' : ''} onClick={() => props.setCode({ all: true, session: null })} title="Sessions of every project (reads every transcript once)">
          All projects
        </button>
      </div>
      <div class="segmented" role="tablist" aria-label="Show sessions" onKeyDown={onTablistKey}>
        {(
          [
            ['prs', 'PRs'],
            ['commits', 'Commits'],
            ['all', 'All'],
          ] as const
        ).map(([f, label]) => (
          <button role="tab" aria-selected={filter === f} class={filter === f ? 'on' : ''} onClick={() => props.setCode({ filter: f })} title={f === 'all' ? 'Sessions with pull requests, commits or edited files' : `Sessions with ${label.toLowerCase()}`}>
            {label} <span class="count">{counts[f]}</span>
          </button>
        ))}
      </div>
      <Search ui={props.ui} onUi={props.onUi} placeholder="Filter by title, PR, commit, branch" />
      {view?.loading && <ScanProgressLine view={view} />}
      {shown.length ? (
        <div class="run-list" {...listbox}>
          {shown.map((x) => (
            <SessionCard key={x.sessionId} x={x} now={props.now} selected={x.sessionId === c.session} onClick={() => props.setCode({ session: x.sessionId })} />
          ))}
        </div>
      ) : (
        <div class="run-list">
          <div class="muted pad">{!view ? 'Reading transcripts…' : view.sessions.length ? 'No session matches.' : view.loading ? 'Nothing found yet.' : 'No pull requests, commits or file changes in these sessions.'}</div>
        </div>
      )}
    </>
  );
}

function ScanProgressLine({ view }: { view: CodePrsView }) {
  const p = view.progress;
  const pct = p && p.total ? Math.min(99, Math.floor((p.done / p.total) * 100)) : 0;
  return (
    <div class="code-progress muted" role="status" title={p ? `${fmtSize(p.done)} of ${fmtSize(p.total)} in ${plural(p.files, 'transcript')}` : undefined}>
      <Icon name="loading~spin" /> Reading transcripts… {p ? `${pct}%` : ''}
    </div>
  );
}

function SessionCard({ x, selected, onClick, now }: { x: SessionCode; selected: boolean; onClick: () => void; now: number }) {
  const name = x.title || `Session ${x.sessionId.slice(0, 8)}`;
  return (
    <div id={optionId('codesession', x.sessionId)} class={`run-card ${selected ? 'selected' : ''}`} role="option" aria-selected={selected} onClick={onClick} title={`${name}\nSession ${x.sessionId}`}>
      <div class="run-card-top">
        <Dot class={x.live ? 'tone-ok' : 'tone-muted'} title={x.live ? 'Live session' : 'Session not running'} />
        <span class="run-card-name">{name}</span>
        <span class="run-card-time">{x.lastAt ? fmtAgo(now - x.lastAt) : ''}</span>
      </div>
      <div class="run-card-meta">
        {x.prs.length > 0 && (
          <span>
            <Icon name="git-pull-request" /> {fmtCount(x.prs.length)}
          </span>
        )}
        {x.commits.length > 0 && (
          <span>
            <Icon name="git-commit" /> {fmtCount(x.commits.length)}
          </span>
        )}
        {x.fileCount > 0 && (
          <span>
            <Icon name="files" /> {fmtCount(x.fileCount)}
          </span>
        )}
        <span class="ellipsis">{x.project.replace(/^-Users-[^-]+-/, '~-')}</span>
      </div>
    </div>
  );
}

function WorktreeSidebar(props: { s: CodeState; c: CodeUi; ui: UiState; onUi: (p: Partial<UiState>) => void; setCode: (p: Partial<CodeUi>) => void }) {
  const v = props.s.worktrees;
  const q = props.ui.search.trim().toLowerCase();
  const match = (w: WorktreeView) => !q || [w.path, w.branch ?? '', w.sessionTitle ?? '', w.stale ?? '', w.runId ?? ''].some((t) => t.toLowerCase().includes(q)) || (q === 'stale' && !!w.stale) || (q === 'claude' && w.claude);
  const repos = (v?.repos ?? []).map((r) => ({ r, list: r.worktrees.filter(match) })).filter((g) => g.list.length);
  const ordered = repos.flatMap((g) => g.list);
  const listbox = useListbox({ prefix: 'wt', label: 'Worktrees', keys: ordered.map((w) => w.id), active: props.c.worktree ?? undefined, onSelect: (i) => props.setCode({ worktree: ordered[i].id }) });
  return (
    <>
      <Search ui={props.ui} onUi={props.onUi} placeholder="Filter (or “stale”, “claude”)" />
      {v?.loading && (
        <div class="code-progress muted" role="status">
          <Icon name="loading~spin" /> Reading worktrees…
        </div>
      )}
      {ordered.length ? (
        <div class="run-list" {...listbox}>
          {repos.map(({ r, list }) => (
            <div role="group" aria-labelledby={optionId('wtrepo', r.repo)} key={r.repo}>
              <div class="group-head" id={optionId('wtrepo', r.repo)} role="presentation" title={r.repo}>
                <Icon name="repo" />
                <span class="ellipsis">{baseName(r.repo)}</span>
                <span class="grow" />
                <span class="count-plain">{fmtCount(list.length)}</span>
              </div>
              {list.map((w) => (
                <WorktreeCard key={w.id} w={w} selected={w.id === props.c.worktree} onClick={() => props.setCode({ worktree: w.id })} />
              ))}
            </div>
          ))}
        </div>
      ) : (
        <div class="run-list">
          <div class="muted pad">{!v ? 'Reading worktrees…' : v.note ?? (v.repos.length ? 'No worktree matches.' : 'No repositories.')}</div>
        </div>
      )}
    </>
  );
}

const baseName = (p: string) => p.split(/[\\/]/).filter(Boolean).pop() ?? p;

function WorktreeCard({ w, selected, onClick }: { w: WorktreeView; selected: boolean; onClick: () => void }) {
  return (
    <div id={optionId('wt', w.id)} class={`run-card ${selected ? 'selected' : ''} ${w.prunable ? 'dim' : ''}`} role="option" aria-selected={selected} onClick={onClick} title={w.path}>
      <div class="run-card-top">
        <Icon name={w.main ? 'repo' : w.claude ? 'sparkle' : 'worktree'} class={w.claude ? 'tone-accent' : 'muted'} />
        <span class="run-card-name">{w.main ? `${baseName(w.path)} (main)` : baseName(w.path)}</span>
        {w.thisWindow && <span class="chip tone-accent-chip" title="A folder of this VS Code window is in this worktree">this window</span>}
        {w.stale && <span class="chip tone-warn">{STALE_LABEL[w.stale]}</span>}
      </div>
      <div class="run-card-meta">
        <span class="ellipsis">{w.branch ?? (w.detached ? 'detached' : '')}</span>
        {(w.dirty ?? 0) > 0 && <span class="tone-warn">{fmtCount(w.dirty ?? 0)} changed</span>}
        {(w.ahead ?? 0) > 0 && <span>↑{fmtCount(w.ahead ?? 0)}</span>}
        {(w.behind ?? 0) > 0 && <span>↓{fmtCount(w.behind ?? 0)}</span>}
        {!!w.liveSessions?.length && (
          <span class="tone-ok" title={`Open Claude Code sessions working here: ${w.liveSessions.map((x) => x.title ?? x.sessionId.slice(0, 8)).join(', ')}`}>
            <Icon name="comment-discussion" /> {w.liveSessions.length}
          </span>
        )}
        {w.activeRun && (
          <span class="tone-ok" title={`Workflow run ${w.activeRun.name} is running here`}>
            <Icon name="sync~spin" /> run
          </span>
        )}
      </div>
    </div>
  );
}

/** Who uses a worktree now: this window, the open Claude Code sessions working in it, its running workflow run (links to them). */
function WorktreeUse({ w, links }: { w: WorktreeView; links: Links }) {
  if (!w.thisWindow && !w.liveSessions?.length && !w.activeRun) return null;
  return (
    <span class="wt-use">
      {w.thisWindow && (
        <span class="chip tone-accent-chip" title="A folder of this VS Code window is in this worktree">
          <Icon name="window" /> This window
        </span>
      )}
      {w.liveSessions?.map((x) => {
        const name = x.title ?? `Session ${x.sessionId.slice(0, 8)}`;
        const title = `Open Claude Code session working here: ${name} (${x.sessionId.slice(0, 8)})`;
        return links.onSession ? (
          <button type="button" key={x.sessionId} class="chip chip-link tone-ok-chip" title={`${title}. Show it in the Sessions section.`} onClick={() => links.onSession!(x.sessionId)}>
            <Icon name="comment-discussion" /> {name}
          </button>
        ) : (
          <span key={x.sessionId} class="chip tone-ok-chip" title={title}>
            <Icon name="comment-discussion" /> {name}
          </span>
        );
      })}
      {w.activeRun && (
        <button type="button" class="chip chip-link tone-ok-chip" title={`Workflow run ${w.activeRun.name} is running in this worktree. Show it.`} onClick={() => links.onRun(w.activeRun!.runId)}>
          <Icon name="sync~spin" /> {w.activeRun.name}
        </button>
      )}
    </span>
  );
}

function StorageSidebar(props: { s: CodeState; c: CodeUi; setCode: (p: Partial<CodeUi>) => void }) {
  const v = props.s.storage;
  const list = v?.projects ?? [];
  const listbox = useListbox({ prefix: 'proj', label: 'Projects by size', keys: list.map((p) => p.slug), active: props.c.project ?? undefined, onSelect: (i) => props.setCode({ project: list[i].slug }) });
  return (
    <>
      {v?.loading && (
        <div class="code-progress muted" role="status">
          <Icon name="loading~spin" /> Measuring… {v.progress?.total ? `${fmtCount(v.progress.done)}/${fmtCount(v.progress.total)}` : ''}
          <button class="link" onClick={() => post({ type: 'code', action: 'refresh', tab: 'storage' })} title="Stop and measure again">
            restart
          </button>
        </div>
      )}
      {list.length ? (
        <div class="run-list" {...listbox}>
          <div class="group-head" role="presentation">
            <span class="ellipsis">Projects</span>
            <span class="grow" />
            <span class="count-plain">{fmtSize(list.reduce((n, p) => n + p.bytes, 0))}</span>
          </div>
          {list.map((p) => (
            <div
              id={optionId('proj', p.slug)}
              key={p.slug}
              class={`run-card ${props.c.project === p.slug ? 'selected' : ''}`}
              role="option"
              aria-selected={props.c.project === p.slug}
              onClick={() => props.setCode({ project: p.slug })}
              title={p.slug}
            >
              <div class="run-card-top">
                <Icon name="folder" class={p.label ? 'tone-accent' : 'muted'} />
                <span class="run-card-name">{p.label ?? projectName(p.slug)}</span>
                <span class="run-card-time">{fmtSize(p.bytes)}</span>
              </div>
              <div class="run-card-meta">
                <span>{plural(p.sessions, 'session')}</span>
                <SizeBar bytes={p.bytes} max={list[0].bytes} />
              </div>
            </div>
          ))}
        </div>
      ) : (
        <div class="run-list">
          <div class="muted pad">{v && !v.loading ? 'No projects.' : 'Measuring…'}</div>
        </div>
      )}
    </>
  );
}

const projectName = (slug: string) => slug.replace(/^-Users-[^-]+-/, '~-').replace(/^-home-[^-]+-/, '~-');

function SizeBar({ bytes, max }: { bytes: number; max: number }) {
  const pct = max > 0 ? Math.max(2, Math.round((bytes / max) * 100)) : 0;
  return (
    <span class="size-bar" aria-hidden="true">
      <span style={{ width: `${pct}%` }} />
    </span>
  );
}

// ---------------------------------------------------------------- main panel

export function CodeMain(props: { ui: UiState; onUi: (p: Partial<UiState>) => void; now: number } & Links) {
  const s = useCodeStore();
  const c = codeUiOf(props.ui);
  const setCode = (p: Partial<CodeUi>) => props.onUi({ code: { ...c, ...p } });
  // What the host should compute: only the shown tab, and the selected session's files.
  useEffect(() => () => post({ type: 'code', action: 'view', tab: null }), []);
  useEffect(() => post({ type: 'code', action: 'view', tab: c.tab, all: !!c.all, session: c.tab === 'prs' ? (c.session ?? null) : null }), [c.tab, c.all, c.session]);
  // A command asked for a tab.
  const focusN = s.focus?.n;
  useEffect(() => {
    if (s.focus && s.focus.tab !== c.tab) setCode({ tab: s.focus.tab });
  }, [focusN]); // eslint-disable-line react-hooks/exhaustive-deps
  // Escape leaves the detail.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (c.tab === 'prs' && c.session) setCode({ session: null });
      else if (c.tab === 'worktrees' && c.worktree) setCode({ worktree: null });
      else if (c.tab === 'storage' && c.project) setCode({ project: null });
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });
  if (c.tab === 'worktrees') return <WorktreesMain s={s} c={c} setCode={setCode} now={props.now} links={props} />;
  if (c.tab === 'storage') return <StorageMain s={s} c={c} setCode={setCode} now={props.now} />;
  return <PrsMain s={s} c={c} setCode={setCode} now={props.now} links={props} />;
}

// ---------------------------------------------------------------- pull requests

/** Reports the pull request rows on screen to the host (only those are looked up with gh). */
function useVisiblePrs(container: RefObject<HTMLElement | null>, key: string) {
  useEffect(() => {
    const root = container.current;
    if (!root) return;
    const rows = Array.from(root.querySelectorAll<HTMLElement>('[data-pr]'));
    if (typeof IntersectionObserver === 'undefined') {
      post({ type: 'code', action: 'visiblePrs', urls: rows.slice(0, 50).map((r) => r.dataset.pr!) });
      return;
    }
    const shown = new Set<string>();
    let timer: number | undefined;
    const flush = () => {
      timer = undefined;
      post({ type: 'code', action: 'visiblePrs', urls: [...shown].slice(0, 200) });
    };
    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          const u = (e.target as HTMLElement).dataset.pr;
          if (!u) continue;
          if (e.isIntersecting) shown.add(u);
          else shown.delete(u);
        }
        if (timer === undefined) timer = window.setTimeout(flush, 250);
      },
      { root, rootMargin: '160px 0px' },
    );
    rows.forEach((r) => io.observe(r));
    return () => {
      io.disconnect();
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
}

function PrsMain(props: { s: CodeState; c: CodeUi; setCode: (p: Partial<CodeUi>) => void; now: number; links: Links }) {
  const { s, c, now } = props;
  const view = s.prs;
  const body = useRef<HTMLDivElement>(null);
  const session = view?.sessions.find((x) => x.sessionId === c.session);
  const prs = useMemo(() => {
    if (!view) return [];
    return session ? view.prs.filter((p) => session.prs.includes(p.url)) : view.prs;
  }, [view, session]);
  useVisiblePrs(body, `${c.session ?? ''}|${prs.map((p) => p.url).join(',')}`);
  const st = (p: PrLink) => s.statuses[p.url];
  const open = prs.filter((p) => st(p)?.state === 'OPEN').length;
  const merged = prs.filter((p) => st(p)?.state === 'MERGED').length;
  const commits = session ? session.commits : (view?.sessions ?? []).flatMap((x) => x.commits).sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
  const ghMissing = Object.values(s.statuses).some((x) => x.error?.kind === 'missing');
  const title = session ? session.title || `Session ${session.sessionId.slice(0, 8)}` : 'Pull requests and commits';
  return (
    <section class="run">
      <header class="run-header">
        <div class="run-title-row">
          <Icon name={session ? 'comment-discussion' : 'git-pull-request'} class="tone-accent" />
          <h1>{title}</h1>
          {session?.live && <span class="pill tone-ok">Live</span>}
        </div>
        <p class="run-desc">
          {session
            ? `Session ${session.sessionId} · ${session.project}`
            : 'Pull requests linked to or created in Claude Code sessions, and the commits Claude made, read from the transcripts. Live status comes from the GitHub CLI (gh) for the rows on screen.'}
        </p>
        <div class="run-ids">
          {session && (
            <button class="link" onClick={() => props.setCode({ session: null })}>
              <Icon name="list-flat" /> All sessions
            </button>
          )}
          {session && <SessionLink sessionId={session.sessionId} links={props.links} />}
        </div>
        <div class="stats">
          <Stat label="Pull requests" value={fmtCount(prs.length)} title="Once per URL" />
          <Stat label="Open" value={fmtCount(open)} title="From gh, for the rows looked up so far" />
          <Stat label="Merged" value={fmtCount(merged)} />
          <Stat label="Commits" value={fmtCount(commits.length)} title="git commit calls whose output named the commit" />
          {session ? <Stat label="Files changed" value={fmtCount(session.fileCount)} title="Written or edited by the session, its workflow agents and agents" /> : <Stat label="Sessions" value={fmtCount(view?.sessions.length ?? 0)} />}
        </div>
        <div class="actions">
          <button class="btn ghost" onClick={() => post({ type: 'code', action: 'refresh', tab: 'prs' })} title="Look the statuses up again and look for new transcripts">
            <Icon name="refresh" /> <span class="btn-label">Refresh</span>
          </button>
          {view?.loading && <ScanProgressLine view={view} />}
        </div>
        {view?.statusOff && (
          <div class="banner">
            <Icon name="info" />
            <span>Live status is off (workflowLens.pullRequests.liveStatus): gh is not called.</span>
          </div>
        )}
        {ghMissing && (
          <div class="banner tone-warn">
            <Icon name="warning" />
            <span>The GitHub CLI (gh) was not found: install it and log in (gh auth login) to see the status of pull requests.</span>
          </div>
        )}
      </header>
      <div class="tab-body code-body" ref={body}>
        {!view ? (
          <Empty icon="loading~spin" title="Reading transcripts…" />
        ) : !view.sessions.length && !view.loading ? (
          <Empty icon="git-pull-request" title="Nothing yet">
            Pull requests Claude opens or links, and commits it makes with git commit, appear here. {view.scope === 'workspace' ? 'Switch to All projects to look at every project.' : ''}
          </Empty>
        ) : (
          <>
            <div class="act-label">Pull requests</div>
            {prs.length ? <PrTable prs={prs} statuses={s.statuses} now={now} links={props.links} sessions={view.sessions} onSession={(id) => props.setCode({ session: id })} /> : <p class="muted">{session ? 'No pull request in this session.' : 'No pull request found.'}</p>}
            <div class="act-label">Commits</div>
            {commits.length ? <CommitTable commits={commits.slice(0, 500)} now={now} links={props.links} /> : <p class="muted">No commit found.</p>}
            {commits.length > 500 && <p class="muted">… {commits.length - 500} older commits not listed: select a session.</p>}
            {session && <SessionFiles session={session} links={props.links} />}
          </>
        )}
      </div>
    </section>
  );
}

export const PR_ICON: Record<string, [string, string]> = {
  OPEN: ['git-pull-request', 'tone-ok'],
  DRAFT: ['git-pull-request-draft', 'tone-muted'],
  MERGED: ['git-merge', 'tone-merged'],
  CLOSED: ['git-pull-request-closed', 'tone-err'],
};
const ERR_LABEL: Record<string, string> = { missing: 'gh missing', auth: 'not logged in', rate: 'rate-limited', notfound: 'not found', timeout: 'timed out', other: 'error' };

function PrStateCell({ s }: { s?: PrStatus }) {
  if (s?.error) {
    return (
      <span class="tone-warn" title={s.error.message}>
        <Icon name="warning" /> {ERR_LABEL[s.error.kind] ?? 'error'}
      </span>
    );
  }
  if (!s?.state) return s?.pending ? <Icon name="loading~spin" class="muted" title="Looking it up" /> : <span class="muted">–</span>;
  const label = prStateLabel(s);
  const [icon, tone] = PR_ICON[s.isDraft && s.state === 'OPEN' ? 'DRAFT' : s.state];
  return (
    <span class={`pr-state ${tone}`} title={s.mergedAt ? `Merged ${new Date(s.mergedAt).toLocaleString()}` : label}>
      <Icon name={icon} /> {label}
      {s.pending && <Icon name="loading~spin" class="muted" />}
    </span>
  );
}

function Checks({ s }: { s?: PrStatus }) {
  const c = s?.checks;
  if (!c || !c.total) return <span class="muted">{s?.state ? 'none' : '–'}</span>;
  return (
    <span class="checks" title={checksText(c)}>
      {c.pass > 0 && (
        <span class="tone-ok">
          <Icon name="check" />
          {c.pass}
        </span>
      )}
      {c.fail > 0 && (
        <span class="tone-err">
          <Icon name="close" />
          {c.fail}
        </span>
      )}
      {c.pending > 0 && (
        <span class="tone-run">
          <Icon name="clock" />
          {c.pending}
        </span>
      )}
      {c.skipped > 0 && (
        <span class="muted">
          <Icon name="circle-slash" />
          {c.skipped}
        </span>
      )}
    </span>
  );
}

const REVIEW: Record<string, [string, string]> = { APPROVED: ['approved', 'tone-ok'], CHANGES_REQUESTED: ['changes requested', 'tone-err'], REVIEW_REQUIRED: ['review required', 'tone-warn'] };

function PrTable(props: { prs: PrLink[]; statuses: Record<string, PrStatus>; now: number; links: Links; sessions: SessionCode[]; onSession: (id: string) => void }) {
  const title = (id: string) => props.sessions.find((x) => x.sessionId === id)?.title || `Session ${id.slice(0, 8)}`;
  return (
    <table class="token-table code-table">
      <thead>
        <tr>
          <th>Pull request</th>
          <th>State</th>
          <th>Checks</th>
          <th>Review</th>
          <th>Branch</th>
          <th>From</th>
          <th>Seen</th>
        </tr>
      </thead>
      <tbody>
        {props.prs.map((p) => {
          const s = props.statuses[p.url];
          const rv = s?.reviewDecision ? REVIEW[s.reviewDecision] : undefined;
          return (
            <tr key={p.url} data-pr={p.url}>
              <td class="ellipsis">
                <button type="button" class="row-link" title={`Open ${p.url}`} onClick={() => post({ type: 'code', action: 'openPr', url: p.url })}>
                  {s?.title ?? `${p.repo}#${p.number}`}
                </button>
                <div class="muted small">
                  {p.repo}#{p.number}
                  {p.host !== 'github.com' ? ` · ${p.host}` : ''}
                </div>
              </td>
              <td>
                <PrStateCell s={s} />
              </td>
              <td>
                <Checks s={s} />
              </td>
              <td>{rv ? <span class={rv[1]}>{rv[0]}</span> : <span class="muted">–</span>}</td>
              <td class="ellipsis mono small" title={s?.head ? `${s.head} → ${s.base ?? ''}` : undefined}>
                {s?.head ? (
                  <>
                    {s.head} <span class="muted">→ {s.base}</span>
                  </>
                ) : (
                  <span class="muted">–</span>
                )}
              </td>
              <td class="ellipsis">
                {p.createdBy ? <ActorLink actor={p.createdBy} links={props.links} verb="created by" /> : null}
                {p.sessions.slice(0, 2).map((id) => (
                  <div key={id} class="small">
                    <button type="button" class="link ellipsis" onClick={() => props.onSession(id)} title={`Linked in session ${id}`}>
                      <Icon name="comment-discussion" /> {title(id)}
                    </button>
                  </div>
                ))}
                {p.sessions.length > 2 && <div class="muted small">+{plural(p.sessions.length - 2, 'session')}</div>}
              </td>
              <td class="muted small">{p.lastAt ? fmtAgo(props.now - p.lastAt) : ''}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function CommitTable({ commits, now, links }: { commits: CommitView[]; now: number; links: Links }) {
  return (
    <table class="token-table code-table">
      <thead>
        <tr>
          <th>Commit</th>
          <th>Subject</th>
          <th>Branch</th>
          <th>Repository</th>
          <th>By</th>
          <th>When</th>
        </tr>
      </thead>
      <tbody>
        {commits.map((cm) => (
          <tr key={cm.id}>
            <td class="mono">
              <button type="button" class="row-link mono" title="Show the commit (git show)" onClick={() => post({ type: 'code', action: 'openCommit', id: cm.id })}>
                {cm.sha.slice(0, 8)}
              </button>
              {cm.inferred && (
                <span class="muted" title="Read from the git log printed after a quiet commit, not from the commit's own output">
                  {' '}
                  ?
                </span>
              )}
            </td>
            <td class="ellipsis" title={cm.subject}>
              {cm.subject}
            </td>
            <td class="ellipsis mono small">{cm.branch ?? <span class="muted">–</span>}</td>
            <td class="ellipsis small" title={cm.repo}>
              {cm.repo ? baseName(cm.repo) : <span class="muted">–</span>}
            </td>
            <td class="ellipsis small">
              <ActorLink actor={cm.actor} links={links} />
            </td>
            <td class="muted small">{cm.at ? fmtAgo(now - cm.at) : ''}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

const ACTOR_ICON: Record<CodeActor['kind'], string> = { session: 'comment-discussion', run: 'type-hierarchy', agent: 'person' };

/** Who did it, linked to the run or agent when the dashboard tracks it. */
function ActorLink({ actor: a, links, verb }: { actor: CodeActor; links: Links; verb?: string }) {
  const label = a.kind === 'session' ? 'main conversation' : a.label || (a.kind === 'run' ? `workflow agent ${a.agentId ?? ''}` : `agent ${a.agentId ?? ''}`);
  const runTracked = a.kind === 'run' && a.runId && links.runs.some((r) => r.runId === a.runId);
  const agentTracked = a.kind === 'agent' && a.agentId && hasAgent(links.agents, a.sessionId, a.agentId);
  const text = (
    <>
      <Icon name={ACTOR_ICON[a.kind]} /> {verb ? `${verb} ` : ''}
      {label}
    </>
  );
  if (runTracked) {
    return (
      <button type="button" class="link ellipsis" title="Show this agent in its workflow run" onClick={() => links.onRun(a.runId!, a.agentKey)}>
        {text}
      </button>
    );
  }
  if (agentTracked) {
    return (
      <button type="button" class="link ellipsis" title="Inspect this agent" onClick={() => links.onAgent({ scope: 'session', sessionId: a.sessionId, agentId: a.agentId! })}>
        {text}
      </button>
    );
  }
  return (
    <span class="muted ellipsis" title={a.kind === 'session' ? `Session ${a.sessionId}` : `${a.kind === 'run' ? `Run ${a.runId}, ` : ''}agent ${a.agentId} (not tracked: older than the dashboard's window)`}>
      {text}
    </span>
  );
}

const hasAgent = (list: StandaloneAgentView[], sessionId: string, agentId: string): boolean =>
  list.some((x) => (x.sessionId === sessionId && x.agentId === agentId) || (x.children ? hasAgent(x.children, sessionId, agentId) : false));

function SessionLink({ sessionId, links }: { sessionId: string; links: Links }) {
  const s = links.sessions.find((x) => x.sessionId === sessionId);
  const runs = links.runs.filter((r) => r.sessionId === sessionId);
  return (
    <>
      <button class="link mono" title="Copy the session id" onClick={() => post({ type: 'copy', text: sessionId })}>
        <Icon name="copy" /> {sessionId.slice(0, 8)}
      </button>
      {runs.slice(0, 4).map((r) => (
        <button key={r.runId} class="link" title={`Show the workflow run ${r.runId}`} onClick={() => links.onRun(r.runId)}>
          <Icon name="type-hierarchy" /> {r.name}
        </button>
      ))}
      {s && s.agentCount > 0 && <span class="muted">{plural(s.agentCount, 'agent')}</span>}
    </>
  );
}

function SessionFiles({ session, links }: { session: SessionCode; links: Links }) {
  const [open, setOpen] = useState<Record<string, boolean>>({});
  if (!session.files) return <p class="muted">Loading the files…</p>;
  if (!session.files.length) return null;
  return (
    <>
      <div class="act-label">Files changed</div>
      {session.files.map((g) => {
        const key = `${g.actor.kind}:${g.actor.runId ?? ''}:${g.actor.agentId ?? ''}`;
        const isOpen = open[key] ?? session.files!.length <= 3;
        return (
          <div class="fold code-fold" key={key}>
            <div class="fold-head">
              <button type="button" class="fold-toggle" aria-expanded={isOpen} onClick={() => setOpen({ ...open, [key]: !isOpen })}>
                <Icon name={isOpen ? 'chevron-down' : 'chevron-right'} />
                <span class="ellipsis">{g.actor.kind === 'session' ? 'Main conversation' : g.actor.label || g.actor.agentId}</span>
                <span class="muted">
                  {plural(g.files.length + (g.more ?? 0), 'file')}
                </span>
              </button>
              {g.actor.kind !== 'session' && <ActorLink actor={g.actor} links={links} verb="" />}
            </div>
            {isOpen && <FileList files={g.files} more={g.more} />}
          </div>
        );
      })}
    </>
  );
}

function FileList({ files, more }: { files: FileTouch[]; more?: number }) {
  return (
    <ul class="file-list code-files">
      {files.map((f) => (
        <li key={f.path}>
          <button type="button" class="row-btn" title={`${f.path}\nOpen the file`} onClick={() => post({ type: 'openFile', path: f.path })}>
            <Icon name={f.ops.includes('write') ? 'new-file' : 'edit'} class="muted" />
            <span class="ellipsis grow mono">{f.display}</span>
            <span class="muted num">{f.count}×</span>
          </button>
        </li>
      ))}
      {!!more && <li class="muted">… {more} more</li>}
    </ul>
  );
}

// ---------------------------------------------------------------- worktrees

function WorktreesMain(props: { s: CodeState; c: CodeUi; setCode: (p: Partial<CodeUi>) => void; now: number; links: Links }) {
  const v = props.s.worktrees;
  const all = (v?.repos ?? []).flatMap((r) => r.worktrees);
  const w = all.find((x) => x.id === props.c.worktree);
  if (w) return <WorktreePanel w={w} v={v!} now={props.now} links={props.links} onBack={() => props.setCode({ worktree: null })} />;
  const stale = all.filter((x) => x.stale).length;
  const claude = all.filter((x) => x.claude).length;
  const sizing = all.some((x) => x.size?.running);
  return (
    <section class="run">
      <header class="run-header">
        <div class="run-title-row">
          <Icon name="worktree" class="tone-accent" />
          <h1>Worktrees</h1>
        </div>
        <p class="run-desc">
          The git worktrees of the workspace’s repositories. Claude Code creates its own under .claude/worktrees/ (workflow agents with isolation, EnterWorktree, claude --worktree). A worktree
          is marked stale when its folder is missing, its branch is merged (or squash-merged) into the default branch, or nothing happened in it for {plural(v?.staleDays ?? 14, 'day')} (workflowLens.worktrees.staleDays).
        </p>
        <div class="stats">
          <Stat label="Worktrees" value={fmtCount(all.filter((x) => !x.main).length)} sub={plural(v?.repos.length ?? 0, 'repo')} />
          <Stat label="By Claude" value={fmtCount(claude)} title="Under .claude/worktrees/" />
          <Stat label="Stale" value={fmtCount(stale)} />
          <Stat label="Uncommitted" value={fmtCount(all.filter((x) => (x.dirty ?? 0) > 0).length)} title="Worktrees with uncommitted changes" />
        </div>
        <div class="actions">
          <button class="btn ghost" onClick={() => post({ type: 'code', action: 'refresh', tab: 'worktrees' })}>
            <Icon name="refresh" /> <span class="btn-label">Refresh</span>
          </button>
          {sizing ? (
            <button class="btn ghost" onClick={() => post({ type: 'code', action: 'cancelSizes' })}>
              <Icon name="debug-stop" /> Stop measuring
            </button>
          ) : (
            <button class="btn ghost" onClick={() => post({ type: 'code', action: 'sizes' })} title="Measure every worktree's folder (can take a while with node_modules)">
              <Icon name="database" /> Measure sizes
            </button>
          )}
          {v?.repos.map((r) =>
            r.worktrees.some((x) => x.prunable) ? (
              <button key={r.repo} class="btn ghost" onClick={() => post({ type: 'code', action: 'prune', repo: r.id })} title={`git worktree prune in ${r.repo}`}>
                <Icon name="trash" /> Prune {baseName(r.repo)}
              </button>
            ) : null,
          )}
        </div>
        {v?.note && (
          <div class="banner">
            <Icon name="info" />
            <span>{v.note}</span>
          </div>
        )}
      </header>
      <div class="tab-body code-body">
        {!v ? (
          <Empty icon="loading~spin" title="Reading worktrees…" />
        ) : (
          v.repos.map((r) => (
            <div key={r.repo}>
              <div class="act-label" title={r.repo}>
                {r.repo}
                {r.defaultBranch ? ` · default branch ${r.defaultBranch}` : ''}
              </div>
              {r.error ? (
                <p class="tone-warn">{r.error}</p>
              ) : (
                <table class="token-table code-table">
                  <thead>
                    <tr>
                      <th>Worktree</th>
                      <th>Branch</th>
                      <th class="num">Changes</th>
                      <th class="num">Ahead / behind</th>
                      <th>Last commit</th>
                      <th class="num">Size</th>
                      <th>Created by</th>
                    </tr>
                  </thead>
                  <tbody>
                    {r.worktrees.map((x) => (
                      <tr key={x.id} class={x.prunable ? 'dim' : ''}>
                        <td class="ellipsis">
                          <button type="button" class="row-link" onClick={() => props.setCode({ worktree: x.id })} title={x.path}>
                            {x.main ? `${baseName(x.path)} (main)` : baseName(x.path)}
                          </button>{' '}
                          <WorktreeFlags w={x} /> <WorktreeUse w={x} links={props.links} /> <WorktreeActions id={x.id} compact />
                        </td>
                        <td class="ellipsis mono small">
                          {x.branch ?? (x.detached ? <span class="muted">detached {x.head?.slice(0, 8)}</span> : '')} <MergeChip w={x} base={r.defaultBranch} />
                        </td>
                        <td class="num">{x.dirty === undefined ? <span class="muted">–</span> : x.dirty ? <span class="tone-warn">{fmtCount(x.dirty)}</span> : '0'}</td>
                        <td class="num" title={x.compareWith ? `Compared with ${x.compareWith}` : undefined}>
                          {x.ahead === undefined ? <span class="muted">–</span> : `${fmtCount(x.ahead)} / ${fmtCount(x.behind ?? 0)}`}
                        </td>
                        <td class="small ellipsis" title={x.lastCommitSubject}>
                          {x.lastCommitAt ? fmtAgo(props.now - x.lastCommitAt) : <span class="muted">–</span>}
                        </td>
                        <td class="num small">
                          <SizeCell w={x} />
                        </td>
                        <td class="ellipsis small">
                          <CreatedBy w={x} links={props.links} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          ))
        )}
      </div>
    </section>
  );
}

function WorktreeFlags({ w }: { w: WorktreeView }) {
  return (
    <>
      {w.claude && (
        <span class="chip tone-accent" title="Created by Claude Code (under .claude/worktrees/)">
          {w.origin === 'workflow' ? 'workflow' : 'claude'}
        </span>
      )}
      {w.stale && (
        <span class="chip tone-warn" title={w.stale === 'squashed' ? `${STALE_HELP.squashed} ${squashHelp(w)}` : STALE_HELP[w.stale]}>
          {STALE_LABEL[w.stale]}
        </span>
      )}
      {w.locked && (
        <span class="chip" title={typeof w.locked === 'string' ? w.locked : 'Locked'}>
          locked
        </span>
      )}
    </>
  );
}

const STALE_HELP = {
  missing: 'Its folder no longer exists: git still lists it until it is pruned.',
  merged: 'Its branch is merged into the default branch and nothing is uncommitted.',
  squashed: 'Its branch was squash-merged into the default branch (its changes are already there) and nothing is uncommitted.',
  idle: 'No commit and no git activity for a while, and nothing uncommitted.',
};

/** Why the branch counts as squash-merged: patch equivalence, and/or a merged pull request for its head. */
const squashHelp = (w: WorktreeView, base?: string) =>
  [
    w.squashMerged ? `Its net change is already in ${base ?? 'the default branch'} as one commit (patch-equivalent: a squash merge), though its own commits are not in that history.` : '',
    w.mergedPr ? `Pull request #${w.mergedPr.number} for this branch head was merged into ${base ?? 'the default branch'}.` : '',
  ]
    .filter(Boolean)
    .join(' ');

/** "merged" / "squash-merged" next to a branch that is not flagged stale for it. */
function MergeChip({ w, base }: { w: WorktreeView; base?: string }) {
  const m = mergeState(w);
  if (!m || w.stale === 'merged' || w.stale === 'squashed') return null;
  return (
    <span class={`chip ${m === 'merged' ? '' : 'tone-merged-chip'}`} title={m === 'merged' ? `In ${base ?? 'the default branch'}’s history` : squashHelp(w, base)}>
      {m}
    </span>
  );
}

function SizeCell({ w }: { w: WorktreeView }) {
  if (w.main || w.prunable) return <span class="muted">–</span>;
  if (!w.size)
    return (
      <button type="button" class="link small" onClick={() => post({ type: 'code', action: 'worktree', op: 'size', id: w.id })} title="Measure this worktree's folder">
        measure
      </button>
    );
  return (
    <span title={`${plural(w.size.files, 'file')}${w.size.partial ? ' (stopped before the end)' : ''}`}>
      {w.size.running && <Icon name="loading~spin" class="muted" />} {w.size.partial || w.size.running ? '≥ ' : ''}
      {fmtSize(w.size.bytes)}
    </span>
  );
}

function CreatedBy({ w, links }: { w: WorktreeView; links: Links }) {
  const run = w.runId ? links.runs.find((r) => r.runId === w.runId) : undefined;
  if (run) {
    return (
      <button type="button" class="link ellipsis" onClick={() => links.onRun(run.runId)} title={`Workflow run ${run.runId}`}>
        <Icon name="type-hierarchy" /> {run.name}
      </button>
    );
  }
  if (w.runId) return <span class="muted" title={`Workflow run ${w.runId} (not tracked)`}>{w.runId}</span>;
  if (w.sessionId) return <span title={`Session ${w.sessionId}`}>{w.sessionTitle || `Session ${w.sessionId.slice(0, 8)}`}</span>;
  return <span class="muted">{w.main ? '' : '–'}</span>;
}

function WorktreePanel({ w, v, now, links, onBack }: { w: WorktreeView; v: WorktreesView; now: number; links: Links; onBack: () => void }) {
  const [delBranch, setDelBranch] = useState(false);
  const repo = v.repos.find((r) => r.repo === w.repo);
  // A squash-merged branch needs git branch -D: offered only when patch equivalence was proved
  // (not for a merged pull request alone) and the branch is not checked out in another worktree.
  // The host proves it again before acting.
  const elsewhere = !!w.branch && !!repo?.worktrees.some((x) => x.id !== w.id && x.branch === w.branch);
  const squashDelete = !w.merged && !!w.squashMerged && !!w.squashExact && !elsewhere;
  const canDeleteBranch = (!!w.merged || squashDelete) && !!w.branch && w.branch !== repo?.defaultBranch && !w.main;
  return (
    <section class="run">
      <header class="run-header">
        <div class="run-title-row">
          <Icon name={w.main ? 'repo' : 'worktree'} class="tone-accent" />
          <h1>{w.main ? `${baseName(w.path)} (main worktree)` : baseName(w.path)}</h1>
          <WorktreeFlags w={w} />
        </div>
        <p class="run-desc mono">{w.path}</p>
        {(w.thisWindow || !!w.liveSessions?.length || !!w.activeRun) && (
          <div class="run-ids">
            <span class="muted">in use</span> <WorktreeUse w={w} links={links} />
          </div>
        )}
        <div class="run-ids">
          <button class="link" onClick={onBack}>
            <Icon name="list-flat" /> All worktrees
          </button>
          <button class="link mono" title="Copy the path" onClick={() => post({ type: 'copy', text: w.path })}>
            <Icon name="copy" /> path
          </button>
          {w.head && (
            <button class="link mono" title="Copy the HEAD commit" onClick={() => post({ type: 'copy', text: w.head! })}>
              <Icon name="git-commit" /> {w.head.slice(0, 10)}
            </button>
          )}
        </div>
        {w.prunable && (
          <div class="banner tone-warn">
            <Icon name="warning" />
            <span>Its folder no longer exists{typeof w.prunable === 'string' ? ` (${w.prunable})` : ''}. Remove or Prune make git forget it.</span>
          </div>
        )}
        {w.error && (
          <div class="banner tone-warn">
            <Icon name="warning" />
            <span>{w.error}</span>
          </div>
        )}
        <div class="stats">
          <Stat label="Branch" value={w.branch ?? (w.detached ? 'detached' : '–')} />
          <Stat label="Uncommitted" value={w.dirty === undefined ? '–' : fmtCount(w.dirty)} title="Files git status lists (untracked included)" />
          <Stat label="Ahead / behind" value={w.ahead === undefined ? '–' : `${fmtCount(w.ahead)} / ${fmtCount(w.behind ?? 0)}`} sub={w.compareWith} />
          <Stat label="Last commit" value={w.lastCommitAt ? fmtAgo(now - w.lastCommitAt) : '–'} title={w.lastCommitSubject} />
          <Stat label="Size" value={w.size ? `${w.size.partial || w.size.running ? '≥ ' : ''}${fmtSize(w.size.bytes)}` : '–'} sub={w.size ? plural(w.size.files, 'file') : undefined} />
        </div>
        <div class="actions">
          {!w.prunable && (
            <>
              <WorktreeActions id={w.id} />
              <button class="btn" onClick={() => post({ type: 'code', action: 'worktree', op: 'open', id: w.id })}>
                <Icon name="empty-window" /> Open in new window
              </button>
              <button class="btn ghost" onClick={() => post({ type: 'code', action: 'worktree', op: 'reveal', id: w.id })}>
                <Icon name="folder-opened" /> <span class="btn-label">Reveal</span>
              </button>
              {!w.main && !w.size?.running && (
                <button class="btn ghost" onClick={() => post({ type: 'code', action: 'worktree', op: 'size', id: w.id })}>
                  <Icon name="database" /> <span class="btn-label">Measure size</span>
                </button>
              )}
            </>
          )}
          {!w.main && !w.bare && (
            <>
              <span class="sep" />
              {canDeleteBranch && (
                <label
                  class="toggle"
                  title={
                    squashDelete
                      ? `git branch -D after removing the worktree: its changes are already in ${repo?.defaultBranch ?? 'the default branch'} as a squash merge (proved again before deleting)`
                      : 'git branch -d after removing the worktree (only for a branch merged into the default branch)'
                  }
                >
                  <input type="checkbox" checked={delBranch} onChange={(e) => setDelBranch((e.target as HTMLInputElement).checked)} /> also delete branch {w.branch}
                  {squashDelete ? ' (squash-merged: git branch -D)' : ''}
                </label>
              )}
              <button
                class="btn danger"
                disabled={!!w.locked}
                title={w.locked ? 'Locked: unlock it with git worktree unlock first' : 'Moves the folder to the trash and makes git forget the worktree, after confirmation'}
                onClick={() => post({ type: 'code', action: 'worktree', op: 'remove', id: w.id, deleteBranch: canDeleteBranch && delBranch })}
              >
                <Icon name="trash" /> Remove…
              </button>
            </>
          )}
        </div>
      </header>
      <div class="tab-body def-body">
        <div class="act-label">Origin</div>
        <p>
          {w.origin === 'workflow' ? (
            <>
              Created for a workflow run’s agents: <CreatedBy w={w} links={links} />
            </>
          ) : w.origin === 'named' ? (
            <>Created by Claude Code (EnterWorktree or claude --worktree){w.sessionId ? ' in ' : '.'}</>
          ) : w.main ? (
            'The repository’s main worktree.'
          ) : (
            'Not created by Claude Code.'
          )}
          {w.origin === 'named' && w.sessionId && <CreatedBy w={w} links={links} />}
        </p>
        {w.sessionCount ? <p class="muted">{plural(w.sessionCount, 'Claude Code session')} ran inside it.</p> : null}
        {w.lastCommitSubject && (
          <>
            <div class="act-label">Last commit</div>
            <p>
              {w.lastCommitSubject} <span class="muted">{w.lastCommitAt ? new Date(w.lastCommitAt).toLocaleString() : ''}</span>
            </p>
          </>
        )}
        {w.merged !== undefined && repo?.defaultBranch && (
          <p class="muted">
            {w.merged
              ? `Merged into ${repo.defaultBranch}.`
              : mergeState(w)
                ? `Squash-merged into ${repo.defaultBranch}. ${squashHelp(w, repo.defaultBranch)}`
                : `Not merged into ${repo.defaultBranch}.`}{' '}
            {w.mergedPr && (
              <button type="button" class="link" onClick={() => post({ type: 'code', action: 'openPr', url: w.mergedPr!.url })} title={w.mergedPr.url}>
                <Icon name="git-merge" /> PR #{w.mergedPr.number}
              </button>
            )}{' '}
            {w.activeAt ? `Last git activity ${fmtAgo(now - w.activeAt)}.` : ''}
            {!w.merged && w.squashMerged && elsewhere ? ` The branch is checked out in another worktree, so it cannot be deleted from here.` : ''}
            {!w.merged && w.squashMerged && !w.squashExact && !elsewhere
              ? ` Its branch cannot be deleted from here: merging it into ${repo.defaultBranch} would still change something (a whitespace change, which the patch comparison ignores, or lines ${repo.defaultBranch} changed again since).`
              : ''}
          </p>
        )}
      </div>
    </section>
  );
}

// ---------------------------------------------------------------- storage

function StorageMain(props: { s: CodeState; c: CodeUi; setCode: (p: Partial<CodeUi>) => void; now: number }) {
  const v = props.s.storage;
  const p = v?.projects.find((x) => x.slug === props.c.project);
  if (p && v) return <ProjectPanel p={p} v={v} list={props.s.cleanup} now={props.now} onBack={() => props.setCode({ project: null })} />;
  const largest = (v?.projects ?? [])
    .flatMap((x) => x.largest.map((s) => ({ ...s, slug: x.slug, label: x.label })))
    .sort((a, b) => b.bytes - a.bytes)
    .slice(0, 15);
  const projectsBytes = (v?.projects ?? []).reduce((n, x) => n + x.bytes, 0);
  return (
    <section class="run">
      <header class="run-header">
        <div class="run-title-row">
          <Icon name="database" class="tone-accent" />
          <h1>Storage</h1>
        </div>
        <p class="run-desc">
          What Claude Code keeps on disk: transcripts per project (with their agents, workflows and tool results), the other folders of its config folder, and background task output. Select a project to clean up old sessions.
        </p>
        <div class="stats">
          <Stat label="Total" value={fmtSize(v?.totalBytes)} sub={v?.loading ? 'measuring' : undefined} title={v?.configDir} />
          <Stat label="Projects" value={fmtSize(projectsBytes)} sub={plural(v?.projects.length ?? 0, 'project')} />
          <Stat label="Sessions" value={fmtCount((v?.projects ?? []).reduce((n, x) => n + x.sessions, 0))} />
          {v?.taskOutputs && <Stat label="Task output" value={fmtSize(v.taskOutputs.bytes)} title={v.taskOutputs.path} />}
        </div>
        <div class="actions">
          <button class="btn ghost" onClick={() => post({ type: 'code', action: 'refresh', tab: 'storage' })}>
            <Icon name="refresh" /> <span class="btn-label">Measure again</span>
          </button>
          <button class="btn ghost" onClick={() => post({ type: 'code', action: 'revealStorage', target: 'config' })}>
            <Icon name="folder-opened" /> <span class="btn-label">Reveal config folder</span>
          </button>
          {v?.scannedAt && <span class="muted small">measured {fmtAgo(props.now - v.scannedAt)}</span>}
        </div>
        {v?.error && (
          <div class="banner tone-warn">
            <Icon name="warning" />
            <span>{v.error}</span>
          </div>
        )}
      </header>
      <div class="tab-body def-body">
        {!v || (v.loading && !v.projects.length) ? (
          <Empty icon="loading~spin" title="Measuring…">
            {v?.progress?.total ? `${fmtCount(v.progress.done)} of ${plural(v.progress.total, 'folder')}` : ''}
          </Empty>
        ) : (
          <>
            <div class="act-label">Largest sessions</div>
            <table class="token-table code-table">
              <thead>
                <tr>
                  <th>Session</th>
                  <th>Project</th>
                  <th class="num">Size</th>
                  <th class="num">Agents, tool results…</th>
                  <th>Last change</th>
                </tr>
              </thead>
              <tbody>
                {largest.map((s) => (
                  <tr key={s.sessionId}>
                    <td class="mono small">
                      {s.sessionId.slice(0, 8)} {s.live && <span class="chip tone-ok">live</span>}
                    </td>
                    <td class="ellipsis">
                      <button type="button" class="row-link" onClick={() => props.setCode({ project: s.slug })}>
                        {s.label ?? projectName(s.slug)}
                      </button>
                    </td>
                    <td class="num">{fmtSize(s.bytes)}</td>
                    <td class="num muted">{fmtSize(s.folderBytes)}</td>
                    <td class="muted small">{s.mtime ? fmtAgo(props.now - s.mtime) : ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div class="act-label">Config folder ({v.configDir})</div>
            <table class="token-table code-table">
              <thead>
                <tr>
                  <th>Entry</th>
                  <th class="num">Size</th>
                  <th class="num">Files</th>
                  <th>What it holds</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td class="mono">projects/</td>
                  <td class="num">{fmtSize(projectsBytes)}</td>
                  <td class="num muted">–</td>
                  <td class="muted">Session transcripts, by project folder.</td>
                </tr>
                {v.folders.map((f) => (
                  <tr key={f.name}>
                    <td class="mono">{f.name}</td>
                    <td class="num">
                      {f.partial ? '≥ ' : ''}
                      {fmtSize(f.bytes)}
                    </td>
                    <td class="num muted">{fmtCount(f.files)}</td>
                    <td class="muted ellipsis">{f.about ?? ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {v.taskOutputs && (
              <>
                <div class="act-label">
                  Task output ({v.taskOutputs.path}){' '}
                  <button class="link" onClick={() => post({ type: 'code', action: 'revealStorage', target: 'tasks' })}>
                    reveal
                  </button>
                </div>
                <p class="muted small">{v.taskOutputs.about} Claude Code keeps them in a temporary folder that the system empties.</p>
                <table class="token-table code-table">
                  <tbody>
                    {v.taskOutputs.projects.slice(0, 12).map((t) => (
                      <tr key={t.slug}>
                        <td class="ellipsis">{projectName(t.slug)}</td>
                        <td class="num">{fmtSize(t.bytes)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </>
            )}
          </>
        )}
      </div>
    </section>
  );
}

function ProjectPanel({ p, v, list, now, onBack }: { p: StorageProject; v: StorageView; list?: CleanupList | null; now: number; onBack: () => void }) {
  const [days, setDays] = useState<number>(list?.slug === p.slug ? list.days : 60);
  const [unchecked, setUnchecked] = useState<Set<string>>(new Set());
  const [archive, setArchive] = useState(false);
  const mine = list && list.slug === p.slug && list.days === days ? list : undefined;
  useEffect(() => {
    setUnchecked(new Set());
    post({ type: 'code', action: 'cleanupList', slug: p.slug, days });
  }, [p.slug, days]);
  const selected = mine ? mine.sessions.filter((s) => !unchecked.has(s.sessionId)) : [];
  const total = selected.reduce((n, s) => n + s.bytes, 0);
  const toggle = (id: string) => {
    const next = new Set(unchecked);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setUnchecked(next);
  };
  return (
    <section class="run">
      <header class="run-header">
        <div class="run-title-row">
          <Icon name="folder" class="tone-accent" />
          <h1>{p.label ?? projectName(p.slug)}</h1>
          {p.partial && <span class="chip">partial</span>}
        </div>
        <p class="run-desc mono">
          {v.projectsDir}/{p.slug}
        </p>
        <div class="run-ids">
          <button class="link" onClick={onBack}>
            <Icon name="list-flat" /> All projects
          </button>
          <button class="link" onClick={() => post({ type: 'code', action: 'revealStorage', target: 'project', slug: p.slug })}>
            <Icon name="folder-opened" /> Reveal folder
          </button>
        </div>
        <div class="stats">
          <Stat label="Size" value={fmtSize(p.bytes)} />
          <Stat label="Sessions" value={fmtCount(p.sessions)} />
          <Stat label="Other files" value={fmtSize(p.otherBytes)} title="memory/ and other files that are not session transcripts" />
        </div>
      </header>
      <div class="tab-body def-body">
        <div class="act-label">Largest sessions</div>
        <SessionSizeTable sessions={p.largest} now={now} />
        <div class="act-label">Clean up old sessions</div>
        <div class="cleanup-tools">
          <label>
            Not changed for{' '}
            <select value={String(days)} onChange={(e) => setDays(Number((e.target as HTMLSelectElement).value))} aria-label="Age of the sessions to clean up">
              {CLEANUP_DAYS.map((d) => (
                <option value={String(d)}>{d} days</option>
              ))}
            </select>
          </label>
          {mine && (
            <span class="muted small">
              {fmtCount(mine.sessions.length + (mine.more ?? 0))} found
              {mine.skipped.live ? ` · ${fmtCount(mine.skipped.live)} live left out` : ''}
            </span>
          )}
        </div>
        {mine?.more ? (
          <p class="muted small">
            The oldest {fmtCount(mine.sessions.length)} are listed ({MAX_CLEANUP_BATCH} at a time); {fmtCount(mine.more)} more are listed once these are cleaned up.
          </p>
        ) : null}
        {!mine ? (
          <p class="muted">
            <Icon name="loading~spin" /> Listing…
          </p>
        ) : mine.error ? (
          <p class="tone-warn">{mine.error}</p>
        ) : !mine.sessions.length ? (
          <p class="muted">No session of this project is older than {days} days (open sessions and sessions changed in the last 24 hours are never listed).</p>
        ) : (
          <>
            <table class="token-table code-table cleanup-table">
              <thead>
                <tr>
                  <th>
                    <input
                      type="checkbox"
                      aria-label="Select all"
                      checked={unchecked.size === 0}
                      onChange={(e) => setUnchecked((e.target as HTMLInputElement).checked ? new Set() : new Set(mine.sessions.map((s) => s.sessionId)))}
                    />
                  </th>
                  <th>Session</th>
                  <th class="num">Size</th>
                  <th>Last change</th>
                </tr>
              </thead>
              <tbody>
                {mine.sessions.map((s) => (
                  <tr key={s.sessionId} onClick={() => toggle(s.sessionId)}>
                    <td>
                      <input type="checkbox" checked={!unchecked.has(s.sessionId)} aria-label={`Select ${s.title ?? s.sessionId}`} onClick={(e) => e.stopPropagation()} onChange={() => toggle(s.sessionId)} />
                    </td>
                    <td class="ellipsis" title={s.sessionId}>
                      {s.title ?? <span class="mono">{s.sessionId}</span>}
                    </td>
                    <td class="num">{fmtSize(s.bytes)}</td>
                    <td class="muted small">{new Date(s.mtime).toLocaleDateString()}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div class="actions cleanup-actions">
              <label class="toggle" title="Write a .tar.gz of the selected sessions to a folder you choose before moving them to the trash">
                <input type="checkbox" checked={archive} onChange={(e) => setArchive((e.target as HTMLInputElement).checked)} /> Archive first
              </label>
              <button
                class="btn danger"
                disabled={!selected.length || selected.length > MAX_CLEANUP_BATCH}
                onClick={() => post({ type: 'code', action: 'cleanup', slug: p.slug, days, sessions: selected.map((s) => s.sessionId), archive })}
                title="Moves the selected transcripts and their session folders to the trash, after confirmation"
              >
                <Icon name="trash" /> {archive ? 'Archive and move' : 'Move'} {plural(selected.length, 'session')} ({fmtSize(total)}) to the trash…
              </button>
            </div>
          </>
        )}
      </div>
    </section>
  );
}

function SessionSizeTable({ sessions, now }: { sessions: StorageProject['largest']; now: number }) {
  if (!sessions.length) return <p class="muted">No sessions.</p>;
  return (
    <table class="token-table code-table">
      <thead>
        <tr>
          <th>Session</th>
          <th class="num">Size</th>
          <th class="num">Transcript</th>
          <th class="num">Agents, tool results…</th>
          <th>Last change</th>
        </tr>
      </thead>
      <tbody>
        {sessions.map((s) => (
          <tr key={s.sessionId}>
            <td class="mono small">
              {s.sessionId} {s.live && <span class="chip tone-ok">live</span>}
            </td>
            <td class="num">{fmtSize(s.bytes)}</td>
            <td class="num muted">{fmtSize(s.transcriptBytes)}</td>
            <td class="num muted">{fmtSize(s.folderBytes)}</td>
            <td class="muted small">{s.mtime ? fmtAgo(now - s.mtime) : ''}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
