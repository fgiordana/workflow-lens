// The worktree explorer: showing a worktree of the workspace's repositories in VS Code's Explorer
// (as an extra workspace folder), the "Worktree changes" view (its uncommitted files and the files
// its branch changed since the default branch), and the dashboard's links to both. Types and pure
// helpers shared by the host, the data layer, the webview and the tests (no Node or VS Code
// dependency), and the validation of the webview's worktree requests (untrusted input).

/** A worktree of a workspace repository, as the dashboard links to it (from the host's own `git worktree list`). */
export interface WorktreeLink {
  /** The Worktrees tab's id (hash of the repository and the path); the host re-resolves it. */
  id: string;
  /** The main worktree's folder. */
  repo: string;
  path: string;
  name: string;
  branch?: string;
  /** Detached: the commit (first 12 characters). */
  head?: string;
  main: boolean;
  /** The workflow run whose agents work in it (from its folder name). */
  runId?: string;
  /** Its folder is gone (git still lists it). */
  prunable?: boolean;
  /** It is a folder of this window: added by Workflow Lens (it can hide it again), or opened by the user (or the main checkout). */
  explorer?: 'added' | 'user';
}

export type WorktreeLensAction = 'changes' | 'show' | 'hide';
const ACTIONS: readonly WorktreeLensAction[] = ['changes', 'show', 'hide'];
/** The ids the host hands out (see worktreeId): short hex digests. */
const ID_RE = /^[0-9a-f]{16,40}$/;

/** Validates an untrusted worktree request from the webview; the host still re-resolves the id from a fresh listing. */
export function parseWorktreeLensMsg(x: unknown): { action: WorktreeLensAction; id: string } | undefined {
  if (!x || typeof x !== 'object') return undefined;
  const o = x as Record<string, unknown>;
  if (typeof o.action !== 'string' || !(ACTIONS as readonly string[]).includes(o.action)) return undefined;
  if (typeof o.id !== 'string' || !ID_RE.test(o.id)) return undefined;
  return { action: o.action as WorktreeLensAction, id: o.id };
}

/** Without control and direction characters (names come from folder and branch names). */
export const cleanName = (s: string, max = 120) => s.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g, '').slice(0, max);

/** The Explorer's name for a worktree folder Workflow Lens adds: "wt: <name> · <branch>" (or the detached commit). */
export function explorerFolderName(w: { name: string; branch?: string; head?: string }): string {
  const ref = w.branch ? ` · ${cleanName(w.branch, 80)}` : w.head ? ` · ${w.head.slice(0, 8)}` : '';
  return `wt: ${cleanName(w.name, 80)}${ref}`;
}

/** "name · branch" for a worktree (the view's description, the picker). */
export function worktreeTitle(w: { name: string; branch?: string; head?: string; main?: boolean }): string {
  const ref = w.branch ?? (w.head ? `detached ${w.head.slice(0, 8)}` : '');
  return `${cleanName(w.name)}${w.main ? ' (main)' : ''}${ref ? ` · ${cleanName(ref, 80)}` : ''}`;
}

// ---------------------------------------------------------------- changes

export type ChangeKind = 'added' | 'modified' | 'deleted' | 'renamed' | 'copied' | 'typechange' | 'untracked' | 'conflict';

/** One changed file: uncommitted (git status) or on the branch (git diff since the merge base). */
export interface ChangeEntry {
  /** Relative to the worktree's top folder, with forward slashes (validated: see safeRelPath). */
  path: string;
  /** Renamed or copied from. */
  oldPath?: string;
  kind: ChangeKind;
  /** Uncommitted: something is staged (the index differs from HEAD). */
  staged?: boolean;
  /** Uncommitted: the file differs from the index. */
  unstaged?: boolean;
  /** Lines added and removed (git diff --numstat), when known. */
  added?: number;
  removed?: number;
  binary?: boolean;
}

export interface ChangeGroup {
  entries: ChangeEntry[];
  /** Files git listed (entries holds at most the cap). */
  total: number;
  /** More files than listed (the cap, or git's output was cut). */
  truncated?: boolean;
  /** Paths git printed that were refused (absolute, `..`, …): never listed. */
  rejected?: number;
  error?: string;
}

export interface BranchChanges extends ChangeGroup {
  /** The default branch compared with (main, origin/main, …). */
  base?: string;
  /** The merge base of HEAD and the default branch. */
  mergeBase?: string;
  /** Commits since the merge base. */
  commits?: number;
  /** The worktree is on the default branch itself: there is nothing to compare. */
  onDefault?: boolean;
  /** Why there is nothing to compare (no default branch, no common history). */
  note?: string;
}

/** The letter shown for a change (as VS Code's Source Control shows them). */
export const CHANGE_LETTER: Record<ChangeKind, string> = {
  added: 'A',
  modified: 'M',
  deleted: 'D',
  renamed: 'R',
  copied: 'C',
  typechange: 'T',
  untracked: 'U',
  conflict: '!',
};

