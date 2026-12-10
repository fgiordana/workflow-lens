// Skills in VS Code: a model that rescans the skill folders when they change (and merges the
// latest session's listing and the transcripts' usage), the "Skills" tree, and the commands to
// create, open, reveal and delete project / user skills. Deleting always goes through the trash,
// after re-discovering the skill and checking its folder.
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { SkillDefinition, SkillRef, SkillSource, SkillUsage } from '../shared/protocol';
import { SKILL_SOURCE_LABEL, knownSkillNames, parseSkillRef, resolveSkill, shortSkillName, skillRef, skillUsage, skillUsageKey, usageSummary, withSkillUsage, type SkillLookup } from '../shared/skills';
import { fmtAgo, fmtTokens, fmtUsd } from '../shared/format';
import {
  SKILL_TEMPLATE_BODY_LINE,
  checkSkillDeletable,
  createSkill,
  mergeSkills,
  scanSkillFiles,
  skillsDir,
  validateSkillDescription,
  validateSkillName,
  type SkillListing,
} from '../data/skills';
import type { WorkflowStore } from '../data/store';
import { SourceModel, realDirIfLinked, workspaceFolderOf, type ModelScope, type WatchSpec } from './sourceModel';
import { escapeMd } from './tree';

/** The skill folders, the latest session's skill listing and the transcripts' activations. */
export class SkillsModel extends SourceModel<SkillDefinition, Map<string, SkillUsage>, SkillListing> {
  constructor(store: WorkflowStore, scopeOf: () => ModelScope) {
    super(store, scopeOf, {
      read: scanSkillFiles,
      listing: (st, project) => st.skillListing(project),
      merge: (files, listing, hideListed) => mergeSkills(files, listing, { hideListed }),
      usage: (snap, items) => skillUsage(snap.runs, snap.agents, snap.sessions, knownSkillNames(items)),
      watches: (scope) => {
        const out: WatchSpec[] = [];
        const folder = workspaceFolderOf(scope);
        const project = skillsDir('project', scope);
        if (folder) {
          // Every file: the detail panel lists the folder's files.
          out.push([folder, '.claude/skills/**'], [folder, '.claude/skills'], [folder, '.claude/settings*.json']); // settings: enabledPlugins
          const real = realDirIfLinked(project);
          if (real) out.push([real, '**']);
        }
        const user = skillsDir('user', scope)!;
        out.push([scope.configDir, 'skills'], [scope.configDir, 'settings.json'], [path.join(scope.configDir, 'plugins'), 'installed_plugins.json']);
        // ~/.claude/skills/** once the folder exists (only that folder, never ~/.claude/projects).
        out.push([user, '**']);
        const realUser = realDirIfLinked(user);
        if (realUser) out.push([realUser, '**']);
        return out;
      },
    });
  }

  listWithUsage(): SkillDefinition[] {
    return withSkillUsage(this.list(), this.usage());
  }

  /**
   * Strict lookup for actions: by id, or (a command argument without one) by source and name
   * when exactly one skill matches. Undefined when the reference is missing or ambiguous.
   */
  find(ref: SkillLookup): SkillDefinition | undefined {
    return resolveSkill(this.list(), ref);
  }
}

// ---------------------------------------------------------------- tree

export type SkillNode =
  | { kind: 'group'; source: SkillSource }
  | { kind: 'plugin'; plugin: string }
  | { kind: 'skill'; skill: SkillDefinition }
  | { kind: 'hint'; source: 'project' | 'user' };

const GROUP_ICON: Record<SkillSource, string> = { project: 'repo', user: 'account', plugin: 'extensions', listed: 'question' };
const GROUP_LABEL: Record<SkillSource, string> = { project: 'Project', user: 'User', plugin: 'Plugins', listed: 'Listed by the last session' };
export const LISTED_SKILL_HELP =
  'Skills the latest Claude Code session offered that have no folder here and no plugin prefix: bundled with Claude Code, from managed settings, or a folder removed or renamed since that session loaded it.';
const OTHER_PLUGIN = '(other)';

/** "Used 3× by Claude · 1× by you · ~1.2k tokens" for a tree item. */
export function skillDescription(s: SkillDefinition, showCost: boolean): string {
  const u = s.usage;
  return [
    s.shadowedBy ? `shadowed by ${SKILL_SOURCE_LABEL[s.shadowedBy].toLowerCase()}` : '',
    s.fromListingOnly ? 'no folder' : '',
    u ? `${u.claude + u.user + u.auto}×` : s.shadowedBy || s.parseError ? '' : 'unused',
    u && showCost && u.usd > 0 ? `~${fmtUsd(u.usd)}` : '',
  ]
    .filter(Boolean)
    .join(' · ');
}

