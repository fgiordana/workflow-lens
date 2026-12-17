// What changed in a worktree, for the "Worktree changes" view: its uncommitted files
// (`git status --porcelain=v2 -z`) and the files its branch changed since it left the default
// branch (`git diff --name-status -z` and `--numstat -z` from the merge base to HEAD), and the
// content of a file at a commit (`git show <rev>:<path>`) for the diff editor. git runs with an
// argument list (never a shell), a timeout, an output cap, no prompts and no optional locks; every
// path git prints is checked (safeRelPath) and every commit id is checked to be hex. No VS Code
// dependency.
import * as path from 'node:path';
import type { BranchChanges, ChangeEntry, ChangeGroup, ChangeKind } from '../shared/worktreeLens';
import { safeRelPath } from '../shared/worktreeLens';
import { run, type ExecResult } from './exec';
import { branchRef, isSafeBranch } from './gitOps';

/** At most this many files are listed per group (git's full count is still reported). */
export const MAX_CHANGES = 2000;
const MAX_OUTPUT = 32 * 1024 * 1024;
export const FULL_SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

// ---------------------------------------------------------------- parsers

/** The first n space-separated fields of a record and the rest (a path, which may hold spaces). */
function fields(rec: string, n: number): [string[], string] | undefined {
  const out: string[] = [];
  let i = 0;
  for (let k = 0; k < n; k++) {
    const sp = rec.indexOf(' ', i);
    if (sp < 0) return undefined;
    out.push(rec.slice(i, sp));
    i = sp + 1;
  }
  return [out, rec.slice(i)];
}

function kindOfXY(xy: string): ChangeKind {
  const [x, y] = [xy[0], xy[1]];
  if (x === 'A' || y === 'A') return 'added';
  if (x === 'D' || y === 'D') return 'deleted';
  if (x === 'T' || y === 'T') return 'typechange';
  return 'modified';
}

/**
 * Parses `git status --porcelain=v2 -z` (ordinary, renamed or copied, unmerged and untracked
 * records; headers and ignored files are skipped). `cut`: the output was cut at the buffer's end,
 * so its last record may be partial and is dropped. At most `max` entries are kept.
 */
export function parseStatusV2(text: string, opts: { max?: number; cut?: boolean } = {}): ChangeGroup {
  const max = opts.max ?? MAX_CHANGES;
  const toks = text.split('\0');
  // A complete output ends with NUL (an empty last token); a cut one ends mid-record: dropped either way.
  toks.pop();
  const entries: ChangeEntry[] = [];
  let total = 0;
  let rejected = 0;
  const add = (e: ChangeEntry | undefined) => {
    if (!e) {
      rejected++;
      return;
    }
    total++;
    if (entries.length < max) entries.push(e);
  };
  for (let i = 0; i < toks.length; i++) {
    const rec = toks[i];
    if (!rec) continue;
    const t = rec[0];
    if (t === '#' || t === '!') continue;
    if (t === '?') {
      const p = safeRelPath(rec.slice(2));
      add(p ? { path: p, kind: 'untracked', unstaged: true } : undefined);
      continue;
    }
    if (t === '1') {
      const f = fields(rec, 8);
      const p = f && f[0][1].length === 2 ? safeRelPath(f[1]) : undefined;
      add(p && f ? { path: p, kind: kindOfXY(f[0][1]), staged: f[0][1][0] !== '.', unstaged: f[0][1][1] !== '.' } : undefined);
      continue;
    }
    if (t === '2') {
      const f = fields(rec, 9);
      const orig = toks[++i];
      if (orig === undefined) break; // cut
      const p = f && f[0][1].length === 2 ? safeRelPath(f[1]) : undefined;
      const o = safeRelPath(orig);
      const xy = f?.[0][1] ?? '..';
      const kind: ChangeKind = /C/.test(f?.[0][8] ?? '') ? 'copied' : 'renamed';
      add(p && o && f ? { path: p, oldPath: o, kind, staged: xy[0] !== '.', unstaged: xy[1] !== '.' } : undefined);
      continue;
    }
    if (t === 'u') {
      const f = fields(rec, 10);
      const p = f ? safeRelPath(f[1]) : undefined;
      add(p ? { path: p, kind: 'conflict', staged: true, unstaged: true } : undefined);
      continue;
    }
    rejected++;
  }
  return { entries, total, ...(total > entries.length || opts.cut ? { truncated: true } : {}), ...(rejected ? { rejected } : {}) };
}

