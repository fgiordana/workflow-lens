// Pause and saved progress (VS Code side). Pause = the bridge's ordinary stop request (protocol 3,
// unchanged; `purpose: 'pause'` lives only in this window) + a git snapshot of each working tree the
// interrupted agents worked in (refs/workflow-lens/pauses/<runId>/<seq>/<tree>: nothing in the
// working tree, the index or the stash list changes) + a record with a summary in
// <config>/workflow-lens/pauses/<runId>.json. Resume = today's resume request (Claude Code continues
// each interrupted agent where it stopped), after the checks of beforeResume (owner session open,
// files the user put back or set aside). The git and record work is in src/data/pauseFlow.ts and the
// decisions (waiting, notifications, Resume's checks) in src/data/pauseSteps.ts (both vscode-free,
// unit-tested); this file adds the dialogs, the toasts and the virtual documents.
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { PAUSE_OPS, type ControlRequestState, type PauseOp, type PauseProgress, type PauseView, type RunView } from '../shared/protocol';
import { RUN_ID_RE, type WorkflowStore } from '../data/store';
import { runDirOf, sessionDirOf } from '../../bridge/claude-layout.mjs';
import { deletePause, freshRecord, pauseView, pendingSetAside, readPauseRecords, runSince, setAsideCount, setAsideEligible, summaryMarkdown, treeLabel, type PauseBody, type PauseRead } from '../data/pauses';
import { applyResume, completeRecord, dropProgress, planResume, recordRestoredAside, restorePlan, restoreSetAside, savePause, setAside as setAsidePicked, sweepAction, type SaveResult } from '../data/pauseFlow';
import { isActive, ownerClosed, pauseStart, pauseToast, resumeGate, settle, waitStopped, type Toast } from '../data/pauseSteps';
import { FULL_SHA_RE, deleteRunRefs, fileAt, setAsideCandidates, statusDigest } from '../data/snapshot';
import { checkResumeDir, findExecutable } from '../data/liveSessions';
import { noLinks, resumeCommand } from '../shared/sessions';
import { plainNotice } from '../shared/remote';
import { fmtDuration, isPaused, plural } from '../shared/format';
import type { ControlClient } from './control';
import { folderForProject } from './bridge';

export const PAUSE_DOC_SCHEME = 'workflow-lens-pause';
const REV_SCHEME = 'workflow-lens-pause-rev';
const SUMMARY_RE = /^\/(wf_[a-z0-9-]{6,40})\/[A-Za-z0-9_.-]{1,80}\.md$/;
const SWEEP_EVERY_MS = 60_000;
/** A stopped-run toast is left out this long after a Pause (one toast per pause). */
const SUPPRESS_MS = 20 * 60_000;

type Rec = PauseRead;
interface Pausing extends PauseProgress {
  cancelled?: boolean;
  request?: ControlRequestState;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const fileFolders = () => (vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === 'file').map((f) => f.uri.fsPath);
const short = (s?: string) => (s ?? '').slice(0, 7);

export interface PauseOptions {
  configDir: () => string;
  projectsDir: () => string;
  showRun: (runId: string) => void;
}

export class PauseController implements vscode.Disposable {
  static instance?: PauseController;
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChange = this.emitter.event;
  private records = new Map<string, Rec>();
  private readonly pausing = new Map<string, Pausing>();
  private readonly suppressed = new Map<string, number>();
  private readonly disposables: vscode.Disposable[] = [];
  private readonly rev = new RevDocuments();
  private readonly summaries: SummaryDocuments;
  private lastSweep = 0;
  private reloadTimer?: NodeJS.Timeout;
  private watcher?: vscode.FileSystemWatcher;

  constructor(
    private readonly store: WorkflowStore,
    private readonly control: ControlClient,
    private readonly o: PauseOptions,
  ) {
    PauseController.instance = this;
    this.summaries = new SummaryDocuments(this);
    this.reload();
    this.store.on('change', this.onStoreChange);
    this.disposables.push(
      { dispose: () => this.store.off('change', this.onStoreChange) },
      this.rev,
      this.summaries,
      vscode.workspace.registerTextDocumentContentProvider(REV_SCHEME, this.rev),
      vscode.workspace.registerTextDocumentContentProvider(PAUSE_DOC_SCHEME, this.summaries),
    );
    this.rewatch();
  }

  dispose() {
    if (PauseController.instance === this) PauseController.instance = undefined;
    if (this.reloadTimer) clearTimeout(this.reloadTimer);
    this.watcher?.dispose();
    for (const p of this.pausing.values()) p.cancelled = true;
    this.disposables.forEach((d) => d.dispose());
    this.emitter.dispose();
  }

