// One-click install of the hook bridge, and its health check (vscode-free; unit-tested in
// test/install.test.ts).
//
// Install copies the bridge scripts (BRIDGE_FILES: the entry points and the module they import)
// from the extension to <configDir>/workflow-lens/bridge/, a location that does not change with
// the extension version, writes a manifest (version, protocol, hashes) next to them, makes sure
// the bridge key exists, and merges two hook entries into the settings file the user picked: the
// project's .claude/settings.local.json or the user's <configDir>/settings.json. Entries of ours
// in other settings files are updated in place, never duplicated. Settings files are edited in
// place (only the bytes of our entries change, see jsonEdit.ts), after a backup to
// <configDir>/workflow-lens/backups/, through a temp file and a rename; a file that is not strict
// JSON is refused. Uninstall removes only our entries.
//
// The health check finds our entries by structure in the user, project and project-local
// settings: a FileChanged group whose matcher names the requests file and that runs hook.mjs, and
// a SessionStart hook that runs interrupted.mjs. It checks that the scripts they run exist, are
// this extension's version (by hash), that the key is usable and that hooks are not turned off.
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { BridgeInfo, BridgeState } from '../shared/protocol';
import { PROTOCOL, REQUESTS_FILE, checkPrivateDir, ensureKey, isInside, keyPath, lensDir, readKey, safeDir } from '../../bridge/lib.mjs';
import { localSettingsPath, projectSettingsPath, userSettingsPath } from '../../bridge/claude-layout.mjs';
import { JsonError, addProperty, appendItem, detectFormat, getProp, parseJson, removeChild, replaceNode, type JArray, type JNode, type JObject } from './jsonEdit';

/**
 * What is installed: the modules the entry points import (first: Claude Code's layout, then the
 * bridge library that imports it), then the entry points.
 */
export const BRIDGE_FILES = ['claude-layout.mjs', 'lib.mjs', 'hook.mjs', 'ack.mjs', 'interrupted.mjs'] as const;
export const MANIFEST = 'manifest.json';
export const SESSION_MATCHER = 'startup|resume';
export const EVENTS = ['FileChanged', 'SessionStart'] as const;
export type HookEvent = (typeof EVENTS)[number];
const SCRIPT_OF: Record<HookEvent, string> = { FileChanged: 'hook.mjs', SessionStart: 'interrupted.mjs' };
/** What each hook runs: its script, the modules it imports, and for requests the acknowledgement script. */
const NEEDS: Record<HookEvent, readonly string[]> = {
  FileChanged: ['hook.mjs', 'lib.mjs', 'claude-layout.mjs', 'ack.mjs'],
  SessionStart: ['interrupted.mjs', 'lib.mjs', 'claude-layout.mjs'],
};
const MAX_SETTINGS = 4 * 1024 * 1024;
const MAX_SCRIPT = 1024 * 1024;
const KEEP_BACKUPS = 5;
const BOM = '\uFEFF';

export const installDir = (configDir: string) => path.join(lensDir(configDir), 'bridge');
export const backupsDir = (configDir: string) => path.join(lensDir(configDir), 'backups');

/** Claude Code's managed settings files (an administrator's policy can forbid our hooks). */
export function managedSettingsFiles(platform = process.platform): string[] {
  if (platform === 'darwin') return ['/Library/Application Support/ClaudeCode/managed-settings.json'];
  if (platform === 'win32') return ['C:\\Program Files\\ClaudeCode\\managed-settings.json'];
  return ['/etc/claude-code/managed-settings.json'];
}

export class SettingsError extends Error {}
/** An update was asked for, but no settings file has our FileChanged hook. */
export class NotInstalledError extends SettingsError {}

const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);
const sha256 = (b: string | Buffer) => crypto.createHash('sha256').update(b).digest('hex');
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

const isFile = (p: string) => {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
};

/** A path for display, with ~ for the home folder. */
export function tilde(p: string, home = os.homedir()): string {
  return home && (p === home || p.startsWith(home + path.sep)) ? `~${p.slice(home.length)}` : p;
}

// ------------------------------------------------------------------ settings locations

export type SettingsScope = 'user' | 'project' | 'local';
export interface SettingsLocation {
  scope: SettingsScope;
  file: string;
  /** The workspace folder (project and local scopes). */
  root?: string;
  /** Short name for messages: "user settings", ".claude/settings.local.json". */
  label: string;
}

export function settingsLocations(configDir: string, root?: string): SettingsLocation[] {
  const out: SettingsLocation[] = [{ scope: 'user', file: userSettingsPath(configDir), label: 'user settings' }];
  if (root) {
    out.push({ scope: 'project', file: projectSettingsPath(root), root, label: '.claude/settings.json' });
    out.push({ scope: 'local', file: localSettingsPath(root), root, label: '.claude/settings.local.json' });
  }
  return out;
}

/** User settings and the project and local settings of every folder, each file once. */
export function allLocations(configDir: string, folders: readonly string[]): SettingsLocation[] {
  const seen = new Set<string>();
  const out: SettingsLocation[] = [];
  for (const loc of [settingsLocations(configDir)[0], ...folders.flatMap((f) => settingsLocations(configDir, f).slice(1))]) {
    if (seen.has(loc.file)) continue;
    seen.add(loc.file);
    out.push(loc);
  }
  return out;
}

// ------------------------------------------------------------------ hook entries

/** Our hook entry for an event, running the scripts in `dir` (exec form: no shell). */
export function hookEntry(event: HookEvent, dir: string, command = 'node'): Record<string, unknown> {
  const args = [path.join(dir, SCRIPT_OF[event])];
  return event === 'FileChanged' ? { type: 'command', command, args, async: true, asyncRewake: true, timeout: 30 } : { type: 'command', command, args, timeout: 10 };
}

export function groupEntry(event: HookEvent, dir: string, command?: string): Record<string, unknown> {
  return { matcher: event === 'FileChanged' ? REQUESTS_FILE : SESSION_MATCHER, hooks: [hookEntry(event, dir, command)] };
}

export interface ScriptRef {
  /** The script as written in the settings. */
  script: string;
  /** The executable (`node`, or a path to it). */
  command: string;
}

function shellWords(cmd: string): string[] {
  const out: string[] = [];
  const re = /"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(cmd))) out.push(m[1] !== undefined ? m[1].replace(/\\(.)/g, '$1') : (m[2] ?? m[3]));
  return out;
}

