// The worktree explorer, wired together: the worktree index, the Explorer folders, the "Worktree
// changes" view, their commands, workflowLens.worktrees.autoShow, and the dashboard's worktree
// links and requests (untrusted: ids are validated, then re-resolved from a fresh git listing).
import * as vscode from 'vscode';
import type { WorkflowStore } from '../data/store';
import type { LiveSessionView } from '../shared/sessions';
import { parseWorktreeLensMsg, worktreeTitle, type WorktreeLink } from '../shared/worktreeLens';
import { ExplorerFolders } from './explorerFolders';
import { WindowWorktrees } from './windowWorktree';
import { CHANGES_VIEW, WorktreeChangesView, type ChangeNode } from './worktreeChangesView';
import { WorktreeIndex, type IndexedWorktree } from './worktreeIndex';

export interface WorktreeLensDeps {
  store: WorkflowStore;
  /** The open Claude Code sessions (see SessionsHub.liveViews). */
  liveSessions: () => LiveSessionView[];
  /** Keeps the sessions monitor running while the returned disposable lives, calling back when the open sessions change (SessionsHub.keepAlive). */
  watchSessions: (onUpdate: () => void) => vscode.Disposable;
}

const ID_RE = /^[0-9a-f]{16,40}$/;
const MAX_LINKS = 300;
const AUTO_EVERY_MS = 3000;

export class WorktreeLens implements vscode.Disposable {
  static instance?: WorktreeLens;
  readonly index = new WorktreeIndex();
  readonly explorer: ExplorerFolders;
  readonly view: WorktreeChangesView;
  private readonly emitter = new vscode.EventEmitter<void>();
  /** The links the dashboard shows changed (the listing, or what is in the Explorer). */
  readonly onDidChange = this.emitter.event;
  private readonly disposables: vscode.Disposable[] = [this.emitter];
  private sessionsWatch?: vscode.Disposable;
  private viewVisible = false;
  private autoAt = 0;
  private autoTimer?: NodeJS.Timeout;

