// Subagent definitions in VS Code: a model that rescans the definition files when they change
// (and merges the latest session's listing and the agents' usage), the "Subagents" tree, and
// the commands to create, open and delete project / user definitions. Deleting always goes
// through the trash, after re-discovering the definition and checking its path.
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { AgentDefinition, DefRef, DefSource, DefUsage } from '../shared/protocol';
import { DEF_COLORS, DEF_SOURCE_LABEL, defRef, parseDefRef, resolveDef, usageByAgentType, usageKey, withUsage, type DefLookup } from '../shared/definitions';
import { fmtAgo, fmtCostShort } from '../shared/format';
import {
  MODEL_CHOICES,
  TEMPLATE_BODY_LINE,
  agentTemplate,
  agentsDir,
  checkDeletable,
  mergeDefinitions,
  scanDefinitionFiles,
  validateAgentName,
  validateDescription,
  type DefinitionScope,
  type ModelChoice,
} from '../data/definitions';
import { projectSlug, type WorkflowStore } from '../data/store';
import { appendCostTable, escapeMd } from './tree';

export interface DefinitionsScopeOptions extends DefinitionScope {
  /** Project slug whose latest session's agent listing is merged in. */
  project?: string;
}

const RESCAN_DELAY_MS = 250;

export class DefinitionsModel implements vscode.Disposable {
  private files: AgentDefinition[] = [];
  private defs: AgentDefinition[] = [];
  private key = '';
  private listingKey = '';
  private watchers: vscode.Disposable[] = [];
  private userWatcherOn = false;
  private timer?: NodeJS.Timeout;
  private usageCache?: { snap: unknown; usage: Map<string, DefUsage> };
  /**
   * Names deleted from here, hidden from the listing-only entries while the latest listing
   * comes from the same session (it loaded them before the delete and still names them).
   */
  private deleted?: { sessionId: string; names: Set<string> };
  private readonly emitter = new vscode.EventEmitter<void>();
  /** Fires when the definitions (not their usage) change. */
  readonly onDidChange = this.emitter.event;

  constructor(
    private readonly store: WorkflowStore,
    private scopeOf: () => DefinitionsScopeOptions,
  ) {
    store.on('change', this.onStore);
    this.watch();
    this.scan();
  }

  dispose() {
    this.store.off('change', this.onStore);
    if (this.timer) clearTimeout(this.timer);
    this.watchers.forEach((w) => w.dispose());
    this.emitter.dispose();
  }

  get scope(): DefinitionsScopeOptions {
    return this.scopeOf();
  }

  /** After a settings change (the Claude config dir may have moved). */
  reconfigure() {
    this.watchers.forEach((w) => w.dispose());
    this.watchers = [];
    this.userWatcherOn = false;
    this.watch();
    this.scan();
  }