/** The .mjs script a command hook runs: exec form (`args`) or a shell command such as `node /x/hook.mjs`. */
export function scriptOf(hook: unknown): ScriptRef | undefined {
  if (!isObj(hook) || hook.type !== 'command' || typeof hook.command !== 'string') return undefined;
  if (Array.isArray(hook.args)) {
    const s = hook.args.find((a): a is string => typeof a === 'string' && /\.mjs$/i.test(a));
    return s ? { script: s, command: hook.command } : undefined;
  }
  const words = shellWords(hook.command);
  const s = words.slice(1).find((w) => /\.mjs$/i.test(w));
  return s ? { script: s, command: words[0] } : undefined;
}

const parts = (p: string) => p.split(/[\\/]/);
const dirOf = (p: string) => p.slice(0, Math.max(0, p.length - parts(p).pop()!.length - 1));
const matcherHas = (m: unknown, name: string) => typeof m === 'string' && m.split('|').some((x) => x.trim() === name);

/**
 * Whether a hook is ours: FileChanged with our matcher running hook.mjs; SessionStart running
 * interrupted.mjs from a `bridge` folder, our install folder or the folder of our FileChanged hook.
 */
function isOurs(event: HookEvent, group: Record<string, unknown>, hook: unknown, dirs: ReadonlySet<string>): ScriptRef | undefined {
  const ref = scriptOf(hook);
  if (!ref) return undefined;
  const p = parts(ref.script);
  if (p[p.length - 1] !== SCRIPT_OF[event]) return undefined;
  if (event === 'FileChanged') return matcherHas(group.matcher, REQUESTS_FILE) ? ref : undefined;
  return p[p.length - 2] === 'bridge' || dirs.has(dirOf(ref.script)) ? ref : undefined;
}

export interface OurHook {
  event: HookEvent;
  /** Index of the group in hooks[event], and of the hook in that group's hooks. */
  group: number;
  hook: number;
  ref: ScriptRef;
  value: Record<string, unknown>;
}

/** Our hook entries in a settings object, FileChanged first. `known`: more folders our scripts were in. */
export function findOurs(settings: unknown, dir: string, known: Iterable<string> = []): OurHook[] {
  const out: OurHook[] = [];
  const hooks = isObj(settings) && isObj(settings.hooks) ? settings.hooks : undefined;
  if (!hooks) return out;
  const dirs = new Set([dir, ...known]);
  for (const event of EVENTS) {
    const groups = hooks[event];
    if (!Array.isArray(groups)) continue;
    groups.forEach((g, gi) => {
      if (!isObj(g) || !Array.isArray(g.hooks)) return;
      g.hooks.forEach((h, hi) => {
        const ref = isOurs(event, g, h, dirs);
        if (!ref) return;
        out.push({ event, group: gi, hook: hi, ref, value: h as Record<string, unknown> });
        if (event === 'FileChanged') dirs.add(dirOf(ref.script));
      });
    });
  }
  return out;
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => deepEqual(x, b[i]));
  if (!isObj(a) || !isObj(b)) return false;
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => Object.hasOwn(b, k) && deepEqual(a[k], b[k]));
}

/** The settings without our hooks (and without hook lists that end up empty): what must never change. */
function foreignPart(settings: unknown, dir: string, known: Iterable<string>): unknown {
  if (!isObj(settings) || !isObj(settings.hooks)) return settings;
  const mine = new Set(findOurs(settings, dir, known).map((o) => `${o.event}/${o.group}/${o.hook}`));
  const hooks: Record<string, unknown> = {};
  for (const [event, groups] of Object.entries(settings.hooks)) {
    if (!(EVENTS as readonly string[]).includes(event) || !Array.isArray(groups)) {
      hooks[event] = groups;
      continue;
    }
    const kept = groups
      .map((g, gi) => (isObj(g) && Array.isArray(g.hooks) ? { ...g, hooks: g.hooks.filter((_h, hi) => !mine.has(`${event}/${gi}/${hi}`)) } : g))
      .filter((g) => !(isObj(g) && Array.isArray(g.hooks) && g.hooks.length === 0));
    if (kept.length) hooks[event] = kept;
  }
  const { hooks: _drop, ...rest } = settings;
  return Object.keys(hooks).length ? { ...rest, hooks } : rest;
}

/** `node ~/.claude/workflow-lens/bridge/hook.mjs` */
function cmdline(hook: unknown): string {
  const r = scriptOf(hook);
  return r ? `${tilde(r.command)} ${tilde(r.script)}` : '(unknown command)';
}

/** Keeps a node executable the user set on our entry (a path to node that still exists), else `node`. */
const keepCommand = (cmd: string) => (/(^|[\\/])node(\.exe)?$/i.test(cmd) && (!path.isAbsolute(cmd) || isFile(cmd)) ? cmd : 'node');

// ------------------------------------------------------------------ editing a settings file

export type SettingsOp = 'install' | 'update' | 'uninstall';
export interface SettingsEdit {
  /** The new file content (unchanged when there are no changes). */
  text: string;
  /** What changes, one line each, for the confirmation. */
  changes: string[];
}

/** Parses a settings file strictly, or throws SettingsError saying why it cannot be edited. */
function parseSettings(raw: string): ReturnType<typeof parseJson> {
  let p: ReturnType<typeof parseJson>;
  try {
    p = parseJson(raw);
  } catch (e) {
    throw new SettingsError(`it is not valid JSON: ${e instanceof JsonError ? e.message : errMsg(e)}`);
  }
  if (p.tree.kind !== 'object') throw new SettingsError('it does not contain a JSON object');
  const dup = (o: JObject, key: string, where: string) => {
    if (o.props.filter((x) => x.key === key).length > 1) throw new SettingsError(`it has "${where}" more than once`);
  };
  dup(p.tree, 'hooks', 'hooks');
  const hooks = getProp(p.tree, 'hooks')?.value;
  if (hooks && hooks.kind !== 'object') throw new SettingsError('its "hooks" setting is not an object');
  if (hooks?.kind === 'object') {
    for (const event of EVENTS) {
      dup(hooks, event, `hooks.${event}`);
      const v = getProp(hooks, event)?.value;
      if (v && v.kind !== 'array') throw new SettingsError(`its "hooks.${event}" setting is not a list`);
    }
  }
  return p;
}

