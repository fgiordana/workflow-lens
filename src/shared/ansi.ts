// Terminal text for display and for a pseudoterminal. Pure (no Node / VS Code dependency).
//
//  - parseAnsi: text with escape sequences -> lines of styled runs. Only SGR (colours, bold, dim,
//    italic, underline) is interpreted; every other escape sequence and control character is
//    dropped. The output holds plain strings and a style made of numbers and fixed names, so a
//    renderer never needs to (and must not) treat any of it as markup.
//  - TerminalSanitizer: the same filtering for a stream, which keeps SGR sequences (so the
//    terminal shows the colours) and nothing else that could move the cursor, set a title,
//    write to the clipboard or open a link.
//
// Scanners are linear: no regular expression runs over untrusted text.

/** A colour: an ANSI palette index (0-15, shown with the theme's terminal colours) or an RGB value. */
export type AnsiColor = { idx: number } | { r: number; g: number; b: number };

export interface AnsiStyle {
  fg?: AnsiColor;
  bg?: AnsiColor;
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  underline?: boolean;
}

export interface AnsiRun {
  text: string;
  style?: AnsiStyle;
}

export interface AnsiText {
  /** One entry per line (no newline characters inside runs). */
  lines: AnsiRun[][];
  /** The text without any styling: lines joined by '\n'. */
  plain: string;
}

const ESC = 0x1b;
const MAX_SEQ = 1024;
const MAX_PARAMS = 32;

const clampByte = (n: number) => (n >= 255 ? 255 : n <= 0 || !isFinite(n) ? 0 : Math.floor(n));

/** xterm 256-colour palette index -> colour (0-15 stay palette indexes). */
function color256(n: number): AnsiColor | undefined {
  if (!isFinite(n) || n < 0 || n > 255) return undefined;
  n = Math.floor(n);
  if (n < 16) return { idx: n };
  if (n >= 232) {
    const v = 8 + (n - 232) * 10;
    return { r: v, g: v, b: v };
  }
  const c = n - 16;
  const level = (x: number) => (x === 0 ? 0 : 55 + x * 40);
  return { r: level(Math.floor(c / 36)), g: level(Math.floor(c / 6) % 6), b: level(c % 6) };
}

const same = (a?: AnsiColor, b?: AnsiColor) => (a === b ? true : !a || !b ? false : 'idx' in a ? 'idx' in b && a.idx === b.idx : !('idx' in b) && a.r === b.r && a.g === b.g && a.b === b.b);
export const sameStyle = (a?: AnsiStyle, b?: AnsiStyle) =>
  a === b || (!a && !b) || (!!a && !!b && same(a.fg, b.fg) && same(a.bg, b.bg) && !!a.bold === !!b.bold && !!a.dim === !!b.dim && !!a.italic === !!b.italic && !!a.underline === !!b.underline);

const isDefault = (s: AnsiStyle) => !s.fg && !s.bg && !s.bold && !s.dim && !s.italic && !s.underline;