export class SkillsTree implements vscode.TreeDataProvider<SkillNode> {
  private readonly emitter = new vscode.EventEmitter<SkillNode | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  private lastUsage = '';

  constructor(
    private readonly model: SkillsModel,
    private readonly showCost: () => boolean = () => true,
  ) {
    model.onDidChange(() => this.refresh());
  }

  refresh() {
    this.emitter.fire(undefined);
  }

  /** Refreshes only when the usage changed (called on every store change). */
  refreshUsage() {
    const k = skillUsageKey(this.model.usage());
    if (k === this.lastUsage) return;
    this.lastUsage = k;
    this.refresh();
  }

  getChildren(node?: SkillNode): SkillNode[] {
    const skills = this.model.listWithUsage();
    if (!node) {
      const groups: SkillNode[] = [];
      if (this.model.scope.workspaceRoot) groups.push({ kind: 'group', source: 'project' });
      groups.push({ kind: 'group', source: 'user' });
      if (skills.some((s) => s.source === 'plugin')) groups.push({ kind: 'group', source: 'plugin' });
      if (skills.some((s) => s.source === 'listed')) groups.push({ kind: 'group', source: 'listed' });
      return groups;
    }
    if (node.kind === 'group') {
      const mine = skills.filter((s) => s.source === node.source);
      if (node.source === 'plugin') return [...new Set(mine.map((s) => s.plugin ?? OTHER_PLUGIN))].sort().map((plugin) => ({ kind: 'plugin', plugin }));
      if (!mine.length && (node.source === 'project' || node.source === 'user')) return [{ kind: 'hint', source: node.source }];
      return mine.map((skill) => ({ kind: 'skill', skill }));
    }
    if (node.kind === 'plugin') return skills.filter((s) => s.source === 'plugin' && (s.plugin ?? OTHER_PLUGIN) === node.plugin).map((skill) => ({ kind: 'skill', skill }));
    return [];
  }

  getTreeItem(node: SkillNode): vscode.TreeItem {
    const showCost = this.showCost();
    if (node.kind === 'group') {
      const n = this.model.list().filter((s) => s.source === node.source).length;
      const item = new vscode.TreeItem(GROUP_LABEL[node.source], node.source === 'project' || node.source === 'user' ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed);
      item.id = `skills-group:${node.source}`;
      item.iconPath = new vscode.ThemeIcon(GROUP_ICON[node.source]);
      item.description = String(n);
      const dir = node.source === 'project' || node.source === 'user' ? skillsDir(node.source, this.model.scope) : undefined;
      item.tooltip = dir ? `${SKILL_SOURCE_LABEL[node.source]} skills: ${dir}` : node.source === 'plugin' ? 'Skills of enabled plugins, and plugin skills the latest session listed (read-only)' : LISTED_SKILL_HELP;
      item.contextValue = `skills-group:${node.source}`;
      return item;
    }
    if (node.kind === 'plugin') {
      const item = new vscode.TreeItem(node.plugin, vscode.TreeItemCollapsibleState.Collapsed);
      item.id = `skills-plugin:${node.plugin}`;
      item.iconPath = new vscode.ThemeIcon('package');
      item.description = String(this.model.list().filter((s) => s.source === 'plugin' && (s.plugin ?? OTHER_PLUGIN) === node.plugin).length);
      item.contextValue = 'skills-plugin';
      return item;
    }
    if (node.kind === 'hint') {
      const item = new vscode.TreeItem(`No ${node.source} skills yet`, vscode.TreeItemCollapsibleState.None);
      item.id = `skills-hint:${node.source}`;
      item.iconPath = new vscode.ThemeIcon('add');
      item.description = 'create one';
      item.tooltip =
        node.source === 'project'
          ? 'Project skills live in .claude/skills/<name>/SKILL.md and can be shared with your team.'
          : `User skills live in ${skillsDir('user', this.model.scope)}/<name>/SKILL.md and are available in every project.`;
      item.command = { command: 'workflowLens.newSkill', title: 'New Skill', arguments: [{ scope: node.source }] };
      item.contextValue = 'skills-hint';
      return item;
    }
    const s = node.skill;
    const item = new vscode.TreeItem(s.source === 'plugin' ? shortSkillName(s.name) : s.name, vscode.TreeItemCollapsibleState.None);
    item.id = `skill:${s.id}`;
    item.iconPath = s.parseError
      ? new vscode.ThemeIcon('warning', new vscode.ThemeColor('charts.yellow'))
      : s.shadowedBy
        ? new vscode.ThemeIcon('circle-slash', new vscode.ThemeColor('disabledForeground'))
        : new vscode.ThemeIcon('mortar-board', s.usage ? undefined : new vscode.ThemeColor('disabledForeground'));
    item.description = skillDescription(s, showCost);
    item.tooltip = skillTooltip(s, showCost);
    // editable: a project / user folder; readonly: a plugin folder; listed: no folder.
    item.contextValue = s.editable && s.path ? 'skill:editable' : s.path ? 'skill:readonly' : 'skill:listed';
    item.command = s.path ? { command: 'workflowLens.openSkill', title: 'Open', arguments: [node] } : { command: 'workflowLens.showSkill', title: 'Show', arguments: [node] };
    return item;
  }
}

