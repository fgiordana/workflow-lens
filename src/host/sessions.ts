// Sessions across projects and spend in VS Code: one model (SessionsMonitor + SpendIndex) shared by
// the "waiting for you" status bar item and notifications, the dashboard's Sessions and Spend
// sections, and the budget notifications. Work is done only while something needs it: open sessions
// are polled while alerts are on or the dashboard is open; the all-projects spend index is read
// while the Sessions or Spend section is shown, or (slowly) while a budget is set.
//
// Webview requests are untrusted: session ids are validated, then resolved here (transcript paths
// re-checked inside the projects folder, the resume folder checked to exist); resuming asks first.
// Text from transcripts goes into notifications only through noLinks (notifications render links,
// command links included).
import * as fs from 'node:fs';
import * as vscode from 'vscode';
import type { HostToWebview, WebviewToHost } from '../shared/protocol';
import { fmtCostShort, fmtDuration, fmtUsd } from '../shared/format';
import type { PriceTable } from '../shared/pricing';
import { STATE_LABEL, noLinks, parseSessionAction, resumeCommand, waitText, type LiveSessionView, type SessionsView } from '../shared/sessions';
import { BUDGET_PERIODS, budgetNoticeKey, currentBudgetNotices, inPeriod, localDay, newThresholds, parseBudget, parseSpendRange, periodKey, periodLabel, type BudgetPeriod, type SpendRange } from '../shared/spend';
import { claimOnce } from '../data/claims';
import { SessionsMonitor, checkResumeDir, checkTranscriptPath, findExecutable, isInsideDir } from '../data/liveSessions';
import { SpendIndex } from '../data/spend';
import { liveSessionsDir } from '../../bridge/claude-layout.mjs';

/** The Claude Code extension's command that opens (or reveals) a session's chat; its first argument is the session id. */
export const CLAUDE_OPEN_COMMAND = 'claude-vscode.editor.open';

const POLL_MS = 3000;
const SPEND_VISIBLE_MS = 5000;
const SPEND_LOADING_MS = 50;
const SPEND_BACKGROUND_MS = 60_000;
/** About 15 ms of reading per slice (the prefiltered read runs at roughly 1 GB/s). */
const SPEND_SLICE_BYTES = 16 * 1024 * 1024;
/** Budget notices of the current periods; per-run notices are kept apart (many runs must not push them out). */
const BUDGET_KEY = 'workflowLens.budgetNotices';
const RUN_BUDGET_KEY = 'workflowLens.runBudgetNotices';
/** Windows whose workspace does not contain the session wait this much longer, so its own window notifies first. */
const OTHER_WINDOW_GRACE_MS = 5000;
/** Unfocused windows wait longer than a poll, so a focused window (polling too) claims the notice first. */
const UNFOCUSED_GRACE_MS = POLL_MS + 1000;
/** A missing sessions folder is looked for again this often (to watch it once it exists). */
const REWATCH_MS = 30_000;

export interface SessionsHubOptions {
  configDir: () => string;
  projectsDir: () => string;
  prices: () => PriceTable;
  showCost: () => boolean;
  /** Opens the dashboard on a section. */
  showPanel: (section: 'sessions' | 'spend') => void;
}

type Sink = (m: HostToWebview) => void;

export class SessionsHub implements vscode.Disposable {
  readonly monitor: SessionsMonitor;
  readonly spend: SpendIndex;
  private readonly status: vscode.StatusBarItem;
  private readonly sinks = new Set<Sink>();
  private watchSessions = false;
  private spendRange: SpendRange | null = null;
  private pendingReveal?: string;
  private pollTimer?: NodeJS.Timeout;
  private spendTimer?: NodeJS.Timeout;
  private spendTimerMs = 0;
  private fsWatcher?: fs.FSWatcher;
  private watchedDir?: string;
  private watchTriedAt = 0;
  private kickTimer?: NodeJS.Timeout;
  private lastSessionsJson = '';
  private lastSpendJson = '';
  private lastView?: SessionsView;
  private notified = new Set<string>();
  private claudeCommand = false;
  private disposables: vscode.Disposable[] = [];
  /** Holders that need the open sessions without a dashboard (the worktree explorer); see keepAlive. */
  private keepAlives = 0;
  private lastLiveKey = '';
  private readonly liveEmitter = new vscode.EventEmitter<void>();
  /** The open sessions changed (one of them started, ended, changed state or folder). */
  readonly onDidChangeLive = this.liveEmitter.event;
  private prices?: PriceTable;

