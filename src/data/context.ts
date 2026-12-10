// The instruction and memory files Claude Code applies to a workspace folder. No VS Code
// dependency. What Claude Code loads (verified against the 2.1.3xx binary's own prompts and the
// `instructions` / `nested_memory` records of real transcripts; internal and subject to change):
//
//   managed   <managed dir>/CLAUDE.md (macOS: /Library/Application Support/ClaudeCode), and the
//             `claudeMd` text of the managed settings                                   at startup
//   user      <configDir>/CLAUDE.md, <configDir>/rules/**/*.md                          at startup
//   project   in the folder and each parent folder up to (not including) the home folder or the
//             filesystem root: CLAUDE.md, .claude/CLAUDE.md, .claude/rules/**/*.md, and AGENTS.md /
//             .claude/AGENTS.md where that folder has no CLAUDE.md (the default of the
//             undocumented `instructionFiles` option)                                    at startup
//   local     CLAUDE.local.md in the same folders                                       at startup
//   nested    the same files in subfolders of the workspace folder: loaded when Claude reads files
//             there                                                                       on demand
//   rules     a rule whose frontmatter has `paths` loads when Claude works with matching files
//   imports   `@path` in those files (not in code): relative to the importing file, `~/` for the
//             home folder, absolute; followed up to 5 hops; files outside the project need a
//             one-time approval in Claude Code                                   as the importer
//   memory    <projectsDir>/<slug of the repository's main folder, else the folder>/memory/ (or
//             autoMemoryDirectory): MEMORY.md, the index (one line per memory, at startup), and one
//             markdown file per memory with `name`, `description`, `metadata.type` frontmatter
//             (recalled on demand)
// `claudeMdExcludes` (globs on absolute paths) leaves out user, project and local files.
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type {
  ContextFile,
  ContextFileContent,
  ContextImport,
  ContextKind,
  ContextLoad,
  ContextMemoryView,
  ContextScope,
  ContextSessionInfo,
  ContextWhere,
  MemoryIndexEntry,
  MemoryMeta,
  MemoryType,
} from '../shared/context';
import { MEMORY_TYPES, estimateTokens, isMemoryType } from '../shared/context';
import { projectDirOf, projectSlug, sessionIdOfTranscript } from '../../bridge/claude-layout.mjs';
import { COMPLEX, displayPathOf, inside, parseFrontmatter, uniqueIds, validateAgentName, validateDescription } from './definitions';

/** Files bigger than this are listed with their size, not read. */
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_FILES = 400;
const MAX_RULES_PER_DIR = 200;
const RULE_DEPTH = 4;
const MAX_IMPORTS_PER_FILE = 50;
/** Claude Code follows imports up to this many hops. */
export const MAX_IMPORT_DEPTH = 5;
const MAX_MEMORY_FILES = 500;
/** Claude Code documents loading the first 200 lines of MEMORY.md. */
export const MEMORY_INDEX_LINES = 200;
/** The nested scan: folders visited, depth, files kept. */
const NESTED_MAX_DIRS = 4000;
const NESTED_MAX_DEPTH = 8;
const NESTED_MAX_FILES = 200;
/** Folders the nested scan skips (dependencies, build output, VCS data). */
export const NESTED_SKIP = new Set(['node_modules', '.git', '.hg', '.svn', 'dist', 'dist-test', 'out', 'build', 'target', 'vendor', '.venv', 'venv', '__pycache__', '.next', '.nuxt', 'coverage', '.cache', 'Pods', 'DerivedData']);
/** The managed policy folder of Claude Code on each platform. */
export const MANAGED_DIRS: Record<string, string> = {
  darwin: '/Library/Application Support/ClaudeCode',
  linux: '/etc/claude-code',
  win32: 'C:\\Program Files\\ClaudeCode',
};
export const managedDirFor = (platform: string = process.platform) => MANAGED_DIRS[platform] ?? MANAGED_DIRS.linux;

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

/** A context file's id: 'c' + 16 hex digits of a hash of its kind and path. */
export const contextId = (kind: string, p: string) => `c${crypto.createHash('sha256').update(`${kind}\0${p}`).digest('hex').slice(0, 16)}`;

// ---------------------------------------------------------------- settings that change what loads

/** What the effective settings say about instruction files and memory (see settings.ts contextFlags). */
export interface ContextFlags {
  claudeMdExcludes?: string[];
  autoMemoryEnabled?: boolean;
  /** From user, local or managed settings (Claude Code ignores it in project settings). */
  autoMemoryDirectory?: string;
  /** The undocumented `instructionFiles` option (default "claude-md-or-agents-md"). */
  instructionFiles?: string;
  /** CLAUDE_CODE_DISABLE_CLAUDE_MDS in the settings' env (or the extension host's). */
  disableClaudeMds?: boolean;
  /** CLAUDE_CODE_DISABLE_AUTO_MEMORY in the settings' env (or the extension host's). */
  disableAutoMemory?: boolean;
  /** The managed settings' `claudeMd` text, and the file it comes from. */
  managedClaudeMd?: { text: string; file: string };
}

// ---------------------------------------------------------------- globs (claudeMdExcludes, rule paths)

/** A picomatch-like glob as a regular expression: `**`, `*`, `?`, `{a,b}`, `[...]`; '/' separates. */
export function globToRegExp(glob: string): RegExp {
  let re = '';
  let i = 0;
  let braces = 0;
  const g = glob.replace(/\\/g, '/');
  while (i < g.length) {
    const c = g[i];
    if (c === '*') {
      if (g[i + 1] === '*') {
        const slash = g[i + 2] === '/';
        re += slash ? '(?:.*/)?' : '.*';
        i += slash ? 3 : 2;
      } else {
        re += '[^/]*';
        i++;
      }
      continue;
    }
    if (c === '?') re += '[^/]';
    else if (c === '{') {
      braces++;
      re += '(?:';
    } else if (c === '}' && braces > 0) {
      braces--;
      re += ')';
    } else if (c === ',' && braces > 0) re += '|';
    else if (c === '[') {
      const close = g.indexOf(']', i + 1);
      if (close > i + 1) {
        const body = g.slice(i + 1, close).replace(/^!/, '^').replace(/[\\\]]/g, '\\$&');
        re += `[${body}]`;
        i = close + 1;
        continue;
      }
      re += '\\[';
    } else re += c.replace(/[.+^$()|\\\]]/g, '\\$&');
    i++;
  }
  while (braces-- > 0) re += ')';
  return new RegExp(`^${re}$`);
}

