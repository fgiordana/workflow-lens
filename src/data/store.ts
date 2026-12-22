// Discovers workflow runs under ~/.claude/projects/<slug>/<session>/ and keeps an
// incrementally updated model of each run. No VS Code dependency (unit-testable).
//
// Layout (internal to Claude Code, may change between versions; the paths, ids and the journal
// format are defined once, in bridge/claude-layout.mjs, shared with the hook bridge):
//   <session>/workflows/scripts/<name>-<runId>.js        workflow script (meta literal)
//   <session>/workflows/<runId>.json                     final state, written when a run ends/stops
//   <session>/subagents/workflows/<runId>/journal.jsonl  live: launched / started / result
//   <session>/subagents/workflows/<runId>/agent-<id>.jsonl (+ .meta.json)  live transcripts
// and, per session (see session.ts), the main transcript <session>.jsonl (main-thread cost,
// background tasks) and the Agent-tool agents in <session>/subagents/agent-<id>.jsonl.
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  AGENT_ID_RE,
  JOURNAL_KEY_RE,
  JournalState,
  RUN_AGENT_ID_RE,
  RUN_ID_RE,
  SESSION_ID_RE,
  WORKFLOW_TASK_ID_RE,
  agentMetaPath,
  agentTranscript,
  configDirFrom,
  finalCovers,
  finalRunStatus,
  finalStatePath,
  finalTime,
  findRunScript,
  journalPath,
  listRunIds,
  runDirOf,
  sessionDirOf,
  sessionIdOfTranscript,
  type JournalAttempt,
  type JournalCall,
} from '../../bridge/claude-layout.mjs';
import type {
  AgentAttempt,
  AgentDetail,
  AgentRef,
  AgentStatus,
  AgentSummary,
  BackgroundTaskView,
  CostEstimate,
  PhaseView,
  RunOutput,
  RunStatus,
  RunView,
  SessionView,
  SkillUse,
  StandaloneAgentView,
  TaskStatus,
} from '../shared/protocol';
import { addTokens, emptyTokens } from '../shared/protocol';
import { DEFAULT_PRICES, emptyCost, sumCosts, type PriceTable } from '../shared/pricing';
import { AgentAccumulator, promptTask, type AgentStep, type PendingTool } from './agent';
import { clipText, clipValue } from './clip';
import type { AgentListing } from './definitions';
import { skillUseViews, type SkillListing } from './skills';
import { TrackedTail, UNUSED_LINE_PREFIXES, type ReadBudget } from './jsonl';
import { liveSessions, type LiveSession } from './live';
import { parseScriptMeta, type ScriptMeta } from './scriptmeta';
import { mergeUrls } from './prTracker';
import { SessionRecord, readSmallJson, type ReadJob, type SessionAgent } from './session';
import { TASK_ID_RE, checkTaskOutputPath, taskView, type RunArgs } from './tasks';

export { parseScriptMeta, type ScriptMeta } from './scriptmeta';
export { AGENT_ID_RE, RUN_ID_RE, SESSION_ID_RE, TASK_ID_RE };
export { defaultProjectsDir, projectSlug } from '../../bridge/claude-layout.mjs';

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

/** Validates an untrusted (webview) agent reference. The caller must still resolve it in the store. */
export function parseAgentRef(x: unknown): AgentRef | undefined {
  if (!x || typeof x !== 'object') return undefined;
  const o = x as Record<string, unknown>;
  if (o.scope === 'run' && typeof o.runId === 'string' && RUN_ID_RE.test(o.runId) && typeof o.agentKey === 'string' && JOURNAL_KEY_RE.test(o.agentKey)) {
    return { scope: 'run', runId: o.runId, agentKey: o.agentKey };
  }
  if (o.scope === 'session' && typeof o.sessionId === 'string' && SESSION_ID_RE.test(o.sessionId) && typeof o.agentId === 'string' && AGENT_ID_RE.test(o.agentId)) {
    return { scope: 'session', sessionId: o.sessionId, agentId: o.agentId };
  }
  return undefined;
}

/** A call a Pause saves: its latest attempt started and never ended. */
export interface InterruptedCall {
  key: string;
  label: string;
  phase: string;
  /** The paused (latest) attempt. */
  agentId: string;
}

/** One attempt of a workflow call, as a pause record needs it (see WorkflowStore.attemptDetail). */
export interface AttemptDetail {
  agentId: string;
  transcript: string;
  /** Its working folder (the first transcript record with one). */
  cwd?: string;
  /** Its own git worktree (isolation: 'worktree'), from its meta file. */
  worktreePath?: string;
  isolated: boolean;
  /** Files it edited (Write / Edit / MultiEdit / NotebookEdit), absolute; failed edits too. */
  files: string[];
  steps: AgentStep[];
  /** The tool call it was waiting on when it stopped. */
  interrupted?: AgentStep;
  todos?: Array<{ status: string; text: string }>;
  lastText?: string;
  toolCalls: number;
  cost: number;
  /** The task it was given (its prompt's computed task without the harness frame, see promptTask). */
  task?: string;
}

/** Claude Code's config folder: $CLAUDE_CONFIG_DIR when set (absolute), else ~/.claude. */
export const defaultConfigDir = (env: NodeJS.ProcessEnv = process.env) => configDirFrom(env);

export interface StoreOptions {
  projectsDir: string;
  /** Project slugs to include; null = all projects. */
  projects: string[] | null;
  workspaceRoot?: string;
  stallMinutes?: number;
  historyDays?: number;
  /** Price table for cost estimates (default: DEFAULT_PRICES). */
  pricing?: PriceTable;
  /** Most recent sessions whose main transcript is tracked (background tasks, agents, cost). Default 40. */
  maxSessions?: number;
  /** Claude Code's config dir, for live sessions (default: the parent of projectsDir). */
  configDir?: string;
  /**
   * Bytes read per refresh, shared by every file it reads (journals, final files, transcripts);
   * the rest is read in the following slices, which yield to the event loop. Default 8 MB.
   */
  readBudgetBytes?: number;
  now?: () => number;
}

/** Everything the views need, computed once per refresh generation. */
export interface StoreSnapshot {
  runs: RunView[];
  /** Background shell commands and Monitors, running first. */
  tasks: BackgroundTaskView[];
  /** Agent-tool agents outside workflows (top level; nested agents are in `children`). */
  agents: StandaloneAgentView[];
  sessions: SessionView[];
  generation: number;
}

/** A cached snapshot is also recomputed after this long, because statuses depend on the clock (stalled). */
const SNAPSHOT_TTL_MS = 5000;
/** Live sessions are re-read at most this often. */
const LIVE_TTL_MS = 10_000;
/** An unfinished agent of a live session counts as running until it has been silent this long. */
const AGENT_ACTIVE_MS = 6 * 3600e3;
const DEFAULT_BUDGET = 8 * 1024 * 1024;
/** Delay between the slices that read large transcripts progressively (other work runs in between). */
const LOADING_TICK_MS = 4;
/** While transcripts load, listeners hear about changes at most this often (not after every slice). */
const LOADING_EMIT_MS = 400;
/** A final state file larger than this is not read (they are a few hundred KB). */
const MAX_FINAL_BYTES = 64 * 1024 * 1024;
/** Only the start of a workflow script is read for its meta literal. */
const MAX_SCRIPT_BYTES = 1024 * 1024;
/**
 * Retained size (characters) of a run's result and of its logs, and of each agent's journal
 * result. Real results reach a few hundred thousand characters: these bound runaway ones.
 */
const MAX_RUN_RESULT_CHARS = 2_000_000;
const MAX_LOG_CHARS = 1_000_000;
const MAX_AGENT_RESULT_CHARS = 1_000_000;
const MAX_ERROR_CHARS = 8000;
/** A run silent this long is no longer running (its session most likely ended under it). */
const RUN_ACTIVE_MS = 6 * 3600e3;

// Launch detection. A resume does not always append a "launched" journal line, so launches are
// also told apart by time: the launch records of the session transcripts, the final file, and
// gaps in the agents' activity (a workflow script only waits on agents, so within one launch
// every agent starts within seconds of the launch or of another agent's result).
/** An agent can start a little before its launch is recorded. */
const LAUNCH_SLACK_MS = 5000;
/** Launch times closer than this are one launch (the session record and the final file's startTime). */
const LAUNCH_MERGE_MS = 5000;
/** An agent that starts after the whole run was silent this long starts a new launch. */
const RELAUNCH_GAP_MS = 5 * 60e3;
/** …or this long, when it re-runs a call whose attempt in the same launch never ended. */
const RESTART_GAP_MS = 60e3;
/** Extra quiet allowed after a pending tool call's declared timeout before a run counts as stalled. */
const TOOL_GRACE_MS = 60e3;

const ENDED: ReadonlySet<AgentStatus> = new Set(['done', 'cached', 'failed', 'stopped']);
const flattenAgents = <T extends AgentSummary>(list: T[]): T[] => list.flatMap((a) => [a, ...flattenAgents((a.children ?? []) as T[])]);
/** A run's pull requests: those its agents created (every attempt, superseded calls and nested agents). */
const withRunPrs = (run: RunView): RunView => {
  const prs = mergeUrls(flattenAgents([...run.agents, ...(run.superseded ?? [])]).map((a) => a.prs));
  if (prs.length) run.prs = prs;
  return run;
};

