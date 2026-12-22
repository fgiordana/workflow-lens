// Dashboard webview panel: owns the HTML (strict CSP), relays state, agent details and task
// output, and executes webview requests after validating them. Webview messages are untrusted:
// ids are checked against strict patterns and resolved in the store; paths are never taken
// from the webview except for openFile, which is checked against the selected agent's files
// and the workspace.
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { PAUSE_OPS, sameRef, type AgentDetail, type AgentRef, type DefRef, type HostToWebview, type Section, type SkillRef, type TaskRef, type WebviewToHost } from '../shared/protocol';
import { RequestsReader, parseRequestLimit } from '../data/requests';
import { RUN_ID_RE, SESSION_ID_RE, TASK_ID_RE, parseAgentRef, runStateView, type WorkflowStore } from '../data/store';
import { OUTPUT_MAX_BYTES, parseOutputBytes, readOutputTail, readOutputWindow } from '../data/output';
import type { ControlClient } from './control';
import { parseDefRef } from '../shared/definitions';
import type { DefinitionsModel } from './definitions';
import { SKILL_ACTION_COMMAND, parseSkillAction } from '../shared/skills';
import type { SkillsModel } from './skills';
import { attachHealth, onHealthMessage } from './health';
import type { SessionsHub } from './sessions';
import { ContextController } from './context';
import type { LibraryModel } from './library';
import { parseLibraryAction } from '../shared/library';
import { CodeController } from './code';
import { WindowWorktrees } from './windowWorktree';
import { WorktreeLens } from './worktreeLens';
import { PauseController } from './pause';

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

/** The most text one copy request may put on the clipboard (a full-output view is up to 8 MB). */
const MAX_COPY_CHARS = 10_000_000;
const OUTPUT_POLL_MS = 2000;
/** The output-rate estimate looks back over this long. */
const RATE_WINDOW_MS = 30_000;

export class DashboardPanel implements vscode.Disposable {
  static current?: DashboardPanel;
  /** Sessions across projects and spend (set by the extension); the panel forwards their messages. */
  static sessions?: SessionsHub;
  /** The Workflows section's Library (set once at activation). */
  static library?: LibraryModel;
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
  /** Full-output mode: how much of the end of the selected task's output the webview asked for. */
  private fullBytes: number | null = null;
  private lastFull = '';
  private lastEventsJson = '';
  /** Recent (time, size) samples of the selected task's output, for its rate. */
  private samples: Array<{ t: number; size: number }> = [];
  /** The Requests tab's agent: its transcript is read only while the tab is open. */
  private requests?: { ref: AgentRef; reader: RequestsReader; limit: number; last: string; prices: unknown; timer?: NodeJS.Timeout };
  /** The Context section (instruction files, memory, effective settings): computed only while it is open. */
  private readonly context: ContextController;
  /** The Library is shown in the webview; the last view sent. */
  private libraryShown = false;
  private lastLibraryJson = '';
  private pendingCompare?: [string, string];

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
    this.context = new ContextController((m) => this.post(m), () => this.panel.visible);
    this.disposables.push(this.context, this.panel.onDidChangeViewState(() => this.context.panelVisibilityChanged()));
    this.panel.webview.onDidReceiveMessage((m) => this.onMessage(m as WebviewToHost), null, this.disposables);
    store.on('change', this.onStoreChange);
    this.disposables.push({ dispose: () => store.off('change', this.onStoreChange) });
    this.disposables.push(control.onDidChange(() => this.scheduleState(0)));
    if (WindowWorktrees.instance) this.disposables.push(WindowWorktrees.instance.onDidChange(() => this.scheduleState(0)));
    if (WorktreeLens.instance) this.disposables.push(WorktreeLens.instance.onDidChange(() => this.scheduleState(0)));
    if (PauseController.instance) this.disposables.push(PauseController.instance.onDidChange(() => this.scheduleState(0)));
    this.disposables.push(defs.onDidChange(() => this.sendDefinitions(false)));
    this.disposables.push(skills.onDidChange(() => this.sendSkills(false)));
    if (DashboardPanel.sessions) this.disposables.push(DashboardPanel.sessions.attach((msg) => this.ready && this.post(msg)));
    this.disposables.push(attachHealth(this.panel, (view) => this.post({ type: 'health', view })));
    const library = DashboardPanel.library;
    if (library) {
      this.disposables.push(library.onDidChange(() => this.sendLibrary(false)), { dispose: () => library.setVisible(false) });
      // The Library is scanned only while it is on screen (not while the panel is behind another tab).
      this.panel.onDidChangeViewState((e) => library.setVisible(this.libraryShown && e.webviewPanel.visible), null, this.disposables);
    }
    // The Code section's data comes from its controller (computed only while a Code tab shows).
    const code = CodeController.instance;
    if (code) this.disposables.push(code.attach({ post: (u) => this.post({ type: 'code', ...u }), visible: () => this.panel.visible, onDidChangeVisibility: this.panel.onDidChangeViewState }));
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
    this.stopRequests();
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

