// Management requests (stop / resume / restart). Workflows can only be controlled from inside the
// Claude Code session, so requests travel through a hook bridge:
//   extension signs a request and appends it to <project folder>/.workflow-requests.jsonl
//   -> FileChanged hook (async + asyncRewake) authenticates it, claims it, writes a "delivered"
//      ack and wakes Claude with a fixed-template instruction
//   -> Claude performs the action and runs bridge/ack.mjs (done / failed + reason code)
// If no hook claims the request in time, the extension claims it itself (so it can no longer be
// delivered) and falls back to opening the Claude chat with the instruction prefilled.
//
// The bridge is installed with "Install Hook Bridge…" (scripts copied to
// <config>/workflow-lens/bridge/, hook entries merged into a settings file after a modal
// confirmation) and removed with "Uninstall Hook Bridge…". Its health (installed | outdated |
// broken | off) is checked again whenever a settings file or the installed copy changes.
// The logic is in ./bridge.ts and ./bridgeInstall.ts (vscode-free, unit-tested); this file adds VS Code.
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { BridgeInfo, ControlRequestState, RunView } from '../shared/protocol';
import { liveSessions } from '../data/live';
import { plainNotice } from '../shared/remote';
import { liveSessionsDir } from '../../bridge/claude-layout.mjs';
import { BridgeClient, type RunAction, type SavedTarget, type TaskTarget } from './bridge';
import {
  NotInstalledError,
  SettingsError,
  applyPlan,
  describePlan,
  installDir,
  planInstall,
  planIsEmpty,
  planUninstall,
  settingsLocations,
  sharedWithOurs,
  tilde,
  type InstallPlan,
  type SettingsLocation,
} from './bridgeInstall';

export { REQUESTS_FILE } from './bridge';

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 500);
/** globalState key: the script hash for which the user declined the "Update bridge" offer. */
const DECLINED_KEY = 'workflowLens.bridgeUpdateDeclined';

export interface ControlOptions {
  configDir: () => string;
  projectsDir: () => string;
  /** The extension's install folder (its bridge/ folder holds the scripts to install). */
  extensionPath: string;
  version: string;
  memento: vscode.Memento;
}

const fileFolders = () => (vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === 'file');

export class ControlClient implements vscode.Disposable {
  private readonly core: BridgeClient;
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChange = this.emitter.event;
  private readonly disposables: vscode.Disposable[] = [];
  private watchers: vscode.Disposable[] = [];
  private recheckTimer?: NodeJS.Timeout;
  private offered = '';

