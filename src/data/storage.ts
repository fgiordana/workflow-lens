// Disk usage of Claude Code's files: <config>/projects/<slug>/ (per project: sessions, the largest
// ones, other files), the other folders of the config folder, and background task outputs in
// Claude Code's temp folder; plus the checks and the archive step of "clean up old sessions".
// Sizes are computed asynchronously (bounded, cancellable, with progress). Nothing here deletes
// any of Claude Code's files (only an incomplete archive it created itself): the host moves
// checked files to the trash. No VS Code dependency.
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PROJECT_SLUG_RE, SESSION_ID_RE, sessionIdOfTranscript } from '../../bridge/claude-layout.mjs';
import type { CleanupList, StorageFolder, StorageProject, StorageSession, StorageView } from '../shared/code';
import { MAX_CLEANUP_BATCH } from '../shared/code';
import { pathSize, type SizeResult } from './diskUsage';
import { quietEnv, run } from './exec';

/** What Claude Code keeps in the config folder's entries, when known. */
export const FOLDER_ABOUT: Record<string, string> = {
  'file-history': 'Copies of files before Claude edited them (checkpoints for rewinding).',
  'shell-snapshots': 'Snapshots of your shell environment, taken for Bash commands.',
  debug: 'Debug logs.',
  'paste-cache': 'Large pastes and images from the prompt.',
  plugins: 'Installed plugins and marketplaces (cache and data).',
  todos: 'Todo lists of sessions.',
  telemetry: 'Telemetry not sent yet.',
  statsig: 'Feature flag cache.',
  ide: 'IDE connection lock files.',
  'session-env': 'Environment of sessions (per session).',
  sessions: 'One file per running Claude Code process.',
  backups: 'Backups of configuration files.',
  cache: 'Caches.',
  plans: 'Plans written in plan mode.',
  skills: 'Your user skills.',
  agents: 'Your user subagents.',
  commands: 'Your custom slash commands.',
  hooks: 'Hook scripts.',
  'history.jsonl': 'Prompt history (the up arrow).',
  'settings.json': 'User settings.',
  'workflow-lens': 'Workflow Lens: the hook bridge key and requests.',
  shell: 'Shell integration.',
  state: 'Internal state.',
};

