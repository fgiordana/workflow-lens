// Reads the end of a background task's output file for display. The path must already have
// been validated (checkTaskOutputPath); the file is opened without following symlinks where the
// platform supports it, and only its last bytes are read. No VS Code dependency.
import * as fs from 'node:fs';

export interface OutputTail {
  text: string;
  /** File size in bytes. */
  size: number;
  /** Only the end of the file was read. */
  truncated: boolean;
}

/**
 * Terminal output as plain text: ANSI escape sequences removed, carriage-return redraws
 * (progress bars) collapsed to what a terminal would show, other control characters dropped
 * (newlines and tabs kept).
 */
export function cleanTerminalText(s: string): string {
  const noAnsi = s
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '') // OSC (titles, hyperlinks)
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '') // CSI (colors, cursor)
    .replace(/\x1b[@-Z\\-_]/g, ''); // other two-byte escapes
  return noAnsi
    .split('\n')
    .map((line) => {
      const l = line.endsWith('\r') ? line.slice(0, -1) : line;
      const cr = l.lastIndexOf('\r');
      return cr >= 0 ? l.slice(cr + 1) : l;
    })
    .join('\n')
    .replace(/[\x00-\x08\x0b-\x1f\x7f\u0080-\u009f]/g, '');
}

/**
 * Opens a validated output file for reading without following a symbolic link (where the
 * platform supports O_NOFOLLOW), and checks that it is a regular file. The caller closes it.
 */
export function openOutputFile(file: string): { fd: number; st: fs.Stats } {
  const noFollow = (fs.constants as Record<string, number>).O_NOFOLLOW ?? 0;
  const fd = fs.openSync(file, fs.constants.O_RDONLY | noFollow);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new Error('not a regular file');
    return { fd, st };
  } catch (e) {
    fs.closeSync(fd);
    throw e;
  }
}

/** The full-output viewer loads the end of the file in steps of this size, up to the cap. */
export const OUTPUT_PAGE_BYTES = 256 * 1024;
export const OUTPUT_MAX_BYTES = 8 * 1024 * 1024;

/** A requested window size, rounded up to whole pages and kept within one page and the cap. */
export function clampWindowBytes(bytes: unknown): number {
  const n = typeof bytes === 'number' && isFinite(bytes) ? Math.ceil(bytes / OUTPUT_PAGE_BYTES) * OUTPUT_PAGE_BYTES : OUTPUT_PAGE_BYTES;
  return Math.min(OUTPUT_MAX_BYTES, Math.max(OUTPUT_PAGE_BYTES, n));
}

/** The byte count asked for by the full-output viewer (untrusted): whole pages up to the cap, or null (leave the mode). */
export function parseOutputBytes(x: unknown): number | null {
  return typeof x === 'number' && isFinite(x) && x > 0 ? clampWindowBytes(x) : null;
}

export interface OutputWindow {
  /** The raw text (escape sequences included: the viewer renders them safely). */
  text: string;
  /** File size in bytes. */
  size: number;
  /** Byte offset where `text` starts (0: the whole file is loaded). */
  from: number;
  /** The window is at the cap and there is more before it: no further page can be loaded. */
  capped: boolean;
}

/** The last `bytes` of the file (see clampWindowBytes), starting at a line boundary. */
export function readOutputWindow(file: string, bytes: number): OutputWindow {
  const want = clampWindowBytes(bytes);
  const { fd, st } = openOutputFile(file);
  try {
    const len = Math.min(st.size, want);
    const buf = Buffer.alloc(len);
    let n = 0;
    while (n < len) {
      const r = fs.readSync(fd, buf, n, len - n, st.size - len + n);
      if (r <= 0) break;
      n += r;
    }
    let from = st.size - len;
    let start = 0;
    if (from > 0) {
      // Start at a line boundary (this also drops a multibyte character or escape sequence cut in half).
      const nl = buf.subarray(0, n).indexOf(0x0a);
      if (nl >= 0 && nl < 8192) {
        start = nl + 1;
        from += start;
      }
    }
    return { text: buf.toString('utf8', start, n), size: st.size, from, capped: from > 0 && want >= OUTPUT_MAX_BYTES };
  } finally {
    fs.closeSync(fd);
  }
}

export function readOutputTail(file: string, maxBytes: number): OutputTail {
  const { fd, st } = openOutputFile(file);
  try {
    const len = Math.max(0, Math.min(st.size, Math.floor(maxBytes)));
    const buf = Buffer.alloc(len);
    const n = len ? fs.readSync(fd, buf, 0, len, st.size - len) : 0;
    let text = buf.toString('utf8', 0, n);
    const truncated = st.size > len;
    if (truncated) {
      // Start at a line boundary (this also drops a multibyte character cut in half).
      const nl = text.indexOf('\n');
      if (nl >= 0 && nl < 8192) text = text.slice(nl + 1);
    }
    return { text: cleanTerminalText(text), size: st.size, truncated };
  } finally {
    fs.closeSync(fd);
  }
}
