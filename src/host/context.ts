// The Context section's host side: computes the instruction / memory files or the effective
// settings of the folder the dashboard shows (only while the section is open and the panel
// visible), watches the files involved, and runs the section's actions. Every id and path from
// the webview is re-resolved from a fresh scan; deletes check the file against its folder and go
// to the trash after a modal confirmation. Settings are read-only (opening files only).
import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { HostToWebview, WebviewToHost } from '../shared/protocol';
import type { ContextFile, ContextFolderRef, ContextMemoryView, ContextTab, ContextView, MemoryType } from '../shared/context';
import { MEMORY_TYPES, MEMORY_TYPE_HELP, isMemoryType, noticeText as q, parseContextAction, parseContextView } from '../shared/context';
import { defaultProjectsDir } from '../data/store';
import { projectDirOf } from '../../bridge/claude-layout.mjs';
import {
  MEMORY_TEMPLATE_BODY_LINE,
  checkContextDeletable,
  claudeMdPathFor,
  createClaudeMd,
  createMemory,
  folderChain,
  latestSessionInstructions,
  managedDirFor,
  memoryFileFor,
  memoryTitleOf,
  readContextContent,
  removeIndexLines,
  scanContext,
  validateMemoryDescription,
  validateMemoryName,
  writeAtomic,
  type ClaudeMdTarget,
} from '../data/context';
import { contextFlags, envValueOf, findSchemaFile, mdmProfilePaths, readSettingsSources, settingLine, settingsView, type MdmProfile } from '../data/settings';
import { inside } from '../data/definitions';

const RESCAN_DELAY_MS = 300;
const MAX_IMPORT_WATCHES = 30;

/** Claude's config folder as the rest of the extension sees it: the parent of the projects folder. */
export function contextDirs(): { projectsDir: string; configDir: string } {
  const projectsDir = vscode.workspace.getConfiguration('workflowLens').get<string>('claudeProjectsDir') || defaultProjectsDir();
  return { projectsDir, configDir: path.dirname(projectsDir) };
}

/** Where to look for the Claude Code extension's settings schema (its own folder first). */
function schemaFile(): { path: string; version?: string } | undefined {
  const ext = vscode.extensions.getExtension('anthropic.claude-code');
  const home = os.homedir();
  return findSchemaFile({
    extensionPath: ext?.extensionPath,
    extensionsDirs: [path.join(home, '.vscode', 'extensions'), path.join(home, '.vscode-insiders', 'extensions'), path.join(home, '.cursor', 'extensions'), path.join(home, '.windsurf', 'extensions')],
  });
}

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

