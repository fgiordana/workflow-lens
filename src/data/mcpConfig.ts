// MCP servers (no VS Code dependency): every configured server, redacted, and its health from what
// transcripts recorded.
//
// Configuration (verified on this machine and against Claude Code 2.1.3xx):
//   user     ~/.claude.json "mcpServers"                         ($CLAUDE_CONFIG_DIR/.claude.json when set)
//   local    ~/.claude.json "projects"["<abs path>"]."mcpServers"  (one project only)
//   project  <folder>/.mcp.json "mcpServers"                      (shared through the repository)
//   plugin   <plugin root>/.mcp.json, or the "mcpServers" of its plugin.json (an object or a path),
//            named plugin:<plugin>:<server>
//   managed  managed-mcp.json next to the managed settings
// A server: {type?: "stdio"|"http"|"sse"|"ws", command?, args?, env?, url?, headers?}. ~/.claude.json
// is large and holds private data: only the mcpServers objects are kept from it, and of those only
// the name, type, command, args (redacted), URL (redacted) and the names of env variables and
// headers (never their values).
//
// Health (transcripts): attachment deferred_tools_delta {addedNames, removedNames (tool names,
// mcp__<server>__<tool>), pendingMcpServers, needsAuthMcpServers, failedMcpServers:[{name,
// errorCode, error}]}, attachment mcp_instructions_delta {addedNames (servers)}, tool calls named
// mcp__<server>__<tool>, and <configDir>/mcp-needs-auth-cache.json {"<server>": {timestamp}}.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { McpScope, McpScopeRef, McpServerView, McpSourceFile, McpStatus, McpView } from '../shared/health';
import { mcpToolPrefixName, splitMcpTool } from '../shared/health';
import { getProp, lineCol, parseJson, type JNode } from '../host/jsonEdit';
import { displayPathOf, inside, pluginRoots, readJsonFile, type DefinitionScope } from './definitions';
import type { McpCall, McpRecord } from './healthScan';
import type { ProblemEvent } from './problems';
import { shortHash } from './problems';
import { redactArgs, redactText, redactUrl } from './redact';

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const MAX_CLAUDE_JSON = 64 * 1024 * 1024;
const MAX_SERVERS = 500;
const MAX_PROJECTS = 10;

export interface McpScopeInput extends DefinitionScope {
  folders: readonly string[];
  /** managed-mcp.json candidates (next to the managed settings files). */
  managedFiles: readonly string[];
  /** ~/.claude.json (see claudeJsonPath). */
  claudeJson: string;
}

/** Claude Code's global config file: $CLAUDE_CONFIG_DIR/.claude.json when the config folder is not ~/.claude, else ~/.claude.json. */
export function claudeJsonPath(configDir: string, home = os.homedir()): string {
  return path.resolve(configDir) === path.join(home, '.claude') ? path.join(home, '.claude.json') : path.join(configDir, '.claude.json');
}

/** managed-mcp.json next to each managed settings file. */
export const managedMcpFiles = (managedSettings: readonly string[]) => managedSettings.map((f) => path.join(path.dirname(f), 'managed-mcp.json'));

/** One configured server, reduced to what may be shown. */
export interface ServerEntry {
  name: string;
  type: string;
  target?: string;
  envNames?: string[];
  headerNames?: string[];
  ref: McpScopeRef;
}

const isObj = (x: unknown): x is Record<string, Json> => !!x && typeof x === 'object' && !Array.isArray(x);
const lineOf = (text: string, offset: number) => Number(/^line (\d+)/.exec(lineCol(text, offset))?.[1] ?? 0) || undefined;

/** The shown form of a server: its type, and its command line or URL with secrets removed. */
export function describeServer(cfg: Json): { type: string; target?: string; envNames?: string[]; headerNames?: string[] } {
  if (!isObj(cfg)) return { type: '?' };
  const url = typeof cfg.url === 'string' ? cfg.url : undefined;
  const type = typeof cfg.type === 'string' ? cfg.type.slice(0, 20) : url ? 'http' : 'stdio';
  let target: string | undefined;
  if (url) target = redactUrl(url.slice(0, 2000));
  else if (typeof cfg.command === 'string') {
    const args = Array.isArray(cfg.args) ? redactArgs(cfg.args, cfg.command) : [];
    target = [redactText(cfg.command.slice(0, 1000)), ...args.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a))].join(' ').slice(0, 2000);
  }
  const envNames = isObj(cfg.env) ? Object.keys(cfg.env).slice(0, 50) : undefined;
  const headerNames = isObj(cfg.headers) ? Object.keys(cfg.headers).slice(0, 50) : undefined;
  return { type, target, envNames: envNames?.length ? envNames : undefined, headerNames: headerNames?.length ? headerNames : undefined };
}