  constructor(
    private readonly ctx: vscode.ExtensionContext,
    private readonly o: SessionsHubOptions,
  ) {
    this.monitor = new SessionsMonitor({ configDir: o.configDir(), projectsDir: o.projectsDir() });
    this.prices = o.prices();
    this.spend = new SpendIndex({ projectsDir: o.projectsDir(), pricing: this.prices });
    this.status = vscode.window.createStatusBarItem('workflowLens.waiting', vscode.StatusBarAlignment.Left, 49);
    this.status.name = 'Workflow Lens: sessions waiting for you';
    this.status.command = 'workflowLens.showWaitingSessions';
    this.status.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
    void this.refreshClaudeCommand();
    this.disposables.push(
      this.status,
      vscode.extensions.onDidChange(() => void this.refreshClaudeCommand()),
      vscode.workspace.onDidChangeWorkspaceFolders(() => this.publish()),
      // Budgets are watched in the background by the focused window only (one notifier, one reader).
      vscode.window.onDidChangeWindowState((s) => {
        this.schedule();
        if (s.focused) this.checkBudgets();
      }),
    );
    this.schedule();
  }

  dispose() {
    this.stopPolling();
    this.stopSpend();
    if (this.kickTimer) clearTimeout(this.kickTimer);
    this.disposables.forEach((d) => d.dispose());
    this.liveEmitter.dispose();
    this.sinks.clear();
  }

  // ---------------------------------------------------------------- settings and scheduling

  private cfg() {
    return vscode.workspace.getConfiguration('workflowLens');
  }

  private alertsOn() {
    return this.cfg().get<boolean>('alerts.waiting', true);
  }

  private scope(): 'all' | 'workspace' {
    return this.cfg().get<string>('alerts.scope', 'all') === 'workspace' ? 'workspace' : 'all';
  }

  private budgets() {
    const c = this.cfg();
    return {
      daily: parseBudget(c.get<unknown>('budget.daily')),
      weekly: parseBudget(c.get<unknown>('budget.weekly')),
      monthly: parseBudget(c.get<unknown>('budget.monthly')),
      perRun: parseBudget(c.get<unknown>('budget.perRun')),
    };
  }

  private anyBudget() {
    const b = this.budgets();
    return b.daily > 0 || b.weekly > 0 || b.monthly > 0 || b.perRun > 0;
  }

  /** After a settings change (folders, prices, alerts, budgets). */
  reconfigure() {
    const configDir = this.o.configDir();
    const projectsDir = this.o.projectsDir();
    this.monitor.setOptions({ configDir, projectsDir });
    this.spend.setOptions({ projectsDir });
    if (this.pollTimer) this.watchSessionsDir(); // a moved folder is watched anew
    this.syncPrices();
    this.lastSessionsJson = '';
    this.lastSpendJson = '';
    this.schedule();
    this.pollNow();
    this.spendStepNow();
  }

  private syncPrices() {
    const p = this.o.prices();
    if (p !== this.prices) {
      this.prices = p;
      this.spend.setOptions({ pricing: p });
    }
  }

  /** Starts or stops the timers to match what is needed now. */
  private schedule() {
    const needMonitor = this.alertsOn() || this.sinks.size > 0 || this.keepAlives > 0;
    if (needMonitor && !this.pollTimer) {
      this.pollTimer = setInterval(() => this.pollNow(), POLL_MS);
      this.watchSessionsDir();
      this.pollNow();
    } else if (!needMonitor && this.pollTimer) {
      this.stopPolling();
      this.status.hide();
    }
    const visible = this.spendRange !== null || this.watchSessions;
    const ms = visible ? SPEND_VISIBLE_MS : this.anyBudget() && vscode.window.state.focused ? SPEND_BACKGROUND_MS : 0;
    this.setSpendTimer(ms);
  }

  private stopPolling() {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = undefined;
    this.fsWatcher?.close();
    this.fsWatcher = undefined;
    this.watchedDir = undefined;
  }

