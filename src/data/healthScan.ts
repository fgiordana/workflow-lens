// The Health section's transcript scanner (no VS Code dependency): finds problems, hook runs and
// MCP connection records in the transcripts of the projects in scope, incrementally.
//
// Each file is read once from the start and then only what is appended (per-file offset, line
// count and inode; a file that shrinks or is replaced is read again). Reads share a byte budget
// per step, newest files first, so a large backlog is read across several steps. Lines are matched
// on raw bytes first: only the few that can hold a record of interest are decoded and parsed (tool
// calls are indexed from their first bytes without parsing, so a failed call's input can be read
// back later from its line). Lines of Claude Code's request copies (api-request-blob) are skipped.
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { HookRunStatus, ProblemKind } from '../shared/health';
import { splitMcpTool } from '../shared/health';
import { SESSION_ID_RE, agentIdOfFile, listSessionDirs, runsDirOf, sessionAgentsDir, sessionIdOfTranscript, RUN_ID_RE } from '../../bridge/claude-layout.mjs';
import { MAX_RULE_COMMAND, classifyApiError, classifyToolError, exampleId, inputSummary, keyLine, normalizeMessage, textOf, type ProblemEvent } from './problems';
import { redactText, redactUrl } from './redact';

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

/** A hook run found in a transcript (an attachment, or one hook of a stop_hook_summary). */
export interface HookRunEvent {
  event: string;
  hookName?: string;
  command?: string;
  status: HookRunStatus;
  exitCode?: number;
  durationMs?: number;
  output?: string;
  at?: number;
  project: string;
  sessionId?: string;
  file: string;
  line: number;
  /** The same record seen again (a resumed or forked session copies earlier records) has the same key. */
  key?: string;
  /** exampleId(file, line), computed once. */
  id?: string;
}

/** What a transcript says about MCP servers at one point (only the parts that mention MCP). */
export interface McpRecord {
  at?: number;
  project: string;
  sessionId?: string;
  cwd?: string;
  /** MCP tool names offered from here on, and withdrawn. */
  added?: string[];
  removed?: string[];
  failed?: Array<{ name: string; code?: string; error?: string }>;
  needsAuth?: string[];
  pending?: string[];
  /** Servers whose instructions were added (they connected). */
  instructions?: string[];
  file: string;
  line: number;
}

/** A call of an MCP tool (counted per server). */
export interface McpCall {
  tool: string;
  at?: number;
  /** The tool call's id: the same call in a subagent's transcript and in its parent's progress records is counted once. */
  key?: string;
}

export interface FileMeta {
  project: string;
  sessionId?: string;
  agentId?: string;
}

const NL = 0x0a;
const CHUNK = 4 * 1024 * 1024;
const MAX_LINE = 64 * 1024 * 1024;
/** Lines longer than this are not parsed (huge tool results; the error text is never that long). */
const MAX_PARSE = 16 * 1024 * 1024;
/** A failed call's input is read back from its line only when the line is smaller than this. */
const MAX_USE_LINE = 4 * 1024 * 1024;
const MAX_USES = 500;
const MAX_EVENTS_PER_FILE = 3000;
const MAX_CALLS_PER_FILE = 5000;
const MAX_MESSAGE = 1200;
/** Error text is clipped to this before it is redacted (the message shown is shorter still). */
const MAX_REDACT_MESSAGE = 2000;
const MAX_OUTPUT = 800;
const BLOB_PREFIX = Buffer.from('{"type":"api-request-blob"');
const USE_NEEDLE = Buffer.from('"type":"tool_use","id":"');
/** Byte patterns of the lines worth parsing. */
const NEEDLES = [
  '"is_error":true',
  '"toolDenialKind":"',
  '"subtype":"api_error"',
  '"isApiErrorMessage":true',
  '"attachment":{"type":"hook_',
  '"attachment":{"type":"async_hook_response"',
  '"subtype":"stop_hook_summary"',
  '"type":"deferred_tools_delta"',
  '"type":"mcp_instructions_delta"',
].map((s) => Buffer.from(s));

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);
const num = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? x : typeof x === 'string' && /^\d+$/.test(x) ? Number(x) : undefined);
const str = (x: unknown, n = 2000) => (typeof x === 'string' ? x.slice(0, n) : undefined);
const timeOf = (o: Json) => {
  const t = typeof o?.timestamp === 'string' ? Date.parse(o.timestamp) : NaN;
  return Number.isFinite(t) ? t : undefined;
};
const strList = (x: unknown, max = 2000): string[] => (Array.isArray(x) ? x.filter((v): v is string => typeof v === 'string').slice(0, max) : []);

