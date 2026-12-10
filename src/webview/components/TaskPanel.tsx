import type { BackgroundTaskView, SessionView } from '../../shared/protocol';
import { fmtBytes, fmtClock, fmtDuration } from '../../shared/format';
import { useFollow } from '../hooks';
import { post } from '../vscode';
import { Empty, Icon, Stat, TASK_STATUS, TaskPill } from './common';
import { sessionName } from './Sidebar';
import { taskElapsed, taskTitle } from './TaskList';

export interface TaskOutput {
  sessionId: string;
  taskId: string;
  text: string;
  size: number;
  truncated: boolean;
  error?: string;
}

export function TaskPanel({ task: t, output, session, now }: { task: BackgroundTaskView; output: TaskOutput | null; session?: SessionView; now: number }) {
  const s = TASK_STATUS[t.status];
  const ref = { sessionId: t.sessionId, taskId: t.id };
  const expiresIn = t.kind === 'monitor' && t.status === 'running' && t.expiresAt ? t.expiresAt - now : undefined;
  return (
    <section class="run">
      <header class="run-header">
        <div class="run-title-row">
          <h1>{taskTitle(t)}</h1>
          <TaskPill status={t.status} />
          <span class="chip">{t.kind === 'monitor' ? 'Monitor' : t.kind === 'bash' ? 'Shell command' : 'Task'}</span>
        </div>
        {t.summary && <p class="run-desc">{t.summary}</p>}
        <div class="run-ids">
          <button class="link mono" title="Copy task ID" onClick={() => post({ type: 'copy', text: t.id })}>
            <Icon name="copy" /> {t.id}
          </button>
          <span class="muted" title={`Session ${t.sessionId}`}>
            {sessionName(session, t.sessionId)}
            {session?.live ? ' · live' : ''}
          </span>
          {t.ownerLabel && <span class="muted">launched by {t.ownerLabel}</span>}
          {t.startedAt && <span class="muted">started {fmtClock(t.startedAt)}</span>}
        </div>
        <div class="stats">
          <Stat label="Elapsed" value={taskElapsed(t, now) || '–'} sub={t.endedAt ? 'final' : undefined} />
          <Stat label="Status" value={s.label} sub={t.exitCode !== undefined ? `exit ${t.exitCode}` : undefined} title={s.title} />
          {t.kind === 'monitor' && <Stat label="Events" value={String(t.events)} />}
          <Stat label="Output" value={t.outputSize !== undefined ? fmtBytes(t.outputSize) : '–'} />
          {expiresIn !== undefined && <Stat label="Expires in" value={expiresIn > 0 ? fmtDuration(expiresIn) : 'now'} />}
        </div>
        <div class="actions">
          <button class="btn" disabled={t.outputSize === undefined} onClick={() => post({ type: 'openTaskOutput', ...ref })} title="Open the output file in an editor">
            <Icon name="go-to-file" /> Open output
          </button>
          <button class="btn ghost" disabled={!t.command} onClick={() => t.command && post({ type: 'copy', text: t.command })}>
            <Icon name="copy" /> <span class="btn-label">Copy command</span>
          </button>
        </div>
      </header>
      <div class="tab-body task-body">
        {t.command && (
          <>
            <div class="act-label">Command</div>
            <pre class="cmd">{t.command}</pre>
          </>
        )}
        {t.lastEvent && (
          <>
            <div class="act-label">{t.status === 'running' ? 'Last event' : 'Final event'}</div>
            <pre>{t.lastEvent}</pre>
          </>
        )}
        <Output
          key={`${t.sessionId}/${t.id}`}
          output={output && output.sessionId === t.sessionId && output.taskId === t.id ? output : null}
          running={t.status === 'running'}
        />
      </div>
    </section>
  );
}

function Output({ output, running }: { output: TaskOutput | null; running: boolean }) {
  // The text is a tail of the file: follow its size, which changes even when the tail looks the same.
  const { ref, follow, setFollow, onScroll, onWheel } = useFollow<HTMLPreElement>(output ? `${output.size}:${output.text.length}` : '');
  if (!output) return <Empty icon="loading~spin" title="Loading output…" />;
  if (output.error) return <Empty icon="output" title="No output">{output.error}</Empty>;
  return (
    <>
      <div class="output-head">
        <span class="act-label">Output</span>
        <span class="muted">{output.truncated ? `last part of ${fmtBytes(output.size)}` : fmtBytes(output.size)}</span>
        <span class="grow" />
        {running && (
          <label class="toggle">
            <input type="checkbox" checked={follow} onChange={(e) => setFollow((e.target as HTMLInputElement).checked)} /> follow
          </label>
        )}
      </div>
      <pre class="output" ref={ref} tabIndex={0} aria-label="Task output" onScroll={onScroll} onWheel={onWheel}>
        {output.text || '(empty)'}
      </pre>
    </>
  );
}
