// Claude Code sessions of every project: which are open (Claude Code's <configDir>/sessions/<pid>.json,
// with liveness checked as in live.ts), what each is doing, and whether it is blocked on the user.
// For every open session the tail of its main transcript is read incrementally (the last few MB the
// first time, then only appended bytes) for its title, model, permission mode, effort, context size,
// compactions and the tool calls still waiting for a result. Recently closed sessions come from the
// transcripts' modification times plus a small tail read, cached by size and mtime. No VS Code
// dependency.
//
// Status values Claude Code writes (from the Claude Code VS Code extension's own reader of these
// files): "busy", "shell", "idle", "waiting"; kinds: "interactive", "bg", "daemon", "daemon-worker".
// "busy" also covers background work a finished turn left running (a workflow, background agents).
import * as fs from 'node:fs';
import * as path from 'node:path';
import { PROJECT_SLUG_RE, SESSION_ID_RE, liveSessionsDir, projectSlug, sessionIdOfTranscript } from '../../bridge/claude-layout.mjs';
import { USER_TOOLS, compareSessions, contextWindowOf, waitKindOf, type LiveSessionView, type SessionState, type WaitInfo } from '../shared/sessions';
import { JsonlTail, UNUSED_LINE_PREFIXES } from './jsonl';
import { liveSessions, type LiveOptions } from './live';
import { linkedWorktreeOf } from './worktreeUse';

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

// ---------------------------------------------------------------- the session file

export interface SessionFileInfo {
  pid: number;
  sessionId: string;
  cwd?: string;
  name?: string;
  nameSource?: string;
  kind?: string;
  entrypoint?: string;
  version?: string;
  status?: string;
  statusUpdatedAt?: number;
  updatedAt?: number;
  startedAt?: number;
}

const str = (v: unknown, max: number): string | undefined => (typeof v === 'string' && v.length ? v.slice(0, max) : undefined);
const time = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v > 0 && v < 4e15 ? v : undefined);
/** An absolute folder path without control characters (from a session file or a transcript). */
const isFolderPath = (v: unknown): v is string => typeof v === 'string' && path.isAbsolute(v) && v.length < 4096 && !/[\u0000-\u001f\u007f\u2028\u2029\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(v);
/** Text that is shown as-is: no control or bidirectional formatting characters, one line, bounded. */
const clean = (s: unknown, max: number): string | undefined => {
  if (typeof s !== 'string') return undefined;
  const t = s.replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim();
  return t ? (t.length > max ? `${t.slice(0, max - 1)}…` : t) : undefined;
};

/** Validates a parsed `<pid>.json` (unknown fields are ignored, odd ones dropped). */
export function parseSessionFile(raw: unknown): SessionFileInfo | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const o = raw as Record<string, unknown>;
  const pid = Number(o.pid);
  if (!Number.isInteger(pid) || pid <= 0 || typeof o.sessionId !== 'string' || !SESSION_ID_RE.test(o.sessionId)) return undefined;
  const cwd = isFolderPath(o.cwd) ? o.cwd : undefined;
  return {
    pid,
    sessionId: o.sessionId,
    cwd,
    name: clean(o.name, 200),
    nameSource: str(o.nameSource, 20),
    kind: str(o.kind, 30),
    entrypoint: str(o.entrypoint, 40),
    version: str(o.version, 40),
    status: str(o.status, 20),
    statusUpdatedAt: time(o.statusUpdatedAt),
    updatedAt: time(o.updatedAt),
    startedAt: time(o.startedAt),
  };
}

// ---------------------------------------------------------------- the transcript tail

/** A main-conversation tool call with no result yet. */
export interface PendingTool {
  id: string;
  name: string;
  at: number;
  detail?: string;
}

/** A short description of a tool call that is safe to show (never a raw shell command or file contents). */
export function toolDetail(name: string, input: Json): string | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const base = (p: unknown) => (typeof p === 'string' && p ? clean(path.basename(p), 120) : undefined);
  switch (name) {
    case 'Bash':
    case 'Agent':
    case 'Task':
      return clean(input.description, 120);
    case 'Read':
    case 'Write':
    case 'Edit':
    case 'MultiEdit':
      return base(input.file_path);
    case 'NotebookEdit':
      return base(input.notebook_path);
    case 'WebFetch':
      try {
        return clean(new URL(String(input.url)).hostname, 120);
      } catch {
        return undefined;
      }
    case 'AskUserQuestion':
      return Array.isArray(input.questions) ? clean(input.questions[0]?.question, 160) : clean(input.question, 160);
    case 'Skill':
      return clean(input.skill, 80);
    default:
      return undefined;
  }
}

