// The processes of a background shell command, found from outside Claude Code, so they can be
// ended when its session is closed or the hook bridge is off. Claude Code records no process ids,
// but it starts every Bash command with stdout and stderr on the task's output file
// (<tmp>/claude-<uid>/<project>/<session>/tasks/<id>.output), and the processes the command starts
// inherit them: the processes that hold that file open for writing AS their stdout or stderr are
// the task. A Monitor is different: its output is piped into Claude Code, which writes the file
// itself, so a Monitor's processes cannot be found this way (only Claude Code would match, and it
// is never signalled).
//
// lsof (macOS and Linux; /proc on Linux when lsof is missing) lists who holds the file (matched by
// inode, so a file swapped in at that path matches nothing), ps names them. Parsing and the rules
// for which processes may be signalled are pure; the lookups take an injectable runner, and the
// flow (list, confirm, look up again before each signal) takes injected confirmations, so all of
// it is tested without VS Code. No VS Code dependency.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { LIVE_SESSION_FILE_RE, isTaskOutputPath, liveSessionsDir } from '../../bridge/claude-layout.mjs';
import { run as defaultRun, type ExecOptions, type ExecResult } from './exec';

/** A process holding the file, as lsof (or /proc) reports it. */
export interface FileHolder {
  pid: number;
  ppid?: number;
  uid?: number;
  /** Short command name (lsof's `c`, /proc's comm). */
  name?: string;
  /** The descriptors that hold the file: number (or lsof's name, such as `cwd`), access (`r`, `w`, `u`, or '' when unknown) and the file's inode (lsof's `i`). */
  fds: Array<{ fd: string; access: string; inode?: string }>;
}

/** A file's identity: device and inode, as decimal strings (exact beyond 2^53). */
export interface FileId {
  dev: string;
  ino: string;
}

/** A process that may be signalled: it writes the file as its stdout or stderr. */
export interface TaskWriter {
  pid: number;
  ppid?: number;
  name?: string;
  /** The descriptors it writes the file through ('1', '2'). */
  fds: string[];
}

/** A process holding the file for writing that is left alone, and why. */
export interface SkippedHolder {
  pid: number;
  name?: string;
  reason: string;
}

const MAX_PID = 2 ** 31 - 1;
const pidOf = (s: string): number | undefined => {
  if (!/^\d{1,10}$/.test(s)) return undefined;
  const n = Number(s);
  return n > 0 && n <= MAX_PID ? n : undefined;
};

/**
 * Parses `lsof -F pRucfai` output: one field per line, `p` starts a process (`R` its parent, `u`
 * its uid, `c` its command name), `f` starts a descriptor of it (`a` its access mode, `i` the
 * file's inode). Other fields and lines before the first process are ignored; a process listed
 * twice is merged.
 */
export function parseLsof(out: string): FileHolder[] {
  const byPid = new Map<number, FileHolder>();
  let cur: FileHolder | undefined;
  let fd: FileHolder['fds'][number] | undefined;
  for (const raw of String(out).split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (!line) continue;
    const k = line[0];
    const v = line.slice(1);
    if (k === 'p') {
      const pid = pidOf(v);
      fd = undefined;
      if (pid === undefined) {
        cur = undefined;
        continue;
      }
      cur = byPid.get(pid) ?? { pid, fds: [] };
      byPid.set(pid, cur);
      continue;
    }
    if (!cur) continue;
    if (k === 'R') cur.ppid = pidOf(v) ?? cur.ppid;
    else if (k === 'u') cur.uid = /^\d{1,10}$/.test(v) ? Number(v) : cur.uid;
    else if (k === 'c') cur.name = v.slice(0, 256);
    else if (k === 'f') {
      fd = { fd: v.slice(0, 32), access: '' };
      cur.fds.push(fd);
    } else if (k === 'a' && fd) fd.access = v.trim();
    else if (k === 'i' && fd && /^\d{1,24}$/.test(v)) fd.inode = v;
  }
  return [...byPid.values()];
}

/** The access a Linux `/proc/<pid>/fdinfo/<fd>` describes: `w` (O_WRONLY), `u` (O_RDWR), `r`, or '' when it has no flags line. */
export function fdinfoAccess(text: string): string {
  const m = /^flags:\s*([0-7]+)\s*$/m.exec(String(text));
  if (!m) return '';
  const mode = parseInt(m[1], 8) & 3;
  return mode === 1 ? 'w' : mode === 2 ? 'u' : 'r';
}

