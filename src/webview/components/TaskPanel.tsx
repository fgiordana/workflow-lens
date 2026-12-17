import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { AgentRef, BackgroundTaskView, ControlRequestState, SessionView, TaskEvent } from '../../shared/protocol';
import { killTaskProblem, stopTaskProblem } from '../../shared/remote';
import { RequestBanner } from './RunPanel';
import { findMatches, parseAnsi } from '../../shared/ansi';
import { fmtAgo, fmtBytes, fmtClock, fmtCount, fmtDuration, plural } from '../../shared/format';
import { useFollow } from '../hooks';
import { post } from '../vscode';
import { AnsiView } from './AnsiView';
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
  /** When the file was last written, and how fast it grew over the last half minute (bytes per second). */
  mtime?: number;
  rate?: number;
}

/** The raw end of the output file (full-output mode). */
export interface TaskOutputFull {
  sessionId: string;
  taskId: string;
  text: string;
  size: number;
  from: number;
  capped: boolean;
  maxBytes: number;
  error?: string;
}

export interface TaskEvents {
  sessionId: string;
  taskId: string;
  events: TaskEvent[];
  dropped: number;
}

/** Load the file this much further back with each "Load earlier" (the host rounds to the same pages). */
export const PAGE_BYTES = 256 * 1024;
/** A running task whose output file has not been written for this long is called quiet. */
export const QUIET_MS = 60_000;

const fmtRate = (r?: number) => (r === undefined ? '' : r < 1 ? '0 B/s' : `${fmtBytes(r)}/s`);

