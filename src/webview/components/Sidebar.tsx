import type { ComponentChildren, RefObject } from 'preact';
import { useState } from 'preact/hooks';
import type { Section, SessionView } from '../../shared/protocol';
import { windowWorktreeLabel, type WindowWorktreeView } from '../../shared/windowWorktree';
import { SIDEBAR_MIN, clampSidebarWidth, sidebarKeyWidth } from '../a11y';
import { onTablistKey } from '../hooks';
import { fmtCount, plural } from '../../shared/format';
import type { UiState } from '../vscode';
import { CostBadge } from './Cost';
import { Dot, Icon } from './common';

const SECTIONS: Array<[Section, string, string]> = [
  ['runs', 'Workflows', 'type-hierarchy'],
  ['tasks', 'Tasks', 'terminal'],
  ['agents', 'Agents', 'organization'],
  ['defs', 'Subagents', 'hubot'],
  ['skills', 'Skills', 'mortar-board'],
  ['sessions', 'Sessions', 'comment-discussion'],
  ['spend', 'Spend', 'graph'],
  ['health', 'Health', 'pulse'],
  ['context', 'Context', 'book'],
  ['code', 'Code', 'git-pull-request'],
];
const TOTAL_NOUN: Partial<Record<Section, [string, string]>> = {
  defs: ['definition', 'definitions'],
  skills: ['skill', 'skills'],
  sessions: ['open session', 'open sessions'],
  health: ['kind of problem', 'kinds of problems'],
  code: ['pull request', 'pull requests'],
};
/** The tooltip of a section tab: its total and its badge's meaning. */
function sectionTitle(id: Section, label: string, total: number, running: number): string {
  if (id === 'spend') return 'Spend: estimated cost across all projects, and budgets';
  if (id === 'context') return 'Context: CLAUDE.md files, memory and effective settings';
  const noun = TOTAL_NOUN[id];
  const count = noun ? plural(total, ...noun) : fmtCount(total);
  if (id === 'sessions') return `${label}: ${count} in all projects (${fmtCount(running)} waiting for you)`;
  if (id === 'health') return `${label}: ${count} (${plural(running, 'problem')} in the last 24 hours)`;
  return `${label}: ${count}${id === 'skills' || id === 'code' ? '' : ` (${fmtCount(running)} running)`}`;
}

/** Brand + section switcher at the top of the sidebar. `running` is the number of active items per section. */
export function SidebarHead(props: { section: Section; running: Record<Section, number>; total: Record<Section, number>; onSection: (s: Section) => void; worktrees?: WindowWorktreeView[] }) {
  return (
    <>
      <div class="brand">
        <Icon name="type-hierarchy" class="brand-icon" />
        <span>Workflow Lens</span>
      </div>
      {props.worktrees?.map((w) => (
        // This window is a linked git worktree (nothing for a main checkout).
        <div class="window-worktree" key={w.folder} title={`This window's folder ${w.folder} is in the linked worktree ${w.path}`}>
          <Icon name="worktree" /> <span class="ellipsis">{windowWorktreeLabel(w)}</span>
        </div>
      ))}
      <div class="sections" role="tablist" aria-label="Section" onKeyDown={onTablistKey}>
        {SECTIONS.map(([id, label, icon]) => (
          <button
            role="tab"
            aria-selected={props.section === id}
            class={props.section === id ? 'on' : ''}
            title={sectionTitle(id, label, props.total[id], props.running[id])}
            onClick={() => props.onSection(id)}
          >
            <Icon name={icon} />
            <span class="section-label">{label}</span>
            {props.running[id] > 0 && (
              // Sessions: the badge counts sessions waiting for you (not running ones); Health: recent problems.
              <span class={`count ${id === 'sessions' ? 'waiting' : id === 'health' ? 'live alert' : 'live'}`}>
                {props.running[id]}
                {id === 'sessions' && <span class="sr-only"> waiting</span>}
              </span>
            )}
          </button>
        ))}
      </div>
    </>
  );
}

/**
 * Draggable separator on the sidebar's right edge (also keyboard-operable: arrows, Shift+arrows,
 * Home/End; double-click resets). While dragging, the width is written straight to the app's
 * `--sidebar-w` so the whole UI doesn't re-render on every pointer move; `onWidth` commits it.
 */
