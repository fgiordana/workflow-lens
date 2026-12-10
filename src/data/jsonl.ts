// Incremental JSONL reader: remembers the byte offset, carries the bytes of a partial last
// line, and survives truncation/rotation (restarts from 0 when the file shrinks or is
// replaced). Lines are split on 0x0A at the Buffer level, so a multibyte UTF-8 character that
// straddles a read boundary is never corrupted. An optional prefilter skips lines before
// JSON.parse; with a byte budget, big files are read progressively across calls.
import * as fs from 'node:fs';

export interface JsonlTailOptions {
  /** Bytes per read() call (default 8 MB). */
  maxChunk?: number;
  /**
   * Lines to parse: either a predicate on the decoded line, or substrings of which at least one
   * must occur (matched on the raw bytes, so skipped lines are never decoded).
   */
  prefilter?: ((line: string) => boolean) | string[];
}

export interface ReadResult {
  entries: unknown[];
  /** True when the byte budget stopped the read before the end of the file (never after an error). */
  more: boolean;
  /** The file exists but could not be opened or read (EACCES, EISDIR, …); retried on the next call. */
  error?: string;
}

const EMPTY = Buffer.alloc(0);
const NL = 0x0a;

export class JsonlTail {
  private offset = 0;
  private partial: Buffer = EMPTY;
  private ino = 0;
  private readonly maxChunk: number;
  private readonly accept?: (buf: Buffer, start: number, end: number) => boolean;

  constructor(readonly file: string, opts: JsonlTailOptions = {}) {
    this.maxChunk = Math.max(1024, opts.maxChunk ?? 8 * 1024 * 1024);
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
      this.ino = st.ino;
      this.offset = 0;
      this.partial = EMPTY;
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
        const buf = Buffer.allocUnsafe(len);
        const n = fs.readSync(fd, buf, 0, len, this.offset);
        if (n <= 0) break;
        this.offset += n;
        read += n;
        const data = this.partial.length ? Buffer.concat([this.partial, buf.subarray(0, n)]) : buf.subarray(0, n);
        let start = 0;
        for (let nl = data.indexOf(NL, start); nl >= 0; nl = data.indexOf(NL, start)) {
          this.line(data, start, nl, out);
          start = nl + 1;
        }
        // Copy the remainder so the (large) chunk buffer can be collected.
        this.partial = start < data.length ? Buffer.from(data.subarray(start)) : EMPTY;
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

  private line(buf: Buffer, start: number, end: number, out: unknown[]) {
    if (end > start && buf[end - 1] === 0x0d) end--; // CRLF
    if (end <= start) return;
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