export function TaskPanel(props: {
  task: BackgroundTaskView;
  output: TaskOutput | null;
  full: TaskOutputFull | null;
  events: TaskEvents | null;
  session?: SessionView;
  now: number;
  /** Shows an agent's activity (the agent that launched the task). */
  onAgent?: (ref: AgentRef) => void;
  /** Requests sent from the UI (Stop's are shown for this task). */
  requests?: ControlRequestState[];
}) {
  const { task: t, output, session, now } = props;
  const s = TASK_STATUS[t.status];
  const ref = { sessionId: t.sessionId, taskId: t.id };
  const expiresIn = t.kind === 'monitor' && t.status === 'running' && t.expiresAt ? t.expiresAt - now : undefined;
  const mine = <T extends { sessionId: string; taskId: string }>(x: T | null) => (x && x.sessionId === t.sessionId && x.taskId === t.id ? x : null);
  const out = mine(output);
  const mtime = out?.mtime ?? t.outputMtime;
  const lastWrite = mtime !== undefined && t.outputSize !== undefined ? Math.max(0, now - mtime) : undefined;
  const quiet = t.status === 'running' && lastWrite !== undefined && lastWrite > QUIET_MS;
  const stopProblem = stopTaskProblem(t);
  const killProblem = killTaskProblem(t);
  const stopReqs = (props.requests ?? []).filter((q) => q.action === 'stop-task' && q.taskId === t.id && q.sessionId === t.sessionId && now - q.updatedAt < 120_000);
  return (
    <section class="run">
      <header class="run-header">
        <div class="run-title-row">
          <h1>{taskTitle(t)}</h1>
          <TaskPill status={t.status} />
          <span class="chip">{t.kind === 'monitor' ? 'Monitor' : t.kind === 'bash' ? 'Shell command' : 'Task'}</span>
          {quiet && (
            <span class="chip tone-warn" title={`The output file has not been written for ${fmtAgo(lastWrite!)}`}>
              <Icon name="watch" /> quiet
            </span>
          )}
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
          {t.kind === 'monitor' && <Stat label="Events" value={fmtCount(t.events)} />}
          <Stat label="Output" value={t.outputSize !== undefined ? fmtBytes(t.outputSize) : '–'} sub={out?.rate !== undefined && t.status === 'running' && lastWrite !== undefined && lastWrite < 15_000 ? fmtRate(out.rate) : undefined} title="Size of the output file, and how fast it grew over the last half minute" />
          <Stat label="Last write" value={lastWrite !== undefined ? fmtAgo(lastWrite) : '–'} sub={quiet ? 'quiet' : undefined} title="When the output file was last written" />
          {expiresIn !== undefined && <Stat label="Expires in" value={expiresIn > 0 ? fmtDuration(expiresIn) : 'now'} />}
        </div>
        <div class="actions">
          {t.status === 'running' && (
            <button
              class="btn danger"
              disabled={!!stopProblem}
              onClick={() => post({ type: 'stopTask', ...ref })}
              title={stopProblem ? `Cannot stop it from here: ${stopProblem}` : 'Ask the session that started it to stop it (TaskStop, through the hook bridge); confirms first'}
            >
              <Icon name="debug-stop" /> Stop
            </button>
          )}
          {t.kind === 'bash' && (
            <button
              class="btn danger"
              disabled={!!killProblem}
              onClick={() => post({ type: 'killTask', ...ref })}
              title={
                killProblem
                  ? `Cannot kill it from here: ${killProblem}`
                  : 'End the processes that write this command’s output file (SIGTERM, then SIGKILL if you confirm), without Claude Code: works when its session is closed or the bridge is off. Lists them and confirms first'
              }
            >
              <Icon name="zap" /> <span class="btn-label">Kill process…</span>
            </button>
          )}
          <button class="btn" disabled={t.outputSize === undefined} onClick={() => post({ type: 'openTaskOutput', ...ref })} title="Open the output file in an editor">
            <Icon name="go-to-file" /> Open output
          </button>
          <button class="btn" disabled={t.outputSize === undefined} onClick={() => post({ type: 'followTaskOutput', ...ref, fromStart: false })} title="Stream the output in a read-only terminal, starting with its last 64 KB (colours kept; Ctrl+C closes it)">
            <Icon name="terminal" /> <span class="btn-label">Follow in terminal</span>
          </button>
          <button class="btn ghost" disabled={t.outputSize === undefined} onClick={() => post({ type: 'followTaskOutput', ...ref, fromStart: true })} title="Stream the output in a read-only terminal from the beginning of the file">
            <Icon name="debug-start" /> <span class="btn-label">Follow from start</span>
          </button>
          <button class="btn ghost" disabled={!t.command} onClick={() => t.command && post({ type: 'copy', text: t.command })}>
            <Icon name="copy" /> <span class="btn-label">Copy command</span>
          </button>
        </div>
        {stopReqs.map((q) => (
          <RequestBanner req={q} />
        ))}
      </header>
      <div class="tab-body task-body">
        <Details task={t} now={now} onAgent={props.onAgent} />
        {t.command && (
          <>
            <div class="act-label">Command</div>
            <pre class="cmd">{t.command}</pre>
          </>
        )}
        {t.kind === 'monitor' ? (
          <MonitorEvents key={`ev:${t.sessionId}/${t.id}`} task={t} events={mine(props.events)} />
        ) : (
          t.lastEvent && (
            <>
              <div class="act-label">{t.status === 'running' ? 'Last event' : 'Final event'}</div>
              <pre>{t.lastEvent}</pre>
            </>
          )
        )}
        <Output key={`${t.sessionId}/${t.id}`} task={t} output={out} full={mine(props.full)} running={t.status === 'running'} />
      </div>
    </section>
  );
}

/** Who launched the task, with what, where, and when. */
function Details({ task: t, now, onAgent }: { task: BackgroundTaskView; now: number; onAgent?: (ref: AgentRef) => void }) {
  const owner = t.ownerAgentId ? { scope: 'session' as const, sessionId: t.sessionId, agentId: t.ownerAgentId } : undefined;
  const end = t.endedAt ?? (t.status === 'running' ? now : t.lastActivity);
  return (
    <>
      <div class="act-label">Details</div>
      <dl class="facts" aria-label="Task details">
        <dt>Launched by</dt>
        <dd>
          {owner ? (
            t.ownerLabel && onAgent ? (
              <button class="link" onClick={() => onAgent(owner)} title="Show this agent's activity">
                <Icon name="organization" /> {t.ownerLabel}
              </button>
            ) : (
              <span>
                agent <span class="mono">{t.ownerAgentId}</span>
              </span>
            )
          ) : (
            'the main conversation'
          )}
        </dd>
        {t.launchTool && (
          <>
            <dt>Tool call</dt>
            <dd>
              {t.launchTool}
              {t.toolUseId ? (
                <>
                  {' '}
                  <button class="link mono" title="Copy the tool call id" onClick={() => post({ type: 'copy', text: t.toolUseId! })}>
                    <Icon name="copy" /> {t.toolUseId}
                  </button>
                </>
              ) : null}
            </dd>
          </>
        )}
        {t.cwd && (
          <>
            <dt>Working directory</dt>
            <dd class="mono" title="From the record of the launching tool call">
              {t.cwd}
            </dd>
          </>
        )}
        <dt>Timing</dt>
        <dd>
          {t.startedAt ? `started ${fmtClock(t.startedAt)}` : 'start unknown'}
          {t.endedAt ? `, ended ${fmtClock(t.endedAt)}` : ''}
          {t.startedAt && end ? `, ${fmtDuration(Math.max(0, end - t.startedAt))}${t.endedAt ? '' : ' so far'}` : ''}
          {t.lastActivity ? `, last activity ${fmtAgo(Math.max(0, now - t.lastActivity))}` : ''}
        </dd>
      </dl>
    </>
  );
}