export const CHANGE_LABEL: Record<ChangeKind, string> = {
  added: 'Added',
  modified: 'Modified',
  deleted: 'Deleted',
  renamed: 'Renamed',
  copied: 'Copied',
  typechange: 'Type changed',
  untracked: 'Untracked',
  conflict: 'Conflict',
};

/**
 * A path git printed, if it is safe to use under the worktree's folder: relative, without `.` or
 * `..` segments, empty segments, NUL or a drive letter; a trailing slash (a nested repository git
 * lists as an untracked folder) is kept. Undefined otherwise.
 */
export function safeRelPath(p: unknown): string | undefined {
  if (typeof p !== 'string' || !p || p.length > 4096 || p.includes('\0')) return undefined;
  if (p.startsWith('/') || p.startsWith('\\') || /^[A-Za-z]:/.test(p)) return undefined;
  const body = p.endsWith('/') ? p.slice(0, -1) : p;
  if (!body) return undefined;
  // Backslashes separate folders on Windows: check those segments too.
  if (body.split(/[\\/]/).some((s) => s === '' || s === '.' || s === '..')) return undefined;
  return p;
}

// ---------------------------------------------------------------- folder tree

export interface ChangeFolder {
  kind: 'folder';
  /** The folder's path (relative, forward slashes) and its label (chains of single folders are joined: "src/data"). */
  path: string;
  label: string;
  children: ChangeTreeNode[];
  /** Files below it. */
  count: number;
}

export interface ChangeFile {
  kind: 'file';
  entry: ChangeEntry;
}

export type ChangeTreeNode = ChangeFolder | ChangeFile;

const baseOf = (p: string) => {
  const s = p.endsWith('/') ? p.slice(0, -1) : p;
  return s.slice(s.lastIndexOf('/') + 1);
};

/**
 * Groups changes into folders (folders first, then files, each sorted by name; a folder with a
 * single subfolder and no files is joined with it, as Source Control's compact folders), or a flat
 * list sorted by path.
 */
export function buildChangeTree(entries: readonly ChangeEntry[], flat = false): ChangeTreeNode[] {
  const byName = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  if (flat) return [...entries].sort((a, b) => byName(a.path, b.path)).map((entry) => ({ kind: 'file', entry }));
  interface Dir {
    dirs: Map<string, Dir>;
    files: ChangeEntry[];
  }
  const root: Dir = { dirs: new Map(), files: [] };
  for (const e of entries) {
    const segs = (e.path.endsWith('/') ? e.path.slice(0, -1) : e.path).split('/');
    let d = root;
    for (const s of segs.slice(0, -1)) {
      let next = d.dirs.get(s);
      if (!next) {
        next = { dirs: new Map(), files: [] };
        d.dirs.set(s, next);
      }
      d = next;
    }
    d.files.push(e);
  }
  const convert = (d: Dir, prefix: string): ChangeTreeNode[] => {
    const folders: ChangeFolder[] = [...d.dirs.keys()].sort(byName).map((name) => {
      let dir = d.dirs.get(name)!;
      let label = name;
      // Compact: join a folder holding only one folder with it.
      while (!dir.files.length && dir.dirs.size === 1) {
        const [n, inner] = [...dir.dirs.entries()][0];
        label = `${label}/${n}`;
        dir = inner;
      }
      const p = prefix ? `${prefix}/${label}` : label;
      const children = convert(dir, p);
      return { kind: 'folder', path: p, label, children, count: countFiles(children) };
    });
    const files: ChangeFile[] = [...d.files].sort((a, b) => byName(baseOf(a.path), baseOf(b.path))).map((entry) => ({ kind: 'file', entry }));
    return [...folders, ...files];
  };
  return convert(root, '');
}

const countFiles = (nodes: ChangeTreeNode[]): number => nodes.reduce((n, x) => n + (x.kind === 'file' ? 1 : x.count), 0);

// ---------------------------------------------------------------- which worktree

/**
 * The worktree the "Worktree changes" view shows: the one the user chose (while it is still
 * listed), else the one of the most recently active open Claude Code session or running workflow,
 * else this window's folder's, else the first listed.
 */
export function chooseWorktree(o: { ids: readonly string[]; remembered?: string; activity: ReadonlyArray<{ id: string; at: number }>; windowIds: readonly string[] }): { id?: string; reason: 'remembered' | 'activity' | 'window' | 'first' | 'none' } {
  const known = new Set(o.ids);
  if (o.remembered && known.has(o.remembered)) return { id: o.remembered, reason: 'remembered' };
  let best: { id: string; at: number } | undefined;
  for (const a of o.activity) if (known.has(a.id) && Number.isFinite(a.at) && (!best || a.at > best.at)) best = a;
  if (best) return { id: best.id, reason: 'activity' };
  const win = o.windowIds.find((id) => known.has(id));
  if (win) return { id: win, reason: 'window' };
  return o.ids.length ? { id: o.ids[0], reason: 'first' } : { reason: 'none' };
}
