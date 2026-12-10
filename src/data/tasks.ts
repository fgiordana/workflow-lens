// Background tasks of one session, folded from its transcript records (and those of its
// Agent-tool agents): shell commands started with Bash run_in_background (or moved to the
// background), Monitors, plus the status of background agents (`a…` ids) and workflows (`w…`)
// that Claude Code reports with <task-notification> messages. No VS Code dependency.
//
// Shapes (internal to Claude Code, may change; everything is parsed defensively):
//   assistant tool_use Bash {command, description, run_in_background} / Monitor {command,
//     description, timeout_ms, persistent} / TaskStop {task_id} (applied once its result succeeds)
//     / Workflow {script | name | scriptPath, args, resumeFromRunId} (its args, kept with the launch)
//   user tool_result + toolUseResult {backgroundTaskId, backgroundOutputPath}   (Bash)
//                                    {taskId, timeoutMs, persistent}            (Monitor)
//                                    {task_id, task_type, message}              (TaskStop)
//                                    {isAsync, agentId, outputFile}             (async Agent)
//                                    {taskId, runId, taskType:"local_workflow"} (Workflow)
//   attachment task_status {taskId, taskType, description, status, outputFilePath, shell}
//   notifications: queue-operation enqueue {content}, attachment queued_command {prompt,
//     commandMode:"task-notification"}, and user messages whose text is the notification.
import * as fs from 'node:fs';
import type { BackgroundTaskView, TaskEvent, TaskKind, TaskStatus } from '../shared/protocol';
import { AGENT_ID_RE, RUN_ID_RE, TASK_ID_RE, isTaskOutputPath } from '../../bridge/claude-layout.mjs';

export { TASK_ID_RE };

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const MAX_COMMAND = 4000;
const MAX_TEXT = 1000;
/** Bash / Monitor tool calls waiting for their result (only a background launch is kept). */
const MAX_PENDING = 64;
const MAX_SEEN = 20_000;
/** Monitor events kept per task (the newest); older ones are counted in `eventsDropped`. */
export const MAX_EVENT_LOG = 200;
/** A Workflow call's args are kept (as compact JSON) up to this size; larger ones are only flagged. */
export const MAX_ARGS_JSON = 64 * 1024;

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);
const str = (v: unknown, n = MAX_TEXT): string | undefined => (typeof v === 'string' && v ? clip(v, n) : undefined);
const tsOf = (v: unknown): number | undefined => {
  if (typeof v !== 'string') return undefined;
  const t = Date.parse(v);
  return isFinite(t) ? t : undefined;
};

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((b: Json) => (typeof b === 'string' ? b : b && typeof b === 'object' && typeof b.text === 'string' ? b.text : ''))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