/** The events Claude was notified about, oldest first (text is shown as text: it comes from the watched command). */
function MonitorEvents({ task: t, events }: { task: BackgroundTaskView; events: TaskEvents | null }) {
  const list = events?.events ?? [];
  const { ref, onScroll, onWheel } = useFollow<HTMLOListElement>(`${list.length}:${list[list.length - 1]?.at ?? ''}`);
  const dropped = events?.dropped ?? 0;
  return (
    <>
      <div class="output-head">
        <span class="act-label">Events</span>
        <span class="muted">
          {fmtCount(t.events)} notified{list.length < t.events ? `, last ${fmtCount(list.length)} kept` : ''}
        </span>
      </div>
      {!events && t.events > 0 ? (
        <Empty icon="loading~spin" title="Loading events…" />
      ) : !list.length ? (
        <p class="muted">No event has been reported yet.</p>
      ) : (
        <ol class="events" ref={ref} tabIndex={0} aria-label="Monitor events" onScroll={onScroll} onWheel={onWheel}>
          {dropped > 0 && <li class="events-note muted">… {plural(dropped, 'older event', 'older events')} not kept (truncated)</li>}
          {list.map((e, i) => (
            <li key={`${e.at ?? ''}:${i}`} class={e.end ? 'ev-end' : ''}>
              <span class="muted num ev-time" title={e.at ? new Date(e.at).toISOString() : undefined}>
                {fmtClock(e.at)}
              </span>
              <span class="ev-text">
                {e.end && <span class="chip">ended</span>} {e.text}
              </span>
            </li>
          ))}
        </ol>
      )}
    </>
  );
}

function Output({ task, output, full, running }: { task: BackgroundTaskView; output: TaskOutput | null; full: TaskOutputFull | null; running: boolean }) {
  const [mode, setMode] = useState<'tail' | 'full'>('tail');
  const [bytes, setBytes] = useState(PAGE_BYTES);
  const ref = { sessionId: task.sessionId, taskId: task.id };
  // Full mode asks the host for the end of the file: more of it with each "Load earlier".
  const first = useRef(true);
  useEffect(() => {
    const wasFirst = first.current;
    first.current = false;
    if (wasFirst && mode === 'tail') return; // nothing asked for yet, nothing to cancel
    post({ type: 'loadTaskOutput', ...ref, bytes: mode === 'full' ? bytes : null });
    return () => {
      if (mode === 'full') post({ type: 'loadTaskOutput', ...ref, bytes: null });
    };
  }, [mode, bytes]); // eslint-disable-line react-hooks/exhaustive-deps
  const modeButton = (
    <button class="btn ghost small" aria-pressed={mode === 'full'} onClick={() => setMode(mode === 'full' ? 'tail' : 'full')} title={mode === 'full' ? 'Back to the live tail' : 'Load more than the tail, with colours and search'}>
      <Icon name={mode === 'full' ? 'list-flat' : 'list-tree'} /> {mode === 'full' ? 'Tail only' : 'Full output'}
    </button>
  );
  if (mode === 'full') return <FullOutput output={output} full={full} running={running} bytes={bytes} onMore={() => setBytes((b) => b + PAGE_BYTES)} modeButton={modeButton} />;
  return <TailOutput output={output} running={running} modeButton={modeButton} />;
}