  /** Re-reads every definition file (cheap: a few dozen small files). */
  scan() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.files = scanDefinitionFiles(this.scope);
    if (!this.userWatcherOn) this.watchUserDir();
    this.merge();
  }

  /** Current definitions, without usage. */
  list(): AgentDefinition[] {
    return this.defs;
  }

  /** How each agent type was used in the tracked sessions (cached per store snapshot). */
  usage(): Map<string, DefUsage> {
    const snap = this.store.getSnapshot();
    if (this.usageCache?.snap !== snap) this.usageCache = { snap, usage: usageByAgentType(snap.agents, snap.runs) };
    return this.usageCache.usage;
  }

  listWithUsage(): AgentDefinition[] {
    return withUsage(this.defs, this.usage());
  }

  /**
   * Strict lookup for actions: by id, or (a command argument without one) by source and name
   * when exactly one definition matches. Undefined when the reference is missing or ambiguous.
   */
  find(ref: DefLookup): AgentDefinition | undefined {
    return resolveDef(this.defs, ref);
  }

  /** After a definition file was deleted from here: keep the stale listing from bringing it back. */
  forgetListed(name: string) {
    const l = this.store.agentListing(this.scope.project);
    if (!l) return;
    if (this.deleted?.sessionId !== l.sessionId) this.deleted = { sessionId: l.sessionId, names: new Set() };
    this.deleted.names.add(name);
    this.merge();
  }

  private merge() {
    const scope = this.scope;
    const l = this.store.agentListing(scope.project);
    this.listingKey = l ? `${l.sessionId}:${l.listing.version}` : '';
    if (this.deleted && this.deleted.sessionId !== l?.sessionId) this.deleted = undefined; // a newer session: its listing is current
    const defs = mergeDefinitions(this.files, l?.listing, { hideListed: this.deleted?.names });
    const key = JSON.stringify(defs);
    if (key === this.key) return;
    this.key = key;
    this.defs = defs;
    this.emitter.fire();
  }

  private onStore = () => {
    const l = this.store.agentListing(this.scope.project);
    if ((l ? `${l.sessionId}:${l.listing.version}` : '') !== this.listingKey) this.merge();
  };

  private schedule = () => {
    if (this.timer) return;
    this.timer = setTimeout(() => this.scan(), RESCAN_DELAY_MS);
  };

  private watchPattern(base: string | vscode.WorkspaceFolder, glob: string) {
    const w = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(typeof base === 'string' ? vscode.Uri.file(base) : base, glob));
    w.onDidCreate(this.schedule);
    w.onDidChange(this.schedule);
    w.onDidDelete(this.schedule);
    this.watchers.push(w);
  }

  private watch() {
    const scope = this.scope;
    const folder = scope.workspaceRoot ? vscode.workspace.workspaceFolders?.find((f) => f.uri.fsPath === scope.workspaceRoot) : undefined;
    if (folder) {
      this.watchPattern(folder, '.claude/agents/**/*.md');
      this.watchPattern(folder, '.claude/agents');
      this.watchPattern(folder, '.claude/settings*.json'); // enabledPlugins
      // A symlinked agents folder (shared between repositories) is watched at its real location.
      const dir = agentsDir('project', scope)!;
      try {
        const real = fs.realpathSync(dir);
        if (real !== path.resolve(dir)) this.watchPattern(real, '**/*.md');
      } catch {
        /* no project agents folder yet */
      }
    }
    if (fs.existsSync(scope.configDir)) {
      this.watchPattern(scope.configDir, 'agents'); // the folder appearing or going away
      this.watchPattern(scope.configDir, 'settings.json');
      if (fs.existsSync(path.join(scope.configDir, 'plugins'))) this.watchPattern(path.join(scope.configDir, 'plugins'), 'installed_plugins.json');
    }
    this.watchUserDir();
  }

  /** Watches ~/.claude/agents/*.md once the folder exists (non-recursive, so ~/.claude/projects is not watched). */
  private watchUserDir() {
    const dir = agentsDir('user', this.scope)!;
    if (!fs.existsSync(dir)) return;
    this.watchPattern(dir, '*.md');
    this.userWatcherOn = true;
  }
}

// ---------------------------------------------------------------- tree

export type DefNode =
  | { kind: 'group'; source: DefSource }
  | { kind: 'plugin'; plugin: string }
  | { kind: 'def'; def: AgentDefinition }
  | { kind: 'hint'; source: 'project' | 'user' };

const GROUP_ICON: Record<DefSource, string> = { project: 'repo', user: 'account', plugin: 'extensions', builtin: 'symbol-class', listed: 'question' };
const GROUP_LABEL: Record<DefSource, string> = { project: 'Project', user: 'User', plugin: 'Plugins', builtin: 'Built-in', listed: 'Listed by the last session' };
const LISTED_HELP = 'Agent types the latest Claude Code session offered that have no definition file and no plugin prefix: a file removed or renamed since that session loaded it, or an agent from managed settings, the --agents flag or the SDK.';
const OTHER_PLUGIN = '(other)';

export function defDescription(d: AgentDefinition, showCost: boolean): string {
  const u = d.usage;
  return [
    d.model ?? '',
    d.shadowedBy ? `shadowed by ${DEF_SOURCE_LABEL[d.shadowedBy].toLowerCase()}` : '',
    d.fromListingOnly ? 'no file' : '',
    u ? `${u.running ? `${u.running} running · ` : ''}${u.count}×` : '',
    u && showCost ? fmtCostShort(u.cost) : '',
  ]
    .filter(Boolean)
    .join(' · ');
}

export class DefinitionsTree implements vscode.TreeDataProvider<DefNode> {
  private readonly emitter = new vscode.EventEmitter<DefNode | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  private lastUsage = '';

  constructor(
    private readonly model: DefinitionsModel,
    private readonly showCost: () => boolean = () => true,
  ) {
    model.onDidChange(() => this.refresh());
  }

  refresh() {
    this.emitter.fire(undefined);
  }