  /** Records change in other windows too. */
  rewatch() {
    this.watcher?.dispose();
    const dir = path.join(this.o.configDir(), 'workflow-lens');
    this.watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(dir), 'pauses/**'));
    const on = () => this.scheduleReload();
    this.watcher.onDidCreate(on);
    this.watcher.onDidChange(on);
    this.watcher.onDidDelete(on);
  }

  private scheduleReload() {
    if (this.reloadTimer) return;
    this.reloadTimer = setTimeout(() => {
      this.reloadTimer = undefined;
      this.reload();
    }, 500);
  }

  private onStoreChange = () => {
    if (Date.now() - this.lastSweep > SWEEP_EVERY_MS) void this.sweep();
  };

  /** Reads every record again; tells the views. */
  reload() {
    try {
      this.records = readPauseRecords(this.o.configDir());
    } catch {
      this.records = new Map();
    }
    this.summaries.refresh();
    this.emitter.fire();
  }

  /** A Pause of this run is in progress (stopping, waiting for the chat, or saving). */
  isPausing(runId: string): boolean {
    return this.pausing.has(runId);
  }

  record(runId: string): PauseBody | undefined {
    const r = this.records.get(runId);
    return r && 'body' in r ? r.body : undefined;
  }

  /** The run's saved progress, when Resume has not used it yet (see freshRecord). */
  private fresh(runId: string): PauseBody | undefined {
    const b = this.record(runId);
    return freshRecord(b, !!b && this.store.launchedSince(runId, b.journalSeq)) ? b : undefined;
  }

  /** Paused runs: a record with a call still waiting for Resume (for the status bar). */
  pausedCount(): number {
    let n = 0;
    for (const r of this.store.getRuns()) if (this.records.has(r.runId) && isPaused(this.decorate(r))) n++;
    return n;
  }

  // ---------------------------------------------------------------- views

  private rootOf(project: string): string | undefined {
    return folderForProject(project, fileFolders());
  }

  /** The run with its saved progress (pause) and a Pause in progress (pausing), for the dashboard and the tree. */
  decorate(r: RunView): RunView {
    const p = this.pausing.get(r.runId);
    const rec = this.records.get(r.runId);
    if (!p && !rec) return r;
    const out: RunView = { ...r };
    if (p) out.pausing = { state: p.state, since: p.since, ...(p.note ? { note: p.note } : {}) };
    if (rec) out.pause = this.view(rec);
    return out;
  }

  private view(rec: Rec): PauseView {
    if (!('body' in rec)) {
      return { seq: 0, savedAt: rec.mtimeMs ?? 0, settled: false, lateMs: 0, ownerOpen: null, trees: [], calls: [], unattributed: [], setAside: 0, unreadable: rec.error };
    }
    const live = this.control.liveSessions();
    return pauseView(rec.body, { ...runSince(this.store, rec.body), ownerOpen: live ? live.has(rec.body.sessionId) : null });
  }

  /** The RunNotifier's "stopped" toast for a run a Pause stopped is left out (the Pause shows one). */
  takeStoppedToast(runId: string): boolean {
    const until = this.suppressed.get(runId);
    if (until === undefined) return false;
    this.suppressed.delete(runId);
    return Date.now() < until;
  }

  /** Text for the Restart dialog when the run has saved progress. */
  restartNote(runId: string): string | undefined {
    const b = this.record(runId);
    if (!b || b.snapshotsDeleted) return undefined;
    const aside = setAsideCount(b);
    return `This run has saved progress from a Pause (${plural(b.calls.length, 'agent')}). Restart does not use it: every agent starts from scratch, and the edits already in the working tree stay.${aside ? ` ${plural(aside, 'file')} set aside at the pause ${aside === 1 ? 'is' : 'are'} not in the working tree: use Restore Set-Aside Files on the run's dashboard first if you want ${aside === 1 ? 'it' : 'them'} back.` : ''} Delete the saved progress afterwards if you no longer need it.`;
  }

  private setPausing(runId: string, p: Pausing | undefined) {
    if (p) this.pausing.set(runId, p);
    else this.pausing.delete(runId);
    this.emitter.fire();
  }

  // ---------------------------------------------------------------- Pause

  /** The privacy part of the Pause and Save dialogs: what a snapshot holds and where it shows. */
  private static readonly SNAPSHOT_TEXT =
    "Workflow Lens saves a private git snapshot of the whole working tree (all uncommitted changes and the untracked files that are not ignored, yours included) under refs/workflow-lens/, and a short summary. Your files, index and stash list are not changed; the snapshot stays on this machine (it shows as a \"Workflow Lens\" commit in git log --all and graph views, and git push --mirror would send it).";

  /** Pause: confirm, stop the run through the bridge, wait until it stopped and its files are quiet, then save. Ends with one notification. */
  async pause(run: RunView): Promise<void> {
    if (this.pausing.has(run.runId)) {
      this.o.showRun(run.runId);
      return;
    }
    const name = noLinks(run.name);
    const interrupted = this.store.interruptedCalls(run.runId);
    const start = pauseStart(run, this.control.liveSessions(), interrupted.length);
    if (start === 'nothing') {
      void vscode.window.showInformationMessage(`Workflow Lens: workflow "${name}" is not running${run.ownerClosed ? ' (its session is closed)' : ''}, and no agent was interrupted: there is nothing to pause or save.`);
      return;
    }
    if (start !== 'stop') {
      const b = this.fresh(run.runId);
      if (b && interrupted.every((c) => b.calls.some((x) => x.attempt === c.agentId)) && !b.trees.some((t) => t.error)) {
        void vscode.window.showInformationMessage(`Workflow Lens: the progress of "${name}" is already saved (pause #${b.seq}).`);
        return;
      }
      const save = 'Save Progress';
      const title =
        start === 'save-closed'
          ? `The session that ran "${name}" is closed, so the run is no longer running. Save the interrupted agents' progress now?`
          : `Workflow "${name}" is not running. ${plural(interrupted.length, 'agent was', 'agents were')} interrupted: save their progress now?`;
      const c = await vscode.window.showWarningMessage(title, { modal: true, detail: PauseController.SNAPSHOT_TEXT }, save);
      if (c === save) await this.saveNow(run, { manual: true, confirmed: true });
      return;
    }
    const aside = 'Pause and Set Aside…';
    const ok = await vscode.window.showWarningMessage(
      `Pause workflow "${name}"?`,
      {
        modal: true,
        detail: [
          `Running agents stop now. Then ${PauseController.SNAPSHOT_TEXT.charAt(0).toLowerCase()}${PauseController.SNAPSHOT_TEXT.slice(1)}`,
          'On Resume, finished agents are reused from the cache, and Claude Code continues each interrupted agent where it stopped. Resume first checks the files they changed against the snapshot.',
          'Pause and Set Aside… also puts the files the paused agents changed back to their committed version, your own edits to them included (everything stays in the snapshot, and Resume or Restore Set-Aside Files brings them back).',
        ].join('\n\n'),
      },
      'Pause',
      aside,
    );
    if (!ok) return;
    const p: Pausing = { state: 'stopping', since: Date.now() };
    this.setPausing(run.runId, p);
    this.suppressed.set(run.runId, Date.now() + SUPPRESS_MS);
    const clock = { now: Date.now, sleep };
    let toast: Toast | undefined;
    let saved: SaveResult | undefined;
    try {
      p.request = await this.control.send(run, 'stop', { purpose: 'pause' });
      const s = await waitStopped({
        ...clock,
        run: () => this.store.getRun(run.runId),
        request: () => p.request,
        cancelled: () => !!p.cancelled,
        onFallback: () => {
          p.state = 'waiting-chat';
          p.note = 'Send the prefilled message in the Claude chat to stop the run; Workflow Lens saves the progress once it stops.';
          this.emitter.fire();
        },
      });
      if (p.cancelled) return;
      if ('error' in s) {
        this.suppressed.delete(run.runId);
        const now = this.store.getRun(run.runId);
        toast = pauseToast(run.name, { stopError: s.error, stillActive: !!now && isActive(now) && !now.ownerClosed });
        return;
      }
      if (s.status === 'completed') {
        toast = pauseToast(run.name, { status: 'completed' });
        return;
      }
      p.state = 'saving';
      p.note = undefined;
      this.emitter.fire();
      const settled = await this.settle(run.runId, p);
      if (p.cancelled) return;
      const fresh = this.store.getRun(run.runId) ?? run;
      saved = await this.saveNow(fresh, { settled, stoppedAt: s.stoppedAt, quiet: true });
      if (p.cancelled) return;
      toast = pauseToast(run.name, { result: saved, status: fresh.status });
    } finally {
      if (this.pausing.get(run.runId) === p) this.setPausing(run.runId, undefined);
      if (toast) this.showToast(run, toast);
    }
    if (ok === aside && saved && 'body' in saved) await this.setAside(run.runId);
  }

  /** Shows a Pause or Save notification with its buttons. */
  private showToast(run: RunView, t: Toast) {
    const show = t.level === 'warn' ? vscode.window.showWarningMessage : vscode.window.showInformationMessage;
    void show(plainNotice(t.text), ...t.actions).then((c) => {
      if (c === 'Open') this.o.showRun(run.runId);
      else if (c === 'Copy Summary') void this.copySummary(run);
      else if (c === 'Save Progress') void this.saveNow(this.store.getRun(run.runId) ?? run, { manual: true });
    });
  }

  /** Waits until the interrupted agents' transcripts and the trees' git status are quiet (at most 30 s): true when they were. */
  private async settle(runId: string, p: Pausing): Promise<boolean> {
    const calls = this.store.interruptedCalls(runId);
    const details = calls.map((c) => this.store.attemptDetail(runId, c.agentId)).filter((d) => !!d);
    const run = this.store.getRun(runId);
    const roots = [...new Set([...details.map((d) => d.worktreePath ?? d.cwd), run ? this.rootOf(run.project) : undefined].filter((x): x is string => !!x && fs.existsSync(x)))];
    return settle({
      now: Date.now,
      sleep,
      cancelled: () => !!p.cancelled,
      newestWrite: () => Math.max(0, ...details.map((d) => mtime(d.transcript))),
      digest: async () => (await Promise.all(roots.map((r) => statusDigest(r)))).join('|'),
    });
  }

  /**
   * Saves the progress of a run's interrupted agents now (Pause, Save Progress, Save Again).
   * `quiet`: no notification (the caller shows one);
   * `manual`: the user asked (a notification either way; a save long after the run stopped is
   * confirmed first); `retry`: Save Again (a new pause even when the calls are already saved).
   */
  async saveNow(run: RunView, o: { settled?: boolean; stoppedAt?: number; quiet?: boolean; manual?: boolean; retry?: boolean; confirmed?: boolean } = {}): Promise<SaveResult | undefined> {
    const name = noLinks(run.name);
    // A running run's agents are not interrupted (a stale notification's Save Progress, or Save
    // Again after a Resume). Pause passes stoppedAt: it saw the stop, even when the run still looks active.
    const now = this.store.getRun(run.runId) ?? run;
    if (o.stoppedAt === undefined && isActive(now) && !ownerClosed(now.sessionId, this.control.liveSessions())) {
      if (o.manual) void vscode.window.showInformationMessage(`Workflow Lens: "${name}" is running, so there is no interrupted agent to save. Pause it first.`);
      return undefined;
    }
    const calls = this.store.interruptedCalls(run.runId);
    if (!calls.length) {
      if (o.manual) void vscode.window.showInformationMessage(`Workflow Lens: no agent of "${name}" was interrupted, so there is no progress to save.`);
      return undefined;
    }
    const prior = this.record(run.runId);
    const unused = this.fresh(run.runId);
    // Already saved: the same attempts, not relaunched since, every tree snapshotted (Save Again takes a new pause anyway).
    if (!o.retry && unused && !unused.trees.some((t) => t.error || !t.snapshot) && calls.every((c) => unused.calls.some((x) => x.attempt === c.agentId))) {
      if (o.manual) void vscode.window.showInformationMessage(`Workflow Lens: the progress of "${name}" is already saved (pause #${unused.seq}).`);
      return undefined;
    }
    const stoppedAt = o.stoppedAt ?? run.endedAt ?? run.lastActivity;
    if (o.manual && !o.confirmed && stoppedAt && Date.now() - stoppedAt > 3600_000) {
      const go = 'Save Progress';
      const c = await vscode.window.showWarningMessage(
        `"${name}" stopped ${fmtDuration(Date.now() - stoppedAt)} ago. Save its interrupted agents' progress now?`,
        { modal: true, detail: `Edits made to these files since the run stopped are included in the snapshot (and the summary says it was saved late). ${PauseController.SNAPSHOT_TEXT}` },
        go,
      );
      if (c !== go) return undefined;
    }
    const r = await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: `Workflow Lens: saving the progress of "${name}"` }, () =>
      savePause({
        configDir: this.o.configDir(),
        run: { runId: run.runId, project: run.project, sessionId: run.sessionId, name: run.name },
        projectRoot: this.rootOf(run.project),
        calls,
        detail: (id) => this.store.attemptDetail(run.runId, id),
        editors: this.store.runFileEditors(run.runId),
        settled: o.settled ?? true,
        stoppedAt,
        journalSeq: this.store.journalPosition(run.runId) ?? 0,
        prior: prior && !prior.snapshotsDeleted ? prior : undefined,
      }),
    );
    this.reload();
    // git's own messages, for the log (the dashboard shows what the codes mean).
    for (const t of 'body' in r ? r.snapshots : []) if (t.detail) console.error(`Workflow Lens: snapshot of ${t.root} (${t.error ?? 'saved'}): ${t.detail}`);
    if ('error' in r) console.error(`Workflow Lens: saving the progress of ${run.runId} failed: ${r.error}`);
    if (!o.quiet) {
      const t = pauseToast(run.name, { result: r });
      if (t) this.showToast(run, { ...t, text: t.text.replace(/ paused([:.,])/, ' saved$1') });
    }
    return r;
  }

  // ---------------------------------------------------------------- Resume

  /**
   * The checks before a resume request is sent (true: send it). Asks to reopen the owner session
   * when it is closed (only that session can continue the run's interrupted agents); with saved
   * progress Resume has not used yet, restores set-aside files and offers to restore files the user
   * put back. Files still set aside after the saved progress was used (a resume from the chat) are
   * restored too.
   */
  async beforeResume(run: RunView): Promise<boolean> {
    if (this.pausing.has(run.runId)) {
      vscode.window.setStatusBarMessage(`Workflow Lens: saving the progress of "${noLinks(run.name)}"… Resume is available in a moment.`, 5000);
      return false;
    }
    const b = this.fresh(run.runId);
    const gate = resumeGate({ fresh: !!b, interrupted: this.store.interruptedCalls(run.runId).length, ownerClosed: ownerClosed(run.sessionId, this.control.liveSessions()) });
    if (gate === 'owner-closed') {
      const reopen = 'Reopen Session in Terminal…';
      const copy = 'Copy Resume Command';
      const c = await vscode.window.showWarningMessage(
        `The session that started "${noLinks(run.name)}" is closed.`,
        {
          modal: true,
          detail: `Only that session can resume the run, reuse its cached agents and continue its interrupted ones; another session would start it over. Reopen it (claude --resume ${run.sessionId}), then Resume again from the dashboard. Nothing was sent.`,
        },
        reopen,
        copy,
      );
      if (c === reopen) await this.reopenSession(run);
      else if (c === copy) await this.copyResumeCommand(run);
      return false;
    }
    if (gate === 'files' && b) return this.checkFiles(b);
    const used = this.record(run.runId);
    if (used && !used.snapshotsDeleted && setAsideCount(used)) return this.checkFiles(used, true);
    return true;
  }

  /**
   * Classifies the files, asks about restoring, restores, and drops restored set-aside files from
   * the record. `asideOnly`: only the set-aside files (the saved progress was used already). False: cancelled.
   */
  private async checkFiles(b: PauseBody, asideOnly = false): Promise<boolean> {
    const checks = await planResume(b, dirtyIn, asideOnly);
    const plan = restorePlan(checks);
    const list = (xs: string[]) => `${xs.slice(0, 10).join('\n')}${xs.length > 10 ? `\n… and ${xs.length - 10} more` : ''}`;
    const asideOffered = checks.flatMap((c) => (c.branchChanged ? c.aside : c.aside.filter((a) => a.moved)).flatMap((a) => a.reverted));
    const changed = checks.flatMap((c) => c.files.filter((f) => f.state === 'changed').map((f) => f.path));
    const changedNote = changed.length ? `\n\n${plural(changed.length, 'file was', 'files were')} changed since the pause and ${changed.length === 1 ? 'is' : 'are'} left as ${changed.length === 1 ? 'it is' : 'they are'}: ${changed.slice(0, 5).join(', ')}${changed.length > 5 ? ', …' : ''}.` : '';
    const sw = plan.branchSwitch;
    const moved = sw ? `Paused on ${sw.from ?? '(detached)'}, but the checkout is now on ${sw.to ?? '(detached)'}: the resumed agents will work on ${sw.to ?? 'the current commit'}.` : plan.newCommits ? 'The branch has new commits since the pause: a file is restored only if those commits did not change it.' : '';
    let restore = false;
    if (plan.offer.length) {
      const yes = `Restore ${plural(plan.offer.length, 'File')} and Resume`;
      const c = await vscode.window.showWarningMessage(
        `${plural(plan.offer.length, 'file')} the paused agents changed ${plan.offer.length === 1 ? 'is' : 'are'} back to the committed version.`,
        {
          modal: true,
          detail: `${list(plan.offer)}\n\nRestore puts the paused agents' version back from the snapshot (each file only if it is still the committed version).${asideOffered.length ? ` ${plural(asideOffered.length, 'of them was', 'of them were')} set aside at the pause; since HEAD moved, ${asideOffered.length === 1 ? 'it is' : 'they are'} not restored without asking.` : ''} Without restoring, ${plan.offer.length === 1 ? 'it stays' : 'they stay'} at the committed version.${moved ? `\n\n${moved}` : ''}${changedNote}`,
        },
        yes,
        'Resume Without Restoring',
      );
      if (!c) return false;
      restore = c === yes;
    } else if (moved) {
      vscode.window.setStatusBarMessage(`Workflow Lens: ${moved}`, 8000);
    }
    const applied = await applyResume(b, checks, restore, dirtyIn);
    try {
      await recordRestoredAside(this.o.configDir(), b, applied.restoredAside);
    } catch (e) {
      void vscode.window.showWarningMessage(plainNotice(`Workflow Lens: the restored set-aside files could not be removed from the saved progress (${(e as Error).message.slice(0, 200)}); it still lists them.`));
    }
    this.reload();
    if (applied.errors.length) void vscode.window.showWarningMessage(plainNotice(`Workflow Lens: some files could not be restored (${applied.errors[0]}).`));
    else if (applied.restored.length) vscode.window.setStatusBarMessage(`Workflow Lens: restored ${plural(applied.restored.length, 'file')} from the snapshot`, 5000);
    return true;
  }

  // ---------------------------------------------------------------- other operations

  /** A dashboard request (validated: a known op, a tracked run). */
  async op(runId: string, op: PauseOp, arg: { path?: string; key?: string } = {}): Promise<void> {
    if (!RUN_ID_RE.test(runId) || !PAUSE_OPS.includes(op)) return;
    const run = this.store.getRun(runId);
    if (!run) return;
    switch (op) {
      case 'save':
        await this.saveNow(run, { manual: true });
        return;
      case 'retry':
        await this.saveNow(run, { manual: true, retry: true });
        return;
      case 'delete':
        return this.deleteProgress(run);
      case 'copySummary':
        return this.copySummary(run);
      case 'openSummary':
        return this.openSummary(runId);
      case 'showChanges':
        return this.showChanges(runId, arg.path, arg.key);
      case 'setAside':
        return this.setAside(runId);
      case 'restoreSetAside':
        return this.restoreSetAsideFiles(runId);
      case 'reopenSession':
        return this.reopenSession(run);
      case 'copyResumeCommand':
        return this.copyResumeCommand(run);
      case 'cancelPause':
        return this.cancelPause(runId);
      case 'openAttemptTranscript': {
        const c = this.record(runId)?.calls.find((x) => x.key === arg.key);
        const f = c ? this.store.attemptDetail(runId, c.attempt)?.transcript : undefined;
        if (f) void vscode.commands.executeCommand('vscode.open', vscode.Uri.file(f));
        return;
      }
    }
  }

  /** Cancel Pause: only while the stop request waits in the chat (afterwards the run is stopping or stopped, and a Pause has nothing to undo). */
  cancelPause(runId: string) {
    const p = this.pausing.get(runId);
    if (!p || p.state !== 'waiting-chat') return;
    p.cancelled = true;
    this.suppressed.delete(runId);
    this.setPausing(runId, undefined);
    void vscode.window.showInformationMessage('Workflow Lens: Pause cancelled, and nothing was saved. The prefilled stop message is still in the Claude chat: if you send it, the run stops like a Stop.');
  }

  /** Delete Saved Progress…: the snapshot refs and the record. The working tree is not touched. */
  async deleteProgress(run: RunView | undefined, runId = run?.runId): Promise<void> {
    if (!runId) return;
    const rec = this.records.get(runId);
    if (!rec) {
      void vscode.window.showInformationMessage('Workflow Lens: this run has no saved progress.');
      return;
    }
    const b = 'body' in rec ? rec.body : undefined;
    const aside = b ? setAsideCount(b) : 0;
    // A record that cannot be read names no refs: this run's refs in the project's repository go with it.
    const root = !b && run ? this.rootOf(run.project) : undefined;
    const restoreFirst = 'Restore Set-Aside Files…';
    const ok = await vscode.window.showWarningMessage(
      `Delete the saved progress of "${noLinks(run?.name ?? b?.workflowName ?? runId)}"?`,
      {
        modal: true,
        detail: b
          ? `Deletes the snapshot${b.trees.length === 1 ? '' : 's'} (refs/workflow-lens/pauses/${runId}/…) and the summary. Files in your working tree are not changed. Resume still continues the interrupted agents, but no longer checks or restores files from the snapshot.${aside ? `\n\n${plural(aside, 'file')} set aside at the pause ${aside === 1 ? 'is' : 'are'} only in the snapshot, your own edits to ${aside === 1 ? 'it' : 'them'} included: deleting loses ${aside === 1 ? 'it' : 'them'}. Restore ${aside === 1 ? 'it' : 'them'} first if you need ${aside === 1 ? 'it' : 'them'}.` : ''}`
          : root
            ? `The record cannot be used. It is deleted, with this run's snapshot refs in ${root} (refs/workflow-lens/pauses/${runId}/…). Files set aside at a pause of this run are only in those refs: deleting loses them, your own edits to them included. Files in your working tree are not changed.`
            : `The record cannot be used; it is deleted. This run's snapshot refs stay in its repository, since its project folder is not open in this window (git for-each-ref refs/workflow-lens/pauses/${runId}/ lists them; a later pause of this run is numbered after them).`,
      },
      'Delete',
      ...(aside ? [restoreFirst] : []),
    );
    if (ok === restoreFirst) return this.restoreSetAsideFiles(runId);
    if (ok !== 'Delete') return;
    if (b) await dropProgress(this.o.configDir(), b);
    else {
      if (root) await deleteRunRefs(root, runId);
      deletePause(this.o.configDir(), runId);
    }
    this.reload();
  }

  /** Restore Set-Aside Files…: the files Set Aside put back to the committed version come back from the snapshot (without resuming). */
  async restoreSetAsideFiles(runId?: string): Promise<void> {
    if (!runId) {
      const withAside = [...this.records.entries()].flatMap(([id, r]) => ('body' in r && setAsideCount(r.body) ? [{ id, b: r.body }] : []));
      if (!withAside.length) {
        void vscode.window.showInformationMessage('Workflow Lens: no run has files set aside.');
        return;
      }
      const pick =
        withAside.length === 1
          ? withAside[0]
          : (await vscode.window.showQuickPick(withAside.map((x) => ({ label: x.b.workflowName, description: `${plural(setAsideCount(x.b), 'file')} set aside · ${x.id}`, x })), { title: 'Restore set-aside files of…' }))?.x;
      if (!pick) return;
      runId = pick.id;
    }
    const b = this.record(runId);
    if (!b || !setAsideCount(b)) {
      void vscode.window.showInformationMessage('Workflow Lens: this run has no files set aside.');
      return;
    }
    const files = pendingSetAside(b).flatMap((g) => g.paths);
    const ok = await vscode.window.showWarningMessage(
      `Restore ${plural(files.length, 'file')} set aside at the pause of "${noLinks(b.workflowName)}"?`,
      { modal: true, detail: `${files.slice(0, 10).join('\n')}${files.length > 10 ? `\n… and ${files.length - 10} more` : ''}\n\nEach file comes back from the snapshot only if it is still the committed version; a file changed since is left as it is (and stays listed). Nothing is resumed.` },
      'Restore',
    );
    if (ok !== 'Restore') return;
    try {
      const r = await restoreSetAside(this.o.configDir(), b, dirtyIn);
      this.reload();
      const left = r.left.length ? ` Left as ${r.left.length === 1 ? 'it is' : 'they are'}: ${r.left.slice(0, 5).map((x) => `${x.path} (${x.reason})`).join('; ')}${r.left.length > 5 ? '; …' : ''}.` : '';
      const err = r.errors.length ? ` ${r.errors[0]}.` : '';
      const show = r.left.length || r.errors.length ? vscode.window.showWarningMessage : vscode.window.showInformationMessage;
      void show(plainNotice(`Workflow Lens: restored ${plural(r.restored.length, 'set-aside file')}.${left}${err}`));
    } catch (e) {
      void vscode.window.showErrorMessage(plainNotice(`Workflow Lens: the set-aside files could not be restored (${(e as Error).message.slice(0, 200)}).`));
    }
  }

  private summaryOf(runId: string): string | undefined {
    const b = this.record(runId);
    if (!b) return undefined;
    const run = this.store.getRun(runId);
    const view = run ? this.decorate(run).pause : undefined;
    return summaryMarkdown(b, { agentsDone: run?.totals.agentsDone, agentsTotal: run?.totals.agentsTotal, view });
  }

  /** The summary document (virtual, read-only). */
  summaryText(runId: string): string {
    return this.summaryOf(runId) ?? '_This run has no saved progress (it was deleted or never saved)._\n';
  }

  async copySummary(run: RunView) {
    const s = this.summaryOf(run.runId);
    if (!s) return;
    await vscode.env.clipboard.writeText(s);
    vscode.window.setStatusBarMessage('Workflow Lens: summary copied', 3000);
  }

  async openSummary(runId: string) {
    const b = RUN_ID_RE.test(runId) ? this.record(runId) : undefined;
    if (!b) {
      void vscode.window.showInformationMessage('Workflow Lens: this run has no saved progress.');
      return;
    }
    const name = `${b.workflowName.replace(/[^A-Za-z0-9_.-]+/g, '-').replace(/^[-.]+|-+$/g, '').slice(0, 60) || 'workflow'}-pause-${b.seq}.md`;
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.from({ scheme: PAUSE_DOC_SCHEME, path: `/${runId}/${name}` }));
    await vscode.window.showTextDocument(doc, { preview: true });
  }

  /** The diff of one saved file (pause base ↔ snapshot); without a path, a pick of the changed files. */
  async showChanges(runId: string, rel?: string, key?: string) {
    const b = this.record(runId);
    if (!b || b.snapshotsDeleted) return;
    const items = b.trees.flatMap((t) => (t.snapshot && t.base ? t.changes.map((c) => ({ t, c })) : []));
    let hit = rel !== undefined ? (items.find((x) => x.c.path === rel && (!key || b.calls.some((c) => c.key === key && c.tree === x.t.id))) ?? items.find((x) => x.c.path === rel)) : undefined;
    if (!hit) {
      if (rel !== undefined) return;
      const pick = await vscode.window.showQuickPick(
        items.map((x) => ({ label: x.c.path, description: `${x.c.status === 'A' ? 'new' : x.c.status === 'D' ? 'deleted' : `+${x.c.add ?? 0} −${x.c.del ?? 0}`}${b.trees.length > 1 ? ` · ${treeLabel(x.t)}` : ''}`, x })),
        { title: `Saved changes of "${b.workflowName}" (pause #${b.seq})`, placeHolder: 'The file to compare with its committed version', matchOnDescription: true },
      );
      if (!pick) return;
      hit = pick.x;
    }
    const { t, c } = hit;
    const right = c.status === 'A' && t.untracked ? t.untracked : t.snapshot!;
    void vscode.commands.executeCommand('vscode.diff', this.rev.uri(t.root, t.base!, c.path), this.rev.uri(t.root, right, c.path), `${c.path} (pause #${b.seq}: committed ↔ saved)`, { preview: true });
  }

  /**
   * Set Aside…: puts the paused agents' files back to their committed version (their changes stay
   * in the snapshot; Resume restores them). Only while the saved progress is unused and the run is
   * not running, checked again after the dialogs.
   */
  async setAside(runId: string): Promise<void> {
    const usable = () => {
      const run = this.store.getRun(runId);
      return run && isActive(run) && !run.ownerClosed ? undefined : this.fresh(runId);
    };
    const b = usable();
    if (!b) {
      void vscode.window.showInformationMessage('Workflow Lens: Set Aside works only on a paused run whose saved progress Resume has not used yet.');
      return;
    }
    const tree = b.trees.find((t) => t.kind === 'checkout' && t.snapshot && t.base);
    if (!tree || !fs.existsSync(tree.root)) {
      void vscode.window.showInformationMessage('Workflow Lens: there is nothing to set aside (no snapshot of the shared checkout).');
      return;
    }
    const refs = { base: tree.base!, snapshot: tree.snapshot!, ...(tree.untracked ? { untracked: tree.untracked } : {}) };
    const eligible = setAsideEligible(b, tree.id);
    const can = await setAsideCandidates(tree.root, refs, eligible.paths, dirtyIn(tree.root));
    const sharedNote = eligible.shared.length ? ` Not offered: ${eligible.shared.slice(0, 3).map((x) => `${x.path} (${x.reason})`).join('; ')}${eligible.shared.length > 3 ? '; …' : ''}.` : '';
    if (!can.length) {
      void vscode.window.showInformationMessage(plainNotice(`Workflow Lens: no file can be set aside (each must be exactly as in the snapshot, differ from the committed version, have nothing staged and no unsaved changes, and no agent that is not paused may have edited it).${sharedNote}`));
      return;
    }
    const picked = await vscode.window.showQuickPick(
      can.map((p) => ({ label: p, picked: true })),
      { canPickMany: true, title: 'Set aside the paused agents\' changes', placeHolder: 'These files go back to their committed version; their content stays in the snapshot and Resume restores them' },
    );
    if (!picked?.length) return;
    const ok = await vscode.window.showWarningMessage(
      `Put ${plural(picked.length, 'file')} back to the committed version?`,
      {
        modal: true,
        detail: `Each file goes back to its committed version, including any uncommitted edits you made to it. Everything is in snapshot ${short(tree.snapshot)} (${tree.ref}) and comes back with Resume or Restore Set-Aside Files; Workflow Lens keeps that snapshot until then. Delete Saved Progress would lose them.`,
      },
      'Set Aside',
    );
    if (ok !== 'Set Aside') return;
    this.reload();
    const now = usable();
    if (!now || now.seq !== b.seq) {
      void vscode.window.showInformationMessage('Workflow Lens: nothing was set aside: the run was resumed, or its saved progress changed, meanwhile.');
      return;
    }
    let r: Awaited<ReturnType<typeof setAsidePicked>>;
    try {
      r = await setAsidePicked(this.o.configDir(), now, tree, picked.map((p) => p.label), dirtyIn(tree.root));
    } catch (e) {
      void vscode.window.showErrorMessage(plainNotice(`Workflow Lens: nothing was set aside: the saved progress could not be updated (${(e as Error).message.slice(0, 200)}).`));
      return;
    } finally {
      this.reload();
    }
    const skipped = r.skipped.length ? ` Skipped: ${r.skipped.slice(0, 5).map((s) => `${s.path} (${s.reason})`).join('; ')}${r.skipped.length > 5 ? '; …' : ''}.` : '';
    void vscode.window.showInformationMessage(plainNotice(`Workflow Lens: set aside ${plural(r.setAside.length, 'file')}; Resume (or Restore Set-Aside Files) brings them back.${skipped}`));
  }

  async reopenSession(run: RunView) {
    const live = this.control.liveSessions();
    if (live?.has(run.sessionId)) {
      void vscode.window.showInformationMessage('Workflow Lens: the session that started this run is open; switch to the window or terminal that has it.');
      return;
    }
    const root = this.rootOf(run.project);
    const cwd = checkResumeDir(root);
    const exe = cwd ? findExecutable('claude', process.env.PATH, cwd) : undefined;
    if (!cwd || !exe) {
      await this.copyResumeCommand(run, !cwd ? "the run's project folder is not open in this window" : 'the claude command was not found on PATH');
      return;
    }
    const ok = await vscode.window.showWarningMessage(
      `Reopen the session of "${noLinks(run.name)}" in a new terminal?`,
      { modal: true, detail: `Runs: ${exe} --resume ${run.sessionId}\nIn: ${cwd}\n\nThen use Resume in the dashboard, which checks the files first.` },
      'Reopen',
    );
    if (ok !== 'Reopen') return;
    // No shell: claude runs with an argument array (the session id is a validated UUID).
    vscode.window.createTerminal({ name: `Claude: ${noLinks(run.name).slice(0, 40)}`, cwd, shellPath: exe, shellArgs: ['--resume', run.sessionId] }).show();
  }

  async copyResumeCommand(run: RunView, why?: string) {
    await vscode.env.clipboard.writeText(resumeCommand(run.sessionId));
    void vscode.window.showInformationMessage(`Workflow Lens: ${why ? `${why}. ` : ''}Copied: ${resumeCommand(run.sessionId)} (run it in the project folder, then use Resume in the dashboard).`);
  }

  // ---------------------------------------------------------------- sweep

  /** Runs that completed after their pause lose their snapshots (the summary stays 7 days); old or orphaned records go. */
  async sweep() {
    this.lastSweep = Date.now();
    const configDir = this.o.configDir();
    const projectsDir = this.o.projectsDir();
    let changed = false;
    for (const [runId, rec] of this.records) {
      if (this.pausing.has(runId)) continue;
      const b = 'body' in rec ? rec.body : undefined;
      const run = this.store.getRun(runId);
      const saved = b ? Date.parse(b.savedAt) || 0 : 0;
      const runGone = !!b && !run && !fs.existsSync(runDirOf(sessionDirOf(path.join(projectsDir, b.project), b.sessionId), runId));
      const completed = !!run && run.status === 'completed' && (run.endedAt ?? 0) > saved;
      const action = sweepAction(b, { mtimeMs: rec.mtimeMs ?? Date.now(), completed, runGone, now: Date.now() });
      try {
        if (action === 'complete' && b) await completeRecord(configDir, b);
        else if (action === 'delete') {
          if (b) await dropProgress(configDir, b);
          else deletePause(configDir, runId);
        } else continue;
        changed = true;
      } catch (e) {
        console.error(`Workflow Lens: cleaning up the saved progress of ${runId} failed (tried again later): ${String((e as Error)?.message ?? e).slice(0, 300)}`);
      }
    }
    if (changed) this.reload();
  }
}

