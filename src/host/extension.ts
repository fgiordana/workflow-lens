import * as path from 'node:path';
import * as vscode from 'vscode';
import type { AgentRef, DefRef, RunStatus, RunView, SkillRef, TaskRef } from '../shared/protocol';
import { WorkflowStore, defaultProjectsDir, parseAgentRef, projectSlug, type StoreSnapshot } from '../data/store';
import { RunNotifier, type RunNotice } from '../data/notify';
import { fmtCostShort, fmtDuration, runLabel } from '../shared/format';
import { bridgeBadge } from '../shared/bridge';
import { DEFAULT_PRICES, buildPriceTable, sumCosts } from '../shared/pricing';
import { ControlClient } from './control';
import { CodeController, registerCodeCommands } from './code';
import { WindowWorktrees } from './windowWorktree';
import { WorktreeLens } from './worktreeLens';
import { addedByLens } from './explorerFolders';
import { windowWorktreeLabel } from '../shared/windowWorktree';
import { DefinitionsModel, DefinitionsTree, definitionsScope, registerDefinitionCommands } from './definitions';
import { DashboardPanel, parseTaskRef, type PanelSelect } from './panel';
import { SkillsModel, SkillsTree, registerSkillCommands } from './skills';
import { HealthModel, setHealthModel } from './health';
import { SessionsHub } from './sessions';
import { followTaskOutput } from './terminal';
import { AgentsTree, TasksTree, type AgentNode, type TaskNode } from './tasks';
import { RunsTree, agentNodeKey, type Node } from './tree';
import type { RunAction } from './bridge';
import { registerCompareCommands } from './compare';
import { LibraryModel, registerLibraryCommands, restartArgs } from './library';
import { registerRemoteCommands } from './remote';
import { registerKillCommands } from './kill';
import { PauseController } from './pause';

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
    maxSessions: cfg().get<number>('maxSessions', 40),
    pricing: pricing(),
  });

  const store = new WorkflowStore(storeOpts());
  // Requests go to the workspace folder of each run's project; the bridge key and claims live in
  // Claude's config folder (the parent of the projects folder, as for live sessions).
  // The hook bridge scripts ship in the extension's bridge/ folder; the installer copies them.
  const control = new ControlClient({
    configDir: () => path.dirname(projectsDir()),
    projectsDir,
    extensionPath: ctx.extensionPath,
    version: String(ctx.extension?.packageJSON?.version ?? '0.0.0'),
    memento: ctx.globalState,
  });
  // Pause and saved progress (records, snapshots, Resume's checks): see ./pause.ts.
  const pauses = new PauseController(store, control, {
    configDir: () => path.dirname(projectsDir()),
    projectsDir,
    showRun: (runId) => showPanel({ section: 'runs', runId }),
  });
  ctx.subscriptions.push(pauses);
  const tree = new RunsTree(store, showCost, (r) => pauses.decorate(r));
  const tasksTree = new TasksTree(store, showCost);
  const agentsTree = new AgentsTree(store, showCost);
  const view = vscode.window.createTreeView('workflowLens.runs', { treeDataProvider: tree, showCollapseAll: true });
  const tasksView = vscode.window.createTreeView('workflowLens.tasks', { treeDataProvider: tasksTree, showCollapseAll: true });
  const agentsView = vscode.window.createTreeView('workflowLens.agents', { treeDataProvider: agentsTree, showCollapseAll: true });
  // Subagent definitions: files are watched by the model; plugins are rescanned when the view shows.
  const defs = new DefinitionsModel(store, () => definitionsScope(workspaceRoot, projectsDir()));
  const defsTree = new DefinitionsTree(defs, showCost);
  const defsView = vscode.window.createTreeView('workflowLens.definitions', { treeDataProvider: defsTree, showCollapseAll: true });
  defsView.onDidChangeVisibility((e) => e.visible && defs.scan(), null, ctx.subscriptions);
  // Skills: the same, with the transcripts' activations as usage.
  const skills = new SkillsModel(store, () => definitionsScope(workspaceRoot, projectsDir()));
  const skillsTree = new SkillsTree(skills, showCost);
  const skillsView = vscode.window.createTreeView('workflowLens.skills', { treeDataProvider: skillsTree, showCollapseAll: true });
  skillsView.onDidChangeVisibility((e) => e.visible && skills.scan(), null, ctx.subscriptions);
  // The Code section (pull requests and commits, worktrees, storage): works only while it shows.
  const code = new CodeController(store, {
    projectsDir,
    workspaceFolders: () => vscode.workspace.workspaceFolders?.map((f) => f.uri.fsPath) ?? [],
    onWorktreesChanged: () => {
      void WorktreeLens.instance?.index.refresh(true);
      void WorktreeLens.instance?.explorer.reconcile();
    },
  });
  ctx.subscriptions.push(code);
  // Whether this window is a linked git worktree (the sidebar header and the status bar tooltip say so).
  // Worktrees Workflow Lens added to the Explorer are left out: this window is not "in" them.
  const windowWorktrees = new WindowWorktrees((folder) => addedByLens(ctx.workspaceState, folder));
  ctx.subscriptions.push(windowWorktrees);
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  status.command = 'workflowLens.openDashboard';
  ctx.subscriptions.push(view, tasksView, agentsView, defsView, defs, skillsView, skills, status, control, { dispose: () => store.dispose() });
  const refreshTrees = () => {
    tree.refresh();
    tasksTree.refresh();
    agentsTree.refresh();
    defsTree.refreshUsage();
    skillsTree.refreshUsage();
  };

  const roots = () => [
    ...(vscode.workspace.workspaceFolders?.map((f) => f.uri) ?? []),
    vscode.Uri.file(projectsDir()),
  ];

  // ---------------------------------------------------------------- live updates
  // Once per real transition: the first snapshot only primes it, and a run that keeps going quiet
  // and waking up is reported stalled at most once per cooldown (see RunNotifier).
  const transitions = new RunNotifier();
  const onChange = () => {
    refreshTrees();
    const snap = store.getSnapshot();
    updateStatusBar(snap);
    updateBadges(snap);
    const notices = transitions.update(snap.runs);
    if (cfg().get<boolean>('notifications', true)) notifyTransitions(notices);
  };
  store.on('change', onChange);
  // Request states and the bridge's health (settings files changed, install, update).
  ctx.subscriptions.push(control.onDidChange(() => updateStatusBar(store.getSnapshot())));
  ctx.subscriptions.push(
    pauses.onDidChange(() => {
      tree.refresh();
      updateStatusBar(store.getSnapshot());
    }),
  );
  ctx.subscriptions.push(windowWorktrees.onDidChange(() => updateStatusBar(store.getSnapshot())));
  store.start();
  onChange();
  // Elapsed times in the trees tick while something runs.
  const ticker = setInterval(() => {
    const snap = store.getSnapshot();
    if (snap.runs.some((r) => r.status === 'running')) tree.refresh();
    if (snap.tasks.some((t) => t.status === 'running')) tasksTree.refresh();
    if (snap.agents.some((a) => a.status === 'running')) agentsTree.refresh();
  }, 10_000);
  ctx.subscriptions.push({ dispose: () => clearInterval(ticker) });

  const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

  function updateStatusBar(snap: StoreSnapshot) {
    const runs = snap.runs;
    const active = runs.filter((r) => r.status === 'running' || r.status === 'stalled');
    const tasks = snap.tasks.filter((t) => t.status === 'running').length;
    const loose = snap.agents.filter((a) => a.status === 'running');
    const agents = active.reduce((n, r) => n + r.agents.filter((a) => a.status === 'running').length, 0) + loose.length;
    if (!runs.length && !snap.tasks.length && !snap.agents.length) {
      status.hide();
      return;
    }
    const stalled = active.filter((r) => r.status === 'stalled').length;
    const parts = [active.length ? plural(active.length, 'workflow') : '', agents ? plural(agents, 'agent') : '', tasks ? plural(tasks, 'task') : ''].filter(Boolean);
    status.text = parts.length ? `$(sync~spin) ${parts.join(' · ')}${stalled ? ` $(warning) ${stalled}` : ''}` : '$(type-hierarchy) Workflows';
    const md = new vscode.MarkdownString();
    // Icons on before any text is appended, so appendText escapes them in names and reasons.
    md.supportThemeIcons = true;
    md.appendMarkdown('**Workflow Lens**\n\n');
    for (const r of runs.slice(0, 8)) {
      // Run names come from workflow scripts: text, never markdown (the tooltip enables one command link).
      md.appendMarkdown('- ');
      md.appendText(`${r.name} — ${runLabel(pauses.decorate(r))} · ${r.totals.agentsDone}/${r.totals.agentsTotal}`);
      md.appendMarkdown('\n');
    }
    const paused = pauses.pausedCount();
    if (paused) md.appendMarkdown(`\n$(debug-pause) ${plural(paused, 'paused run')} with saved progress\n`);
    if (loose.length || tasks) md.appendMarkdown(`\n${plural(loose.length, 'agent')} and ${plural(tasks, 'background task')} running outside workflows\n`);
    if (showCost() && (active.length || loose.length)) {
      const cost = fmtCostShort(sumCosts([...active.map((r) => r.totals.cost), ...loose.map((a) => a.cost)]));
      if (cost) md.appendMarkdown(`\nActive work so far: ${cost} (estimate at API list prices)\n`);
    }
    const bridge = control.bridgeInfo();
    if (bridge.state && bridge.state !== 'installed') {
      const badge = bridgeBadge(bridge);
      md.appendMarkdown(`\n---\n\n$(${badge.icon}) `);
      md.appendText(`Hook bridge ${bridge.state}${bridge.reason ? `: ${bridge.reason}` : ''}. `);
      md.appendMarkdown(`[${badge.verb} the hook bridge…](command:workflowLens.installBridge)\n`);
    }
    if (bridge.warning) {
      md.appendMarkdown(`\n${bridge.state === 'installed' ? '---\n\n' : ''}$(info) `);
      md.appendText(`Hook bridge: ${bridge.warning}.`);
      md.appendMarkdown('\n');
    }
    const wts = windowWorktrees.views();
    if (wts.length) {
      md.appendMarkdown('\n---\n\n$(git-branch) ');
      md.appendText(`This window: ${wts.map(windowWorktreeLabel).join('; ')}`);
      md.appendMarkdown('\n');
    }
    md.isTrusted = { enabledCommands: ['workflowLens.installBridge'] };
    status.tooltip = md;
    status.show();
  }

  function updateBadges(snap: StoreSnapshot) {
    const n = snap.runs.filter((r) => r.status === 'running').length;
    view.badge = n ? { value: n, tooltip: `${plural(n, 'running workflow')}` } : undefined;
    const t = snap.tasks.filter((x) => x.status === 'running').length;
    tasksView.badge = t ? { value: t, tooltip: `${plural(t, 'running background task')}` } : undefined;
    const a = snap.agents.filter((x) => x.status === 'running').length;
    agentsView.badge = a ? { value: a, tooltip: `${plural(a, 'running agent')}` } : undefined;
  }

  function notifyTransitions(notices: RunNotice[]) {
    for (const { run: r, kind } of notices) {
      const cost = showCost() ? fmtCostShort(r.totals.cost) : '';
      const took = (r.startedAt && r.endedAt ? ` in ${fmtDuration(r.endedAt - r.startedAt)}` : '') + (cost ? ` (${cost})` : '');
      const open = 'Open';
      const show = (p: Thenable<string | undefined>) =>
        p.then((c) => c === open && showPanel({ section: 'runs', runId: r.runId }));
      if (kind === 'completed') show(vscode.window.showInformationMessage(`Workflow "${r.name}" completed${took}.`, open));
      else if (kind === 'failed') show(vscode.window.showErrorMessage(`Workflow "${r.name}" failed${r.error ? `: ${r.error.split('\n')[0]}` : ''}.`, open));
      else if (kind === 'stopped' && !pauses.takeStoppedToast(r.runId)) show(vscode.window.showInformationMessage(`Workflow "${r.name}" stopped.`, open));
      else if (kind === 'stalled') show(vscode.window.showWarningMessage(`Workflow "${r.name}" has had no activity for ${cfg().get<number>('stallMinutes', 10)}+ minutes.`, open));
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
  const showPanel = (sel?: PanelSelect) => DashboardPanel.show(ctx, store, control, defs, skills, roots(), sel);
  registerDefinitionCommands(ctx, defs, (def?: DefRef) => showPanel({ section: 'defs', def }));
  registerSkillCommands(ctx, skills, (skill?: SkillRef) => showPanel({ section: 'skills', skill }));
  // Sessions of every project (waiting alerts, the Sessions section) and spend (the Spend section, budgets).
  const sessions = new SessionsHub(ctx, {
    configDir: () => path.dirname(projectsDir()),
    projectsDir,
    prices: () => store.priceTable,
    showCost,
    showPanel: (section) => showPanel({ section }),
  });
  DashboardPanel.sessions = sessions;
  // The worktree explorer: Show / Hide in Explorer, the Worktree changes view, workflowLens.worktrees.autoShow.
  const worktreeLens = new WorktreeLens(ctx, {
    store,
    liveSessions: () => sessions.liveViews(),
    watchSessions: (onUpdate) => {
      const alive = sessions.keepAlive();
      const sub = sessions.onDidChangeLive(onUpdate);
      return { dispose: () => (sub.dispose(), alive.dispose()) };
    },
  });
  ctx.subscriptions.push(worktreeLens);
  ctx.subscriptions.push(
    sessions,
    vscode.commands.registerCommand('workflowLens.showWaitingSessions', () => sessions.pickWaiting()),
    vscode.commands.registerCommand('workflowLens.showSessions', () => showPanel({ section: 'sessions' })),
    vscode.commands.registerCommand('workflowLens.showSpend', () => showPanel({ section: 'spend' })),
  );
  // Health (Problems / Hooks / MCP): transcripts are scanned only while the dashboard shows the section.
  const health = new HealthModel({ projectsDir, configDir: () => path.dirname(projectsDir()), folders: () => (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath) });
  setHealthModel(health);
  ctx.subscriptions.push(health, { dispose: () => setHealthModel(undefined) }, vscode.commands.registerCommand('workflowLens.showHealth', () => showPanel({ section: 'health' })));
  ctx.subscriptions.push(vscode.commands.registerCommand('workflowLens.showContext', () => showPanel({ section: 'context' })));
  // Block 5: the Library (scanned only while the dashboard shows it), Stop for tasks and agents, comparing runs.
  const library = new LibraryModel(store, () => path.dirname(projectsDir()), projectsDir);
  DashboardPanel.library = library;
  ctx.subscriptions.push(library);
  registerLibraryCommands(ctx, library, store, control);
  registerRemoteCommands(ctx, store, control);
  registerKillCommands(ctx, store, () => path.dirname(projectsDir()));
  registerCompareCommands(ctx, store, (runIds) => showPanel({ section: 'runs', runId: runIds[0] }).compare(runIds));
  registerCodeCommands(ctx, code, () => showPanel({ section: 'code' }));
  /** Agent reference of a tree node (any of the three trees) or a reference passed directly. */
  const refOf = (arg?: Node | AgentNode | AgentRef): AgentRef | undefined => {
    if (!arg || typeof arg !== 'object') return undefined;
    if ('scope' in arg) return parseAgentRef(arg);
    if (arg.kind === 'agent' && 'run' in arg) {
      return arg.nested ? { scope: 'session', sessionId: arg.run.sessionId, agentId: arg.agent.agentId } : { scope: 'run', runId: arg.run.runId, agentKey: arg.agent.key };
    }
    if (arg.kind === 'agent' && 'sessionId' in arg.agent) return { scope: 'session', sessionId: arg.agent.sessionId, agentId: arg.agent.agentId };
    return undefined;
  };
  const taskOf = (arg?: TaskNode | TaskRef): TaskRef | undefined => {
    if (!arg || typeof arg !== 'object') return undefined;
    if ('kind' in arg) return arg.kind === 'task' ? { sessionId: arg.task.sessionId, taskId: arg.task.id } : undefined;
    return parseTaskRef(arg);
  };
  const pickTask = async (): Promise<TaskRef | undefined> => {
    const tasks = store.getSnapshot().tasks;
    const pick = await vscode.window.showQuickPick(
      tasks.map((t) => ({ label: t.description || t.command?.split('\n')[0] || t.id, description: `${t.status} · ${t.id}`, ref: { sessionId: t.sessionId, taskId: t.id } })),
      { placeHolder: 'Select a background task' },
    );
    return pick?.ref;
  };

  const manage = (action: RunAction) => async (arg?: Node | RunView) => {
    const run = runOf(arg) ?? (await pickRun(() => true));
    if (!run) return;
    // Restart passes the args of the run's last launch again (they are in the session transcript).
    const again = action === 'restart' ? restartArgs(store, run) : undefined;
    // While a Pause saves the run's progress, Resume and Restart wait (they would race the save).
    if ((action === 'resume' || action === 'restart') && pauses.isPausing(run.runId)) {
      vscode.window.setStatusBarMessage(`Workflow Lens: saving the progress of "${run.name}"… ${action === 'resume' ? 'Resume' : 'Restart'} is available in a moment.`, 5000);
      return;
    }
    if (action === 'stop') {
      const instead = 'Pause Instead';
      const ok = await vscode.window.showWarningMessage(
        `Stop workflow "${run.name}"?`,
        {
          modal: true,
          detail: "Running agents are interrupted; finished agents stay cached so it can be resumed later. The interrupted agents' edits stay in the working tree, unsaved. Pause stops it too, and first saves their edits in a private snapshot with a summary.",
        },
        'Stop',
        instead,
      );
      if (!ok) return;
      if (ok === instead) return pauses.pause(run);
    } else if (action === 'restart') {
      const msg = `Restart workflow "${run.name}" from scratch? Cached results are not reused.`;
      const verb = again?.tooLarge ? 'Restart Without Args' : 'Restart';
      const detail = [again?.note, pauses.restartNote(run.runId)].filter(Boolean).join('\n\n');
      const ok = await vscode.window.showWarningMessage(msg, { modal: true, ...(detail ? { detail } : {}) }, verb);
      if (!ok) return;
    }
    if (!run.scriptPath && action !== 'stop') {
      void vscode.window.showWarningMessage(`Workflow Lens: the script for "${run.name}" was not found, so it cannot be ${action}ed.`);
      return;
    }
    // Resume: the owner session, then saved progress (files put back or set aside; see PauseController.beforeResume).
    if (action === 'resume' && !(await pauses.beforeResume(run))) return;
    await control.send(run, action, again?.args !== undefined ? { args: again.args } : {});
  };

  ctx.subscriptions.push(
    vscode.commands.registerCommand('workflowLens.openDashboard', () => showPanel()),
    vscode.commands.registerCommand('workflowLens.refresh', () => {
      // refreshNow emits 'change' (trees, status bar and the dashboard) when anything changed.
      if (!store.refreshNow()) onChange();
      defs.scan();
      skills.scan();
    }),
    vscode.commands.registerCommand('workflowLens.showRun', (node?: Node) => {
      const run = runOf(node);
      showPanel(run ? { section: 'runs', runId: run.runId, agentKey: node && node.kind === 'agent' ? agentNodeKey(node) : undefined } : undefined);
    }),
    vscode.commands.registerCommand('workflowLens.showTask', async (arg?: TaskNode | TaskRef) => {
      const task = taskOf(arg) ?? (await pickTask());
      if (task) showPanel({ section: 'tasks', task });
    }),
    vscode.commands.registerCommand('workflowLens.openTaskOutput', async (arg?: TaskNode | TaskRef) => {
      const task = taskOf(arg) ?? (await pickTask());
      if (!task) return;
      const f = store.taskOutputPath(task.sessionId, task.taskId);
      if (f) void vscode.commands.executeCommand('vscode.open', vscode.Uri.file(f));
      else void vscode.window.showWarningMessage('Workflow Lens: this task has no output file (it was never written, was cleaned up, or is not a plain file).');
    }),
    vscode.commands.registerCommand('workflowLens.followTaskOutput', async (arg?: TaskNode | TaskRef, opts?: unknown) => {
      const task = taskOf(arg) ?? (await pickTask());
      if (!task) return;
      const f = store.taskOutputPath(task.sessionId, task.taskId);
      if (!f) {
        void vscode.window.showWarningMessage('Workflow Lens: this task has no output file (it was never written, was cleaned up, or is not a plain file).');
        return;
      }
      // From the dashboard, a boolean says where to start; from a menu the second argument is something else.
      let fromStart: boolean | undefined = opts && typeof opts === 'object' && !Array.isArray(opts) && typeof (opts as { fromStart?: unknown }).fromStart === 'boolean' ? (opts as { fromStart: boolean }).fromStart : undefined;
      if (fromStart === undefined) {
        const pick = await vscode.window.showQuickPick(
          [
            { label: 'Last 64 KB, then follow', description: 'default', fromStart: false },
            { label: 'From the beginning, then follow', fromStart: true },
          ],
          { title: 'Follow task output in a terminal', placeHolder: 'Where to start' },
        );
        if (!pick) return;
        fromStart = pick.fromStart;
      }
      followTaskOutput(store, task, f, fromStart);
    }),
    vscode.commands.registerCommand('workflowLens.showAgent', (arg?: AgentNode | AgentRef) => {
      const ref = refOf(arg);
      if (ref) showPanel(ref.scope === 'run' ? { section: 'runs', runId: ref.runId, agentKey: ref.agentKey } : { section: 'agents', ref });
      else showPanel({ section: 'agents' });
    }),
    vscode.commands.registerCommand('workflowLens.installBridge', (arg?: unknown) =>
      control.installBridge({ update: !!arg && typeof arg === 'object' && (arg as { update?: unknown }).update === true }),
    ),
    vscode.commands.registerCommand('workflowLens.uninstallBridge', () => control.uninstallBridge()),
    vscode.commands.registerCommand('workflowLens.pauseRun', async (arg?: Node | RunView) => {
      const run = runOf(arg) ?? (await pickRun((r) => r.status === 'running' || r.status === 'stalled'));
      if (run) await pauses.pause(run);
    }),
    vscode.commands.registerCommand('workflowLens.saveRunProgress', async (arg?: Node | RunView) => {
      const run = runOf(arg) ?? (await pickRun((r) => !!r.interrupted));
      if (run) await pauses.saveNow(run, { manual: true });
    }),
    vscode.commands.registerCommand('workflowLens.restoreSetAsideFiles', async (arg?: Node | RunView) => {
      await pauses.restoreSetAsideFiles(runOf(arg)?.runId);
    }),
    vscode.commands.registerCommand('workflowLens.deleteRunProgress', async (arg?: Node | RunView) => {
      const run = runOf(arg) ?? (await pickRun((r) => !!pauses.record(r.runId)));
      if (run) await pauses.deleteProgress(run);
    }),
    vscode.commands.registerCommand('workflowLens.openRunProgressSummary', async (arg?: Node | RunView) => {
      const run = runOf(arg) ?? (await pickRun((r) => !!pauses.record(r.runId)));
      if (run) await pauses.openSummary(run.runId);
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
    vscode.commands.registerCommand('workflowLens.openTranscript', (arg?: Node | AgentNode | AgentRef) => {
      const ref = refOf(arg);
      const f = ref ? store.transcriptFor(ref) : undefined;
      if (f) void vscode.commands.executeCommand('vscode.open', vscode.Uri.file(f));
    }),
    vscode.commands.registerCommand('workflowLens.revealRun', (node?: Node) => {
      const p = runOf(node) && store.paths(runOf(node)!.runId);
      if (p) void vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(path.dirname(p.journal)));
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('workflowLens')) {
        // Only settings the store reads go to it, and it re-reads only what it must; it emits
        // 'change' (onChange and the dashboard) when the views changed. Others (showCost,
        // notifications, bridge, …) only re-render here.
        const forStore = WorkflowStore.SETTINGS.some((k) => e.affectsConfiguration(`workflowLens.${k}`));
        if (!forStore || !store.setOptions(storeOpts())) onChange();
        if (e.affectsConfiguration('workflowLens.claudeProjectsDir')) {
          pauses.rewatch();
          pauses.reload();
          defs.reconfigure();
          skills.reconfigure();
        } else {
          defs.scan();
          skills.scan();
        }
        defsTree.refresh();
        skillsTree.refresh();
        sessions.reconfigure();
      }
    }),
  );
}

export function deactivate() {}
