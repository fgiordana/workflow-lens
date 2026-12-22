// The extension side of the hook bridge (no vscode import; unit-tested in test/bridge.test.ts).
//
// send(): picks the workspace folder of the run's project and the Claude session that should act
// (Stop: the session that launched the run; Resume / Restart: that session unless it is known to be
// closed, then any live session of the project), signs the request and appends it to
// <folder>/.workflow-requests.jsonl. stopTask() asks the session that started a background task or
// agent to stop it (TaskStop); runSaved() asks any open session of the project to run a saved
// workflow. Args (restart, run) are written to a file in the private <config>/workflow-lens/args/
// and the request carries its id and SHA-256, never the args themselves; the file is removed once
// the request is done or failed (one that went to the prefilled chat keeps it, for a day).
// While a request is in flight (and only then) the folder's acks file is polled. When no hook
// claims the request before the bridge timeout, the extension claims it itself, which no hook can
// then do, writes a signed cancel record and falls back to the prefilled chat, so a request is never
// executed twice. States only move forward (see canTransition). A request is only written when the
// health check (bridgeInstall.ts) finds a hook of ours that can deliver it for that folder; when the
// bridge is off or broken the chat opens at once instead of after the timeout.
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { BridgeInfo, ControlAction, ControlRequestState, RunView } from '../shared/protocol';
import { projectWorkflowsDir } from '../../bridge/claude-layout.mjs';
import type { BridgeRecord, RequestFields } from '../../bridge/lib.mjs';
import { bridgeHealth, folderHealth, managedSettingsFiles, sourceStamp, type FolderHealth, type HealthCtx, type Stamp } from './bridgeInstall';
import {
  ANY_SESSION,
  BG_AGENT_RE,
  BG_TASK_RE,
  ARGS_NOTE,
  MAX_TTL_MS,
  REQUESTS_FILE,
  RUN_RE,
  SESSION_RE,
  SLUG_RE,
  TASK_RE,
  TTL_MARGIN_MS,
  acksPath,
  appendLine,
  argsPath,
  claim,
  claimAckKey,
  ensureKey,
  formatArgs,
  openRecord,
  openSafe,
  projectSlug,
  readClaim,
  readKey,
  removeArgs,
  safeName,
  safePath,
  savedWorkflowKind,
  scriptExists,
  signRecord,
  validScriptPath,
  writeArgs,
} from '../../bridge/lib.mjs';

export { REQUESTS_FILE };
type ReqState = ControlRequestState['state'];

const NEXT: Record<ReqState, readonly ReqState[]> = {
  queued: ['delivered', 'done', 'failed', 'fallback'],
  delivered: ['done', 'failed', 'timeout'],
  done: [],
  failed: [],
  timeout: [],
  fallback: [],
};
/** Request states only move forward: a late "delivered" never revives a fallback or a finished request. */
export const canTransition = (from: ReqState, to: ReqState) => NEXT[from].includes(to);

// ------------------------------------------------------------------ routing

/** The workspace folder whose Claude project (slug of its path, or of its real path) is `project`. */
export function folderForProject(project: string, folders: readonly string[]): string | undefined {
  for (const f of folders) if (projectSlug(f) === project) return f;
  for (const f of folders) {
    try {
      if (projectSlug(fs.realpathSync(f)) === project) return f;
    } catch {
      /* gone */
    }
  }
  return undefined;
}

export interface RouteInput {
  folders: readonly string[];
  /** Ids of live Claude Code sessions; null when that cannot be known (no sessions folder). */
  live: ReadonlySet<string> | null;
  /** Whether a session belongs to the run's project. */
  inProject: (sessionId: string) => boolean;
}
/** `fallback.root`: the folder is known, but no hook can take the request (args can still be written there). */
export type Route = { kind: 'send'; root: string; target: string } | { kind: 'fallback'; reason: string; root?: string } | { kind: 'refuse'; reason: string };

/**
 * Where a request goes. Stop and stop-task: only the session that started the run or task (and
 * nothing is sent when it is known to be closed). Resume and Restart: that session unless it is
 * known to be closed, then any live session of the project. Run (a saved workflow): any live
 * session of the project. `sessionId` is the owner ('' for run).
 */
