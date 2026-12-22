// Git snapshots of a paused run's working trees, and what Resume and Set Aside do with them. No
// VS Code dependency (unit-tested against real repositories in test/snapshot.test.ts).
//
// A snapshot is a stash-shaped commit W (parents: HEAD B, an index commit I and, when there are
// untracked files, a parentless commit U of them), built from a COPY of the index in a private
// temp folder: the working tree, the real index and refs/stash are never touched, and nothing is
// added to the user's stash list. It is kept under a create-only private ref,
// refs/workflow-lens/pauses/<runId>/<seq>/<treeId>, which `git stash show <W>` / `git stash apply
// <W>` understand and which every worktree of the repository can reach (refs live in the common
// folder). git always runs with an argument list (never a shell), `--` before paths, literal
// pathspecs, -z output, no prompts or optional locks (quietEnv), a fixed identity, no signing,
// and no command that runs git hooks.
//
// Classification on Resume compares each file the paused agents changed with the snapshot (kept),
// with HEAD = the pause base (reverted: the user put it back) or neither (changed since: left
// alone). Only reverted files are ever restored, each checked again just before it is written,
// into the work tree only (never the index).
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { RUN_ID_RE } from '../../bridge/claude-layout.mjs';
import { quietEnv, run, type ExecResult } from './exec';
import { resolveInside } from './worktreeChanges';

export const FULL_SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
/** git add --pathspec-from-file (2.26); git restore is 2.23. */
export const MIN_GIT: [number, number] = [2, 26];
export const PAUSE_REF_PREFIX = 'refs/workflow-lens/pauses/';
export const TREE_ID_RE = /^(checkout|wt-\d{1,6})$/;
const IDENT = { GIT_AUTHOR_NAME: 'Workflow Lens', GIT_AUTHOR_EMAIL: 'workflow-lens@localhost', GIT_COMMITTER_NAME: 'Workflow Lens', GIT_COMMITTER_EMAIL: 'workflow-lens@localhost' };
const TIMEOUT_MS = 60_000;
const MAX_OUT = 64 * 1024 * 1024;
const BATCH = 200;

export interface SnapshotLimits {
  /** Untracked files larger than this are skipped (default 2 MB). */
  maxFileBytes: number;
  /** At most this many untracked files (default 2000)... */
  maxFiles: number;
  /** ...and this many bytes of them in all (default 25 MB). */
  maxTotalBytes: number;
}
export const DEFAULT_LIMITS: SnapshotLimits = { maxFileBytes: 2 * 1024 * 1024, maxFiles: 2000, maxTotalBytes: 25 * 1024 * 1024 };

/** One changed file of a snapshot: relative to the tree, with forward slashes. Untracked files are A. */
export interface SnapshotChange {
  path: string;
  status: string;
  add?: number;
  del?: number;
}

/** The snapshot of one working tree; `error` (a SNAPSHOT_ERRORS code, see src/data/pauses.ts) when there is none. */
export interface TreeSnapshot {
  id: string;
  kind: 'checkout' | 'worktree';
  root: string;
  commonDir?: string;
  branch?: string;
  base?: string;
  snapshot?: string;
  untracked?: string;
  ref?: string;
  changes: SnapshotChange[];
  skipped: Array<{ path: string; reason: string }>;
  error?: string;
  /** git's own message when a command failed (logged by the host, not shown in the dashboard). */
  detail?: string;
}

const git = (cwd: string, args: string[], env: NodeJS.ProcessEnv = {}, timeoutMs = TIMEOUT_MS): Promise<ExecResult> => run('git', args, { cwd, timeoutMs, maxBuffer: MAX_OUT, env: quietEnv(env) });
const firstLine = (r: ExecResult) => (r.missing ? 'git is not installed or not on the PATH' : r.timedOut ? 'git took too long' : (r.stderr || r.stdout).split('\n')[0]?.slice(0, 300) || 'git failed');
const nul = (s: string) => s.split('\0').filter(Boolean);
const chunks = <T>(xs: T[], n = BATCH): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
};
/** A relative path git printed, with forward slashes, that stays inside the tree. */
const relOk = (p: string) => !!p && !p.startsWith('/') && !p.split('/').some((s) => s === '..' || s === '') && !p.includes('\0');

