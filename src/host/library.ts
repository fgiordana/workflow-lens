// The Library (Workflows section): saved workflows of the workspace folders and of the user, and
// the run scripts Claude Code keeps in the session folders, grouped by file name, with their
// runs and the args each run used. Scanned only while the Library is shown (and again when a
// saved workflow changes or the runs change, at most every few seconds). Actions name scripts by
// an opaque id that is resolved again here, in the latest scan, and checked on disk:
//   Run with args…  a saved workflow: asks for args (validated JSON, size-capped), confirms, and
//                   asks an open Claude session of the folder's project to run it (hook bridge);
//                   a run script: restarts that run with the args given.
//   Run again       restarts a run with the args it was launched with (Restart).
//   Open, Diff      opens a script, or two in VS Code's diff editor.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { RunView } from '../shared/protocol';
import { emptyTokens } from '../shared/protocol';
import { emptyCost } from '../shared/pricing';
import { argsPreview, type LibraryAction, type LibraryScript, type LibraryView } from '../shared/library';
import { buildLibrary, listSavedWorkflows, listSessionScripts, MetaCache, type FoundScript } from '../data/library';
import type { WorkflowStore } from '../data/store';
import { SAVED_WORKFLOW_FILE_RE, parseRunScriptName, projectSlug, projectWorkflowsDir, scriptsDirOf, sessionDirOf, userWorkflowsDir } from '../../bridge/claude-layout.mjs';
import { MAX_ARGS_BYTES, safeName, safePath } from '../../bridge/lib.mjs';
import { normalizeArgs, pathPresent, type SavedTarget } from './bridge';
import { plainNotice } from '../shared/remote';
import type { ControlClient } from './control';
import { PauseController } from './pause';

const RESCAN_MS = 5000;
/** The args input box takes at most this much text (the args must also fit an args file: normalizeArgs). */
const MAX_INPUT_ARGS = 16 * 1024;

const fileFolders = () => (vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === 'file');
const tilde = (p: string) => {
  const home = os.homedir();
  return p === home || p.startsWith(home + path.sep) ? `~${p.slice(home.length)}` : p;
};
const isInside = (dir: string, p: string) => {
  const rel = path.relative(dir, p);
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
};