/** Files open with unsaved changes inside a folder (relative, forward slashes): they count as changed. */
function dirtyIn(root: string): ReadonlySet<string> {
  const out = new Set<string>();
  for (const d of vscode.workspace.textDocuments) {
    if (!d.isDirty || d.uri.scheme !== 'file') continue;
    const rel = path.relative(root, d.uri.fsPath);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) out.add(rel.split(path.sep).join('/'));
  }
  return out;
}

function mtime(f: string): number {
  try {
    return fs.statSync(f).mtimeMs;
  } catch {
    return 0;
  }
}

/** Read-only documents of a file at the pause base or in a snapshot (keys are opaque; content from git cat-file). */
class RevDocuments implements vscode.TextDocumentContentProvider {
  private readonly entries = new Map<string, { root: string; rev: string; rel: string }>();

  uri(root: string, rev: string, rel: string): vscode.Uri {
    const key = crypto.createHash('sha256').update(`${root}\0${rev}\0${rel}`).digest('hex').slice(0, 24);
    if (this.entries.size > 500) this.entries.clear();
    this.entries.set(key, { root, rev, rel });
    return vscode.Uri.from({ scheme: REV_SCHEME, path: `/${rel}`, query: key });
  }

  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    const e = this.entries.get(uri.query);
    if (!e || !FULL_SHA_RE.test(e.rev)) return '(Workflow Lens: this content is no longer available. Open the change again from the dashboard.)';
    const r = await fileAt(e.root, e.rev, e.rel);
    return 'text' in r ? r.text : 'missing' in r ? '' : `(Workflow Lens: ${r.error})`;
  }

  dispose() {
    this.entries.clear();
  }
}

/** The summary of a run's saved progress, as a Markdown document (workflow-lens-pause:/<runId>/summary.md). */
class SummaryDocuments implements vscode.TextDocumentContentProvider {
  private readonly emitter = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.emitter.event;
  constructor(private readonly owner: PauseController) {}

  provideTextDocumentContent(uri: vscode.Uri): string {
    const m = SUMMARY_RE.exec(uri.path);
    return m ? this.owner.summaryText(m[1]) : '_Not a Workflow Lens summary._\n';
  }

  refresh() {
    for (const d of vscode.workspace.textDocuments) if (d.uri.scheme === PAUSE_DOC_SCHEME) this.emitter.fire(d.uri);
  }

  dispose() {
    this.emitter.dispose();
  }
}