  /** Shows the comparison of two runs. */
  compare(runIds: [string, string]) {
    if (!this.ready) {
      this.pendingCompare = runIds;
      return;
    }
    this.post({ type: 'compare', runIds });
  }

  /** The Library, while the webview shows it, when it changed. */
  private sendLibrary(force: boolean) {
    const view = this.libraryShown ? DashboardPanel.library?.view() : undefined;
    if (!this.ready || !view) return;
    const json = JSON.stringify(view);
    if (!force && json === this.lastLibraryJson) return;
    this.lastLibraryJson = json;
    this.post({ type: 'library', view });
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
      this.sendTaskEvents(false);
      this.pumpRequests();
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
      // With saved progress and a Pause in progress (PauseController.decorate).
      runs: snap.runs.map((r) => runStateView(PauseController.instance?.decorate(r) ?? r)),
      // Without the Monitor event logs: the selected task's come in taskEvents.
      tasks: snap.tasks.map(({ eventLog: _log, ...t }) => t),
      agents: snap.agents,
      sessions: snap.sessions,
      requests: this.control.list(),
      bridge: this.control.bridgeInfo(),
      showCost,
      now: Date.now(),
      windowWorktrees: WindowWorktrees.instance?.views() ?? [],
      worktreeLinks: WorktreeLens.instance?.links() ?? [],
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
    if (st) this.sample(st.size);
    if (!force && key === this.lastOutput) return;
    this.lastOutput = key;
    this.sendFullOutput(force);
    const base = { type: 'taskOutput' as const, sessionId: sel.sessionId, taskId: sel.taskId };
    if (!file || !st) {
      this.post({ ...base, text: '', size: 0, truncated: false, error: 'No output file: it was never written, was cleaned up, or is not a plain file.' });
      return;
    }
    try {
      this.post({ ...base, ...readOutputTail(file, max), mtime: st.mtimeMs, rate: this.rate() });
    } catch (e) {
      this.post({ ...base, text: '', size: st.size, truncated: false, error: `Could not read the output: ${(e as Error).message}` });
    }
  }

  /** Notes the output size over time (the selected task only) for the bytes-per-second figure. */
  private sample(size: number) {
    const t = Date.now();
    const last = this.samples[this.samples.length - 1];
    if (last && last.t === t) return;
    if (last && size < last.size) this.samples = []; // truncated or replaced
    this.samples.push({ t, size });
    while (this.samples.length > 2 && t - this.samples[1].t > RATE_WINDOW_MS) this.samples.shift();
  }

  /** Bytes per second the output grew by over the last half minute; undefined without two samples. */
  private rate(): number | undefined {
    const a = this.samples[0];
    const b = this.samples[this.samples.length - 1];
    return a && b && b.t > a.t ? Math.max(0, (b.size - a.size) / ((b.t - a.t) / 1000)) : undefined;
  }

  /** Full-output mode: the raw end of the file, as far back as the webview asked (re-sent when the file changes). */
  private sendFullOutput(force: boolean) {
    const sel = this.selectedTask;
    const bytes = this.fullBytes;
    if (!this.ready || !sel || bytes === null) return;
    const file = this.store.taskOutputPath(sel.sessionId, sel.taskId);
    const base = { type: 'taskOutputFull' as const, sessionId: sel.sessionId, taskId: sel.taskId, maxBytes: OUTPUT_MAX_BYTES };
    if (!file) {
      this.post({ ...base, text: '', size: 0, from: 0, capped: false, error: 'No output file: it was never written, was cleaned up, or is not a plain file.' });
      return;
    }
    try {
      const w = readOutputWindow(file, bytes);
      const key = `${sel.sessionId}/${sel.taskId}/${bytes}/${w.size}/${w.from}`;
      if (!force && key === this.lastFull) return;
      this.lastFull = key;
      this.post({ ...base, ...w });
    } catch (e) {
      this.post({ ...base, text: '', size: 0, from: 0, capped: false, error: `Could not read the output: ${(e as Error).message}` });
    }
  }

