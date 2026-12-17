// The Code section on the host side (block 4): pull requests and commits read from the
// transcripts (with live pull request status from the GitHub CLI), the git worktrees of the
// workspace's repositories, and the disk usage of Claude Code's files with "clean up old
// sessions". Everything is computed only while the dashboard shows the tab that needs it.
// Webview requests are untrusted: they are validated (parseCodeRequest) and every target is
// re-resolved here from the host's own state (scanner, `git worktree list`, a fresh disk check);
// destructive actions confirm with a modal that names exactly what changes and use the trash.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { ActorFiles, CleanupList, CodeActor, CodePrsView, CodeRequest, CodeTab, CodeUpdate, PrStatus, SessionCode, StorageView, WorktreeView, WorktreesView } from '../shared/code';
import { CODE_ID_RE, MAX_CLEANUP_BATCH, PR_URL_RE, fmtSize, noteText, parseCodeRequest, parsePrUrl, staleReason } from '../shared/code';
import { CodeScanner, findCommit, mergePrs, sessionCommits, type TranscriptCode } from '../data/codeLinks';
import { pathSize } from '../data/diskUsage';
import { Limiter } from '../data/exec';
import { fetchMergedPrsOfBranch, fetchPrStatus, ghHosts, isFresh } from '../data/gh';
import {
  checkLinkedWorktree,
  checkedOutElsewhere,
  gitBranchHead,
  gitDeleteMergedBranch,
  gitDeleteSquashedBranch,
  gitIsMerged,
  gitMergeChangesNothing,
  gitSquashMerged,
  gitShow,
  gitWorktreePrune,
  gitWorktreeRemove,
  listWorktrees,
  removalVerdict,
  repoId,
  repoOf,
  repoWorktrees,
  shortBranch,
  worktreeAdminDir,
  worktreeChanges,
  worktreeId,
  worktreeSubmodules,
  type PorcelainWorktree,
  type RepoInfo,
} from '../data/gitOps';
import { liveSessions } from '../data/live';
import { liveSessionCwds, liveSessionsInWorktree, worktreeContaining } from '../data/worktreeUse';
import { archiveName, checkSessionTrashable, cleanupCandidates, readSessionTitle, scanProject, scanStorage, taskOutputRoots, writeArchive, type SessionIndex, type TrashTarget } from '../data/storage';
import { listSessionDirs, runDirOf, sessionDirOf, sessionIdOfTranscript } from '../../bridge/claude-layout.mjs';
import { projectSlug, type WorkflowStore } from '../data/store';

/** The dashboard, as the controller sees it. */
export interface CodeSink {
  post(u: CodeUpdate): void;
  visible(): boolean;
  onDidChangeVisibility: vscode.Event<unknown>;
}

export interface CodeConfig {
  projectsDir: () => string;
  workspaceFolders: () => string[];
  /** A worktree was removed or pruned (the Explorer folders of removed worktrees go too). */
  onWorktreesChanged?: () => void;
}

const COMMIT_SCHEME = 'workflow-lens-commit';
const SCAN_BUDGET = 16 * 1024 * 1024;
const SCAN_POLL_MS = 5000;
/** How often the worktrees' "in use" badges (open sessions, running runs) are refreshed while the tab shows. */
const USE_EVERY_MS = 4000;
const SEND_THROTTLE_MS = 400;
const GH_CONCURRENCY = 4;
const MAX_FILES_PER_ACTOR = 300;
const MAX_TITLES = 400;
const MAX_LISTED = 12;

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
/** Non-modal notifications render [text](link): every message goes through noteText. */
const notify = {
  info: (m: string) => void vscode.window.showInformationMessage(noteText(m)),
  warn: (m: string) => void vscode.window.showWarningMessage(noteText(m)),
  error: (m: string) => void vscode.window.showErrorMessage(noteText(m)),
};
const cfg = () => vscode.workspace.getConfiguration('workflowLens');
const isDir = (p: string) => {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
};
const lexists = (p: string) => {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
};
const insidePath = (root: string, p: string) => p === root || p.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
const realOr = (p: string) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};

export class CodeController implements vscode.Disposable {
  /** The one controller of the extension (the dashboard panel attaches to it). */
  static instance?: CodeController;
  private sink?: CodeSink;
  private sinkSubs: vscode.Disposable[] = [];
  private readonly disposables: vscode.Disposable[] = [];
  private view: { tab: CodeTab | null; all: boolean; session: string | null } = { tab: null, all: false, session: null };

  // pull requests and commits
  private scanner?: CodeScanner;
  private scanKey = '';
  private scanOptsAt = 0;
  private entriesKey = '';
  private pendingFocus?: CodeTab;
  private scanTimer?: NodeJS.Timeout;
  private sendTimer?: NodeJS.Timeout;
  private lastPrsJson = '';
  private loading = false;
  private statuses = new Map<string, PrStatus>();
  private visiblePrs: string[] = [];
  /** The pull request URLs found in the transcripts (the only ones looked up or opened). */
  private knownPrs = new Set<string>();
  private gh = new Limiter(GH_CONCURRENCY);
  private ghQueued = new Set<string>();
  private ghBlocked = new Map<string, number>();
  private statusTimer?: NodeJS.Timeout;
  private statusOut = new Map<string, PrStatus>();
  /** The pull request chips on screen (runs, sessions, agents): their status is looked up like the tab's rows. */
  private chipPrs: string[] = [];
  /** Pull request URLs gh listed as merged for a worktree's branch (may be opened too). */
  private ghKnownPrs = new Set<string>();
  /** The store's pull requests (the chips), by snapshot generation. */
  private storePrs?: { generation: number; urls: Set<string> };
  /** Merged pull requests of worktree branches (`gh pr list`), by repository, branch and head. */
  private wtPrs = new Map<string, { at: number; pr?: { number: number; url: string }; failed?: boolean }>();
  private wtPrsQueued = new Set<string>();
  /** When the worktrees' "in use" badges were last brought up to date. */
  private useAt = 0;

  // worktrees
  private worktrees?: WorktreesView;
  private wtRepos = new Map<string, RepoInfo>();
  private wtLoading?: Promise<void>;
  private wtSizes = new Map<string, WorktreeView['size']>();
  private sizeAbort?: AbortController;

  // storage
  private storage?: StorageView;
  private storageIndex?: SessionIndex;
  private storageAbort?: AbortController;
  private cleanupBusy = false;