  private watchSessionsDir() {
    const dir = liveSessionsDir(this.o.configDir());
    if (this.watchedDir === dir && this.fsWatcher) return;
    this.fsWatcher?.close();
    this.fsWatcher = undefined;
    this.watchedDir = dir;
    this.watchTriedAt = Date.now();
    try {
      const w = fs.watch(dir, () => this.kick());
      // The folder was removed or the watch broke: drop it; the next poll watches again.
      w.on('error', () => {
        w.close();
        if (this.fsWatcher === w) this.fsWatcher = undefined;
      });
      this.fsWatcher = w;
    } catch {
      /* no sessions folder yet: the poll still works, and looks for it again */
    }
  }

  private kick() {
    if (this.kickTimer) return;
    this.kickTimer = setTimeout(() => {
      this.kickTimer = undefined;
      this.pollNow();
    }, 200);
  }

  private setSpendTimer(ms: number) {
    if (ms === this.spendTimerMs && (ms === 0 || this.spendTimer)) return;
    this.stopSpend();
    this.spendTimerMs = ms;
    if (ms > 0) {
      this.spendTimer = setTimeout(() => this.spendTick(), this.spend.loaded ? Math.min(ms, 1000) : 0);
    }
  }

  private stopSpend() {
    if (this.spendTimer) clearTimeout(this.spendTimer);
    this.spendTimer = undefined;
    this.spendTimerMs = 0;
  }

  private spendTick() {
    this.spendTimer = undefined;
    if (!this.spendTimerMs) return;
    this.spendStepNow();
    // Big folders load in quick slices that yield to the event loop; then the regular period.
    const next = this.spend.loading ? SPEND_LOADING_MS : this.spendTimerMs;
    this.spendTimer = setTimeout(() => this.spendTick(), next);
  }

  private spendStepNow() {
    if (!this.spendTimerMs && this.spendRange === null && !this.watchSessions) return;
    this.syncPrices();
    const wasLoaded = this.spend.loaded;
    const changed = this.spend.step({ left: SPEND_SLICE_BYTES });
    if (changed || wasLoaded !== this.spend.loaded) {
      this.checkBudgets();
      this.publishSpend();
      if (this.watchSessions) this.publish();
    } else if (this.spendRange !== null) this.publishSpend();
  }

  // ---------------------------------------------------------------- the dashboard

  /** A dashboard registers here; it receives the views. */
  attach(sink: Sink): vscode.Disposable {
    this.sinks.add(sink);
    this.schedule();
    return {
      dispose: () => {
        this.sinks.delete(sink);
        if (!this.sinks.size) {
          this.watchSessions = false;
          this.spendRange = null;
        }
        this.schedule();
      },
    };
  }

  /** Handles the dashboard's messages for these sections; false when the message is not one of them. */
  handle(m: WebviewToHost): boolean {
    if (m.type === 'watchSessions') {
      this.watchSessions = (m as { on?: unknown }).on === true;
      this.lastSessionsJson = '';
      this.schedule();
      this.publish();
      if (this.pendingReveal) {
        const id = this.pendingReveal;
        this.pendingReveal = undefined;
        this.post({ type: 'selectSession', sessionId: id });
      }
      return true;
    }
    if (m.type === 'watchSpend') {
      this.spendRange = parseSpendRange((m as { range?: unknown }).range) ?? null;
      this.lastSpendJson = '';
      this.schedule();
      this.spendStepNow();
      this.publishSpend();
      return true;
    }
    if (m.type === 'sessionAction') {
      const a = parseSessionAction(m);
      if (a) void this.act(a.action, a.sessionId);
      return true;
    }
    return false;
  }

  private post(m: HostToWebview) {
    for (const s of this.sinks) s(m);
  }

  /** The open sessions as last computed (current while the monitor runs: alerts on, a dashboard, or a keepAlive). */
  liveViews(): LiveSessionView[] {
    return (this.lastView ?? this.buildView()).live;
  }

  /** Keeps the open-sessions monitor running without a dashboard until the returned disposable is disposed. */
  keepAlive(): vscode.Disposable {
    this.keepAlives++;
    this.schedule();
    let done = false;
    return {
      dispose: () => {
        if (done) return;
        done = true;
        this.keepAlives--;
        this.schedule();
      },
    };
  }