function TailOutput({ output, running, modeButton }: { output: TaskOutput | null; running: boolean; modeButton: preact.ComponentChildren }) {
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
        {modeButton}
        <button class="btn ghost small" onClick={() => post({ type: 'copy', text: output.text })} title="Copy the text shown, without colours">
          <Icon name="copy" /> Copy output
        </button>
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

function FullOutput({ output, full, running, bytes, onMore, modeButton }: { output: TaskOutput | null; full: TaskOutputFull | null; running: boolean; bytes: number; onMore: () => void; modeButton: preact.ComponentChildren }) {
  const text = useMemo(() => (full && !full.error ? parseAnsi(full.text) : null), [full?.text]);
  const [wrap, setWrap] = useState(false);
  const [query, setQuery] = useState('');
  const [cur, setCur] = useState(0);
  const matches = useMemo(() => (text ? findMatches(text.plain, query) : []), [text, query]);
  useEffect(() => setCur(0), [query]);
  const active = matches.length ? Math.min(cur, matches.length - 1) : -1;
  const step = (d: number) => matches.length && setCur((c) => (Math.min(c, matches.length - 1) + d + matches.length) % matches.length);
  const { ref, follow, setFollow, onScroll, onWheel } = useFollow<HTMLPreElement>(full ? `${full.size}:${full.from}:${full.text.length}` : '');
  if (!full) return <Empty icon="loading~spin" title="Loading output…" />;
  if (full.error) return <Empty icon="output" title="No output">{full.error}</Empty>;
  const loaded = full.size - full.from;
  const more = full.from > 0 && !full.capped;
  const loadEarlier = () => {
    setFollow(false); // the text grows at the top: stay where the reader is
    onMore();
  };
  return (
    <>
      <div class="output-head">
        <span class="act-label">Full output</span>
        <span class="muted">{full.from > 0 ? `last ${fmtBytes(loaded)} of ${fmtBytes(full.size)}` : fmtBytes(full.size)}</span>
        <span class="grow" />
        {modeButton}
        <button class="btn ghost small" onClick={() => post({ type: 'copy', text: text?.plain ?? '' })} title="Copy the loaded text, without colours">
          <Icon name="copy" /> Copy output
        </button>
        {running && (
          <label class="toggle">
            <input type="checkbox" checked={follow} onChange={(e) => setFollow((e.target as HTMLInputElement).checked)} /> follow
          </label>
        )}
      </div>
      <div class="output-tools" role="search" aria-label="Search the output">
        <div class="search">
          <Icon name="search" />
          <input
            type="search"
            placeholder="Search the loaded text"
            aria-label="Search the loaded output (case-insensitive)"
            value={query}
            onInput={(e) => setQuery((e.target as HTMLInputElement).value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                step(e.shiftKey ? -1 : 1);
              } else if (e.key === 'Escape') {
                e.stopPropagation(); // clears the search instead of closing the task
                setQuery('');
              }
            }}
          />
        </div>
        <button class="icon-btn" title="Previous match (Shift+Enter)" aria-label="Previous match" disabled={!matches.length} onClick={() => step(-1)}>
          <Icon name="arrow-up" />
        </button>
        <button class="icon-btn" title="Next match (Enter)" aria-label="Next match" disabled={!matches.length} onClick={() => step(1)}>
          <Icon name="arrow-down" />
        </button>
        <span class="muted num" role="status" aria-live="polite">
          {query ? (matches.length ? `${active + 1} of ${matches.length >= 5000 ? '5000+' : matches.length}` : 'no matches') : ''}
        </span>
        <span class="grow" />
        <label class="toggle">
          <input type="checkbox" checked={wrap} onChange={(e) => setWrap((e.target as HTMLInputElement).checked)} /> wrap lines
        </label>
      </div>
      {text && <AnsiView text={text} matches={matches} matchLen={query.length} active={active} wrap={wrap} label="Full task output" containerRef={ref} onScroll={onScroll} onWheel={onWheel} />}
      <div class="output-foot">
        {more && (
          <button class="btn small" onClick={loadEarlier} title={`Load another ${fmtBytes(PAGE_BYTES)} before what is shown`}>
            <Icon name="arrow-up" /> Load earlier ({fmtBytes(Math.min(PAGE_BYTES, full.from))} more)
          </button>
        )}
        {full.capped && (
          <span class="muted" role="note">
            Only the last {fmtBytes(full.maxBytes)} can be loaded; the first {fmtBytes(full.from)} of this {fmtBytes(full.size)} file are not shown. Use Open output or Follow from start to read them.
          </span>
        )}
        {!more && !full.capped && <span class="muted">The whole file is loaded.</span>}
        {output && output.size > full.size && <span class="muted">The file has grown since.</span>}
      </div>
    </>
  );
}
