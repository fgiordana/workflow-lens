// Incremental JSONL reader: remembers the byte offset, carries the bytes of a partial last
// line, and survives truncation/rotation (restarts from 0 when the file shrinks or is
// replaced). Lines are split on 0x0A at the Buffer level, so a multibyte UTF-8 character that
// straddles a read boundary is never corrupted. Prefilters skip lines before they are decoded
// or parsed; with a byte budget, big files are read progressively across calls.
import * as fs from 'node:fs';

export interface JsonlTailOptions {
  /** Bytes per read() call (default 8 MB). */
  maxChunk?: number;
  /**
   * Lines to parse: either a predicate on the decoded line, or substrings of which at least one
   * must occur (matched on the raw bytes, so skipped lines are never decoded).
   */
  prefilter?: ((line: string) => boolean) | string[];
  /** Lines that start with one of these (raw bytes) are skipped without being decoded. */
  skipPrefixes?: string[];
  /**
   * Longer lines are skipped (default 64 MB), so a runaway line cannot hold the whole file in
   * memory. The longest lines Claude Code writes (tool results with images) are a few MB.
   */
  maxLineBytes?: number;
  /**
   * Read only the last this-many bytes of the file the first time (the partial line at the cut
   * is dropped). A file that is replaced or truncated later is read from its start.
   */
  initialTailBytes?: number;
}

export interface ReadResult {
  entries: unknown[];
  /** True when the byte budget stopped the read before the end of the file (never after an error). */
  more: boolean;
  /** The file exists but could not be opened or read (EACCES, EISDIR, …); retried on the next call. */
  error?: string;
}

/**
 * Transcript lines no reader uses: Claude Code's copies of the API request bodies (no timestamp,
 * not a user or assistant record; about half the bytes of a long agent transcript).
 */
export const UNUSED_LINE_PREFIXES = ['{"type":"api-request-blob"'];

const EMPTY = Buffer.alloc(0);
const NL = 0x0a;
const DEFAULT_MAX_LINE = 64 * 1024 * 1024;
/** Chunks up to this size are read into one buffer shared by every reader (reads are synchronous). */
const SCRATCH_MAX = 16 * 1024 * 1024;
let scratch: Buffer = EMPTY;

function scratchBuffer(len: number): Buffer {
  if (len > SCRATCH_MAX) return Buffer.allocUnsafe(len);
  if (scratch.length < len) scratch = Buffer.allocUnsafeSlow(len);
  return scratch;
}

export class JsonlTail {
  private offset = 0;
  private partial: Buffer = EMPTY;
  /** Inside a line longer than maxLineBytes: everything up to the next newline is dropped. */
  private skipping = false;
  private ino = 0;
  private readonly maxChunk: number;
  private readonly maxLine: number;
  private readonly initialTail: number;
  /** Bytes at the start of the file that the first read skipped. */
  skippedBytes = 0;
  private readonly accept?: (buf: Buffer, start: number, end: number) => boolean;
  private readonly reject?: (buf: Buffer, start: number, end: number) => boolean;
  /** Length of the longest skip prefix. */
  private readonly prefixMax: number;
  /** Lines dropped because they were longer than maxLineBytes. */
  skippedLongLines = 0;

  constructor(readonly file: string, opts: JsonlTailOptions = {}) {
    this.maxChunk = Math.max(1024, opts.maxChunk ?? 8 * 1024 * 1024);
    this.maxLine = Math.max(1024, opts.maxLineBytes ?? DEFAULT_MAX_LINE);
    this.initialTail = opts.initialTailBytes !== undefined && opts.initialTailBytes > 0 ? opts.initialTailBytes : Infinity;
    const pf = opts.prefilter;
    if (Array.isArray(pf)) {
      const needles = pf.filter((n) => n.length).map((n) => Buffer.from(n, 'utf8'));
      this.accept = (buf, start, end) => {
        const line = buf.subarray(start, end);
        return needles.some((n) => line.indexOf(n) >= 0);
      };
    } else if (typeof pf === 'function') {
      this.accept = (buf, start, end) => pf(buf.toString('utf8', start, end));
    }
    const prefixes = (opts.skipPrefixes ?? []).filter((p) => p.length).map((p) => Buffer.from(p, 'utf8'));
    this.prefixMax = prefixes.reduce((m, p) => Math.max(m, p.length), 0);
    if (prefixes.length) {
      this.reject = (buf, start, end) => prefixes.some((p) => end - start >= p.length && buf.compare(p, 0, p.length, start, start + p.length) === 0);
    }
  }