  /** Opens the Sessions section on a session. */
  reveal(sessionId: string) {
    this.pendingReveal = sessionId;
    this.o.showPanel('sessions');
    // An open dashboard already showing Sessions does not send watchSessions again.
    if (this.watchSessions) {
      this.pendingReveal = undefined;
      this.post({ type: 'selectSession', sessionId });
    }
  }

  // ---------------------------------------------------------------- open sessions

  private pollNow() {
    try {
      this.monitor.poll();
    } catch {
      /* a folder vanished mid-poll: the next poll recovers */
    }
    if (this.pollTimer && !this.fsWatcher) {
      const t = Date.now();
      if (t - this.watchTriedAt >= REWATCH_MS || t < this.watchTriedAt) this.watchSessionsDir();
    }
    // Durations in the tooltip and the waiting delay depend on the clock: always re-evaluate.
    this.publish();
  }

  private inWorkspace(cwd?: string): boolean {
    if (!cwd) return false;
    return (vscode.workspace.workspaceFolders ?? []).some((f) => isInsideDir(f.uri.fsPath, cwd));
  }

  private decorate(s: LiveSessionView, costs: Map<string, { usd: number; unpricedTokens: number }> | undefined): LiveSessionView {
    const inWorkspace = this.inWorkspace(s.cwd);
    const out: LiveSessionView = { ...s, inWorkspace, canOpenInClaude: this.claudeCommand && inWorkspace && (!s.live || s.entrypoint === 'claude-vscode') };
    const cost = costs?.get(s.sessionId);
    if (cost) out.cost = cost;
    if (out.lastCompactAt === undefined) {
      const c = this.spend.compaction(s.sessionId);
      if (c) {
        out.lastCompactAt = c.at;
        out.compactKnown = c.known;
      }
    }
    return out;
  }

  private buildView(): SessionsView {
    const costs = this.spend.list().length ? this.spend.sessionCosts() : undefined;
    const live = this.monitor.liveViews().map((s) => this.decorate(s, costs));
    const closed = this.watchSessions ? this.monitor.closedViews().views.map((s) => this.decorate(s, costs)) : null;
    const scope = this.scope();
    const waitingCount = live.filter((s) => s.state === 'waiting' && (scope === 'all' || s.inWorkspace)).length;
    return { live, closed, waitingCount, scope, costLoading: this.spend.loading || !this.spend.loaded, now: Date.now() };
  }

  /** Recomputes the view; updates the status bar, notifications and the dashboard. */
  private publish() {
    const view = this.buildView();
    this.lastView = view;
    const liveKey = view.live.map((s) => `${s.sessionId}\0${s.state}\0${s.worktree?.path ?? s.cwd ?? ''}`).join('\n');
    if (liveKey !== this.lastLiveKey) {
      this.lastLiveKey = liveKey;
      this.liveEmitter.fire();
    }
    this.updateStatus(view);
    this.notifyWaiting(view);
    if (!this.sinks.size) return;
    const json = JSON.stringify({ ...view, now: 0 });
    if (json === this.lastSessionsJson) return;
    this.lastSessionsJson = json;
    this.post({ type: 'liveSessions', view });
  }

  private waitingInScope(view: SessionsView): LiveSessionView[] {
    const scope = view.scope;
    return view.live.filter((s) => s.state === 'waiting' && s.waiting && (scope === 'all' || s.inWorkspace));
  }

  private updateStatus(view: SessionsView) {
    const waiting = this.alertsOn() ? this.waitingInScope(view) : [];
    if (!waiting.length) {
      this.status.hide();
      return;
    }
    const now = Date.now();
    this.status.text = `$(bell-dot) ${waiting.length} waiting`;
    const md = new vscode.MarkdownString();
    md.supportThemeIcons = true;
    md.appendMarkdown(`**Claude is waiting for you** (${waiting.length} session${waiting.length === 1 ? '' : 's'})\n\n`);
    for (const s of waiting.slice(0, 10)) {
      // Titles, folders and details come from transcripts: text, never markdown.
      md.appendMarkdown('- ');
      md.appendText(`${s.title} — ${s.projectLabel} · ${waitText(s.waiting!)}${s.waiting!.detail ? ` (${s.waiting!.detail})` : ''} · ${fmtDuration(now - s.waiting!.since)}`);
      md.appendMarkdown('\n');
    }
    if (waiting.length > 10) md.appendMarkdown(`\n…and ${waiting.length - 10} more\n`);
    md.appendMarkdown('\nClick to choose one.');
    this.status.tooltip = md;
    this.status.accessibilityInformation = { label: `${waiting.length} Claude Code session${waiting.length === 1 ? '' : 's'} waiting for you`, role: 'button' };
    this.status.show();
  }

