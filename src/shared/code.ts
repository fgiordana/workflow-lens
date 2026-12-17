// The Code section (block 4): pull requests and commits Claude made, the git worktrees of the
// workspace's repositories, and the disk usage of Claude Code's files. Types and pure helpers
// shared by the host, the data layer and the webview (no Node or VS Code dependency), and the
// validation of the webview's Code requests (untrusted input).
import type { FileTouch } from './protocol';

export type CodeTab = 'prs' | 'worktrees' | 'storage';
export const CODE_TABS: readonly CodeTab[] = ['prs', 'worktrees', 'storage'];
export const isCodeTab = (x: unknown): x is CodeTab => typeof x === 'string' && (CODE_TABS as readonly string[]).includes(x);

/** The webview's Code section state (persisted with the rest of its UI state). */
export interface CodeUi {
  tab: CodeTab;
  all?: boolean;
  /** Pull requests tab: show sessions with PRs, with commits, or any change. */
  filter?: 'prs' | 'commits' | 'all';
  session?: string | null;
  worktree?: string | null;
  project?: string | null;
}

// ---------------------------------------------------------------- pull requests and commits

/** Who did something: a session's main conversation, a workflow agent, or an Agent-tool agent. */
export interface CodeActor {
  kind: 'session' | 'run' | 'agent';
  sessionId: string;
  runId?: string;
  agentId?: string;
  /** A workflow agent's journal key, when its run is tracked (links into the run). */
  agentKey?: string;
  /** The agent's label or description, or the run's name. */
  label?: string;
}

/** A pull request, once per URL. */
export interface PrLink {
  /** Normalized URL: https://<host>/<owner>/<repo>/pull/<number>. */
  url: string;
  host: string;
  /** owner/repo */
  repo: string;
  number: number;
  firstAt?: number;
  lastAt?: number;
  /** Sessions that linked it (Claude Code's pr-link records), most recent first. */
  sessions: string[];
  /** The session, workflow agent or agent whose `gh pr create` printed it, when one did. */
  createdBy?: CodeActor;
}

/** A commit Claude made with `git commit` in a Bash call. */
export interface CommitView {
  /** Opaque id the host resolves to the repository folder and the hash. */
  id: string;
  sha: string;
  branch?: string;
  subject: string;
  /** The repository folder (display only; the host never takes it back from the webview). */
  repo?: string;
  at?: number;
  actor: CodeActor;
  /**
   * Read from a `git log` printed after a quiet commit rather than from the commit's own output
   * line: most likely, but not certainly, the commit that was made.
   */
  inferred?: boolean;
}

/** Files one actor wrote or edited (the same rules as the agent inspector's Files tab). */
export interface ActorFiles {
  actor: CodeActor;
  files: FileTouch[];
  /** More files than listed. */
  more?: number;
}

export interface SessionCode {
  sessionId: string;
  project: string;
  title?: string;
  live?: boolean;
  lastAt?: number;
  /** URLs of its pull requests (linked or created), in `CodePrsView.prs`. */
  prs: string[];
  commits: CommitView[];
  /** How many files its main conversation, workflow agents and agents wrote or edited. */
  fileCount: number;
  /** Only for the selected session: the files, by actor. */
  files?: ActorFiles[];
}

export interface ScanProgress {
  /** Bytes read and to read. */
  done: number;
  total: number;
  files: number;
}

export interface CodePrsView {
  /** workspace: this workspace's projects (and the worktrees Claude created in them); all: every project. */
  scope: 'workspace' | 'all';
  /** Sessions with a pull request, a commit or a file change; most recent first. */
  sessions: SessionCode[];
  prs: PrLink[];
  /** The transcripts are still being read (counts are partial). */
  loading: boolean;
  progress?: ScanProgress;
  /** `gh` lookups are switched off (workflowLens.pullRequests.liveStatus). */
  statusOff?: boolean;
  error?: string;
}

