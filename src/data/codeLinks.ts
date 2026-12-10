// Reads what Claude did to code from the transcripts: the pull requests Claude Code linked to a
// session (`pr-link` records), the ones a `gh pr create` printed, the commits Bash calls made
// (`git commit` and the `[branch abc1234] subject` line it prints), the files written or edited,
// and the worktrees sessions entered (`worktree-state` records). Every transcript of a project is
// read once, incrementally (new bytes only), within a byte budget per step, and only while the
// Code section needs it. No VS Code dependency.
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  AGENT_ID_RE,
  RUN_ID_RE,
  agentIdOfFile,
  findRunScript,
  journalPath,
  listSessionDirs,
  parseJournal,
  runsDirOf,
  scriptBaseName,
  sessionAgentsDir,
  sessionDirOf,
  sessionIdOfTranscript,
} from '../../bridge/claude-layout.mjs';
import type { FileTouch } from '../shared/protocol';
import type { CodeActor, CommitView, PrLink } from '../shared/code';
import { parsePrUrl } from '../shared/code';
import { JsonlTail, UNUSED_LINE_PREFIXES } from './jsonl';

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

// ---------------------------------------------------------------- pure parsers

/** `git … commit` in a shell command (not commit-tree, not `git log --grep commit`). */
const GIT_COMMIT_RE = /(?:^|[\s;&|(`$])git((?:\s+-[Cc]\s+(?:"[^"]*"|'[^']*'|[^\s;&|]+)|\s+--?[A-Za-z][\w-]*(?:=[^\s;&|]+)?)*)\s+commit(?![\w-])/;
const GH_PR_CREATE_RE = /(?:^|[\s;&|(])gh\s+pr\s+create(?![\w-])/;

export function isGitCommitCommand(cmd: unknown): boolean {
  return typeof cmd === 'string' && GIT_COMMIT_RE.test(cmd);
}

export function isPrCreateCommand(cmd: unknown): boolean {
  return typeof cmd === 'string' && GH_PR_CREATE_RE.test(cmd);
}

export interface CommitLine {
  sha: string;
  branch?: string;
  subject: string;
}

/** `[main abc1234] subject`, `[feat/x (root-commit) abc1234] subject`, `[detached HEAD abc1234] subject`. */
const COMMIT_LINE_RE = /^\[(\S{1,250}?(?: HEAD)?)(?: \(root-commit\))? ([0-9a-f]{7,40})\] (.{0,500})$/gm;
/** `abc1234 subject`, as `git log --oneline` prints it. */
const ONELINE_RE = /^([0-9a-f]{7,40}) (\S.{0,500})$/m;

/** The commits a `git commit` printed (one per `[branch sha] subject` line). */
export function parseCommitLines(output: string): CommitLine[] {
  const out: CommitLine[] = [];
  if (!output || output.length > 4_000_000) return out;
  for (const m of output.matchAll(COMMIT_LINE_RE)) {
    const branch = m[1] === 'detached HEAD' ? undefined : m[1];
    out.push({ sha: m[2], branch, subject: m[3].trim() });
  }
  return out;
}

/**
 * When a quiet commit (`git commit -q …`) is followed by `git log`, the first log line is the new
 * commit, unless the commit failed (nothing to commit, an error).
 */
export function inferQuietCommit(command: string, output: string, isError: boolean): CommitLine | undefined {
  if (isError || !output) return undefined;
  const at = command.search(GIT_COMMIT_RE);
  if (at < 0 || !/\bgit\s+(?:-[^\n]*?\s+)?log\b/.test(command.slice(at))) return undefined;
  if (/nothing to commit|nothing added to commit|no changes added to commit|^error:|^fatal:|Aborting commit/im.test(output)) return undefined;
  const m = ONELINE_RE.exec(output);
  return m ? { sha: m[1], subject: m[2].trim() } : undefined;
}

const unquote = (s: string) => (s.length >= 2 && (s[0] === '"' || s[0] === "'") && s[s.length - 1] === s[0] ? s.slice(1, -1) : s);

/**
 * The folder a command's `git commit` runs in: the record's cwd, changed by the `cd <dir>` steps
 * before it and by `git -C <dir>`. Undefined when a step cannot be resolved (variables, `cd -`).
 */
export function commitDir(command: string, cwd: string | undefined, home = os.homedir()): string | undefined {
  const at = command.search(GIT_COMMIT_RE);
  if (at < 0) return cwd;
  let dir = cwd;
  const before = command.slice(0, at + 1);
  const resolve = (base: string | undefined, arg: string): string | undefined => {
    const a = unquote(arg);
    if (!a || a === '-' || /[$`*?]/.test(a)) return undefined;
    if (a === '~' || a.startsWith('~/')) return path.join(home, a.slice(1));
    if (path.isAbsolute(a)) return path.normalize(a);
    return base ? path.resolve(base, a) : undefined;
  };
  const CD_RE = /(?:^|&&|;|\n|\|\||\(|\bthen\b|\bdo\b)\s*(?:cd|pushd)\s+("[^"\n]*"|'[^'\n]*'|[^\s;&|)]+)/g;
  for (const m of before.matchAll(CD_RE)) dir = resolve(dir, m[1]);
  const flags = GIT_COMMIT_RE.exec(command)?.[1] ?? '';
  for (const m of flags.matchAll(/-C\s+("[^"]*"|'[^']*'|[^\s;&|]+)/g)) dir = resolve(dir, m[1]);
  return dir;
}

const textOf = (content: Json): string => {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((b: Json) => (b && typeof b === 'object' && typeof b.text === 'string' ? b.text : ''))
    .filter(Boolean)
    .join('\n');
};

const PR_URL_IN_TEXT = /https:\/\/[A-Za-z0-9.-]{1,253}(?::\d{1,5})?\/[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}\/pull\/[1-9]\d{0,8}/g;

/** Pull request URLs in a tool's output, normalized and deduplicated. */
export function prUrlsIn(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.slice(0, 1_000_000).matchAll(PR_URL_IN_TEXT)) {
    const p = parsePrUrl(m[0]);
    if (p) out.add(p.url);
  }
  return [...out];
}

/** The file a Write / Edit / NotebookEdit call changed and how (the agent inspector's rules). */
export function fileOp(name: string, input: Json): { path: string; op: 'write' | 'edit' } | undefined {
  if (name !== 'Write' && name !== 'Edit' && name !== 'NotebookEdit') return undefined;
  const p = typeof input?.file_path === 'string' ? input.file_path : typeof input?.notebook_path === 'string' ? input.notebook_path : '';
  if (!p || p.length > 4096) return undefined;
  return { path: p, op: name === 'Write' ? 'write' : 'edit' };
}

/** A path for display: relative to the workspace when inside it, ~ for the home folder. */
export function displayPath(p: string, workspaceRoot?: string, home = os.homedir()): string {
  if (workspaceRoot && (p === workspaceRoot || p.startsWith(workspaceRoot + path.sep))) return path.relative(workspaceRoot, p) || '.';
  if (home && (p === home || p.startsWith(home + path.sep))) return `~${p.slice(home.length)}`;
  return p;
}

/** A Claude Code `worktree-state` record's worktree (the session entered it). */
export interface WorktreeEntry {
  path: string;
  name?: string;
  branch?: string;
  originalBranch?: string;
  originalHead?: string;
  originalCwd?: string;
  sessionId: string;
  at?: number;
}

export function parseWorktreeState(e: Json, sessionId: string, at?: number): WorktreeEntry | undefined {
  const w = e?.worktreeSession;
  if (!w || typeof w !== 'object' || typeof w.worktreePath !== 'string' || !path.isAbsolute(w.worktreePath) || w.worktreePath.length > 4096) return undefined;
  const s = (v: unknown, n = 300) => (typeof v === 'string' && v ? v.slice(0, n) : undefined);
  return {
    path: path.normalize(w.worktreePath),
    name: s(w.worktreeName),
    branch: s(w.worktreeBranch),
    originalBranch: s(w.originalBranch),
    originalHead: s(w.originalHeadCommit, 64),
    originalCwd: s(w.originalCwd, 4096),
    sessionId: typeof w.sessionId === 'string' && /^[0-9a-f-]{36}$/.test(w.sessionId) ? w.sessionId : sessionId,
    at,
  };
}

// ---------------------------------------------------------------- one transcript

interface Pending {
  commit: boolean;
  pr: boolean;
  command: string;
  cwd?: string;
  at?: number;
}

export interface CommitRecord extends CommitLine {
  repoDir?: string;
  cwd?: string;
  at?: number;
  inferred?: boolean;
}

const MAX_PENDING = 200;
const MAX_COMMITS = 2000;
const MAX_FILES = 2000;

type FileKind = 'main' | 'agent' | 'run';

/** One transcript, read incrementally. */
export class TranscriptCode {
  readonly tail: JsonlTail;
  size = -1;
  mtime = 0;
  ino = 0;
  done = 0;
  title?: string;
  readonly prLinks = new Map<string, { first?: number; last?: number }>();
  readonly prCreated = new Map<string, number | undefined>();
  readonly commits: CommitRecord[] = [];
  readonly files = new Map<string, FileTouch>();
  readonly worktrees: WorktreeEntry[] = [];
  /** The worktree the session is in now (its latest `worktree-state` record; null on leaving). */
  currentWorktree?: string;
  lastAt?: number;
  private pending = new Map<string, Pending>();

  constructor(
    readonly file: string,
    readonly kind: FileKind,
    readonly project: string,
    readonly sessionId: string,
    readonly agentId: string | undefined,
    readonly runId: string | undefined,
    private readonly workspaceRoot: string | undefined,
  ) {
    this.tail = new JsonlTail(file, { prefilter: (line) => this.wants(line), skipPrefixes: UNUSED_LINE_PREFIXES, maxChunk: 4 * 1024 * 1024 });
  }

  /**
   * Lines worth parsing (decoded, but only these are parsed as JSON). The reader filters a whole
   * chunk before any of it is ingested, so a Bash call's result can be in the same chunk as the
   * call: the calls to watch are registered here, as soon as their line is seen.
   */
  private wants(line: string): boolean {
    if (line.includes('"tool_use"')) {
      if (line.includes('"name":"Write"') || line.includes('"name":"Edit"') || line.includes('"name":"NotebookEdit"')) return true;
      if (line.includes('"name":"Bash"') && (line.includes('commit') || line.includes('gh pr create'))) {
        try {
          this.watchCalls(JSON.parse(line));
        } catch {
          /* cut line */
        }
        return true;
      }
    }
    if (this.pending.size) {
      const i = line.indexOf('"tool_use_id":"');
      if (i >= 0) {
        const j = line.indexOf('"', i + 15);
        if (j > i && this.pending.has(line.slice(i + 15, j))) return true;
      }
    }
    if (this.kind !== 'main') return false;
    return line.includes('"type":"pr-link"') || line.includes('"type":"ai-title"') || line.includes('"type":"worktree-state"');
  }

  /** Reads up to `maxBytes`; returns the bytes consumed and whether anything changed. */
  read(maxBytes: number): { bytes: number; changed: boolean; more: boolean } {
    const before = this.tail.position;
    const r = this.tail.readNew({ maxBytes });
    const after = this.tail.position;
    let changed = false;
    for (const e of r.entries) if (this.ingest(e)) changed = true;
    this.done = after;
    return { bytes: after >= before ? after - before : after, changed, more: r.more };
  }

  private ingest(e: Json): boolean {
    if (!e || typeof e !== 'object') return false;
    const t = typeof e.timestamp === 'string' ? Date.parse(e.timestamp) : NaN;
    const at = isFinite(t) ? t : undefined;
    if (at && (!this.lastAt || at > this.lastAt)) this.lastAt = at;
    switch (e.type) {
      case 'pr-link': {
        const p = parsePrUrl(e.prUrl);
        if (!p) return false;
        const cur = this.prLinks.get(p.url);
        if (cur) {
          if (at && (!cur.first || at < cur.first)) cur.first = at;
          if (at && (!cur.last || at > cur.last)) cur.last = at;
          return false;
        }
        this.prLinks.set(p.url, { first: at, last: at });
        return true;
      }
      case 'ai-title': {
        const title = typeof e.aiTitle === 'string' ? e.aiTitle : typeof e.title === 'string' ? e.title : undefined;
        if (!title || title === this.title) return false;
        this.title = title.slice(0, 300);
        return true;
      }
      case 'worktree-state': {
        const w = parseWorktreeState(e, this.sessionId, at);
        if (w) this.currentWorktree = w.path;
        else if (e.worktreeSession === null) this.currentWorktree = undefined;
        if (!w || this.worktrees.some((x) => x.path === w.path)) return false;
        this.worktrees.push(w);
        return true;
      }
      case 'assistant':
        return this.onAssistant(e, at);
      case 'user':
        return this.onUser(e, at);
    }
    return false;
  }

  /** Bash calls that commit or create a pull request: their results are read (see wants). */
  private watchCalls(e: Json) {
    const content = e?.type === 'assistant' ? e.message?.content : undefined;
    if (!Array.isArray(content)) return;
    const t = typeof e.timestamp === 'string' ? Date.parse(e.timestamp) : NaN;
    for (const b of content) {
      if (!b || b.type !== 'tool_use' || b.name !== 'Bash' || typeof b.id !== 'string' || this.pending.has(b.id)) continue;
      const cmd = typeof b.input?.command === 'string' ? b.input.command : '';
      const commit = isGitCommitCommand(cmd);
      const pr = isPrCreateCommand(cmd);
      if (!commit && !pr) continue;
      if (this.pending.size >= MAX_PENDING) this.pending.delete(this.pending.keys().next().value as string);
      this.pending.set(b.id, { commit, pr, command: cmd.slice(0, 20_000), cwd: typeof e.cwd === 'string' ? e.cwd : undefined, at: isFinite(t) ? t : undefined });
    }
  }

  private onAssistant(e: Json, at?: number): boolean {
    const content = e.message?.content;
    if (!Array.isArray(content)) return false;
    let changed = false;
    for (const b of content) {
      if (!b || b.type !== 'tool_use' || typeof b.name !== 'string') continue;
      const f = fileOp(b.name, b.input);
      if (f) changed = this.touch(f.path, f.op, at) || changed;
    }
    this.watchCalls(e);
    return changed;
  }

  private onUser(e: Json, at?: number): boolean {
    const content = e.message?.content;
    if (!Array.isArray(content)) return false;
    let changed = false;
    for (const b of content) {
      if (!b || b.type !== 'tool_result') continue;
      const p = this.pending.get(String(b.tool_use_id));
      if (!p) continue;
      this.pending.delete(String(b.tool_use_id));
      const out = textOf(b.content);
      const when = at ?? p.at;
      if (p.pr && b.is_error !== true) {
        for (const url of prUrlsIn(out)) {
          if (this.prCreated.has(url)) continue;
          this.prCreated.set(url, when);
          changed = true;
        }
      }
      if (!p.commit) continue;
      let lines = parseCommitLines(out);
      let inferred = false;
      if (!lines.length) {
        const q = inferQuietCommit(p.command, out, b.is_error === true);
        if (q) {
          lines = [q];
          inferred = true;
        }
      }
      const repoDir = commitDir(p.command, p.cwd);
      for (const l of lines) {
        if (this.commits.length >= MAX_COMMITS || this.commits.some((c) => c.sha === l.sha)) continue;
        this.commits.push({ ...l, repoDir, cwd: p.cwd, at: when, inferred: inferred || undefined });
        changed = true;
      }
    }
    return changed;
  }

  private touch(p: string, op: 'write' | 'edit', at?: number): boolean {
    const f = this.files.get(p);
    if (f) {
      if (!f.ops.includes(op)) f.ops.push(op);
      f.count++;
      if (at) f.lastAt = at;
      return true;
    }
    if (this.files.size >= MAX_FILES) return false;
    this.files.set(p, { path: p, display: displayPath(p, this.workspaceRoot), ops: [op], count: 1, lastAt: at });
    return true;
  }

  actor(labels?: (a: CodeActor) => string | undefined): CodeActor {
    const a: CodeActor =
      this.kind === 'main'
        ? { kind: 'session', sessionId: this.sessionId }
        : this.kind === 'run'
          ? { kind: 'run', sessionId: this.sessionId, runId: this.runId, agentId: this.agentId }
          : { kind: 'agent', sessionId: this.sessionId, agentId: this.agentId };
    const label = labels?.(a);
    if (label) a.label = label;
    return a;
  }
}

// ---------------------------------------------------------------- the scanner

export interface CodeScanOptions {
  projectsDir: string;
  /** Project slugs; null = every project. */
  projects: string[] | null;
  workspaceRoot?: string;
}

/** What the scanner found, by session. */
export interface SessionFindings {
  sessionId: string;
  project: string;
  title?: string;
  lastAt?: number;
  transcripts: TranscriptCode[];
}

/** Rediscover files at most this often (listing every session folder is not free). */
const DISCOVER_MS = 15_000;
const MAX_TRANSCRIPTS = 20_000;

/** Reads the transcripts of the chosen projects for pull requests, commits, file changes and worktrees. */
export class CodeScanner {
  private files = new Map<string, TranscriptCode>();
  private discoveredAt = 0;
  private journals = new Map<string, { mtime: number; labels: Map<string, string>; name?: string }>();
  private meta = new Map<string, string | undefined>();

  constructor(private opts: CodeScanOptions) {}

  get options(): CodeScanOptions {
    return this.opts;
  }

  /** New projects or folders: what was read for projects still in scope is kept. */
  setOptions(opts: CodeScanOptions) {
    const prev = this.opts;
    this.opts = opts;
    if (prev.projectsDir !== opts.projectsDir || prev.workspaceRoot !== opts.workspaceRoot) this.files.clear();
    else if (opts.projects) {
      const keep = new Set(opts.projects);
      for (const [k, f] of this.files) if (!keep.has(f.project)) this.files.delete(k);
    }
    this.discoveredAt = 0;
  }

  /** Forget everything (Refresh). */
  reset() {
    this.files.clear();
    this.journals.clear();
    this.meta.clear();
    this.discoveredAt = 0;
  }

  private projectDirs(): string[] {
    const base = this.opts.projectsDir;
    let names: string[];
    try {
      names = this.opts.projects ?? fs.readdirSync(base);
    } catch {
      return [];
    }
    return names.filter((n) => /^[A-Za-z0-9-]{1,255}$/.test(n)).map((n) => path.join(base, n));
  }

  /** Lists the transcripts of the projects in scope (new ones are added, gone ones dropped). */
  discover(force = false) {
    const now = Date.now();
    if (!force && now - this.discoveredAt < DISCOVER_MS && now >= this.discoveredAt) return;
    this.discoveredAt = now;
    const seen = new Set<string>();
    const add = (file: string, kind: FileKind, project: string, sessionId: string, agentId?: string, runId?: string) => {
      seen.add(file);
      if (this.files.has(file) || this.files.size >= MAX_TRANSCRIPTS) return;
      this.files.set(file, new TranscriptCode(file, kind, project, sessionId, agentId, runId, this.opts.workspaceRoot));
    };
    const list = (d: string) => {
      try {
        return fs.readdirSync(d);
      } catch {
        return [];
      }
    };
    for (const dir of this.projectDirs()) {
      const project = path.basename(dir);
      for (const name of list(dir)) {
        const id = sessionIdOfTranscript(name);
        if (id) add(path.join(dir, name), 'main', project, id);
      }
      for (const sessionId of listSessionDirs(dir)) {
        const sdir = sessionDirOf(dir, sessionId);
        const agents = sessionAgentsDir(sdir);
        for (const n of list(agents)) {
          const id = n.endsWith('.jsonl') ? agentIdOfFile(n) : undefined;
          if (id) add(path.join(agents, n), 'agent', project, sessionId, id);
        }
        const runs = runsDirOf(sdir);
        for (const runId of list(runs)) {
          if (!RUN_ID_RE.test(runId)) continue;
          for (const n of list(path.join(runs, runId))) {
            const id = n.endsWith('.jsonl') ? agentIdOfFile(n) : undefined;
            if (id) add(path.join(runs, runId, n), 'run', project, sessionId, id, runId);
          }
        }
      }
    }
    for (const k of [...this.files.keys()]) if (!seen.has(k)) this.files.delete(k);
  }

  /**
   * Reads new bytes, most recently written files first, up to `budget` bytes. Returns whether
   * anything changed and whether more is waiting.
   */
  step(budget: number): { changed: boolean; more: boolean } {
    this.discover();
    let changed = false;
    const due: TranscriptCode[] = [];
    for (const f of this.files.values()) {
      let st: fs.Stats;
      try {
        st = fs.statSync(f.file);
      } catch {
        continue;
      }
      if (f.ino && (st.ino !== f.ino || st.size < f.done)) {
        // Replaced or truncated: read it again from the start.
        const fresh = new TranscriptCode(f.file, f.kind, f.project, f.sessionId, f.agentId, f.runId, this.opts.workspaceRoot);
        this.files.set(f.file, fresh);
        changed = true;
        fresh.size = st.size;
        fresh.mtime = st.mtimeMs;
        fresh.ino = st.ino;
        due.push(fresh);
        continue;
      }
      f.size = st.size;
      f.mtime = st.mtimeMs;
      f.ino = st.ino;
      if (st.size > f.done) due.push(f);
    }
    due.sort((a, b) => b.mtime - a.mtime);
    let left = Math.max(64 * 1024, budget);
    let more = false;
    for (const f of due) {
      if (left <= 0) {
        more = true;
        break;
      }
      const r = f.read(left);
      left -= r.bytes;
      if (r.changed) changed = true;
      if (r.more) more = true;
    }
    return { changed, more };
  }

  progress(): { done: number; total: number; files: number } {
    let done = 0;
    let total = 0;
    for (const f of this.files.values()) {
      total += Math.max(0, f.size);
      done += Math.min(f.done, Math.max(0, f.size));
    }
    return { done, total, files: this.files.size };
  }

  /** The findings, by session (sessions with nothing found are left out). */
  sessions(): SessionFindings[] {
    const by = new Map<string, SessionFindings>();
    for (const f of this.files.values()) {
      const key = `${f.project}/${f.sessionId}`;
      let s = by.get(key);
      if (!s) by.set(key, (s = { sessionId: f.sessionId, project: f.project, transcripts: [] }));
      s.transcripts.push(f);
      if (f.kind === 'main' && f.title) s.title = f.title;
      if (f.lastAt && (!s.lastAt || f.lastAt > s.lastAt)) s.lastAt = f.lastAt;
    }
    return [...by.values()].filter((s) => s.transcripts.some((t) => t.prLinks.size || t.prCreated.size || t.commits.length || t.files.size || t.worktrees.length));
  }

  /** The sessions whose latest `worktree-state` record says they are in this worktree (a path, or a test on the path). */
  sessionsInWorktree(wt: string | ((p: string) => boolean)): string[] {
    const is = typeof wt === 'string' ? (p: string) => p === wt : wt;
    const out = new Set<string>();
    for (const f of this.files.values()) if (f.kind === 'main' && f.currentWorktree !== undefined && is(f.currentWorktree)) out.add(f.sessionId);
    return [...out];
  }

  /** Every `worktree-state` entry found, by worktree path (the first session that entered it). */
  worktreeEntries(): Map<string, WorktreeEntry> {
    const out = new Map<string, WorktreeEntry>();
    for (const f of this.files.values()) {
      for (const w of f.worktrees) {
        const cur = out.get(w.path);
        if (!cur || (w.at && cur.at && w.at < cur.at)) out.set(w.path, w);
      }
    }
    return out;
  }

  /** A transcript's title (main transcripts only). */
  titleOf(project: string, sessionId: string): string | undefined {
    for (const f of this.files.values()) if (f.kind === 'main' && f.sessionId === sessionId && f.project === project) return f.title;
    return undefined;
  }

  /**
   * A label for an agent from its files (Agent-tool agents: the meta file's description;
   * workflow agents: the journal's label, with the run's script name). Cached per file.
   */
  agentLabel(a: CodeActor, project: string): string | undefined {
    if (!a.agentId || !(AGENT_ID_RE.test(a.agentId) || /^[A-Za-z0-9_-]{1,64}$/.test(a.agentId))) return undefined;
    const sdir = sessionDirOf(path.join(this.opts.projectsDir, project), a.sessionId);
    if (a.kind === 'agent') {
      const meta = path.join(sessionAgentsDir(sdir), `agent-${a.agentId}.meta.json`);
      if (!this.meta.has(meta)) {
        let label: string | undefined;
        try {
          const st = fs.statSync(meta);
          if (st.isFile() && st.size < 1024 * 1024) {
            const o = JSON.parse(fs.readFileSync(meta, 'utf8'));
            label = typeof o?.description === 'string' ? o.description.slice(0, 200) : typeof o?.agentType === 'string' ? o.agentType : undefined;
          }
        } catch {
          label = undefined;
        }
        this.meta.set(meta, label);
      }
      return this.meta.get(meta);
    }
    if (a.kind === 'run' && a.runId && RUN_ID_RE.test(a.runId)) {
      const runDir = path.join(runsDirOf(sdir), a.runId);
      const j = this.journal(sdir, runDir, a.runId);
      const label = j?.labels.get(a.agentId);
      return [j?.name, label].filter(Boolean).join(' · ') || undefined;
    }
    return undefined;
  }

  private journal(sessionDir: string, runDir: string, runId: string) {
    const file = journalPath(runDir);
    let st: fs.Stats;
    try {
      st = fs.statSync(file);
    } catch {
      return undefined;
    }
    const cur = this.journals.get(file);
    if (cur && cur.mtime === st.mtimeMs) return cur;
    if (st.size > 32 * 1024 * 1024) return undefined;
    let text = '';
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      return undefined;
    }
    const j = parseJournal(text);
    const labels = new Map<string, string>();
    for (const c of j.calls.values()) for (const at of c.attempts) if (at.agentId && c.label) labels.set(at.agentId, c.label);
    const script = findRunScript(sessionDir, runId);
    const name = script ? scriptBaseName(path.basename(script), runId) : undefined;
    const v = { mtime: st.mtimeMs, labels, name };
    this.journals.set(file, v);
    return v;
  }
}

