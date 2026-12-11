// One Claude Code session: its main transcript (~/.claude/projects/<slug>/<sessionId>.jsonl,
// which can be well over 100 MB, so it is tailed with a prefilter and a byte budget), the
// main thread's token cost, its background tasks, and the Agent-tool agents whose transcripts
// live in <sessionId>/subagents/agent-<id>.jsonl (+ .meta.json). Workflow agents live in
// subagents/workflows/<runId>/ and are handled by the store. No VS Code dependency.
import * as fs from 'node:fs';
import type { PriceTable } from '../shared/pricing';
import { agentIdOfFile, agentMetaPath, agentTranscript, sessionAgentsDir } from '../../bridge/claude-layout.mjs';
import { AgentAccumulator } from './agent';
import { CostAccumulator, toUsageRecord } from './cost';
import { applyListingDelta, newListing, type AgentListing } from './definitions';
import { SkillTracker, applySkillListing, newSkillListing, type SkillListing } from './skills';
import { TrackedTail, UNUSED_LINE_PREFIXES, type ReadBudget } from './jsonl';
import { BackgroundTaskTracker, checkTaskOutputPath } from './tasks';
import { PrTracker } from './prTracker';

export type { ReadBudget } from './jsonl';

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
  'skill_listing', // the skills Claude Code offered
  '"name":"Skill","input":', // Claude activating a skill
  '"commandName"', // its result
  '"sourceToolUseID"', // the skill body it loaded
  '"content":"<command-', // a /command the user typed (or a skill attached to the prompt)
  '"text":"<command-', // (the same after a local-command caveat)
  '"isMeta":true', // the skill body a command loaded
  '"type":"pr-link"', // a pull request Claude Code linked to the session (the PR chips)
];

/** Agent metadata files are a few hundred bytes; anything much larger is not one. */
const MAX_META_BYTES = 1024 * 1024;

/** A transcript read the refresh has to do; the store runs them most recent first, within its budget. */
export interface ReadJob {
  /** When the file was last written. */
  at: number;
  /** Reads what the budget allows; true when anything changed. */
  run(budget: ReadBudget): boolean;
}

const stat = (p: string): fs.Stats | undefined => {
  try {
    return fs.statSync(p);
  } catch {
    return undefined;
  }
};
/** A small JSON file (metadata), or undefined when missing, too big or not JSON. */
export const readSmallJson = (p: string, max = MAX_META_BYTES): Json => {
  try {
    const st = fs.statSync(p);
    if (!st.isFile() || st.size > max) return undefined;
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return undefined;
  }
};

export interface SessionAgent {
  agentId: string;
  file: string;
  metaPath: string;
  tail: TrackedTail;
  acc: AgentAccumulator;
  meta?: Json;
  metaMtime: number;
}

export class SessionRecord {
  readonly tail: TrackedTail;
  readonly mainCost: CostAccumulator;
  readonly tracker = new BackgroundTaskTracker();
  readonly agents = new Map<string, SessionAgent>();
  /** Output file sizes of background tasks (validated paths only). */
  readonly outputs = new Map<string, { size: number; mtime: number }>();
  title?: string;
  /** Agent types Claude Code offered in this session (cumulative agent_listing_delta state). */
  listing?: AgentListing;
  /** Skills Claude Code offered in this session (cumulative skill_listing state). */
  skillListing?: SkillListing;
  /** Skills the main conversation loaded. */
  readonly skills = new SkillTracker();
  /** Pull requests Claude Code linked to the session (its `pr-link` records, also written for the PRs it creates). */
  readonly prs = new PrTracker();
  lastAt?: number;
  private _model?: string;
  private subagentsMtime = -1;

  constructor(
    readonly sessionId: string,
    readonly project: string,
    readonly file: string,
    private readonly workspaceRoot: string | undefined,
    private prices: PriceTable,
  ) {
    this.tail = new TrackedTail(file, { prefilter: SESSION_PREFILTER, skipPrefixes: UNUSED_LINE_PREFIXES });
    this.mainCost = new CostAccumulator(prices);
  }

  /** The main conversation's latest model. */
  get model(): string | undefined {
    return this._model;
  }

  /** <project>/<sessionId>/ */
  get dir(): string {
    return this.file.slice(0, -'.jsonl'.length);
  }

  /** When the main transcript was last written (0 when it is missing). */
  get fileMtime(): number {
    return this.tail.mtime;
  }

  /** True while the main transcript or an agent transcript has unread bytes (the budget ran out). */
  get loading(): boolean {
    if (this.tail.loading) return true;
    for (const a of this.agents.values()) if (a.tail.loading) return true;
    return false;
  }

  reprice(prices: PriceTable) {
    this.prices = prices;
    this.mainCost.reprice(prices);
    for (const a of this.agents.values()) a.acc.reprice(prices);
  }

