// What every project spent: an incremental index of the token usage in all transcripts under the
// projects folder (main conversations, Agent-tool agents, workflow agents), bucketed by local day,
// model and price modifiers, so the Spend section and the budgets can price any range with the
// current price table without re-reading anything. Independent of the WorkflowStore, which only
// tracks the workspace's recent sessions.
//
// Each file is read once from its start (Claude Code only appends), then only its new bytes; a file
// that shrinks or is replaced is read again. Streamed responses repeat the same message id across
// consecutive records with the same or growing usage: like CostAccumulator, a later record replaces
// the earlier one (a small per-file window of recent ids suffices: repeats are adjacent). No VS
// Code dependency.
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  AGENT_ID_RE,
  PROJECT_SLUG_RE,
  RUN_ID_RE,
  SESSION_ID_RE,
  agentIdOfFile,
  agentMetaPath,
  findRunScript,
  scriptBaseName,
  sessionIdOfTranscript,
} from '../../bridge/claude-layout.mjs';
import { DEFAULT_PRICES, normalizeModelId, type PriceTable } from '../shared/pricing';
import {
  KIND_LABEL,
  anomalyOf,
  bucketKey,
  bucketTokenTotal,
  bucketUsd,
  emptyBucket,
  inPeriod,
  localDay,
  parseBucketKey,
  rangeDays,
  trailingAverage,
  type BucketFlags,
  type BucketTokens,
  type SpendDay,
  type SpendItemRow,
  type SpendKind,
  type SpendRange,
  type SpendRow,
  type SpendView,
} from '../shared/spend';
import { toUsageRecord } from './cost';
import { JsonlTail, UNUSED_LINE_PREFIXES, type ReadBudget } from './jsonl';
import { readSmallJson } from './session';

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

/** Lines worth parsing: responses with usage, conversation titles, compactions, fork starts. */
export const SPEND_PREFILTER = ['"usage"', 'ai-title', 'compact_boundary', 'fork-context-ref'];
/** Ids remembered per file for replacing streamed records (repeats are adjacent). */
const RECENT_IDS = 64;
const DEFAULT_HORIZON_DAYS = 92;
const TOP_N = 10;

interface Recent {
  day: string;
  key: string;
  tokens: BucketTokens;
}

/** One transcript file and what it spent. */
export interface SpendFile {
  path: string;
  project: string;
  sessionId: string;
  kind: SpendKind;
  /** Workflow agents: their run. */
  runId?: string;
  /** Agent transcripts (workflow agents and Agent-tool agents). */
  agentId?: string;
  /** Day -> bucket key -> token sums. */
  days: Map<string, Map<string, BucketTokens>>;
  title?: string;
  cwd?: string;
  firstAt?: number;
  lastAt?: number;
  lastCompactAt?: number;
  /** Agent metadata: started inside a workflow run, its parent agent, its description. */
  inWorkflowRun?: boolean;
  parentAgentId?: string;
  description?: string;
}

interface FileState extends SpendFile {
  tail: JsonlTail;
  ino: number;
  size: number;
  mtime: number;
  doneSize: number;
  doneMtime: number;
  more: boolean;
  recent: Map<string, Recent>;
  anon: number;
  forkCopy?: ForkCopy;
  metaRead: boolean;
}

/**
 * A fork agent's transcript starts with a `fork-context-ref` record, then a copy of the parent's
 * last assistant message (same message id and usage, `parentUuid: null`), which the parent's
 * transcript already counts: true while that copy is expected, then its message id.
 */
export type ForkCopy = true | string;

interface Found {
  project: string;
  sessionId: string;
  kind: SpendKind;
  runId?: string;
  agentId?: string;
  size: number;
  mtime: number;
  ino: number;
}

export interface SpendIndexOptions {
  projectsDir: string;
  /** Files last written longer ago than this are not read (default 92 days). */
  horizonDays?: number;
  pricing?: PriceTable;
  now?: () => number;
}

const listDir = (d: string): fs.Dirent[] => {
  try {
    return fs.readdirSync(d, { withFileTypes: true });
  } catch {
    return [];
  }
};