const asObj = (n: JNode | undefined) => (n?.kind === 'object' ? n : undefined);
const asArr = (n: JNode | undefined) => (n?.kind === 'array' ? n : undefined);

/** Removes one of our hooks; a group, event list or hooks object that would be left empty goes too. */
function removeOur(text: string, tree: JObject, o: OurHook): string {
  const hooksProp = getProp(tree, 'hooks')!;
  const hooks = hooksProp.value as JObject;
  const evProp = getProp(hooks, o.event)!;
  const groups = evProp.value as JArray;
  const group = asObj(groups.items[o.group])!;
  const inner = asArr(getProp(group, 'hooks')?.value)!;
  if (inner.items.length > 1) return removeChild(text, inner, o.hook);
  if (groups.items.length > 1) return removeChild(text, groups, o.group);
  if (hooks.props.length > 1) return removeChild(text, hooks, hooks.props.indexOf(evProp));
  return removeChild(text, tree, tree.props.indexOf(hooksProp));
}

function addGroup(text: string, tree: JObject, event: HookEvent, group: unknown, fmt: ReturnType<typeof detectFormat>): string {
  const hooksProp = getProp(tree, 'hooks');
  if (!hooksProp) return addProperty(text, tree, 'hooks', { [event]: [group] }, fmt);
  const hooks = hooksProp.value as JObject;
  const evProp = getProp(hooks, event);
  if (!evProp) return addProperty(text, hooks, event, [group], fmt);
  return appendItem(text, evProp.value as JArray, group, fmt);
}

/**
 * Computes the edit of one settings file. `raw` null: the file does not exist. install: our two
 * entries exist exactly once and run the scripts in `dir`; update: only entries that exist are
 * brought up to date (and duplicates removed); uninstall: our entries are removed. Everything else
 * in the file is kept byte for byte. Throws SettingsError when the file cannot be edited safely.
 */
export function editSettings(raw: string | null, op: SettingsOp, dir: string): SettingsEdit {
  if (raw === null || raw.replace(BOM, '').trim() === '') {
    if (op !== 'install') return { text: raw ?? '', changes: [] };
    const text = `${JSON.stringify({ hooks: { FileChanged: [groupEntry('FileChanged', dir)], SessionStart: [groupEntry('SessionStart', dir)] } }, null, 2)}\n`;
    return { text, changes: EVENTS.map((e) => describeAdd(e, dir)) };
  }
  const first = parseSettings(raw);
  const fmt = detectFormat(first.text);
  // Folders of our FileChanged scripts before the edit: their reminder stays ours once the hook moved.
  const known = findOurs(first.value, dir)
    .filter((o) => o.event === 'FileChanged')
    .map((o) => dirOf(o.ref.script));
  let text = first.text;
  const changes: string[] = [];
  for (const event of EVENTS) {
    for (let guard = 0; ; guard++) {
      if (guard > 200) throw new Error('internal error: the settings edit does not converge');
      const cur = parseJson(text);
      const tree = cur.tree as JObject;
      const found = findOurs(cur.value, dir, known).filter((o) => o.event === event);
      if (op === 'uninstall') {
        if (!found.length) break;
        text = removeOur(text, tree, found[0]);
        changes.push(`remove the ${event} hook: ${cmdline(found[0].value)}`);
        continue;
      }
      if (!found.length) {
        if (op === 'update') break;
        text = addGroup(text, tree, event, groupEntry(event, dir), fmt);
        changes.push(describeAdd(event, dir));
        continue;
      }
      if (found.length > 1) {
        const extra = found[found.length - 1];
        text = removeOur(text, tree, extra);
        changes.push(`remove a duplicate ${event} hook: ${cmdline(extra.value)}`);
        continue;
      }
      const want = hookEntry(event, dir, keepCommand(found[0].ref.command));
      if (deepEqual(found[0].value, want)) break;
      const groups = asArr(getProp(asObj(getProp(tree, 'hooks')?.value), event)?.value)!;
      const node = asArr(getProp(asObj(groups.items[found[0].group]), 'hooks')?.value)!.items[found[0].hook];
      text = replaceNode(text, node, want, fmt);
      const before = cmdline(found[0].value);
      const after = cmdline(want);
      changes.push(before === after ? `update the ${event} hook's settings: ${after}` : `update the ${event} hook: ${before} → ${after}`);
    }
  }
  if (!changes.length) return { text: raw, changes };
  // Never write a file whose other content changed (a bug guard: the edits above only touch ours).
  if (!deepEqual(foreignPart(first.value, dir, known), foreignPart(JSON.parse(text), dir, known))) throw new Error('internal error: the edit would change other settings');
  return { text: (first.bom ? BOM : '') + text, changes };
}

const describeAdd = (event: HookEvent, dir: string) =>
  event === 'FileChanged'
    ? `add a FileChanged hook for ${REQUESTS_FILE}: ${cmdline(hookEntry(event, dir))}`
    : `add a SessionStart hook (${SESSION_MATCHER}, the interrupted-run reminder): ${cmdline(hookEntry(event, dir))}`;

// ------------------------------------------------------------------ files

export interface SettingsFile {
  exists: boolean;
  raw: string | null;
  /** The file to write: the target of a symlinked settings file, so the link stays. */
  real: string;
  error?: string;
}

export function readSettingsFile(file: string): SettingsFile {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return { exists: false, raw: null, real: file };
    return { exists: false, raw: null, real: file, error: `cannot be read (${errMsg(e)})` };
  }
  let real = file;
  if (st.isSymbolicLink()) {
    try {
      real = fs.realpathSync(file);
      st = fs.statSync(real);
    } catch {
      return { exists: false, raw: null, real: file, error: 'is a symbolic link to a missing file' };
    }
  }
  if (!st.isFile()) return { exists: false, raw: null, real, error: 'is not a regular file' };
  if (st.size > MAX_SETTINGS) return { exists: false, raw: null, real, error: 'is too large' };
  try {
    return { exists: true, raw: fs.readFileSync(real, 'utf8'), real };
  } catch (e) {
    return { exists: false, raw: null, real, error: `cannot be read (${errMsg(e)})` };
  }
}

/**
 * The file a settings location really writes, and why it may not be written. A project's settings
 * file must resolve to a file inside that project, whether the file itself or its folder (a
 * symlinked .claude) is the link: a repository must not be able to point "this project" at another
 * file (user settings, another tool's config). `real` is set when the path goes through a symlink
 * (inside the project, for project settings), so the confirmation can name the file that changes.
 */
