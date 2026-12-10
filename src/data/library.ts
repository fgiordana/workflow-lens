// The Library's data: workflow scripts on disk (saved workflows of the workspace folders and of
// the user, and the copies of run scripts that Claude Code keeps in each session folder), their
// `meta` names, and the grouping by workflow name with the runs and the args each run used. Bounded
// and cached by (path, size, mtime); nothing is read until the Library is shown. No VS Code dependency.
//
// Layout (claude-layout.mjs): <folder>/.claude/workflows/<name>.js, <config>/workflows/<name>.js
// (Claude Code lists them as "user workflows" and runs them by name), and
// <config>/projects/<project>/<session>/workflows/scripts/<name>-<runId>.js.
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { RunView } from '../shared/protocol';
import { argsPreview, type LibraryGroup, type LibraryRun, type LibraryScript, type ScriptSource } from '../shared/library';
import { SAVED_WORKFLOW_FILE_RE, listSessionDirs, parseRunScriptName, scriptsDirOf, sessionDirOf } from '../../bridge/claude-layout.mjs';
import { parseScriptMeta, type ScriptMeta } from './scriptmeta';
import type { RunArgs } from './tasks';

/** The meta literal is the first statement of a script: this much of its head is read. */
const META_HEAD_BYTES = 64 * 1024;
/** Most saved workflows read from one folder. */
export const MAX_SAVED_PER_DIR = 500;
/** Most session folders (newest first) and scripts read per project. */
export const MAX_SESSION_DIRS = 300;
export const MAX_SESSION_SCRIPTS = 1000;

export interface FoundScript {
  source: ScriptSource;
  path: string;
  mtime: number;
  size: number;
  /** The file name without .js (saved) or without -<runId>.js (session). */
  stem: string;
  runId?: string;
  sessionId?: string;
  project?: string;
}

/** A stable id for a script path (what the webview names scripts by). */
export const scriptId = (p: string) => crypto.createHash('sha256').update(p).digest('hex').slice(0, 24);

const listDir = (d: string): string[] => {
  try {
    return fs.readdirSync(d);
  } catch {
    return [];
  }
};
/** lstat of a regular file (not a symlink), else undefined. */
const fileStat = (p: string): fs.Stats | undefined => {
  try {
    const st = fs.lstatSync(p);
    return st.isFile() ? st : undefined;
  } catch {
    return undefined;
  }
};

/** Saved workflows directly in `dir` (*.js named like Claude Code's saved workflows; symlinks and folders are skipped). */
export function listSavedWorkflows(dir: string, source: 'project' | 'user', max = MAX_SAVED_PER_DIR): { scripts: FoundScript[]; truncated: boolean } {
  const names = listDir(dir).filter((n) => SAVED_WORKFLOW_FILE_RE.test(n)).sort();
  const scripts: FoundScript[] = [];
  for (const n of names.slice(0, max)) {
    const p = path.join(dir, n);
    const st = fileStat(p);
    if (st) scripts.push({ source, path: p, mtime: st.mtimeMs, size: st.size, stem: n.slice(0, -3) });
  }
  return { scripts, truncated: names.length > max };
}

/**
 * The run scripts Claude Code kept in a project's session folders (`projectDir` is
 * <config>/projects/<slug>), newest session folders first, bounded.
 */
export function listSessionScripts(projectDir: string, project: string, opts: { maxSessions?: number; maxScripts?: number } = {}): { scripts: FoundScript[]; truncated: boolean } {
  const maxSessions = opts.maxSessions ?? MAX_SESSION_DIRS;
  const maxScripts = opts.maxScripts ?? MAX_SESSION_SCRIPTS;
  const sessions = listSessionDirs(projectDir)
    .map((id) => {
      let m = 0;
      try {
        m = fs.statSync(scriptsDirOf(sessionDirOf(projectDir, id))).mtimeMs;
      } catch {
        return undefined; // no scripts folder: no workflow ran in that session
      }
      return { id, m };
    })
    .filter((x): x is { id: string; m: number } => !!x)
    .sort((a, b) => b.m - a.m);
  let truncated = sessions.length > maxSessions;
  const scripts: FoundScript[] = [];
  for (const { id } of sessions.slice(0, maxSessions)) {
    const dir = scriptsDirOf(sessionDirOf(projectDir, id));
    for (const n of listDir(dir)) {
      const parsed = parseRunScriptName(n);
      if (!parsed) continue;
      const p = path.join(dir, n);
      const st = fileStat(p);
      if (!st) continue;
      if (scripts.length >= maxScripts) {
        truncated = true;
        break;
      }
      scripts.push({ source: 'session', path: p, mtime: st.mtimeMs, size: st.size, stem: parsed.name, runId: parsed.runId, sessionId: id, project });
    }
  }
  return { scripts, truncated };
}

/** Script metas by path, read again only when the file's size or mtime changed. */
export class MetaCache {
  private readonly cache = new Map<string, { sig: string; meta: ScriptMeta }>();