export type PrState = 'OPEN' | 'CLOSED' | 'MERGED';
export type PrErrorKind = 'missing' | 'auth' | 'rate' | 'notfound' | 'timeout' | 'other';

export interface ChecksSummary {
  pass: number;
  fail: number;
  pending: number;
  skipped: number;
  total: number;
}

/** A pull request's live status from `gh pr view`, or why it could not be read. */
export interface PrStatus {
  url: string;
  fetchedAt?: number;
  /** A lookup is queued or running. */
  pending?: boolean;
  state?: PrState;
  isDraft?: boolean;
  title?: string;
  mergedAt?: number;
  /** APPROVED | CHANGES_REQUESTED | REVIEW_REQUIRED, or undefined (none required). */
  reviewDecision?: string;
  checks?: ChecksSummary;
  head?: string;
  base?: string;
  /** The head commit (headRefOid): matches a worktree's branch head for the merged-PR signal. */
  headOid?: string;
  updatedAt?: number;
  error?: { kind: PrErrorKind; message: string };
}

// ---------------------------------------------------------------- worktrees

export type WorktreeOrigin = 'workflow' | 'named' | 'other';
export type StaleReason = 'missing' | 'merged' | 'squashed' | 'idle';

export interface WorktreeView {
  /** Opaque id (hash of the repository and the path); the host re-resolves it from `git worktree list`. */
  id: string;
  /** The main worktree's folder. */
  repo: string;
  path: string;
  /** Short branch name (refs/heads/ removed); undefined when detached. */
  branch?: string;
  head?: string;
  main: boolean;
  bare?: boolean;
  detached?: boolean;
  locked?: string | true;
  prunable?: string | true;
  /** Under <repo>/.claude/worktrees/: created by Claude Code (a workflow, EnterWorktree, --worktree). */
  claude: boolean;
  origin: WorktreeOrigin;
  /** The workflow run whose agents worked in it (from the folder name). */
  runId?: string;
  /** The session that created it, when a transcript recorded it. */
  sessionId?: string;
  sessionTitle?: string;
  /** Sessions that ran inside it (their own project folder). */
  sessionCount?: number;
  /** Uncommitted changes (`git status --porcelain`), counted; undefined when unknown. */
  dirty?: number;
  ahead?: number;
  behind?: number;
  /** What ahead/behind compare with: the upstream (origin/x) or the default branch. */
  compareWith?: string;
  lastCommitAt?: number;
  lastCommitSubject?: string;
  /** The branch is merged into the default branch (an ancestor of it). */
  merged?: boolean;
  /**
   * Not merged, but its net change is already in the default branch as one commit (a squash
   * merge): proved by patch equivalence (see gitSquashMerged).
   */
  squashMerged?: boolean;
  /** A folder of this VS Code window is in this worktree (the deepest worktree holding it). */
  thisWindow?: boolean;
  /** The open Claude Code sessions working in it now (see liveSessionsInWorktree). */
  liveSessions?: { sessionId: string; title?: string }[];
  /** Its workflow run, while that runs. */
  activeRun?: { runId: string; name: string };
  /** Squash-merged, and merging it into the default branch would change nothing (byte for byte; see gitMergeChangesNothing): needed for git branch -D. */
  squashExact?: boolean;
  /** A merged pull request into the default branch whose head is this branch's head (secondary signal; from gh). */
  mergedPr?: { number: number; url: string };
  /** Last git activity in it (its index file), for the idle rule. */
  activeAt?: number;
  stale?: StaleReason;
  /** Disk size, once computed. */
  size?: SizeInfo;
  error?: string;
}

export interface RepoView {
  /** Opaque id (for Prune). */
  id: string;
  repo: string;
  defaultBranch?: string;
  worktrees: WorktreeView[];
  error?: string;
}

export interface WorktreesView {
  repos: RepoView[];
  staleDays: number;
  loading: boolean;
  /** No workspace folder is a git repository (or git is missing). */
  note?: string;
}