export function routeRequest(t: { project: string; sessionId: string }, action: ControlAction, o: RouteInput): Route {
  const ownerLive = o.live === null || action === 'run' ? null : o.live.has(t.sessionId);
  const stops = action === 'stop' || action === 'stop-task';
  if (stops && ownerLive === false) {
    const what = action === 'stop' ? 'run' : 'task';
    return { kind: 'refuse', reason: `the session that started this ${what} (${t.sessionId.slice(0, 8)}) is not open in Claude Code, so the ${what} is not running and there is nothing to stop` };
  }
  const root = folderForProject(t.project, o.folders);
  if (!root) return { kind: 'fallback', reason: `this ${action === 'stop-task' ? 'task' : action === 'run' ? 'workflow' : 'run'} belongs to the Claude project "${t.project}", which is not a folder of this VS Code window` };
  if (action === 'run') {
    if (o.live && ![...o.live].some((s) => o.inProject(s))) return { kind: 'fallback', reason: 'no Claude Code session of this project is open', root };
    return { kind: 'send', root, target: ANY_SESSION };
  }
  // Only the session that launched a run can stop it, so while that session may be open (also
  // when open sessions cannot be known) Resume and Restart go to it too: another session could
  // not stop the run first and would launch it a second time next to it.
  if (stops || ownerLive !== false || !o.live) return { kind: 'send', root, target: t.sessionId };
  if (![...o.live].some((s) => o.inProject(s))) return { kind: 'fallback', reason: 'no Claude Code session of this project is open', root };
  return { kind: 'send', root, target: ANY_SESSION };
}

// ------------------------------------------------------------------ prompts and notes

const VERBS: Record<ControlAction, string> = { stop: 'Stop', resume: 'Resume', restart: 'Restart', 'stop-task': 'Stop', run: 'Run' };
const verb = (a: ControlAction) => VERBS[a] ?? 'Request';
export type RunAction = 'stop' | 'resume' | 'restart';

/** A background shell command, Monitor or agent to stop, and the session (and project) that started it. */
export interface TaskTarget {
  project: string;
  sessionId: string;
  /** `b…` (shell command, Monitor) or `a…` (agent). */
  taskId: string;
  /** Shown by VS Code only (never sent). */
  label: string;
  /** For an agent another agent of the session started: that agent's id (named in the prefilled chat only, once validated). */
  startedBy?: string;
}

/** A saved workflow to run: its file, the workspace folder whose Claude sessions should run it, and its name. */
export interface SavedTarget {
  scriptPath: string;
  /** The workspace folder (its project's sessions run it). */
  root: string;
  /** The name it is run by (user workflows) and shown as: [A-Za-z0-9_.-]. */
  name: string;
  kind: 'project' | 'user';
}

/**
 * Args as the request passes them: one JSON value, as compact JSON, that fits an args file
 * (formatArgs: indented, at most MAX_ARGS_BYTES, no overlong line). Returns the compact text, or
 * throws with a message for the user.
 */
export function normalizeArgs(text: string): string {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch (e) {
    throw new Error(`the args are not valid JSON (${msg(e)})`);
  }
  const out = JSON.stringify(v);
  if (out === undefined) throw new Error('the args are not a JSON value');
  formatArgs(out);
  return out;
}

/** Why a task cannot be stopped through the bridge at all, or ''. */
export function checkTask(t: TaskTarget): string {
  if (!SESSION_RE.test(t.sessionId) || !SLUG_RE.test(t.project)) return 'the task has unexpected identifiers';
  if (!BG_TASK_RE.test(t.taskId) && !BG_AGENT_RE.test(t.taskId)) return `"${t.taskId.slice(0, 40)}" is not a background task or agent id that TaskStop takes`;
  return '';
}

