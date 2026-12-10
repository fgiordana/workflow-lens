import type { BackgroundTaskView, SessionView, TaskRef } from '../../shared/protocol';
import { fmtDuration } from '../../shared/format';
import type { UiState } from '../vscode';
import { TASK_STATUS } from './common';
import { ListControls, SessionHead, bySession } from './Sidebar';

export const taskTitle = (t: BackgroundTaskView) => t.description || t.command?.split('\n')[0].slice(0, 160) || t.id;
export const sameTask = (t: BackgroundTaskView, r?: TaskRef | null) => !!r && t.sessionId === r.sessionId && t.id === r.taskId;

export function taskElapsed(t: BackgroundTaskView, now: number): string {
  const end = t.endedAt ?? (t.status === 'running' ? now : t.lastActivity);
  return t.startedAt && end ? fmtDuration(end - t.startedAt) : '';
}

export function filterTasks(tasks: BackgroundTaskView[], ui: UiState) {
  const q = ui.search.trim().toLowerCase();
  return tasks.filter(
    (t) =>
      (ui.filter === 'all' || (ui.filter === 'active' ? t.status === 'running' : t.status !== 'running')) &&
      (!q || t.id.includes(q) || (t.description ?? '').toLowerCase().includes(q) || (t.command ?? '').toLowerCase().includes(q)),
  );
}

export function TaskList(props: {
  tasks: BackgroundTaskView[];
  sessions: SessionView[];
  ui: UiState;
  now: number;
  onUi: (p: Partial<UiState>) => void;
  onSelect: (t: TaskRef) => void;
}) {
  const { tasks, ui, now } = props;
  const shown = filterTasks(tasks, ui);
  const running = tasks.filter((t) => t.status === 'running').length;
  const counts = { active: running, finished: tasks.length - running, all: tasks.length };
  const select = (t: BackgroundTaskView) => props.onSelect({ sessionId: t.sessionId, taskId: t.id });
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const i = shown.findIndex((t) => sameTask(t, ui.task));
    const next = shown[Math.max(0, Math.min(shown.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1)))];
    if (next) select(next);
  };
  const card = (t: BackgroundTaskView) => <TaskCard task={t} now={now} selected={sameTask(t, ui.task)} onClick={() => select(t)} />;
  const groups = bySession(shown, props.sessions);
  return (
    <>
      <ListControls ui={ui} counts={counts} placeholder="Filter tasks" onUi={props.onUi} />
      <div class="run-list" tabIndex={0} onKeyDown={onKey} role="listbox">
        {groups
          ? groups.map((g) => (
              <>
                <SessionHead session={g.session} sessionId={g.sessionId} />
                {g.items.map(card)}
              </>
            ))
          : shown.map(card)}
        {!shown.length && <div class="muted pad">{tasks.length ? 'No tasks match.' : 'No background tasks yet.'}</div>}
      </div>
    </>
  );
}

function TaskCard({ task: t, now, selected, onClick }: { task: BackgroundTaskView; now: number; selected: boolean; onClick: () => void }) {
  const s = TASK_STATUS[t.status];
  return (
    <div class={`run-card ${selected ? 'selected' : ''}`} onClick={onClick} role="option" aria-selected={selected} title={t.command ?? t.summary ?? t.id}>
      <div class="run-card-top">
        <span class={`dot tone-${s.tone} ${t.status === 'running' ? 'pulse' : ''}`} title={s.label} />
        <span class="run-card-name">{taskTitle(t)}</span>
        <span class="run-card-time">{taskElapsed(t, now)}</span>
      </div>
      <div class="run-card-meta">
        <span>{t.kind === 'monitor' ? 'Monitor' : t.kind === 'bash' ? 'Shell' : 'Task'}</span>
        <span>{s.label}</span>
        {t.exitCode !== undefined && <span>exit {t.exitCode}</span>}
        {t.events > 0 && (
          <span>
            {t.events} event{t.events === 1 ? '' : 's'}
          </span>
        )}
        {t.ownerLabel && <span class="ellipsis">by {t.ownerLabel}</span>}
      </div>
    </div>
  );
}
