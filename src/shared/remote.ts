// Which background tasks and agents can be stopped from the UI (TaskStop through the hook bridge),
// and how they are named. Pure; shared by the host (which checks again on its own state) and the
// webview (which only shows or hides the Stop button).
import type { BackgroundTaskView, StandaloneAgentView } from './protocol';

/** Ids TaskStop takes: the bridge's BG_TASK_RE and BG_AGENT_RE (a test keeps them the same). */
export const STOPPABLE_TASK_RE = /^b[a-z0-9]{6,20}$/;
export const STOPPABLE_AGENT_RE = /^a[a-z0-9]{6,40}$/;

const clip = (s: string, n = 80) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** How a task is named in the confirmation (shown by VS Code only, never sent to Claude). */
export function taskLabel(t: Pick<BackgroundTaskView, 'kind' | 'description' | 'command' | 'id'>): string {
  const what = t.kind === 'monitor' ? 'Monitor' : 'background command';
  const text = t.description || t.command?.split('\n')[0] || '';
  return `${what} ${text ? `"${clip(text)}" ` : ''}(${t.id})`;
}

/** Why a task cannot be stopped from here, or ''. */
export function stopTaskProblem(t: Pick<BackgroundTaskView, 'id' | 'status'> | undefined): string {
  if (!t) return 'that background task is no longer known';
  if (t.status !== 'running') return `the task is not running (${t.status})`;
  if (!STOPPABLE_TASK_RE.test(t.id)) return `its id (${clip(t.id, 40)}) is not one TaskStop takes`;
  return '';
}

/**
 * Why an agent cannot be stopped from here, or ''. A background agent that another agent of the
 * session started can be stopped too: Claude Code keeps background tasks per session (its TaskStop
 * says it stops "a running background task by ID for this session"), and it lets the main session
 * stop any of them ("The main session, the user or the agent itself can stop task …").
 */
export function stopAgentProblem(a: Pick<StandaloneAgentView, 'agentId' | 'status' | 'background'> | undefined): string {
  if (!a) return 'that agent is no longer known';
  if (!a.background) return 'it is a foreground agent: Claude is waiting for it, so stop it in Claude Code (Esc)';
  if (a.status !== 'running') return `the agent is not running (${a.status})`;
  if (!STOPPABLE_AGENT_RE.test(a.agentId)) return `its id (${clip(a.agentId, 40)}) is not one TaskStop takes`;
  return '';
}

/**
 * Why "Kill process…" cannot be offered for a task, or ''. Only background shell commands: their
 * processes write the output file as their stdout and stderr, which is how they are found. A
 * Monitor's output is piped into Claude Code, which writes the file itself.
 */
export function killTaskProblem(t: Pick<BackgroundTaskView, 'kind' | 'outputSize'> | undefined): string {
  if (!t) return 'that background task is no longer known';
  if (t.kind === 'monitor') return "a Monitor's output goes through Claude Code, which writes the output file itself, so its process cannot be found from the file: use Stop";
  if (t.kind !== 'bash') return 'only background shell commands can be killed this way';
  if (t.outputSize === undefined) return 'its output file is not known or no longer exists';
  return '';
}

/**
 * Text for a non-modal VS Code notification. Notifications render `[label](command:…)` as a
 * clickable link, and names, task commands, paths and error texts can come from transcripts or
 * workspace files: control characters become spaces, bidirectional and zero-width formatting
 * characters are dropped (they can make text read differently than it is), and `](` is broken
 * up, so no link can form.
 */
export function plainNotice(s: string): string {
  return String(s)
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ')
    .replace(/[\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '')
    .replace(/\]\(/g, '] (');
}