/** The parent pid in a Linux `/proc/<pid>/stat` line (the field after the command name and state). */
export function procStatParent(text: string): number | undefined {
  const s = String(text);
  const close = s.lastIndexOf(')');
  if (close < 0) return undefined;
  const fields = s.slice(close + 1).trim().split(/\s+/);
  return pidOf(fields[1] ?? '');
}

/** `ps -o pid=,command=` output: pid -> command line. */
export function parsePsCommands(out: string): Map<number, string> {
  const m = new Map<number, string>();
  for (const line of String(out).split('\n')) {
    const r = /^\s*(\d{1,10})(?:\s+(.*))?$/.exec(line.replace(/\r$/, ''));
    const pid = r ? pidOf(r[1]) : undefined;
    if (pid !== undefined) m.set(pid, (r![2] ?? '').trim());
  }
  return m;
}

/** `ps -A -o pid=,ppid=` output: pid -> parent pid. */
export function parsePsParents(out: string): Map<number, number> {
  const m = new Map<number, number>();
  for (const line of String(out).split('\n')) {
    const r = /^\s*(\d{1,10})\s+(\d{1,10})\s*$/.exec(line.replace(/\r$/, ''));
    if (!r) continue;
    const pid = pidOf(r[1]);
    const ppid = Number(r[2]);
    if (pid !== undefined && Number.isInteger(ppid)) m.set(pid, ppid);
  }
  return m;
}

/** The ancestors of `pid` (its parent first), up to PID 1, without looping on a bad table. */
export function ancestorsOf(pid: number, parents: Map<number, number>): number[] {
  const out: number[] = [];
  const seen = new Set<number>([pid]);
  for (let p = parents.get(pid); p !== undefined && p > 0 && !seen.has(p) && out.length < 1024; p = parents.get(p)) {
    out.push(p);
    seen.add(p);
  }
  return out;
}

/** The direct children of `pid` in a parents table. */
export function childrenOf(pid: number, parents: Map<number, number>): number[] {
  return [...parents].filter(([, pp]) => pp === pid).map(([p]) => p);
}

export interface WriterRules {
  /** The current user's uid: other users' processes are never signalled. */
  uid: number;
  /** Processes that are never signalled, each with the reason shown: our own process and its ancestors, Claude Code sessions, … */
  protectedPids: Map<number, string>;
}

const isWrite = (access: string) => access === 'w' || access === 'u';
const STDIO = new Set(['1', '2']);

/**
 * Which holders of a task's output file may be signalled. A writer holds the file for writing as
 * its stdout or stderr (descriptor 1 or 2), is owned by the current user, and is neither PID 0 / 1
 * nor a protected process. Holders that only read the file (Claude Code following it, a viewer)
 * are ignored; those that write it through another descriptor (as Claude Code itself does for a
 * Monitor), or that fail another rule, are listed as skipped with the reason.
 */
export function taskWriters(holders: readonly FileHolder[], rules: WriterRules): { writers: TaskWriter[]; skipped: SkippedHolder[] } {
  const writers: TaskWriter[] = [];
  const skipped: SkippedHolder[] = [];
  const merged = new Map<number, FileHolder>();
  for (const h of holders) {
    const m = merged.get(h.pid);
    merged.set(h.pid, m ? { ...m, ...h, fds: [...m.fds, ...h.fds] } : h);
  }
  for (const h of merged.values()) {
    const writing = h.fds.filter((f) => isWrite(f.access));
    if (!writing.length) continue;
    const stdio = writing.filter((f) => STDIO.has(f.fd)).map((f) => f.fd);
    const skip = (reason: string) => skipped.push({ pid: h.pid, name: h.name, reason });
    if (!Number.isInteger(h.pid) || h.pid <= 1) skip('the system (PID 0 or 1)');
    else if (rules.protectedPids.has(h.pid)) skip(rules.protectedPids.get(h.pid)!);
    else if (!stdio.length) skip(`it writes the file through descriptor ${writing.map((f) => f.fd).join(', ')}, not as the command's output`);
    else if (h.uid === undefined) skip('its owner is unknown');
    else if (h.uid !== rules.uid) skip(`it belongs to another user (uid ${h.uid})`);
    else writers.push({ pid: h.pid, ppid: h.ppid, name: h.name, fds: [...new Set(stdio)].sort() });
  }
  writers.sort((a, b) => a.pid - b.pid);
  return { writers, skipped };
}

