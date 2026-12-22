// The run's saved progress (a Pause), a Pause in progress, and interrupted agents with nothing
// saved. Everything here comes from the host's PauseView; the buttons post `pauseOp` requests,
// which the host validates and resolves against the run's record.
import type { ControlRequestState, PauseCallView, PauseOp, PauseProgress, RunView } from '../../shared/protocol';
import { fmtAgo, fmtDuration, plural, recentlyInterrupted } from '../../shared/format';
import { post } from '../vscode';
import { Icon } from './common';

const op = (runId: string, o: PauseOp, extra: { path?: string; key?: string } = {}) => post({ type: 'pauseOp', runId, op: o, ...extra });

const REQUEST_TEXT: Partial<Record<ControlRequestState['state'], string>> = {
  queued: 'sent, waiting for the hook bridge',
  delivered: 'delivered, Claude is stopping it',
  done: 'Claude stopped it',
};

const PAUSING_TEXT: Record<PauseProgress['state'], string> = {
  stopping: 'asking Claude to stop the run',
  'waiting-chat': 'the stop request is in the Claude chat: press Enter there to send it. Progress is saved as soon as the run stops',
  saving: 'run stopped, saving the interrupted agents\u2019 progress',
};

/** "Pause: asking Claude to stop the run (delivered)…"; Cancel Pause only while the request waits in the chat. */
export function PausingBanner({ run: r, now, req }: { run: RunView; now: number; req?: ControlRequestState }) {
  const p = r.pausing;
  if (!p) return null;
  const reqText = p.state === 'stopping' && req ? REQUEST_TEXT[req.state] : undefined;
  return (
    <div class={`banner tone-${p.state === 'waiting-chat' ? 'warn' : 'run'}`}>
      <Icon name={p.state === 'waiting-chat' ? 'comment-discussion' : 'loading~spin'} />
      <strong>Pause</strong>
      <span role="status">
        {PAUSING_TEXT[p.state]}
        {reqText ? ` (${reqText})` : ''}…
      </span>
      <span class="muted" aria-hidden="true">
        {fmtDuration(now - p.since)}
      </span>
      <span class="grow" />
      {p.state === 'waiting-chat' && (
        <button class="btn ghost small" onClick={() => op(r.runId, 'cancelPause')} title="Don't pause: the stop message stays unsent in the chat, and nothing is saved">
          Cancel Pause
        </button>
      )}
    </div>
  );
}

const OUTCOME: Record<PauseCallView['outcome'], { text: string; tone: string }> = {
  waiting: { text: 'waiting for Resume', tone: 'warn' },
  continued: { text: 'continued after Resume', tone: 'run' },
  finished: { text: 'finished after Resume', tone: 'ok' },
  'new-run': { text: 'a new run started instead: saved progress not used', tone: 'muted' },
};

/** "Dec 19, 14:03 (2 d ago)" */
const savedWhen = (t: number, now: number) => `${new Date(t).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })} (${fmtAgo(now - t)})`;