/** One run of a call: a journal "started" line (and its agent transcript); its result is clipped to MAX_AGENT_RESULT_CHARS. */
type Attempt = JournalAttempt;
type CallState = JournalCall;

/** Which launch each attempt ran in (see launchModel). */
interface LaunchModel {
  /** Start time of each launch, ascending; empty when nothing is known yet. */
  starts: number[];
  /** Index of the current (latest) launch. */
  current: number;
  of: Map<Attempt, number>;
}

/** What a run's view needs from the rest of the snapshot. */
interface RunContext {
  /** Launch times of the run recorded in session transcripts. */
  launches?: number[];
  /** Agents nested under the run's workflow agents, by workflow agent id. */
  nested?: Map<string, StandaloneAgentView[]>;
}

const lastOf = <T>(list: T[]): T | undefined => list[list.length - 1];

/** Sorted, with times closer than LAUNCH_MERGE_MS merged into the earliest. */
function mergeTimes(times: number[]): number[] {
  const out: number[] = [];
  for (const t of [...times].filter((x) => isFinite(x) && x > 0).sort((a, b) => a - b)) {
    if (!out.length || t - out[out.length - 1] > LAUNCH_MERGE_MS) out.push(t);
  }
  return out;
}

/** Status of one attempt on its own (the call's status also depends on its launch). */
function attemptStatus(a: Attempt): AgentStatus {
  if (a.status === 'result') return a.result === null ? 'failed' : 'done';
  if (a.status === 'started') return 'stopped';
  return /error|fail/.test(a.status) ? 'failed' : 'stopped';
}

/**
 * A compact signature of everything whose status depends on the clock (or on which sessions are
 * open), and of which runs and sessions are still loading: when it changes between two polls, the
 * views changed even if no entry was read. (The slice that finishes a transcript may read only
 * lines nobody parses, yet "loading…" must then go away.)
 */
export function statusSignature(snap: Pick<StoreSnapshot, 'runs' | 'tasks' | 'agents' | 'sessions'>): string {
  const parts: string[] = [];
  for (const r of snap.runs) {
    parts.push(`r:${r.runId}:${r.status}${r.loading ? ':L' : ''}`);
    for (const a of flattenAgents([...r.agents, ...(r.superseded ?? [])])) parts.push(`${a.key}:${a.agentId}:${a.status}`);
  }
  for (const t of snap.tasks) parts.push(`t:${t.sessionId}/${t.id}:${t.status}`);
  for (const a of flattenAgents(snap.agents)) parts.push(`a:${a.sessionId}/${a.agentId}:${a.status}`);
  for (const s of snap.sessions) parts.push(`s:${s.sessionId}:${s.live ? 1 : 0}${s.loading ? ':L' : ''}`);
  return parts.join('|');
}

interface AgentRecord {
  /** Its mtime is the transcript's last write (activity), even before the new bytes are read. */
  tail: TrackedTail;
  acc: AgentAccumulator;
  file: string;
  meta?: Json;
}

interface RunRecord {
  runId: string;
  project: string;
  sessionId: string;
  sessionDir: string;
  runDir: string;
  scriptPath?: string;
  scriptMtime: number;
  meta: ScriptMeta;
  journal: TrackedTail;
  journalMtime: number;
  journalBirth?: number;
  /** The journal read so far (calls, attempts, "launched" lines). */
  journalState: JournalState;
  /** The position (journalState.seq) of the last "launched" or "started" entry read, -1 before any. */
  lastLaunchSeq: number;
  /** journalState.calls */
  calls: Map<string, CallState>;
  agents: Map<string, AgentRecord>;
  /** The final state file, compacted (see compactFinal). */
  final?: Json;
  finalPath: string;
  finalMtime: number;
  /** The final file changed but the budget was spent: it is read in the next slice. */
  finalDue?: boolean;
}

interface SessionCandidate {
  id: string;
  project: string;
  file: string;
  mtime: number;
}

const statMtime = (p: string) => {
  try {
    return fs.statSync(p).mtimeMs;
  } catch {
    return 0;
  }
};
/** The first `max` bytes of a file as text (a multibyte character cut at the end is dropped). */
const readHead = (p: string, max: number): string => {
  const fd = fs.openSync(p, 'r');
  try {
    const buf = Buffer.alloc(Math.max(0, Math.min(max, fs.fstatSync(fd).size)));
    const n = buf.length ? fs.readSync(fd, buf, 0, buf.length, 0) : 0;
    return buf.toString('utf8', 0, n).replace(/\uFFFD$/, '');
  } finally {
    fs.closeSync(fd);
  }
};

const str = (v: unknown, n: number): string | undefined => (typeof v === 'string' ? clipText(v, n) : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' && isFinite(v) ? v : undefined);

/**
 * The fields of Claude Code's final state file the views use, with the result and logs clipped
 * (`truncated` says whether anything was cut). Undefined when it is not an object.
 */
export function compactFinal(raw: Json): Json | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const result = clipValue(raw.result, MAX_RUN_RESULT_CHARS);
  const logs = clipValue(Array.isArray(raw.logs) ? raw.logs.filter((l: unknown) => typeof l === 'string') : [], MAX_LOG_CHARS);
  const error = typeof raw.error === 'string' ? raw.error : raw.error ? JSON.stringify(raw.error) ?? String(raw.error) : undefined;
  return {
    status: str(raw.status, 100),
    timestamp: str(raw.timestamp, 64),
    startTime: num(raw.startTime),
    error: error !== undefined ? clipText(error, MAX_ERROR_CHARS) : undefined,
    result: result.value,
    logs: logs.value,
    truncated: result.truncated || logs.truncated,
    phases: Array.isArray(raw.phases)
      ? raw.phases.slice(0, 200).map((p: Json) => (p && typeof p === 'object' ? { title: str(p.title, 300), detail: str(p.detail, 2000) } : undefined))
      : undefined,
    workflowProgress: Array.isArray(raw.workflowProgress)
      ? raw.workflowProgress
          .filter((p: Json) => p?.type === 'workflow_agent' && typeof p.agentId === 'string')
          .slice(0, 5000)
          .map((p: Json) => ({ type: p.type, agentId: p.agentId.slice(0, 80), cached: p.cached === true, model: str(p.model, 120), startedAt: num(p.startedAt), lastToolName: str(p.lastToolName, 120) }))
      : undefined,
    agentCount: num(raw.agentCount),
    workflowName: str(raw.workflowName, 300),
    summary: str(raw.summary, 4000),
    scriptPath: str(raw.scriptPath, 4096),
  };
}

/** A final file, whole and charged to the budget; undefined when missing, too big or not JSON. */
const readFinal = (p: string, budget: ReadBudget): Json => {
  try {
    const st = fs.statSync(p);
    if (!st.isFile() || st.size > MAX_FINAL_BYTES) return undefined;
    budget.left -= st.size;
    return compactFinal(JSON.parse(fs.readFileSync(p, 'utf8')));
  } catch {
    return undefined;
  }
};

/**
 * The state message's copy of a run: its logs and result are left out (they are most of the
 * state's size and only the selected run shows them, see WorkflowStore.getRunOutput);
 * `logCount` and `hasResult` say whether it has any.
 */
export function runStateView(r: RunView): RunView {
  const { logs, result, ...rest } = r;
  return { ...rest, logs: [], logCount: logs.length, hasResult: result !== undefined };
}

/** The workflowLens.* settings the store reads (the others need no reload: see setOptions). */
export const STORE_SETTINGS = ['claudeProjectsDir', 'showAllProjects', 'historyDays', 'maxSessions', 'stallMinutes', 'pricing'] as const;

const listDir = (p: string): string[] => {
  try {
    return fs.readdirSync(p);
  } catch {
    return [];
  }
};

interface SnapshotCache {
  value: StoreSnapshot;
  at: number;
  byId: Map<string, RunView>;
  /** Session agents (standalone and nested) by `<sessionId>/<agentId>`. */
  agentById: Map<string, StandaloneAgentView>;
  taskById: Map<string, BackgroundTaskView>;
}

export class WorkflowStore extends EventEmitter {
  /** The workflowLens.* settings that feed StoreOptions (a change to any other one needs no store update). */
  static readonly SETTINGS: readonly string[] = STORE_SETTINGS;
  private runs = new Map<string, RunRecord>();
  private sessions = new Map<string, SessionRecord>();
  private watchers: fs.FSWatcher[] = [];
  private timer?: NodeJS.Timeout;
  private debounce?: NodeJS.Timeout;
  private now: () => number;
  private generation = 0;
  private snap?: SnapshotCache;
  private live?: { at: number; key: string; sessions: Map<string, LiveSession> };
  private pendingBytes = false;
  /** The last refresh read bytes (the progressive-loading slices continue only while it does). */
  private readProgress = false;
  /** statusSignature of the last poll. */
  private statusSig?: string;
  /** A change not yet emitted (emits are spaced out while transcripts load). */
  private dirty = false;
  private lastEmit = 0;

  constructor(private opts: StoreOptions) {
    super();
    this.now = opts.now ?? Date.now;
  }

  /** The price table in use (the defaults with the user's overrides). */
  get priceTable(): PriceTable {
    return this.prices;
  }