const MAX_PENDING = 50;
const MAX_CWDS = 8;

/** The main conversation's latest state, folded from transcript records (read forward). */
export class TranscriptState {
  title?: string;
  model?: string;
  requestedModel?: string;
  effort?: string;
  permissionMode?: string;
  contextTokens?: number;
  lastCompactAt?: number;
  lastAt?: number;
  version?: string;
  entrypoint?: string;
  /** Working folders seen, most recent last (bounded). */
  cwds: string[] = [];
  /** The worktree the latest `worktree-state` record entered (null once it left; undefined when none was read). */
  worktree?: string | null;
  readonly pending = new Map<string, PendingTool>();

  /** Applies one parsed record. Returns true when something changed. */
  ingest(e: Json): boolean {
    if (!e || typeof e !== 'object') return false;
    const ts = typeof e.timestamp === 'string' ? Date.parse(e.timestamp) : NaN;
    const at = Number.isFinite(ts) ? ts : undefined;
    if (at !== undefined && (this.lastAt === undefined || at > this.lastAt)) this.lastAt = at;
    if (e.type === 'ai-title') {
      const t = clean(e.aiTitle, 200);
      if (!t || t === this.title) return false;
      this.title = t;
      return true;
    }
    if (e.isSidechain === true) return false;
    if (e.type === 'worktree-state') {
      const w = e.worktreeSession;
      const next = w === null ? null : w && typeof w === 'object' && isFolderPath(w.worktreePath) ? path.normalize(w.worktreePath) : undefined;
      if (next === undefined || next === this.worktree) return false;
      this.worktree = next;
      return true;
    }
    if (isFolderPath(e.cwd) && this.cwds[this.cwds.length - 1] !== e.cwd) {
      this.cwds = [...this.cwds.filter((c) => c !== e.cwd), e.cwd].slice(-MAX_CWDS);
    }
    if (typeof e.version === 'string') this.version = e.version.slice(0, 40);
    if (typeof e.entrypoint === 'string') this.entrypoint = e.entrypoint.slice(0, 40);
    if (e.type === 'system') {
      if (e.subtype === 'compact_boundary') {
        this.lastCompactAt = at ?? this.lastAt;
        return true;
      }
      // The turn ended: nothing it started can still wait for an answer.
      if ((e.subtype === 'stop_hook_summary' || e.subtype === 'turn_duration') && this.pending.size) {
        this.pending.clear();
        return true;
      }
      return false;
    }
    const msg = e.message;
    if (!msg || typeof msg !== 'object') return false;
    if (e.type === 'assistant') {
      let changed = false;
      if (typeof msg.model === 'string' && msg.model && !msg.model.startsWith('<')) {
        if (this.model !== msg.model) changed = true;
        this.model = msg.model.slice(0, 80);
        if (typeof e.requestedModel === 'string' && e.requestedModel) this.requestedModel = e.requestedModel.slice(0, 80);
      }
      if (typeof e.effort === 'string' && e.effort) this.effort = e.effort.slice(0, 20);
      const u = msg.usage;
      if (u && typeof u === 'object' && typeof msg.model === 'string' && !msg.model.startsWith('<')) {
        const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
        const ctx = n(u.input_tokens) + n(u.cache_read_input_tokens) + n(u.cache_creation_input_tokens);
        if (ctx > 0 && ctx !== this.contextTokens) {
          this.contextTokens = ctx;
          changed = true;
        }
      }
      if (Array.isArray(msg.content)) {
        for (const b of msg.content) {
          if (!b || b.type !== 'tool_use' || typeof b.id !== 'string' || typeof b.name !== 'string') continue;
          const id = b.id.slice(0, 100);
          if (this.pending.has(id)) continue;
          this.pending.set(id, { id, name: b.name.slice(0, 100), at: at ?? this.lastAt ?? 0, detail: toolDetail(b.name, b.input) });
          if (this.pending.size > MAX_PENDING) this.pending.delete(this.pending.keys().next().value as string);
          changed = true;
        }
      }
      return changed;
    }
    if (e.type === 'user') {
      let changed = false;
      if (typeof e.permissionMode === 'string' && e.permissionMode && e.permissionMode !== this.permissionMode) {
        this.permissionMode = e.permissionMode.slice(0, 40);
        changed = true;
      }
      const c = msg.content;
      const results = Array.isArray(c) ? c.filter((b: Json) => b && b.type === 'tool_result' && typeof b.tool_use_id === 'string') : [];
      for (const r of results) if (this.pending.delete(r.tool_use_id.slice(0, 100))) changed = true;
      // A new prompt from the user: earlier calls are not waiting any more.
      const prompt = !results.length && e.isMeta !== true && (typeof c === 'string' || (Array.isArray(c) && c.some((b: Json) => b?.type === 'text')));
      if (prompt && this.pending.size) {
        this.pending.clear();
        changed = true;
      }
      return changed;
    }
    return false;
  }

