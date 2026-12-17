// Which worktree is in use: the linked worktree a folder is in (from the `.git` file at its top,
// its HEAD and commondir: small reads, no git process), this window's folders that are linked
// worktrees (one `git rev-parse` per folder), and the open Claude Code sessions working in a
// worktree (the rule Remove's in-use check and the Worktrees tab's badges share). No VS Code
// dependency.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { liveSessionsDir } from '../../bridge/claude-layout.mjs';
import { run } from './exec';
import { worktreeId } from './gitOps';
import type { LiveSession } from './live';

export interface LinkedWorktree {
  /** The worktree's folder (real path, as git lists it). */
  path: string;
  name: string;
  /** Short branch name; undefined when detached. */
  branch?: string;
  /** Detached: the commit (first 12 characters). */
  head?: string;
  /** The Worktrees tab's id of it (when the main worktree is known: not for a bare repository). */
  id?: string;
}

const realOrFs = (p: string) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
};
const realOr = realOrFs;

/** p is root or inside it. */
const inside = (root: string, p: string) => p === root || p.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

const readSmall = (p: string, max = 4096): string | undefined => {
  try {
    const st = fs.statSync(p);
    if (!st.isFile() || st.size > max) return undefined;
    return fs.readFileSync(p, 'utf8');
  } catch {
    return undefined;
  }
};

