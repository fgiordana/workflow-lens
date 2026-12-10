// Which Claude Code sessions are open right now. Claude Code writes one
// `<configDir>/sessions/<pid>.json` ({pid, sessionId, status, startedAt, updatedAt, …}) per
// running process; a file can outlive a crashed process, so each pid is confirmed with signal 0.
// The sibling `<pid>.<hash>.key` files are never read.
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { LIVE_SESSION_FILE_RE, SESSION_ID_RE, liveSessionsDir } from '../../bridge/claude-layout.mjs';
/** A session file whose pid belongs to another user counts as live only if written this recently. */
const FOREIGN_FRESH_MS = 24 * 3600e3;
/** How long a process start time read with ps is reused. */
const PROC_START_TTL_MS = 5 * 60_000;

export interface LiveSession {
  sessionId: string;
  pid: number;
  /** busy | idle, when Claude Code reports it. */
  status?: string;
}

/** alive: a process of ours; foreign: a process exists but belongs to another user (EPERM); dead: none. */
export type PidState = 'alive' | 'foreign' | 'dead';

export function pidState(pid: number): PidState {
  if (!Number.isInteger(pid) || pid <= 0) return 'dead';
  try {
    process.kill(pid, 0);
    return 'alive';
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM' ? 'foreign' : 'dead';
  }
}

export interface LiveOptions {
  /** Probe for a pid (tests); a boolean means alive / dead. */
  probe?: (pid: number) => PidState | boolean;
  now?: number;
  /** When the machine booted, epoch ms (default: from os.uptime()). */
  bootAt?: number;
  /**
   * When a running process started, as `ps -o lstart=` prints it in UTC (default: ps, cached for a
   * few minutes; undefined when unknown). Compared with the `procStart` a session file records.
   */
  procStart?: (pid: number) => string | undefined;
}

/**
 * A foreign pid (EPERM) is usually a reused pid: the Claude Code process that wrote the file
 * crashed, and the pid now belongs to a root or system process (common for low pids after a
 * reboot). Claude Code runs as the user, so such a file only counts when it cannot predate the
 * process: written after the last boot, by a process started after it, and recently.
 */
function foreignStillLive(o: { startedAt?: unknown; updatedAt?: unknown }, mtimeMs: number, now: number, bootAt: number): boolean {
  const num = (v: unknown) => (typeof v === 'number' && isFinite(v) ? v : undefined);
  const written = Math.max(mtimeMs, num(o.updatedAt) ?? 0);
  const started = num(o.startedAt);
  if (written < bootAt) return false;
  if (started !== undefined && started < bootAt) return false;
  return now - written < FOREIGN_FRESH_MS;
}

/**
 * A pid of ours can also be reused: by another of the user's processes after Claude Code crashed. A
 * file written before the last boot, or by a process started before it, is left over from before a
 * reboot; and when the file records its process's start time (`procStart`, which Claude Code writes
 * as ps prints it in UTC), the running process must have the same one.
 */
function ownStillLive(o: { startedAt?: unknown; updatedAt?: unknown; procStart?: unknown }, mtimeMs: number, bootAt: number, pid: number, procStart: (pid: number) => string | undefined): boolean {
  const num = (v: unknown) => (typeof v === 'number' && isFinite(v) ? v : undefined);
  const written = Math.max(mtimeMs, num(o.updatedAt) ?? 0);
  const started = num(o.startedAt);
  if (written < bootAt) return false;
  if (started !== undefined && started < bootAt) return false;
  if (typeof o.procStart === 'string' && o.procStart && o.procStart.length < 100) {
    const running = procStart(pid);
    if (running !== undefined && !sameStart(o.procStart, running)) return false;
  }
  return true;
}

/**
 * Two `ps` start times name the same process start. Unparsable values are not evidence either way
 * (true). A difference of whole quarter hours is a time-zone difference, not another process.
 */
export function sameStart(a: string, b: string): boolean {
  const ta = Date.parse(a.trim().replace(/\s+/g, ' '));
  const tb = Date.parse(b.trim().replace(/\s+/g, ' '));
  if (!Number.isFinite(ta) || !Number.isFinite(tb)) return true;
  const quarter = 15 * 60_000;
  const d = Math.abs(ta - tb) % quarter;
  return d <= 2000 || d >= quarter - 2000;
}

const PS = ['/bin/ps', '/usr/bin/ps'];
const procStarts = new Map<number, { at: number; value?: string }>();

/** A process's start time from ps (UTC, C locale), cached; undefined when ps is missing or fails. */
function psProcStart(pid: number): string | undefined {
  if (process.platform === 'win32' || !Number.isInteger(pid) || pid <= 0) return undefined;
  const now = Date.now();
  const hit = procStarts.get(pid);
  if (hit && now - hit.at < PROC_START_TTL_MS && now >= hit.at) return hit.value;
  for (const [k, v] of procStarts) if (now - v.at >= PROC_START_TTL_MS || now < v.at) procStarts.delete(k);
  let value: string | undefined;
  const ps = PS.find((p) => {
    try {
      return fs.statSync(p).isFile();
    } catch {
      return false;
    }
  });
  if (ps) {
    try {
      const out = execFileSync(ps, ['-o', 'lstart=', '-p', String(pid)], {
        encoding: 'utf8',
        timeout: 1000,
        stdio: ['ignore', 'pipe', 'ignore'],
        env: { PATH: '/usr/bin:/bin', TZ: 'UTC', LC_ALL: 'C' },
      }).trim();
      value = out && out.length < 100 ? out : undefined;
    } catch {
      value = undefined; // no such process, or ps failed: unknown
    }
  }
  procStarts.set(pid, { at: now, value });
  return value;
}

/** Live sessions by session id. The second argument may also be a probe (tests). */
export function liveSessions(configDir: string, opts: LiveOptions | ((pid: number) => PidState | boolean) = {}): Map<string, LiveSession> {
  const o: LiveOptions = typeof opts === 'function' ? { probe: opts } : opts;
  const probe = o.probe ?? pidState;
  const now = o.now ?? Date.now();
  const bootAt = o.bootAt ?? Date.now() - os.uptime() * 1000;
  const procStart = o.procStart ?? psProcStart;
  const out = new Map<string, LiveSession>();
  const dir = liveSessionsDir(configDir);
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of names) {
    if (!LIVE_SESSION_FILE_RE.test(name)) continue;
    try {
      const st = fs.lstatSync(path.join(dir, name));
      if (!st.isFile() || st.size > 64 * 1024) continue;
      const s = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
      const pid = Number(s?.pid);
      if (typeof s?.sessionId !== 'string' || !SESSION_ID_RE.test(s.sessionId)) continue;
      const raw = probe(pid);
      const state: PidState = raw === true ? 'alive' : raw === false ? 'dead' : raw;
      if (state === 'dead' || (state === 'foreign' && !foreignStillLive(s, st.mtimeMs, now, bootAt))) continue;
      if (state === 'alive' && !ownStillLive(s, st.mtimeMs, bootAt, pid, procStart)) continue;
      out.set(s.sessionId, { sessionId: s.sessionId, pid, status: typeof s.status === 'string' ? s.status.slice(0, 20) : undefined });
    } catch {
      /* unreadable or being rewritten: skip */
    }
  }
  return out;
}
