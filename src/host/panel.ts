// Dashboard webview panel: owns the HTML (strict CSP), relays state, agent details and task
// output, and executes webview requests after validating them. Webview messages are untrusted:
// ids are checked against strict patterns and resolved in the store; paths are never taken
// from the webview except for openFile, which is checked against the selected agent's files
// and the workspace.
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { AgentDetail, AgentRef, DefRef, HostToWebview, Section, SkillRef, TaskRef, WebviewToHost } from '../shared/protocol';
import { RUN_ID_RE, SESSION_ID_RE, TASK_ID_RE, parseAgentRef, runStateView, type WorkflowStore } from '../data/store';
import { readOutputTail } from '../data/output';
import type { ControlClient } from './control';
import { parseDefRef } from '../shared/definitions';
import type { DefinitionsModel } from './definitions';
import { SKILL_ACTION_COMMAND, parseSkillAction } from '../shared/skills';
import type { SkillsModel } from './skills';

export interface PanelSelect {
  section?: Section;
  runId?: string;
  agentKey?: string;
  ref?: AgentRef;
  task?: TaskRef;
  def?: DefRef;
  skill?: SkillRef;
}

/** Validates an untrusted task reference (the caller still resolves it in the store). */
export function parseTaskRef(x: unknown): TaskRef | undefined {
  if (!x || typeof x !== 'object') return undefined;
  const o = x as Record<string, unknown>;
  return typeof o.sessionId === 'string' && SESSION_ID_RE.test(o.sessionId) && typeof o.taskId === 'string' && TASK_ID_RE.test(o.taskId)
    ? { sessionId: o.sessionId, taskId: o.taskId }
    : undefined;
}

const OUTPUT_POLL_MS = 2000;

export class DashboardPanel implements vscode.Disposable {
  static current?: DashboardPanel;
  private readonly panel: vscode.WebviewPanel;
  private readonly disposables: vscode.Disposable[] = [];
  private selected?: AgentRef;
  private selectedTask?: TaskRef;
  /** The run the dashboard shows: its logs and result are sent apart from the state. */
  private selectedRun?: string;
  private lastRunOutputJson = '';
  private ready = false;
  private pendingSelect?: PanelSelect;
  private stateTimer?: NodeJS.Timeout;
  private outputTimer?: NodeJS.Timeout;
  private lastDetailJson = '';
  private lastOutput = '';
  private lastDefsJson = '';
  private lastSkillsJson = '';

  static show(ctx: vscode.ExtensionContext, store: WorkflowStore, control: ControlClient, defs: DefinitionsModel, skills: SkillsModel, roots: vscode.Uri[], select?: PanelSelect) {
    if (DashboardPanel.current) {
      DashboardPanel.current.panel.reveal(undefined, false);
    } else {
      DashboardPanel.current = new DashboardPanel(ctx, store, control, defs, skills, roots);
    }
    if (select) DashboardPanel.current.select(select);
    return DashboardPanel.current;
  }