export function settingsTarget(loc: SettingsLocation, f: SettingsFile = readSettingsFile(loc.file)): { real?: string; problem: string } {
  if (!loc.root) return { real: f.real !== loc.file ? f.real : undefined, problem: '' };
  let root: string;
  try {
    root = fs.realpathSync(loc.root);
  } catch {
    return { problem: 'its project folder cannot be resolved' };
  }
  // Where the file would be if nothing under the project folder were a link.
  const plain = path.join(root, path.relative(loc.root, loc.file));
  let real = f.real;
  if (real === loc.file) {
    const folder = path.dirname(loc.file);
    try {
      real = path.join(fs.realpathSync(folder), path.basename(loc.file));
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') return { problem: `is in a folder that cannot be resolved (${errMsg(e)})` };
      let link = false;
      try {
        link = fs.lstatSync(folder).isSymbolicLink();
      } catch {
        /* missing: it is created inside the project */
      }
      if (link) return { problem: 'is in a folder that is a symbolic link to a missing folder' };
      real = plain;
    }
  }
  if (!isInside(root, real)) return { problem: `${f.real !== loc.file ? 'is a symbolic link' : 'is in a folder that is a symbolic link'} to ${tilde(real)}, outside the project` };
  return { real: real !== plain ? real : undefined, problem: '' };
}

/** Why a settings location may not be written (see settingsTarget), or ''. */
export function linkProblem(loc: SettingsLocation, f: SettingsFile = readSettingsFile(loc.file)): string {
  return settingsTarget(loc, f).problem;
}

/** The `real` of a planned file: the file that is written when the path goes through a symlink. */
function realOf(loc: SettingsLocation, f: SettingsFile): { real?: string } {
  const r = settingsTarget(loc, f).real;
  return r ? { real: r } : {};
}

const C = fs.constants;
class Changed extends Error {}

/** Writes through a temp file in the same folder and a rename. `check` runs just before the rename. */
export function writeAtomic(file: string, data: string | Buffer, mode?: number, check?: () => void) {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  const fd = fs.openSync(tmp, C.O_WRONLY | C.O_CREAT | C.O_EXCL | (C.O_NOFOLLOW ?? 0), mode ?? 0o644);
  try {
    try {
      if (mode !== undefined) fs.fchmodSync(fd, mode);
      if (typeof data === 'string') fs.writeSync(fd, data);
      else fs.writeSync(fd, data);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    check?.();
    fs.renameSync(tmp, file);
  } catch (e) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* already gone */
    }
    throw e;
  }
}

/** <configDir>/workflow-lens, created (0700) if needed and checked to be private. */
function ensureLens(configDir: string): string {
  let st: fs.Stats | undefined;
  try {
    st = fs.statSync(configDir);
  } catch {
    /* below */
  }
  if (!st?.isDirectory()) throw new SettingsError(`the Claude config folder ${tilde(configDir)} does not exist`);
  const dir = safeDir(configDir, ['workflow-lens'], true);
  checkPrivateDir(dir);
  return dir;
}

/** Saves the previous content of a settings file; keeps the latest KEEP_BACKUPS per file. */
export function writeBackup(configDir: string, file: string, raw: string): string {
  const dir = safeDir(ensureLens(configDir), ['backups'], true);
  const prefix = `${path.basename(file)}.${sha256(path.resolve(file)).slice(0, 8)}.`;
  const name = `${prefix}${new Date().toISOString().replace(/[:.]/g, '-')}.bak`;
  const out = path.join(dir, name);
  writeAtomic(out, raw, 0o600);
  try {
    const old = fs.readdirSync(dir).filter((n) => n.startsWith(prefix) && n.endsWith('.bak')).sort();
    for (const n of old.slice(0, Math.max(0, old.length - KEEP_BACKUPS))) fs.unlinkSync(path.join(dir, n));
  } catch {
    /* pruning is best effort */
  }
  return out;
}

export interface AppliedFile {
  file: string;
  changes: string[];
  created: boolean;
  backup?: string;
}

/**
 * Applies `op` to a settings file: re-reads it, computes the edit, backs the old content up and
 * replaces it atomically. When the file changes between the read and the rename (Claude Code
 * saving a setting), the edit is computed again on the new content. undefined: nothing to change.
 */
export function applySettings(file: string, op: SettingsOp, configDir: string, dir: string, beforeRename?: () => void): AppliedFile | undefined {
  for (let attempt = 0; attempt < 3; attempt++) {
    const f = readSettingsFile(file);
    if (f.error) throw new SettingsError(`${tilde(file)} ${f.error}`);
    let edit: SettingsEdit;
    try {
      edit = editSettings(f.raw, op, dir);
    } catch (e) {
      if (e instanceof SettingsError) throw new SettingsError(`${tilde(file)} cannot be changed: ${e.message}`);
      throw e;
    }
    if (!edit.changes.length) return undefined;
    let backup: string | undefined;
    let mode: number | undefined;
    if (f.exists) {
      backup = writeBackup(configDir, file, f.raw!);
      mode = fs.statSync(f.real).mode & 0o777;
    } else {
      try {
        fs.mkdirSync(path.dirname(file));
      } catch (e) {
        if ((e as NodeJS.ErrnoException)?.code !== 'EEXIST') throw e;
      }
    }
    try {
      writeAtomic(f.real, edit.text, mode, () => {
        beforeRename?.(); // tests: another program saves the file now
        const now = readSettingsFile(file);
        if (now.exists !== f.exists || now.raw !== f.raw) throw new Changed();
      });
    } catch (e) {
      if (e instanceof Changed) continue;
      throw e;
    }
    return { file, changes: edit.changes, created: !f.exists, backup };
  }
  throw new SettingsError(`${tilde(file)} kept changing while it was being updated; try again`);
}

// ------------------------------------------------------------------ scripts and their version

export interface Stamp {
  version: string;
  protocol: number;
  /** Hash over BRIDGE_FILES (names and contents). */
  hash: string;
  files: Record<string, string>;
}
export interface Manifest extends Stamp {
  name: 'workflow-lens-bridge';
  installedAt: string;
}