  /** Refreshes only when the usage counts or costs changed (called on every store change). */
  refreshUsage() {
    const k = usageKey(this.model.usage());
    if (k === this.lastUsage) return;
    this.lastUsage = k;
    this.refresh();
  }

  getChildren(node?: DefNode): DefNode[] {
    const defs = this.model.listWithUsage();
    if (!node) {
      const groups: DefNode[] = [];
      if (this.model.scope.workspaceRoot) groups.push({ kind: 'group', source: 'project' });
      groups.push({ kind: 'group', source: 'user' });
      if (defs.some((d) => d.source === 'plugin')) groups.push({ kind: 'group', source: 'plugin' });
      groups.push({ kind: 'group', source: 'builtin' });
      if (defs.some((d) => d.source === 'listed')) groups.push({ kind: 'group', source: 'listed' });
      return groups;
    }
    if (node.kind === 'group') {
      const mine = defs.filter((d) => d.source === node.source);
      if (node.source === 'plugin') return [...new Set(mine.map((d) => d.plugin ?? OTHER_PLUGIN))].sort().map((plugin) => ({ kind: 'plugin', plugin }));
      if (!mine.length && (node.source === 'project' || node.source === 'user')) return [{ kind: 'hint', source: node.source }];
      return mine.map((def) => ({ kind: 'def', def }));
    }
    if (node.kind === 'plugin') return defs.filter((d) => d.source === 'plugin' && (d.plugin ?? OTHER_PLUGIN) === node.plugin).map((def) => ({ kind: 'def', def }));
    return [];
  }

  getTreeItem(node: DefNode): vscode.TreeItem {
    const showCost = this.showCost();
    if (node.kind === 'group') {
      const n = this.model.list().filter((d) => d.source === node.source).length;
      const item = new vscode.TreeItem(GROUP_LABEL[node.source], node.source === 'project' || node.source === 'user' ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed);
      item.id = `defs-group:${node.source}`;
      item.iconPath = new vscode.ThemeIcon(GROUP_ICON[node.source]);
      item.description = String(n);
      const dir = node.source === 'project' || node.source === 'user' ? agentsDir(node.source, this.model.scope) : undefined;
      item.tooltip = dir
        ? `${DEF_SOURCE_LABEL[node.source]} subagents: ${dir}`
        : node.source === 'plugin'
          ? 'Subagents of enabled plugins (read-only)'
          : node.source === 'listed'
            ? LISTED_HELP
            : 'Built into Claude Code (read-only)';
      item.contextValue = `defs-group:${node.source}`;
      return item;
    }
    if (node.kind === 'plugin') {
      const item = new vscode.TreeItem(node.plugin, vscode.TreeItemCollapsibleState.Collapsed);
      item.id = `defs-plugin:${node.plugin}`;
      item.iconPath = new vscode.ThemeIcon('package');
      item.description = String(this.model.list().filter((d) => d.source === 'plugin' && (d.plugin ?? OTHER_PLUGIN) === node.plugin).length);
      item.contextValue = 'defs-plugin';
      return item;
    }
    if (node.kind === 'hint') {
      const item = new vscode.TreeItem(`No ${node.source} subagents yet`, vscode.TreeItemCollapsibleState.None);
      item.id = `defs-hint:${node.source}`;
      item.iconPath = new vscode.ThemeIcon('add');
      item.description = 'create one';
      item.tooltip = node.source === 'project' ? 'Project subagents live in .claude/agents/ and can be shared with your team.' : `User subagents live in ${agentsDir('user', this.model.scope)} and are available in every project.`;
      item.command = { command: 'workflowLens.newAgentDefinition', title: 'New Subagent', arguments: [{ scope: node.source }] };
      item.contextValue = 'defs-hint';
      return item;
    }
    const d = node.def;
    const label = d.source === 'plugin' && d.plugin && d.name.startsWith(`${d.plugin}:`) ? d.name.slice(d.plugin.length + 1) : d.name;
    const item = new vscode.TreeItem(label, vscode.TreeItemCollapsibleState.None);
    item.id = `def:${d.id}`;
    const color = d.color ? DEF_COLORS[d.color] : undefined;
    item.iconPath = d.parseError
      ? new vscode.ThemeIcon('warning', new vscode.ThemeColor('charts.yellow'))
      : d.shadowedBy
        ? new vscode.ThemeIcon('circle-slash', new vscode.ThemeColor('disabledForeground'))
        : new vscode.ThemeIcon(d.usage?.running ? 'loading~spin' : 'hubot', color ? new vscode.ThemeColor(color.theme) : undefined);
    item.description = defDescription(d, showCost);
    item.tooltip = defTooltip(d, showCost);
    // editable: a project / user file; readonly: a plugin file; builtin: no file (built-in or listing-only).
    item.contextValue = d.editable && d.path ? 'def:editable' : d.path ? 'def:readonly' : 'def:builtin';
    item.command = d.path
      ? { command: 'workflowLens.openAgentDefinition', title: 'Open', arguments: [node] }
      : { command: 'workflowLens.showDefinition', title: 'Show', arguments: [node] };
    return item;
  }
}