/** Parses `git diff --name-status -z` (renames and copies carry the old and the new path). */
export function parseNameStatus(text: string, opts: { max?: number; cut?: boolean } = {}): ChangeGroup {
  const max = opts.max ?? MAX_CHANGES;
  const toks = text.split('\0');
  toks.pop(); // the empty token after the last NUL, or a cut record's partial end
  const entries: ChangeEntry[] = [];
  let total = 0;
  let rejected = 0;
  for (let i = 0; i < toks.length; i++) {
    const st = toks[i];
    if (!st) continue;
    const m = /^([AMDTUXB])$|^([RC])(\d{0,3})$/.exec(st);
    if (!m) {
      // An unknown status: skip its path(s) too, so the next record is read from its start.
      rejected++;
      i += /^[A-Z]\d+$/.test(st) ? 2 : 1;
      continue;
    }
    let e: ChangeEntry | undefined;
    if (m[2]) {
      const [o, n] = [toks[i + 1], toks[i + 2]];
      i += 2;
      if (n === undefined) break; // cut
      const op = safeRelPath(o);
      const np = safeRelPath(n);
      e = op && np ? { path: np, oldPath: op, kind: m[2] === 'R' ? 'renamed' : 'copied' } : undefined;
    } else {
      const p = toks[++i];
      if (p === undefined) break;
      const sp = safeRelPath(p);
      const k = m[1];
      e = sp ? { path: sp, kind: k === 'A' ? 'added' : k === 'D' ? 'deleted' : k === 'T' ? 'typechange' : k === 'U' ? 'conflict' : 'modified' } : undefined;
    }
    if (!e) {
      rejected++;
      continue;
    }
    total++;
    if (entries.length < max) entries.push(e);
  }
  return { entries, total, ...(total > entries.length || opts.cut ? { truncated: true } : {}), ...(rejected ? { rejected } : {}) };
}

/** Parses `git diff --numstat -z`: lines added and removed by (new) path; `-` counts mean a binary file. */
export function parseNumstat(text: string): Map<string, { added?: number; removed?: number; binary?: boolean }> {
  const out = new Map<string, { added?: number; removed?: number; binary?: boolean }>();
  const toks = text.split('\0');
  for (let i = 0; i < toks.length; i++) {
    const m = /^(-|\d+)\t(-|\d+)\t([\s\S]*)$/.exec(toks[i]);
    if (!m) continue;
    let p = m[3];
    if (p === '') {
      // A rename: the old and the new path follow.
      p = toks[i + 2] ?? '';
      i += 2;
    }
    if (!p) continue;
    const binary = m[1] === '-' && m[2] === '-';
    out.set(p, binary ? { binary: true } : { added: Number(m[1]), removed: Number(m[2]) });
  }
  return out;
}

/** Adds the numstat counts to the entries (by path). */
export function withNumstat(entries: ChangeEntry[], counts: Map<string, { added?: number; removed?: number; binary?: boolean }>): ChangeEntry[] {
  return entries.map((e) => {
    const c = counts.get(e.path);
    return c ? { ...e, ...c } : e;
  });
}

/** An absolute path for a relative one git printed, only if it stays inside the folder. */
export function resolveInside(root: string, rel: string): string | undefined {
  if (!safeRelPath(rel)) return undefined;
  const abs = path.resolve(root, rel.endsWith('/') ? rel.slice(0, -1) : rel);
  const r = path.resolve(root);
  return abs.startsWith(r.endsWith(path.sep) ? r : r + path.sep) ? abs : undefined;
}

// ---------------------------------------------------------------- git calls

const git = (cwd: string, args: string[], o: { timeoutMs?: number; maxBuffer?: number; signal?: AbortSignal } = {}): Promise<ExecResult> =>
  run('git', args, { cwd, timeoutMs: o.timeoutMs ?? 15_000, maxBuffer: o.maxBuffer, signal: o.signal });

const firstLine = (r: ExecResult, what: string) => (r.missing ? 'git is not installed or not on the PATH.' : r.timedOut ? `${what} took too long.` : r.stderr.split('\n')[0]?.slice(0, 300) || `${what} failed.`);

/** A worktree's uncommitted changes: staged, modified, untracked (every file), deleted, renamed and conflicting files. */
export async function uncommittedChanges(wt: string, opts: { max?: number; signal?: AbortSignal } = {}): Promise<ChangeGroup> {
  const r = await git(wt, ['status', '--porcelain=v2', '-z', '--untracked-files=all', '--find-renames', '--ignore-submodules=dirty'], { timeoutMs: 30_000, maxBuffer: MAX_OUTPUT, signal: opts.signal });
  if (r.code !== 0 && !r.overflow) return { entries: [], total: 0, error: firstLine(r, 'git status') };
  return parseStatusV2(r.stdout, { max: opts.max, cut: r.overflow });
}