  /** Pending calls, oldest first. */
  pendingTools(): PendingTool[] {
    return [...this.pending.values()].sort((a, b) => a.at - b.at);
  }
}

/** Lines of a main transcript the state needs (raw-byte match: attachments and request copies are skipped). */
export const LIVE_PREFILTER = ['"type":"assistant"', '"type":"user"', '"type":"system"', 'ai-title', '"type":"worktree-state"'];

// ---------------------------------------------------------------- waiting

/** A status value this version does not know but that reads like a wait. */
const WAITISH = /wait|input|permission|approv|ask|prompt/i;

/**
 * Whether an open session is blocked on the user, combining the status Claude Code reports with
 * the transcript's unanswered tool calls (conservative: an idle session with nothing pending, or a
 * busy one running a long tool, is not waiting):
 *  - status "waiting" (or another wait-like value): waiting, for the oldest pending call if any;
 *  - status "idle", written at or after the latest pending call this process made: waiting for the
 *    oldest one (a host that reports idle while it shows a prompt);
 *  - no status at all: only for AskUserQuestion / ExitPlanMode, which always wait for the user;
 *  - "busy", "shell" or any other value: not waiting.
 * Calls older than the process (left behind by a crash before a resume) never count. When several
 * calls are pending (parallel calls, or a foreground agent's), the user is asked about them in
 * order, so the oldest is the one on screen. One call can wait several times (each prompt inside a
 * foreground Agent call): the status time is part of the episode, so each prompt is its own.
 * `seenAt` (when the caller first saw this wait-like status) dates a wait the file does not date.
 */
export function detectWaiting(
  file: Pick<SessionFileInfo, 'status' | 'statusUpdatedAt' | 'startedAt' | 'updatedAt'>,
  pending: PendingTool[],
  now: number,
  seenAt?: number,
): WaitInfo | undefined {
  const st = file.status;
  if (st === 'busy' || st === 'shell') return undefined;
  const own = pending.filter((p) => !file.startedAt || !p.at || p.at >= file.startedAt - 1000).sort((a, b) => a.at - b.at);
  const info = (tool: PendingTool | undefined, since: number, inferred: boolean): WaitInfo => ({
    kind: waitKindOf(tool?.name),
    tool: tool?.name,
    detail: tool?.detail,
    since,
    episode: tool ? `tool:${tool.id}@${file.statusUpdatedAt ?? since}` : `status:${file.statusUpdatedAt ?? since}`,
    ...(inferred ? { inferred: true } : {}),
  });
  const oldest = own[0];
  if (st === 'waiting' || (st !== undefined && st !== 'idle' && WAITISH.test(st))) {
    return info(oldest, file.statusUpdatedAt ?? seenAt ?? (oldest?.at || undefined) ?? file.updatedAt ?? now, false);
  }
  const latest = own[own.length - 1];
  if (!oldest || !latest) return undefined;
  if (st === 'idle') {
    if (file.statusUpdatedAt !== undefined && file.statusUpdatedAt + 2000 < latest.at) return undefined; // the status says nothing about this call
    return info(oldest, oldest.at || file.statusUpdatedAt || seenAt || now, true);
  }
  const ask = st === undefined ? own.find((p) => USER_TOOLS.has(p.name)) : undefined;
  if (ask) return info(ask, ask.at || seenAt || now, true);
  return undefined;
}

/** A session state from the status string (before the waiting check). */
export function stateOf(status: string | undefined): SessionState {
  if (status === 'busy' || status === 'shell' || status === 'idle' || status === 'waiting') return status;
  return 'unknown';
}

