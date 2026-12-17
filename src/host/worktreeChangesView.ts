// The "Worktree changes" view (Workflow Lens activity bar): one worktree of the workspace's
// repositories at a time, chosen with a picker (by default the one of the most recently active open
// Claude Code session or running workflow, else this window's), with two groups: its uncommitted
// files, and the files its branch changed since it left the default branch. A click opens the diff
// editor (uncommitted: HEAD ↔ the file; branch: the merge base ↔ the branch), through the built-in
// git extension's `git:` URIs when it has the worktree open, else through a read-only provider that
// serves `git show <rev>:<path>`. Live while the view is visible: a debounced file watcher on the
// worktree and on its HEAD, index and reflog.
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { BranchChanges, ChangeEntry, ChangeGroup, ChangeKind, ChangeTreeNode } from '../shared/worktreeLens';
import { CHANGE_LABEL, CHANGE_LETTER, buildChangeTree, chooseWorktree, worktreeTitle } from '../shared/worktreeLens';
import { noteText } from '../shared/code';
import { fmtCount, plural } from '../shared/format';
import { MAX_CHANGES, branchChanges, fileAtRev, isFileRev, resolveInside, uncommittedChanges, worktreeGitDir } from '../data/worktreeChanges';
import type { ExplorerFolders } from './explorerFolders';
import { realOr, type IndexedWorktree, type WorktreeIndex } from './worktreeIndex';

export const CHANGES_VIEW = 'workflowLens.worktreeChanges';
/** resourceUri of the view's items (their file icon, and the status letter and colour of FileDecorationProvider). */
const CHANGE_SCHEME = 'workflow-lens-change';
/** A file's content at a commit, read-only (when the git extension does not have the worktree open). */
const REV_SCHEME = 'workflow-lens-rev';
const PICK_KEY = 'workflowLens.worktreeChanges.pick';
const FLAT_KEY = 'workflowLens.worktreeChanges.flat';
const DEBOUNCE_MS = 700;
const MIN_GAP_MS = 1500;
/** Above this many files a group's folders start collapsed. */
const EXPAND_MAX = 300;

type Group = 'uncommitted' | 'branch';
export type ChangeNode =
  | { kind: 'group'; group: Group }
  | { kind: 'folder'; group: Group; path: string; label: string; count: number; children: ChangeTreeNode[] }
  | { kind: 'file'; group: Group; entry: ChangeEntry }
  | { kind: 'note'; text: string; icon?: string; tooltip?: string; group?: Group };

interface Loaded {
  wt: IndexedWorktree;
  uncommitted: ChangeGroup;
  branch: BranchChanges;
  at: number;
}

const COLOR: Record<ChangeKind, string> = {
  added: 'gitDecoration.addedResourceForeground',
  modified: 'gitDecoration.modifiedResourceForeground',
  deleted: 'gitDecoration.deletedResourceForeground',
  renamed: 'gitDecoration.renamedResourceForeground',
  copied: 'gitDecoration.addedResourceForeground',
  typechange: 'gitDecoration.modifiedResourceForeground',
  untracked: 'gitDecoration.untrackedResourceForeground',
  conflict: 'gitDecoration.conflictingResourceForeground',
};
const KIND_OF_LETTER = new Map(Object.entries(CHANGE_LETTER).map(([k, l]) => [l, k as ChangeKind]));

const isFile = (p: string) => {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
};

const counts = (e: ChangeEntry) => (e.binary ? 'binary' : e.added !== undefined || e.removed !== undefined ? `+${fmtCount(e.added ?? 0)} −${fmtCount(e.removed ?? 0)}` : '');
const baseName = (p: string) => (p.endsWith('/') ? p.slice(0, -1) : p).split('/').pop() ?? p;
const dirName = (p: string) => {
  const s = p.endsWith('/') ? p.slice(0, -1) : p;
  const i = s.lastIndexOf('/');
  return i < 0 ? '' : s.slice(0, i);
};