/** The writers of `now` whose pid was also in `before` (signals only go to processes found by both lookups). */
export function stillWriting(before: readonly { pid: number }[], now: readonly TaskWriter[]): TaskWriter[] {
  const prev = new Set(before.map((w) => w.pid));
  return now.filter((w) => prev.has(w.pid));
}

/** A task's output file, resolved and checked (realOutputFile): its real path and its identity. */
export interface OutputTarget {
  file: string;
  id: FileId;
}

const fileIdOf = (st: fs.BigIntStats): FileId => ({ dev: String(st.dev), ino: String(st.ino) });

/**
 * The real path of a task's output file, already validated by checkTaskOutputPath: resolved with
 * realpath (on macOS /tmp is a link to /private/tmp, and lsof reports real paths), it must still be
 * `<…>/claude-<uid>/<project>/<sessionId>/tasks/<taskId>.output` (Claude Code's private temp
 * folder), a regular file with no other hard link, owned by `uid`. Returns it with its device and
 * inode, which every later lookup must still find. Or an error.
 */
export function realOutputFile(file: string, sessionId: string, taskId: string, uid: number): OutputTarget | { error: string } {
  let real: string;
  let st: fs.BigIntStats;
  try {
    real = fs.realpathSync(file);
    st = fs.lstatSync(real, { bigint: true });
  } catch {
    return { error: 'its output file no longer exists' };
  }
  if (!isTaskOutputPath(real, sessionId, taskId) || path.basename(path.dirname(path.dirname(path.dirname(path.dirname(real))))) !== `claude-${uid}`) {
    return { error: 'its output file resolves to an unexpected place' };
  }
  if (!st.isFile()) return { error: 'its output file is not a regular file' };
  if (st.nlink !== 1n) return { error: 'its output file has other hard links' };
  if (st.uid !== BigInt(uid)) return { error: 'its output file belongs to another user' };
  return { file: real, id: fileIdOf(st) };
}