/** git's version ([major, minor]), or undefined when git is missing or prints something else. */
export async function gitVersion(cwd?: string): Promise<[number, number] | undefined> {
  const r = await run('git', ['version'], { cwd, timeoutMs: 10_000, env: quietEnv() });
  const m = /git version (\d+)\.(\d+)/.exec(r.stdout);
  return r.code === 0 && m ? [Number(m[1]), Number(m[2])] : undefined;
}
export const gitNewEnough = (v: [number, number] | undefined) => !!v && (v[0] > MIN_GIT[0] || (v[0] === MIN_GIT[0] && v[1] >= MIN_GIT[1]));

/** The ref of one tree of one pause: only validated parts. */
export function pauseRef(runId: string, seq: number, treeId: string): string {
  if (!RUN_ID_RE.test(runId) || !Number.isInteger(seq) || seq < 1 || seq > 999 || !TREE_ID_RE.test(treeId)) throw new Error('bad pause ref parts');
  return `${PAUSE_REF_PREFIX}${runId}/${seq}/${treeId}`;
}

/**
 * The highest pause number that has a ref for a run in the repository of `cwd` (0: none). Refs can
 * outlive their record (a record deleted while unverifiable, a failed delete): a new pause takes a
 * number above every existing one, so an orphaned ref never blocks it.
 */
export async function lastPauseSeq(cwd: string, runId: string): Promise<number> {
  if (!RUN_ID_RE.test(runId)) return 0;
  const r = await git(cwd, ['for-each-ref', '--format=%(refname)', `${PAUSE_REF_PREFIX}${runId}/`], {}, 15_000);
  if (r.code !== 0) return 0;
  let max = 0;
  for (const line of r.stdout.split('\n')) {
    const m = /\/(\d{1,3})\/[^/]+$/.exec(line.trim());
    if (m) max = Math.max(max, Number(m[1]));
  }
  return max;
}

/** The repository a folder is in: its top folder, git folder and common folder (absolute). */
export async function repoOf(cwd: string): Promise<{ root: string; gitDir: string; commonDir: string } | undefined> {
  const r = await git(cwd, ['rev-parse', '--show-toplevel', '--absolute-git-dir', '--git-common-dir'], {}, 15_000);
  const [root, gitDir, common] = r.stdout.split('\n').map((l) => l.trim());
  if (r.code !== 0 || !root || !gitDir || !common || !path.isAbsolute(root)) return undefined;
  return { root, gitDir, commonDir: path.resolve(cwd, common) };
}

/** Hashes of git status (every untracked file, no renames) plus each listed path's size and mtime: equal twice in a row = the files are quiet. */
export async function statusDigest(root: string): Promise<string | undefined> {
  const r = await git(root, ['status', '--porcelain=v2', '-z', '--untracked-files=all', '--no-renames'], {}, 30_000);
  if (r.code !== 0) return undefined;
  const h = crypto.createHash('sha256').update(r.stdout);
  for (const rec of nul(r.stdout)) {
    const p = rec.startsWith('? ') ? rec.slice(2) : rec.split(' ').slice(rec.startsWith('1 ') ? 8 : rec.startsWith('u ') ? 10 : 8).join(' ');
    if (!relOk(p)) continue;
    try {
      const st = fs.lstatSync(path.join(root, p));
      h.update(`\0${p}\0${st.size}\0${st.mtimeMs}`);
    } catch {
      h.update(`\0${p}\0-`);
    }
  }
  return h.digest('hex');
}

/** Untracked paths the snapshot never takes: bridge files (signed requests, acks), Claude's worktrees, anything in a .git folder. */
function excluded(p: string): string | undefined {
  const parts = p.split('/');
  if (parts.includes('.git')) return 'inside a .git folder';
  if (parts[parts.length - 1] === '.workflow-requests.jsonl') return 'Workflow Lens request file';
  for (let i = 0; i + 1 < parts.length; i++) {
    if (parts[i] === '.claude' && parts[i + 1] === 'workflow-control') return 'Workflow Lens control file';
    if (parts[i] === '.claude' && parts[i + 1] === 'worktrees') return "Claude Code's worktrees";
  }
  return undefined;
}

