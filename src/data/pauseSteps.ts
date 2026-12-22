// The decisions of Pause and Resume, without VS Code (src/host/pause.ts runs them and shows the
// dialogs): whether Pause stops the run first or saves at once, how it waits for the run to stop and
// for its files to settle, the one notification that ends every Pause, and which checks Resume
// runs before it sends its request. Unit-tested with a fake clock in test/pauseSteps.test.ts.
import type { ControlRequestState, RunStatus, RunView } from '../shared/protocol';
import { plural } from '../shared/format';
import { SNAPSHOT_ERRORS } from './pauses';
import type { SaveResult } from './pauseFlow';

export const isActive = (r: Pick<RunView, 'status'>) => r.status === 'running' || r.status === 'stalled';

/** The session that started a run is known to be closed (open sessions are known and it is not one of them). */
export const ownerClosed = (sessionId: string, live: ReadonlySet<string> | null | undefined) => !!live && !live.has(sessionId);

/**
 * What Pause does with a run: 'stop' it first (it is running and its session is open or unknown);
 * 'save-closed' at once (it looks active, but its session is closed, so it cannot be running and a
 * stop would be refused); 'save-stopped' at once (it is not running); or 'nothing' (not running and
 * no agent was interrupted).
 */
export type PauseStart = 'stop' | 'save-closed' | 'save-stopped' | 'nothing';
export function pauseStart(run: Pick<RunView, 'status' | 'sessionId'>, live: ReadonlySet<string> | null, interrupted: number): PauseStart {
  if (isActive(run) && !ownerClosed(run.sessionId, live)) return 'stop';
  if (!interrupted) return 'nothing';
  return isActive(run) ? 'save-closed' : 'save-stopped';
}

export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export interface WaitDeps extends Clock {
  run(): Pick<RunView, 'status' | 'endedAt' | 'lastActivity'> | undefined;
  request(): Pick<ControlRequestState, 'state' | 'note'> | undefined;
  cancelled(): boolean;
  /** The stop request went to the chat (bridge fallback): called once. */
  onFallback?(): void;
}

export const WAIT = {
  pollMs: 1000,
  /** A stop acknowledged as done while the run still looks active: give the files this long. */
  doneGraceMs: 10_000,
  /** The prefilled chat (bridge fallback) or a delivered request can take this long (the bridge's own limit is 15 min). */
  maxMs: 16 * 60_000,
};

export type WaitResult = { stoppedAt: number; status?: RunStatus } | { error: string; cancelled?: true };

/**
 * Waits until the run is seen stopped, its stop request failed or timed out (at once: nothing is
 * saved), or the time is up. A request acknowledged as done counts as stopped after doneGraceMs.
 */
export async function waitStopped(d: WaitDeps, o = WAIT): Promise<WaitResult> {
  const start = d.now();
  let doneAt: number | undefined;
  let fallback = false;
  while (!d.cancelled()) {
    const r = d.run();
    if (!r) return { error: 'the run is no longer tracked' };
    if (!isActive(r)) return { stoppedAt: r.endedAt ?? r.lastActivity ?? d.now(), status: r.status };
    const q = d.request();
    if (q?.state === 'failed' || q?.state === 'timeout') return { error: q.note || (q.state === 'timeout' ? 'Claude did not confirm the stop' : 'the stop request failed') };
    if (q?.state === 'fallback' && !fallback) {
      fallback = true;
      d.onFallback?.();
    }
    if (q?.state === 'done') {
      doneAt ??= d.now();
      if (d.now() - doneAt >= o.doneGraceMs) return { stoppedAt: doneAt };
    }
    if (d.now() - start >= o.maxMs) return { error: fallback ? 'the prefilled stop message was not sent in time' : 'the run did not stop' };
    await d.sleep(o.pollMs);
  }
  return { error: 'cancelled', cancelled: true };
}

export interface SettleDeps extends Clock {
  cancelled(): boolean;
  /** When the paused attempts' transcripts were last written (ms; 0 when unknown). */
  newestWrite(): number;
  /** A digest of the trees' git status and file times (src/data/snapshot.ts statusDigest). */
  digest(): Promise<string>;
}