// ---------------------------------------------------------------- the monitor

export interface MonitorOptions {
  configDir: string;
  projectsDir: string;
  /** Bytes read from the end of an open session's transcript the first time (default 2 MB). */
  tailBytes?: number;
  /** Bytes read from the end of a closed session's transcript (default 512 KB). */
  closedTailBytes?: number;
  /** Liveness probe (tests); see live.ts. */
  live?: LiveOptions;
  now?: () => number;
}

interface LiveEntry {
  file: SessionFileInfo;
  /** Consecutive polls its session file could not be parsed (being rewritten). */
  misses?: number;
  transcript?: string;
  searchedAt: number;
  tail?: JsonlTail;
  state: TranscriptState;
  /** When the monitor first saw the current status value (dates a wait the file does not date). */
  statusSeenAt: number;
}

interface ClosedEntry {
  path: string;
  project: string;
  sessionId: string;
  size: number;
  mtime: number;
  state?: TranscriptState;
}

const MAX_SESSION_FILE = 64 * 1024;
/** The projects folder is listed for closed sessions at most this often. */
const LIST_EVERY_MS = 10_000;
const SEARCH_EVERY_MS = 30_000;
/** Polls an open session survives while its session file does not parse (caught mid-write). */
const MAX_MISSES = 3;

/** The file exists but is not valid JSON (yet): Claude Code is rewriting it. */
function unparsable(f: string): boolean {
  try {
    const st = fs.lstatSync(f);
    if (!st.isFile() || st.size > MAX_SESSION_FILE) return false;
    JSON.parse(fs.readFileSync(f, 'utf8'));
    return false;
  } catch (e) {
    return e instanceof SyntaxError;
  }
}

const listDir = (d: string): string[] => {
  try {
    return fs.readdirSync(d);
  } catch {
    return [];
  }
};

export class SessionsMonitor {
  private live = new Map<string, LiveEntry>();
  private closedCache = new Map<string, ClosedEntry>();
  private listing?: { at: number; since: number; cands: ClosedEntry[] };
  private opts: MonitorOptions;
  private now: () => number;
  private sig = '';

  constructor(opts: MonitorOptions) {
    this.opts = opts;
    this.now = opts.now ?? Date.now;
  }

  setOptions(opts: Partial<MonitorOptions>) {
    const moved = (opts.configDir && opts.configDir !== this.opts.configDir) || (opts.projectsDir && opts.projectsDir !== this.opts.projectsDir);
    this.opts = { ...this.opts, ...opts };
    if (moved) {
      this.live.clear();
      this.closedCache.clear();
      this.listing = undefined;
      this.sig = '';
    }
  }

  /**
   * Re-reads the session files (status first, then the transcripts, so a transcript is never older
   * than the status it is compared with) and reads appended transcript bytes within `budgetBytes`.
   * Returns true when anything the views show changed.
   */
  poll(budgetBytes = 8 * 1024 * 1024): boolean {
    const configDir = this.opts.configDir;
    const alive = liveSessions(configDir, this.opts.live ?? {});
    const dir = liveSessionsDir(configDir);
    const seen = new Set<string>();
    let changed = false;
    for (const { sessionId, pid } of alive.values()) {
      const f = path.join(dir, `${pid}.json`);
      let info: SessionFileInfo | undefined;
      try {
        const st = fs.lstatSync(f);
        if (st.isFile() && st.size <= MAX_SESSION_FILE) info = parseSessionFile(JSON.parse(fs.readFileSync(f, 'utf8')));
      } catch {
        info = undefined; // being rewritten: keep the previous state
      }
      const prev = this.live.get(sessionId);
      if (!info || info.sessionId !== sessionId) {
        if (prev) seen.add(sessionId);
        continue;
      }
      seen.add(sessionId);
      if (!prev) {
        this.live.set(sessionId, { file: info, searchedAt: 0, state: new TranscriptState(), statusSeenAt: this.now() });
        changed = true;
      } else {
        if (JSON.stringify(prev.file) !== JSON.stringify(info)) changed = true;
        if (prev.file.status !== info.status || prev.file.statusUpdatedAt !== info.statusUpdatedAt) prev.statusSeenAt = this.now();
        prev.file = info;
        prev.misses = 0;
      }
    }
    for (const [id, e] of [...this.live]) {
      if (seen.has(id)) continue;
      // liveSessions() skips a file it cannot parse: a session caught mid-write stays (briefly).
      if (unparsable(path.join(dir, `${e.file.pid}.json`)) && (e.misses ?? 0) < MAX_MISSES) {
        e.misses = (e.misses ?? 0) + 1;
        continue;
      }
      this.live.delete(id);
      changed = true;
    }
    const budget = { left: budgetBytes };
    for (const e of this.live.values()) if (this.readTail(e, budget)) changed = true;
    // Waiting depends on the clock only through `since`; the signature catches status flips.
    const sig = [...this.live.values()].map((e) => `${e.file.sessionId}:${e.file.status}:${e.file.statusUpdatedAt}:${e.state.pending.size}`).join('|');
    if (sig !== this.sig) {
      this.sig = sig;
      changed = true;
    }
    return changed;
  }