  private get prices(): PriceTable {
    return this.opts.pricing ?? DEFAULT_PRICES;
  }

  /**
   * Applies new options without re-reading what is loaded unless it has to:
   *  - pricing re-prices the loaded transcripts in place;
   *  - stallMinutes (and the clock) only recompute the statuses;
   *  - historyDays and maxSessions run one incremental refresh (newly included runs and sessions
   *    are read progressively, those now outside the window are dropped);
   *  - readBudgetBytes applies from the next refresh;
   *  - anything else (projectsDir, projects, workspaceRoot, configDir) reloads from disk.
   * Emits 'change' and returns true when the views changed.
   */
  setOptions(opts: Partial<StoreOptions>): boolean {
    const prev = this.opts;
    const next = { ...prev, ...opts };
    const LIGHT = ['pricing', 'now', 'stallMinutes', 'historyDays', 'maxSessions', 'readBudgetBytes'] as const;
    const key = (o: StoreOptions) => JSON.stringify({ ...o, ...Object.fromEntries(LIGHT.map((k) => [k, undefined])) });
    const same = (k: (typeof LIGHT)[number]) => (k === 'now' ? prev.now === next.now : JSON.stringify(prev[k] ?? null) === JSON.stringify(next[k] ?? null));
    this.opts = next;
    if (key(prev) === key(next)) {
      if (!same('now')) this.now = next.now ?? Date.now;
      const repriced = !same('pricing');
      if (repriced) {
        for (const rec of this.runs.values()) for (const a of rec.agents.values()) a.acc.reprice(this.prices);
        for (const s of this.sessions.values()) s.reprice(this.prices);
      }
      const window = !same('historyDays') || !same('maxSessions');
      if (window) {
        this.refresh();
        this.continueLoading();
      }
      if (!repriced && !window && same('stallMinutes')) return false;
      this.generation++;
      this.snap = undefined;
      this.statusSig = undefined;
      this.emit('change');
      return true;
    }
    const running = !!this.timer;
    this.runs.clear();
    this.sessions.clear();
    this.live = undefined;
    this.snap = undefined;
    this.statusSig = undefined;
    this.generation++;
    this.stop();
    if (running) this.start();
    else this.refresh();
    this.emit('change');
    return true;
  }

  /**
   * Begin watching. Emits 'change' (throttled) when anything changes. The first refresh reads
   * one budget's worth; the rest loads in slices that yield to the event loop.
   */
  start(pollMs = 3000) {
    this.refresh();
    for (const dir of this.projectDirs()) {
      try {
        const w = fs.watch(dir, { recursive: true }, () => this.kick());
        w.on('error', () => {});
        this.watchers.push(w);
      } catch {
        /* recursive watch unsupported: polling below still works */
      }
    }
    if (!this.opts.projects) {
      try {
        const w = fs.watch(this.opts.projectsDir, () => this.kick());
        w.on('error', () => {});
        this.watchers.push(w);
      } catch {
        /* ignore */
      }
    }
    this.timer = setInterval(() => this.kick(0), pollMs);
    this.continueLoading();
  }

  stop() {
    this.watchers.forEach((w) => w.close());
    this.watchers = [];
    if (this.timer) clearInterval(this.timer);
    if (this.debounce) clearTimeout(this.debounce);
    this.timer = undefined;
    this.debounce = undefined;
  }

  dispose() {
    this.stop();
    this.removeAllListeners();
  }

  /** True while files are still being read progressively (the views are partial). */
  get loading(): boolean {
    return this.pendingBytes;
  }

  /** Schedules the next slice while there is more to read and the last slice got somewhere. */
  private continueLoading() {
    if (this.pendingBytes && this.readProgress && this.timer) this.kick(LOADING_TICK_MS);
  }

  /**
   * Schedules a refresh. A refresh that is already scheduled is kept (throttle, not debounce),
   * so a stream of file events cannot postpone it indefinitely.
   */
  private kick(delay = 250) {
    if (this.debounce) return;
    this.debounce = setTimeout(() => {
      this.debounce = undefined;
      if (this.poll()) this.dirty = true;
      // Big transcripts are read in quick slices, but only while they advance: a file that cannot
      // be read further waits for the regular poll. Listeners hear about the progress a few times
      // a second, and at once when loading ends.
      const loading = this.pendingBytes && this.readProgress;
      const t = Date.now();
      if (this.dirty && (!loading || t - this.lastEmit >= LOADING_EMIT_MS || t < this.lastEmit)) {
        this.dirty = false;
        this.lastEmit = t;
        this.emit('change');
      }
      if (loading) this.kick(LOADING_TICK_MS);
    }, delay);
  }

  /**
   * One poll: reads what changed on disk, then re-evaluates the statuses that depend on the clock
   * or on which sessions are open (running -> stalled -> unknown, agents left behind by their
   * session, Monitors expiring). Returns true when the views changed, even with no file change;
   * the generation then moves on.
   */
  poll(): boolean {
    const changed = this.refresh();
    if (!changed) this.snap = undefined; // statuses are computed against the clock: recompute now
    const sig = statusSignature(this.getSnapshot());
    const prev = this.statusSig;
    this.statusSig = sig;
    if (changed || prev === undefined || prev === sig) return changed;
    this.generation++;
    this.snap = undefined;
    return true;
  }

  /** Refreshes now (the Refresh command); emits 'change' when anything changed. */
  refreshNow(): boolean {
    const changed = this.poll();
    if (changed || this.dirty) {
      this.dirty = false;
      this.lastEmit = Date.now();
      this.emit('change');
    }
    this.continueLoading();
    return changed;
  }

  private projectDirs(): string[] {
    const base = this.opts.projectsDir;
    const names = this.opts.projects ?? listDir(base);
    return names.map((n) => path.join(base, n)).filter((d) => fs.existsSync(d));
  }

  /**
   * One incremental, bounded slice of reading. Returns true when anything changed. Every read
   * shares one byte budget (readBudgetBytes): first each run's script, final file and journal
   * (small, and they say which agents exist), most recently active runs first; then the
   * transcripts of runs and sessions, most recently written first. What does not fit is read by
   * the next slices (`loading`). Runs and sessions that have aged past the history window are
   * dropped (with their transcripts' state), except open sessions.
   */
  refresh(): boolean {
    let changed = this.refreshLive();
    const cutoff = this.now() - (this.opts.historyDays ?? 7) * 86400e3;
    const initial = Math.max(1024, this.opts.readBudgetBytes ?? DEFAULT_BUDGET);
    const budget: ReadBudget = { left: initial };
    const seen = new Set<string>();
    const sessions: SessionCandidate[] = [];
    const runs: Array<{ rec: RunRecord; newest: number }> = [];
    for (const projectDir of this.projectDirs()) {
      const project = path.basename(projectDir);
      const entries = listDir(projectDir);
      for (const name of entries) {
        const id = sessionIdOfTranscript(name);
        if (!id) continue;
        const file = path.join(projectDir, name);
        const mtime = statMtime(file);
        if (mtime && (mtime >= cutoff || (this.sessions.has(id) && this.isLive(id)))) sessions.push({ id, project, file, mtime });
      }
      for (const sessionId of entries.filter((n) => SESSION_ID_RE.test(n))) {
        const sessionDir = sessionDirOf(projectDir, sessionId);
        for (const runId of listRunIds(sessionDir)) {
          const runDir = runDirOf(sessionDir, runId);
          let rec = this.runs.get(runId);
          // Appending to an agent transcript does not touch the folder: a loaded run's own
          // activity counts too, so a long-running agent keeps its run.
          const newest = Math.max(
            statMtime(runDir),
            statMtime(journalPath(runDir)),
            statMtime(finalStatePath(sessionDir, runId)),
            rec ? this.lastActivity(rec) ?? 0 : 0,
          );
          if (newest && newest < cutoff) continue; // dropped below when it was loaded
          seen.add(runId);
          if (!rec) {
            rec = this.createRecord(runId, project, sessionId, sessionDir, runDir);
            this.runs.set(runId, rec);
            changed = true;
          }
          runs.push({ rec, newest });
        }
      }
    }
    for (const id of [...this.runs.keys()]) {
      if (!seen.has(id)) {
        this.runs.delete(id);
        changed = true;
      }
    }
    const jobs: ReadJob[] = [];
    runs.sort((a, b) => b.newest - a.newest);
    for (const { rec } of runs) if (this.updateRecord(rec, budget, jobs)) changed = true;
    if (this.refreshSessions(sessions, jobs)) changed = true;
    jobs.sort((a, b) => b.at - a.at);
    for (const j of jobs) if (j.run(budget)) changed = true;
    for (const s of this.sessions.values()) if (s.finish()) changed = true;
    this.pendingBytes = this.anyLoading();
    this.readProgress = budget.left < initial;
    if (changed) this.generation++;
    return changed;
  }

  private runLoading(rec: RunRecord): boolean {
    if (rec.finalDue || rec.journal.loading) return true;
    for (const a of rec.agents.values()) if (a.tail.loading) return true;
    return false;
  }

  private anyLoading(): boolean {
    for (const r of this.runs.values()) if (this.runLoading(r)) return true;
    for (const s of this.sessions.values()) if (s.loading) return true;
    return false;
  }