/** The path still names the same plain file (same device and inode, no other hard link). */
export function sameOutputFile(t: OutputTarget): boolean {
  try {
    const st = fs.lstatSync(t.file, { bigint: true });
    const id = fileIdOf(st);
    return st.isFile() && st.nlink === 1n && id.dev === t.id.dev && id.ino === t.id.ino;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- lookups

export type Runner = (cmd: string, args: string[], opts?: ExecOptions) => Promise<ExecResult>;

export const LSOF_PATHS = ['/usr/sbin/lsof', '/usr/bin/lsof', '/sbin/lsof', '/bin/lsof'];
export const PS_PATHS = ['/bin/ps', '/usr/bin/ps'];
/** A fixed environment for lsof and ps: no PATH lookups of the caller's, C locale. */
const TOOL_ENV: NodeJS.ProcessEnv = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LC_ALL: 'C', LANG: 'C' };

/**
 * The first of `candidates` that is a regular file owned by root and not writable by group or
 * others (a system tool, never one a user or workspace could have planted), or undefined.
 */
export function systemTool(candidates: readonly string[], stat: (p: string) => fs.Stats = fs.statSync): string | undefined {
  for (const p of candidates) {
    try {
      const st = stat(p);
      if (st.isFile() && st.uid === 0 && (st.mode & 0o022) === 0) return p;
    } catch {
      /* not there */
    }
  }
  return undefined;
}

export interface LookupDeps {
  run?: Runner;
  platform?: NodeJS.Platform;
  /** /proc (tests use a fake tree). */
  procRoot?: string;
  lsofPaths?: readonly string[];
  psPaths?: readonly string[];
  stat?: (p: string) => fs.Stats;
}

/**
 * Who holds `file` open (only descriptors 1 and 2 from /proc), or an error for the user. With
 * `id`, only descriptors on that very file count (lsof's inode, /proc's device and inode), so a
 * file swapped in at that path in the meantime matches nothing.
 */
export async function fileHolders(file: string, deps: LookupDeps = {}, id?: FileId): Promise<{ holders: FileHolder[]; via: 'lsof' | 'proc' } | { error: string }> {
  const platform = deps.platform ?? process.platform;
  if (platform === 'win32') return { error: 'finding the processes of a task is not supported on Windows' };
  const lsof = systemTool(deps.lsofPaths ?? LSOF_PATHS, deps.stat);
  if (lsof) {
    const r = await (deps.run ?? defaultRun)(lsof, ['-w', '-n', '-P', '-F', 'pRucfai', '--', file], { timeoutMs: 15_000, maxBuffer: 4 * 1024 * 1024, env: TOOL_ENV });
    if (r.timedOut) return { error: 'lsof did not answer in time' };
    if (r.overflow) return { error: 'lsof printed too much' };
    if (!r.missing) {
      // lsof exits 1 when no process has the file open (or the file is gone): then it prints nothing.
      if (r.code === 0 || r.code === 1) {
        const holders = parseLsof(r.stdout)
          .map((h) => (id ? { ...h, fds: h.fds.filter((f) => f.inode === id.ino) } : h))
          .filter((h) => h.fds.length);
        return { holders, via: 'lsof' };
      }
      return { error: `lsof failed (exit ${r.code})` };
    }
  }
  if (platform === 'linux') return { holders: procHolders(file, deps.procRoot ?? '/proc', id), via: 'proc' };
  return { error: 'lsof is not installed (looked for it in /usr/sbin, /usr/bin, /sbin and /bin)' };
}

const readText = (p: string, max = 64 * 1024): string | undefined => {
  try {
    const fd = fs.openSync(p, fs.constants.O_RDONLY);
    try {
      const buf = Buffer.alloc(max);
      const n = fs.readSync(fd, buf, 0, max, null);
      return buf.toString('utf8', 0, n);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return undefined;
  }
};

/**
 * Linux without lsof: the processes whose descriptor 1 or 2 is `file` (only the user's own are
 * readable): with `id`, the descriptor's file (stat through /proc/<pid>/fd/<n>) has that device
 * and inode; without, its link text is the path.
 */
export function procHolders(file: string, procRoot = '/proc', id?: FileId): FileHolder[] {
  let names: string[];
  try {
    names = fs.readdirSync(procRoot);
  } catch {
    return [];
  }
  const out: FileHolder[] = [];
  for (const n of names) {
    const pid = pidOf(n);
    if (pid === undefined) continue;
    const dir = path.join(procRoot, n);
    const fds: FileHolder['fds'] = [];
    for (const fd of ['1', '2']) {
      try {
        if (id) {
          const st = fs.statSync(path.join(dir, 'fd', fd), { bigint: true });
          if (String(st.dev) !== id.dev || String(st.ino) !== id.ino) continue;
        } else if (fs.readlinkSync(path.join(dir, 'fd', fd)) !== file) continue;
      } catch {
        continue;
      }
      fds.push({ fd, access: fdinfoAccess(readText(path.join(dir, 'fdinfo', fd), 4096) ?? '') });
    }
    if (!fds.length) continue;
    let uid: number | undefined;
    try {
      uid = fs.statSync(dir).uid;
    } catch {
      uid = undefined;
    }
    const stat = readText(path.join(dir, 'stat'), 4096);
    out.push({ pid, uid, ppid: stat ? procStatParent(stat) : undefined, name: readText(path.join(dir, 'comm'), 256)?.trim(), fds });
  }
  return out;
}

/** Command lines of `pids` (ps; /proc on Linux without ps). Missing ones are left out. */
export async function commandLines(pids: readonly number[], deps: LookupDeps = {}): Promise<Map<number, string>> {
  const list = [...new Set(pids)].filter((p) => pidOf(String(p)) !== undefined);
  if (!list.length) return new Map();
  const ps = systemTool(deps.psPaths ?? PS_PATHS, deps.stat);
  if (ps) {
    const r = await (deps.run ?? defaultRun)(ps, ['-ww', '-o', 'pid=,command=', '-p', list.join(',')], { timeoutMs: 5000, maxBuffer: 2 * 1024 * 1024, env: TOOL_ENV });
    // ps exits 1 when some pid is gone; what it printed still counts.
    if (!r.missing && !r.timedOut) return parsePsCommands(r.stdout);
  }
  const m = new Map<number, string>();
  if ((deps.platform ?? process.platform) !== 'linux') return m;
  for (const pid of list) {
    const raw = readText(path.join(deps.procRoot ?? '/proc', String(pid), 'cmdline'), 16 * 1024);
    if (raw) m.set(pid, raw.replace(/\0+$/, '').split('\0').join(' '));
  }
  return m;
}

/** Every process's parent (ps; /proc on Linux without ps), or undefined when neither works. */
export async function processParents(deps: LookupDeps = {}): Promise<Map<number, number> | undefined> {
  const ps = systemTool(deps.psPaths ?? PS_PATHS, deps.stat);
  if (ps) {
    const r = await (deps.run ?? defaultRun)(ps, ['-A', '-o', 'pid=,ppid='], { timeoutMs: 5000, maxBuffer: 4 * 1024 * 1024, env: TOOL_ENV });
    if (r.code === 0) return parsePsParents(r.stdout);
  }
  if ((deps.platform ?? process.platform) !== 'linux') return undefined;
  const root = deps.procRoot ?? '/proc';
  let names: string[];
  try {
    names = fs.readdirSync(root);
  } catch {
    return undefined;
  }
  const m = new Map<number, number>();
  for (const n of names) {
    const pid = pidOf(n);
    const stat = pid !== undefined ? readText(path.join(root, n, 'stat'), 4096) : undefined;
    const pp = stat ? procStatParent(stat) : undefined;
    if (pid !== undefined && pp !== undefined) m.set(pid, pp);
  }
  return m;
}

/**
 * The pids of Claude Code sessions, from every `<config>/sessions/<pid>.json` (its name and the pid
 * it records), whether or not the process still runs: never signalled.
 */
export function sessionPids(configDir: string): Map<number, string> {
  const out = new Map<number, string>();
  const dir = liveSessionsDir(configDir);
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of names) {
    if (!LIVE_SESSION_FILE_RE.test(name)) continue;
    const fromName = pidOf(name.slice(0, -'.json'.length));
    if (fromName !== undefined) out.set(fromName, 'a Claude Code session (it is listed in the sessions folder)');
    try {
      const p = path.join(dir, name);
      const st = fs.lstatSync(p);
      if (!st.isFile() || st.size > 64 * 1024) continue;
      const pid = pidOf(String(JSON.parse(fs.readFileSync(p, 'utf8'))?.pid ?? ''));
      if (pid !== undefined) out.set(pid, 'a Claude Code session (it is listed in the sessions folder)');
    } catch {
      /* unreadable or being rewritten: its name still counts */
    }
  }
  return out;
}

export interface WriterLookup {
  writers: TaskWriter[];
  skipped: SkippedHolder[];
  via?: 'lsof' | 'proc';
  error?: string;
}

export interface LookupContext extends LookupDeps {
  configDir: string;
  uid: number;
  /** Our own process (the extension host) and its parent. */
  selfPid: number;
  selfPpid?: number;
}

const STARTED_BY_HOST = 'a process the VS Code extension host started (such as Claude Code itself)';

/**
 * The processes of a background command that may be signalled: the writers of its output file
 * (the very file realOutputFile checked: same device and inode), minus PID 0 / 1, our own process,
 * its ancestors and direct children (Claude Code, when this window's Claude Code extension started
 * it), every Claude Code session in the sessions folder, and other users' processes. Fails (an
 * error, no writers) when the path no longer names that file, or when the process table cannot be
 * read while some process writes the file: our own processes could not be told apart.
 */
export async function lookupTaskWriters(target: OutputTarget, ctx: LookupContext): Promise<WriterLookup> {
  const fail = (error: string): WriterLookup => ({ writers: [], skipped: [], error });
  if (!sameOutputFile(target)) return fail('its output file changed since it was checked');
  const held = await fileHolders(target.file, ctx, target.id);
  if ('error' in held) return fail(held.error);
  if (!sameOutputFile(target)) return fail('its output file changed since it was checked');
  const protectedPids = new Map<number, string>(sessionPids(ctx.configDir));
  if (held.holders.some((h) => h.fds.some((f) => isWrite(f.access)))) {
    const parents = await processParents(ctx);
    if (!parents) return fail('the process table could not be read (ps), so Workflow Lens cannot tell its own processes apart');
    // Claude Code runs as a child of the extension host when this window's Claude Code extension started it (or under a wrapper).
    for (const p of childrenOf(ctx.selfPid, parents)) if (!protectedPids.has(p)) protectedPids.set(p, STARTED_BY_HOST);
    for (const p of ancestorsOf(ctx.selfPid, parents)) protectedPids.set(p, 'an ancestor of the VS Code extension host');
  }
  // the parent lsof reports, in case the process started after the table was read
  for (const h of held.holders) if (h.ppid === ctx.selfPid && !protectedPids.has(h.pid)) protectedPids.set(h.pid, STARTED_BY_HOST);
  if (ctx.selfPpid !== undefined) protectedPids.set(ctx.selfPpid, 'an ancestor of the VS Code extension host');
  protectedPids.set(ctx.selfPid, 'the VS Code extension host (Workflow Lens itself)');
  return { ...taskWriters(held.holders, { uid: ctx.uid, protectedPids }), via: held.via };
}

export interface SignalResult {
  sent: number[];
  /** Already gone (ESRCH). */
  gone: number[];
  failed: Array<{ pid: number; error: string }>;
}

/** Sends `signal` to each pid; a process that is already gone is reported as such. */
export function signalAll(pids: readonly number[], signal: 'SIGTERM' | 'SIGKILL', kill: (pid: number, sig: NodeJS.Signals) => void = (p, s) => void process.kill(p, s)): SignalResult {
  const sent: number[] = [];
  const gone: number[] = [];
  const failed: Array<{ pid: number; error: string }> = [];
  for (const pid of pids) {
    if (!Number.isInteger(pid) || pid <= 1) {
      failed.push({ pid, error: 'refused' });
      continue;
    }
    try {
      kill(pid, signal);
      sent.push(pid);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'ESRCH') gone.push(pid);
      else failed.push({ pid, error: code ?? String((e as Error).message ?? e) });
    }
  }
  return { sent, gone, failed };
}

