// Folds an agent transcript (agent-<id>.jsonl entries) into a compact summary:
// prompt, activity feed (tool calls matched with their results), token usage,
// files touched and images viewed. Defensive: the format is internal to Claude Code.
import * as path from 'node:path';
import type { ActivityItem, CostEstimate, FileTouch, ImageRef, PromptPart, TokenUsage } from '../shared/protocol';
import type { PriceTable } from '../shared/pricing';
import { clipText as clip } from './clip';
import { CostAccumulator, toUsageRecord } from './cost';
import { SkillTracker } from './skills';
import { PrTracker } from './prTracker';
import { approxTokens } from '../shared/skills';

const MAX_ACTIVITY = 300;
const MAX_IO = 3000;
const MAX_TEXT = 8000;
/**
 * Retained prompt text (all parts together) and parts kept; what is cut ends with a marker. Real
 * prompts reach a few hundred thousand characters: these bounds are for runaway ones.
 */
export const MAX_PROMPT_CHARS = 1_000_000;
const MAX_PROMPT_PARTS = 20;
/** The latest message (an Agent-tool agent's result). */
export const MAX_RESULT_TEXT = 1_000_000;
const IMAGE_RE = /\.(png|jpe?g|gif|webp|bmp|svg)$/i;

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

/** Bash's own timeout when the call sets none, and the longest it accepts (ms). */
export const BASH_DEFAULT_TIMEOUT_MS = 120_000;
export const TOOL_MAX_TIMEOUT_MS = 600_000;

/** A tool call the agent is waiting on (no result yet), with what it declared about how long it may take. */
export interface PendingTool {
  id: string;
  tool: string;
  at?: number;
  /** How long the call may legitimately run (Bash `timeout`, default 2 min, at most 10 min). */
  waitMs?: number;
  /** A launch that returns at once (Bash run_in_background, a background Agent). */
  background: boolean;
  /** The call waits on a child: an Agent (or Task) call, or a Workflow launch. */
  spawns: boolean;
  /** The assistant message that made the call (parallel calls share it). */
  messageId?: string;
}

function pendingMeta(id: string, name: string, input: Json, at: number | undefined, messageId: string | undefined): PendingTool {
  const i = input && typeof input === 'object' ? input : {};
  const declared = typeof i.timeout === 'number' && isFinite(i.timeout) && i.timeout > 0 ? Math.min(i.timeout, TOOL_MAX_TIMEOUT_MS) : undefined;
  const background = i.run_in_background === true;
  const base = { id, tool: name, at, messageId };
  if (name === 'Bash') return { ...base, waitMs: declared ?? BASH_DEFAULT_TIMEOUT_MS, background, spawns: false };
  if (name === 'Agent' || name === 'Task') return { ...base, background, spawns: !background };
  if (name === 'Workflow') return { ...base, background: false, spawns: true };
  return { ...base, waitMs: declared, background: false, spawns: false };
}

/** Calls made this close before the latest assistant record count as its turn when message ids are missing. */
const TURN_SLACK_MS = 5000;

function textOf(content: Json): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((b: Json) => (typeof b === 'string' ? b : b?.type === 'text' ? String(b.text ?? '') : b?.type === 'image' ? '[image]' : ''))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

export function describeTool(name: string, input: Json, rel: (p: string) => string): string {
  const i = input && typeof input === 'object' ? input : {};
  const s = (v: unknown) => (typeof v === 'string' ? v : '');
  switch (name) {
    case 'Bash':
      return `Bash: ${s(i.description) || s(i.command).split('\n')[0]}`.slice(0, 160);
    case 'Read':
    case 'Write':
    case 'Edit':
    case 'MultiEdit':
    case 'NotebookEdit':
      return `${name} ${rel(s(i.file_path) || s(i.notebook_path))}`;
    case 'Grep':
      return `Grep ${s(i.pattern)}${i.path ? ` in ${rel(s(i.path))}` : ''}`.slice(0, 160);
    case 'Glob':
      return `Glob ${s(i.pattern)}`;
    case 'WebFetch':
      return `WebFetch ${s(i.url)}`;
    case 'WebSearch':
      return `WebSearch ${s(i.query)}`;
    case 'StructuredOutput':
      return 'Returned structured result';
    case 'Agent':
      return `Agent: ${s(i.description)}`;
    case 'ToolSearch':
      return `ToolSearch ${s(i.query)}`;
    case 'Skill':
      return `Skill loaded: ${s(i.skill).trim().replace(/^\//, '').slice(0, 200) || '(unnamed)'}`;
    default: {
      const j = JSON.stringify(i);
      return `${name}${j && j !== '{}' ? ` ${j.slice(0, 100)}` : ''}`;
    }
  }
}