const shaCache = new Map<string, { sig: string; sha: string }>();
function fileSha(file: string): string | undefined {
  let st: fs.Stats;
  try {
    st = fs.statSync(file);
  } catch {
    return undefined;
  }
  if (!st.isFile() || st.size > MAX_SCRIPT) return undefined;
  const sig = `${st.ino}:${st.size}:${st.mtimeMs}`;
  const c = shaCache.get(file);
  if (c?.sig === sig) return c.sha;
  try {
    const sha = sha256(fs.readFileSync(file));
    shaCache.set(file, { sig, sha });
    return sha;
  } catch {
    return undefined;
  }
}

const combine = (files: Record<string, string>) => sha256(BRIDGE_FILES.map((n) => `${n}:${files[n]}`).join('\n'));

/** The hashes of the bridge scripts in a folder, or the first one that is missing. */
export function dirStamp(dir: string): { hash: string; files: Record<string, string> } | { missing: string } {
  const files: Record<string, string> = {};
  for (const n of BRIDGE_FILES) {
    const s = fileSha(path.join(dir, n));
    if (!s) return { missing: n };
    files[n] = s;
  }
  return { hash: combine(files), files };
}

/** The stamp of the extension's own bridge scripts. */
export function sourceStamp(sourceDir: string, version: string): Stamp | undefined {
  const s = dirStamp(sourceDir);
  return 'missing' in s ? undefined : { version, protocol: PROTOCOL, ...s };
}

export function readManifest(dir: string): Manifest | undefined {
  try {
    const file = path.join(dir, MANIFEST);
    if (fs.statSync(file).size > 64 * 1024) return undefined;
    const m = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!isObj(m) || m.name !== 'workflow-lens-bridge' || typeof m.hash !== 'string' || typeof m.version !== 'string' || typeof m.protocol !== 'number' || !isObj(m.files)) return undefined;
    return m as unknown as Manifest;
  } catch {
    return undefined;
  }
}

export interface CopyPlan {
  from: string;
  dir: string;
  stamp: Stamp;
  files: Array<{ name: string; state: 'add' | 'update' | 'same' }>;
  /** The manifest needs writing (new, another version, or the scripts change). */
  manifest: boolean;
}

export function planCopy(sourceDir: string, configDir: string, version: string): CopyPlan {
  const s = dirStamp(sourceDir);
  if ('missing' in s) throw new SettingsError(`the extension's bridge scripts are incomplete (${s.missing} is missing in ${tilde(sourceDir)})`);
  const stamp: Stamp = { version, protocol: PROTOCOL, ...s };
  const dir = installDir(configDir);
  const files = BRIDGE_FILES.map((name) => {
    const have = fileSha(path.join(dir, name));
    return { name, state: !have ? ('add' as const) : have === stamp.files[name] ? ('same' as const) : ('update' as const) };
  });
  const m = readManifest(dir);
  return { from: sourceDir, dir, stamp, files, manifest: files.some((f) => f.state !== 'same') || !m || m.hash !== stamp.hash || m.version !== version || m.protocol !== PROTOCOL };
}

/** Copies the scripts (the imported module first, the manifest last), each atomically. */
export function applyCopy(plan: CopyPlan, configDir: string): string[] {
  const dir = safeDir(ensureLens(configDir), ['bridge'], true);
  const written: string[] = [];
  for (const f of plan.files) {
    if (f.state === 'same') continue;
    const data = fs.readFileSync(path.join(plan.from, f.name));
    if (sha256(data) !== plan.stamp.files[f.name]) throw new SettingsError(`${f.name} changed in ${tilde(plan.from)} during the install; try again`);
    writeAtomic(path.join(dir, f.name), data, 0o644);
    written.push(f.name);
  }
  if (plan.manifest) {
    const m: Manifest = { name: 'workflow-lens-bridge', ...plan.stamp, installedAt: new Date().toISOString() };
    writeAtomic(path.join(dir, MANIFEST), `${JSON.stringify(m, null, 2)}\n`, 0o644);
    written.push(MANIFEST);
  }
  return written;
}

// ------------------------------------------------------------------ install / uninstall plans

export interface HealthCtx {
  configDir: string;
  /** The extension's bridge folder (the scripts to install). */
  sourceDir: string;
  /** The extension's version. */
  version: string;
  managedFiles?: readonly string[];
}

export interface PlannedFile {
  loc: SettingsLocation;
  op: SettingsOp;
  changes: string[];
  created: boolean;
  /** The file that is written when loc.file is a symlink. */
  real?: string;
}

export interface InstallPlan {
  kind: 'install' | 'uninstall';
  dir: string;
  copy?: CopyPlan;
  createKey: boolean;
  files: PlannedFile[];
  /** Files that were left alone, and why (not valid JSON, …). */
  skipped: string[];
  /** Install: other settings files that already have our FileChanged hook. */
  alsoIn?: string[];
}

/** Whether a plan changes anything at all. */
export const planIsEmpty = (p: InstallPlan) => !p.createKey && !p.files.length && (!p.copy || (!p.copy.manifest && p.copy.files.every((f) => f.state === 'same')));

/**
 * Install (into `target`) or update (target undefined: only files that already have our FileChanged
 * hook). Entries of ours in the other settings files are updated in place. Throws SettingsError
 * when the target cannot be edited (not valid JSON, …) or nothing is installed to update.
 */
