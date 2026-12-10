// The Health section on the VS Code side: runs the transcript scanner while the section is shown,
// reads the hook and MCP configuration, builds the view, and carries out the section's actions.
// Webview messages are untrusted: they carry only ids this model handed out, which are resolved
// here against its own state; files are opened only when they are transcripts under the projects
// folder or the settings files it read. Adding an allow rule asks where, shows the exact change in
// a modal confirmation and writes it with a backup (see permissionEdit.ts).
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { HealthAction, HealthView, HealthViewRequest, McpServerView, ProblemGroup, SettingsScopeName } from '../shared/health';
import { DEFAULT_HEALTH_DAYS, HEALTH_DOCS, parseHealthAction, parseHealthViewRequest } from '../shared/health';
import { projectSlug } from '../../bridge/claude-layout.mjs';
import { readHookConfig, type HookConfig } from '../data/hookConfig';
import { HealthScanner } from '../data/healthScan';
import { buildHealthView, folderForProblem } from '../data/healthView';
import { claudeJsonPath, managedMcpFiles, readMcpConfig, readNeedsAuthCache, type ServerEntry } from '../data/mcpConfig';
import { exampleId, fixFor, type Aggregated } from '../data/problems';
import { inside } from '../data/definitions';
import { plainText, redactText } from '../data/redact';
import { SettingsError, managedSettingsFiles, settingsLocations, tilde, type SettingsLocation } from './bridgeInstall';
import { applyRuleEdit, describeRuleEdit, planRuleEdit } from './permissionEdit';

/**
 * Notifications render `[label](command:…)` links: every piece of text that comes from a file or a
 * transcript (paths, error messages, tool names) goes through plainText first.
 */
const shown = (p: string) => plainText(tilde(p));
const errText = (e: unknown) => plainText(redactText(e instanceof Error ? e.message : String(e)));

/** Bytes read per step while the section is shown (the rest follows in the next steps). */
const STEP_BYTES = 8 * 1024 * 1024;
const LOADING_TICK_MS = 10;
const IDLE_TICK_MS = 3000;
/** The view is rebuilt at most this often while transcripts load. */
const BUILD_MS = 400;
/** Settings files, plugins and ~/.claude.json are read again at most this often (or on Refresh). */
const CONFIG_MS = 5000;

export interface HealthDeps {
  projectsDir: () => string;
  /** Claude Code's config folder (the parent of the projects folder). */
  configDir: () => string;
  /** Workspace folders. */
  folders: () => string[];
}

interface Sink {
  post: (view: HealthView) => void;
  visible: () => boolean;
}

export class HealthModel implements vscode.Disposable {
  private readonly scanner: HealthScanner;
  private sink?: Sink;
  private want: HealthViewRequest = { visible: false, days: DEFAULT_HEALTH_DAYS, allProjects: false };
  private timer?: NodeJS.Timeout;
  private builtGen = -1;
  private builtAt = 0;
  private lastJson = '';
  private agg?: Aggregated;
  private hookConfig?: HookConfig;
  private mcpEntries: ServerEntry[] = [];
  private mcpSources: HealthView['mcp']['sources'] = [];
  private claudeJsonCache?: { key: string; value: ReturnType<typeof readMcpConfig>['claudeJson'] };
  private configAt = 0;
  private configGen = 0;
  private servers: McpServerView[] = [];
  private needsAuth = new Map<string, number | undefined>();

  constructor(private readonly deps: HealthDeps) {
    this.scanner = new HealthScanner({ projectsDir: deps.projectsDir(), projects: this.projects(false), days: DEFAULT_HEALTH_DAYS });
  }

  dispose() {
    this.stop();
    this.sink = undefined;
  }

  private projects(all: boolean): string[] | null {
    const folders = this.deps.folders();
    return all || !folders.length ? null : folders.map((f) => projectSlug(f));
  }

  /** Connects the dashboard: it receives views, and the model scans only while it is visible. */
  attach(post: (view: HealthView) => void, visible: () => boolean): vscode.Disposable {
    this.sink = { post, visible };
    this.lastJson = '';
    return {
      dispose: () => {
        if (this.sink?.post === post) {
          this.sink = undefined;
          this.want = { ...this.want, visible: false };
          this.stop();
        }
      },
    };
  }

  /** The panel became visible or hidden. */
  kick() {
    if (this.active()) this.schedule(0);
  }

  private active(): boolean {
    return !!this.sink && this.want.visible && this.sink.visible();
  }