/** Applies the parameters of one SGR sequence to a style (a new object when it changes). */
export function applySgr(style: AnsiStyle, params: number[]): AnsiStyle {
  const s: AnsiStyle = { ...style };
  const p = params.length ? params : [0];
  for (let i = 0; i < p.length; i++) {
    const n = p[i];
    if (n === 0) {
      delete s.fg, delete s.bg, delete s.bold, delete s.dim, delete s.italic, delete s.underline;
    } else if (n === 1) s.bold = true;
    else if (n === 2) s.dim = true;
    else if (n === 3) s.italic = true;
    else if (n === 4) s.underline = true;
    else if (n === 22) delete s.bold, delete s.dim;
    else if (n === 23) delete s.italic;
    else if (n === 24) delete s.underline;
    else if (n >= 30 && n <= 37) s.fg = { idx: n - 30 };
    else if (n >= 90 && n <= 97) s.fg = { idx: n - 90 + 8 };
    else if (n >= 40 && n <= 47) s.bg = { idx: n - 40 };
    else if (n >= 100 && n <= 107) s.bg = { idx: n - 100 + 8 };
    else if (n === 39) delete s.fg;
    else if (n === 49) delete s.bg;
    else if (n === 38 || n === 48) {
      let c: AnsiColor | undefined;
      if (p[i + 1] === 5) {
        c = color256(p[i + 2]);
        i += 2;
      } else if (p[i + 1] === 2) {
        const [r, g, b] = [p[i + 2], p[i + 3], p[i + 4]];
        if (r !== undefined && g !== undefined && b !== undefined) c = { r: clampByte(r), g: clampByte(g), b: clampByte(b) };
        i += 4;
      } else i = p.length; // an unknown extended colour: the rest cannot be told apart from its arguments
      if (c) {
        if (n === 38) s.fg = c;
        else s.bg = c;
      }
    }
    // everything else (blink, reverse, fonts, 21, 53, …) is ignored
  }
  return s;
}

/** A CSS colour for display: theme variables for the 16 palette colours, rgb() otherwise. Built from numbers only. */
export function cssColor(c: AnsiColor): string {
  if ('idx' in c) return `var(--vscode-terminal-ansi${ANSI_NAMES[c.idx & 15]}, ${FALLBACK[c.idx & 15]})`;
  return `rgb(${clampByte(c.r)},${clampByte(c.g)},${clampByte(c.b)})`;
}
const ANSI_NAMES = ['Black', 'Red', 'Green', 'Yellow', 'Blue', 'Magenta', 'Cyan', 'White', 'BrightBlack', 'BrightRed', 'BrightGreen', 'BrightYellow', 'BrightBlue', 'BrightMagenta', 'BrightCyan', 'BrightWhite'];
const FALLBACK = ['#000', '#cd3131', '#0dbc79', '#e5e510', '#2472c8', '#bc3fbc', '#11a8cd', '#e5e5e5', '#666', '#f14c4c', '#23d18b', '#f5f543', '#3b8eea', '#d670d6', '#29b8db', '#fff'];

/**
 * Reads an escape sequence that starts at `i` (the ESC). Returns where it ends (exclusive) and,
 * for a CSI sequence ending in `m`, its numeric parameters. `end === -1`: the sequence is not
 * complete (more input may complete it); `end === i + 1`: a lone ESC to drop.
 */