/** The servers of an `mcpServers` object (node: for line numbers). */
function serversOf(obj: Json, node: JNode | undefined, text: string | undefined, ref: Omit<McpScopeRef, 'line'>, prefix = ''): ServerEntry[] {
  if (!isObj(obj)) return [];
  const out: ServerEntry[] = [];
  for (const [name, cfg] of Object.entries(obj).slice(0, MAX_SERVERS)) {
    if (!name || name.length > 200) continue;
    const p = getProp(node, name);
    out.push({ name: `${prefix}${name}`, ...describeServer(cfg), ref: { ...ref, line: p && text ? lineOf(text, p.start) : undefined } });
  }
  return out;
}

interface Parsed {
  value?: Json;
  tree?: JNode;
  text?: string;
  exists: boolean;
  error?: string;
}

function readParsed(file: string, max = 4 * 1024 * 1024): Parsed {
  let raw: string;
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) return { exists: false, error: 'not a regular file' };
    if (st.size > max) return { exists: true, error: 'too large to read' };
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    return (e as NodeJS.ErrnoException)?.code === 'ENOENT' ? { exists: false } : { exists: false, error: 'cannot be read' };
  }
  try {
    const p = parseJson(raw);
    return { value: p.value, tree: p.tree, text: p.text, exists: true };
  } catch {
    try {
      return { value: JSON.parse(raw), exists: true };
    } catch (e) {
      return { exists: true, error: `not valid JSON (${(e as Error).message.slice(0, 120)})` };
    }
  }
}

/**
 * ~/.claude.json reduced to its MCP servers: the user ones and, per project path, the local ones.
 * Nothing else from the file is kept.
 */
export function claudeJsonServers(file: string, display: (p: string) => string): { user: ServerEntry[]; local: ServerEntry[]; source: McpSourceFile } {
  const p = readParsed(file, MAX_CLAUDE_JSON);
  const source: McpSourceFile = { label: '~/.claude.json', file, display: display(file), exists: p.exists, error: p.error, servers: 0 };
  if (!isObj(p.value)) return { user: [], local: [], source };
  const user = serversOf(p.value.mcpServers, getProp(p.tree, 'mcpServers')?.value, p.text, { scope: 'user', file, display: source.display });
  const local: ServerEntry[] = [];
  const projects = p.value.projects;
  const projectsNode = getProp(p.tree, 'projects')?.value;
  if (isObj(projects)) {
    for (const [proj, v] of Object.entries(projects).slice(0, 5000)) {
      if (!isObj(v) || !isObj(v.mcpServers)) continue;
      local.push(...serversOf(v.mcpServers, getProp(getProp(projectsNode, proj)?.value, 'mcpServers')?.value, p.text, { scope: 'local', file, display: source.display, project: proj }));
    }
  }
  source.servers = user.length + local.length;
  return { user, local, source };
}

/** Every configured server, by source. Repeated names stay separate entries (merged by name later). */
export function readMcpConfig(scope: McpScopeInput, cached?: { claudeJson?: { key: string; value: ReturnType<typeof claudeJsonServers> } }): { entries: ServerEntry[]; sources: McpSourceFile[]; claudeJsonKey: string; claudeJson: ReturnType<typeof claudeJsonServers> } {
  const display = displayPathOf(scope);
  const entries: ServerEntry[] = [];
  const sources: McpSourceFile[] = [];
  const plain = (file: string, label: string, scopeName: McpScope, extra: Partial<McpScopeRef> = {}, prefix = '') => {
    const p = readParsed(file);
    const src: McpSourceFile = { label, file, display: display(file), exists: p.exists, error: p.error, servers: 0 };
    sources.push(src);
    if (!isObj(p.value)) return;
    const list = serversOf(p.value.mcpServers, getProp(p.tree, 'mcpServers')?.value, p.text, { scope: scopeName, file, display: src.display, ...extra }, prefix);
    src.servers = list.length;
    entries.push(...list);
  };
  for (const f of scope.managedFiles) plain(f, 'Managed MCP', 'managed');
  // ~/.claude.json: re-read only when it changed (it is large).
  let key = '';
  try {
    const st = fs.statSync(scope.claudeJson);
    key = `${st.size}:${st.mtimeMs}:${st.ino}`;
  } catch {
    key = 'missing';
  }
  const cj = cached?.claudeJson && cached.claudeJson.key === key ? cached.claudeJson.value : claudeJsonServers(scope.claudeJson, display);
  sources.push(cj.source);
  entries.push(...cj.user, ...cj.local);
  for (const folder of scope.folders) plain(path.join(folder, '.mcp.json'), scope.folders.length > 1 ? `${path.basename(folder)}: .mcp.json` : '.mcp.json', 'project', { project: folder });
  const roots = new Set<string>();
  for (const { plugin, root } of pluginRoots({ ...scope, workspaceRoot: scope.workspaceRoot ?? scope.folders[0] })) {
    if (roots.has(root)) continue;
    roots.add(root);
    const manifestFile = path.join(root, '.claude-plugin', 'plugin.json');
    const manifest = readJsonFile(manifestFile, 1024 * 1024);
    const ref = manifest?.mcpServers;
    const prefix = `plugin:${plugin}:`;
    if (isObj(ref)) plain(manifestFile, `Plugin ${plugin}`, 'plugin', { plugin }, prefix);
    else {
      const files = new Set<string>();
      if (fs.existsSync(path.join(root, '.mcp.json'))) files.add(path.join(root, '.mcp.json'));
      if (typeof ref === 'string') {
        const p = path.resolve(root, ref);
        if (inside(root, p)) files.add(p);
      }
      for (const f of files) plain(f, `Plugin ${plugin}`, 'plugin', { plugin }, prefix);
    }
  }
  return { entries, sources, claudeJsonKey: key, claudeJson: cj };
}