/** True when an absolute path matches one of the `claudeMdExcludes` entries (a glob, or the path itself). */
export function excludedBy(patterns: readonly string[] | undefined, absPath: string): string | undefined {
  if (!patterns?.length) return undefined;
  const p = absPath.replace(/\\/g, '/');
  for (const pat of patterns.slice(0, 200)) {
    if (typeof pat !== 'string' || !pat) continue;
    if (pat.replace(/\\/g, '/') === p) return pat;
    try {
      if (globToRegExp(pat).test(p)) return pat;
    } catch {
      /* not a usable glob */
    }
  }
  return undefined;
}

// ---------------------------------------------------------------- imports

/** The text without fenced code blocks and inline code spans (imports there are not followed). */
export function stripCode(text: string): string {
  const out: string[] = [];
  let fence: string | null = null;
  for (const line of text.split(/\r?\n/)) {
    const m = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      if (m && m[1][0] === fence[0] && m[1].length >= fence.length && line.trim() === m[1]) fence = null;
      out.push('');
      continue;
    }
    if (m) {
      fence = m[1];
      out.push('');
      continue;
    }
    out.push(line.replace(/(`+)[^`]*?\1/g, ' '));
  }
  return out.join('\n');
}

/** The `@path` imports of an instruction file, as written (fragment and trailing punctuation dropped, `\ ` unescaped), each once. */
export function parseImports(text: string): string[] {
  const out: string[] = [];
  const re = /(?:^|\s)@((?:[^\s\\]|\\ )+)/g;
  const body = stripCode(text);
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) && out.length < MAX_IMPORTS_PER_FILE) {
    let p = m[1].replace(/\\ /g, ' ');
    const hash = p.indexOf('#');
    if (hash >= 0) p = p.slice(0, hash);
    p = p.replace(/[.,;:!?)\]'"]+$/, ''); // sentence punctuation after the path
    if (!p || p.length > 1024) continue;
    const ok = p.startsWith('./') || p.startsWith('../') || p.startsWith('~/') || (p.startsWith('/') && p !== '/') || (!p.startsWith('@') && /^[A-Za-z0-9._-]/.test(p));
    if (ok && !out.includes(p)) out.push(p);
  }
  return out;
}

/** An import's absolute path: relative to the importing file's folder, `~/` for home, or absolute. */
export function resolveImport(raw: string, fromFile: string, home: string = os.homedir()): string | undefined {
  if (!raw || raw.includes('\0')) return undefined;
  if (raw === '~' || raw.startsWith('~/')) return path.join(home, raw.slice(2));
  if (path.isAbsolute(raw)) return path.normalize(raw);
  return path.resolve(path.dirname(fromFile), raw);
}

/** Imports worth showing when they resolve to nothing: they look like file paths, not @mentions. */
const looksLikePath = (raw: string) => raw.includes('/') || /\.[A-Za-z0-9]{1,8}$/.test(raw);

// ---------------------------------------------------------------- frontmatter helpers

/** The lines of a `key:` block with nested content in a frontmatter (e.g. `metadata:`), dedented; undefined when absent. */
function nestedBlock(raw: string, key: string): string | undefined {
  const lines = raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n');
  if (!/^---[ \t]*$/.test(lines[0] ?? '')) return undefined;
  for (let i = 1; i < lines.length; i++) {
    if (/^(---|\.\.\.)[ \t]*$/.test(lines[i])) return undefined;
    if (new RegExp(`^${key}[ \\t]*:[ \\t]*(#.*)?$`).test(lines[i])) {
      const block: string[] = [];
      for (let j = i + 1; j < lines.length && (/^[ \t]/.test(lines[j]) || lines[j].trim() === ''); j++) block.push(lines[j]);
      const indent = Math.min(...block.filter((l) => l.trim()).map((l) => /^[ \t]*/.exec(l)![0].length));
      return isFinite(indent) ? block.map((l) => l.slice(Math.min(indent, /^[ \t]*/.exec(l)![0].length))).join('\n') : '';
    }
  }
  return undefined;
}

const fmText = (v: unknown): string | undefined => (typeof v === 'string' ? v.trim() || undefined : typeof v === 'number' || typeof v === 'boolean' ? String(v) : undefined);
const fmDisplay = (v: unknown): string => (v === COMPLEX ? '(nested)' : Array.isArray(v) ? clip(v.map(String).join(', '), 300) : clip(String(v), 300));

/** A memory file's frontmatter: name, description and metadata.type (or an older top-level type). */
export function memoryMetaOf(raw: string): Omit<MemoryMeta, 'inIndex' | 'indexTitle'> {
  const fm = parseFrontmatter(raw);
  const d = fm.data;
  const meta = d.metadata === COMPLEX ? (() => {
    const block = nestedBlock(raw, 'metadata');
    return block === undefined ? {} : parseFrontmatter(`---\n${block}\n---\n`).data;
  })() : {};
  const type = fmText((meta as Record<string, unknown>).type) ?? fmText(d.type);
  const other: Array<[string, string]> = [];
  for (const [k, v] of Object.entries(d)) if (!['name', 'description', 'metadata', 'type'].includes(k) && other.length < 20) other.push([clip(k, 60), fmDisplay(v)]);
  for (const [k, v] of Object.entries(meta)) if (k !== 'type' && other.length < 30) other.push([`metadata.${clip(k, 50)}`, fmDisplay(v)]);
  const name = fmText(d.name);
  const description = fmText(d.description);
  const problems: string[] = [];
  if (fm.error) problems.push(fm.error);
  else {
    if (!name) problems.push('No "name".');
    if (!description) problems.push('No "description": recall uses it to decide relevance.');
    if (!type) problems.push('No "metadata.type".');
    else if (!isMemoryType(type)) problems.push(`Unknown type "${clip(type, 40)}" (expected ${MEMORY_TYPES.join(', ')}).`);
  }
  return {
    name: name ? clip(name, 200) : undefined,
    description: description ? clip(description, 2000) : undefined,
    type: type ? clip(type, 60) : undefined,
    typeValid: isMemoryType(type),
    problem: problems.length ? clip(problems.join(' '), 400) : undefined,
    other: other.length ? other : undefined,
  };
}

/** A rule's `paths` frontmatter: a list or a comma-separated string of globs; undefined when it has none. */
export function rulePathsOf(raw: string): string[] | undefined {
  if (!/^\uFEFF?---[ \t]*\r?\n/.test(raw)) return undefined;
  const v = parseFrontmatter(raw).data.paths;
  const list = typeof v === 'string' ? v.split(',') : Array.isArray(v) ? v.map((x) => String(x)) : [];
  const out = list.map((s) => s.trim()).filter(Boolean).slice(0, 50).map((s) => clip(s, 300));
  return out.length ? out : undefined;
}

// ---------------------------------------------------------------- MEMORY.md