  /**
   * Stats the transcripts (and re-reads changed agent metadata): `jobs` are the reads they
   * need, `changed` whether the metadata or the agent list changed. Call finish() after the jobs.
   */
  prepare(): { changed: boolean; jobs: ReadJob[] } {
    let changed = false;
    const jobs: ReadJob[] = [];
    if (this.tail.check()) jobs.push({ at: this.tail.mtime, run: (b) => this.readMain(b) });
    if (this.scanAgents()) changed = true;
    for (const a of this.agents.values()) {
      if (this.updateMeta(a)) changed = true;
      if (a.tail.check()) jobs.push({ at: a.tail.mtime, run: (b) => this.readAgent(a, b) });
    }
    return { changed, jobs };
  }

  /** After the reads: the output file sizes of the tasks. Returns true when they changed. */
  finish(): boolean {
    return this.statOutputs();
  }

  /** Incremental update within the byte budget (main transcript first). Returns true when anything changed. */
  update(budget: ReadBudget): boolean {
    const p = this.prepare();
    let changed = p.changed;
    for (const j of p.jobs) if (j.run(budget)) changed = true;
    if (this.finish()) changed = true;
    return changed;
  }

  private readMain(budget: ReadBudget): boolean {
    const r = this.tail.read(budget);
    let changed = false;
    for (const e of r.entries) if (this.ingestMain(e)) changed = true;
    return changed || r.entries.length > 0;
  }

  private ingestMain(e: Json): boolean {
    if (!e || typeof e !== 'object') return false;
    const at = typeof e.timestamp === 'string' ? Date.parse(e.timestamp) : NaN;
    if (isFinite(at) && (this.lastAt === undefined || at > this.lastAt)) this.lastAt = at;
    if (e.type === 'pr-link') return this.prs.ingest(e);
    if (e.type === 'ai-title' && typeof e.aiTitle === 'string' && e.aiTitle.trim()) {
      this.title = e.aiTitle.trim().slice(0, 200);
      return true;
    }
    if (e.type === 'attachment' && e.isSidechain !== true && e.attachment?.type === 'agent_listing_delta') {
      this.listing ??= newListing();
      return applyListingDelta(this.listing, e.attachment, isFinite(at) ? at : undefined);
    }
    if (e.type === 'attachment' && e.isSidechain !== true && e.attachment?.type === 'skill_listing') {
      this.skillListing ??= newSkillListing();
      return applySkillListing(this.skillListing, e.attachment, isFinite(at) ? at : undefined);
    }
    let changed = e.isSidechain !== true && this.skills.ingest(e);
    const msg = e.message;
    if (e.type === 'assistant' && e.isSidechain !== true && msg && typeof msg === 'object') {
      const model = typeof msg.model === 'string' && msg.model && !msg.model.startsWith('<') ? msg.model : this._model;
      if (model) this._model = model;
      if (msg.usage && typeof msg.usage === 'object') {
        this.mainCost.add(typeof msg.id === 'string' ? msg.id : undefined, toUsageRecord(typeof msg.model === 'string' && msg.model ? msg.model : model, msg.usage));
        changed = true;
      }
    }
    return this.tracker.ingest(e) || changed;
  }

  /** Re-lists subagents/ only when the folder changed (files added or removed). */
  private scanAgents(): boolean {
    const dir = sessionAgentsDir(this.dir);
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
      const id = agentIdOfFile(n);
      if (!id || this.agents.has(id)) continue;
      const file = agentTranscript(dir, id);
      this.agents.set(id, {
        agentId: id,
        file,
        metaPath: agentMetaPath(dir, id),
        // The tracker reads user, assistant, attachment and queue-operation records; the
        // accumulator user and assistant ones (and every timestamp): request copies are unused.
        tail: new TrackedTail(file, { skipPrefixes: UNUSED_LINE_PREFIXES }),
        acc: new AgentAccumulator(this.workspaceRoot, this.prices),
        metaMtime: -1,
      });
      changed = true;
    }
    return changed;
  }

  private updateMeta(a: SessionAgent): boolean {
    if (a.meta?.finished === true) return false;
    const m = stat(a.metaPath)?.mtimeMs ?? 0;
    if (m === a.metaMtime) return false;
    a.metaMtime = m;
    const meta = m ? readSmallJson(a.metaPath) : undefined;
    if (meta && typeof meta === 'object') a.meta = meta;
    return true;
  }

  private readAgent(a: SessionAgent, budget: ReadBudget): boolean {
    const r = a.tail.read(budget);
    for (const e of r.entries) {
      a.acc.ingest(e);
      // Tasks the agent launched, and the agents it spawned, are tracked with the session's.
      this.tracker.ingest(e, a.agentId);
    }
    return r.entries.length > 0;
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