export const SETTLE = { quietMs: 3000, maxMs: 30_000, stepMs: 1500 };

/** Waits until the transcripts were quiet quietMs and the digest is the same twice in a row (at most maxMs): true when they were. */
export async function settle(d: SettleDeps, o = SETTLE): Promise<boolean> {
  const start = d.now();
  let last = '';
  while (!d.cancelled() && d.now() - start < o.maxMs) {
    const digest = await d.digest();
    if (d.now() - d.newestWrite() >= o.quietMs && digest && digest === last) return true;
    last = digest;
    await d.sleep(o.stepMs);
  }
  return false;
}

export type ToastAction = 'Open' | 'Copy Summary' | 'Save Progress';
export interface Toast {
  level: 'info' | 'warn';
  text: string;
  actions: ToastAction[];
}

/**
 * The one notification that ends a Pause (none when it was cancelled: the cancel says what
 * happened). `result` undefined: no agent was interrupted.
 */
export function pauseToast(name: string, o: { cancelled?: boolean; stopError?: string; stillActive?: boolean; status?: RunStatus; result?: SaveResult }): Toast | undefined {
  const w = `Workflow "${name}"`;
  if (o.cancelled) return undefined;
  if (o.stopError) {
    return {
      level: 'warn',
      text: `Pause "${name}" failed: ${o.stopError}. Nothing was saved${o.stillActive ? ', and the run is still running' : ''}.`,
      actions: o.stillActive ? [] : ['Save Progress'],
    };
  }
  const r = o.result;
  if (!r) {
    if (o.status === 'completed') return { level: 'info', text: `${w} completed before it could be paused.`, actions: ['Open'] };
    return { level: 'info', text: `${w} paused. No agent was running, so there was nothing to save; Resume reuses the finished agents.`, actions: ['Open'] };
  }
  if ('error' in r) {
    return { level: 'warn', text: `${w} stopped, but its progress was not saved: ${r.error}. Your files were not changed.`, actions: ['Open', 'Save Progress'] };
  }
  const b = r.body;
  const agents = b.calls.length;
  const files = b.trees.reduce((n, t) => n + (t.snapshot ? t.changes.length : 0), 0);
  const failed = b.trees.filter((t) => t.error);
  const why = failed.length ? SNAPSHOT_ERRORS[failed[0].error!] ?? SNAPSHOT_ERRORS['not-saved'] : '';
  if (failed.length && failed.length === b.trees.length) {
    return { level: 'warn', text: `${w} paused, but no snapshot was saved (${why}). The summary was saved, and your files were not changed.`, actions: ['Open', 'Copy Summary'] };
  }
  const next = ' On Resume, Claude Code continues each interrupted agent where it stopped.';
  if (failed.length) {
    return { level: 'warn', text: `${w} paused: saved ${plural(files, 'changed file')} of ${plural(agents, 'interrupted agent')}; ${plural(failed.length, 'working tree')} could not be saved (${why}).${next}`, actions: ['Open', 'Copy Summary'] };
  }
  if (!files) return { level: 'info', text: `${w} paused: ${plural(agents, 'interrupted agent')}, no changed files; ${agents === 1 ? 'its' : 'their'} summary was saved.`, actions: ['Open', 'Copy Summary'] };
  return { level: 'info', text: `${w} paused: saved the progress of ${plural(agents, 'agent')} (${plural(files, 'changed file')}).${next}`, actions: ['Open', 'Copy Summary'] };
}

/** What Resume knows before it decides (see resumeGate). */
export interface ResumeState {
  /** Saved progress Resume has not used yet (freshRecord). */
  fresh: boolean;
  /** Calls whose latest attempt never ended. */
  interrupted: number;
  ownerClosed: boolean;
}

/**
 * Resume's next step: 'owner-closed' (nothing is sent: only the session that started the run can
 * continue it with its cache and its interrupted agents), 'send' (nothing saved to check), or
 * 'files' (check the files against the snapshot, then send).
 */
export function resumeGate(s: ResumeState): 'owner-closed' | 'send' | 'files' {
  if (s.ownerClosed && (s.fresh || s.interrupted > 0)) return 'owner-closed';
  return s.fresh ? 'files' : 'send';
}