/** The lines of MEMORY.md that point to files: `- [Title](target)` followed by an optional ` — hook` (or ` - hook`, `: hook`). */
export function parseMemoryIndex(text: string): Array<Omit<MemoryIndexEntry, 'id' | 'missing'>> {
  const out: Array<Omit<MemoryIndexEntry, 'id' | 'missing'>> = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length && out.length < 2000; i++) {
    const m = /^\s*[-*+]\s+\[([^\]]*)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)\s*(?:(?:—|–|-|:)\s*(.*))?$/.exec(lines[i]);
    if (!m) continue;
    const target = m[2];
    if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('#')) continue; // a URL or an anchor, not a memory file
    out.push({ line: i + 1, title: clip(m[1].trim(), 200), target: clip(target, 400), hook: m[3]?.trim() ? clip(m[3].trim(), 400) : undefined });
  }
  return out;
}

/** The target of an index line as a path inside the memory folder, or undefined when it leaves it. */
export function indexTargetPath(memDir: string, target: string): string | undefined {
  let t = target;
  try {
    t = decodeURIComponent(target);
  } catch {
    /* keep it as written */
  }
  if (path.isAbsolute(t)) return undefined;
  const p = path.resolve(memDir, t);
  return inside(memDir, p) && p !== path.resolve(memDir) ? p : undefined;
}

/** MEMORY.md with every line that points to `fileName` removed, and the removed lines (1-based numbers and text). */
export function removeIndexLines(text: string, memDir: string, file: string): { text: string; removed: Array<{ line: number; text: string }> } {
  const entries = parseMemoryIndex(text).filter((e) => indexTargetPath(memDir, e.target) === path.resolve(file));
  if (!entries.length) return { text, removed: [] };
  const drop = new Set(entries.map((e) => e.line));
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  const removed = entries.map((e) => ({ line: e.line, text: lines[e.line - 1] }));
  return { text: lines.filter((_, i) => !drop.has(i + 1)).join(eol), removed };
}

/** The index line of a new memory: `- [Title](file.md) — hook`. */
export function memoryIndexLine(title: string, fileName: string, hook: string): string {
  const t = title.replace(/[\r\n\]]+/g, ' ').trim();
  const h = hook.replace(/[\r\n]+/g, ' ').trim();
  return `- [${t}](${fileName})${h ? ` — ${h}` : ''}`;
}

/** MEMORY.md text with a line appended (a newline is added before it when the text does not end with one). */
export function appendIndexLine(text: string, line: string): string {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  if (!text) return `${line}${eol}`;
  return `${text}${text.endsWith('\n') ? '' : eol}${line}${eol}`;
}

// ---------------------------------------------------------------- where the auto memory lives

/**
 * The repository's main folder for a folder inside a git checkout (a linked worktree resolves to
 * the repository it belongs to; a submodule to its own folder), else undefined.
 */
export function gitMainRoot(folder: string): string | undefined {
  let d = path.resolve(folder);
  for (let n = 0; n < 100; n++) {
    const dotGit = path.join(d, '.git');
    let st: fs.Stats | undefined;
    try {
      st = fs.statSync(dotGit);
    } catch {
      st = undefined;
    }
    if (st?.isDirectory()) return d;
    if (st?.isFile()) {
      try {
        const m = /^gitdir:\s*(.+)\s*$/m.exec(fs.readFileSync(dotGit, 'utf8').slice(0, 4096));
        if (!m) return d;
        const gitdir = path.resolve(d, m[1].trim());
        const commondir = path.join(gitdir, 'commondir');
        if (!fs.existsSync(commondir)) return d; // a submodule: its own folder
        const common = path.resolve(gitdir, fs.readFileSync(commondir, 'utf8').trim());
        return path.basename(common) === '.git' ? path.dirname(common) : d;
      } catch {
        return d;
      }
    }
    const parent = path.dirname(d);
    if (parent === d) return undefined;
    d = parent;
  }
  return undefined;
}

/** `~/x` and `~` expanded against the home folder. */
export const expandHome = (p: string, home: string = os.homedir()) => (p === '~' ? home : p.startsWith('~/') ? path.join(home, p.slice(2)) : p);

/** The auto-memory folder of a workspace folder: autoMemoryDirectory, else <projectsDir>/<slug of the main checkout or the folder>/memory. */
export function memoryDirFor(o: { folder: string; projectsDir: string; autoMemoryDirectory?: string; home?: string }): string {
  if (o.autoMemoryDirectory) {
    const p = expandHome(o.autoMemoryDirectory.trim(), o.home);
    if (path.isAbsolute(p)) return path.normalize(p);
  }
  return path.join(projectDirOf(o.projectsDir, gitMainRoot(o.folder) ?? o.folder), 'memory');
}

// ---------------------------------------------------------------- the latest session's record

const SESSION_HEAD_BYTES = 2 * 1024 * 1024;
const MAX_TRANSCRIPTS_LISTED = 5000;

/**
 * What the newest main transcript of a project folder recorded about instruction files, from its
 * first 2 MB: the last `instructions` attachment ({files: [{path, type, content}]}) and the
 * `nested_memory` attachments ({path}). Undefined when there is no transcript or no such record.
 */
export function latestSessionInstructions(projectDir: string, cache?: Map<string, { key: string; info?: ContextSessionInfo }>): ContextSessionInfo | undefined {
  let newest: { file: string; id: string; mtime: number; size: number } | undefined;
  let names: string[];
  try {
    names = fs.readdirSync(projectDir).slice(0, MAX_TRANSCRIPTS_LISTED);
  } catch {
    return undefined;
  }
  for (const n of names) {
    const id = sessionIdOfTranscript(n);
    if (!id) continue;
    try {
      const st = fs.statSync(path.join(projectDir, n));
      if (st.isFile() && (!newest || st.mtimeMs > newest.mtime)) newest = { file: path.join(projectDir, n), id, mtime: st.mtimeMs, size: st.size };
    } catch {
      /* gone */
    }
  }
  if (!newest) return undefined;
  const key = `${newest.file}:${Math.min(newest.size, SESSION_HEAD_BYTES)}`;
  const hit = cache?.get(projectDir);
  if (hit?.key === key) return hit.info;
  const info = readSessionHead(newest.file, newest.id, Math.min(newest.size, SESSION_HEAD_BYTES));
  cache?.set(projectDir, { key, info });
  return info;
}