export function planInstall(ctx: HealthCtx, folders: readonly string[], target?: SettingsLocation): InstallPlan {
  const dir = installDir(ctx.configDir);
  try {
    if (!fs.statSync(ctx.configDir).isDirectory()) throw new Error();
  } catch {
    throw new SettingsError(`the Claude config folder ${tilde(ctx.configDir)} does not exist`);
  }
  let createKey: boolean;
  try {
    createKey = !readKey(ctx.configDir);
  } catch (e) {
    throw new SettingsError(`the bridge key ${tilde(keyPath(ctx.configDir))} cannot be used: ${errMsg(e)}`);
  }
  const copy = planCopy(ctx.sourceDir, ctx.configDir, ctx.version);
  const files: PlannedFile[] = [];
  const skipped: string[] = [];
  const alsoIn: string[] = [];
  let installed = false;
  const locs = allLocations(ctx.configDir, folders);
  if (target && !locs.some((l) => l.file === target.file)) locs.push(target);
  for (const loc of locs) {
    const f = readSettingsFile(loc.file);
    if (loc.file === target?.file) {
      const bad = f.error || linkProblem(loc, f);
      if (bad) throw new SettingsError(`${tilde(loc.file)} ${bad}`);
      try {
        const e = editSettings(f.raw, 'install', dir);
        if (e.changes.length) files.push({ loc, op: 'install', changes: e.changes, created: !f.exists, ...realOf(loc, f) });
      } catch (e) {
        if (e instanceof SettingsError) throw new SettingsError(`${tilde(loc.file)} cannot be changed: ${e.message}. Fix or remove it and try again.`);
        throw e;
      }
      installed = true;
      continue;
    }
    if (f.error || f.raw === null) continue;
    const link = linkProblem(loc, f);
    if (link) {
      if (f.raw.includes(REQUESTS_FILE)) skipped.push(`${tilde(loc.file)}: ${link}`);
      continue;
    }
    let value: unknown;
    try {
      value = parseSettings(f.raw).value;
    } catch (e) {
      if (f.raw.includes(REQUESTS_FILE)) skipped.push(`${tilde(loc.file)}: ${errMsg(e)}`);
      continue;
    }
    if (!findOurs(value, dir).length) continue;
    if (findOurs(value, dir).some((o) => o.event === 'FileChanged')) {
      installed = true;
      alsoIn.push(tilde(loc.file));
    }
    const e = editSettings(f.raw, 'update', dir);
    if (!e.changes.length) continue;
    if (loc.scope === 'project') {
      // Shared settings, usually committed: their entries may name a teammate's paths, and this
      // user's paths would break them for everyone else. Changed only when chosen as the target.
      skipped.push(`${tilde(loc.file)}: shared project settings (usually committed) are only changed when you choose them; ${e.changes.join('; ')}`);
      continue;
    }
    files.push({ loc, op: 'update', changes: e.changes, created: false, ...realOf(loc, f) });
  }
  if (!installed) throw new NotInstalledError('the hook bridge is not installed in user or project settings yet, so there is nothing to update');
  return { kind: 'install', dir, copy, createKey, files, skipped, ...(target ? { alsoIn } : {}) };
}

/** The shared project settings files (.claude/settings.json) of these folders that have our hooks. */
export function sharedWithOurs(configDir: string, folders: readonly string[]): SettingsLocation[] {
  const dir = installDir(configDir);
  return folders
    .map((root) => settingsLocations(configDir, root)[1])
    .filter((loc) => {
      const f = readSettingsFile(loc.file);
      if (!f.raw) return false;
      try {
        return findOurs(parseSettings(f.raw).value, dir).length > 0;
      } catch {
        return false;
      }
    });
}

/** Removes our entries from every settings file that has them. */
export function planUninstall(ctx: HealthCtx, folders: readonly string[]): InstallPlan {
  const dir = installDir(ctx.configDir);
  const files: PlannedFile[] = [];
  const skipped: string[] = [];
  for (const loc of allLocations(ctx.configDir, folders)) {
    const f = readSettingsFile(loc.file);
    if (f.error || f.raw === null) continue;
    const link = linkProblem(loc, f);
    if (link) {
      if (f.raw.includes(REQUESTS_FILE)) skipped.push(`${tilde(loc.file)}: ${link}`);
      continue;
    }
    try {
      const e = editSettings(f.raw, 'uninstall', dir);
      if (e.changes.length) files.push({ loc, op: 'uninstall', changes: e.changes, created: false, ...realOf(loc, f) });
    } catch (e) {
      if (f.raw.includes(REQUESTS_FILE)) skipped.push(`${tilde(loc.file)}: ${errMsg(e)}`);
    }
  }
  return { kind: 'uninstall', dir, createKey: false, files, skipped };
}

/** The confirmation text: exactly what will change. */
export function describePlan(plan: InstallPlan, configDir: string): string[] {
  const lines: string[] = [];
  const c = plan.copy;
  if (c) {
    const changed = c.files.filter((f) => f.state !== 'same');
    const v = `version ${c.stamp.version}, ${c.stamp.hash.slice(0, 12)}`;
    if (changed.length) {
      const add = changed.filter((f) => f.state === 'add').map((f) => f.name);
      const upd = changed.filter((f) => f.state === 'update').map((f) => f.name);
      lines.push(`Copy the bridge scripts (${v}) to ${tilde(c.dir)}:${add.length ? ` add ${add.join(', ')}` : ''}${add.length && upd.length ? ';' : ''}${upd.length ? ` replace ${upd.join(', ')}` : ''}, and write ${MANIFEST}.`);
    } else if (c.manifest) lines.push(`Update ${MANIFEST} in ${tilde(c.dir)} (${v}).`);
  }
  if (plan.createKey) lines.push(`Create the bridge key ${tilde(keyPath(configDir))} (mode 0600).`);
  for (const f of plan.files) {
    lines.push('');
    lines.push(`${tilde(f.loc.file)}${f.real ? ` (a symbolic link: ${tilde(f.real)} is changed)` : ''}${f.created ? ' (new file)' : ''}:`);
    for (const ch of f.changes) lines.push(`  • ${ch}`);
  }
  if (plan.files.some((f) => !f.created)) lines.push('', `Nothing else in these files changes. The previous versions are saved in ${tilde(backupsDir(configDir))}.`);
  if (plan.alsoIn?.length) lines.push('', `The bridge hooks are also in ${plan.alsoIn.join(', ')}. Uninstall Hook Bridge… removes them from the files you choose.`);
  if (plan.skipped.length) lines.push('', 'Left alone:', ...plan.skipped.map((s) => `  • ${s}`));
  return lines;
}

export interface ApplyResult {
  copied: string[];
  keyCreated: boolean;
  files: AppliedFile[];
}

/** Carries out a plan: key, scripts, then each settings file (recomputed on its current content). */
export function applyPlan(plan: InstallPlan, ctx: HealthCtx): ApplyResult {
  const out: ApplyResult = { copied: [], keyCreated: false, files: [] };
  if (plan.kind === 'install') {
    ensureLens(ctx.configDir);
    out.keyCreated = !readKey(ctx.configDir);
    ensureKey(ctx.configDir);
    if (plan.copy) out.copied = applyCopy(plan.copy, ctx.configDir);
  }
  for (const f of plan.files) {
    const link = linkProblem(f.loc);
    if (link) throw new SettingsError(`${tilde(f.loc.file)} ${link}`);
    const r = applySettings(f.loc.file, f.op, ctx.configDir, plan.dir);
    if (r) out.files.push(r);
  }
  return out;
}

// ------------------------------------------------------------------ health