function promptLabel(text: string): { label: string; text: string } {
  const m = text.match(/^\s*\[Workflow harness\s*[—-]\s*([^\]]+)\]\s*/);
  if (!m) return { label: 'Prompt', text };
  const kind = m[1].trim().toLowerCase();
  const label = kind.includes('computed task') ? 'Task' : kind.includes('user request') ? 'User request (context)' : m[1].trim();
  return { label, text: text.slice(m[0].length) };
}

/** The tools that change files (their file_path / notebook_path is an edited file). */
export const EDIT_TOOLS: ReadonlySet<string> = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
/** How many of an agent's latest tool calls are kept as its last steps (for a pause summary). */
const MAX_STEPS = 8;
const MAX_TODOS = 20;

/** One tool call as a pause summary names it: the tool and its target (an absolute file path, or a command's or description's first line). */
export interface AgentStep {
  tool: string;
  target?: string;
  /** The target is a file path (absolute). */
  file?: boolean;
}

/** The first `n` characters of the first line. */
const firstLine = (s: string, n: number) => s.split('\n')[0].slice(0, n);

/** What a tool call works on, for its step. */
function stepOf(name: string, input: Json): AgentStep {
  const i = input && typeof input === 'object' ? input : {};
  const s = (v: unknown) => (typeof v === 'string' ? v : '');
  const file = s(i.file_path) || s(i.notebook_path);
  if (file) return { tool: name, target: file, file: true };
  if (name === 'Bash') return { tool: name, target: firstLine(s(i.command) || s(i.description), 200) };
  if (name === 'Grep' || name === 'Glob') return { tool: name, target: firstLine(s(i.pattern), 200) };
  if (name === 'Agent' || name === 'Task') return { tool: name, target: firstLine(s(i.description), 200) };
  return { tool: name };
}

/**
 * The text a Workflow harness frame relays ("[Workflow harness — computed task] <preamble>:" then
 * the relayed text with every line indented), without the preamble and the indent. Text that does
 * not have that shape is returned as it is.
 */
export function framedText(text: string): string {
  const lines = text.split('\n');
  const first = lines.findIndex((l) => /^[ \t]+\S/.test(l));
  if (first <= 0) return text;
  const body = lines.slice(first);
  if (body.some((l) => /^\S/.test(l))) return text;
  const indent = Math.min(...body.filter((l) => l.trim()).map((l) => /^[ \t]*/.exec(l)![0].length));
  return body
    .map((l) => l.slice(indent))
    .join('\n')
    .trim();
}

/** The task an agent was given: the computed task of a workflow agent's prompt (framedText), else its prompt. */
export function promptTask(parts: readonly PromptPart[]): string | undefined {
  const p = parts.find((x) => x.label === 'Task') ?? parts.find((x) => x.label === 'Prompt') ?? parts[0];
  return p && p.label !== 'Prompt' ? framedText(p.text) : p?.text;
}

export class AgentAccumulator {
  prompt: PromptPart[] = [];
  /** When the agent started: the latest timestamp of the prompt records before its first response (see ingest). */
  firstAt?: number;
  lastAt?: number;
  model?: string;
  toolCalls = 0;
  lastAction?: string;
  lastText?: string;
  activity: ActivityItem[] = [];
  activityTotal = 0;
  private sawAssistant = false;
  private promptChars = 0;
  private pending = new Map<string, ActivityItem>();
  /** What each pending tool call declared (timeout, background), by tool_use id. */
  private pendingInfo = new Map<string, PendingTool>();
  /** Timestamp and message id of the latest assistant record: the agent's current turn. */
  private lastAssistantAt?: number;
  private lastAssistantId?: string;
  /**
   * A fork agent's transcript starts with a `fork-context-ref` record and a copy of the parent's
   * last assistant message (`parentUuid: null`, same id and usage), which the parent already
   * counts: true while that copy is expected, then its message id (its usage is not added).
   */
  private forkCopy?: true | string;
  private readonly cost: CostAccumulator;
  private files = new Map<string, FileTouch>();
  private images = new Map<string, ImageRef>();
  /** Skills the agent loaded (Skill tool calls). */
  readonly skills = new SkillTracker();
  /** Pull requests its `gh pr create` calls printed (the PR chips). */
  readonly prs = new PrTracker();
  /** The working folder of its first record that has one (a worktree for isolated agents). */
  cwd?: string;
  /** Its latest TodoWrite list. */
  todos?: Array<{ status: string; text: string }>;
  /** Its latest tool calls (at most MAX_STEPS), oldest first. */
  steps: AgentStep[] = [];

  constructor(private readonly workspaceRoot?: string, prices?: PriceTable) {
    this.cost = new CostAccumulator(prices);
  }