  /** Bytes consumed so far (complete lines plus the carried partial line). */
  get position(): number {
    return this.offset;
  }

  /**
   * Returns newly appended, successfully parsed entries (malformed lines are skipped). With
   * `maxBytes`, reads at most about that many bytes and reports `more` when the file has more.
   */
  readNew(opts: { maxBytes?: number } = {}): ReadResult {
    const out: unknown[] = [];
    let st: fs.Stats;
    try {
      st = fs.statSync(this.file);
    } catch {
      return { entries: out, more: false };
    }
    if (st.ino !== this.ino || st.size < this.offset) {
      const first = this.ino === 0 && st.size > this.initialTail;
      this.ino = st.ino;
      this.offset = first ? st.size - this.initialTail : 0;
      this.skippedBytes = this.offset;
      this.partial = EMPTY;
      this.skipping = first;
    }
    if (st.size === this.offset) return { entries: out, more: false };
    const budget = opts.maxBytes !== undefined && opts.maxBytes > 0 ? opts.maxBytes : Infinity;
    let read = 0;
    let fd: number | undefined;
    let error: string | undefined;
    try {
      fd = fs.openSync(this.file, 'r');
      while (this.offset < st.size && read < budget) {
        const len = Math.min(this.maxChunk, st.size - this.offset, budget - read);
        const buf = scratchBuffer(len);
        const n = fs.readSync(fd, buf, 0, len, this.offset);
        if (n <= 0) break;
        this.offset += n;
        read += n;
        // The chunk lives in the shared scratch buffer: lines are handled in place, and only the
        // line that spans the previous chunk and the unterminated remainder are copied out.
        const data = buf.subarray(0, n);
        let start = 0;
        if (this.skipping || this.partial.length) {
          const nl = data.indexOf(NL);
          if (nl < 0) {
            if (!this.skipping) this.carry(data, 0);
            continue;
          }
          if (this.skipping) this.skipping = false;
          else {
            const spanning = Buffer.concat([this.partial, data.subarray(0, nl)]);
            this.partial = EMPTY;
            this.line(spanning, 0, spanning.length, out);
          }
          start = nl + 1;
        }
        for (let nl = data.indexOf(NL, start); nl >= 0; nl = data.indexOf(NL, start)) {
          this.line(data, start, nl, out);
          start = nl + 1;
        }
        this.carry(data, start);
      }
      // A complete JSON object without trailing newline is still a valid entry if it parses.
      if (this.offset >= st.size && this.partial.length && this.partial[this.partial.length - 1] === 0x7d /* } */) {
        // (A line the prefilter rejects stays buffered: its matching part may not be written yet.)
        const before = out.length;
        this.line(this.partial, 0, this.partial.length, out);
        if (out.length > before) this.partial = EMPTY;
      }
    } catch (e) {
      // Unreadable (permissions, a directory, a lock): report it rather than "more", so callers
      // that read progressively do not spin on it; the next call simply tries again.
      error = (e as NodeJS.ErrnoException).code ?? 'EIO';
    } finally {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {
          /* ignore */
        }
      }
    }
    return error ? { entries: out, more: false, error } : { entries: out, more: this.offset < st.size };
  }

  /**
   * Appends the unterminated end of a chunk (from `start`) to the carried partial line. A line
   * that grows past maxLineBytes is dropped, and so is one whose start already matches a skip
   * prefix (its bytes are discarded up to the next newline instead of being buffered).
   */
  private carry(data: Buffer, start: number) {
    if (start >= data.length) return;
    if (this.rejectsStart(data, start)) {
      this.partial = EMPTY;
      this.skipping = true;
      return;
    }
    if (this.partial.length + data.length - start > this.maxLine) {
      this.partial = EMPTY;
      this.skipping = true;
      this.skippedLongLines++;
      return;
    }
    this.partial = this.partial.length ? Buffer.concat([this.partial, data.subarray(start)]) : Buffer.from(data.subarray(start));
  }

  /** Whether the carried partial line followed by `data` from `start` begins with a skip prefix. */
  private rejectsStart(data: Buffer, start: number): boolean {
    if (!this.reject) return false;
    if (!this.partial.length) return this.reject(data, start, data.length);
    // A carried line at least as long as every prefix was already checked when it was carried.
    if (this.partial.length >= this.prefixMax) return false;
    const head = Buffer.concat([this.partial, data.subarray(start, start + this.prefixMax)]);
    return this.reject(head, 0, head.length);
  }

  private line(buf: Buffer, start: number, end: number, out: unknown[]) {
    if (end > start && buf[end - 1] === 0x0d) end--; // CRLF
    if (end <= start) return;
    if (this.reject && this.reject(buf, start, end)) return;
    if (this.accept && !this.accept(buf, start, end)) return;
    const text = buf.toString('utf8', start, end);
    if (!text.trim()) return;
    try {
      out.push(JSON.parse(text));
    } catch {
      /* malformed line (or, for the unterminated tail, still being written): skip */
    }
  }
}

