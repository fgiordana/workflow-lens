// Discovers workflow runs under ~/.claude/projects/<slug>/<session>/ and keeps an
// incrementally updated model of each run. No VS Code dependency (unit-testable).
//
// Layout (internal to Claude Code, may change between versions):
//   <session>/workflows/scripts/<name>-<runId>.js        workflow script (meta literal)
//   <session>/workflows/<runId>.json                     final state, written when a run ends/stops
//   <session>/subagents/workflows/<runId>/journal.jsonl  live: launched / started / result
//   <session>/subagents/workflows/<runId>/agent-<id>.jsonl (+ .meta.json)  live transcripts
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { AgentDetail, AgentRef, AgentStatus, AgentSummary, PhaseView, RunStatus, RunView } from '../shared/protocol';
import { addTokens, emptyTokens } from '../shared/protocol';
import { DEFAULT_PRICES, emptyCost, sumCosts, type PriceTable } from '../shared/pricing';
import { AgentAccumulator } from './agent';
import { JsonlTail } from './jsonl';

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export const RUN_ID_RE = /^wf_[a-z0-9-]{6,}$/;
/** Journal keys ("v2:<hash>", or an agent id) are only used as map keys; bound them anyway. */
const AGENT_KEY_RE = /^[^\u0000-\u001f]{1,256}$/;

/** Validates an untrusted (webview) agent reference. The caller must still resolve it in the store. */
export function parseAgentRef(x: unknown): AgentRef | undefined {
  if (!x || typeof x !== 'object') return undefined;
  const o = x as Record<string, unknown>;
  if (o.scope === 'run' && typeof o.runId === 'string' && RUN_ID_RE.test(o.runId) && typeof o.agentKey === 'string' && AGENT_KEY_RE.test(o.agentKey)) {
    return { scope: 'run', runId: o.runId, agentKey: o.agentKey };
  }
  return undefined;
}

/** Claude Code's project folder name: absolute path with non-alphanumerics replaced by '-'. */
export const projectSlug = (workspacePath: string) => workspacePath.replace(/[^a-zA-Z0-9]/g, '-');
export const defaultProjectsDir = () => path.join(os.homedir(), '.claude', 'projects');

export interface StoreOptions {
  projectsDir: string;
  /** Project slugs to include; null = all projects. */
  projects: string[] | null;
  workspaceRoot?: string;
  stallMinutes?: number;
  historyDays?: number;
  /** Price table for cost estimates (default: DEFAULT_PRICES). */
  pricing?: PriceTable;
  now?: () => number;
}

/** Everything the views need, computed once per refresh generation. */
export interface StoreSnapshot {
  runs: RunView[];
  generation: number;
}

/** A cached snapshot is also recomputed after this long, because statuses depend on the clock (stalled). */
const SNAPSHOT_TTL_MS = 5000;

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
}

export class WorkflowStore extends EventEmitter {
  private runs = new Map<string, RunRecord>();
  private watchers: fs.FSWatcher[] = [];
  private timer?: NodeJS.Timeout;
  private debounce?: NodeJS.Timeout;
  private now: () => number;
  private generation = 0;
  private snap?: SnapshotCache;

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
      this.generation++;
      this.emit('change');
      return true;
    }
    const running = !!this.timer;
    this.runs.clear();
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

  private kick(delay = 250) {
    if (this.debounce) clearTimeout(this.debounce);
    this.debounce = setTimeout(() => {
      if (this.refresh()) this.emit('change');
    }, delay);
  }

  /** Refreshes now (the Refresh command); emits 'change' when anything changed. */
  refreshNow(): boolean {
    const changed = this.refresh();
    if (changed) this.emit('change');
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
    for (const projectDir of this.projectDirs()) {
      const project = path.basename(projectDir);
      for (const sessionId of listDir(projectDir)) {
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
    if (changed) this.generation++;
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
    return {
      runId: rec.runId,
      name: rec.meta.name || (typeof rec.final?.workflowName === 'string' ? rec.final.workflowName : '') || rec.runId,
      description: rec.meta.description || (typeof rec.final?.summary === 'string' ? rec.final.summary : undefined),
      project: rec.project,
      sessionId: rec.sessionId,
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

  /**
   * The current views, cached per refresh generation (the tree, status bar, badge, dashboard
   * and ticker all read it). Treat the result as immutable.
   */
  getSnapshot(): StoreSnapshot {
    const now = this.now();
    if (this.snap && this.snap.value.generation === this.generation && now - this.snap.at < SNAPSHOT_TTL_MS && now >= this.snap.at) return this.snap.value;
    const order: Record<RunStatus, number> = { running: 0, stalled: 1, failed: 2, stopped: 3, completed: 4, unknown: 5 };
    const runs = [...this.runs.values()]
      .map((r) => this.view(r))
      .sort((a, b) => order[a.status] - order[b.status] || (b.lastActivity ?? 0) - (a.lastActivity ?? 0));
    const value: StoreSnapshot = { runs, generation: this.generation };
    this.snap = { value, at: now, byId: new Map(runs.map((r) => [r.runId, r])) };
    return value;
  }

  getRuns(): RunView[] {
    return this.getSnapshot().runs;
  }

  getRun(runId: string): RunView | undefined {
    this.getSnapshot();
    return this.snap?.byId.get(runId);
  }

  /** Full detail of one agent; null when the reference does not resolve. */
  getAgentDetail(ref: AgentRef): AgentDetail | null {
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

  /** Transcript file of a resolved agent reference. */
  transcriptFor(ref: AgentRef): string | undefined {
    return this.paths(ref.runId)?.transcript(ref.agentKey);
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