function readEscape(s: string, i: number): { end: number; sgr?: number[]; raw?: string } {
  const n = s.length;
  const c = i + 1 < n ? s.charCodeAt(i + 1) : -1;
  if (c < 0) return { end: -1 };
  if (c === 0x5b) {
    // CSI: parameter bytes 0x30-0x3f, intermediates 0x20-0x2f, final 0x40-0x7e
    let j = i + 2;
    const limit = Math.min(n, i + MAX_SEQ);
    while (j < limit) {
      const b = s.charCodeAt(j);
      if (b >= 0x30 && b <= 0x3f) j++;
      else if (b >= 0x20 && b <= 0x2f) j++;
      else break;
    }
    if (j >= n) return { end: n - i > MAX_SEQ ? i + 1 : -1 };
    const f = s.charCodeAt(j);
    if (f === ESC) return { end: j }; // cut short by another escape: the first one is dropped
    if (j >= limit || f < 0x40 || f > 0x7e) return { end: i + 1 }; // too long or malformed: drop the ESC, keep the rest as text
    if (f !== 0x6d) return { end: j + 1 };
    const body = s.slice(i + 2, j);
    const params: number[] = [];
    let cur = '';
    let ok = true;
    for (let k = 0; k <= body.length && params.length < MAX_PARAMS; k++) {
      const ch = k < body.length ? body.charCodeAt(k) : 0x3b;
      if (ch >= 0x30 && ch <= 0x39) cur += body[k];
      else if (ch === 0x3b || ch === 0x3a) {
        params.push(cur ? Math.min(Number(cur), 1e6) : 0);
        cur = '';
      } else {
        ok = false; // private markers (?, <, =, >) and intermediates: not an SGR we know
        break;
      }
    }
    return ok ? { end: j + 1, sgr: params, raw: body } : { end: j + 1 };
  }
  if (c === 0x5d || c === 0x50 || c === 0x5e || c === 0x5f || c === 0x58) {
    // OSC / DCS / PM / APC / SOS: up to BEL or ST (ESC \)
    const limit = Math.min(n, i + 4096);
    for (let j = i + 2; j < limit; j++) {
      const b = s.charCodeAt(j);
      if (b === 0x07) return { end: j + 1 };
      if (b === ESC && j + 1 < n && s.charCodeAt(j + 1) === 0x5c) return { end: j + 2 };
      if (b === ESC && j + 1 >= n) return { end: -1 };
    }
    return { end: limit >= n && n - i < 4096 ? -1 : i + 1 };
  }
  // two-byte escape (ESC 7, ESC c, ESC ( B …): drop ESC and its final byte
  if (c < 0x20 || c > 0x7e) return { end: i + 1 };
  if (c >= 0x20 && c <= 0x2f) {
    // with intermediates (charset selection): ESC ( B
    let j = i + 2;
    while (j < n && s.charCodeAt(j) >= 0x20 && s.charCodeAt(j) <= 0x2f) j++;
    return j >= n ? { end: -1 } : { end: j + 1 };
  }
  return { end: i + 2 };
}

/**
 * Parses terminal text. Carriage-return redraws collapse to what a terminal would show (the text
 * after the last CR of a line), CR LF is a newline, tabs stay, other control characters go.
 */
export function parseAnsi(input: string): AnsiText {
  const lines: AnsiRun[][] = [];
  let style: AnsiStyle = {};
  let runs: AnsiRun[] = [];
  let buf = '';
  let bufStyle: AnsiStyle | undefined;
  /** A lone CR was seen: the next text replaces the line so far. */
  let overwrite = false;
  const flush = () => {
    if (!buf) return;
    const last = runs[runs.length - 1];
    if (last && sameStyle(last.style, bufStyle)) last.text += buf;
    else runs.push(bufStyle ? { text: buf, style: bufStyle } : { text: buf });
    buf = '';
  };
  const endLine = () => {
    flush();
    overwrite = false;
    lines.push(runs);
    runs = [];
  };
  const n = input.length;
  let i = 0;
  while (i < n) {
    const c = input.charCodeAt(i);
    if (c === ESC) {
      const r = readEscape(input, i);
      if (r.sgr) {
        flush();
        style = applySgr(style, r.sgr);
      }
      i = r.end < 0 ? n : r.end;
      continue;
    }
    if (c === 0x0a) {
      endLine();
      i++;
    } else if (c === 0x0d) {
      // CR LF is a newline; a lone CR starts the line over
      if (input.charCodeAt(i + 1) === 0x0a) {
        i++;
        continue;
      }
      overwrite = true;
      i++;
    } else if (c === 0x09 || (c >= 0x20 && c !== 0x7f && !(c >= 0x80 && c <= 0x9f))) {
      // plain text: take the whole stretch up to the next special character
      let j = i + 1;
      while (j < n) {
        const d = input.charCodeAt(j);
        if (d === ESC || d === 0x0a || d === 0x0d || (d < 0x20 && d !== 0x09) || d === 0x7f || (d >= 0x80 && d <= 0x9f)) break;
        j++;
      }
      if (overwrite) {
        buf = '';
        runs = [];
        overwrite = false;
      }
      if (!buf) bufStyle = isDefault(style) ? undefined : style;
      buf += input.slice(i, j);
      i = j;
    } else i++; // other control characters
  }
  if (buf || runs.length || lines.length === 0) endLine();
  return { lines, plain: lines.map((l) => l.map((r) => r.text).join('')).join('\n') };
}