export interface HookRef {
  event: HookEvent;
  loc: SettingsLocation;
  script: string;
  command: string;
  hook: Record<string, unknown>;
}

export interface FolderHealth {
  state: BridgeState;
  reason?: string;
  /** Requests can be sent through the hook (it may still be outdated, or the key is created on demand). */
  sendable: boolean;
  /** Where our FileChanged hook is configured (labels; the entries that can run, when any can). */
  where: string[];
  refs: HookRef[];
  /** Settings files that could not be read as JSON. */
  invalid: string[];
  /** Entries of ours that cannot run while another one of the same hook works (a stale path): harmless, but worth fixing. */
  warning?: string;
}

interface Problem {
  sev: 'broken' | 'outdated';
  reason: string;
  sendable: boolean;
  /**
   * A FileChanged copy that reads another request protocol: how to describe it when another entry
   * reads the current one (then it only ignores the requests: harmless, but worth fixing).
   */
  otherProtocol?: string;
}

interface RefCheck {
  problems: Problem[];
  /**
   * Claude Code cannot even start it: the placeholder, a relative path, a script, node or a module
   * the script imports is missing. Such an entry fails at once and claims nothing, so it does no
   * harm while another entry of the same hook works. (One whose ack.mjs is missing does run, and
   * claims requests it cannot have acknowledged: it counts.)
   */
  inert: boolean;
}

/** ~, $HOME and $CLAUDE_PROJECT_DIR in a script path or command. */
function expand(p: string, root?: string): string {
  let s = p.replace(/^~(?=$|[\\/])/, os.homedir()).replace(/\$(?:\{HOME\}|HOME(?![A-Za-z0-9_]))/g, os.homedir());
  if (root) s = s.replace(/\$(?:\{CLAUDE_PROJECT_DIR\}|CLAUDE_PROJECT_DIR(?![A-Za-z0-9_]))/g, root);
  return s;
}


function checkRef(ref: HookRef, root: string | undefined, current: Stamp | undefined): RefCheck {
  const what = `the ${ref.event} hook in ${ref.loc.label}`;
  // A broken FileChanged hook means requests cannot be delivered; a broken reminder does not.
  const sideOnly = ref.event !== 'FileChanged';
  const dead = (reason: string): RefCheck => ({ problems: [{ sev: 'broken', reason, sendable: sideOnly }], inert: true });
  const script = expand(ref.script, root);
  if (/[\\/]ABSOLUTE[\\/]PATH[\\/]TO[\\/]/.test(script)) return dead(`${what} still has the placeholder path from the setup snippet`);
  if (!path.isAbsolute(script)) return dead(`${what} runs ${ref.script}, which is not an absolute path`);
  if (!isFile(script)) return dead(`${what} runs ${tilde(script)}, which does not exist`);
  const cmd = expand(ref.command, root);
  if (path.isAbsolute(cmd) && !isFile(cmd)) return dead(`${what} runs ${tilde(cmd)}, which does not exist`);
  const out: Problem[] = [];
  if (ref.event === 'FileChanged' && ref.hook.asyncRewake !== true) out.push({ sev: 'outdated', reason: `${what} cannot wake Claude (asyncRewake is not set)`, sendable: true });
  // The files this hook uses (the acknowledgement script too), each compared with the extension's.
  const dir = path.dirname(script);
  const shas: Record<string, string> = {};
  const installed = readManifest(dir);
  for (const n of NEEDS[ref.event]) {
    const sha = fileSha(path.join(dir, n));
    // A file that an older installed version did not have yet (its manifest does not list it) is
    // not needed by that version: it is outdated, not broken.
    if (!sha && installed && !Object.hasOwn(installed.files, n)) continue;
    if (!sha) return { problems: [...out, { sev: 'broken', reason: `${tilde(path.join(dir, n))} is missing (${what} needs it)`, sendable: sideOnly }], inert: n !== 'ack.mjs' };
    shas[n] = sha;
  }
  const differs = current && NEEDS[ref.event].some((n) => shas[n] !== current.files[n]);
  if (current && differs) {
    const m = installed;
    const asInstalled = !!m && NEEDS[ref.event].every((n) => m.files[n] === shas[n]);
    const reason =
      m && asInstalled
        ? `version ${m.version} (${m.hash.slice(0, 8)}) is installed in ${tilde(dir)}; this extension has ${current.version} (${current.hash.slice(0, 8)})`
        : m
          ? `the scripts in ${tilde(dir)} were changed after they were installed`
          : `${what} runs scripts from ${tilde(dir)} that differ from this extension's (${current.version})`;
    // An installed copy that speaks another protocol cannot read the requests at all (protocol 2
    // copies ignore every protocol 3 line, so they cannot stop tasks or pass args either).
    const otherProtocol = !sideOnly && !!m && m.protocol !== PROTOCOL;
    out.push({
      sev: 'outdated',
      reason: otherProtocol ? `${reason}; it reads request protocol ${m.protocol}, this extension sends ${PROTOCOL}, so actions open the Claude chat until it is updated` : reason,
      sendable: !otherProtocol,
      ...(otherProtocol ? { otherProtocol: `${what}: ${reason}; it reads request protocol ${m.protocol} and ignores this extension's requests (another Workflow Lens entry reads protocol ${PROTOCOL} and delivers them; update or remove it)` } : {}),
    });
  }
  return { problems: out, inert: false };
}

interface ReadSettings {
  loc: SettingsLocation;
  value?: Record<string, unknown>;
  /** Not valid JSON (or not an object). */
  invalid?: string;
  mentionsUs?: boolean;
}

function readForHealth(loc: SettingsLocation): ReadSettings | undefined {
  const f = readSettingsFile(loc.file);
  if (f.raw === null) return f.error ? { loc, invalid: f.error } : undefined;
  if (!f.raw.replace(BOM, '').trim()) return { loc, value: {} };
  try {
    const v = JSON.parse(f.raw.replace(/^\uFEFF/, ''));
    return isObj(v) ? { loc, value: v } : { loc, invalid: 'it does not contain a JSON object' };
  } catch {
    return { loc, invalid: 'it is not valid JSON', mentionsUs: f.raw.includes(REQUESTS_FILE) && f.raw.includes('hook.mjs') };
  }
}