/** Anything at all at that path (a file, a folder, a symlink, even a dangling one). */
export function pathPresent(p: string): boolean {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

/** Why a saved workflow cannot be run through the bridge, or '' (the hook's rules). */
export function checkSaved(w: SavedTarget, configDir: string): string {
  if (safeName(w.name) !== w.name) return 'its name has characters that cannot be passed to Claude';
  if (savedWorkflowKind(w.scriptPath, { root: w.root, configDir }) !== w.kind) return `it is not a saved workflow of ${w.kind === 'user' ? 'your user workflows' : 'this project'}, or its path has characters that cannot be passed to Claude`;
  if (w.kind === 'user') {
    const stem = path.basename(w.scriptPath).slice(0, -3);
    if (stem !== w.name) return `Claude Code runs user workflows by name, and the file name (${stem}) differs from the workflow's name`;
    if (pathPresent(path.join(projectWorkflowsDir(w.root), `${stem}.js`))) return `the project has a workflow of the same name (.claude/workflows/${stem}.js), which would run instead`;
  }
  if (!scriptExists(w.scriptPath)) return 'its script no longer exists';
  return '';
}

/** Why a run cannot be sent at all, or '' (same rules as the hook applies). */
export function checkRun(run: RunView, action: ControlAction, projectsDir: string): string {
  if (!RUN_RE.test(run.runId) || !SESSION_RE.test(run.sessionId) || !SLUG_RE.test(run.project)) return 'the run has unexpected identifiers';
  if (action === 'stop') return '';
  const ok = validScriptPath(run.scriptPath, { projectsDir, project: run.project, sessionId: run.sessionId, runId: run.runId });
  if (!ok) return "the run's script is not a workflow script in its session folder";
  if (!scriptExists(run.scriptPath!)) return "the run's script no longer exists";
  return '';
}

/** How the prefilled chat names an args file (the same words as the hook's instruction). */
const argsNote = (file: string) => ` ${ARGS_NOTE(file)}`;
const HEAD = 'Workflow Lens request (from the Workflow Lens UI):';

/** The prefilled-chat text: sanitized exactly like the hook's instruction. `argsFile`: restart with args. */
export function fallbackPrompt(run: RunView, action: RunAction, projectsDir: string, argsFile?: string): string {
  const id = `"${safeName(run.name)}" (run ${RUN_RE.test(run.runId) ? run.runId : 'unknown'})`;
  const valid = validScriptPath(run.scriptPath, { projectsDir, project: run.project, sessionId: run.sessionId, runId: run.runId });
  const script = valid ? JSON.stringify(run.scriptPath) : '<script path unknown>';
  const task = run.taskId && TASK_RE.test(run.taskId) ? run.taskId : '';
  const session = SESSION_RE.test(run.sessionId) ? run.sessionId : 'unknown';
  const args = argsFile && safePath(argsFile) ? argsFile : '';
  switch (action) {
    case 'stop':
      return `${HEAD} stop the workflow ${id} with TaskStop, ${task ? `task_id "${task}"` : 'using the task ID you launched it with'}. Only the session that launched it (${session}) can stop it.`;
    case 'resume':
      return `${HEAD} resume the workflow ${id}: Workflow({scriptPath: ${script}, resumeFromRunId: "${run.runId}"}). Stop it first if it is still running.`;
    case 'restart':
      return `${HEAD} restart the workflow ${id} from scratch${args ? ' with the args in the ARGS file below' : ''}: Workflow({scriptPath: ${script}${args ? ', args: ARGS' : ''}}). Stop the current run first if it is still running.${args ? argsNote(args) : ''}`;
  }
}

/** The prefilled-chat text for stopping a background task or agent (validated id only). */
export function taskFallbackPrompt(t: TaskTarget): string {
  const id = BG_TASK_RE.test(t.taskId) || BG_AGENT_RE.test(t.taskId) ? t.taskId : 'unknown';
  const session = SESSION_RE.test(t.sessionId) ? t.sessionId : 'unknown';
  const agent = BG_AGENT_RE.test(t.taskId);
  const what = agent ? 'background agent' : 'background task';
  const by = agent && t.startedBy && BG_AGENT_RE.test(t.startedBy) && t.startedBy !== t.taskId ? ` Another agent of this session ("${t.startedBy}") started it; this session can still stop it.` : '';
  return `${HEAD} stop the ${what} "${id}" with TaskStop (task_id "${id}").${by} Only the session that started it (${session}) can stop it.`;
}

/** The prefilled-chat text for running a saved workflow (sanitized like the hook's instruction). */
export function savedFallbackPrompt(w: SavedTarget, configDir: string, argsFile?: string): string {
  const name = safeName(w.name);
  const args = argsFile && safePath(argsFile) ? argsFile : '';
  const call =
    w.kind === 'user'
      ? `Workflow({name: "${name}"${args ? ', args: ARGS' : ''}})`
      : `Workflow({scriptPath: ${savedWorkflowKind(w.scriptPath, { root: w.root, configDir }) === 'project' ? JSON.stringify(w.scriptPath) : '<script path unknown>'}${args ? ', args: ARGS' : ''}})`;
  return `${HEAD} run the saved workflow "${name}" as a new run: ${call}.${args ? argsNote(args) : ''}`;
}

const CODE_NOTES: Record<string, string> = {
  'already-stopped': 'the run had already stopped',
  'unknown-task': "Claude did not know the run's task",
  'not-found': 'Claude could not find the run',
  'tool-error': 'the tool call failed',
  declined: 'Claude declined',
  other: 'see the Claude session',
  'bad-request': 'the hook bridge rejected the request',
  'bad-script-path': "the hook bridge rejected the run's script path",
  'script-not-found': "the run's script no longer exists",
  'bad-args': 'the hook bridge rejected the args file (changed, missing or unsafe)',
};

// ------------------------------------------------------------------ acks

/** Follows a project's acks file from the moment a request is sent (never through a symlink). */
class AckTail {
  private offset = 0;
  private ino = 0;
  private partial = Buffer.alloc(0);

  constructor(readonly file: string) {
    try {
      const st = fs.lstatSync(file);
      if (st.isFile()) {
        this.offset = st.size;
        this.ino = st.ino;
      }
    } catch {
      /* not created yet */
    }
  }

  read(): string[] {
    let fd: number;
    try {
      fd = openSafe(this.file, fs.constants.O_RDONLY);
    } catch {
      return []; // missing, a symlink, or not a regular file
    }
    try {
      const st = fs.fstatSync(fd);
      if (st.ino !== this.ino || st.size < this.offset) {
        this.ino = st.ino;
        this.offset = 0;
        this.partial = Buffer.alloc(0);
      }
      const len = Math.min(st.size - this.offset, 1024 * 1024);
      if (len <= 0) return [];
      const buf = Buffer.alloc(len);
      const n = fs.readSync(fd, buf, 0, len, this.offset);
      this.offset += n;
      const data = Buffer.concat([this.partial, buf.subarray(0, n)]);
      const cut = data.lastIndexOf(0x0a);
      this.partial = cut < 0 ? data : data.subarray(cut + 1);
      return cut < 0 ? [] : data.toString('utf8', 0, cut).split('\n').filter((l) => l.trim());
    } finally {
      fs.closeSync(fd);
    }
  }
}

// ------------------------------------------------------------------ client

export interface BridgeDeps {
  /** Claude Code's config folder (bridge key, claims). */
  configDir(): string;
  projectsDir(): string;
  /** The extension's own bridge scripts (what gets installed) and its version. */
  bridgeSource(): { dir: string; version: string };
  /** Claude Code's managed settings files (default: the platform's). */
  managedSettings?(): readonly string[];
  /** Workspace folders (absolute paths). */
  folders(): string[];
  /** How long to wait for a hook to claim a request before falling back. */
  timeoutMs(): number;
  liveSessions(): ReadonlySet<string> | null;
  /** Opens the chat with `prompt` prefilled; `reason` says why. */
  fallback(prompt: string, reason: string, state: ControlRequestState): Promise<void>;
  notify(level: 'info' | 'warn', message: string): void;
  onChange(): void;
  timing?: Partial<Timing>;
  /** Claims a request id (tests; default: the bridge's claim). */
  claim?: typeof claim;
}

interface Timing {
  pollQueuedMs: number;
  pollDeliveredMs: number;
  deliveredTimeoutMs: number;
  claimGraceMs: number;
  /** Between attempts to claim a request at its timeout after an error of this process. */
  claimRetryMs: number;
}

/** One request to dispatch (see BridgeClient.dispatch). */
interface Job {
  state: ControlRequestState;
  /** Why it cannot be sent at all, or ''. */
  bad: () => string;
  route: (inProject: (sessionId: string) => boolean) => Route;
  /** The Claude project (slug) the request is bound to. */
  project: string;
  fields: Pick<RequestFields, 'action' | 'runId' | 'sessionId' | 'workflowName' | 'scriptPath' | 'taskId'>;
  /** JSON text to pass as args (restart, run). */
  args?: string;
  prompt: (argsFile?: string) => string;
}

interface InFlight {
  state: ControlRequestState;
  /** The prefilled-chat text if it falls back. */
  prompt: string;
  root: string;
  /** When the request expires: no hook accepts it after that. */
  expiresAt: number;
  timer?: NodeJS.Timeout;
  /** Its args file (an id in the private args folder), removed once the request is done or failed. */
  argsId?: string;
}

const MAX_STATES = 50;
const MAX_ACK_LINE = 8 * 1024;
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 300);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/**
 * Errors from claiming that stop every hook from claiming as well (the claims folder is missing,
 * not ours, unsafe or read-only): the extension may then fall back at once. Anything else (too many
 * open files, an I/O error) may be this process's alone.
 */