/** The saved progress card (or the interrupted-agents note when nothing is saved). */
export function SavedProgress({ run: r, now }: { run: RunView; now: number }) {
  const v = r.pause;
  const active = (r.status === 'running' || r.status === 'stalled') && !r.ownerClosed;
  if (!v) {
    if (active || r.pausing || !recentlyInterrupted(r, now)) return null;
    return (
      <section class="pause-card pause-none" aria-label="Interrupted agents">
        <div class="pause-head">
          <Icon name="debug-restart" />
          <strong>{plural(r.interrupted ?? 0, 'agent was', 'agents were')} interrupted</strong>
          <span class="muted">
            {r.ownerClosed ? 'The session that ran it is closed. ' : ''}Their edits are in your files, unsaved: Save Progress keeps them in a private snapshot before you change these files.
          </span>
          <span class="grow" />
          <button class="btn small" onClick={() => op(r.runId, 'save')} title="Snapshot the working tree privately (nothing in it changes) and write a summary of each interrupted agent">
            <Icon name="save" /> Save Progress
          </button>
        </div>
      </section>
    );
  }
  if (v.unreadable) {
    return (
      <section class="pause-card tone-warn" aria-label="Saved progress">
        <div class="pause-head">
          <Icon name="warning" />
          <strong>Saved progress cannot be used</strong>
          <span class="muted">The record {v.unreadable}. It is ignored; Delete removes it.</span>
          <span class="grow" />
          <button class="btn ghost small" onClick={() => op(r.runId, 'delete')} title="Delete the record and this run's snapshot refs (asks first)">
            <Icon name="trash" /> Delete
          </button>
        </div>
      </section>
    );
  }
  const waiting = v.calls.some((c) => c.outcome === 'waiting');
  const fixable = v.trees.filter((t) => t.error && t.fix);
  const files = v.trees.reduce((n, t) => n + t.files, 0);
  // Which files Set Aside can take is worked out when it is clicked (it says so when none can).
  const canSetAside = v.trees.some((t) => t.kind === 'checkout' && t.snapshot && t.files > 0) && v.calls.some((c) => c.files.length > 0);
  return (
    <section class="pause-card" aria-label="Saved progress">
      <div class="pause-head">
        <Icon name={v.completed ? 'pass' : 'debug-pause'} />
        <strong>Saved progress</strong>
        <span class="muted">
          pause #{v.seq} · saved {savedWhen(v.savedAt, now)}
          {v.stoppedAt !== undefined && v.lateMs > 60_000 ? `, ${fmtDuration(v.lateMs)} after the run stopped` : ''} · {plural(v.calls.length, 'interrupted agent')} · {plural(files, 'changed file')}
        </span>
        <span class="grow" />
        <button class="btn ghost small" onClick={() => op(r.runId, 'copySummary')} title="Copy the summary (Markdown)" aria-label="Copy Summary">
          <Icon name="copy" /> <span class="btn-label">Copy Summary</span>
        </button>
        <button class="btn ghost small" onClick={() => op(r.runId, 'openSummary')} title="Open the summary as a Markdown document" aria-label="Open Summary">
          <Icon name="note" /> <span class="btn-label">Open Summary</span>
        </button>
        <button class="btn ghost small" onClick={() => op(r.runId, 'delete')} title="Delete the snapshot refs and the summary (the working tree is not changed)" aria-label="Delete saved progress">
          <Icon name="trash" /> <span class="btn-label">Delete…</span>
        </button>
      </div>
      {v.completed && (
        <p class="pause-note muted">
          The run completed after the pause, so its snapshot was deleted. This summary is kept until {new Date(v.completed.summaryUntil).toLocaleDateString()}.
        </p>
      )}
      {!v.completed && waiting && v.ownerOpen === false && (
        <div class="pause-lead tone-warn">
          <Icon name="warning" />
          <span>The session that started this run is closed. Reopen it first: only that session can resume the run with its cached results and continue the interrupted agents.</span>
          <button class="btn small" onClick={() => op(r.runId, 'reopenSession')}>
            <Icon name="terminal" /> Reopen Session in Terminal…
          </button>
          <button class="btn ghost small" onClick={() => op(r.runId, 'copyResumeCommand')}>
            <Icon name="copy" /> Copy Resume Command
          </button>
        </div>
      )}
      {v.setAside > 0 && (
        <div class={`pause-lead ${waiting ? '' : 'tone-warn'}`}>
          <Icon name="archive" />
          <span title={v.setAsideList?.join('\n')}>
            {plural(v.setAside, 'file')} set aside at the pause {v.setAside === 1 ? 'is' : 'are'} back at the committed version; {v.setAside === 1 ? 'its' : 'their'} content is only in the snapshot.{' '}
            {waiting ? 'Resume restores them first.' : `${v.setAside === 1 ? 'It was' : 'They were'} not restored at Resume (resumed from the chat, or changed since).`}
          </span>
          <button class="btn small" onClick={() => op(r.runId, 'restoreSetAside')} title="Bring the set-aside files back from the snapshot now (each only if it is still the committed version)">
            <Icon name="discard" /> Restore Set-Aside Files…
          </button>
        </div>
      )}
      {!v.settled && <p class="pause-note tone-warn">Files were still changing when the snapshot was taken.</p>}
      {v.stoppedAt !== undefined && v.lateMs > 3600_000 && <p class="pause-note tone-warn">Saved {fmtDuration(v.lateMs)} after the run stopped: later edits to these files are included.</p>}
      <ul class="pause-trees">
        {v.trees.map((t) => (
          <li>
            <Icon name={t.kind === 'worktree' ? 'git-branch' : 'repo'} />
            <span class="mono">{t.label}</span>
            {t.error ? (
              <span class="tone-warn">
                No snapshot: {t.error}. {t.fix ? `${t.fix} ` : ''}Your files were not changed; the agents' edits are still in the working tree.
              </span>
            ) : (
              <span class="muted">
                {t.branch ?? '(detached)'} @ {(t.base ?? '').slice(0, 7)}
                {t.snapshot ? ` → ${t.snapshot.slice(0, 7)}` : ''} · {plural(t.files, 'file')} <span class="tone-ok">+{t.added}</span> <span class="tone-err">−{t.removed}</span>
              </span>
            )}
            {t.skipped.length > 0 && (
              <details class="pause-skipped">
                <summary class="muted">{plural(t.skipped.length, 'file')} not saved</summary>
                <ul>
                  {t.skipped.slice(0, 20).map((x) => (
                    <li>
                      <span class="mono">{x.path}</span> <span class="muted">({x.reason})</span>
                    </li>
                  ))}
                  {t.skipped.length > 20 && <li class="muted">and {t.skipped.length - 20} more</li>}
                </ul>
              </details>
            )}
          </li>
        ))}
      </ul>
      <div class="pause-calls">
        {v.calls.map((c) => (
          <PausedCall runId={r.runId} call={c} canDiff={!v.completed} />
        ))}
      </div>
      {v.unattributed.length > 0 && (
        <p class="pause-note muted" title={v.unattributed.join('\n')}>
          Also uncommitted (no paused agent edited them, saved in the snapshot too): {v.unattributed.slice(0, 6).join(', ')}
          {v.unattributed.length > 6 ? ` and ${v.unattributed.length - 6} more` : ''}
        </p>
      )}
      {!v.completed && (
        <div class="pause-actions">
          <button class="btn small" onClick={() => op(r.runId, 'showChanges')} disabled={!files}>
            <Icon name="diff" /> Show Changes…
          </button>
          {canSetAside && waiting && (
            <button class="btn small" onClick={() => op(r.runId, 'setAside')} title="Put the paused agents' files back to their committed version (your own edits to them too); everything stays in the snapshot and Resume restores them">
              <Icon name="archive" /> Set Aside…
            </button>
          )}
          {fixable.length > 0 && waiting && (
            <button class="btn small" onClick={() => op(r.runId, 'retry')} title="Take the snapshot again (a new pause number)">
              <Icon name="refresh" /> Save Again
            </button>
          )}
          {!waiting && !active && !!r.interrupted && (
            <button class="btn small" onClick={() => op(r.runId, 'save')} title="Agents were interrupted again since this pause: save their progress (a new pause)">
              <Icon name="save" /> Save Progress
            </button>
          )}
          {waiting && <span class="muted">Resume reuses finished agents from the cache, and Claude Code continues each interrupted agent where it stopped.</span>}
        </div>
      )}
    </section>
  );
}

