// "Show in Explorer" for a worktree: Workflow Lens adds the worktree's folder to this window as a
// workspace folder (named "wt: <name> · <branch>"), so VS Code's Explorer (with git's decorations)
// and Source Control show it, and "Hide from Explorer" removes it again. Only folders Workflow
// Lens added are ever removed (tracked in workspaceState by real path): never the window's first
// folder, the main checkout or a folder the user added.
//
// A window with a single folder (not a saved or untitled workspace) becomes an untitled multi-root
// workspace when a folder is added, and VS Code then restarts every extension (see the
// `updateWorkspaceFolders` documentation). Checked with VS Code 1.151: the extension host is
// replaced within a second (updateWorkspaceFolders' promise never settles in the old one), and the
// new workspace's workspaceState starts empty. So the intent is written to globalState before the
// change, and the extension that starts again adopts the folder and tells the user once.
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { noteText } from '../shared/code';
import { explorerFolderName, worktreeTitle } from '../shared/worktreeLens';
import { realOr, type IndexedWorktree } from './worktreeIndex';

interface Tracked {
  /** Real path of the folder, the path as added, and its Explorer name. */
  real: string;
  path: string;
  name: string;
  /** Added by workflowLens.worktrees.autoShow (not by a click). */
  auto?: boolean;
  at: number;
}

interface Pending extends Tracked {
  /** Real path of the window's first folder when it was added (which window asked). */
  from: string;
}

const TRACKED_KEY = 'workflowLens.explorer.folders';
const DISMISSED_KEY = 'workflowLens.explorer.dismissed';
const PENDING_KEY = 'workflowLens.explorer.pending';
const NOTICE_KEY = 'workflowLens.explorer.reloadNoticeOff';
/** A pending addition older than this is dropped (the restart takes seconds). */
const PENDING_MS = 3 * 60_000;
/** At most this many folders are added automatically at a time (a workflow can use many worktrees). */
export const MAX_AUTO_FOLDERS = 4;
const RECONCILE_MS = 15_000;

const isDir = (p: string) => {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
};

export type ShowResult = 'shown' | 'already' | 'failed';

const trackedIn = (state: vscode.Memento): Tracked[] => {
  const v = state.get<unknown>(TRACKED_KEY);
  return Array.isArray(v) ? v.filter((t): t is Tracked => !!t && typeof t === 'object' && typeof (t as Tracked).real === 'string' && typeof (t as Tracked).path === 'string') : [];
};

/** A workspace folder Workflow Lens added (not the first folder): usable before ExplorerFolders exists. */
export function addedByLens(workspaceState: vscode.Memento, fsPath: string): boolean {
  const r = realOr(fsPath);
  const i = (vscode.workspace.workspaceFolders ?? []).findIndex((f) => f.uri.scheme === 'file' && realOr(f.uri.fsPath) === r);
  return i > 0 && trackedIn(workspaceState).some((t) => t.real === r);
}