  get(s: Pick<FoundScript, 'path' | 'size' | 'mtime'>): ScriptMeta {
    const sig = `${s.size}:${s.mtime}`;
    const c = this.cache.get(s.path);
    if (c?.sig === sig) return c.meta;
    let meta: ScriptMeta = { phases: [] };
    try {
      meta = parseScriptMeta(readHead(s.path, META_HEAD_BYTES));
    } catch {
      /* unreadable: no meta */
    }
    this.cache.set(s.path, { sig, meta });
    return meta;
  }

  /** Forgets scripts that are gone (keeps the cache as big as the last scan). */
  retain(paths: Iterable<string>) {
    const keep = new Set(paths);
    for (const p of this.cache.keys()) if (!keep.has(p)) this.cache.delete(p);
  }
}

function readHead(p: string, max: number): string {
  const fd = fs.openSync(p, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const buf = Buffer.alloc(Math.max(0, Math.min(max, fs.fstatSync(fd).size)));
    const n = buf.length ? fs.readSync(fd, buf, 0, buf.length, 0) : 0;
    return buf.toString('utf8', 0, n).replace(/�$/, '');
  } finally {
    fs.closeSync(fd);
  }
}

export interface LibraryInput {
  scripts: FoundScript[];
  /** The tracked runs (the dashboard's). */
  runs: RunView[];
  meta: (s: FoundScript) => ScriptMeta;
  /** A tracked run's args (undefined: unknown). */
  argsOf: (runId: string) => RunArgs | undefined;
  /** How a path is shown. */
  display: (p: string) => string;
  /** Why a script cannot be run from here (undefined: it can). `metaName`: its meta name, if any. */
  blocked?: (s: FoundScript, metaName: string | undefined) => string | undefined;
}

const SOURCE_ORDER: Record<ScriptSource, number> = { project: 0, user: 1, session: 2 };

/**
 * Groups the scripts by file name (`stem`: never by the meta name, which the file itself sets, so a
 * repository script cannot join one of your workflows' groups by naming itself like it), attaches
 * each group's runs (tracked runs by run id, and run scripts the dashboard does not track) with the
 * args each used.
 */
export function buildLibrary(input: LibraryInput): LibraryGroup[] {
  const groups = new Map<string, LibraryGroup>();
  const byRun = new Map(input.runs.map((r) => [r.runId, r] as const));
  const group = (name: string) => {
    let g = groups.get(name);
    if (!g) {
      g = { name, scripts: [], runs: [] };
      groups.set(name, g);
    }
    return g;
  };
  const seenRuns = new Set<string>();
  for (const s of input.scripts) {
    const meta = input.meta(s);
    const metaName = (meta.name ?? '').trim() || undefined;
    const g = group(s.stem);
    g.description ??= meta.description;
    const script: LibraryScript = {
      id: scriptId(s.path),
      source: s.source,
      path: s.path,
      display: input.display(s.path),
      name: s.stem,
      ...(metaName && metaName !== s.stem ? { metaName } : {}),
      description: meta.description,
      mtime: s.mtime,
      size: s.size,
      ...(s.runId ? { runId: s.runId, sessionId: s.sessionId, project: s.project } : {}),
    };
    const blocked = input.blocked?.(s, metaName);
    if (blocked) script.blocked = blocked;
    g.scripts.push(script);
    if (s.runId && !seenRuns.has(s.runId)) {
      seenRuns.add(s.runId);
      g.runs.push(runEntry(s.runId, s.sessionId!, script.id, byRun.get(s.runId), input.argsOf, s.mtime));
    }
  }
  // Tracked runs whose script file is gone are still listed under their name.
  for (const r of input.runs) {
    if (seenRuns.has(r.runId)) continue;
    seenRuns.add(r.runId);
    group(r.name).runs.push(runEntry(r.runId, r.sessionId, undefined, r, input.argsOf));
  }
  const out = [...groups.values()];
  for (const g of out) {
    g.scripts.sort((a, b) => SOURCE_ORDER[a.source] - SOURCE_ORDER[b.source] || (b.mtime ?? 0) - (a.mtime ?? 0) || a.path.localeCompare(b.path));
    g.runs.sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
    g.lastAt = Math.max(0, ...g.runs.map((r) => r.startedAt ?? 0), ...g.scripts.map((s) => s.mtime ?? 0)) || undefined;
  }
  return out.sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0) || a.name.localeCompare(b.name));
}

function runEntry(runId: string, sessionId: string, scriptId: string | undefined, run: RunView | undefined, argsOf: LibraryInput['argsOf'], fallbackAt?: number): LibraryRun {
  if (!run) return { runId, sessionId, scriptId, tracked: false, startedAt: fallbackAt };
  const e: LibraryRun = { runId, sessionId, scriptId, tracked: true, status: run.status, startedAt: run.startedAt ?? fallbackAt, endedAt: run.endedAt };
  const a = argsOf(runId);
  if (a) {
    if (a.tooLarge) e.argsTooLarge = true;
    else if (a.json === undefined) e.args = '';
    else {
      const p = argsPreview(a.json, 400)!;
      e.args = p.text;
      if (p.truncated) e.argsTruncated = true;
    }
  }
  return e;
}