/**
 * The files a worktree's branch changed since it left the default branch: from the merge base of
 * HEAD and `base` to HEAD (committed changes only), with line counts. Nothing to compare when the
 * worktree is on the default branch itself.
 */
export async function branchChanges(wt: string, base: string | undefined, opts: { max?: number; signal?: AbortSignal } = {}): Promise<BranchChanges> {
  const empty = { entries: [], total: 0 };
  if (!base || !isSafeBranch(base)) return { ...empty, note: 'No default branch was found (no origin/HEAD, main or master).' };
  const ref = await branchRef(wt, base);
  if (!ref) return { ...empty, base, note: `The default branch ${base} was not found.` };
  const sym = await git(wt, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  const branch = sym.code === 0 ? sym.stdout.trim() : '';
  if (branch && (branch === base || `origin/${branch}` === base)) return { ...empty, base, onDefault: true };
  const head = (await git(wt, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'])).stdout.trim();
  if (!FULL_SHA_RE.test(head)) return { ...empty, base, note: 'This worktree has no commit yet.' };
  const mbr = await git(wt, ['merge-base', ref, head]);
  const mb = mbr.stdout.trim();
  if (mbr.code !== 0 || !FULL_SHA_RE.test(mb)) return { ...empty, base, note: `This branch has no history in common with ${base}.` };
  if (mb === head) return { ...empty, base, mergeBase: mb, commits: 0 };
  const count = await git(wt, ['rev-list', '--count', `${mb}..${head}`]);
  const commits = count.code === 0 && /^\d+$/.test(count.stdout.trim()) ? Number(count.stdout.trim()) : undefined;
  const diffArgs = ['--no-color', '--no-ext-diff', '--no-textconv', '--find-renames', '-z', mb, head, '--'];
  const [ns, num] = await Promise.all([
    git(wt, ['diff', '--name-status', ...diffArgs], { timeoutMs: 30_000, maxBuffer: MAX_OUTPUT, signal: opts.signal }),
    git(wt, ['diff', '--numstat', ...diffArgs], { timeoutMs: 30_000, maxBuffer: MAX_OUTPUT, signal: opts.signal }),
  ]);
  if (ns.code !== 0 && !ns.overflow) return { ...empty, base, mergeBase: mb, commits, error: firstLine(ns, 'git diff') };
  const g = parseNameStatus(ns.stdout, { max: opts.max, cut: ns.overflow });
  const counts = num.code === 0 ? parseNumstat(num.stdout) : new Map();
  return { ...g, entries: withNumstat(g.entries, counts), base, mergeBase: mb, commits };
}

/** The ref a file is read at: HEAD, or a full commit id. */
export const isFileRev = (rev: unknown): rev is string => rev === 'HEAD' || (typeof rev === 'string' && FULL_SHA_RE.test(rev));

/**
 * A file's content at a commit (`git show <rev>:<path>`), for the left side of a diff. Binary files
 * and files over maxBytes are described rather than shown.
 */
export async function fileAtRev(wt: string, rev: string, rel: string, maxBytes = 8 * 1024 * 1024): Promise<{ text: string } | { error: string }> {
  if (!isFileRev(rev)) return { error: 'Not a commit.' };
  const p = safeRelPath(rel);
  if (!p || p.endsWith('/')) return { error: 'Not a file path.' };
  const r = await run('git', ['show', '--no-color', '--no-textconv', `${rev}:${p}`], { cwd: wt, timeoutMs: 20_000, maxBuffer: maxBytes });
  if (r.overflow) return { text: `(This file is larger than ${Math.round(maxBytes / 1024 / 1024)} MB at ${rev.slice(0, 12)}: not shown.)` };
  if (r.code !== 0) return { error: firstLine(r, 'git show') };
  if (r.stdout.slice(0, 8000).includes('\0')) return { text: `(Binary file at ${rev.slice(0, 12)}: not shown.)` };
  return { text: r.stdout };
}

/** A worktree's own git folder (`.git` of the main worktree, `<common>/worktrees/<id>` of a linked one): its HEAD, index and reflog are watched. */
export async function worktreeGitDir(wt: string): Promise<string | undefined> {
  const r = await git(wt, ['rev-parse', '--path-format=absolute', '--git-dir']);
  const d = r.stdout.trim();
  return r.code === 0 && path.isAbsolute(d) ? d : undefined;
}