// ---------------------------------------------------------------- health

/** <configDir>/mcp-needs-auth-cache.json: server name -> when Claude Code found it needs authentication. */
export function readNeedsAuthCache(configDir: string): Map<string, number | undefined> {
  const v = readJsonFile(path.join(configDir, 'mcp-needs-auth-cache.json'), 1024 * 1024);
  const out = new Map<string, number | undefined>();
  if (!isObj(v)) return out;
  for (const [name, e] of Object.entries(v).slice(0, 500)) out.set(name, isObj(e) && typeof e.timestamp === 'number' ? e.timestamp : undefined);
  return out;
}

export interface McpHealthInput {
  entries: ServerEntry[];
  records: Iterable<McpRecord>;
  calls: Iterable<McpCall & { project: string; sessionId?: string }>;
  problems: Iterable<ProblemEvent>;
  needsAuthCache: Map<string, number | undefined>;
  since: number;
}

interface Acc {
  view: McpServerView;
  /** Per session: the tool names currently offered and when they last changed. */
  sessionTools: Map<string, { tools: Set<string>; at: number }>;
  projectsAt: Map<string, number>;
  failedAt?: number;
  needsAuthAt?: number;
  pendingAt?: number;
}

/** Merges configured servers with what transcripts say about them (and servers only transcripts know). */
export function mcpHealth(i: McpHealthInput): McpView['servers'] {
  const byName = new Map<string, Acc>();
  const byPrefix = new Map<string, Acc>();
  const acc = (name: string, configured: boolean): Acc => {
    let a = byName.get(name);
    if (!a) {
      a = {
        view: { id: `m${shortHash(name)}`, name, type: '?', scopes: [], configured, status: 'unknown', calls: 0, callErrors: 0, projects: [] },
        sessionTools: new Map(),
        projectsAt: new Map(),
      };
      byName.set(name, a);
      if (!byPrefix.has(mcpToolPrefixName(name))) byPrefix.set(mcpToolPrefixName(name), a);
    }
    if (configured) a.view.configured = true;
    return a;
  };
  for (const e of i.entries) {
    const a = acc(e.name, true);
    if (a.view.type === '?') Object.assign(a.view, { type: e.type, target: e.target, envNames: e.envNames, headerNames: e.headerNames });
    a.view.scopes.push(e.ref);
  }
  /**
   * A tool name's server: configured names first, else the name part of the tool. Remembered per
   * tool name (sessions list the same tools over and over; new prefixes only go after the ones a
   * remembered name matched, so the answer would not change).
   */
  const toolServer = new Map<string, Acc | undefined>();
  const serverOfTool = (tool: string): Acc | undefined => {
    if (toolServer.has(tool)) return toolServer.get(tool);
    const parts = splitMcpTool(tool);
    let found: Acc | undefined;
    if (parts) {
      // Server names may contain "__": a known prefix first.
      const rest = tool.slice(5);
      for (const [prefix, a] of byPrefix) {
        if (rest.startsWith(`${prefix}__`) && rest.length > prefix.length + 2) {
          found = a;
          break;
        }
      }
      found ??= acc(parts.server, false);
    }
    toolServer.set(tool, found);
    return found;
  };
  const seenProject = (a: Acc, cwd: string | undefined, at: number | undefined) => {
    if (!cwd) return;
    a.projectsAt.set(cwd, Math.max(a.projectsAt.get(cwd) ?? 0, at ?? 0));
  };
  const records = [...i.records].filter((r) => r.at === undefined || r.at >= i.since).sort((x, y) => (x.at ?? 0) - (y.at ?? 0) || x.line - y.line);
  // Server names the transcripts mention, first: tool names are matched against them (plugin:a:b -> plugin_a_b).
  for (const r of records) for (const name of [...(r.instructions ?? []), ...(r.failed ?? []).map((f) => f.name), ...(r.needsAuth ?? []), ...(r.pending ?? [])]) acc(name, false);
  for (const r of records) {
    const sessionKey = `${r.file}`;
    for (const name of r.added ?? []) {
      const a = serverOfTool(name);
      if (!a) continue;
      let st = a.sessionTools.get(sessionKey);
      if (!st) a.sessionTools.set(sessionKey, (st = { tools: new Set(), at: 0 }));
      st.tools.add(name);
      st.at = r.at ?? st.at;
      if (r.at !== undefined && (a.view.lastConnectedAt === undefined || r.at >= a.view.lastConnectedAt)) {
        a.view.lastConnectedAt = r.at;
        a.view.lastConnectedSession = r.sessionId;
      }
      seenProject(a, r.cwd, r.at);
    }
    for (const name of r.removed ?? []) {
      const a = serverOfTool(name);
      const st = a?.sessionTools.get(sessionKey);
      if (st) {
        st.tools.delete(name);
        st.at = r.at ?? st.at;
      }
    }
    for (const name of r.instructions ?? []) {
      const a = acc(name, false);
      if (r.at !== undefined && (a.view.lastConnectedAt === undefined || r.at >= a.view.lastConnectedAt)) {
        a.view.lastConnectedAt = r.at;
        a.view.lastConnectedSession = r.sessionId;
      }
      seenProject(a, r.cwd, r.at);
    }
    for (const f of r.failed ?? []) {
      const a = acc(f.name, false);
      if (a.failedAt === undefined || (r.at ?? 0) >= a.failedAt) {
        a.failedAt = r.at ?? 0;
        a.view.lastError = { at: r.at, code: f.code, message: f.error ?? 'failed to connect', sessionId: r.sessionId };
      }
      seenProject(a, r.cwd, r.at);
    }
    for (const name of r.needsAuth ?? []) {
      const a = acc(name, false);
      if (a.needsAuthAt === undefined || (r.at ?? 0) >= a.needsAuthAt) {
        a.needsAuthAt = r.at ?? 0;
        a.view.needsAuth = { at: r.at, from: 'session' };
      }
    }
    for (const name of r.pending ?? []) {
      const a = acc(name, false);
      a.pendingAt = Math.max(a.pendingAt ?? 0, r.at ?? 0);
    }
  }
  for (const c of i.calls) {
    if (c.at !== undefined && c.at < i.since) continue;
    const a = serverOfTool(c.tool);
    if (a) a.view.calls++;
  }
  for (const p of i.problems) {
    if (p.at !== undefined && p.at < i.since) continue;
    if (p.kind !== 'mcp' || !p.tool) continue;
    const a = serverOfTool(p.tool);
    if (a) a.view.callErrors++;
  }
  for (const [name, at] of i.needsAuthCache) {
    const a = byName.get(name) ?? (at !== undefined && at >= i.since ? acc(name, false) : undefined);
    if (a && (a.needsAuthAt === undefined || (at ?? 0) > a.needsAuthAt)) {
      a.needsAuthAt = at ?? 0;
      a.view.needsAuth = { at, from: 'cache' };
    }
  }
  const out: McpServerView[] = [];
  for (const a of byName.values()) {
    const v = a.view;
    // Tools: the most recent session that listed any of its tools.
    let latest: { tools: Set<string>; at: number } | undefined;
    for (const st of a.sessionTools.values()) if (!latest || st.at >= latest.at) latest = st;
    if (latest) v.tools = latest.tools.size;
    v.projects = [...a.projectsAt.entries()].sort((x, y) => y[1] - x[1]).slice(0, MAX_PROJECTS).map(([p]) => p);
    v.status = statusOf(v.lastConnectedAt, a.failedAt, a.needsAuthAt, a.pendingAt);
    out.push(v);
  }
  const rank: Record<McpStatus, number> = { failed: 0, 'needs-auth': 1, pending: 2, connected: 3, unknown: 4 };
  out.sort((x, y) => rank[x.status] - rank[y.status] || Number(y.configured) - Number(x.configured) || x.name.localeCompare(y.name));
  return out;
}

/** The latest of: connected, failed, needs auth, pending. Unknown when nothing was recorded. */
export function statusOf(connectedAt?: number, failedAt?: number, needsAuthAt?: number, pendingAt?: number): McpStatus {
  const events: Array<[McpStatus, number | undefined]> = [
    ['connected', connectedAt],
    ['failed', failedAt],
    ['needs-auth', needsAuthAt],
    ['pending', pendingAt],
  ];
  let best: McpStatus = 'unknown';
  let at = -1;
  for (const [s, t] of events) {
    if (t === undefined) continue;
    // Ties (the same record): a failure or missing auth wins over tools offered by another path.
    if (t > at || (t === at && s !== 'connected' && s !== 'pending')) {
      best = s;
      at = t;
    }
  }
  return best;
}