// ---------------------------------------------------------------- the kill flow

/** At most this many processes are signalled at once (all of them are listed in the confirmation). */
export const MAX_KILL = 64;
/** Command lines shown in full; the others are listed by pid and name. */
const LISTED_IN_FULL = 12;

/** A process (of ours) exists: signal 0 succeeds, or it exists but is not ours (EPERM). */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export interface KillDeps {
  /** One lookup of the task's writers (lookupTaskWriters on the checked output file). */
  lookup: () => Promise<WriterLookup>;
  commands: (pids: number[]) => Promise<Map<number, string>>;
  /** A modal confirmation: true when `button` was chosen. */
  confirm: (message: string, detail: string, button: string) => Promise<boolean>;
  /** Untrusted text (task label, command lines, process names) as it may be shown: sanitized and clipped. */
  text: (s: string, max: number) => string;
  signal?: (pids: readonly number[], sig: 'SIGTERM' | 'SIGKILL') => SignalResult;
  alive?: (pid: number) => boolean;
  sleep?: (ms: number) => Promise<void>;
  termWaitMs?: number;
  killWaitMs?: number;
}

export type KillOutcome =
  | { kind: 'refused'; reason: string }
  | { kind: 'cancelled' }
  | { kind: 'already-ended' }
  | {
      kind: 'done';
      /** Signalled and gone. */
      ended: number[];
      /** No longer write the output but still exist (they closed it, or are about to be reaped). */
      lingering: number[];
      /** Still write the output. */
      left: number[];
      failed: Array<{ pid: number; error: string }>;
      sigkill: 'not-needed' | 'declined' | 'sent' | 'not-sent';
      /** Why SIGKILL was not sent although confirmed. */
      note?: string;
    };

