// Dashboard webview panel: owns the HTML (strict CSP), relays state and agent details,
// and executes webview requests after validating them. Webview messages are untrusted:
// ids are checked against strict patterns and resolved in the store; paths are never taken
// from the webview except for openFile, which is checked against the selected agent's files
// and the workspace.
import * as crypto from 'node:crypto';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { AgentDetail, AgentRef, HostToWebview, WebviewToHost } from '../shared/protocol';
import { parseAgentRef, type WorkflowStore } from '../data/store';
import type { ControlClient } from './control';

export class DashboardPanel implements vscode.Disposable {
  static current?: DashboardPanel;
  private readonly panel: vscode.WebviewPanel;
  private readonly disposables: vscode.Disposable[] = [];
  private selected?: AgentRef;
  private ready = false;
  private pendingSelect?: { runId: string; agentKey?: string };
  private stateTimer?: NodeJS.Timeout;
  private lastDetailJson = '';

  static show(ctx: vscode.ExtensionContext, store: WorkflowStore, control: ControlClient, roots: vscode.Uri[], select?: { runId: string; agentKey?: string }) {
    if (DashboardPanel.current) {
      DashboardPanel.current.panel.reveal(undefined, false);
    } else {
      DashboardPanel.current = new DashboardPanel(ctx, store, control, roots);
    }
    if (select) DashboardPanel.current.select(select);
    return DashboardPanel.current;
  }

  private constructor(
    private readonly ctx: vscode.ExtensionContext,
    private readonly store: WorkflowStore,
    private readonly control: ControlClient,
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
    this.disposables.push(
      vscode.workspace.onDidChangeConfiguration((e) => {
        // showCost, pricing, … (the store also emits 'change' when it re-prices).
        if (e.affectsConfiguration('workflowLens')) this.scheduleState(0);
      }),
    );
  }

  dispose() {
    DashboardPanel.current = undefined;
    if (this.stateTimer) clearTimeout(this.stateTimer);
    this.disposables.forEach((d) => d.dispose());
    this.panel.dispose();
  }

  select(sel: { runId: string; agentKey?: string }) {
    if (!this.ready) {
      this.pendingSelect = sel;
      return;
    }
    this.post({ type: 'select', runId: sel.runId, agentKey: sel.agentKey });
  }

  private onStoreChange = () => this.scheduleState(300);

  private scheduleState(delay: number) {
    if (this.stateTimer) return;
    this.stateTimer = setTimeout(() => {
      this.stateTimer = undefined;
      this.sendState();
      this.sendDetail(false);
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
      runs: snap.runs,
      requests: this.control.list(),
      bridge: this.control.bridgeInfo(),
      showCost,
      now: Date.now(),
    });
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
        if (this.pendingSelect) {
          this.post({ type: 'select', ...this.pendingSelect });
          this.pendingSelect = undefined;
        }
        break;
      case 'selectAgent': {
        const ref = parseAgentRef(m.ref);
        this.selected = ref && this.store.getRun(ref.runId) ? ref : undefined;
        this.lastDetailJson = '';
        if (this.selected) this.sendDetail(true);
        else if (ref) this.post({ type: 'agentDetail', ref, detail: null });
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
      case 'openBridgeDocs':
        void vscode.commands.executeCommand('markdown.showPreview', vscode.Uri.joinPath(this.ctx.extensionUri, 'bridge', 'README.md'));
        break;
      case 'copy':
        if (typeof m.text === 'string') void vscode.env.clipboard.writeText(m.text.slice(0, 200_000));
        break;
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