  constructor(
    private readonly ctx: vscode.ExtensionContext,
    private readonly deps: WorktreeLensDeps,
  ) {
    WorktreeLens.instance = this;
    this.explorer = new ExplorerFolders(ctx);
    this.view = new WorktreeChangesView(ctx, this.index, this.explorer, {
      activity: () => this.activity(),
      onVisible: (v) => {
        this.viewVisible = v;
        this.syncSessionsWatch();
      },
    });
    const onStore = () => this.autoTick();
    deps.store.on('change', onStore);
    this.disposables.push(
      this.index,
      this.explorer,
      this.view,
      { dispose: () => deps.store.off('change', onStore) },
      this.index.onDidChange(() => {
        this.emitter.fire();
        this.autoTick();
      }),
      this.explorer.onDidChange(() => {
        // The window's own worktree header leaves out the folders Workflow Lens added (adopted after a restart too).
        WindowWorktrees.instance?.schedule();
        this.emitter.fire();
      }),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('workflowLens.worktrees.autoShow')) {
          this.syncSessionsWatch();
          this.autoTick();
        }
      }),
    );
    this.syncSessionsWatch();
    this.registerCommands();
  }

  dispose() {
    if (this.autoTimer) clearTimeout(this.autoTimer);
    this.sessionsWatch?.dispose();
    this.disposables.forEach((d) => d.dispose());
    if (WorktreeLens.instance === this) WorktreeLens.instance = undefined;
  }

  private autoOn(): boolean {
    return vscode.workspace.getConfiguration('workflowLens').get<string>('worktrees.autoShow', 'off') === 'claude';
  }

  /** The sessions monitor runs while the view shows (its default choice) or autoShow is on. */
  private syncSessionsWatch() {
    const need = this.viewVisible || this.autoOn();
    if (need && !this.sessionsWatch) this.sessionsWatch = this.deps.watchSessions(() => this.autoTick());
    else if (!need && this.sessionsWatch) {
      this.sessionsWatch.dispose();
      this.sessionsWatch = undefined;
    }
  }

  /** Where Claude works now: each open session's folder (its worktree's), and each running workflow's worktrees. */
  private activity(): Array<{ dir?: string; worktreeId?: string; at: number }> {
    const out: Array<{ dir?: string; worktreeId?: string; at: number }> = [];
    for (const s of this.deps.liveSessions()) {
      if (!s.live) continue;
      const dir = s.worktree?.path ?? s.cwd;
      if (dir) out.push({ dir, at: s.lastActivity ?? s.stateSince ?? s.startedAt ?? 0 });
    }
    const list = this.index.current();
    for (const r of this.deps.store.getSnapshot().runs) {
      if (r.status !== 'running' && r.status !== 'stalled') continue;
      for (const w of list) if (w.runId === r.runId) out.push({ worktreeId: w.id, at: r.lastActivity ?? r.startedAt ?? 0 });
    }
    return out;
  }

  /** workflowLens.worktrees.autoShow: the linked worktrees Claude works in now go to the Explorer (throttled). */
  private autoTick() {
    if (!this.autoOn() || this.autoTimer) return;
    const wait = Math.max(0, AUTO_EVERY_MS - (Date.now() - this.autoAt));
    this.autoTimer = setTimeout(() => {
      this.autoTimer = undefined;
      this.autoAt = Date.now();
      const list = this.index.current();
      const ids = new Set(this.view.activityIds(list).map((a) => a.id));
      const candidates = list.filter((w) => ids.has(w.id) && !w.main);
      if (candidates.length) void this.explorer.autoShow(candidates);
    }, wait);
  }

  // ---------------------------------------------------------------- the dashboard

  /** The worktrees the dashboard links to (Changes, Show / Hide in Explorer), with what is in the Explorer. */
  links(): WorktreeLink[] {
    const states = this.explorer.states();
    return this.index
      .current()
      .filter((w) => !w.bare)
      .slice(0, MAX_LINKS)
      .map((w) => ({
        id: w.id,
        repo: w.repo,
        path: w.path,
        name: w.name,
        ...(w.branch ? { branch: w.branch } : w.head ? { head: w.head.slice(0, 12) } : {}),
        main: w.main,
        ...(w.runId ? { runId: w.runId } : {}),
        ...(w.prunable ? { prunable: true } : {}),
        ...(states.get(w.real) ? { explorer: states.get(w.real) } : {}),
      }));
  }

  /** A dashboard request: the id must name a worktree of a fresh listing. */
  async onMessage(raw: unknown) {
    const m = parseWorktreeLensMsg(raw);
    if (!m) return;
    if (m.action === 'changes') return this.view.focus(m.id);
    const w = await this.index.resolve(m.id);
    if (!w) {
      void vscode.window.showWarningMessage('Workflow Lens: that worktree is no longer listed by git.');
      return;
    }
    if (m.action === 'show') await this.explorer.show(w, { reveal: true });
    else await this.explorer.hide(w.real);
  }

  // ---------------------------------------------------------------- commands

  private async pickWorktree(title: string, filter: (w: IndexedWorktree) => boolean, empty: string): Promise<IndexedWorktree | undefined> {
    const list = (await this.index.refresh(true)).filter((w) => !w.bare && filter(w));
    if (!list.length) {
      void vscode.window.showInformationMessage(`Workflow Lens: ${empty}`);
      return undefined;
    }
    const pick = await vscode.window.showQuickPick(
      list.map((w) => ({ label: `$(${w.main ? 'repo' : 'worktree'}) ${worktreeTitle(w)}`, description: w.prunable ? 'folder missing' : undefined, detail: w.path, w })),
      { title, matchOnDetail: true },
    );
    return pick?.w;
  }

  private registerCommands() {
    const v = this.view;
    const node = (a: unknown) => (a && typeof a === 'object' && 'kind' in a ? (a as ChangeNode) : undefined);
    const byId = (id: unknown) => (typeof id === 'string' && ID_RE.test(id) ? id : undefined);
    this.disposables.push(
      vscode.commands.registerCommand('workflowLens.pickChangesWorktree', () => v.pick()),
      vscode.commands.registerCommand('workflowLens.refreshWorktreeChanges', () => v.refresh()),
      vscode.commands.registerCommand('workflowLens.changesViewAsTree', () => v.setFlat(false)),
      vscode.commands.registerCommand('workflowLens.changesViewAsList', () => v.setFlat(true)),
      vscode.commands.registerCommand('workflowLens.openWorktreeChange', (a: unknown) => v.openChanges(node(a))),
      vscode.commands.registerCommand('workflowLens.openWorktreeFile', (a: unknown) => v.openFile(node(a))),
      vscode.commands.registerCommand('workflowLens.revealWorktreeFile', (a: unknown) => v.reveal(node(a))),
      vscode.commands.registerCommand('workflowLens.copyWorktreeFilePath', (a: unknown) => v.copyPath(node(a))),
      vscode.commands.registerCommand('workflowLens.showChangesWorktreeInExplorer', async () => {
        const w = v.worktree && (await this.index.resolve(v.worktree.id));
        if (w) await this.explorer.show(w, { reveal: true });
      }),
      vscode.commands.registerCommand('workflowLens.hideChangesWorktreeFromExplorer', async () => {
        if (v.worktree) await this.explorer.hide(v.worktree.real);
      }),
      vscode.commands.registerCommand('workflowLens.showWorktreeChanges', async (id?: unknown) => {
        const known = byId(id);
        if (known) return v.focus(known);
        await vscode.commands.executeCommand(`${CHANGES_VIEW}.focus`);
        await v.pick();
      }),
      vscode.commands.registerCommand('workflowLens.showWorktreeInExplorer', async (id?: unknown) => {
        const known = byId(id);
        const w = known ? await this.index.resolve(known) : await this.pickWorktree('Show a worktree in the Explorer', (x) => !x.prunable && !this.explorer.state(x.real), 'every worktree of the workspace’s repositories is in the Explorer already.');
        if (w) await this.explorer.show(w, { reveal: true });
      }),
      vscode.commands.registerCommand('workflowLens.hideWorktreeFromExplorer', async (id?: unknown) => {
        const known = byId(id);
        const w = known ? await this.index.resolve(known) : await this.pickWorktree('Hide a worktree from the Explorer', (x) => this.explorer.state(x.real) === 'added', 'no worktree folder added by Workflow Lens is in the Explorer.');
        if (w) await this.explorer.hide(w.real);
      }),
    );
  }
}