// ---------------------------------------------------------------- git URIs

interface GitApiLike {
  getRepository(uri: vscode.Uri): { rootUri: vscode.Uri } | null;
  toGitUri(uri: vscode.Uri, ref: string): vscode.Uri;
}

/** The built-in git extension's API (version 1), when it is enabled. */
async function gitApi(): Promise<GitApiLike | undefined> {
  try {
    const ext = vscode.extensions.getExtension<{ enabled?: boolean; getAPI(v: 1): GitApiLike }>('vscode.git');
    if (!ext) return undefined;
    const exp = ext.isActive ? ext.exports : await ext.activate();
    if (!exp || exp.enabled === false || typeof exp.getAPI !== 'function') return undefined;
    return exp.getAPI(1);
  } catch {
    return undefined;
  }
}

/** Serves `git show <rev>:<path>` for URIs it made itself (the query is an opaque key: nothing in a URI is trusted). */
class RevContent implements vscode.TextDocumentContentProvider {
  private readonly entries = new Map<string, { wt: string; rev: string; rel: string }>();
  private readonly emitter = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.emitter.event;

  uri(wt: string, rev: string, rel: string): vscode.Uri {
    const key = crypto.createHash('sha256').update(`${wt}\0${rev}\0${rel}`).digest('hex').slice(0, 24);
    this.entries.delete(key);
    this.entries.set(key, { wt, rev, rel });
    if (this.entries.size > 500) this.entries.delete(this.entries.keys().next().value!);
    return vscode.Uri.from({ scheme: REV_SCHEME, path: `/${rel}`, query: key });
  }

  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    const e = this.entries.get(uri.query);
    if (!e) return '(Workflow Lens: this content is no longer available. Open the change again from the Worktree changes view.)';
    const r = await fileAtRev(e.wt, e.rev, e.rel);
    return 'text' in r ? r.text : `(Workflow Lens: ${r.error})`;
  }

  /** HEAD moved: open documents read at HEAD are read again. */
  headMoved() {
    for (const [key, e] of this.entries) if (e.rev === 'HEAD') this.emitter.fire(vscode.Uri.from({ scheme: REV_SCHEME, path: `/${e.rel}`, query: key }));
  }

  dispose() {
    this.emitter.dispose();
  }
}

// ---------------------------------------------------------------- the view

export interface ChangesViewOptions {
  /** Where Claude works now: open sessions' folders and running workflows' worktrees, with their last activity. */
  activity: () => Array<{ dir?: string; worktreeId?: string; at: number }>;
  /** The view became visible or hidden (the caller keeps the sessions monitor running while it shows). */
  onVisible?: (visible: boolean) => void;
}