/** Without control and bidi characters (names are shown as text in the dashboard and the status bar tooltip). */
const clean = (s: string) => s.replace(/[\u0000-\u001f\u007f\u2028\u2029\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '');

/** The branch (or detached commit) a git HEAD file names. */
function headOf(gitDir: string): { branch?: string; head?: string } {
  const text = readSmall(path.join(gitDir, 'HEAD'))?.trim() ?? '';
  const ref = /^ref:\s*refs\/heads\/(\S{1,250})$/.exec(text)?.[1];
  if (ref) return { branch: clean(ref) };
  return /^[0-9a-f]{40,64}$/.test(text) ? { head: text.slice(0, 12) } : {};
}

const cache = new Map<string, { at: number; v: LinkedWorktree | undefined }>();
const CACHE_MS = 5000;

/**
 * The linked worktree (not the main checkout) a folder is in: the nearest `.git` above it must be
 * a file pointing into a repository's `worktrees/` folder. Undefined for a main checkout, a
 * submodule, a folder outside any repository, or a relative path. Cached for a few seconds.
 */
export function linkedWorktreeOf(dir: string, now = Date.now()): LinkedWorktree | undefined {
  if (!dir || !path.isAbsolute(dir) || dir.length > 4096) return undefined;
  const hit = cache.get(dir);
  if (hit && now - hit.at < CACHE_MS && now >= hit.at) return hit.v;
  const v = findLinked(path.resolve(dir));
  if (cache.size >= 500) cache.clear();
  cache.set(dir, { at: now, v });
  return v;
}

function findLinked(start: string): LinkedWorktree | undefined {
  let cur = start;
  for (let i = 0; i < 200; i++) {
    const dotGit = path.join(cur, '.git');
    let st: fs.Stats | undefined;
    try {
      st = fs.statSync(dotGit);
    } catch {
      st = undefined;
    }
    if (st?.isDirectory()) return undefined; // the main checkout
    if (st?.isFile()) {
      const m = /^gitdir:\s*(.+?)\s*$/m.exec(readSmall(dotGit) ?? '');
      // Never a network path (\\host\share, //host/share): a stray .git file must not make the extension reach a server.
      if (!m || /^[\\/]{2}/.test(m[1])) return undefined;
      const gitDir = path.resolve(cur, m[1]);
      if (path.basename(path.dirname(gitDir)) !== 'worktrees') return undefined; // a submodule (.git/modules/…)
      const common = readSmall(path.join(gitDir, 'commondir'))?.trim();
      const commonDir = common ? path.resolve(gitDir, common) : path.dirname(path.dirname(gitDir));
      const wt = realOr(cur);
      const repo = path.basename(commonDir) === '.git' ? realOr(path.dirname(commonDir)) : undefined;
      return { path: wt, name: clean(path.basename(wt)), ...headOf(gitDir), ...(repo ? { id: worktreeId(repo, wt) } : {}) };
    }
    const up = path.dirname(cur);
    if (up === cur) return undefined;
    cur = up;
  }
  return undefined;
}

export interface WindowWorktree {
  /** The workspace folder. */
  folder: string;
  /** The worktree's top folder and its name. */
  path: string;
  name: string;
  branch?: string;
  head?: string;
  /** git's folder for the worktree (its HEAD is watched). */
  gitDir: string;
}

/** A workspace folder's linked worktree (undefined for a main checkout or no repository): `git rev-parse --git-dir --git-common-dir --show-toplevel`. */
export async function windowWorktreeOf(folder: string, opts: { exec?: typeof run } = {}): Promise<WindowWorktree | undefined> {
  const r = await (opts.exec ?? run)('git', ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir', '--show-toplevel'], { cwd: folder, timeoutMs: 10_000 });
  if (r.code !== 0) return undefined;
  const [gitDir, commonDir, top] = r.stdout.split('\n').map((s) => s.trim());
  if (!gitDir || !commonDir || !top || !path.isAbsolute(gitDir) || !path.isAbsolute(top)) return undefined;
  // A main checkout's (and a submodule's) git folder is its common folder.
  if (realOr(gitDir) === realOr(commonDir) || path.basename(path.dirname(gitDir)) !== 'worktrees') return undefined;
  return { folder, path: top, name: clean(path.basename(top)), ...headOf(gitDir), gitDir };
}

/** The deepest listed worktree holding a folder (paths compared as given and as real paths). */
export function worktreeContaining<T extends { path: string }>(list: readonly T[], dir: string): T | undefined {
  const d = [dir, realOr(dir)];
  let best: T | undefined;
  for (const w of list) {
    const roots = [w.path, realOr(w.path)];
    if (roots.some((r) => d.some((x) => inside(r, x))) && (!best || w.path.length > best.path.length)) best = w;
  }
  return best;
}

/** The working folder each open session's file (`<config>/sessions/<pid>.json`) records. */
export function liveSessionCwds(configDir: string, live: ReadonlyMap<string, LiveSession>): Map<string, { cwd?: string }> {
  const dir = liveSessionsDir(configDir);
  const out = new Map<string, { cwd?: string }>();
  for (const s of live.values()) {
    let cwd: string | undefined;
    const text = readSmall(path.join(dir, `${s.pid}.json`), 64 * 1024);
    try {
      const o = text ? JSON.parse(text) : undefined;
      if (o && o.sessionId === s.sessionId && typeof o.cwd === 'string' && o.cwd.length <= 4096 && path.isAbsolute(o.cwd)) cwd = o.cwd;
    } catch {
      cwd = undefined; // being rewritten
    }
    out.set(s.sessionId, { cwd });
  }
  return out;
}

export interface WorktreeUseFacts {
  /** The worktree's folder (as git lists it, and its real path when known). */
  paths: string[];
  /** Open sessions, with the working folder their session file records. */
  live: ReadonlyMap<string, { cwd?: string }>;
  /** Sessions whose latest `worktree-state` record names a worktree passing the test. */
  entered: (test: (p: string) => boolean) => string[];
  /** Which of these sessions were started in a folder (their transcripts are in its project folder). */
  startedIn: (folder: string, ids: string[]) => string[];
  /** Worktrees inside this one: sessions working in them are theirs (exclusive only). */
  inner?: string[];
  /** Each session where it works now: not here when its latest worktree-state record names another worktree. */
  exclusive?: boolean;
}

/**
 * The open Claude Code sessions working in a worktree: those whose latest `worktree-state` record
 * names it, those started there, and those whose working folder is in it. Remove refuses a
 * worktree with any (everything counts); the Worktrees tab shows each session at the worktree it
 * works in now (`exclusive`).
 */
export function liveSessionsInWorktree(f: WorktreeUseFacts): string[] {
  const reals = new Map<string, string>();
  const realOr = (p: string) => reals.get(p) ?? (reals.set(p, realOrFs(p)), reals.get(p)!);
  const roots = [...new Set(f.paths.filter(Boolean).flatMap((p) => [p, realOr(p)]))];
  const inner = f.exclusive ? [...new Set((f.inner ?? []).flatMap((p) => [p, realOr(p)]))] : [];
  const at = (p: string) => roots.includes(p) || roots.includes(realOr(p));
  const within = (p: string) => {
    const ps = [p, realOr(p)];
    return roots.some((r) => ps.some((x) => inside(r, x))) && !inner.some((r) => ps.some((x) => inside(r, x)));
  };
  const out = new Set<string>(f.entered(at));
  for (const p of roots) for (const id of f.startedIn(p, [...f.live.keys()])) out.add(id);
  for (const [id, s] of f.live) if (s.cwd && path.isAbsolute(s.cwd) && within(s.cwd)) out.add(id);
  let ids = [...out].filter((id) => f.live.has(id));
  if (f.exclusive) {
    const elsewhere = new Set(f.entered((p) => !at(p)));
    ids = ids.filter((id) => !elsewhere.has(id));
  }
  return ids;
}