function readSessionHead(file: string, sessionId: string, bytes: number): ContextSessionInfo | undefined {
  let text: string;
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(bytes);
      const n = fs.readSync(fd, buf, 0, bytes, 0);
      text = buf.subarray(0, n).toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return undefined;
  }
  const lines = text.split('\n');
  if (bytes >= SESSION_HEAD_BYTES) lines.pop(); // a partial last line
  let files: Array<{ path: string; type: string }> | undefined;
  let at: number | undefined;
  const nested: string[] = [];
  for (const line of lines) {
    if (!line.includes('"attachment"') || (!line.includes('"instructions"') && !line.includes('"nested_memory"'))) continue;
    let e: { attachment?: { type?: unknown; files?: unknown; path?: unknown }; timestamp?: unknown };
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    const a = e.attachment;
    if (!a || typeof a !== 'object') continue;
    if (a.type === 'instructions' && Array.isArray(a.files)) {
      files = a.files
        .filter((f): f is { path: string; type?: unknown } => !!f && typeof f === 'object' && typeof (f as { path?: unknown }).path === 'string')
        .slice(0, 500)
        .map((f) => ({ path: clip(f.path, 4096), type: typeof f.type === 'string' ? clip(f.type, 40) : '' }));
      const t = typeof e.timestamp === 'string' ? Date.parse(e.timestamp) : NaN;
      at = isFinite(t) ? t : at;
    } else if (a.type === 'nested_memory' && typeof a.path === 'string' && nested.length < 500 && !nested.includes(a.path)) nested.push(clip(a.path, 4096));
  }
  return files ? { sessionId, at, files, nested, unknown: [] } : undefined;
}

// ---------------------------------------------------------------- the scan

export interface ContextScanOptions {
  /** The workspace folder; undefined without one (user and managed files only). */
  folder?: string;
  configDir: string;
  projectsDir: string;
  home?: string;
  /** The managed policy folder (default: this platform's). */
  managedDir?: string;
  flags?: ContextFlags;
  /** The latest session's record (latestSessionInstructions), to mark what it loaded. */
  session?: ContextSessionInfo;
}

interface Found {
  file: ContextFile;
  real: string;
  content?: string;
  /** Files Claude Code reads directly (not imports): the roots of the import walk. */
  root: boolean;
}

const real = (p: string) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};

/** The folder, then its parents up to (not including) the home folder or the filesystem root, outermost first. */
export function folderChain(folder: string, home: string): string[] {
  const out: string[] = [path.resolve(folder)];
  let d = path.dirname(out[0]);
  const h = path.resolve(home);
  while (d !== path.dirname(d) && d !== h) {
    out.push(d);
    d = path.dirname(d);
  }
  return out.reverse();
}

/** `.md` files under a rules folder (sorted, depth-limited, hidden names skipped, links followed). */
function ruleFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string, depth: number) => {
    let names: string[];
    try {
      names = fs.readdirSync(d).sort();
    } catch {
      return;
    }
    for (const n of names) {
      if (out.length >= MAX_RULES_PER_DIR) return;
      if (n.startsWith('.')) continue;
      const p = path.join(d, n);
      let st: fs.Stats;
      try {
        st = fs.statSync(p);
      } catch {
        continue;
      }
      if (st.isFile() && n.toLowerCase().endsWith('.md')) out.push(p);
      else if (st.isDirectory() && depth < RULE_DEPTH) walk(p, depth + 1);
    }
  };
  walk(dir, 1);
  return out;
}

/** Names that make a subfolder worth a closer look (an instruction file, or a .claude folder). */
const NESTED_NAMES = new Set(['CLAUDE.md', 'CLAUDE.local.md', 'AGENTS.md', '.claude']);

/**
 * Subfolders of `folder` (not itself) that hold an instruction file or a .claude folder, breadth
 * first, skipping NESTED_SKIP, hidden folders and symbolic links. One directory listing per folder
 * visited, up to NESTED_MAX_DIRS folders and NESTED_MAX_DEPTH levels.
 */
function nestedFolders(folder: string): { dirs: string[]; truncated: boolean } {
  const dirs: string[] = [];
  let queue: Array<{ d: string; depth: number }> = [{ d: folder, depth: 0 }];
  let visited = 0;
  let truncated = false;
  while (queue.length) {
    const next: typeof queue = [];
    for (const { d, depth } of queue) {
      if (++visited > NESTED_MAX_DIRS) return { dirs, truncated: true };
      let ents: fs.Dirent[];
      try {
        ents = fs.readdirSync(d, { withFileTypes: true });
      } catch {
        continue;
      }
      if (depth > 0 && ents.some((e) => NESTED_NAMES.has(e.name))) dirs.push(d);
      for (const e of ents) {
        if (!e.isDirectory() || e.name.startsWith('.') || NESTED_SKIP.has(e.name)) continue;
        if (depth + 1 > NESTED_MAX_DEPTH) {
          truncated = true;
          continue;
        }
        next.push({ d: path.join(d, e.name), depth: depth + 1 });
      }
    }
    queue = next;
  }
  return { dirs, truncated };
}

const isFile = (p: string) => {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
};