interface UseRef {
  off: number;
  len: number;
  name: string;
}

/** One transcript's reading state and what was found in it. */
export class TranscriptState {
  ino = 0;
  size = -1;
  mtime = 0;
  /** Bytes consumed (complete lines, plus the carried partial line). */
  offset = 0;
  /** Complete lines before `offset - partial.length`. */
  lines = 0;
  partial: Buffer = Buffer.alloc(0);
  skipping = false;
  error?: string;
  readonly uses = new Map<string, UseRef>();
  problems: ProblemEvent[] = [];
  hookRuns: HookRunEvent[] = [];
  mcp: McpRecord[] = [];
  calls: McpCall[] = [];
  /** Records were dropped because of the per-file bounds. */
  capped = false;

  constructor(
    readonly file: string,
    readonly meta: FileMeta,
  ) {}

  reset(ino: number) {
    this.ino = ino;
    this.offset = 0;
    this.lines = 0;
    this.partial = Buffer.alloc(0);
    this.skipping = false;
    this.uses.clear();
    this.problems = [];
    this.hookRuns = [];
    this.mcp = [];
    this.calls = [];
    this.capped = false;
  }

  get done(): boolean {
    return this.size >= 0 && this.offset >= this.size;
  }
}

export interface Budget {
  left: number;
}

/**
 * Reads what was appended to a transcript since the last call, within the budget. Returns true
 * when anything was read (or the file was reset).
 */