/** Match positions (character offsets into `plain`) of a case-insensitive search; at most `max`. */
export function findMatches(plain: string, query: string, max = 5000): number[] {
  if (!query) return [];
  const hay = plain.toLowerCase();
  const needle = query.toLowerCase();
  // toLowerCase can change the length of a few characters (e.g. 'İ'); then offsets do not line up with `plain`.
  if (hay.length !== plain.length || !needle.length) return [];
  const out: number[] = [];
  for (let at = hay.indexOf(needle); at >= 0 && out.length < max; at = hay.indexOf(needle, at + needle.length)) out.push(at);
  return out;
}

/** A piece of a line to draw: its text, style and whether (and which) search match it belongs to. */
export interface Segment {
  text: string;
  style?: AnsiStyle;
  /** Index of the match this piece belongs to. */
  match?: number;
}

/**
 * Splits the line's runs at the boundaries of search matches. `lineStart` is the offset of the
 * line in the plain text; `matches` are sorted start offsets of matches of length `len`;
 * `from` is the index of the first match that may touch this line (callers advance it).
 */
export function segmentLine(runs: AnsiRun[], lineStart: number, matches: number[], len: number, from: number): { segments: Segment[]; next: number } {
  if (!matches.length || !len) return { segments: runs.map((r) => ({ text: r.text, style: r.style })), next: from };
  const segments: Segment[] = [];
  let pos = lineStart;
  let m = from;
  while (m < matches.length && matches[m] + len <= lineStart) m++;
  const first = m;
  for (const r of runs) {
    let off = 0;
    const end = pos + r.text.length;
    while (off < r.text.length) {
      while (m < matches.length && matches[m] + len <= pos + off) m++;
      const ms = m < matches.length ? matches[m] : Infinity;
      if (ms >= end) {
        segments.push({ text: r.text.slice(off), style: r.style });
        break;
      }
      if (ms > pos + off) {
        segments.push({ text: r.text.slice(off, ms - pos), style: r.style });
        off = ms - pos;
      }
      const me = Math.min(end, ms + len) - pos;
      segments.push({ text: r.text.slice(off, me), style: r.style, match: m });
      off = me;
    }
    pos = end;
  }
  return { segments, next: Math.max(first, 0) };
}

// ---------------------------------------------------------------- terminal stream

/**
 * Filters text on its way to a terminal: keeps printable text, newlines (as CR LF), tabs, CR and
 * backspace-free redraws, and SGR sequences; drops every other escape sequence (cursor movement,
 * titles, OSC 52 clipboard writes, hyperlinks, device queries) and control character. A sequence
 * split between two chunks is held until the next one completes it.
 */
export class TerminalSanitizer {
  private carry = '';
  private lastWasCR = false;

  push(chunk: string): string {
    const s = this.carry + chunk;
    this.carry = '';
    let out = '';
    const n = s.length;
    let i = 0;
    while (i < n) {
      const c = s.charCodeAt(i);
      if (c === ESC) {
        const r = readEscape(s, i);
        if (r.end < 0) {
          this.carry = s.slice(i);
          break;
        }
        if (r.raw !== undefined) out += `\x1b[${r.raw}m`;
        i = r.end;
        this.lastWasCR = false;
        continue;
      }
      if (c === 0x0a) {
        out += this.lastWasCR ? '\n' : '\r\n';
        this.lastWasCR = false;
      } else if (c === 0x0d) {
        out += '\r';
        this.lastWasCR = true;
        i++;
        continue;
      } else if (c === 0x09 || (c >= 0x20 && c !== 0x7f && !(c >= 0x80 && c <= 0x9f))) {
        out += s[i];
        this.lastWasCR = false;
      }
      i++;
    }
    return out;
  }

  /** What is held back (an unfinished escape sequence) is dropped. */
  flush(): string {
    this.carry = '';
    return '';
  }
}
