// Streams a background task's output file for a read-only terminal: the end of the file first
// (or the start), then whatever is appended, until the task has ended and the file has stopped
// growing. The path must already be validated (checkTaskOutputPath); every poll opens it again
// without following symbolic links, so a file replaced by a link is never read. Nothing is run.
// The offset logic is a pure function (planFollow) so truncation and replacement are testable.
// No VS Code dependency.
import * as fs from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { TerminalSanitizer } from '../shared/ansi';
import { openOutputFile } from './output';

export const FOLLOW_TAIL_BYTES = 64 * 1024;
/** Most bytes read per poll step; a bigger backlog takes several steps. */
export const FOLLOW_CHUNK_BYTES = 256 * 1024;

export interface FileId {
  ino: number;
  dev: number;
}

export interface FollowState {
  /** Where the next read starts. */
  offset: number;
  id?: FileId;
}

export interface FollowOptions {
  fromStart: boolean;
  tailBytes: number;
  maxChunk: number;
}

export type FollowPlan =
  | { kind: 'idle' }
  /** Read [from, to). `reset`: what happened to the file since the last read (output restarts at `from` = 0). */
  | { kind: 'read'; from: number; to: number; reset?: 'truncated' | 'replaced'; first?: boolean };

/**
 * What to read next, given where the last read ended and what the file looks like now:
 * the first read starts at the beginning or `tailBytes` before the end; a file that is smaller than
 * the offset was truncated and one with another identity was replaced (both restart at 0); a file
 * that has not grown has nothing to read.
 */
export function planFollow(state: FollowState | undefined, st: { size: number; ino: number; dev: number }, opts: FollowOptions): FollowPlan {
  const chunk = Math.max(1, opts.maxChunk);
  if (!state) {
    const from = opts.fromStart ? 0 : Math.max(0, st.size - Math.max(0, opts.tailBytes));
    return st.size > from ? { kind: 'read', from, to: Math.min(st.size, from + chunk), first: true } : { kind: 'idle' };
  }
  const replaced = !!state.id && (state.id.ino !== st.ino || state.id.dev !== st.dev);
  if (replaced || st.size < state.offset) {
    return st.size > 0 ? { kind: 'read', from: 0, to: Math.min(st.size, chunk), reset: replaced ? 'replaced' : 'truncated' } : { kind: 'idle' };
  }
  if (st.size === state.offset) return { kind: 'idle' };
  return { kind: 'read', from: state.offset, to: Math.min(st.size, state.offset + chunk) };
}

/**
 * Whether the stream is over: the task is no longer running and the file has not grown for
 * `idlePolls` polls in a row (or is missing).
 */
export function followIsDone(taskRunning: boolean, idleTicks: number, idlePolls = 2): boolean {
  return !taskRunning && idleTicks >= idlePolls;
}

export interface FollowRead {
  text: string;
  /** A notice about the file (truncated, replaced, not there). */
  notes: string[];
  /** There is more to read right away (a backlog bigger than one chunk). */
  more: boolean;
  /** Something was read (the file grew, or restarted). */
  grew: boolean;
  missing?: boolean;
  error?: string;
}

/** Reads a file incrementally (decoded as UTF-8, a character split between two reads is kept whole). */
export class OutputFollower {
  private state?: FollowState;
  private decoder = new StringDecoder('utf8');
  private opts: FollowOptions;

  constructor(readonly file: string, opts: Partial<FollowOptions> = {}) {
    this.opts = { fromStart: opts.fromStart ?? false, tailBytes: opts.tailBytes ?? FOLLOW_TAIL_BYTES, maxChunk: opts.maxChunk ?? FOLLOW_CHUNK_BYTES };
  }

  get offset(): number {
    return this.state?.offset ?? 0;
  }