  /** The selected Monitor's events, when they changed. */
  private sendTaskEvents(force: boolean) {
    const sel = this.selectedTask;
    if (!this.ready || !sel) return;
    const t = this.store.getTask(sel.sessionId, sel.taskId);
    if (!t || t.kind !== 'monitor') return;
    const events = t.eventLog ?? [];
    const dropped = t.eventsDropped ?? 0;
    const json = `${sel.sessionId}/${sel.taskId}/${dropped}/${events.length}/${events[events.length - 1]?.at ?? ''}/${events[events.length - 1]?.text.length ?? ''}`;
    if (!force && json === this.lastEventsJson) return;
    this.lastEventsJson = json;
    this.post({ type: 'taskEvents', sessionId: sel.sessionId, taskId: sel.taskId, events, dropped });
  }

  // ---------------------------------------------------------------- requests (on demand)

  private stopRequests() {
    if (this.requests?.timer) clearTimeout(this.requests.timer);
    this.requests = undefined;
  }

  /**
   * Reads the next slice of the Requests tab's transcript and sends the list when it changed. A
   * file bigger than a slice takes several steps, a few milliseconds apart.
   */
  private pumpRequests() {
    const r = this.requests;
    if (!r || !this.ready || r.timer) return;
    const prices = this.store.priceTable;
    const repriced = r.prices !== prices;
    if (repriced) {
      r.reader.reprice(prices);
      r.prices = prices;
    }
    const read = r.reader.step();
    // Nothing new in the file, and the same prices and page as the last list sent: nothing to do.
    if (!read && !repriced && r.last !== '' && !r.reader.loading) return;
    const view = r.reader.view(r.limit);
    const json = JSON.stringify(view);
    if (json !== r.last) {
      r.last = json;
      this.post({ type: 'agentRequests', ref: r.ref, view });
    }
    if (r.reader.loading) {
      r.timer = setTimeout(() => {
        if (this.requests === r) {
          r.timer = undefined;
          this.pumpRequests();
        }
      }, 10);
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
        this.context.reset();
        if (this.pendingSelect) {
          this.post({ type: 'select', ...this.pendingSelect });
          this.pendingSelect = undefined;
        }
        if (this.pendingCompare) {
          this.post({ type: 'compare', runIds: this.pendingCompare });
          this.pendingCompare = undefined;
        }
        this.sendLibrary(true);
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
        this.lastFull = '';
        this.lastEventsJson = '';
        this.fullBytes = null;
        this.samples = [];
        this.stopOutputPoll();
        if (!ref) break;
        this.sendOutput(true);
        this.sendTaskEvents(true);
        if (this.store.getTask(ref.sessionId, ref.taskId)?.status === 'running') this.startOutputPoll();
        break;
      }
      case 'loadTaskOutput': {
        // Full-output mode for the selected task only: a whole number of pages up to the cap.
        const ref = parseTaskRef(m);
        const sel = this.selectedTask;
        if (!ref || !sel || ref.sessionId !== sel.sessionId || ref.taskId !== sel.taskId) break;
        this.fullBytes = parseOutputBytes((m as { bytes?: unknown }).bytes);
        this.lastFull = '';
        if (this.fullBytes !== null) this.sendFullOutput(true);
        break;
      }
      case 'followTaskOutput': {
        const ref = parseTaskRef(m);
        if (ref) void vscode.commands.executeCommand('workflowLens.followTaskOutput', ref, { fromStart: (m as { fromStart?: unknown }).fromStart === true });
        break;
      }
      case 'selectRequests': {
        const ref = parseAgentRef(m.ref);
        const limit = parseRequestLimit(m.limit);
        const file = ref && (ref.scope !== 'run' || this.store.getRun(ref.runId)) ? this.store.transcriptFor(ref) : undefined;
        if (!ref || !file) {
          this.stopRequests();
          if (ref) this.post({ type: 'agentRequests', ref, view: null });
          break;
        }
        const cur = this.requests;
        if (cur && sameRef(cur.ref, ref) && cur.reader.file === file) {
          cur.limit = limit;
          cur.last = '';
        } else {
          this.stopRequests();
          this.requests = { ref, reader: new RequestsReader(file, this.store.priceTable), limit, last: '', prices: this.store.priceTable };
        }
        this.pumpRequests();
        break;
      }
      case 'openTaskOutput': {
        const ref = parseTaskRef(m);
        if (ref) void vscode.commands.executeCommand('workflowLens.openTaskOutput', ref);
        break;
      }
      case 'action':
        if (run && (m.action === 'stop' || m.action === 'resume' || m.action === 'restart' || m.action === 'pause')) {
          void vscode.commands.executeCommand(`workflowLens.${m.action}Run`, { kind: 'run', run });
        }
        break;
      case 'pauseOp': {
        // Only a known op on a tracked run; the path and key are matched against the run's record by the controller.
        const op = (m as { op?: unknown }).op;
        const p = (m as { path?: unknown }).path;
        const key = (m as { key?: unknown }).key;
        if (run && typeof op === 'string' && (PAUSE_OPS as readonly string[]).includes(op)) {
          void PauseController.instance?.op(run.runId, op as (typeof PAUSE_OPS)[number], {
            ...(typeof p === 'string' && p.length <= 1024 ? { path: p } : {}),
            ...(typeof key === 'string' && key.length <= 256 ? { key } : {}),
          });
        }
        break;
      }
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
        if (typeof m.text === 'string') void vscode.env.clipboard.writeText(m.text.slice(0, MAX_COPY_CHARS));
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
      case 'watchSessions':
      case 'watchSpend':
      case 'sessionAction':
        // The hub validates these fields itself and re-resolves sessions by id.
        DashboardPanel.sessions?.handle(m);
        break;
      case 'healthView':
      case 'healthAction':
        // Validated and resolved by the Health model (src/host/health.ts).
        onHealthMessage(m);
        break;
      case 'contextView':
      case 'contextAction':
        // Validated field by field, and every id re-resolved in a fresh scan, by the controller.
        this.context.onMessage(m);
        break;
      // Block 5: stop tasks and agents, the Library, comparing runs. Only validated ids go on; the
      // commands resolve them again (store, latest Library scan) and confirm.
      case 'stopTask': {
        const ref = parseTaskRef(m);
        if (ref) void vscode.commands.executeCommand('workflowLens.stopTask', ref);
        break;
      }
      case 'stopAgent': {
        const ref = parseAgentRef({ scope: 'session', sessionId: (m as { sessionId?: unknown }).sessionId, agentId: (m as { agentId?: unknown }).agentId });
        if (ref) void vscode.commands.executeCommand('workflowLens.stopAgent', ref);
        break;
      }
      case 'killTask': {
        const ref = parseTaskRef(m);
        if (ref) void vscode.commands.executeCommand('workflowLens.killTask', ref);
        break;
      }
      case 'libraryVisible': {
        const lib = DashboardPanel.library;
        const on = m.visible === true;
        this.libraryShown = false;
        lib?.setVisible(on && this.panel.visible); // scans when it becomes visible
        this.libraryShown = on;
        this.sendLibrary(true);
        break;
      }
      case 'libraryAction': {
        const a = parseLibraryAction(m);
        if (a) void vscode.commands.executeCommand('workflowLens.libraryAction', a.action, a.scriptId, a.otherId);
        break;
      }
      case 'compareRuns':
        if (run) void vscode.commands.executeCommand('workflowLens.compareRuns', run.runId);
        break;
      case 'diffRuns': {
        const ids = (m as { runIds?: unknown }).runIds;
        if (Array.isArray(ids) && ids.length === 2 && ids.every((x) => typeof x === 'string' && RUN_ID_RE.test(x)) && (m.what === 'result' || m.what === 'logs')) {
          void vscode.commands.executeCommand('workflowLens.diffRuns', ids[0], ids[1], m.what);
        }
        break;
      }
      case 'code':
        // Validated and re-resolved by the controller (parseCodeRequest).
        CodeController.instance?.onMessage(m);
        break;
      case 'worktreeLens':
        // Validated (parseWorktreeLensMsg) and re-resolved from a fresh git listing.
        void WorktreeLens.instance?.onMessage(m);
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