const addInto = (a: BucketTokens, b: BucketTokens, sign = 1) => {
  a.input += sign * b.input;
  a.cacheRead += sign * b.cacheRead;
  a.cacheWrite5m += sign * b.cacheWrite5m;
  a.cacheWrite1h += sign * b.cacheWrite1h;
  a.output += sign * b.output;
  a.thinking += sign * b.thinking;
  a.webSearches += sign * b.webSearches;
};
const isZero = (t: BucketTokens) => !t.input && !t.cacheRead && !t.cacheWrite5m && !t.cacheWrite1h && !t.output && !t.webSearches;

/** Ingests one parsed transcript line into a file's buckets. Exported for tests. */
export function ingestSpendEntry(f: SpendFile & { recent: Map<string, Recent>; anon: number; forkCopy?: ForkCopy }, e: Json, fallbackAt: number): boolean {
  if (!e || typeof e !== 'object') return false;
  if (e.type === 'fork-context-ref') {
    if (f.kind !== 'main') f.forkCopy = true;
    return false;
  }
  const ts = typeof e.timestamp === 'string' ? Date.parse(e.timestamp) : NaN;
  if (Number.isFinite(ts)) {
    if (f.firstAt === undefined || ts < f.firstAt) f.firstAt = ts;
    if (f.lastAt === undefined || ts > f.lastAt) f.lastAt = ts;
  }
  if (e.type === 'ai-title') {
    if (f.kind === 'main' && typeof e.aiTitle === 'string' && e.aiTitle.trim()) {
      f.title = e.aiTitle.replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim().slice(0, 200);
      return true;
    }
    return false;
  }
  if (e.type === 'system' && e.subtype === 'compact_boundary') {
    const at = Number.isFinite(ts) ? ts : fallbackAt;
    if (f.lastCompactAt === undefined || at > f.lastCompactAt) f.lastCompactAt = at;
    return true;
  }
  const msg = e.message;
  if (e.type !== 'assistant' || !msg || typeof msg !== 'object' || !msg.usage || typeof msg.usage !== 'object') return false;
  // Main transcripts: the main conversation only (as the store counts it).
  if (f.kind === 'main' && e.isSidechain === true) return false;
  if (f.forkCopy !== undefined) {
    const mid = typeof msg.id === 'string' && msg.id ? msg.id : undefined;
    if (f.forkCopy === true) {
      if (e.parentUuid === null && mid) {
        f.forkCopy = mid;
        return false;
      }
      f.forkCopy = undefined; // the first response is the agent's own
    } else if (mid === f.forkCopy) return false;
  }
  if (!f.cwd && typeof e.cwd === 'string' && e.cwd.length < 4096 && !/[\u0000-\u001f\u007f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(e.cwd)) f.cwd = e.cwd;
  const model = typeof msg.model === 'string' && msg.model ? msg.model : undefined;
  const rec = toUsageRecord(model, msg.usage);
  const tokens: BucketTokens = {
    input: rec.input,
    cacheRead: rec.cacheRead,
    cacheWrite5m: rec.cacheWrite5m,
    cacheWrite1h: rec.cacheWrite1h,
    output: rec.output,
    thinking: rec.thinking,
    webSearches: rec.webSearches,
  };
  const norm = normalizeModelId(rec.model) ?? (rec.model ? rec.model.slice(0, 80) : 'unknown');
  const def = DEFAULT_PRICES[norm];
  const prompt = rec.input + rec.cacheRead + rec.cacheWrite5m + rec.cacheWrite1h;
  const flags: BucketFlags = { fast: rec.speed === 'fast', us: rec.geo === 'us', long: !!def?.long && prompt > def.long.threshold };
  const key = bucketKey(norm, flags);
  const day = localDay(Number.isFinite(ts) ? ts : fallbackAt);
  const id = typeof msg.id === 'string' && msg.id ? msg.id : `\0anon-${f.anon++}`;
  const prev = f.recent.get(id);
  if (prev) {
    const b = f.days.get(prev.day)?.get(prev.key);
    if (b) addInto(b, prev.tokens, -1);
    f.recent.delete(id);
  }
  if (isZero(tokens)) return !!prev;
  let byKey = f.days.get(day);
  if (!byKey) f.days.set(day, (byKey = new Map()));
  let b = byKey.get(key);
  if (!b) byKey.set(key, (b = emptyBucket()));
  addInto(b, tokens);
  f.recent.set(id, { day, key, tokens });
  if (f.recent.size > RECENT_IDS) f.recent.delete(f.recent.keys().next().value as string);
  return true;
}

interface Totals {
  usd: number;
  tokens: number;
  unpricedTokens: number;
}
const zeroTotals = (): Totals => ({ usd: 0, tokens: 0, unpricedTokens: 0 });

export class SpendIndex {
  private files = new Map<string, FileState>();
  private opts: SpendIndexOptions;
  private now: () => number;
  private generation = 0;
  private discoveredAt = 0;
  private runNames = new Map<string, string>();
  private viewCache?: { key: string; view: SpendView };
  private sessionCache?: { key: string; map: Map<string, { usd: number; unpricedTokens: number }> };
  private itemCache?: { key: string; items: Map<string, SpendItemRow> };
  private priceKey = 0;
  /** True after the first pass over every file reached the end of each (figures are complete). */
  private everLoaded = false;

  constructor(opts: SpendIndexOptions) {
    this.opts = opts;
    this.now = opts.now ?? Date.now;
  }

  get prices(): PriceTable {
    return this.opts.pricing ?? DEFAULT_PRICES;
  }

  /** New options: a new projects folder starts over; new prices only re-price (nothing is re-read). */
  setOptions(opts: Partial<SpendIndexOptions>) {
    const dirChanged = opts.projectsDir !== undefined && opts.projectsDir !== this.opts.projectsDir;
    if (opts.pricing !== undefined && opts.pricing !== this.opts.pricing) this.priceKey++;
    this.opts = { ...this.opts, ...opts };
    if (opts.now) this.now = opts.now;
    if (dirChanged) {
      this.files.clear();
      this.runNames.clear();
      this.discoveredAt = 0;
      this.everLoaded = false;
    }
    this.generation++;
  }

  /** Bumps when the figures change (new bytes, new prices). */
  get version(): number {
    return this.generation;
  }

  /** Files still have bytes to read. */
  get loading(): boolean {
    for (const f of this.files.values()) if (this.due(f)) return true;
    return false;
  }

  /** True once every file was read to its end at least once. */
  get loaded(): boolean {
    return this.everLoaded;
  }

  private due(f: FileState) {
    return f.more || f.size !== f.doneSize || f.mtime !== f.doneMtime;
  }

  /** Lists the transcripts (cheap: directory listings and stats). */
  private discover(): Map<string, Found> {
    const out = new Map<string, Found>();
    const horizon = this.now() - (this.opts.horizonDays ?? DEFAULT_HORIZON_DAYS) * 86400e3;
    const base = this.opts.projectsDir;
    const add = (p: string, f: Omit<Found, 'size' | 'mtime' | 'ino'>) => {
      let st: fs.Stats;
      try {
        st = fs.statSync(p);
      } catch {
        return;
      }
      if (!st.isFile() || st.mtimeMs < horizon) return;
      out.set(p, { ...f, size: st.size, mtime: st.mtimeMs, ino: st.ino });
    };
    for (const pd of listDir(base)) {
      if (!pd.isDirectory() || !PROJECT_SLUG_RE.test(pd.name)) continue;
      const project = pd.name;
      const projectDir = path.join(base, project);
      for (const e of listDir(projectDir)) {
        const sid = e.isFile() ? sessionIdOfTranscript(e.name) : undefined;
        if (sid) {
          add(path.join(projectDir, e.name), { project, sessionId: sid, kind: 'main' });
          continue;
        }
        if (!e.isDirectory() || !SESSION_ID_RE.test(e.name)) continue;
        const sessionId = e.name;
        const agentsDir = path.join(projectDir, sessionId, 'subagents');
        for (const a of listDir(agentsDir)) {
          if (a.isFile() && a.name.endsWith('.jsonl')) {
            const agentId = agentIdOfFile(a.name);
            if (agentId) add(path.join(agentsDir, a.name), { project, sessionId, kind: 'agent', agentId });
          } else if (a.isDirectory() && a.name === 'workflows') {
            const wfDir = path.join(agentsDir, 'workflows');
            for (const r of listDir(wfDir)) {
              if (!r.isDirectory() || !RUN_ID_RE.test(r.name)) continue;
              const runDir = path.join(wfDir, r.name);
              for (const w of listDir(runDir)) {
                const agentId = w.isFile() && w.name.endsWith('.jsonl') ? agentIdOfFile(w.name) : undefined;
                if (agentId) add(path.join(runDir, w.name), { project, sessionId, kind: 'workflow', runId: r.name, agentId });
              }
            }
          }
        }
      }
    }
    return out;
  }

  private newState(p: string, f: Found): FileState {
    return {
      path: p,
      project: f.project,
      sessionId: f.sessionId,
      kind: f.kind,
      runId: f.runId,
      agentId: f.agentId,
      days: new Map(),
      tail: new JsonlTail(p, { prefilter: SPEND_PREFILTER, skipPrefixes: UNUSED_LINE_PREFIXES, maxChunk: 4 * 1024 * 1024 }),
      ino: f.ino,
      size: f.size,
      mtime: f.mtime,
      doneSize: -1,
      doneMtime: -1,
      more: false,
      recent: new Map(),
      anon: 0,
      metaRead: false,
    };
  }

  /**
   * One bounded slice: re-lists the files (at most every `discoverMs`), then reads new bytes within
   * the budget, most recently written files first. Returns true when the figures changed.
   */
  step(budget: ReadBudget, discoverMs = 4000): boolean {
    let changed = false;
    const t = Date.now();
    if (!this.discoveredAt || t - this.discoveredAt >= discoverMs || t < this.discoveredAt) {
      this.discoveredAt = t;
      const found = this.discover();
      for (const [p, f] of found) {
        let s = this.files.get(p);
        // Replaced or truncated: start over (Claude Code only appends, so this is rare).
        if (s && (s.ino !== f.ino || f.size < s.tail.position)) {
          this.files.delete(p);
          s = undefined;
          changed = true;
        }
        if (!s) {
          s = this.newState(p, f);
          this.files.set(p, s);
          changed = true;
        }
        s.size = f.size;
        s.mtime = f.mtime;
      }
      for (const p of [...this.files.keys()]) {
        if (!found.has(p)) {
          this.files.delete(p);
          changed = true;
        }
      }
    }
    const due = [...this.files.values()].filter((f) => this.due(f)).sort((a, b) => b.mtime - a.mtime);
    for (const f of due) {
      if (budget.left <= 0) break;
      if (f.kind === 'agent' && !f.metaRead) this.readMeta(f);
      const before = f.tail.position;
      const r = f.tail.readNew({ maxBytes: budget.left });
      const after = f.tail.position;
      budget.left -= after >= before ? after - before : after;
      for (const e of r.entries) if (ingestSpendEntry(f, e, f.mtime)) changed = true;
      f.more = r.more;
      if (!r.more && !r.error) {
        f.doneSize = f.size;
        f.doneMtime = f.mtime;
      }
    }
    if (!this.everLoaded && !this.loading) this.everLoaded = true;
    if (changed) this.generation++;
    return changed;
  }

  private readMeta(f: FileState) {
    f.metaRead = true;
    if (!f.agentId || !AGENT_ID_RE.test(f.agentId)) return;
    const meta = readSmallJson(agentMetaPath(path.dirname(f.path), f.agentId));
    if (!meta || typeof meta !== 'object') return;
    if (meta.inWorkflowRun === true) f.inWorkflowRun = true;
    if (typeof meta.parentAgentId === 'string' && AGENT_ID_RE.test(meta.parentAgentId)) f.parentAgentId = meta.parentAgentId;
    const text = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim().slice(0, max) : '');
    f.description = text(meta.description, 200) || text(meta.agentType, 120) || undefined;
  }

  /** Bytes read so far and the size of every tracked file. */
  progress(): { readBytes: number; totalBytes: number; files: number } {
    let readBytes = 0;
    let totalBytes = 0;
    for (const f of this.files.values()) {
      readBytes += Math.min(f.tail.position, f.size);
      totalBytes += f.size;
    }
    return { readBytes, totalBytes, files: this.files.size };
  }

  /** The tracked files (read-only views; for tests and lookups). */
  list(): SpendFile[] {
    return [...this.files.values()];
  }

  /** The latest compaction of a session's main transcript, and whether all of it was read. */
  compaction(sessionId: string): { at?: number; known: boolean } | undefined {
    for (const f of this.files.values()) {
      if (f.kind === 'main' && f.sessionId === sessionId) return { at: f.lastCompactAt, known: !this.due(f) };
    }
    return undefined;
  }

  // ---------------------------------------------------------------- pricing

  private cacheKey(extra = '') {
    return `${this.generation}:${this.priceKey}:${extra}`;
  }

  /** The run a workflow agent or an agent started inside a workflow belongs to. */
  private runOf(f: FileState, byAgent: Map<string, FileState>): string | undefined {
    if (f.runId) return f.runId;
    if (!f.inWorkflowRun) return undefined;
    let p = f.parentAgentId;
    for (let i = 0; p && i < 8; i++) {
      const parent = byAgent.get(`${f.sessionId}/${p}`);
      if (!parent) return undefined;
      if (parent.runId) return parent.runId;
      p = parent.parentAgentId;
    }
    return undefined;
  }

  private agentIndex(): Map<string, FileState> {
    const m = new Map<string, FileState>();
    for (const f of this.files.values()) if (f.agentId) m.set(`${f.sessionId}/${f.agentId}`, f);
    return m;
  }

  /** Effective kind: agents started inside a workflow run count as workflow spend. */
  private kindOf(f: FileState): SpendKind {
    return f.kind === 'agent' && f.inWorkflowRun ? 'workflow' : f.kind;
  }

  private runName(project: string, sessionId: string, runId: string): string {
    const k = `${project}/${sessionId}/${runId}`;
    let n = this.runNames.get(k);
    if (n === undefined) {
      const script = findRunScript(path.join(this.opts.projectsDir, project, sessionId), runId);
      n = script ? scriptBaseName(path.basename(script), runId) : '';
      this.runNames.set(k, n);
    }
    return n || runId;
  }

  /** Every bucket of every file in [from, to] (inclusive days), priced with the current table. */
  private forEach(from: string | undefined, to: string | undefined, fn: (f: FileState, day: string, model: string, cost: { usd: number; priced: boolean }, tokens: number) => void) {
    const table = this.prices;
    const parsed = new Map<string, ReturnType<typeof parseBucketKey>>();
    for (const f of this.files.values()) {
      for (const [day, byKey] of f.days) {
        if ((from && day < from) || (to && day > to)) continue;
        for (const [key, t] of byKey) {
          let pk = parsed.get(key);
          if (!pk) parsed.set(key, (pk = parseBucketKey(key)));
          fn(f, day, pk.model, bucketUsd(pk.model, pk.flags, t, table), bucketTokenTotal(t));
        }
      }
    }
  }

  /** What each session spent in total (every file, every day): usd and tokens of unpriced models. */
  sessionCosts(): Map<string, { usd: number; unpricedTokens: number }> {
    const key = this.cacheKey();
    if (this.sessionCache?.key === key) return this.sessionCache.map;
    const map = new Map<string, { usd: number; unpricedTokens: number }>();
    this.forEach(undefined, undefined, (f, _day, _model, c, tokens) => {
      let s = map.get(f.sessionId);
      if (!s) map.set(f.sessionId, (s = { usd: 0, unpricedTokens: 0 }));
      s.usd += c.usd;
      if (!c.priced) s.unpricedTokens += tokens;
    });
    this.sessionCache = { key, map };
    return map;
  }

  /**
   * What each workflow run (`run:<runId>`) and each agent outside workflows (`agent:<sessionId>/<agentId>`)
   * spent in total, for the per-run budget.
   */
  itemTotals(): Map<string, SpendItemRow> {
    const key = this.cacheKey();
    if (this.itemCache?.key === key) return this.itemCache.items;
    const items = new Map<string, SpendItemRow>();
    const byAgent = this.agentIndex();
    const runOf = new Map<FileState, string | undefined>();
    this.forEach(undefined, undefined, (f, _day, _model, c, tokens) => {
      if (f.kind === 'main') return;
      if (!runOf.has(f)) runOf.set(f, this.runOf(f, byAgent));
      const runId = runOf.get(f);
      if (f.kind === 'agent' && f.inWorkflowRun && !runId) return; // a workflow's agent whose run is unknown
      const k = runId ? `run:${runId}` : `agent:${f.sessionId}/${f.agentId}`;
      let it = items.get(k);
      if (!it) {
        it = runId
          ? { key: k, label: this.runName(f.project, f.sessionId, runId), detail: runId, sessionId: f.sessionId, project: f.project, runId, usd: 0, tokens: 0, unpricedTokens: 0 }
          : { key: k, label: f.description || `Agent ${f.agentId}`, detail: f.agentId, sessionId: f.sessionId, project: f.project, agentId: f.agentId, usd: 0, tokens: 0, unpricedTokens: 0 };
        items.set(k, it);
      }
      it.usd += c.usd;
      it.tokens += tokens;
      if (!c.priced) it.unpricedTokens += tokens;
      if (f.lastAt && (!it.lastAt || f.lastAt > it.lastAt)) it.lastAt = f.lastAt;
    });
    this.itemCache = { key, items };
    return items;
  }

  /** Spend per local day (every file), for budgets and the anomaly check. */
  dailyTotals(): Map<string, number> {
    const m = new Map<string, number>();
    this.forEach(undefined, undefined, (_f, day, _model, c) => m.set(day, (m.get(day) ?? 0) + c.usd));
    return m;
  }

  /** The Spend section's figures for the last `range` days (budgets: settings in USD, 0 = off). */
  view(range: SpendRange, budgets: { daily: number; weekly: number; monthly: number; perRun: number } = { daily: 0, weekly: 0, monthly: 0, perRun: 0 }): SpendView {
    const now = this.now();
    const today = localDay(now);
    const key = this.cacheKey(`${range}:${today}:${budgets.daily}:${budgets.weekly}:${budgets.monthly}:${budgets.perRun}`);
    // The figures are cached; the progress is not (a slice can read bytes without changing a figure).
    if (this.viewCache?.key === key) return { ...this.viewCache.view, ...this.progress(), loading: this.loading, now };
    const days = rangeDays(today, range);
    const from = days[0];
    const dayMap = new Map<string, SpendDay>(days.map((d) => [d, { day: d, usd: 0, main: 0, workflow: 0, agent: 0, unpricedTokens: 0 }]));
    const projects = new Map<string, SpendRow & { cwdAt: number }>();
    const models = new Map<string, SpendRow>();
    const kinds = new Map<SpendKind, SpendRow>();
    const runs = new Map<string, SpendItemRow>();
    const sessions = new Map<string, SpendItemRow>();
    const total = zeroTotals();
    const byAgent = this.agentIndex();
    const runOf = new Map<FileState, string | undefined>();
    const titles = new Map<string, { title?: string; cwd?: string; lastAt?: number }>();
    for (const f of this.files.values()) {
      if (f.kind !== 'main') continue;
      titles.set(f.sessionId, { title: f.title, cwd: f.cwd, lastAt: f.lastAt });
    }
    const bump = (r: SpendRow, usd: number, tokens: number, priced: boolean) => {
      r.usd += usd;
      r.tokens += tokens;
      if (!priced) r.unpricedTokens += tokens;
    };
    this.forEach(from, today, (f, day, model, c, tokens) => {
      const kind = this.kindOf(f);
      const d = dayMap.get(day);
      if (d) {
        d.usd += c.usd;
        d[kind] += c.usd;
        if (!c.priced) d.unpricedTokens += tokens;
      }
      total.usd += c.usd;
      total.tokens += tokens;
      if (!c.priced) total.unpricedTokens += tokens;
      let p = projects.get(f.project);
      if (!p) projects.set(f.project, (p = { key: f.project, label: f.project, usd: 0, tokens: 0, unpricedTokens: 0, cwdAt: 0 }));
      bump(p, c.usd, tokens, c.priced);
      if (f.cwd && (f.lastAt ?? 0) >= p.cwdAt) {
        p.cwdAt = f.lastAt ?? 0;
        p.label = path.basename(f.cwd) || f.cwd;
        p.detail = f.cwd;
      }
      let m = models.get(model);
      if (!m) models.set(model, (m = { key: model, label: model, usd: 0, tokens: 0, unpricedTokens: 0 }));
      bump(m, c.usd, tokens, c.priced);
      let k = kinds.get(kind);
      if (!k) kinds.set(kind, (k = { key: kind, label: KIND_LABEL[kind], usd: 0, tokens: 0, unpricedTokens: 0 }));
      bump(k, c.usd, tokens, c.priced);
      let s = sessions.get(f.sessionId);
      if (!s) {
        const t = titles.get(f.sessionId);
        s = { key: f.sessionId, label: t?.title || `Session ${f.sessionId.slice(0, 8)}`, detail: t?.cwd, sessionId: f.sessionId, project: f.project, usd: 0, tokens: 0, unpricedTokens: 0, lastAt: t?.lastAt };
        sessions.set(f.sessionId, s);
      }
      bump(s, c.usd, tokens, c.priced);
      if (kind === 'workflow') {
        if (!runOf.has(f)) runOf.set(f, this.runOf(f, byAgent));
        const runId = runOf.get(f);
        if (runId) {
          let r = runs.get(runId);
          if (!r) {
            r = { key: runId, label: this.runName(f.project, f.sessionId, runId), detail: runId, sessionId: f.sessionId, project: f.project, runId, usd: 0, tokens: 0, unpricedTokens: 0 };
            runs.set(runId, r);
          }
          bump(r, c.usd, tokens, c.priced);
          if (f.lastAt && (!r.lastAt || f.lastAt > r.lastAt)) r.lastAt = f.lastAt;
        }
      }
    });
    const sortRows = <T extends SpendRow>(list: Iterable<T>) => [...list].sort((a, b) => b.usd - a.usd || b.tokens - a.tokens || a.label.localeCompare(b.label));
    // Items show their project by its working folder's name (copies: itemTotals' rows are cached).
    const labelled = (rows: SpendItemRow[]) => rows.map((r) => (projects.get(r.project)?.detail ? { ...r, projectLabel: projects.get(r.project)!.label } : r));
    const daily = this.dailyTotals();
    let firstDay: string | undefined;
    for (const d of daily.keys()) if (!firstDay || d < firstDay) firstDay = d;
    const spentIn = (period: 'daily' | 'weekly' | 'monthly') => {
      let s = 0;
      for (const [d, usd] of daily) if (inPeriod(period, d, today)) s += usd;
      return s;
    };
    const budgetList = (['daily', 'weekly', 'monthly'] as const)
      .filter((p) => budgets[p] > 0)
      .map((period) => ({ period, limit: budgets[period], spent: spentIn(period), label: period === 'daily' ? 'Today' : period === 'weekly' ? 'This week' : 'This month' }));
    let perRun: SpendView['perRun'];
    if (budgets.perRun > 0) {
      const over = [...this.itemTotals().values()].filter((it) => it.usd >= budgets.perRun && (it.lastAt === undefined || localDay(it.lastAt) >= from));
      perRun = { limit: budgets.perRun, over: labelled(sortRows(over).slice(0, TOP_N)) };
    }
    const prog = this.progress();
    const view: SpendView = {
      range,
      days: days.map((d) => dayMap.get(d)!),
      total,
      today: daily.get(today) ?? 0,
      week: spentIn('weekly'),
      month: spentIn('monthly'),
      avg7: trailingAverage(daily, today, 7, firstDay),
      avg30: trailingAverage(daily, today, 30, firstDay),
      byProject: sortRows([...projects.values()].map(({ cwdAt: _c, ...r }) => r)),
      byModel: sortRows(models.values()),
      byKind: sortRows(kinds.values()),
      topRuns: labelled(sortRows(runs.values()).slice(0, TOP_N)),
      topSessions: labelled(sortRows(sessions.values()).slice(0, TOP_N)),
      budgets: budgetList,
      perRun,
      anomaly: anomalyOf(daily, today),
      loading: this.loading,
      readBytes: prog.readBytes,
      totalBytes: prog.totalBytes,
      files: prog.files,
      firstDay,
      now,
    };
    this.viewCache = { key, view };
    return view;
  }
}
