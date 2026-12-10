// What the subagent definitions and the skills models share: files rescanned (debounced) when
// they change, merged with the latest session's listing, usage cached per store snapshot, and
// names deleted from here kept out of a stale listing.
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { DefinitionScope } from '../data/definitions';
import { projectSlug, type StoreSnapshot, type WorkflowStore } from '../data/store';

export interface ModelScope extends DefinitionScope {
  /** Project slug whose latest session's listing is merged in. */
  project?: string;
}

/** A folder (or workspace folder) and a glob under it to watch. */
export type WatchSpec = [base: string | vscode.WorkspaceFolder, glob: string];

export interface SourceSpec<T, U, L extends { version: number }> {
  /** Reads every file of every source (no listing). */
  read(scope: ModelScope): T[];
  /** The latest session's listing for the project. */
  listing(store: WorkflowStore, project?: string): { sessionId: string; listing: L } | undefined;
  /** Files plus the listing, with precedence applied. `hideListed`: names deleted from here. */
  merge(files: T[], listing: L | undefined, hideListed: ReadonlySet<string> | undefined): T[];
  usage(snap: StoreSnapshot, items: T[]): U;
  /**
   * What to watch. Asked again after every scan: a folder base that did not exist before is
   * watched once it appears (folder bases that do not exist are skipped).
   */
  watches(scope: ModelScope): WatchSpec[];
}

const RESCAN_DELAY_MS = 250;

export class SourceModel<T, U, L extends { version: number }> implements vscode.Disposable {
  private files: T[] = [];
  private items: T[] = [];
  private key = '';
  private listingKey = '';
  private watchers = new Map<string, vscode.Disposable>();
  private timer?: NodeJS.Timeout;
  private usageCache?: { snap: unknown; items: T[]; usage: U };
  /**
   * Names deleted from here, hidden from the listing-only entries while the latest listing
   * comes from the same session (it loaded them before the delete and still names them).
   */
  private deleted?: { sessionId: string; names: Set<string> };
  private readonly emitter = new vscode.EventEmitter<void>();
  /** Fires when the items (not their usage) change. */
  readonly onDidChange = this.emitter.event;

  constructor(
    protected readonly store: WorkflowStore,
    private readonly scopeOf: () => ModelScope,
    private readonly spec: SourceSpec<T, U, L>,
  ) {
    store.on('change', this.onStore);
    this.scan();
  }

  dispose() {
    this.store.off('change', this.onStore);
    if (this.timer) clearTimeout(this.timer);
    this.watchers.forEach((w) => w.dispose());
    this.watchers.clear();
    this.emitter.dispose();
  }

  get scope(): ModelScope {
    return this.scopeOf();
  }

  /** After a settings change (the Claude config dir may have moved). */
  reconfigure() {
    this.watchers.forEach((w) => w.dispose());
    this.watchers.clear();
    this.scan();
  }

  /** Re-reads every file (cheap: a few dozen small files). */
  scan() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    const scope = this.scope;
    this.files = this.spec.read(scope);
    this.watch(scope);
    this.merge();
  }

  /** Current items, without usage. */
  list(): T[] {
    return this.items;
  }

  /** Usage in the tracked sessions (cached per store snapshot). */
  usage(): U {
    const snap = this.store.getSnapshot();
    if (this.usageCache?.snap !== snap || this.usageCache.items !== this.items) this.usageCache = { snap, items: this.items, usage: this.spec.usage(snap, this.items) };
    return this.usageCache.usage;
  }

  /** After an item was deleted from here: keep the stale listing from bringing it back. */
  forgetListed(name: string) {
    const l = this.spec.listing(this.store, this.scope.project);
    if (!l) return;
    if (this.deleted?.sessionId !== l.sessionId) this.deleted = { sessionId: l.sessionId, names: new Set() };
    this.deleted.names.add(name);
    this.merge();
  }

  private merge() {
    const l = this.spec.listing(this.store, this.scope.project);
    this.listingKey = l ? `${l.sessionId}:${l.listing.version}` : '';
    if (this.deleted && this.deleted.sessionId !== l?.sessionId) this.deleted = undefined; // a newer session: its listing is current
    const items = this.spec.merge(this.files, l?.listing, this.deleted?.names);
    const key = JSON.stringify(items);
    if (key === this.key) return;
    this.key = key;
    this.items = items;
    this.emitter.fire();
  }

  private onStore = () => {
    const l = this.spec.listing(this.store, this.scope.project);
    if ((l ? `${l.sessionId}:${l.listing.version}` : '') !== this.listingKey) this.merge();
  };

  private schedule = () => {
    if (this.timer) return;
    this.timer = setTimeout(() => this.scan(), RESCAN_DELAY_MS);
  };

  private watch(scope: ModelScope) {
    for (const [base, glob] of this.spec.watches(scope)) {
      const dir = typeof base === 'string' ? base : base.uri.fsPath;
      const key = `${dir}\0${glob}`;
      if (this.watchers.has(key) || (typeof base === 'string' && !fs.existsSync(base))) continue;
      const w = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(typeof base === 'string' ? vscode.Uri.file(base) : base, glob));
      w.onDidCreate(this.schedule);
      w.onDidChange(this.schedule);
      w.onDidDelete(this.schedule);
      this.watchers.set(key, w);
    }
  }
}

/** The workspace folder of a scope's workspace root, for watchers that should follow it. */
export const workspaceFolderOf = (scope: ModelScope) => (scope.workspaceRoot ? vscode.workspace.workspaceFolders?.find((f) => f.uri.fsPath === scope.workspaceRoot) : undefined);

/** A folder's real location when it is (or sits under) a symbolic link, else undefined. */
export function realDirIfLinked(dir: string | undefined): string | undefined {
  if (!dir) return undefined;
  try {
    const real = fs.realpathSync(dir);
    return real !== path.resolve(dir) ? real : undefined;
  } catch {
    return undefined;
  }
}

/** The scope of the definitions and skills for the current workspace and settings. */
export function modelScope(workspaceRoot: string | undefined, configDir: string): ModelScope {
  return { workspaceRoot, configDir, project: workspaceRoot ? projectSlug(workspaceRoot) : undefined };
}
