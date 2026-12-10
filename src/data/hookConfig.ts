// Configured hooks (no VS Code dependency): every hook in the settings files Claude Code reads and
// in enabled plugins, with the line it is on, and the runs transcripts recorded matched to them.
//
// Sources (verified against Claude Code 2.1.3xx and its settings schema):
//   managed   /Library/Application Support/ClaudeCode/managed-settings.json (macOS; Linux
//             /etc/claude-code, Windows C:\Program Files\ClaudeCode) and its managed-settings.d/*.json
//   user      <configDir>/settings.json
//   project   <folder>/.claude/settings.json            for each workspace folder
//   local     <folder>/.claude/settings.local.json      for each workspace folder
//   plugin    <plugin root>/hooks/hooks.json, or the "hooks" of its .claude-plugin/plugin.json
//             (a path or an inline object), for enabled plugins found on disk (see pluginRoots)
// <configDir>/settings.local.json is not a user settings file: Claude Code reads it only as the
// local settings of a project opened at the home folder, which the "local" source covers then.
// A hook entry: {"hooks": {"<Event>": [{"matcher": "…", "hooks": [{"type": "command", "command",
// "args"?, "timeout"?, "async"?, "asyncRewake"?, "once"?, "if"?, …} | {"type": "http", "url",
// "headers"?} | {"type": "prompt"|"agent", "prompt"} | {"type": "mcp_tool", "server", "tool"}]}]}}
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ConfiguredHook, HookRun, HookRunStats, HookSource, HookSourceFile, HooksView, UnmatchedHookRuns } from '../shared/health';
import { localSettingsPath, projectSettingsPath, userSettingsPath } from '../../bridge/claude-layout.mjs';
import { getProp, lineCol, parseJson, type JNode } from '../host/jsonEdit';
import { displayPathOf, inside, pluginRoots, readJsonFile, type DefinitionScope } from './definitions';
import type { HookRunEvent } from './healthScan';
import { exampleId, shellWords, shortHash } from './problems';
import { redactArgs, redactText, redactUrl } from './redact';

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const MAX_SETTINGS = 4 * 1024 * 1024;
const MAX_HOOKS = 2000;
const MAX_RECENT = 10;
const MAX_UNMATCHED = 100;

export interface HookScope extends DefinitionScope {
  /** Every workspace folder (project and local settings of each). */
  folders: readonly string[];
  /** Managed settings files (see managedSettingsFiles in bridgeInstall.ts). */
  managedFiles: readonly string[];
}

/** Managed settings: each file, then its managed-settings.d/*.json drop-ins (sorted). */
export function managedHookFiles(files: readonly string[]): string[] {
  const out: string[] = [];
  for (const f of files) {
    out.push(f);
    const dir = path.join(path.dirname(f), 'managed-settings.d');
    let names: string[] = [];
    try {
      names = fs.readdirSync(dir).filter((n) => n.endsWith('.json') && !n.startsWith('.')).sort();
    } catch {
      names = [];
    }
    for (const n of names.slice(0, 50)) out.push(path.join(dir, n));
  }
  return out;
}

interface ReadFile {
  exists: boolean;
  text?: string;
  error?: string;
}

function readText(file: string): ReadFile {
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) return { exists: false, error: 'not a regular file' };
    if (st.size > MAX_SETTINGS) return { exists: true, error: 'too large to read' };
    return { exists: true, text: fs.readFileSync(file, 'utf8') };
  } catch (e) {
    return (e as NodeJS.ErrnoException)?.code === 'ENOENT' ? { exists: false } : { exists: false, error: `cannot be read (${(e as Error).message})` };
  }
}

const lineOf = (text: string, offset: number) => Number(/^line (\d+)/.exec(lineCol(text, offset))?.[1] ?? 0) || undefined;
const isObj = (x: unknown): x is Record<string, Json> => !!x && typeof x === 'object' && !Array.isArray(x);
const strOf = (x: unknown, n = 4000) => (typeof x === 'string' ? x.slice(0, n) : undefined);
const boolOf = (x: unknown) => (typeof x === 'boolean' ? x : undefined);
const numOf = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? x : undefined);