/** The instruction and memory files of a folder, what loads when, and the memory index's state. Never throws. */
export function scanContext(o: ContextScanOptions): ContextMemoryView {
  const home = o.home ?? os.homedir();
  const flags = o.flags ?? {};
  const folder = o.folder ? path.resolve(o.folder) : undefined;
  const display = displayPathOf({ workspaceRoot: folder, configDir: o.configDir, home });
  const found: Found[] = [];
  const byReal = new Map<string, Found>();
  const notes: string[] = [];
  let truncated = false;
  const mode = flags.instructionFiles ?? 'claude-md-or-agents-md';

  const add = (p: string, scope: ContextScope, kind: ContextKind, load: ContextLoad, extra: Partial<ContextFile> = {}, root = true): Found | undefined => {
    const r = real(p);
    const had = byReal.get(r);
    if (had) return had;
    if (found.length >= MAX_FILES) {
      truncated = true;
      return undefined;
    }
    let st: fs.Stats;
    try {
      st = fs.statSync(p);
    } catch {
      return undefined;
    }
    if (!st.isFile()) return undefined;
    let content: string | undefined;
    let error: string | undefined;
    if (st.size > MAX_FILE_BYTES) error = `Larger than ${MAX_FILE_BYTES / 1024 / 1024} MB: not read (its size counts as characters).`;
    else {
      try {
        content = fs.readFileSync(p, 'utf8');
      } catch (e) {
        error = `Could not be read: ${(e as Error).message}`;
      }
    }
    const chars = content?.length ?? st.size;
    const file: ContextFile = {
      id: contextId(kind, r),
      path: path.resolve(p),
      display: display(path.resolve(p)),
      scope,
      kind,
      load,
      chars,
      tokens: estimateTokens(chars),
      bytes: st.size,
      mtime: st.mtimeMs,
      deletable: false,
      error,
      ...extra,
    };
    const f: Found = { file, real: r, content, root };
    found.push(f);
    byReal.set(r, f);
    return f;
  };

  // The files loaded with the user's, project's and local memory types: claudeMdExcludes and
  // the instructionFiles option can leave them out.
  const gate = (scope: ContextScope, p: string): { load?: ContextLoad; note?: string } => {
    if (flags.disableClaudeMds) return { load: 'off', note: 'CLAUDE_CODE_DISABLE_CLAUDE_MDS is set: no instruction files load.' };
    if (scope === 'managed') return {};
    if (mode === 'managed-only') return { load: 'off', note: 'instructionFiles is "managed-only": only managed files and auto memory load.' };
    const pat = excludedBy(flags.claudeMdExcludes, p);
    return pat ? { load: 'off', note: `Excluded by claudeMdExcludes (${clip(pat, 80)}).` } : {};
  };

  const addInstruction = (p: string, scope: ContextScope, kind: ContextKind, load: ContextLoad, extra: Partial<ContextFile> = {}) => {
    const g = gate(scope, p);
    return add(p, scope, kind, g.load ?? load, g.note ? { ...extra, loadNote: g.note } : extra);
  };

  const addRules = (dir: string, scope: ContextScope, baseLoad: ContextLoad, extra: Partial<ContextFile>, demandNote?: string) => {
    for (const r of ruleFiles(dir)) {
      let raw = '';
      try {
        if (fs.statSync(r).size <= MAX_FILE_BYTES) raw = fs.readFileSync(r, 'utf8');
      } catch {
        /* unreadable: listed without paths */
      }
      const paths = rulePathsOf(raw);
      const load: ContextLoad = baseLoad === 'startup' && paths ? 'demand' : baseLoad;
      const note = paths ? `Loads when Claude works with files matching ${clip(paths.join(', '), 160)}.` : demandNote;
      addInstruction(r, scope, 'rule', load, { ...extra, rulePaths: paths, loadNote: note });
    }
  };

  /** CLAUDE.md, .claude/CLAUDE.md, AGENTS.md (when allowed), CLAUDE.local.md and .claude/rules of one folder. */
  const addFolder = (dir: string, where: ContextWhere, load: ContextLoad, note?: string) => {
    const claude = path.join(dir, 'CLAUDE.md');
    const dotClaude = path.join(dir, '.claude', 'CLAUDE.md');
    const hasClaude = isFile(claude) || isFile(dotClaude);
    const extra = { where, loadNote: note };
    addInstruction(claude, 'project', 'claude-md', load, extra);
    addInstruction(dotClaude, 'project', 'claude-md', load, extra);
    for (const agents of [path.join(dir, 'AGENTS.md'), path.join(dir, '.claude', 'AGENTS.md')]) {
      if (!isFile(agents)) continue;
      if (mode === 'claude-md-and-agents-md' || (!hasClaude && mode !== 'claude-md-only')) addInstruction(agents, 'project', 'agents-md', load, { where, loadNote: note ?? (hasClaude ? undefined : 'Loaded because this folder has no CLAUDE.md.') });
      else add(agents, 'project', 'agents-md', 'off', { where, loadNote: hasClaude ? 'Not loaded: this folder has a CLAUDE.md, which takes its place.' : `Not loaded (instructionFiles is "${clip(mode, 40)}").` });
    }
    addInstruction(path.join(dir, 'CLAUDE.local.md'), 'local', 'claude-md', load, extra);
    addRules(path.join(dir, '.claude', 'rules'), 'project', load, { where }, note);
  };

  // managed policy
  const managedDir = o.managedDir ?? managedDirFor();
  addInstruction(path.join(managedDir, 'CLAUDE.md'), 'managed', 'claude-md', 'startup', { readOnly: true, loadNote: 'Organization-managed policy instructions.' });
  if (flags.managedClaudeMd?.text) {
    const text = flags.managedClaudeMd.text;
    if (found.length < MAX_FILES) {
      const file: ContextFile = {
        id: contextId('managed-setting', flags.managedClaudeMd.file),
        path: flags.managedClaudeMd.file,
        display: display(flags.managedClaudeMd.file),
        scope: 'managed',
        kind: 'managed-setting',
        load: flags.disableClaudeMds ? 'off' : 'startup',
        loadNote: 'The claudeMd text of the managed settings, injected as organization-managed memory.',
        chars: text.length,
        tokens: estimateTokens(text.length),
        bytes: Buffer.byteLength(text),
        deletable: false,
        readOnly: true,
      };
      found.push({ file, real: `${flags.managedClaudeMd.file}#claudeMd`, content: text, root: false });
    }
  }

  // user
  const configReal = real(o.configDir);
  const userMd = addInstruction(path.join(o.configDir, 'CLAUDE.md'), 'user', 'claude-md', 'startup', { loadNote: 'Your instructions for every project.' });
  if (userMd) userMd.file.deletable = true;
  addRules(path.join(o.configDir, 'rules'), 'user', 'startup', {});
  for (const f of found) if (f.file.scope === 'user' && f.file.kind === 'rule') f.file.deletable = true;

  // the folder, its parents, and its subfolders
  let folderReal: string | undefined;
  if (folder) {
    folderReal = real(folder);
    for (const dir of folderChain(folder, home)) addFolder(dir, path.resolve(dir) === folder ? 'root' : 'parent', 'startup', path.resolve(dir) === folder ? undefined : 'In a parent folder of the workspace.');
    const nested = nestedFolders(folder);
    if (nested.truncated) truncated = true;
    let kept = 0;
    for (const dir of nested.dirs) {
      if (kept >= NESTED_MAX_FILES) {
        truncated = true;
        break;
      }
      const before = found.length;
      addFolder(dir, 'nested', 'demand', `Loaded when Claude reads files in ${path.relative(folder, dir)}${path.sep}.`);
      kept += found.length - before;
    }
    for (const f of found) {
      if ((f.file.scope === 'project' || f.file.scope === 'local') && (f.file.where === 'root' || f.file.where === 'nested') && inside(folderReal, f.real)) f.file.deletable = true;
    }
  }

  // imports, breadth first from the files Claude Code reads directly
  const importable = (f: Found) => f.content !== undefined && f.file.kind !== 'memory' && f.file.kind !== 'memory-index' && f.file.kind !== 'managed-setting';
  const rank: Record<ContextLoad, number> = { startup: 0, demand: 1, off: 2 };
  let frontier: Array<{ f: Found; depth: number; chain: Set<string> }> = found.filter((f) => f.root && importable(f)).map((f) => ({ f, depth: 0, chain: new Set([f.real]) }));
  while (frontier.length) {
    const next: typeof frontier = [];
    for (const { f, depth, chain } of frontier) {
      const imports: ContextImport[] = [];
      for (const raw of parseImports(f.content!)) {
        const target = resolveImport(raw, f.file.path, home);
        if (!target || !isFile(target)) {
          if (looksLikePath(raw)) imports.push({ raw: clip(raw, 200), missing: true });
          continue;
        }
        const r = real(target);
        if (chain.has(r)) {
          imports.push({ raw: clip(raw, 200), id: byReal.get(r)?.file.id, cycle: true });
          continue;
        }
        if (depth + 1 > MAX_IMPORT_DEPTH) {
          imports.push({ raw: clip(raw, 200), tooDeep: true });
          continue;
        }
        const load: ContextLoad = f.file.load;
        const external = !!folderReal && f.file.scope !== 'user' && f.file.scope !== 'managed' && !inside(folderReal, r) && !inside(configReal, r);
        let t = byReal.get(r);
        if (!t) {
          t = add(target, f.file.scope === 'memory' ? 'project' : f.file.scope, 'import', load, { depth: depth + 1, external: external || undefined, loadNote: external ? 'Outside the project: Claude Code asks once per project before loading imports from outside it.' : undefined }, false);
          if (t) next.push({ f: t, depth: depth + 1, chain: new Set([...chain, r]) });
        } else if (rank[load] < rank[t.file.load] && t.file.kind === 'import') t.file.load = load;
        if (!t) continue;
        imports.push({ raw: clip(raw, 200), id: t.file.id });
        const by = (t.file.importedBy ??= []);
        if (!by.includes(f.file.id) && by.length < 50) by.push(f.file.id);
      }
      if (imports.length) f.file.imports = imports;
    }
    frontier = next;
  }

  // auto memory
  let memoryDir: string | undefined;
  let memoryDirExists = false;
  let memoryIndex: ContextMemoryView['memoryIndex'];
  const memoryEnabled = flags.autoMemoryEnabled !== false && !flags.disableAutoMemory;
  const memoryNote = flags.disableAutoMemory
    ? 'CLAUDE_CODE_DISABLE_AUTO_MEMORY is set: Claude neither reads nor writes auto memory.'
    : flags.autoMemoryEnabled === false
      ? 'autoMemoryEnabled is false: Claude neither reads nor writes auto memory.'
      : flags.autoMemoryDirectory
        ? `autoMemoryDirectory moves the memory to ${flags.autoMemoryDirectory}.`
        : undefined;
  if (folder) {
    memoryDir = memoryDirFor({ folder, projectsDir: o.projectsDir, autoMemoryDirectory: flags.autoMemoryDirectory, home });
    try {
      memoryDirExists = fs.statSync(memoryDir).isDirectory();
    } catch {
      memoryDirExists = false;
    }
    if (memoryDirExists) memoryIndex = scanMemory(memoryDir, memoryEnabled, add, found);
  }

  // what the latest session loaded
  let session = o.session;
  if (session) {
    const known = new Map<string, Found>();
    for (const f of found) {
      known.set(f.file.path, f);
      known.set(f.real, f);
    }
    const loaded = new Set<Found>();
    const unknown: Array<{ path: string; type: string }> = [];
    for (const s of session.files) {
      const f = known.get(s.path) ?? known.get(real(s.path));
      if (f) loaded.add(f);
      else if (unknown.length < 50) unknown.push(s);
    }
    const nested = new Set<Found>();
    for (const p of session.nested) {
      const f = known.get(p) ?? known.get(real(p));
      if (f) nested.add(f);
    }
    for (const f of found) {
      if (loaded.has(f) || nested.has(f)) f.file.session = 'loaded';
      else if (f.file.load === 'startup' && f.file.kind !== 'memory' && f.file.kind !== 'import' && f.file.kind !== 'managed-setting' && session.at && (f.file.mtime ?? 0) < session.at) f.file.session = 'absent';
    }
    session = { ...session, unknown };
  }

  const files = found.map((f) => f.file);
  uniqueIds(files, (f) => f.id.replace(/-\d+$/, ''));
  let startupChars = 0;
  for (const f of files) {
    if (f.load !== 'startup') continue;
    startupChars += f.kind === 'memory-index' && memoryIndex?.tooLong ? Math.min(f.chars, memoryIndexStartupChars(found.find((x) => x.file === f)?.content)) : f.chars;
  }
  if (flags.instructionFiles && flags.instructionFiles !== 'claude-md-or-agents-md') notes.push(`instructionFiles is "${clip(flags.instructionFiles, 40)}" (an undocumented option; the default loads AGENTS.md only where a folder has no CLAUDE.md).`);
  if (flags.claudeMdExcludes?.length) notes.push(`claudeMdExcludes leaves out files matching ${clip(flags.claudeMdExcludes.join(', '), 200)}.`);
  if (flags.disableClaudeMds) notes.push('CLAUDE_CODE_DISABLE_CLAUDE_MDS is set: Claude Code loads no instruction files.');
  const exists = (p: string) => isFile(p);
  return {
    folder: folder ?? null,
    files,
    memoryDir,
    memoryDirExists,
    memoryEnabled,
    memoryNote,
    memoryIndex,
    startupChars,
    startupTokens: estimateTokens(startupChars),
    session,
    notes,
    truncated: truncated || undefined,
    canCreate: {
      project: !!folder && !exists(path.join(folder, 'CLAUDE.md')),
      local: !!folder && !exists(path.join(folder, 'CLAUDE.local.md')),
      user: !exists(path.join(o.configDir, 'CLAUDE.md')),
      memory: !!memoryDir,
    },
  };
}