const XML_ENTITIES: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'", '#39': "'" };
const unescapeXml = (s: string) => s.replace(/&(lt|gt|amp|quot|apos|#39);/g, (_, e: string) => XML_ENTITIES[e]);

// ---------------------------------------------------------------- notifications

export interface TaskNotification {
  /** Usually one id; Claude Code's "didn't finish before the previous session ended" summary lists several. */
  taskIds: string[];
  toolUseId?: string;
  outputFile?: string;
  /** completed | failed | killed | stopped; absent for a Monitor event. */
  status?: string;
  summary?: string;
  /** A Monitor event line (or the exit line when the stream ends). */
  event?: string;
  /** An agent's or workflow's final message. */
  result?: string;
  note?: string;
  usage?: { tokens?: number; toolUses?: number; durationMs?: number };
}

/** Cuts the first `<name>…</name>` block (up to the last closing tag) out of the text. */
function cutBlock(body: string, name: string): { body: string; value?: string } {
  const open = `<${name}>`;
  const close = `</${name}>`;
  const s = body.indexOf(open);
  if (s < 0) return { body };
  const e = body.lastIndexOf(close);
  if (e < s) return { body: body.slice(0, s), value: body.slice(s + open.length) };
  return { body: body.slice(0, s) + body.slice(e + close.length), value: body.slice(s + open.length, e) };
}

/** Parses one `<task-notification>` message; undefined when there is none or it names no valid task id. */
export function parseTaskNotification(text: unknown): TaskNotification | undefined {
  if (typeof text !== 'string') return undefined;
  const start = text.indexOf('<task-notification>');
  if (start < 0) return undefined;
  const end = text.lastIndexOf('</task-notification>');
  let body = text.slice(start + '<task-notification>'.length, end > start ? end : undefined);
  // The result (an agent's final message) and a Monitor event are free text that may contain
  // anything tag-like: take them out before reading the header tags.
  const r = cutBlock(body, 'result');
  body = r.body;
  const ev = cutBlock(body, 'event');
  body = ev.body;
  const tag = (name: string): string | undefined => {
    const m = body.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`));
    const v = m ? unescapeXml(m[1]).trim() : '';
    return v || undefined;
  };
  const taskIds = [...body.matchAll(/<task-id>([^<]*)<\/task-id>/g)].map((m) => m[1].trim()).filter((id) => TASK_ID_RE.test(id));
  if (!taskIds.length) return undefined;
  const n: TaskNotification = { taskIds: [...new Set(taskIds)] };
  n.toolUseId = tag('tool-use-id');
  n.outputFile = tag('output-file');
  n.status = tag('status')?.toLowerCase();
  n.summary = tag('summary');
  n.note = tag('note');
  if (ev.value !== undefined) n.event = clip(unescapeXml(ev.value).trim(), MAX_TEXT);
  if (r.value !== undefined) n.result = clip(r.value.trim(), 20_000);
  const usage = tag('usage');
  if (usage) {
    const num = (k: string) => {
      const m = usage.match(new RegExp(`<${k}>(\\d+)</${k}>`));
      return m ? Number(m[1]) : undefined;
    };
    n.usage = { tokens: num('subagent_tokens') ?? num('total_tokens'), toolUses: num('tool_uses'), durationMs: num('duration_ms') };
  }
  return n;
}

/** Exit code from a summary such as `… completed (exit code 0)` or `… failed with exit code 1`. */
export function exitCodeOf(summary?: string): number | undefined {
  const m = summary?.match(/exit code (-?\d+)\)?\s*$/);
  return m ? Number(m[1]) : undefined;
}

/** The quoted description in a summary: `Background command "Run tests" completed (exit code 0)` -> `Run tests`. */
export function describeSummary(summary?: string): string | undefined {
  const m = summary?.match(/^(?:Background command|Background workflow|Dynamic workflow|Monitor event:|Monitor|Agent) "(.*)"(?:\s|$)/s);
  return m ? m[1] : undefined;
}

const kindOfSummary = (summary?: string): TaskKind | undefined =>
  !summary ? undefined : /^Monitor\b/.test(summary) ? 'monitor' : /^Background (?:command|shell)/.test(summary) ? 'bash' : undefined;

const TERMINAL = new Set(['completed', 'failed', 'killed', 'stopped']);
const ORPHANED_RE = /didn'?t finish before the previous session ended/i;

// ---------------------------------------------------------------- tracker

export interface TaskRecord {
  id: string;
  kind: TaskKind;
  ownerAgentId?: string;
  toolUseId?: string;
  description?: string;
  command?: string;
  /** As written in the records; validate with checkTaskOutputPath before touching it. */
  outputPath?: string;
  /** Terminal status from a notification or a task_status snapshot. */
  status?: string;
  exitCode?: number;
  summary?: string;
  startedAt?: number;
  endedAt?: number;
  lastActivity?: number;
  events: number;
  lastEvent?: string;
  /** The events Claude was told about, oldest first, at most MAX_EVENT_LOG (with the end-of-stream line, if any). */
  eventLog: TaskEvent[];
  eventsDropped: number;
  /** Working directory recorded with the launching tool call. */
  cwd?: string;
  persistent?: boolean;
  expiresAt?: number;
  stopRequested?: boolean;
}

/** What the session knows about a background agent (`a…`) from notifications and snapshots. */
export interface AgentTaskState {
  status?: string;
  summary?: string;
  at?: number;
  usage?: TaskNotification['usage'];
}

/** An Agent tool call's result, by agent id. */
export interface AgentLaunch {
  agentId: string;
  toolUseId?: string;
  at?: number;
  async: boolean;
  /** A foreground agent returned (its tool_result arrived). */
  returned?: boolean;
  isError?: boolean;
}

export interface WorkflowTaskState {
  taskId: string;
  runId?: string;
  toolUseId?: string;
  status?: string;
  summary?: string;
  at?: number;
  /** When the Workflow call's launch result was recorded (every launch, resumes included, gets its own task id). */
  launchedAt?: number;
  stopRequested?: boolean;
  /** What the Workflow call passed, when its tool_use was read. */
  input?: WorkflowLaunchInput;
}

/** The args a Workflow call passed (the `args` input: any JSON value). */
export interface WorkflowLaunchInput {
  hasArgs: boolean;
  /** A resume (`resumeFromRunId`): it reuses the run's own args, so it says nothing about them. */
  resume?: boolean;
  /** Compact JSON of the args; undefined without args or when they are larger than MAX_ARGS_JSON (`tooLarge`). */
  argsJson?: string;
  tooLarge?: boolean;
}

/** What a run's fresh launch passed as args: `json` (undefined: none). */
export interface RunArgs {
  json?: string;
  tooLarge?: boolean;
}

/** The args part of a Workflow tool_use input. */
export function launchInput(input: Json): WorkflowLaunchInput {
  const resume = !!input && typeof input === 'object' && typeof input.resumeFromRunId === 'string' && input.resumeFromRunId !== '';
  const out = launchArgs(input);
  return resume ? { ...out, resume: true } : out;
}

function launchArgs(input: Json): WorkflowLaunchInput {
  if (!input || typeof input !== 'object' || !('args' in input) || input.args === undefined) return { hasArgs: false };
  let json: string | undefined;
  try {
    json = JSON.stringify(input.args);
  } catch {
    json = undefined;
  }
  if (json === undefined) return { hasArgs: false };
  return json.length > MAX_ARGS_JSON ? { hasArgs: true, tooLarge: true } : { hasArgs: true, argsJson: json };
}

interface PendingLaunch {
  kind: TaskKind;
  command?: string;
  description?: string;
  at?: number;
  timeoutMs?: number;
  persistent?: boolean;
  /** Bash with input.run_in_background === true. */
  background?: boolean;
  cwd?: string;
}

/** The launch message of a background Bash command (only trusted as a fallback, see onToolResult). */
const BG_LAUNCH_RE = /^Command running in background with ID: ([a-z0-9]+)\.(?:\s*Output is being written to: (\S+?\.output))?/;

export class BackgroundTaskTracker {
  readonly tasks = new Map<string, TaskRecord>();
  /** Background agents by agent id. */
  readonly agentTasks = new Map<string, AgentTaskState>();
  readonly agentLaunches = new Map<string, AgentLaunch>();
  /** tool_use ids of Agent calls whose (non-async) result arrived. */
  readonly returnedToolUses = new Map<string, { at?: number; isError: boolean; interrupted: boolean }>();
  /** Workflow launches by task id. */
  readonly workflowTasks = new Map<string, WorkflowTaskState>();
  private pending = new Map<string, PendingLaunch>();
  /** TaskStop / KillShell calls waiting for their result: tool_use id -> task id. */
  private pendingStops = new Map<string, string>();
  /** Workflow calls waiting for their launch result: tool_use id -> what they passed. */
  private pendingWorkflows = new Map<string, WorkflowLaunchInput>();
  private seen = new Set<string>();

  /** Folds one transcript record in. `ownerAgentId` is set for an Agent-tool agent's transcript. Returns true when anything changed. */
  ingest(e: Json, ownerAgentId?: string): boolean {
    if (!e || typeof e !== 'object') return false;
    const at = tsOf(e.timestamp);
    try {
      switch (e.type) {
        case 'assistant':
          return this.onAssistant(e.message, at, str(e.cwd, 1000));
        case 'user':
          return this.onUser(e, at, ownerAgentId);
        case 'attachment':
          return this.onAttachment(e.attachment, at, ownerAgentId);
        case 'queue-operation':
          return e.operation === 'enqueue' ? this.onNotification(textOf(e.content), at, ownerAgentId) : false;
      }
    } catch {
      /* unexpected shape: ignore the record */
    }
    return false;
  }

  /**
   * A run's args: those its fresh launch passed (`{}`: none). Undefined when that launch was not
   * read: resumes (`resumeFromRunId`) reuse the run's args and say nothing about them.
   */
  runArgsOf(runId: string): RunArgs | undefined {
    let best: WorkflowTaskState | undefined;
    for (const w of this.workflowTasks.values()) {
      if (w.runId !== runId || !w.input || w.input.resume) continue;
      if (!best || (w.launchedAt ?? 0) >= (best.launchedAt ?? 0)) best = w;
    }
    if (!best?.input) return undefined;
    return best.input.hasArgs ? { json: best.input.argsJson, tooLarge: best.input.tooLarge } : {};
  }

  /** Workflow task id of a run (its latest launch), when a launch was seen. */
  workflowTaskOf(runId: string): string | undefined {
    let best: WorkflowTaskState | undefined;
    for (const w of this.workflowTasks.values()) {
      if (w.runId === runId && (!best || (w.launchedAt ?? 0) >= (best.launchedAt ?? 0))) best = w;
    }
    return best?.taskId;
  }

  /** Remembers Bash / Monitor / TaskStop calls until their results arrive (nothing visible changes yet). */
  private onAssistant(msg: Json, at?: number, cwd?: string): boolean {
    if (!msg || !Array.isArray(msg.content)) return false;
    for (const b of msg.content) {
      if (!b || b.type !== 'tool_use' || typeof b.id !== 'string') continue;
      const input = b.input && typeof b.input === 'object' ? b.input : {};
      if (b.name === 'Bash' || b.name === 'Monitor') {
        this.pending.set(b.id, {
          kind: b.name === 'Bash' ? 'bash' : 'monitor',
          command: str(input.command, MAX_COMMAND),
          description: str(input.description, 300),
          at,
          timeoutMs: typeof input.timeout_ms === 'number' ? input.timeout_ms : undefined,
          persistent: typeof input.persistent === 'boolean' ? input.persistent : undefined,
          background: b.name === 'Bash' && input.run_in_background === true,
          cwd,
        });
        if (this.pending.size > MAX_PENDING) this.pending.delete(this.pending.keys().next().value!);
      } else if (b.name === 'Workflow') {
        this.pendingWorkflows.set(b.id, launchInput(input));
        if (this.pendingWorkflows.size > MAX_PENDING) this.pendingWorkflows.delete(this.pendingWorkflows.keys().next().value!);
      } else if (b.name === 'TaskStop' || b.name === 'KillShell' || b.name === 'KillBash') {
        // The stop only counts once its result arrives without an error (wrong id, already exited, …).
        const id = input.task_id ?? input.shell_id ?? input.bash_id;
        if (typeof id === 'string' && TASK_ID_RE.test(id)) {
          this.pendingStops.set(b.id, id);
          if (this.pendingStops.size > MAX_PENDING) this.pendingStops.delete(this.pendingStops.keys().next().value!);
        }
      }
    }
    return false;
  }

  private onUser(e: Json, at: number | undefined, owner?: string): boolean {
    const content = e.message?.content;
    if (typeof content === 'string') return content.includes('<task-notification>') ? this.onNotification(content, at, owner) : false;
    if (!Array.isArray(content)) return false;
    const tur = e.toolUseResult && typeof e.toolUseResult === 'object' && !Array.isArray(e.toolUseResult) ? e.toolUseResult : undefined;
    let changed = false;
    for (const b of content) {
      if (!b || typeof b !== 'object') continue;
      if (b.type === 'text' && typeof b.text === 'string' && b.text.includes('<task-notification>')) {
        changed = this.onNotification(b.text, at, owner) || changed;
        continue;
      }
      if (b.type !== 'tool_result') continue;
      const toolUseId = typeof b.tool_use_id === 'string' ? b.tool_use_id : undefined;
      const text = textOf(b.content);
      const isError = b.is_error === true || text.startsWith('<tool_use_error>');
      changed = this.onToolResult(toolUseId, tur, text, isError, at, owner) || changed;
      if (toolUseId) {
        const stop = this.pendingStops.get(toolUseId);
        if (stop !== undefined && !isError) changed = this.stopRequested(stop, at) || changed;
        this.pending.delete(toolUseId);
        this.pendingStops.delete(toolUseId);
        this.pendingWorkflows.delete(toolUseId);
      }
    }
    return changed;
  }

  private onToolResult(toolUseId: string | undefined, tur: Json, text: string, isError: boolean, at: number | undefined, owner?: string): boolean {
    const launch = toolUseId ? this.pending.get(toolUseId) : undefined;
    // Bash in the background (run_in_background, or moved there while running). The structured
    // result is authoritative whenever there is one: any tool output (a grep over a transcript,
    // an agent's report) can quote the launch message. The text is only read when the record
    // has no structured result, for a Bash call made with run_in_background, at its very start.
    let bgId: string | undefined;
    let bgOut: string | undefined;
    if (tur) {
      bgId = typeof tur.backgroundTaskId === 'string' ? tur.backgroundTaskId : undefined;
      bgOut = typeof tur.backgroundOutputPath === 'string' ? tur.backgroundOutputPath : undefined;
    } else if (launch?.kind === 'bash' && launch.background && !isError) {
      const m = BG_LAUNCH_RE.exec(text);
      if (m) [bgId, bgOut] = [m[1], m[2]];
    }
    if (bgId && TASK_ID_RE.test(bgId)) {
      const t = this.task(bgId, owner, launch?.kind === 'monitor' ? 'monitor' : 'bash');
      this.applyLaunch(t, launch, toolUseId, at);
      t.outputPath ??= bgOut;
      return true;
    }
    // Monitor
    let monId: string | undefined = tur && typeof tur.taskId === 'string' && ('persistent' in tur || 'timeoutMs' in tur) && tur.taskType !== 'local_workflow' ? tur.taskId : undefined;
    if (!monId && launch?.kind === 'monitor') monId = text.match(/^Monitor started \(task ([a-z0-9]+)/)?.[1];
    if (monId && TASK_ID_RE.test(monId)) {
      const t = this.task(monId, owner, 'monitor');
      t.kind = 'monitor';
      this.applyLaunch(t, launch, toolUseId, at);
      const timeoutMs = typeof tur?.timeoutMs === 'number' ? tur.timeoutMs : launch?.timeoutMs;
      t.persistent = typeof tur?.persistent === 'boolean' ? tur.persistent : launch?.persistent ?? false;
      if (!t.persistent && timeoutMs && timeoutMs > 0 && at) t.expiresAt = at + timeoutMs;
      return true;
    }
    if (!tur) return false;
    // TaskStop (its result names the stopped task)
    if (typeof tur.task_id === 'string' && typeof tur.task_type === 'string' && TASK_ID_RE.test(tur.task_id) && !isError) {
      return this.stopRequested(tur.task_id, at);
    }
    // Workflow launch
    if (tur.taskType === 'local_workflow' && typeof tur.taskId === 'string' && TASK_ID_RE.test(tur.taskId)) {
      const w = this.workflow(tur.taskId);
      if (typeof tur.runId === 'string' && RUN_ID_RE.test(tur.runId)) w.runId = tur.runId;
      w.toolUseId ??= toolUseId;
      w.at ??= at;
      w.launchedAt ??= at;
      const input = toolUseId ? this.pendingWorkflows.get(toolUseId) : undefined;
      if (input) w.input ??= input;
      return true;
    }
    // Agent tool
    if (typeof tur.agentId === 'string' && AGENT_ID_RE.test(tur.agentId)) {
      const async = tur.isAsync === true;
      const prev = this.agentLaunches.get(tur.agentId);
      this.agentLaunches.set(tur.agentId, {
        agentId: tur.agentId,
        toolUseId: toolUseId ?? prev?.toolUseId,
        at: prev?.at ?? at,
        async: async || !!prev?.async,
        returned: !async || prev?.returned,
        isError: !async ? isError : prev?.isError,
      });
      if (!async && toolUseId) this.returnedToolUses.set(toolUseId, { at, isError, interrupted: isError && /interrupted/i.test(text) });
      return true;
    }
    return false;
  }

  private applyLaunch(t: TaskRecord, launch: PendingLaunch | undefined, toolUseId: string | undefined, at?: number) {
    t.toolUseId ??= toolUseId;
    if (launch) {
      t.command ??= launch.command;
      t.description ??= launch.description;
      t.cwd ??= launch.cwd;
    }
    t.startedAt ??= launch?.at ?? at;
    this.touch(t, at);
  }

  private onAttachment(a: Json, at: number | undefined, owner?: string): boolean {
    if (!a || typeof a !== 'object') return false;
    if (a.type === 'queued_command') {
      const text = textOf(a.prompt);
      return a.commandMode === 'task-notification' || text.includes('<task-notification>') ? this.onNotification(text, at, owner) : false;
    }
    if (a.type !== 'task_status' || typeof a.taskId !== 'string' || !TASK_ID_RE.test(a.taskId)) return false;
    const status = typeof a.status === 'string' ? a.status.toLowerCase() : undefined;
    if (a.taskType === 'local_agent') {
      const s = this.agentTasks.get(a.taskId) ?? {};
      if (status && TERMINAL.has(status) && !s.status) {
        s.status = status;
        s.at = at;
      }
      this.agentTasks.set(a.taskId, s);
      return true;
    }
    if (a.taskType === 'local_workflow') {
      const w = this.workflow(a.taskId);
      if (status && TERMINAL.has(status) && !w.status) {
        w.status = status;
        w.at = at;
      }
      return true;
    }
    const shell = a.shell && typeof a.shell === 'object' ? a.shell : {};
    const t = this.task(a.taskId, owner, shell.kind === 'monitor' ? 'monitor' : a.taskType === 'local_bash' ? 'bash' : 'other');
    if (shell.kind === 'monitor') t.kind = 'monitor';
    t.description ??= str(a.description, 300);
    t.command ??= str(shell.command, MAX_COMMAND);
    t.toolUseId ??= typeof shell.toolUseId === 'string' ? shell.toolUseId : undefined;
    t.outputPath ??= typeof a.outputFilePath === 'string' ? a.outputFilePath : undefined;
    t.startedAt ??= at;
    if (status && TERMINAL.has(status) && !t.status) {
      t.status = status;
      t.endedAt ??= at;
    }
    this.touch(t, at);
    return true;
  }

  private onNotification(text: string, at: number | undefined, owner?: string): boolean {
    const n = parseTaskNotification(text);
    if (!n) return false;
    // The same notification is recorded when queued, when attached and when delivered.
    const key = [n.taskIds.join(','), n.status ?? '', n.summary ?? '', (n.event ?? '').slice(0, 80)].join('|');
    if (this.seen.has(key)) return false;
    if (this.seen.size > MAX_SEEN) this.seen.clear();
    this.seen.add(key);
    const single = n.taskIds.length === 1;
    const orphaned = !!n.summary && ORPHANED_RE.test(n.summary);
    const status = orphaned ? 'stopped' : n.status && TERMINAL.has(n.status) ? n.status : undefined;
    for (const id of n.taskIds) {
      if (id.startsWith('a')) {
        const s = this.agentTasks.get(id) ?? {};
        if (status) {
          s.status = status;
          s.summary = n.summary;
          s.at = at;
        }
        if (n.usage) s.usage = n.usage;
        this.agentTasks.set(id, s);
        continue;
      }
      if (id.startsWith('w')) {
        const w = this.workflow(id);
        if (status) {
          w.status = status;
          w.summary = n.summary;
          w.at = at;
        }
        w.toolUseId ??= n.toolUseId;
        if (!w.runId) {
          const id = n.summary?.match(/\(run (wf_[a-z0-9-]+)\)/)?.[1];
          if (id && RUN_ID_RE.test(id)) w.runId = id;
        }
        continue;
      }
      const t = this.task(id, owner, kindOfSummary(n.summary) ?? 'other');
      if (t.kind === 'other') t.kind = kindOfSummary(n.summary) ?? 'other';
      if (single) {
        t.toolUseId ??= n.toolUseId;
        t.outputPath ??= n.outputFile;
        t.description ??= describeSummary(n.summary);
      }
      t.startedAt ??= at;
      if (n.event !== undefined) {
        if (!n.status) t.events++;
        t.lastEvent = n.event;
        t.eventLog.push({ at, text: n.event, ...(n.status ? { end: true } : {}) });
        if (t.eventLog.length > MAX_EVENT_LOG) {
          t.eventLog.shift();
          t.eventsDropped++;
        }
      }
      if (status) {
        // A later notification can follow a resumed session; the latest terminal one wins.
        t.status = status;
        t.summary = single ? n.summary : t.summary ?? n.summary;
        t.exitCode = single ? exitCodeOf(n.summary) ?? t.exitCode : t.exitCode;
        t.endedAt = at ?? t.endedAt;
      }
      this.touch(t, at);
    }
    return true;
  }

  private stopRequested(id: string, at?: number): boolean {
    if (id.startsWith('w')) {
      const w = this.workflow(id);
      if (w.stopRequested) return false;
      w.stopRequested = true;
      return true;
    }
    if (id.startsWith('a')) return false;
    const t = this.tasks.get(id);
    if (!t || t.stopRequested) return false;
    t.stopRequested = true;
    this.touch(t, at);
    return true;
  }

  private task(id: string, owner: string | undefined, kind: TaskKind): TaskRecord {
    let t = this.tasks.get(id);
    if (!t) {
      t = { id, kind, events: 0, eventLog: [], eventsDropped: 0, ownerAgentId: owner };
      this.tasks.set(id, t);
    }
    return t;
  }

  private workflow(id: string): WorkflowTaskState {
    let w = this.workflowTasks.get(id);
    if (!w) {
      w = { taskId: id };
      this.workflowTasks.set(id, w);
    }
    return w;
  }

  private touch(t: TaskRecord, at?: number) {
    if (at && (t.lastActivity === undefined || at > t.lastActivity)) t.lastActivity = at;
  }
}

/**
 * Status of a background task:
 *  1. a terminal notification (a `completed` command with a non-zero exit code is `failed`);
 *  2. "didn't finish before the previous session ended" -> stopped; a TaskStop -> killed;
 *  3. a non-persistent Monitor past its expiry -> expired;
 *  4. otherwise running while the session is live, else unknown.
 */
export function taskStatus(t: TaskRecord, live: boolean, now: number): TaskStatus {
  switch (t.status) {
    case 'completed':
      return t.exitCode !== undefined && t.exitCode !== 0 ? 'failed' : 'completed';
    case 'failed':
      return 'failed';
    case 'killed':
      return 'killed';
    case 'stopped':
      return 'stopped';
  }
  if (t.summary && ORPHANED_RE.test(t.summary)) return 'stopped';
  if (t.stopRequested) return 'killed';
  if (t.kind === 'monitor' && !t.persistent && t.expiresAt && now > t.expiresAt) return 'expired';
  return live ? 'running' : 'unknown';
}

export function taskView(t: TaskRecord, ctx: { sessionId: string; project: string; live: boolean; now: number; outputSize?: number; outputMtime?: number; ownerLabel?: string }): BackgroundTaskView {
  const status = taskStatus(t, ctx.live, ctx.now);
  const ended = status !== 'running' && status !== 'unknown';
  return {
    id: t.id,
    kind: t.kind,
    sessionId: ctx.sessionId,
    project: ctx.project,
    ownerAgentId: t.ownerAgentId,
    ownerLabel: ctx.ownerLabel,
    toolUseId: t.toolUseId,
    description: t.description,
    command: t.command,
    status,
    exitCode: t.exitCode,
    summary: t.summary,
    startedAt: t.startedAt,
    endedAt: ended ? t.endedAt ?? (status === 'expired' ? t.expiresAt : undefined) ?? t.lastActivity : undefined,
    lastActivity: t.lastActivity,
    events: t.events,
    lastEvent: t.lastEvent,
    outputSize: ctx.outputSize,
    outputMtime: ctx.outputSize !== undefined ? ctx.outputMtime : undefined,
    expiresAt: t.expiresAt,
    launchTool: t.kind === 'monitor' ? 'Monitor' : t.kind === 'bash' ? 'Bash' : undefined,
    cwd: t.cwd,
    eventLog: t.eventLog.length ? t.eventLog.slice() : undefined,
    eventsDropped: t.eventsDropped || undefined,
  };
}

/**
 * Validates a task output path taken from a transcript before it is read or opened: absolute
 * and normalized, `<…>/<sessionId>/tasks/<taskId>.output`, and a regular file (not a symlink:
 * an agent's output file is a symlink to its transcript). Returns the path, or undefined.
 */
export function checkTaskOutputPath(p: unknown, sessionId: string, taskId: string): string | undefined {
  if (!isTaskOutputPath(p, sessionId, taskId)) return undefined;
  try {
    const st = fs.lstatSync(p);
    return st.isFile() && !st.isSymbolicLink() ? p : undefined;
  } catch {
    return undefined;
  }
}