function skillTooltip(s: SkillDefinition, showCost: boolean): vscode.MarkdownString {
  const md = new vscode.MarkdownString(undefined, true);
  md.appendMarkdown(`**${escapeMd(s.name)}** — ${SKILL_SOURCE_LABEL[s.source]} skill${s.plugin ? ` (${escapeMd(s.plugin)})` : ''}\n\n`);
  if (s.parseError) md.appendMarkdown(`$(warning) ${escapeMd(s.parseError)}\n\n`);
  if (s.shadowedBy) md.appendMarkdown(`$(circle-slash) Not used: a ${SKILL_SOURCE_LABEL[s.shadowedBy].toLowerCase()} skill with the same name takes precedence.\n\n`);
  if (s.fromListingOnly) md.appendMarkdown(s.source === 'listed' ? `${LISTED_SKILL_HELP}\n\n` : 'Listed by Claude Code in the latest session; no folder was found (a managed plugin, or a plugin that is not enabled in the settings read here).\n\n');
  if (s.notListed && !s.shadowedBy && !s.parseError) md.appendMarkdown('The latest session did not list this skill (added since, or not loaded by Claude Code).\n\n');
  if (s.description) md.appendMarkdown(`${escapeMd(s.description.length > 700 ? `${s.description.slice(0, 700)}…` : s.description)}\n\n`);
  if (s.display) md.appendMarkdown(`\`${s.display.replace(/`/g, "'")}\`${s.fileCount ? ` · ${s.fileCount} other file${s.fileCount === 1 ? '' : 's'}` : ''}\n\n`);
  const u = s.usage;
  if (u) {
    md.appendMarkdown(`Used ${escapeMd(usageSummary(u))} in recent sessions${u.lastAt ? `, last ${fmtAgo(Date.now() - u.lastAt)}` : ''}`);
    if (u.tokens) md.appendMarkdown(` · ~${fmtTokens(u.tokens)} tokens loaded${showCost && u.usd > 0 ? ` (~${fmtUsd(u.usd)}${u.unpriced ? ' + unpriced' : ''})` : ''}`);
  } else if (!s.shadowedBy) md.appendMarkdown('Not used in the tracked sessions.');
  return md;
}

// ---------------------------------------------------------------- commands

const isNode = (x: unknown): x is SkillNode => !!x && typeof x === 'object' && typeof (x as { kind?: unknown }).kind === 'string';
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