export class LibraryModel implements vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChange = this.emitter.event;
  private readonly metas = new MetaCache();
  private visible = false;
  private current?: {
    view: LibraryView;
    scripts: Map<string, FoundScript & { name: string; metaName?: string }>;
    /** Per workspace folder: the names its saved workflows go by (file names and meta names). */
    projectNames: Map<string, Set<string>>;
  };
  private lastScan = 0;
  private timer?: NodeJS.Timeout;
  private watchers: vscode.Disposable[] = [];
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly store: WorkflowStore,
    private readonly configDir: () => string,
    private readonly projectsDir: () => string,
  ) {
    const onRuns = () => this.visible && this.schedule(RESCAN_MS);
    store.on('change', onRuns);
    this.disposables.push(
      { dispose: () => store.off('change', onRuns) },
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        this.rewatch();
        if (this.visible) this.schedule(0);
      }),
    );
  }

  dispose() {
    if (this.timer) clearTimeout(this.timer);
    for (const d of [...this.watchers, ...this.disposables]) d.dispose();
    this.emitter.dispose();
  }

  /** The Library is shown (scan now and keep it current) or hidden (stop). */
  setVisible(on: boolean) {
    if (on === this.visible) return;
    this.visible = on;
    if (on) {
      this.rewatch();
      this.rescan();
    } else {
      for (const w of this.watchers) w.dispose();
      this.watchers = [];
      if (this.timer) clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  view(): LibraryView | undefined {
    return this.current?.view;
  }

  private schedule(delay: number) {
    if (this.timer) return;
    const wait = Math.max(0, this.lastScan + delay - Date.now());
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (this.visible) this.rescan();
    }, wait);
  }

  /** Saved workflow folders (non-recursive): any change rescans. */
  private rewatch() {
    for (const w of this.watchers) w.dispose();
    this.watchers = [];
    if (!this.visible) return;
    const watch = (base: vscode.WorkspaceFolder | string, glob: string) => {
      const w = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(typeof base === 'string' ? vscode.Uri.file(base) : base, glob));
      const on = () => this.schedule(300);
      w.onDidCreate(on);
      w.onDidChange(on);
      w.onDidDelete(on);
      this.watchers.push(w);
    };
    for (const f of fileFolders()) watch(f, '.claude/workflows/*.js');
    watch(userWorkflowsDir(this.configDir()), '*.js');
  }

  /** Scans the folders again and tells the dashboard when the view changed. */
  rescan(): LibraryView {
    this.lastScan = Date.now();
    const folders = fileFolders().map((f) => f.uri.fsPath);
    const configDir = this.configDir();
    const found: FoundScript[] = [];
    let truncated = false;
    const add = (r: { scripts: FoundScript[]; truncated: boolean }) => {
      found.push(...r.scripts);
      truncated ||= r.truncated;
    };
    for (const root of folders) add(listSavedWorkflows(projectWorkflowsDir(root), 'project'));
    add(listSavedWorkflows(userWorkflowsDir(configDir), 'user'));
    // Run scripts of the workspace's projects, and of the projects of the runs shown.
    const runs = this.store.getRuns();
    const projects = new Set([...folders.map((f) => projectSlug(f)), ...runs.map((r) => r.project)]);
    for (const project of projects) add(listSessionScripts(path.join(this.projectsDir(), project), project));
    this.metas.retain(found.map((s) => s.path));
    // Whether Claude Code finds a workflow by its file name or its meta name, a project workflow
    // that goes by a user workflow's name may run instead of it.
    const projectNames = new Map<string, Set<string>>();
    for (const root of folders) {
      const dir = projectWorkflowsDir(root);
      const set = new Set<string>();
      for (const s of found) {
        if (s.source !== 'project' || path.dirname(s.path) !== dir) continue;
        set.add(s.stem);
        const m = (this.metas.get(s).name ?? '').trim();
        if (m) set.add(m);
      }
      projectNames.set(root, set);
    }
    const names = new Map<string, FoundScript & { name: string; metaName?: string }>();
    const groups = buildLibrary({
      scripts: found,
      runs,
      meta: (s) => this.metas.get(s),
      argsOf: (id) => this.store.getRunArgs(id),
      display: (p) => this.display(p, folders),
      blocked: (s, metaName) => this.blocked(s, metaName, folders, projectNames),
    });
    const byPath = new Map(found.map((f) => [f.path, f] as const));
    for (const g of groups) for (const s of g.scripts) names.set(s.id, { ...byPath.get(s.path)!, name: s.name, ...(s.metaName ? { metaName: s.metaName } : {}) });
    const view: LibraryView = {
      groups,
      ...(truncated ? { truncated: true } : {}),
      folders: [...folders.map((f) => this.display(projectWorkflowsDir(f), folders)), tilde(userWorkflowsDir(configDir))],
    };
    const changed = JSON.stringify(view) !== JSON.stringify(this.current?.view);
    this.current = { view, scripts: names, projectNames };
    if (changed) this.emitter.fire();
    return view;
  }

  private display(p: string, folders: string[]): string {
    const root = folders.find((f) => p === f || isInside(f, p));
    return root ? (folders.length > 1 ? `${path.basename(root)}/` : '') + path.relative(root, p) : tilde(p);
  }

  /**
   * User workflows run by name: their file name and meta name (when set) must be the same, and no
   * project workflow may go by it (as a file, even a symlink, or as a meta name) in every folder.
   */
  private blocked(s: FoundScript, metaName: string | undefined, folders: string[], projectNames: Map<string, Set<string>>): string | undefined {
    if (!safePath(s.path)) return 'its path has characters that cannot be passed to Claude';
    if (s.source === 'user') {
      if (safeName(s.stem) !== s.stem || (metaName !== undefined && metaName !== s.stem)) return 'Claude Code runs user workflows by name: the file name and the meta name must be the same, and use only letters, digits, _ . -';
      const shadowed = (f: string) => pathPresent(path.join(projectWorkflowsDir(f), `${s.stem}.js`)) || !!projectNames.get(f)?.has(s.stem);
      if (folders.length && folders.every(shadowed)) return `the project has a workflow of the same name, which would run instead`;
    }
    return undefined;
  }

  /** The folder a script must sit in, from the current settings and workspace (never from the webview). */
  private expectedDir(s: FoundScript): string | undefined {
    if (s.source === 'user') return userWorkflowsDir(this.configDir());
    if (s.source === 'project') return fileFolders().map((f) => projectWorkflowsDir(f.uri.fsPath)).find((d) => d === path.dirname(s.path));
    return s.project && s.sessionId ? scriptsDirOf(sessionDirOf(path.join(this.projectsDir(), s.project), s.sessionId)) : undefined;
  }

  /**
   * A script of the latest scan by id, checked again: directly in the folder its kind lives in
   * (as the settings and workspace say now), named like one, and still a regular file there (not a
   * symlink, so its real path is in that folder). Undefined otherwise.
   */
  resolve(id: string): (FoundScript & { name: string; metaName?: string }) | undefined {
    const s = this.current?.scripts.get(id);
    if (!s) return undefined;
    const dir = this.expectedDir(s);
    const base = path.basename(s.path);
    if (!dir || path.dirname(s.path) !== dir) return undefined;
    if (s.source === 'session' ? parseRunScriptName(base)?.runId !== s.runId : !SAVED_WORKFLOW_FILE_RE.test(base)) return undefined;
    try {
      if (!fs.lstatSync(s.path).isFile()) return undefined;
    } catch {
      return undefined;
    }
    return s;
  }

  /** Why a resolved script cannot be run from here (the Library's own rules; the bridge checks again), or undefined. */
  blockedReason(s: FoundScript & { name: string; metaName?: string }): string | undefined {
    // metaName is only set when it differs from the file name (the only case the rule cares about).
    return this.blocked(s, s.metaName, fileFolders().map((f) => f.uri.fsPath), this.current?.projectNames ?? new Map());
  }

  /** The newest known args of a group's runs (for the input box). */
  latestArgs(name: string): string | undefined {
    const g = this.current?.view.groups.find((x) => x.name === name);
    for (const r of g?.runs ?? []) {
      const a = r.tracked ? this.store.getRunArgs(r.runId) : undefined;
      if (a?.json !== undefined) return a.json;
    }
    return undefined;
  }
}