/** A parsed settings-like file: the value, and (strict JSON only) the tree for line numbers. */
export function parseSettingsText(text: string): { value?: Json; tree?: JNode; text: string; error?: string } {
  try {
    const p = parseJson(text);
    return { value: p.value, tree: p.tree, text: p.text };
  } catch (e) {
    return { text, error: `not valid JSON: ${(e as Error).message}` };
  }
}

/**
 * The hooks of a settings value (`{hooks: {...}}`); `tree` gives line numbers. Entries of an
 * unexpected shape are skipped.
 */
export function hooksOf(value: Json, tree: JNode | undefined, text: string, src: { source: HookSource; file: string; display: string; plugin?: string }): ConfiguredHook[] {
  const out: ConfiguredHook[] = [];
  const hooks = isObj(value) ? value.hooks : undefined;
  if (!isObj(hooks)) return out;
  const hooksNode = getProp(tree, 'hooks')?.value;
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups) || !/^[A-Za-z]{1,60}$/.test(event)) continue;
    const groupsNode = getProp(hooksNode, event)?.value;
    groups.slice(0, 200).forEach((g: Json, gi: number) => {
      if (!isObj(g) || !Array.isArray(g.hooks)) return;
      const gNode = groupsNode?.kind === 'array' ? groupsNode.items[gi] : undefined;
      const innerNode = getProp(gNode, 'hooks')?.value;
      g.hooks.slice(0, 100).forEach((h: Json, hi: number) => {
        if (!isObj(h) || out.length >= MAX_HOOKS) return;
        const node = innerNode?.kind === 'array' ? innerNode.items[hi] : undefined;
        out.push(hookView(h, { ...src, event, matcher: strOf(g.matcher, 500), line: node ? lineOf(text, node.start) : undefined, key: `${gi}.${hi}` }));
      });
    });
  }
  return out;
}

function hookView(h: Record<string, Json>, c: { source: HookSource; file: string; display: string; plugin?: string; event: string; matcher?: string; line?: number; key: string }): ConfiguredHook {
  const type = strOf(h.type, 40) ?? (h.command !== undefined ? 'command' : '?');
  const headers = isObj(h.headers) ? Object.keys(h.headers).slice(0, 50) : undefined;
  return {
    id: `h${shortHash(`${c.file}\u0000${c.event}\u0000${c.key}`)}`,
    event: c.event,
    matcher: c.matcher || undefined,
    type,
    command: typeof h.command === 'string' ? redactText(h.command.slice(0, 4000)) : undefined,
    args: Array.isArray(h.args) ? redactArgs(h.args, typeof h.command === 'string' ? h.command : undefined) : undefined,
    url: typeof h.url === 'string' ? redactUrl(h.url) : undefined,
    headerNames: headers?.length ? headers : undefined,
    prompt: typeof h.prompt === 'string' ? redactText(h.prompt.slice(0, 600)) : undefined,
    server: strOf(h.server, 200),
    tool: strOf(h.tool, 200),
    timeout: numOf(h.timeout),
    async: boolOf(h.async),
    asyncRewake: boolOf(h.asyncRewake),
    once: boolOf(h.once),
    if: strOf(h.if, 500),
    source: c.source,
    plugin: c.plugin,
    file: c.file,
    display: c.display,
    line: c.line,
  };
}

/** The raw command a configured hook runs, as transcripts record it (unredacted, for matching). */
export interface RawHookCommand {
  id: string;
  event: string;
  command?: string;
  args?: string[];
  /** The script file it runs, when one was found (see hookScript). */
  script?: string;
}

const MAX_SCRIPT = 4 * 1024 * 1024;

/**
 * The script a hook command runs: the first word (exec form: the command or an argument) that is
 * an absolute path, after expanding ~, $HOME, $CLAUDE_PROJECT_DIR and (plugins) $CLAUDE_PLUGIN_ROOT,
 * to a regular file of a readable size. Nothing else is resolved (no PATH lookup, no shell).
 */