  /** True while an open session's transcript tail has unread bytes (a budget stopped it). */
  get loading(): boolean {
    for (const e of this.live.values()) if (e.tail && this.tailMore(e)) return true;
    return false;
  }

  private tailMore(e: LiveEntry): boolean {
    if (!e.transcript || !e.tail) return false;
    try {
      return fs.statSync(e.transcript).size > e.tail.position;
    } catch {
      return false;
    }
  }

  /** Where a session's main transcript is: the project folder of its working folder, else any project folder that has it. */
  private locate(e: LiveEntry): string | undefined {
    const t = this.now();
    if (e.transcript) return e.transcript;
    if (e.searchedAt && t - e.searchedAt < SEARCH_EVERY_MS && t >= e.searchedAt) return undefined;
    e.searchedAt = t;
    const id = e.file.sessionId;
    const base = this.opts.projectsDir;
    const isFile = (p: string) => {
      try {
        return fs.statSync(p).isFile();
      } catch {
        return false;
      }
    };
    if (e.file.cwd) {
      const p = path.join(base, projectSlug(e.file.cwd), `${id}.jsonl`);
      if (isFile(p)) return (e.transcript = p);
    }
    for (const slug of listDir(base)) {
      if (!PROJECT_SLUG_RE.test(slug)) continue;
      const p = path.join(base, slug, `${id}.jsonl`);
      if (isFile(p)) return (e.transcript = p);
    }
    return undefined;
  }

  private readTail(e: LiveEntry, budget: { left: number }): boolean {
    const file = this.locate(e);
    if (!file || budget.left <= 0) return false;
    if (!e.tail) e.tail = new JsonlTail(file, { prefilter: LIVE_PREFILTER, skipPrefixes: UNUSED_LINE_PREFIXES, initialTailBytes: this.opts.tailBytes ?? 2 * 1024 * 1024 });
    const before = e.tail.position;
    const r = e.tail.readNew({ maxBytes: budget.left });
    const after = e.tail.position;
    if (after < before) e.state = new TranscriptState(); // replaced or truncated: start over
    // Charged for the bytes read: not for the start of the file a first (tail) read skipped.
    budget.left -= after - (after >= before ? Math.max(before, e.tail.skippedBytes) : e.tail.skippedBytes);
    let changed = false;
    for (const x of r.entries) if (e.state.ingest(x)) changed = true;
    return changed;
  }

  /** The main transcript of a session the monitor knows (open, or closed and listed). */
  transcriptPath(sessionId: string): string | undefined {
    const e = this.live.get(sessionId);
    if (e) return this.locate(e);
    for (const c of this.closedCache.values()) if (c.sessionId === sessionId) return c.path;
    return undefined;
  }

  isLive(sessionId: string): boolean {
    return this.live.has(sessionId);
  }