export interface SizeInfo {
  bytes: number;
  files: number;
  /** The walk stopped at its bound: the size is at least this. */
  partial?: boolean;
  /** Being computed. */
  running?: boolean;
}

// ---------------------------------------------------------------- storage

export interface StorageSession {
  sessionId: string;
  /** Main transcript + its <session>/ folder (agents, workflows, tool results). */
  bytes: number;
  transcriptBytes: number;
  folderBytes: number;
  /** Last change (newest of the transcript and the folder entries read). */
  mtime: number;
  live?: boolean;
  title?: string;
}

export interface StorageProject {
  slug: string;
  /** The folder it belongs to, when the slug matches a workspace folder (display). */
  label?: string;
  bytes: number;
  sessions: number;
  /** The largest sessions (bounded). */
  largest: StorageSession[];
  /** Bytes outside session transcripts and folders (memory/, …). */
  otherBytes: number;
  partial?: boolean;
}

export interface StorageFolder {
  name: string;
  path: string;
  bytes: number;
  files: number;
  partial?: boolean;
  /** What Claude Code keeps there, when known. */
  about?: string;
}

export interface StorageView {
  configDir: string;
  projectsDir: string;
  projects: StorageProject[];
  folders: StorageFolder[];
  /** Background task output files (Claude Code's temp folder). */
  taskOutputs?: StorageFolder & { projects: Array<{ slug: string; bytes: number }> };
  totalBytes: number;
  loading: boolean;
  progress?: { done: number; total: number };
  scannedAt?: number;
  error?: string;
}

/** Sessions of a project that could be cleaned up, as the host listed them. */
export interface CleanupList {
  slug: string;
  days: number;
  sessions: StorageSession[];
  /** Live, recent or newer sessions left out, counted. */
  skipped: { live: number; recent: number };
  /** Older sessions beyond the batch (MAX_CLEANUP_BATCH): listed again after these are cleaned up. */
  more?: number;
  error?: string;
}

export const CLEANUP_DAYS = [30, 60, 90, 180] as const;

/** At most this many sessions are listed and cleaned up at a time (the oldest first). */
export const MAX_CLEANUP_BATCH = 1000;

// ---------------------------------------------------------------- messages

/** What the webview sends (validated by parseCodeRequest). */
export type CodeRequest =
  /** The Code section is shown (tab), or hidden (null); `session`: the selected session (its files are sent). */
  | { action: 'view'; tab: CodeTab | null; all?: boolean; session?: string | null }
  /** The pull request rows on screen: only their status is looked up. */
  | { action: 'visiblePrs'; urls: string[] }
  | { action: 'refresh'; tab: CodeTab }
  | { action: 'openPr'; url: string }
  /** The pull request chips on screen anywhere in the dashboard (runs, sessions, agents). */
  | { action: 'chipPrs'; urls: string[] }
  | { action: 'openCommit'; id: string }
  | { action: 'worktree'; op: 'open' | 'reveal' | 'size' | 'remove'; id: string; deleteBranch?: boolean }
  | { action: 'prune'; repo: string }
  /** Disk sizes of every worktree (one after another), and stopping that. */
  | { action: 'sizes' }
  | { action: 'cancelSizes' }
  | { action: 'cleanupList'; slug: string; days: number }
  | { action: 'cleanup'; slug: string; days: number; sessions: string[]; archive: boolean }
  | { action: 'revealStorage'; target: 'config' | 'projects' | 'tasks' | 'project'; slug?: string };

/** What the host sends. */
export type CodeUpdate =
  | { kind: 'prs'; view: CodePrsView }
  | { kind: 'status'; statuses: PrStatus[] }
  | { kind: 'worktrees'; view: WorktreesView }
  | { kind: 'storage'; view: StorageView }
  | { kind: 'cleanup'; list: CleanupList | null }
  /** Show a tab (a command asked for it). */
  | { kind: 'focus'; tab: CodeTab };

