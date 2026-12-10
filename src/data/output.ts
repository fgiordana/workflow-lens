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

export function readOutputTail(file: string, maxBytes: number): OutputTail {
  const noFollow = (fs.constants as Record<string, number>).O_NOFOLLOW ?? 0;
  const fd = fs.openSync(file, fs.constants.O_RDONLY | noFollow);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new Error('not a regular file');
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