const plural = (n: number, one: string, many = `${one}es`) => `${n} ${n === 1 ? one : many}`;

/** The confirmation's list: every process, the first ones with their command line. */
function listing(ws: readonly TaskWriter[], cmds: Map<number, string>, text: KillDeps['text']): string {
  const shown = (w: TaskWriter, max: number) => text(cmds.get(w.pid) || w.name || '', max) || '(command line unknown)';
  const lines = ws.slice(0, LISTED_IN_FULL).map((w) => `PID ${w.pid}: ${shown(w, 200)}`);
  const rest = ws.slice(LISTED_IN_FULL);
  if (rest.length) lines.push(`Also: ${rest.map((w) => `PID ${w.pid} (${text(w.name || cmds.get(w.pid) || '?', 30) || '?'})`).join(', ')}`);
  return lines.join('\n');
}

function skippedItems(skipped: readonly SkippedHolder[], text: KillDeps['text']): string {
  const items = skipped.slice(0, 5).map((s) => `PID ${s.pid}${s.name ? ` (${text(s.name, 40)})` : ''}: ${s.reason}`);
  return `${items.join('; ')}${skipped.length > 5 ? `; and ${skipped.length - 5} more` : ''}`;
}

/**
 * Ends the processes of a background command, asking first: lists the writers of its output file
 * (refuses when there are none or more than MAX_KILL), looks them up again right before SIGTERM
 * and signals only those found by both lookups, waits, looks again, and offers SIGKILL for those
 * still writing (again only to those the next lookup still finds). A lookup that fails before a
 * signal stops the flow; one that fails after it only falls back to "does the pid still exist" for
 * the report. `label` is the task's name (untrusted; sanitized with deps.text).
 */