const CLAIM_BLOCKS_HOOKS = new Set(['EACCES', 'EPERM', 'EUNSAFE', 'ELOOP', 'ENOTDIR', 'EROFS', 'ENOENT']);

export class BridgeClient {
  readonly states = new Map<string, ControlRequestState>();
  private readonly inflight = new Map<string, InFlight>();
  private readonly tails = new Map<string, AckTail>();
  private pollTimer?: NodeJS.Timeout;
  private disposed = false;
  private info?: { at: number; key: string; value: BridgeInfo };
  private lastInfo = '';
  private readonly t: Timing;

  // Nothing is created or watched until the first request.
  constructor(private readonly deps: BridgeDeps) {
    this.t = { pollQueuedMs: 250, pollDeliveredMs: 1500, deliveredTimeoutMs: 15 * 60_000, claimGraceMs: 3000, claimRetryMs: 250, ...deps.timing };
  }

  /** True while requests are in flight (tests). */
  get polling(): boolean {
    return !!this.pollTimer;
  }

  dispose() {
    this.disposed = true;
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = undefined;
    for (const f of this.inflight.values()) if (f.timer) clearTimeout(f.timer);
    this.inflight.clear();
    this.tails.clear();
  }

  list(): ControlRequestState[] {
    return [...this.states.values()].sort((a, b) => b.requestedAt - a.requestedAt).slice(0, 20);
  }

