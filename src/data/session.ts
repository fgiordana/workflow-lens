// One Claude Code session: its main transcript (~/.claude/projects/<slug>/<sessionId>.jsonl,
// which can be well over 100 MB, so it is tailed with a prefilter and a byte budget), the
// main thread's token cost, its background tasks, and the Agent-tool agents whose transcripts
// live in <sessionId>/subagents/agent-<id>.jsonl (+ .meta.json). Workflow agents live in
// subagents/workflows/<runId>/ and are handled by the store. No VS Code dependency.
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { PriceTable } from '../shared/pricing';
import { AgentAccumulator } from './agent';
import { CostAccumulator, toUsageRecord } from './cost';
import { applyListingDelta, newListing, type AgentListing } from './definitions';
import { JsonlTail, type ReadResult } from './jsonl';
import { BackgroundTaskTracker, checkTaskOutputPath } from './tasks';

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

/**
 * Lines of the main transcript worth parsing (substring match on the raw bytes, so the big
 * tool_result and attachment records that match none of them are never decoded).
 */
export const SESSION_PREFILTER = [
  '"usage"', // assistant messages: cost, Bash / Monitor / TaskStop tool calls
  'backgroundTaskId', // Bash launched in the background
  'Command running in background', // (text fallback)
  'task-notification', // completion / Monitor event notifications
  'task_status', // running-task snapshots
  '"persistent"', // Monitor launch result
  '"task_type"', // TaskStop result
  '"isAsync"', // background Agent launch
  '"agentId"', // foreground Agent result
  'local_workflow', // Workflow launch
  'ai-title', // conversation title
  'agent_listing_delta', // the agent types Claude Code offered (subagent definitions)
];

const AGENT_FILE_RE = /^agent-([a-z0-9]{6,40})\.(jsonl|meta\.json)$/;

/** Shared across one refresh: bytes that may still be read. */
export interface ReadBudget {
  left: number;
}

function readTail(tail: JsonlTail, budget: ReadBudget): ReadResult {
  if (budget.left <= 0) return { entries: [], more: true };
  const before = tail.position;
  const r = tail.readNew({ maxBytes: budget.left });
  const after = tail.position;
  budget.left -= after >= before ? after - before : after; // restarted (truncated file): it read from 0
  return r;
}

const stat = (p: string): fs.Stats | undefined => {
  try {
    return fs.statSync(p);
  } catch {
    return undefined;
  }
};
const readJson = (p: string): Json => {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return undefined;
  }
};

export interface SessionAgent {
  agentId: string;
  file: string;
  metaPath: string;
  tail: JsonlTail;
  acc: AgentAccumulator;
  meta?: Json;
  metaMtime: number;
  size: number;
  mtime: number;
  more: boolean;
}

export class SessionRecord {
  readonly tail: JsonlTail;
  readonly mainCost: CostAccumulator;
  readonly tracker = new BackgroundTaskTracker();
  readonly agents = new Map<string, SessionAgent>();
  /** Output file sizes of background tasks (validated paths only). */
  readonly outputs = new Map<string, { size: number; mtime: number }>();
  title?: string;
  /** Agent types Claude Code offered in this session (cumulative agent_listing_delta state). */
  listing?: AgentListing;
  lastAt?: number;
  fileMtime = 0;
  private fileSize = -1;
  private more = false;
  private model?: string;
  private subagentsMtime = -1;

  constructor(
    readonly sessionId: string,
    readonly project: string,
    readonly file: string,
    private readonly workspaceRoot: string | undefined,
    private prices: PriceTable,
  ) {
    this.tail = new JsonlTail(file, { prefilter: SESSION_PREFILTER });
    this.mainCost = new CostAccumulator(prices);
  }

  /** <project>/<sessionId>/ */
  get dir(): string {
    return this.file.slice(0, -'.jsonl'.length);
  }

  /** True while the main transcript or an agent transcript has unread bytes (the budget ran out). */
  get loading(): boolean {
    return this.more || [...this.agents.values()].some((a) => a.more);
  }

  reprice(prices: PriceTable) {
    this.prices = prices;
    this.mainCost.reprice(prices);
    for (const a of this.agents.values()) a.acc.reprice(prices);
  }