export class ExplorerFolders implements vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChange = this.emitter.event;
  private readonly disposables: vscode.Disposable[] = [this.emitter];
  /** Folders being removed by Workflow Lens itself (not by the user). */
  private readonly removing = new Set<string>();
  /** Worktrees autoShow already asked about in this window (single-folder windows). */
  private readonly asked = new Set<string>();
  private queue: Promise<unknown> = Promise.resolve();
  private timer?: NodeJS.Timeout;
  private autoBusy = false;

  constructor(private readonly ctx: vscode.ExtensionContext) {
    void this.adoptPending();
    void this.syncTracked();
    this.disposables.push(
      vscode.workspace.onDidChangeWorkspaceFolders((e) => {
        const removedByUser = e.removed.map((f) => realOr(f.uri.fsPath)).filter((r) => !this.removing.has(r));
        // A folder the user removed by hand is not added again automatically.
        if (removedByUser.length && this.tracked().some((t) => removedByUser.includes(t.real))) void this.dismiss(removedByUser);
        void this.syncTracked().then(() => this.emitter.fire());
      }),
    );
    this.schedule();
  }

  dispose() {
    if (this.timer) clearInterval(this.timer);
    this.disposables.forEach((d) => d.dispose());
  }

  // ---------------------------------------------------------------- state

  private tracked(): Tracked[] {
    return trackedIn(this.ctx.workspaceState);
  }

  private async setTracked(list: Tracked[]) {
    await this.ctx.workspaceState.update(TRACKED_KEY, list.slice(-100));
    this.schedule();
  }

  private dismissed(): string[] {
    const v = this.ctx.workspaceState.get<unknown>(DISMISSED_KEY);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  }

  private async dismiss(reals: string[]) {
    await this.ctx.workspaceState.update(DISMISSED_KEY, [...new Set([...this.dismissed(), ...reals])].slice(-200));
  }

  private async undismiss(real: string) {
    const d = this.dismissed();
    if (d.includes(real)) await this.ctx.workspaceState.update(DISMISSED_KEY, d.filter((x) => x !== real));
  }

  /**
   * The real path of each workspace folder ('' for non-file folders). A deleted folder has no real
   * path any more (realOr falls back to the path as written), so a tracked folder is also matched
   * by the path it was added with: otherwise a worktree under a symlinked path (/tmp on macOS)
   * would no longer be recognised once its folder is deleted.
   */
  private folderReals(): string[] {
    const tracked = this.tracked();
    return (vscode.workspace.workspaceFolders ?? []).map((f) => {
      if (f.uri.scheme !== 'file') return '';
      const r = realOr(f.uri.fsPath);
      if (tracked.some((t) => t.real === r)) return r;
      const p = path.resolve(f.uri.fsPath);
      return tracked.find((t) => path.resolve(t.path) === p)?.real ?? r;
    });
  }

  /** Whether a worktree is a folder of this window, and who added it. */
  state(real: string): 'added' | 'user' | undefined {
    const i = this.folderReals().indexOf(real);
    if (i < 0) return undefined;
    return i > 0 && this.tracked().some((t) => t.real === real) ? 'added' : 'user';
  }

  /** state() for many worktrees at once: real path → who added it (folders not in the window are absent). */
  states(): Map<string, 'added' | 'user'> {
    const reals = this.folderReals();
    const tracked = new Set(this.tracked().map((t) => t.real));
    const out = new Map<string, 'added' | 'user'>();
    reals.forEach((r, i) => {
      if (r && !out.has(r)) out.set(r, i > 0 && tracked.has(r) ? 'added' : 'user');
    });
    return out;
  }

  /** A workspace folder Workflow Lens added (the window's own worktree header leaves these out). */
  isAdded(fsPath: string): boolean {
    return addedByLens(this.ctx.workspaceState, fsPath);
  }

  /** Drops tracked folders that are no longer in the window (the user removed them, or another workspace opened). */
  private async syncTracked() {
    const reals = this.folderReals();
    const list = this.tracked();
    const keep = list.filter((t) => reals.indexOf(t.real) > 0);
    if (keep.length !== list.length) await this.setTracked(keep);
  }

  /** After the restart a single-folder window goes through: the folder asked for is in the window now. */
  private async adoptPending() {
    const v = this.ctx.globalState.get<unknown>(PENDING_KEY);
    const pending = Array.isArray(v) ? (v as Pending[]).filter((p) => p && typeof p.real === 'string' && typeof p.at === 'number') : [];
    if (!pending.length) return;
    const now = Date.now();
    const reals = this.folderReals();
    // Only the window that asked: it became an untitled workspace holding its first folder and this one
    // (globalState is shared by every window; a saved workspace the user built never adopts).
    const restarted = vscode.workspace.workspaceFile?.scheme === 'untitled' && reals.length === 2;
    const mine = pending.filter((p) => restarted && now - p.at < PENDING_MS && now >= p.at && reals[1] === p.real && reals[0] === p.from);
    const rest = pending.filter((p) => now - p.at < PENDING_MS && now >= p.at && !mine.includes(p));
    await this.ctx.globalState.update(PENDING_KEY, rest.length ? rest : undefined);
    if (!mine.length) return;
    const list = this.tracked();
    for (const p of mine) if (!list.some((t) => t.real === p.real)) list.push({ real: p.real, path: p.path, name: p.name, auto: p.auto, at: p.at });
    await this.setTracked(list);
    this.emitter.fire();
    if (this.ctx.globalState.get<boolean>(NOTICE_KEY)) return;
    const off = "Don't Show Again";
    const names = mine.map((p) => p.name).join(', ');
    const pick = await vscode.window.showInformationMessage(
      noteText(
        `Workflow Lens: ${names} is now in the Explorer. This window had a single folder, so VS Code turned it into an untitled multi-root workspace and restarted its extensions. To keep this set of folders, save it with File > Save Workspace As…; Hide from Explorer removes the worktree again.`,
      ),
      off,
    );
    if (pick === off) await this.ctx.globalState.update(NOTICE_KEY, true);
  }

  // ---------------------------------------------------------------- show / hide

  /** One folder change at a time: VS Code requires waiting for onDidChangeWorkspaceFolders between them. */
  private serial<T>(f: () => Promise<T>): Promise<T> {
    const p = this.queue.then(f, f);
    this.queue = p.catch(() => undefined);
    return p;
  }

  /** Resolves true when the folders changed, false when nothing happened within `ms`. */
  private foldersChanged(ms = 8000): Promise<boolean> {
    return new Promise((resolve) => {
      const t = setTimeout(() => {
        sub.dispose();
        resolve(false);
      }, ms);
      const sub = vscode.workspace.onDidChangeWorkspaceFolders(() => {
        clearTimeout(t);
        sub.dispose();
        resolve(true);
      });
    });
  }

  /** Drops this window's pending entry for a folder (other windows' entries expire on their own). */
  private async dropPending(real: string, from: string) {
    const v = this.ctx.globalState.get<unknown>(PENDING_KEY);
    if (!Array.isArray(v)) return;
    const rest = (v as Pending[]).filter((p) => p && !(p.real === real && p.from === from));
    if (rest.length !== v.length) await this.ctx.globalState.update(PENDING_KEY, rest.length ? rest : undefined);
  }

  /** Adding a folder to this window turns it into an untitled multi-root workspace (and restarts the extensions). */
  willReload(): boolean {
    return !vscode.workspace.workspaceFile && (vscode.workspace.workspaceFolders?.length ?? 0) <= 1;
  }

  /** Adds a worktree's folder to the window (after the others); reveals it when asked. */
  show(w: IndexedWorktree, opts: { auto?: boolean; reveal?: boolean } = {}): Promise<ShowResult> {
    return this.serial(async () => {
      if (w.bare) {
        void vscode.window.showWarningMessage('Workflow Lens: a bare repository has no files to show.');
        return 'failed';
      }
      if (w.prunable || !isDir(w.path)) {
        void vscode.window.showWarningMessage(noteText(`Workflow Lens: the folder ${w.path} no longer exists (git can prune the worktree).`));
        return 'failed';
      }
      const uri = vscode.Uri.file(w.path);
      if (this.state(w.real)) {
        if (opts.reveal) await this.reveal(uri);
        return 'already';
      }
      const reload = this.willReload();
      const first = vscode.workspace.workspaceFolders?.[0];
      const from = first ? realOr(first.uri.fsPath) : '';
      const entry: Tracked = { real: w.real, path: w.path, name: explorerFolderName(w), auto: opts.auto || undefined, at: Date.now() };
      // Written before the change: the extension may be restarted before updateWorkspaceFolders settles.
      await this.setTracked([...this.tracked().filter((t) => t.real !== w.real), entry]);
      await this.undismiss(w.real);
      if (reload && first) {
        const old = this.ctx.globalState.get<Pending[]>(PENDING_KEY) ?? [];
        await this.ctx.globalState.update(PENDING_KEY, [...(Array.isArray(old) ? old : []).filter((p) => p && p.real !== w.real).slice(-10), { ...entry, from }]);
      }
      const changed = this.foldersChanged();
      // Read again just before the change (no await in between): the folders may have changed meanwhile.
      const ok = vscode.workspace.updateWorkspaceFolders(vscode.workspace.workspaceFolders?.length ?? 0, null, { uri, name: entry.name });
      if (!ok) {
        await this.setTracked(this.tracked().filter((t) => t.real !== w.real));
        if (reload) await this.dropPending(w.real, from);
        void vscode.window.showWarningMessage(noteText(`Workflow Lens: VS Code did not add ${w.path} to the workspace.`));
        return 'failed';
      }
      // Still running after the change: no restart happened, so the pending entry is not needed. When
      // no change was seen yet, the restart may only be slow: the entry is left to expire.
      if ((await changed) && reload) await this.dropPending(w.real, from);
      this.emitter.fire();
      if (opts.reveal) await this.reveal(uri);
      return 'shown';
    });
  }

  /** Removes a worktree folder Workflow Lens added; folders the user added (and the first folder) are left alone. */
  hide(real: string, opts: { quiet?: boolean; reason?: string } = {}): Promise<boolean> {
    return this.serial(async () => {
      const t = this.tracked().find((x) => x.real === real);
      const i = this.folderReals().indexOf(real);
      if (!t) {
        if (!opts.quiet && i >= 0) void vscode.window.showInformationMessage('Workflow Lens: this folder was not added by Workflow Lens, so it stays (remove it with File > Remove Folder from Workspace).');
        return false;
      }
      if (i < 0) {
        await this.setTracked(this.tracked().filter((x) => x.real !== real));
        this.emitter.fire();
        return true;
      }
      if (i === 0) {
        if (!opts.quiet) void vscode.window.showInformationMessage('Workflow Lens: this worktree is the window’s first folder now, so it stays (removing it would restart the extensions).');
        return false;
      }
      this.removing.add(real);
      // Hidden by the user: autoShow does not add it again (a removed worktree needs no such note).
      if (!opts.reason) await this.dismiss([real]);
      // The index again, just before the change (no await in between): the folders may have changed
      // meanwhile, and a stale index would remove another folder.
      const now = this.folderReals().indexOf(real);
      if (now <= 0) {
        this.removing.delete(real);
        this.emitter.fire();
        return false;
      }
      const changed = this.foldersChanged();
      const ok = vscode.workspace.updateWorkspaceFolders(now, 1);
      if (ok) await changed;
      this.removing.delete(real);
      if (ok) await this.setTracked(this.tracked().filter((x) => x.real !== real));
      else if (!opts.reason) await this.undismiss(real);
      this.emitter.fire();
      if (ok && opts.reason) vscode.window.setStatusBarMessage(noteText(`Workflow Lens: removed ${t.name} from the Explorer (${opts.reason}).`, 200), 8000);
      return ok;
    });
  }

  private async reveal(uri: vscode.Uri) {
    try {
      await vscode.commands.executeCommand('revealInExplorer', uri);
    } catch {
      await vscode.commands.executeCommand('workbench.view.explorer');
    }
  }

  // ---------------------------------------------------------------- automatic

  private autoMode(): 'off' | 'claude' {
    return vscode.workspace.getConfiguration('workflowLens').get<string>('worktrees.autoShow', 'off') === 'claude' ? 'claude' : 'off';
  }

  /**
   * workflowLens.worktrees.autoShow: adds the linked worktrees Claude works in now (open sessions,
   * running workflows), unless the user hid them before; at most MAX_AUTO_FOLDERS added
   * automatically at a time. A single-folder window asks first (adding restarts the extensions).
   */
  async autoShow(candidates: IndexedWorktree[]) {
    if (this.autoMode() !== 'claude' || this.autoBusy) return;
    this.autoBusy = true;
    try {
      const dismissed = new Set(this.dismissed());
      for (const w of candidates) {
        if (w.main || w.bare || w.prunable || this.state(w.real) || dismissed.has(w.real) || this.asked.has(w.real)) continue;
        const auto = this.tracked().filter((t) => t.auto).length;
        if (auto >= MAX_AUTO_FOLDERS) return;
        if (this.willReload()) {
          this.asked.add(w.real);
          const yes = 'Show in Explorer';
          const pick = await vscode.window.showInformationMessage(
            noteText(`Workflow Lens: Claude is working in the worktree ${worktreeTitle(w)}. Show it in the Explorer? This window has a single folder, so VS Code turns it into an untitled multi-root workspace and restarts its extensions once.`),
            yes,
            'Not Now',
          );
          if (pick === yes) await this.show(w, { auto: true });
          return;
        }
        await this.show(w, { auto: true });
      }
    } finally {
      this.autoBusy = false;
    }
  }

  /** Removes the folders Workflow Lens added whose worktree is gone (removed, or its folder deleted and pruned). */
  async reconcile() {
    for (const t of this.tracked()) {
      if (isDir(t.path)) continue;
      await this.hide(t.real, { quiet: true, reason: 'the worktree was removed' });
    }
  }

  private schedule() {
    const need = this.tracked().length > 0;
    if (need && !this.timer) this.timer = setInterval(() => void this.reconcile(), RECONCILE_MS);
    else if (!need && this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }
}