  /** What the health check needs: the config folder, the scripts to compare with, managed settings. */
  healthCtx(): HealthCtx {
    const src = this.deps.bridgeSource();
    return { configDir: this.deps.configDir(), sourceDir: src.dir, version: src.version, managedFiles: this.deps.managedSettings?.() ?? managedSettingsFiles() };
  }

  /** The version of the extension's bridge scripts (undefined when they are missing). */
  currentStamp(): Stamp | undefined {
    const src = this.deps.bridgeSource();
    return sourceStamp(src.dir, src.version);
  }

  /**
   * Health of the hook bridge over all workspace folders: installed | outdated | broken | off, found
   * by structure in user, project and local settings (see bridgeInstall.ts). Cached for 2 s.
   */
  bridgeInfo(): BridgeInfo {
    const folders = this.deps.folders();
    const key = JSON.stringify([this.deps.configDir(), folders]);
    const now = Date.now();
    if (this.info && this.info.key === key && now - this.info.at < 2000) return this.info.value;
    let value: BridgeInfo;
    try {
      value = bridgeHealth(this.healthCtx(), folders);
    } catch (e) {
      value = { installed: false, state: 'broken', reason: `the bridge could not be checked (${msg(e)})` };
    }
    this.info = { at: now, key, value };
    return value;
  }

  /** Checks again now (settings changed). True when the result differs from the last one returned here. */
  refreshBridge(): boolean {
    this.info = undefined;
    const json = JSON.stringify(this.bridgeInfo());
    const changed = json !== this.lastInfo;
    this.lastInfo = json;
    return changed;
  }

  private folderHealth(root: string): FolderHealth {
    try {
      return folderHealth(this.healthCtx(), root);
    } catch (e) {
      return { state: 'broken', reason: `the bridge could not be checked (${msg(e)})`, sendable: false, where: [], refs: [], invalid: [] };
    }
  }

  /** Open Claude Code sessions (null: cannot be known). */
  liveSessions(): ReadonlySet<string> | null {
    return this.deps.liveSessions();
  }

  /**
   * Stop, resume or restart a run. `opts.args`: restart with these args (JSON text). `opts.purpose`
   * 'pause': a stop sent by Pause (the request itself is the same; only its own toasts are left out,
   * since the Pause reports the outcome).
   */
  async send(run: RunView, action: RunAction, opts: { args?: string; purpose?: 'pause' } = {}): Promise<ControlRequestState> {
    const projectsDir = this.deps.projectsDir();
    const state = this.newState(action, String(run.name ?? ''), { runId: run.runId });
    if (opts.purpose === 'pause' && action === 'stop') state.purpose = 'pause';
    // The raw name is only shown by VS Code; what reaches Claude (request, prompt) is sanitized.
    return this.dispatch({
      state,
      bad: () => checkRun(run, action, projectsDir) || (opts.args !== undefined && action !== 'restart' ? 'only Restart takes args' : ''),
      route: (inProject) => routeRequest(run, action, { folders: this.deps.folders(), live: this.deps.liveSessions(), inProject }),
      project: run.project,
      fields: {
        action,
        runId: run.runId,
        sessionId: run.sessionId,
        workflowName: safeName(run.name),
        scriptPath: action === 'stop' ? '' : run.scriptPath!,
        taskId: run.taskId && TASK_RE.test(run.taskId) ? run.taskId : '',
      },
      args: opts.args,
      prompt: (argsFile) => fallbackPrompt(run, action, projectsDir, argsFile),
    });
  }