function defTooltip(d: AgentDefinition, showCost: boolean): vscode.MarkdownString {
  const md = new vscode.MarkdownString(undefined, true);
  md.appendMarkdown(`**${escapeMd(d.name)}** — ${DEF_SOURCE_LABEL[d.source]}${d.plugin ? ` (${escapeMd(d.plugin)})` : ''}${d.model ? ` · ${escapeMd(d.model)}` : ''}\n\n`);
  if (d.parseError) md.appendMarkdown(`$(warning) ${escapeMd(d.parseError)}\n\n`);
  if (d.shadowedBy) md.appendMarkdown(`$(circle-slash) Not used: a ${DEF_SOURCE_LABEL[d.shadowedBy].toLowerCase()} subagent with the same name takes precedence.\n\n`);
  if (d.fromListingOnly) md.appendMarkdown(d.source === 'listed' ? `${LISTED_HELP}\n\n` : 'Listed by Claude Code in the latest session; no definition file was found (a managed plugin, or a plugin file removed since).\n\n');
  if (d.description) md.appendMarkdown(`${escapeMd(d.description.length > 700 ? `${d.description.slice(0, 700)}…` : d.description)}\n\n`);
  md.appendMarkdown(`Tools: ${d.tools ? escapeMd(d.tools.join(', ')) : 'all'}${d.disallowedTools?.length ? ` · except ${escapeMd(d.disallowedTools.join(', '))}` : ''}`);
  if (d.display) md.appendMarkdown(`\n\n\`${d.display.replace(/`/g, "'")}\``);
  const u = d.usage;
  if (u) {
    md.appendMarkdown(`\n\nUsed ${u.count}× in recent sessions${u.running ? ` (${u.running} running)` : ''}${u.lastAt ? `, last ${fmtAgo(Date.now() - u.lastAt)}` : ''}`);
    if (showCost) appendCostTable(md, u.cost);
  }
  return md;
}

// ---------------------------------------------------------------- commands

const isNode = (x: unknown): x is DefNode => !!x && typeof x === 'object' && typeof (x as { kind?: unknown }).kind === 'string';

