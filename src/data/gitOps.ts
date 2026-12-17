// Git worktrees of a repository: `git worktree list --porcelain` parsed, each worktree's state
// (uncommitted changes, ahead/behind, last commit, merged or squash-merged into the default branch), the checks
// that run before removing one, and `git show` for a commit. git runs with an argument list
// (never a shell), a timeout, no prompts and no optional locks. No VS Code dependency.
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { WorktreeView } from '../shared/code';
import { claudeWorktreeName, worktreeRunId } from '../shared/code';
import { Limiter, quietEnv, run, type ExecResult } from './exec';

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
  // Submodule changes count (git's own clean check before removing a worktree ignores none).
  const r = await git(wtPath, ['status', '--porcelain=v1', '--ignore-submodules=none'], 30_000, signal);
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
    else if (m.code === 1) {
      out.merged = false;
      // Squash-merged (or its single commit cherry-picked or rebase-merged): not in the history, but its net change is.
      if ((await gitSquashMerged(repo, w.head, defaultBranch)) === true) {
        out.squashMerged = true;
        // git cherry ignores whitespace: git branch -D is only offered when merging it would change nothing at all.
        if ((await gitMergeChangesNothing(repo, w.head, defaultBranch)) === true) out.squashExact = true;
      }
    }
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
export function checkLinkedWorktree(wtPath: string, commonDir: string): { real: string; admin: string } | { error: string } {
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
  return { real, admin: gitdir };
}

/**
 * git's own folder for a linked worktree (<commonDir>/worktrees/<id>, holding its index, HEAD,
 * reflog and submodule repositories), found by its `gitdir` file; works when the worktree
 * folder is gone.
 */
export function worktreeAdminDir(commonDir: string, wtPath: string): string | undefined {
  let base: string;
  try {
    base = path.join(fs.realpathSync(commonDir), 'worktrees');
  } catch {
    return undefined;
  }
  const want = path.resolve(wtPath);
  let wantReal = want;
  try {
    wantReal = fs.realpathSync(want);
  } catch {
    /* gone */
  }
  let names: string[] = [];
  try {
    names = fs.readdirSync(base);
  } catch {
    return undefined;
  }
  for (const n of names) {
    const dir = path.join(base, n);
    let text = '';
    try {
      text = fs.readFileSync(path.join(dir, 'gitdir'), 'utf8').slice(0, 8192).trim();
    } catch {
      continue;
    }
    if (!text) continue;
    const wt = path.dirname(path.resolve(dir, text));
    if (wt === want || wt === wantReal) return dir;
  }
  return undefined;
}

/**
 * Whether a worktree has submodules, as git checks before removing one: a `modules` folder in its
 * admin folder (submodule repositories, which removing the worktree deletes), or gitlinks
 * (mode 160000) in its index. An error when the index cannot be read.
 */
export async function worktreeSubmodules(wtPath: string | undefined, admin: string | undefined): Promise<{ found: boolean; error?: string }> {
  if (admin) {
    try {
      fs.lstatSync(path.join(admin, 'modules'));
      return { found: true };
    } catch {
      /* none */
    }
  }
  if (!wtPath || !fs.existsSync(wtPath)) return { found: false };
  const r = await run('git', ['ls-files', '--stage'], { cwd: wtPath, timeoutMs: 30_000, maxBuffer: 256 * 1024 * 1024 });
  if (r.code !== 0) return { found: false, error: r.missing ? 'git is not installed or not on the PATH.' : r.stderr.split('\n')[0]?.slice(0, 300) || 'git ls-files failed.' };
  return { found: /^160000 /m.test(r.stdout) };
}

export interface RemovalFacts {
  /** The worktree's real path (undefined when its folder is gone). */
  real?: string;
  /** Real paths of the repository's other listed worktrees. */
  others: string[];
  /** The workflow run the worktree belongs to, when known. */
  run?: { name: string; status: string };
  /** Open Claude Code sessions working in the worktree. */
  liveSessions: string[];
  submodules: { found: boolean; error?: string };
  /** Real paths of this window's workspace folders. */
  workspaceFolders: string[];
}

const within = (root: string, p: string) => p !== root && p.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

/**
 * Whether a worktree may be removed now: never while a run or a session works in it, while it
 * holds other worktrees, or with submodules (whose repositories git keeps in its admin folder and
 * would delete for good). An open workspace folder there is only a warning.
 */