  /** Creates nothing on disk: the key and the control files appear with the first request or the install. */
  constructor(private readonly opts: ControlOptions) {
    this.core = new BridgeClient({
      configDir: opts.configDir,
      projectsDir: opts.projectsDir,
      bridgeSource: () => ({ dir: path.join(opts.extensionPath, 'bridge'), version: opts.version }),
      folders: () => fileFolders().map((f) => f.uri.fsPath),
      timeoutMs: () => {
        const s = Number(vscode.workspace.getConfiguration('workflowLens').get<number>('bridgeTimeoutSeconds', 6));
        return (isFinite(s) ? Math.min(60, Math.max(2, s)) : 6) * 1000;
      },
      liveSessions: () => {
        const dir = opts.configDir();
        // Without a sessions folder (older Claude Code, other config folder) liveness is unknown.
        if (!fs.existsSync(liveSessionsDir(dir))) return null;
        return new Set(liveSessions(dir).keys());
      },
      fallback: (prompt, reason) => this.openFallback(prompt, reason),
      notify: (level, message) => {
        // Run names, task labels and reasons can come from workspace files and transcripts: no links.
        if (level === 'warn') void vscode.window.showWarningMessage(`Workflow Lens: ${plainNotice(message)}`);
        else void vscode.window.showInformationMessage(`Workflow Lens: ${plainNotice(message)}`);
      },
      onChange: () => this.emitter.fire(),
    });
    this.core.refreshBridge();
    this.rewatch();
    this.disposables.push(
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        this.rewatch();
        this.scheduleRecheck(0);
      }),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (!e.affectsConfiguration('workflowLens.claudeProjectsDir')) return;
        this.rewatch();
        this.scheduleRecheck(0);
      }),
    );
    // Offer an update shortly after startup when the installed copy is older than this extension.
    this.scheduleRecheck(3000);
  }

  dispose() {
    if (this.recheckTimer) clearTimeout(this.recheckTimer);
    for (const d of [...this.watchers, ...this.disposables]) d.dispose();
    this.core.dispose();
    this.emitter.dispose();
  }

  list(): ControlRequestState[] {
    return this.core.list();
  }

  bridgeInfo(): BridgeInfo {
    return this.core.bridgeInfo();
  }

  /** `opts.args`: Restart with these args (JSON text). `opts.purpose`: a stop sent by Pause. Returns the request's state (it keeps changing). */
  async send(run: RunView, action: RunAction, opts?: { args?: string; purpose?: 'pause' }): Promise<ControlRequestState> {
    return this.core.send(run, action, opts);
  }

  /** Open Claude Code sessions (null: cannot be known). */
  liveSessions(): ReadonlySet<string> | null {
    return this.core.liveSessions();
  }

  /** Asks the session that started a background task or agent to stop it (TaskStop). */
  async stopTask(t: TaskTarget): Promise<void> {
    await this.core.stopTask(t);
  }

  /** Asks an open session of the folder's project to run a saved workflow. */
  async runSaved(w: SavedTarget, opts?: { args?: string }): Promise<void> {
    await this.core.runSaved(w, opts);
  }

  // ---------------------------------------------------------------- health

  /** Settings files of every folder, the user settings and the installed copy (non-recursive outside the workspace). */
  private rewatch() {
    for (const w of this.watchers) w.dispose();
    this.watchers = [];
    const watch = (base: vscode.WorkspaceFolder | string, glob: string) => {
      const w = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(typeof base === 'string' ? vscode.Uri.file(base) : base, glob));
      const on = () => this.scheduleRecheck(500);
      w.onDidCreate(on);
      w.onDidChange(on);
      w.onDidDelete(on);
      this.watchers.push(w);
    };
    for (const f of fileFolders()) watch(f, '.claude/{settings.json,settings.local.json}');
    const configDir = this.opts.configDir();
    watch(configDir, 'settings.json');
    watch(path.join(configDir, 'workflow-lens'), '{bridge.key,bridge}');
    watch(installDir(configDir), '*');
  }

  private scheduleRecheck(delay: number) {
    if (this.recheckTimer) clearTimeout(this.recheckTimer);
    this.recheckTimer = setTimeout(() => {
      this.recheckTimer = undefined;
      this.recheck();
    }, delay);
  }

  /** Checks the bridge again; tells the views when the result changed and offers an update when outdated. */
  recheck() {
    if (this.core.refreshBridge()) this.emitter.fire();
    this.offerUpdate();
  }

  private offerUpdate() {
    const info = this.core.bridgeInfo();
    if (info.state !== 'outdated') return;
    const stamp = this.core.currentStamp()?.hash ?? '';
    const key = `${stamp}|${info.reason ?? ''}`;
    if (this.offered === key || this.opts.memento.get<string>(DECLINED_KEY) === stamp) return;
    this.offered = key;
    const update = 'Update bridge';
    const never = "Don't ask again";
    void vscode.window.showInformationMessage(plainNotice(`Workflow Lens: the hook bridge is outdated: ${info.reason ?? 'its scripts differ from this extension'}.`), update, never).then((c) => {
      if (c === update) void this.installBridge({ update: true });
      else if (c === never) void this.opts.memento.update(DECLINED_KEY, stamp);
    });
  }

  // ---------------------------------------------------------------- install / uninstall

  /**
   * Install Hook Bridge…: asks where (this project's settings.local.json, the user settings, or the
   * existing installation), shows exactly what will change in a modal confirmation, then copies
   * the scripts and merges the hook entries. `update`: update the existing installation directly.
   */
  async installBridge(arg?: { update?: boolean }): Promise<void> {
    const ctx = this.core.healthCtx();
    const roots = fileFolders().map((f) => f.uri.fsPath);
    let target: SettingsLocation | undefined;
    if (!arg?.update) {
      const pick = await this.pickTarget(roots);
      if (!pick) return;
      target = pick === 'update' ? undefined : pick;
    }
    let plan: InstallPlan;
    try {
      plan = planInstall(ctx, roots, target);
    } catch (e) {
      if (e instanceof NotInstalledError && !target) return this.installBridge();
      void vscode.window.showErrorMessage(plainNotice(`Workflow Lens: the hook bridge cannot be installed: ${msg(e)}`), { modal: true });
      return;
    }
    if (planIsEmpty(plan)) {
      this.recheck();
      const info = this.core.bridgeInfo();
      const left = plan.skipped.length ? ` Left alone: ${plan.skipped.join('; ')}.` : '';
      void vscode.window.showInformationMessage(
        plainNotice(
          info.state === 'installed'
            ? `Workflow Lens: the hook bridge is installed and up to date (${info.detail}).${left}`
            : `Workflow Lens: nothing to change in the settings, but the bridge is ${info.state}: ${info.reason ?? info.detail}.${left}`,
        ),
      );
      return;
    }
    const verb = target && plan.files.some((f) => f.op === 'install') ? 'Install' : 'Update';
    const ok = await vscode.window.showWarningMessage(`${verb} the Workflow Lens hook bridge?`, { modal: true, detail: describePlan(plan, ctx.configDir).map(plainNotice).join('\n') }, verb);
    if (ok !== verb) return;
    try {
      const r = applyPlan(plan, ctx);
      this.recheck();
      const where = r.files.map((f) => tilde(f.file)).join(', ') || this.core.bridgeInfo().detail || 'settings unchanged';
      const backups = r.files.filter((f) => f.backup).length;
      const docs = 'Open setup notes';
      void vscode.window
        .showInformationMessage(
          plainNotice(
            `Workflow Lens: hook bridge ${verb === 'Install' ? 'installed' : 'updated'} (${where})${backups ? `; previous settings backed up in ${tilde(path.dirname(r.files.find((f) => f.backup)!.backup!))}` : ''}. Claude Code sessions load the hooks when they reload their settings; restart a session if requests time out.`,
          ),
          docs,
        )
        .then((c) => {
          if (c === docs) this.openDocs();
        });
    } catch (e) {
      this.recheck();
      void vscode.window.showErrorMessage(plainNotice(`Workflow Lens: the hook bridge install stopped: ${msg(e)}`), { modal: true });
    }
  }

  private async pickTarget(roots: string[]): Promise<SettingsLocation | 'update' | undefined> {
    type Item = vscode.QuickPickItem & { pick: SettingsLocation | 'update' };
    const configDir = this.opts.configDir();
    const info = this.core.bridgeInfo();
    const items: Item[] = [];
    let canUpdate = false;
    try {
      planInstall(this.core.healthCtx(), roots);
      canUpdate = true;
    } catch {
      /* nothing installed to update (or the install itself would fail: shown once a target is picked) */
    }
    if (canUpdate) {
      items.push({
        label: `$(sync) ${info.state === 'broken' ? 'Repair' : 'Update'} the existing installation`,
        description: info.detail,
        detail: info.reason ? `${cap(info.state ?? 'outdated')}: ${info.reason}` : 'Copy the current scripts and bring every Workflow Lens hook up to date, in place.',
        pick: 'update',
      });
    }
    for (const root of roots) {
      const loc = settingsLocations(configDir, root)[2];
      items.push({
        label: `$(folder) This project${roots.length > 1 ? `: ${path.basename(root)}` : ''}`,
        description: tilde(loc.file),
        detail: 'Only this project. settings.local.json is your personal project settings file (not committed).',
        pick: loc,
      });
    }
    const user = settingsLocations(configDir)[0];
    items.push({ label: '$(account) All projects', description: tilde(user.file), detail: 'Your user settings: every project you open in Claude Code.', pick: user });
    // The shared (usually committed) project settings are only changed when chosen here.
    for (const loc of sharedWithOurs(configDir, roots)) {
      items.push({
        label: `$(repo) Shared project settings${roots.length > 1 ? `: ${path.basename(loc.root!)}` : ''}`,
        description: tilde(loc.file),
        detail: 'Update the Workflow Lens hooks in .claude/settings.json. This file is usually committed: the change applies to everyone who uses the repository.',
        pick: loc,
      });
    }
    const p = await vscode.window.showQuickPick(items, { title: 'Install the Workflow Lens hook bridge', placeHolder: 'Which Claude Code settings file should load the bridge hooks?' });
    return p?.pick;
  }

  /** Uninstall Hook Bridge…: removes only our hook entries, from the settings files the user keeps selected. */
  async uninstallBridge(): Promise<void> {
    const ctx = this.core.healthCtx();
    let plan: InstallPlan;
    try {
      plan = planUninstall(ctx, fileFolders().map((f) => f.uri.fsPath));
    } catch (e) {
      void vscode.window.showErrorMessage(plainNotice(`Workflow Lens: ${msg(e)}`));
      return;
    }
    if (!plan.files.length) {
      void vscode.window.showInformationMessage(plainNotice(`Workflow Lens: no Workflow Lens hooks in the user or project settings${plan.skipped.length ? ` (left alone: ${plan.skipped.join('; ')})` : ''}.`));
      return;
    }
    let files = plan.files;
    if (files.length > 1) {
      const picked = await vscode.window.showQuickPick(
        // Shared project settings (usually committed) are only changed when ticked.
        files.map((f) => ({ label: tilde(f.loc.file), description: f.loc.scope === 'project' ? `${f.loc.label} (shared, usually committed)` : f.loc.label, picked: f.loc.scope !== 'project', file: f })),
        { canPickMany: true, title: 'Uninstall the Workflow Lens hook bridge', placeHolder: 'Remove the Workflow Lens hooks from these settings files' },
      );
      if (!picked?.length) return;
      files = picked.map((p) => p.file);
    }
    const chosen = { ...plan, files };
    const detail = [
      ...describePlan(chosen, ctx.configDir).map(plainNotice),
      '',
      `The scripts stay in ${tilde(installDir(ctx.configDir))}, since other projects may use them. Delete ${tilde(path.dirname(installDir(ctx.configDir)))} to remove them, the key and the backups.`,
    ].join('\n');
    const ok = await vscode.window.showWarningMessage('Remove the Workflow Lens hooks?', { modal: true, detail }, 'Remove');
    if (ok !== 'Remove') return;
    try {
      const r = applyPlan(chosen, ctx);
      this.recheck();
      void vscode.window.showInformationMessage(plainNotice(`Workflow Lens: removed the bridge hooks from ${r.files.map((f) => tilde(f.file)).join(', ') || 'nothing (already gone)'}.`));
    } catch (e) {
      this.recheck();
      void vscode.window.showErrorMessage(plainNotice(`Workflow Lens: the uninstall stopped: ${e instanceof SettingsError ? e.message : msg(e)}`), { modal: true });
    }
  }

  openDocs() {
    void vscode.commands.executeCommand('markdown.showPreview', vscode.Uri.file(path.join(this.opts.extensionPath, 'bridge', 'README.md')));
  }

  // ---------------------------------------------------------------- fallback

  private async openFallback(prompt: string, reason: string) {
    await vscode.env.clipboard.writeText(prompt);
    const opened = await openClaudeChat(prompt);
    const state = this.core.bridgeInfo().state;
    const fix = state === 'off' ? 'Install hook bridge…' : state === 'broken' ? 'Repair hook bridge…' : state === 'outdated' ? 'Update hook bridge…' : undefined;
    void vscode.window
      .showInformationMessage(
        `Workflow Lens: ${plainNotice(cap(reason))}. ${opened ? 'Opened the Claude chat with the request prefilled — press Enter to send it.' : 'The request was copied to the clipboard — paste it into the Claude chat.'}`,
        ...(fix ? [fix] : []),
      )
      .then((c) => {
        if (fix && c === fix) void this.installBridge({ update: state === 'outdated' });
      });
  }
}

async function openClaudeChat(prompt: string): Promise<boolean> {
  const cmds = await vscode.commands.getCommands(true);
  if (cmds.includes('claude-vscode.sidebar.open')) {
    try {
      await vscode.commands.executeCommand('claude-vscode.sidebar.open', { prompt });
      return true;
    } catch {
      /* try URI handler */
    }
  }
  try {
    return await vscode.env.openExternal(vscode.Uri.parse(`${vscode.env.uriScheme}://anthropic.claude-code/open?prompt=${encodeURIComponent(prompt)}`));
  } catch {
    return false;
  }
}
