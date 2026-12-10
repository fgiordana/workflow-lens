import * as path from 'node:path';
import * as vscode from 'vscode';
import type { ControlAction, RunStatus, RunView } from '../shared/protocol';
import { WorkflowStore, defaultProjectsDir, projectSlug } from '../data/store';
import { fmtCostShort, fmtDuration } from '../shared/format';
import { DEFAULT_PRICES, buildPriceTable, sumCosts } from '../shared/pricing';
import { ControlClient } from './control';
import { DashboardPanel } from './panel';
import { RunsTree, type Node } from './tree';

export function activate(ctx: vscode.ExtensionContext) {
  const cfg = () => vscode.workspace.getConfiguration('workflowLens');
  const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  const projectsDir = () => cfg().get<string>('claudeProjectsDir') || defaultProjectsDir();
  const projects = () => {
    if (cfg().get<boolean>('showAllProjects') || !vscode.workspace.workspaceFolders?.length) return null;
    return vscode.workspace.workspaceFolders.map((f) => projectSlug(f.uri.fsPath));
  };
  const showCost = () => cfg().get<boolean>('showCost', true);
  let pricingWarning = '';
  const pricing = () => {
    const { table, warnings } = buildPriceTable(DEFAULT_PRICES, cfg().get<unknown>('pricing'));
    const w = warnings.join('; ');
    if (w && w !== pricingWarning) void vscode.window.showWarningMessage(`Workflow Lens: ignoring invalid workflowLens.pricing entries: ${w.slice(0, 500)}`);
    pricingWarning = w;
    return table;
  };
  const storeOpts = () => ({
    projectsDir: projectsDir(),
    projects: projects(),
    workspaceRoot,
    stallMinutes: cfg().get<number>('stallMinutes', 10),
    historyDays: cfg().get<number>('historyDays', 7),
    pricing: pricing(),
  });

  const store = new WorkflowStore(storeOpts());
  const control = new ControlClient(workspaceRoot ?? process.cwd());
  const tree = new RunsTree(store, showCost);
  const view = vscode.window.createTreeView('workflowLens.runs', { treeDataProvider: tree, showCollapseAll: true });
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  status.command = 'workflowLens.openDashboard';
  ctx.subscriptions.push(view, status, control, { dispose: () => store.dispose() });

  const roots = () => [
    ...(vscode.workspace.workspaceFolders?.map((f) => f.uri) ?? []),
    vscode.Uri.file(projectsDir()),
  ];

  // ---------------------------------------------------------------- live updates
  const lastStatus = new Map<string, RunStatus>();
  let initialized = false;
  const onChange = () => {
    tree.refresh();
    const runs = store.getRuns();
    updateStatusBar(runs);
    updateBadge(runs);
    if (cfg().get<boolean>('notifications', true) && initialized) notifyTransitions(runs);
    for (const r of runs) lastStatus.set(r.runId, r.status);
    initialized = true;
  };
  store.on('change', onChange);
  store.start();
  onChange();
  // Elapsed times in the tree tick while something runs.
  const ticker = setInterval(() => {
    if (store.getRuns().some((r) => r.status === 'running')) tree.refresh();
  }, 10_000);
  ctx.subscriptions.push({ dispose: () => clearInterval(ticker) });

  function updateStatusBar(runs: RunView[]) {
    const active = runs.filter((r) => r.status === 'running' || r.status === 'stalled');
    const agents = active.reduce((n, r) => n + r.agents.filter((a) => a.status === 'running').length, 0);
    if (!runs.length) {
      status.hide();
      return;
    }
    const stalled = active.filter((r) => r.status === 'stalled').length;
    status.text = active.length
      ? `$(sync~spin) ${active.length} workflow${active.length > 1 ? 's' : ''} · ${agents} agent${agents === 1 ? '' : 's'}${stalled ? ` $(warning) ${stalled}` : ''}`
      : '$(type-hierarchy) Workflows';
    const md = new vscode.MarkdownString();
    md.appendMarkdown('**Workflow Lens**\n\n');
    for (const r of runs.slice(0, 8)) md.appendMarkdown(`- ${r.name} — ${r.status} · ${r.totals.agentsDone}/${r.totals.agentsTotal}\n`);
    if (showCost() && active.length) {
      const cost = fmtCostShort(sumCosts(active.map((r) => r.totals.cost)));
      if (cost) md.appendMarkdown(`\nActive work so far: ${cost} (estimate at API list prices)\n`);
    }
    status.tooltip = md;
    status.show();
  }

  function updateBadge(runs: RunView[]) {
    const n = runs.filter((r) => r.status === 'running').length;
    view.badge = n ? { value: n, tooltip: `${n} running workflow${n > 1 ? 's' : ''}` } : undefined;
  }

  function notifyTransitions(runs: RunView[]) {
    for (const r of runs) {
      const prev = lastStatus.get(r.runId);
      if (!prev || prev === r.status) continue;
      const cost = showCost() ? fmtCostShort(r.totals.cost) : '';
      const took = (r.startedAt && r.endedAt ? ` in ${fmtDuration(r.endedAt - r.startedAt)}` : '') + (cost ? ` (${cost})` : '');
      const open = 'Open';
      const show = (p: Thenable<string | undefined>) =>
        p.then((c) => c === open && DashboardPanel.show(ctx, store, control, roots(), { runId: r.runId }));
      if (r.status === 'completed') show(vscode.window.showInformationMessage(`Workflow "${r.name}" completed${took}.`, open));
      else if (r.status === 'failed') show(vscode.window.showErrorMessage(`Workflow "${r.name}" failed${r.error ? `: ${r.error.split('\n')[0]}` : ''}.`, open));
      else if (r.status === 'stopped' && prev === 'running') show(vscode.window.showInformationMessage(`Workflow "${r.name}" stopped.`, open));
      else if (r.status === 'stalled') show(vscode.window.showWarningMessage(`Workflow "${r.name}" has had no activity for ${cfg().get<number>('stallMinutes', 10)}+ minutes.`, open));
    }
  }

  // ---------------------------------------------------------------- commands
  const runOf = (arg?: Node | RunView | string): RunView | undefined => {
    if (!arg) return undefined;
    if (typeof arg === 'string') return store.getRun(arg);
    if ('kind' in arg) return store.getRun(arg.run.runId) ?? arg.run;
    return store.getRun(arg.runId) ?? arg;
  };
  const pickRun = async (filter: (r: RunView) => boolean): Promise<RunView | undefined> => {
    const runs = store.getRuns().filter(filter);
    const pick = await vscode.window.showQuickPick(
      runs.map((r) => ({ label: r.name, description: `${r.status} · ${r.runId}`, run: r })),
      { placeHolder: 'Select a workflow run' },
    );
    return pick?.run;
  };
  const manage = (action: ControlAction) => async (arg?: Node | RunView) => {
    const run = runOf(arg) ?? (await pickRun(() => true));
    if (!run) return;
    if (action === 'stop' || action === 'restart') {
      const msg =
        action === 'stop'
          ? `Stop workflow "${run.name}"? Running agents are interrupted; finished agents stay cached so it can be resumed later.`
          : `Restart workflow "${run.name}" from scratch? Cached results are not reused.`;
      const ok = await vscode.window.showWarningMessage(msg, { modal: true }, action === 'stop' ? 'Stop' : 'Restart');
      if (!ok) return;
    }
    if (!run.scriptPath && action !== 'stop') {
      void vscode.window.showWarningMessage(`Workflow Lens: the script for "${run.name}" was not found, so it cannot be ${action}ed.`);
      return;
    }
    await control.send(run, action);
  };

  ctx.subscriptions.push(
    vscode.commands.registerCommand('workflowLens.openDashboard', () => DashboardPanel.show(ctx, store, control, roots())),
    vscode.commands.registerCommand('workflowLens.refresh', () => {
      // refreshNow emits 'change' (trees, status bar and the dashboard) when anything changed.
      if (!store.refreshNow()) onChange();
    }),
    vscode.commands.registerCommand('workflowLens.showRun', (node?: Node) => {
      const run = runOf(node);
      DashboardPanel.show(ctx, store, control, roots(), run ? { runId: run.runId, agentKey: node && 'agent' in node ? node.agent.key : undefined } : undefined);
    }),
    vscode.commands.registerCommand('workflowLens.stopRun', manage('stop')),
    vscode.commands.registerCommand('workflowLens.resumeRun', manage('resume')),
    vscode.commands.registerCommand('workflowLens.restartRun', manage('restart')),
    vscode.commands.registerCommand('workflowLens.openScript', (node?: Node) => {
      const p = runOf(node) && store.paths(runOf(node)!.runId);
      if (p?.script) void vscode.commands.executeCommand('vscode.open', vscode.Uri.file(p.script));
    }),
    vscode.commands.registerCommand('workflowLens.openJournal', (node?: Node) => {
      const p = runOf(node) && store.paths(runOf(node)!.runId);
      if (p) void vscode.commands.executeCommand('vscode.open', vscode.Uri.file(p.journal));
    }),
    vscode.commands.registerCommand('workflowLens.openTranscript', (node?: Node) => {
      if (!node || node.kind !== 'agent') return;
      const f = store.paths(node.run.runId)?.transcript(node.agent.key);
      if (f) void vscode.commands.executeCommand('vscode.open', vscode.Uri.file(f));
    }),
    vscode.commands.registerCommand('workflowLens.revealRun', (node?: Node) => {
      const p = runOf(node) && store.paths(runOf(node)!.runId);
      if (p) void vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(path.dirname(p.journal)));
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('workflowLens')) {
        // setOptions emits 'change' (onChange and the dashboard) when the views changed;
        // otherwise (showCost, notifications, …) the trees still re-render here.
        if (!store.setOptions(storeOpts())) onChange();
      }
    }),
  );
}

export function deactivate() {}