const SESSION_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SLUG_RE = /^[A-Za-z0-9-]{1,255}$/;
/** Opaque ids the host hands out (commit, worktree): short hex digests. */
export const CODE_ID_RE = /^[0-9a-f]{16,40}$/;
/** https://<host>/<owner>/<repo>/pull/<n> (the only pull request URLs the host looks up or opens). */
export const PR_URL_RE = /^https:\/\/([A-Za-z0-9.-]{1,253}(?::\d{1,5})?)\/([A-Za-z0-9_.-]{1,100})\/([A-Za-z0-9_.-]{1,100})\/pull\/([1-9]\d{0,8})$/;
const MAX_VISIBLE = 200;

/** Validates an untrusted Code request; undefined when anything is off. */
export function parseCodeRequest(x: unknown): CodeRequest | undefined {
  if (!x || typeof x !== 'object') return undefined;
  const o = x as Record<string, unknown>;
  const str = (k: string, re: RegExp) => (typeof o[k] === 'string' && re.test(o[k] as string) ? (o[k] as string) : undefined);
  switch (o.action) {
    case 'view': {
      if (o.tab !== null && !isCodeTab(o.tab)) return undefined;
      const session = o.session === undefined || o.session === null ? null : str('session', SESSION_RE);
      if (session === undefined) return undefined;
      return { action: 'view', tab: o.tab as CodeTab | null, all: o.all === true, session };
    }
    case 'visiblePrs':
    case 'chipPrs': {
      if (!Array.isArray(o.urls)) return undefined;
      const urls = o.urls.filter((u): u is string => typeof u === 'string' && PR_URL_RE.test(u)).slice(0, MAX_VISIBLE);
      return { action: o.action, urls };
    }
    case 'refresh':
      return isCodeTab(o.tab) ? { action: 'refresh', tab: o.tab } : undefined;
    case 'openPr': {
      const url = str('url', PR_URL_RE);
      return url ? { action: 'openPr', url } : undefined;
    }
    case 'openCommit': {
      const id = str('id', CODE_ID_RE);
      return id ? { action: 'openCommit', id } : undefined;
    }
    case 'worktree': {
      const id = str('id', CODE_ID_RE);
      if (!id || (o.op !== 'open' && o.op !== 'reveal' && o.op !== 'size' && o.op !== 'remove')) return undefined;
      return { action: 'worktree', op: o.op, id, deleteBranch: o.deleteBranch === true };
    }
    case 'prune': {
      const repo = str('repo', CODE_ID_RE);
      return repo ? { action: 'prune', repo } : undefined;
    }
    case 'sizes':
    case 'cancelSizes':
      return { action: o.action };
    case 'cleanupList':
    case 'cleanup': {
      const slug = str('slug', SLUG_RE);
      const days = typeof o.days === 'number' && (CLEANUP_DAYS as readonly number[]).includes(o.days) ? o.days : undefined;
      if (!slug || days === undefined) return undefined;
      if (o.action === 'cleanupList') return { action: 'cleanupList', slug, days };
      if (!Array.isArray(o.sessions) || o.sessions.length > MAX_CLEANUP_BATCH) return undefined;
      const sessions = [...new Set(o.sessions.filter((s): s is string => typeof s === 'string' && SESSION_RE.test(s)))];
      if (sessions.length !== o.sessions.length) return undefined;
      return { action: 'cleanup', slug, days, sessions, archive: o.archive === true };
    }
    case 'revealStorage': {
      if (o.target !== 'config' && o.target !== 'projects' && o.target !== 'tasks' && o.target !== 'project') return undefined;
      const slug = o.target === 'project' ? str('slug', SLUG_RE) : undefined;
      if (o.target === 'project' && !slug) return undefined;
      return { action: 'revealStorage', target: o.target, slug };
    }
  }
  return undefined;
}

// ---------------------------------------------------------------- helpers