  private notifyWaiting(view: SessionsView) {
    if (!this.alertsOn()) return;
    const delay = Math.min(3600, Math.max(0, this.cfg().get<number>('alerts.waitingDelaySeconds', 20) ?? 20)) * 1000;
    const now = Date.now();
    const active = new Set<string>();
    for (const s of this.waitingInScope(view)) {
      const w = s.waiting!;
      const key = `${s.sessionId}|${w.episode}`;
      active.add(key);
      if (this.notified.has(key)) continue;
      if (now - w.since < delay + (s.inWorkspace ? 0 : OTHER_WINDOW_GRACE_MS) + (vscode.window.state.focused ? 0 : UNFOCUSED_GRACE_MS)) continue;
      // Every window runs this: the first to claim the episode (an exclusively created file in the
      // extension's storage, which all windows share) notifies.
      this.notified.add(key);
      if (!claimOnce(this.claimsDir(), key, now)) continue;
      this.showWaitingNotice(s, now);
    }
    // Forget finished episodes (a new wait gets a new key anyway).
    for (const k of [...this.notified]) if (!active.has(k)) this.notified.delete(k);
  }

  private claimsDir(): string {
    return vscode.Uri.joinPath(this.ctx.globalStorageUri, 'claims').fsPath;
  }

  private showWaitingNotice(s: LiveSessionView, now: number) {
    const w = s.waiting!;
    const what = w.kind === 'question' ? 'Claude has a question' : w.kind === 'plan' ? 'Claude wants your approval of a plan' : `Claude is waiting for ${waitText(w)}`;
    const msg = `${what} in "${noLinks(s.title)}" (${noLinks(s.projectLabel)})${w.detail ? `: ${noLinks(w.detail)}` : ''} — ${fmtDuration(now - w.since)}.`;
    const show = 'Show';
    const open = 'Open in Claude Code';
    const actions = s.canOpenInClaude ? [open, show] : [show];
    void vscode.window.showInformationMessage(msg, ...actions).then((c) => {
      if (c === show) this.reveal(s.sessionId);
      else if (c === open) void this.act('openInClaude', s.sessionId);
    });
  }

