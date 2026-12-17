// The worktrees of this window's repositories, cheaply: one `git rev-parse` per workspace folder
// and one `git worktree list --porcelain` per repository (the Code section's own parsing, see
// src/data/gitOps.ts), cached for a few seconds. The Explorer folders, the "Worktree changes" view
// and the dashboard's worktree links all resolve worktrees here: a path is only ever one git listed.
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { claudeWorktreeName, worktreeRunId } from '../shared/code';
import { cleanName } from '../shared/worktreeLens';
import { defaultBranchOf, listWorktrees, repoOf, shortBranch, worktreeId, type RepoInfo } from '../data/gitOps';
import { worktreeContaining } from '../data/worktreeUse';

export interface IndexedWorktree {
  /** The Worktrees tab's id (hash of the repository and the path). */
  id: string;
  /** The main worktree's folder and the shared .git folder. */
  repo: string;
  commonDir: string;
  /** As git lists it, and its real path (the same when the folder is gone). */
  path: string;
  real: string;
  name: string;
  branch?: string;
  head?: string;
  main: boolean;
  bare?: boolean;
  detached?: boolean;
  prunable?: boolean;
  runId?: string;
}

/** How old a listing the view and the commands accept; the dashboard's links accept an older one (LINKS_TTL_MS). */
const TTL_MS = 8000;
const LINKS_TTL_MS = 20_000;
const MAX_WORKTREES = 500;

export const realOr = (p: string) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};

export class WorktreeIndex implements vscode.Disposable {
  private list: IndexedWorktree[] = [];
  private at = 0;
  private loading?: Promise<IndexedWorktree[]>;
  private json = '';
  private readonly defaults = new Map<string, { at: number; branch?: string }>();
  /** The workspace folders' repositories (until the folders change). */
  private repos?: RepoInfo[];
  /** Bumped when the workspace folders change: a listing started before is out of date. */
  private gen = 0;
  private loadingGen = 0;
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChange = this.emitter.event;
  private readonly disposables: vscode.Disposable[] = [this.emitter];

  constructor() {
    this.disposables.push(
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        this.at = 0;
        this.repos = undefined;
        this.gen++;
        void this.refresh(true);
      }),
    );
  }

  dispose() {
    this.disposables.forEach((d) => d.dispose());
  }

  /** The worktrees last listed; starts a new listing in the background when it is older than `maxAge`. */
  current(maxAge = LINKS_TTL_MS): IndexedWorktree[] {
    const t = Date.now();
    if (t - this.at > maxAge || t < this.at) void this.refresh(true);
    return this.list;
  }

  /** Whether the list has been read at least once. */
  get loaded(): boolean {
    return this.at > 0;
  }

  /** Lists the worktrees again (now when forced, else unless the last listing is recent); one listing at a time. */
  refresh(force = false): Promise<IndexedWorktree[]> {
    // A listing that started before the folders changed: forced callers get a fresh one after it.
    if (this.loading) return force && this.loadingGen !== this.gen ? this.loading.then(() => this.refresh(true)) : this.loading;
    const t = Date.now();
    if (!force && this.at && t - this.at <= TTL_MS && t >= this.at) return Promise.resolve(this.list);
    this.loadingGen = this.gen;
    this.loading = this.read()
      .then((list) => {
        this.list = list;
        this.at = Date.now();
        const json = JSON.stringify(list);
        if (json !== this.json) {
          this.json = json;
          this.emitter.fire();
        }
        return list;
      })
      .finally(() => {
        this.loading = undefined;
      });
    return this.loading;
  }

  /** A worktree by id from a fresh listing (ids from the webview or a stale tree item are never trusted as they are). */
  async resolve(id: string): Promise<IndexedWorktree | undefined> {
    const list = await this.refresh(true);
    return list.find((w) => w.id === id);
  }

  /** The deepest listed worktree holding a folder. */
  containing(dir: string, list = this.list): IndexedWorktree | undefined {
    return worktreeContaining(list, dir);
  }

  /** The repository's default branch (cached for a minute). */
  async defaultBranch(w: IndexedWorktree): Promise<string | undefined> {
    const c = this.defaults.get(w.repo);
    const t = Date.now();
    if (c && t - c.at < 60_000 && t >= c.at) return c.branch;
    const main = this.list.find((x) => x.repo === w.repo && x.main);
    const branch = await defaultBranchOf(w.repo, main?.branch);
    this.defaults.set(w.repo, { at: Date.now(), branch });
    return branch;
  }

  /** The repositories of the workspace folders, once per set of folders (one per shared .git folder). */
  private async repositories(): Promise<RepoInfo[]> {
    if (this.repos) return this.repos;
    const gen = this.gen;
    const folders = (vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === 'file').map((f) => f.uri.fsPath);
    const seen = new Set<string>();
    const repos: RepoInfo[] = [];
    for (const folder of folders) {
      const info: RepoInfo | { error: string } = await repoOf(folder);
      if ('error' in info) continue;
      const key = realOr(info.commonDir);
      if (seen.has(key)) continue;
      seen.add(key);
      repos.push(info);
    }
    if (gen === this.gen) this.repos = repos;
    return repos;
  }

  private async read(): Promise<IndexedWorktree[]> {
    const out: IndexedWorktree[] = [];
    for (const info of await this.repositories()) {
      const list = await listWorktrees(info.root);
      if ('error' in list) continue;
      list.forEach((w, i) => {
        if (out.length >= MAX_WORKTREES) return;
        const name = claudeWorktreeName(w.path);
        const gone = !!w.prunable || !fs.existsSync(w.path);
        out.push({
          id: worktreeId(info.root, w.path),
          repo: info.root,
          commonDir: info.commonDir,
          path: w.path,
          real: gone ? path.resolve(w.path) : realOr(w.path),
          name: cleanName(path.basename(w.path)) || w.path,
          branch: shortBranch(w.branch),
          head: w.head,
          main: i === 0,
          bare: w.bare,
          detached: w.detached,
          prunable: gone || undefined,
          runId: worktreeRunId(name),
        });
      });
    }
    return out;
  }
}