// ---------------------------------------------------------------- runs of scripts

/** A run for Restart when only its script is known (not tracked by the dashboard). */
export function runOfScript(s: Pick<FoundScript, 'path' | 'runId' | 'sessionId' | 'project'> & { name: string }): RunView {
  return {
    runId: s.runId!,
    name: s.name,
    project: s.project!,
    sessionId: s.sessionId!,
    scriptPath: s.path,
    runDir: '',
    status: 'unknown',
    launches: 1,
    phases: [],
    agents: [],
    logs: [],
    totals: { tokens: emptyTokens(), cost: emptyCost(), toolCalls: 0, agentsDone: 0, agentsTotal: 0 },
  };
}

/** What Restart passes as args, for the confirmation: the args JSON, or undefined, and a sentence. */
export function restartArgs(store: WorkflowStore, run: RunView): { args?: string; note: string; tooLarge?: boolean } {
  const a = store.getRunArgs(run.runId);
  if (!a) return { note: 'Its args are not known (its launch is not in the tracked part of the session transcript), so it is launched without args.' };
  if (a.tooLarge) return { note: `Its args were larger than ${MAX_ARGS_BYTES / 1024} KB and cannot be passed again: it would be launched without args.`, tooLarge: true };
  if (a.json === undefined) return { note: 'It was launched without args.' };
  try {
    normalizeArgs(a.json);
  } catch (e) {
    return { note: plainNotice(`Its args cannot be passed again (${e instanceof Error ? e.message : String(e)}): it would be launched without args.`), tooLarge: true };
  }
  return { args: a.json, note: plainNotice(`It is launched with the args of its launch: ${argsPreview(a.json, 300)!.text}`) };
}