  /** Asks the session that started a background shell command, Monitor or agent to stop it (TaskStop). */
  async stopTask(t: TaskTarget): Promise<ControlRequestState> {
    return this.dispatch({
      state: this.newState('stop-task', t.label || t.taskId, { sessionId: t.sessionId, taskId: t.taskId }),
      bad: () => checkTask(t),
      route: (inProject) => routeRequest(t, 'stop-task', { folders: this.deps.folders(), live: this.deps.liveSessions(), inProject }),
      project: t.project,
      fields: { action: 'stop-task', runId: '', sessionId: t.sessionId, workflowName: '', scriptPath: '', taskId: t.taskId },
      prompt: () => taskFallbackPrompt(t),
    });
  }

  /** Asks an open session of the folder's project to run a saved workflow as a new run. `opts.args`: JSON text. */
  async runSaved(w: SavedTarget, opts: { args?: string } = {}): Promise<ControlRequestState> {
    const configDir = this.deps.configDir();
    const project = projectSlug(w.root);
    return this.dispatch({
      state: this.newState('run', w.name, { scriptPath: w.scriptPath }),
      bad: () => checkSaved(w, configDir),
      // The folder was chosen by the user: route to the sessions of its own project.
      route: (inProject) => routeRequest({ project, sessionId: '' }, 'run', { folders: [w.root, ...this.deps.folders()], live: this.deps.liveSessions(), inProject }),
      project,
      fields: { action: 'run', runId: '', sessionId: '', workflowName: safeName(w.name), scriptPath: w.scriptPath, taskId: '' },
      args: opts.args,
      prompt: (argsFile) => savedFallbackPrompt(w, configDir, argsFile),
    });
  }

  private newState(action: ControlAction, label: string, ids: { runId?: string; sessionId?: string; taskId?: string; scriptPath?: string }): ControlRequestState {
    const now = Date.now();
    return { id: crypto.randomUUID(), runId: ids.runId ?? '', action, workflowName: label.slice(0, 200), state: 'queued', requestedAt: now, updatedAt: now, ...(ids.sessionId ? { sessionId: ids.sessionId } : {}), ...(ids.taskId ? { taskId: ids.taskId } : {}), ...(ids.scriptPath ? { scriptPath: ids.scriptPath } : {}) };
  }

  /**
   * Checks, routes, writes the args file (when there are args), signs and appends the request, then
   * follows its acks; or falls back to the prefilled chat, or refuses (nothing is written).
   */
  private async dispatch(job: Job): Promise<ControlRequestState> {
    const { state } = job;
    const now = state.requestedAt;
    this.track(state);
    const bad = job.bad();
    if (bad) return this.finish(state, 'failed', bad);
    const projectsDir = this.deps.projectsDir();
    const route = job.route((s) => SESSION_RE.test(s) && SLUG_RE.test(job.project) && fs.existsSync(path.join(projectsDir, job.project, `${s}.jsonl`)));
    if (route.kind === 'refuse') return this.finish(state, 'failed', route.reason);
    // Args travel in a file in the private <config>/workflow-lens/args/, which the hook checks and
    // Claude (or the chat) reads.
    let argsFile: string | undefined;
    let argsRec = { argsFile: '', argsSha: '' };
    if (job.args !== undefined) {
      const configDir = this.deps.configDir();
      if (!safePath(argsPath(configDir, '00000000-0000-4000-8000-000000000000'))) return this.finish(state, 'failed', "the Claude config folder's path has characters that cannot be shown to Claude, so args cannot be passed");
      let args: string;
      try {
        args = normalizeArgs(job.args);
        const w = writeArgs(configDir, args);
        argsFile = w.file;
        argsRec = { argsFile: w.id, argsSha: w.sha };
      } catch (e) {
        return this.finish(state, 'failed', `the args could not be written (${msg(e)})`);
      }
    }
    const prompt = job.prompt(argsFile);
    if (route.kind === 'fallback') return this.fallback(state, prompt, route.reason);
    const health = this.folderHealth(route.root);
    if (health.state === 'off') return this.fallback(state, prompt, `the hook bridge is not installed for ${path.basename(route.root)}`);
    // Outdated scripts that still read this protocol, or a key that is created below, can still deliver.
    if (!health.sendable) return this.fallback(state, prompt, `the hook bridge is ${health.state} for ${path.basename(route.root)}: ${health.reason}`);

    const configDir = this.deps.configDir();
    let key: Buffer;
    try {
      key = ensureKey(configDir);
    } catch (e) {
      return this.fallback(state, prompt, `the bridge key could not be set up (${msg(e)})`);
    }
    const timeoutMs = Math.max(10, Math.min(this.deps.timeoutMs(), MAX_TTL_MS - TTL_MARGIN_MS));
    const expiresAt = now + timeoutMs + TTL_MARGIN_MS;
    const rec = signRecord(key, 'request', {
      id: state.id,
      ...job.fields,
      project: job.project,
      target: route.target,
      ...argsRec,
      requestedAt: new Date(now).toISOString(),
      expiresAt: new Date(expiresAt).toISOString(),
    });
    // Follow the acks from here on, before the request exists, so none can be missed.
    if (!this.tails.has(route.root)) this.tails.set(route.root, new AckTail(acksPath(route.root)));
    try {
      appendLine(path.join(route.root, REQUESTS_FILE), JSON.stringify(rec));
    } catch (e) {
      this.dropIdleTails();
      return this.fallback(state, prompt, `the request could not be written (${msg(e)})`);
    }
    const f: InFlight = { state, prompt, root: route.root, expiresAt, ...(argsRec.argsFile ? { argsId: argsRec.argsFile } : {}) };
    this.inflight.set(state.id, f);
    f.timer = setTimeout(() => void this.onTimeout(f, timeoutMs), timeoutMs);
    this.schedulePoll();
    return state;
  }

