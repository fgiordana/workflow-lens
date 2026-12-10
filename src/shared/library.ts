// The Workflows section's Library: workflow scripts grouped by file name (a saved workflow's file
// name, a run script's name before -<runId>), with their runs and the args each run used. The
// `meta` name inside a script is only shown: it comes from the file, so it never decides which
// group a script joins. Pure types and helpers, shared by the host and the webview.
import type { RunStatus } from './protocol';

/**
 * Where a script is: a saved workflow of a workspace folder (`<folder>/.claude/workflows/`) or of
 * the user (`<config>/workflows/`), or the copy of a run's script that Claude Code keeps in the
 * session folder (`<config>/projects/<project>/<session>/workflows/scripts/<name>-<runId>.js`).
 */
export type ScriptSource = 'project' | 'user' | 'session';

export interface LibraryScript {
  /** Opaque, stable id (a hash of the path). Actions name scripts by it; the host resolves it again in its own scan. */
  id: string;
  source: ScriptSource;
  path: string;
  /** The path as shown: relative to the workspace folder, or with ~ for the home folder. */
  display: string;
  /** The file name without `.js` (or without `-<runId>.js`): the group's name. */
  name: string;
  /** The `meta` literal's name, when it differs from the file's (shown only). */
  metaName?: string;
  description?: string;
  mtime?: number;
  size?: number;
  /** Session scripts: the run it belongs to, its session and Claude project. */
  runId?: string;
  sessionId?: string;
  project?: string;
  /** Why it cannot be run from here (undefined: it can). */
  blocked?: string;
}

export interface LibraryRun {
  runId: string;
  sessionId: string;
  /** The run's script (a session script of this group). */
  scriptId?: string;
  /** Tracked by the dashboard (within historyDays / maxSessions): its status, times and args are known. */
  tracked: boolean;
  status?: RunStatus;
  startedAt?: number;
  endedAt?: number;
  /** undefined: not known; '': launched without args; else the args as compact JSON, clipped (see argsTruncated). */
  args?: string;
  argsTruncated?: boolean;
  /** The args were too large to keep. */
  argsTooLarge?: boolean;
}

export interface LibraryGroup {
  /** The file name the group is for (scripts' names; runs whose script is gone: the run's name). */
  name: string;
  description?: string;
  /** Saved workflows first, then session scripts, newest first. */
  scripts: LibraryScript[];
  /** Newest first. */
  runs: LibraryRun[];
  lastAt?: number;
}

export interface LibraryView {
  groups: LibraryGroup[];
  /** Sessions or scripts were left out (bounded scan). */
  truncated?: boolean;
  /** The folders saved workflows are read from, as shown. */
  folders: string[];
}

/** Library actions the webview may ask for (the host validates every field). */
export type LibraryAction = 'run' | 'rerun' | 'open' | 'diff';
export const LIBRARY_ACTIONS: readonly LibraryAction[] = ['run', 'rerun', 'open', 'diff'];
/** Script ids: hex. */
export const SCRIPT_ID_RE = /^[0-9a-f]{24}$/;

/** Validates an untrusted library action message: {action, scriptId, otherId?} or undefined. */
export function parseLibraryAction(m: unknown): { action: LibraryAction; scriptId: string; otherId?: string } | undefined {
  if (!m || typeof m !== 'object') return undefined;
  const o = m as Record<string, unknown>;
  if (typeof o.action !== 'string' || !(LIBRARY_ACTIONS as readonly string[]).includes(o.action)) return undefined;
  if (typeof o.scriptId !== 'string' || !SCRIPT_ID_RE.test(o.scriptId)) return undefined;
  if (o.otherId !== undefined && (typeof o.otherId !== 'string' || !SCRIPT_ID_RE.test(o.otherId))) return undefined;
  return { action: o.action as LibraryAction, scriptId: o.scriptId, ...(typeof o.otherId === 'string' ? { otherId: o.otherId } : {}) };
}

/** A short, one-line preview of args JSON. */
export function argsPreview(json: string | undefined, max = 160): { text: string; truncated: boolean } | undefined {
  if (json === undefined) return undefined;
  const one = json.replace(/\s+/g, ' ');
  return one.length > max ? { text: `${one.slice(0, max - 1)}…`, truncated: true } : { text: one, truncated: false };
}

/**
 * The saved workflow a group's own Run button starts: your user workflow when the group has one
 * (never a project script that shares its name, even when the user one is blocked), else the only
 * saved workflow; undefined with none, or with several project ones (each row's Run is used then).
 */
export function groupRunTarget(g: Pick<LibraryGroup, 'scripts'>): LibraryScript | undefined {
  const saved = g.scripts.filter((s) => s.source !== 'session');
  return saved.find((s) => s.source === 'user') ?? (saved.length === 1 ? saved[0] : undefined);
}

/** The group of a workflow name (exact name), or undefined. */
export const findGroup = (view: LibraryView | null | undefined, name: string | null | undefined) => (view && name != null ? view.groups.find((g) => g.name === name) : undefined);