/** Bytes that may still be read in one refresh, shared by every file it reads. */
export interface ReadBudget {
  left: number;
}

/** Reads what the budget allows and charges the bytes consumed. Nothing is read once it is spent. */
export function readWithin(tail: JsonlTail, budget: ReadBudget): ReadResult {
  if (budget.left <= 0) return { entries: [], more: true };
  const before = tail.position;
  const r = tail.readNew({ maxBytes: budget.left });
  const after = tail.position;
  budget.left -= after >= before ? after - before : after; // restarted (truncated file): it read from 0
  return r;
}

/**
 * A JSONL file read progressively: check() stats it and says whether it has bytes to read
 * (it changed since it was last read to its end, or a budget stopped the last read); read()
 * reads them within a shared budget. After a read error the file is not "loading" (callers do
 * not spin on it) but stays due, so the next refresh tries again.
 */
export class TrackedTail {
  readonly tail: JsonlTail;
  /** At the last check: modification time (0 when the file is missing) and size (-1). */
  mtime = 0;
  size = -1;
  private doneSize = -1;
  private doneMtime = -1;
  private due = false;
  private more = false;

  constructor(readonly file: string, opts?: JsonlTailOptions) {
    this.tail = new JsonlTail(file, opts);
  }

  check(): boolean {
    let st: fs.Stats | undefined;
    try {
      st = fs.statSync(this.file);
    } catch {
      st = undefined;
    }
    if (!st) {
      this.mtime = 0;
      this.size = -1;
      this.due = this.more = false;
      return false;
    }
    this.mtime = st.mtimeMs;
    this.size = st.size;
    this.due = this.more || st.size !== this.doneSize || st.mtimeMs !== this.doneMtime;
    return this.due;
  }

  read(budget: ReadBudget): ReadResult {
    if (!this.due) return { entries: [], more: false };
    const r = readWithin(this.tail, budget);
    this.more = r.more;
    if (!r.more && !r.error) {
      this.doneSize = this.size;
      this.doneMtime = this.mtime;
      this.due = false;
    }
    return r;
  }

  /** Bytes are waiting for the next slice (a budget stopped the last read). */
  get loading(): boolean {
    return this.more;
  }
}