  /** Live sessions, re-read at most every LIVE_TTL_MS. Returns true when the set changed. */
  private refreshLive(): boolean {
    const t = Date.now();
    if (this.live && t - this.live.at < LIVE_TTL_MS && t >= this.live.at) return false;
    const sessions = liveSessions(this.opts.configDir ?? path.dirname(this.opts.projectsDir));
    const key = [...sessions.keys()].sort().join(',');
    const changed = !!this.live && this.live.key !== key;
    this.live = { at: t, key, sessions };
    return changed;
  }

  private isLive(sessionId: string): boolean {
    return !!this.live?.sessions.has(sessionId);
  }

  /** Tracks the most recent sessions (live ones first) and queues the reads they need. */
  private refreshSessions(cands: SessionCandidate[], jobs: ReadJob[]): boolean {
    let changed = false;
    const max = Math.max(1, Math.floor(this.opts.maxSessions ?? 40));
    const keep = cands.sort((a, b) => b.mtime - a.mtime).slice(0, max);
    const ids = new Set(keep.map((c) => c.id));
    for (const id of [...this.sessions.keys()]) {
      if (!ids.has(id)) {
        this.sessions.delete(id);
        changed = true;
      }
    }
    keep.sort((a, b) => Number(this.isLive(b.id)) - Number(this.isLive(a.id)) || b.mtime - a.mtime);
    for (const c of keep) {
      let s = this.sessions.get(c.id);
      if (!s) {
        s = new SessionRecord(c.id, c.project, c.file, this.opts.workspaceRoot, this.prices);
        this.sessions.set(c.id, s);
        changed = true;
      }
      const p = s.prepare();
      if (p.changed) changed = true;
      jobs.push(...p.jobs);
    }
    return changed;
  }

  private createRecord(runId: string, project: string, sessionId: string, sessionDir: string, runDir: string): RunRecord {
    const journalState = new JournalState({
      clipResult: (v) => clipValue(v, MAX_AGENT_RESULT_CHARS).value,
      clipError: (s) => clipText(s, MAX_ERROR_CHARS),
    });
    return {
      runId,
      project,
      sessionId,
      sessionDir,
      runDir,
      scriptMtime: 0,
      meta: { phases: [] },
      journal: new TrackedTail(journalPath(runDir)),
      journalMtime: 0,
      journalState,
      lastLaunchSeq: -1,
      calls: journalState.calls,
      agents: new Map(),
      finalPath: finalStatePath(sessionDir, runId),
      finalMtime: 0,
    };
  }

  /**
   * The run's script meta, final file and journal (within the budget), and the agent records
   * its attempts name; queues the reads of their transcripts in `jobs`.
   */
  private updateRecord(rec: RunRecord, budget: ReadBudget, jobs: ReadJob[]): boolean {
    let changed = false;
    // Script (name/description/phases)
    if (!rec.scriptPath) rec.scriptPath = findRunScript(rec.sessionDir, rec.runId);
    if (rec.scriptPath) {
      const m = statMtime(rec.scriptPath);
      if (m && m !== rec.scriptMtime) {
        rec.scriptMtime = m;
        try {
          rec.meta = parseScriptMeta(readHead(rec.scriptPath, MAX_SCRIPT_BYTES));
        } catch {
          /* keep previous */
        }
        changed = true;
      }
    }
    // Final state: read whole, charged to the budget (left for the next slice once it is spent).
    const fm = statMtime(rec.finalPath);
    if (fm !== rec.finalMtime) {
      if (fm && budget.left <= 0) rec.finalDue = true;
      else {
        rec.finalDue = false;
        rec.finalMtime = fm;
        rec.final = fm ? readFinal(rec.finalPath, budget) : undefined;
        changed = true;
      }
    } else rec.finalDue = false;
    // Journal
    if (rec.journal.check()) {
      if (rec.journalBirth === undefined) {
        try {
          const st = fs.statSync(rec.journal.file);
          rec.journalBirth = st.birthtimeMs || st.ctimeMs;
        } catch {
          /* ignore */
        }
      }
      const entries = rec.journal.read(budget).entries as Json[];
      for (const e of entries) {
        rec.journalState.apply(e);
        if (e && (e.type === 'launched' || e.type === 'started')) rec.lastLaunchSeq = rec.journalState.seq - 1;
      }
      if (entries.length) changed = true;
    }
    if (rec.journal.mtime !== rec.journalMtime) {
      rec.journalMtime = rec.journal.mtime;
      changed = true;
    }
    // Agent transcripts: every attempt of every call (retried and superseded attempts cost too).
    const ids = new Set<string>();
    for (const call of rec.calls.values()) for (const at of call.attempts) if (at.agentId && RUN_AGENT_ID_RE.test(at.agentId)) ids.add(at.agentId);
    for (const id of ids) {
      let a = rec.agents.get(id);
      const metaPath = agentMetaPath(rec.runDir, id);
      if (!a) {
        const file = agentTranscript(rec.runDir, id);
        // The accumulator reads user and assistant records (and every timestamp): request copies are unused.
        a = { tail: new TrackedTail(file, { skipPrefixes: UNUSED_LINE_PREFIXES }), acc: new AgentAccumulator(this.opts.workspaceRoot, this.prices), file, meta: readSmallJson(metaPath) };
        rec.agents.set(id, a);
      }
      const before = a.tail.mtime;
      if (a.tail.check()) {
        a.meta ??= readSmallJson(metaPath);
        const agent = a;
        jobs.push({
          at: a.tail.mtime,
          run: (b) => {
            const r = agent.tail.read(b);
            for (const e of r.entries) agent.acc.ingest(e);
            return r.entries.length > 0;
          },
        });
      }
      if (a.tail.mtime !== before) changed = true; // its activity time
    }
    return changed;
  }

  // ------------------------------------------------------------ views

  private finalAt(rec: RunRecord): number | undefined {
    return rec.final ? finalTime(rec.final, rec.finalMtime) : undefined;
  }

  /** Latest activity of the run: journal, final file, every attempt, and the agents nested under them. */
  private lastActivity(rec: RunRecord, nested?: Map<string, StandaloneAgentView[]>): number | undefined {
    let t = Math.max(rec.journalMtime || 0, rec.finalMtime || 0);
    for (const a of rec.agents.values()) t = Math.max(t, a.acc.lastAt ?? 0, a.tail.mtime || 0);
    if (nested) for (const kids of nested.values()) for (const k of flattenAgents(kids)) t = Math.max(t, k.lastActivity ?? 0);
    return t || undefined;
  }

  /** True when Claude Code's final state file describes the current launch. */
  private isFinal(rec: RunRecord): boolean {
    // A relaunch appends to the journal and the agent transcripts after the final file was written.
    let last = rec.journalMtime || 0;
    for (const a of rec.agents.values()) last = Math.max(last, a.acc.lastAt ?? 0);
    return finalCovers(this.finalAt(rec), last);
  }

  private firstAt(rec: RunRecord, a: Attempt): number | undefined {
    return a.agentId ? rec.agents.get(a.agentId)?.acc.firstAt : undefined;
  }

  private lastAt(rec: RunRecord, a: Attempt): number | undefined {
    return a.agentId ? rec.agents.get(a.agentId)?.acc.lastAt : undefined;
  }

  /**
   * Splits the run into launches and assigns every attempt to one. Launch starts come from:
   * the launch records of the session transcripts (exact, when the session is tracked); the
   * final file (its startTime, and the first agent that started after a final file that describes
   * an earlier launch); and, from the journal alone, an attempt that follows a "launched" line,
   * starts after the whole run was silent for RELAUNCH_GAP_MS, or re-runs a call whose attempt
   * in the same launch never ended after RESTART_GAP_MS of silence (a crash, then a resume).
   * Activity is taken as it is now, so an agent that wakes up again undoes a wrong guess.
   */
  private launchModel(rec: RunRecord, sessionLaunches?: number[]): LaunchModel {
    const attempts = [...rec.calls.values()].flatMap((c) => c.attempts).sort((x, y) => x.seq - y.seq);
    const prevOf = new Map<Attempt, Attempt>();
    for (const c of rec.calls.values()) c.attempts.forEach((a, i) => i && prevOf.set(a, c.attempts[i - 1]));
    const explicit = [...(sessionLaunches ?? [])];
    if (typeof rec.final?.startTime === 'number') explicit.push(rec.final.startTime);
    const fa = this.finalAt(rec);
    if (fa && !this.isFinal(rec) && !explicit.some((t) => t > fa)) {
      // The final file describes an earlier launch: the first agent started after it opened the next.
      const later = attempts.map((a) => this.firstAt(rec, a)).filter((t): t is number => t !== undefined && t > fa + 1000);
      if (later.length) explicit.push(Math.min(...later));
    }
    const starts = mergeTimes(explicit);
    const known = attempts.map((a) => this.firstAt(rec, a)).filter((t): t is number => t !== undefined);
    const f0 = known.length ? Math.min(...known) : undefined;
    if (f0 !== undefined && (!starts.length || starts[0] > f0 + LAUNCH_SLACK_MS)) starts.unshift(f0);
    const launchAt = (t: number) => {
      let k = 0;
      for (let i = 1; i < starts.length; i++) if (starts[i] - LAUNCH_SLACK_MS <= t) k = i;
      return k;
    };
    // Attempts after the last one with a transcript that were journaled once the latest launch
    // had started were started by it (a launch starts several agents at once; their transcripts
    // appear a moment after their "started" lines).
    let lastKnown = -1;
    attempts.forEach((a, i) => this.firstAt(rec, a) !== undefined && (lastKnown = i));
    const of = new Map<Attempt, number>();
    let cur = 0;
    let maxLast = -Infinity;
    let prev: Attempt | undefined;
    for (const [i, a] of attempts.entries()) {
      const f = this.firstAt(rec, a);
      let k = cur;
      if (f !== undefined) {
        k = Math.max(cur, launchAt(f));
        if (prev && k === cur) {
          const gap = maxLast > -Infinity ? f - maxLast : 0;
          const p = prevOf.get(a);
          const restart = !!p && of.get(p) === cur && (p.endSeq === undefined || p.endSeq > a.seq);
          if (a.launchedLines > prev.launchedLines || gap > RELAUNCH_GAP_MS || (restart && gap > RESTART_GAP_MS)) {
            starts.splice(cur + 1, 0, f);
            k = cur + 1;
          }
        }
      } else if (i > lastKnown && starts.length && rec.journalMtime >= lastOf(starts)! - LAUNCH_SLACK_MS) {
        k = Math.max(cur, starts.length - 1); // just started by the latest launch: no transcript yet
      }
      of.set(a, k);
      cur = k;
      prev = a;
      const l = this.lastAt(rec, a) ?? f;
      if (l !== undefined && l > maxLast) maxLast = l;
    }
    return { starts, current: Math.max(0, starts.length - 1), of };
  }