  /** Incremental update within the byte budget. Returns true when anything changed. */
  update(budget: ReadBudget): boolean {
    let changed = false;
    const st = stat(this.file);
    if (st && (st.size !== this.fileSize || st.mtimeMs !== this.fileMtime || this.more)) {
      const r = readTail(this.tail, budget);
      this.more = r.more;
      // After a read error the size is not recorded, so the next poll tries again (it is not "loading").
      if (!r.more && !r.error) {
        this.fileSize = st.size;
        this.fileMtime = st.mtimeMs;
      } else this.fileMtime = Math.max(this.fileMtime, st.mtimeMs);
      for (const e of r.entries) if (this.ingestMain(e)) changed = true;
      if (r.entries.length) changed = true;
    }
    if (this.scanAgents()) changed = true;
    for (const a of this.agents.values()) if (this.updateAgent(a, budget)) changed = true;
    if (this.statOutputs()) changed = true;
    return changed;
  }

  private ingestMain(e: Json): boolean {
    if (!e || typeof e !== 'object') return false;
    const at = typeof e.timestamp === 'string' ? Date.parse(e.timestamp) : NaN;
    if (isFinite(at) && (this.lastAt === undefined || at > this.lastAt)) this.lastAt = at;
    if (e.type === 'ai-title' && typeof e.aiTitle === 'string' && e.aiTitle.trim()) {
      this.title = e.aiTitle.trim().slice(0, 200);
      return true;
    }
    if (e.type === 'attachment' && e.isSidechain !== true && e.attachment?.type === 'agent_listing_delta') {
      this.listing ??= newListing();
      return applyListingDelta(this.listing, e.attachment, isFinite(at) ? at : undefined);
    }
    let changed = false;
    const msg = e.message;
    if (e.type === 'assistant' && e.isSidechain !== true && msg && typeof msg === 'object') {
      const model = typeof msg.model === 'string' && msg.model && !msg.model.startsWith('<') ? msg.model : this.model;
      if (model) this.model = model;
      if (msg.usage && typeof msg.usage === 'object') {
        this.mainCost.add(typeof msg.id === 'string' ? msg.id : undefined, toUsageRecord(typeof msg.model === 'string' && msg.model ? msg.model : model, msg.usage));
        changed = true;
      }
    }
    return this.tracker.ingest(e) || changed;
  }

  /** Re-lists subagents/ only when the folder changed (files added or removed). */
  private scanAgents(): boolean {
    const dir = path.join(this.dir, 'subagents');
    const m = stat(dir)?.mtimeMs ?? 0;
    if (m === this.subagentsMtime) return false;
    this.subagentsMtime = m;
    let names: string[] = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      /* no agents yet */
    }
    let changed = false;
    for (const n of names) {
      const id = n.match(AGENT_FILE_RE)?.[1];
      if (!id || this.agents.has(id)) continue;
      const file = path.join(dir, `agent-${id}.jsonl`);
      this.agents.set(id, {
        agentId: id,
        file,
        metaPath: path.join(dir, `agent-${id}.meta.json`),
        tail: new JsonlTail(file),
        acc: new AgentAccumulator(this.workspaceRoot, this.prices),
        metaMtime: -1,
        size: -1,
        mtime: 0,
        more: false,
      });
      changed = true;
    }
    return changed;
  }

  private updateAgent(a: SessionAgent, budget: ReadBudget): boolean {
    let changed = false;
    if (a.meta?.finished !== true) {
      const m = stat(a.metaPath)?.mtimeMs ?? 0;
      if (m !== a.metaMtime) {
        a.metaMtime = m;
        const meta = m ? readJson(a.metaPath) : undefined;
        if (meta && typeof meta === 'object') a.meta = meta;
        changed = true;
      }
    }
    const st = stat(a.file);
    if (st && (st.size !== a.size || st.mtimeMs !== a.mtime || a.more)) {
      const r = readTail(a.tail, budget);
      a.more = r.more;
      if (!r.more && !r.error) a.size = st.size;
      a.mtime = st.mtimeMs;
      for (const e of r.entries) {
        a.acc.ingest(e);
        // Tasks the agent launched, and the agents it spawned, are tracked with the session's.
        this.tracker.ingest(e, a.agentId);
      }
      if (r.entries.length) changed = true;
    }
    return changed;
  }

  /** Output sizes of tasks that may still be writing (and once for every task). */
  private statOutputs(): boolean {
    let changed = false;
    for (const t of this.tracker.tasks.values()) {
      const prev = this.outputs.get(t.id);
      if (prev && t.status && prev.mtime >= (t.endedAt ?? 0)) continue;
      const p = checkTaskOutputPath(t.outputPath, this.sessionId, t.id);
      const st = p ? stat(p) : undefined;
      const next = st ? { size: st.size, mtime: st.mtimeMs } : { size: -1, mtime: Date.now() };
      if (!prev || prev.size !== next.size) changed = true;
      this.outputs.set(t.id, next);
      if (st && (t.lastActivity === undefined || st.mtimeMs > t.lastActivity) && !t.status) t.lastActivity = st.mtimeMs;
    }
    return changed;
  }
}