/** Asks for args JSON (empty: none). Undefined when cancelled; '' for no args. */
async function askArgs(title: string, value: string | undefined): Promise<string | undefined> {
  const prefill = value !== undefined && value.length <= MAX_INPUT_ARGS ? value : '';
  const text = await vscode.window.showInputBox({
    title,
    prompt: 'The workflow\'s args, as JSON (for example {"topic": "auth"}). Leave empty to pass no args.',
    value: prefill,
    ignoreFocusOut: true,
    validateInput: (t) => {
      if (!t.trim()) return undefined;
      if (t.length > MAX_INPUT_ARGS) return `At most ${MAX_INPUT_ARGS / 1024} KB here.`;
      try {
        normalizeArgs(t);
        return undefined;
      } catch (e) {
        return e instanceof Error ? e.message.replace(/^the args/, 'The args') : String(e);
      }
    },
  });
  if (text === undefined) return undefined;
  return text.trim() ? normalizeArgs(text) : '';
}

// ---------------------------------------------------------------- commands

/** The Restart dialogs say when the run has saved progress from a Pause (Restart does not use it). */
const restartNote = (runId: string) => {
  const note = PauseController.instance?.restartNote(runId);
  return note ? `\n\n${note}` : '';
};

export function registerLibraryCommands(ctx: vscode.ExtensionContext, lib: LibraryModel, store: WorkflowStore, control: ControlClient) {
  /** Run with args…: a saved workflow, or a run script (Restart of that run with these args). */
  const runScript = async (s: FoundScript & { name: string }) => {
    const blocked = s.source === 'session' ? undefined : lib.blockedReason(s);
    if (blocked) return void vscode.window.showWarningMessage(plainNotice(`Workflow Lens: "${s.name}" cannot be run from here: ${blocked}.`));
    // A run's own args for its script; for a saved workflow, the newest known args of its runs.
    const prefill = s.source === 'session' ? store.getRunArgs(s.runId!)?.json : lib.latestArgs(s.name);
    const args = await askArgs(`Run "${s.name}" with args`, prefill);
    if (args === undefined) return;
    const shown = args ? plainNotice(argsPreview(args, 300)!.text) : 'no args';
    if (s.source === 'session') {
      const run = store.getRun(s.runId!) ?? runOfScript(s);
      const ok = await vscode.window.showWarningMessage(
        plainNotice(`Restart workflow "${s.name}" (run ${s.runId}) from scratch with these args?`),
        { modal: true, detail: `Args: ${shown}\nScript: ${tilde(s.path)}\nCached results are not reused.${restartNote(s.runId!)}` },
        'Restart',
      );
      if (ok === 'Restart') await control.send(run, 'restart', args ? { args } : {});
      return;
    }
    const folders = fileFolders();
    let root: string | undefined;
    if (s.source === 'project') root = folders.find((f) => isInside(projectWorkflowsDir(f.uri.fsPath), s.path))?.uri.fsPath;
    else if (folders.length === 1) root = folders[0].uri.fsPath;
    else if (folders.length > 1) {
      const pick = await vscode.window.showQuickPick(
        folders.map((f) => ({ label: f.name, description: tilde(f.uri.fsPath), root: f.uri.fsPath })),
        { title: `Run "${s.name}" in which project?`, placeHolder: 'An open Claude Code session of this folder runs it' },
      );
      root = pick?.root;
      if (!pick) return;
    }
    if (!root) {
      void vscode.window.showWarningMessage('Workflow Lens: open a folder to run a saved workflow: an open Claude Code session of that folder runs it.');
      return;
    }
    // User workflows run by name (the file's, which is the meta name: see blocked()); project ones by path, the name is only shown.
    const name = s.source === 'user' ? s.stem : safeName(s.name);
    const ok = await vscode.window.showWarningMessage(
      plainNotice(`Run workflow "${s.name}" as a new run?`),
      {
        modal: true,
        detail: `Args: ${shown}\nScript: ${tilde(s.path)}\nAn open Claude Code session of ${path.basename(root)} is asked to run it (through the hook bridge, or the prefilled chat).`,
      },
      'Run',
    );
    if (ok !== 'Run') return;
    const target: SavedTarget = { scriptPath: s.path, root, name, kind: s.source };
    await control.runSaved(target, args ? { args } : {});
  };

  const act = async (action: LibraryAction, id: string, otherId?: string) => {
    const s = lib.resolve(id);
    if (!s) {
      void vscode.window.showWarningMessage('Workflow Lens: that script is no longer there; the Library was refreshed.');
      lib.rescan();
      return;
    }
    switch (action) {
      case 'open':
        void vscode.commands.executeCommand('vscode.open', vscode.Uri.file(s.path));
        return;
      case 'diff': {
        let other = otherId ? lib.resolve(otherId) : undefined;
        if (!other) {
          const view = lib.view();
          const mine = view?.groups.find((g) => g.scripts.some((x) => x.id === id));
          const all = view?.groups.flatMap((g) => g.scripts.map((x) => ({ x, same: g === mine }))) ?? [];
          const pick = await vscode.window.showQuickPick(
            all
              .filter(({ x }) => x.id !== id)
              .sort((a, b) => Number(b.same) - Number(a.same))
              .map(({ x, same }) => ({ label: x.name, description: x.display, detail: same ? 'same workflow' : undefined, id: x.id })),
            { title: `Compare ${path.basename(s.path)} with…`, placeHolder: 'Another version of the script', matchOnDescription: true },
          );
          if (!pick) return;
          other = lib.resolve(pick.id);
        }
        if (!other) return;
        void vscode.commands.executeCommand('vscode.diff', vscode.Uri.file(other.path), vscode.Uri.file(s.path), `${path.basename(other.path)} ↔ ${path.basename(s.path)}`);
        return;
      }
      case 'run':
        await runScript(s);
        return;
      case 'rerun': {
        if (s.source !== 'session') return runScript(s);
        const tracked = store.getRun(s.runId!);
        if (tracked) return void vscode.commands.executeCommand('workflowLens.restartRun', tracked);
        const run = runOfScript(s);
        const ok = await vscode.window.showWarningMessage(
          plainNotice(`Restart workflow "${s.name}" (run ${s.runId}) from scratch?`),
          { modal: true, detail: `This run is not tracked by the dashboard (older than workflowLens.historyDays, or its session is not among the tracked ones), so its args are not known: it is launched without args. Use "Run with args…" to give them.${restartNote(s.runId!)}` },
          'Restart',
        );
        if (ok === 'Restart') await control.send(run, 'restart');
        return;
      }
    }
  };

  ctx.subscriptions.push(
    vscode.commands.registerCommand('workflowLens.libraryAction', (action: unknown, id: unknown, otherId?: unknown) => {
      if (typeof action !== 'string' || typeof id !== 'string') return;
      return act(action as LibraryAction, id, typeof otherId === 'string' ? otherId : undefined);
    }),
    vscode.commands.registerCommand('workflowLens.runSavedWorkflow', async () => {
      const view = lib.rescan();
      const saved = view.groups.flatMap((g) => g.scripts.filter((x) => x.source !== 'session'));
      if (!saved.length) {
        void vscode.window.showInformationMessage(plainNotice(`Workflow Lens: no saved workflows in ${view.folders.join(' or ')}.`));
        return;
      }
      const pick = await vscode.window.showQuickPick(
        saved.map((x: LibraryScript) => ({ label: x.name, description: `${x.source === 'user' ? 'User' : 'Project'} · ${x.display}`, detail: x.blocked ? `Cannot be run from here: ${x.blocked}` : x.description, id: x.id })),
        { title: 'Run a saved workflow', placeHolder: 'Saved workflows of this workspace and your user workflows', matchOnDescription: true },
      );
      if (pick) await act('run', pick.id);
    }),
  );
}
