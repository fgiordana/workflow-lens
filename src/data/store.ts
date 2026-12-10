// Discovers workflow runs under ~/.claude/projects/<slug>/<session>/ and keeps an
// incrementally updated model of each run. No VS Code dependency (unit-testable).
//
// Layout (internal to Claude Code, may change between versions):
//   <session>/workflows/scripts/<name>-<runId>.js        workflow script (meta literal)
//   <session>/workflows/<runId>.json                     final state, written when a run ends/stops
//   <session>/subagents/workflows/<runId>/journal.jsonl  live: launched / started / result
//   <session>/subagents/workflows/<runId>/agent-<id>.jsonl (+ .meta.json)  live transcripts
// and, per session (see session.ts), the main transcript <session>.jsonl (main-thread cost,
// background tasks) and the Agent-tool agents in <session>/subagents/agent-<id>.jsonl.
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type {
  AgentDetail,
  AgentRef,
  AgentStatus,
  AgentSummary,
  BackgroundTaskView,
  PhaseView,
  RunStatus,
  RunView,
  SessionView,
  StandaloneAgentView,
  TaskStatus,
} from '../shared/protocol';
import { addTokens, emptyTokens } from '../shared/protocol';
import { DEFAULT_PRICES, emptyCost, sumCosts, type PriceTable } from '../shared/pricing';
import { AgentAccumulator } from './agent';
import type { AgentListing } from './definitions';
import { JsonlTail } from './jsonl';
import { liveSessions, type LiveSession } from './live';
import { SessionRecord, type SessionAgent } from './session';
import { TASK_ID_RE, checkTaskOutputPath, taskView } from './tasks';

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export const RUN_ID_RE = /^wf_[a-z0-9-]{6,}$/;
export const SESSION_ID_RE = /^[0-9a-f-]{36}$/;
export const AGENT_ID_RE = /^[a-z0-9]{6,40}$/;
export { TASK_ID_RE };
const WORKFLOW_TASK_RE = /^w[a-z0-9]{6,20}$/;
/** Journal keys ("v2:<hash>", or an agent id) are only used as map keys; bound them anyway. */
const AGENT_KEY_RE = /^[^\u0000-\u001f]{1,256}$/;

/** Validates an untrusted (webview) agent reference. The caller must still resolve it in the store. */
export function parseAgentRef(x: unknown): AgentRef | undefined {
  if (!x || typeof x !== 'object') return undefined;
  const o = x as Record<string, unknown>;
  if (o.scope === 'run' && typeof o.runId === 'string' && RUN_ID_RE.test(o.runId) && typeof o.agentKey === 'string' && AGENT_KEY_RE.test(o.agentKey)) {
    return { scope: 'run', runId: o.runId, agentKey: o.agentKey };
  }
  if (o.scope === 'session' && typeof o.sessionId === 'string' && SESSION_ID_RE.test(o.sessionId) && typeof o.agentId === 'string' && AGENT_ID_RE.test(o.agentId)) {
    return { scope: 'session', sessionId: o.sessionId, agentId: o.agentId };
  }
  return undefined;
}

/** Claude Code's project folder name: absolute path with non-alphanumerics replaced by '-'. */
export const projectSlug = (workspacePath: string) => workspacePath.replace(/[^a-zA-Z0-9]/g, '-');
/** Claude Code's config folder: $CLAUDE_CONFIG_DIR when set (absolute), else ~/.claude. */
export const defaultConfigDir = (env: NodeJS.ProcessEnv = process.env) => {
  const d = env.CLAUDE_CONFIG_DIR?.trim();
  return d && path.isAbsolute(d) ? path.normalize(d) : path.join(os.homedir(), '.claude');
};
export const defaultProjectsDir = (env: NodeJS.ProcessEnv = process.env) => path.join(defaultConfigDir(env), 'projects');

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
  /** Bytes of transcripts read per refresh; the rest is read on the following ticks. Default 16 MB. */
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
const DEFAULT_BUDGET = 16 * 1024 * 1024;
/** Delay between the ticks that read a large transcript progressively. */
const LOADING_TICK_MS = 30;

const ENDED: ReadonlySet<AgentStatus> = new Set(['done', 'cached', 'failed', 'stopped']);
const flattenAgents = <T extends AgentSummary>(list: T[]): T[] => list.flatMap((a) => [a, ...flattenAgents((a.children ?? []) as T[])]);