export function registerDefinitionCommands(ctx: vscode.ExtensionContext, model: DefinitionsModel, show: (def?: DefRef) => void) {
  const warnedPlugins = new Set<string>();

  /**
   * The current definition for a tree node or a reference, looked up in the model (the
   * argument's own fields are never used). A tree node must still match the same file.
   */
  const resolve = (arg: unknown): AgentDefinition | undefined => {
    if (isNode(arg)) return arg.kind === 'def' && typeof arg.def?.id === 'string' ? model.find({ id: arg.def.id }) : undefined;
    const ref = parseDefRef(arg);
    return ref ? model.find(ref) : undefined;
  };
  const gone = () => {
    model.scan();
    void vscode.window.showWarningMessage('Workflow Lens: that subagent definition could not be found (it changed, was removed, or its name is ambiguous); the list was refreshed.');
  };

  /** A preset scope from a group node ({kind:'group', source}) or a {scope} argument. */
  const presetScope = (arg: unknown): 'project' | 'user' | undefined => {
    if (!arg || typeof arg !== 'object') return undefined;
    const o = arg as { kind?: unknown; source?: unknown; scope?: unknown };
    const v = o.kind === 'group' ? o.source : o.scope;
    return v === 'project' || v === 'user' ? v : undefined;
  };

  const pick = async (filter: (d: AgentDefinition) => boolean, placeHolder: string): Promise<AgentDefinition | undefined> => {
    const items = model
      .list()
      .filter(filter)
      .map((d) => ({ label: d.name, description: `${DEF_SOURCE_LABEL[d.source]}${d.shadowedBy ? ' · shadowed' : ''}`, detail: d.display ?? d.description?.slice(0, 120), def: d }));
    if (!items.length) {
      void vscode.window.showInformationMessage('Workflow Lens: there are no matching subagent definitions.');
      return undefined;
    }
    return (await vscode.window.showQuickPick(items, { placeHolder, matchOnDescription: true, matchOnDetail: true }))?.def;
  };

  const open = async (arg?: unknown) => {
    const d = arg === undefined ? await pick((x) => !!x.path, 'Open a subagent definition') : resolve(arg);
    if (!d) return arg === undefined ? undefined : gone();
    if (!d.path) {
      show(defRef(d));
      return;
    }
    try {
      await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(vscode.Uri.file(d.path)), { preview: true });
    } catch (e) {
      model.scan();
      void vscode.window.showErrorMessage(`Workflow Lens: could not open ${d.display ?? d.path}: ${(e as Error).message}`);
      return;
    }
    if (d.source === 'plugin') {
      // Plugin files belong to Claude Code's plugin manager: open them read-only.
      try {
        await vscode.commands.executeCommand('workbench.action.files.setActiveEditorReadonlyInSession');
      } catch {
        /* older VS Code */
      }
      const key = d.plugin ?? d.path;
      if (!warnedPlugins.has(key)) {
        warnedPlugins.add(key);
        void vscode.window.showWarningMessage(
          `Workflow Lens: "${d.name}" comes from the ${d.plugin ?? ''} plugin. Claude Code manages plugin files and replaces them when the plugin updates; to customize it, create a user or project subagent instead.`,
        );
      }
    }
  };

  const create = async (arg?: unknown) => {
    const scope = model.scope;
    const preset = presetScope(arg);
    const options: Array<vscode.QuickPickItem & { scope: 'project' | 'user' }> = [];
    if (scope.workspaceRoot) options.push({ label: '$(repo) Project', description: agentsDir('project', scope), detail: 'Only in this workspace; commit it to share it with your team. Takes precedence over user subagents.', scope: 'project' });
    options.push({ label: '$(account) User', description: agentsDir('user', scope), detail: 'Available in all your projects.', scope: 'user' });
    const where =
      preset === 'project' && scope.workspaceRoot ? 'project' : preset === 'user' ? 'user' : options.length === 1 ? options[0].scope : (await vscode.window.showQuickPick(options, { title: 'New subagent (1/4)', placeHolder: 'Where should the subagent live?' }))?.scope;
    if (!where) return;
    const dir = agentsDir(where, scope);
    if (!dir) return;
    const sameScope = (n: string) => model.list().some((d) => d.source === where && d.name === n) || fs.existsSync(path.join(dir, `${n}.md`));
    const name = await vscode.window.showInputBox({
      title: `New ${where} subagent (2/4): name`,
      prompt: 'Lowercase letters, digits and hyphens. Claude refers to the subagent by this name.',
      placeHolder: 'code-reviewer',
      validateInput: (v) => validateAgentName(v) ?? (sameScope(v) ? `A ${where} subagent named "${v}" already exists.` : undefined),
    });
    if (!name || validateAgentName(name) || sameScope(name)) return;
    // Precedence is project > user > plugin > built-in: warn when the new file shadows another
    // definition, or is shadowed by one.
    const others = model.list().filter((d) => d.name === name && d.source !== where && !d.parseError);
    const winner = where === 'user' ? others.find((d) => d.source === 'project') : undefined;
    const replaced = others.find((d) => d.source !== 'project');
    if (winner) {
      const ok = await vscode.window.showWarningMessage(
        `A project subagent named "${name}" exists and takes precedence in this workspace, so the new user subagent will not be used here.`,
        { modal: true },
        'Create Anyway',
      );
      if (!ok) return;
    } else if (replaced) {
      const ok = await vscode.window.showWarningMessage(
        `The new subagent replaces the ${DEF_SOURCE_LABEL[replaced.source].toLowerCase()} subagent "${name}"${where === 'project' ? ' in this workspace' : ''}.`,
        { modal: true },
        'Create',
      );
      if (!ok) return;
    }
    const description = await vscode.window.showInputBox({
      title: `New ${where} subagent (3/4): description`,
      prompt: 'When should Claude delegate to this subagent? Claude reads this to decide (one line).',
      placeHolder: 'Reviews code changes for correctness, security and style. Use after writing or modifying code.',
      validateInput: (v) => validateDescription(v),
    });
    if (description === undefined || validateDescription(description)) return;
    const models: Array<vscode.QuickPickItem & { model: ModelChoice }> = MODEL_CHOICES.map((m) => ({
      label: m,
      description: m === 'inherit' ? 'the main conversation’s model' : m === 'haiku' ? 'fast and inexpensive' : m === 'opus' ? 'most capable' : 'balanced',
      model: m,
    }));
    const modelChoice = (await vscode.window.showQuickPick(models, { title: `New ${where} subagent (4/4): model` }))?.model;
    if (!modelChoice) return;
    const file = path.join(dir, `${name}.md`);
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(file, agentTemplate({ name, description, model: modelChoice }), { encoding: 'utf8', flag: 'wx' });
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      void vscode.window.showErrorMessage(code === 'EEXIST' ? `Workflow Lens: ${file} already exists; it was not changed.` : `Workflow Lens: could not create ${file}: ${(e as Error).message}`);
      return;
    }
    model.scan();
    const editor = await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(vscode.Uri.file(file)));
    const line = editor.document.lineAt(Math.min(TEMPLATE_BODY_LINE, editor.document.lineCount - 1));
    editor.selection = new vscode.Selection(line.range.start, line.range.end);
    void vscode.window.showInformationMessage(`Workflow Lens: created the ${where} subagent "${name}". Write its system prompt below the frontmatter; Claude Code picks it up in new sessions (and usually in running ones).`);
  };

  const remove = async (arg?: unknown) => {
    model.scan(); // re-discover: never act on a stale tree node or webview reference
    const d = arg === undefined ? await pick((x) => x.editable && !!x.path, 'Delete a subagent definition') : resolve(arg);
    if (!d) return arg === undefined ? undefined : gone();
    if (!d.editable || !d.path || (d.source !== 'project' && d.source !== 'user')) {
      const why = d.source === 'builtin' ? 'is built into Claude Code' : d.source === 'listed' ? 'has no definition file' : 'is provided by a plugin';
      void vscode.window.showWarningMessage(`Workflow Lens: "${d.name}" ${why} and cannot be deleted here.`);
      return;
    }
    const dir = agentsDir(d.source, model.scope);
    const check = dir ? checkDeletable(d.path, dir) : { error: 'No agents folder for this scope.' };
    if ('error' in check) {
      void vscode.window.showErrorMessage(`Workflow Lens: not deleting "${d.name}": ${check.error}`);
      return;
    }
    // The confirmation names the real file that will be trashed (never only the display name).
    const ok = await vscode.window.showWarningMessage(
      `Delete the ${d.source} subagent "${d.name}"?`,
      { modal: true, detail: `This file is moved to the trash:\n${check.path}\n\nClaude Code sessions that already loaded it may keep offering it until they reload their agents.` },
      'Move to Trash',
    );
    if (ok !== 'Move to Trash') return;
    try {
      await vscode.workspace.fs.delete(vscode.Uri.file(check.path), { useTrash: true, recursive: false });
    } catch (e) {
      void vscode.window.showErrorMessage(`Workflow Lens: could not move ${check.path} to the trash (${(e as Error).message}). The file was not deleted.`);
      return;
    }
    // Unless another file still defines the name, keep the last session's listing from showing it again.
    model.scan();
    if (!model.list().some((x) => x.name === d.name && !x.fromListingOnly)) model.forgetListed(d.name);
  };

  ctx.subscriptions.push(
    vscode.commands.registerCommand('workflowLens.newAgentDefinition', create),
    vscode.commands.registerCommand('workflowLens.openAgentDefinition', open),
    vscode.commands.registerCommand('workflowLens.deleteAgentDefinition', remove),
    vscode.commands.registerCommand('workflowLens.refreshDefinitions', () => model.scan()),
    vscode.commands.registerCommand('workflowLens.showDefinition', (arg?: unknown) => {
      const d = arg === undefined ? undefined : resolve(arg);
      show(d ? defRef(d) : undefined);
    }),
  );
}

/** The scope of the definitions for the current workspace and settings. */
export function definitionsScope(workspaceRoot: string | undefined, projectsDir: string): DefinitionsScopeOptions {
  return { workspaceRoot, configDir: path.dirname(projectsDir), project: workspaceRoot ? projectSlug(workspaceRoot) : undefined };
}