export class WorktreeChangesView implements vscode.TreeDataProvider<ChangeNode>, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<ChangeNode | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  readonly view: vscode.TreeView<ChangeNode>;
  private readonly rev = new RevContent();
  private readonly disposables: vscode.Disposable[] = [this.emitter];
  private current?: IndexedWorktree;
  private reason: ReturnType<typeof chooseWorktree>['reason'] = 'none';
  private data?: Loaded;
  private loading = false;
  private again = false;
  private lastLoad = 0;
  private timer?: NodeJS.Timeout;
  private watchers: vscode.Disposable[] = [];
  private watchedId = '';
  private flat: boolean;

  constructor(
    private readonly ctx: vscode.ExtensionContext,
    private readonly index: WorktreeIndex,
    private readonly explorer: ExplorerFolders,
    private readonly o: ChangesViewOptions,
  ) {
    this.flat = ctx.workspaceState.get<boolean>(FLAT_KEY) === true;
    void vscode.commands.executeCommand('setContext', 'workflowLens.worktreeChanges.flat', this.flat);
    this.view = vscode.window.createTreeView('workflowLens.worktreeChanges', { treeDataProvider: this, showCollapseAll: true });
    this.disposables.push(
      this.view,
      this.rev,
      vscode.workspace.registerTextDocumentContentProvider(REV_SCHEME, this.rev),
      vscode.window.registerFileDecorationProvider({ provideFileDecoration: (uri) => this.decoration(uri) }),
      this.view.onDidChangeVisibility((e) => {
        this.o.onVisible?.(e.visible);
        if (e.visible) void this.reselect({ rechoose: true });
        else this.unwatch();
      }),
      index.onDidChange(() => {
        if (this.view.visible) void this.reselect();
      }),
      explorer.onDidChange(() => {
        this.updateContext();
        this.emitter.fire(undefined);
      }),
    );
    if (this.view.visible) {
      this.o.onVisible?.(true);
      void this.reselect({ rechoose: true });
    }
  }

  dispose() {
    if (this.timer) clearTimeout(this.timer);
    this.unwatch();
    this.disposables.forEach((d) => d.dispose());
  }

  /** The worktree the view shows. */
  get worktree(): IndexedWorktree | undefined {
    return this.current;
  }

  // ---------------------------------------------------------------- choosing the worktree

  private remembered(): { id?: string; real?: string } {
    const v = this.ctx.workspaceState.get<unknown>(PICK_KEY);
    return v && typeof v === 'object' ? (v as { id?: string; real?: string }) : {};
  }

  /** The activity mapped to listed worktrees. */
  activityIds(list: IndexedWorktree[]): Array<{ id: string; at: number }> {
    const out: Array<{ id: string; at: number }> = [];
    for (const a of this.o.activity()) {
      const w = a.worktreeId ? list.find((x) => x.id === a.worktreeId) : a.dir ? this.index.containing(a.dir, list) : undefined;
      if (w && !w.bare) out.push({ id: w.id, at: a.at });
    }
    return out;
  }

  /**
   * Works out which worktree to show (see chooseWorktree), then loads it if it changed. Without a
   * choice of the user's, the automatic one is worked out again when the view shows (`rechoose`),
   * not on every listing (the view does not jump while it is read).
   */
  private async reselect(opts: { force?: boolean; rechoose?: boolean } = {}) {
    const force = !!opts.force;
    const list = await this.index.refresh();
    const usable = list.filter((w) => !w.bare);
    const rem = this.remembered();
    const remembered = usable.find((w) => w.id === rem.id) ?? (rem.real ? usable.find((w) => w.real === rem.real) : undefined);
    // Keep showing what the view shows while nothing was chosen and it is still listed (no jumping around).
    const keep = !remembered && this.current && !force && !opts.rechoose ? usable.find((w) => w.id === this.current!.id) : undefined;
    const windowIds = (vscode.workspace.workspaceFolders ?? [])
      .filter((f) => f.uri.scheme === 'file' && !this.explorer.isAdded(f.uri.fsPath))
      .map((f) => this.index.containing(f.uri.fsPath, usable)?.id)
      .filter((x): x is string => !!x);
    const pick = keep ? { id: keep.id, reason: this.reason } : chooseWorktree({ ids: usable.map((w) => w.id), remembered: remembered?.id, activity: this.activityIds(usable), windowIds });
    const next = usable.find((w) => w.id === pick.id);
    const changed = next?.id !== this.current?.id || JSON.stringify(next) !== JSON.stringify(this.current);
    this.current = next;
    this.reason = pick.reason;
    this.updateContext();
    if (!next) this.emitter.fire(undefined);
    if (changed || force || !this.data) {
      if (next?.id !== this.data?.wt.id) this.data = undefined;
      this.emitter.fire(undefined);
      await this.load();
    }
    this.watch();
  }

  /** Shows a worktree (from the picker, the dashboard or a command) and remembers the choice. */
  async focus(id: string, opts: { reveal?: boolean } = {}) {
    const w = await this.index.resolve(id);
    if (!w || w.bare) {
      void vscode.window.showWarningMessage('Workflow Lens: that worktree is no longer listed by git.');
      return;
    }
    await this.ctx.workspaceState.update(PICK_KEY, { id: w.id, real: w.real });
    this.current = undefined;
    this.data = undefined;
    if (opts.reveal !== false) await vscode.commands.executeCommand(`${CHANGES_VIEW}.focus`);
    await this.reselect({ force: true });
  }

  /** The picker: the workspace repositories' worktrees, and "automatic". */
  async pick() {
    const list = (await this.index.refresh(true)).filter((w) => !w.bare);
    if (!list.length) {
      void vscode.window.showInformationMessage('Workflow Lens: no workspace folder is in a git repository.');
      return;
    }
    const active = new Map<string, number>();
    for (const a of this.activityIds(list)) active.set(a.id, Math.max(active.get(a.id) ?? 0, a.at));
    type Item = vscode.QuickPickItem & { id?: string; auto?: boolean };
    const items: Item[] = [{ label: '$(sparkle) Automatic', description: 'the worktree Claude worked in most recently, else this window’s', auto: true }];
    let repo = '';
    for (const w of list) {
      if (w.repo !== repo) {
        repo = w.repo;
        items.push({ label: path.basename(w.repo) || w.repo, kind: vscode.QuickPickItemKind.Separator });
      }
      const flags = [w.id === this.current?.id ? 'shown' : '', active.has(w.id) ? 'Claude is working here' : '', this.explorer.state(w.real) ? 'in Explorer' : '', w.prunable ? 'folder missing' : ''].filter(Boolean);
      items.push({ label: `$(${w.main ? 'repo' : 'worktree'}) ${worktreeTitle(w)}`, description: flags.join(' · '), detail: w.path, id: w.id });
    }
    const chosen = await vscode.window.showQuickPick(items, { title: 'Worktree changes: choose a worktree', placeHolder: 'Worktrees of the workspace’s repositories', matchOnDetail: true });
    if (!chosen) return;
    if (chosen.auto) {
      await this.ctx.workspaceState.update(PICK_KEY, undefined);
      this.current = undefined;
      await this.reselect({ force: true });
    } else if (chosen.id) await this.focus(chosen.id, { reveal: false });
  }

  private updateContext() {
    const w = this.current;
    this.view.description = w ? `${worktreeTitle(w)}${this.reason === 'remembered' ? '' : ' (auto)'}` : undefined;
    const ex = w ? this.explorer.state(w.real) : undefined;
    void vscode.commands.executeCommand('setContext', 'workflowLens.worktreeChanges.explorer', w ? (ex ?? 'none') : '');
  }

  async setFlat(flat: boolean) {
    this.flat = flat;
    await this.ctx.workspaceState.update(FLAT_KEY, flat);
    await vscode.commands.executeCommand('setContext', 'workflowLens.worktreeChanges.flat', flat);
    this.emitter.fire(undefined);
  }

  // ---------------------------------------------------------------- loading and watching

  /** Reads the worktree's changes again (one read at a time; a request during a read runs once after it). */
  async load(): Promise<void> {
    if (this.loading) {
      this.again = true;
      return;
    }
    const w = this.current;
    if (!w) {
      this.data = undefined;
      this.emitter.fire(undefined);
      return;
    }
    this.loading = true;
    this.lastLoad = Date.now();
    if (!this.data) this.emitter.fire(undefined);
    try {
      let next: Loaded;
      if (w.prunable || !fs.existsSync(w.path)) {
        const gone = { entries: [], total: 0, error: 'Its folder no longer exists (git can prune the worktree).' };
        next = { wt: w, uncommitted: gone, branch: { entries: [], total: 0 }, at: Date.now() };
      } else {
        const base = await this.index.defaultBranch(w);
        const [uncommitted, branch] = await Promise.all([uncommittedChanges(w.path, { max: MAX_CHANGES }), branchChanges(w.path, base, { max: MAX_CHANGES })]);
        next = { wt: w, uncommitted, branch, at: Date.now() };
      }
      if (this.current?.id === w.id) {
        this.data = next;
        this.rev.headMoved();
      }
    } finally {
      this.loading = false;
      this.emitter.fire(undefined);
    }
    if (this.again) {
      this.again = false;
      // Another worktree was chosen meanwhile: read it now; else a change on disk came in: after a quiet moment.
      if (this.current && this.data?.wt.id !== this.current.id) void this.load();
      else this.schedule();
    }
  }

  /** A change on disk: reads again after a quiet moment (and not more often than every MIN_GAP_MS). */
  private schedule() {
    if (this.timer) clearTimeout(this.timer);
    const wait = Math.max(DEBOUNCE_MS, MIN_GAP_MS - (Date.now() - this.lastLoad));
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (this.view.visible) void this.load();
    }, wait);
  }

  async refresh() {
    await this.index.refresh(true);
    await this.reselect({ force: true });
  }

  private unwatch() {
    this.watchers.forEach((d) => d.dispose());
    this.watchers = [];
    this.watchedId = '';
  }

  /** Watches the shown worktree's files and its git HEAD, index and reflog (git's own folder otherwise ignored), only while the view is visible. */
  private watch() {
    const w = this.current;
    const key = w && this.view.visible && !w.prunable ? `${w.id}\0${w.path}` : '';
    if (key === this.watchedId) return;
    this.unwatch();
    if (!w || !key) return;
    this.watchedId = key;
    const root = w.path;
    const onFile = (uri: vscode.Uri) => {
      const rel = path.relative(root, uri.fsPath);
      if (rel === '.git' || rel.startsWith(`.git${path.sep}`)) {
        if (!/^\.git[\\/](HEAD|index|logs[\\/]HEAD)$/.test(rel)) return;
      }
      this.schedule();
    };
    const add = (fw: vscode.FileSystemWatcher) => {
      fw.onDidChange(onFile);
      fw.onDidCreate(onFile);
      fw.onDidDelete(onFile);
      this.watchers.push(fw);
    };
    add(vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(root), '**/*')));
    void worktreeGitDir(root).then((gitDir) => {
      if (!gitDir || this.watchedId !== key) return;
      const inside = gitDir === root || gitDir.startsWith(root + path.sep);
      if (inside) return; // the main worktree's .git: the first watcher sees it
      const fw = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(gitDir), '{HEAD,index,logs/HEAD}'));
      const any = () => this.schedule();
      fw.onDidChange(any);
      fw.onDidCreate(any);
      fw.onDidDelete(any);
      this.watchers.push(fw);
    });
  }

  // ---------------------------------------------------------------- tree

  getChildren(node?: ChangeNode): ChangeNode[] {
    const d = this.data;
    if (!node) {
      // No worktree: the welcome text (once the worktrees were listed at least once).
      if (!this.current) return this.index.loaded ? [] : [{ kind: 'note', text: 'Listing the worktrees…', icon: 'loading~spin' }];
      if (!d) return [{ kind: 'note', text: 'Reading the worktree’s changes…', icon: 'loading~spin' }];
      return [
        { kind: 'group', group: 'uncommitted' },
        { kind: 'group', group: 'branch' },
      ];
    }
    if (node.kind === 'folder') return node.children.map((c) => this.wrap(node.group, c));
    if (node.kind !== 'group' || !d) return [];
    const g: ChangeGroup = node.group === 'uncommitted' ? d.uncommitted : d.branch;
    const notes: ChangeNode[] = [];
    if (g.error) notes.push({ kind: 'note', text: g.error, icon: 'warning', group: node.group });
    if (!g.error && !g.entries.length) {
      const b = d.branch;
      const text =
        node.group === 'uncommitted'
          ? 'No uncommitted changes.'
          : b.onDefault
            ? `This worktree is on the default branch ${b.base ?? ''}: there is no branch to compare. Choose a feature worktree to see what its branch changed.`
            : b.note ?? (b.commits === 0 ? `No commits since it left ${b.base ?? 'the default branch'}.` : `No file changes since ${b.base ?? 'the default branch'}.`);
      notes.push({ kind: 'note', text, icon: 'info', group: node.group });
    }
    if (g.truncated) notes.push({ kind: 'note', text: `Showing ${fmtCount(g.entries.length)} of ${fmtCount(g.total)} files: the list is capped.`, icon: 'warning', tooltip: 'Large changes are listed only in part; use Source Control or git for the rest.', group: node.group });
    if (g.rejected) notes.push({ kind: 'note', text: `${plural(g.rejected, 'path')} git printed could not be used and ${g.rejected === 1 ? 'is' : 'are'} not listed.`, icon: 'warning', group: node.group });
    return [...buildChangeTree(g.entries, this.flat).map((c) => this.wrap(node.group, c)), ...notes];
  }

  private wrap(group: Group, c: ChangeTreeNode): ChangeNode {
    return c.kind === 'folder' ? { kind: 'folder', group, path: c.path, label: c.label, count: c.count, children: c.children } : { kind: 'file', group, entry: c.entry };
  }

  getTreeItem(node: ChangeNode): vscode.TreeItem {
    const d = this.data;
    const wid = this.current?.id ?? '';
    if (node.kind === 'note') {
      const item = new vscode.TreeItem(node.text, vscode.TreeItemCollapsibleState.None);
      item.iconPath = node.icon ? new vscode.ThemeIcon(node.icon) : undefined;
      item.tooltip = node.tooltip ?? node.text;
      item.contextValue = 'wtcNote';
      return item;
    }
    if (node.kind === 'group') {
      const g: ChangeGroup = node.group === 'uncommitted' ? (d?.uncommitted ?? { entries: [], total: 0 }) : (d?.branch ?? { entries: [], total: 0 });
      const n = g.error ? '!' : fmtCount(g.total);
      const item = new vscode.TreeItem(node.group === 'uncommitted' ? `Uncommitted (${n})` : `On this branch (${n})`, vscode.TreeItemCollapsibleState.Expanded);
      item.id = `${wid}:${node.group}`;
      item.iconPath = new vscode.ThemeIcon(node.group === 'uncommitted' ? 'edit' : 'git-branch');
      item.contextValue = `wtcGroup:${node.group}`;
      if (node.group === 'uncommitted') {
        const staged = d?.uncommitted.entries.filter((e) => e.staged && e.kind !== 'untracked').length ?? 0;
        item.description = staged ? `${fmtCount(staged)} staged` : undefined;
        item.tooltip = 'Files git status lists: staged, modified, untracked, deleted, renamed. A click shows HEAD ↔ the file.';
      } else {
        const b = d?.branch;
        item.description = b?.onDefault ? `on ${b.base}` : b?.base ? `${b.commits !== undefined ? `${plural(b.commits, 'commit')} ` : ''}since ${b.base}${b.mergeBase ? ` @ ${b.mergeBase.slice(0, 7)}` : ''}` : undefined;
        item.tooltip = 'Files the branch changed since it left the default branch (committed: from the merge base to HEAD). A click shows the merge base ↔ the branch.';
      }
      return item;
    }
    const w = d?.wt;
    if (node.kind === 'folder') {
      const total = node.group === 'uncommitted' ? (d?.uncommitted.total ?? 0) : (d?.branch.total ?? 0);
      const item = new vscode.TreeItem(node.label, total > EXPAND_MAX ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.Expanded);
      item.id = `${wid}:${node.group}:${node.path}/`;
      item.iconPath = vscode.ThemeIcon.Folder;
      const abs = w ? resolveInside(w.path, node.path) : undefined;
      if (abs) item.resourceUri = vscode.Uri.from({ scheme: CHANGE_SCHEME, path: vscode.Uri.file(abs).path });
      item.description = fmtCount(node.count);
      item.tooltip = `${node.path} · ${plural(node.count, 'changed file')}`;
      item.contextValue = 'wtcFolder';
      return item;
    }
    const e = node.entry;
    const abs = w ? resolveInside(w.path, e.path) : undefined;
    const name = baseName(e.path);
    const item = new vscode.TreeItem(name, vscode.TreeItemCollapsibleState.None);
    item.id = `${wid}:${node.group}:${e.path}`;
    item.iconPath = e.path.endsWith('/') ? vscode.ThemeIcon.Folder : vscode.ThemeIcon.File;
    if (abs) item.resourceUri = vscode.Uri.from({ scheme: CHANGE_SCHEME, path: vscode.Uri.file(abs).path, query: `k=${encodeURIComponent(CHANGE_LETTER[e.kind])}${e.staged && !e.unstaged ? '&s=1' : ''}` });
    const parts = [this.flat ? dirName(e.path) : '', e.oldPath ? `← ${e.oldPath}` : '', counts(e)].filter(Boolean);
    item.description = parts.join('  ');
    const state = node.group === 'uncommitted' && e.kind !== 'untracked' ? (e.staged && e.unstaged ? 'staged and modified' : e.staged ? 'staged' : 'not staged') : '';
    item.tooltip = [e.path, `${CHANGE_LABEL[e.kind]}${state ? ` · ${state}` : ''}${e.oldPath ? ` from ${e.oldPath}` : ''}`, counts(e)].filter(Boolean).join('\n');
    item.accessibilityInformation = { label: `${name}, ${CHANGE_LABEL[e.kind]}${state ? `, ${state}` : ''}${dirName(e.path) ? `, in ${dirName(e.path)}` : ''}` };
    const exists = !!abs && fs.existsSync(abs);
    const inExplorer = !!abs && !!vscode.workspace.getWorkspaceFolder(vscode.Uri.file(abs));
    item.contextValue = `wtcFile:${node.group}:${exists ? 'exists' : 'gone'}:${inExplorer ? 'explorer' : 'noexplorer'}`;
    item.command = { command: 'workflowLens.openWorktreeChange', title: 'Open Changes', arguments: [node] };
    return item;
  }

  private decoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
    if (uri.scheme !== CHANGE_SCHEME) return undefined;
    const q = new URLSearchParams(uri.query);
    const kind = KIND_OF_LETTER.get(q.get('k') ?? '');
    if (!kind) return undefined;
    const color = q.get('s') === '1' && kind === 'modified' ? 'gitDecoration.stageModifiedResourceForeground' : q.get('s') === '1' && kind === 'deleted' ? 'gitDecoration.stageDeletedResourceForeground' : COLOR[kind];
    return new vscode.FileDecoration(CHANGE_LETTER[kind], CHANGE_LABEL[kind], new vscode.ThemeColor(color));
  }

  // ---------------------------------------------------------------- actions on files

  /** The shown worktree and the file's absolute path, checked again (a stale item gets nothing). */
  private target(node: ChangeNode | undefined): { w: IndexedWorktree; e: ChangeEntry; abs: string; group: Group } | undefined {
    if (!node || node.kind !== 'file' || !this.data) return undefined;
    const w = this.data.wt;
    if (w.id !== this.current?.id) return undefined;
    const abs = resolveInside(w.path, node.entry.path);
    return abs ? { w, e: node.entry, abs, group: node.group } : undefined;
  }

  /** The content of a file at a commit: the git extension's git: URI when it has this worktree open, else our read-only provider. */
  private async revUri(w: IndexedWorktree, rev: string, rel: string): Promise<vscode.Uri | undefined> {
    if (!isFileRev(rev)) return undefined;
    const abs = resolveInside(w.path, rel);
    if (!abs) return undefined;
    const api = await gitApi();
    try {
      const repo = api?.getRepository(vscode.Uri.file(abs));
      if (api && repo && realOr(repo.rootUri.fsPath) === w.real) return api.toGitUri(vscode.Uri.file(abs), rev);
    } catch {
      /* the fallback below */
    }
    return this.rev.uri(w.path, rev, rel);
  }

  /** The click: the diff of the change (or the file itself when it is new, or its old content when it was deleted). */
  async openChanges(node?: ChangeNode) {
    const t = this.target(node);
    if (!t) return;
    const { w, e, abs, group } = t;
    if (e.path.endsWith('/')) return this.reveal(node);
    const name = baseName(e.path);
    const file = vscode.Uri.file(abs);
    const diff = async (left: vscode.Uri | undefined, right: vscode.Uri | undefined, title: string) => {
      if (!left || !right) return void vscode.window.showWarningMessage('Workflow Lens: this change cannot be shown.');
      await vscode.commands.executeCommand('vscode.diff', left, right, title, { preview: true });
    };
    const open = async (uri: vscode.Uri | undefined) => {
      if (uri) await vscode.commands.executeCommand('vscode.open', uri, { preview: true });
    };
    if (group === 'uncommitted') {
      if (e.kind === 'untracked' || e.kind === 'added' || e.kind === 'conflict') return isFile(abs) ? open(file) : open(await this.revUri(w, 'HEAD', e.path));
      if (e.kind === 'deleted') return open(await this.revUri(w, 'HEAD', e.path));
      return diff(await this.revUri(w, 'HEAD', e.oldPath ?? e.path), file, `${name} (HEAD ↔ Working Tree)`);
    }
    const b = this.data!.branch;
    const mb = b.mergeBase;
    if (!mb) return;
    // The branch's side: the file itself while it has no uncommitted change (editable), else its committed version.
    const dirty = this.data!.uncommitted.entries.some((x) => x.path === e.path || x.oldPath === e.path);
    const right = !dirty && isFile(abs) ? file : await this.revUri(w, 'HEAD', e.path);
    if (e.kind === 'added') return open(right);
    if (e.kind === 'deleted') return open(await this.revUri(w, mb, e.path));
    return diff(await this.revUri(w, mb, e.oldPath ?? e.path), right, `${name} (${b.base ?? 'merge base'} ↔ ${dirty ? 'HEAD' : 'branch'})`);
  }

  /** The file itself (its old content when it no longer exists). */
  async openFile(node?: ChangeNode) {
    const t = this.target(node);
    if (!t || t.e.path.endsWith('/')) return;
    if (isFile(t.abs)) return void vscode.commands.executeCommand('vscode.open', vscode.Uri.file(t.abs));
    const rev = t.group === 'branch' ? this.data?.branch.mergeBase : 'HEAD';
    const uri = rev ? await this.revUri(t.w, rev, t.e.path) : undefined;
    if (uri) await vscode.commands.executeCommand('vscode.open', uri);
  }

  /** Reveals the file in the Explorer when its worktree is there; otherwise offers Show in Explorer. */
  async reveal(node?: ChangeNode) {
    const t = this.target(node);
    if (!t) return;
    const uri = vscode.Uri.file(t.abs.replace(/[\\/]$/, ''));
    if (vscode.workspace.getWorkspaceFolder(uri)) return void vscode.commands.executeCommand('revealInExplorer', uri);
    const show = 'Show in Explorer';
    const pick = await vscode.window.showInformationMessage(noteText(`Workflow Lens: the worktree ${worktreeTitle(t.w)} is not in the Explorer.`), show);
    if (pick !== show) return;
    const r = await this.explorer.show(t.w, { reveal: false });
    if (r !== 'failed' && vscode.workspace.getWorkspaceFolder(uri)) await vscode.commands.executeCommand('revealInExplorer', uri);
  }

  async copyPath(node?: ChangeNode) {
    const t = this.target(node);
    if (t) await vscode.env.clipboard.writeText(t.abs);
  }
}