/** Characters of the first MEMORY_INDEX_LINES lines. */
function memoryIndexStartupChars(content: string | undefined): number {
  if (!content) return 0;
  return content.split('\n').slice(0, MEMORY_INDEX_LINES).join('\n').length;
}

/** MEMORY.md and the memory files of a memory folder, added through `add`; returns the index's state. */
function scanMemory(memDir: string, enabled: boolean, add: (p: string, scope: ContextScope, kind: ContextKind, load: ContextLoad, extra?: Partial<ContextFile>, root?: boolean) => Found | undefined, found: Found[]): ContextMemoryView['memoryIndex'] {
  const indexPath = path.join(memDir, 'MEMORY.md');
  const off = enabled ? undefined : 'Auto memory is off.';
  const index = add(indexPath, 'memory', 'memory-index', enabled ? 'startup' : 'off', { loadNote: off ?? 'The index: loaded into every session (one line per memory).' }, false);
  // Memory files: markdown directly in the folder and one level of subfolders.
  const files: string[] = [];
  const list = (d: string, depth: number) => {
    let ents: fs.Dirent[];
    try {
      ents = fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    } catch {
      return;
    }
    for (const e of ents) {
      if (files.length >= MAX_MEMORY_FILES || e.name.startsWith('.')) continue;
      const p = path.join(d, e.name);
      if (e.isDirectory() && depth < 1) list(p, depth + 1);
      else if ((e.isFile() || e.isSymbolicLink()) && e.name.toLowerCase().endsWith('.md') && !(depth === 0 && e.name === 'MEMORY.md')) files.push(p);
    }
  };
  list(memDir, 0);
  const mems: Found[] = [];
  for (const p of files) {
    const f = add(p, 'memory', 'memory', enabled ? 'demand' : 'off', { loadNote: off ?? 'Recalled when relevant to the conversation.' }, false);
    if (!f || f.file.kind !== 'memory') continue;
    const meta = f.content !== undefined ? memoryMetaOf(f.content) : { typeValid: false, problem: f.file.error };
    f.file.memory = { ...meta, inIndex: false };
    // A plain file directly in the memory folder (not a link) may be deleted from here.
    try {
      f.file.deletable = path.dirname(f.file.path) === path.resolve(memDir) && !fs.lstatSync(p).isSymbolicLink();
    } catch {
      f.file.deletable = false;
    }
    mems.push(f);
  }
  if (!index) {
    return mems.length ? { lines: 0, chars: 0, entries: [], unindexed: mems.map((m) => m.file.id) } : undefined;
  }
  const text = index.content ?? '';
  const byPath = new Map(found.map((f) => [f.file.path, f]));
  const entries: MemoryIndexEntry[] = parseMemoryIndex(text).map((e) => {
    const p = indexTargetPath(memDir, e.target);
    const f = p ? byPath.get(p) : undefined;
    if (f?.file.memory && !f.file.memory.inIndex) {
      f.file.memory.inIndex = true;
      f.file.memory.indexTitle = e.title;
    }
    return { ...e, id: f?.file.id, missing: !f };
  });
  const lines = text ? text.split(/\r?\n/).length - (text.endsWith('\n') ? 1 : 0) : 0;
  return {
    lines,
    chars: text.length,
    entries,
    unindexed: mems.filter((m) => !m.file.memory?.inIndex).map((m) => m.file.id),
    tooLong: lines > MEMORY_INDEX_LINES || undefined,
  };
}