const list = async (dir: string): Promise<fs.Dirent[]> => {
  try {
    return await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
};

/** The temp folders that hold background task outputs (`<root>/<slug>/<session>/tasks/<id>.output`). */
export function taskOutputRoots(outputPaths: Iterable<string>, opts: { uid?: number; tmp?: string } = {}): string[] {
  const roots = new Set<string>();
  for (const p of outputPaths) {
    // …/<root>/<slug>/<session>/tasks/<id>.output
    const root = path.dirname(path.dirname(path.dirname(path.dirname(p))));
    if (/^claude-\d+$/.test(path.basename(root))) roots.add(root);
  }
  const uid = opts.uid ?? (typeof process.getuid === 'function' ? process.getuid() : undefined);
  if (uid !== undefined) {
    for (const base of [opts.tmp ?? '/tmp', os.tmpdir()]) {
      const cand = path.join(base, `claude-${uid}`);
      try {
        if (fs.statSync(cand).isDirectory()) roots.add(cand);
      } catch {
        /* none */
      }
    }
  }
  // /tmp and /private/tmp are the same folder on macOS: keep one of each real path.
  const byReal = new Map<string, string>();
  for (const r of roots) {
    let real = r;
    try {
      real = fs.realpathSync(r);
    } catch {
      continue;
    }
    if (!byReal.has(real)) byReal.set(real, real);
  }
  return [...byReal.values()];
}

export interface StorageScanOptions {
  configDir: string;
  projectsDir: string;
  taskRoots?: string[];
  /** Labels for project slugs (the workspace folders they stand for). */
  labels?: Map<string, string>;
  live?: ReadonlySet<string>;
  signal?: AbortSignal;
  onProgress?: (done: number, total: number) => void;
  /** How many of the largest sessions to keep per project. */
  largest?: number;
}

/** Every session of every project, as scanned (kept by the host for the cleanup lists). */
export type SessionIndex = Map<string, StorageSession[]>;

const sizeOpts = (signal?: AbortSignal) => ({ signal, maxEntries: 400_000, concurrency: 8 });

/** Scans one project folder: its sessions (transcript + folder) and the rest. */
export async function scanProject(dir: string, opts: { signal?: AbortSignal; live?: ReadonlySet<string> } = {}): Promise<{ sessions: StorageSession[]; otherBytes: number; partial: boolean }> {
  const entries = await list(dir);
  const sessions = new Map<string, StorageSession>();
  let otherBytes = 0;
  let partial = false;
  const get = (id: string) => {
    let s = sessions.get(id);
    if (!s) sessions.set(id, (s = { sessionId: id, bytes: 0, transcriptBytes: 0, folderBytes: 0, mtime: 0 }));
    return s;
  };
  for (const e of entries) {
    if (opts.signal?.aborted) {
      partial = true;
      break;
    }
    const p = path.join(dir, e.name);
    const id = e.isFile() ? sessionIdOfTranscript(e.name) : e.isDirectory() && SESSION_ID_RE.test(e.name) ? e.name : undefined;
    if (!id) {
      const r = await pathSize(p, sizeOpts(opts.signal));
      otherBytes += r.bytes;
      partial ||= r.partial;
      continue;
    }
    const s = get(id);
    if (e.isFile()) {
      try {
        const st = await fs.promises.lstat(p);
        s.transcriptBytes = st.size;
        s.mtime = Math.max(s.mtime, st.mtimeMs);
      } catch {
        /* gone */
      }
    } else {
      const r = await pathSize(p, sizeOpts(opts.signal));
      s.folderBytes = r.bytes;
      s.mtime = Math.max(s.mtime, r.mtime);
      partial ||= r.partial;
    }
    s.bytes = s.transcriptBytes + s.folderBytes;
    if (opts.live?.has(id)) s.live = true;
  }
  return { sessions: [...sessions.values()].sort((a, b) => b.bytes - a.bytes), otherBytes, partial };
}

/** Scans the projects folder, the config folder's other entries and the task output folders. */
export async function scanStorage(opts: StorageScanOptions): Promise<{ view: StorageView; index: SessionIndex }> {
  const index: SessionIndex = new Map();
  const projectsDirs = (await list(opts.projectsDir)).filter((e) => e.isDirectory() && PROJECT_SLUG_RE.test(e.name)).map((e) => e.name);
  const configEntries = (await list(opts.configDir)).filter((e) => e.name !== path.basename(opts.projectsDir) && !e.isSymbolicLink());
  const roots = opts.taskRoots ?? [];
  const total = projectsDirs.length + configEntries.length + roots.length;
  let done = 0;
  const tick = () => opts.onProgress?.(++done, total);
  const projects: StorageProject[] = [];
  for (const slug of projectsDirs) {
    if (opts.signal?.aborted) break;
    const r = await scanProject(path.join(opts.projectsDir, slug), { signal: opts.signal, live: opts.live });
    index.set(slug, r.sessions);
    const bytes = r.sessions.reduce((n, s) => n + s.bytes, 0) + r.otherBytes;
    projects.push({ slug, label: opts.labels?.get(slug), bytes, sessions: r.sessions.length, largest: r.sessions.slice(0, opts.largest ?? 10), otherBytes: r.otherBytes, partial: r.partial || undefined });
    tick();
  }
  projects.sort((a, b) => b.bytes - a.bytes);
  const folders: StorageFolder[] = [];
  for (const e of configEntries) {
    if (opts.signal?.aborted) break;
    const p = path.join(opts.configDir, e.name);
    const r: SizeResult = await pathSize(p, sizeOpts(opts.signal));
    folders.push({ name: e.name, path: p, bytes: r.bytes, files: r.files, partial: r.partial || undefined, about: FOLDER_ABOUT[e.name] });
    tick();
  }
  folders.sort((a, b) => b.bytes - a.bytes);
  let taskOutputs: StorageView['taskOutputs'];
  for (const root of roots) {
    if (opts.signal?.aborted) break;
    const per: Array<{ slug: string; bytes: number }> = [];
    let bytes = 0;
    let files = 0;
    let partial = false;
    for (const e of await list(root)) {
      if (!e.isDirectory() || !PROJECT_SLUG_RE.test(e.name)) continue;
      const r = await pathSize(path.join(root, e.name), sizeOpts(opts.signal));
      per.push({ slug: e.name, bytes: r.bytes });
      bytes += r.bytes;
      files += r.files;
      partial ||= r.partial;
    }
    per.sort((a, b) => b.bytes - a.bytes);
    if (!taskOutputs || bytes > taskOutputs.bytes) taskOutputs = { name: path.basename(root), path: root, bytes, files, partial: partial || undefined, about: 'Output files of background shell commands and Monitors.', projects: per };
    tick();
  }
  const totalBytes = projects.reduce((n, p) => n + p.bytes, 0) + folders.reduce((n, f) => n + f.bytes, 0);
  return {
    view: {
      configDir: opts.configDir,
      projectsDir: opts.projectsDir,
      projects,
      folders,
      taskOutputs,
      totalBytes,
      loading: false,
      scannedAt: Date.now(),
      error: opts.signal?.aborted ? 'Stopped before the end: the sizes are partial.' : undefined,
    },
    index,
  };
}

// ---------------------------------------------------------------- cleanup

/** Sessions touched this recently are never cleaned up. */
export const RECENT_MS = 24 * 3600e3;

/** The sessions of a project older than `days` that may be cleaned up (live and recent ones are left out). */
export function cleanupCandidates(slug: string, sessions: StorageSession[], days: number, now: number, live: ReadonlySet<string>): CleanupList {
  const cutoff = now - Math.max(days * 86400e3, RECENT_MS);
  const out: StorageSession[] = [];
  const skipped = { live: 0, recent: 0 };
  for (const s of sessions) {
    if (live.has(s.sessionId)) {
      if (s.mtime < cutoff) skipped.live++;
      continue;
    }
    if (now - s.mtime < RECENT_MS) {
      skipped.recent++;
      continue;
    }
    if (s.mtime < cutoff) out.push(s);
  }
  out.sort((a, b) => a.mtime - b.mtime);
  const more = out.length - MAX_CLEANUP_BATCH;
  return { slug, days, sessions: more > 0 ? out.slice(0, MAX_CLEANUP_BATCH) : out, skipped, more: more > 0 ? more : undefined };
}

const inside = (root: string, p: string) => p !== root && p.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

export interface TrashTarget {
  sessionId: string;
  /** Real paths that will be moved to the trash (the transcript and/or the session folder). */
  paths: string[];
  bytes: number;
  mtime: number;
}

/**
 * Checks one session may be cleaned up, from the host's own view of the disk: ids are valid,
 * the project folder is a real folder directly under the projects folder, the transcript and
 * the session folder are no symbolic links and resolve inside it, the session is not live and
 * nothing in it changed within `minAgeMs` (at least 24 hours).
 */
export async function checkSessionTrashable(
  projectsDir: string,
  slug: string,
  sessionId: string,
  opts: { now: number; minAgeMs: number; live: ReadonlySet<string>; signal?: AbortSignal },
): Promise<TrashTarget | { error: string }> {
  if (!PROJECT_SLUG_RE.test(slug) || !SESSION_ID_RE.test(sessionId)) return { error: 'invalid id' };
  if (opts.live.has(sessionId)) return { error: 'the session is open in Claude Code' };
  let realProjects: string;
  let realProject: string;
  try {
    realProjects = fs.realpathSync(projectsDir);
    const pst = fs.lstatSync(path.join(projectsDir, slug));
    if (pst.isSymbolicLink() || !pst.isDirectory()) return { error: 'the project folder is not a real folder' };
    realProject = fs.realpathSync(path.join(projectsDir, slug));
  } catch {
    return { error: 'the project folder cannot be resolved' };
  }
  if (path.dirname(realProject) !== realProjects) return { error: 'the project folder is outside the projects folder' };
  const paths: string[] = [];
  let bytes = 0;
  let mtime = 0;
  const transcript = path.join(realProject, `${sessionId}.jsonl`);
  const folder = path.join(realProject, sessionId);
  for (const [p, kind] of [
    [transcript, 'file'],
    [folder, 'dir'],
  ] as const) {
    let st: fs.Stats;
    try {
      st = fs.lstatSync(p);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) return { error: `${path.basename(p)} is a symbolic link` };
    if (kind === 'file' ? !st.isFile() : !st.isDirectory()) return { error: `${path.basename(p)} is not a ${kind === 'file' ? 'file' : 'folder'}` };
    let real: string;
    try {
      real = fs.realpathSync(p);
    } catch {
      return { error: `${path.basename(p)} cannot be resolved` };
    }
    if (!inside(realProject, real) || path.dirname(real) !== realProject) return { error: `${path.basename(p)} resolves outside the project folder` };
    if (kind === 'file') {
      bytes += st.size;
      mtime = Math.max(mtime, st.mtimeMs);
    } else {
      const r = await pathSize(real, { signal: opts.signal, maxEntries: 400_000 });
      if (r.partial) return { error: 'the session folder is too large to check' };
      bytes += r.bytes;
      mtime = Math.max(mtime, r.mtime);
    }
    paths.push(real);
  }
  if (!paths.length) return { error: 'the session no longer exists' };
  if (opts.now - mtime < Math.max(RECENT_MS, opts.minAgeMs)) return { error: opts.now - mtime < RECENT_MS ? 'it changed within the last 24 hours' : 'it changed since the list was made' };
  return { sessionId, paths, bytes, mtime };
}

/** A file name for an archive of a project's sessions: claude-sessions-<slug>-<date>.tar.gz. */
export function archiveName(slug: string, now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `claude-sessions-${slug.replace(/^-+/, '').slice(-80)}-${stamp}.tar.gz`;
}

/**
 * Writes a .tar.gz of `names` (entries of `baseDir`: `<session>.jsonl` and `<session>` folders)
 * with the system tar, then lists it back to check every name made it. The output file must not
 * exist yet.
 */
export async function writeArchive(baseDir: string, names: string[], outFile: string, opts: { tar?: string; timeoutMs?: number } = {}): Promise<{ ok: true; bytes: number } | { error: string }> {
  if (!names.length) return { error: 'nothing to archive' };
  if (names.some((n) => !/^[0-9a-f-]{36}(\.jsonl)?$/.test(n))) return { error: 'unexpected file name' };
  // The file is created here, exclusively (never overwriting, no race with another writer) and
  // readable by its owner only, like the transcripts; tar writes the archive to its standard
  // output, which is that file (so the path is never opened again for writing).
  let fd: number;
  try {
    fd = fs.openSync(outFile, 'wx', 0o600);
  } catch (e) {
    return { error: (e as NodeJS.ErrnoException).code === 'EEXIST' ? `${outFile} already exists` : `the archive cannot be created (${(e as Error).message})` };
  }
  // An archive that failed is incomplete: the file this call created is removed.
  const fail = (error: string) => {
    try {
      fs.unlinkSync(outFile);
    } catch {
      /* already gone */
    }
    return { error };
  };
  const tar = opts.tar ?? 'tar';
  const timeoutMs = opts.timeoutMs ?? 30 * 60e3;
  let w: Awaited<ReturnType<typeof tarToFd>>;
  try {
    w = await tarToFd(tar, ['-czf', '-', '-C', baseDir, ...names], fd, timeoutMs);
  } finally {
    fs.closeSync(fd);
  }
  if (w.missing) return fail('tar is not installed or not on the PATH');
  if (w.timedOut) return fail('tar did not finish in time');
  if (w.code !== 0) return fail(`tar failed: ${w.stderr.split('\n')[0]?.slice(0, 300) || `exit code ${w.code}`}`);
  const l = await run(tar, ['-tzf', outFile], { timeoutMs, maxBuffer: 256 * 1024 * 1024 });
  if (l.code !== 0) return fail(`the archive could not be read back: ${l.stderr.split('\n')[0]?.slice(0, 300) ?? ''}`);
  const listed = new Set(l.stdout.split('\n').map((s) => s.replace(/^\.\//, '').replace(/\/$/, '').split('/')[0]));
  const missing = names.filter((n) => !listed.has(n));
  if (missing.length) return fail(`the archive is missing ${missing.length} of the ${names.length} entries`);
  let bytes = 0;
  try {
    bytes = fs.statSync(outFile).size;
  } catch {
    return { error: 'the archive was not written' };
  }
  return { ok: true, bytes };
}

/** Runs tar (argument list, no shell) with its standard output going to an open file. */
function tarToFd(tar: string, args: string[], fd: number, timeoutMs: number): Promise<{ code: number; stderr: string; missing?: boolean; timedOut?: boolean }> {
  return new Promise((resolve) => {
    let stderr = '';
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;
    const done = (r: { code: number; stderr: string; missing?: boolean; timedOut?: boolean }) => {
      if (timer) clearTimeout(timer);
      timer = undefined;
      resolve(r);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(tar, args, { stdio: ['ignore', fd, 'pipe'], shell: false, windowsHide: true, env: quietEnv() });
    } catch (e) {
      done({ code: -1, stderr: (e as Error).message, missing: (e as NodeJS.ErrnoException).code === 'ENOENT' });
      return;
    }
    // A timer of our own (spawn's timeout option keeps its timer when the program is missing).
    timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.stderr?.on('data', (d: Buffer) => {
      if (stderr.length < 64 * 1024) stderr += d.toString('utf8');
    });
    child.on('error', (e: NodeJS.ErrnoException) => done({ code: -1, stderr: e.message, missing: e.code === 'ENOENT' }));
    child.on('close', (code) => done({ code: code ?? -1, stderr, timedOut }));
  });
}

/** A session's title from the end (else the start) of its transcript (the latest ai-title record). */
export function readSessionTitle(file: string, window = 256 * 1024): string | undefined {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const chunks: Array<[number, number]> = [[Math.max(0, size - window), Math.min(size, window)]];
    if (size > window) chunks.push([0, Math.min(window, size - window)]);
    for (const [start, len] of chunks) {
      const buf = Buffer.alloc(len);
      const n = fs.readSync(fd, buf, 0, len, start);
      const text = buf.toString('utf8', 0, n);
      const lines = text.split('\n');
      for (let i = lines.length - 1; i >= 0; i--) {
        const l = lines[i];
        if (!l.includes('"type":"ai-title"')) continue;
        try {
          const o = JSON.parse(l);
          const t = typeof o.aiTitle === 'string' ? o.aiTitle : typeof o.title === 'string' ? o.title : '';
          if (t) return t.slice(0, 200);
        } catch {
          /* cut line */
        }
      }
    }
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  return undefined;
}