  constructor(
    private readonly store: WorkflowStore,
    private readonly config: CodeConfig,
  ) {
    CodeController.instance = this;
    this.disposables.push(
      vscode.workspace.registerTextDocumentContentProvider(COMMIT_SCHEME, { provideTextDocumentContent: (uri) => this.commitText(uri) }),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('workflowLens.claudeProjectsDir')) {
          this.scanner = undefined;
          this.storage = undefined;
          this.storageIndex = undefined;
          this.lastPrsJson = '';
          this.apply();
        } else if (e.affectsConfiguration('workflowLens.worktrees.staleDays') && this.worktrees) {
          this.restale();
          this.sendWorktrees();
        } else if (e.affectsConfiguration('workflowLens.pullRequests.liveStatus')) {
          this.lastPrsJson = '';
          this.schedulePrs();
          this.pumpGh();
        }
      }),
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        this.worktrees = undefined;
        this.wtRepos.clear();
        this.lastPrsJson = '';
        this.apply();
      }),
    );
  }

  dispose() {
    this.stopAll();
    this.sinkSubs.forEach((d) => d.dispose());
    this.disposables.forEach((d) => d.dispose());
    if (CodeController.instance === this) CodeController.instance = undefined;
  }

  // ---------------------------------------------------------------- the dashboard

  /** The dashboard attaches when it opens; the returned disposable detaches it. */
  attach(sink: CodeSink): vscode.Disposable {
    this.sinkSubs.forEach((d) => d.dispose());
    this.sink = sink;
    this.lastPrsJson = '';
    this.chipPrs = []; // a new webview reports its own chips
    this.sinkSubs = [sink.onDidChangeVisibility(() => this.apply())];
    return {
      dispose: () => {
        if (this.sink !== sink) return;
        this.sink = undefined;
        this.sinkSubs.forEach((d) => d.dispose());
        this.sinkSubs = [];
        this.view = { tab: null, all: this.view.all, session: null };
        this.chipPrs = [];
        this.stopAll();
      },
    };
  }

  /** Shows a tab in the dashboard (after a command opened it; repeated until the webview shows it). */
  focus(tab: CodeTab) {
    this.pendingFocus = tab;
    this.post({ kind: 'focus', tab });
  }

  private post(u: CodeUpdate) {
    this.sink?.post(u);
  }

  private active(tab: CodeTab): boolean {
    return !!this.sink && this.sink.visible() && this.view.tab === tab;
  }

  onMessage(raw: unknown) {
    const m = parseCodeRequest(raw);
    if (!m) {
      const o = raw && typeof raw === 'object' ? (raw as { action?: unknown; sessions?: unknown }) : undefined;
      if (o?.action === 'cleanup') {
        const n = Array.isArray(o.sessions) ? o.sessions.length : 0;
        notify.error(
          n > MAX_CLEANUP_BATCH
            ? `Workflow Lens: at most ${MAX_CLEANUP_BATCH} sessions can be cleaned up at a time (${n} were selected). Nothing was changed.`
            : 'Workflow Lens: that clean-up request was not valid. Nothing was changed.',
        );
      }
      return;
    }
    void this.handle(m);
  }

  private async handle(m: CodeRequest) {
    switch (m.action) {
      case 'view': {
        const scopeChanged = m.all !== this.view.all;
        const sessionChanged = m.session !== this.view.session;
        this.view = { tab: m.tab, all: !!m.all, session: m.session ?? null };
        if (scopeChanged) {
          this.scanOptsAt = 0;
          this.lastPrsJson = '';
        }
        if (this.pendingFocus) {
          if (m.tab === this.pendingFocus) this.pendingFocus = undefined;
          else if (m.tab) this.post({ kind: 'focus', tab: this.pendingFocus });
        }
        if (sessionChanged) this.lastPrsJson = '';
        this.apply();
        break;
      }
      case 'visiblePrs':
        // Only pull requests found in the transcripts are looked up.
        this.visiblePrs = m.urls.filter((u) => this.knownPrs.has(u));
        this.pumpGh();
        break;
      case 'chipPrs': {
        // The chips' pull requests come from the store's transcript reads (or the scanner's).
        this.chipPrs = m.urls.filter((u) => this.isKnownPr(u));
        const known = this.chipPrs.map((u) => this.statuses.get(u)).filter((x): x is PrStatus => !!x);
        if (known.length) this.post({ kind: 'status', statuses: known });
        this.pumpGh();
        break;
      }
      case 'refresh':
        if (m.tab === 'prs') {
          for (const s of this.statuses.values()) s.fetchedAt = 0;
          this.ghBlocked.clear();
          this.scanner?.discover(true);
          this.lastPrsJson = '';
          this.kickScan(0);
          this.pumpGh();
        } else if (m.tab === 'worktrees') {
          this.worktrees = undefined;
          this.wtSizes.clear();
          this.apply();
        } else {
          this.storageAbort?.abort();
          this.storage = undefined;
          this.storageIndex = undefined;
          this.apply();
        }
        break;
      case 'openPr':
        if (this.isKnownPr(m.url) && PR_URL_RE.test(m.url)) void vscode.env.openExternal(vscode.Uri.parse(m.url, true));
        break;
      case 'openCommit':
        await this.openCommit(m.id);
        break;
      case 'worktree':
        await this.worktreeOp(m.op, m.id, !!m.deleteBranch);
        break;
      case 'sizes':
        void this.computeSizes();
        break;
      case 'cancelSizes':
        this.sizeAbort?.abort();
        break;
      case 'prune':
        await this.prune(m.repo);
        break;
      case 'cleanupList':
        await this.cleanupList(m.slug, m.days);
        break;
      case 'cleanup':
        await this.cleanup(m.slug, m.days, m.sessions, m.archive);
        break;
      case 'revealStorage': {
        const projectsDir = this.config.projectsDir();
        const target =
          m.target === 'config'
            ? path.dirname(projectsDir)
            : m.target === 'projects'
              ? projectsDir
              : m.target === 'tasks'
                ? this.storage?.taskOutputs?.path
                : m.slug && this.storage?.projects.some((p) => p.slug === m.slug)
                  ? path.join(projectsDir, m.slug)
                  : undefined;
        if (target && isDir(target)) void vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(target));
        break;
      }
    }
  }

  /** Starts what the shown tab needs and stops the rest. */
  private apply() {
    const prs = this.active('prs');
    const wts = this.active('worktrees');
    const storage = this.active('storage');
    // The transcripts also tell which session created a worktree.
    if (prs || wts) this.kickScan(0);
    else this.stopScan();
    if (prs) this.schedulePrs();
    // The tab's rows and the chips on screen elsewhere.
    if (this.sink?.visible()) this.pumpGh();
    if (wts) {
      if (!this.worktrees) void this.loadWorktrees();
      else this.sendWorktrees();
    } else {
      this.sizeAbort?.abort();
    }
    if (storage) {
      if (!this.storage || this.storage.loading) void this.loadStorage();
      else this.post({ kind: 'storage', view: this.storage });
    } else if (this.storageAbort) {
      this.storageAbort.abort();
    }
  }

  private stopAll() {
    this.stopScan();
    this.sizeAbort?.abort();
    this.storageAbort?.abort();
    if (this.sendTimer) clearTimeout(this.sendTimer);
    if (this.statusTimer) clearTimeout(this.statusTimer);
    this.sendTimer = this.statusTimer = undefined;
  }

  // ---------------------------------------------------------------- transcripts

  /** This workspace's projects (and the worktrees Claude created under them), or every project. */
  private scopeProjects(): string[] | null {
    const folders = this.config.workspaceFolders();
    if (this.view.all || !folders.length) return null;
    const slugs = folders.map((f) => projectSlug(f));
    let names: string[] = [];
    try {
      names = fs.readdirSync(this.config.projectsDir());
    } catch {
      names = [];
    }
    return names.filter((n) => slugs.some((s) => n === s || n.startsWith(`${s}--claude-worktrees-`)));
  }

  private scanOptions() {
    return { projectsDir: this.config.projectsDir(), projects: this.scopeProjects(), workspaceRoot: this.config.workspaceFolders()[0] };
  }

  /** Creates the scanner, or gives it the current scope (re-read at most every 15 s: it lists the projects folder). */
  private ensureScanner() {
    const now = Date.now();
    if (this.scanner && now - this.scanOptsAt < 15_000 && now >= this.scanOptsAt) return;
    const o = this.scanOptions();
    const key = JSON.stringify(o);
    if (!this.scanner) this.scanner = new CodeScanner(o);
    else if (key !== this.scanKey) this.scanner.setOptions(o);
    this.scanKey = key;
    this.scanOptsAt = now;
  }

  private kickScan(delay: number) {
    if (this.scanTimer) {
      if (delay > 0) return;
      clearTimeout(this.scanTimer);
    }
    this.scanTimer = setTimeout(() => this.scanStep(), delay);
  }

  private stopScan() {
    if (this.scanTimer) clearTimeout(this.scanTimer);
    this.scanTimer = undefined;
  }

  private scanStep() {
    this.scanTimer = undefined;
    if (!this.active('prs') && !this.active('worktrees')) return;
    this.ensureScanner();
    let r: { changed: boolean; more: boolean };
    try {
      r = this.scanner!.step(SCAN_BUDGET);
    } catch (e) {
      r = { changed: false, more: false };
      console.error('Workflow Lens: reading transcripts for the Code section failed', e);
    }
    const wasLoading = this.loading;
    this.loading = r.more;
    if (r.changed || r.more || wasLoading !== r.more) {
      this.schedulePrs();
      // Who created each worktree: once the scan is through (the records may have come in earlier steps).
      if ((r.changed || wasLoading) && this.worktrees && !r.more) {
        const key = [...(this.scanner?.worktreeEntries().keys() ?? [])].join('\0');
        if (key !== this.entriesKey) {
          this.entriesKey = key;
          this.annotateWorktrees();
        }
      }
    }
    // Sessions open and close, runs end: the worktrees' "in use" badges follow.
    if (this.worktrees && this.active('worktrees') && Math.abs(Date.now() - this.useAt) >= USE_EVERY_MS) {
      this.useAt = Date.now();
      if (this.applyUse()) this.sendWorktrees();
    }
    this.scanTimer = setTimeout(() => this.scanStep(), r.more ? 15 : SCAN_POLL_MS);
  }

  private schedulePrs() {
    if (this.sendTimer || !this.active('prs')) return;
    this.sendTimer = setTimeout(() => {
      this.sendTimer = undefined;
      this.sendPrs();
    }, SEND_THROTTLE_MS);
  }

  /** A label for who did something: the store's view when it tracks the agent, else its files. */
  private actorOf = (t: TranscriptCode): CodeActor => {
    const a = t.actor();
    if (a.kind === 'session') return a;
    if (a.kind === 'run' && a.runId) {
      const run = this.store.getRun(a.runId);
      const agent = run && [...run.agents, ...(run.superseded ?? [])].find((x) => x.agentId === a.agentId || x.attempts?.some((y) => y.agentId === a.agentId));
      if (run && agent) {
        a.agentKey = agent.key;
        a.label = `${run.name} · ${agent.label || agent.key}`;
        return a;
      }
    } else if (a.agentId) {
      const v = this.store.getSessionAgent(a.sessionId, a.agentId);
      if (v) {
        a.label = v.label;
        return a;
      }
    }
    a.label = this.scanner?.agentLabel(a, t.project);
    return a;
  };

  private sendPrs() {
    if (!this.active('prs')) return;
    const sc = this.scanner;
    const statusOff = cfg().get<boolean>('pullRequests.liveStatus', true) === false;
    if (!sc) {
      this.post({ kind: 'prs', view: { scope: this.view.all ? 'all' : 'workspace', sessions: [], prs: [], loading: true, statusOff } });
      return;
    }
    const found = sc.sessions();
    const prs = mergePrs(found, this.actorOf);
    this.knownPrs = new Set(prs.map((p) => p.url));
    const snap = this.store.getSnapshot();
    const tracked = new Map(snap.sessions.map((s) => [s.sessionId, s]));
    const home = os.homedir();
    const repoLabel = (dir: string | undefined) => (dir ? (dir === home || dir.startsWith(home + path.sep) ? `~${dir.slice(home.length)}` : dir) : undefined);
    const sessions: SessionCode[] = found.map((s) => {
      const t = tracked.get(s.sessionId);
      const files = new Set<string>();
      for (const tr of s.transcripts) for (const p of tr.files.keys()) files.add(p);
      const out: SessionCode = {
        sessionId: s.sessionId,
        project: s.project,
        title: t?.title ?? s.title,
        live: t?.live || undefined,
        lastAt: Math.max(s.lastAt ?? 0, t?.lastActivity ?? 0) || undefined,
        prs: prs.filter((p) => p.sessions.includes(s.sessionId) || p.createdBy?.sessionId === s.sessionId).map((p) => p.url),
        commits: sessionCommits(s, this.actorOf, repoLabel),
        fileCount: files.size,
      };
      if (s.sessionId === this.view.session) out.files = this.sessionFiles(s.transcripts);
      return out;
    });
    sessions.sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0));
    const view: CodePrsView = { scope: this.view.all ? 'all' : 'workspace', sessions, prs, loading: this.loading, progress: this.loading ? sc.progress() : undefined, statusOff };
    const json = JSON.stringify(view);
    if (json === this.lastPrsJson) return;
    this.lastPrsJson = json;
    this.post({ kind: 'prs', view });
    // Statuses already known go along (the webview may have been reloaded).
    if (this.statuses.size) this.post({ kind: 'status', statuses: [...this.statuses.values()].filter((s) => prs.some((p) => p.url === s.url)) });
  }

  /**
   * The files each actor of a session wrote or edited: the store's (the agent inspector's) for
   * the agents and workflow agents it tracks, the scanner's otherwise.
   */
  private sessionFiles(transcripts: TranscriptCode[]): ActorFiles[] {
    const out: ActorFiles[] = [];
    for (const t of transcripts) {
      const actor = this.actorOf(t);
      let files = [...t.files.values()];
      if (actor.kind === 'run' && actor.runId && actor.agentKey) {
        const d = this.store.getAgentDetail({ scope: 'run', runId: actor.runId, agentKey: actor.agentKey });
        if (d && d.agentId === actor.agentId && d.files.length >= files.length) files = d.files;
      } else if (actor.kind === 'agent' && actor.agentId) {
        const d = this.store.getAgentDetail({ scope: 'session', sessionId: actor.sessionId, agentId: actor.agentId });
        if (d && d.files.length >= files.length) files = d.files;
      }
      if (!files.length) continue;
      files.sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0));
      out.push({ actor, files: files.slice(0, MAX_FILES_PER_ACTOR), more: files.length > MAX_FILES_PER_ACTOR ? files.length - MAX_FILES_PER_ACTOR : undefined });
    }
    const order = { session: 0, run: 1, agent: 2 };
    return out.sort((a, b) => order[a.actor.kind] - order[b.actor.kind]);
  }

  // ---------------------------------------------------------------- pull request status (gh)

  /**
   * A pull request URL found in the transcripts (the scanner's, or the store's for the chips), or
   * one gh listed for a worktree's branch: the only ones looked up or opened.
   */
  private isKnownPr(url: string): boolean {
    if (this.knownPrs.has(url) || this.ghKnownPrs.has(url)) return true;
    const snap = this.store.getSnapshot();
    if (this.storePrs?.generation !== snap.generation) {
      const urls = new Set<string>();
      const add = (l?: string[]) => l?.forEach((u) => urls.add(u));
      const walk = (list: Array<{ prs?: string[]; children?: unknown[] }>) => {
        for (const a of list) {
          add(a.prs);
          if (a.children) walk(a.children as typeof list);
        }
      };
      for (const r of snap.runs) {
        add(r.prs);
        walk([...r.agents, ...(r.superseded ?? [])]);
      }
      walk(snap.agents);
      for (const x of snap.sessions) add(x.prs);
      this.storePrs = { generation: snap.generation, urls };
    }
    return this.storePrs.urls.has(url);
  }

  /** The pull requests whose status is wanted now: the Pull requests tab's rows on screen, and the chips on screen anywhere in the dashboard. */
  private wantedPrs(): string[] {
    const out = new Set<string>();
    if (this.active('prs')) for (const u of this.visiblePrs) out.add(u);
    if (this.sink?.visible()) for (const u of this.chipPrs) out.add(u);
    return [...out];
  }

  /** Whether gh lookups under any of these keys (a host, '*' for all, 'list' for gh pr list) wait now; an expired block does not hide an active one. */
  private ghWaits(...keys: string[]): boolean {
    const now = Date.now();
    return keys.some((k) => (this.ghBlocked.get(k) ?? 0) > now);
  }

  /** Looks up the status of the visible rows and chips that are not fresh, at most GH_CONCURRENCY at a time. */
  private pumpGh() {
    if (!this.sink?.visible() || cfg().get<boolean>('pullRequests.liveStatus', true) === false) return;
    const now = Date.now();
    // A URL in a transcript can name any host, and gh sends GH_ENTERPRISE_TOKEN to every host
    // that is not github.com: only github.com, GH_HOST and hosts gh is logged in to are asked.
    const hosts = ghHosts();
    for (const url of this.wantedPrs()) {
      if (this.ghQueued.has(url) || isFresh(this.statuses.get(url), now)) continue;
      const host = PR_URL_RE.exec(url)?.[1] ?? '';
      if (!hosts.has(host.toLowerCase())) {
        const s: PrStatus = { url, fetchedAt: now, error: { kind: 'auth', message: `Not looked up: gh is not logged in to ${host} (run gh auth login --hostname ${host}, or set GH_HOST to it, then Refresh).` } };
        this.statuses.set(url, s);
        this.queueStatus(s);
        continue;
      }
      if (this.ghWaits(host, '*')) continue;
      this.ghQueued.add(url);
      this.queueStatus({ ...(this.statuses.get(url) ?? { url }), pending: true });
      void this.gh.run(async () => {
        // Still wanted? (The row or chip may have scrolled away, or the tab closed, while it waited.)
        if (!this.wantedPrs().includes(url) || this.ghWaits(host, '*')) {
          this.ghQueued.delete(url);
          const cur = this.statuses.get(url);
          this.queueStatus(cur ?? { url });
          return;
        }
        const s = await fetchPrStatus(url);
        this.ghQueued.delete(url);
        if (s.error?.kind === 'missing') this.ghBlocked.set('*', Date.now() + 15 * 60e3);
        else if (s.error?.kind === 'rate') this.ghBlocked.set(host, Date.now() + 10 * 60e3);
        this.statuses.set(url, s);
        this.queueStatus(s);
      });
    }
  }

  private queueStatus(s: PrStatus) {
    this.statusOut.set(s.url, s);
    if (this.statusTimer) return;
    this.statusTimer = setTimeout(() => {
      this.statusTimer = undefined;
      const statuses = [...this.statusOut.values()];
      this.statusOut.clear();
      if (statuses.length) this.post({ kind: 'status', statuses });
    }, 150);
  }

  // ---------------------------------------------------------------- commits

  private async openCommit(id: string) {
    if (!CODE_ID_RE.test(id) || !this.scanner) return;
    const c = findCommit(this.scanner.sessions(), id);
    if (!c) {
      notify.warn('Workflow Lens: that commit is no longer in the scanned transcripts.');
      return;
    }
    const uri = vscode.Uri.from({ scheme: COMMIT_SCHEME, path: `/${c.sha.slice(0, 12)}.diff`, query: `id=${id}` });
    try {
      const doc = await vscode.workspace.openTextDocument(uri);
      await vscode.window.showTextDocument(doc, { preview: true });
    } catch (e) {
      notify.error(`Workflow Lens: could not show the commit: ${(e as Error).message}`);
    }
  }

  /** `git show` of a commit, in the folder its transcript recorded (or a workspace repository sharing its objects). */
  private async commitText(uri: vscode.Uri): Promise<string> {
    const id = /(?:^|&)id=([0-9a-f]{16,40})(?:&|$)/.exec(uri.query)?.[1];
    if (!id || !this.scanner) return 'This commit is no longer known (reopen it from the Code section).';
    const c = findCommit(this.scanner.sessions(), id);
    if (!c) return 'This commit is no longer in the scanned transcripts.';
    // The commit's folder (a cwd recorded in the transcript), then the workspace folders: a
    // removed worktree's commits are still in its repository.
    // The subject must match the transcript's, wherever it is looked up (a short hash can name
    // another commit in another repository); without a subject, only the recorded folders.
    const subject = c.subject.trim() || undefined;
    const dirs = [...c.dirs, ...(subject ? this.config.workspaceFolders() : [])].filter((d, i, all) => path.isAbsolute(d) && all.indexOf(d) === i && isDir(d));
    let last = 'None of the folders it may belong to exists anymore.';
    for (const d of dirs) {
      const r = await gitShow(d, c.sha, { subject });
      if ('text' in r) return r.text;
      last = r.error;
    }
    return `Commit ${c.sha}${subject ? ` (${subject})` : ''} was not found.\n\nLast error: ${last}\nTried: ${dirs.join(', ') || '(no folder)'}`;
  }

  // ---------------------------------------------------------------- worktrees

  private staleDays(): number {
    const n = cfg().get<number>('worktrees.staleDays', 14);
    return typeof n === 'number' && isFinite(n) && n >= 1 ? Math.min(3650, Math.floor(n)) : 14;
  }

  private loadWorktrees(): Promise<void> {
    if (this.wtLoading) return this.wtLoading;
    this.worktrees = { repos: this.worktrees?.repos ?? [], staleDays: this.staleDays(), loading: true };
    this.sendWorktrees();
    this.wtLoading = (async () => {
      const repos: WorktreesView['repos'] = [];
      const seen = new Set<string>();
      let note: string | undefined;
      for (const folder of this.config.workspaceFolders()) {
        const info = await repoOf(folder);
        if ('error' in info) {
          if (info.missing) note = info.error;
          continue;
        }
        const key = realOr(info.commonDir);
        if (seen.has(key)) continue;
        seen.add(key);
        this.wtRepos.set(info.root, info);
        const r = await repoWorktrees(info.root);
        if ('error' in r) repos.push({ id: repoId(info.root), repo: info.root, worktrees: [], error: r.error });
        else repos.push({ id: repoId(info.root), repo: info.root, defaultBranch: r.defaultBranch, worktrees: r.worktrees });
      }
      if (!repos.length && !note) note = this.config.workspaceFolders().length ? 'No workspace folder is in a git repository.' : 'Open a folder that is in a git repository to see its worktrees.';
      this.worktrees = { repos, staleDays: this.staleDays(), loading: false, note };
      this.annotateWorktrees();
    })().finally(() => {
      this.wtLoading = undefined;
    });
    return this.wtLoading;
  }

  /** Adds who created each worktree (transcripts, the run in its name), sessions run in it, sizes and the stale marker. */
  private annotateWorktrees() {
    const v = this.worktrees;
    if (!v) return;
    const entries = this.scanner?.worktreeEntries();
    const projectsDir = this.config.projectsDir();
    const snap = this.store.getSnapshot();
    const titles = new Map(snap.sessions.map((s) => [s.sessionId, s.title]));
    for (const repo of v.repos) {
      for (const w of repo.worktrees) {
        const e = entries?.get(w.path) ?? entries?.get(realOr(w.path));
        if (e) w.sessionId = e.sessionId;
        else if (w.runId) w.sessionId = this.store.getRun(w.runId)?.sessionId ?? this.runSession(repo.repo, w.runId);
        if (w.sessionId) w.sessionTitle = titles.get(w.sessionId) ?? this.titleOf(w.sessionId);
        if (!w.main) {
          let n = 0;
          try {
            n = fs.readdirSync(path.join(projectsDir, projectSlug(w.path))).filter((f) => !!sessionIdOfTranscript(f)).length;
          } catch {
            n = 0;
          }
          w.sessionCount = n || undefined;
        }
        w.size = this.wtSizes.get(w.id);
      }
    }
    this.mergedPrSignals();
    this.applyUse();
    this.restale();
    this.sendWorktrees();
  }

  /**
   * The secondary squash-merge signal: a merged pull request into the default branch whose head
   * commit is the branch's head. From the statuses already looked up (Pull requests tab, chips),
   * else, with live status on and the Worktrees tab shown, `gh pr list --head <branch> --state
   * merged` (through the same limiter and back-off as the status lookups; kept 10 minutes) for
   * branches that are neither merged nor proved squash-merged.
   */
  private mergedPrSignals() {
    const v = this.worktrees;
    if (!v) return;
    const live = cfg().get<boolean>('pullRequests.liveStatus', true) !== false;
    const now = Date.now();
    for (const repo of v.repos) {
      const base = repo.defaultBranch?.replace(/^origin\//, '');
      if (!base) continue;
      for (const w of repo.worktrees) {
        if (w.main || w.merged || w.prunable || w.mergedPr || !w.branch || !w.head) continue;
        const hit = [...this.statuses.values()].find((x) => x.state === 'MERGED' && x.headOid === w.head && x.base === base);
        const p = hit ? parsePrUrl(hit.url) : undefined;
        if (p) {
          w.mergedPr = { number: p.number, url: p.url };
          continue;
        }
        if (w.squashMerged) continue;
        const key = `${repo.repo}\0${w.branch}\0${w.head}`;
        const c = this.wtPrs.get(key);
        if (c && now - c.at < (c.failed ? 3 * 60e3 : 10 * 60e3) && now >= c.at) {
          if (c.pr) w.mergedPr = c.pr;
          continue;
        }
        if (!live || !this.active('worktrees') || this.wtPrsQueued.has(key) || this.ghWaits('*', 'list')) continue;
        this.wtPrsQueued.add(key);
        const [dir, branch, head] = [repo.repo, w.branch, w.head];
        void this.gh.run(async () => {
          if (!this.active('worktrees')) {
            this.wtPrsQueued.delete(key);
            return;
          }
          const r = await fetchMergedPrsOfBranch(dir, branch);
          this.wtPrsQueued.delete(key);
          if ('error' in r) {
            if (r.error.kind === 'missing') this.ghBlocked.set('*', Date.now() + 15 * 60e3);
            else if (r.error.kind === 'rate') this.ghBlocked.set('list', Date.now() + 10 * 60e3);
            this.wtPrs.set(key, { at: Date.now(), failed: true });
            return;
          }
          const pr = r.prs.find((x) => x.headOid === head && x.base === base);
          if (this.wtPrs.size >= 500) this.wtPrs.delete(this.wtPrs.keys().next().value!);
          this.wtPrs.set(key, { at: Date.now(), pr: pr ? { number: pr.number, url: pr.url } : undefined });
          if (!pr) return;
          this.ghKnownPrs.add(pr.url);
          for (const rv of this.worktrees?.repos ?? []) for (const x of rv.worktrees) if (rv.repo === dir && x.branch === branch && x.head === head && !x.merged) x.mergedPr = { number: pr.number, url: pr.url };
          this.restale();
          this.sendWorktrees();
        });
      }
    }
  }

  /** The proof git branch -D needs: patch-equivalent to a commit of the default branch (git cherry), and merging it would change nothing (git merge-tree). */
  private async squashProved(repo: string, head: string, base: string): Promise<boolean> {
    return (await gitSquashMerged(repo, head, base)) === true && (await gitMergeChangesNothing(repo, head, base)) === true;
  }

  private restale() {
    const v = this.worktrees;
    if (!v) return;
    v.staleDays = this.staleDays();
    const now = Date.now();
    for (const repo of v.repos) for (const w of repo.worktrees) w.stale = staleReason(w, { staleDays: v.staleDays, now, defaultBranch: repo.defaultBranch });
  }

  /** The session of a workflow run whose folder is in the repository's project (runs older than the tracked window). */
  private runSession(repo: string, runId: string): string | undefined {
    const dir = path.join(this.config.projectsDir(), projectSlug(repo));
    for (const s of listSessionDirs(dir)) if (isDir(runDirOf(sessionDirOf(dir, s), runId))) return s;
    return undefined;
  }

  private titleOf(sessionId: string): string | undefined {
    const sc = this.scanner;
    if (!sc) return undefined;
    for (const p of sc.options.projects ?? []) {
      const t = sc.titleOf(p, sessionId);
      if (t) return t;
    }
    return undefined;
  }

  private sendWorktrees() {
    if (this.worktrees && this.active('worktrees')) this.post({ kind: 'worktrees', view: this.worktrees });
  }

  private findWorktree(id: string): WorktreeView | undefined {
    for (const r of this.worktrees?.repos ?? []) for (const w of r.worktrees) if (w.id === id) return w;
    return undefined;
  }

  /** Disk sizes of every worktree but the main one, one after another, until cancelled. */
  private async computeSizes(only?: WorktreeView) {
    this.sizeAbort?.abort();
    const ac = new AbortController();
    this.sizeAbort = ac;
    const list = only ? [only] : (this.worktrees?.repos ?? []).flatMap((r) => r.worktrees).filter((w) => !w.main && !w.prunable && !w.bare);
    let last = 0;
    for (const w of list) {
      if (ac.signal.aborted) break;
      if (!only && this.wtSizes.get(w.id) && !this.wtSizes.get(w.id)!.partial) continue;
      w.size = { bytes: 0, files: 0, running: true };
      this.sendWorktrees();
      const r = await pathSize(w.path, {
        signal: ac.signal,
        maxEntries: 1_000_000,
        onProgress: (p) => {
          const t = Date.now();
          if (t - last < 500) return;
          last = t;
          w.size = { bytes: p.bytes, files: p.files, running: true };
          this.sendWorktrees();
        },
      });
      w.size = { bytes: r.bytes, files: r.files, partial: r.partial || undefined };
      this.wtSizes.set(w.id, w.size);
      this.sendWorktrees();
    }
    if (this.sizeAbort === ac) this.sizeAbort = undefined;
  }

  /**
   * Re-resolves a worktree for an action from a fresh `git worktree list` of its repository: the
   * id must name a listed worktree (paths never come from the webview).
   */
  private async resolveWorktree(id: string): Promise<{ w: WorktreeView; info: RepoInfo; list: PorcelainWorktree[] } | undefined> {
    const known = this.findWorktree(id);
    const info = known ? this.wtRepos.get(known.repo) : undefined;
    if (!known || !info) return undefined;
    const list = await listWorktrees(info.root);
    if ('error' in list) return undefined;
    const i = list.findIndex((x) => worktreeId(known.repo, x.path) === id);
    if (i < 0) return undefined;
    const l = list[i];
    return { w: { ...known, main: i === 0, path: l.path, branch: shortBranch(l.branch), head: l.head, locked: l.locked, prunable: l.prunable }, info, list };
  }

  private async worktreeOp(op: 'open' | 'reveal' | 'size' | 'remove', id: string, deleteBranch: boolean) {
    const gone = () => {
      notify.warn('Workflow Lens: that worktree is no longer listed by git; the list was refreshed.');
      this.worktrees = undefined;
      this.apply();
    };
    if (op === 'size') {
      const w = this.findWorktree(id);
      if (w && !w.main && !w.prunable) void this.computeSizes(w);
      return;
    }
    const r = await this.resolveWorktree(id);
    if (!r) return gone();
    const { w, info } = r;
    if (op === 'open' || op === 'reveal') {
      if (!isDir(w.path)) {
        notify.warn(`Workflow Lens: the folder ${w.path} no longer exists (use Prune to make git forget it).`);
        return;
      }
      if (op === 'open') void vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(w.path), { forceNewWindow: true });
      else void vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(w.path));
      return;
    }
    await this.removeWorktree(w, info, r.list, deleteBranch);
  }

  /** Who works in a worktree, what it holds, and what is open there: see removalVerdict. */
  private async removalCheck(w: WorktreeView, info: RepoInfo, list: PorcelainWorktree[], real: string | undefined, admin: string | undefined) {
    const run = w.runId ? this.store.getRun(w.runId) : undefined;
    // Sessions in it: those whose latest worktree-state record names it, those started there, and those working in it.
    const ids = this.liveSessionsIn([w.path, real].filter((x): x is string => !!x));
    return removalVerdict({
      real,
      others: list.filter((x) => x.path !== w.path).map((x) => realOr(x.path)),
      run: run ? { name: run.name, status: run.status } : undefined,
      liveSessions: ids,
      submodules: await worktreeSubmodules(real, admin),
      workspaceFolders: this.config.workspaceFolders().map(realOr),
    });
  }

  /** Which of these sessions were started in a folder: their transcripts are in its project folder (one stat each, not a listing). */
  private sessionsStartedIn(folder: string, ids: string[]): string[] {
    const dir = path.join(this.config.projectsDir(), projectSlug(folder));
    return ids.filter((id) => /^[0-9a-f-]{36}$/.test(id) && fs.existsSync(path.join(dir, `${id}.jsonl`)));
  }

  /** The open Claude Code sessions working in a worktree (the rule Remove refuses on; `exclusive` for the badges, see liveSessionsInWorktree). */
  private liveSessionsIn(paths: string[], opts: { inner?: string[]; exclusive?: boolean; live?: Map<string, { cwd?: string }> } = {}): string[] {
    const live = opts.live ?? liveSessionCwds(this.configDir(), liveSessions(this.configDir()));
    return liveSessionsInWorktree({ paths, live, entered: (t) => this.scanner?.sessionsInWorktree(t) ?? [], startedIn: (p, ids) => this.sessionsStartedIn(p, ids), inner: opts.inner, exclusive: opts.exclusive });
  }

  /**
   * Which worktree is in use: this window's (sorted first), the open sessions working in each, and
   * its workflow run while that runs. Cheap (the session files, a folder listing per worktree):
   * again every scan tick while the tab shows. True when anything changed.
   */
  private applyUse(): boolean {
    const v = this.worktrees;
    if (!v) return false;
    const live = liveSessionCwds(this.configDir(), liveSessions(this.configDir()));
    const titles = new Map(this.store.getSnapshot().sessions.map((s) => [s.sessionId, s.title]));
    const folders = this.config.workspaceFolders();
    const before = JSON.stringify(v.repos.map((r) => r.worktrees.map((w) => [w.id, w.thisWindow, w.liveSessions, w.activeRun])));
    for (const repo of v.repos) {
      const mine = new Set(folders.map((f) => worktreeContaining(repo.worktrees, f)).filter((w): w is WorktreeView => !!w));
      for (const w of repo.worktrees) {
        w.thisWindow = mine.has(w) || undefined;
        const inner = repo.worktrees.filter((x) => x !== w && x.path.startsWith(w.path + path.sep)).map((x) => x.path);
        const ids = w.prunable ? [] : this.liveSessionsIn([w.path], { inner, exclusive: true, live });
        w.liveSessions = ids.length ? ids.slice(0, 20).map((id) => ({ sessionId: id, title: titles.get(id) ?? this.titleOf(id) })) : undefined;
        const run = w.runId ? this.store.getRun(w.runId) : undefined;
        w.activeRun = run && (run.status === 'running' || run.status === 'stalled') ? { runId: run.runId, name: run.name } : undefined;
      }
      // This window's worktree first (the order is otherwise git's: the main worktree, then the others).
      repo.worktrees.sort((a, b) => Number(!!b.thisWindow) - Number(!!a.thisWindow));
    }
    return JSON.stringify(v.repos.map((r) => r.worktrees.map((w) => [w.id, w.thisWindow, w.liveSessions, w.activeRun]))) !== before;
  }

  private async removeWorktree(w: WorktreeView, info: RepoInfo, list: PorcelainWorktree[], deleteBranch: boolean) {
    const name = `${w.path}${w.branch ? ` (branch ${w.branch})` : ''}`;
    const refuse = (why: string) => notify.error(`Workflow Lens: not removing ${w.path}: ${why}.`);
    if (w.main) {
      notify.warn('Workflow Lens: the main worktree cannot be removed.');
      return;
    }
    if (w.locked) {
      notify.warn(`Workflow Lens: ${w.path} is locked${typeof w.locked === 'string' ? ` (${w.locked})` : ''}. Unlock it with git worktree unlock first.`);
      return;
    }
    // Missing means nothing at all is at the path (a dangling link is something: checked below).
    const missing = !lexists(w.path);
    if (w.prunable && !missing) {
      notify.warn(`Workflow Lens: git lists ${w.path} as prunable, but something is at that path. Not removing it; check it by hand.`);
      return;
    }
    let real: string | undefined;
    let admin: string | undefined;
    let changes: string[] = [];
    if (missing) {
      admin = worktreeAdminDir(info.commonDir, w.path);
    } else {
      const check = checkLinkedWorktree(w.path, info.commonDir);
      if ('error' in check) return refuse(check.error.replace(/\.$/, ''));
      real = check.real;
      admin = check.admin;
      const c = await worktreeChanges(w.path);
      if ('error' in c) return refuse(`could not read its changes (${c.error})`);
      changes = c;
    }
    const verdict = await this.removalCheck(w, info, list, real, admin);
    if (verdict.refuse) return refuse(verdict.refuse);
    // "Also delete the branch": only when git still says it is merged into the default branch
    // (git branch -d), or proves right now that its changes are there as a squash merge and that
    // merging it would change nothing at all (git branch -D, never for a branch checked out in
    // another worktree, the main one included).
    const repoView = this.worktrees?.repos.find((x) => x.repo === w.repo);
    const defaultBranch = repoView?.defaultBranch;
    let branchToDelete: { name: string; squash: boolean } | undefined;
    if (deleteBranch && w.branch && w.head && defaultBranch && w.branch !== defaultBranch) {
      if (await gitIsMerged(info.root, w.head, defaultBranch)) branchToDelete = { name: w.branch, squash: false };
      else if (!checkedOutElsewhere(list, w.path, w.branch) && (await this.squashProved(info.root, w.head, defaultBranch))) branchToDelete = { name: w.branch, squash: true };
    }
    const listed = (files: string[]) => `${files.slice(0, 15).join('\n')}${files.length > 15 ? `\n… and ${files.length - 15} more` : ''}`;
    const branchLine = branchToDelete
      ? branchToDelete.squash
        ? `\n\nThen the branch ${branchToDelete.name} is deleted: its changes are already in ${defaultBranch} as a squash merge; git branch -D will delete it (git branch -d refuses, since its own commits are not in ${defaultBranch}'s history). This is checked again right before.`
        : `\n\nThen the branch ${branchToDelete.name} is deleted with git branch -d (it is merged into ${defaultBranch}).`
      : w.branch
        ? `\n\nThe branch ${w.branch} is kept.`
        : '';
    const gitData = `git's own data for this worktree (its index, HEAD and reflog, in ${admin ?? 'the repository'}) is deleted for good: a folder restored from the trash is no longer a working worktree.`;
    const warn = verdict.warnings.length ? `\n\n${verdict.warnings.join('\n')}` : '';
    if (missing) {
      const ok = await vscode.window.showWarningMessage(
        `Make git forget the worktree ${name}?`,
        { modal: true, detail: `Its folder no longer exists. git worktree remove deletes git's record of it (its index, HEAD and reflog); nothing else changes.${branchLine}` },
        'Remove',
      );
      if (ok !== 'Remove') return;
    } else if (changes.length) {
      const first = await vscode.window.showWarningMessage(
        `${w.path} has ${plural(changes.length, 'uncommitted change')}.`,
        {
          modal: true,
          detail: `git refuses to remove a worktree with uncommitted changes:\n${listed(changes)}\n\nCommit or stash them first, or force the removal.${warn}`,
        },
        'Force Remove…',
      );
      if (first !== 'Force Remove…') return;
      const second = await vscode.window.showWarningMessage(
        `Force-remove ${name} with ${plural(changes.length, 'uncommitted change')}?`,
        {
          modal: true,
          detail: `These changes are not in any commit:\n${listed(changes)}\n\nThe folder ${real} is moved to the trash with them (and with ignored files such as build output), and git forgets the worktree. ${gitData}${branchLine}${warn}`,
        },
        'Force Remove',
      );
      if (second !== 'Force Remove') return;
    } else {
      const ok = await vscode.window.showWarningMessage(
        `Remove the worktree ${name}?`,
        {
          modal: true,
          detail: `Nothing is uncommitted. The folder ${real} is moved to the trash (with ignored files such as build output), and git forgets the worktree (git worktree remove). ${gitData}${branchLine}${warn}`,
        },
        'Remove',
      );
      if (ok !== 'Remove') return;
    }
    // Checked again: the worktree may have changed while the dialog was open.
    const changed = () => {
      refuse('it changed while the dialog was open');
      this.worktrees = undefined;
      this.apply();
    };
    const again = await this.resolveWorktree(w.id);
    if (!again || again.w.head !== w.head || again.w.branch !== w.branch || !!again.w.locked) return changed();
    if (missing && lexists(w.path)) return changed(); // git worktree remove would delete a folder that reappeared, without the trash
    if (!missing) {
      const re = checkLinkedWorktree(w.path, info.commonDir);
      const c2 = await worktreeChanges(w.path);
      if ('error' in re || re.real !== real || 'error' in c2 || c2.length !== changes.length) return changed();
    }
    const verdict2 = await this.removalCheck(w, info, again.list, real, missing ? worktreeAdminDir(info.commonDir, w.path) : admin);
    if (verdict2.refuse) return refuse(verdict2.refuse);
    if (!missing && real) {
      try {
        await vscode.workspace.fs.delete(vscode.Uri.file(real), { recursive: true, useTrash: true });
      } catch (e) {
        notify.error(`Workflow Lens: could not move ${real} to the trash (${(e as Error).message}). Nothing was removed.`);
        return;
      }
    }
    const rm = await gitWorktreeRemove(info.root, w.path);
    const msgs: string[] = [];
    if (rm.code !== 0) msgs.push(`git worktree remove failed (${rm.stderr.split('\n')[0] || rm.code}); run git worktree prune in ${info.root}.`);
    if (branchToDelete && !branchToDelete.squash) {
      const b = await gitDeleteMergedBranch(info.root, branchToDelete.name);
      msgs.push(b.code === 0 ? `Deleted the branch ${branchToDelete.name}.` : `The branch ${branchToDelete.name} was kept: ${b.stderr.split('\n')[0] || 'git branch -d failed'}`);
    } else if (branchToDelete && defaultBranch && w.head) {
      // Proved again right before -D: its net change is still in the default branch (the slow part,
      // first), then, as the very last step, the branch still points to the head that was checked
      // and is not checked out anywhere.
      const name = branchToDelete.name;
      let stillProved = await this.squashProved(info.root, w.head, defaultBranch);
      if (stillProved) {
        const fresh = await listWorktrees(info.root);
        stillProved = !('error' in fresh) && !checkedOutElsewhere(fresh, undefined, name) && (await gitBranchHead(info.root, name)) === w.head;
      }
      if (!stillProved) msgs.push(`The branch ${name} was kept: it changed, or its squash merge into ${defaultBranch} could not be proved again.`);
      else {
        const b = await gitDeleteSquashedBranch(info.root, name);
        msgs.push(b.code === 0 ? `Deleted the squash-merged branch ${name}.` : `The branch ${name} was kept: ${b.stderr.split('\n')[0] || 'git branch -D failed'}`);
      }
    }
    if (rm.code === 0) notify.info(`Workflow Lens: removed the worktree ${w.path}${missing ? '' : ' (its folder is in the trash)'}. ${msgs.join(' ')}`);
    else notify.error(`Workflow Lens: ${msgs.join(' ')}`);
    this.wtSizes.delete(w.id);
    this.worktrees = undefined;
    this.apply();
    this.config.onWorktreesChanged?.();
  }

  private async prune(repoKey: string) {
    const repo = [...this.wtRepos.values()].find((r) => repoId(r.root) === repoKey);
    if (!repo) return;
    const list = await listWorktrees(repo.root);
    if ('error' in list) {
      notify.error(`Workflow Lens: ${list.error}`);
      return;
    }
    const prunable = list.filter((w) => w.prunable && !w.locked);
    if (!prunable.length) {
      notify.info('Workflow Lens: no worktree of this repository needs pruning.');
      return;
    }
    // Pruning deletes git's folder of each one, with the submodule repositories kept there.
    const withModules = prunable.filter((w) => {
      const admin = worktreeAdminDir(repo.commonDir, w.path);
      return !!admin && lexists(path.join(admin, 'modules'));
    });
    if (withModules.length) {
      notify.error(`Workflow Lens: not pruning: git keeps submodule repositories for ${withModules.map((w) => w.path).slice(0, 3).join(', ')}${withModules.length > 3 ? ', …' : ''}, and pruning would delete them for good. Prune by hand if you are sure.`);
      return;
    }
    const ok = await vscode.window.showWarningMessage(
      `Prune ${plural(prunable.length, 'worktree')} of ${repo.root}?`,
      { modal: true, detail: `Their folders no longer exist. git worktree prune deletes git's records of them (index, HEAD, reflog); no file or branch changes:\n${prunable.map((w) => w.path).slice(0, 20).join('\n')}${prunable.length > 20 ? `\n… and ${prunable.length - 20} more` : ''}` },
      'Prune',
    );
    if (ok !== 'Prune') return;
    const r = await gitWorktreePrune(repo.root);
    if (r.code !== 0) notify.error(`Workflow Lens: git worktree prune failed: ${r.stderr.split('\n')[0] || r.code}`);
    this.worktrees = undefined;
    this.apply();
    this.config.onWorktreesChanged?.();
  }

  // ---------------------------------------------------------------- storage

  private configDir() {
    return path.dirname(this.config.projectsDir());
  }

  private labels(): Map<string, string> {
    return new Map(this.config.workspaceFolders().map((f) => [projectSlug(f), path.basename(f)]));
  }

  private async loadStorage() {
    if (this.storageAbort && !this.storageAbort.signal.aborted) return;
    const ac = new AbortController();
    this.storageAbort = ac;
    const projectsDir = this.config.projectsDir();
    const configDir = this.configDir();
    const base: StorageView = { configDir, projectsDir, projects: [], folders: [], totalBytes: 0, loading: true, progress: { done: 0, total: 0 } };
    this.storage = base;
    this.post({ kind: 'storage', view: base });
    const outputs: string[] = [];
    for (const t of this.store.getSnapshot().tasks) {
      const p = this.store.taskOutputPath(t.sessionId, t.id);
      if (p) outputs.push(p);
    }
    let last = 0;
    const { view, index } = await scanStorage({
      configDir,
      projectsDir,
      taskRoots: taskOutputRoots(outputs),
      labels: this.labels(),
      live: new Set(liveSessions(configDir).keys()),
      signal: ac.signal,
      onProgress: (done, total) => {
        const t = Date.now();
        if (t - last < 300 || ac.signal.aborted) return;
        last = t;
        this.post({ kind: 'storage', view: { ...base, progress: { done, total } } });
      },
    });
    if (this.storageAbort === ac) this.storageAbort = undefined;
    if (ac.signal.aborted) {
      // Stopped (the tab closed, or Refresh): computed again next time.
      if (this.storage === base) this.storage = undefined;
      return;
    }
    this.storage = view;
    this.storageIndex = index;
    if (this.active('storage')) this.post({ kind: 'storage', view });
  }

  private async cleanupList(slug: string, days: number) {
    const projectsDir = this.config.projectsDir();
    if (!isDir(path.join(projectsDir, slug))) {
      this.post({ kind: 'cleanup', list: { slug, days, sessions: [], skipped: { live: 0, recent: 0 }, error: 'This project folder no longer exists.' } });
      return;
    }
    const live = new Set(liveSessions(this.configDir()).keys());
    let sessions = this.storageIndex?.get(slug);
    if (!sessions) {
      sessions = (await scanProject(path.join(projectsDir, slug), { live })).sessions;
      this.storageIndex?.set(slug, sessions);
    }
    const list = cleanupCandidates(slug, sessions, days, Date.now(), live);
    for (const s of list.sessions.slice(0, MAX_TITLES)) s.title ??= readSessionTitle(path.join(projectsDir, slug, `${s.sessionId}.jsonl`));
    this.post({ kind: 'cleanup', list });
  }

  private async cleanup(slug: string, days: number, ids: string[], archive: boolean) {
    if (this.cleanupBusy) {
      notify.info('Workflow Lens: a clean-up is already running.');
      return;
    }
    this.cleanupBusy = true;
    try {
      await this.cleanupInner(slug, days, ids, archive);
    } finally {
      this.cleanupBusy = false;
    }
  }

  private async cleanupInner(slug: string, days: number, ids: string[], archive: boolean) {
    if (!ids.length) return;
    const projectsDir = this.config.projectsDir();
    const label = this.labels().get(slug) ?? slug;
    const check = async () => {
      const live = new Set(liveSessions(this.configDir()).keys());
      const now = Date.now();
      const ok: TrashTarget[] = [];
      const bad: Array<{ id: string; why: string }> = [];
      for (const id of ids) {
        const r = await checkSessionTrashable(projectsDir, slug, id, { now, minAgeMs: days * 86400e3, live });
        if ('error' in r) bad.push({ id, why: r.error });
        else ok.push(r);
      }
      return { ok, bad };
    };
    const first = await check();
    const why = (bad: Array<{ id: string; why: string }>) => bad.slice(0, 6).map((b) => `${b.id.slice(0, 8)}: ${b.why}`).join('\n');
    if (!first.ok.length) {
      void vscode.window.showWarningMessage(`Workflow Lens: none of the selected sessions can be cleaned up.`, { modal: true, detail: why(first.bad) });
      return;
    }
    const total = first.ok.reduce((n, t) => n + t.bytes, 0);
    const day = (t: number) => new Date(t).toISOString().slice(0, 10);
    const titleOf = (id: string) => readSessionTitle(path.join(projectsDir, slug, `${id}.jsonl`));
    const lines = first.ok.slice(0, MAX_LISTED).map((t) => `${day(t.mtime)} · ${fmtSize(t.bytes)} · ${titleOf(t.sessionId) ?? t.sessionId}`);
    const more = first.ok.length > MAX_LISTED ? `\n… and ${first.ok.length - MAX_LISTED} more` : '';
    const skipped = first.bad.length ? `\n\n${plural(first.bad.length, 'selected session')} will be left alone:\n${why(first.bad)}` : '';
    const how = archive
      ? `First, a .tar.gz of these files is written to a folder you choose. Only when it is complete are the transcripts and their session folders (agents, workflows, tool results) moved to the trash.`
      : `Their transcripts and session folders (agents, workflows, tool results) are moved to the trash. Claude Code can no longer resume them.`;
    const go = archive ? 'Choose Archive Folder…' : 'Move to Trash';
    const ok = await vscode.window.showWarningMessage(
      `Clean up ${plural(first.ok.length, 'session')} (${fmtSize(total)}) of ${label}?`,
      { modal: true, detail: `${how}\n\n${lines.join('\n')}${more}${skipped}` },
      go,
    );
    if (ok !== go) return;

    let archived: { file: string; bytes: number } | undefined;
    if (archive) {
      const pick = await vscode.window.showOpenDialog({ canSelectFiles: false, canSelectFolders: true, canSelectMany: false, openLabel: 'Write Archive Here', title: 'Folder for the session archive' });
      const folder = pick?.[0]?.fsPath;
      if (!folder) return;
      const realFolder = realOr(folder);
      if (insidePath(realOr(this.configDir()), realFolder)) {
        notify.error('Workflow Lens: choose a folder outside the Claude config folder for the archive. Nothing was changed.');
        return;
      }
      const again = await check();
      const targets = first.ok.filter((t) => again.ok.some((a) => a.sessionId === t.sessionId && a.paths.join('\0') === t.paths.join('\0')));
      if (targets.length !== first.ok.length) {
        notify.error('Workflow Lens: some sessions changed while the dialog was open. Nothing was changed; list them again.');
        void this.cleanupList(slug, days);
        return;
      }
      const realProject = realOr(path.join(projectsDir, slug));
      const names = targets.flatMap((t) => t.paths.map((p) => path.basename(p)));
      const out = path.join(realFolder, archiveName(slug));
      const res = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `Workflow Lens: archiving ${plural(targets.length, 'session')} (${fmtSize(total)})…` },
        () => writeArchive(realProject, names, out),
      );
      if ('error' in res) {
        notify.error(`Workflow Lens: the archive could not be written (${res.error}). Nothing was moved to the trash.`);
        return;
      }
      archived = { file: out, bytes: res.bytes };
    }

    // Checked again right before: a session may have been resumed while the dialog was open.
    const final = await check();
    const moved: TrashTarget[] = [];
    const failed: string[] = [];
    for (const t of first.ok) {
      const now = final.ok.find((a) => a.sessionId === t.sessionId);
      if (!now || now.paths.join('\0') !== t.paths.join('\0')) {
        failed.push(`${t.sessionId.slice(0, 8)}: ${final.bad.find((b) => b.id === t.sessionId)?.why ?? 'it changed'}`);
        continue;
      }
      try {
        for (const p of now.paths) await vscode.workspace.fs.delete(vscode.Uri.file(p), { recursive: true, useTrash: true });
        moved.push(now);
      } catch (e) {
        failed.push(`${t.sessionId.slice(0, 8)}: ${(e as Error).message}`);
      }
    }
    const freed = moved.reduce((n, t) => n + t.bytes, 0);
    const msg = `Workflow Lens: moved ${plural(moved.length, 'session')} (${fmtSize(freed)}) to the trash${archived ? ` after archiving them to ${archived.file} (${fmtSize(archived.bytes)})` : ''}.`;
    if (failed.length) notify.warn(`${msg} ${plural(failed.length, 'session')} could not be moved: ${failed.slice(0, 3).join('; ')}${failed.length > 3 ? '; …' : ''}`);
    else notify.info(msg);
    // Rescan just this project.
    const live = new Set(liveSessions(this.configDir()).keys());
    const r = await scanProject(path.join(projectsDir, slug), { live });
    this.storageIndex?.set(slug, r.sessions);
    if (this.storage && !this.storage.loading) {
      const bytes = r.sessions.reduce((n, s) => n + s.bytes, 0) + r.otherBytes;
      const old = this.storage.projects.find((p) => p.slug === slug);
      const delta = bytes - (old?.bytes ?? 0);
      this.storage = {
        ...this.storage,
        totalBytes: this.storage.totalBytes + delta,
        projects: this.storage.projects
          .map((p) => (p.slug === slug ? { ...p, bytes, sessions: r.sessions.length, largest: r.sessions.slice(0, 10), otherBytes: r.otherBytes } : p))
          .sort((a, b) => b.bytes - a.bytes),
      };
      if (this.active('storage')) this.post({ kind: 'storage', view: this.storage });
    }
    void this.cleanupList(slug, days);
  }
}

/** Commands that open the Code section on a tab. */
export function registerCodeCommands(ctx: vscode.ExtensionContext, code: CodeController, show: () => void) {
  const open = (tab: CodeTab) => () => {
    show();
    code.focus(tab);
  };
  ctx.subscriptions.push(
    vscode.commands.registerCommand('workflowLens.showPullRequests', open('prs')),
    vscode.commands.registerCommand('workflowLens.showWorktrees', open('worktrees')),
    vscode.commands.registerCommand('workflowLens.showStorage', open('storage')),
  );
}