// ---------------------------------------------------------------- content for the detail panel

const MAX_CONTENT = 200_000;

/** A file's text for the detail panel: memory and rule files without their frontmatter (shown as fields). */
export function readContextContent(f: Pick<ContextFile, 'id' | 'path' | 'kind'>, inlineText?: string): ContextFileContent {
  let raw: string;
  if (inlineText !== undefined) raw = inlineText;
  else {
    try {
      const st = fs.statSync(f.path);
      if (!st.isFile()) return { id: f.id, text: '', truncated: false, error: 'Not a regular file.' };
      if (st.size > MAX_FILE_BYTES) return { id: f.id, text: '', truncated: true, error: `Larger than ${MAX_FILE_BYTES / 1024 / 1024} MB: open it in the editor.` };
      raw = fs.readFileSync(f.path, 'utf8');
    } catch (e) {
      return { id: f.id, text: '', truncated: false, error: `Could not be read: ${(e as Error).message}` };
    }
  }
  let text = raw;
  let frontmatter: Array<[string, string]> | undefined;
  if ((f.kind === 'memory' || f.kind === 'rule') && /^\uFEFF?---[ \t]*\r?\n/.test(raw)) {
    const fm = parseFrontmatter(raw);
    if (!fm.error) {
      text = fm.body;
      frontmatter = Object.entries(fm.data)
        .slice(0, 30)
        .map(([k, v]) => [clip(k, 60), fmDisplay(v)] as [string, string]);
      const meta = nestedBlock(raw, 'metadata');
      if (meta !== undefined) {
        frontmatter = frontmatter.filter(([k]) => k !== 'metadata');
        for (const [k, v] of Object.entries(parseFrontmatter(`---\n${meta}\n---\n`).data).slice(0, 20)) frontmatter.push([`metadata.${clip(k, 50)}`, fmDisplay(v)]);
      }
    }
  }
  const truncated = text.length > MAX_CONTENT;
  return { id: f.id, text: truncated ? text.slice(0, MAX_CONTENT) : text, truncated, frontmatter };
}

// ---------------------------------------------------------------- create

/** Why a name cannot be a memory's file name (a kebab-case slug: one safe path segment), or undefined. */
export const validateMemoryName = (name: unknown) => validateAgentName(name, 'testing-commands');
export const validateMemoryDescription = (d: unknown) => validateDescription(d, 'Describe the memory in one line: recall reads it to decide when the memory is relevant.');

/** "paused-workflows" → "Paused workflows". */
export const memoryTitleOf = (name: string) => name.replace(/-+/g, ' ').trim().replace(/^./, (c) => c.toUpperCase());

/** A new memory file in Claude Code's format. Values are JSON-quoted, which YAML reads as double-quoted scalars. */
export function memoryTemplate(o: { name: string; description: string; type: MemoryType }): string {
  const body = o.type === 'feedback' || o.type === 'project' ? ['The fact, in one or two sentences.', '', '**Why:** …', '', '**How to apply:** …'] : ['The fact, in one or two sentences.'];
  return ['---', `name: ${o.name}`, `description: ${JSON.stringify(o.description.trim())}`, 'metadata:', `  type: ${o.type}`, '---', '', ...body, ''].join('\n');
}
/** Line (0-based) of the body in memoryTemplate(), where the editor cursor goes. */
export const MEMORY_TEMPLATE_BODY_LINE = 7;

/** The file of a new memory `name` in `memDir`, or why it cannot be used. */
export function memoryFileFor(memDir: string, name: unknown): { file: string } | { error: string } {
  const bad = validateMemoryName(name);
  if (bad) return { error: bad };
  const file = path.join(memDir, `${name as string}.md`);
  if (path.dirname(file) !== path.resolve(memDir) || path.basename(file) !== `${name as string}.md`) return { error: 'The name must be a single file name inside the memory folder.' };
  return { file };
}

/**
 * Checks that a memory folder may be written: it does not exist yet (it will be created) or it is a
 * real folder (not a symbolic link) whose real path is inside `root` when a root is given (the
 * default location must stay inside Claude's projects folder).
 */
export function checkMemoryDir(memDir: string, root?: string): { error?: string } {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(memDir);
  } catch {
    // Not there yet: where it would be created, after the links of its existing parents.
    return root && !inside(realOfExisting(root), realOfExisting(memDir)) ? { error: 'The memory folder is not inside Claude’s projects folder.' } : {};
  }
  if (st.isSymbolicLink()) return { error: 'The memory folder is a symbolic link; edit it yourself.' };
  if (!st.isDirectory()) return { error: 'The memory path is not a folder.' };
  if (root) {
    try {
      if (!inside(fs.realpathSync(root), fs.realpathSync(memDir))) return { error: 'The memory folder resolves outside Claude’s projects folder.' };
    } catch {
      return { error: 'The memory folder cannot be resolved.' };
    }
  }
  return {};
}