/** Parses and normalizes a pull request URL (host lowercased; a trailing slash, /files, query or fragment dropped). */
export function parsePrUrl(x: unknown): { url: string; host: string; repo: string; number: number } | undefined {
  if (typeof x !== 'string' || x.length > 600) return undefined;
  const m = /^(https:\/\/[^/\s]+\/[^/\s]+\/[^/\s]+\/pull\/\d+)(?:[/?#]\S*)?$/.exec(x.trim());
  if (!m) return undefined;
  const raw = m[1];
  const host = raw.slice(8, raw.indexOf('/', 8)).toLowerCase();
  const url = `https://${host}${raw.slice(raw.indexOf('/', 8))}`;
  const p = PR_URL_RE.exec(url);
  if (!p) return undefined;
  return { url, host, repo: `${p[2]}/${p[3]}`, number: Number(p[4]) };
}

/** A pull request state for display: Open, Draft, Merged, Closed. */
export function prStateLabel(s: Pick<PrStatus, 'state' | 'isDraft'>): string {
  if (s.state === 'OPEN') return s.isDraft ? 'Draft' : 'Open';
  return s.state === 'MERGED' ? 'Merged' : s.state === 'CLOSED' ? 'Closed' : '';
}

/** The sessions the Pull requests list shows: by what they have, then by a search over titles, PRs, commits and branches. */
export function filterCodeSessions(
  sessions: SessionCode[],
  prs: PrLink[],
  statuses: Record<string, PrStatus | undefined>,
  filter: 'prs' | 'commits' | 'all',
  search: string,
): SessionCode[] {
  const q = search.trim().toLowerCase();
  const byUrl = new Map(prs.map((p) => [p.url, p]));
  const has = (v: string | undefined) => !!v && v.toLowerCase().includes(q);
  return sessions.filter((s) => {
    if (filter === 'prs' && !s.prs.length) return false;
    if (filter === 'commits' && !s.commits.length) return false;
    if (!q) return true;
    if (has(s.title) || s.sessionId.startsWith(q) || has(s.project)) return true;
    const prHit = s.prs.some((u) => {
      const p = byUrl.get(u);
      const st = statuses[u];
      return has(u) || (!!p && has(`${p.repo}#${p.number}`)) || has(st?.title) || has(st?.head);
    });
    return prHit || s.commits.some((c) => c.sha.startsWith(q) || has(c.subject) || has(c.branch));
  });
}

/**
 * Text for a (non-modal) notification, which renders [text](link) as a link: control and
 * direction characters become spaces and square brackets are dropped, so a path, a branch, a lock
 * reason or a command's error output cannot form a link or break the line.
 */
export function noteText(s: string, max = 1000): string {
  return s
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]+/g, ' ')
    .replace(/[[\]]/g, '')
    .replace(/ {2,}/g, ' ')
    .trim()
    .slice(0, max);
}