interface SnapshotOpts {
  /** A folder in the tree (the paused attempt's working folder or worktree). */
  cwd: string;
  runId: string;
  seq: number;
  treeId: string;
  kind: 'checkout' | 'worktree';
  /** The run's name for the commit message ([A-Za-z0-9_.-]). */
  name: string;
  limits?: Partial<SnapshotLimits>;
  /** Skip the git version check (it was done once by the caller). */
  versionChecked?: boolean;
}

/**
 * Snapshots one working tree (see the header: a stash-shaped commit built from a copy of the index):
 * nothing in the working tree, the real index or the stash list changes. On failure (no repository, no commit, conflicts, old git, a
 * failed command) returns the tree with `error` and no snapshot. When the create-only ref already
 * exists (another window paused the same run first), `error` is 'exists'.
 */
export async function snapshotTree(o: SnapshotOpts): Promise<TreeSnapshot> {
  const out: TreeSnapshot = { id: o.treeId, kind: o.kind, root: o.cwd, changes: [], skipped: [] };
  const fail = (error: string, r?: ExecResult) => ({ ...out, error, ...(r ? { detail: firstLine(r) } : {}) });
  if (!o.versionChecked) {
    const v = await gitVersion(o.cwd);
    if (!v) return fail('git-missing');
    if (!gitNewEnough(v)) return fail('old-git');
  }
  const repo = await repoOf(o.cwd);
  if (!repo) return fail('not-a-repo');
  const R = repo.root;
  out.root = R;
  out.commonDir = repo.commonDir;
  const head = await git(R, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
  const B = head.stdout.trim();
  if (head.code !== 0 || !FULL_SHA_RE.test(B)) return fail('no-commit');
  out.base = B;
  const sym = await git(R, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  const branch = sym.code === 0 && sym.stdout.trim() ? sym.stdout.trim() : '(detached)';
  out.branch = branch;
  const unmerged = await git(R, ['ls-files', '--unmerged', '-z']);
  if (unmerged.code !== 0) return fail('git-failed', unmerged);
  if (unmerged.stdout.length) return fail('conflicts');
  const lim = { ...DEFAULT_LIMITS, ...o.limits };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-pause-'));
  try {
    fs.chmodSync(tmp, 0o700);
    const T = path.join(tmp, 'index');
    const T2 = path.join(tmp, 'untracked-index');
    const L = path.join(tmp, 'paths');
    const idx = { GIT_INDEX_FILE: T };
    // A copy of the real index (the staged state), or B's tree when there is none.
    const real = path.join(repo.gitDir, 'index');
    if (fs.existsSync(real)) fs.copyFileSync(real, T);
    else {
      const rt = await git(R, ['read-tree', B], idx);
      if (rt.code !== 0) return fail('git-failed', rt);
    }
    const tI = await git(R, ['write-tree'], idx);
    if (tI.code !== 0) return fail('git-failed', tI);
    const short = B.slice(0, 7);
    const ci = await git(R, ['commit-tree', '--no-gpg-sign', '-p', B, '-m', `index on ${branch}: ${short} Workflow Lens pause`, tI.stdout.trim()], IDENT);
    const I = ci.stdout.trim();
    if (ci.code !== 0 || !FULL_SHA_RE.test(I)) return fail('git-failed', ci);
    // Tracked changes (modified, deleted) into the copy only.
    const add = await git(R, ['add', '--update'], idx);
    if (add.code !== 0) return fail('git-failed', add);
    const tW = await git(R, ['write-tree'], idx);
    if (tW.code !== 0) return fail('git-failed', tW);
    // Untracked files that are not ignored, filtered here (no pathspec excludes: a globally ignored one would fail).
    const others = await git(R, ['ls-files', '--others', '--exclude-standard', '-z']);
    if (others.code !== 0) return fail('git-failed', others);
    const take: string[] = [];
    let total = 0;
    for (const p of nul(others.stdout)) {
      if (p.endsWith('/')) {
        out.skipped.push({ path: p, reason: 'nested git repository' });
        continue;
      }
      if (!relOk(p)) continue;
      const why = excluded(p);
      if (why) continue; // never saved, never listed: the bridge's own files
      let size = 0;
      try {
        const st = fs.lstatSync(path.join(R, p));
        if (!st.isFile() && !st.isSymbolicLink()) continue;
        size = st.size;
      } catch {
        continue; // gone since
      }
      if (size > lim.maxFileBytes) {
        out.skipped.push({ path: p, reason: `larger than ${Math.round(lim.maxFileBytes / 1024 / 1024)} MB` });
        continue;
      }
      if (take.length >= lim.maxFiles || total + size > lim.maxTotalBytes) {
        out.skipped.push({ path: p, reason: take.length >= lim.maxFiles ? `more than ${lim.maxFiles} untracked files` : `more than ${Math.round(lim.maxTotalBytes / 1024 / 1024)} MB of untracked files` });
        continue;
      }
      take.push(p);
      total += size;
    }
    let U = '';
    if (take.length) {
      fs.writeFileSync(L, `${take.join('\0')}\0`, { mode: 0o600 });
      const au = await git(R, ['add', `--pathspec-from-file=${L}`, '--pathspec-file-nul'], { GIT_INDEX_FILE: T2, GIT_LITERAL_PATHSPECS: '1' });
      if (au.code !== 0) return fail('git-failed', au);
      const tU = await git(R, ['write-tree'], { GIT_INDEX_FILE: T2 });
      if (tU.code !== 0) return fail('git-failed', tU);
      const cu = await git(R, ['commit-tree', '--no-gpg-sign', '-m', `untracked files on ${branch}: ${short} Workflow Lens pause`, tU.stdout.trim()], IDENT);
      U = cu.stdout.trim();
      if (cu.code !== 0 || !FULL_SHA_RE.test(U)) return fail('git-failed', cu);
    }
    const cw = await git(R, ['commit-tree', '--no-gpg-sign', '-p', B, '-p', I, ...(U ? ['-p', U] : []), '-m', `On ${branch}: Workflow Lens pause ${o.runId} #${o.seq} (${o.name.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 64)})`, tW.stdout.trim()], IDENT);
    const W = cw.stdout.trim();
    if (cw.code !== 0 || !FULL_SHA_RE.test(W)) return fail('git-failed', cw);
    const ref = pauseRef(o.runId, o.seq, o.treeId);
    // Create-only: an existing ref means another window saved this pause first. Any other failure
    // (a lock, a permission problem) is reported as such, with git's message.
    const ur = await git(R, ['update-ref', '-m', `workflow-lens: pause ${o.runId} #${o.seq}`, ref, W, '']);
    if (ur.code !== 0) {
      const has = await git(R, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
      return fail(has.code === 0 && FULL_SHA_RE.test(has.stdout.trim()) ? 'exists' : 'ref-failed', ur);
    }
    out.snapshot = W;
    if (U) out.untracked = U;
    out.ref = ref;
    out.changes = await snapshotChanges(R, B, W, U);
    return out;
  } catch (e) {
    return { ...out, error: 'git-failed', detail: (e as Error).message.slice(0, 300) };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** The files a snapshot changed against its base: tracked changes (W vs B) and untracked files (U) as added. */
export async function snapshotChanges(R: string, B: string, W: string, U?: string): Promise<SnapshotChange[]> {
  const byPath = new Map<string, SnapshotChange>();
  const ns = await git(R, ['diff', '--no-renames', '--no-ext-diff', '--name-status', '-z', B, W, '--']);
  const ns2 = nul(ns.stdout);
  for (let i = 0; i + 1 < ns2.length; i += 2) if (relOk(ns2[i + 1])) byPath.set(ns2[i + 1], { path: ns2[i + 1], status: ns2[i].slice(0, 1) });
  const counts = async (args: string[]) => {
    const r = await git(R, args);
    for (const rec of nul(r.stdout)) {
      const m = /^(-|\d+)\t(-|\d+)\t([\s\S]+)$/.exec(rec);
      if (!m || !relOk(m[3])) continue;
      const c = byPath.get(m[3]) ?? { path: m[3], status: 'A' };
      if (m[1] !== '-') c.add = Number(m[1]);
      if (m[2] !== '-') c.del = Number(m[2]);
      byPath.set(m[3], c);
    }
  };
  await counts(['diff', '--no-renames', '--no-ext-diff', '--numstat', '-z', B, W, '--']);
  if (U) {
    const lt = await git(R, ['ls-tree', '-r', '-z', '--name-only', U]);
    for (const p of nul(lt.stdout)) if (relOk(p) && !byPath.has(p)) byPath.set(p, { path: p, status: 'A' });
    await counts(['diff-tree', '-r', '--root', '--no-renames', '--numstat', '-z', U]);
  }
  return [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path));
}

// ---------------------------------------------------------------- classification on Resume

export interface SnapshotRefs {
  base: string;
  snapshot: string;
  untracked?: string;
}

export type FileState = 'kept' | 'reverted' | 'changed';
export interface ClassifiedFile {
  path: string;
  state: FileState;
  /** Why it is "changed": open with unsaved changes, … */
  note?: string;
  /** The blob it had at the pause ('' = absent). */
  snap: string;
  /** In HEAD / the base / the working tree now ('' = absent). */
  head: string;
  base: string;
  cur: string;
}
export interface Classification {
  head?: string;
  branch?: string;
  files: ClassifiedFile[];
  error?: string;
}

/** path -> blob id of these paths in a tree-ish (absent paths are missing). */
async function blobsAt(R: string, rev: string, paths: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const batch of chunks(paths)) {
    const r = await git(R, ['ls-tree', '-z', '--full-tree', rev, '--', ...batch], { GIT_LITERAL_PATHSPECS: '1' });
    for (const rec of nul(r.stdout)) {
      const m = /^\d+ (\w+) ([0-9a-f]{40,64})\t([\s\S]+)$/.exec(rec);
      if (m && m[1] === 'blob') out.set(m[3], m[2]);
    }
  }
  return out;
}

/** A file that exists but could not be hashed (unreadable, a dangling symlink): never equal to a blob id, so it classifies as changed. */
const UNKNOWN = '?';

/**
 * path -> the blob id the working tree's file would get (clean filters applied, as git stores it);
 * absent files are missing, and files that exist but cannot be hashed are UNKNOWN. A batch git
 * rejects is hashed again one path at a time, so one bad file does not hide the others.
 */
async function currentBlobs(R: string, paths: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const exist = paths.filter((p) => {
    const abs = resolveInside(R, p);
    if (!abs) return false;
    try {
      const st = fs.lstatSync(abs);
      return st.isFile() || st.isSymbolicLink();
    } catch {
      return false;
    }
  });
  const hash = async (batch: string[]) => {
    const r = await git(R, ['hash-object', '--', ...batch]);
    const ids = r.stdout.split('\n').map((l) => l.trim()).filter(Boolean);
    return r.code === 0 && ids.length === batch.length && ids.every((id) => FULL_SHA_RE.test(id)) ? ids : undefined;
  };
  for (const batch of chunks(exist)) {
    const ids = await hash(batch);
    if (ids) batch.forEach((p, i) => out.set(p, ids[i]));
    else for (const p of batch) out.set(p, (await hash([p]))?.[0] ?? UNKNOWN);
  }
  return out;
}

/**
 * Compares each file with the snapshot (kept: it is as it was at the pause), with HEAD and the pause
 * base (reverted: it is back to the committed version, and that version is the same in HEAD and in
 * the base, so restoring re-applies exactly the paused change), or neither (changed since: someone
 * edited it, or a new commit changed it). `dirty`: files open with unsaved changes, which count as
 * changed. Whether HEAD moved (and restoring should be offered at all) is the caller's decision.
 */
export async function classifyFiles(R: string, refs: SnapshotRefs, paths: string[], dirty: ReadonlySet<string> = new Set()): Promise<Classification> {
  const h = await git(R, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
  const H = h.stdout.trim();
  if (h.code !== 0 || !FULL_SHA_RE.test(H)) return { files: [], error: 'the repository has no commit' };
  const sym = await git(R, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  const list = [...new Set(paths.filter(relOk))];
  const [w, u, b, hd, cur] = await Promise.all([
    blobsAt(R, refs.snapshot, list),
    refs.untracked ? blobsAt(R, refs.untracked, list) : Promise.resolve(new Map<string, string>()),
    blobsAt(R, refs.base, list),
    blobsAt(R, H, list),
    currentBlobs(R, list),
  ]);
  const files = list.map((p): ClassifiedFile => {
    const snap = w.get(p) ?? u.get(p) ?? '';
    const f = { path: p, snap, head: hd.get(p) ?? '', base: b.get(p) ?? '', cur: cur.get(p) ?? '' };
    if (dirty.has(p)) return { ...f, state: 'changed', note: 'open with unsaved changes' };
    if (f.cur === UNKNOWN) return { ...f, state: 'changed', note: 'it could not be read' };
    if (f.cur === snap) return { ...f, state: 'kept' };
    if (f.cur === f.head && f.head === f.base) return { ...f, state: 'reverted' };
    return { ...f, state: 'changed' };
  });
  return { head: H, branch: sym.code === 0 ? sym.stdout.trim() : '(detached)', files };
}

/** Writes snapshot content into the work tree (never the index): from W, from U (stays untracked), or removes files the snapshot does not have. */
async function writeFrom(R: string, refs: SnapshotRefs, files: ClassifiedFile[], target: 'snapshot' | 'base', u?: Map<string, string>): Promise<string | undefined> {
  const fromW: string[] = [];
  const fromU: string[] = [];
  const remove: string[] = [];
  for (const f of files) {
    const want = target === 'snapshot' ? f.snap : f.base;
    if (!want) remove.push(f.path);
    else if (target === 'base') fromW.push(f.path);
    else if (u?.has(f.path) && u.get(f.path) === f.snap) fromU.push(f.path);
    else fromW.push(f.path);
  }
  const src = target === 'base' ? refs.base : refs.snapshot;
  for (const batch of chunks(fromW)) {
    const r = await git(R, ['restore', `--source=${src}`, '--worktree', '--', ...batch], { GIT_LITERAL_PATHSPECS: '1' });
    if (r.code !== 0) return firstLine(r);
  }
  if (refs.untracked) {
    for (const batch of chunks(fromU)) {
      const r = await git(R, ['restore', `--source=${refs.untracked}`, '--worktree', '--', ...batch], { GIT_LITERAL_PATHSPECS: '1' });
      if (r.code !== 0) return firstLine(r);
    }
  }
  for (const p of remove) {
    const abs = resolveInside(R, p);
    if (!abs) continue;
    try {
      if (fs.lstatSync(abs).isFile()) fs.unlinkSync(abs);
    } catch {
      /* already gone */
    }
  }
  return undefined;
}

/**
 * Restores files the user reverted since the pause: each is classified again just before it is
 * written, and only one that is still "reverted" is restored (from the snapshot, into the work tree
 * only; a file the agent deleted is removed). Returns the files that are now as at the pause.
 */
export async function restoreFiles(R: string, refs: SnapshotRefs, paths: string[], dirty: ReadonlySet<string> = new Set()): Promise<{ restored: string[]; skipped: string[]; error?: string }> {
  const c = await classifyFiles(R, refs, paths, dirty);
  if (c.error) return { restored: [], skipped: paths, error: c.error };
  const todo = c.files.filter((f) => f.state === 'reverted');
  const u = refs.untracked ? await blobsAt(R, refs.untracked, todo.map((f) => f.path)) : undefined;
  const err = await writeFrom(R, refs, todo, 'snapshot', u);
  const after = await classifyFiles(R, refs, todo.map((f) => f.path));
  const restored = after.files.filter((f) => f.state === 'kept').map((f) => f.path);
  return { restored, skipped: paths.filter((p) => !restored.includes(p)), ...(err ? { error: err } : {}) };
}

/**
 * Set Aside: puts files back to their committed version (the pause base), only files that are
 * exactly as in the snapshot (so all of their content is saved there) and differ from the base, and
 * that have nothing staged. Each is checked again just before it is written. Returns what was set
 * aside and what was skipped, and why.
 */
export async function setAsideFiles(R: string, refs: SnapshotRefs, paths: string[], dirty: ReadonlySet<string> = new Set()): Promise<{ setAside: string[]; skipped: Array<{ path: string; reason: string }>; error?: string }> {
  const skipped: Array<{ path: string; reason: string }> = [];
  const c = await classifyFiles(R, refs, paths, dirty);
  if (c.error) return { setAside: [], skipped: paths.map((p) => ({ path: p, reason: c.error! })) };
  if (c.head !== refs.base) return { setAside: [], skipped: paths.map((p) => ({ path: p, reason: 'HEAD moved since the pause' })) };
  const todo: ClassifiedFile[] = [];
  for (const f of c.files) {
    if (f.note) skipped.push({ path: f.path, reason: f.note });
    else if (f.state !== 'kept') skipped.push({ path: f.path, reason: 'changed since the pause' });
    else if (f.cur === f.base) skipped.push({ path: f.path, reason: 'already the committed version' });
    else {
      const staged = await git(R, ['diff', '--cached', '--quiet', refs.base, '--', f.path], { GIT_LITERAL_PATHSPECS: '1' });
      if (staged.code !== 0) skipped.push({ path: f.path, reason: 'has staged changes' });
      else todo.push(f);
    }
  }
  const err = await writeFrom(R, refs, todo, 'base');
  const after = await classifyFiles(R, refs, todo.map((f) => f.path));
  const done = after.files.filter((f) => f.cur === f.base).map((f) => f.path);
  for (const f of todo) if (!done.includes(f.path)) skipped.push({ path: f.path, reason: 'could not be written' });
  return { setAside: done, skipped, ...(err ? { error: err } : {}) };
}

/** Which of these files Set Aside could take now (kept, differ from the base, nothing staged, not open with unsaved changes). */
export async function setAsideCandidates(R: string, refs: SnapshotRefs, paths: string[], dirty: ReadonlySet<string> = new Set()): Promise<string[]> {
  const c = await classifyFiles(R, refs, paths, dirty);
  if (c.error || c.head !== refs.base) return [];
  const out: string[] = [];
  for (const f of c.files) {
    if (f.note || f.state !== 'kept' || f.cur === f.base) continue;
    const staged = await git(R, ['diff', '--cached', '--quiet', refs.base, '--', f.path], { GIT_LITERAL_PATHSPECS: '1' });
    if (staged.code === 0) out.push(f.path);
  }
  return out;
}

/**
 * Deletes every pause ref of a run in the repository of `cwd` (each only if it still points where it
 * did when listed): for a record that cannot be read, whose refs nothing else names. Returns how many.
 */
export async function deleteRunRefs(cwd: string, runId: string): Promise<number> {
  if (!RUN_ID_RE.test(runId)) return 0;
  const repo = await repoOf(cwd);
  if (!repo) return 0;
  const r = await git(cwd, ['for-each-ref', '--format=%(objectname) %(refname)', `${PAUSE_REF_PREFIX}${runId}/`], {}, 15_000);
  if (r.code !== 0) return 0;
  const name = new RegExp(`^${PAUSE_REF_PREFIX}${runId}/\\d{1,3}/(checkout|wt-\\d{1,6})$`);
  let n = 0;
  for (const line of r.stdout.split('\n')) {
    const [sha, ref] = line.trim().split(' ');
    if (sha && ref && FULL_SHA_RE.test(sha) && name.test(ref) && (await deleteSnapshotRef(repo.commonDir, ref, sha))) n++;
  }
  return n;
}

/** Deletes a pause ref if it still points at `sha` (old-value check). */
export async function deleteSnapshotRef(commonDir: string, ref: string, sha: string): Promise<boolean> {
  if (!ref.startsWith(PAUSE_REF_PREFIX) || !FULL_SHA_RE.test(sha) || !path.isAbsolute(commonDir)) return false;
  const r = await run('git', [`--git-dir=${commonDir}`, 'update-ref', '-d', ref, sha], { timeoutMs: 15_000, env: quietEnv() });
  return r.code === 0;
}

/** A file of the snapshot (or of the base) as text, for the diff editor. */
export async function fileAt(R: string, rev: string, rel: string): Promise<{ text: string } | { missing: true } | { error: string }> {
  if (!FULL_SHA_RE.test(rev) || !relOk(rel)) return { error: 'not a file of the snapshot' };
  const r = await run('git', ['cat-file', 'blob', `${rev}:${rel}`], { cwd: R, timeoutMs: 15_000, maxBuffer: 16 * 1024 * 1024, env: quietEnv() });
  if (r.code === 0) return { text: r.stdout };
  return /does not exist|exists on disk, but not in|Not a valid object name|path .* does not exist/i.test(r.stderr) ? { missing: true } : { error: firstLine(r) };
}