export function hookScript(command: string | undefined, args: readonly string[] | undefined, env: { home: string; projectDir?: string; pluginRoot?: string }): string | undefined {
  if (!command) return undefined;
  const words = args ? [command, ...args] : (shellWords(command.slice(0, 2000)) ?? []);
  for (const w of words.slice(0, 20)) {
    if (/^(?:if|then|else|fi|exec|&&|\|\||;)$/.test(w)) continue;
    let p = w.replace(/^~(?=\/)/, env.home).replace(/^\$\{?HOME\}?(?=\/)/, env.home);
    if (env.projectDir) p = p.replace(/^\$\{?CLAUDE_PROJECT_DIR\}?(?=\/)/, env.projectDir);
    if (env.pluginRoot) p = p.replace(/^\$\{?CLAUDE_PLUGIN_ROOT\}?(?=\/)/, env.pluginRoot);
    if (!path.isAbsolute(p) || p.includes('$') || p.includes('\0')) continue;
    if (isScript(p)) return path.normalize(p);
  }
  return undefined;
}

const SCRIPT_EXT = /\.(?:sh|bash|zsh|fish|py|js|mjs|cjs|ts|mts|rb|pl|php|lua|ps1|cmd|bat)$/i;

/** A regular text script: a known extension, or a `#!` first line (not a binary such as `node`). */
function isScript(p: string): boolean {
  let fd: number | undefined;
  try {
    const st = fs.statSync(p);
    if (!st.isFile() || st.size > MAX_SCRIPT) return false;
    if (SCRIPT_EXT.test(p)) return true;
    fd = fs.openSync(p, 'r');
    const b = Buffer.alloc(2);
    return fs.readSync(fd, b, 0, 2, 0) === 2 && b.toString('latin1') === '#!';
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export interface HookConfig {
  view: Omit<HooksView, 'unmatched'>;
  /** Unredacted commands, for matching runs (never sent to the webview). */
  raw: RawHookCommand[];
}

/** Reads every hook source (cheap: a few small files). */
export function readHookConfig(scope: HookScope): HookConfig {
  const display = displayPathOf(scope);
  const sources: HookSourceFile[] = [];
  const hooks: ConfiguredHook[] = [];
  const raw: RawHookCommand[] = [];
  let disabledBy: string | undefined;
  let managedOnly = false;
  const home = scope.home ?? os.homedir();
  const add = (
    file: string,
    source: HookSource,
    label: string,
    plugin?: string,
    pick?: (v: Json, tree: JNode | undefined) => { value: Json; tree: JNode | undefined },
    env: { projectDir?: string; pluginRoot?: string } = { projectDir: scope.folders[0] },
  ) => {
    const r = readText(file);
    const entry: HookSourceFile = { source, label, file, display: display(file), exists: r.exists, error: r.error, hooks: 0 };
    sources.push(entry);
    if (r.text === undefined) return;
    const p = parseSettingsText(r.text);
    let value = p.value;
    let tree = p.tree;
    if (p.error) {
      // Not strict JSON: Claude Code would not read it either; say so and show nothing from it.
      entry.error = p.error;
      return;
    }
    if (pick) ({ value, tree } = pick(value, tree));
    if (isObj(value) && value.disableAllHooks === true && source !== 'plugin') disabledBy ??= entry.display;
    if (source === 'managed' && isObj(value) && value.allowManagedHooksOnly === true) managedOnly = true;
    const list = hooksOf(value, tree, p.text, { source, file, display: entry.display, plugin });
    entry.hooks = list.length;
    hooks.push(...list);
    const scripts = new Map<string, string>();
    for (const h of rawCommands(value, file)) {
      h.script = hookScript(h.command, h.args, { home, ...env });
      if (h.script) scripts.set(h.id, h.script);
      raw.push(h);
    }
    for (const v of list) {
      const s = scripts.get(v.id);
      if (s) v.script = display(s);
    }
  };
  for (const f of managedHookFiles(scope.managedFiles)) add(f, 'managed', 'Managed settings');
  add(userSettingsPath(scope.configDir), 'user', 'User settings');
  const seen = new Set<string>();
  for (const folder of scope.folders) {
    for (const [file, source, label] of [
      [projectSettingsPath(folder), 'project', '.claude/settings.json'],
      [localSettingsPath(folder), 'local', '.claude/settings.local.json'],
    ] as const) {
      if (seen.has(file)) continue;
      seen.add(file);
      add(file, source, scope.folders.length > 1 ? `${path.basename(folder)}: ${label}` : label, undefined, undefined, { projectDir: folder });
    }
  }
  const roots = new Set<string>();
  for (const { plugin, root } of pluginRoots({ ...scope, workspaceRoot: scope.workspaceRoot ?? scope.folders[0] })) {
    if (roots.has(root)) continue;
    roots.add(root);
    const hooksFile = path.join(root, 'hooks', 'hooks.json');
    const manifestFile = path.join(root, '.claude-plugin', 'plugin.json');
    const manifest = readJsonFile(manifestFile, 1024 * 1024);
    const ref = manifest?.hooks;
    if (isObj(ref)) {
      // Inline hooks in the manifest: {"hooks": {"hooks": {...}}} or {"hooks": {"<Event>": [...]}}.
      add(
        manifestFile,
        'plugin',
        `Plugin ${plugin}`,
        plugin,
        (v, tree) => {
          const hv = getProp(tree, 'hooks')?.value;
          return isObj(v?.hooks?.hooks) ? { value: v.hooks, tree: hv } : { value: v, tree };
        },
        { projectDir: scope.folders[0], pluginRoot: root },
      );
    } else {
      const files = new Set<string>();
      if (fs.existsSync(hooksFile)) files.add(hooksFile);
      for (const rel of typeof ref === 'string' ? [ref] : Array.isArray(ref) ? ref.filter((x: unknown) => typeof x === 'string').slice(0, 10) : []) {
        const p = path.resolve(root, rel);
        if (inside(root, p)) files.add(p);
      }
      for (const f of files) add(f, 'plugin', `Plugin ${plugin}`, plugin, undefined, { projectDir: scope.folders[0], pluginRoot: root });
    }
  }
  return { view: { hooks, sources, disabledBy, managedOnly: managedOnly || undefined }, raw };
}

/** The unredacted command of every hook in a settings value, with the same ids as hooksOf. */
function rawCommands(value: Json, file: string): RawHookCommand[] {
  const out: RawHookCommand[] = [];
  const hooks = isObj(value) ? value.hooks : undefined;
  if (!isObj(hooks)) return out;
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups) || !/^[A-Za-z]{1,60}$/.test(event)) continue;
    groups.slice(0, 200).forEach((g: Json, gi: number) => {
      if (!isObj(g) || !Array.isArray(g.hooks)) return;
      g.hooks.slice(0, 100).forEach((h: Json, hi: number) => {
        if (!isObj(h)) return;
        out.push({
          id: `h${shortHash(`${file}\u0000${event}\u0000${gi}.${hi}`)}`,
          event,
          command: typeof h.command === 'string' ? h.command : undefined,
          args: Array.isArray(h.args) ? h.args.filter((a: unknown): a is string => typeof a === 'string') : undefined,
        });
      });
    });
  }
  return out;
}