/** Byte size with GB: 512 B, 3.4 KB, 12 MB, 2.1 GB. */
export function fmtSize(n: number | undefined): string {
  if (n === undefined || !isFinite(n) || n < 0) return '–';
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v < 10 ? 1 : 0)} ${units[i]}`;
}

/** Counts a statusCheckRollup (CheckRun and StatusContext entries) by outcome. */
export function summarizeChecks(rollup: unknown): ChecksSummary | undefined {
  if (!Array.isArray(rollup)) return undefined;
  const s: ChecksSummary = { pass: 0, fail: 0, pending: 0, skipped: 0, total: 0 };
  for (const c of rollup) {
    if (!c || typeof c !== 'object') continue;
    const o = c as Record<string, unknown>;
    const up = (v: unknown) => (typeof v === 'string' ? v.toUpperCase() : '');
    s.total++;
    if (o.__typename === 'StatusContext' || (o.state !== undefined && o.status === undefined)) {
      const st = up(o.state);
      if (st === 'SUCCESS') s.pass++;
      else if (st === 'FAILURE' || st === 'ERROR') s.fail++;
      else s.pending++; // PENDING, EXPECTED
      continue;
    }
    const status = up(o.status);
    if (status && status !== 'COMPLETED') {
      s.pending++;
      continue;
    }
    const concl = up(o.conclusion);
    if (concl === 'SUCCESS') s.pass++;
    else if (concl === 'SKIPPED' || concl === 'NEUTRAL' || concl === 'CANCELLED' || concl === 'STALE') s.skipped++;
    else if (concl === '') s.pending++;
    else s.fail++; // FAILURE, TIMED_OUT, ACTION_REQUIRED, STARTUP_FAILURE
  }
  return s;
}

/** The checks summary as short text: "3 ✓ · 1 ✗ · 2 …". */
export function checksText(c: ChecksSummary | undefined): string {
  if (!c || !c.total) return '';
  return [c.pass ? `${c.pass} passed` : '', c.fail ? `${c.fail} failed` : '', c.pending ? `${c.pending} pending` : '', c.skipped ? `${c.skipped} skipped` : ''].filter(Boolean).join(' · ');
}

/**
 * Why a worktree looks stale, if it does: its folder is missing (prunable); its branch is merged
 * (or squash-merged: patch-equivalent, or a merged pull request for its head) into the default
 * branch and nothing is uncommitted; or no commit and no git activity for `staleDays` with
 * nothing uncommitted. The main worktree is never stale.
 */
export function staleReason(
  w: Pick<WorktreeView, 'main' | 'prunable' | 'merged' | 'squashMerged' | 'mergedPr' | 'dirty' | 'lastCommitAt' | 'activeAt' | 'branch' | 'locked'>,
  opts: { staleDays: number; now: number; defaultBranch?: string },
): StaleReason | undefined {
  if (w.main) return undefined;
  if (w.prunable) return 'missing';
  if (w.locked) return undefined;
  if (w.dirty === undefined || w.dirty > 0) return undefined;
  const recent = 24 * 3600e3;
  if ((w.merged || w.squashMerged || w.mergedPr) && w.branch && w.branch !== opts.defaultBranch && !(w.activeAt && opts.now - w.activeAt < recent)) return w.merged ? 'merged' : 'squashed';
  const days = Math.max(1, opts.staleDays) * 86400e3;
  const last = Math.max(w.lastCommitAt ?? 0, w.activeAt ?? 0);
  if (last && opts.now - last > days) return 'idle';
  return undefined;
}

export const STALE_LABEL: Record<StaleReason, string> = {
  missing: 'folder missing',
  merged: 'merged',
  squashed: 'squash-merged',
  idle: 'idle',
};

/** How a worktree's branch got into the default branch, for display: merged (in its history), squash-merged, or not known to be. */
export function mergeState(w: Pick<WorktreeView, 'merged' | 'squashMerged' | 'mergedPr'>): 'merged' | 'squash-merged' | undefined {
  if (w.merged) return 'merged';
  return w.squashMerged || w.mergedPr ? 'squash-merged' : undefined;
}

/** The Claude Code worktree folder name a path ends in (…/.claude/worktrees/<name>), else undefined. */
export function claudeWorktreeName(p: string): string | undefined {
  const m = /[\\/]\.claude[\\/]worktrees[\\/]([^\\/]+)[\\/]?$/.exec(p);
  return m ? m[1] : undefined;
}

/** The run id of a workflow worktree name (`<runId>-<n>`, e.g. wf_7a2e9a98-31b-3), else undefined. */
export function worktreeRunId(name: string | undefined): string | undefined {
  const m = name ? /^(wf_[a-z0-9-]{6,40}?)-(\d{1,4})$/.exec(name) : null;
  return m ? m[1] : undefined;
}

/** A project folder name (slug) for display: the last path segments of the folder it stands for. */
export function slugLabel(slug: string): string {
  const parts = slug.replace(/^-+/, '').split('-').filter(Boolean);
  return parts.slice(-3).join('-') || slug;
}