// ---------------------------------------------------------------- views

/** A stable, opaque id for a commit (the host maps it back to its folder and hash). */
export const commitId = (sessionId: string, sha: string, repoDir: string | undefined) =>
  crypto.createHash('sha256').update(`${sessionId}\0${sha}\0${repoDir ?? ''}`).digest('hex').slice(0, 24);

/** Pull requests across sessions, once per URL: who linked them and who created them. */
export function mergePrs(sessions: SessionFindings[], actorOf: (t: TranscriptCode) => CodeActor): PrLink[] {
  const by = new Map<string, PrLink & { linkedAt: Map<string, number> }>();
  const get = (url: string) => {
    let p = by.get(url);
    if (!p) {
      const parsed = parsePrUrl(url)!;
      p = { url, host: parsed.host, repo: parsed.repo, number: parsed.number, sessions: [], linkedAt: new Map() };
      by.set(url, p);
    }
    return p;
  };
  const span = (p: PrLink, t?: number) => {
    if (!t) return;
    if (!p.firstAt || t < p.firstAt) p.firstAt = t;
    if (!p.lastAt || t > p.lastAt) p.lastAt = t;
  };
  for (const s of sessions) {
    for (const t of s.transcripts) {
      for (const [url, l] of t.prLinks) {
        const p = get(url);
        span(p, l.first);
        span(p, l.last);
        p.linkedAt.set(s.sessionId, Math.max(p.linkedAt.get(s.sessionId) ?? 0, l.last ?? 0));
      }
      for (const [url, at] of t.prCreated) {
        const p = get(url);
        span(p, at);
        if (!p.linkedAt.has(s.sessionId)) p.linkedAt.set(s.sessionId, at ?? 0);
        // The earliest creator wins (a later `gh pr create` for the same branch prints the existing PR).
        if (!p.createdBy || (at && p.firstAt && at <= p.firstAt)) p.createdBy = actorOf(t);
      }
    }
  }
  return [...by.values()]
    .map(({ linkedAt, ...p }) => ({ ...p, sessions: [...linkedAt.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id) }))
    .sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0));
}