  /** Until when an agent may legitimately stay quiet: stallMs after its last record, or longer while it waits on a tool. */
  private quietUntil(acc: AgentAccumulator | undefined, stallMs: number, waits?: (p: PendingTool) => number): number {
    if (!acc?.lastAt) return 0;
    let until = acc.lastAt + stallMs;
    for (const p of acc.pendingTools()) {
      if (p.background) return Infinity; // a background launch returns at once: its result is just late
      if (p.waitMs !== undefined) until = Math.max(until, (p.at ?? acc.lastAt) + p.waitMs + TOOL_GRACE_MS);
      if (p.spawns && waits) until = Math.max(until, waits(p));
    }
    return until;
  }

  /**
   * running, stalled (quiet longer than stallMinutes) or unknown (quiet for 6 hours), unless the
   * final file settles it. While the run's session may be open, an agent waiting on a tool may
   * stay quiet up to the tool's declared timeout (Bash: 2 minutes unless it sets one, at most 10);
   * one waiting on a background launch, or on a child agent or workflow that is itself active, is
   * never quiet for long.
   */
  private runStatus(rec: RunRecord, lm: LaunchModel, ctx: RunContext): RunStatus {
    if (this.isFinal(rec)) return finalRunStatus(rec.final);
    const now = this.now();
    const idle = now - (this.lastActivity(rec, ctx.nested) ?? 0);
    if (idle > RUN_ACTIVE_MS) return 'unknown';
    const stallMs = (this.opts.stallMinutes ?? 10) * 60e3;
    if (idle <= stallMs) return 'running';
    // Waiting on a tool only explains the silence while the session that runs the workflow may be
    // open: when open sessions are known and it is not one of them, its agents died with it.
    if (this.live?.sessions.size && !this.isLive(rec.sessionId)) return 'stalled';
    const session = this.sessions.get(rec.sessionId);
    const childQuiet = (kids: StandaloneAgentView[] | undefined): number => {
      let until = 0;
      for (const k of flattenAgents(kids ?? [])) until = Math.max(until, this.quietUntil(session?.agents.get(k.agentId)?.acc, stallMs));
      return until;
    };
    for (const c of rec.calls.values()) {
      const a = lastOf(c.attempts);
      if (!a || a.status !== 'started' || !a.agentId || !this.inCurrentLaunch(rec, lm, a)) continue;
      const waits = (p: PendingTool) => (p.tool === 'Workflow' ? this.childRunsQuiet(rec, p.at, stallMs) : childQuiet(ctx.nested?.get(a.agentId)));
      if (now <= this.quietUntil(rec.agents.get(a.agentId)?.acc, stallMs, waits)) return 'running';
    }
    return 'stalled';
  }

  /** Until when runs started after `since` (a pending Workflow call's children) may stay quiet. */
  private childRunsQuiet(rec: RunRecord, since: number | undefined, stallMs: number): number {
    if (since === undefined) return 0;
    let until = 0;
    for (const r of this.runs.values()) {
      if (r === rec || r.project !== rec.project) continue;
      const first = Math.min(...[...r.agents.values()].map((a) => a.acc.firstAt ?? Infinity));
      if (first >= since - LAUNCH_SLACK_MS && first !== Infinity && !this.isFinal(r)) until = Math.max(until, (this.lastActivity(r) ?? 0) + stallMs);
    }
    return until;
  }

  /** The attempt ran in the current launch (or has been active during it, whatever the guess was). */
  private inCurrentLaunch(rec: RunRecord, lm: LaunchModel, a: Attempt): boolean {
    const k = lm.of.get(a) ?? lm.current;
    if (k >= lm.current) return true;
    const start = lm.starts[lm.current];
    return start !== undefined && (this.lastAt(rec, a) ?? 0) > start + LAUNCH_SLACK_MS;
  }

  /** One call's summary, and whether an earlier launch left it behind (superseded). */
  private callView(
    rec: RunRecord,
    c: CallState,
    ctx: { runStatus: RunStatus; lm: LaunchModel; progress: Map<string, Json>; completed: boolean },
  ): { summary: AgentSummary; superseded: boolean } {
    const latest = lastOf(c.attempts) ?? { agentId: '', seq: 0, launchedLines: 0, status: '', hasResult: false };
    const a = latest.agentId ? rec.agents.get(latest.agentId) : undefined;
    const acc = a?.acc;
    const earlier = c.attempts.length > 0 && !this.inCurrentLaunch(rec, ctx.lm, latest);
    const active = ctx.runStatus === 'running' || ctx.runStatus === 'stalled';
    const p = ctx.progress.get(latest.agentId);
    let status: AgentStatus;
    let superseded = false;
    if (latest.status === 'result') {
      if (latest.result === null) {
        status = 'failed';
        superseded = earlier;
      } else {
        status = earlier ? 'cached' : 'done';
        // A completed run's final file lists the agents of its launch, replayed ones marked cached.
        if (ctx.completed && ctx.progress.size) {
          if (p) status = p.cached === true ? 'cached' : 'done';
          else if (earlier) superseded = true;
        }
      }
    } else if (latest.status === 'started') {
      status = earlier ? 'stopped' : active ? 'running' : 'stopped';
      superseded = earlier;
    } else if (/error|fail/.test(latest.status)) {
      status = 'failed';
      superseded = earlier;
    } else if (/skip|cancel|kill|abort/.test(latest.status)) {
      status = 'stopped';
      superseded = earlier;
    } else {
      status = 'queued';
      superseded = earlier && c.attempts.length > 0;
    }
    const ended = ENDED.has(status);
    let tokens = emptyTokens();
    let toolCalls = 0;
    const costs: CostEstimate[] = [];
    const attempts: AgentAttempt[] = [];
    const skills: SkillUse[] = [];
    const prs: string[][] = [];
    for (const at of c.attempts) {
      const x = at.agentId ? rec.agents.get(at.agentId)?.acc : undefined;
      skills.push(...(skillUseViews(x?.skills, x?.model, this.prices) ?? []));
      if (x?.prs.size) prs.unshift(x.prs.urls());
      tokens = addTokens(tokens, x?.tokens ?? emptyTokens());
      toolCalls += x?.toolCalls ?? 0;
      const cost = x?.costEstimate ?? emptyCost();
      costs.push(cost);
      attempts.push({
        agentId: at.agentId,
        launch: (ctx.lm.of.get(at) ?? ctx.lm.current) + 1,
        status: at === latest ? (status === 'cached' ? 'done' : status === 'queued' ? 'stopped' : status) : attemptStatus(at),
        startedAt: x?.firstAt,
        lastActivity: x?.lastAt,
        toolCalls: x?.toolCalls ?? 0,
        tokens: x?.tokens ?? emptyTokens(),
        cost,
      });
    }
    const summary: AgentSummary = {
      key: c.key,
      agentId: latest.agentId,
      label: c.label || a?.meta?.description || latest.agentId || c.key.slice(0, 12),
      phase: c.phase || a?.meta?.workflowPhase || '',
      status,
      model: acc?.model ?? a?.meta?.model ?? p?.model,
      startedAt: acc?.firstAt ?? (typeof p?.startedAt === 'number' ? p.startedAt : undefined),
      endedAt: ended ? acc?.lastAt : undefined,
      lastActivity: acc?.lastAt,
      toolCalls,
      tokens,
      cost: costs.length === 1 ? costs[0] : sumCosts(costs),
      lastAction: acc?.lastAction ?? (p?.lastToolName ? `${p.lastToolName}` : undefined),
      cached: status === 'cached',
    };
    if (attempts.length > 1) summary.attempts = attempts;
    if (skills.length) summary.skills = skills;
    if (prs.length) summary.prs = mergeUrls(prs);
    return { summary, superseded };
  }