// ---------------------------------------------------------------- runs

const sameEvent = (configured: string, recorded: string) => configured === recorded || (configured === 'SubagentStop' && recorded === 'Stop') || (configured === 'Stop' && recorded === 'SubagentStop');

/** The configured hook a recorded run belongs to: same event, and the same command (exec form: command and args). */
export function matchRun(run: Pick<HookRunEvent, 'event' | 'command'>, raw: readonly RawHookCommand[]): string | undefined {
  const cmd = run.command?.trim();
  if (!cmd) return undefined;
  const candidates = raw.filter((h) => sameEvent(h.event, run.event) && h.command !== undefined);
  const exact = candidates.find((h) => h.command!.trim() === cmd || (h.args?.length && [h.command, ...h.args].join(' ') === cmd));
  if (exact) return exact.id;
  // Exec form recorded with quoted arguments, or a long command recorded clipped.
  const loose = candidates.filter((h) => (h.args?.length && cmd.startsWith(h.command!.trim()) && h.args.every((a) => cmd.includes(a))) || (cmd.length >= 200 && h.command!.startsWith(cmd.slice(0, 200))));
  return loose.length === 1 ? loose[0].id : undefined;
}

function emptyStats(): HookRunStats & { durations: number[] } {
  return { count: 0, failures: 0, recent: [], durations: [] };
}