  private constructor(
    private readonly ctx: vscode.ExtensionContext,
    private readonly store: WorkflowStore,
    private readonly control: ControlClient,
    private readonly defs: DefinitionsModel,
    private readonly skills: SkillsModel,
    roots: vscode.Uri[],
  ) {
    this.panel = vscode.window.createWebviewPanel('workflowLens.dashboard', 'Workflow Lens', vscode.ViewColumn.Active, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [vscode.Uri.joinPath(ctx.extensionUri, 'dist'), ...roots],
    });
    this.panel.iconPath = vscode.Uri.joinPath(ctx.extensionUri, 'media', 'activity.svg');
    this.panel.webview.html = this.html();
    this.panel.onDidDispose(() => this.dispose(), null, this.disposables);
    this.panel.webview.onDidReceiveMessage((m) => this.onMessage(m as WebviewToHost), null, this.disposables);
    store.on('change', this.onStoreChange);
    this.disposables.push({ dispose: () => store.off('change', this.onStoreChange) });
    this.disposables.push(control.onDidChange(() => this.scheduleState(0)));
    this.disposables.push(defs.onDidChange(() => this.sendDefinitions(false)));
    this.disposables.push(skills.onDidChange(() => this.sendSkills(false)));
    this.disposables.push(
      vscode.workspace.onDidChangeConfiguration((e) => {
        // showCost, pricing, taskOutputTailKB, … (the store also emits 'change' when it re-prices).
        if (e.affectsConfiguration('workflowLens')) this.scheduleState(0);
      }),
    );
  }

  dispose() {
    DashboardPanel.current = undefined;
    if (this.stateTimer) clearTimeout(this.stateTimer);
    this.stopOutputPoll();
    this.disposables.forEach((d) => d.dispose());
    this.panel.dispose();
  }

  select(sel: PanelSelect) {
    if (!this.ready) {
      this.pendingSelect = sel;
      return;
    }
    this.post({ type: 'select', ...sel });
  }

  private onStoreChange = () => this.scheduleState(300);

  private scheduleState(delay: number) {
    if (this.stateTimer) return;
    this.stateTimer = setTimeout(() => {
      this.stateTimer = undefined;
      this.sendState();
      this.sendRunOutput(false);
      this.sendDetail(false);
      this.sendOutput(false);
    }, delay);
  }

  private post(msg: HostToWebview) {
    void this.panel.webview.postMessage(msg);
  }

  private sendState() {
    if (!this.ready) return;
    const showCost = vscode.workspace.getConfiguration('workflowLens').get<boolean>('showCost', true);
    const snap = this.store.getSnapshot();
    this.post({
      type: 'state',
      // Without logs and results (most of the size): the selected run's come in runOutput.
      runs: snap.runs.map(runStateView),
      tasks: snap.tasks,
      agents: snap.agents,
      sessions: snap.sessions,
      requests: this.control.list(),
      bridge: this.control.bridgeInfo(),
      showCost,
      now: Date.now(),
    });
  }

  /** Definitions change rarely (files, plugins, the session listing): sent only when they differ. */
  private sendDefinitions(force: boolean) {
    if (!this.ready) return;
    const defs = this.defs.list();
    const json = JSON.stringify(defs);
    if (!force && json === this.lastDefsJson) return;
    this.lastDefsJson = json;
    this.post({ type: 'definitions', defs, projectScope: !!this.defs.scope.workspaceRoot });
  }

  /** Skills change rarely (folders, plugins, the session listing): sent only when they differ. */
  private sendSkills(force: boolean) {
    if (!this.ready) return;
    const skills = this.skills.list();
    const json = JSON.stringify(skills);
    if (!force && json === this.lastSkillsJson) return;
    this.lastSkillsJson = json;
    this.post({ type: 'skills', skills, projectScope: !!this.skills.scope.workspaceRoot });
  }

  /** The selected run's logs and result, when they changed (they only change with its final file). */
  private sendRunOutput(force: boolean) {
    if (!this.ready || !this.selectedRun) return;
    const out = this.store.getRunOutput(this.selectedRun) ?? { runId: this.selectedRun, logs: [] };
    const json = JSON.stringify(out);
    if (!force && json === this.lastRunOutputJson) return;
    this.lastRunOutputJson = json;
    this.post({ type: 'runOutput', ...out });
  }

  private sendDetail(force: boolean) {
    if (!this.ready || !this.selected) return;
    const detail = this.store.getAgentDetail(this.selected);
    if (detail) this.mapImages(detail);
    const json = JSON.stringify(detail);
    if (!force && json === this.lastDetailJson) return;
    this.lastDetailJson = json;
    this.post({ type: 'agentDetail', ref: this.selected, detail });
  }

  // ---------------------------------------------------------------- task output

  /** Sends the tail of the selected task's output when it changed (size or mtime). */
  private sendOutput(force: boolean) {
    const sel = this.selectedTask;
    if (!this.ready || !sel) return;
    const kb = vscode.workspace.getConfiguration('workflowLens').get<number>('taskOutputTailKB', 64);
    const max = Math.min(1024, Math.max(4, Math.floor(kb || 64))) * 1024;
    const file = this.store.taskOutputPath(sel.sessionId, sel.taskId);
    let st: fs.Stats | undefined;
    try {
      st = file ? fs.statSync(file) : undefined;
    } catch {
      st = undefined;
    }
    const key = `${sel.sessionId}/${sel.taskId}/${file ?? ''}/${st?.size ?? -1}/${st?.mtimeMs ?? -1}/${max}`;
    if (!force && key === this.lastOutput) return;
    this.lastOutput = key;
    const base = { type: 'taskOutput' as const, sessionId: sel.sessionId, taskId: sel.taskId };
    if (!file || !st) {
      this.post({ ...base, text: '', size: 0, truncated: false, error: 'No output file: it was never written, was cleaned up, or is not a plain file.' });
      return;
    }
    try {
      this.post({ ...base, ...readOutputTail(file, max) });
    } catch (e) {
      this.post({ ...base, text: '', size: st.size, truncated: false, error: `Could not read the output: ${(e as Error).message}` });
    }
  }

  /** Polls the selected task's output while the task runs (output files are outside the watched folders). */
  private startOutputPoll() {
    this.stopOutputPoll();
    this.outputTimer = setInterval(() => {
      const sel = this.selectedTask;
      if (!sel) return this.stopOutputPoll();
      this.sendOutput(false);
      if (this.store.getTask(sel.sessionId, sel.taskId)?.status !== 'running') this.stopOutputPoll();
    }, OUTPUT_POLL_MS);
  }

  private stopOutputPoll() {
    if (this.outputTimer) clearInterval(this.outputTimer);
    this.outputTimer = undefined;
  }

  /**
   * Webview requests to open a file are untrusted: only files of the selected agent (changed
   * files, viewed images) or files inside the workspace may be opened.
   */
  private canOpen(p: string): boolean {
    if (!path.isAbsolute(p) || p.length > 4096 || p.includes('\0')) return false;
    const d = this.selected ? this.store.getAgentDetail(this.selected) : null;
    if (d && (d.files.some((f) => f.path === p) || d.images.some((i) => i.path === p))) return true;
    const norm = path.resolve(p);
    return (vscode.workspace.workspaceFolders ?? []).some((f) => {
      const root = path.resolve(f.uri.fsPath);
      return norm.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
    });
  }

  private mapImages(d: AgentDetail) {
    for (const img of d.images) {
      try {
        img.uri = this.panel.webview.asWebviewUri(vscode.Uri.file(img.path)).toString();
      } catch {
        img.uri = undefined;
      }
    }
  }

  private onMessage(m: WebviewToHost) {
    if (!m || typeof m !== 'object' || typeof (m as { type?: unknown }).type !== 'string') return;
    const run = 'runId' in m && typeof m.runId === 'string' ? this.store.getRun(m.runId) : undefined;
    const paths = run ? this.store.paths(run.runId) : undefined;
    switch (m.type) {
      case 'ready':
        this.ready = true;
        this.sendState();
        this.sendDefinitions(true);
        this.sendSkills(true);
        if (this.pendingSelect) {
          this.post({ type: 'select', ...this.pendingSelect });
          this.pendingSelect = undefined;
        }
        break;
      case 'selectRun': {
        const id = typeof m.runId === 'string' && RUN_ID_RE.test(m.runId) ? m.runId : undefined;
        this.selectedRun = id;
        this.lastRunOutputJson = '';
        if (id) this.sendRunOutput(true);
        break;
      }
      case 'selectAgent': {
        const ref = parseAgentRef(m.ref);
        this.selected = ref && (ref.scope !== 'run' || this.store.getRun(ref.runId)) ? ref : undefined;
        this.lastDetailJson = '';
        if (this.selected) this.sendDetail(true);
        else if (ref) this.post({ type: 'agentDetail', ref, detail: null });
        break;
      }
      case 'selectTask': {
        const ref = parseTaskRef(m);
        this.selectedTask = ref;
        this.lastOutput = '';
        this.stopOutputPoll();
        if (!ref) break;
        this.sendOutput(true);
        if (this.store.getTask(ref.sessionId, ref.taskId)?.status === 'running') this.startOutputPoll();
        break;
      }
      case 'openTaskOutput': {
        const ref = parseTaskRef(m);
        if (ref) void vscode.commands.executeCommand('workflowLens.openTaskOutput', ref);
        break;
      }
      case 'action':
        if (run && (m.action === 'stop' || m.action === 'resume' || m.action === 'restart')) {
          void vscode.commands.executeCommand(`workflowLens.${m.action}Run`, { kind: 'run', run });
        }
        break;
      case 'openFile':
        if (typeof m.path === 'string' && this.canOpen(m.path)) void vscode.commands.executeCommand('vscode.open', vscode.Uri.file(m.path));
        break;
      case 'openScript':
        if (paths?.script) void vscode.commands.executeCommand('vscode.open', vscode.Uri.file(paths.script));
        break;
      case 'openJournal':
        if (paths) void vscode.commands.executeCommand('vscode.open', vscode.Uri.file(paths.journal));
        break;
      case 'openTranscript': {
        const ref = parseAgentRef(m.ref);
        const f = ref ? this.store.transcriptFor(ref) : undefined;
        if (f) void vscode.commands.executeCommand('vscode.open', vscode.Uri.file(f));
        break;
      }
      case 'revealRun':
        if (paths) void vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(paths.runDir));
        break;
      case 'installBridge':
        void vscode.commands.executeCommand('workflowLens.installBridge');
        break;
      case 'copy':
        if (typeof m.text === 'string') void vscode.env.clipboard.writeText(m.text.slice(0, 200_000));
        break;
      case 'defAction': {
        // Only the validated reference goes on; the commands resolve it strictly (by id) in a
        // fresh scan, warn when it does not resolve, and confirm destructive actions.
        if (m.action === 'new') void vscode.commands.executeCommand('workflowLens.newAgentDefinition');
        else if (m.action === 'refresh') void vscode.commands.executeCommand('workflowLens.refreshDefinitions');
        else if (m.action === 'open' || m.action === 'delete') {
          const ref = parseDefRef(m);
          if (ref) void vscode.commands.executeCommand(m.action === 'open' ? 'workflowLens.openAgentDefinition' : 'workflowLens.deleteAgentDefinition', ref);
          else void vscode.window.showWarningMessage('Workflow Lens: that subagent reference is not valid; nothing was done.');
        }
        break;
      }
      case 'skillAction': {
        // The same for skills: only a validated reference goes on, resolved again by the command.
        const a = parseSkillAction(m);
        if (!a) void vscode.window.showWarningMessage('Workflow Lens: that skill reference is not valid; nothing was done.');
        else void vscode.commands.executeCommand(SKILL_ACTION_COMMAND[a.action], 'ref' in a ? a.ref : undefined);
        break;
      }
    }
  }

  private html(): string {
    const w = this.panel.webview;
    const nonce = crypto.randomBytes(16).toString('base64');
    const asset = (f: string) => w.asWebviewUri(vscode.Uri.joinPath(this.ctx.extensionUri, 'dist', ...f.split('/')));
    const csp = [
      "default-src 'none'",
      `img-src ${w.cspSource} data:`,
      `style-src ${w.cspSource}`,
      `font-src ${w.cspSource}`,
      `script-src 'nonce-${nonce}'`,
    ].join('; ');
    return `<!doctype html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${asset('media/codicon.css')}">
<link rel="stylesheet" href="${asset('webview.css')}">
<title>Workflow Lens</title>
</head>
<body>
<div id="app"></div>
<script nonce="${nonce}" src="${asset('webview.js')}"></script>
</body>
</html>`;
  }
}