  /** Open sessions, waiting first. */
  liveViews(): LiveSessionView[] {
    const now = this.now();
    const out: LiveSessionView[] = [];
    for (const e of this.live.values()) {
      const f = e.file;
      const s = e.state;
      let waiting = detectWaiting(f, s.pendingTools(), now, e.statusSeenAt);
      // An inferred wait needs the whole transcript: the call's result may be in the unread part.
      if (waiting?.inferred && this.tailMore(e)) waiting = undefined;
      const state: SessionState = waiting ? 'waiting' : stateOf(f.status);
      const project = e.transcript ? path.basename(path.dirname(e.transcript)) : f.cwd ? projectSlug(f.cwd) : '';
      out.push({
        sessionId: f.sessionId,
        live: true,
        pid: f.pid,
        title: s.title || f.name || `Session ${f.sessionId.slice(0, 8)}`,
        project,
        projectLabel: f.cwd ? path.basename(f.cwd) || f.cwd : project,
        cwd: f.cwd,
        kind: f.kind,
        entrypoint: f.entrypoint ?? s.entrypoint,
        version: f.version ?? s.version,
        state,
        rawStatus: f.status,
        stateSince: waiting?.since ?? f.statusUpdatedAt ?? f.updatedAt,
        waiting,
        startedAt: f.startedAt,
        lastActivity: Math.max(s.lastAt ?? 0, f.statusUpdatedAt ?? 0, f.updatedAt ?? 0) || undefined,
        model: s.model,
        requestedModel: s.requestedModel,
        contextTokens: s.contextTokens,
        contextWindow: contextWindowOf(s.model, s.requestedModel),
        permissionMode: s.permissionMode,
        effort: s.effort,
        lastCompactAt: s.lastCompactAt,
        ...worktreeField(s, f.cwd),
      });
    }
    return out.sort(compareSessions);
  }

  /**
   * Sessions whose transcript was written in the last `days` days and that no process has open,
   * newest first (at most `max`). Their details come from a small tail read, cached by size and
   * mtime and done within `budgetBytes` (sessions not read yet show only what the listing knows).
   */
  closedViews(days = 7, max = 40, budgetBytes = 4 * 1024 * 1024): { views: LiveSessionView[]; more: boolean } {
    const now = this.now();
    const since = now - days * 86400e3;
    // Listing every project folder is cheap but not free: reuse it for a few seconds.
    if (!this.listing || this.listing.since !== Math.floor(since / LIST_EVERY_MS) || now - this.listing.at >= LIST_EVERY_MS || now < this.listing.at) {
      this.listing = { at: now, since: Math.floor(since / LIST_EVERY_MS), cands: this.listTranscripts(since) };
    }
    const cands = this.listing.cands.filter((c) => !this.live.has(c.sessionId) && c.mtime >= since);
    const keep = cands.slice(0, max);
    const keepPaths = new Set(keep.map((c) => c.path));
    for (const p of [...this.closedCache.keys()]) if (!keepPaths.has(p)) this.closedCache.delete(p);
    let left = budgetBytes;
    let more = false;
    const views: LiveSessionView[] = [];
    for (const c of keep) {
      let entry = this.closedCache.get(c.path);
      if (!entry || entry.size !== c.size || entry.mtime !== c.mtime) {
        entry = { ...c };
        this.closedCache.set(c.path, entry);
      }
      if (!entry.state) {
        const want = Math.min(entry.size, this.opts.closedTailBytes ?? 512 * 1024);
        if (want <= left) {
          left -= want;
          const tail = new JsonlTail(entry.path, { prefilter: LIVE_PREFILTER, skipPrefixes: UNUSED_LINE_PREFIXES, initialTailBytes: this.opts.closedTailBytes ?? 512 * 1024 });
          const state = new TranscriptState();
          for (const x of tail.readNew().entries) state.ingest(x);
          entry.state = state;
        } else more = true;
      }
      views.push(closedView(entry));
    }
    return { views, more };
  }

  /** Main transcripts written since `since`, newest first. */
  private listTranscripts(since: number): ClosedEntry[] {
    const base = this.opts.projectsDir;
    const out: ClosedEntry[] = [];
    for (const slug of listDir(base)) {
      if (!PROJECT_SLUG_RE.test(slug)) continue;
      const dir = path.join(base, slug);
      for (const name of listDir(dir)) {
        const sessionId = sessionIdOfTranscript(name);
        if (!sessionId) continue;
        const p = path.join(dir, name);
        let st: fs.Stats;
        try {
          st = fs.statSync(p);
        } catch {
          continue;
        }
        if (!st.isFile() || st.mtimeMs < since) continue;
        out.push({ path: p, project: slug, sessionId, size: st.size, mtime: st.mtimeMs });
      }
    }
    return out.sort((a, b) => b.mtime - a.mtime);
  }
}

/** The working folder a resume should run in: the latest one whose project folder is the transcript's (else none). */
export function resumeCwd(cwds: readonly string[], project: string): string | undefined {
  for (let i = cwds.length - 1; i >= 0; i--) if (projectSlug(cwds[i]) === project) return cwds[i];
  return undefined;
}

