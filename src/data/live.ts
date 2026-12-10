// Which Claude Code sessions are open right now. Claude Code writes one
// `<configDir>/sessions/<pid>.json` ({pid, sessionId, status, startedAt, updatedAt, …}) per
// running process; a file can outlive a crashed process, so each pid is confirmed with signal 0.
// The sibling `<pid>.<hash>.key` files are never read.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { LIVE_SESSION_FILE_RE, SESSION_ID_RE, liveSessionsDir } from '../../bridge/claude-layout.mjs';
/** A session file whose pid belongs to another user counts as live only if written this recently. */
const FOREIGN_FRESH_MS = 24 * 3600e3;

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

/** Live sessions by session id. The second argument may also be a probe (tests). */
export function liveSessions(configDir: string, opts: LiveOptions | ((pid: number) => PidState | boolean) = {}): Map<string, LiveSession> {
  const o: LiveOptions = typeof opts === 'function' ? { probe: opts } : opts;
  const probe = o.probe ?? pidState;
  const now = o.now ?? Date.now();
  const bootAt = o.bootAt ?? Date.now() - os.uptime() * 1000;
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
      out.set(s.sessionId, { sessionId: s.sessionId, pid, status: typeof s.status === 'string' ? s.status.slice(0, 20) : undefined });
    } catch {
      /* unreadable or being rewritten: skip */
    }
  }
  return out;
}
