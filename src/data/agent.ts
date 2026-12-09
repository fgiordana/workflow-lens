// Folds an agent transcript (agent-<id>.jsonl entries) into a compact summary:
// prompt, activity feed (tool calls matched with their results), token usage,
// files touched and images viewed. Defensive: the format is internal to Claude Code.
import * as path from 'node:path';
import type { ActivityItem, FileTouch, ImageRef, PromptPart, TokenUsage } from '../shared/protocol';
import { emptyTokens } from '../shared/protocol';

const MAX_ACTIVITY = 300;
const MAX_IO = 3000;
const MAX_TEXT = 8000;
const IMAGE_RE = /\.(png|jpe?g|gif|webp|bmp|svg)$/i;

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}\n… (${s.length - n} more chars)` : s);
const num = (v: unknown) => (typeof v === 'number' && isFinite(v) ? v : 0);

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

export class AgentAccumulator {
  prompt: PromptPart[] = [];
  firstAt?: number;
  lastAt?: number;
  model?: string;
  toolCalls = 0;
  lastAction?: string;
  lastText?: string;
  activity: ActivityItem[] = [];
  activityTotal = 0;
  private sawAssistant = false;
  private pending = new Map<string, ActivityItem>();
  private usageByMsg = new Map<string, TokenUsage>();
  private anon = 0;
  private files = new Map<string, FileTouch>();
  private images = new Map<string, ImageRef>();

  constructor(private readonly workspaceRoot?: string) {}

  rel = (p: string) => {
    if (!p) return p;
    if (this.workspaceRoot && (p === this.workspaceRoot || p.startsWith(this.workspaceRoot + path.sep))) {
      return path.relative(this.workspaceRoot, p) || '.';
    }
    return p.replace(/^\/Users\/[^/]+/, '~');
  };

  get tokens(): TokenUsage {
    const t = emptyTokens();
    for (const u of this.usageByMsg.values()) {
      t.input += u.input;
      t.cacheRead += u.cacheRead;
      t.cacheWrite += u.cacheWrite;
      t.output += u.output;
      t.thinking += u.thinking;
    }
    return t;
  }

  getFiles(): FileTouch[] {
    return [...this.files.values()].sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0));
  }

  getImages(): ImageRef[] {
    return [...this.images.values()].sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0));
  }

  ingest(e: Json): void {
    if (!e || typeof e !== 'object') return;
    const at = typeof e.timestamp === 'string' ? Date.parse(e.timestamp) : undefined;
    if (at && isFinite(at)) {
      if (this.firstAt === undefined || at < this.firstAt) this.firstAt = at;
      if (this.lastAt === undefined || at > this.lastAt) this.lastAt = at;
    }
    const msg = e.message;
    if (e.type === 'user' && msg) this.onUser(msg, at);
    else if (e.type === 'assistant' && msg) this.onAssistant(msg, at);
  }

  private push(item: ActivityItem) {
    this.activity.push(item);
    this.activityTotal++;
    if (this.activity.length > MAX_ACTIVITY) {
      const dropped = this.activity.shift();
      if (dropped?.pending) this.pending.delete(dropped.id);
    }
  }

  private onUser(msg: Json, at?: number) {
    const content = msg.content;
    if (!this.sawAssistant) {
      const text = textOf(content).trim();
      if (text && !(Array.isArray(content) && content.some((b: Json) => b?.type === 'tool_result'))) {
        this.prompt.push(promptLabel(text));
        return;
      }
    }
    if (!Array.isArray(content)) return;
    for (const b of content) {
      if (b?.type !== 'tool_result') continue;
      const item = this.pending.get(String(b.tool_use_id));
      if (!item) continue;
      this.pending.delete(item.id);
      item.pending = false;
      item.output = clip(textOf(b.content), MAX_IO);
      item.isError = b.is_error === true;
      if (at && item.at) item.durationMs = Math.max(0, at - item.at);
    }
  }

  private onAssistant(msg: Json, at?: number) {
    this.sawAssistant = true;
    if (typeof msg.model === 'string' && !msg.model.startsWith('<')) this.model = msg.model;
    const u = msg.usage;
    if (u && typeof u === 'object') {
      // One API response can be split across several transcript entries that repeat the
      // same usage; count it once per message id.
      const id = typeof msg.id === 'string' ? msg.id : `anon-${this.anon++}`;
      this.usageByMsg.set(id, {
        input: num(u.input_tokens),
        cacheRead: num(u.cache_read_input_tokens),
        cacheWrite: num(u.cache_creation_input_tokens),
        output: num(u.output_tokens),
        thinking: num(u.output_tokens_details?.thinking_tokens),
      });
    }
    if (!Array.isArray(msg.content)) return;
    for (const b of msg.content) {
      if (!b || typeof b !== 'object') continue;
      if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
        const text = b.text.trim();
        this.lastText = text;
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
        this.pending.set(item.id, item);
        this.push(item);
        this.toolCalls++;
        this.lastAction = title;
        this.trackFiles(name, input, at);
      }
    }
  }

  private trackFiles(name: string, input: Json, at?: number) {
    const p: string = typeof input?.file_path === 'string' ? input.file_path : typeof input?.notebook_path === 'string' ? input.notebook_path : '';
    if (!p) return;
    if (IMAGE_RE.test(p) && (name === 'Read' || name === 'Write')) {
      this.images.set(p, { path: p, display: this.rel(p), lastAt: at, op: name === 'Read' ? 'read' : 'write' });
    }
    if (name === 'Write' || name === 'Edit' || name === 'NotebookEdit') {
      const f = this.files.get(p) ?? { path: p, display: this.rel(p), ops: [], count: 0 };
      const op = name === 'Write' ? 'write' : 'edit';
      if (!f.ops.includes(op)) f.ops.push(op);
      f.count++;
      f.lastAt = at;
      this.files.set(p, f);
    }
  }
}
