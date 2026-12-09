// Incremental JSONL reader: remembers the byte offset, buffers a partial last line,
// and survives truncation/rotation (restarts from 0 when the file shrinks).
import * as fs from 'node:fs';

export class JsonlTail {
  private offset = 0;
  private partial = '';
  private ino = 0;

  constructor(readonly file: string, private readonly maxChunk = 8 * 1024 * 1024) {}

  /** Returns newly appended, successfully parsed entries (malformed lines are skipped). */
  readNew(): unknown[] {
    let st: fs.Stats;
    try {
      st = fs.statSync(this.file);
    } catch {
      return [];
    }
    if (st.ino !== this.ino || st.size < this.offset) {
      this.ino = st.ino;
      this.offset = 0;
      this.partial = '';
    }
    if (st.size === this.offset) return [];
    const out: unknown[] = [];
    let fd: number | undefined;
    try {
      fd = fs.openSync(this.file, 'r');
      while (this.offset < st.size) {
        const len = Math.min(this.maxChunk, st.size - this.offset);
        const buf = Buffer.allocUnsafe(len);
        const n = fs.readSync(fd, buf, 0, len, this.offset);
        if (n <= 0) break;
        this.offset += n;
        const text = this.partial + buf.toString('utf8', 0, n);
        const lines = text.split('\n');
        this.partial = lines.pop() ?? '';
        for (const line of lines) {
          if (!line.trim()) continue;
          try {
            out.push(JSON.parse(line));
          } catch {
            /* malformed line: skip */
          }
        }
      }
      // A complete JSON object without trailing newline is still a valid entry if it parses.
      if (this.partial.trim().endsWith('}')) {
        try {
          out.push(JSON.parse(this.partial));
          this.partial = '';
        } catch {
          /* still being written */
        }
      }
    } catch {
      /* transient read error: try again next time */
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
    return out;
  }
}