function addRun(s: HookRunStats & { durations: number[] }, r: HookRunEvent) {
  s.count++;
  if (r.status !== 'ok') s.failures++;
  if (r.at !== undefined && (s.lastAt === undefined || r.at > s.lastAt)) s.lastAt = r.at;
  if (r.durationMs !== undefined) s.durations.push(r.durationMs);
  const run: HookRun = { at: r.at, status: r.status, exitCode: r.exitCode, durationMs: r.durationMs, output: r.output, hookName: r.hookName, sessionId: r.sessionId, project: r.project, exampleId: r.id ?? exampleId(r.file, r.line) };
  s.recent.push(run);
  if (s.recent.length > MAX_RECENT * 4) {
    s.recent.sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
    s.recent.length = MAX_RECENT;
  }
}

function finish(s: HookRunStats & { durations: number[] }): HookRunStats {
  s.recent.sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
  const d = s.durations;
  return {
    count: s.count,
    failures: s.failures,
    lastAt: s.lastAt,
    avgMs: d.length ? Math.round(d.reduce((a, b) => a + b, 0) / d.length) : undefined,
    maxMs: d.length ? Math.max(...d) : undefined,
    recent: s.recent.slice(0, MAX_RECENT),
  };
}

/** Attaches run statistics to the configured hooks; runs that match none are grouped by event and command. */
export function attachRuns(config: HookConfig, runs: Iterable<HookRunEvent>, since: number): { hooks: ConfiguredHook[]; unmatched: UnmatchedHookRuns[]; members: Map<string, HookRunEvent[]> } {
  const byHook = new Map<string, HookRunStats & { durations: number[] }>();
  // Keyed by event and command; the id the view gets is hashed once per group.
  const other = new Map<string, { key: string; event: string; command: string; stats: HookRunStats & { durations: number[] } }>();
  const members = new Map<string, HookRunEvent[]>();
  const cache = new Map<string, string | undefined>();
  for (const r of runs) {
    if (r.at !== undefined && r.at < since) continue;
    const ck = `${r.event}\u0000${r.command ?? ''}`;
    let id = cache.get(ck);
    if (!cache.has(ck)) {
      id = matchRun(r, config.raw);
      cache.set(ck, id);
    }
    if (id) {
      let s = byHook.get(id);
      if (!s) byHook.set(id, (s = emptyStats()));
      addRun(s, r);
      continue;
    }
    let o = other.get(ck);
    if (!o) other.set(ck, (o = { key: `u${shortHash(ck)}`, event: r.event, command: r.command ? redactText(r.command.slice(0, 2000)) : '', stats: emptyStats() }));
    addRun(o.stats, r);
    const m = members.get(o.key) ?? [];
    if (m.length < 50) m.push(r);
    members.set(o.key, m);
  }
  const hooks = config.view.hooks.map((h) => {
    const s = byHook.get(h.id);
    return s ? { ...h, runs: finish(s) } : h;
  });
  const unmatched = [...other.values()]
    .map((o) => ({ key: o.key, event: o.event, command: o.command, stats: finish(o.stats) }))
    .sort((a, b) => (b.stats.lastAt ?? 0) - (a.stats.lastAt ?? 0))
    .slice(0, MAX_UNMATCHED);
  return { hooks, unmatched, members };
}