export async function killTaskProcesses(label: string, running: boolean, deps: KillDeps): Promise<KillOutcome> {
  const signal = deps.signal ?? ((pids, sig) => signalAll(pids, sig));
  const alive = deps.alive ?? pidAlive;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const waitGone = async (pids: readonly number[], ms: number) => {
    const end = Date.now() + ms;
    while (pids.some(alive) && Date.now() < end) await sleep(250);
  };
  const remaining = (ws: readonly TaskWriter[], look: WriterLookup) => (look.error ? ws.filter((w) => alive(w.pid)) : stillWriting(ws, look.writers));
  const name = deps.text(label, 200);

  const first = await deps.lookup();
  if (first.error) return { kind: 'refused', reason: first.error };
  if (!first.writers.length) {
    return { kind: 'refused', reason: `the task is not running or its process cannot be identified${first.skipped.length ? ` (left alone: ${skippedItems(first.skipped, deps.text)})` : ''}` };
  }
  const n = first.writers.length;
  if (n > MAX_KILL) return { kind: 'refused', reason: `${n} processes write its output, more than the ${MAX_KILL} it can list and end at once` };
  const cmds = await deps.commands(first.writers.map((w) => w.pid));
  const ok = await deps.confirm(
    `Kill the ${plural(n, 'process')} of the ${name}?`,
    `${n === 1 ? 'This process writes' : 'These processes write'} the command’s output file, so ${n === 1 ? 'it is' : 'they are'} the command:\n\n${listing(first.writers, cmds, deps.text)}\n\n` +
      `${n === 1 ? 'It is' : 'They are'} sent SIGTERM; if any is still running a few seconds later, you are asked about SIGKILL. Claude Code is not asked: it sees the command end${running ? ' (Stop asks it to end the command instead)' : ''}. Processes the command started that do not write to its output are not found.` +
      (first.skipped.length ? `\n\nLeft alone: ${skippedItems(first.skipped, deps.text)}.` : ''),
    'Send SIGTERM',
  );
  if (!ok) return { kind: 'cancelled' };

  // Right before signalling: only the listed processes that still write the file.
  const before = await deps.lookup();
  if (before.error) return { kind: 'refused', reason: `${before.error} (nothing was sent)` };
  const targets = stillWriting(first.writers, before.writers);
  if (!targets.length) return { kind: 'already-ended' };
  const term = signal(targets.map((w) => w.pid), 'SIGTERM');
  const failed = [...term.failed];
  await waitGone(term.sent, deps.termWaitMs ?? 3000);
  let left = remaining(targets, await deps.lookup());
  let sigkill: 'not-needed' | 'declined' | 'sent' | 'not-sent' = 'not-needed';
  let note: string | undefined;
  if (left.length) {
    const leftCmds = await deps.commands(left.map((w) => w.pid));
    const again = await deps.confirm(
      `${plural(left.length, 'process')} of the ${name} ${left.length === 1 ? 'is' : 'are'} still running after SIGTERM. Send SIGKILL?`,
      `${listing(left, leftCmds, deps.text)}\n\nSIGKILL ends a process at once, without letting it clean up.`,
      'Send SIGKILL',
    );
    if (!again) sigkill = 'declined';
    else {
      const now = await deps.lookup();
      if (now.error) {
        sigkill = 'not-sent';
        note = now.error;
      } else {
        const targets2 = stillWriting(left, now.writers);
        const k = signal(targets2.map((w) => w.pid), 'SIGKILL');
        failed.push(...k.failed);
        sigkill = 'sent';
        await waitGone(k.sent, deps.killWaitMs ?? 1500);
        left = remaining(targets2, await deps.lookup());
      }
    }
  }
  const leftPids = new Set(left.map((w) => w.pid));
  const notWriting = targets.filter((w) => !leftPids.has(w.pid)).map((w) => w.pid);
  const lingering = notWriting.filter(alive);
  return { kind: 'done', ended: notWriting.filter((p) => !lingering.includes(p)), lingering, left: [...leftPids], failed, sigkill, ...(note ? { note } : {}) };
}