const TODO: Record<string, { icon: string; label: string }> = {
  completed: { icon: 'pass', label: 'done' },
  in_progress: { icon: 'circle-filled', label: 'in progress' },
  pending: { icon: 'circle-large-outline', label: 'pending' },
};

function PausedCall({ runId, call: c, canDiff }: { runId: string; call: PauseCallView; canDiff: boolean }) {
  const o = OUTCOME[c.outcome];
  return (
    <div class="pause-call">
      <div class="pause-call-head">
        <strong>{c.label}</strong>
        {c.phase && <span class="muted">{c.phase}</span>}
        <span class={`chip tone-${o.tone}`}>{o.text}</span>
        <span class="muted">{plural(c.toolCalls, 'tool call')}</span>
        <span class="grow" />
        <button class="btn ghost small" onClick={() => op(runId, 'openAttemptTranscript', { key: c.key })} title="Open the paused attempt's transcript" aria-label={`Transcript of ${c.label}'s paused attempt`}>
          <Icon name="file-text" /> <span class="btn-label">Transcript</span>
        </button>
      </div>
      {c.interrupted && (
        <div class="muted">
          Interrupted during <span class="mono">{c.interrupted}</span>
        </div>
      )}
      {c.files.length > 0 ? (
        <div class="pause-files">
          <span class="muted">Changed:</span>
          {c.files.slice(0, 20).map((f) =>
            canDiff ? (
              <button class="link mono" onClick={() => op(runId, 'showChanges', { path: f, key: c.key })} title="Compare with the committed version">
                {f}
              </button>
            ) : (
              <span class="mono">{f}</span>
            ),
          )}
          {c.files.length > 20 && <span class="muted">and {c.files.length - 20} more</span>}
        </div>
      ) : (
        <div class="muted">No files changed</div>
      )}
      {c.tried.length > 0 && <div class="muted">Edited with no net change: {c.tried.slice(0, 8).join(', ')}</div>}
      {c.outside.length > 0 && <div class="tone-warn">Changed outside the repository (not saved): {c.outside.slice(0, 5).join(', ')}</div>}
      {c.todos.length > 0 && (
        <ul class="pause-todos" aria-label="Task list">
          {c.todos.map((t) => {
            const m = TODO[t.status] ?? TODO.pending;
            return (
              <li class={`todo-${t.status}`}>
                <span title={m.label}>
                  <Icon name={m.icon} />
                </span>{' '}
                <span class="sr-only">{m.label}: </span>
                {t.text}
              </li>
            );
          })}
        </ul>
      )}
      {c.lastText && (
        <details class="pause-last">
          <summary>Last message</summary>
          <pre>{c.lastText}</pre>
        </details>
      )}
    </div>
  );
}
