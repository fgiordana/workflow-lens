// Git worktrees of a repository: `git worktree list --porcelain` parsed, each worktree's state
// (uncommitted changes, ahead/behind, last commit, merged into the default branch), the checks
// that run before removing one, and `git show` for a commit. git runs with an argument list
// (never a shell), a timeout, no prompts and no optional locks. No VS Code dependency.
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { WorktreeView } from '../shared/code';
import { claudeWorktreeName, worktreeRunId } from '../shared/code';
import { Limiter, run, type ExecResult } from './exec';

// ---------------------------------------------------------------- parsers

export interface PorcelainWorktree {
  path: string;
  head?: string;
  /** Full ref (refs/heads/x). */
  branch?: string;
  bare?: boolean;
  detached?: boolean;
  locked?: string | true;
  prunable?: string | true;
}

/** Parses `git worktree list --porcelain` (blank-line separated records; the first is the main worktree). */
export function parseWorktreePorcelain(text: string): PorcelainWorktree[] {
  const out: PorcelainWorktree[] = [];
  let cur: PorcelainWorktree | undefined;
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (!line) {
      cur = undefined;
      continue;
    }
    const sp = line.indexOf(' ');
    const key = sp < 0 ? line : line.slice(0, sp);
    const val = sp < 0 ? '' : line.slice(sp + 1);
    if (key === 'worktree') {
      cur = { path: val };
      out.push(cur);
      continue;
    }
    if (!cur) continue;
    if (key === 'HEAD' && /^[0-9a-f]{40,64}$/.test(val)) cur.head = val;
    else if (key === 'branch' && val.startsWith('refs/')) cur.branch = val;
    else if (key === 'bare') cur.bare = true;
    else if (key === 'detached') cur.detached = true;
    else if (key === 'locked') cur.locked = val || true;
    else if (key === 'prunable') cur.prunable = val || true;
  }
  return out.filter((w) => path.isAbsolute(w.path));
}

/** The paths of `git status --porcelain=v1` lines (renames as "old -> new"). */
export function parseStatusPorcelain(text: string): string[] {
  return text
    .split('\n')
    .map((l) => l.replace(/\r$/, ''))
    .filter((l) => l.length > 3)
    .map((l) => `${l.slice(0, 2).trim() || '?'} ${l.slice(3)}`);
}

/** `git rev-list --left-right --count A...B` → behind (left) and ahead (right). */
export function parseLeftRight(text: string): { behind: number; ahead: number } | undefined {
  const m = /^(\d+)\s+(\d+)\s*$/.exec(text.trim());
  return m ? { behind: Number(m[1]), ahead: Number(m[2]) } : undefined;
}