  /** Reads new acks of every folder with requests in flight. */
  poll() {
    if (!this.inflight.size) return;
    let key: Buffer | null = null;
    try {
      key = readKey(this.deps.configDir());
    } catch {
      /* unsafe key: only acks signed with a claim's key can be trusted */
    }
    for (const [root, tail] of this.tails) {
      for (const line of tail.read()) {
        const r = (key ? openRecord(key, line) : null) ?? this.claimSignedAck(line);
        if (r?.kind !== 'ack') continue;
        const f = this.inflight.get(r.id);
        if (f && f.root === root) this.applyAck(f, r.status, r.code, r.session);
      }
    }
  }

  /**
   * Claude's own ack (ack.mjs): done or failed, signed with the one-time key the hook put in its
   * claim of that request, from the session that claimed it. ack.mjs needs no bridge key.
   */
  private claimSignedAck(line: string): BridgeRecord | null {
    if (line.length > MAX_ACK_LINE) return null;
    let id: unknown;
    try {
      id = JSON.parse(line)?.id;
    } catch {
      return null;
    }
    if (typeof id !== 'string' || !this.inflight.has(id)) return null;
    const c = readClaim(this.deps.configDir(), id);
    const k = claimAckKey(c);
    const r = k ? openRecord(k, line) : null;
    return r?.kind === 'ack' && r.id === id && (r.status === 'done' || r.status === 'failed') && r.session === c?.session ? r : null;
  }

  private applyAck(f: InFlight, status: string, code: string, session: string) {
    const to: ReqState | undefined = status === 'delivered' ? 'delivered' : status === 'done' ? 'done' : status === 'failed' || status === 'rejected' ? 'failed' : undefined;
    if (!to) return;
    const note = to === 'delivered' ? `session ${session.slice(0, 8)}` : CODE_NOTES[code];
    if (!this.advance(f.state, to, note)) return;
    if (f.timer) clearTimeout(f.timer);
    if (to === 'delivered') {
      f.timer = setTimeout(() => this.finish(f.state, 'timeout', `no confirmation from Claude after ${Math.round(this.t.deliveredTimeoutMs / 60_000)} min`), this.t.deliveredTimeoutMs);
      return;
    }
    this.dropArgs(f.state.id);
    this.release(f.state.id);
    const what = `${verb(f.state.action)} "${f.state.workflowName}"`;
    if (f.state.purpose === 'pause') return; // the Pause reports it (one toast)
    if (to === 'done') this.deps.notify('info', `${what} done${note ? ` — ${note}` : ''}`);
    else this.deps.notify('warn', `${what} failed${note ? ` — ${note}` : ''}`);
  }