function closedView(c: ClosedEntry): LiveSessionView {
  const s = c.state;
  const cwd = s ? resumeCwd(s.cwds, c.project) : undefined;
  const shown = cwd ?? s?.cwds[s.cwds.length - 1];
  return {
    sessionId: c.sessionId,
    live: false,
    title: s?.title || `Session ${c.sessionId.slice(0, 8)}`,
    project: c.project,
    projectLabel: shown ? path.basename(shown) || shown : c.project,
    cwd,
    entrypoint: s?.entrypoint,
    version: s?.version,
    state: 'closed',
    stateSince: s?.lastAt ?? c.mtime,
    lastActivity: s?.lastAt ?? c.mtime,
    model: s?.model,
    requestedModel: s?.requestedModel,
    contextTokens: s?.contextTokens,
    contextWindow: contextWindowOf(s?.model, s?.requestedModel),
    permissionMode: s?.permissionMode,
    effort: s?.effort,
    lastCompactAt: s?.lastCompactAt,
  };
}

// ---------------------------------------------------------------- safety checks for actions

/** True when `p` is `root` or inside it (both resolved; no `..` escapes). */
export function isInsideDir(root: string, p: string): boolean {
  const r = path.resolve(root);
  const x = path.resolve(p);
  return x === r || x.startsWith(r.endsWith(path.sep) ? r : r + path.sep);
}

/**
 * The real path of a session's main transcript when it is a plain file named `<sessionId>.jsonl`
 * directly in a project folder of `projectsDir` (after resolving symbolic links), else undefined.
 */
export function checkTranscriptPath(projectsDir: string, p: string | undefined, sessionId: string): string | undefined {
  if (!p || !SESSION_ID_RE.test(sessionId) || path.basename(p) !== `${sessionId}.jsonl`) return undefined;
  try {
    const realRoot = fs.realpathSync(projectsDir);
    const real = fs.realpathSync(p);
    if (!fs.statSync(real).isFile()) return undefined;
    const project = path.dirname(real);
    if (path.dirname(project) !== realRoot || !PROJECT_SLUG_RE.test(path.basename(project)) || path.basename(real) !== `${sessionId}.jsonl`) return undefined;
    return real;
  } catch {
    return undefined;
  }
}

/** The real path of an existing directory to run a resume in (absolute, no control characters), else undefined. */
export function checkResumeDir(cwd: string | undefined): string | undefined {
  if (!isFolderPath(cwd)) return undefined;
  try {
    const real = fs.realpathSync(cwd);
    return fs.statSync(real).isDirectory() && isFolderPath(real) ? real : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The absolute path of an executable found on `PATH`, using only absolute entries outside `cwd`
 * (a relative entry, or the folder a terminal starts in, could hold a planted binary of that name).
 * On Windows the PATHEXT extensions are tried.
 */
export function findExecutable(name: string, envPath: string | undefined, cwd?: string, platform: NodeJS.Platform = process.platform, pathExt?: string): string | undefined {
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(name)) return undefined;
  const sep = platform === 'win32' ? ';' : ':';
  const exts = platform === 'win32' ? (pathExt || '.EXE;.CMD;.BAT;.COM').split(';').filter((x) => /^\.[A-Za-z0-9]{1,8}$/.test(x)) : [''];
  for (const dir of (envPath ?? '').split(sep)) {
    if (!dir || !path.isAbsolute(dir) || (cwd && isInsideDir(cwd, dir))) continue;
    for (const ext of exts) {
      const p = path.join(dir, name + ext);
      try {
        const st = fs.statSync(p);
        if (!st.isFile()) continue;
        if (platform !== 'win32') fs.accessSync(p, fs.constants.X_OK);
        return p;
      } catch {
        /* not here */
      }
    }
  }
  return undefined;
}

/** The linked worktree an open session works in: the one its latest worktree-state record entered, else its latest working folder's. */
export function worktreeField(s: Pick<TranscriptState, 'worktree' | 'cwds'>, fileCwd?: string): { worktree?: LiveSessionView['worktree'] } {
  const dir = s.worktree ?? s.cwds[s.cwds.length - 1] ?? fileCwd;
  const w = dir ? linkedWorktreeOf(dir) : undefined;
  return w ? { worktree: w } : {};
}
