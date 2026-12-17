// Whether this window's workspace folders are linked git worktrees (not the main checkout), for the
// dashboard's sidebar header and the status bar tooltip: one `git rev-parse` per folder, again when
// the folders change or a worktree's HEAD moves (another branch checked out).
import * as vscode from 'vscode';
import { windowWorktreeOf, type WindowWorktree } from '../data/worktreeUse';
import type { WindowWorktreeView } from '../shared/windowWorktree';

export class WindowWorktrees implements vscode.Disposable {
  static instance?: WindowWorktrees;
  private list: WindowWorktree[] = [];
  private json = '[]';
  private seq = 0;
  private timer?: NodeJS.Timeout;
  private watchers: vscode.Disposable[] = [];
  private watchedDirs = '';
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChange = this.emitter.event;
  private readonly disposables: vscode.Disposable[] = [this.emitter];

  /** `exclude`: folders to leave out (the worktrees Workflow Lens added to the Explorer: this window is not "in" them). */
  constructor(private readonly exclude: (folder: string) => boolean = () => false) {
    WindowWorktrees.instance = this;
    this.disposables.push(vscode.workspace.onDidChangeWorkspaceFolders(() => this.schedule()));
    void this.refresh();
  }

  /** The linked worktrees open in this window (none when every folder is a main checkout). */
  views(): WindowWorktreeView[] {
    return this.list.map(({ folder, path, name, branch, head }) => ({ folder, path, name, ...(branch ? { branch } : {}), ...(head ? { head } : {}) }));
  }

  /** Reads the folders again shortly (also when the set of folders Workflow Lens added changes). */
  schedule() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.refresh(), 300);
  }

  private async refresh() {
    this.timer = undefined;
    const seq = ++this.seq;
    const folders = (vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === 'file' && !this.exclude(f.uri.fsPath)).map((f) => f.uri.fsPath);
    const found = (await Promise.all(folders.map((f) => windowWorktreeOf(f)))).filter((w): w is WindowWorktree => !!w);
    if (seq !== this.seq) return;
    // The HEAD watchers change only with the set of worktrees (a commit rewrites HEAD when detached).
    const dirs = found.map((w) => w.gitDir).join('\0');
    if (dirs !== this.watchedDirs) this.watch(found, dirs);
    this.list = found;
    const json = JSON.stringify(this.views());
    if (json === this.json) return;
    this.json = json;
    this.emitter.fire();
  }

  private watch(found: WindowWorktree[], dirs: string) {
    this.watchedDirs = dirs;
    this.watchers.forEach((d) => d.dispose());
    this.watchers = found.map((w) => {
      const fw = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(w.gitDir), 'HEAD'));
      fw.onDidChange(() => this.schedule());
      fw.onDidCreate(() => this.schedule());
      fw.onDidDelete(() => this.schedule());
      return fw;
    });
  }

  dispose() {
    if (this.timer) clearTimeout(this.timer);
    this.watchers.forEach((d) => d.dispose());
    this.disposables.forEach((d) => d.dispose());
    if (WindowWorktrees.instance === this) WindowWorktrees.instance = undefined;
  }
}