export interface ScriptMeta {
  name?: string;
  description?: string;
  phases: PhaseView[];
}

interface CallState {
  key: string;
  label: string;
  phase: string;
  agentId: string;
  status: string; // 'started' | 'result' | other raw journal types
  startedLaunch: number;
  resultLaunch: number;
  result?: unknown;
  hasResult: boolean;
  error?: string;
}

interface AgentRecord {
  tail: JsonlTail;
  acc: AgentAccumulator;
  file: string;
  mtime: number;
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
  journal: JsonlTail;
  journalMtime: number;
  journalBirth?: number;
  launches: number;
  calls: Map<string, CallState>;
  agents: Map<string, AgentRecord>;
  final?: Json;
  finalPath: string;
  finalMtime: number;
}

interface SessionCandidate {
  id: string;
  project: string;
  file: string;
  mtime: number;
}

/** Extracts name/description/phases from `export const meta = {...}` without evaluating code. */
export function parseScriptMeta(src: string): ScriptMeta {
  const out: ScriptMeta = { phases: [] };
  const start = src.indexOf('export const meta');
  if (start < 0) return out;
  // Find the end of the literal by brace matching (string-aware).
  const open = src.indexOf('{', start);
  if (open < 0) return out;
  let depth = 0;
  let end = -1;
  let quote: string | null = null;
  for (let i = open; i < src.length; i++) {
    const ch = src[i];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') quote = ch;
    else if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) {
      end = i;
      break;
    }
  }
  const lit = end > 0 ? src.slice(open, end + 1) : src.slice(open, open + 4000);
  const str = (re: RegExp) => {
    const m = lit.match(re);
    return m ? m[2].replace(/\\(['"`\\])/g, '$1') : undefined;
  };
  out.name = str(/\bname\s*:\s*(['"`])((?:\\.|(?!\1).)*)\1/);
  out.description = str(/\bdescription\s*:\s*(['"`])((?:\\.|(?!\1).)*)\1/);
  const phasesAt = lit.search(/\bphases\s*:\s*\[/);
  if (phasesAt >= 0) {
    const re = /\{\s*title\s*:\s*(['"`])((?:\\.|(?!\1).)*)\1(?:\s*,\s*detail\s*:\s*(['"`])((?:\\.|(?!\3).)*)\3)?/g;
    const seg = lit.slice(phasesAt);
    let m: RegExpExecArray | null;
    let i = 1;
    while ((m = re.exec(seg))) out.phases.push({ index: i++, title: m[2], detail: m[4] });
  }
  return out;
}

const statMtime = (p: string) => {
  try {
    return fs.statSync(p).mtimeMs;
  } catch {
    return 0;
  }
};
const readJson = (p: string): Json => {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return undefined;
  }
};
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
  /** The last refresh read transcript bytes (the progressive-loading ticks continue only while it does). */
  private readProgress = false;

  constructor(private opts: StoreOptions) {
    super();
    this.now = opts.now ?? Date.now;
  }

  private get prices(): PriceTable {
    return this.opts.pricing ?? DEFAULT_PRICES;
  }

  /**
   * Applies new options. A pricing-only change re-prices the loaded transcripts in place;
   * anything else reloads from disk. Emits 'change' and returns true when the views changed.
   */
  setOptions(opts: Partial<StoreOptions>): boolean {
    const prev = this.opts;
    const next = { ...prev, ...opts };
    const key = (o: StoreOptions) => JSON.stringify({ ...o, pricing: undefined, now: undefined });
    this.opts = next;
    if (key(prev) === key(next)) {
      if (JSON.stringify(prev.pricing ?? null) === JSON.stringify(next.pricing ?? null)) return false;
      for (const rec of this.runs.values()) for (const a of rec.agents.values()) a.acc.reprice(this.prices);
      for (const s of this.sessions.values()) s.reprice(this.prices);
      this.generation++;
      this.emit('change');
      return true;
    }
    const running = !!this.timer;
    this.runs.clear();
    this.sessions.clear();
    this.live = undefined;
    this.generation++;
    this.stop();
    if (running) this.start();
    else this.refresh();
    this.emit('change');
    return true;
  }

  /** Begin watching. Emits 'change' (debounced) when anything changes. */
  start(pollMs = 3000) {
    this.refresh();
    if (this.pendingBytes && this.readProgress) this.kick(LOADING_TICK_MS);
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

  /** True while large transcripts are still being read progressively (totals are partial). */
  get loading(): boolean {
    return this.pendingBytes;
  }

  /**
   * Schedules a refresh. A refresh that is already scheduled is kept (throttle, not debounce),
   * so a stream of file events cannot postpone it indefinitely.
   */
  private kick(delay = 250) {
    if (this.debounce) return;
    this.debounce = setTimeout(() => {
      this.debounce = undefined;
      if (this.refresh()) this.emit('change');
      // Big transcripts are read in quick ticks, but only while they advance: a file that
      // cannot be read further waits for the regular poll.
      if (this.pendingBytes && this.readProgress) this.kick(LOADING_TICK_MS);
    }, delay);
  }

  /** Refreshes now (the Refresh command); emits 'change' when anything changed. */
  refreshNow(): boolean {
    const changed = this.refresh();
    if (changed) this.emit('change');
    if (this.pendingBytes && this.readProgress && this.timer) this.kick(LOADING_TICK_MS);
    return changed;
  }

  private projectDirs(): string[] {
    const base = this.opts.projectsDir;
    const names = this.opts.projects ?? listDir(base);
    return names.map((n) => path.join(base, n)).filter((d) => fs.existsSync(d));
  }

  /** Incremental refresh. Returns true when anything changed. */
  refresh(): boolean {
    let changed = false;
    const cutoff = this.now() - (this.opts.historyDays ?? 7) * 86400e3;
    const seen = new Set<string>();
    const sessions: SessionCandidate[] = [];
    for (const projectDir of this.projectDirs()) {
      const project = path.basename(projectDir);
      for (const sessionId of listDir(projectDir)) {
        if (sessionId.endsWith('.jsonl')) {
          const id = sessionId.slice(0, -'.jsonl'.length);
          const file = path.join(projectDir, sessionId);
          const mtime = SESSION_ID_RE.test(id) ? statMtime(file) : 0;
          if (mtime && (mtime >= cutoff || this.sessions.has(id))) sessions.push({ id, project, file, mtime });
          continue;
        }
        const sessionDir = path.join(projectDir, sessionId);
        const wfDir = path.join(sessionDir, 'subagents', 'workflows');
        const finalsDir = path.join(sessionDir, 'workflows');
        const ids = new Set([
          ...listDir(wfDir).filter((n) => RUN_ID_RE.test(n)),
          ...listDir(finalsDir).filter((n) => n.endsWith('.json')).map((n) => n.slice(0, -5)).filter((n) => RUN_ID_RE.test(n)),
        ]);
        for (const runId of ids) {
          const runDir = path.join(wfDir, runId);
          const newest = Math.max(statMtime(runDir), statMtime(path.join(runDir, 'journal.jsonl')), statMtime(path.join(finalsDir, `${runId}.json`)));
          if (newest && newest < cutoff && !this.runs.has(runId)) continue;
          seen.add(runId);
          let rec = this.runs.get(runId);
          if (!rec) {
            rec = this.createRecord(runId, project, sessionId, sessionDir, runDir);
            this.runs.set(runId, rec);
            changed = true;
          }
          if (this.updateRecord(rec)) changed = true;
        }
      }
    }
    for (const id of [...this.runs.keys()]) {
      if (!seen.has(id)) {
        this.runs.delete(id);
        changed = true;
      }
    }
    if (this.refreshLive()) changed = true;
    if (this.refreshSessions(sessions)) changed = true;
    if (changed) this.generation++;
    return changed;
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

  /** Tracks the most recent sessions (live ones first) and reads them within the byte budget. */
  private refreshSessions(cands: SessionCandidate[]): boolean {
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
    const initial = Math.max(1024, this.opts.readBudgetBytes ?? DEFAULT_BUDGET);
    const budget = { left: initial };
    for (const c of keep) {
      let s = this.sessions.get(c.id);
      if (!s) {
        s = new SessionRecord(c.id, c.project, c.file, this.opts.workspaceRoot, this.prices);
        this.sessions.set(c.id, s);
        changed = true;
      }
      if (s.update(budget)) changed = true;
    }
    this.pendingBytes = [...this.sessions.values()].some((s) => s.loading);
    this.readProgress = budget.left < initial;
    return changed;
  }

  private createRecord(runId: string, project: string, sessionId: string, sessionDir: string, runDir: string): RunRecord {
    return {
      runId,
      project,
      sessionId,
      sessionDir,
      runDir,
      scriptMtime: 0,
      meta: { phases: [] },
      journal: new JsonlTail(path.join(runDir, 'journal.jsonl')),
      journalMtime: 0,
      launches: 0,
      calls: new Map(),
      agents: new Map(),
      finalPath: path.join(sessionDir, 'workflows', `${runId}.json`),
      finalMtime: 0,
    };
  }

  private updateRecord(rec: RunRecord): boolean {
    let changed = false;
    // Script (name/description/phases)
    if (!rec.scriptPath) {
      const scriptsDir = path.join(rec.sessionDir, 'workflows', 'scripts');
      const f = listDir(scriptsDir).find((n) => n.endsWith(`-${rec.runId}.js`) || n === `${rec.runId}.js`);
      if (f) rec.scriptPath = path.join(scriptsDir, f);
    }
    if (rec.scriptPath) {
      const m = statMtime(rec.scriptPath);
      if (m && m !== rec.scriptMtime) {
        rec.scriptMtime = m;
        try {
          rec.meta = parseScriptMeta(fs.readFileSync(rec.scriptPath, 'utf8'));
        } catch {
          /* keep previous */
        }
        changed = true;
      }
    }
    // Final state
    const fm = statMtime(rec.finalPath);
    if (fm !== rec.finalMtime) {
      rec.finalMtime = fm;
      rec.final = fm ? readJson(rec.finalPath) : undefined;
      changed = true;
    }
    // Journal
    const jpath = path.join(rec.runDir, 'journal.jsonl');
    const jm = statMtime(jpath);
    if (jm !== rec.journalMtime) {
      rec.journalMtime = jm;
      if (rec.journalBirth === undefined) {
        try {
          const st = fs.statSync(jpath);
          rec.journalBirth = st.birthtimeMs || st.ctimeMs;
        } catch {
          /* ignore */
        }
      }
      for (const e of rec.journal.readNew().entries as Json[]) this.applyJournal(rec, e);
      changed = true;
    }
    // Agent transcripts
    for (const call of rec.calls.values()) {
      if (!call.agentId) continue;
      let a = rec.agents.get(call.agentId);
      const file = path.join(rec.runDir, `agent-${call.agentId}.jsonl`);
      if (!a) {
        a = { tail: new JsonlTail(file), acc: new AgentAccumulator(this.opts.workspaceRoot, this.prices), file, mtime: 0, meta: readJson(path.join(rec.runDir, `agent-${call.agentId}.meta.json`)) };
        rec.agents.set(call.agentId, a);
      }
      const m = statMtime(file);
      if (m !== a.mtime) {
        a.mtime = m;
        for (const e of a.tail.readNew().entries) a.acc.ingest(e);
        if (!a.meta) a.meta = readJson(path.join(rec.runDir, `agent-${call.agentId}.meta.json`));
        changed = true;
      }
    }
    return changed;
  }

  private applyJournal(rec: RunRecord, e: Json) {
    if (!e || typeof e !== 'object') return;
    if (e.type === 'launched') {
      rec.launches++;
      return;
    }
    const key = typeof e.key === 'string' ? e.key : typeof e.agentId === 'string' ? e.agentId : undefined;
    if (!key) return;
    let c = rec.calls.get(key);
    if (!c) {
      c = { key, label: '', phase: '', agentId: '', status: '', startedLaunch: 0, resultLaunch: 0, hasResult: false };
      rec.calls.set(key, c);
    }
    if (typeof e.label === 'string') c.label = e.label;
    if (typeof e.phase === 'string') c.phase = e.phase;
    if (typeof e.agentId === 'string' && e.type === 'started') c.agentId = e.agentId;
    else if (typeof e.agentId === 'string' && !c.agentId) c.agentId = e.agentId;
    if (e.type === 'started') {
      c.status = 'started';
      c.startedLaunch = Math.max(1, rec.launches);
      c.hasResult = false;
      c.result = undefined;
    } else if (e.type === 'result') {
      c.status = 'result';
      c.resultLaunch = Math.max(1, rec.launches);
      c.result = e.result;
      c.hasResult = true;
    } else if (typeof e.type === 'string') {
      c.status = e.type;
      c.error = typeof e.error === 'string' ? e.error : typeof e.message === 'string' ? e.message : undefined;
    }
  }

  // ------------------------------------------------------------ views

  private finalAt(rec: RunRecord): number | undefined {
    if (!rec.final) return undefined;
    const t = typeof rec.final.timestamp === 'string' ? Date.parse(rec.final.timestamp) : NaN;
    return isFinite(t) ? t : rec.finalMtime || undefined;
  }

  private lastActivity(rec: RunRecord): number | undefined {
    let t = Math.max(rec.journalMtime || 0, rec.finalMtime || 0);
    for (const a of rec.agents.values()) t = Math.max(t, a.acc.lastAt ?? 0, a.mtime || 0);
    return t || undefined;
  }

  /** True when Claude Code's final state file describes the current launch. */
  private isFinal(rec: RunRecord): boolean {
    const fa = this.finalAt(rec);
    if (!fa) return false;
    // A relaunch appends to the journal after the final file was written.
    if (rec.journalMtime && rec.journalMtime > fa + 2000) return false;
    for (const a of rec.agents.values()) if ((a.acc.lastAt ?? 0) > fa + 2000) return false;
    return true;
  }

  /**
   * Start time of the current launch, or undefined for a run launched once. A resume does not
   * always append a "launched" journal line, so this is derived from timestamps: the final
   * file's startTime when it describes the current launch; otherwise the first agent that
   * started after the previous launch's final file was written.
   */
  private launchStart(rec: RunRecord): number | undefined {
    const fa = this.finalAt(rec);
    if (!fa) return undefined;
    if (this.isFinal(rec)) return typeof rec.final?.startTime === 'number' ? rec.final.startTime : undefined;
    const later = [...rec.agents.values()].map((a) => a.acc.firstAt ?? 0).filter((t) => t > fa - 1000);
    return later.length ? Math.min(...later) : fa;
  }

  private fromEarlierLaunch(rec: RunRecord, c: CallState, launchStart: number | undefined): boolean {
    if (!launchStart || !c.agentId) return false;
    const first = rec.agents.get(c.agentId)?.acc.firstAt;
    return !!first && first < launchStart - 1000;
  }

  private runStatus(rec: RunRecord): RunStatus {
    if (this.isFinal(rec)) {
      const s = String(rec.final?.status ?? '').toLowerCase();
      if (/complete|success|done|finish/.test(s)) return rec.final?.error ? 'failed' : 'completed';
      if (/kill|stop|abort|cancel/.test(s)) return 'stopped';
      if (/fail|error/.test(s)) return 'failed';
      return rec.final?.error ? 'failed' : 'unknown';
    }
    const last = this.lastActivity(rec) ?? 0;
    const idle = this.now() - last;
    if (idle > 6 * 3600e3) return 'unknown';
    if (idle > (this.opts.stallMinutes ?? 10) * 60e3) return 'stalled';
    return 'running';
  }

  private agentStatus(rec: RunRecord, c: CallState, runStatus: RunStatus, launchStart?: number): AgentStatus {
    const earlier = this.fromEarlierLaunch(rec, c, launchStart);
    if (c.status === 'result') {
      if (c.result === null) return 'failed';
      return earlier ? 'cached' : 'done';
    }
    if (c.status === 'started') {
      if (earlier) return 'stopped';
      if (runStatus === 'stopped' || runStatus === 'failed' || runStatus === 'completed' || runStatus === 'unknown') return 'stopped';
      return 'running';
    }
    if (/error|fail/.test(c.status)) return 'failed';
    if (/skip|cancel|kill|abort/.test(c.status)) return 'stopped';
    return 'queued';
  }

  private summary(rec: RunRecord, c: CallState, runStatus: RunStatus, launchStart?: number): AgentSummary {
    const a = c.agentId ? rec.agents.get(c.agentId) : undefined;
    const acc = a?.acc;
    const status = this.agentStatus(rec, c, runStatus, launchStart);
    const progress = Array.isArray(rec.final?.workflowProgress)
      ? rec.final.workflowProgress.find((p: Json) => p?.type === 'workflow_agent' && p.agentId === c.agentId)
      : undefined;
    const startedAt = acc?.firstAt ?? (typeof progress?.startedAt === 'number' ? progress.startedAt : undefined);
    const ended = status === 'done' || status === 'cached' || status === 'failed' || status === 'stopped';
    return {
      key: c.key,
      agentId: c.agentId,
      label: c.label || a?.meta?.description || c.agentId || c.key.slice(0, 12),
      phase: c.phase || a?.meta?.workflowPhase || '',
      status,
      model: acc?.model ?? a?.meta?.model ?? progress?.model,
      startedAt,
      endedAt: ended ? acc?.lastAt : undefined,
      lastActivity: acc?.lastAt,
      toolCalls: acc?.toolCalls ?? 0,
      tokens: acc?.tokens ?? emptyTokens(),
      cost: acc?.costEstimate ?? emptyCost(),
      lastAction: acc?.lastAction ?? (progress?.lastToolName ? `${progress.lastToolName}` : undefined),
      cached: status === 'cached',
    };
  }

  private view(rec: RunRecord): RunView {
    const status = this.runStatus(rec);
    const launchStart = this.launchStart(rec);
    const agents = [...rec.calls.values()].map((c) => this.summary(rec, c, status, launchStart));
    const final = this.isFinal(rec) ? rec.final : undefined;
    // Phases: final file > script meta > discovered from agents
    const phases: PhaseView[] = [];
    const src: Json[] = Array.isArray(rec.final?.phases) && rec.final.phases.length ? rec.final.phases : rec.meta.phases;
    src.forEach((p: Json, i: number) => {
      if (p && typeof p.title === 'string') phases.push({ index: i + 1, title: p.title, detail: typeof p.detail === 'string' ? p.detail : undefined });
    });
    for (const a of agents) {
      if (a.phase && !phases.some((p) => p.title === a.phase)) phases.push({ index: phases.length + 1, title: a.phase });
    }
    let tokens = emptyTokens();
    let toolCalls = 0;
    for (const a of agents) {
      tokens = addTokens(tokens, a.tokens);
      toolCalls += a.toolCalls;
    }
    // A resumed run is timed from its relaunch, not from the first launch (cached agents ran
    // earlier and are shown separately).
    const allStarts = agents.map((a) => a.startedAt).filter((x): x is number => !!x);
    const startedAt =
      launchStart ??
      (final && typeof final.startTime === 'number' ? final.startTime : allStarts.length ? Math.min(...allStarts) : rec.journalBirth);
    const launches = Math.max(rec.launches, agents.some((a) => a.cached || a.status === 'stopped') && launchStart ? 2 : 1);
    const taskId = this.sessions.get(rec.sessionId)?.tracker.workflowTaskOf(rec.runId);
    return {
      runId: rec.runId,
      name: rec.meta.name || (typeof rec.final?.workflowName === 'string' ? rec.final.workflowName : '') || rec.runId,
      description: rec.meta.description || (typeof rec.final?.summary === 'string' ? rec.final.summary : undefined),
      project: rec.project,
      sessionId: rec.sessionId,
      taskId: taskId && WORKFLOW_TASK_RE.test(taskId) ? taskId : undefined,
      scriptPath: rec.scriptPath ?? (typeof rec.final?.scriptPath === 'string' ? rec.final.scriptPath : undefined),
      runDir: rec.runDir,
      status,
      finalStatus: typeof rec.final?.status === 'string' ? rec.final.status : undefined,
      startedAt,
      endedAt: final ? this.finalAt(rec) : undefined,
      lastActivity: this.lastActivity(rec),
      launches,
      phases,
      agents,
      logs: Array.isArray(final?.logs) ? final.logs.filter((l: unknown) => typeof l === 'string') : [],
      result: final ? final.result ?? undefined : undefined,
      error: final && typeof final.error === 'string' ? final.error : undefined,
      totals: {
        tokens,
        cost: sumCosts(agents.map((a) => a.cost)),
        toolCalls,
        agentsDone: agents.filter((a) => a.status === 'done' || a.status === 'cached').length,
        agentsTotal: Math.max(agents.length, typeof rec.final?.agentCount === 'number' ? rec.final.agentCount : 0),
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

    // Workflow agents by session, so their nested agents attach to the run (and are not listed twice).
    const runAgents = new Map<string, Map<string, RunRecord>>();
    for (const rec of this.runs.values()) {
      let m = runAgents.get(rec.sessionId);
      if (!m) runAgents.set(rec.sessionId, (m = new Map()));
      for (const c of rec.calls.values()) if (c.agentId) m.set(c.agentId, rec);
    }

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
      .map((r) => this.attachNested(this.view(r), nested.get(r.runId), own, now))
      .sort((a, b) => order[a.status] - order[b.status] || (b.lastActivity ?? 0) - (a.lastActivity ?? 0));

    const tasks: BackgroundTaskView[] = [];
    const sessions: SessionView[] = [];
    for (const s of this.sessions.values()) {
      const live = this.isLive(s.sessionId);
      const mine: BackgroundTaskView[] = [];
      for (const t of s.tracker.tasks.values()) {
        const size = s.outputs.get(t.id)?.size;
        const owner = t.ownerAgentId ? agentById.get(`${s.sessionId}/${t.ownerAgentId}`) : undefined;
        mine.push(taskView(t, { sessionId: s.sessionId, project: s.project, live, now, outputSize: size !== undefined && size >= 0 ? size : undefined, ownerLabel: owner?.label }));
      }
      tasks.push(...mine);
      const sessionRuns = runs.filter((r) => r.sessionId === s.sessionId && r.project === s.project);
      const agents = flattenAgents(topBySession.get(s.sessionId) ?? []);
      const mainCost = s.mainCost.estimate();
      const last = Math.max(s.lastAt ?? 0, s.fileMtime || 0, ...agents.map((a) => a.lastActivity ?? 0), ...mine.map((t) => t.lastActivity ?? 0));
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
      });
    }
    const recent = (a: { status: string; lastActivity?: number; startedAt?: number }, b: typeof a) =>
      Number(b.status === 'running') - Number(a.status === 'running') || (b.lastActivity ?? b.startedAt ?? 0) - (a.lastActivity ?? a.startedAt ?? 0);
    tasks.sort(recent);
    const agents = [...topBySession.values()].flat().sort(recent);
    sessions.sort((a, b) => Number(b.live) - Number(a.live) || (b.lastActivity ?? 0) - (a.lastActivity ?? 0));

    const value: StoreSnapshot = { runs, tasks, agents, sessions, generation: this.generation };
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

  /** Hangs nested agents under their workflow agents; the run's totals include them. */
  private attachNested(run: RunView, nested: Map<string, StandaloneAgentView[]> | undefined, own: Map<StandaloneAgentView, AgentStatus | undefined>, now: number): RunView {
    if (!nested?.size) return run;
    const live = this.isLive(run.sessionId);
    for (const a of run.agents) {
      const kids = nested.get(a.agentId);
      if (!kids?.length) continue;
      a.children = kids;
      for (const k of kids) this.settle(k, own, a.status, live, now);
    }
    const all = flattenAgents(run.agents);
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
    if (!rec || !c) return null;
    const status = this.runStatus(rec);
    const s = this.summary(rec, c, status, this.launchStart(rec));
    const a = c.agentId ? rec.agents.get(c.agentId) : undefined;
    return {
      ...s,
      ref: { scope: 'run', runId, agentKey: key },
      transcriptPath: a?.file,
      prompt: a?.acc.prompt ?? [],
      activity: a?.acc.activity.map((x) => ({ ...x })) ?? [],
      activityTotal: a?.acc.activityTotal ?? 0,
      files: a?.acc.getFiles() ?? [],
      images: a?.acc.getImages() ?? [],
      result: c.hasResult ? c.result : undefined,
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

  /** Paths for host commands. */
  paths(runId: string) {
    const r = this.runs.get(runId);
    if (!r) return undefined;
    return {
      runDir: r.runDir,
      journal: path.join(r.runDir, 'journal.jsonl'),
      final: r.finalPath,
      script: r.scriptPath,
      sessionDir: r.sessionDir,
      transcript: (key: string) => {
        const c = r.calls.get(key);
        return c?.agentId ? path.join(r.runDir, `agent-${c.agentId}.jsonl`) : undefined;
      },
    };
  }
}