export function readTranscript(t: TranscriptState, budget: Budget): boolean {
  let st: fs.Stats;
  try {
    st = fs.statSync(t.file);
  } catch (e) {
    t.size = -1;
    t.error = (e as NodeJS.ErrnoException).code ?? 'ENOENT';
    return false;
  }
  let changed = false;
  t.error = undefined;
  if (!st.isFile()) {
    t.error = 'not a file';
    return false;
  }
  if (st.ino !== t.ino || st.size < t.offset) {
    t.reset(st.ino);
    changed = true;
  }
  t.size = st.size;
  t.mtime = st.mtimeMs;
  if (t.offset >= st.size || budget.left <= 0) return changed;
  let fd: number | undefined;
  try {
    fd = fs.openSync(t.file, 'r');
    while (t.offset < st.size && budget.left > 0) {
      const len = Math.min(CHUNK, st.size - t.offset, Math.max(budget.left, 64 * 1024));
      const buf = Buffer.allocUnsafe(len);
      const n = fs.readSync(fd, buf, 0, len, t.offset);
      if (n <= 0) break;
      budget.left -= n;
      changed = true;
      const base = t.offset - t.partial.length;
      const data = t.partial.length ? Buffer.concat([t.partial, buf.subarray(0, n)]) : buf.subarray(0, n);
      t.offset += n;
      let start = 0;
      if (t.skipping) {
        const nl = data.indexOf(NL);
        if (nl < 0) {
          t.partial = Buffer.alloc(0);
          continue;
        }
        t.skipping = false;
        t.lines++;
        start = nl + 1;
      }
      const last = data.lastIndexOf(NL);
      if (last >= start) {
        processBlock(t, fd, data, start, last + 1, base);
        start = last + 1;
      }
      if (data.length - start > MAX_LINE) {
        t.partial = Buffer.alloc(0);
        t.skipping = true;
      } else {
        t.partial = start < data.length ? Buffer.from(data.subarray(start)) : Buffer.alloc(0);
      }
    }
    t.error = undefined;
  } catch (e) {
    t.error = (e as NodeJS.ErrnoException).code ?? 'EIO';
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
  return changed;
}

/** Counts newlines in [from, to). */
function countLines(data: Buffer, from: number, to: number): number {
  let n = 0;
  for (let i = data.indexOf(NL, from); i >= 0 && i < to; i = data.indexOf(NL, i + 1)) n++;
  return n;
}

/** Handles the complete lines in data[from, to) (to is just after a newline); `base` is data[0]'s file offset. */
function processBlock(t: TranscriptState, fd: number, data: Buffer, from: number, to: number, base: number) {
  // Positions of interesting lines: one entry per line start, with whether it needs parsing.
  const hits = new Map<number, { parse: boolean; uses: number[] }>();
  // The line around a match; hits on the same (possibly huge) line reuse it, so the work stays linear.
  let curStart = -1;
  let curEnd = -1;
  const lineStart = (pos: number) => {
    if (pos >= curStart && pos < curEnd) return curStart;
    const nl = data.lastIndexOf(NL, pos);
    curStart = nl < from ? from : nl + 1;
    const e = data.indexOf(NL, pos);
    curEnd = e < 0 ? data.length : e;
    return curStart;
  };
  for (const needle of NEEDLES) {
    for (let i = data.indexOf(needle, from); i >= 0 && i < to; i = data.indexOf(needle, i + needle.length)) {
      const s = lineStart(i);
      const h = hits.get(s);
      if (h) h.parse = true;
      else hits.set(s, { parse: true, uses: [] });
    }
  }
  for (let i = data.indexOf(USE_NEEDLE, from); i >= 0 && i < to; i = data.indexOf(USE_NEEDLE, i + USE_NEEDLE.length)) {
    const s = lineStart(i);
    const h = hits.get(s);
    if (h) h.uses.push(i);
    else hits.set(s, { parse: false, uses: [i] });
  }
  const starts = [...hits.keys()].sort((a, b) => a - b);
  let counted = from;
  let line = t.lines; // complete lines before `counted`
  for (const s of starts) {
    line += countLines(data, counted, s);
    counted = s;
    const end = data.indexOf(NL, s);
    if (end < 0 || end >= to) continue;
    if (end - s >= BLOB_PREFIX.length && data.compare(BLOB_PREFIX, 0, BLOB_PREFIX.length, s, s + BLOB_PREFIX.length) === 0) continue;
    const h = hits.get(s)!;
    const lineNo = line + 1;
    for (const u of h.uses) indexUse(t, data, u, s, end, base);
    if (!h.parse || end - s > MAX_PARSE) continue;
    let o: Json;
    try {
      o = JSON.parse(data.toString('utf8', s, end > s && data[end - 1] === 0x0d ? end - 1 : end));
    } catch {
      continue;
    }
    try {
      handleRecord(t, fd, o, lineNo);
    } catch {
      /* a record of an unexpected shape: skip it */
    }
  }
  t.lines = line + countLines(data, counted, to);
}

/** Remembers where a tool call is (its id, name and line), and counts MCP calls. */
function indexUse(t: TranscriptState, data: Buffer, pos: number, s: number, end: number, base: number) {
  const head = data.toString('utf8', pos + USE_NEEDLE.length, Math.min(end, pos + USE_NEEDLE.length + 400));
  const m = /^([A-Za-z0-9_-]{1,100})","name":"([^"\\]{1,200})"/.exec(head);
  if (!m) return;
  const [, id, name] = m;
  if (t.uses.has(id)) t.uses.delete(id);
  t.uses.set(id, { off: base + s, len: end - s, name });
  if (t.uses.size > MAX_USES) t.uses.delete(t.uses.keys().next().value!);
  if (name.startsWith('mcp__')) {
    if (t.calls.length >= MAX_CALLS_PER_FILE) {
      t.calls.shift();
      t.capped = true;
    }
    // The record's timestamp is near the end of its line.
    const tail = data.toString('utf8', Math.max(s, end - 400), end);
    const ts = /"timestamp":"([^"]{10,40})"/.exec(tail)?.[1];
    const at = ts ? Date.parse(ts) : NaN;
    t.calls.push({ tool: name, at: Number.isFinite(at) ? at : undefined, key: id });
  }
}

/** The tool call behind a tool result: its name, and its input read back from its line. */
function toolUse(t: TranscriptState, fd: number, id: string): { name?: string; input?: unknown } {
  const ref = t.uses.get(id);
  if (!ref) return {};
  if (ref.len > MAX_USE_LINE) return { name: ref.name };
  try {
    const buf = Buffer.allocUnsafe(ref.len);
    const n = fs.readSync(fd, buf, 0, ref.len, ref.off);
    const o = JSON.parse(buf.toString('utf8', 0, n));
    const blocks = Array.isArray(o?.message?.content) ? o.message.content : [];
    const b = blocks.find((x: Json) => x && x.type === 'tool_use' && x.id === id);
    return { name: typeof b?.name === 'string' ? b.name : ref.name, input: b?.input };
  } catch {
    return { name: ref.name };
  }
}

function pushBounded<T>(t: TranscriptState, list: T[], item: T) {
  if (list.length >= MAX_EVENTS_PER_FILE) {
    list.shift();
    t.capped = true;
  }
  list.push(item);
}

function problem(t: TranscriptState, line: number, at: number | undefined, p: Omit<ProblemEvent, 'project' | 'sessionId' | 'agentId' | 'file' | 'line' | 'at' | 'norm' | 'message' | 'id'> & { core: string; text: string }) {
  const { core, text, ...rest } = p;
  const message = clip(redactText(text, MAX_REDACT_MESSAGE).trim(), MAX_MESSAGE);
  const ev: ProblemEvent = {
    ...rest,
    norm: normalizeMessage(redactText(core, MAX_REDACT_MESSAGE)),
    message,
    at,
    project: t.meta.project,
    sessionId: t.meta.sessionId,
    agentId: t.meta.agentId,
    file: t.file,
    line,
    id: exampleId(t.file, line),
  };
  pushBounded(t, t.problems, ev);
}

const HOOK_FAIL_TYPES: Record<string, HookRunStatus> = {
  hook_non_blocking_error: 'failed',
  hook_error_during_execution: 'failed',
  hook_blocking_error: 'blocked',
  hook_stopped_continuation: 'blocked',
  hook_cancelled: 'cancelled',
};

/** One parsed record of interest. */
function handleRecord(t: TranscriptState, fd: number, o: Json, line: number) {
  if (!o || typeof o !== 'object') return;
  const at = timeOf(o);
  // Records copied into a resumed or forked session keep their uuid (and tool calls their id).
  const uuid = typeof o.uuid === 'string' && o.uuid ? o.uuid.slice(0, 100) : undefined;
  const key = (part?: string | number) => (uuid ? `r:${uuid}${part !== undefined ? `#${part}` : ''}` : undefined);
  const cwd = str(o.cwd, 1000);
  if (o.type === 'user' && Array.isArray(o.message?.content)) {
    const denial = typeof o.toolDenialKind === 'string' ? o.toolDenialKind : undefined;
    let index = -1;
    for (const b of o.message.content) {
      index++;
      if (!b || b.type !== 'tool_result' || b.is_error !== true) continue;
      const id = typeof b.tool_use_id === 'string' ? b.tool_use_id.slice(0, 100) : '';
      const use = id ? toolUse(t, fd, id) : {};
      const text = textOf(b.content) || (typeof o.toolUseResult === 'string' ? o.toolUseResult : '');
      const c = classifyToolError(text, use.name, denial);
      const input = use.input as Json;
      // A command too long for a rule is left out rather than clipped (a clipped one would give a rule for a cut word).
      const command = use.name === 'Bash' && typeof input?.command === 'string' && input.command.length <= MAX_RULE_COMMAND ? input.command : undefined;
      let domain: string | undefined;
      if (use.name === 'WebFetch' && typeof input?.url === 'string') {
        try {
          domain = new URL(input.url).hostname.toLowerCase();
        } catch {
          domain = undefined;
        }
      }
      const summary = inputSummary(use.name, use.input);
      const mcp = splitMcpTool(use.name);
      problem(t, line, at, {
        kind: c.kind,
        cls: c.cls,
        core: c.core,
        text,
        tool: use.name,
        server: mcp?.server,
        input: summary ? (use.name === 'WebFetch' ? redactUrl(summary) : redactText(summary)) : undefined,
        command,
        domain,
        host: c.host,
        path: c.path,
        hookEvent: c.hookEvent,
        denial,
        cwd,
        key: id ? `u:${id}` : key(index),
      });
    }
    return;
  }
  if ((o.type === 'system' && o.subtype === 'api_error') || (o.type === 'assistant' && o.isApiErrorMessage === true)) {
    const c = classifyApiError(o);
    const e = o.error && typeof o.error === 'object' ? o.error : undefined;
    const text = o.isApiErrorMessage ? textOf(o.message?.content) : [str(e?.formatted) ?? str(e?.message) ?? '', e?.connection?.message ? `(${str(e.connection.message, 300)})` : '', typeof o.retryAttempt === 'number' ? `attempt ${o.retryAttempt}${typeof o.maxRetries === 'number' ? ` of ${o.maxRetries}` : ''}` : ''].filter(Boolean).join(' ');
    problem(t, line, at, { kind: 'api', cls: c.cls, core: c.core, text, cwd, key: key() });
    return;
  }
  if (o.type === 'system' && o.subtype === 'stop_hook_summary') {
    const infos: Json[] = Array.isArray(o.hookInfos) ? o.hookInfos.slice(0, 100) : [];
    const failed = new Set(Array.isArray(o.failedHookErrorIndexes) ? o.failedHookErrorIndexes.filter((x: unknown) => typeof x === 'number') : []);
    const errors = Array.isArray(o.hookErrors) ? o.hookErrors.map((x: unknown) => (typeof x === 'string' ? x : x && typeof x === 'object' ? str((x as Json).error ?? (x as Json).message ?? JSON.stringify(x)) : undefined)).filter(Boolean) : [];
    const event = o.isSidechain === true && t.meta.agentId ? 'SubagentStop' : 'Stop';
    infos.forEach((h, i) => {
      const bad = failed.has(i);
      pushBounded(t, t.hookRuns, {
        event,
        command: str(h?.command),
        status: bad ? 'failed' : 'ok',
        durationMs: num(h?.durationMs),
        output: bad && errors.length ? clip(redactText(errors.join('\n'), MAX_REDACT_MESSAGE), MAX_OUTPUT) : undefined,
        at,
        project: t.meta.project,
        sessionId: t.meta.sessionId,
        file: t.file,
        line,
        key: key(i),
        id: exampleId(t.file, line),
      });
    });
    errors.slice(0, 10).forEach((err: unknown, i: number) => {
      problem(t, line, at, { kind: 'hook', cls: 'failed', core: keyLine(err as string), text: err as string, hookEvent: event, tool: event, cwd, key: key(`e${i}`) });
    });
    if (o.preventedContinuation === true) {
      problem(t, line, at, { kind: 'hook', cls: 'stopped', core: str(o.stopReason, 500) || 'A Stop hook prevented continuation', text: str(o.stopReason) || 'A Stop hook prevented Claude from continuing.', hookEvent: event, tool: event, cwd, key: key('p') });
    }
    return;
  }
  if (o.type !== 'attachment' || !o.attachment || typeof o.attachment !== 'object') return;
  const a = o.attachment;
  const type = typeof a.type === 'string' ? a.type : '';
  if (type.startsWith('hook_') || type === 'async_hook_response') {
    const event = str(a.hookEvent, 100) ?? str(a.hookName, 200)?.split(':')[0] ?? '?';
    const exitCode = num(a.exitCode);
    const timedOut = a.timedOut === true || a.timedOut === 'true';
    let status: HookRunStatus = HOOK_FAIL_TYPES[type] ?? 'ok';
    if (timedOut) status = 'timeout';
    else if (status === 'ok' && exitCode !== undefined && exitCode !== 0) status = exitCode === 2 ? 'blocked' : 'failed';
    const blocking = a.blockingError && typeof a.blockingError === 'object' ? str(a.blockingError.blockingError) : str(a.blockingError);
    const output = [blocking, str(a.stderr), str(a.error), str(a.stdout), typeof a.content === 'string' ? a.content : Array.isArray(a.content) ? textOf(a.content) : undefined]
      .filter((s): s is string => !!s && !!s.trim())
      .join('\n');
    const command = str(a.command) ?? (a.blockingError && typeof a.blockingError === 'object' ? str(a.blockingError.command) : undefined);
    // A message or context a hook added (hook_system_message, hook_additional_context) is output of
    // the run recorded just before it for the same event when there is one, else a run of its own
    // (no command is recorded with these; built-in features add some too).
    const isMessage = type === 'hook_system_message' || type === 'hook_additional_context';
    const prev = isMessage && !command ? t.hookRuns[t.hookRuns.length - 1] : undefined;
    if (prev && prev.event === event && prev.file === t.file && line - prev.line <= 20 && line >= prev.line) {
      if (output) prev.output = clip(redactText(prev.output ? `${prev.output}\n${output}` : output, MAX_REDACT_MESSAGE), MAX_OUTPUT);
    } else {
      pushBounded(t, t.hookRuns, {
        event,
        hookName: str(a.hookName, 200),
        command,
        status,
        exitCode,
        durationMs: num(a.durationMs),
        output: output ? clip(redactText(output, MAX_REDACT_MESSAGE), MAX_OUTPUT) : undefined,
        at,
        project: t.meta.project,
        sessionId: t.meta.sessionId,
        file: t.file,
        line,
        key: key(),
        id: exampleId(t.file, line),
      });
    }
    if (status !== 'ok') {
      const what = status === 'timeout' ? `timed out${num(a.timeoutMs) ? ` after ${num(a.timeoutMs)} ms` : ''}` : status === 'cancelled' ? 'cancelled' : blocking ? keyLine(blocking) : keyLine(output) || `exit ${exitCode ?? '?'}`;
      problem(t, line, at, {
        kind: 'hook',
        cls: status === 'failed' && exitCode !== undefined ? `exit ${exitCode}` : status,
        core: `${command ? `${normalizeMessage(command)}: ` : ''}${what}`,
        text: output || what,
        tool: str(a.hookName, 200) ?? event,
        hookEvent: event,
        hookCommand: command,
        input: command ? clip(redactText(command), 300) : undefined,
        cwd,
        key: key(),
      });
    }
    return;
  }
  if (type === 'deferred_tools_delta') {
    const added = strList(a.addedNames).filter((n) => n.startsWith('mcp__'));
    const removed = strList(a.removedNames).filter((n) => n.startsWith('mcp__'));
    const failed = (Array.isArray(a.failedMcpServers) ? a.failedMcpServers.slice(0, 100) : [])
      .filter((f: Json) => f && typeof f.name === 'string')
      .map((f: Json) => ({ name: f.name.slice(0, 200), code: str(f.errorCode, 60), error: f.error !== undefined ? clip(redactText(String(f.error).slice(0, MAX_REDACT_MESSAGE * 2), MAX_REDACT_MESSAGE), 600) : undefined }));
    const needsAuth = strList(a.needsAuthMcpServers, 200);
    const pending = strList(a.pendingMcpServers, 200);
    if (!added.length && !removed.length && !failed.length && !needsAuth.length && !pending.length) return;
    pushBounded(t, t.mcp, { at, project: t.meta.project, sessionId: t.meta.sessionId, cwd: str(o.cwd, 1000), added, removed, failed, needsAuth, pending, file: t.file, line });
    for (const f of failed) {
      problem(t, line, at, { kind: 'mcp', cls: 'connection failed', core: `${f.code ? `${f.code} ` : ''}${f.error ?? ''}`, text: `${f.name}${f.code ? ` (${f.code})` : ''}: ${f.error ?? 'failed to connect'}`, server: f.name, cwd, key: key(f.name) });
    }
    return;
  }
  if (type === 'mcp_instructions_delta') {
    const instructions = strList(a.addedNames, 200);
    if (instructions.length) pushBounded(t, t.mcp, { at, project: t.meta.project, sessionId: t.meta.sessionId, cwd: str(o.cwd, 1000), instructions, file: t.file, line });
  }
}

// ---------------------------------------------------------------- the scanner

export interface ScannerOptions {
  projectsDir: string;
  /** Project folder names to scan; null = every project. */
  projects: string[] | null;
  days: number;
  now?: () => number;
}

/** How often the folders are listed again while transcripts load, and when idle (appends to known files are seen on every step). */
const LIST_MS = 5000;
const LIST_IDLE_MS = 15000;

/** Transcripts of the projects in scope, read incrementally. */
export class HealthScanner {
  private files = new Map<string, TranscriptState>();
  private order: TranscriptState[] = [];
  private listedAt = 0;
  private opts: ScannerOptions;
  /** Bumped whenever something new was read. */
  generation = 0;

  constructor(opts: ScannerOptions) {
    this.opts = { ...opts };
  }

  get options(): Readonly<ScannerOptions> {
    return this.opts;
  }

  private now() {
    return this.opts.now ? this.opts.now() : Date.now();
  }

  /** Changes the scope; files already read keep their state (switching back is free). */
  setScope(o: Partial<Pick<ScannerOptions, 'projects' | 'days' | 'projectsDir'>>) {
    const projectsDir = o.projectsDir ?? this.opts.projectsDir;
    if (projectsDir !== this.opts.projectsDir) {
      this.files.clear();
      this.order = [];
    }
    this.opts = { ...this.opts, ...o, projectsDir };
    this.listedAt = 0;
    this.generation++;
  }

  get since(): number {
    return this.now() - this.opts.days * 86400e3;
  }

  private inScope(t: TranscriptState): boolean {
    return (!this.opts.projects || this.opts.projects.includes(t.meta.project)) && (t.mtime >= this.since || t.mtime === 0);
  }

  /** Lists the transcripts of the projects in scope modified within the range (at most every LIST_MS unless forced). */
  list(force = false): void {
    const now = Date.now();
    if (!force && now - this.listedAt < (this.loading ? LIST_MS : LIST_IDLE_MS)) return;
    this.listedAt = now;
    const since = this.since;
    const seen = new Set<string>();
    const base = this.opts.projectsDir;
    const projects = this.opts.projects ?? listDir(base).filter((n) => !n.startsWith('.'));
    for (const project of projects) {
      if (!/^[A-Za-z0-9-]{1,255}$/.test(project)) continue;
      const dir = path.join(base, project);
      for (const name of listDir(dir)) {
        const sessionId = sessionIdOfTranscript(name);
        if (sessionId) this.consider(path.join(dir, name), { project, sessionId }, since, seen);
      }
      for (const sessionId of listSessionDirs(dir)) {
        const sdir = path.join(dir, sessionId);
        // Agent folders of sessions active within the range only.
        if (Math.max(mtimeOf(sdir), mtimeOf(path.join(dir, `${sessionId}.jsonl`)), mtimeOf(sessionAgentsDir(sdir))) < since) continue;
        const adir = sessionAgentsDir(sdir);
        for (const n of listDir(adir)) {
          const agentId = n.endsWith('.jsonl') ? agentIdOfFile(n) : undefined;
          if (agentId) this.consider(path.join(adir, n), { project, sessionId, agentId }, since, seen);
        }
        const rdir = runsDirOf(sdir);
        for (const runId of listDir(rdir)) {
          if (!RUN_ID_RE.test(runId)) continue;
          for (const n of listDir(path.join(rdir, runId))) {
            const agentId = n.endsWith('.jsonl') ? agentIdOfFile(n) : undefined;
            if (agentId) this.consider(path.join(rdir, runId, n), { project, sessionId, agentId }, since, seen);
          }
        }
      }
    }
    // Files that are gone or last changed before the range are forgotten (their state is dropped);
    // files of projects out of scope keep theirs, so switching back is free.
    for (const [f, t] of this.files) {
      if (seen.has(f)) continue;
      if (t.mtime < since || !fs.existsSync(f)) {
        this.files.delete(f);
        this.generation++;
      } else if (this.inScope(t)) t.mtime = mtimeOf(f);
    }
    this.order = [...this.files.values()].filter((t) => this.inScope(t)).sort((a, b) => b.mtime - a.mtime);
  }

  private consider(file: string, meta: FileMeta, since: number, seen: Set<string>) {
    const m = mtimeOf(file);
    let t = this.files.get(file);
    if (t) t.mtime = m; // kept current: a file that left the range is forgotten in list()
    if (!m || m < since) return;
    seen.add(file);
    if (!t) {
      if (meta.sessionId && !SESSION_ID_RE.test(meta.sessionId)) return;
      t = new TranscriptState(file, meta);
      this.files.set(file, t);
    }
    t.mtime = m;
  }

  /** Reads up to `budgetBytes` of new transcript data (newest files first). True when anything was read. */
  step(budgetBytes = 8 * 1024 * 1024): boolean {
    this.list();
    const budget: Budget = { left: budgetBytes };
    let changed = false;
    for (const t of this.order) {
      if (budget.left <= 0) break;
      if (readTranscript(t, budget)) changed = true;
    }
    if (changed) this.generation++;
    return changed;
  }

  /** Some transcript in scope still has bytes to read. */
  get loading(): boolean {
    return this.order.some((t) => !t.done && !t.error);
  }

  progress(): { files: number; bytesTotal: number; bytesDone: number; loading: boolean; capped: boolean } {
    let bytesTotal = 0;
    let bytesDone = 0;
    let capped = false;
    for (const t of this.order) {
      bytesTotal += Math.max(0, t.size);
      bytesDone += Math.min(Math.max(0, t.size), t.offset);
      if (t.capped) capped = true;
    }
    return { files: this.order.length, bytesTotal, bytesDone, loading: this.loading, capped };
  }

  /** The transcripts in scope (the caller filters records by time). */
  transcripts(): readonly TranscriptState[] {
    return this.order;
  }

  /** A transcript the scanner knows (in or out of scope), by path. */
  transcript(file: string): TranscriptState | undefined {
    return this.files.get(file);
  }
}

function listDir(d: string): string[] {
  try {
    return fs.readdirSync(d);
  } catch {
    return [];
  }
}

function mtimeOf(p: string): number {
  try {
    return fs.statSync(p).mtimeMs;
  } catch {
    return 0;
  }
}

export type { ProblemKind };