/** A session's commits, newest first, with their actors. */
export function sessionCommits(s: SessionFindings, actorOf: (t: TranscriptCode) => CodeActor, repoLabel: (dir: string | undefined) => string | undefined): CommitView[] {
  const out: CommitView[] = [];
  const seen = new Set<string>();
  for (const t of s.transcripts) {
    for (const c of t.commits) {
      const key = `${c.repoDir ?? ''}\0${c.sha}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        id: commitId(s.sessionId, c.sha, c.repoDir ?? c.cwd),
        sha: c.sha,
        branch: c.branch,
        subject: c.subject,
        repo: repoLabel(c.repoDir ?? c.cwd),
        at: c.at,
        actor: actorOf(t),
        inferred: c.inferred,
      });
    }
  }
  return out.sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
}

/** Looks a commit id up: its hash and the folders to try (the commit's own, then the record's cwd). */
export function findCommit(sessions: SessionFindings[], id: string): { sha: string; subject: string; dirs: string[] } | undefined {
  for (const s of sessions) {
    for (const t of s.transcripts) {
      for (const c of t.commits) {
        if (commitId(s.sessionId, c.sha, c.repoDir ?? c.cwd) !== id) continue;
        return { sha: c.sha, subject: c.subject, dirs: [...new Set([c.repoDir, c.cwd].filter((d): d is string => !!d))] };
      }
    }
  }
  return undefined;
}