export function registerSkillCommands(ctx: vscode.ExtensionContext, model: SkillsModel, show: (skill?: SkillRef) => void) {
  const warnedPlugins = new Set<string>();

  /**
   * The current skill for a tree node or a reference, looked up in the model (the argument's own
   * fields are never used). A tree node must still match the same folder.
   */
  const resolve = (arg: unknown): SkillDefinition | undefined => {
    if (isNode(arg)) return arg.kind === 'skill' && typeof arg.skill?.id === 'string' ? model.find({ id: arg.skill.id }) : undefined;
    const ref = parseSkillRef(arg);
    return ref ? model.find(ref) : undefined;
  };
  const gone = () => {
    model.scan();
    void vscode.window.showWarningMessage('Workflow Lens: that skill could not be found (it changed, was removed, or its name is ambiguous); the list was refreshed.');
  };

  /** A preset scope from a group node ({kind:'group', source}) or a {scope} argument. */
  const presetScope = (arg: unknown): 'project' | 'user' | undefined => {
    if (!arg || typeof arg !== 'object') return undefined;
    const o = arg as { kind?: unknown; source?: unknown; scope?: unknown };
    const v = o.kind === 'group' ? o.source : o.scope;
    return v === 'project' || v === 'user' ? v : undefined;
  };

  const pick = async (filter: (s: SkillDefinition) => boolean, placeHolder: string): Promise<SkillDefinition | undefined> => {
    const items = model
      .list()
      .filter(filter)
      .map((s) => ({ label: s.name, description: `${SKILL_SOURCE_LABEL[s.source]}${s.shadowedBy ? ' · shadowed' : ''}`, detail: s.display ?? s.description?.slice(0, 120), skill: s }));
    if (!items.length) {
      void vscode.window.showInformationMessage('Workflow Lens: there are no matching skills.');
      return undefined;
    }
    return (await vscode.window.showQuickPick(items, { placeHolder, matchOnDescription: true, matchOnDetail: true }))?.skill;
  };

  const open = async (arg?: unknown) => {
    const s = arg === undefined ? await pick((x) => !!x.path, 'Open a skill') : resolve(arg);
    if (!s) return arg === undefined ? undefined : gone();
    if (!s.path) {
      show(skillRef(s));
      return;
    }
    try {
      await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(vscode.Uri.file(s.path)), { preview: true });
    } catch (e) {
      model.scan();
      void vscode.window.showErrorMessage(`Workflow Lens: could not open ${s.path}: ${(e as Error).message}`);
      return;
    }
    if (s.source === 'plugin') {
      // Plugin files belong to Claude Code's plugin manager: open them read-only.
      try {
        await vscode.commands.executeCommand('workbench.action.files.setActiveEditorReadonlyInSession');
      } catch {
        /* older VS Code */
      }
      const key = s.plugin ?? s.path;
      if (!warnedPlugins.has(key)) {
        warnedPlugins.add(key);
        void vscode.window.showWarningMessage(
          `Workflow Lens: "${s.name}" comes from the ${s.plugin ?? ''} plugin. Claude Code manages plugin files and replaces them when the plugin updates; to customize it, create a user or project skill instead.`,
        );
      }
    }
  };

  const reveal = async (arg?: unknown) => {
    const s = arg === undefined ? await pick((x) => !!x.dir, 'Reveal a skill folder') : resolve(arg);
    if (!s) return arg === undefined ? undefined : gone();
    if (!s.dir || !fs.existsSync(s.dir)) {
      void vscode.window.showWarningMessage(`Workflow Lens: "${s.name}" has no folder here${s.fromListingOnly ? ' (only the latest session listed it)' : ''}.`);
      if (s.dir) model.scan();
      return;
    }
    await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(s.dir));
  };

  const create = async (arg?: unknown) => {
    const scope = model.scope;
    const preset = presetScope(arg);
    const options: Array<vscode.QuickPickItem & { scope: 'project' | 'user' }> = [];
    if (scope.workspaceRoot) options.push({ label: '$(repo) Project', description: skillsDir('project', scope), detail: 'Only in this workspace; commit it to share it with your team. Takes precedence over user skills.', scope: 'project' });
    options.push({ label: '$(account) User', description: skillsDir('user', scope), detail: 'Available in all your projects.', scope: 'user' });
    const where =
      preset === 'project' && scope.workspaceRoot ? 'project' : preset === 'user' ? 'user' : options.length === 1 ? options[0].scope : (await vscode.window.showQuickPick(options, { title: 'New skill (1/3)', placeHolder: 'Where should the skill live?' }))?.scope;
    if (!where) return;
    const dir = skillsDir(where, scope);
    if (!dir) return;
    const sameScope = (n: string) => model.list().some((s) => s.source === where && s.name === n) || fs.existsSync(path.join(dir, n));
    const name = await vscode.window.showInputBox({
      title: `New ${where} skill (2/3): name`,
      prompt: 'Lowercase letters, digits and hyphens: the folder name, and the /command that starts the skill.',
      placeHolder: 'pdf-tools',
      validateInput: (v) => validateSkillName(v) ?? (sameScope(v) ? `A ${where} skill named "${v}" already exists.` : undefined),
    });
    if (!name || validateSkillName(name) || sameScope(name)) return;
    // Precedence is project > user > plugin (plugin skills are prefixed with the plugin name):
    // warn when the new skill shadows another one, is shadowed by one, or meets a listed one.
    const others = model.list().filter((s) => s.name === name && s.source !== where && !s.parseError);
    const winner = where === 'user' ? others.find((s) => s.source === 'project') : undefined;
    const replaced = others.find((s) => s.source === 'user' && where === 'project');
    const listed = others.find((s) => s.source === 'listed');
    const warning = winner
      ? [`A project skill named "${name}" exists and takes precedence in this workspace, so the new user skill will not be used here.`, 'Create Anyway']
      : replaced
        ? [`The new skill replaces the user skill "${name}" in this workspace.`, 'Create']
        : listed
          ? [`Claude Code already offers a skill named "${name}" (bundled, from managed settings, or a folder removed since). Choose another name unless you mean to replace it.`, 'Create Anyway']
          : undefined;
    if (warning && (await vscode.window.showWarningMessage(warning[0], { modal: true }, warning[1])) !== warning[1]) return;
    const description = await vscode.window.showInputBox({
      title: `New ${where} skill (3/3): description`,
      prompt: 'What the skill does and when Claude should use it: Claude reads this to decide when to load the skill (one line).',
      placeHolder: 'Extracts text and tables from PDF files. Use when the user asks about the contents of a PDF.',
      validateInput: (v) => validateSkillDescription(v),
    });
    if (description === undefined || validateSkillDescription(description)) return;
    const r = createSkill(dir, name, description);
    if ('error' in r) {
      void vscode.window.showErrorMessage(`Workflow Lens: ${r.error}`);
      model.scan();
      return;
    }
    model.scan();
    const editor = await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(vscode.Uri.file(r.file)));
    const line = editor.document.lineAt(Math.min(SKILL_TEMPLATE_BODY_LINE, editor.document.lineCount - 1));
    editor.selection = new vscode.Selection(line.range.start, line.range.end);
    void vscode.window.showInformationMessage(`Workflow Lens: created the ${where} skill "${name}" in ${path.dirname(r.file)}. Write its instructions below the frontmatter; Claude Code picks it up in new sessions.`);
  };

  const remove = async (arg?: unknown) => {
    model.scan(); // re-discover: never act on a stale tree node or webview reference
    const s = arg === undefined ? await pick((x) => x.editable && !!x.dir, 'Delete a skill') : resolve(arg);
    if (!s) return arg === undefined ? undefined : gone();
    if (!s.editable || !s.dir || (s.source !== 'project' && s.source !== 'user')) {
      const why = s.fromListingOnly ? 'has no folder here' : 'is provided by a plugin';
      void vscode.window.showWarningMessage(`Workflow Lens: "${s.name}" ${why} and cannot be deleted here.`);
      return;
    }
    const root = skillsDir(s.source, model.scope);
    const check = root ? checkSkillDeletable(s.dir, root) : { error: 'No skills folder for this scope.' };
    if ('error' in check) {
      void vscode.window.showErrorMessage(`Workflow Lens: not deleting "${s.name}": ${check.error}`);
      return;
    }
    // The confirmation names the real folder that will be trashed and what it holds.
    const files = `${check.truncated ? 'at least ' : ''}${plural(check.files, 'file')}${check.links ? ` (${plural(check.links, 'symbolic link')}, moved as links: their targets are not touched)` : ''}`;
    const ok = await vscode.window.showWarningMessage(
      `Delete the ${s.source} skill "${s.name}"?`,
      {
        modal: true,
        detail: `This folder and the ${files} in it are moved to the trash:\n${check.path}\n\nClaude Code sessions that already listed the skill may keep offering it until they restart.`,
      },
      'Move to Trash',
    );
    if (ok !== 'Move to Trash') return;
    // Checked again: the folder may have changed while the dialog was open.
    const again = checkSkillDeletable(s.dir, root!);
    if ('error' in again || again.path !== check.path) {
      model.scan();
      void vscode.window.showErrorMessage(`Workflow Lens: not deleting "${s.name}": the folder changed while the dialog was open${'error' in again ? ` (${again.error})` : ''}.`);
      return;
    }
    try {
      await vscode.workspace.fs.delete(vscode.Uri.file(again.path), { recursive: true, useTrash: true });
    } catch (e) {
      void vscode.window.showErrorMessage(`Workflow Lens: could not move ${again.path} to the trash (${(e as Error).message}). Nothing was deleted.`);
      model.scan();
      return;
    }
    // Unless another folder still provides the name, keep the last session's listing from showing it again.
    model.scan();
    if (!model.list().some((x) => x.name === s.name && !x.fromListingOnly)) model.forgetListed(s.name);
  };

  ctx.subscriptions.push(
    vscode.commands.registerCommand('workflowLens.newSkill', create),
    vscode.commands.registerCommand('workflowLens.openSkill', open),
    vscode.commands.registerCommand('workflowLens.revealSkill', reveal),
    vscode.commands.registerCommand('workflowLens.deleteSkill', remove),
    vscode.commands.registerCommand('workflowLens.refreshSkills', () => model.scan()),
    vscode.commands.registerCommand('workflowLens.showSkill', (arg?: unknown) => {
      const s = arg === undefined ? undefined : resolve(arg);
      show(s ? skillRef(s) : undefined);
    }),
  );
}