export function SidebarResizer(props: { appRef: RefObject<HTMLElement | null>; width?: number; onWidth: (w: number | undefined) => void }) {
  const [dragging, setDragging] = useState(false);
  const current = () => props.appRef.current?.querySelector<HTMLElement>('.sidebar')?.getBoundingClientRect().width ?? props.width ?? 272;
  const apply = (w: number) => props.appRef.current?.style.setProperty('--sidebar-w', `${w}px`);

  const onPointerDown = (e: PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const el = e.currentTarget as HTMLElement;
    const startX = e.clientX;
    const startW = current();
    let w = startW;
    el.setPointerCapture(e.pointerId);
    setDragging(true);
    document.body.classList.add('resizing-x');
    const move = (ev: PointerEvent) => {
      w = clampSidebarWidth(startW + ev.clientX - startX, window.innerWidth);
      apply(w);
    };
    const end = () => {
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', end);
      el.removeEventListener('pointercancel', end);
      document.body.classList.remove('resizing-x');
      setDragging(false);
      if (w !== startW) props.onWidth(w);
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
  };

  const onKeyDown = (e: KeyboardEvent) => {
    const w = sidebarKeyWidth(e.key, e.shiftKey, current(), window.innerWidth);
    if (w === null) return;
    e.preventDefault();
    apply(w);
    props.onWidth(w);
  };

  const now = Math.round(props.width ?? current());
  return (
    <div
      class={`sidebar-resizer${dragging ? ' dragging' : ''}`}
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize sidebar"
      aria-valuemin={SIDEBAR_MIN}
      aria-valuemax={clampSidebarWidth(Infinity, window.innerWidth)}
      aria-valuenow={now}
      tabIndex={0}
      title="Drag to resize · double-click to reset"
      onPointerDown={onPointerDown}
      onKeyDown={onKeyDown}
      onDblClick={() => {
        props.appRef.current?.style.removeProperty('--sidebar-w');
        props.onWidth(undefined);
      }}
    />
  );
}

/** Active / Finished / All filter and a search box. */
export function ListControls(props: { ui: UiState; counts: { active: number; finished: number; all: number }; placeholder: string; onUi: (p: Partial<UiState>) => void }) {
  const { ui, counts } = props;
  return (
    <>
      <div class="segmented" role="tablist" aria-label="Show" onKeyDown={onTablistKey}>
        {(['active', 'finished', 'all'] as const).map((f) => (
          <button role="tab" aria-selected={ui.filter === f} class={ui.filter === f ? 'on' : ''} onClick={() => props.onUi({ filter: f })}>
            {f[0].toUpperCase() + f.slice(1)} <span class="count">{counts[f]}</span>
          </button>
        ))}
      </div>
      <label class="search">
        <Icon name="search" />
        <input placeholder={props.placeholder} aria-label={props.placeholder} value={ui.search} onInput={(e) => props.onUi({ search: (e.target as HTMLInputElement).value })} />
      </label>
    </>
  );
}

export const sessionName = (s: Pick<SessionView, 'title' | 'sessionId'> | undefined, sessionId: string) => s?.title || `Session ${sessionId.slice(0, 8)}`;

/** A group of options in a listbox, labelled by its heading: `head(id)` renders it with that id (and role="presentation"). */
export function ListGroup({ id, head, children }: { id: string; head: (id: string) => ComponentChildren; children?: ComponentChildren }) {
  return (
    <div role="group" aria-labelledby={id}>
      {head(id)}
      {children}
    </div>
  );
}

/** A session heading in a grouped list. */
export function SessionHead({ session, sessionId, id, children }: { session?: SessionView; sessionId: string; id?: string; children?: ComponentChildren }) {
  const live = !!session?.live;
  return (
    <div class="group-head" id={id} role={id ? 'presentation' : undefined} title={`Session ${sessionId}${live ? ' (live)' : ''}`}>
      <Dot class={live ? 'tone-ok' : 'tone-muted'} title={live ? 'Live session' : 'Session not running'} />
      <span class="ellipsis">{sessionName(session, sessionId)}</span>
      <span class="grow" />
      {children}
      <CostBadge cost={session?.totalCost} />
    </div>
  );
}

/** Groups items by session (in the sessions' order) when they span more than one. */
export function bySession<T extends { sessionId: string }>(items: T[], sessions: SessionView[]): Array<{ sessionId: string; session?: SessionView; items: T[] }> | null {
  const ids = [...new Set(items.map((i) => i.sessionId))];
  if (ids.length <= 1) return null;
  const order = new Map(sessions.map((s, i) => [s.sessionId, i]));
  ids.sort((a, b) => (order.get(a) ?? 1e9) - (order.get(b) ?? 1e9));
  return ids.map((sessionId) => ({ sessionId, session: sessions.find((s) => s.sessionId === sessionId), items: items.filter((i) => i.sessionId === sessionId) }));
}