  private stop() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private schedule(ms: number) {
    if (this.timer) {
      if (ms > 0) return;
      clearTimeout(this.timer);
    }
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.tick();
    }, ms);
  }

  /** A `healthView` message from the webview. */
  onViewRequest(m: unknown) {
    const req = parseHealthViewRequest(m);
    if (!req) return;
    const scopeChanged = req.days !== this.want.days || req.allProjects !== this.want.allProjects;
    this.want = req;
    if (!req.visible) {
      this.stop();
      return;
    }
    const projectsDir = this.deps.projectsDir();
    const projects = this.projects(req.allProjects);
    const o = this.scanner.options;
    if (scopeChanged || o.projectsDir !== projectsDir || JSON.stringify(o.projects) !== JSON.stringify(projects)) {
      this.scanner.setScope({ projectsDir, projects, days: req.days });
      this.builtGen = -1;
    }
    // The webview (re)opened the section: send the current view even when it did not change.
    this.lastJson = '';
    this.builtGen = -1;
    this.schedule(0);
  }

  private tick() {
    if (!this.active()) return;
    // The projects folder setting or the workspace folders may have changed.
    const projectsDir = this.deps.projectsDir();
    const projects = this.projects(this.want.allProjects);
    const o = this.scanner.options;
    if (o.projectsDir !== projectsDir || JSON.stringify(o.projects) !== JSON.stringify(projects)) this.scanner.setScope({ projectsDir, projects });
    try {
      this.refreshConfig(false);
      this.scanner.step(STEP_BYTES);
      const loading = this.scanner.loading;
      const gen = this.scanner.generation + this.configGen * 1e9;
      if (gen !== this.builtGen && (!loading || Date.now() - this.builtAt >= BUILD_MS)) {
        this.builtGen = gen;
        this.builtAt = Date.now();
        this.build();
      }
      this.schedule(loading ? LOADING_TICK_MS : IDLE_TICK_MS);
    } catch (e) {
      // Never let a bad file stop the loop for good.
      // Logged without the transcript text an error message could quote.
      console.error(`Workflow Lens: health scan failed: ${redactText(String((e as Error)?.message ?? e)).slice(0, 300)}`);
      this.schedule(IDLE_TICK_MS);
    }
  }

  private scope() {
    const configDir = this.deps.configDir();
    const folders = this.deps.folders();
    return { configDir, folders, workspaceRoot: folders[0] };
  }

  private refreshConfig(force: boolean) {
    if (!force && Date.now() - this.configAt < CONFIG_MS) return;
    this.configAt = Date.now();
    const s = this.scope();
    const managed = managedSettingsFiles();
    const hookConfig = readHookConfig({ ...s, managedFiles: managed });
    const mcp = readMcpConfig({ ...s, managedFiles: managedMcpFiles(managed), claudeJson: claudeJsonPath(s.configDir) }, { claudeJson: this.claudeJsonCache });
    this.claudeJsonCache = { key: mcp.claudeJsonKey, value: mcp.claudeJson };
    const needsAuth = readNeedsAuthCache(s.configDir);
    if (JSON.stringify([...needsAuth]) !== JSON.stringify([...this.needsAuth])) {
      this.needsAuth = needsAuth;
      this.configGen++;
    }
    const key = JSON.stringify([hookConfig, mcp.entries, mcp.sources]);
    if (key !== JSON.stringify([this.hookConfig, this.mcpEntries, this.mcpSources])) {
      this.hookConfig = hookConfig;
      this.mcpEntries = mcp.entries;
      this.mcpSources = mcp.sources;
      this.configGen++;
    }
  }

  private build() {
    const { view, agg } = buildHealthView({
      scanner: this.scanner,
      days: this.want.days,
      allProjects: this.want.allProjects,
      hookConfig: this.hookConfig,
      mcpEntries: this.mcpEntries,
      mcpSources: this.mcpSources,
      needsAuth: this.needsAuth,
      workspace: this.deps.folders().length > 0,
      folders: this.deps.folders(),
    });
    this.agg = agg;
    this.servers = view.mcp.servers;
    const json = JSON.stringify({ ...view, at: 0 });
    if (json === this.lastJson) return;
    this.lastJson = json;
    this.sink?.post(view);
  }

  // ---------------------------------------------------------------- actions

  /** A `healthAction` message from the webview. */
  onAction(m: unknown) {
    const a = parseHealthAction(m);
    if (!a) {
      void vscode.window.showWarningMessage('Workflow Lens: that Health request is not valid; nothing was done.');
      return;
    }
    void this.run(a).catch((e) => void vscode.window.showErrorMessage(`Workflow Lens: ${errText(e)}`));
  }

  private async run(a: HealthAction): Promise<void> {
    switch (a.action) {
      case 'openExample':
        return this.openExample(a.id);
      case 'allowRule':
        return this.allowRule(a.group);
      case 'openHook': {
        const h = this.hookConfig?.view.hooks.find((x) => x.id === a.id);
        if (!h) return this.gone('That hook is no longer configured');
        return this.openFile(h.file, h.line, h.source === 'plugin' || h.source === 'managed');
      }
      case 'openHookScript': {
        const h = this.hookConfig?.view.hooks.find((x) => x.id === a.id);
        const script = this.hookConfig?.raw.find((x) => x.id === a.id)?.script;
        if (!h || !script) return this.gone('That hook script is no longer there');
        let isFile = false;
        try {
          isFile = fs.statSync(script).isFile();
        } catch {
          isFile = false;
        }
        if (!isFile) return this.gone(`${shown(script)} is not a file`);
        return this.openFile(script, undefined, h.source === 'plugin' || h.source === 'managed');
      }
      case 'openMcpSource': {
        const s = this.servers.find((x) => x.id === a.id)?.scopes[a.index];
        if (!s) return this.gone('That MCP server configuration is no longer there');
        // Only a workspace .mcp.json opens editable (Claude Code rewrites ~/.claude.json itself).
        return this.openFile(s.file, s.line, s.scope !== 'project');
      }
      case 'openSettings':
        return this.openSettings(a.scope);
      case 'openDocs':
        void vscode.env.openExternal(vscode.Uri.parse(HEALTH_DOCS[a.doc]));
        return;
      case 'refresh':
        this.refreshConfig(true);
        this.scanner.list(true);
        this.builtGen = -1;
        this.lastJson = '';
        this.schedule(0);
        return;
    }
  }

  private gone(what: string) {
    this.builtGen = -1;
    this.schedule(0);
    void vscode.window.showWarningMessage(`Workflow Lens: ${plainText(what)}; the view was refreshed.`);
  }

  /** The transcript and line of an occurrence or hook run the view showed. */
  private findExample(id: string): { file: string; line: number } | undefined {
    for (const t of this.scanner.transcripts()) {
      for (const e of t.problems) if ((e.id ?? exampleId(e.file, e.line)) === id) return e;
      for (const r of t.hookRuns) if ((r.id ?? exampleId(r.file, r.line)) === id) return r;
    }
    return undefined;
  }

  private async openExample(id: string) {
    const ex = this.findExample(id);
    if (!ex) return this.gone('That record is no longer in the scanned transcripts');
    // Only transcripts under the projects folder (resolved, so a link cannot point elsewhere).
    let real: string;
    let root: string;
    try {
      real = fs.realpathSync(ex.file);
      root = fs.realpathSync(this.deps.projectsDir());
    } catch {
      return this.gone('That transcript is gone');
    }
    if (!real.endsWith('.jsonl') || !inside(root, real)) {
      void vscode.window.showWarningMessage('Workflow Lens: that transcript is not inside the Claude projects folder; not opening it.');
      return;
    }
    await this.openFile(real, ex.line, true);
  }

  private async openFile(file: string, line: number | undefined, readOnly: boolean) {
    if (!fs.existsSync(file)) return this.gone(`${shown(file)} does not exist`);
    const pos = new vscode.Position(Math.max(0, (line ?? 1) - 1), 0);
    try {
      await vscode.window.showTextDocument(vscode.Uri.file(file), { preview: true, selection: new vscode.Range(pos, pos) });
    } catch (e) {
      void vscode.window.showErrorMessage(`Workflow Lens: could not open ${shown(file)}: ${errText(e)}`);
      return;
    }
    if (readOnly) {
      try {
        await vscode.commands.executeCommand('workbench.action.files.setActiveEditorReadonlyInSession');
      } catch {
        /* older VS Code */
      }
    }
  }

  private async openSettings(scope: SettingsScopeName) {
    const folder = this.deps.folders()[0];
    const loc = settingsLocations(this.deps.configDir(), folder).find((l) => l.scope === scope);
    if (!loc) {
      void vscode.window.showInformationMessage('Workflow Lens: open a folder to use project settings.');
      return;
    }
    if (!fs.existsSync(loc.file)) {
      const pick = await vscode.window.showInformationMessage(
        `Workflow Lens: ${shown(loc.file)} does not exist yet. Sandbox settings go under "sandbox" (for example "sandbox": {"network": {"allowedDomains": ["example.com"]}}).`,
        'Open Sandbox Docs',
      );
      if (pick) void vscode.env.openExternal(vscode.Uri.parse(HEALTH_DOCS.sandbox));
      return;
    }
    await this.openFile(loc.file, undefined, false);
  }

  private async allowRule(groupId: string) {
    const agg = this.agg;
    const events = agg?.members.get(groupId);
    const group: ProblemGroup | undefined = agg?.groups.find((g) => g.id === groupId);
    if (!events?.length) return this.gone('That problem is no longer in the list');
    // The rules are derived again from the occurrence itself, never from the webview, and only
    // rules on the one-click allowlist are written (permissionEdit checks that again).
    const f = fixFor(events[0]);
    if (f.fix?.kind !== 'allowRule') {
      const why = f.fix?.kind === 'copyRule' ? ': it is not on the list of read-only rules added with one click; copy it from the dashboard if you want it' : f.noFix ? `: ${plainText(f.noFix)}` : '';
      void vscode.window.showWarningMessage(`Workflow Lens: no allow rule is added for this problem${why}.`);
      return;
    }
    const rules = f.fix.rules;
    const configDir = this.deps.configDir();
    // The workspace folder it happened in, by the working folder the session recorded (project folder names are lossy).
    const project = events[0].project;
    const folder = folderForProblem(
      this.deps.folders(),
      project,
      events.filter((e) => e.project === project).map((e) => e.cwd),
    );
    const locs = settingsLocations(configDir, folder);
    const order: SettingsLocation['scope'][] = ['local', 'project', 'user'];
    const detail: Record<SettingsLocation['scope'], string> = {
      local: 'This project, only on this machine (not committed). Recommended.',
      project: 'This project, shared with everyone through the repository.',
      user: 'All your projects.',
    };
    const items = order
      .map((s) => locs.find((l) => l.scope === s))
      .filter((l): l is SettingsLocation => !!l)
      .map((l) => ({ label: l.scope === 'local' ? '$(lock) Project (local)' : l.scope === 'project' ? '$(repo) Project (shared)' : '$(account) User', description: shown(l.file), detail: detail[l.scope], loc: l }));
    const pick = await vscode.window.showQuickPick(items, {
      title: `Allow ${rules.join(', ')}`,
      placeHolder: folder ? 'Which settings file should get the rule?' : 'This happened in a project that is not open here: only your user settings are offered',
    });
    if (!pick) return;
    let plan;
    try {
      plan = planRuleEdit(pick.loc, rules);
    } catch (e) {
      if (e instanceof SettingsError) {
        void vscode.window.showErrorMessage(`Workflow Lens: ${errText(e)}. Nothing was changed.`);
        return;
      }
      throw e;
    }
    if (!plan.edit.added.length) {
      void vscode.window.showInformationMessage(
        `Workflow Lens: ${plainText(rules.join(', '))} ${rules.length === 1 ? 'is' : 'are'} already allowed in ${shown(pick.loc.file)}.${plan.edit.conflicts.length ? ' The same file also denies or asks for it, which takes precedence.' : ' A deny or ask rule elsewhere (or managed settings) may take precedence.'}`,
      );
      return;
    }
    const where = group ? ` (${group.count} denial${group.count === 1 ? '' : 's'}${group.tool ? ` of ${plainText(group.tool, 80)}` : ''})` : '';
    const ok = await vscode.window.showWarningMessage(
      `Add ${plan.edit.added.length === 1 ? 'this allow rule' : 'these allow rules'} to ${pick.loc.label}${where}?`,
      {
        modal: true,
        detail: `${describeRuleEdit(pick.loc, plan.edit, plan.exists, plan.real)}\n\nClaude Code then runs matching calls without asking. ${plan.exists ? `The current file is saved in ${tilde(path.join(configDir, 'workflow-lens', 'backups'))} first.` : ''}`,
      },
      'Add Rule',
    );
    if (ok !== 'Add Rule') return;
    try {
      const r = applyRuleEdit(plan, configDir);
      void vscode.window.showInformationMessage(
        `Workflow Lens: added ${plainText(plan.edit.added.join(', '))} to ${shown(pick.loc.file)}.${r.backup ? ` Backup: ${shown(r.backup)}.` : ''} New Claude Code sessions pick it up; running ones may need /permissions or a restart.`,
      );
    } catch (e) {
      if (e instanceof SettingsError) {
        void vscode.window.showErrorMessage(`Workflow Lens: ${errText(e)}.`);
        return;
      }
      throw e;
    }
  }
}

// ---------------------------------------------------------------- the dashboard's connection

let current: HealthModel | undefined;

/** Called once by the extension: the model the dashboard connects to. */
export function setHealthModel(m: HealthModel | undefined) {
  current = m;
}

/** Connects a dashboard panel (its messages, and whether it is visible). */
export function attachHealth(panel: vscode.WebviewPanel, post: (view: HealthView) => void): vscode.Disposable {
  const m = current;
  if (!m) return { dispose: () => {} };
  const a = m.attach(post, () => panel.visible);
  const v = panel.onDidChangeViewState(() => m.kick());
  return { dispose: () => (a.dispose(), v.dispose()) };
}

/** Routes a Health message from the dashboard (healthView or healthAction). */
export function onHealthMessage(m: { type: string }) {
  if (!current) return;
  if (m.type === 'healthView') current.onViewRequest(m);
  else if (m.type === 'healthAction') current.onAction(m);
}