  private view(rec: RunRecord, ctx: RunContext = {}): RunView {
    const lm = this.launchModel(rec, ctx.launches);
    const status = this.runStatus(rec, lm, ctx);
    const final = this.isFinal(rec) ? rec.final : undefined;
    const progress = new Map<string, Json>();
    if (Array.isArray(rec.final?.workflowProgress)) {
      for (const p of rec.final.workflowProgress) if (p?.type === 'workflow_agent' && typeof p.agentId === 'string') progress.set(p.agentId, p);
    }
    const agents: AgentSummary[] = [];
    const superseded: AgentSummary[] = [];
    for (const c of rec.calls.values()) {
      const v = this.callView(rec, c, { runStatus: status, lm, progress, completed: !!final && status === 'completed' });
      (v.superseded ? superseded : agents).push(v.summary);
    }
    // Phases: final file > script meta > discovered from agents
    const phases: PhaseView[] = [];
    const src: Json[] = Array.isArray(rec.final?.phases) && rec.final.phases.length ? rec.final.phases : rec.meta.phases;
    src.forEach((p: Json, i: number) => {
      if (p && typeof p.title === 'string') phases.push({ index: i + 1, title: p.title, detail: typeof p.detail === 'string' ? p.detail : undefined });
    });
    for (const a of agents) {
      if (a.phase && !phases.some((p) => p.title === a.phase)) phases.push({ index: phases.length + 1, title: a.phase });
    }
    // Everything spent, in every launch.
    const all = [...agents, ...superseded];
    let tokens = emptyTokens();
    let toolCalls = 0;
    for (const a of all) {
      tokens = addTokens(tokens, a.tokens);
      toolCalls += a.toolCalls;
    }
    // A resumed run is timed from its relaunch, not from the first launch (cached agents ran
    // earlier and are shown separately).
    const allStarts = agents.map((a) => a.startedAt).filter((x): x is number => !!x);
    const startedAt =
      lm.starts[lm.current] ??
      (final && typeof final.startTime === 'number' ? final.startTime : allStarts.length ? Math.min(...allStarts) : rec.journalBirth);
    const taskId = this.sessions.get(rec.sessionId)?.tracker.workflowTaskOf(rec.runId);
    // Agents a Resume runs again: started, never ended (any inactive status, so crashed runs count).
    // A stalled run whose session is known to be closed cannot be running either: its agents died with it.
    const ownerClosed = status === 'stalled' && !!this.live?.sessions.size && !this.isLive(rec.sessionId);
    const interrupted = (status === 'running' || status === 'stalled') && !ownerClosed ? 0 : [...rec.calls.values()].filter((c) => lastOf(c.attempts)?.status === 'started').length;
    return {
      runId: rec.runId,
      name: rec.meta.name || (typeof rec.final?.workflowName === 'string' ? rec.final.workflowName : '') || rec.runId,
      description: rec.meta.description || (typeof rec.final?.summary === 'string' ? rec.final.summary : undefined),
      project: rec.project,
      sessionId: rec.sessionId,
      taskId: taskId && WORKFLOW_TASK_ID_RE.test(taskId) ? taskId : undefined,
      scriptPath: rec.scriptPath ?? (typeof rec.final?.scriptPath === 'string' ? rec.final.scriptPath : undefined),
      runDir: rec.runDir,
      status,
      finalStatus: typeof rec.final?.status === 'string' ? rec.final.status : undefined,
      startedAt,
      endedAt: final ? this.finalAt(rec) : undefined,
      lastActivity: this.lastActivity(rec, ctx.nested),
      launches: Math.max(1, lm.starts.length, rec.journalState.launchedLines),
      phases,
      agents,
      superseded: superseded.length ? superseded : undefined,
      logs: Array.isArray(final?.logs) ? final.logs.filter((l: unknown) => typeof l === 'string') : [],
      result: final ? final.result ?? undefined : undefined,
      error: final && typeof final.error === 'string' ? final.error : undefined,
      loading: this.runLoading(rec) || undefined,
      ...(interrupted ? { interrupted } : {}),
      ...(ownerClosed ? { ownerClosed: true } : {}),
      totals: {
        tokens,
        cost: sumCosts(all.map((a) => a.cost)),
        toolCalls,
        agentsDone: agents.filter((a) => a.status === 'done' || a.status === 'cached').length,
        agentsTotal: Math.max(agents.length, final && typeof final.agentCount === 'number' ? final.agentCount : 0),
      },
    };
  }

  // ------------------------------------------------------------ session agents