export function removalVerdict(f: RemovalFacts): { refuse?: string; warnings: string[] } {
  const warnings: string[] = [];
  if (f.run && (f.run.status === 'running' || f.run.status === 'stalled')) return { refuse: `the workflow run ${f.run.name} that uses it is still ${f.run.status === 'stalled' ? 'running (quiet)' : 'running'}`, warnings };
  if (f.liveSessions.length) return { refuse: `${f.liveSessions.length === 1 ? 'a Claude Code session is' : `${f.liveSessions.length} Claude Code sessions are`} open in it (${f.liveSessions.map((s) => s.slice(0, 8)).join(', ')})`, warnings };
  if (f.submodules.error) return { refuse: `could not check it for submodules (${f.submodules.error})`, warnings };
  if (f.submodules.found) return { refuse: 'it has submodules: git keeps their repositories (with any unpushed commits) in its own folder for this worktree and removing the worktree deletes them for good. Remove it with git by hand if you are sure', warnings };
  if (f.real) {
    const nested = f.others.filter((o) => within(f.real!, o));
    if (nested.length) return { refuse: `other worktrees are inside it (${nested.slice(0, 5).join(', ')}${nested.length > 5 ? ', …' : ''}); remove them first`, warnings };
    for (const ws of f.workspaceFolders) if (ws === f.real || within(f.real, ws)) warnings.push(`${ws} is open in this window as a workspace folder; it will be missing.`);
  }
  return { warnings };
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

/** Deletes a merged branch (`git branch -d`, which refuses an unmerged one). */
export async function gitDeleteMergedBranch(repo: string, branch: string): Promise<ExecResult> {
  if (!isSafeBranch(branch)) return { code: -1, stdout: '', stderr: 'Not a valid branch name.' };
  return git(repo, ['branch', '-d', branch]);
}

/**
 * Force-deletes a squash-merged branch (`git branch -D`, since -d refuses a branch whose commits
 * are not in the default branch's history). Only for a branch gitSquashMerged proved just before,
 * whose head was checked to be the one proved (see the Code section's Remove).
 */
export async function gitDeleteSquashedBranch(repo: string, branch: string): Promise<ExecResult> {
  if (!isSafeBranch(branch)) return { code: -1, stdout: '', stderr: 'Not a valid branch name.' };
  return git(repo, ['branch', '-D', '--', branch]);
}

/** The commit a local branch points to, or undefined when there is no such branch. */
export async function gitBranchHead(repo: string, branch: string): Promise<string | undefined> {
  if (!isSafeBranch(branch)) return undefined;
  const r = await git(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`]);
  const sha = r.stdout.trim();
  return r.code === 0 && /^[0-9a-f]{40,64}$/.test(sha) ? sha : undefined;
}

/**
 * Identity and dates of the temporary commit of the squash check: fixed, so the same tree and
 * parent always make the same object (repeated checks add nothing to the repository).
 */
const SQUASH_CHECK_ENV = {
  GIT_AUTHOR_NAME: 'workflow-lens',
  GIT_AUTHOR_EMAIL: 'workflow-lens@localhost',
  GIT_COMMITTER_NAME: 'workflow-lens',
  GIT_COMMITTER_EMAIL: 'workflow-lens@localhost',
  GIT_AUTHOR_DATE: '@1000000000 +0000',
  GIT_COMMITTER_DATE: '@1000000000 +0000',
};

/** `git cherry` output: one `- <sha>` line means the one commit has an equivalent patch upstream. */
export function cherryAllEquivalent(text: string): boolean {
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  return lines.length === 1 && /^- [0-9a-f]{40,64}$/.test(lines[0]);
}

/**
 * Whether a branch's net change is already in `base` as one commit (a squash merge, or its only
 * commit cherry-picked or rebase-merged), though its commits are not in base's history: a
 * temporary commit with the branch's tree on top of the merge base (`git commit-tree`, an
 * unreferenced object that git's garbage collection removes; with a fixed identity and date, the
 * same one every time), then `git cherry <base> <tmp>`, whose single `-` line says base has a
 * commit with the same patch. False when the branch changes nothing since the merge base;
 * undefined when git could not tell (no common history, an error).
 */
export async function gitSquashMerged(repo: string, head: string, base: string): Promise<boolean | undefined> {
  if (!/^[0-9a-f]{40,64}$/.test(head) || !isSafeBranch(base)) return undefined;
  const ref = await branchRef(repo, base);
  if (!ref) return undefined;
  const mbr = await git(repo, ['merge-base', ref, head]);
  const mb = mbr.stdout.trim();
  if (mbr.code !== 0 || !/^[0-9a-f]{40,64}$/.test(mb)) return undefined;
  const trees = await git(repo, ['rev-parse', `${mb}^{tree}`, `${head}^{tree}`]);
  const [mbTree, headTree] = trees.stdout.split('\n').map((s) => s.trim());
  if (trees.code !== 0 || !mbTree || !headTree) return undefined;
  if (mbTree === headTree) return false;
  const ct = await run('git', ['commit-tree', '--no-gpg-sign', '-p', mb, '-m', 'workflow-lens squash-merge check', `${head}^{tree}`], { cwd: repo, timeoutMs: 15_000, env: quietEnv(SQUASH_CHECK_ENV) });
  const tmp = ct.stdout.trim();
  if (ct.code !== 0 || !/^[0-9a-f]{40,64}$/.test(tmp)) return undefined;
  const ch = await git(repo, ['cherry', ref, tmp], 30_000);
  if (ch.code !== 0) return undefined;
  return cherryAllEquivalent(ch.stdout);
}

/** The full name of a local branch, else of a remote-tracking one (`origin/main`): a tag of the same name never stands in for it. */
export async function branchRef(repo: string, branch: string): Promise<string | undefined> {
  for (const ref of [`refs/heads/${branch}`, `refs/remotes/${branch}`]) {
    if ((await git(repo, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])).code === 0) return ref;
  }
  return undefined;
}

/**
 * Whether merging `head` into `base` would change nothing at all: `git merge-tree --write-tree`
 * (git 2.38 or later; it writes only unreferenced objects) merges cleanly and gives base's own
 * tree, so every change of the branch is already in base, byte for byte. Unlike git cherry, whose
 * patch ids ignore whitespace, this tells a re-indented line apart. Required before git branch -D.
 * False when the merge would change base or conflicts; undefined when git could not tell.
 */
export async function gitMergeChangesNothing(repo: string, head: string, base: string): Promise<boolean | undefined> {
  if (!/^[0-9a-f]{40,64}$/.test(head) || !isSafeBranch(base)) return undefined;
  const ref = await branchRef(repo, base);
  if (!ref) return undefined;
  const mt = await git(repo, ['merge-tree', '--write-tree', '--no-messages', ref, head], 30_000);
  if (mt.code === 1) return false; // conflicts
  const tree = mt.stdout.split('\n')[0]?.trim() ?? '';
  if (mt.code !== 0 || !/^[0-9a-f]{40,64}$/.test(tree)) return undefined;
  const bt = await git(repo, ['rev-parse', `${ref}^{tree}`]);
  if (bt.code !== 0) return undefined;
  return bt.stdout.trim() === tree;
}

export const SHA_RE = /^[0-9a-f]{7,64}$/;

/** A branch is checked out in a listed worktree other than the one at `except` (the main worktree included). */
export function checkedOutElsewhere(list: PorcelainWorktree[], except: string | undefined, branch: string): boolean {
  return list.some((x) => x.path !== except && shortBranch(x.branch) === branch);
}

/** Two commit subjects are the same (spacing aside; a long one may have been cut in the transcript). */
export function sameSubject(a: string, b: string): boolean {
  const n = (s: string) => s.replace(/\s+/g, ' ').trim();
  const x = n(a);
  const y = n(b);
  if (x === y) return true;
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  return short.length >= 12 && long.startsWith(short.replace(/(\.\.\.|…)$/, ''));
}

/**
 * `git show` of a commit (stat and patch, no external diff or text conversion), cut at maxBytes.
 * The hash must name a commit (`<sha>^{commit}`, unambiguous), and when `subject` is given its
 * subject must match: a short hash in another repository can name a different commit.
 */
export async function gitShow(dir: string, sha: string, opts: { subject?: string; maxBytes?: number } = {}): Promise<{ text: string } | { error: string; mismatch?: boolean }> {
  if (!SHA_RE.test(sha)) return { error: 'Not a commit hash.' };
  const maxBytes = opts.maxBytes ?? 4 * 1024 * 1024;
  const id = await git(dir, ['show', '-s', '--no-color', '--format=%H%x00%s', `${sha}^{commit}`, '--']);
  if (id.missing) return { error: 'git is not installed or not on the PATH.' };
  if (id.code !== 0) return { error: id.stderr.split('\n')[0]?.slice(0, 300) || 'Not a commit of this repository.' };
  const [full, subject = ''] = id.stdout.replace(/\n$/, '').split('\0');
  if (!/^[0-9a-f]{40,64}$/.test(full ?? '')) return { error: 'Not a commit of this repository.' };
  if (opts.subject !== undefined && !sameSubject(subject, opts.subject)) return { error: `${sha} is a different commit here ("${subject.slice(0, 80)}").`, mismatch: true };
  const r = await run('git', ['show', '--no-color', '--no-ext-diff', '--no-textconv', '--stat', '--patch', '--format=fuller', full, '--'], { cwd: dir, timeoutMs: 20_000, maxBuffer: maxBytes });
  if (r.overflow) return { text: `${r.stdout}\n\n… (cut at ${Math.round(maxBytes / 1024 / 1024)} MB)` };
  if (r.code !== 0) return { error: r.missing ? 'git is not installed or not on the PATH.' : r.stderr.split('\n')[0]?.slice(0, 300) || 'git show failed.' };
  return { text: r.stdout };
}