  poll(): FollowRead {
    const out: FollowRead = { text: '', notes: [], more: false, grew: false };
    let fd: number;
    let st: fs.Stats;
    try {
      ({ fd, st } = openOutputFile(this.file));
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') out.missing = true;
      else out.error = code === 'ELOOP' ? 'the output file is now a symbolic link, which is not followed' : (e as Error).message;
      return out;
    }
    try {
      const plan = planFollow(this.state, { size: st.size, ino: st.ino, dev: st.dev }, this.opts);
      if (plan.kind === 'idle') {
        // Remember the identity even when there is nothing to read yet (an empty file).
        if (!this.state) this.state = { offset: 0, id: { ino: st.ino, dev: st.dev } };
        else if (!this.state.id || st.size < this.state.offset || this.state.id.ino !== st.ino || this.state.id.dev !== st.dev) this.state = { offset: 0, id: { ino: st.ino, dev: st.dev } };
        return out;
      }
      if (plan.reset) {
        this.decoder = new StringDecoder('utf8');
        out.notes.push(plan.reset === 'truncated' ? 'output file was truncated; starting again from its beginning' : 'output file was replaced; starting again from its beginning');
      }
      const len = plan.to - plan.from;
      const buf = Buffer.alloc(len);
      let n = 0;
      while (n < len) {
        const r = fs.readSync(fd, buf, n, len - n, plan.from + n);
        if (r <= 0) break;
        n += r;
      }
      let start = 0;
      if (plan.first && plan.from > 0) {
        // Begin at a line boundary: a line (or an escape sequence) cut in the middle is not shown.
        const nl = buf.subarray(0, n).indexOf(0x0a);
        if (nl >= 0 && nl < 8192) start = nl + 1;
        out.notes.push(`showing the end of the output (${fmt(plan.from + start)} of ${fmt(st.size)} skipped)`);
      }
      this.state = { offset: plan.from + n, id: { ino: st.ino, dev: st.dev } };
      out.text = this.decoder.write(buf.subarray(start, n));
      out.grew = n > 0;
      out.more = st.size > this.state.offset;
      return out;
    } catch (e) {
      out.error = (e as Error).message;
      return out;
    } finally {
      fs.closeSync(fd);
    }
  }
}

const fmt = (n: number) => (n >= 1024 * 1024 ? `${(n / 1048576).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`);
const dim = (s: string) => `\x1b[2m${s}\x1b[0m\r\n`;

export interface FollowTick {
  /** Text for the terminal (already sanitized, CR LF line ends). */
  text: string;
  /** The stream is over: nothing more will be written. */
  done: boolean;
  /** Poll again at once. */
  more: boolean;
}

/**
 * A follow session: the follower, the terminal sanitizer and the stop rule. `tick` is called on a
 * timer with whether the task still runs; it returns what to print.
 */
export class FollowSession {
  private readonly follower: OutputFollower;
  private sanitizer = new TerminalSanitizer();
  private idle = 0;
  private announcedMissing = false;
  private finished = false;

  constructor(file: string, opts: Partial<FollowOptions> = {}) {
    this.follower = new OutputFollower(file, opts);
  }

  tick(taskRunning: boolean): FollowTick {
    if (this.finished) return { text: '', done: true, more: false };
    const r = this.follower.poll();
    let text = '';
    if (r.error) {
      this.finished = true;
      return { text: dim(`cannot read the output: ${r.error}`), done: true, more: false };
    }
    for (const n of r.notes) text += dim(`── ${n} ──`);
    if (r.notes.some((n) => /truncated|replaced/.test(n))) this.sanitizer = new TerminalSanitizer();
    if (r.missing) {
      if (!this.announcedMissing) {
        text += dim(taskRunning ? '── waiting for the output file ──' : '── there is no output file ──');
        this.announcedMissing = true;
      }
    } else this.announcedMissing = false;
    text += this.sanitizer.push(r.text);
    this.idle = r.grew ? 0 : this.idle + 1;
    if (!r.more && followIsDone(taskRunning, this.idle)) {
      this.finished = true;
      text += `${this.sanitizer.flush()}${dim('── the task has ended and the output is complete; Ctrl+C or close this terminal ──')}`;
      return { text, done: true, more: false };
    }
    return { text, done: false, more: r.more };
  }
}