  /** The status bar item's quick pick: waiting sessions (or every open one when none waits). */
  async pickWaiting() {
    this.pollNow();
    const view = this.lastView ?? this.buildView();
    const waiting = this.waitingInScope(view);
    const list = waiting.length ? waiting : view.live;
    if (!list.length) {
      void vscode.window.showInformationMessage('Workflow Lens: no Claude Code session is open.');
      return;
    }
    const now = Date.now();
    const transcriptBtn: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('go-to-file'), tooltip: 'Open transcript' };
    const claudeBtn: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('comment-discussion'), tooltip: 'Open in Claude Code' };
    type Item = vscode.QuickPickItem & { s: LiveSessionView };
    const items: Item[] = list.map((s) => ({
      label: `$(${s.state === 'waiting' ? 'bell-dot' : 'circle-filled'}) ${s.title}`,
      description: `${s.projectLabel} · ${s.waiting ? `waiting for ${waitText(s.waiting)}` : STATE_LABEL[s.state].toLowerCase()} · ${fmtDuration(now - (s.waiting?.since ?? s.stateSince ?? now))}`,
      detail: s.waiting?.detail,
      buttons: s.canOpenInClaude ? [claudeBtn, transcriptBtn] : [transcriptBtn],
      s,
    }));
    const qp = vscode.window.createQuickPick<Item>();
    qp.title = waiting.length ? 'Claude Code sessions waiting for you' : 'Open Claude Code sessions (none is waiting)';
    qp.placeholder = 'Select a session to show it in the dashboard';
    qp.items = items;
    qp.matchOnDescription = true;
    qp.onDidTriggerItemButton((e) => {
      qp.hide();
      void this.act(e.button === claudeBtn ? 'openInClaude' : 'openTranscript', e.item.s.sessionId);
    });
    qp.onDidAccept(() => {
      const it = qp.selectedItems[0];
      qp.hide();
      if (it) this.reveal(it.s.sessionId);
    });
    qp.onDidHide(() => qp.dispose());
    qp.show();
  }

  private async refreshClaudeCommand() {
    try {
      const cmds = await vscode.commands.getCommands(true);
      const has = cmds.includes(CLAUDE_OPEN_COMMAND);
      if (has !== this.claudeCommand) {
        this.claudeCommand = has;
        this.publish();
      }
    } catch {
      this.claudeCommand = false;
    }
  }

  // ---------------------------------------------------------------- actions

  private findSession(sessionId: string): LiveSessionView | undefined {
    const v = this.lastView ?? this.buildView();
    return v.live.find((s) => s.sessionId === sessionId) ?? v.closed?.find((s) => s.sessionId === sessionId);
  }

  async act(action: 'openTranscript' | 'copyResume' | 'resume' | 'openInClaude', sessionId: string) {
    const s = this.findSession(sessionId);
    if (!s) {
      void vscode.window.showWarningMessage('Workflow Lens: that session is not listed any more; nothing was done.');
      return;
    }
    if (action === 'copyResume') {
      await vscode.env.clipboard.writeText(resumeCommand(s.sessionId));
      void vscode.window.showInformationMessage(`Copied: ${resumeCommand(s.sessionId)}`);
      return;
    }
    if (action === 'openTranscript') {
      const f = checkTranscriptPath(this.o.projectsDir(), this.monitor.transcriptPath(s.sessionId), s.sessionId);
      if (f) void vscode.commands.executeCommand('vscode.open', vscode.Uri.file(f));
      else void vscode.window.showWarningMessage('Workflow Lens: the transcript of this session was not found in the Claude projects folder.');
      return;
    }
    if (action === 'openInClaude') {
      // Re-check: the command must exist and the session must belong to this window's workspace.
      await this.refreshClaudeCommand();
      if (!this.claudeCommand || !this.inWorkspace(s.cwd) || (s.live && s.entrypoint !== 'claude-vscode')) {
        void vscode.window.showWarningMessage('Workflow Lens: this session cannot be opened in the Claude Code extension from this window.');
        return;
      }
      try {
        await vscode.commands.executeCommand(CLAUDE_OPEN_COMMAND, s.sessionId);
      } catch (e) {
        void vscode.window.showWarningMessage(`Workflow Lens: the Claude Code extension could not open the session: ${noLinks(String((e as Error)?.message ?? e)).slice(0, 300)}`);
      }
      return;
    }
    // resume
    if (this.monitor.isLive(s.sessionId)) {
      void vscode.window.showInformationMessage(
        `"${noLinks(s.title)}" is still open (process ${s.pid ?? '?'}${s.entrypoint ? `, ${noLinks(s.entrypoint)}` : ''}). Resuming it in a second process would make both write to the same conversation; switch to the window or terminal that has it.`,
      );
      return;
    }
    const cwd = checkResumeDir(s.cwd);
    if (!cwd) {
      void this.offerCopy(s, `the session's folder${s.cwd ? ` (${noLinks(s.cwd)})` : ''} was not found`);
      return;
    }
    // An absolute claude from PATH (never a relative entry or one in the session's folder, which a
    // repository could plant): the terminal would otherwise look the name up itself, cwd included.
    const exe = findExecutable('claude', process.env.PATH, cwd);
    if (!exe) {
      void this.offerCopy(s, 'the claude command was not found on PATH');
      return;
    }
    const ok = await vscode.window.showWarningMessage(
      `Resume "${noLinks(s.title)}" in a new terminal?`,
      { modal: true, detail: `Runs: ${exe} --resume ${s.sessionId}\nIn: ${cwd}` },
      'Resume',
    );
    if (ok !== 'Resume') return;
    // No shell: the terminal runs claude itself with an argument array (the id is a validated UUID).
    const term = vscode.window.createTerminal({ name: `Claude: ${noLinks(s.title).slice(0, 40)}`, cwd, shellPath: exe, shellArgs: ['--resume', s.sessionId] });
    term.show();
  }

  private async offerCopy(s: LiveSessionView, why: string) {
    const copy = 'Copy resume command';
    const c = await vscode.window.showWarningMessage(`Workflow Lens: ${why}, so the session cannot be resumed from here.`, copy);
    if (c === copy) await vscode.env.clipboard.writeText(resumeCommand(s.sessionId));
  }

  // ---------------------------------------------------------------- spend and budgets

  private publishSpend() {
    if (this.spendRange === null || !this.sinks.size) return;
    const view = this.spend.view(this.spendRange, this.budgets());
    const json = JSON.stringify({ ...view, now: 0 });
    if (json === this.lastSpendJson) return;
    this.lastSpendJson = json;
    this.post({ type: 'spend', view });
  }

  /** Budget notifications: 80% and 100% once per period, persisted; per-run once per run. Only on complete figures. */
  private checkBudgets() {
    if (!this.spend.loaded || this.spend.loading || !vscode.window.state.focused) return;
    const b = this.budgets();
    if (!(b.daily || b.weekly || b.monthly || b.perRun)) return;
    const today = localDay(Date.now());
    // Notices of past periods are dropped: a period's key never comes back.
    const stored = this.ctx.globalState.get<unknown>(BUDGET_KEY);
    const notified = new Set(currentBudgetNotices(stored, today));
    const storedRuns = this.ctx.globalState.get<unknown>(RUN_BUDGET_KEY);
    const runsNotified = new Set(Array.isArray(storedRuns) ? storedRuns.filter((k): k is string => typeof k === 'string') : []);
    const before = notified.size;
    const runsBefore = runsNotified.size;
    const daily = this.spend.dailyTotals();
    const show = this.o.showCost();
    for (const period of BUDGET_PERIODS) {
      const limit = b[period as BudgetPeriod];
      if (!limit) continue;
      let spent = 0;
      for (const [d, usd] of daily) if (inPeriod(period, d, today)) spent += usd;
      // A changed limit is a new budget: its thresholds notify again.
      const key = `${periodKey(period, today)}@${limit}`;
      const th = newThresholds(spent, limit, notified, (t) => budgetNoticeKey(period, key, t));
      if (!th.length) continue;
      th.forEach((t) => notified.add(budgetNoticeKey(period, key, t)));
      const top = Math.max(...th);
      const label = period === 'daily' ? 'today' : period === 'weekly' ? 'this week' : `in ${periodLabel(period, today)}`;
      const amount = show ? `~${fmtUsd(spent)} of your ${fmtUsd(limit)} ${period} budget` : `${Math.round((spent / limit) * 100)}% of your ${period} budget`;
      const msg = `Claude Code spend ${label}: ${amount} (${top >= 1 ? 'reached' : `${Math.round(top * 100)}%`}). Estimate at API list prices.`;
      void (top >= 1 ? vscode.window.showWarningMessage(msg, 'Show spend') : vscode.window.showInformationMessage(msg, 'Show spend')).then((c) => {
        if (c) this.o.showPanel('spend');
      });
    }
    if (b.perRun) {
      const recent = Date.now() - 3600e3;
      let shown = 0;
      for (const it of this.spend.itemTotals().values()) {
        if (it.usd < b.perRun || !it.lastAt || it.lastAt < recent) continue;
        const k = `item:${it.key}:${b.perRun}`;
        if (runsNotified.has(k)) continue;
        runsNotified.add(k);
        if (shown++ >= 3) continue;
        const what = it.runId ? `Workflow run "${noLinks(it.label)}"` : `Agent "${noLinks(it.label)}"`;
        const cost = show ? fmtCostShort({ usd: it.usd, unpricedTokens: it.unpricedTokens }) : '';
        void vscode.window
          .showWarningMessage(`${what} went over your per-run budget of ${fmtUsd(b.perRun)}${cost ? ` (${cost} so far)` : ''}. Estimate at API list prices.`, 'Show spend')
          .then((c) => c && this.o.showPanel('spend'));
      }
    }
    if (notified.size !== before || (Array.isArray(stored) && stored.length !== notified.size)) void this.ctx.globalState.update(BUDGET_KEY, [...notified].slice(-100));
    if (runsNotified.size !== runsBefore) void this.ctx.globalState.update(RUN_BUDGET_KEY, [...runsNotified].slice(-300));
  }
}