export class ContextController implements vscode.Disposable {
  private visible = false;
  private folder: string | null = null;
  private tab: ContextTab = 'memory';
  private selected: string | null = null;
  private dirty = true;
  private disposed = false;
  private timer?: NodeJS.Timeout;
  private lastJson = '';
  private lastFileKey = '';
  private memory?: ContextMemoryView;
  private watchers = new Map<string, vscode.Disposable>();
  private readonly sessionCache = new Map<string, { key: string; info?: import('../shared/context').ContextSessionInfo }>();
  private readonly mdmCache = new Map<string, { key: string; profile?: MdmProfile }>();
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly post: (m: HostToWebview) => void,
    private readonly panelVisible: () => boolean,
  ) {
    this.disposables.push(
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('workflowLens.claudeProjectsDir')) this.invalidate(true);
      }),
      vscode.workspace.onDidChangeWorkspaceFolders(() => this.invalidate(true)),
    );
  }

  dispose() {
    this.disposed = true;
    if (this.timer) clearTimeout(this.timer);
    this.unwatch();
    this.disposables.forEach((d) => d.dispose());
  }

  /** The webview (re)loaded: nothing was sent to it yet, and the section reports itself again when open. */
  reset() {
    this.visible = false;
    this.lastJson = '';
    this.lastFileKey = '';
    this.unwatch();
  }

  /** The panel was shown or hidden: catch up on changes made while it was hidden. */
  panelVisibilityChanged() {
    if (this.panelVisible() && this.visible && this.dirty) this.schedule(0);
  }

  onMessage(m: WebviewToHost) {
    if (m.type === 'contextView') {
      const v = parseContextView(m);
      if (!v) return;
      const folder = this.resolveFolder(v.folder);
      const changed = folder !== this.folder || v.tab !== this.tab || !this.visible;
      this.visible = v.visible;
      this.folder = folder;
      this.tab = v.tab;
      if (this.selected !== v.selected) {
        this.selected = v.selected;
        this.lastFileKey = '';
      }
      if (!v.visible) {
        this.unwatch();
        this.lastJson = '';
        return;
      }
      if (changed) {
        this.lastJson = '';
        this.unwatch();
      } else if (!this.dirty && !this.timer) {
        // Only the selection changed: send that file, without a rescan.
        this.sendFile();
        return;
      }
      this.schedule(0);
      return;
    }
    if (m.type !== 'contextAction') return;
    const a = parseContextAction(m);
    if (!a) {
      void vscode.window.showWarningMessage('Workflow Lens: that context action is not valid; nothing was done.');
      return;
    }
    const folder = this.resolveFolder(a.folder);
    switch (a.action) {
      case 'refresh':
        this.sessionCache.clear();
        this.mdmCache.clear();
        this.invalidate(true);
        break;
      case 'open':
        void this.open(folder, a.id);
        break;
      case 'delete':
        void this.remove(folder, a.id);
        break;
      case 'newClaudeMd':
        void this.newClaudeMd(folder);
        break;
      case 'newMemory':
        void this.newMemory(folder);
        break;
      case 'openSetting':
        void this.openSetting(folder, a.source, a.path);
        break;
      case 'revealEnv': {
        const { configDir } = contextDirs();
        const { sources } = this.readSettings(folder, configDir);
        // Sent to the webview only; never logged.
        this.post({ type: 'contextEnvValue', source: a.source, key: a.key, value: envValueOf(sources, a.source, a.key) ?? null });
        break;
      }
    }
  }

  // ---------------------------------------------------------------- folders

  private folders(): ContextFolderRef[] {
    return (vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === 'file').map((f) => ({ path: f.uri.fsPath, name: f.name }));
  }

  /** A folder from the webview, accepted only when it is a workspace folder (else the first one, or none). */
  private resolveFolder(f: string | null): string | null {
    const all = this.folders();
    return all.find((x) => x.path === f)?.path ?? all[0]?.path ?? null;
  }

  // ---------------------------------------------------------------- compute

  private invalidate(now = false) {
    this.dirty = true;
    this.lastJson = '';
    if (this.visible) this.schedule(now ? 0 : RESCAN_DELAY_MS);
  }

  private schedule(delay: number) {
    if (this.disposed) return;
    if (this.timer) {
      if (delay > 0) return;
      clearTimeout(this.timer);
    }
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.refresh();
    }, delay);
  }

  private onFileEvent = () => {
    this.dirty = true;
    if (this.visible && this.panelVisible()) this.schedule(RESCAN_DELAY_MS);
  };

  /** MDM profiles (macOS), read with plutil in the background and cached by modification time. */
  private mdm(): MdmProfile[] {
    if (process.platform !== 'darwin') return [];
    const out: MdmProfile[] = [];
    for (const p of mdmProfilePaths()) {
      let st: fs.Stats;
      try {
        st = fs.statSync(p);
      } catch {
        this.mdmCache.delete(p);
        continue;
      }
      const key = `${st.size}:${st.mtimeMs}`;
      const hit = this.mdmCache.get(p);
      if (hit?.key === key) {
        if (hit.profile) out.push(hit.profile);
        continue;
      }
      this.mdmCache.set(p, { key });
      execFile('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '--', p], { timeout: 3000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
        let profile: MdmProfile;
        if (err) profile = { path: p, error: `plutil could not read it (${err.message.split('\n')[0]})` };
        else {
          try {
            profile = { path: p, value: JSON.parse(stdout) };
          } catch {
            profile = { path: p, error: 'plutil did not return JSON.' };
          }
        }
        if (this.mdmCache.get(p)?.key === key) this.mdmCache.set(p, { key, profile });
        this.invalidate();
      });
    }
    return out;
  }

  private readSettings(folder: string | null, configDir: string) {
    const managedDir = managedDirFor();
    return { managedDir, sources: readSettingsSources({ folder: folder ?? undefined, configDir, managedDir, mdm: this.mdm() }) };
  }

  /** A fresh scan of the folder's instruction and memory files. */
  private scanMemory(folder: string | null): ContextMemoryView {
    const { projectsDir, configDir } = contextDirs();
    const { managedDir, sources } = this.readSettings(folder, configDir);
    const flags = contextFlags(sources, process.env);
    const session = folder ? latestSessionInstructions(projectDirOf(projectsDir, folder), this.sessionCache) : undefined;
    return scanContext({ folder: folder ?? undefined, configDir, projectsDir, managedDir, flags, session });
  }

  private refresh() {
    if (!this.visible || this.disposed) return;
    if (!this.panelVisible()) {
      this.dirty = true;
      return;
    }
    this.dirty = false;
    const view: ContextView = { folders: this.folders(), folder: this.folder, tab: this.tab };
    const { configDir } = contextDirs();
    try {
      if (this.tab === 'memory') {
        this.memory = this.scanMemory(this.folder);
        view.memory = this.memory;
      } else {
        view.settings = settingsView({ folder: this.folder ?? undefined, configDir, managedDir: managedDirFor(), mdm: this.mdm(), schemaFile: schemaFile() }).view;
      }
    } catch (e) {
      view.error = `Could not read the files: ${(e as Error).message}`;
    }
    this.watch();
    const json = JSON.stringify(view);
    if (json !== this.lastJson) {
      this.lastJson = json;
      this.post({ type: 'context', view });
    }
    this.sendFile();
  }

  /** The selected file's content, when it changed (or was never sent). */
  private sendFile() {
    if (this.tab !== 'memory' || !this.selected) return;
    const f = this.memory?.files.find((x) => x.id === this.selected);
    if (!f) {
      if (this.lastFileKey !== 'none') this.post({ type: 'contextFile', id: this.selected, content: null });
      this.lastFileKey = 'none';
      return;
    }
    const key = `${f.id}:${f.mtime ?? ''}:${f.bytes}`;
    if (key === this.lastFileKey) return;
    this.lastFileKey = key;
    const inline = f.kind === 'managed-setting' ? this.managedClaudeMd() : undefined;
    this.post({ type: 'contextFile', id: f.id, content: readContextContent(f, inline) });
  }

  private managedClaudeMd(): string | undefined {
    const { configDir } = contextDirs();
    return contextFlags(this.readSettings(this.folder, configDir).sources).managedClaudeMd?.text;
  }

  // ---------------------------------------------------------------- watching

  private unwatch() {
    this.watchers.forEach((w) => w.dispose());
    this.watchers.clear();
  }

  /** Watches what the current view reads; recursive patterns only inside the workspace folder. */
  private watch() {
    const { configDir } = contextDirs();
    const specs: Array<[string, string]> = [];
    const managedDir = managedDirFor();
    specs.push([configDir, '{CLAUDE.md,settings.json}'], [path.join(configDir, 'rules'), '**/*.md'], [managedDir, '{CLAUDE.md,managed-settings.json}'], [path.join(managedDir, 'managed-settings.d'), '*.json']);
    const folder = this.folder;
    if (folder) {
      specs.push([folder, '**/{CLAUDE.md,CLAUDE.local.md,AGENTS.md}'], [folder, '**/.claude/rules/**/*.md'], [folder, '.claude/{settings.json,settings.local.json}']);
      for (const dir of folderChain(folder, os.homedir()).slice(0, -1)) specs.push([dir, '{CLAUDE.md,CLAUDE.local.md,AGENTS.md}'], [path.join(dir, '.claude'), '{CLAUDE.md,AGENTS.md}']);
    }
    const m = this.memory;
    if (this.tab === 'memory' && m) {
      if (m.memoryDir) {
        specs.push([m.memoryDir, '*.md']);
        if (!m.memoryDirExists) specs.push([path.dirname(m.memoryDir), path.basename(m.memoryDir)]);
      }
      let n = 0;
      for (const f of m.files) {
        if (f.kind !== 'import' || (folder && inside(folder, f.path)) || n >= MAX_IMPORT_WATCHES) continue;
        specs.push([path.dirname(f.path), path.basename(f.path)]);
        n++;
      }
    }
    const want = new Set<string>();
    for (const [base, glob] of specs) {
      const key = `${base}\0${glob}`;
      want.add(key);
      if (this.watchers.has(key) || !fs.existsSync(base)) continue;
      const w = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(base), glob));
      w.onDidCreate(this.onFileEvent);
      w.onDidChange(this.onFileEvent);
      w.onDidDelete(this.onFileEvent);
      this.watchers.set(key, w);
    }
    for (const [key, w] of this.watchers) {
      if (!want.has(key)) {
        w.dispose();
        this.watchers.delete(key);
      }
    }
  }

  // ---------------------------------------------------------------- actions

  /** The file with this id in a fresh scan of the folder (the webview's copy is never used). */
  private find(folder: string | null, id: string): { file?: ContextFile; scan: ContextMemoryView } {
    const scan = this.scanMemory(folder);
    if (folder === this.folder) this.memory = scan;
    return { file: scan.files.find((f) => f.id === id), scan };
  }

  private gone() {
    this.invalidate(true);
    void vscode.window.showWarningMessage('Workflow Lens: that file could not be found (it changed or was removed); the list was refreshed.');
  }

  private async open(folder: string | null, id: string) {
    const { file } = this.find(folder, id);
    if (!file) return this.gone();
    if (file.kind === 'managed-setting' && !file.path.toLowerCase().endsWith('.json')) {
      void vscode.window.showInformationMessage('Workflow Lens: this text comes from an MDM profile, which cannot be opened in the editor.');
      return;
    }
    try {
      await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(vscode.Uri.file(file.path)), { preview: true });
    } catch (e) {
      void vscode.window.showErrorMessage(`Workflow Lens: could not open ${q(file.path)}: ${q((e as Error).message)}`);
      return;
    }
    if (file.readOnly) {
      try {
        await vscode.commands.executeCommand('workbench.action.files.setActiveEditorReadonlyInSession');
      } catch {
        /* older VS Code */
      }
    }
  }

  /** The folder a deletable file must stay inside. */
  private rootOf(file: ContextFile, folder: string | null, scan: ContextMemoryView): string | undefined {
    if (file.kind === 'memory') return scan.memoryDir;
    if (file.scope === 'user') return contextDirs().configDir;
    if (file.scope === 'project' || file.scope === 'local') return folder ?? undefined;
    return undefined;
  }

  private async remove(folder: string | null, id: string) {
    const { file, scan } = this.find(folder, id);
    if (!file) return this.gone();
    const root = this.rootOf(file, folder, scan);
    if (!file.deletable || !root || (file.kind === 'memory' && scan.memoryReadOnly)) {
      void vscode.window.showWarningMessage(`Workflow Lens: ${q(file.display)} cannot be deleted from here (${file.readOnly ? 'it is managed by your organization' : file.kind === 'import' ? 'it is only imported by an instruction file' : file.kind === 'memory-index' ? 'it is the memory index' : file.kind === 'memory' ? 'its memory folder is read-only here' : 'it is outside the workspace folder'}).`);
      return;
    }
    const check = checkContextDeletable(file.path, file.kind, root);
    if ('error' in check) {
      void vscode.window.showErrorMessage(`Workflow Lens: not deleting ${q(file.display)}: ${q(check.error)}`);
      return;
    }
    // A memory also loses its line in MEMORY.md: the confirmation lists exactly those lines.
    const index = file.kind === 'memory' && scan.memoryDir ? path.join(scan.memoryDir, 'MEMORY.md') : undefined;
    const indexText = index ? readPlainFile(index) : undefined;
    // The scan's path (inside memoryDir as written): the check ensured it is directly in the memory folder.
    const plan = index && indexText !== undefined ? removeIndexLines(indexText, scan.memoryDir!, file.path) : undefined;
    const what = file.kind === 'memory' ? `the memory "${file.memory?.name ?? path.basename(file.path, '.md')}"` : file.display;
    const effect =
      file.kind === 'memory'
        ? plan?.removed.length
          ? `\n\n${plural(plan.removed.length, 'line')} removed from MEMORY.md:\n${plan.removed.map((r) => `  ${r.line}: ${r.text.length > 160 ? `${r.text.slice(0, 160)}…` : r.text}`).join('\n')}`
          : '\n\nMEMORY.md has no line for it; the index is not changed.'
        : file.load === 'startup'
          ? '\n\nClaude Code loads it at the start of every session here; new sessions will no longer get these instructions.'
          : '';
    const ok = await vscode.window.showWarningMessage(`Delete ${q(what)}?`, { modal: true, detail: `This file is moved to the trash:\n${check.path}${effect}` }, 'Move to Trash');
    if (ok !== 'Move to Trash') return;
    // Checked again: the file may have changed while the dialog was open.
    const again = checkContextDeletable(file.path, file.kind, root);
    if ('error' in again || again.path !== check.path) {
      this.invalidate(true);
      void vscode.window.showErrorMessage(`Workflow Lens: not deleting ${q(file.display)}: it changed while the dialog was open${'error' in again ? ` (${q(again.error)})` : ''}.`);
      return;
    }
    try {
      await vscode.workspace.fs.delete(vscode.Uri.file(again.path), { useTrash: true });
    } catch (e) {
      this.invalidate(true);
      void vscode.window.showErrorMessage(`Workflow Lens: could not move ${q(again.path)} to the trash (${q((e as Error).message)}). Nothing was deleted.`);
      return;
    }
    if (index && plan?.removed.length) {
      // Only the lines shown in the confirmation, and only when MEMORY.md still has exactly them.
      const now = readPlainFile(index);
      const redo = now !== undefined ? removeIndexLines(now, scan.memoryDir!, file.path) : undefined;
      if (!redo || JSON.stringify(redo.removed.map((r) => r.text)) !== JSON.stringify(plan.removed.map((r) => r.text))) {
        void vscode.window.showWarningMessage('Workflow Lens: the memory was moved to the trash, but MEMORY.md changed meanwhile, so its line was not removed: edit the index yourself.');
      } else {
        try {
          writeAtomic(index, redo.text);
        } catch (e) {
          void vscode.window.showWarningMessage(`Workflow Lens: the memory was moved to the trash, but its line could not be removed from MEMORY.md (${q((e as Error).message)}).`);
        }
      }
    }
    this.invalidate(true);
  }

  private async newClaudeMd(folder: string | null) {
    const { configDir } = contextDirs();
    type Pick = vscode.QuickPickItem & { target: ClaudeMdTarget; file: string };
    const options: Pick[] = [];
    const add = (target: ClaudeMdTarget, label: string, detail: string) => {
      const file = claudeMdPathFor(target, { folder: folder ?? undefined, configDir });
      if (!file) return;
      const exists = fs.existsSync(file);
      options.push({ label, description: exists ? `${file} (exists: opens it)` : file, detail, target, file });
    };
    add('project', '$(repo) Project CLAUDE.md', 'In the folder root: loaded in every session here; commit it to share it with your team.');
    add('local', '$(lock) Local CLAUDE.local.md', 'Your personal instructions for this project (add it to .gitignore).');
    add('user', '$(account) User CLAUDE.md', 'Loaded in every session, in every project.');
    const pick = await vscode.window.showQuickPick(options, { title: 'New CLAUDE.md', placeHolder: 'Which instructions file?' });
    if (!pick) return;
    // The file must stay where it belongs: directly in the workspace folder or the config folder.
    const base = pick.target === 'user' ? configDir : folder;
    if (!base || path.dirname(pick.file) !== path.resolve(base)) return;
    const r = fs.existsSync(pick.file) ? { file: pick.file } : createClaudeMd(pick.file, pick.target);
    if ('error' in r && !r.exists) {
      void vscode.window.showErrorMessage(`Workflow Lens: ${q(r.error)}`);
      return;
    }
    this.invalidate(true);
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(vscode.Uri.file(pick.file)));
  }

  private async newMemory(folder: string | null) {
    if (!folder) {
      void vscode.window.showInformationMessage('Workflow Lens: open a folder first: auto memory belongs to a project folder.');
      return;
    }
    const scan = this.scanMemory(folder);
    const memDir = scan.memoryDir;
    if (!memDir) return;
    if (scan.memoryReadOnly) {
      void vscode.window.showWarningMessage(`Workflow Lens: no memory was created. ${q(scan.memoryReadOnly, 600)}`);
      return;
    }
    if (!scan.memoryEnabled) {
      const go = await vscode.window.showWarningMessage(`Auto memory is off for this folder. ${q(scan.memoryNote ?? '')}`, { modal: true, detail: 'Claude will not read a memory created now until auto memory is turned on again.' }, 'Create Anyway');
      if (go !== 'Create Anyway') return;
    }
    const type = await vscode.window.showQuickPick(
      MEMORY_TYPES.map((t) => ({ label: t, detail: MEMORY_TYPE_HELP[t], type: t as MemoryType })),
      { title: 'New memory (1/3): type', placeHolder: 'What kind of memory?' },
    );
    if (!type || !isMemoryType(type.type)) return;
    const taken = (n: string) => {
      const where = memoryFileFor(memDir, n);
      return 'file' in where && fs.existsSync(where.file);
    };
    const name = await vscode.window.showInputBox({
      title: 'New memory (2/3): name',
      prompt: `A short kebab-case slug: the file name in ${q(memDir, 500)}`,
      placeHolder: 'testing-commands',
      validateInput: (v) => validateMemoryName(v) ?? (taken(v) ? `A memory named "${v}" already exists.` : undefined),
    });
    if (!name || validateMemoryName(name) || taken(name)) return;
    const description = await vscode.window.showInputBox({
      title: 'New memory (3/3): description',
      prompt: 'One line: what the memory says. It becomes the frontmatter description and the hook of its line in MEMORY.md.',
      placeHolder: 'Run the unit tests with npm test; the e2e suite needs a running server',
      validateInput: (v) => validateMemoryDescription(v),
    });
    if (description === undefined || validateMemoryDescription(description)) return;
    // Checked again after the prompts: the settings or the folder may have changed meanwhile.
    const now = this.scanMemory(folder);
    if (now.memoryDir !== memDir || now.memoryReadOnly) {
      void vscode.window.showWarningMessage(`Workflow Lens: no memory was created: the memory folder changed while the prompts were open${now.memoryReadOnly ? ` (${q(now.memoryReadOnly, 600)})` : ''}.`);
      this.invalidate(true);
      return;
    }
    // The default location must stay inside Claude's projects folder; a custom autoMemoryDirectory is its own root.
    const { projectsDir } = contextDirs();
    const root = inside(path.resolve(projectsDir), path.resolve(memDir)) ? projectsDir : undefined;
    const r = createMemory(memDir, { name, description, type: type.type, title: memoryTitleOf(name) }, root);
    if ('error' in r) {
      void vscode.window.showErrorMessage(`Workflow Lens: ${q(r.error)}`);
      this.invalidate(true);
      return;
    }
    this.invalidate(true);
    const editor = await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(vscode.Uri.file(r.file)));
    const line = editor.document.lineAt(Math.min(MEMORY_TEMPLATE_BODY_LINE, editor.document.lineCount - 1));
    editor.selection = new vscode.Selection(line.range.start, line.range.end);
    void vscode.window.showInformationMessage(`Workflow Lens: created the memory "${q(name)}" and added its line to MEMORY.md. Write the fact below the frontmatter.`);
  }

  private async openSetting(folder: string | null, source: string, keys: string[]) {
    const { configDir } = contextDirs();
    const target = settingLine(this.readSettings(folder, configDir).sources, source, keys);
    if (!target) {
      void vscode.window.showWarningMessage('Workflow Lens: that settings file is not available (it was removed, or it is an MDM profile).');
      this.invalidate(true);
      return;
    }
    try {
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(target.path));
      const line = Math.max(0, Math.min((target.line ?? 1) - 1, doc.lineCount - 1));
      const range = doc.lineAt(line).range;
      await vscode.window.showTextDocument(doc, { preview: true, selection: new vscode.Range(range.start, range.start) });
    } catch (e) {
      void vscode.window.showErrorMessage(`Workflow Lens: could not open ${q(target.path)}: ${q((e as Error).message)}`);
    }
  }
}

/** A regular file's text (not a symbolic link), or undefined. */
function readPlainFile(p: string): string | undefined {
  try {
    const st = fs.lstatSync(p);
    if (!st.isFile() || st.size > 4 * 1024 * 1024) return undefined;
    return fs.readFileSync(p, 'utf8');
  } catch {
    return undefined;
  }
}