  /** An Agent-tool agent's summary; `own` is its status when the records settle it (else undefined). */
  private sessionAgentView(s: SessionRecord, a: SessionAgent): { view: StandaloneAgentView; own?: AgentStatus } {
    const meta = a.meta && typeof a.meta === 'object' ? a.meta : {};
    const acc = a.acc;
    const note = s.tracker.agentTasks.get(a.agentId);
    const launch = s.tracker.agentLaunches.get(a.agentId);
    const str = (v: unknown, n = 300) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, n) : undefined);
    let own: AgentStatus | undefined;
    let taskStatus: TaskStatus | undefined;
    if (note?.status) {
      taskStatus = note.status === 'completed' || note.status === 'failed' || note.status === 'killed' || note.status === 'stopped' ? note.status : undefined;
      own = note.status === 'completed' ? 'done' : note.status === 'failed' ? 'failed' : 'stopped';
    } else if (meta.finished === true) {
      own = 'done';
    } else {
      const ret = (typeof meta.toolUseId === 'string' ? s.tracker.returnedToolUses.get(meta.toolUseId) : undefined) ?? (launch?.returned ? { isError: !!launch.isError, interrupted: false } : undefined);
      if (ret) own = ret.interrupted ? 'stopped' : ret.isError ? 'failed' : 'done';
    }
    const model = acc.model ?? (typeof meta.model === 'string' && meta.model !== 'inherit' ? meta.model : undefined);
    const parent = typeof meta.parentAgentId === 'string' && AGENT_ID_RE.test(meta.parentAgentId) ? meta.parentAgentId : undefined;
    const agentType = str(meta.agentType, 120) ?? (meta.isFork === true ? 'fork' : 'agent');
    const view: StandaloneAgentView = {
      key: a.agentId,
      agentId: a.agentId,
      label: str(meta.description) ?? acc.prompt[0]?.text.split('\n')[0].slice(0, 120) ?? agentType,
      phase: '',
      status: own ?? 'running',
      model,
      startedAt: acc.firstAt ?? launch?.at,
      lastActivity: acc.lastAt,
      toolCalls: acc.toolCalls,
      tokens: acc.tokens,
      cost: acc.costEstimate,
      lastAction: acc.lastAction,
      cached: false,
      sessionId: s.sessionId,
      project: s.project,
      agentType,
      builtInType: meta.isBuiltIn === true,
      fork: meta.isFork === true || agentType === 'fork',
      background: meta.requestShape === 'background' || !!launch?.async,
      taskStatus,
      parentAgentId: parent,
      spawnDepth: typeof meta.spawnDepth === 'number' && meta.spawnDepth > 0 ? Math.floor(meta.spawnDepth) : parent ? 2 : 1,
    };
    const skills = skillUseViews(acc.skills, model ?? s.model, this.prices);
    if (skills) view.skills = skills;
    if (acc.prs.size) view.prs = acc.prs.urls();
    return { view, own };
  }

  /**
   * Final status of a session agent: what its records say, else its parent's outcome (a nested
   * agent returns before its parent does), else running while the session is live and the agent
   * not long silent, else stopped (the session ended under it).
   */
  private settle(v: StandaloneAgentView, own: Map<StandaloneAgentView, AgentStatus | undefined>, parent: AgentStatus | undefined, live: boolean, now: number) {
    let st = own.get(v);
    if (!st) {
      if (parent && ENDED.has(parent)) st = parent === 'done' || parent === 'cached' ? 'done' : 'stopped';
      else if (live && now - (v.lastActivity ?? v.startedAt ?? 0) < AGENT_ACTIVE_MS) st = 'running';
      else st = 'stopped';
    }
    v.status = st;
    if (ENDED.has(st)) v.endedAt = v.lastActivity ?? v.startedAt;
    for (const c of (v.children ?? []) as StandaloneAgentView[]) this.settle(c, own, st, live, now);
  }

  /**
   * The current views, cached per refresh generation (the tree, status bar, badge, dashboard
   * and ticker all read it). Treat the result as immutable.
   *
   * Every transcript is counted once: workflow agents (and agents nested under them) in their
   * run; Agent-tool agents (and agents nested under them) in `agents`; background shell
   * commands and Monitors in `tasks`. A session's total is its main thread + its runs + its agents.
   * Agents spawned inside a workflow (meta.inWorkflowRun) whose run is not tracked are left out
   * with that run, never listed as agents outside workflows.
   */
  getSnapshot(): StoreSnapshot {
    const now = this.now();
    if (this.snap && this.snap.value.generation === this.generation && now - this.snap.at < SNAPSHOT_TTL_MS && now >= this.snap.at) return this.snap.value;
    const order: Record<RunStatus, number> = { running: 0, stalled: 1, failed: 2, stopped: 3, completed: 4, unknown: 5 };

    // Workflow agents (every attempt) by session, so their nested agents attach to the run (and
    // are not listed twice).
    const runAgents = new Map<string, Map<string, RunRecord>>();
    for (const rec of this.runs.values()) {
      let m = runAgents.get(rec.sessionId);
      if (!m) runAgents.set(rec.sessionId, (m = new Map()));
      for (const c of rec.calls.values()) for (const a of c.attempts) if (a.agentId) m.set(a.agentId, rec);
    }
    const launches = this.sessionLaunches();

    const agentById = new Map<string, StandaloneAgentView>();
    const nested = new Map<string, Map<string, StandaloneAgentView[]>>(); // runId -> workflow agentId -> agents
    const topBySession = new Map<string, StandaloneAgentView[]>();
    const own = new Map<StandaloneAgentView, AgentStatus | undefined>();
    for (const s of this.sessions.values()) {
      const inRuns = runAgents.get(s.sessionId);
      const views = new Map<string, StandaloneAgentView>();
      const workflowSpawned = new Set<StandaloneAgentView>();
      for (const a of s.agents.values()) {
        if (inRuns?.has(a.agentId)) continue;
        const r = this.sessionAgentView(s, a);
        views.set(a.agentId, r.view);
        own.set(r.view, r.own);
        if (a.meta?.inWorkflowRun === true) workflowSpawned.add(r.view);
        agentById.set(`${s.sessionId}/${a.agentId}`, r.view);
      }
      const top: StandaloneAgentView[] = [];
      for (const v of views.values()) {
        const p = v.parentAgentId;
        const parent = p ? views.get(p) : undefined;
        if (parent && !this.cyclic(v, views)) {
          (parent.children ??= []).push(v);
          continue;
        }
        const run = p ? inRuns?.get(p) : undefined;
        if (run && p) {
          let m = nested.get(run.runId);
          if (!m) nested.set(run.runId, (m = new Map()));
          m.set(p, [...(m.get(p) ?? []), v]);
          continue;
        }
        // Spawned inside a workflow whose run is not tracked (older than historyDays, pruned,
        // or its journal does not name the parent yet): it belongs to that run, not to the
        // agents outside workflows, so it is left out like the rest of the run.
        if (workflowSpawned.has(v)) continue;
        top.push(v);
      }
      const live = this.isLive(s.sessionId);
      for (const v of top) this.settle(v, own, undefined, live, now);
      topBySession.set(s.sessionId, top);
    }

    const runs = [...this.runs.values()]
      .map((r) => withRunPrs(this.attachNested(this.view(r, { launches: launches.get(r.runId), nested: nested.get(r.runId) }), nested.get(r.runId), own, now)))
      .sort((a, b) => order[a.status] - order[b.status] || (b.lastActivity ?? 0) - (a.lastActivity ?? 0));

    const tasks: BackgroundTaskView[] = [];
    const sessions: SessionView[] = [];
    for (const s of this.sessions.values()) {
      const live = this.isLive(s.sessionId);
      const mine: BackgroundTaskView[] = [];
      for (const t of s.tracker.tasks.values()) {
        const out = s.outputs.get(t.id);
        const size = out?.size;
        const owner = t.ownerAgentId ? agentById.get(`${s.sessionId}/${t.ownerAgentId}`) : undefined;
        mine.push(taskView(t, { sessionId: s.sessionId, project: s.project, live, now, outputSize: size !== undefined && size >= 0 ? size : undefined, outputMtime: out?.mtime, ownerLabel: owner?.label }));
      }
      tasks.push(...mine);
      const sessionRuns = runs.filter((r) => r.sessionId === s.sessionId && r.project === s.project);
      const agents = flattenAgents(topBySession.get(s.sessionId) ?? []);
      const mainCost = s.mainCost.estimate();
      const last = Math.max(s.lastAt ?? 0, s.fileMtime || 0, ...agents.map((a) => a.lastActivity ?? 0), ...mine.map((t) => t.lastActivity ?? 0));
      const prs = mergeUrls([s.prs.urls(), ...sessionRuns.map((r) => r.prs), ...agents.map((a) => a.prs)]);
      sessions.push({
        sessionId: s.sessionId,
        project: s.project,
        title: s.title,
        live,
        lastActivity: last || undefined,
        mainCost,
        totalCost: sumCosts([mainCost, ...sessionRuns.map((r) => r.totals.cost), ...agents.map((a) => a.cost)]),
        runIds: sessionRuns.map((r) => r.runId),
        agentCount: agents.length,
        taskCount: mine.length,
        loading: s.loading || undefined,
        skills: skillUseViews(s.skills, s.model, this.prices),
        ...(prs.length ? { prs } : {}),
      });
    }
    const recent = (a: { status: string; lastActivity?: number; startedAt?: number }, b: typeof a) =>
      Number(b.status === 'running') - Number(a.status === 'running') || (b.lastActivity ?? b.startedAt ?? 0) - (a.lastActivity ?? a.startedAt ?? 0);
    tasks.sort(recent);
    const agents = [...topBySession.values()].flat().sort(recent);
    sessions.sort((a, b) => Number(b.live) - Number(a.live) || (b.lastActivity ?? 0) - (a.lastActivity ?? 0));

    const value: StoreSnapshot = { runs, tasks, agents, sessions, generation: this.generation };
    // The first views anyone sees are what the next poll compares the clock-driven statuses with.
    this.statusSig ??= statusSignature(value);
    this.snap = {
      value,
      at: now,
      byId: new Map(runs.map((r) => [r.runId, r])),
      agentById,
      taskById: new Map(tasks.map((t) => [`${t.sessionId}/${t.id}`, t])),
    };
    return value;
  }

  /** True when following v's parents leads back to v. */
  private cyclic(v: StandaloneAgentView, views: Map<string, StandaloneAgentView>): boolean {
    const seen = new Set<string>([v.agentId]);
    for (let p = v.parentAgentId; p; p = views.get(p)?.parentAgentId) {
      if (seen.has(p)) return true;
      seen.add(p);
    }
    return false;
  }

  /** Launch times of each run recorded in the tracked session transcripts (resumes may come from another session). */
  private sessionLaunches(): Map<string, number[]> {
    const out = new Map<string, number[]>();
    for (const s of this.sessions.values()) {
      for (const w of s.tracker.workflowTasks.values()) {
        if (!w.runId || w.launchedAt === undefined) continue;
        const l = out.get(w.runId);
        if (l) l.push(w.launchedAt);
        else out.set(w.runId, [w.launchedAt]);
      }
    }
    return out;
  }

  /**
   * Hangs nested agents under the workflow agent (any attempt) that spawned them; the run's
   * totals include them.
   */
  private attachNested(run: RunView, nested: Map<string, StandaloneAgentView[]> | undefined, own: Map<StandaloneAgentView, AgentStatus | undefined>, now: number): RunView {
    if (!nested?.size) return run;
    const live = this.isLive(run.sessionId);
    const calls = [...run.agents, ...(run.superseded ?? [])];
    const attached: StandaloneAgentView[] = [];
    for (const a of calls) {
      const tries = a.attempts ?? [{ agentId: a.agentId, status: a.status }];
      const kids: StandaloneAgentView[] = [];
      tries.forEach((t, i) => {
        const st = i === tries.length - 1 ? a.status : t.status;
        for (const k of nested.get(t.agentId) ?? []) {
          this.settle(k, own, st, live, now);
          kids.push(k);
        }
      });
      if (kids.length) a.children = kids;
      attached.push(...kids);
    }
    // The agents they started count in the run's totals and keep it running: while their
    // transcripts are still being read, the run's view is partial too.
    const session = this.sessions.get(run.sessionId);
    if (session && flattenAgents(attached).some((k) => session.agents.get(k.agentId)?.tail.loading)) run.loading = true;
    const all = flattenAgents(calls);
    let tokens = emptyTokens();
    for (const a of all) tokens = addTokens(tokens, a.tokens);
    run.totals = { ...run.totals, tokens, toolCalls: all.reduce((n, a) => n + a.toolCalls, 0), cost: sumCosts(all.map((a) => a.cost)) };
    return run;
  }

  getRuns(): RunView[] {
    return this.getSnapshot().runs;
  }

  getRun(runId: string): RunView | undefined {
    this.getSnapshot();
    return this.snap?.byId.get(runId);
  }

  /** A run's logs and result (left out of the dashboard's state, see runStateView); undefined when it is not tracked. */
  getRunOutput(runId: string): RunOutput | undefined {
    const run = this.getRun(runId);
    if (!run) return undefined;
    const out: RunOutput = { runId, logs: run.logs };
    if (run.result !== undefined) out.result = run.result;
    if ((out.result !== undefined || out.logs.length) && this.runs.get(runId)?.final?.truncated === true) out.truncated = true;
    return out;
  }

  /**
   * The args a run was launched with, from the Workflow calls in its session's transcript (see
   * BackgroundTaskTracker.runArgsOf): undefined when no launch of it was read.
   */
  getRunArgs(runId: string): RunArgs | undefined {
    const rec = this.runs.get(runId);
    return rec ? this.sessions.get(rec.sessionId)?.tracker.runArgsOf(runId) : undefined;
  }

  /** A session agent (standalone or nested) by id. */
  getSessionAgent(sessionId: string, agentId: string): StandaloneAgentView | undefined {
    this.getSnapshot();
    return this.snap?.agentById.get(`${sessionId}/${agentId}`);
  }

  getTask(sessionId: string, taskId: string): BackgroundTaskView | undefined {
    this.getSnapshot();
    return this.snap?.taskById.get(`${sessionId}/${taskId}`);
  }

  /** Full detail of one agent; null when the reference does not resolve. */
  getAgentDetail(ref: AgentRef): AgentDetail | null {
    if (ref.scope === 'session') return this.sessionAgentDetail(ref.sessionId, ref.agentId);
    const runId = ref.runId;
    const key = ref.agentKey;
    const rec = this.runs.get(runId);
    const c = rec?.calls.get(key);
    const run = rec && c ? this.getRun(runId) : undefined;
    const s = run?.agents.find((x) => x.key === key) ?? run?.superseded?.find((x) => x.key === key);
    if (!rec || !c || !s) return null;
    const { children: _children, ...summary } = s;
    // The latest attempt: its prompt, activity and files (the cost covers every attempt).
    const latest = lastOf(c.attempts);
    const a = latest?.agentId ? rec.agents.get(latest.agentId) : undefined;
    return {
      ...summary,
      ref: { scope: 'run', runId, agentKey: key },
      transcriptPath: a?.file,
      prompt: a?.acc.prompt ?? [],
      activity: a?.acc.activity.map((x) => ({ ...x })) ?? [],
      activityTotal: a?.acc.activityTotal ?? 0,
      files: a?.acc.getFiles() ?? [],
      images: a?.acc.getImages() ?? [],
      result: latest?.hasResult ? latest.result : undefined,
    };
  }

  private sessionAgentDetail(sessionId: string, agentId: string): AgentDetail | null {
    const a = this.sessions.get(sessionId)?.agents.get(agentId);
    const v = a && this.getSessionAgent(sessionId, agentId);
    if (!a || !v) return null;
    const { children: _children, project: _project, builtInType: _b, fork: _f, taskStatus: _t, parentAgentId: _p, spawnDepth: _d, ...summary } = v;
    return {
      ...summary,
      ref: { scope: 'session', sessionId, agentId },
      transcriptPath: a.file,
      prompt: a.acc.prompt,
      activity: a.acc.activity.map((x) => ({ ...x })),
      activityTotal: a.acc.activityTotal,
      files: a.acc.getFiles(),
      images: a.acc.getImages(),
      // An Agent-tool agent's result is its final message.
      result: v.status === 'done' && a.acc.lastText ? a.acc.lastText : undefined,
      ...(v.parentAgentId ? { parentAgentId: v.parentAgentId } : {}),
    };
  }

  /**
   * The agent types Claude Code offered in the most recent tracked session that recorded a
   * listing (of `project` when given, a project slug). Undefined when there is none.
   */
  agentListing(project?: string): { sessionId: string; listing: AgentListing } | undefined {
    let best: SessionRecord | undefined;
    const at = (s: SessionRecord) => s.listing?.at ?? s.lastAt ?? s.fileMtime;
    for (const s of this.sessions.values()) {
      if (!s.listing || (project !== undefined && s.project !== project)) continue;
      if (!best || at(s) > at(best)) best = s;
    }
    return best?.listing ? { sessionId: best.sessionId, listing: best.listing } : undefined;
  }

  /**
   * The skills Claude Code offered in the most recent tracked session that recorded a listing
   * (of `project` when given, a project slug). Undefined when there is none.
   */
  skillListing(project?: string): { sessionId: string; listing: SkillListing } | undefined {
    let best: SessionRecord | undefined;
    const at = (s: SessionRecord) => s.skillListing?.at ?? s.lastAt ?? s.fileMtime;
    for (const s of this.sessions.values()) {
      if (!s.skillListing || (project !== undefined && s.project !== project)) continue;
      if (!best || at(s) > at(best)) best = s;
    }
    return best?.skillListing ? { sessionId: best.sessionId, listing: best.skillListing } : undefined;
  }

  /** Transcript file of a resolved agent reference. */
  transcriptFor(ref: AgentRef): string | undefined {
    if (ref.scope === 'run') return this.paths(ref.runId)?.transcript(ref.agentKey);
    return this.sessions.get(ref.sessionId)?.agents.get(ref.agentId)?.file;
  }

  /**
   * The output file of a background task, validated (see checkTaskOutputPath); undefined when
   * the ids do not resolve or the path is not a plain `<sessionId>/tasks/<taskId>.output` file.
   */
  taskOutputPath(sessionId: string, taskId: string): string | undefined {
    if (!SESSION_ID_RE.test(sessionId) || !TASK_ID_RE.test(taskId)) return undefined;
    const t = this.sessions.get(sessionId)?.tracker.tasks.get(taskId);
    return t ? checkTaskOutputPath(t.outputPath, sessionId, taskId) : undefined;
  }

  // ------------------------------------------------------------ pause (saved progress)

  /**
   * The calls of a run whose latest attempt started and has no result or failure line (journal
   * semantics; a "started" line repeated for the same agent id is one attempt): what a Pause saves.
   */
  interruptedCalls(runId: string): InterruptedCall[] {
    const rec = this.runs.get(runId);
    if (!rec) return [];
    const out: InterruptedCall[] = [];
    for (const c of rec.calls.values()) {
      const latest = lastOf(c.attempts);
      if (!latest || latest.status !== 'started' || !latest.agentId) continue;
      const a = rec.agents.get(latest.agentId);
      out.push({ key: c.key, label: c.label || a?.meta?.description || latest.agentId, phase: c.phase || a?.meta?.workflowPhase || '', agentId: latest.agentId });
    }
    return out;
  }

  /** What one attempt of a run's call did (its transcript and meta), for a pause record. Undefined when it is not tracked. */
  attemptDetail(runId: string, agentId: string): AttemptDetail | undefined {
    const rec = this.runs.get(runId);
    const a = rec?.agents.get(agentId);
    if (!rec || !a) return undefined;
    const acc = a.acc;
    const wt = typeof a.meta?.worktreePath === 'string' && path.isAbsolute(a.meta.worktreePath) ? a.meta.worktreePath : undefined;
    const pending = acc.pendingTools()[0];
    const pendingItem = pending ? acc.activity.find((x) => x.id === pending.id) : undefined;
    return {
      agentId,
      transcript: a.file,
      cwd: acc.cwd,
      worktreePath: wt,
      isolated: a.meta?.spawnedWithWorktree === true || !!wt,
      files: acc.getFiles().map((f) => f.path),
      steps: [...acc.steps],
      interrupted: pending ? acc.steps.slice().reverse().find((st) => st.tool === pending.tool) ?? { tool: pending.tool, target: pendingItem?.title } : undefined,
      todos: acc.todos,
      lastText: acc.lastText ? clipText(acc.lastText, 4000) : undefined,
      toolCalls: acc.toolCalls,
      cost: acc.costEstimate.usd,
      task: promptTask(acc.prompt),
    };
  }

  /** The call's latest attempt returned a result (not a failure). */
  callFinished(runId: string, key: string): boolean {
    const latest = lastOf(this.runs.get(runId)?.calls.get(key)?.attempts ?? []);
    return !!latest && latest.hasResult && latest.result !== null;
  }

  /** How many journal entries of the run were read: a pause records it (see launchedSince). Undefined when the run is not tracked. */
  journalPosition(runId: string): number | undefined {
    return this.runs.get(runId)?.journalState.seq;
  }

  /**
   * A "launched" or "started" journal entry was read at or after `position` (journalPosition when a
   * pause was saved): the run was launched again since. A resume names each agent it continues
   * again; other lines written after a stop (results, failures) do not count.
   */
  launchedSince(runId: string, position: number): boolean {
    const rec = this.runs.get(runId);
    return !!rec && rec.lastLaunchSeq >= position;
  }

  /** Every file a run's agents edited (every attempt of every call), absolute, with the labels of the calls that edited it. */
  runFileEditors(runId: string): Map<string, string[]> {
    const out = new Map<string, string[]>();
    const rec = this.runs.get(runId);
    if (!rec) return out;
    for (const c of rec.calls.values()) {
      const label = c.label || c.key.slice(0, 12);
      for (const at of c.attempts) {
        const acc = at.agentId ? rec.agents.get(at.agentId)?.acc : undefined;
        for (const f of acc?.getFiles() ?? []) {
          const list = out.get(f.path) ?? [];
          if (!list.includes(label)) list.push(label);
          out.set(f.path, list);
        }
      }
    }
    return out;
  }

  /** Paths for host commands. */
  paths(runId: string) {
    const r = this.runs.get(runId);
    if (!r) return undefined;
    return {
      runDir: r.runDir,
      journal: journalPath(r.runDir),
      final: r.finalPath,
      script: r.scriptPath,
      sessionDir: r.sessionDir,
      transcript: (key: string) => {
        const id = lastOf(r.calls.get(key)?.attempts ?? [])?.agentId;
        return id ? agentTranscript(r.runDir, id) : undefined;
      },
    };
  }
}
