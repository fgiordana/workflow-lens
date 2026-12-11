import type { BackgroundTaskView, SessionView, TaskRef } from '../../shared/protocol';
import { fmtDuration } from '../../shared/format';
import { optionId } from '../a11y';
import { useListbox } from '../hooks';
import { inSession, type SessionFilterInfo } from '../sessionFilter';
import type { UiState } from '../vscode';
import { Dot, TASK_STATUS } from './common';
import { SessionFilterChip, SessionFilterEmpty } from './SessionFilter';
import { ListControls, ListGroup, SessionHead, bySession } from './Sidebar';

export const taskTitle = (t: BackgroundTaskView) => t.description || t.command?.split('\n')[0].slice(0, 160) || t.id;
export const sameTask = (t: BackgroundTaskView, r?: TaskRef | null) => !!r && t.sessionId === r.sessionId && t.id === r.taskId;
const taskKey = (sessionId: string, taskId: string) => `${sessionId}/${taskId}`;

export function taskElapsed(t: BackgroundTaskView, now: number): string {
  const end = t.endedAt ?? (t.status === 'running' ? now : t.lastActivity);
  return t.startedAt && end ? fmtDuration(end - t.startedAt) : '';
}

export function filterTasks(tasks: BackgroundTaskView[], ui: UiState) {
  const q = ui.search.trim().toLowerCase();
  return tasks.filter(
    (t) =>
      inSession(ui.sessionFilter, t.sessionId) &&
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
  /** The session the list is filtered to (ui.sessionFilter), resolved. */
  sessionFilter?: SessionFilterInfo | null;
}) {
  const { ui, now } = props;
  const tasks = props.tasks.filter((t) => inSession(ui.sessionFilter, t.sessionId));
  const shown = filterTasks(tasks, ui);
  const clear = () => props.onUi({ sessionFilter: null });
  const running = tasks.filter((t) => t.status === 'running').length;
  const counts = { active: running, finished: tasks.length - running, all: tasks.length };
  const select = (t: BackgroundTaskView) => props.onSelect({ sessionId: t.sessionId, taskId: t.id });
  const groups = bySession(shown, props.sessions);
  // Keyboard order is the visual order (grouped by session when there are several).
  const ordered = groups ? groups.flatMap((g) => g.items) : shown;
  const listbox = useListbox({
    prefix: 'task',
    label: 'Background tasks',
    keys: ordered.map((t) => taskKey(t.sessionId, t.id)),
    active: ui.task ? taskKey(ui.task.sessionId, ui.task.taskId) : undefined,
    onSelect: (i) => select(ordered[i]),
  });
  const card = (t: BackgroundTaskView) => <TaskCard key={taskKey(t.sessionId, t.id)} task={t} now={now} selected={sameTask(t, ui.task)} onClick={() => select(t)} />;
  return (
    <>
      <ListControls ui={ui} counts={counts} placeholder="Filter tasks" onUi={props.onUi} />
      <SessionFilterChip f={props.sessionFilter} onClear={clear} />
      {shown.length ? (
        <div class="run-list" {...listbox}>
          {groups
            ? groups.map((g) => (
                <ListGroup key={g.sessionId} id={optionId('task-group', g.sessionId)} head={(id) => <SessionHead id={id} session={g.session} sessionId={g.sessionId} />}>
                  {g.items.map(card)}
                </ListGroup>
              ))
            : shown.map(card)}
        </div>
      ) : (
        <div class="run-list">
          {props.sessionFilter && !tasks.length ? (
            <SessionFilterEmpty f={props.sessionFilter} what="tasks" onClear={clear} />
          ) : (
            <div class="muted pad">{tasks.length ? 'No tasks match.' : 'No background tasks yet.'}</div>
          )}
        </div>
      )}
    </>
  );
}

function TaskCard({ task: t, now, selected, onClick }: { task: BackgroundTaskView; now: number; selected: boolean; onClick: () => void }) {
  const s = TASK_STATUS[t.status];
  return (
    <div
      id={optionId('task', taskKey(t.sessionId, t.id))}
      class={`run-card ${selected ? 'selected' : ''}`}
      onClick={onClick}
      role="option"
      aria-selected={selected}
      title={t.command ?? t.summary ?? t.id}
    >
      <div class="run-card-top">
        <Dot class={`tone-${s.tone} ${t.status === 'running' ? 'pulse' : ''}`} title={s.label} decorative />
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