function managedBlock(files: readonly string[]): string | undefined {
  for (const file of files) {
    const f = readSettingsFile(file);
    if (!f.raw) continue;
    try {
      const v = JSON.parse(f.raw.replace(/^\uFEFF/, ''));
      if (v?.allowManagedHooksOnly === true) return `managed settings (${file}) only allow hooks from managed settings`;
      if (v?.disableAllHooks === true) return `hooks are turned off by managed settings (${file})`;
    } catch {
      /* not ours to judge */
    }
  }
  return undefined;
}

/** The health of the bridge for one workspace folder (root undefined: user settings only). */
export function folderHealth(ctx: HealthCtx, root?: string, current = sourceStamp(ctx.sourceDir, ctx.version)): FolderHealth {
  const dir = installDir(ctx.configDir);
  const read = settingsLocations(ctx.configDir, root)
    .map(readForHealth)
    .filter((r): r is ReadSettings => !!r);
  const invalid = read.filter((r) => r.invalid).map((r) => `${r.loc.label}: ${r.invalid}`);
  const refs: HookRef[] = [];
  const seen = new Set<string>();
  for (const r of read) {
    if (!r.value) continue;
    for (const o of findOurs(r.value, dir)) {
      const k = `${o.event}\0${o.ref.script}\0${o.ref.command}`;
      if (seen.has(k)) continue; // the same hook in two files: Claude Code runs it once
      seen.add(k);
      refs.push({ event: o.event, loc: r.loc, script: o.ref.script, command: o.ref.command, hook: o.value });
    }
  }
  const fc = refs.filter((r) => r.event === 'FileChanged');
  const checks = new Map(refs.map((r) => [r, checkRef(r, root, current)] as const));
  // Claude Code runs every entry: one that cannot even start is harmless while another of the same
  // hook works (a committed entry with a teammate's path next to your own). The others count.
  const runs = (r: HookRef) => !checks.get(r)!.inert;
  const counted = refs.filter((r) => runs(r) || !refs.some((o) => o.event === r.event && runs(o)));
  const stale = refs.filter((r) => !counted.includes(r));
  const where = [...new Set(fc.filter((r) => counted.includes(r)).map((r) => r.loc.label))];
  // A copy that reads another protocol ignores every request; while another counted FileChanged
  // entry reads this one (and has nothing else that stops it), that one delivers them.
  const speaksOurs = fc.some((r) => counted.includes(r) && checks.get(r)!.problems.every((p) => p.sendable && !p.otherProtocol));
  const ignored = (p: Problem) => speaksOurs && !!p.otherProtocol;
  const notes = [
    ...(stale.length ? [`${stale.flatMap((r) => checks.get(r)!.problems.map((p) => p.reason)).join('; ')} (it does nothing: another Workflow Lens entry handles it)`] : []),
    ...counted.flatMap((r) => checks.get(r)!.problems.filter(ignored).map((p) => p.otherProtocol!)),
  ];
  const warning = notes.length ? notes.join('; ') : undefined;
  const result = (state: BridgeState, reason: string | undefined, sendable: boolean): FolderHealth => ({ state, reason, sendable, where, refs, invalid, ...(warning ? { warning } : {}) });
  if (!fc.length) {
    const unreadable = read.find((r) => r.mentionsUs);
    if (unreadable) return result('broken', `${unreadable.loc.label} is not valid JSON, so Claude Code cannot load the hooks in it`, false);
    if (refs.length) return result('broken', 'the FileChanged hook is missing (only the SessionStart reminder is set up)', false);
    return result('off', undefined, false);
  }
  const problems: Problem[] = [];
  const managed = managedBlock(ctx.managedFiles ?? []);
  if (managed) problems.push({ sev: 'broken', reason: managed, sendable: false });
  // The most specific file that sets disableAllHooks decides.
  const off = [...read].reverse().find((r) => typeof r.value?.disableAllHooks === 'boolean');
  if (off?.value?.disableAllHooks === true) problems.push({ sev: 'broken', reason: `hooks are turned off (disableAllHooks in ${off.loc.label})`, sendable: false });
  for (const r of counted) problems.push(...checks.get(r)!.problems.filter((p) => !ignored(p)));
  try {
    if (!readKey(ctx.configDir)) problems.push({ sev: 'broken', reason: `the bridge key ${tilde(keyPath(ctx.configDir))} is missing`, sendable: true });
  } catch (e) {
    problems.push({ sev: 'broken', reason: `the bridge key cannot be used: ${errMsg(e)}`, sendable: false });
  }
  const state: BridgeState = problems.some((p) => p.sev === 'broken') ? 'broken' : problems.some((p) => p.sev === 'outdated') ? 'outdated' : 'installed';
  return result(state, problems.find((p) => p.sev === state)?.reason, problems.every((p) => p.sendable));
}

const RANK: Record<BridgeState, number> = { off: 0, installed: 1, outdated: 2, broken: 3 };

/** The dashboard's view of the bridge over all workspace folders (worst state first). */
export function bridgeHealth(ctx: HealthCtx, folders: readonly string[]): BridgeInfo {
  const current = sourceStamp(ctx.sourceDir, ctx.version);
  const each = (folders.length ? folders : [undefined]).map((root) => ({ root, h: folderHealth(ctx, root, current) }));
  const on = each.filter((e) => e.h.state !== 'off');
  if (!on.length) {
    const invalid = [...new Set(each.flatMap((e) => e.h.invalid))];
    return { installed: false, state: 'off', detail: `No Workflow Lens hook in user or project settings${invalid.length ? ` (${invalid.join('; ')})` : ''}` };
  }
  const worst = on.reduce((a, b) => (RANK[b.h.state] > RANK[a.h.state] ? b : a));
  const name = (root?: string) => (root ? path.basename(root) : 'user settings');
  const wheres = on.map((e) => e.h.where.join(', '));
  const detail =
    each.length === 1 || (on.length === each.length && wheres.every((w) => w === wheres[0]))
      ? wheres[0]
      : `${on.map((e, i) => `${name(e.root)}: ${wheres[i]}`).join('; ')}${on.length < each.length ? '; not in the other folders' : ''}`;
  const reason = worst.h.reason && each.length > 1 ? `${name(worst.root)}: ${worst.h.reason}` : worst.h.reason;
  const warned = on.find((e) => e.h.warning);
  const warning = warned && (each.length > 1 ? `${name(warned.root)}: ${warned.h.warning}` : warned.h.warning);
  return { installed: on.some((e) => e.h.sendable), state: worst.h.state, detail, ...(reason ? { reason } : {}), ...(warning ? { warning } : {}) };
}