/** The real path of the nearest existing parent of `p` (itself included), with the rest of `p` appended. */
function realOfExisting(p: string): string {
  let d = path.resolve(p);
  const tail: string[] = [];
  for (let n = 0; n < 200; n++) {
    try {
      return path.join(fs.realpathSync(d), ...tail.reverse());
    } catch {
      const parent = path.dirname(d);
      if (parent === d) break;
      tail.push(path.basename(d));
      d = parent;
    }
  }
  return path.resolve(p);
}

/**
 * Creates a memory: writes <memDir>/<name>.md (exclusively: never overwrites) and appends its line
 * to MEMORY.md (created when missing). Creates the folder when needed. Returns the new file, or
 * why nothing was created.
 */
export function createMemory(memDir: string, o: { name: string; description: string; type: MemoryType; title?: string }, root?: string): { file: string; index: string; line: string } | { error: string; exists?: boolean } {
  const where = memoryFileFor(memDir, o.name);
  if ('error' in where) return where;
  const bad = validateMemoryDescription(o.description);
  if (bad) return { error: bad };
  if (!isMemoryType(o.type)) return { error: 'Pick one of the memory types.' };
  const dirCheck = checkMemoryDir(memDir, root);
  if (dirCheck.error) return { error: dirCheck.error };
  const index = path.join(memDir, 'MEMORY.md');
  try {
    fs.mkdirSync(memDir, { recursive: true });
  } catch (e) {
    return { error: `could not create ${memDir}: ${(e as Error).message}` };
  }
  // Checked again now that it exists: a linked parent folder must not lead it outside the root.
  const again = checkMemoryDir(memDir, root);
  if (again.error) return { error: again.error };
  try {
    const st = fs.lstatSync(index);
    if (st.isSymbolicLink() || !st.isFile()) return { error: 'MEMORY.md is not a regular file; nothing was created.' };
  } catch {
    /* no index yet */
  }
  try {
    fs.writeFileSync(where.file, memoryTemplate(o), { encoding: 'utf8', flag: 'wx' });
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return code === 'EEXIST' ? { error: `${where.file} already exists; nothing was changed.`, exists: true } : { error: `could not create ${where.file}: ${(e as Error).message}` };
  }
  const line = memoryIndexLine(o.title?.trim() || memoryTitleOf(o.name), path.basename(where.file), o.description);
  try {
    let text = '';
    try {
      text = fs.readFileSync(index, 'utf8');
    } catch {
      /* new index */
    }
    writeAtomic(index, appendIndexLine(text, line));
  } catch (e) {
    return { error: `created ${where.file}, but could not add its line to MEMORY.md: ${(e as Error).message}` };
  }
  return { file: where.file, index, line };
}

/** Writes a file through a temporary file in the same folder and a rename. */
export function writeAtomic(file: string, text: string) {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`);
  fs.writeFileSync(tmp, text, { encoding: 'utf8', flag: 'wx' });
  try {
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

export type ClaudeMdTarget = 'project' | 'local' | 'user';

/** Where a new CLAUDE.md goes. */
export function claudeMdPathFor(target: ClaudeMdTarget, o: { folder?: string; configDir: string }): string | undefined {
  if (target === 'user') return path.join(o.configDir, 'CLAUDE.md');
  if (!o.folder) return undefined;
  return path.join(o.folder, target === 'local' ? 'CLAUDE.local.md' : 'CLAUDE.md');
}

/** A new CLAUDE.md skeleton. */
export function claudeMdTemplate(target: ClaudeMdTarget): string {
  const head =
    target === 'user'
      ? ['# Instructions for every project', '', 'Claude Code loads this file in every session, in every project. Keep it short: preferences and habits that apply everywhere.']
      : target === 'local'
        ? ['# Personal instructions for this project', '', 'Claude Code loads this file in every session here. It is meant for you only: add CLAUDE.local.md to .gitignore.']
        : ['# Project instructions', '', 'Claude Code loads this file in every session in this project. Commit it to share it with your team.'];
  return [...head, '', '## Commands', '', '- Build: …', '- Test: …', '', '## Conventions', '', '- …', ''].join('\n');
}

/** Creates a CLAUDE.md exclusively (never overwrites). */
export function createClaudeMd(file: string, target: ClaudeMdTarget): { file: string } | { error: string; exists?: boolean } {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, claudeMdTemplate(target), { encoding: 'utf8', flag: 'wx' });
    return { file };
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return code === 'EEXIST' ? { error: `${file} already exists.`, exists: true } : { error: `could not create ${file}: ${(e as Error).message}` };
  }
}

// ---------------------------------------------------------------- delete guard

const DELETABLE_NAMES = new Set(['CLAUDE.md', 'CLAUDE.local.md', 'AGENTS.md']);

/**
 * Checks that `file` may be moved to the trash as a context file of `kind` under `root` (the
 * workspace folder, the config folder, or the memory folder): an absolute path to a regular file
 * (not a symbolic link) with an expected name (CLAUDE.md, CLAUDE.local.md, AGENTS.md, a rule's or
 * a memory's .md, never MEMORY.md) whose real path is inside the real root (a memory: directly in
 * it). Returns the real path, or why not.
 */
export function checkContextDeletable(file: string, kind: ContextKind, root: string): { path: string } | { error: string } {
  if (typeof file !== 'string' || !path.isAbsolute(file) || file.includes('\0')) return { error: 'The path is not absolute.' };
  const base = path.basename(file);
  if (kind === 'memory-index' || base === 'MEMORY.md') return { error: 'MEMORY.md is the memory index; edit it instead.' };
  if (kind === 'claude-md' || kind === 'agents-md') {
    if (!DELETABLE_NAMES.has(base)) return { error: 'Only CLAUDE.md, CLAUDE.local.md and AGENTS.md files can be deleted here.' };
  } else if (kind === 'rule' || kind === 'memory') {
    if (!base.toLowerCase().endsWith('.md')) return { error: 'Only .md files can be deleted here.' };
  } else return { error: 'This kind of file cannot be deleted here.' };
  let st: fs.Stats;
  try {
    st = fs.lstatSync(file);
  } catch {
    return { error: 'The file no longer exists.' };
  }
  if (st.isSymbolicLink()) return { error: 'The file is a symbolic link; delete it (or its target) yourself.' };
  if (!st.isFile()) return { error: 'The path is not a regular file.' };
  let r: string;
  let realRoot: string;
  try {
    r = fs.realpathSync(file);
    realRoot = fs.realpathSync(root);
  } catch {
    return { error: 'The file or its folder cannot be resolved.' };
  }
  if (r === realRoot || !inside(realRoot, r)) return { error: 'The file is not inside the folder it belongs to.' };
  if (kind === 'memory' && path.dirname(r) !== realRoot) return { error: 'The memory is not directly in the memory folder.' };
  if (kind === 'rule' && !r.split(path.sep).includes('rules')) return { error: 'The rule is not in a rules folder.' };
  return { path: r };
}