export const shortBranch = (ref: string | undefined) => (ref ? ref.replace(/^refs\/heads\//, '') : undefined);

/** A branch name git accepts and that cannot pass for an option. */
export const isSafeBranch = (b: unknown): b is string =>
  typeof b === 'string' && b.length > 0 && b.length <= 250 && !b.startsWith('-') && !/[\s~^:?*[\\\0]|\.\.|@\{|\/\/|\.lock$|^\/|\/$/.test(b);

export const worktreeId = (repo: string, wtPath: string) => crypto.createHash('sha256').update(`wt\0${repo}\0${wtPath}`).digest('hex').slice(0, 24);
export const repoId = (repo: string) => crypto.createHash('sha256').update(`repo\0${repo}`).digest('hex').slice(0, 24);

// ---------------------------------------------------------------- git calls

const git = (cwd: string, args: string[], timeoutMs = 15_000, signal?: AbortSignal): Promise<ExecResult> => run('git', args, { cwd, timeoutMs, signal });

export interface RepoInfo {
  /** The main worktree's folder. */
  root: string;
  /** The shared .git folder (absolute). */
  commonDir: string;
}

/** The repository a folder belongs to (its main worktree and shared .git folder), or an error. */
export async function repoOf(dir: string): Promise<RepoInfo | { error: string; missing?: boolean }> {
  const r = await git(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir', '--show-toplevel']);
  if (r.missing) return { error: 'git is not installed or not on the PATH.', missing: true };
  if (r.code !== 0) return { error: r.stderr.split('\n')[0]?.slice(0, 300) || 'Not a git repository.' };
  const [commonDir, top] = r.stdout.split('\n').map((s) => s.trim());
  if (!commonDir || !path.isAbsolute(commonDir)) return { error: 'Could not find the repository folder.' };
  const list = await listWorktrees(top || dir);
  const root = !('error' in list) && list[0] && !list[0].bare ? list[0].path : path.basename(commonDir) === '.git' ? path.dirname(commonDir) : top || dir;
  return { root, commonDir };
}

export async function listWorktrees(repo: string): Promise<PorcelainWorktree[] | { error: string }> {
  const r = await git(repo, ['worktree', 'list', '--porcelain']);
  if (r.code !== 0) return { error: r.missing ? 'git is not installed or not on the PATH.' : r.stderr.split('\n')[0]?.slice(0, 300) || 'git worktree list failed.' };
  return parseWorktreePorcelain(r.stdout);
}

/** The default branch to compare with: origin's HEAD (as a local branch when there is one), else main / master. */
export async function defaultBranchOf(repo: string, mainBranch?: string): Promise<string | undefined> {
  const exists = async (ref: string) => (await git(repo, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])).code === 0;
  const r = await git(repo, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']);
  const remote = r.code === 0 ? r.stdout.trim() : '';
  if (remote.startsWith('origin/')) {
    const local = remote.slice('origin/'.length);
    if (isSafeBranch(local) && (await exists(`refs/heads/${local}`))) return local;
    if (isSafeBranch(remote)) return remote;
  }
  for (const b of ['main', 'master']) if (await exists(`refs/heads/${b}`)) return b;
  return mainBranch;
}

/** `git status --porcelain` of a worktree: its uncommitted changes (untracked files included). */
export async function worktreeChanges(wtPath: string, signal?: AbortSignal): Promise<string[] | { error: string }> {
  const r = await git(wtPath, ['status', '--porcelain=v1', '--ignore-submodules=dirty'], 30_000, signal);
  if (r.code !== 0) return { error: r.stderr.split('\n')[0]?.slice(0, 300) || 'git status failed.' };
  return parseStatusPorcelain(r.stdout);
}

/** Fills in a worktree's state: changes, ahead/behind, last commit, merged, last activity. */
export async function worktreeState(w: PorcelainWorktree, repo: string, defaultBranch: string | undefined): Promise<Partial<WorktreeView>> {
  const out: Partial<WorktreeView> = {};
  if (w.prunable || w.bare) return out;
  if (!fs.existsSync(w.path)) {
    out.prunable = true;
    return out;
  }
  const changes = await worktreeChanges(w.path);
  if ('error' in changes) out.error = changes.error;
  else out.dirty = changes.length;
  const log = await git(w.path, ['log', '-1', '--format=%ct%x09%s']);
  if (log.code === 0) {
    const [ct, ...subject] = log.stdout.trim().split('\t');
    const t = Number(ct) * 1000;
    if (isFinite(t) && t > 0) out.lastCommitAt = t;
    out.lastCommitSubject = subject.join('\t').slice(0, 300) || undefined;
  }
  const up = await git(w.path, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
  const upstream = up.code === 0 ? up.stdout.trim() : '';
  const base = upstream && !upstream.startsWith('-') ? upstream : defaultBranch;
  const branch = shortBranch(w.branch);
  if (base && !(base === branch && !upstream)) {
    const lr = await git(w.path, ['rev-list', '--left-right', '--count', `${base}...HEAD`]);
    const c = lr.code === 0 ? parseLeftRight(lr.stdout) : undefined;
    if (c) {
      out.ahead = c.ahead;
      out.behind = c.behind;
      out.compareWith = base;
    }
  }
  if (defaultBranch && w.head && branch && branch !== defaultBranch) {
    const m = await git(repo, ['merge-base', '--is-ancestor', w.head, defaultBranch]);
    if (m.code === 0) out.merged = true;
    else if (m.code === 1) out.merged = false;
  }
  const idx = await git(w.path, ['rev-parse', '--path-format=absolute', '--git-path', 'index']);
  if (idx.code === 0) {
    try {
      out.activeAt = fs.statSync(idx.stdout.trim()).mtimeMs;
    } catch {
      /* no index yet */
    }
  }
  return out;
}

/** Lists a repository's worktrees with their state (at most `concurrency` worktrees at a time). */
export async function repoWorktrees(repo: string, opts: { concurrency?: number } = {}): Promise<{ defaultBranch?: string; worktrees: WorktreeView[] } | { error: string }> {
  const list = await listWorktrees(repo);
  if ('error' in list) return list;
  const mainBranch = shortBranch(list[0]?.branch);
  const defaultBranch = await defaultBranchOf(repo, mainBranch);
  const lim = new Limiter(Math.max(1, opts.concurrency ?? 4));
  const worktrees = await Promise.all(
    list.map((w, i) =>
      lim.run(async (): Promise<WorktreeView> => {
        const name = claudeWorktreeName(w.path);
        const runId = worktreeRunId(name);
        const base: WorktreeView = {
          id: worktreeId(repo, w.path),
          repo,
          path: w.path,
          branch: shortBranch(w.branch),
          head: w.head,
          main: i === 0,
          bare: w.bare,
          detached: w.detached,
          locked: w.locked,
          prunable: w.prunable,
          claude: !!name,
          origin: runId ? 'workflow' : name ? 'named' : 'other',
          runId,
        };
        return { ...base, ...(await worktreeState(w, repo, defaultBranch)) };
      }),
    ),
  );
  return { defaultBranch, worktrees };
}

/**
 * Checks a folder is a linked worktree of the repository (not the main one): its `.git` is a file
 * pointing into <commonDir>/worktrees/. Returns its real path, or why not.
 */
export function checkLinkedWorktree(wtPath: string, commonDir: string): { real: string } | { error: string } {
  if (!path.isAbsolute(wtPath) || wtPath.includes('\0')) return { error: 'The path is not absolute.' };
  let st: fs.Stats;
  try {
    st = fs.lstatSync(wtPath);
  } catch {
    return { error: 'The folder no longer exists.' };
  }
  if (st.isSymbolicLink()) return { error: 'The worktree folder is a symbolic link.' };
  if (!st.isDirectory()) return { error: 'The path is not a folder.' };
  let dotgit: fs.Stats;
  try {
    dotgit = fs.lstatSync(path.join(wtPath, '.git'));
  } catch {
    return { error: 'The folder has no .git file, so it is not a linked worktree.' };
  }
  if (!dotgit.isFile()) return { error: 'The folder has a .git folder: it is a main worktree (or a separate repository), not a linked worktree.' };
  let text = '';
  try {
    text = fs.readFileSync(path.join(wtPath, '.git'), 'utf8').slice(0, 8192);
  } catch {
    return { error: 'Its .git file cannot be read.' };
  }
  const m = /^gitdir:\s*(.+?)\s*$/m.exec(text);
  if (!m) return { error: 'Its .git file does not point to a repository.' };
  let gitdir: string;
  let realCommon: string;
  let real: string;
  try {
    gitdir = fs.realpathSync(path.resolve(wtPath, m[1]));
    realCommon = fs.realpathSync(commonDir);
    real = fs.realpathSync(wtPath);
  } catch {
    return { error: 'Its git folder cannot be resolved.' };
  }
  const worktrees = path.join(realCommon, 'worktrees');
  if (path.dirname(gitdir) !== worktrees) return { error: 'Its .git file points outside this repository’s worktrees.' };
  if (real === path.dirname(realCommon)) return { error: 'This is the main worktree.' };
  return { real };
}

/** The commit is an ancestor of (merged into) the branch. */
export async function gitIsMerged(repo: string, head: string, branch: string): Promise<boolean> {
  if (!SHA_RE.test(head) || !isSafeBranch(branch)) return false;
  return (await git(repo, ['merge-base', '--is-ancestor', head, branch])).code === 0;
}

export async function gitWorktreeRemove(repo: string, wtPath: string): Promise<ExecResult> {
  return git(repo, ['worktree', 'remove', '--', wtPath], 60_000);
}

export async function gitWorktreePrune(repo: string): Promise<ExecResult> {
  return git(repo, ['worktree', 'prune'], 60_000);
}

/** Deletes a merged branch (`git branch -d`, which refuses an unmerged one; never -D). */
export async function gitDeleteMergedBranch(repo: string, branch: string): Promise<ExecResult> {
  if (!isSafeBranch(branch)) return { code: -1, stdout: '', stderr: 'Not a valid branch name.' };
  return git(repo, ['branch', '-d', branch]);
}

export const SHA_RE = /^[0-9a-f]{7,64}$/;

/** `git show` of a commit (stat and patch, no external diff or text conversion), cut at maxBytes. */
export async function gitShow(dir: string, sha: string, maxBytes = 4 * 1024 * 1024): Promise<{ text: string } | { error: string }> {
  if (!SHA_RE.test(sha)) return { error: 'Not a commit hash.' };
  const r = await run('git', ['show', '--no-color', '--no-ext-diff', '--no-textconv', '--stat', '--patch', '--format=fuller', sha, '--'], { cwd: dir, timeoutMs: 20_000, maxBuffer: maxBytes });
  if (r.overflow) return { text: `${r.stdout}\n\n… (cut at ${Math.round(maxBytes / 1024 / 1024)} MB)` };
  if (r.code !== 0) return { error: r.missing ? 'git is not installed or not on the PATH.' : r.stderr.split('\n')[0]?.slice(0, 300) || 'git show failed.' };
  return { text: r.stdout };
}