  /**
   * No hook claimed the request in time: the extension claims it, so no hook can deliver it later,
   * and falls back. A claim error that blocks the hooks too allows the fallback at once; any other
   * one (this process's: too many open files, I/O) is retried while a hook may still claim the
   * request, and when it persists past the expiry the request is reported as failed without
   * opening the chat, since it may still have reached Claude.
   */
  private async onTimeout(f: InFlight, timeoutMs: number) {
    const configDir = this.deps.configDir();
    const take = this.deps.claim ?? claim;
    let won: boolean | undefined;
    let error: unknown;
    for (;;) {
      this.poll();
      if (f.state.state !== 'queued' || this.disposed || !this.inflight.has(f.state.id)) return;
      won = undefined;
      try {
        won = take(configDir, f.state.id, { by: 'extension' });
      } catch (e) {
        const code = (e as NodeJS.ErrnoException)?.code;
        if (code && CLAIM_BLOCKS_HOOKS.has(code)) won = true; // the claims folder is unusable: no hook can claim there either
        else error = e;
      }
      if (won !== undefined) break;
      if (Date.now() > f.expiresAt + this.t.claimGraceMs) {
        this.finish(f.state, 'failed', `the request could not be settled (${msg(error)}); it may still reach Claude, so check the Claude session before trying again`);
        return;
      }
      await sleep(this.t.claimRetryMs);
    }
    if (won === false) {
      // A hook claimed it, so it is being delivered (its ack is normally a moment behind). Never fall back now.
      f.timer = setTimeout(() => {
        this.poll();
        if (f.state.state === 'queued') this.finish(f.state, 'failed', 'a Claude session took the request but did not confirm it; check that session before trying again');
      }, this.t.claimGraceMs);
      return;
    }
    try {
      const key = readKey(configDir);
      if (key) appendLine(path.join(f.root, REQUESTS_FILE), JSON.stringify(signRecord(key, 'cancel', { id: f.state.id, at: new Date().toISOString() })));
    } catch {
      /* the claim already blocks every hook */
    }
    await this.fallback(f.state, f.prompt, `no response from the hook bridge after ${Math.round(timeoutMs / 1000)}s`);
  }

  private async fallback(state: ControlRequestState, prompt: string, reason: string): Promise<ControlRequestState> {
    this.release(state.id);
    if (!this.advance(state, 'fallback', reason)) return state;
    try {
      await this.deps.fallback(prompt, reason, state);
    } catch (e) {
      this.deps.notify('warn', `${reason}, and the Claude chat could not be opened (${msg(e)})`);
    }
    return state;
  }

  private finish(state: ControlRequestState, to: 'failed' | 'timeout', note: string): ControlRequestState {
    this.dropArgs(state.id);
    this.release(state.id);
    if (this.advance(state, to, note) && state.purpose !== 'pause') this.deps.notify('warn', `${verb(state.action)} "${state.workflowName}": ${note}`);
    return state;
  }

  /** A finished request's args file is no longer needed (one that fell back keeps it: the chat names it). */
  private dropArgs(id: string) {
    const f = this.inflight.get(id);
    if (f?.argsId) removeArgs(this.deps.configDir(), f.argsId);
  }

  private release(id: string) {
    const f = this.inflight.get(id);
    if (f?.timer) clearTimeout(f.timer);
    this.inflight.delete(id);
    this.dropIdleTails();
  }

  private advance(state: ControlRequestState, to: ReqState, note?: string): boolean {
    if (!canTransition(state.state, to)) return false;
    state.state = to;
    if (note) state.note = note.slice(0, 300);
    state.updatedAt = Date.now();
    this.deps.onChange();
    return true;
  }

  private track(state: ControlRequestState) {
    this.states.set(state.id, state);
    if (this.states.size > MAX_STATES) {
      for (const id of this.states.keys()) {
        if (this.states.size <= MAX_STATES) break;
        if (!this.inflight.has(id)) this.states.delete(id);
      }
    }
    this.deps.onChange();
  }

  /** Polls only while requests are in flight: fast while waiting for a hook, slower while Claude works. */
  private schedulePoll() {
    if (this.pollTimer || this.disposed || !this.inflight.size) return;
    const queued = [...this.inflight.values()].some((f) => f.state.state === 'queued');
    this.pollTimer = setTimeout(
      () => {
        this.pollTimer = undefined;
        this.poll();
        this.dropIdleTails();
        this.schedulePoll();
      },
      queued ? this.t.pollQueuedMs : this.t.pollDeliveredMs,
    );
  }

  private dropIdleTails() {
    const busy = new Set([...this.inflight.values()].map((f) => f.root));
    for (const root of this.tails.keys()) if (!busy.has(root)) this.tails.delete(root);
    if (!this.inflight.size && this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = undefined;
    }
  }
}