  rel = (p: string) => {
    if (!p) return p;
    if (this.workspaceRoot && (p === this.workspaceRoot || p.startsWith(this.workspaceRoot + path.sep))) {
      return path.relative(this.workspaceRoot, p) || '.';
    }
    return p.replace(/^\/Users\/[^/]+/, '~');
  };

  get tokens(): TokenUsage {
    return this.cost.tokens;
  }

  /** Estimated cost at API list prices, per model. */
  get costEstimate(): CostEstimate {
    return this.cost.estimate();
  }

  reprice(prices: PriceTable) {
    this.cost.reprice(prices);
  }

  getFiles(): FileTouch[] {
    return [...this.files.values()].sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0));
  }

  getImages(): ImageRef[] {
    return [...this.images.values()].sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0));
  }

  /**
   * The tool calls of the agent's current turn that have no result yet: what it is waiting on.
   * The turn is the latest assistant message: its calls (one streamed message is written as
   * several records, possibly seconds apart), or, without message ids, the calls made just
   * before its latest record. Calls left pending by an earlier turn (a lost result) are not
   * included: a new turn only starts once every result is in.
   */
  pendingTools(): PendingTool[] {
    if (!this.pendingInfo.size) return [];
    const id = this.lastAssistantId;
    const turn = this.lastAssistantAt;
    return [...this.pendingInfo.values()].filter((p) => {
      if (id !== undefined && p.messageId !== undefined) return p.messageId === id;
      return turn === undefined || p.at === undefined || p.at >= turn - TURN_SLACK_MS;
    });
  }

  ingest(e: Json): void {
    if (!e || typeof e !== 'object') return;
    const at = typeof e.timestamp === 'string' ? Date.parse(e.timestamp) : undefined;
    if (at && isFinite(at)) {
      // The prompt records before the agent's first response are written when it starts. Recent
      // Claude Code also copies records of the launching session there (queued commands, the
      // relayed user request) with their own, older timestamps: the start is the latest prompt
      // record (request bookkeeping does not move it). A fork's first record is the copied parent
      // message, stamped when it starts.
      if (this.firstAt === undefined) this.firstAt = at;
      else if (!this.sawAssistant && (e.type === 'user' || e.type === 'attachment') && at > this.firstAt) this.firstAt = at;
      if (this.lastAt === undefined || at > this.lastAt) this.lastAt = at;
    }
    if (this.skills.ingest(e) && e.isMeta === true && typeof e.sourceToolUseID === 'string') this.skillLoaded(e.sourceToolUseID);
    if (e.type === 'fork-context-ref') this.forkCopy = true;
    if (this.cwd === undefined && typeof e.cwd === 'string' && e.cwd.length <= 4096 && path.isAbsolute(e.cwd)) this.cwd = e.cwd;
    this.prs.ingest(e);
    const msg = e.message;
    if (e.type === 'user' && msg) this.onUser(msg, at);
    else if (e.type === 'assistant' && msg) this.onAssistant(msg, at, this.isForkCopy(e, msg));
  }

  private isForkCopy(e: Json, msg: Json): boolean {
    if (this.forkCopy === undefined) return false;
    const id = typeof msg.id === 'string' && msg.id ? msg.id : undefined;
    if (this.forkCopy !== true) return id === this.forkCopy;
    this.forkCopy = e.parentUuid === null && id ? id : undefined;
    return this.forkCopy !== undefined;
  }

  /** A Skill call's body was read: its feed item gets the approximate tokens. */
  private skillLoaded(toolUseId: string) {
    const u = this.skills.uses.find((x) => x.toolUseId === toolUseId);
    if (u?.chars === undefined) return;
    for (let i = this.activity.length - 1; i >= Math.max(0, this.activity.length - 200); i--) {
      const item = this.activity[i];
      if (item.id !== toolUseId || !item.skill) continue;
      item.skill = { ...item.skill, tokens: approxTokens(u.chars) };
      return;
    }
  }

  private push(item: ActivityItem) {
    this.activity.push(item);
    this.activityTotal++;
    if (this.activity.length > MAX_ACTIVITY) {
      const dropped = this.activity.shift();
      if (dropped?.pending) {
        this.pending.delete(dropped.id);
        this.pendingInfo.delete(dropped.id);
      }
    }
  }

  private onUser(msg: Json, at?: number) {
    const content = msg.content;
    if (!this.sawAssistant) {
      const text = textOf(content).trim();
      if (text && !(Array.isArray(content) && content.some((b: Json) => b?.type === 'tool_result'))) {
        const left = MAX_PROMPT_CHARS - this.promptChars;
        if (this.prompt.length < MAX_PROMPT_PARTS && left > 0) {
          const part = promptLabel(text);
          const kept = clip(part.text, left);
          this.promptChars += Math.min(part.text.length, left);
          this.prompt.push({ label: part.label, text: kept });
        }
        return;
      }
    }
    if (!Array.isArray(content)) return;
    for (const b of content) {
      if (b?.type !== 'tool_result') continue;
      this.pendingInfo.delete(String(b.tool_use_id));
      const item = this.pending.get(String(b.tool_use_id));
      if (!item) continue;
      this.pending.delete(item.id);
      item.pending = false;
      item.output = clip(textOf(b.content), MAX_IO);
      item.isError = b.is_error === true;
      if (at && item.at) item.durationMs = Math.max(0, at - item.at);
    }
  }

  private onAssistant(msg: Json, at?: number, forkCopy = false) {
    this.sawAssistant = true;
    if (at && isFinite(at) && (this.lastAssistantAt === undefined || at > this.lastAssistantAt)) this.lastAssistantAt = at;
    const messageId = typeof msg.id === 'string' && msg.id ? msg.id : undefined;
    this.lastAssistantId = messageId;
    const model = typeof msg.model === 'string' && msg.model ? msg.model : this.model;
    if (model && !model.startsWith('<')) this.model = model;
    const u = msg.usage;
    if (u && typeof u === 'object' && !forkCopy) {
      // One API response can be split across several transcript entries that repeat the
      // same usage; it is counted once per message id (the latest entry wins). Each message is
      // priced with its own model, so a mid-transcript model switch is costed correctly.
      this.cost.add(messageId, toUsageRecord(model, u));
    }
    if (!Array.isArray(msg.content)) return;
    for (const b of msg.content) {
      if (!b || typeof b !== 'object') continue;
      if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
        const text = b.text.trim();
        this.lastText = clip(text, MAX_RESULT_TEXT);
        this.push({ id: `t${this.activityTotal}`, at, kind: 'text', title: text.split('\n')[0].slice(0, 160), output: clip(text, MAX_TEXT) });
      } else if (b.type === 'thinking' && typeof b.thinking === 'string' && b.thinking.trim()) {
        const t = b.thinking.trim();
        this.push({ id: `k${this.activityTotal}`, at, kind: 'thinking', title: t.split('\n')[0].slice(0, 160), output: clip(t, MAX_TEXT) });
      } else if (b.type === 'tool_use') {
        const name = String(b.name ?? 'tool');
        const input = b.input ?? {};
        const title = describeTool(name, input, this.rel);
        let inputText = '';
        try {
          inputText = typeof input.command === 'string' && name === 'Bash' ? input.command : JSON.stringify(input, null, 2);
        } catch {
          inputText = String(input);
        }
        const item: ActivityItem = { id: String(b.id ?? `u${this.activityTotal}`), at, kind: 'tool', tool: name, title, input: clip(inputText, MAX_IO), pending: true };
        if (name === 'Skill' && typeof input.skill === 'string' && input.skill.trim()) {
          const args = typeof input.args === 'string' && input.args.trim() ? clip(input.args.trim(), 2000) : undefined;
          item.skill = { name: input.skill.trim().replace(/^\//, '').slice(0, 200), args };
        }
        this.pending.set(item.id, item);
        this.pendingInfo.set(item.id, pendingMeta(item.id, name, input, at, messageId));
        this.push(item);
        this.toolCalls++;
        this.lastAction = title;
        this.trackFiles(name, input, at);
        this.steps.push(stepOf(name, input));
        if (this.steps.length > MAX_STEPS) this.steps.shift();
        if (name === 'TodoWrite' && Array.isArray(input.todos)) {
          this.todos = input.todos
            .slice(0, MAX_TODOS)
            .filter((t: Json) => t && typeof t === 'object')
            .map((t: Json) => ({ status: typeof t.status === 'string' ? t.status.slice(0, 20) : 'pending', text: String(t.content ?? t.activeForm ?? '').slice(0, 300) }));
        }
      }
    }
  }

  private trackFiles(name: string, input: Json, at?: number) {
    const p: string = typeof input?.file_path === 'string' ? input.file_path : typeof input?.notebook_path === 'string' ? input.notebook_path : '';
    if (!p) return;
    if (IMAGE_RE.test(p) && (name === 'Read' || name === 'Write')) {
      this.images.set(p, { path: p, display: this.rel(p), lastAt: at, op: name === 'Read' ? 'read' : 'write' });
    }
    if (EDIT_TOOLS.has(name)) {
      const f = this.files.get(p) ?? { path: p, display: this.rel(p), ops: [], count: 0 };
      const op = name === 'Write' ? 'write' : 'edit';
      if (!f.ops.includes(op)) f.ops.push(op);
      f.count++;
      f.lastAt = at;
      this.files.set(p, f);
    }
  }
}
